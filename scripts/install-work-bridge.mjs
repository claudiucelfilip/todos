#!/usr/bin/env node
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { hostname as osHostname, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chmod, copyFile, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const execFileDefault = promisify(execFileCallback);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LABEL = 'org.clawdiu.todos-work-bridge';

export function parseArgs(argv) {
	const opts = { install: false, dryRun: false, noStart: false, session: 'default' };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--install') opts.install = true;
		else if (arg === '--dry-run') opts.dryRun = true;
		else if (arg === '--no-start') opts.noStart = true;
		else if (['--base', '--token-file', '--machine', '--session'].includes(arg)) {
			if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`${arg} requires a value`);
			opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
		} else throw new Error(`Unknown option: ${arg}`);
	}
	if (opts.install && opts.dryRun) throw new Error('Choose either --install or --dry-run');
	if (!opts.install && !opts.dryRun) opts.dryRun = true;
	return opts;
}

function loopback(host) {
	return host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function validateBase(value) {
	let url;
	try { url = new URL(value); } catch { throw new Error('--base must be an absolute http(s) URL'); }
	if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('--base must be an http(s) URL without credentials, query, or fragment');
	if (url.protocol === 'http:' && !loopback(url.hostname.toLowerCase())) throw new Error('Plain HTTP is allowed only for loopback hosts');
	return url.toString().replace(/\/$/, '');
}

export function parseHerdrSocket(statusOutput) {
	const lines = String(statusOutput).split(/\r?\n/);
	const serverAt = lines.findIndex((line) => /^\s*server:\s*$/.test(line));
	if (serverAt < 0) throw new Error('Herdr status did not report a server section');
	const serverLines = [];
	for (let i = serverAt + 1; i < lines.length && !/^\S/.test(lines[i]); i++) serverLines.push(lines[i]);
	if (!serverLines.some((line) => /^\s*status:\s*running\s*$/.test(line))) throw new Error('Herdr server is not running for the requested session');
	const socketLine = serverLines.find((line) => /^\s*socket:\s*\S+\s*$/.test(line));
	const socket = socketLine?.match(/^\s*socket:\s*(\S+)\s*$/)?.[1];
	if (!socket || !path.isAbsolute(socket) || socket.includes('\0')) throw new Error('Herdr status did not provide a valid socket path');
	return socket;
}

export async function discoverSocket({ session = 'default', herdrPath = 'herdr', execFile = execFileDefault } = {}) {
	const { stdout } = await execFile(herdrPath, ['--session', session, 'status'], { timeout: 10_000, maxBuffer: 1024 * 1024 });
	return parseHerdrSocket(stdout);
}

export async function resolveHerdrPath({ executable = 'herdr', execFile = execFileDefault, realpathFn = realpath } = {}) {
	let candidate = executable;
	if (!path.isAbsolute(candidate)) {
		const { stdout } = await execFile('/usr/bin/which', [candidate], { timeout: 10_000, maxBuffer: 64 * 1024 });
		candidate = String(stdout).trim().split(/\r?\n/)[0];
	}
	if (!path.isAbsolute(candidate)) throw new Error('Could not resolve Herdr to an absolute executable path');
	return realpathFn(candidate);
}

function isBootstrapIoError(error) {
	const exitCode = Number(error?.code ?? error?.exitCode);
	const details = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
	return exitCode === 5 && /(?:input\/output|i\/o) error/i.test(details);
}

export async function bootstrapAgent(execFile, domain, plistPath, { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
	const delays = [250, 500];
	for (let attempt = 0; ; attempt++) {
		try {
			return await execFile('launchctl', ['bootstrap', domain, plistPath], { timeout: 10_000 });
		} catch (error) {
			if (!isBootstrapIoError(error) || attempt >= delays.length) throw error;
			await sleep(delays[attempt]);
		}
	}
}

function xml(value) {
	return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function buildPlist({ nodePath, bridgePath, socket, base, tokenFile, statePath, machine, herdrPath }) {
	const env = {
		HERDR_ENV: '1', HERDR_SOCKET_PATH: socket, TODOS_BASE: base, TODOS_WORK_TOKEN_FILE: tokenFile,
		HERDR_WORK_STATE: statePath, HERDR_WORK_MACHINE: machine, HERDR_WORK_NOTIFY: '1',
		PATH: [...new Set([path.dirname(nodePath), path.dirname(herdrPath), '/opt/homebrew/bin', '/usr/bin', '/bin'])].join(':'),
	};
	const dict = Object.entries(env).map(([key, value]) => `\t\t<key>${xml(key)}</key><string>${xml(value)}</string>`).join('\n');
	const args = [nodePath, bridgePath].map((arg) => `\t\t<string>${xml(arg)}</string>`).join('\n');
	const logPath = path.join(path.dirname(statePath), 'bridge.log');
	return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n\t<key>Label</key><string>${LABEL}</string>\n\t<key>ProgramArguments</key><array>\n${args}\n\t</array>\n\t<key>EnvironmentVariables</key><dict>\n${dict}\n\t</dict>\n\t<key>StandardOutPath</key><string>${xml(logPath)}</string>\n\t<key>StandardErrorPath</key><string>${xml(logPath)}</string>\n\t<key>RunAtLoad</key><true/>\n\t<key>KeepAlive</key><true/>\n</dict></plist>\n`;
}

function hookCommand(nodePath, bridgePath, agent) {
	const invoke = `HERDR_AGENT_KIND=${escapeShell(agent)} ${escapeShell(nodePath)} ${escapeShell(bridgePath)} --hook`;
	return {
		type: 'command', async: true, timeout: 10,
		command: `if [ "$HERDR_ENV" = 1 ]; then ${invoke} >/dev/null; fi`,
	};
}

export function mergeCodexHooks(source, { nodePath, bridgePath }) {
	let doc;
	try { doc = source.trim() ? JSON.parse(source) : {}; } catch { throw new Error('Codex hooks.json is not valid JSON; leaving it unchanged'); }
	if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Codex hooks.json must contain an object');
	doc.hooks ??= {};
	if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) throw new Error('Codex hooks.json hooks must be an object');
	for (const event of ['SessionStart', 'Stop']) {
		doc.hooks[event] ??= [];
		if (!Array.isArray(doc.hooks[event])) throw new Error(`Codex ${event} hooks must be an array`);
		const hooks = doc.hooks[event];
		const exists = hooks.some((entry) => Array.isArray(entry?.hooks) && entry.hooks.some((hook) => hook?.type === 'command' && hook.command?.includes(bridgePath) && hook.command?.includes('--hook')));
		if (!exists) hooks.push({ hooks: [hookCommand(nodePath, bridgePath, 'codex')] });
	}
	return `${JSON.stringify(doc, null, 2)}\n`;
}

export function buildPiExtension({ nodePath, bridgePath }) {
	const node = JSON.stringify(nodePath);
	const bridge = JSON.stringify(bridgePath);
	return `import { spawn } from "node:child_process";\nimport type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";\n\nconst nodePath = ${node};\nconst bridgePath = ${bridge};\n\nfunction register(ctx: ExtensionContext): void {\n  const sessionId = ctx.sessionManager.getSessionId();\n  const transcriptPath = ctx.sessionManager.getSessionFile();\n  if (!sessionId || !transcriptPath) return;\n  const child = spawn(nodePath, [bridgePath, "--hook"], {\n    env: { ...process.env, HERDR_AGENT_KIND: "pi" },\n    stdio: ["pipe", "ignore", "ignore"],\n  });\n  child.on("error", () => {});\n  child.stdin.end(JSON.stringify({ session_id: sessionId, transcript_path: transcriptPath, agent: "pi" }));\n}\n\nexport default function (pi: ExtensionAPI): void {\n  pi.on("session_start", (_event, ctx) => register(ctx));\n  pi.on("agent_end", (_event, ctx) => register(ctx));\n}\n`;
}

function escapeShell(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }

async function exists(file) { try { await lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }

async function backupPath(file) {
	const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
	let target = `${file}.backup-${stamp}`;
	let suffix = 1;
	while (await exists(target)) target = `${file}.backup-${stamp}-${suffix++}`;
	await copyFile(file, target);
	await chmod(target, 0o600);
	const handle = await open(target, 'r');
	try { await handle.sync(); } finally { await handle.close(); }
	return target;
}

async function writeSecure(file, contents, mode = 0o600) {
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${process.pid}-${randomUUID()}`);
	let handle;
	try {
		handle = await open(temp, 'wx', mode);
		await handle.writeFile(contents);
		await handle.sync();
		await handle.close();
		handle = null;
		await chmod(temp, mode);
		await rename(temp, file);
		const dir = await open(path.dirname(file), 'r');
		try { await dir.sync(); } finally { await dir.close(); }
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		await rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

export async function makePlan(options, deps = {}) {
	const home = deps.home ?? homedir();
	const nodePath = deps.nodePath ?? process.execPath;
	const platform = deps.platform ?? process.platform;
	if (platform !== 'darwin') throw new Error('This installer supports macOS only');
	if (!options.base) throw new Error('--base is required');
	if (!options.tokenFile) throw new Error('--token-file is required');
	const base = validateBase(options.base);
	const machine = options.machine?.trim() || (deps.hostname ?? osHostname)();
	if (!machine || machine.length > 160 || /[\0\r\n]/.test(machine)) throw new Error('--machine must be 1 to 160 safe characters');
	const session = options.session || 'default';
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(session)) throw new Error('--session must be a safe Herdr session name');
	const herdrPath = await (deps.resolveHerdrPath
		? deps.resolveHerdrPath(deps.herdrPath ?? 'herdr')
		: resolveHerdrPath({ executable: deps.herdrPath ?? 'herdr', execFile: deps.execFile }));
	const socket = await (deps.discoverSocket ?? discoverSocket)({ session, herdrPath, execFile: deps.execFile });
	const shareDir = path.join(home, '.local/share/todos-work');
	const copiedBridge = path.join(shareDir, 'scripts/herdr-bridge.mjs');
	const copiedTranscript = path.join(shareDir, 'shared/herdr-transcripts.mjs');
	const copiedEvents = path.join(shareDir, 'shared/herdr-events.mjs');
	const copiedRestore = path.join(shareDir, 'shared/herdr-restore.mjs');
	const stateDir = path.join(home, '.local/state/todos-work');
	const tokenFile = path.join(stateDir, 'bridge-token');
	const statePath = path.join(stateDir, 'herdr-bridge.json');
	const plistPath = path.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
	const codexHooks = path.join(home, '.codex/hooks.json');
	const piExtension = path.join(home, '.pi/agent/extensions/todos-work.ts');
	const tokenStat = await stat(options.tokenFile);
	if (!tokenStat.isFile() || tokenStat.size < 1 || tokenStat.size > 16 * 1024) throw new Error('--token-file must be a nonempty regular file under 16 KiB');
	const [plistSource, hooksSource, eventsSource, restoreSource] = await Promise.all([
		readFile(path.join(ROOT, 'scripts/herdr-bridge.mjs')),
		readFile(path.join(ROOT, 'shared/herdr-transcripts.mjs')),
		readFile(path.join(ROOT, 'shared/herdr-events.mjs')),
		readFile(path.join(ROOT, 'shared/herdr-restore.mjs')),
	]);
	const piSource = buildPiExtension({ nodePath, bridgePath: copiedBridge });
	let hooksText = '{}\n';
	if (await exists(codexHooks)) hooksText = await readFile(codexHooks, 'utf8');
	const mergedHooks = mergeCodexHooks(hooksText, { nodePath, bridgePath: copiedBridge });
	const plistText = buildPlist({ nodePath, bridgePath: copiedBridge, socket, base, tokenFile, statePath, machine, herdrPath });
	return {
		options: { ...options, base, machine, session }, paths: { shareDir, copiedBridge, copiedTranscript, copiedEvents, copiedRestore, stateDir, tokenFile, statePath, plistPath, codexHooks, piExtension },
		files: { bridge: plistSource, transcript: hooksSource, events: eventsSource, restore: restoreSource, pi: piSource, hooks: mergedHooks, plist: plistText },
		socket, nodePath, herdrPath,
	};
}

async function updateFile(file, contents, { mode = 0o600, backup = true } = {}) {
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	if (await exists(file)) {
		const info = await lstat(file);
		if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Refusing to replace non-regular file: ${file}`);
		const current = await readFile(file);
		if (current.equals(Buffer.from(contents))) {
			await chmod(file, mode);
			return false;
		}
		if (backup) await backupPath(file);
	}
	await writeSecure(file, contents, mode);
	return true;
}

export async function installPlan(plan, deps = {}) {
	const tokenSource = plan.options.tokenFile;
	const tokenBytes = await readFile(tokenSource);
	if (!tokenBytes.length || tokenBytes.length > 16 * 1024) throw new Error('Token file became empty or exceeded 16 KiB');
	await updateFile(plan.paths.copiedBridge, plan.files.bridge, { mode: 0o600 });
	await updateFile(plan.paths.copiedTranscript, plan.files.transcript, { mode: 0o600 });
	await updateFile(plan.paths.copiedEvents, plan.files.events, { mode: 0o600 });
	await updateFile(plan.paths.copiedRestore, plan.files.restore, { mode: 0o600 });
	await updateFile(plan.paths.tokenFile, tokenBytes, { mode: 0o600 });
	await updateFile(plan.paths.plistPath, plan.files.plist, { mode: 0o600 });
	await updateFile(plan.paths.codexHooks, plan.files.hooks, { mode: 0o600 });
	await updateFile(plan.paths.piExtension, plan.files.pi, { mode: 0o600 });
	if (plan.options.noStart) return { started: false, state: 'not-started' };
	const execFile = deps.execFile ?? execFileDefault;
	const uid = deps.uid ?? process.getuid?.();
	if (!Number.isInteger(uid)) throw new Error('Could not determine the current macOS user id for launchctl');
	const domain = `gui/${uid}`;
	await execFile('launchctl', ['bootout', `${domain}/${LABEL}`], { timeout: 10_000 }).catch((error) => {
		if (/could not find|not found|no such process|service is not loaded/i.test(`${error.stderr || ''} ${error.message || ''}`)) return;
		throw error;
	});
	await bootstrapAgent(execFile, domain, plan.paths.plistPath, { sleep: deps.sleep });
	let state = 'unknown';
	try {
		const { stdout } = await execFile('launchctl', ['print', `${domain}/${LABEL}`], { timeout: 10_000 });
		state = stdout.match(/\bstate\s*=\s*(\w+)/)?.[1] ?? 'loaded';
	} catch { state = 'loaded; launchctl state unavailable'; }
	return { started: true, state };
}

export async function runInstaller(argv, deps = {}) {
	const options = parseArgs(argv);
	const plan = await makePlan(options, deps);
	const output = deps.output ?? console.log;
	if (options.dryRun) {
		output('Dry run. No files were written. Planned paths:');
		for (const p of Object.values(plan.paths)) output(`- ${p}`);
		output(`- Herdr socket: ${plan.socket}`);
		return { plan, result: { started: false, state: 'dry-run' } };
	}
	const result = await installPlan(plan, deps);
	output(`Installed Work bridge. LaunchAgent: ${result.state}.`);
	output(`Codex hooks are updated; an already-running Codex process may need a new trusted session to load them.`);
	output('Claude uses native session identity and does not need a hook. Pi uses the installed extension.');
	return { plan, result };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	runInstaller(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
