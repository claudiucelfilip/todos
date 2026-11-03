import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	buildInventory,
	buildResumeCapabilitySessions,
	appendHerdrEvent,
	codexResumeId,
	piResumeTranscriptPath,
	currentSessionFor,
	findClaudeTranscript,
	findAgentProcess,
	handleCommand,
	pollDesktopWorkNotifications,
	pollCommands,
	recoverOfflineHistory,
	reconnectCurrentFallbacks,
	reconcileInterruptedCommands,
	runOnce,
	sameIdentity,
	sourceIdFor,
	syncHerdrEventJournal,
	writeHookIdentity,
} from './herdr-bridge.mjs';
import { createWorkStore } from '../shared/work-store.mjs';
import { findUniqueResumeTranscript } from '../shared/herdr-restore.mjs';
import {
	collectTranscriptEvents,
	parseClaudeRecord,
	parseCodexRecord,
	parsePiRecord,
} from '../shared/herdr-transcripts.mjs';
import {
	acknowledgeHerdrJournal,
	appendHerdrJournal,
	buildHerdrSubscriptions,
	mergeHerdrJournals,
	normalizeHerdrEvent,
	parseHerdrFrames,
	runEventDriven,
	runCommandLoop,
} from '../shared/herdr-events.mjs';

const fallbackTime = '2026-10-26T12:00:00.000Z';

test('Herdr event normalization keeps lifecycle metadata and excludes output, focus, and path data', () => {
	const created = normalizeHerdrEvent({ event: 'pane_agent_detected', data: {
		type: 'pane_agent_detected', pane_id: 'w1:p3', workspace_id: 'w1', agent: 'codex',
		pane: { pane_id: 'w1:p3', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-3', agent: 'codex', agent_session: { kind: 'id', value: 'stale-session' }, foreground_cwd: '/private/project' },
	} }, { id: 'evt-1', at: fallbackTime, verifiedPane: { paneId: 'w1:p3', terminalId: 'term-3', agent: 'codex', sessionId: 'session-3', tabId: 'w1:t1', workspaceId: 'w1' } });
	assert.deepEqual(created, {
		id: 'evt-1', at: fallbackTime, type: 'pane_agent_detected',
		workspaceId: 'w1', tabId: 'w1:t1', paneId: 'w1:p3', terminalId: 'term-3', agent: 'codex', sessionId: 'session-3', data: {},
	});
	assert.equal(normalizeHerdrEvent({ event: 'pane_output_changed', data: { type: 'pane_output_changed', revision: 5 } }), null);
	assert.equal(normalizeHerdrEvent({ event: 'pane_focused', data: { type: 'pane_focused' } }), null);
	const renamed = normalizeHerdrEvent({ event: 'pane_updated', data: {
		type: 'pane_updated', pane: { pane_id: 'w1:p3', workspace_id: 'w1', tab_id: 'w1:t1', label: 'Renamed pane', agent: 'codex' },
	} }, { id: 'evt-rename', at: fallbackTime, verifiedPane: { paneId: 'w1:p3', terminalId: 'term-3', agent: 'codex', sessionId: 'session-3', tabId: 'w1:t1', workspaceId: 'w1' } });
	assert.equal(renamed.data.label, 'Renamed pane');
	const closed = normalizeHerdrEvent({ event: 'pane_closed', data: { type: 'pane_closed', pane_id: 'w1:p3', workspace_id: 'w1' } }, {
		id: 'evt-2', at: fallbackTime, verifiedPane: { paneId: 'w1:p3', terminalId: 'term-3', agent: 'codex', sessionId: 'session-3', tabId: 'w1:t1', workspaceId: 'w1' },
	});
	assert.equal(closed.sessionId, 'session-3');
	assert.equal(closed.terminalId, 'term-3');
	assert.equal(JSON.stringify(closed).includes('/private/project'), false);
});

test('Herdr lifecycle replay has at-least-once IDs because frames have no source sequence', () => {
	const frame = { event: 'workspace_updated', data: { type: 'workspace_updated', workspace: { workspace_id: 'w1' } } };
	const first = normalizeHerdrEvent(frame, { at: fallbackTime });
	const replay = normalizeHerdrEvent(frame, { at: fallbackTime });
	assert.notEqual(first.id, replay.id);
});

test('Herdr event data is restricted to the server allowlist for each lifecycle type', () => {
	const context = { at: fallbackTime, verifiedPane: { paneId: 'w1:p1', terminalId: 'term-1', agent: 'codex', sessionId: 'sid-1', tabId: 'w1:t1', workspaceId: 'w1' } };
	assert.deepEqual(normalizeHerdrEvent({ event: 'workspace_updated', data: { type: 'workspace_updated', workspace: { workspace_id: 'w1', label: 'Workspace' } } }, context).data, {});
	assert.deepEqual(normalizeHerdrEvent({ event: 'pane_agent_status_changed', data: { type: 'pane_agent_status_changed', agent_status: 'working', pane: { pane_id: 'w1:p1', label: 'Ignored' } } }, context).data, { agentStatus: 'working' });
	assert.deepEqual(normalizeHerdrEvent({ event: 'pane_moved', data: { type: 'pane_moved', previous_pane_id: 'w1:p0', previous_tab_id: 'w1:t0', previous_workspace_id: 'w0', pane: { pane_id: 'w1:p1', label: 'Ignored' } } }, context).data, {
		previousPaneId: 'w1:p0', previousTabId: 'w1:t0', previousWorkspaceId: 'w0',
	});
});

test('Herdr event journal survives merges, acknowledges atomically, and stays bounded', () => {
	let journal = appendHerdrJournal({}, { id: 'one', at: fallbackTime, type: 'pane_created', paneId: 'p1', data: {} });
	journal = appendHerdrJournal(journal, { id: 'two', at: fallbackTime, type: 'pane_closed', paneId: 'p1', data: {} });
	assert.equal(journal.nextCursor, 2);
	assert.deepEqual(mergeHerdrJournals(journal, journal).events.map(event => event.id), ['one', 'two']);
	const ack = acknowledgeHerdrJournal(journal, 1);
	assert.equal(ack.acknowledgedCursor, 1);
	assert.deepEqual(ack.events.map(event => event.id), ['two']);
	const stale = mergeHerdrJournals(ack, journal);
	assert.deepEqual(stale.events.map(event => event.id), ['two']);
	assert.equal(stale.acknowledgedCursor, 1);
	const bounded = appendHerdrJournal({}, { id: 'huge', at: fallbackTime, type: 'pane_created', data: { value: 'x'.repeat(2000) } }, { maxBytes: 256 });
	assert.equal(bounded.events.length, 1);
	assert.equal(bounded.events[0].type, 'event_journal_gap');
	assert.deepEqual(bounded.events[0].data, { fromCursor: 1, toCursor: 1, count: 1 });
	assert.equal(bounded.nextCursor, 2);
	const scoped = appendHerdrJournal({}, { id: 'oversized', at: fallbackTime, type: 'pane_created', serverSession: 'server-a', data: { value: 'x'.repeat(2000) } }, { maxBytes: 256 });
	assert.equal(scoped.events[0].serverSession, 'server-a');
});

test('event batches post only normalized metadata and acknowledge the accepted cursor', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-event-journal-sync-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const stateFile = path.join(directory, 'bridge.json');
	const previousStatePath = process.env.HERDR_WORK_STATE;
	process.env.HERDR_WORK_STATE = stateFile;
	const state = {
		bridgeId: 'bridge-a', machine: 'Local',
		herdrEvents: appendHerdrJournal({}, { id: 'event-a', at: fallbackTime, type: 'pane_created', workspaceId: 'w1', tabId: 'w1:t1', paneId: 'w1:p1', terminalId: 'term', agent: 'codex', sessionId: 'sid', data: {} }),
	};
	await writeFile(stateFile, JSON.stringify({ version: 1, ...state, journal: {}, transcripts: {}, historyLinks: {}, hookSessions: {}, notificationEventIds: [] }));
	t.after(() => { if (previousStatePath === undefined) delete process.env.HERDR_WORK_STATE; else process.env.HERDR_WORK_STATE = previousStatePath; });
	let received;
	const count = await syncHerdrEventJournal({
		state, context: { serverSession: 'server-a' }, base: 'http://127.0.0.1', token: 'test-token',
		request: async (route, options) => {
			assert.equal(route, '/kanban/work/bridge/events');
			received = options.body;
			return { acceptedCursor: options.body.cursor, added: 1 };
		},
	});
	assert.equal(count, 1);
	assert.equal(received.cursor, 1);
	assert.deepEqual(received.events[0], { id: 'event-a', at: fallbackTime, type: 'pane_created', workspaceId: 'w1', tabId: 'w1:t1', paneId: 'w1:p1', terminalId: 'term', agent: 'codex', sessionId: 'sid', data: {} });
	assert.equal(state.herdrEvents.acknowledgedCursor, 1);
	assert.equal(state.herdrEvents.events.length, 0);
});

test('event journal posts interleaved server scopes as contiguous cursor prefixes', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-event-scope-sync-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const stateFile = path.join(directory, 'bridge.json');
	const previousStatePath = process.env.HERDR_WORK_STATE;
	process.env.HERDR_WORK_STATE = stateFile;
	t.after(() => { if (previousStatePath === undefined) delete process.env.HERDR_WORK_STATE; else process.env.HERDR_WORK_STATE = previousStatePath; });
	let herdrEvents = {};
	for (const [id, serverSession] of [['a1', 'A'], ['b2', 'B'], ['a3', 'A']]) {
		herdrEvents = appendHerdrJournal(herdrEvents, { id, at: fallbackTime, type: 'workspace_created', serverSession, workspaceId: `w-${id}`, data: {} });
	}
	const state = { bridgeId: 'bridge-a', machine: 'Local', serverSession: 'C', herdrEvents };
	await writeFile(stateFile, JSON.stringify({ version: 1, ...state, journal: {}, transcripts: {}, historyLinks: {}, hookSessions: {}, notificationEventIds: [] }));
	const batches = [];
	await syncHerdrEventJournal({
		state, context: { serverSession: 'C' }, base: 'http://127.0.0.1', token: 'test-token',
		request: async (_route, options) => { batches.push(options.body); return { acceptedCursor: options.body.cursor, added: options.body.events.length }; },
	});
	assert.deepEqual(batches.map(batch => [batch.serverSession, batch.cursor, batch.events.map(event => event.id)]), [
		['A', 1, ['a1']], ['B', 2, ['b2']], ['A', 3, ['a3']],
	]);
});

test('Herdr subscriptions omit output and focus triggers and include each current pane status', () => {
	const subscriptions = buildHerdrSubscriptions(['w1:p1', 'w1:p2', 'w1:p1']);
	assert.equal(subscriptions.some(item => item.type === 'pane.output_matched' || item.type === 'pane.focused' || item.type === 'workspace_focused' || item.type === 'tab_focused'), false);
	assert.equal(subscriptions.filter(item => item.type === 'pane.agent_status_changed').length, 2);
	assert.ok(subscriptions.some(item => item.type === 'pane.created'));
	assert.ok(subscriptions.some(item => item.type === 'pane.updated'));
	assert.ok(subscriptions.some(item => item.type === 'layout.updated'));
});

test('Herdr event stream framing handles split frames and preserves a partial line', () => {
	const first = parseHerdrFrames('', '{"id":"sub","result":{"type":"subscription_started"}}\n{"event"');
	assert.equal(first.messages.length, 1);
	const next = parseHerdrFrames(first.buffer, ':"pane_created","data":{"type":"pane_created"}}\n');
	assert.equal(next.messages[0].event, 'pane_created');
});

test('event-driven capture debounces inventory refresh and resubscribes after new panes', async () => {
	const controller = new AbortController();
	const subscriptions = [];
	const captured = [];
	let cycles = 0;
	let polls = 0;
	const done = runEventDriven({
		runCycle: async () => { cycles++; },
		pollCycle: async () => { polls++; },
		getPaneIds: async () => [cycles > 0 ? 'w1:p2' : 'w1:p1'],
		subscribe: options => {
			subscriptions.push(options);
			return { close() {} };
		},
		appendEvent: async event => captured.push(event.type),
		signal: controller.signal,
		debounceMs: 2,
		reconcileMs: 60_000,
		pollMs: 20,
		sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
	});
	await new Promise(resolve => setTimeout(resolve, 10));
	subscriptions[0].onEvent({ id: 'pane-new', type: 'pane_created' });
	await new Promise(resolve => setTimeout(resolve, 150));
	controller.abort();
	await done;
	assert.deepEqual(captured, ['pane_created']);
	assert.ok(cycles >= 2);
	assert.ok(polls >= 1, 'command polling stays independent of full inventory reconciliation');
	assert.ok(subscriptions.some(item => item.paneIds.includes('w1:p2')));
});

test('pane label is preferred for the tracked session title', async () => {
	const identity = { terminalId: 'term', sessionId: 'sid', paneId: 'w1:p1', agent: 'codex' };
	const context = fixtureContext(identity);
	context.snapshot.panes[0].label = 'Todos work label';
	context.snapshot.panes[0].terminal_title_stripped = 'shell title';
	const inventory = await buildInventory({
		state: { bridgeId: 'bridge', machine: 'Local', transcripts: {}, hookSessions: {}, historyLinks: {}, verifiedPaneIdentities: {} },
		context,
		getProcessIdentity: async () => null,
		resolveTranscript: async () => null,
		resolveResumeHook: async () => null,
	});
	assert.equal(inventory[0].title, 'Todos work label');
});

function codexRecord(ordinal, id, role, text, timestamp = fallbackTime) {
	return JSON.stringify({
		type: 'response_item', ordinal, timestamp,
		payload: {
			type: 'message', id, role,
			...(role === 'assistant' ? { phase: 'final_answer' } : {}),
			content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
		},
	});
}

test('terminal formatting in any transcript cannot reject the complete bridge inventory', async t => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'herdr-control-text-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const work = createWorkStore({ file: path.join(dir, 'work.json'), now: () => new Date(fallbackTime) });
	const text = 'Before \u001b[2mdim\u001b[22m\ttext\nline\r\nend\u0000\u0007\u0008\u000b\u000c\u000e\u001f\u007f';
	const expected = 'Before dim\ttext\nline\r\nend';
	const parsers = {
		claude: role => parseClaudeRecord({ type: role, uuid: `claude-${role}`, timestamp: fallbackTime, message: { role, content: [{ type: 'text', text }], stop_reason: 'end_turn' } }),
		codex: role => parseCodexRecord(JSON.parse(codexRecord(1, `codex-${role}`, role, text))),
		pi: role => parsePiRecord({ type: 'message', id: `pi-${role}`, timestamp: fallbackTime, message: { role, content: [{ type: 'text', text }], stopReason: 'stop' } }),
	};
	const sessions = Object.entries(parsers).map(([agent, parse]) => ({
		sourceId: agent, identity: { paneId: `${agent}-pane`, terminalId: `${agent}-terminal`, agent },
		workspace: 'Local', tab: 'Work', title: agent, agent, state: 'idle', connected: true,
		transcriptAvailable: true, askEnabled: true, events: ['user', 'assistant'].map(parse),
	}));
	const payload = { bridgeId: 'control-test', machine: 'Local', serverSession: 'server', completeInventory: true, sessions };
	work.sync({ ...payload, sessions: sessions.map(s => ({ ...s, events: [] })) });
	const result = work.sync(payload);
	assert.equal(result.sessions.length, 3);
	for (const session of result.sessions) {
		assert.equal(session.connected, true);
		assert.equal(session.latestRequest, expected);
		assert.equal(session.summary, expected);
		assert.equal(session.unread, 1);
	}
	assert.equal(work.sync(payload).eventsAdded.length, 0, 'sanitized replay keeps stable event identity');
});

test('a pending Claude reply saved before cleanup is safe when it settles', async t => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'herdr-pending-controls-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'transcript.jsonl');
	await writeFile(file, '');
	const pending = { id: 'saved-reply', kind: 'reply', text: '\u001b[2mSaved reply\u001b[22m', at: fallbackTime, links: [] };
	const result = await collectTranscriptEvents('claude', file, { sourceId: 'saved', previousState: { offset: 0 }, pendingAssistant: pending, settled: true });
	assert.equal(result.events[0].text, 'Saved reply');
	assert.equal(result.events[0].id, pending.id);
	assert.equal(result.pendingAssistant, null);
	assert.equal(pending.text, '\u001b[2mSaved reply\u001b[22m', 'cleanup does not mutate the saved cursor');
});

test('recovers recent local history for a known offline session without a Herdr pane', async t => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'todos-work-history-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'transcript.jsonl');
	await writeFile(file, [
		codexRecord(1, 'user-1', 'user', 'Discuss tracking projects in Todos.'),
		codexRecord(2, 'reply-1', 'assistant', 'Use a Work room with connected cards.'),
		...Array.from({ length: 2500 }, (_, index) => JSON.stringify({ type: 'event_msg', ordinal: index + 3, payload: { text: 'unrelated output'.repeat(5) } })),
	].join('\n') + '\n');
	const identity = { sessionId: 'trusted-session', agent: 'codex', paneId: 'w1:p1', terminalId: 'terminal-1' };
	const target = { sourceId: 'trusted-source', identity, agent: 'codex', workspace: 'Local', tab: 'todos', title: 'Tracking projects' };
	const state = { transcripts: {} };
	const recovered = await recoverOfflineHistory([target], { state, findTranscript: async () => file });
	assert.equal(recovered.length, 1);
	assert.equal(recovered[0].connected, false);
	assert.equal(recovered[0].askEnabled, false);
	assert.deepEqual(recovered[0].events.map((event) => event.text), ['Discuss tracking projects in Todos.', 'Use a Work room with connected cards.']);
	assert.deepEqual(await recoverOfflineHistory([{ ...target, agent: 'pi' }], { state, findTranscript: async () => file }), []);
	assert.deepEqual(await recoverOfflineHistory([target], { state, activeSources: new Set(['trusted-source']), findTranscript: async () => file }), []);
	const older = { ...target, identity: { ...identity, sessionId: undefined } };
	assert.deepEqual(await recoverOfflineHistory([older], { state, findTranscript: async () => file }), []);
	state.historyLinks = { 'trusted-source': 'trusted-session' };
	assert.equal((await recoverOfflineHistory([older], { state, findTranscript: async (agent, id) => id === 'trusted-session' ? file : null })).length, 1);
	const linkedRecovered = await recoverOfflineHistory([older], { state, findTranscript: async (agent, id) => id === 'trusted-session' ? file : null });
	assert.equal(linkedRecovered[0].identity.sessionId, 'trusted-session', 'a previously verified local link can safely adopt the exact native ID');
});

test('transcript lookup rejects duplicate exact IDs instead of selecting the first project or CWD', async (t) => {
	const home = await mkdtemp(path.join(os.tmpdir(), 'herdr-resume-duplicates-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	const sessionId = 'duplicate-native-session';
	for (const [agent, root, name, row] of [
		['codex', path.join(home, '.codex/sessions'), (folder) => `rollout-${folder}-${sessionId}.jsonl`, (cwd) => JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } })],
		['pi', path.join(home, '.pi/agent/sessions'), (folder) => path.join(folder, `_${sessionId}.jsonl`), (cwd) => JSON.stringify({ type: 'session', id: sessionId, cwd })],
	]) {
		for (const [index, cwd] of ['/project-a', '/project-b'].entries()) {
			const folder = path.join(root, `folder-${index}`);
			await mkdir(folder, { recursive: true });
			await writeFile(path.join(folder, path.basename(name(String(index)))), `${row(cwd)}\n`);
		}
		assert.equal(await findUniqueResumeTranscript(agent, sessionId, { home }), null);
	}
	for (const [index, cwd] of ['/project-a', '/project-b'].entries()) {
		const project = path.join(home, '.claude/projects', `project-${index}`);
		await mkdir(project, { recursive: true });
		await writeFile(path.join(project, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', sessionId, cwd })}\n`);
	}
	assert.notEqual(await findClaudeTranscript(sessionId, path.join(home, '.claude')), null, 'history import keeps its current first-match lookup');
	assert.equal(await findUniqueResumeTranscript('claude', sessionId, { home }), null);
});

test('resume capability refresh skips an exact native session already active under a new source ID', async () => {
	const target = { sourceId: 'old-source', agent: 'codex', identity: { sessionId: 'native-session', agent: 'codex' }, workspace: 'Todos', tab: 'Work', title: 'Saved discussion', transcriptAvailable: true };
	const findTarget = async () => ({ agent: 'codex', sessionId: 'native-session', transcriptPath: '/verified/session.jsonl', cwd: '/verified/project' });
	const refreshed = await buildResumeCapabilitySessions([target], { findTarget });
	assert.equal(refreshed.length, 1);
	assert.equal(refreshed[0].resumeEnabled, true);
	const active = await buildResumeCapabilitySessions([target], {
		findTarget,
		activeSessions: [{ sourceId: 'new-source', agent: 'codex', identity: target.identity, connected: true }],
	});
	assert.deepEqual(active, []);
});

test('Pi history remains available but resume stays disabled even with an injected exact target', async () => {
	const target = { sourceId: 'pi-old-source', agent: 'pi', identity: { sessionId: 'pi-native-session', agent: 'pi' }, title: 'Pi discussion', transcriptAvailable: true };
	let targetLookups = 0;
	const refreshed = await buildResumeCapabilitySessions([target], {
		findTarget: async () => { targetLookups++; return { agent: 'pi', sessionId: 'pi-native-session', transcriptPath: '/verified/pi.jsonl', cwd: '/verified/project' }; },
	});
	assert.equal(refreshed.length, 1);
	assert.equal(refreshed[0].resumeEnabled, false);
	assert.match(refreshed[0].resumeDisabledReason, /Pi cannot yet be safely reopened/);
	assert.equal(targetLookups, 0);
});

test('live Pi history and focus remain available while offline resume is gated', async (t) => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'todos-work-pi-live-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'pi-session.jsonl');
	await writeFile(file, [
		JSON.stringify({ type: 'session', id: 'pi-native-session', cwd: dir }),
		JSON.stringify({ type: 'message', id: 'pi-user-1', timestamp: fallbackTime, message: { role: 'user', content: [{ type: 'text', text: 'Remember this test token.' }] } }),
		JSON.stringify({ type: 'message', id: 'pi-reply-1', timestamp: fallbackTime, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'READY.' }] } }),
	].join('\n') + '\n');
	const identity = { terminalId: 'pi-term', sessionId: 'pi-native-session', paneId: 'w1:p1', agent: 'pi' };
	const context = fixtureContext(identity, 'idle');
	const [session] = await buildInventory({
		state: { bridgeId: 'bridge-test', transcripts: {}, hookSessions: {}, historyLinks: {} },
		context, getProcessIdentity: async () => null, resolveResumeHook: async () => null,
		resolveTranscript: async () => file,
	});
	assert.equal(session.connected, true);
	assert.equal(session.transcriptAvailable, true);
	assert.equal(session.resumeEnabled, false);
	assert.deepEqual(session.events.map(event => event.text), ['Remember this test token.', 'READY.']);

	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', hookSessions: {}, transcripts: {}, journal: {}, notificationEventIds: [], bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const command = { requestId: 'pi-focus-live-12345678', sourceId: 'saved-pi', kind: 'open', mode: 'focus', agent: 'pi', identity };
	const calls = [];
	const result = await handleCommand(command, {
		state, context, refreshContext: async () => context, getProcessIdentity: async () => 101,
		resolveResumeHook: async () => null, resolveTranscript: async () => file,
		request: async route => route.endsWith('/claim') ? { command: { ...command, status: 'claimed' } } : {},
		herdrCommand: async args => calls.push(args),
	});
	assert.equal(result.outcome, 'focused');
	assert.deepEqual(calls, [['agent', 'focus', 'w1:p1']]);
});

test('Pi resume commands are rejected before claim or launch', async () => {
	const command = { requestId: 'pi-resume-blocked-1234', sourceId: 'saved-pi', kind: 'open', mode: 'resume', agent: 'pi', identity: { terminalId: 'old', sessionId: 'pi-native-session', paneId: 'old-pane', agent: 'pi' } };
	const state = { bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', journal: {} };
	const context = { serverSession: 'test', snapshot: { workspaces: [], tabs: [], panes: [], agents: [], layouts: [] } };
	let sideEffects = 0;
	const result = await handleCommand(command, {
		state, context, refreshContext: async () => context, getProcessIdentity: async () => null,
		resolveResumeHook: async () => null, resolveTranscript: async () => null,
		findResumeTarget: async () => ({ agent: 'pi', sessionId: 'pi-native-session', transcriptPath: '/verified/pi.jsonl', cwd: '/verified/project' }),
		request: async () => { sideEffects++; return {}; }, herdrCommand: async () => { sideEffects++; },
	});
	assert.deepEqual(result, { handled: false, reason: 'unsafe-resume-target' });
	assert.equal(sideEffects, 0);
});

test('offline history recovery keeps the newest forty genuine events', async (t) => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'todos-work-history-cap-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'transcript.jsonl');
	const rows = [];
	for (let index = 1; index <= 45; index++) {
		rows.push(codexRecord(index * 2, `user-${index}`, 'user', `User turn ${index}.`));
		rows.push(codexRecord(index * 2 + 1, `reply-${index}`, 'assistant', `Assistant reply ${index}.`));
	}
	await writeFile(file, `${rows.join('\n')}\n`);
	const target = { sourceId: 'tail-source', agent: 'codex', identity: { sessionId: 'tail-session', agent: 'codex' }, workspace: 'Todos', tab: 'Work', title: 'History tail' };
	const [recovered] = await recoverOfflineHistory([target], { state: { transcripts: {} }, findTranscript: async () => file });
	assert.equal(recovered.events.length, 40);
	assert.equal(recovered.events[0].text, 'User turn 26.');
	assert.equal(recovered.events.at(-1).text, 'Assistant reply 45.');
});

function fixtureContext(identity, state = 'idle') {
	return {
		serverSession: 'stable-herdr-server-session',
		identity,
		snapshot: {
			version: '0.9.3', protocol: 22,
			workspaces: [{ workspace_id: 'w1', label: 'Local' }],
			tabs: [{ tab_id: 'w1:t1', label: 'Discussion' }],
			panes: [{
				pane_id: identity.paneId,
				workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: identity.terminalId,
				agent: identity.agent, agent_status: state, agent_session: { kind: 'id', value: identity.sessionId },
				terminal_title_stripped: 'Bridge fixture', terminal_title: 'Bridge fixture',
			}],
			agents: [], layouts: [],
		},
	};
}

function inMemoryWorkRequest(work) {
	return async (route, options = {}) => {
		const url = new URL(route, 'http://todos.test');
		const body = options.body || {};
		if (url.pathname.endsWith('/bridge/sync')) return { ok: true, ...work.sync(body) };
		if (url.pathname.endsWith('/bridge/commands')) return work.commands(url.searchParams.get('bridgeId'));
		if (url.pathname.endsWith('/bridge/history-targets')) return { sessions: work.bridgeHistoryTargets(url.searchParams.get('bridgeId')) };
		if (url.pathname.endsWith('/bridge/claim')) return work.claim(body);
		if (url.pathname.endsWith('/bridge/result')) return work.result(body);
		throw new Error(`Unexpected fake Work API route: ${url.pathname}`);
	};
}

test('Claude parser includes real prompts and final text, excluding thinking and tool results', () => {
	const user = parseClaudeRecord({
		type: 'user', uuid: 'u1', timestamp: fallbackTime,
		message: { role: 'user', content: 'Please check [this](https://example.test/item).' },
	}, { sourceId: 's', fallbackTime });
	const final = parseClaudeRecord({
		type: 'assistant', uuid: 'a1', timestamp: fallbackTime,
		message: { role: 'assistant', stop_reason: 'end_turn', content: [
			{ type: 'thinking', thinking: 'private reasoning' },
			{ type: 'text', text: 'The check is complete.' },
		] },
	}, { sourceId: 's', fallbackTime });
	const intermediate = parseClaudeRecord({
		type: 'assistant', uuid: 'a2', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: 'not final' }] },
	}, { sourceId: 's', fallbackTime });
	const toolResult = parseClaudeRecord({
		type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', content: 'tool output' }] },
	}, { sourceId: 's', fallbackTime });
	assert.equal(user.kind, 'user');
	assert.deepEqual(user.links, [{ title: 'this', url: 'https://example.test/item' }]);
	assert.equal(final.kind, 'reply');
	assert.equal(final.text, 'The check is complete.');
	assert.equal(intermediate, null);
	assert.equal(toolResult, null);
});

test('Claude incomplete assistant text is buffered until the user turn or an idle settle', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-claude-turn-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'claude.jsonl');
	const record = (uuid, text, stop_reason) => JSON.stringify({
		type: 'assistant', uuid, timestamp: fallbackTime,
		message: { role: 'assistant', ...(stop_reason === undefined ? {} : { stop_reason }), content: [{ type: 'text', text }] },
	});
	const user = JSON.stringify({ type: 'user', uuid: 'next-user', timestamp: fallbackTime, message: { role: 'user', content: 'Next prompt' } });
	await writeFile(file, `${record('partial-1', 'An intermediate answer.', null)}\n${record('partial-2', 'The actual final answer.', undefined)}\n`);
	let turn = await collectTranscriptEvents('claude', file, { sourceId: 'claude-session', fallbackTime });
	assert.deepEqual(turn.events, []);
	assert.equal(turn.pendingAssistant.text, 'The actual final answer.');
	await appendFile(file, `${user}\n`);
	turn = await collectTranscriptEvents('claude', file, { sourceId: 'claude-session', fallbackTime, previousState: turn, pendingAssistant: turn.pendingAssistant });
	assert.deepEqual(turn.events.map((event) => [event.kind, event.text]), [['reply', 'The actual final answer.'], ['user', 'Next prompt']]);

	const settleFile = path.join(directory, 'settled.jsonl');
	await writeFile(settleFile, `${record('settled', 'Settled final text.', null)}\n`);
	const settled = await collectTranscriptEvents('claude', settleFile, { sourceId: 'claude-session', fallbackTime, settled: true });
	assert.deepEqual(settled.events.map((event) => event.text), ['Settled final text.']);
});

test('assistant needs-you tagging uses explicit action wording in the final paragraph only', () => {
	const event = parseCodexRecord({
		type: 'response_item', ordinal: 21, timestamp: fallbackTime,
		payload: { type: 'message', id: 'action-needed', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'The build passed.\n\nPlease approve the deployment before I continue. See https://example.test/review?stage=ready.' }] },
	}, { sourceId: 's', fallbackTime });
	assert.equal(event.kind, 'reply');
	assert.equal(event.needsYou, true);
	const rhetorical = parseCodexRecord({
		type: 'response_item', ordinal: 22, timestamp: fallbackTime,
		payload: { type: 'message', id: 'rhetorical', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Would you look at this URL? https://example.test/path?can=you&approve=false' }] },
	}, { sourceId: 's', fallbackTime });
	assert.equal(rhetorical.kind, 'reply');
	assert.equal(rhetorical.needsYou, undefined);
	const earlierParagraph = parseCodexRecord({
		type: 'response_item', ordinal: 23, timestamp: fallbackTime,
		payload: { type: 'message', id: 'early-action', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Please approve the plan.\n\nThe work is complete.' }] },
	}, { sourceId: 's', fallbackTime });
	assert.equal(earlierParagraph.needsYou, undefined);
});

test('Codex parser accepts final output and user text, excluding reasoning and tool rows', () => {
	const final = parseCodexRecord({
		type: 'response_item', ordinal: 4, timestamp: fallbackTime,
		payload: { type: 'message', id: 'c1', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Finished.' }] },
	}, { sourceId: 's', fallbackTime });
	const user = parseCodexRecord({
		type: 'response_item', ordinal: 5,
		payload: { type: 'message', id: 'c2', role: 'user', content: [{ type: 'input_text', text: 'User prompt.' }, { type: 'output_text', text: 'Additional prompt context.' }] },
	}, { sourceId: 's', fallbackTime });
	assert.equal(final.text, 'Finished.');
	assert.equal(user.text, 'User prompt.\nAdditional prompt context.');
	assert.equal(parseCodexRecord(JSON.parse(codexRecord(6, 'rules', 'user', '# AGENTS.md instructions\nPrivate setup details')), { sourceId: 's' }), null);
	assert.equal(parseCodexRecord(JSON.parse(codexRecord(7, 'image', 'user', '<image name=[Image #1] path="/private/screenshot.png"> </image> Fix the menu.')), { sourceId: 's' }).text, '[image] Fix the menu.');
	assert.equal(parseCodexRecord({ type: 'response_item', payload: { type: 'message', id: 'legacy', role: 'assistant', phase: 'final', content: [{ type: 'output_text', text: 'Legacy final.' }] } }, { sourceId: 's' }).text, 'Legacy final.');
	assert.equal(parseCodexRecord({ type: 'response_item', payload: { type: 'reasoning', summary: 'secret' } }, { sourceId: 's' }), null);
	assert.equal(parseCodexRecord({ type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'progress' }] } }, { sourceId: 's' }), null);
	assert.equal(parseCodexRecord({ type: 'response_item', payload: { type: 'custom_tool_call', input: { text: 'secret' } } }, { sourceId: 's' }), null);
});

test('Pi parser keeps final text only and excludes thinking and tool calls', () => {
	const final = parsePiRecord({
		type: 'message', id: 'p1', timestamp: fallbackTime,
		message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Pi finished.' }] },
	}, { sourceId: 's', fallbackTime });
	assert.equal(final.text, 'Pi finished.');
	assert.equal(parsePiRecord({ type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'intermediate' }] } }, { sourceId: 's' }), null);
	assert.equal(parsePiRecord({ type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', text: 'secret' }] } }, { sourceId: 's' }), null);
});

test('transcript reader keeps incomplete trailing JSON for the next poll', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-transcript-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'transcript.jsonl');
	const first = JSON.stringify({ type: 'response_item', ordinal: 1, payload: { type: 'message', role: 'user', content: [{ type: 'output_text', text: 'prompt' }] } });
	await writeFile(file, `${first}\n{"type":"response_item"`);
	const initial = await collectTranscriptEvents('codex', file, { sourceId: 's', fallbackTime });
	assert.equal(initial.events.length, 1);
	await writeFile(file, `${first}\n{"type":"response_item","ordinal":2,"payload":{"type":"message","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"reply"}]}}\n`);
	const next = await collectTranscriptEvents('codex', file, { sourceId: 's', previousState: initial, fallbackTime });
	assert.deepEqual(next.events.map((event) => event.text), ['reply']);
});

test('bounded tail bootstrap starts at a JSONL boundary and keeps split UTF-8 for the next poll', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-transcript-tail-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'transcript.jsonl');
	const older = `${codexRecord(1, 'old', 'assistant', 'x'.repeat(700))}\n`;
	const latest = `${codexRecord(2, 'recent', 'assistant', 'Recent 🧪 reply')}\n`;
	await writeFile(file, `${older.repeat(8)}${latest}`);
	const tail = await collectTranscriptEvents('codex', file, { sourceId: 's', fallbackTime, maxBytes: 1024 });
	assert.deepEqual(tail.events.map((event) => event.text), ['Recent 🧪 reply']);
	assert.ok(tail.offset > 0);

	const partialFile = path.join(directory, 'partial.jsonl');
	const record = Buffer.from(`${codexRecord(3, 'split', 'assistant', 'Café 🧪')}\n`);
	const emojiOffset = record.indexOf(Buffer.from('🧪'));
	await writeFile(partialFile, record.subarray(0, emojiOffset + 2));
	const partial = await collectTranscriptEvents('codex', partialFile, { sourceId: 's', fallbackTime });
	assert.equal(partial.events.length, 0);
	await appendFile(partialFile, record.subarray(emojiOffset + 2));
	const completed = await collectTranscriptEvents('codex', partialFile, { sourceId: 's', previousState: partial, fallbackTime });
	assert.equal(completed.events[0].text, 'Café 🧪');
});

test('append reads advance sequentially over backlogs and mark oversized records once', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-transcript-backlog-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const file = path.join(directory, 'codex.jsonl');
	const rows = [1, 2, 3, 4, 5].map((index) => `${codexRecord(index, `row-${index}`, 'assistant', `Reply ${index}`)}\n`);
	await writeFile(file, rows.join(''));
	let cursor = { offset: 0, partialLine: '', lineStart: 0, discardingLine: false };
	const captured = [];
	let batches = 0;
	do {
		const delta = await collectTranscriptEvents('codex', file, { sourceId: 's', fallbackTime, previousState: cursor, maxBytes: 100 });
		captured.push(...delta.events.map((event) => event.text));
		cursor = delta;
		batches++;
	} while (cursor.hasMore && batches < 20);
	assert.deepEqual(captured, ['Reply 1', 'Reply 2', 'Reply 3', 'Reply 4', 'Reply 5']);
	assert.ok(batches > 1);

	const oversized = path.join(directory, 'oversized.jsonl');
	await writeFile(oversized, `${'x'.repeat(400)}\n${codexRecord(6, 'after-gap', 'assistant', 'Reply after gap')}\n`);
	cursor = { offset: 0, partialLine: '', lineStart: 0, discardingLine: false };
	const gapEvents = [];
	for (let i = 0; i < 10; i++) {
		const delta = await collectTranscriptEvents('codex', oversized, { sourceId: 'oversized', fallbackTime, previousState: cursor, maxBytes: 64, maxLineBytes: 256 });
		gapEvents.push(...delta.events);
		cursor = delta;
		if (!cursor.hasMore) break;
	}
	assert.equal(gapEvents.filter((event) => event.kind === 'note').length, 1);
	assert.ok(gapEvents.some((event) => event.text === 'Reply after gap'));
});

test('source IDs persist across server restarts and differ between Herdr servers', () => {
	const pane = { terminal_id: 'term', pane_id: 'w1:p1', agent: 'codex', agent_session: { value: 'session-1' } };
	assert.equal(sourceIdFor('bridge', 'server-a', pane), sourceIdFor('bridge', 'server-a', pane));
	assert.notEqual(sourceIdFor('bridge', 'server-a', pane), sourceIdFor('bridge', 'server-b', pane));
	assert.notEqual(sourceIdFor('bridge', 'server-a', pane), sourceIdFor('bridge', 'server-a', { ...pane, agent_session: { value: 'session-2' } }));
});

test('reconnects a native session to the fallback card from its exact process', () => {
	const identity = { terminalId: 'term-1', processId: '123', sessionId: 'session-1', agent: 'codex' };
	const sessions = [{ sourceId: 'native', agent: 'codex', identity }];
	const fallback = { sourceId: 'fallback', agent: 'codex', identity: { terminalId: 'term-1', processId: '123', agent: 'codex' } };
	reconnectCurrentFallbacks(sessions, [
		{ ...fallback, sourceId: 'old-process', identity: { ...fallback.identity, processId: '122' } },
		fallback,
	]);
	assert.equal(sessions[0].reconnectFromSourceId, 'fallback');
	const ambiguous = [{ sourceId: 'native', agent: 'codex', identity }];
	reconnectCurrentFallbacks(ambiguous, [fallback, { ...fallback, sourceId: 'other-fallback' }]);
	assert.equal(ambiguous[0].reconnectFromSourceId, undefined);
});

test('desktop Work notifications start fresh and advance the ntfy cursor after display', async () => {
	const previous = process.env.HERDR_WORK_NOTIFY;
	process.env.HERDR_WORK_NOTIFY = '1';
	try {
		const state = {};
		const config = { server: 'https://ntfy.example.test', topic: 'private-work-topic' };
		const shown = [];
		const urls = [];
		const fetchImpl = async (url) => {
			urls.push(url);
			return { ok: true, text: async () => `${JSON.stringify({ event: 'message', id: 'message-1', topic: config.topic, title: 'Work is waiting', message: 'Open the card.' })}\n` };
		};
		const notificationCommand = async (args) => shown.push(args);
		assert.equal(await pollDesktopWorkNotifications(config, { state, fetchImpl, notificationCommand, now: 1_000_000 }), 0);
		assert.equal(shown.length, 0);
		assert.equal(await pollDesktopWorkNotifications(config, { state, fetchImpl, notificationCommand, now: 1_016_000 }), 1);
		assert.deepEqual(shown[0], ['notification', 'show', 'Work is waiting', '--body', 'Open the card.', '--sound', 'done']);
		assert.equal(urls[0].searchParams.get('since'), '1000');
		assert.equal(state.workNotificationCursor.id, 'message-1');
		assert.equal(await pollDesktopWorkNotifications(config, { state, fetchImpl, notificationCommand, now: 1_017_000 }), 0);
	} finally {
		if (previous === undefined) delete process.env.HERDR_WORK_NOTIFY;
		else process.env.HERDR_WORK_NOTIFY = previous;
	}
});

test('Pi foreground identity checks both process name and argv0', () => {
	assert.equal(findAgentProcess([{ name: 'node', argv0: '/opt/homebrew/bin/pi', pid: 7331 }], 'pi'), 7331);
	assert.equal(findAgentProcess([{ name: 'pi', argv0: '/usr/bin/node', pid: 7332 }], 'pi'), 7332);
	assert.equal(findAgentProcess([{ name: 'node', argv0: '/usr/bin/node', pid: 7333 }], 'pi'), null);
});

test('hook registration rejects a stale pane agent or conflicting native session ID', async () => {
	let saves = 0;
	const input = { agent: 'pi', session_id: 'hook-session', transcript_path: '/unused/session.jsonl' };
	await assert.rejects(writeHookIdentity(input, {
		paneId: 'w1:p1',
		getPane: async () => ({ pane_id: 'w1:p1', terminal_id: 'term', agent: 'codex' }),
		saveHookIdentity: async () => { saves++; },
	}), /Hook agent does not match/);
	await assert.rejects(writeHookIdentity(input, {
		paneId: 'w1:p1',
		getPane: async () => ({ pane_id: 'w1:p1', terminal_id: 'term', agent: 'pi', agent_session: { kind: 'id', value: 'native-session' } }),
		saveHookIdentity: async () => { saves++; },
	}), /Hook session ID does not match/);
	assert.equal(saves, 0);
});

test('hook registration accepts a matching native Pi pane without agent_session metadata', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-hook-registration-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const sessionDirectory = path.join(directory, '.pi', 'agent', 'sessions');
	await mkdir(sessionDirectory, { recursive: true });
	const transcriptPath = path.join(sessionDirectory, '_hook-session.jsonl');
	await writeFile(transcriptPath, `${JSON.stringify({ type: 'session', id: 'hook-session' })}\n`);
	let saved;
	const result = await writeHookIdentity({ agent: 'pi', session_id: 'hook-session', transcript_path: transcriptPath }, {
		paneId: 'w1:p1', home: directory,
		getPane: async () => ({ terminal_id: 'term-pi', pane_id: 'w1:p1', agent: 'pi' }),
		getProcessIdentity: async (pane) => { assert.deepEqual(pane, { pane_id: 'w1:p1', agent: 'pi' }); return 7331; },
		getProcessStartedAt: async (processId) => processId === 7331 ? 'Mon Oct 26 10:00:00 2026' : null,
		saveHookIdentity: async (entry) => { saved = entry; },
	});
	assert.deepEqual(result, { registered: true, paneId: 'w1:p1', agent: 'pi', sessionId: 'hook-session' });
	assert.equal(saved.terminalId, 'term-pi');
	assert.equal(saved.sessionId, 'hook-session');
});

async function registerPiHookUsingStateLock(directory) {
	const sessionDirectory = path.join(directory, '.pi', 'agent', 'sessions');
	await mkdir(sessionDirectory, { recursive: true });
	const transcriptPath = path.join(sessionDirectory, '_hook-session.jsonl');
	await writeFile(transcriptPath, `${JSON.stringify({ type: 'session', id: 'hook-session' })}\n`);
	return writeHookIdentity({ agent: 'pi', session_id: 'hook-session', transcript_path: transcriptPath }, {
		paneId: 'w1:p1', home: directory,
		getPane: async () => ({ terminal_id: 'term-pi', pane_id: 'w1:p1', agent: 'pi' }),
		getProcessIdentity: async () => 7331,
		getProcessStartedAt: async () => 'Mon Oct 26 10:00:00 2026',
	});
}

test('state lock recovers immediately when its recorded owner process is dead', async (t) => {
	const { directory, filename } = await withTempState(t);
	const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	await new Promise((resolve, reject) => {
		child.once('spawn', resolve);
		child.once('error', reject);
	});
	const deadPid = child.pid;
	child.kill('SIGKILL');
	await new Promise((resolve) => child.once('exit', resolve));
	const lockPath = `${filename}.lock`;
	await writeFile(lockPath, `${deadPid}\n${Date.now()}\n`);
	await registerPiHookUsingStateLock(directory);
	assert.equal(JSON.parse(await readFile(filename, 'utf8')).hookSessions['pi:hook-session'].sessionId, 'hook-session');
	await assert.rejects(stat(lockPath), { code: 'ENOENT' });
});

test('state lock never steals a long-lived lock whose owner process is alive', async (t) => {
	const { directory, filename } = await withTempState(t);
	const lockPath = `${filename}.lock`;
	const contents = `${process.pid}\n${Date.now() - 600_000}\n`;
	await writeFile(lockPath, contents);
	const old = new Date(Date.now() - 600_000);
	await utimes(lockPath, old, old);
	await assert.rejects(registerPiHookUsingStateLock(directory), /Bridge state is busy/);
	assert.equal(await readFile(lockPath, 'utf8'), contents);
});

test('duplicate agent session IDs collapse to a stable primary pane and merge transcript events', async (t) => {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-duplicate-session-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const firstPath = path.join(directory, 'first.jsonl');
	const secondPath = path.join(directory, 'second.jsonl');
	await writeFile(firstPath, `${codexRecord(1, 'reply-a', 'assistant', 'First event.')}\n`);
	await writeFile(secondPath, `${codexRecord(2, 'reply-b', 'assistant', 'Second event.')}\n`);
	const basePane = {
		workspace_id: 'w1', tab_id: 'w1:t1', agent: 'codex', agent_status: 'idle',
		agent_session: { kind: 'id', value: 'shared-session' },
	};
	const paneA = { ...basePane, pane_id: 'w1:p10', terminal_id: 'term-a', terminal_title_stripped: 'Primary pane' };
	const paneB = { ...basePane, pane_id: 'w1:p2', terminal_id: 'term-b', terminal_title_stripped: 'Other pane' };
	const state = { bridgeId: 'bridge', transcripts: {}, hookSessions: {}, journal: {}, bootstrapComplete: false };
	const inventory = await buildInventory({
		state,
		context: { serverSession: 'herdr', snapshot: {
			workspaces: [{ workspace_id: 'w1', label: 'Local' }], tabs: [{ tab_id: 'w1:t1', label: 'Work' }],
			panes: [paneB, paneA], agents: [], layouts: [],
		} },
		getProcessIdentity: async (pane) => pane.pane_id === paneA.pane_id ? 101 : 202,
		resolveTranscript: async (pane) => pane.pane_id === paneA.pane_id ? firstPath : secondPath,
	});
	assert.equal(inventory.length, 1);
	assert.equal(inventory[0].identity.paneId, 'w1:p10', 'the lexicographically first pane is the routing target');
	assert.equal(inventory[0].identity.terminalId, 'term-a');
	assert.equal(inventory[0].title, 'Primary pane');
	assert.deepEqual(inventory[0].events.map((event) => event.text), ['First event.', 'Second event.']);
	assert.equal(Object.keys(state.transcripts[inventory[0].sourceId].files).length, 2);
	const offlineFirst = await buildInventory({
		state: { bridgeId: 'bridge', transcripts: {}, hookSessions: {}, journal: {}, bootstrapComplete: false },
		context: { serverSession: 'herdr', snapshot: {
			workspaces: [{ workspace_id: 'w1', label: 'Local' }], tabs: [{ tab_id: 'w1:t1', label: 'Work' }],
			panes: [{ ...paneA, agent_status: 'offline' }, paneB], agents: [], layouts: [],
		} },
		getProcessIdentity: async (pane) => pane.pane_id === paneA.pane_id ? 101 : 202,
		resolveTranscript: async (pane) => pane.pane_id === paneA.pane_id ? firstPath : secondPath,
	});
	assert.equal(offlineFirst[0].identity.paneId, paneB.pane_id);
	assert.equal(offlineFirst[0].connected, true);
	assert.equal(offlineFirst[0].state, 'idle');
});

test('Codex resume argv identifies only the exact foreground session', async t => {
	const processes = [{ pid: 42, name: 'codex', argv: ['/opt/bin/codex', 'resume', 'session-123'] }];
	assert.equal(codexResumeId(processes, 42), 'session-123');
	assert.equal(findAgentProcess([{ pid: 41, name: 'node', argv: ['node', '/opt/bin/codex', 'resume', 'session-123'] }, ...processes], 'codex'), 42);
	assert.equal(codexResumeId(processes, 43), null);
	assert.equal(codexResumeId([{ pid: 42, name: 'codex', argv: ['/opt/bin/codex', 'exec', 'session-123'] }], 42), null);
	assert.equal(codexResumeId([{ pid: 42, name: 'codex', argv: ['/opt/bin/codex', 'resume', 'session-123', '--extra'] }], 42), null);
	const dir = await mkdtemp(path.join(os.tmpdir(), 'herdr-resume-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'resume.jsonl');
	await writeFile(file, [codexRecord(1, 'prompt', 'user', 'Track this live session.'),
		...Array.from({ length: 2500 }, (_, index) => JSON.stringify({ type: 'event_msg', ordinal: index + 2, payload: { text: 'unrelated output'.repeat(5) } }))].join('\n') + '\n');
	const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-1', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'id', value: 'stale-native-session' }, terminal_title_stripped: 'Project' };
	const inventory = await buildInventory({
		state: { bridgeId: 'bridge', transcripts: {}, hookSessions: {}, journal: {}, bootstrapComplete: false },
		context: { serverSession: 'herdr', snapshot: { workspaces: [{ workspace_id: 'w1', label: 'Local' }], tabs: [{ tab_id: 'w1:t1', label: 'Work' }], panes: [pane], agents: [], layouts: [] } },
		getProcessIdentity: async () => 42,
		resolveResumeHook: async () => ({ sessionId: 'session-123', transcriptPath: file, inferredFromResume: true }),
		resolveTranscript: async (_pane, hook) => hook?.transcriptPath,
	});
	assert.equal(inventory[0].identity.sessionId, 'session-123');
	assert.equal(inventory[0].transcriptAvailable, true);
	assert.equal(inventory[0].events[0].text, 'Track this live session.');
});

test('Pi resume argv accepts only one exact absolute session transcript path', () => {
	const process = { pid: 42, name: 'node', argv0: 'pi', argv: ['pi', '--provider', 'ollama', '--model', 'qwen38-27b', '--session', '/sessions/exact.jsonl'] };
	assert.equal(piResumeTranscriptPath([process], 42), '/sessions/exact.jsonl');
	assert.equal(piResumeTranscriptPath([{ ...process, pid: 43, argv: ['pi', '--session', 'partial-id'] }], 43), null);
	assert.equal(piResumeTranscriptPath([{ ...process, pid: 44, argv: ['pi', '--session', '/sessions/one', '--session', '/sessions/two'] }], 44), null);
	assert.equal(piResumeTranscriptPath([{ ...process, pid: 45, name: 'node', argv0: 'node' }], 45), null);
});

test('verified Codex resume argv overrides stale native session metadata and links exact offline history', async () => {
	const priorSource = 'bridge:original-fallback-source';
	const wantedSession = '01a17779-dfb4-7990-aa0e-3f4a50167249';
	const staleSession = '01a17760-9ef8-7c13-b86d-abafd590c829';
	const panes = [
		{ pane_id: 'w2:p3T', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-stale', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'id', value: wantedSession }, terminal_title_stripped: 'Draft weekly updates' },
		{ pane_id: 'wT:p1M', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-current', agent: 'codex', agent_status: 'working', interactive_ready: true, agent_session: { kind: 'id', value: wantedSession }, terminal_title_stripped: 'Brainstorm' },
	];
	const state = { bridgeId: 'bridge', transcripts: {}, hookSessions: {}, historyLinks: { [priorSource]: wantedSession }, journal: {}, notificationEventIds: [] };
	const context = { serverSession: 'server', snapshot: {
		workspaces: [{ workspace_id: 'w1', label: 'Local' }], tabs: [{ tab_id: 'w1:t1', label: 'Todos' }], panes, agents: [], layouts: [],
	} };
	const sessionByPid = new Map([[28095, staleSession], [20888, wantedSession]]);
	const inventory = await buildInventory({
		state, context,
		getProcessIdentity: async (pane) => pane.pane_id === 'w2:p3T' ? 28095 : 20888,
		resolveResumeHook: async (_pane, pid) => ({ sessionId: sessionByPid.get(pid), inferredFromResume: true }),
		resolveTranscript: async () => null,
	});
	const linked = inventory.find((session) => session.identity.sessionId === wantedSession);
	assert.equal(inventory.length, 2, 'different verified Codex resume IDs remain separate despite stale native metadata');
	assert.equal(linked.identity.paneId, 'wT:p1M');
	assert.equal(linked.state, 'working');
	assert.equal(linked.reconnectFromSourceId, priorSource);
	assert.deepEqual(await recoverOfflineHistory([{ sourceId: priorSource, identity: { sessionId: wantedSession, agent: 'codex' }, agent: 'codex' }], {
		state, activeSources: new Set([linked.sourceId, linked.reconnectFromSourceId]),
		findTranscript: async () => { throw new Error('active linked history must not be recovered as a separate offline card'); },
	}), []);
	const expected = linked.identity;
	const current = await currentSessionFor(linked.sourceId, state, context, expected,
		async (_pane) => 20888,
		async (_pane, pid) => ({ sessionId: sessionByPid.get(pid), inferredFromResume: true }));
	assert.equal(current.identity.sessionId, wantedSession);
	const staleTarget = await currentSessionFor(linked.sourceId, state, context, {
		terminalId: 'term-stale', paneId: 'w2:p3T', agent: 'codex', sessionId: wantedSession, processId: '28095',
	}, async () => 28095,
	async (_pane, pid) => ({ sessionId: sessionByPid.get(pid), inferredFromResume: true }));
	assert.equal(staleTarget, null, 'a pane whose CLI proves another session cannot receive a command for the linked session');
});

test('unsupported recognized agents remain visible without transcript parsing and unsafe asks are disabled', async () => {
	const safe = { pane_id: 'w1:p1', terminal_id: 'gemini-term', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'gemini', agent_status: 'idle', agent_session: { kind: 'id', value: 'gemini-session' } };
	const unsafe = { pane_id: 'w1:p2', terminal_id: 'other-term', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'opencode', agent_status: 'working' };
	const state = { bridgeId: 'bridge', transcripts: {}, hookSessions: {}, journal: {}, bootstrapComplete: false };
	let transcriptLookups = 0;
	const inventory = await buildInventory({
		state,
		context: { serverSession: 'herdr', snapshot: {
			workspaces: [{ workspace_id: 'w1', label: 'Local' }], tabs: [{ tab_id: 'w1:t1', label: 'Work' }],
			panes: [safe, unsafe], agents: [], layouts: [],
		} },
		getProcessIdentity: async () => null,
		resolveTranscript: async () => { transcriptLookups++; return null; },
	});
	assert.deepEqual(inventory.map((session) => session.agent), ['gemini', 'opencode']);
	assert.equal(inventory[0].transcriptAvailable, false);
	assert.equal(inventory[0].askEnabled, true);
	assert.equal(inventory[1].transcriptAvailable, false);
	assert.equal(inventory[1].askEnabled, false);
	assert.ok(inventory[1].askDisabledReason);
	assert.equal(transcriptLookups, 0, 'unsupported transcript formats are never inspected');
});

test('session identity rejects a replacement process even when pane and terminal are reused in the command', () => {
	assert.equal(sameIdentity(
		{ terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 10 },
		{ terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 11 },
	), false);
	assert.equal(sameIdentity(
		{ terminalId: 'term-1', paneId: 'w1:p1', agent: 'codex' },
		{ terminalId: 'term-1', paneId: 'w1:p1', agent: 'codex' },
	), false);
	assert.equal(sameIdentity(
		{ terminalId: 'term-1', paneId: 'w1:p1', agent: 'codex' },
		{ terminalId: 'term-1', paneId: 'w1:p1', agent: 'codex', processId: 42 },
		'open',
	), true);
});

test('a fallback identity can be focused but cannot receive asks without session or process identity', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', hookSessions: {}, transcripts: {}, journal: {}, notificationEventIds: [], bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	let claims = 0;
	const identity = { terminalId: 'term-1', paneId: 'w1:p1', agent: 'pi' };
	const result = await handleCommand({ requestId: 'unsafe', sourceId: 'source-1', kind: 'ask', identity, message: 'Continue' }, {
		state,
		refreshContext: async () => ({}),
		resolveSession: async (sourceId) => ({ sourceId, identity, connected: true, state: 'idle' }),
		request: async () => { claims++; return {}; },
	});
	assert.equal(result.reason, 'unsafe-identity');
	assert.equal(claims, 0);
	const opened = await handleCommand({ requestId: 'safe-open', sourceId: 'source-1', kind: 'open', identity }, {
		state,
		refreshContext: async () => ({}),
		resolveSession: async (sourceId) => ({ sourceId, identity: { ...identity, processId: '999' }, connected: true, state: 'idle' }),
		request: async (route) => route.endsWith('/claim') ? { command: { requestId: 'safe-open', sourceId: 'source-1', kind: 'open', identity } } : {},
		herdrCommand: async (args) => { assert.deepEqual(args, ['agent', 'focus', 'w1:p1']); },
	});
	assert.equal(opened.reason, 'sent');
});

test('resume open creates one readable tab in the saved workspace and launches the exact session as argv', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', hookSessions: {}, transcripts: {}, journal: {}, notificationEventIds: [], bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const command = {
		requestId: 'resume-request-12345678', sourceId: 'saved-source', kind: 'open', mode: 'resume',
		agent: 'codex', workspaceId: 'w1', workspace: 'Todos', tab: 'Work', title: 'Brainstorm',
		identity: { terminalId: 'old-terminal', sessionId: 'native-session', paneId: 'w0:p2', agent: 'codex' },
	};
	const context = { serverSession: 'test', snapshot: {
		workspaces: [{ workspace_id: 'w1', label: 'Todos' }], tabs: [], panes: [], agents: [], layouts: [],
	} };
	const calls = [];
	const results = [];
	let claims = 0;
	const request = async (route, options = {}) => {
		if (route.endsWith('/claim')) { claims++; return { command: { ...command, status: 'claimed' } }; }
		if (route.endsWith('/result')) { results.push(options.body); return {}; }
		throw new Error(`Unexpected route ${route}`);
	};
	const herdrCommand = async (args) => {
		calls.push(args);
		if (args[0] === 'tab' && args[1] === 'create') {
			assert.ok(args.includes('w1'));
			assert.ok(args.includes('/verified/project'));
			assert.ok(args.includes('Work · Brainstorm · 12345678'));
			context.snapshot.tabs = [{ tab_id: 'w1:t9', workspace_id: 'w1', label: args[args.indexOf('--label') + 1] }];
			context.snapshot.panes = [{ pane_id: 'w1:p9', terminal_id: 'new-terminal', workspace_id: 'w1', tab_id: 'w1:t9' }];
			return JSON.stringify({ result: { tab: { tab_id: 'w1:t9', workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p9', terminal_id: 'new-terminal' } } });
		}
		if (args[0] === 'agent' && args[1] === 'start') {
			assert.deepEqual(args.slice(-2), ['resume', 'native-session']);
			await new Promise(resolve => setTimeout(resolve, 35));
			context.snapshot.tabs = [{ tab_id: 'w1:t9', workspace_id: 'w1', label: args[args.indexOf('--label') + 1] }];
			context.snapshot.panes = [{ pane_id: 'w1:p9', terminal_id: 'new-terminal', workspace_id: 'w1', tab_id: 'w1:t9', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'id', value: 'native-session' } }];
			return '';
		}
		return '';
	};
	const options = {
		state, context, base: 'http://127.0.0.1', token: 'fake', request, herdrCommand,
		refreshContext: async () => context,
		resolveSession: async () => null,
		getProcessIdentity: async () => 42,
		resolveTranscript: async () => null,
		resolveResumeHook: async (pane) => pane.pane_id === 'w1:p9' ? { sessionId: 'native-session', inferredFromResume: true } : null,
		findResumeTarget: async () => ({ agent: 'codex', sessionId: 'native-session', transcriptPath: '/verified/session.jsonl', cwd: '/verified/project' }),
		claimRenewalInterval: 10,
	};
	const opened = await handleCommand(command, options);
	assert.deepEqual(opened, { handled: true, reason: 'sent', outcome: 'resumed' });
	assert.deepEqual(calls.map(args => args.slice(0, 2)), [['tab', 'create'], ['agent', 'start'], ['agent', 'focus']]);
	assert.ok(calls[1].includes('native-session'));
	assert.deepEqual(results, [{ requestId: command.requestId, bridgeId: state.bridgeId, status: 'sent', outcome: 'resumed' }]);
	assert.equal(state.journal[command.requestId].restore.phase, 'started');
	assert.ok(claims >= 2, 'long restore work renews the server claim while startup is pending');
	assert.equal((await handleCommand(command, options)).reason, 'duplicate');
	assert.equal(calls.length, 3, 'replaying the same open request never launches a second session');
});

test('resume open focuses the unique already-running native session instead of creating a clone', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', hookSessions: {}, transcripts: {}, journal: {}, notificationEventIds: [], bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const command = {
		requestId: 'resume-live-12345678', sourceId: 'saved-source', kind: 'open', mode: 'resume', agent: 'codex',
		identity: { terminalId: 'old-terminal', sessionId: 'native-session', paneId: 'old-pane', agent: 'codex' },
	};
	const pane = { pane_id: 'new-pane', terminal_id: 'new-terminal', workspace_id: 'w1', tab_id: 'w1:t2', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'id', value: 'native-session' } };
	const context = { serverSession: 'test', snapshot: { workspaces: [{ workspace_id: 'w1', label: 'Todos' }], tabs: [{ tab_id: 'w1:t2', workspace_id: 'w1', label: 'Existing' }], panes: [pane], agents: [], layouts: [] } };
	const calls = [];
	const request = async (route, options = {}) => route.endsWith('/claim') ? { command: { ...command, status: 'claimed' } } : route.endsWith('/result') ? {} : assert.fail(route);
	const opened = await handleCommand(command, {
		state, context, base: 'http://127.0.0.1', token: 'fake', request,
		refreshContext: async () => context,
		getProcessIdentity: async () => 42,
		resolveTranscript: async () => null,
		resolveResumeHook: async (item) => item.pane_id === 'new-pane' ? { sessionId: 'native-session', inferredFromResume: true } : null,
		findResumeTarget: async () => assert.fail('An exact live session must not scan and relaunch a transcript'),
		herdrCommand: async (args) => { calls.push(args); },
	});
	assert.equal(opened.outcome, 'focused');
	assert.deepEqual(calls, [['agent', 'focus', 'new-pane']]);
});

test('ambiguous live native sessions fail without focus, tab creation, or launch', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', hookSessions: {}, transcripts: {}, journal: {}, notificationEventIds: [], bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const command = { requestId: 'resume-ambiguous', sourceId: 'saved-source', kind: 'open', mode: 'resume', agent: 'codex', identity: { terminalId: 'old', sessionId: 'native-session', paneId: 'old', agent: 'codex' } };
	const panes = ['p1', 'p2'].map((pane_id, index) => ({ pane_id, terminal_id: `term-${index}`, workspace_id: 'w1', tab_id: 'w1:t1', agent: 'codex', agent_status: 'idle', agent_session: { kind: 'id', value: 'native-session' } }));
	const context = { serverSession: 'test', snapshot: { workspaces: [{ workspace_id: 'w1', label: 'Todos' }], tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: 'Work' }], panes, agents: [], layouts: [] } };
	let calls = 0;
	const outcome = await handleCommand(command, {
		state, context, refreshContext: async () => context,
		getProcessIdentity: async (pane) => pane.pane_id === 'p1' ? 1 : 2,
		resolveTranscript: async () => null,
		resolveResumeHook: async (pane) => ({ sessionId: 'native-session', inferredFromResume: true }),
		request: async () => { calls++; return {}; }, herdrCommand: async () => { calls++; },
		findResumeTarget: async () => assert.fail('Ambiguity must be rejected before transcript resume'),
	});
	assert.equal(outcome.reason, 'ambiguous-native-session');
	assert.equal(calls, 0);
});

test('lost open-result acknowledgement is marked unknown and never repeats the focus action', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'test', hookSessions: {}, transcripts: {}, journal: {}, notificationEventIds: [], bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const command = { requestId: 'focus-result-lost', sourceId: 'source', kind: 'open', mode: 'focus', agent: 'codex', identity: { terminalId: 'term', sessionId: 'native-session', paneId: 'w1:p1', agent: 'codex' } };
	const context = fixtureContext(command.identity);
	let focused = 0;
	const options = {
		state, context, refreshContext: async () => context,
		getProcessIdentity: async () => 42, resolveTranscript: async () => null,
		resolveResumeHook: async () => ({ sessionId: 'native-session', inferredFromResume: true }),
		request: async (route) => { if (route.endsWith('/claim')) return { command: { ...command, status: 'claimed' } }; throw new Error('ack unavailable'); },
		herdrCommand: async () => { focused++; },
	};
	assert.equal((await handleCommand(command, options)).reason, 'unknown');
	assert.equal(state.journal[command.requestId].status, 'unknown');
	assert.equal((await handleCommand(command, options)).reason, 'duplicate');
	assert.equal(focused, 1);
});

async function withTempState(t) {
	const directory = await mkdtemp(path.join(os.tmpdir(), 'herdr-bridge-test-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const filename = path.join(directory, 'state.json');
	const previous = process.env.HERDR_WORK_STATE;
	process.env.HERDR_WORK_STATE = filename;
	t.after(() => {
		if (previous === undefined) delete process.env.HERDR_WORK_STATE;
		else process.env.HERDR_WORK_STATE = previous;
	});
	return { directory, filename };
}

test('busy asks stay queued without claim; blocked asks fail without sending', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'socket-hash', hookSessions: {}, transcripts: {}, journal: {}, bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const identity = { terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 10 };
	let claimCount = 0;
	let sendCount = 0;
	let claimCommand;
	const request = async (_route, options) => {
		if (_route.endsWith('/claim')) { claimCount++; return { command: claimCommand }; }
		return {};
	};
	const base = { sourceId: 'source-1', identity, kind: 'ask', requestId: 'busy-1', message: 'Continue' };
	const busy = await handleCommand(base, {
		state, context: {}, request, refreshContext: async () => ({}),
		resolveSession: async () => ({ sourceId: 'source-1', identity, connected: true, state: 'working' }),
	});
	assert.equal(busy.reason, 'busy-queued');
	assert.equal(claimCount, 0);
	claimCommand = { ...base, requestId: 'blocked-1' };
	const blocked = await handleCommand(claimCommand, {
		state, context: {}, request,
		refreshContext: async () => ({}),
		herdrCommand: async () => { sendCount++; },
			resolveSession: async () => ({ sourceId: 'source-1', identity, connected: true, state: 'blocked' }),
	});
	assert.equal(blocked.reason, 'blocked');
	assert.equal(sendCount, 0);
	assert.equal(claimCount, 2, 'the lease is renewed after claim before checking the blocked state');
	assert.equal(state.journal['blocked-1'].status, 'failed');
});

test('changed session is never claimed; duplicate and interrupted claims are never resent', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'socket-hash', hookSessions: {}, transcripts: {}, journal: {}, bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const identity = { terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 10 };
	let calls = 0;
	const command = { sourceId: 'source-1', identity, kind: 'ask', requestId: 'changed-1', message: 'Continue' };
	const result = await handleCommand(command, {
		state,
		refreshContext: async () => ({}),
		request: async () => { calls++; return {}; },
		resolveSession: async () => ({ sourceId: 'source-1', identity: { ...identity, processId: 11 }, connected: true, agent: 'idle' }),
	});
	assert.equal(result.reason, 'identity-changed');
	assert.equal(calls, 0);

	state.journal['dup-1'] = { status: 'sent' };
	const duplicate = await handleCommand({ ...command, requestId: 'dup-1' }, {
		state,
		refreshContext: async () => ({}),
		request: async () => { calls++; return {}; },
		herdrCommand: async () => { calls++; },
	});
	assert.equal(duplicate.reason, 'duplicate');
	assert.equal(calls, 0);

	state.journal['crash-1'] = { status: 'claimed', command };
	await writeFile(filename, JSON.stringify(state));
	const results = [];
	await reconcileInterruptedCommands({
		state,
		request: async (_route, options) => { results.push(options.body.status); return {}; },
	});
	assert.deepEqual(results, ['unknown']);
	assert.equal(state.journal['crash-1'].status, 'unknown');
	assert.equal(calls, 0);
});

test('session replacement after claim is reported without sending the follow-up', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'socket-hash', hookSessions: {}, transcripts: {}, journal: {}, bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const identity = { terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 10 };
	const command = { sourceId: 'source-1', identity, kind: 'ask', requestId: 'replace-after-claim', message: 'Continue' };
	let resolutions = 0;
	let sends = 0;
	const results = [];
	const outcome = await handleCommand(command, {
		state,
		refreshContext: async () => ({}),
		request: async (route, options) => {
			if (route.endsWith('/claim')) return { command };
			results.push(options.body.status);
			return {};
		},
		resolveSession: async () => {
			resolutions++;
			return { sourceId: 'source-1', identity: { ...identity, processId: resolutions === 1 ? 10 : 11 }, connected: true, state: 'idle' };
		},
		herdrCommand: async () => { sends++; },
	});
	assert.equal(outcome.reason, 'identity-changed-after-claim');
	assert.deepEqual(results, ['failed']);
	assert.equal(sends, 0);
});

test('the command journal is durable before a safe send and duplicate delivery stays suppressed', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'socket-hash', hookSessions: {}, transcripts: {}, journal: {}, bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const identity = { terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 10 };
	const command = { sourceId: 'source-1', identity, kind: 'ask', requestId: 'safe-send', message: 'Continue' };
	let sends = 0;
	const results = [];
	const dependencies = {
		state,
		refreshContext: async () => ({}),
		request: async (route, options) => route.endsWith('/claim') ? { command } : (results.push(options.body.status), {}),
		resolveSession: async () => ({ sourceId: 'source-1', identity, connected: true, state: 'idle' }),
		herdrCommand: async () => {
			const persisted = JSON.parse(await readFile(filename, 'utf8'));
			assert.equal(persisted.journal['safe-send'].status, 'claimed');
			sends++;
		},
	};
	const first = await handleCommand(command, dependencies);
	const second = await handleCommand(command, dependencies);
	assert.equal(first.reason, 'sent');
	assert.equal(second.reason, 'duplicate');
	assert.equal(sends, 1);
	assert.deepEqual(results, ['sent']);
});

test('an ask that becomes busy after claim remains deferred and sends once when idle', async (t) => {
	const { filename } = await withTempState(t);
	const state = { version: 1, bridgeId: 'bridge-test', machine: 'Local', serverSession: 'socket-hash', hookSessions: {}, transcripts: {}, journal: {}, bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const identity = { terminalId: 'term-1', sessionId: 's1', paneId: 'w1:p1', agent: 'codex', processId: 10 };
	const command = { sourceId: 'source-1', identity, kind: 'ask', requestId: 'busy-race', message: 'Continue' };
	let resolutions = 0;
	let sends = 0;
	const results = [];
	const request = async (route, options = {}) => {
		if (route.endsWith('/claim')) return { command };
		if (route.includes('/commands?')) return { commands: [] };
		results.push(options.body.status);
		return {};
	};
	const resolveSession = async () => ({
		sourceId: 'source-1', identity, connected: true,
		state: ++resolutions === 2 ? 'working' : 'idle',
	});
	const first = await handleCommand(command, { state, request, resolveSession, refreshContext: async () => ({}), herdrCommand: async () => { sends++; } });
	assert.equal(first.reason, 'busy-deferred');
	assert.equal(state.journal['busy-race'].status, 'deferred');
	assert.equal(sends, 0);
	const later = await pollCommands({ state, request, resolveSession, refreshContext: async () => ({}), herdrCommand: async () => { sends++; } });
	assert.equal(later[0].reason, 'sent');
	assert.equal(state.journal['busy-race'].status, 'sent');
	assert.equal(sends, 1);
	assert.deepEqual(results, ['sent']);
});

test('fake Work API integration syncs transcript replies, prompts once, focuses, and rejects replaced sessions', async (t) => {
	const { directory, filename: stateFile } = await withTempState(t);
	const transcriptPath = path.join(directory, 'codex-session.jsonl');
	await writeFile(transcriptPath, `${codexRecord(1, 'user-1', 'user', 'Please inspect the checkout.')}\n${codexRecord(2, 'reply-1', 'assistant', 'The first check is complete.')}\n`);
	let clockNow = new Date(fallbackTime);
	const work = createWorkStore({ file: path.join(directory, 'work-store.json'), now: () => clockNow });
	const request = inMemoryWorkRequest(work);
	let liveIdentity = { terminalId: 'term-live', sessionId: 'thread-live', paneId: 'w1:p1', agent: 'codex', processId: '1234' };
	let context = fixtureContext(liveIdentity);
	const herdrCalls = [];
	let nextResponse = 3;
	const herdrCommand = async (args) => {
		herdrCalls.push(args);
		if (args[1] === 'prompt') {
			const at = new Date(Date.parse(fallbackTime) + 1000 * nextResponse).toISOString();
			await appendFile(transcriptPath, `${codexRecord(nextResponse, `reply-${nextResponse}`, 'assistant', 'The follow-up is complete.', at)}\n`);
			nextResponse++;
		}
	};
	const dependencies = {
		request,
		herdrCommand,
		getContext: async () => context,
		getProcessIdentity: async () => Number(liveIdentity.processId),
		resolveTranscript: async () => transcriptPath,
		base: new URL('http://127.0.0.1'),
		token: 'test-token',
	};
	const firstSync = await runOnce(dependencies);
	assert.equal(firstSync.sessions, 1);
	assert.equal(work.overview().sessions[0].transcriptAvailable, true);
	const card = work.overview().sessions[0];
	assert.equal(card.askEnabled, true);
	assert.deepEqual(work.conversation(card.cardId).events.map((event) => event.text), [
		'Please inspect the checkout.',
		'The first check is complete.',
	]);

	work.ask({ id: card.cardId, requestId: 'integration-ask', message: 'Check one more thing.' });
	const resolveSession = async (sourceId, _state, refreshedContext) => sourceId === card.sourceId
		? { sourceId, identity: refreshedContext.identity || liveIdentity, agent: 'codex', state: 'idle', connected: true }
		: null;
	const refreshContext = async () => context;
	const state = JSON.parse(await readFile(stateFile, 'utf8'));
	const sent = await pollCommands({ state, context, request, resolveSession, refreshContext, herdrCommand });
	assert.equal(sent[0].reason, 'sent');
	assert.deepEqual(herdrCalls[0], ['agent', 'prompt', 'w1:p1', 'Check one more thing.']);
	assert.equal(work.conversation(card.cardId).commands.find((command) => command.requestId === 'integration-ask').status, 'sent');
	const replay = await pollCommands({ state, context, request, resolveSession, refreshContext, herdrCommand });
	assert.deepEqual(replay, []);
	assert.equal(herdrCalls.length, 1, 'a completed server command is not sent again');

	clockNow = new Date(clockNow.getTime() + 1_000);
	await runOnce(dependencies);
	assert.equal(work.conversation(card.cardId).events.at(-1).text, 'The follow-up is complete.');
	assert.equal(work.conversation(card.cardId).session.unread, 1);

	work.open({ id: card.cardId, requestId: 'integration-open' });
	const opened = await pollCommands({ state, context, request, resolveSession, refreshContext, herdrCommand });
	assert.equal(opened[0].reason, 'sent');
	assert.deepEqual(herdrCalls.at(-1), ['agent', 'focus', 'w1:p1']);

	work.ask({ id: card.cardId, requestId: 'replace-before-claim', message: 'Do not send to a replacement.' });
	liveIdentity = { ...liveIdentity, processId: '9999' };
	context = fixtureContext(liveIdentity);
	const rejected = await pollCommands({ state, context, request, resolveSession, refreshContext, herdrCommand });
	assert.equal(rejected[0].reason, 'identity-changed');
	await runOnce(dependencies);
	assert.equal(work.conversation(card.cardId).commands.find((command) => command.requestId === 'replace-before-claim').status, 'failed');
	assert.equal(herdrCalls.length, 2);

	work.ask({ id: card.cardId, requestId: 'replace-after-claim', message: 'Do not send after a claimed replacement.' });
	let refreshCount = 0;
	const replacedAfterClaim = await pollCommands({
		state,
		context,
		request,
		resolveSession,
		refreshContext: async () => {
			refreshCount++;
			return { identity: refreshCount >= 3 ? { ...liveIdentity, processId: '10000' } : liveIdentity };
		},
		herdrCommand,
	});
	assert.equal(replacedAfterClaim[0].reason, 'identity-changed-before-send');
	assert.equal(work.conversation(card.cardId).commands.find((command) => command.requestId === 'replace-after-claim').status, 'failed');
	assert.equal(herdrCalls.length, 2);
});

test('active transcript backlogs catch up in bounded fair cycles without waiting for lifecycle events', async t => {
	const { directory, filename } = await withTempState(t);
	const files = [path.join(directory, 'large.jsonl'), path.join(directory, 'healthy.jsonl')];
	for (const [i, file] of files.entries()) await writeFile(file, `${codexRecord(i, `initial-${i}`, 'user', 'Initial prompt.')}\n`);
	const identity = { terminalId: 'large-terminal', sessionId: 'large-session', paneId: 'w1:p1', agent: 'codex' };
	const context = fixtureContext(identity, 'working');
	context.snapshot.panes.push({ ...context.snapshot.panes[0], pane_id: 'w1:p2', terminal_id: 'healthy-terminal', agent_session: { kind: 'id', value: 'healthy-session' } });
	const work = createWorkStore({ file: path.join(directory, 'work.json') });
	const dependencies = {
		request: inMemoryWorkRequest(work), getContext: async () => context,
		getProcessIdentity: async () => null, resolveResumeHook: async () => null,
		resolveTranscript: async pane => files[pane.pane_id === 'w1:p1' ? 0 : 1],
		base: new URL('http://127.0.0.1'), token: 'fixture', skipCommandPolling: true,
	};
	await runOnce(dependencies);
	const toolRow = size => `${JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'x'.repeat(size) } })}\n`;
	await appendFile(files[0], toolRow(730_000) + toolRow(70_000).repeat(8) + `${codexRecord(10, 'after-large', 'user', 'Prompt after large output.')}\n`);
	await appendFile(files[1], `${codexRecord(11, 'healthy-new', 'user', 'Healthy session prompt.')}\n`);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 4000);
	t.after(() => clearTimeout(timeout));
	const errors = [];
	let cycles = 0, polls = 0, finalResult;
	let prior = JSON.parse(await readFile(filename, 'utf8'));
	await runEventDriven({
		runCycle: async () => {
			finalResult = await runOnce(dependencies); cycles++;
			const current = JSON.parse(await readFile(filename, 'utf8'));
			for (const [source, transcript] of Object.entries(current.transcripts)) for (const [file, cursor] of Object.entries(transcript.files)) {
				assert.ok(cursor.offset - prior.transcripts[source].files[file].offset <= 128 * 1024, 'each session keeps its per-cycle read limit');
			}
			prior = current;
			const sessions = work.overview().sessions;
			if (cycles === 1) assert.ok(sessions.some(s => s.latestRequest === 'Healthy session prompt.'), 'another session is not starved by the backlog');
			if (cycles === 2) await appendFile(files[0], toolRow(20_000) + `${codexRecord(12, 'active-new', 'user', 'Latest active prompt.')}\n`);
			if (!finalResult.hasMore && sessions.some(s => s.latestRequest === 'Latest active prompt.')) controller.abort();
			return finalResult;
		},
		pollCycle: async () => { polls++; }, getPaneIds: async () => [], subscribe: () => ({ close() {} }), appendEvent: async () => {},
		signal: controller.signal, catchupMs: 1, reconcileMs: 60_000, pollMs: 5,
		sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))), onError: error => errors.push(error),
	});
	assert.deepEqual(errors, []);
	assert.ok(cycles > 2 && cycles < 20);
	assert.ok(polls > 0, 'commands keep polling while transcripts catch up');
	assert.equal(finalResult.hasMore, false);
	const session = work.overview().sessions.find(s => s.identity.sessionId === 'large-session');
	assert.equal(session.latestRequest, 'Latest active prompt.');
	assert.equal(work.conversation(session.cardId).events.filter(e => e.kind === 'note').length, 1, 'one oversized record produces one gap');
});

test('failed catch-up cycles wait for normal recovery rather than retrying rapidly', async () => {
	const controller = new AbortController();
	let cycles = 0, errors = 0;
	const timeout = setTimeout(() => controller.abort(), 100);
	try {
		await runEventDriven({ runCycle: async () => { if (++cycles === 1) return { hasMore: true }; throw new Error('unavailable'); }, getPaneIds: async () => [], appendEvent: async () => {},
			subscribe: () => ({ close() {} }), signal: controller.signal, catchupMs: 1, reconcileMs: 60_000,
			sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))), onError: () => { errors++; } });
	} finally { clearTimeout(timeout); }
	assert.equal(cycles, 2);
	assert.equal(errors, 1);
});

test('notifications use only server-confirmed new replies and skip bootstrap history', async (t) => {
	const { directory } = await withTempState(t);
	const priorNotify = process.env.HERDR_WORK_NOTIFY;
	process.env.HERDR_WORK_NOTIFY = '1';
	t.after(() => { if (priorNotify === undefined) delete process.env.HERDR_WORK_NOTIFY; else process.env.HERDR_WORK_NOTIFY = priorNotify; });
	const transcriptPath = path.join(directory, 'codex-notify.jsonl');
	await writeFile(transcriptPath, `${codexRecord(1, 'old-reply', 'assistant', 'Historical reply.')}\n`);
	let clockNow = new Date(fallbackTime);
	const work = createWorkStore({ file: path.join(directory, 'work-store.json'), now: () => clockNow });
	const notifications = [];
	const liveIdentity = { terminalId: 'notify-terminal', sessionId: 'notify-session', paneId: 'w1:p3', agent: 'codex', processId: '12345' };
	const context = fixtureContext(liveIdentity);
	const dependencies = {
		request: inMemoryWorkRequest(work),
		getContext: async () => context,
		getProcessIdentity: async () => 12345,
		resolveTranscript: async () => transcriptPath,
		token: 'test-token', base: new URL('http://127.0.0.1'),
		notificationCommand: async (args) => { notifications.push(args); },
	};
	await runOnce(dependencies);
	assert.equal(notifications.length, 0, 'historical bootstrap replies do not notify');
	await appendFile(transcriptPath, `${codexRecord(2, 'new-reply', 'assistant', 'A new reply.')}\n`);
	clockNow = new Date(clockNow.getTime() + 1_000);
	await runOnce(dependencies);
	assert.equal(notifications.length, 1, 'only a reply returned in eventsAdded notifies');
	assert.deepEqual(notifications[0], ['notification', 'show', 'Todos · codex · Local / Discussion', '--body', 'Bridge fixture', '--sound', 'done']);
	await runOnce(dependencies);
	assert.equal(notifications.length, 1, 'repeated syncs do not notify the same event again');
	await writeFile(transcriptPath, `${codexRecord(1, 'replacement-history', 'assistant', 'A reply replayed after transcript replacement.') }\n`);
	clockNow = new Date(clockNow.getTime() + 1_000);
	await runOnce(dependencies);
	assert.equal(notifications.length, 1, 'a transcript replacement is imported as history without a notification');
});

test('deferred claims renew across more than the 60 second server lease', async (t) => {
	const { directory, filename } = await withTempState(t);
	let clockNow = new Date(fallbackTime);
	const work = createWorkStore({ file: path.join(directory, 'lease-store.json'), now: () => clockNow });
	let identity = { terminalId: 'lease-terminal', sessionId: 'lease-session', paneId: 'w1:p2', agent: 'codex', processId: '2001' };
	let connected = true;
	let agentState = 'idle';
	let context = fixtureContext(identity, agentState);
	const request = inMemoryWorkRequest(work);
	let sends = 0;
	const herdrCommand = async () => { sends++; };
	const session = (sourceId) => ({ sourceId, identity, agent: 'codex', state: agentState, connected });
	const refreshContext = async () => context;
	const resolveSession = async (sourceId) => session(sourceId);
	const state = { version: 1, bridgeId: 'lease-bridge', machine: 'Local', serverSession: context.serverSession, hookSessions: {}, transcripts: {}, journal: {}, bootstrapComplete: true };
	await writeFile(filename, JSON.stringify(state));
	const bootstrap = work.sync({
		bridgeId: state.bridgeId, machine: state.machine, serverSession: state.serverSession, completeInventory: true,
		sessions: [{ sourceId: 'lease-source', identity, workspace: 'Local', tab: 'Lease', title: 'Lease test', agent: 'codex', state: 'idle', connected: true, transcriptAvailable: false, askEnabled: true, events: [] }],
	});
	const cardId = bootstrap.sessions[0].cardId;
	work.ask({ id: cardId, requestId: 'lease-command', message: 'Wait until this is idle.' });
	const command = work.commands(state.bridgeId).commands[0];
	let resolves = 0;
	const first = await handleCommand(command, {
		state, request, refreshContext,
		resolveSession: async (sourceId) => ({ ...session(sourceId), state: ++resolves === 2 ? 'working' : 'idle' }),
		herdrCommand,
	});
	assert.equal(first.reason, 'busy-deferred');
	assert.equal(state.journal['lease-command'].status, 'deferred');

	for (let i = 0; i < 2; i++) {
		clockNow = new Date(clockNow.getTime() + 50_000);
		context = fixtureContext(identity, 'working');
		agentState = 'working';
		work.sync({
			bridgeId: state.bridgeId, machine: state.machine, serverSession: state.serverSession, completeInventory: true,
			sessions: [{ sourceId: 'lease-source', identity, workspace: 'Local', tab: 'Lease', title: 'Lease test', agent: 'codex', state: agentState, connected: true, transcriptAvailable: false, askEnabled: true, events: [] }],
		});
		await pollCommands({ state, context, request, resolveSession, refreshContext, herdrCommand });
		assert.equal(work.conversation(cardId).commands.find((item) => item.requestId === 'lease-command').status, 'claimed');
	}
	assert.ok(clockNow.getTime() - Date.parse(fallbackTime) > 60_000);
	clockNow = new Date(clockNow.getTime() + 20_000);
	agentState = 'idle';
	context = fixtureContext(identity, 'idle');
	work.sync({
		bridgeId: state.bridgeId, machine: state.machine, serverSession: state.serverSession, completeInventory: true,
		sessions: [{ sourceId: 'lease-source', identity, workspace: 'Local', tab: 'Lease', title: 'Lease test', agent: 'codex', state: 'idle', connected: true, transcriptAvailable: false, askEnabled: true, events: [] }],
	});
	const delivered = await pollCommands({ state, context, request, resolveSession, refreshContext, herdrCommand });
	assert.equal(delivered[0].reason, 'sent');
	assert.equal(sends, 1);
	assert.equal(work.conversation(cardId).commands.find((item) => item.requestId === 'lease-command').status, 'sent');
});


test('command delivery stays responsive while inventory is stalled and retries recover', async () => {
 const controller = new AbortController();
 let release, inventoryStarted = false, attempts = 0;
 const stalled = new Promise(resolve => { release = resolve; });
 const inventory = runEventDriven({ runCycle: async () => { inventoryStarted = true; await stalled; }, getPaneIds: async () => [], subscribe: () => ({ close() {} }), appendEvent: async () => {}, signal: controller.signal });
 while (!inventoryStarted) await new Promise(resolve => setTimeout(resolve, 1));
 const errors = [];
 await runCommandLoop({ signal: controller.signal, retryMs: 1, onError: error => errors.push(error.message), pollCycle: async () => {
  if (++attempts === 1) throw new Error('temporary disconnect');
  assert.equal(inventoryStarted, true);
  controller.abort();
 } });
 release();
 await inventory;
 assert.equal(attempts, 2);
 assert.deepEqual(errors, ['temporary disconnect']);
});

test('inventory finishing after a command preserves the newer durable receipt', async t => {
 const { directory, filename } = await withTempState(t);
 const work = createWorkStore({ file: path.join(directory, 'work.json') });
 const context = fixtureContext({ paneId: 'w1:p1', terminalId: 'term', agent: 'codex', sessionId: 'receipt-session' });
 const request = inMemoryWorkRequest(work);
 const dependencies = { request, getContext: async () => context, getProcessIdentity: async () => null, resolveResumeHook: async () => null, resolveTranscript: async () => null, base: new URL('http://127.0.0.1'), token: 'fixture', skipCommandPolling: true };
 await runOnce(dependencies);
 const initial = JSON.parse(await readFile(filename, 'utf8'));
 initial.journal.receipt = { status: 'claimed', updatedAt: fallbackTime };
 await writeFile(filename, JSON.stringify(initial));
 let release, started;
 const blocked = new Promise(resolve => { release = resolve; });
 const atSync = new Promise(resolve => { started = resolve; });
 const syncing = runOnce({ ...dependencies, request: async (route, options) => {
  if (route.endsWith('/bridge/sync')) { started(); await blocked; }
  return request(route, options);
 } });
 await atSync;
 const current = JSON.parse(await readFile(filename, 'utf8'));
 current.journal.receipt.status = 'sent';
 current.journal.newReceipt = { status: 'sent' };
 await writeFile(filename, JSON.stringify(current));
 release();
 await syncing;
 const finished = JSON.parse(await readFile(filename, 'utf8'));
 assert.equal(finished.journal.receipt.status, 'sent');
 assert.equal(finished.journal.newReceipt.status, 'sent');
});
