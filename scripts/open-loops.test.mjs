import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkStore } from '../shared/work-store.mjs';
import { startServer, stopServer } from './test-server.mjs';

const event = (id, kind, text, at) => ({ id, kind, text, at });
const session = (sourceId, state, events = [], extra = {}) => ({
	sourceId, identity: { paneId: `pane-${sourceId}`, terminalId: `terminal-${sourceId}`, sessionId: `native-${sourceId}`, agent: 'claude' },
	workspaceId: 'w1', workspace: 'wpcom-git', tabId: `tab-${sourceId}`, tab: 'global footer', title: `Agent ${sourceId}`, agent: 'claude',
	state, connected: state !== 'offline', transcriptAvailable: true, historyWindow: 'recent', askEnabled: true, events, ...extra,
});
const payload = (sessions) => ({ bridgeId: 'bridge-a', machine: 'desk', serverSession: 'server-a', completeInventory: true, sessions });

test('a finished turn lights up until it is marked seen', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-open-loops-'));
	const file = path.join(dir, 'work.json');
	let now = new Date('2026-11-10T10:00:00.000Z');
	const tick = (seconds) => { now = new Date(now.getTime() + seconds * 1000); return now.toISOString(); };
	const open = () => createWorkStore({ file, now: () => now });
	try {
		let work = open();
		const u1 = event('u1', 'user', 'Clean up the footer.', now.toISOString());
		let view = work.sync(payload([session('a', 'working', [u1])])).sessions[0];
		assert.equal(view.needsLook, false, 'a working session is not waiting for a look');
		assert.equal(view.empty, false);

		const r1 = event('r1', 'reply', 'Both PRs pass CI.\n\nWhich one should I mark ready?', tick(60));
		view = work.sync(payload([session('a', 'idle', [u1, r1])])).sessions[0];
		assert.equal(view.needsLook, true, 'ending a turn lights the session');
		assert.equal(view.lookKind, 'question');
		assert.equal(view.unread, 1);

		tick(3600);
		work = open();
		view = work.sync(payload([session('a', 'idle', [u1, r1])])).sessions[0];
		assert.equal(view.needsLook, true, 'the light survives a restart and later syncs');

		view = work.looked({ ids: [view.cardId] }).sessions[0];
		assert.equal(view.needsLook, false, 'mark seen clears the light');
		assert.equal(view.unread, 0, 'mark seen also reads the replies');
		view = work.sync(payload([session('a', 'idle', [u1, r1])])).sessions[0];
		assert.equal(view.needsLook, false, 'a seen session stays quiet while nothing new happens');

		// A continuation summary is not a request and does not hide what the agent last said.
		const summary = event('u2', 'user', 'This session is being continued from a previous conversation that ran out of context.', tick(60));
		view = work.sync(payload([session('a', 'idle', [u1, r1, summary])])).sessions[0];
		assert.equal(view.latestRequest, 'Clean up the footer.');

		const u3 = event('u3', 'user', 'Mark the first one ready.', tick(60));
		view = work.sync(payload([session('a', 'working', [u1, r1, summary, u3])])).sessions[0];
		assert.equal(view.needsLook, false);
		const r3 = event('r3', 'reply', 'Done. The first PR is ready for review.', tick(30));
		view = work.sync(payload([session('a', 'idle', [u1, r1, summary, u3, r3])])).sessions[0];
		assert.equal(view.needsLook, true, 'the next finished turn lights it again');
		assert.equal(view.lookKind, 'result');

		// A session with no captured transcript still lights when it stops working.
		work.sync(payload([session('a', 'idle', [u1, r1, summary, u3, r3]), session('b', 'working', [], { transcriptAvailable: false })]));
		tick(30);
		const silent = work.sync(payload([session('a', 'idle', [u1, r1, summary, u3, r3]), session('b', 'idle', [], { transcriptAvailable: false })])).sessions[1];
		assert.equal(silent.empty, true);
		assert.equal(silent.needsLook, true);

		// Quiet for a week with nothing waiting: only the seen session is offered for archiving.
		work.looked({ ids: [view.cardId] });
		tick(8 * 86400);
		work.sync(payload([session('a', 'idle', [u1, r1, summary, u3, r3]), session('b', 'idle', [], { transcriptAvailable: false })]));
		assert.deepEqual(work.archiveCandidates({ days: 7 }).map((item) => item.cardId), [view.cardId]);
		work.setAutoArchive([{ cardId: view.cardId, archived: true }]);
		assert.ok(work.overview().sessions.find((item) => item.cardId === view.cardId).autoArchivedAt);
		work.setAutoArchive([{ cardId: view.cardId, archived: false, holdDays: 7 }]);
		assert.deepEqual(work.archiveCandidates({ days: 7 }), [], 'a card restored by hand is left alone for another period');

		// First load of an older store: only live sessions with an unanswered reply start lit.
		const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
		for (const card of Object.values(stored.cards)) { delete card.turnEndedAt; delete card.lookSeenAt; }
		fs.writeFileSync(file, JSON.stringify(stored));
		work = open();
		const loaded = work.overview().sessions;
		assert.equal(loaded.find((item) => item.cardId === view.cardId).turnEndedAt, r3.at);
		assert.equal(loaded.find((item) => item.cardId === silent.cardId).turnEndedAt, undefined);
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the server archives quiet seen sessions and brings them back on new work', async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-open-loops-server-'));
	const server = await startServer('server.js', { env: {
		DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'fixture-password', API_TOKEN: 'fixture-api', WORK_ENABLED: '1',
		WORK_ARCHIVE_DAYS: '0.00002', WORK_ARCHIVE_TICK_MS: '250',
	} });
	t.after(async () => { await stopServer(server.child); fs.rmSync(dir, { recursive: true, force: true }); });
	const bridge = fs.readFileSync(path.join(dir, 'work-bridge-token'), 'utf8').trim();
	const call = async (route, body, token = 'fixture-api') => {
		const res = await fetch(server.base + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		return { status: res.status, data: await res.json() };
	};
	const room = (await call('/kanban/work')).status === 200 && JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
	const roomId = Object.values(room.rooms).find((item) => item.work).id;
	const card = async (id) => (await (await fetch(`${server.base}/kanban/snapshot`, { headers: { Authorization: 'Bearer fixture-api', 'X-Todos-Room': roomId } })).json()).cards.find((item) => item.id === id);
	const until = async (check, label) => {
		for (let attempt = 0; attempt < 60; attempt++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
		assert.fail(label);
	};
	// First seen idle, so the card starts in Following; only Following cards are archived.
	assert.equal((await call('/kanban/work/bridge/sync', payload([session('a', 'idle')]), bridge)).status, 200);
	const u1 = event('u1', 'user', 'Check the build.', new Date().toISOString());
	assert.equal((await call('/kanban/work/bridge/sync', payload([session('a', 'working', [u1])]), bridge)).status, 200);
	const r1 = event('r1', 'reply', 'The build is green.', new Date().toISOString());
	const synced = await call('/kanban/work/bridge/sync', payload([session('a', 'idle', [u1, r1])]), bridge);
	const id = synced.data.sessions[0].cardId;
	assert.equal(synced.data.sessions[0].needsLook, true);

	await new Promise((resolve) => setTimeout(resolve, 2600));
	assert.equal((await card(id)).archivedAt, null, 'a lit session is never archived');

	const seen = await call('/kanban/work/looked', { ids: [id] });
	assert.equal(seen.status, 200);
	assert.equal(seen.data.sessions[0].needsLook, false);
	await until(async () => Boolean((await card(id)).archivedAt), 'the quiet seen session is archived');

	const u2 = event('u2', 'user', 'Run it again.', new Date().toISOString());
	await call('/kanban/work/bridge/sync', payload([session('a', 'working', [u1, r1, u2])]), bridge);
	assert.equal((await card(id)).archivedAt, null, 'new work brings the card back');
	assert.equal((await call('/kanban/work')).data.sessions[0].autoArchivedAt, undefined);
});
