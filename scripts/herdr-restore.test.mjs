import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectResumeTranscript, inspectResumeTranscriptPath, resumeArguments, restoreLabel } from '../shared/herdr-restore.mjs';

test('native resume IDs cannot be interpreted as CLI flags', async () => {
	for (const agent of ['codex', 'claude', 'pi']) {
		for (const sessionId of ['--last', '--continue', '-c', '../session', 'session\n--last']) {
			assert.throws(() => resumeArguments({ agent, sessionId, cwd: '/project', transcriptPath: '/sessions/exact.jsonl' }), /incomplete/);
			assert.equal(await inspectResumeTranscript(agent, sessionId, '/sessions/exact.jsonl'), null);
		}
	}
});

async function fixture(agent) {
	const home = await mkdtemp(path.join(os.tmpdir(), 'herdr-resume-'));
	const cwd = path.join(home, 'project');
	const sessionRoot = agent === 'codex' ? path.join(home, '.codex/sessions')
		: agent === 'claude' ? path.join(home, '.claude/projects')
			: path.join(home, '.pi/agent/sessions');
	const transcriptPath = path.join(sessionRoot, 'fixture.jsonl');
	await mkdir(cwd, { recursive: true });
	await mkdir(sessionRoot, { recursive: true });
	return { home, cwd, sessionRoot, transcriptPath };
}

test('Codex resume metadata requires exact native ID and recorded existing CWD', async (t) => {
	const data = await fixture('codex');
	t.after(() => rm(data.home, { recursive: true, force: true }));
	await writeFile(data.transcriptPath, `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-session', cwd: data.cwd } })}\n`);
	assert.deepEqual(await inspectResumeTranscript('codex', 'codex-session', data.transcriptPath, { home: data.home }), {
		agent: 'codex', sessionId: 'codex-session', transcriptPath: await realpath(data.transcriptPath), cwd: await realpath(data.cwd),
	});
	assert.equal(await inspectResumeTranscript('codex', 'different-session', data.transcriptPath, { home: data.home }), null);
});

test('Claude resume metadata is read only from a row carrying the exact session ID', async (t) => {
	const data = await fixture('claude');
	t.after(() => rm(data.home, { recursive: true, force: true }));
	await writeFile(data.transcriptPath, [
		JSON.stringify({ type: 'user', sessionId: 'other-session', cwd: '/missing/wrong' }),
		JSON.stringify({ type: 'user', sessionId: 'claude-session', cwd: data.cwd }),
	].join('\n') + '\n');
	const target = await inspectResumeTranscript('claude', 'claude-session', data.transcriptPath, { home: data.home });
	assert.equal(target?.cwd, await realpath(data.cwd));
	assert.equal(await inspectResumeTranscript('claude', 'other-session', data.transcriptPath, { home: data.home }), null);
});

test('Pi resume uses the exact session header and canonical working directory', async (t) => {
	const data = await fixture('pi');
	t.after(() => rm(data.home, { recursive: true, force: true }));
	await writeFile(data.transcriptPath, `${JSON.stringify({ type: 'session', id: 'pi-session', cwd: data.cwd })}\n`);
	assert.equal((await inspectResumeTranscript('pi', 'pi-session', data.transcriptPath, { home: data.home }))?.cwd, await realpath(data.cwd));
});

test('Pi process resume paths derive identity only from a verified transcript header and CWD', async (t) => {
	const data = await fixture('pi');
	t.after(() => rm(data.home, { recursive: true, force: true }));
	await writeFile(data.transcriptPath, `${JSON.stringify({ type: 'session', id: 'pi-session', cwd: data.cwd })}\n`);
	assert.deepEqual(await inspectResumeTranscriptPath('pi', data.transcriptPath, { home: data.home }), {
		agent: 'pi', sessionId: 'pi-session', transcriptPath: await realpath(data.transcriptPath), cwd: await realpath(data.cwd),
	});
	await writeFile(data.transcriptPath, `${JSON.stringify({ type: 'session', id: 'pi-session', cwd: '/missing' })}\n`);
	assert.equal(await inspectResumeTranscriptPath('pi', data.transcriptPath, { home: data.home }), null);
});

test('restore rejects transcript paths outside the agent session store', async (t) => {
	const data = await fixture('codex');
	t.after(() => rm(data.home, { recursive: true, force: true }));
	const external = path.join(data.home, 'outside.jsonl');
	await writeFile(external, `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-session', cwd: data.cwd } })}\n`);
	const link = path.join(data.sessionRoot, 'linked.jsonl');
	await symlink(external, link);
	assert.equal(await inspectResumeTranscript('codex', 'codex-session', link, { home: data.home }), null);
});

test('native resume arguments preserve IDs and paths as separate argv values', () => {
	assert.deepEqual(resumeArguments({ agent: 'codex', sessionId: 'codex-123', cwd: '/project', transcriptPath: '/sessions/codex.jsonl' }), ['resume', 'codex-123']);
	assert.deepEqual(resumeArguments({ agent: 'claude', sessionId: 'claude-123', cwd: '/project', transcriptPath: '/sessions/claude.jsonl' }), ['--resume', 'claude-123']);
	assert.deepEqual(resumeArguments({ agent: 'pi', sessionId: 'pi-123', cwd: '/project', transcriptPath: '/sessions/pi session.jsonl' }), ['--session', '/sessions/pi session.jsonl']);
	assert.throws(() => resumeArguments({ agent: 'gemini', sessionId: 'sid', cwd: '/project', transcriptPath: '/sessions/sid' }), /does not have a verified native resume command/);
});

test('restore labels remain readable and unique per request', () => {
	assert.equal(restoreLabel('Quarterly plan', 'request-12345678'), 'Work · Quarterly plan · 12345678');
	assert.match(restoreLabel('a\n'.repeat(100), 'request-abcdefgh'), /^Work · (?:a ){1,55}a · abcdefgh$/u);
	assert.throws(() => restoreLabel('Quarterly plan', ''), /request ID is invalid/);
});
