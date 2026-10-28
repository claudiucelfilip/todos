import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	bootstrapAgent, buildPiExtension, buildPlist, discoverSocket, installPlan, makePlan, mergeCodexHooks, resolveHerdrPath,
	parseArgs, parseHerdrSocket, runInstaller, validateBase,
} from './install-work-bridge.mjs';

const runningStatus = 'client:\n  version: test\nserver:\n  status: running\n  socket: /tmp/herdr-test.sock\n';

test('argument parsing defaults to dry run and validates flags', () => {
	assert.deepEqual(parseArgs(['--base', 'https://todos.example', '--token-file', '/tmp/token']), {
		install: false, dryRun: true, noStart: false, session: 'default', base: 'https://todos.example', tokenFile: '/tmp/token',
	});
	assert.equal(parseArgs(['--install', '--no-start', '--session', 'test']).noStart, true);
	assert.throws(() => parseArgs(['--base']), /requires a value/);
	assert.throws(() => parseArgs(['--install', '--dry-run']), /Choose either/);
});

test('base and status validation reject unsafe endpoints and guessed sockets', () => {
	assert.equal(validateBase('https://work.example/path/'), 'https://work.example/path');
	assert.equal(validateBase('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
	assert.throws(() => validateBase('http://work.example'), /loopback/);
	assert.throws(() => validateBase('file:///tmp/x'), /http\(s\)/);
	assert.throws(() => parseHerdrSocket('server:\n  status: stopped\n  socket: /tmp/x\n'), /not running/);
	assert.throws(() => parseHerdrSocket('server:\n  status: running\n'), /socket path/);
	assert.equal(parseHerdrSocket(runningStatus), '/tmp/herdr-test.sock');
});

test('socket discovery uses the selected session status command', async () => {
	let call;
	const socket = await discoverSocket({ session: 'staging', herdrPath: '/bin/herdr', execFile: async (...args) => { call = args; return { stdout: runningStatus }; } });
	assert.equal(socket, '/tmp/herdr-test.sock');
	assert.deepEqual(call.slice(0, 2), ['/bin/herdr', ['--session', 'staging', 'status']]);
});

test('Herdr executable is resolved with which and realpath before PATH construction', async () => {
	let calls = [];
	const resolved = await resolveHerdrPath({
		executable: 'herdr',
		execFile: async (...args) => { calls.push(args.slice(0, 2)); return { stdout: '/opt/homebrew/bin/herdr\n' }; },
		realpathFn: async (file) => { assert.equal(file, '/opt/homebrew/bin/herdr'); return '/private/opt/homebrew/bin/herdr'; },
	});
	assert.deepEqual(calls[0], ['/usr/bin/which', ['herdr']]);
	assert.equal(resolved, '/private/opt/homebrew/bin/herdr');
});

test('launchctl bootstrap retries only transient exit-5 I/O failures', async () => {
	const waits = [];
	let attempts = 0;
	const retried = await bootstrapAgent(async (_command, args) => {
		assert.deepEqual(args, ['bootstrap', 'gui/501', '/fixture/bridge.plist']);
		if (attempts++ === 0) {
			const error = new Error('launchctl bootstrap failed: 5: Input/output error');
			error.code = 5;
			error.stderr = 'Bootstrap failed: 5: Input/output error';
			throw error;
		}
		return { stdout: 'started' };
	}, 'gui/501', '/fixture/bridge.plist', { sleep: async ms => waits.push(ms) });
	assert.deepEqual(retried, { stdout: 'started' });
	assert.equal(attempts, 2);
	assert.deepEqual(waits, [250]);
	let permanentAttempts = 0;
	const permanent = new Error('launchctl bootstrap failed: 5: Service already loaded');
	permanent.code = 5;
	permanent.stderr = 'Bootstrap failed: 5: Service already loaded';
	await assert.rejects(bootstrapAgent(async () => { permanentAttempts++; throw permanent; }, 'gui/501', '/fixture/bridge.plist', { sleep: async () => assert.fail('non-I/O error must not retry') }), error => error === permanent);
	assert.equal(permanentAttempts, 1);
});

test('Codex hooks merge without dropping existing hooks or duplicating Work hooks', () => {
	const original = { anotherSetting: true, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'keep-me' }] }] } };
	const once = mergeCodexHooks(JSON.stringify(original), { nodePath: '/usr/bin/node', bridgePath: '/home/u/.local/share/todos-work/scripts/herdr-bridge.mjs' });
	const twice = mergeCodexHooks(once, { nodePath: '/usr/bin/node', bridgePath: '/home/u/.local/share/todos-work/scripts/herdr-bridge.mjs' });
	assert.deepEqual(JSON.parse(twice), JSON.parse(once));
	const merged = JSON.parse(once);
	assert.equal(merged.anotherSetting, true);
	assert.equal(merged.hooks.SessionStart.length, 2);
	assert.equal(merged.hooks.SessionStart[0].hooks[0].command, 'keep-me');
	assert.equal(merged.hooks.Stop[0].hooks[0].env, undefined, 'Codex hook environment is set in the shell command');
	assert.equal(merged.hooks.Stop[0].hooks[0].async, true);
	assert.equal(merged.hooks.Stop[0].hooks[0].timeout, 10);
	assert.match(merged.hooks.Stop[0].hooks[0].command, /HERDR_AGENT_KIND='codex'/);
	assert.match(merged.hooks.Stop[0].hooks[0].command, /if \[ "\$HERDR_ENV" = 1 \]/);
	assert.match(merged.hooks.Stop[0].hooks[0].command, />\/dev\/null; fi$/);
	assert.throws(() => mergeCodexHooks('{', { nodePath: 'node', bridgePath: 'bridge' }), /valid JSON/);
});

test('plist has exact socket, token path, secure state path, and limited PATH', () => {
	const text = buildPlist({ nodePath: '/nvm/bin/node', herdrPath: '/opt/homebrew/bin/herdr', bridgePath: '/home/u/share/scripts/herdr-bridge.mjs', socket: '/Users/u/.config/herdr/custom.sock', base: 'https://todos.example', tokenFile: '/home/u/.local/state/todos-work/bridge-token', statePath: '/home/u/.local/state/todos-work/herdr-bridge.json', machine: 'desk' });
	for (const expected of ['/Users/u/.config/herdr/custom.sock', 'HERDR_ENV', 'HERDR_WORK_NOTIFY', 'https://todos.example', 'desk', '/nvm/bin:/opt/homebrew/bin:/usr/bin:/bin', 'StandardOutPath', 'StandardErrorPath', '/home/u/.local/state/todos-work/bridge.log']) assert.ok(text.includes(expected));
	assert.ok(text.includes('<string>/nvm/bin/node</string>'));
	assert.ok(text.includes('<string>/home/u/share/scripts/herdr-bridge.mjs</string>'));
	assert.ok(!text.includes('bridge-secret'));
});

test('Pi extension uses verified session manager getters and lifecycle hooks', () => {
	const text = buildPiExtension({ nodePath: '/node', bridgePath: '/bridge.mjs' });
	assert.match(text, /getSessionId\(\)/);
	assert.match(text, /getSessionFile\(\)/);
	assert.match(text, /pi\.on\("session_start"/);
	assert.match(text, /pi\.on\("agent_end"/);
	assert.match(text, /HERDR_AGENT_KIND: "pi"/);
	assert.doesNotMatch(text, /"claude"/);
});

test('dry run reports planned paths without writing to the target home', async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'work-installer-dry-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const token = path.join(root, 'source-token');
	await writeFile(token, 'secret-do-not-print');
	const logs = [];
	const result = await runInstaller(['--base', 'https://todos.example', '--token-file', token], {
		home: path.join(root, 'home'), platform: 'darwin', nodePath: '/node', herdrPath: '/herdr', resolveHerdrPath: async (file) => file,
		discoverSocket: async () => '/tmp/test.sock', hostname: () => 'fixture-machine', output: (line) => logs.push(line),
	});
	assert.equal(result.result.state, 'dry-run');
	assert.ok(logs.some((line) => line.includes('bridge-token')));
	assert.ok(!logs.join('\n').includes('secret-do-not-print'));
	await assert.rejects(stat(path.join(root, 'home')), { code: 'ENOENT' });
});

test('install writes only fixture files with mode 0600, backs up existing user configs, and targets only its launch job', async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'work-installer-install-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const home = path.join(root, 'home');
	const token = path.join(root, 'source-token');
	await writeFile(token, 'test-token-content');
	const hooksPath = path.join(home, '.codex/hooks.json');
	const plistPath = path.join(home, 'Library/LaunchAgents/org.clawdiu.todos-work-bridge.plist');
	await (await import('node:fs/promises')).mkdir(path.dirname(hooksPath), { recursive: true });
	await (await import('node:fs/promises')).mkdir(path.dirname(plistPath), { recursive: true });
	await writeFile(hooksPath, '{"hooks":{"Other":[]}}\n');
	await writeFile(plistPath, 'old plist');
	const plan = await makePlan({ install: true, dryRun: false, noStart: false, session: 'default', base: 'https://todos.example', tokenFile: token }, {
		home, platform: 'darwin', nodePath: '/node/bin/node', herdrPath: '/opt/homebrew/bin/herdr', resolveHerdrPath: async (file) => file,
		discoverSocket: async () => '/tmp/actual.sock', hostname: () => 'fixture',
	});
	const calls = [];
	const result = await installPlan(plan, { home, uid: 501, execFile: async (command, args) => { calls.push([command, args]); return { stdout: 'state = running\n' }; } });
	assert.equal(result.state, 'running');
	assert.deepEqual(calls.map((call) => call[1][0]), ['bootout', 'bootstrap', 'print']);
	assert.deepEqual(calls[0][1], ['bootout', 'gui/501/org.clawdiu.todos-work-bridge']);
	assert.ok(calls.every(([command, args]) => command === 'launchctl' && (args.at(-1).includes('org.clawdiu.todos-work-bridge') || args[1].includes('org.clawdiu.todos-work-bridge'))));
	assert.equal((await readFile(plan.paths.tokenFile, 'utf8')), 'test-token-content');
	assert.equal((await stat(plan.paths.tokenFile)).mode & 0o777, 0o600);
	assert.equal((await readFile(plan.paths.copiedBridge, 'utf8')).includes('registerHookFromStdin'), true);
	assert.equal((await readFile(plan.paths.copiedTranscript, 'utf8')).length > 0, true);
	assert.equal((await readFile(plan.paths.copiedEvents, 'utf8')).includes('events.subscribe'), true);
	assert.equal((await readFile(plan.paths.copiedRestore, 'utf8')).includes('inspectResumeTranscript'), true);
	assert.ok((await readdir(path.dirname(hooksPath))).some((name) => name.startsWith('hooks.json.backup-')));
	assert.ok((await readdir(path.dirname(plistPath))).some((name) => name.startsWith('org.clawdiu.todos-work-bridge.plist.backup-')));
	assert.ok(JSON.parse(await readFile(hooksPath, 'utf8')).hooks.Other);
	assert.ok((await readFile(plistPath, 'utf8')).includes('/tmp/actual.sock'));
	const backupsBeforeSecondRun = (await readdir(path.dirname(hooksPath))).filter((name) => name.startsWith('hooks.json.backup-')).length;
	plan.options.noStart = true;
	await installPlan(plan, { home });
	const backupsAfterSecondRun = (await readdir(path.dirname(hooksPath))).filter((name) => name.startsWith('hooks.json.backup-')).length;
	assert.equal(backupsAfterSecondRun, backupsBeforeSecondRun, 'a repeated install leaves identical config and does not create needless backups');
});

test('no-start installs files without invoking launchctl', async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'work-installer-no-start-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const token = path.join(root, 'token');
	await writeFile(token, 'token');
	const plan = await makePlan({ install: true, noStart: true, session: 'default', base: 'https://todos.example', tokenFile: token }, {
		home: path.join(root, 'home'), platform: 'darwin', nodePath: '/node', herdrPath: '/herdr', resolveHerdrPath: async (file) => file, discoverSocket: async () => '/tmp/socket',
	});
	const result = await installPlan(plan, { home: path.join(root, 'home'), execFile: async () => { throw new Error('launchctl should not run'); } });
	assert.equal(result.state, 'not-started');
});
