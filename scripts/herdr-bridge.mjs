#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstat, mkdir, open, readFile, realpath, readdir, rename, stat, unlink } from 'node:fs/promises';
import { collectTranscriptEvents } from '../shared/herdr-transcripts.mjs';
import { acknowledgeHerdrJournal, appendHerdrJournal, mergeHerdrJournals, runCommandLoop, runEventDriven } from '../shared/herdr-events.mjs';
import { findUniqueResumeTranscript, inspectResumeTranscriptPath, resumeArguments, restoreLabel } from '../shared/herdr-restore.mjs';

const execFile = promisify(execFileCallback);
const HOME = homedir();
const DEFAULT_STATE_PATH = path.join(HOME, '.local', 'state', 'todos-work', 'herdr-bridge.json');
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_API_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_BYTES_PER_TRANSCRIPT_CYCLE = 128 * 1024;
const LOOP_INTERVAL_MS = 3000;
const SUPPORTED_TRANSCRIPT_AGENTS = new Set(['claude', 'codex', 'pi']);
const RESUMABLE_AGENTS = new Set(['claude', 'codex']);
const MAX_TRANSCRIPT_PATHS_PER_SESSION = 8;
const MAX_HISTORY_SCAN_BYTES = 32 * 1024 * 1024;
const MAX_HISTORY_EVENTS = 40;

function nowIso() {
	return new Date().toISOString();
}

function statePath() {
	return path.resolve(process.env.HERDR_WORK_STATE || DEFAULT_STATE_PATH);
}

function emptyState() {
	return {
		version: 1,
		bridgeId: randomUUID(),
		machine: process.env.HERDR_WORK_MACHINE || 'Local',
		serverSession: null,
		hookSessions: {},
		transcripts: {},
		historyLinks: {},
		journal: {},
		herdrEvents: { nextCursor: 0, acknowledgedCursor: 0, oldestCursor: 0, events: [] },
		verifiedPaneIdentities: {},
		notificationEventIds: [],
		workNotificationCursor: null,
		bootstrapComplete: false,
	};
}

async function readState() {
	try {
		const parsed = JSON.parse(await readFile(statePath(), 'utf8'));
		if (parsed.version !== 1 || typeof parsed.bridgeId !== 'string') throw new Error('Invalid bridge state file');
		parsed.machine = process.env.HERDR_WORK_MACHINE || parsed.machine || 'Local';
		parsed.hookSessions ||= {};
		parsed.transcripts ||= {};
		parsed.historyLinks ||= {};
		parsed.journal ||= {};
		parsed.herdrEvents ||= { nextCursor: 0, acknowledgedCursor: 0, oldestCursor: 0, events: [] };
		parsed.verifiedPaneIdentities ||= {};
		parsed.notificationEventIds ||= [];
		return parsed;
	} catch (error) {
		if (error.code === 'ENOENT') return emptyState();
		throw error;
	}
}

async function atomicWriteState(state) {
	const filename = statePath();
	await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
	const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`;
	const file = await open(temporary, 'wx', 0o600);
	try {
		await file.writeFile(JSON.stringify(state));
		await file.sync();
	} finally {
		await file.close();
	}
	await rename(temporary, filename);
}

async function lockSnapshot(filename) {
	try {
		const info = await lstat(filename);
		if (!info.isFile() || info.isSymbolicLink()) return null;
		const contents = await readFile(filename, 'utf8');
		const current = await lstat(filename);
		if (current.dev !== info.dev || current.ino !== info.ino) return null;
		return { info, contents };
	} catch (error) {
		if (error.code === 'ENOENT') return null;
		throw error;
	}
}

async function recoverStaleLock(filename) {
	const snapshot = await lockSnapshot(filename);
	if (!snapshot) return false;
	const pid = Number(snapshot.contents.split(/\r?\n/, 1)[0]);
	let stale = false;
	if (Number.isSafeInteger(pid) && pid > 0) {
		try { process.kill(pid, 0); } catch (error) { stale = error.code === 'ESRCH'; }
	} else {
		stale = Date.now() - snapshot.info.mtimeMs > 300_000;
	}
	if (!stale) return false;
	const current = await lockSnapshot(filename);
	if (!current || current.info.dev !== snapshot.info.dev || current.info.ino !== snapshot.info.ino || current.contents !== snapshot.contents) return false;
	try { await unlink(filename); return true; } catch (error) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
}

async function withStateLock(fn) {
	const filename = `${statePath()}.lock`;
	await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
	let handle;
	for (let attempt = 0; attempt < 60; attempt++) {
		try {
			handle = await open(filename, 'wx', 0o600);
			await handle.writeFile(`${process.pid}\n${Date.now()}\n`);
			break;
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
			await recoverStaleLock(filename);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}
	if (!handle) throw new Error('Bridge state is busy');
	try {
		const state = await readState();
		const result = await fn(state);
		await atomicWriteState(state);
		return result;
	} finally {
		await handle.close();
		await unlink(filename).catch(() => {});
	}
}

async function persistStateChanges(state) {
	await withStateLock(async (current) => {
		current.serverSession = state.serverSession;
		current.machine = state.machine;
		current.bootstrapComplete = state.bootstrapComplete;
		current.transcripts = { ...current.transcripts, ...state.transcripts };
		// Command receipts are already durable; inventory must not overwrite newer receipts.
		current.herdrEvents = mergeHerdrJournals(current.herdrEvents, state.herdrEvents);
		current.verifiedPaneIdentities = Object.fromEntries(Object.entries({ ...current.verifiedPaneIdentities, ...state.verifiedPaneIdentities }).slice(-1000));
		current.notificationEventIds = [...new Set([...(current.notificationEventIds || []), ...(state.notificationEventIds || [])])].slice(-3000);
		current.workNotificationCursor = state.workNotificationCursor;
		Object.assign(state, current);
	});
}

function parseJsonOutput(output, label) {
	try {
		return JSON.parse(output);
	} catch {
		throw new Error(`${label} returned invalid JSON`);
	}
}

async function herdr(args, { timeout = 10_000 } = {}) {
	if (process.env.HERDR_ENV !== '1') throw new Error('HERDR_ENV=1 is required to control the active Herdr session');
	const { stdout } = await execFile('herdr', args, { timeout, maxBuffer: MAX_JSON_BYTES, windowsHide: true });
	return stdout.trim();
}

function snapshotFromResponse(value) {
	const snapshot = value?.result?.snapshot;
	if (value?.result?.type !== 'session_snapshot' || !snapshot || !Array.isArray(snapshot.panes) || !Array.isArray(snapshot.agents)) {
		throw new Error('Herdr returned an incomplete session snapshot');
	}
	return snapshot;
}

export async function getHerdrContext(machine = process.env.HERDR_WORK_MACHINE || 'Local') {
	const [snapshotOutput, sessionsOutput, statusOutput] = await Promise.all([
		herdr(['api', 'snapshot']),
		herdr(['session', 'list', '--json']),
		herdr(['status']),
	]);
	const snapshot = snapshotFromResponse(parseJsonOutput(snapshotOutput, 'herdr api snapshot'));
	const sessions = parseJsonOutput(sessionsOutput, 'herdr session list').sessions;
	const socketMatch = statusOutput.match(/^\s*socket:\s*(.+)\s*$/m);
	if (!socketMatch) throw new Error('herdr status did not report the active socket path');
	const activeSocketPath = await realpath(socketMatch[1].trim());
	const current = await Promise.any((sessions || []).filter((session) => session.running && session.socket_path).map(async (session) => {
		const candidate = await realpath(session.socket_path);
		if (candidate !== activeSocketPath) throw new Error('This is a different Herdr socket');
		return session;
	})).catch(() => null);
	if (!current?.name) throw new Error('Active Herdr socket is not present in the session registry');
	const socketPath = activeSocketPath;
	const serverSession = createHash('sha256')
		.update(`${machine}\0${current.name}\0${socketPath}`)
		.digest('hex');
	return { snapshot, sessionName: current.name, socketPath, serverSession };
}

export function findAgentProcess(processes, agent) {
	if (!Array.isArray(processes)) return null;
	const target = String(agent || '').toLowerCase();
	const direct = processes.find((process) => {
		const names = [process.name, process.argv0].filter(Boolean).map((value) => path.basename(String(value)).toLowerCase());
		return Number.isInteger(process.pid) && process.pid > 0 && names.includes(target);
	});
	const match = direct || processes.find((process) => {
		const names = [process.name, process.argv0].filter(Boolean).map((value) => path.basename(String(value)).toLowerCase());
		const command = String(process.cmdline || (process.argv || []).join(' ')).toLowerCase();
		return names.includes(target) || command.includes(`/${target}`) || command === target;
	});
	return Number.isInteger(match?.pid) && match.pid > 0 ? match.pid : null;
}

async function processIdentity(pane) {
	const output = await herdr(['pane', 'process-info', '--pane', pane.pane_id]).catch(() => null);
	if (!output) return null;
	let response;
	try { response = JSON.parse(output); } catch { return null; }
	return findAgentProcess(response?.result?.process_info?.foreground_processes, pane.agent);
}

export function codexResumeId(processes, processId) {
	const process = Array.isArray(processes) ? processes.find((item) => item.pid === processId) : null;
	const argv = process?.argv;
	if (process?.name !== 'codex' || !Array.isArray(argv) || path.basename(String(argv[0])) !== 'codex' || argv[1] !== 'resume' || !safeSessionId(argv[2]) || argv.length !== 3) return null;
	return argv[2];
}

export function piResumeTranscriptPath(processes, processId) {
	const process = Array.isArray(processes) ? processes.find((item) => item.pid === processId) : null;
	const names = [process?.name, process?.argv0].filter(Boolean).map((value) => path.basename(String(value)).toLowerCase());
	const argv = process?.argv;
	if (!names.includes('pi') || !Array.isArray(argv) || path.basename(String(argv[0])).toLowerCase() !== 'pi') return null;
	const indexes = argv.flatMap((value, index) => value === '--session' ? [index] : []);
	if (indexes.length !== 1 || indexes[0] + 1 >= argv.length) return null;
	const transcriptPath = argv[indexes[0] + 1];
	return typeof transcriptPath === 'string' && path.isAbsolute(transcriptPath) ? transcriptPath : null;
}

async function codexResumeHookForPane(pane, processId) {
	if (pane.agent !== 'codex' || !processId) return null;
	const output = await herdr(['pane', 'process-info', '--pane', pane.pane_id]).catch(() => null);
	if (!output) return null;
	let response;
	try { response = JSON.parse(output); } catch { return null; }
	const sessionId = codexResumeId(response?.result?.process_info?.foreground_processes, processId);
	if (!sessionId) return null;
	const transcriptPath = await exactTranscriptSearch('codex', sessionId);
	return { sessionId, ...(transcriptPath ? { transcriptPath } : {}), inferredFromResume: true };
}

async function piResumeHookForPane(pane, processId) {
	if (pane.agent !== 'pi' || !processId) return null;
	const output = await herdr(['pane', 'process-info', '--pane', pane.pane_id]).catch(() => null);
	if (!output) return null;
	let response;
	try { response = JSON.parse(output); } catch { return null; }
	const transcriptPath = piResumeTranscriptPath(response?.result?.process_info?.foreground_processes, processId);
	if (!transcriptPath) return null;
	const target = await inspectResumeTranscriptPath('pi', transcriptPath);
	if (!target || target.transcriptPath !== path.resolve(transcriptPath)) return null;
	return { sessionId: target.sessionId, transcriptPath: target.transcriptPath, inferredFromResume: true };
}

async function nativeResumeHookForPane(pane, processId) {
	if (pane.agent === 'codex') return codexResumeHookForPane(pane, processId);
	if (pane.agent === 'pi') return piResumeHookForPane(pane, processId);
	return null;
}

export function sourceIdFor(bridgeId, serverSession, pane, hook) {
	const sessionId = hook?.inferredFromResume ? hook.sessionId : pane.agent_session?.value || hook?.sessionId;
	const stable = sessionId || pane.terminal_id;
	const scopedId = createHash('sha256').update(`${serverSession}\0${pane.agent}\0${stable}`).digest('hex');
	return `${bridgeId}:${scopedId}`.slice(0, 200);
}

function agentState(value) {
	if (value === 'working') return 'working';
	if (value === 'idle' || value === 'done') return 'idle';
	if (value === 'blocked') return 'blocked';
	if (value === 'unknown') return 'unknown';
	return 'offline';
}

async function readDirectories(parent) {
	try {
		return await readdir(parent, { withFileTypes: true });
	} catch (error) {
		if (error.code === 'ENOENT') return [];
		throw error;
	}
}

function safeSessionId(value) {
	return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
}

export async function findClaudeTranscript(sessionId, claudeHome = path.join(HOME, '.claude')) {
	if (!safeSessionId(sessionId)) return null;
	const projects = await readDirectories(path.join(claudeHome, 'projects'));
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		const candidate = path.join(claudeHome, 'projects', project.name, `${sessionId}.jsonl`);
		try {
			const linkInfo = await lstat(candidate);
			if (linkInfo.isFile() && !linkInfo.isSymbolicLink() && await claudeTranscriptHasIdentity(candidate, sessionId)) return candidate;
		} catch (error) {
			if (error.code !== 'ENOENT') throw error;
		}
	}
	return null;
}

async function claudeTranscriptHasIdentity(filename, sessionId) {
	const file = await open(filename, 'r');
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').slice(0, 40)) {
			try {
				const record = JSON.parse(line);
				if (record.sessionId === sessionId || record.session_id === sessionId) return true;
			} catch { /* ignore incomplete or non-message lines */ }
		}
		return false;
	} finally {
		await file.close();
	}
}

export async function exactTranscriptSearch(agent, sessionId, home = HOME) {
	if (!safeSessionId(sessionId)) return null;
	const root = agent === 'codex'
		? path.join(home, '.codex', 'sessions')
		: path.join(home, '.pi', 'agent', 'sessions');
	const expectedName = agent === 'codex' ? `-${sessionId}.jsonl` : `_${sessionId}.jsonl`;
	const pending = [root];
	let visited = 0;
	while (pending.length && visited++ < 10_000) {
		const current = pending.pop();
		for (const entry of await readDirectories(current)) {
			const candidate = path.join(current, entry.name);
			if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(candidate);
			else if (entry.isFile() && entry.name.endsWith(expectedName)) {
				const info = await stat(candidate);
				if (info.isFile() && await transcriptHasIdentity(agent, candidate, sessionId)) return candidate;
			}
		}
	}
	return null;
}

async function transcriptHasIdentity(agent, filename, sessionId) {
	const file = await open(filename, 'r');
	try {
		const buffer = Buffer.alloc(64 * 1024);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		const firstLine = buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0];
		const record = JSON.parse(firstLine);
		if (agent === 'codex') return record.type === 'session_meta' && (record.payload?.id === sessionId || record.payload?.session_id === sessionId);
		return record.type === 'session' && record.id === sessionId;
	} catch {
		return false;
	} finally {
		await file.close();
	}
}

async function transcriptFor(pane, hook) {
	const sessionId = hook?.inferredFromResume ? hook.sessionId : pane.agent_session?.value || hook?.sessionId;
	if (pane.agent === 'claude') return sessionId ? findClaudeTranscript(sessionId) : null;
	if (hook?.sessionId && hook?.transcriptPath && hook.sessionId === sessionId) {
		const allowedRoot = pane.agent === 'codex'
			? path.join(HOME, '.codex', 'sessions')
			: path.join(HOME, '.pi', 'agent', 'sessions');
		try {
			const candidate = await realpath(hook.transcriptPath);
			if (candidate.startsWith(`${await realpath(allowedRoot)}${path.sep}`) && await transcriptHasIdentity(pane.agent, candidate, sessionId)) return candidate;
		} catch { return null; }
	}
	return sessionId ? exactTranscriptSearch(pane.agent, sessionId) : null;
}

function resumeUnavailableReason(agent, sessionId, transcriptPath) {
	if (!RESUMABLE_AGENTS.has(agent)) return agent === 'pi'
		? 'Pi cannot yet be safely reopened from Todos. Open it in Herdr first.'
		: 'This agent has no supported native resume command';
	if (!sessionId) return 'Herdr did not provide an exact native session ID';
	if (!transcriptPath) return 'No local transcript matches this exact session ID';
	return 'The exact transcript has no valid existing working directory';
}

async function findResumeTarget(agent, sessionId) {
	if (!RESUMABLE_AGENTS.has(agent) || !sessionId) return null;
	return findUniqueResumeTranscript(agent, sessionId);
}

export async function buildResumeCapabilitySessions(targets, { activeSources = new Set(), activeSessions = [], findTarget = findResumeTarget } = {}) {
	const sessions = [];
	const activeNativeKeys = new Set(activeSessions.filter((session) => session.connected && session.identity?.sessionId)
		.map((session) => `${session.agent || session.identity.agent}\0${session.identity.sessionId}`));
	for (const target of targets) {
		const { sourceId, identity, agent } = target;
		if (activeSources.has(sourceId) || target.transcriptAvailable !== true || !identity?.sessionId || identity.agent !== agent || activeNativeKeys.has(`${agent}\0${identity.sessionId}`)) continue;
		const resumeTarget = RESUMABLE_AGENTS.has(agent) ? await findTarget(agent, identity.sessionId) : null;
		sessions.push({
			sourceId, identity, workspaceId: target.workspaceId, workspace: target.workspace,
			tabId: target.tabId, tab: target.tab, title: target.title || 'Saved discussion', agent,
			state: 'offline', connected: false,
			transcriptAvailable: Boolean(target.transcriptAvailable), historyWindow: target.historyWindow || 'recent',
			askEnabled: false, askDisabledReason: 'Reconnect this session before sending a request.',
			resumeEnabled: RESUMABLE_AGENTS.has(agent) && Boolean(resumeTarget),
			...(!resumeTarget ? { resumeDisabledReason: resumeUnavailableReason(agent, identity.sessionId, null) } : {}),
			events: [],
		});
	}
	return sessions;
}

async function processStartedAt(processId) {
	if (!Number.isInteger(processId) || processId <= 0) return null;
	try {
		const { stdout } = await execFile('ps', ['-p', String(processId), '-o', 'lstart='], { timeout: 2_000, maxBuffer: 2048, windowsHide: true });
		return stdout.trim() || null;
	} catch {
		return null;
	}
}

async function hookForPane(state, pane, processId) {
	const entry = Object.values(state.hookSessions).find((entry) =>
		entry.paneId === pane.pane_id &&
		entry.agent === pane.agent &&
		entry.terminalId === pane.terminal_id &&
		Number.isInteger(entry.processId) && entry.processId === processId &&
		(!pane.agent_session?.value || entry.sessionId === pane.agent_session.value),
	) || null;
	if (!entry || typeof entry.processStartedAt !== 'string') return null;
	return await processStartedAt(processId) === entry.processStartedAt ? entry : null;
}

export async function buildInventory({ state, context, dryRun = false, readTranscripts = true, getProcessIdentity = processIdentity, resolveTranscript = transcriptFor, resolveResumeHook = nativeResumeHookForPane, onTranscriptBacklog = () => {} } = {}) {
	const snapshot = context.snapshot;
	state.verifiedPaneIdentities ||= {};
	const workspaceById = new Map(snapshot.workspaces.map((item) => [item.workspace_id, item]));
	const tabById = new Map(snapshot.tabs.map((item) => [item.tab_id, item]));
	const inventory = [];
	const panesBySource = new Map();
	const panes = [...snapshot.panes]
		.filter((pane) => typeof pane.agent === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/.test(pane.agent) && pane.terminal_id && pane.pane_id)
		.map((pane) => ({ ...pane, agent: pane.agent.toLowerCase() }))
		.sort((a, b) => a.pane_id < b.pane_id ? -1 : a.pane_id > b.pane_id ? 1 : 0);
	for (const pane of panes) {
		const processId = await getProcessIdentity(pane);
		const resumeHook = await resolveResumeHook(pane, processId);
		const hook = resumeHook || await hookForPane(state, pane, processId);
		const sourceId = sourceIdFor(state.bridgeId, context.serverSession, pane, hook);
		if (!panesBySource.has(sourceId)) panesBySource.set(sourceId, []);
		panesBySource.get(sourceId).push({ pane, processId, hook, sessionId: hook?.inferredFromResume ? hook.sessionId : pane.agent_session?.value || hook?.sessionId });
	}
	for (const [sourceId, members] of panesBySource) {
		const prior = state.transcripts[sourceId] || {};
		const fileCursors = { ...(prior.files || {}) };
		const knownIds = new Set(prior.eventIds || []);
		const eventById = new Map();
		const processedPaths = new Set();
		let transcriptAvailable = false;
		let resumeTarget = null;
		let resumePath = null;
		for (const member of members) {
			const { pane, hook, sessionId: memberSessionId } = member;
			if (!SUPPORTED_TRANSCRIPT_AGENTS.has(pane.agent)) continue;
			const transcriptPath = await resolveTranscript(pane, hook);
			if (!transcriptPath) continue;
			if (RESUMABLE_AGENTS.has(pane.agent) && !resumeTarget && memberSessionId) {
				resumeTarget = await findUniqueResumeTranscript(pane.agent, memberSessionId);
				resumePath = resumeTarget?.transcriptPath || null;
			}
			if (!readTranscripts || processedPaths.has(transcriptPath)) {
				transcriptAvailable = true;
				continue;
			}
			processedPaths.add(transcriptPath);
			try {
				const previousState = fileCursors[transcriptPath] || (prior.file === transcriptPath && prior.offset != null ? prior : null);
				const delta = !previousState && hook?.inferredFromResume
					? await collectRecentHistory(pane.agent, transcriptPath, sourceId, pane.agent_status === 'idle' || pane.agent_status === 'done')
					: await collectTranscriptEvents(pane.agent, transcriptPath, {
						sourceId,
						previousState,
						pendingAssistant: previousState?.pendingAssistant ?? null,
						settled: pane.agent_status === 'idle' || pane.agent_status === 'done',
						maxBytes: MAX_BYTES_PER_TRANSCRIPT_CYCLE,
					});
				transcriptAvailable = true;
				if (delta.hasMore) onTranscriptBacklog();
				if (delta.bootstrap || delta.truncated) {
					const historicalReplies = delta.events
						.filter((event) => event.kind === 'reply')
						.map((event) => `${sourceId}\0${event.id}`);
					state.notificationEventIds = [...new Set([...(state.notificationEventIds || []), ...historicalReplies])].slice(-3000);
				}
				fileCursors[transcriptPath] = {
					offset: delta.offset,
					partialLine: delta.partialLine,
					lineStart: delta.lineStart,
					discardingLine: delta.discardingLine,
					pendingAssistant: delta.pendingAssistant,
				};
				for (const event of delta.events) if (!knownIds.has(event.id)) eventById.set(event.id, event);
			} catch { /* A duplicate pane can point at a stale or inaccessible transcript. */ }
		}
		const events = [...eventById.values()];
		if (readTranscripts && transcriptAvailable) {
			const eventIds = [...new Set([...knownIds, ...events.map((event) => event.id)])].slice(-3000);
			state.transcripts[sourceId] = {
				...prior,
				files: Object.fromEntries(Object.entries(fileCursors).slice(-MAX_TRANSCRIPT_PATHS_PER_SESSION)),
				eventIds,
			};
		}
		const { pane, processId, sessionId } = [...members].sort((a, b) => panePriority(b.pane) - panePriority(a.pane))[0];
		for (const member of members) {
			if (member.pane.agent_status === 'offline' || !member.pane.terminal_id) continue;
			state.verifiedPaneIdentities[member.pane.pane_id] = {
				workspaceId: member.pane.workspace_id,
				tabId: member.pane.tab_id,
				paneId: member.pane.pane_id,
				terminalId: member.pane.terminal_id,
				agent: member.pane.agent,
				...(member.sessionId ? { sessionId: member.sessionId } : {}),
			};
		}
		const workspace = workspaceById.get(pane.workspace_id);
		const tab = tabById.get(pane.tab_id);
		const reconnectFromSourceId = linkedHistorySource(state, pane.agent, sessionId);
		inventory.push({
			sourceId,
			...(reconnectFromSourceId ? { reconnectFromSourceId } : {}),
			identity: {
				terminalId: pane.terminal_id,
				...(sessionId ? { sessionId } : {}),
				paneId: pane.pane_id,
				agent: pane.agent,
				...(processId ? { processId: String(processId) } : {}),
			},
			askEnabled: Boolean(sessionId || processId),
			...(sessionId || processId ? {} : { askDisabledReason: 'Herdr did not expose a session ID or process ID for this pane' }),
			workspaceId: pane.workspace_id,
			workspace: workspace?.label || pane.workspace_id,
			tabId: pane.tab_id,
			tab: tab?.label || pane.tab_id,
			title: pane.label || pane.terminal_title_stripped || pane.terminal_title || pane.agent,
			agent: pane.agent,
			state: agentState(pane.agent_status),
			connected: pane.agent_status !== 'offline',
			transcriptAvailable,
			resumeEnabled: RESUMABLE_AGENTS.has(pane.agent) && Boolean(resumeTarget),
			...(!resumeTarget ? { resumeDisabledReason: resumeUnavailableReason(pane.agent, sessionId, resumePath) } : {}),
			historyWindow: 'recent',
			events,
		});
	}
	if (!dryRun) state.bootstrapComplete = true;
	return inventory;
}

function panePriority(pane) {
	return (pane.interactive_ready === true ? 8 : 0) +
		(pane.agent_status === 'working' ? 4 : pane.agent_status === 'idle' || pane.agent_status === 'done' ? 2 : 0) +
		(pane.agent_status === 'offline' ? 0 : 1);
}

function linkedHistorySource(state, _agent, sessionId) {
	if (!sessionId) return null;
	const matches = Object.entries(state.historyLinks || {})
		.filter(([, linkedSessionId]) => linkedSessionId === sessionId)
		.map(([sourceId]) => sourceId);
	return matches.length === 1 ? matches[0] : null;
}

async function collectRecentHistory(agent, file, sourceId, settled = true) {
	const info = await stat(file);
	const start = Math.max(0, info.size - MAX_HISTORY_SCAN_BYTES);
	let cursor = { offset: start, lineStart: start, partialLine: '', discardingLine: start > 0 };
	let pendingAssistant = null;
	let events = [];
	do {
		const delta = await collectTranscriptEvents(agent, file, {
			sourceId, previousState: cursor, pendingAssistant,
			maxBytes: MAX_BYTES_PER_TRANSCRIPT_CYCLE, settled: false,
		});
		events = [...events, ...delta.events.filter((event) => event.kind !== 'note')].slice(-MAX_HISTORY_EVENTS);
		cursor = { offset: delta.offset, partialLine: delta.partialLine, lineStart: delta.lineStart, discardingLine: delta.discardingLine };
		pendingAssistant = delta.pendingAssistant;
		if (!delta.hasMore) break;
	} while (cursor.offset > start && cursor.offset < info.size);
	if (settled && pendingAssistant) {
		events = [...events, pendingAssistant].slice(-MAX_HISTORY_EVENTS);
		pendingAssistant = null;
	}
	return { ...cursor, pendingAssistant, events, bootstrap: true, truncated: false };
}

export async function recoverOfflineHistory(targets, { state, activeSources = new Set(), findTranscript = async (agent, sessionId) =>
	agent === 'claude' ? findClaudeTranscript(sessionId) : exactTranscriptSearch(agent, sessionId) } = {}) {
	const recovered = [];
	for (const target of targets) {
		if (recovered.length >= 4) break;
		const { sourceId, identity, agent } = target;
		const sessionId = identity?.sessionId || state.historyLinks?.[sourceId];
		if (activeSources.has(sourceId) || !SUPPORTED_TRANSCRIPT_AGENTS.has(agent) ||
			!safeSessionId(sessionId) || identity.agent !== agent) continue;
		const file = await findTranscript(agent, sessionId);
		if (!file) continue;
		const history = await collectRecentHistory(agent, file, sourceId);
		const resumeTarget = RESUMABLE_AGENTS.has(agent) ? await findUniqueResumeTranscript(agent, sessionId) : null;
		const recoveredIdentity = identity.sessionId ? identity : { ...identity, sessionId };
		state.transcripts[sourceId] = { files: { [file]: {
			offset: history.offset, partialLine: history.partialLine, lineStart: history.lineStart,
			discardingLine: history.discardingLine, pendingAssistant: history.pendingAssistant,
		} }, eventIds: history.events.map((event) => event.id) };
		recovered.push({
			sourceId, identity: recoveredIdentity, workspaceId: target.workspaceId, workspace: target.workspace,
			tabId: target.tabId, tab: target.tab, title: target.title, agent,
			state: 'offline', connected: false, transcriptAvailable: true,
			askEnabled: false, askDisabledReason: 'Reconnect this session before sending a request.',
			resumeEnabled: RESUMABLE_AGENTS.has(agent) && Boolean(resumeTarget),
			...(!resumeTarget ? { resumeDisabledReason: resumeUnavailableReason(agent, sessionId, file) } : {}),
			historyWindow: 'recent', events: history.events,
		});
	}
	return recovered;
}

function rememberVerifiedPaneIdentities(state, inventory) {
	const known = { ...(state.verifiedPaneIdentities || {}) };
	for (const session of inventory) {
		if (!session.connected || !session.identity?.paneId || !session.identity?.terminalId || !session.identity?.agent) continue;
		known[session.identity.paneId] = {
			workspaceId: session.workspaceId,
			tabId: session.tabId,
			paneId: session.identity.paneId,
			terminalId: session.identity.terminalId,
			agent: session.identity.agent,
			...(session.identity.sessionId ? { sessionId: session.identity.sessionId } : {}),
		};
	}
	state.verifiedPaneIdentities = Object.fromEntries(Object.entries(known).slice(-1000));
	state.herdrEvents.events = (state.herdrEvents?.events || []).map((event) => {
		const verified = event.paneId ? known[event.paneId] : null;
		return verified ? {
			...event,
			workspaceId: verified.workspaceId,
			tabId: verified.tabId,
			paneId: verified.paneId,
			terminalId: verified.terminalId,
			agent: verified.agent,
			...(verified.sessionId ? { sessionId: verified.sessionId } : {}),
		} : event;
	});
}

export function reconnectCurrentFallbacks(inventory, targets) {
	for (const session of inventory) {
		if (!session.identity?.sessionId || session.reconnectFromSourceId) continue;
		const matches = targets.filter((target) => target.sourceId !== session.sourceId && target.agent === session.agent
			&& !target.identity?.sessionId && target.identity?.terminalId === session.identity.terminalId
			&& target.identity?.processId && target.identity.processId === session.identity.processId);
		if (matches.length === 1) session.reconnectFromSourceId = matches[0].sourceId;
	}
	return inventory;
}

async function showReplyNotification(session, notificationCommand = herdr) {
	const title = `Todos · ${session.agent} · ${session.workspace} / ${session.tab}`.slice(0, 160);
	const body = String(session.title || 'New reply').slice(0, 140);
	await notificationCommand(['notification', 'show', title, '--body', body, '--sound', 'done']).catch(() => {});
}

export async function pollDesktopWorkNotifications(config, { state, fetchImpl = fetch, notificationCommand = herdr, now = Date.now() } = {}) {
	if (process.env.HERDR_WORK_NOTIFY !== '1' || !config?.topic || !config?.server) return 0;
	const server = new URL(config.server);
	if (server.protocol !== 'https:' && !(server.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(server.hostname))) throw new Error('Work notification server must use HTTPS');
	const cursor = state.workNotificationCursor;
	if (!cursor || cursor.topic !== config.topic) {
		state.workNotificationCursor = { topic: config.topic, since: String(Math.floor(now / 1000)), lastPollAt: now };
		return 0;
	}
	if (now - cursor.lastPollAt < 15000) return 0;
	cursor.lastPollAt = now;
	const url = new URL(`${encodeURIComponent(config.topic)}/json`, `${server.href.replace(/\/$/, '')}/`);
	url.searchParams.set('poll', '1');
	url.searchParams.set('since', cursor.id || cursor.since);
	const response = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
	if (!response.ok) throw new Error(`ntfy poll answered ${response.status}`);
	const body = await response.text();
	if (body.length > MAX_JSON_BYTES) throw new Error('ntfy poll response was too large');
	let shown = 0;
	for (const line of body.split('\n')) {
		if (!line.trim()) continue;
		const message = JSON.parse(line);
		if (message.event !== 'message' || message.topic !== config.topic || typeof message.id !== 'string') continue;
		const title = String(message.title || 'Agent work waiting for you').slice(0, 160);
		const text = String(message.message || 'Open Work to review it.').slice(0, 240);
		await notificationCommand(['notification', 'show', title, '--body', text, '--sound', 'done']);
		cursor.id = message.id;
		shown++;
	}
	return shown;
}

async function requireToken() {
	let token = process.env.TODOS_WORK_TOKEN;
	if (!token && process.env.TODOS_WORK_TOKEN_FILE) {
		try { token = await readFile(process.env.TODOS_WORK_TOKEN_FILE, 'utf8'); } catch { /* handled below */ }
	}
	token = token?.trim();
	if (!token) throw new Error('Set TODOS_WORK_TOKEN or TODOS_WORK_TOKEN_FILE');
	return token;
}

function baseUrl() {
	const raw = process.env.TODOS_BASE;
	if (!raw) throw new Error('Set TODOS_BASE');
	const url = new URL(raw);
	if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
		throw new Error('TODOS_BASE must be HTTPS or a loopback HTTP origin');
	}
	return url;
}

async function apiRequest(route, { method = 'GET', body, token, base, timeoutMs = 15_000 } = {}) {
	const url = new URL(route, base);
	const response = await fetch(url, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		signal: AbortSignal.timeout(timeoutMs),
	});
	const text = await response.text();
	if (Buffer.byteLength(text, 'utf8') > MAX_API_RESPONSE_BYTES) throw new Error(`Work API response too large (${response.status})`);
	let value = {};
	if (text) {
		try { value = JSON.parse(text); } catch { throw new Error(`Work API returned invalid JSON (${response.status})`); }
	}
	if (!response.ok) {
		const code = typeof value.code === 'string' && /^[a-z_]{1,80}$/.test(value.code) ? `: ${value.code}` : '';
		throw new Error(`Work API ${method} ${url.pathname} failed (${response.status})${code}`);
	}
	return value;
}

export async function syncInventory(inventory, { state, context, base, token, request = apiRequest } = {}) {
	return request('/kanban/work/bridge/sync', {
		method: 'POST',
		token,
		base,
		body: {
			bridgeId: state.bridgeId,
			machine: state.machine,
			serverSession: context.serverSession,
			completeInventory: true,
			sessions: inventory,
		},
	});
}

export async function appendHerdrEvent(state, event) {
	if (!event || !event.id || !event.type) return false;
	await withStateLock(async (current) => {
		const pane = event.paneId ? current.verifiedPaneIdentities?.[event.paneId] : null;
		const enriched = pane ? {
			...event,
			workspaceId: event.workspaceId || pane.workspaceId,
			tabId: event.tabId || pane.tabId,
			terminalId: event.terminalId || pane.terminalId,
			agent: event.agent || pane.agent,
			sessionId: event.sessionId || pane.sessionId,
		} : event;
		current.herdrEvents = appendHerdrJournal(current.herdrEvents, { ...enriched, serverSession: current.serverSession });
		Object.assign(state, current);
	});
	return true;
}

export async function syncHerdrEventJournal({ state, context, base, token, request = apiRequest, batchSize = 100 } = {}) {
	let sent = 0;
	while (state.herdrEvents?.events?.length) {
		const first = state.herdrEvents.events[0];
		const scope = first.serverSession || context.serverSession;
		const batch = [];
		for (const event of state.herdrEvents.events) {
			if ((event.serverSession || context.serverSession) !== scope || batch.length >= batchSize) break;
			batch.push(event);
		}
		const cursor = batch.at(-1).cursor;
		const events = batch.map(({ cursor: _cursor, serverSession: _serverSession, ...event }) => event);
		const response = await request('/kanban/work/bridge/events', {
			method: 'POST', base, token,
			body: {
				bridgeId: state.bridgeId,
				machine: state.machine,
				serverSession: scope,
				cursor,
				events,
			},
		});
		const accepted = Number(response.acceptedCursor);
		if (!Number.isSafeInteger(accepted) || accepted < (Number(state.herdrEvents.acknowledgedCursor) || 0) || accepted > cursor) {
			throw new Error('Work event journal returned an invalid accepted cursor');
		}
		await withStateLock(async (current) => {
			current.herdrEvents = acknowledgeHerdrJournal(current.herdrEvents, accepted);
			Object.assign(state, current);
		});
		sent += batch.length;
		if (accepted < cursor) break;
	}
	return sent;
}

export function sameIdentity(expected, actual, kind = 'ask') {
	if (!expected || !actual) return false;
	const keys = kind === 'open' ? ['terminalId', 'paneId', 'agent'] : ['terminalId', 'sessionId', 'paneId', 'agent', 'processId'];
	for (const key of keys) {
		if ((expected[key] ?? null) !== (actual[key] ?? null)) return false;
	}
	if (kind === 'open') {
		for (const key of ['sessionId', 'processId']) if (expected[key] != null && expected[key] !== actual[key]) return false;
		return Boolean(actual.terminalId && actual.paneId && actual.agent);
	}
	return Boolean(actual.sessionId || actual.processId);
}

export async function currentSessionFor(sourceId, state, context, expectedIdentity, getProcessIdentity = processIdentity, resolveResumeHook = nativeResumeHookForPane) {
	const pane = context.snapshot.panes.find((item) =>
		item.pane_id === expectedIdentity?.paneId &&
		item.terminal_id === expectedIdentity?.terminalId &&
		item.agent === expectedIdentity?.agent,
	);
	if (!pane) return null;
	const processId = await getProcessIdentity(pane);
	const resumeHook = await resolveResumeHook(pane, processId);
	const hook = resumeHook || await hookForPane(state, pane, processId);
	const sessionId = hook?.inferredFromResume ? hook.sessionId : pane.agent_session?.value || hook?.sessionId;
	if (sourceIdFor(state.bridgeId, context.serverSession, pane, hook) !== sourceId) return null;
	return {
		sourceId,
		identity: {
			terminalId: pane.terminal_id,
			...(sessionId ? { sessionId } : {}),
			paneId: pane.pane_id,
			agent: pane.agent,
			...(processId ? { processId: String(processId) } : {}),
		},
		agent: pane.agent,
		state: agentState(pane.agent_status),
		connected: pane.agent_status !== 'offline',
	};
}

async function journalClaim(requestId, state, command, status = 'claimed') {
	await withStateLock(async (current) => {
		current.journal[requestId] = {
			status,
			command,
			updatedAt: nowIso(),
		};
		Object.assign(state, current);
	});
}

async function markJournal(requestId, status, state) {
	await withStateLock(async (current) => {
		if (current.journal[requestId]) {
			current.journal[requestId].status = status;
			current.journal[requestId].updatedAt = nowIso();
		}
		Object.assign(state, current);
	});
}

async function markRestorePlan(requestId, state, restore) {
	await withStateLock(async (current) => {
		if (!current.journal[requestId]) throw new Error('Restore request journal is missing');
		current.journal[requestId].restore = restore;
		current.journal[requestId].updatedAt = nowIso();
		Object.assign(state, current);
	});
}

function claimMatches(request, original) {
	if (!request) return true;
	return request.requestId === original.requestId &&
		request.sourceId === original.sourceId &&
		request.kind === original.kind &&
		(request.mode ?? null) === (original.mode ?? null) &&
		(request.purpose ?? null) === (original.purpose ?? null) &&
		(request.message ?? null) === (original.message ?? null) &&
		sameIdentity(original.identity, request.identity, original.kind);
}

async function claimForCommand(command, state, { base, token, request }) {
	const result = await request('/kanban/work/bridge/claim', {
		method: 'POST', base, token,
		body: { requestId: command.requestId, bridgeId: state.bridgeId },
	});
	const claimed = result.command || command;
	if (!claimMatches(claimed, command)) throw new Error('Claim returned a different command identity');
	if (result.session?.identity) {
		const sameResumeSession = command.kind === 'open' && command.mode === 'resume' &&
			command.identity?.agent === result.session.identity.agent &&
			command.identity?.sessionId && command.identity.sessionId === result.session.identity.sessionId;
		if (!sameResumeSession && !sameIdentity(command.identity, result.session.identity, command.kind)) throw new Error('Claimed session identity changed');
	}
	return claimed;
}

function startClaimRenewal(command, state, { base, token, request }, interval = 20_000) {
	let failure = null;
	let pending = Promise.resolve();
	const timer = setInterval(() => {
		pending = pending.then(async () => {
			if (failure) return;
			try { await claimForCommand(command, state, { base, token, request }); }
			catch (error) { failure = error; }
		});
	}, interval);
	timer.unref?.();
	return async () => {
		clearInterval(timer);
		await pending;
		if (failure) throw failure;
	};
}

export async function reconcileInterruptedCommands({ state, base, token, request = apiRequest }) {
	for (const [requestId, entry] of Object.entries(state.journal)) {
		if (entry.status !== 'claimed') continue;
		await request('/kanban/work/bridge/result', {
			method: 'POST', base, token,
			body: { requestId, bridgeId: state.bridgeId, status: 'unknown', error: 'Bridge restarted after claim; command was not retried' },
		}).catch(() => {});
		await markJournal(requestId, 'unknown', state);
	}
}

export async function handleCommand(command, {
	state,
	context,
	base,
	token,
	herdrCommand = herdr,
	request = apiRequest,
	resolveSession = currentSessionFor,
	refreshContext,
	getProcessIdentity = processIdentity,
	resolveTranscript = transcriptFor,
	resolveResumeHook = nativeResumeHookForPane,
	findResumeTarget: resolveResumeTarget = findResumeTarget,
	claimRenewalInterval = 20_000,
} = {}) {
	refreshContext ||= () => getHerdrContext(state.machine);
	if (!command || !['ask', 'open'].includes(command.kind) || !command.requestId || !command.sourceId) return { handled: false, reason: 'invalid-command' };
	if (state.journal[command.requestId]) return { handled: false, reason: 'duplicate' };
	if (command.kind === 'open') return handleOpenCommand(command, {
		state, context, base, token, herdrCommand, request, resolveSession, refreshContext,
		getProcessIdentity, resolveTranscript, resolveResumeHook, resolveResumeTarget,
		claimRenewalInterval,
	});
	const currentContext = await refreshContext();
	const session = await resolveSession(command.sourceId, state, currentContext, command.identity);
	if (!session || !session.connected) return { handled: false, reason: 'disconnected' };
	if (!sameIdentity(command.identity, session.identity, command.kind)) return { handled: false, reason: command.kind === 'ask' && !session.identity?.sessionId && !session.identity?.processId ? 'unsafe-identity' : 'identity-changed' };
	if (command.kind === 'ask' && session.state === 'working') return { handled: false, reason: 'busy-queued' };
	if (command.kind === 'ask' && !command.message?.trim()) return { handled: false, reason: 'empty-message' };

	const claimedCommand = await claimForCommand(command, state, { base, token, request });
	await journalClaim(command.requestId, state, claimedCommand);
	return deliverClaimedCommand(claimedCommand, { state, base, token, herdrCommand, request, resolveSession, refreshContext });
}

async function postOpenResult(command, { state, request, base, token, status, outcome, error }) {
	if (status === 'sent') await markJournal(command.requestId, 'sent', state);
	else await markJournal(command.requestId, status, state);
	try {
		await request('/kanban/work/bridge/result', {
			method: 'POST', base, token,
			body: { requestId: command.requestId, bridgeId: state.bridgeId, status, ...(outcome ? { outcome } : {}), ...(error ? { error } : {}) },
		});
	} catch {
		if (status === 'sent') {
			await markJournal(command.requestId, 'unknown', state);
			return { handled: true, reason: 'unknown' };
		}
	}
	return { handled: true, reason: status === 'sent' ? 'sent' : status, ...(outcome ? { outcome } : {}) };
}

function nativeTargetMatches(command, session) {
	return session?.connected && session.identity?.agent === command.identity?.agent &&
		command.identity?.sessionId && session.identity.sessionId === command.identity.sessionId;
}

async function findCurrentNativeTargets(command, context, state, deps) {
	const targets = [];
	for (const pane of context?.snapshot?.panes || []) {
		if (String(pane.agent || '').toLowerCase() !== command.identity?.agent || pane.agent_status === 'offline') continue;
		const processId = await deps.getProcessIdentity(pane);
		const resumeHook = await deps.resolveResumeHook(pane, processId);
		const hook = resumeHook || await hookForPane(state, pane, processId);
		const sessionId = hook?.inferredFromResume ? hook.sessionId : pane.agent_session?.value || hook?.sessionId;
		if (sessionId !== command.identity?.sessionId) continue;
		targets.push({
			identity: {
				terminalId: pane.terminal_id,
				sessionId,
				paneId: pane.pane_id,
				agent: String(pane.agent).toLowerCase(),
				...(processId ? { processId: String(processId) } : {}),
			},
			state: agentState(pane.agent_status),
			connected: true,
		});
	}
	return targets.sort((a, b) => panePriority(context.snapshot.panes.find((pane) => pane.pane_id === b.identity.paneId) || {}) - panePriority(context.snapshot.panes.find((pane) => pane.pane_id === a.identity.paneId) || {}));
}

async function focusExistingTarget(command, session, { state, request, base, token, herdrCommand, refreshContext, deps }) {
	const latestContext = await refreshContext();
	const latest = command.identity?.sessionId ? await findCurrentNativeTargets(command, latestContext, state, deps) : [];
	if (latest.length > 1) return postOpenResult(command, { state, request, base, token, status: 'failed', error: 'Multiple live panes match this exact native session; no pane was focused' });
	const target = latest[0] || (!command.identity?.sessionId
		? await deps.resolveSession(command.sourceId, state, latestContext, command.identity)
		: null);
	if (!target) {
		return postOpenResult(command, { state, request, base, token, status: 'failed', error: 'The exact live session changed before focus' });
	}
	try {
		await herdrCommand(['agent', 'focus', target.identity.paneId]);
		await claimForCommand(command, state, { base, token, request });
		return postOpenResult(command, { state, request, base, token, status: 'sent', outcome: 'focused' });
	} catch {
		return postOpenResult(command, { state, request, base, token, status: 'unknown', error: 'Herdr did not confirm whether the session was focused' });
	}
}

function parseCreatedLocation(output, kind) {
	const response = parseJsonOutput(output, `Herdr ${kind} create`);
	const result = response?.result;
	const tab = result?.tab || null;
	const pane = result?.root_pane || null;
	if (!tab?.tab_id || !pane?.pane_id || !pane?.terminal_id) throw new Error('Herdr did not return the created tab and root pane IDs');
	return { workspaceId: result?.workspace?.workspace_id || tab.workspace_id, tabId: tab.tab_id, paneId: pane.pane_id, terminalId: pane.terminal_id };
}

async function handleOpenCommand(command, deps) {
	const { state, context, base, token, herdrCommand, request, refreshContext, getProcessIdentity, resolveTranscript, resolveResumeHook, resolveResumeTarget } = deps;
	const mode = command.mode || 'focus';
	if (!['focus', 'resume'].includes(mode) || !command.identity?.agent || command.agent && command.agent !== command.identity.agent) {
		return { handled: false, reason: 'invalid-open-command' };
	}
	const agent = command.identity.agent;
	const sessionId = command.identity.sessionId;
	const inventoryDeps = { getProcessIdentity, resolveTranscript, resolveResumeHook };
	let currentContext;
	try { currentContext = await refreshContext(); }
	catch { return { handled: false, reason: 'herdr-unavailable' }; }
	let matches = sessionId ? await findCurrentNativeTargets(command, currentContext, state, inventoryDeps) : [];
	if (matches.length > 1) return { handled: false, reason: 'ambiguous-native-session' };
	if (mode === 'focus') {
		let current = matches[0];
		if (!current) {
			current = await deps.resolveSession(command.sourceId, state, currentContext, command.identity);
			if (current && (!current.connected || !sameIdentity(command.identity, current.identity, 'open'))) current = null;
		}
		if (!current) return { handled: false, reason: 'disconnected' };
		if (sessionId && !nativeTargetMatches(command, current)) return { handled: false, reason: 'identity-changed' };
		const claimed = await claimForCommand(command, state, { base, token, request });
		await journalClaim(command.requestId, state, claimed);
		return focusExistingTarget(command, current, { ...deps, deps: { ...inventoryDeps, resolveSession: deps.resolveSession } });
	}
	if (!sessionId || !RESUMABLE_AGENTS.has(agent)) return { handled: false, reason: 'unsafe-resume-target' };
	if (matches.length === 1) {
		const claimed = await claimForCommand(command, state, { base, token, request });
		await journalClaim(command.requestId, state, claimed);
		return focusExistingTarget(command, matches[0], { ...deps, deps: { ...inventoryDeps, resolveSession: deps.resolveSession } });
	}
	let target = await resolveResumeTarget(agent, sessionId);
	if (!target) return { handled: false, reason: 'resume-transcript-unavailable' };
	const claimed = await claimForCommand(command, state, { base, token, request });
	await journalClaim(command.requestId, state, claimed);
	const stopClaimRenewal = startClaimRenewal(command, state, { base, token, request }, deps.claimRenewalInterval);
	const requestSuffix = command.requestId.replace(/[^A-Za-z0-9]/g, '').slice(-8);
	const targetLabel = restoreLabel(command.title, command.requestId);
	const initialWorkspaceId = command.workspaceId || null;
	const restore = { phase: 'prepared', agent, sessionId, workspaceId: initialWorkspaceId, label: targetLabel };
	await markRestorePlan(command.requestId, state, restore);
	try {
		currentContext = await refreshContext();
		matches = await findCurrentNativeTargets(command, currentContext, state, inventoryDeps);
		if (matches.length > 1) return postOpenResult(command, { state, request, base, token, status: 'failed', error: 'Multiple live panes match this exact native session; no pane was focused' });
		if (matches.length === 1) return focusExistingTarget(command, matches[0], { ...deps, deps: { ...inventoryDeps, resolveSession: deps.resolveSession } });
		target = await resolveResumeTarget(agent, sessionId);
		if (!target) return postOpenResult(command, { state, request, base, token, status: 'failed', error: 'The exact transcript or its working directory is no longer available' });
		const existingWorkspace = currentContext.snapshot.workspaces.find((workspace) => workspace.workspace_id === initialWorkspaceId);
		let location;
		const priorRestore = state.journal[command.requestId]?.restore || restore;
		const restoredWorkspaceLabel = restoreLabel(`${command.workspace || 'Restored'} · ${command.title || 'Discussion'}`, command.requestId);
		if (priorRestore.paneId && priorRestore.tabId) {
			location = { workspaceId: priorRestore.workspaceId, tabId: priorRestore.tabId, paneId: priorRestore.paneId, terminalId: priorRestore.terminalId };
		} else {
			const matchingTabs = currentContext.snapshot.tabs.filter((tab) => tab.label === targetLabel &&
				(!initialWorkspaceId || tab.workspace_id === initialWorkspaceId));
			if (matchingTabs.length > 1) return postOpenResult(command, { state, request, base, token, status: 'failed', error: 'Multiple restore tabs match this request; no agent was started' });
			if (matchingTabs.length === 1) {
				const tab = matchingTabs[0];
				const pane = currentContext.snapshot.panes.find((candidate) => candidate.tab_id === tab.tab_id);
				if (pane) location = { workspaceId: tab.workspace_id, tabId: tab.tab_id, paneId: pane.pane_id, terminalId: pane.terminal_id };
			}
			if (!location) {
				await markRestorePlan(command.requestId, state, { ...restore, phase: 'creating' });
				const output = existingWorkspace
					? await herdrCommand(['tab', 'create', '--workspace', existingWorkspace.workspace_id, '--cwd', target.cwd, '--label', targetLabel, '--focus'])
					: await herdrCommand(['workspace', 'create', '--cwd', target.cwd, '--label', restoredWorkspaceLabel, '--focus']);
				location = parseCreatedLocation(output, existingWorkspace ? 'tab' : 'workspace');
				await markRestorePlan(command.requestId, state, { ...restore, phase: 'created', ...location });
			}
		}
		if (!location?.paneId || !location?.tabId || !location?.terminalId) throw new Error('Restore tab could not be identified safely');
		const latestContext = await refreshContext();
		const latestPane = latestContext.snapshot.panes.find((pane) => pane.pane_id === location.paneId);
		if (!latestPane || latestPane.terminal_id !== location.terminalId || latestPane.agent) throw new Error('Restore target pane is no longer an empty pane');
		const resumePlan = { phase: 'starting', ...restore, ...location };
		await markRestorePlan(command.requestId, state, resumePlan);
		const agentName = `workrestore-${requestSuffix}`;
		await herdrCommand(['agent', 'start', agentName, '--kind', agent, '--pane', location.paneId, '--timeout', '60000', '--', ...resumeArguments(target)]);
		const startedContext = await refreshContext();
		const started = await findCurrentNativeTargets(command, startedContext, state, inventoryDeps);
		if (started.length !== 1 || started[0].identity.paneId !== location.paneId) {
			return postOpenResult(command, { state, request, base, token, status: 'unknown', error: 'Agent start returned without confirming the exact restored session' });
		}
		await markRestorePlan(command.requestId, state, { ...resumePlan, phase: 'started' });
		await herdrCommand(['agent', 'focus', location.paneId]);
		await claimForCommand(command, state, { base, token, request });
		return postOpenResult(command, { state, request, base, token, status: 'sent', outcome: 'resumed' });
	} catch {
		return postOpenResult(command, { state, request, base, token, status: 'unknown', error: 'Herdr did not confirm whether the saved discussion was resumed' });
	} finally {
		await stopClaimRenewal().catch(() => {});
	}
}

async function deliverClaimedCommand(command, { state, base, token, herdrCommand, request, resolveSession, refreshContext }) {
	let renewedCommand;
	try {
		renewedCommand = await claimForCommand(command, state, { base, token, request });
		await journalClaim(command.requestId, state, renewedCommand);
	} catch {
		await markJournal(command.requestId, 'unknown', state);
		await request('/kanban/work/bridge/result', {
			method: 'POST', base, token,
			body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'unknown', error: 'Claim renewal failed before delivery' },
		}).catch(() => {});
		return { handled: true, reason: 'claim-renewal-unknown' };
	}
	const latestContext = await refreshContext();
	const latest = await resolveSession(command.sourceId, state, latestContext, command.identity);
	if (!latest || !latest.connected || !sameIdentity(command.identity, latest.identity, command.kind)) {
		await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'failed', error: 'Session identity changed after claim' } }).catch(() => {});
		await markJournal(command.requestId, 'failed', state);
		return { handled: true, reason: 'identity-changed-after-claim' };
	}
	if (command.kind === 'ask' && latest.state === 'working') {
		await journalClaim(command.requestId, state, renewedCommand, 'deferred');
		return { handled: true, reason: 'busy-deferred' };
	}
	if (command.kind === 'ask' && latest.state !== 'idle') {
		await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'failed', error: `Agent state is ${latest.state}; no message was sent` } }).catch(() => {});
		await markJournal(command.requestId, 'failed', state);
		return { handled: true, reason: latest.state === 'blocked' ? 'blocked' : 'not-idle-after-claim' };
	}
	let finalCommand;
	try {
		finalCommand = await claimForCommand(renewedCommand, state, { base, token, request });
		await journalClaim(command.requestId, state, finalCommand);
		const finalContext = await refreshContext();
		const finalSession = await resolveSession(command.sourceId, state, finalContext, command.identity);
		if (!finalSession || !finalSession.connected || !sameIdentity(command.identity, finalSession.identity, command.kind)) {
			await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'failed', error: 'Session identity changed immediately before delivery' } });
			await markJournal(command.requestId, 'failed', state);
			return { handled: true, reason: 'identity-changed-before-send' };
		}
		if (command.kind === 'ask' && finalSession.state !== 'idle') {
			if (finalSession.state === 'working') {
				await journalClaim(command.requestId, state, finalCommand, 'deferred');
				return { handled: true, reason: 'busy-deferred' };
			}
			await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'failed', error: `Agent state is ${finalSession.state}; no message was sent` } });
			await markJournal(command.requestId, 'failed', state);
			return { handled: true, reason: finalSession.state === 'blocked' ? 'blocked' : 'not-idle-before-send' };
		}
		const args = finalCommand.kind === 'ask'
			? ['agent', 'prompt', finalSession.identity.paneId, finalCommand.message]
			: ['agent', 'focus', finalSession.identity.paneId];
		await herdrCommand(args);
		await markJournal(command.requestId, 'sent', state);
		await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'sent' } });
		return { handled: true, reason: 'sent' };
	} catch (error) {
		await markJournal(command.requestId, 'unknown', state);
		await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'unknown', error: 'Herdr did not confirm whether the command was delivered' } }).catch(() => {});
		return { handled: true, reason: 'unknown' };
	}
}

async function processDeferredCommands({ state, base, token, request, resolveSession, refreshContext, herdrCommand }) {
	const results = [];
	for (const entry of Object.values(state.journal)) {
		if (entry.status !== 'deferred' || !entry.command) continue;
		let command = entry.command;
		try {
			command = await claimForCommand(command, state, { base, token, request });
			await journalClaim(command.requestId, state, command, 'deferred');
		} catch {
			await markJournal(command.requestId, 'unknown', state);
			await request('/kanban/work/bridge/result', {
				method: 'POST', base, token,
				body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'unknown', error: 'Deferred claim could not be renewed; command was not retried' },
			}).catch(() => {});
			results.push({ handled: true, reason: 'claim-expired-or-unknown' });
			continue;
		}
		const currentContext = await refreshContext();
		const session = await resolveSession(command.sourceId, state, currentContext, command.identity);
		if (!session) continue;
		if (!session.connected || !sameIdentity(command.identity, session.identity, command.kind)) {
			await request('/kanban/work/bridge/result', { method: 'POST', base, token, body: { requestId: command.requestId, bridgeId: state.bridgeId, status: 'failed', error: 'The original session is no longer available' } });
			await markJournal(command.requestId, 'failed', state);
			results.push({ handled: true, reason: 'identity-changed' });
			continue;
		}
		if (session.state === 'working') continue;
		results.push(await deliverClaimedCommand(command, { state, base, token, request, resolveSession, refreshContext, herdrCommand }));
	}
	return results;
}

export async function pollCommands({ state, context, base, token, request = apiRequest, resolveSession = currentSessionFor, refreshContext, herdrCommand = herdr, waitMs = 0 } = {}) {
	refreshContext ||= () => getHerdrContext(state.machine);
	const results = await processDeferredCommands({ state, base, token, request, resolveSession, refreshContext, herdrCommand });
	const wait = Object.values(state.journal).some(entry => entry.status === 'deferred') ? Math.min(waitMs, 3000) : waitMs;
	const response = await request(`/kanban/work/bridge/commands?bridgeId=${encodeURIComponent(state.bridgeId)}${wait ? `&wait=${wait}` : ''}`, { base, token, timeoutMs: Math.max(15_000, wait + 5000) });
	for (const command of Array.isArray(response.commands) ? response.commands : []) {
		results.push(await handleCommand(command, { state, context, base, token, request, resolveSession, refreshContext, herdrCommand }));
	}
	return results;
}

export async function writeHookIdentity(input, {
	paneId = process.env.HERDR_PANE_ID,
	home = HOME,
	getPane = async (id) => {
		const output = await herdr(['pane', 'get', id]);
		return JSON.parse(output)?.result?.pane || null;
	},
	getProcessIdentity = processIdentity,
	getProcessStartedAt = processStartedAt,
	saveHookIdentity = async (entry) => withStateLock(async (state) => {
		state.hookSessions[`${entry.agent}:${entry.sessionId}`] = entry;
	}),
} = {}) {
	const sessionId = input?.session_id || input?.sessionId;
	const transcriptPath = input?.transcript_path || input?.transcriptPath;
	let agent = String(input?.agent || process.env.HERDR_AGENT_KIND || '').toLowerCase();
	if (!agent && typeof transcriptPath === 'string') {
		if (transcriptPath.includes('/.codex/sessions/')) agent = 'codex';
		else if (transcriptPath.includes('/.pi/agent/sessions/')) agent = 'pi';
	}
	if (!safeSessionId(sessionId) || !paneId || !['codex', 'pi'].includes(agent) || typeof transcriptPath !== 'string') {
		throw new Error('Hook input must identify a supported agent session and transcript in a Herdr pane');
	}
	const pane = await getPane(paneId);
	if (!pane || pane.pane_id !== paneId) throw new Error('HERDR_PANE_ID does not match the current Herdr pane');
	if (String(pane.agent || '').toLowerCase() !== agent) throw new Error('Hook agent does not match the current Herdr pane');
	const nativeSessionId = pane.agent_session?.kind === 'id' ? pane.agent_session.value : undefined;
	if (nativeSessionId && nativeSessionId !== sessionId) throw new Error('Hook session ID does not match the current Herdr pane');
	const root = agent === 'codex' ? path.join(home, '.codex', 'sessions') : agent === 'pi' ? path.join(home, '.pi', 'agent', 'sessions') : path.join(home, '.claude', 'projects');
	const resolvedRoot = await realpath(root);
	const resolvedTranscript = await realpath(transcriptPath);
	if (!resolvedTranscript.startsWith(`${resolvedRoot}${path.sep}`) || !await transcriptHasIdentity(agent, resolvedTranscript, sessionId)) {
		throw new Error('Hook transcript path does not match the exact session identity');
	}
	const terminalId = pane.terminal_id || null;
	const processId = await getProcessIdentity({ pane_id: paneId, agent });
	const processStartedAtValue = await getProcessStartedAt(processId);
	if (!terminalId || !processId || !processStartedAtValue) throw new Error('Herdr did not provide a complete current process identity for this hook');
	await saveHookIdentity({
		agent, sessionId, transcriptPath: resolvedTranscript, paneId, terminalId, processId, processStartedAt: processStartedAtValue, registeredAt: nowIso(),
	});
	return { registered: true, paneId, agent, sessionId };
}

export async function registerHookFromStdin(input = process.stdin, maxBytes = 128 * 1024) {
	const chunks = [];
	let bytes = 0;
	for await (const chunk of input) {
		bytes += chunk.length;
		if (bytes > maxBytes) throw new Error('Hook input exceeds size limit');
		chunks.push(chunk);
	}
	const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
	return writeHookIdentity(value);
}

export async function runOnce({
	dryRun = false,
	getContext = getHerdrContext,
	request = apiRequest,
	herdrCommand = herdr,
	notificationCommand = herdr,
	getProcessIdentity = processIdentity,
	resolveTranscript = transcriptFor,
	resolveResumeHook = nativeResumeHookForPane,
	base: suppliedBase,
	token: suppliedToken,
	skipCommandPolling = false,
} = {}) {
	let state;
	if (dryRun) {
		state = await readState();
	} else await withStateLock(async (current) => {
		current.machine = process.env.HERDR_WORK_MACHINE || current.machine || 'Local';
		state = current;
	});
	const context = await getContext(state.machine);
	state.serverSession = context.serverSession;
	if (!dryRun) {
		await withStateLock(async (current) => {
			current.serverSession = context.serverSession;
			Object.assign(state, current);
		});
	}
	const wasBootstrapped = state.bootstrapComplete;
	const existingTranscriptSources = new Set(Object.keys(state.transcripts));
	let hasMore = false;
	const inventory = await buildInventory({ state, context, dryRun, getProcessIdentity, resolveTranscript, resolveResumeHook, onTranscriptBacklog: () => { hasMore = true; } });
	rememberVerifiedPaneIdentities(state, inventory);
	if (dryRun) {
		return { bridgeId: state.bridgeId, machine: state.machine, serverSession: context.serverSession, sessions: inventory.length, transcripts: inventory.filter((session) => session.transcriptAvailable).length, events: inventory.reduce((count, session) => count + session.events.length, 0) };
	}
	const token = suppliedToken || await requireToken();
	const base = suppliedBase || baseUrl();
	const history = await request(`/kanban/work/bridge/history-targets?bridgeId=${encodeURIComponent(state.bridgeId)}`, { token, base });
	reconnectCurrentFallbacks(inventory, history.sessions || []);
	const activeSources = new Set(inventory.flatMap((session) => [session.sourceId, session.reconnectFromSourceId].filter(Boolean)));
	const resumeSessions = await buildResumeCapabilitySessions(history.resumeTargets || [], { activeSources, activeSessions: inventory });
	inventory.push(...resumeSessions);
	for (const session of resumeSessions) activeSources.add(session.sourceId);
	inventory.push(...await recoverOfflineHistory(history.sessions || [], { state, activeSources }));
	const syncResult = await syncInventory(inventory, { state, context, base, token, request });
	if (state.herdrEvents?.events?.length) await syncHerdrEventJournal({ state, context, base, token, request });
	await persistStateChanges(state);
	try { await pollDesktopWorkNotifications(history.notifications, { state, notificationCommand }); }
	catch (error) { process.stderr.write(`${nowIso()} desktop Work notification check failed: ${error.message}\n`); }
	await persistStateChanges(state);
	if (wasBootstrapped && process.env.HERDR_WORK_NOTIFY === '1') {
		const inventoryBySource = new Map(inventory.map((session) => [session.sourceId, session]));
		const sessionByCardId = new Map((syncResult.sessions || []).map((session) => [session.cardId, inventoryBySource.get(session.sourceId)]));
		const notified = new Set(state.notificationEventIds || []);
		for (const addition of syncResult.eventsAdded || []) {
			const session = sessionByCardId.get(addition.cardId);
			const event = addition.event;
			const notificationId = session ? `${session.sourceId}\0${event.id}` : null;
			if (!session || !existingTranscriptSources.has(session.sourceId) || event.kind !== 'reply' || notified.has(notificationId) || notified.has(event.id)) continue;
			notified.add(notificationId);
			state.notificationEventIds = [...notified].slice(-3000);
			await persistStateChanges(state);
			await showReplyNotification(session, notificationCommand);
		}
	}
	if (!skipCommandPolling) {
		await reconcileInterruptedCommands({ state, base, token, request });
		const resolveSession = (sourceId, currentState, currentContext, expectedIdentity) =>
			currentSessionFor(sourceId, currentState, currentContext, expectedIdentity, getProcessIdentity, resolveResumeHook);
		await pollCommands({ state, context, base, token, request, resolveSession, refreshContext: () => getContext(state.machine), herdrCommand });
		await persistStateChanges(state);
	}
	return { bridgeId: state.bridgeId, sessions: inventory.length, hasMore };
}

export async function pollBridgeCommandsOnce({ request = apiRequest, getContext = getHerdrContext, herdrCommand = herdr, waitMs = 0 } = {}) {
	const state = await readState();
	const token = await requireToken();
	const base = baseUrl();
	const context = { serverSession: state.serverSession, snapshot: { panes: [] } };
	await reconcileInterruptedCommands({ state, base, token, request });
	return pollCommands({ state, context, base, token, request, refreshContext: () => getContext(state.machine), herdrCommand, waitMs });
}

export async function linkOfflineHistory(sourceId, sessionId, { request = apiRequest, base, token } = {}) {
	if (!safeSessionId(sessionId) || typeof sourceId !== 'string' || !sourceId || sourceId.length > 200) {
		throw new Error('A valid source ID and session ID are required');
	}
	const state = await readState();
	const resolvedBase = base || baseUrl();
	const resolvedToken = token || await requireToken();
	const result = await request(`/kanban/work/bridge/history-targets?bridgeId=${encodeURIComponent(state.bridgeId)}`, {
		base: resolvedBase, token: resolvedToken,
	});
	const target = result.sessions?.find((item) => item.sourceId === sourceId);
	if (!target || target.identity?.sessionId || !SUPPORTED_TRANSCRIPT_AGENTS.has(target.agent)) {
		throw new Error('This card is not an eligible offline history target');
	}
	const transcript = target.agent === 'claude' ? await findClaudeTranscript(sessionId) : await exactTranscriptSearch(target.agent, sessionId);
	if (!transcript) throw new Error('No local transcript has that exact session identity');
	await withStateLock(async (current) => {
		if (current.bridgeId !== state.bridgeId) throw new Error('Bridge identity changed');
		current.historyLinks[sourceId] = sessionId;
	});
	return { linked: true, sourceId, sessionId };
}

async function run() {
	const argv = process.argv.slice(2);
	const args = new Set(argv);
	if (args.has('--link-history')) {
		const index = argv.indexOf('--link-history');
		if (argv.length !== 3 || index !== 0) throw new Error('Usage: --link-history <source-id> <session-id>');
		process.stdout.write(`${JSON.stringify(await linkOfflineHistory(argv[1], argv[2]))}\n`);
		return;
	}
	if (args.has('--hook')) {
		const result = await registerHookFromStdin();
		process.stdout.write(`${JSON.stringify(result)}\n`);
		return;
	}
	if (args.has('--dry-run')) {
		process.stdout.write(`${JSON.stringify(await runOnce({ dryRun: true }))}\n`);
		return;
	}
	if (args.has('--once')) {
		process.stdout.write(`${JSON.stringify(await runOnce())}\n`);
		return;
	}
	await Promise.all([runCommandLoop({
		pollCycle: () => pollBridgeCommandsOnce({ waitMs: 25_000 }),
		onError: error => process.stderr.write(`${nowIso()} command connection failed: ${error.message}\n`),
	}), runEventDriven({
		runCycle: async () => {
			const result = await runOnce({ skipCommandPolling: true });
			process.stdout.write(`${JSON.stringify({ at: nowIso(), ...result })}\n`);
			return result;
		},
		getPaneIds: async () => {
			const context = await getHerdrContext();
			await withStateLock(async (state) => { state.serverSession = context.serverSession; });
			return context.snapshot.panes.map((pane) => pane.pane_id);
		},
		appendEvent: async (event) => {
			const state = await readState();
			await appendHerdrEvent(state, event);
		},
		socketPath: process.env.HERDR_SOCKET_PATH,
		reconcileMs: LOOP_INTERVAL_MS * 10,
		onError: (error) => process.stderr.write(`${nowIso()} bridge cycle failed: ${error.message}\n`),
	})]);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	run().catch((error) => {
		process.stderr.write(`Herdr bridge failed: ${error.message}\n`);
		process.exitCode = 1;
	});
}
