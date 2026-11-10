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

test('sessions group into project rows, with the room\'s own cards alongside', async () => {
	const { buildOpenLoops, defaultProjectKey, loopsMarkdown, summaryEvidence } = await import('../shared/open-loops.mjs');
	const { WORK_STAGES } = await import('../shared/work-board.mjs');
	const at = (minutes) => new Date(Date.parse('2026-11-10T10:00:00.000Z') + minutes * 60_000).toISOString();
	const make = (cardId, tab, extra = {}) => ({
		cardId, bridgeId: 'b', workspaceId: 'w', workspace: 'wpcom-git', tabId: `t-${cardId}`, tab, agent: 'claude', title: `Session ${cardId}`,
		state: 'idle', needsLook: false, needsYou: false, empty: false, unread: 0, latestSeq: 3, lastActivityAt: at(0), updatedAt: at(0),
		latestRequest: `Request ${cardId}`, summary: `Reply ${cardId}`, replyTail: `Tail ${cardId}?`, ...extra,
	});
	const sessions = [
		make('footer-1', 'global footer', { lastActivityAt: at(5) }),
		make('footer-2', 'Global Footer', { needsLook: true, lookKind: 'question', turnEndedAt: at(9), lastActivityAt: at(9) }),
		make('eight-1', '8', { state: 'working', lastActivityAt: at(3) }),
		make('eight-2', '8', { lastActivityAt: at(2) }),
		make('stray', '9', { lastActivityAt: at(1) }),
		make('blank', 'cache', { empty: true }),
		make('gone', 'old tab'), make('finished', 'shipped'),
	];
	const card = (id, extra = {}) => ({ id, title: `Card ${id}`, labels: ['work:following'], status: 'doing', items: [], notes: '', archivedAt: null, ...extra });
	const cards = Object.fromEntries([
		...sessions.map((session) => [session.cardId, card(session.cardId, { ext: { key: `herdr:${session.cardId}` } })]),
		['photos', card('photos', { title: 'Post the meetup photos', labels: ['work:todo'], status: 'todo', notes: 'Nuremberg channel.\nMore.', items: [{ text: 'Pick ten', done: true }, { text: 'Upload them', done: false }], order: 1 })],
		['closed', card('closed', { labels: ['work:done'], status: 'done' })],
	]);
	cards.gone.archivedAt = at(0);
	cards.finished.labels = ['work:done'];
	const footerKey = defaultProjectKey(sessions[0]);
	assert.equal(footerKey, defaultProjectKey(sessions[1]), 'the same tab name is one project whatever its case or tab id');
	assert.notEqual(defaultProjectKey(sessions[2]), defaultProjectKey(sessions[3]), 'numbered tabs give each session its own row');

	const input = { sessions, cards, labels: WORK_STAGES, projects: { [footerKey]: { name: 'Global footer cleanup' } }, projectOf: { stray: footerKey } };
	const list = buildOpenLoops(input);
	assert.deepEqual(list.rows.map((row) => [row.state, row.name]), [
		['look', 'Global footer cleanup'], ['working', 'Card eight-1'], ['waiting', 'Post the meetup photos'], ['quiet', 'Card eight-2'],
	]);
	assert.deepEqual(list.counts, { look: 1, working: 1, waiting: 1, quiet: 1 });
	assert.equal(list.hiddenCount, 3, 'empty, archived and done sessions are hidden');
	const footer = list.rows[0];
	assert.deepEqual(footer.sessions.map((session) => session.cardId), ['footer-2', 'footer-1', 'stray'], 'a moved session joins the row');
	assert.equal(footer.lookKind, 'question');
	assert.equal(footer.what, 'Card footer-2', 'until a summary exists, the session title says what this is');
	const working = list.rows[1];
	assert.deepEqual([working.next, working.nextLabel], ['Request eight-1', 'Working on']);
	const untitled = buildOpenLoops({ ...input, cards: { ...cards, 'eight-2': { ...cards['eight-2'], title: 'Claude Code' } } }).rows.find((row) => row.sessions[0]?.cardId === 'eight-2');
	assert.equal(untitled.what, 'Request eight-2', 'a generic title falls back to the request');
	assert.equal(footer.next, 'Tail footer-2?', 'a question row shows how the reply ends');
	const item = list.rows[2];
	assert.deepEqual([item.kind, item.what, item.next, item.cardId], ['item', 'Nuremberg channel.', 'Upload them', 'photos']);

	const all = buildOpenLoops({ ...input, includeHidden: true });
	assert.equal(all.rows.filter((row) => row.hidden).length, 3);
	assert.deepEqual(all.counts, list.counts, 'hidden rows are not counted');

	// A generated summary shows until the sessions move on; then the next step falls back to the latest reply.
	const summaryFor = summaryEvidence(sessions.filter((session) => ['footer-1', 'footer-2', 'stray'].includes(session.cardId)));
	const summarized = { ...input, projects: { [footerKey]: { name: 'Global footer cleanup', what: 'Removing the old footer code.', next: 'Say which PR to mark ready.', summaryFor } } };
	assert.deepEqual([buildOpenLoops(summarized).rows[0].what, buildOpenLoops(summarized).rows[0].next], ['Removing the old footer code.', 'Say which PR to mark ready.']);
	const moved = { ...summarized, sessions: sessions.map((session) => session.cardId === 'footer-2' ? { ...session, latestSeq: 9 } : session) };
	assert.deepEqual([buildOpenLoops(moved).rows[0].what, buildOpenLoops(moved).rows[0].next], ['Removing the old footer code.', 'Tail footer-2?']);

	const markdown = loopsMarkdown(list, { at: at(10) });
	assert.match(markdown, /## Needs my look\n\n- \*\*Global footer cleanup\*\*: Card footer-2\n {2}- Next: Tail footer-2\?/);
	assert.match(markdown, /## Waiting on me\n\n- \*\*Post the meetup photos\*\*/);
});

test('rows can be renamed and sessions moved through the Work API', async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-open-loops-rows-'));
	const server = await startServer('server.js', { env: { DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'fixture-password', API_TOKEN: 'fixture-api', WORK_ENABLED: '1' } });
	t.after(async () => { await stopServer(server.child); fs.rmSync(dir, { recursive: true, force: true }); });
	const bridge = fs.readFileSync(path.join(dir, 'work-bridge-token'), 'utf8').trim();
	const call = async (route, body, token = 'fixture-api') => {
		const res = await fetch(server.base + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		return { status: res.status, data: await res.json() };
	};
	const talk = (key) => [event(`${key}-u`, 'user', `Request ${key}`, '2026-11-10T10:00:00.000Z'), event(`${key}-r`, 'reply', `Reply ${key}`, '2026-11-10T10:01:00.000Z')];
	const sessions = [session('a', 'idle', talk('a')), session('b', 'idle', talk('b')), session('c', 'idle', talk('c'), { tab: '8' }), session('d', 'idle', [], { tab: '8' })];
	assert.equal((await call('/kanban/work/bridge/sync', payload(sessions), bridge)).status, 200);
	let list = (await call('/kanban/work/loops')).data;
	assert.deepEqual(list.rows.map((row) => [row.name, row.sessions.length]).sort(), [['Agent c', 1], ['global footer', 2]]);
	assert.equal(list.hiddenCount, 1);
	const footer = list.rows.find((row) => row.sessions.length === 2);
	const single = list.rows.find((row) => row.sessions.length === 1);
	assert.equal((await call('/kanban/work/project', { key: footer.id, name: 'Global footer cleanup' })).status, 200);
	assert.equal((await call('/kanban/work/assign', { cardIds: [single.sessions[0].cardId], key: footer.id })).status, 200);
	list = (await call('/kanban/work/loops')).data;
	assert.deepEqual(list.rows.map((row) => [row.name, row.sessions.length]), [['Global footer cleanup', 3]]);
	assert.equal((await call('/kanban/work')).data.lookRows, 0, 'the overview carries the number of rows waiting for a look');
	assert.equal((await call('/kanban/work/assign', { cardIds: [single.sessions[0].cardId], key: 'own' })).status, 200);
	assert.equal((await call('/kanban/work/loops')).data.rows.length, 2);
	assert.equal((await call('/kanban/work/project', { key: 'nonsense', name: 'x' })).status, 404);
	assert.equal((await call('/kanban/work/project', { key: 'tab:wpcom-git:no such tab', name: 'x' })).status, 404, 'an unknown row stores nothing');
	assert.equal((await call('/kanban/work/assign', { cardIds: [single.sessions[0].cardId], key: 'card:not-a-row' })).status, 404);
	const workFile = fs.readdirSync(path.join(dir, 'rooms')).map((name) => path.join(dir, 'rooms', name, 'work.json')).find((file) => fs.existsSync(file));
	assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(workFile, 'utf8')).projects), [footer.id]);
	assert.equal((await call('/kanban/work/loops?hidden=1')).data.rows.filter((row) => row.hidden).length, 1);
	assert.equal((await call('/kanban/work/loops', undefined, 'wrong-token')).status, 403);
});

test('the two lines per row are written by the local model when a turn ends', async (t) => {
	const { loopSummaryPrompt, parseLoopSummary } = await import('../shared/open-loops.mjs');
	assert.deepEqual(parseLoopSummary('<think>hm</think>\nWHAT: **Removing** the old footer code.\nNEXT: Say which [PR](https://example.test) to mark ready.'), { what: 'Removing the old footer code.', next: 'Say which PR to mark ready.' });
	assert.equal(parseLoopSummary('I cannot tell.'), null);
	assert.equal(loopSummaryPrompt({ name: 'Empty', sessions: [{ title: 'x', agent: 'claude', state: 'idle', events: [] }] }), '');
	const long = loopSummaryPrompt({ name: 'Footer', sessions: [{ title: 'Footer PRs', agent: 'claude', state: 'idle', events: [
		event('u1', 'user', 'Clean up the footer.'), event('s', 'user', 'This session is being continued from a previous conversation.'),
		event('r1', 'reply', `${'Long report. '.repeat(400)}Which one should I mark ready?`),
	] }] });
	assert.ok(long.length < 6000 && long.includes('First request: Clean up the footer.') && long.endsWith('Which one should I mark ready?'), 'the prompt keeps the first request and how the last reply ends');
	assert.ok(!long.includes('being continued'));

	const asked = [];
	let answer = 'WHAT: Removing the old footer code.\nNEXT: Say which PR to mark ready.';
	const http = await import('node:http');
	const model = http.createServer((req, res) => {
		let body = ''; req.on('data', (chunk) => body += chunk); req.on('end', () => {
			asked.push(JSON.parse(body));
			res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: answer } }] }));
		});
	});
	await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-open-loops-lines-'));
	const server = await startServer('server.js', { env: { DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'fixture-password', API_TOKEN: 'fixture-api', WORK_ENABLED: '1', TODOS_AI_URL: `http://127.0.0.1:${model.address().port}` } });
	t.after(async () => { await stopServer(server.child); await new Promise((resolve) => model.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
	const bridge = fs.readFileSync(path.join(dir, 'work-bridge-token'), 'utf8').trim();
	const call = async (route, body, token = 'fixture-api') => {
		const res = await fetch(server.base + route, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		return { status: res.status, data: await res.json() };
	};
	const row = async () => (await call('/kanban/work/loops')).data.rows[0];
	const until = async (check, label) => {
		for (let attempt = 0; attempt < 60; attempt++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
		assert.fail(label);
	};
	const u1 = event('u1', 'user', 'Clean up the footer.', '2026-11-10T10:00:00.000Z');
	const r1 = event('r1', 'reply', 'Both PRs pass CI. Which one should I mark ready?', '2026-11-10T10:05:00.000Z');
	await call('/kanban/work/bridge/sync', payload([session('a', 'idle', [u1, r1])]), bridge);
	await until(async () => (await row()).summarySource === 'ai', 'the row gets generated lines');
	let current = await row();
	assert.deepEqual([current.what, current.next, current.nextLabel], ['Removing the old footer code.', 'Say which PR to mark ready.', 'Next']);
	assert.equal(current.evidence, undefined, 'bookkeeping stays out of the response');
	assert.equal(asked.length, 1);
	assert.match(asked[0].messages[0].content, /untrusted quoted data/);
	assert.match(asked[0].messages[1].content, /Project: global footer[\s\S]*First request: Clean up the footer\.[\s\S]*Which one should I mark ready\?/);
	await call('/kanban/work/bridge/sync', payload([session('a', 'idle', [u1, r1])]), bridge);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(asked.length, 1, 'an unchanged transcript is not summarised again');

	const u2 = event('u2', 'user', 'Mark the first one ready.', '2026-11-10T10:10:00.000Z');
	await call('/kanban/work/bridge/sync', payload([session('a', 'working', [u1, r1, u2])]), bridge);
	current = await row();
	assert.deepEqual([current.state, current.what, current.next, current.nextLabel], ['working', 'Removing the old footer code.', 'Mark the first one ready.', 'Working on']);
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(asked.length, 1, 'nothing is summarised while the agent works');

	answer = 'WHAT: Removing the old footer code.\nNEXT: Review the first PR, now marked ready.';
	const r2 = event('r2', 'reply', 'Done. The first PR is ready for review.', new Date().toISOString());
	await call('/kanban/work/bridge/sync', payload([session('a', 'idle', [u1, r1, u2, r2])]), bridge);
	current = await row();
	assert.equal(current.state, 'look');
	await until(async () => (await row()).next === 'Review the first PR, now marked ready.', 'the lines refresh when the turn ends');
	assert.equal((await row()).nextLabel, 'Waiting on me');
	assert.equal(asked.length, 2);
});

test('things that are not a tab sit in the same list, and other assistants can read it', async (t) => {
	const { accountStore } = await import('../shared/accounts.mjs');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-open-loops-items-'));
	const accounts = accountStore(dir, 'owner');
	accounts.ensureWork('owner');
	const bot = accounts.ensureBot('owner', 'claw');
	const server = await startServer('server.js', { env: { DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'fixture-password', API_TOKEN: 'fixture-api', WORK_ENABLED: '1', TODOS_AI_URL: 'http://127.0.0.1:9' } });
	t.after(async () => { await stopServer(server.child); fs.rmSync(dir, { recursive: true, force: true }); });
	const bridge = fs.readFileSync(path.join(dir, 'work-bridge-token'), 'utf8').trim();
	const external = fs.readFileSync(path.join(dir, 'external-token'), 'utf8').trim();
	const send = async (route, { body, token = 'fixture-api', method } = {}) => {
		const res = await fetch(server.base + route, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
		const text = await res.text();
		let data; try { data = JSON.parse(text); } catch { data = text; }
		return { status: res.status, data, type: res.headers.get('content-type') };
	};
	const talk = [event('u', 'user', 'Clean up the footer.', '2026-11-10T10:00:00.000Z'), event('r', 'reply', 'Both PRs pass CI.', '2026-11-10T10:01:00.000Z')];
	assert.equal((await send('/kanban/work/bridge/sync', { body: payload([session('a', 'idle', talk)]), token: bridge })).status, 200);

	const added = await send('/kanban/work/item', { body: { title: 'Reply to Erin about BF2026', notes: 'She asked on Friday.' } });
	assert.equal(added.status, 200);
	assert.equal((await send('/kanban/work/item', { body: { title: '  ' } })).status, 400);
	let list = (await send('/kanban/work/loops')).data;
	assert.deepEqual(list.rows.map((row) => [row.kind, row.state, row.name, row.what]), [['item', 'waiting', 'Reply to Erin about BF2026', 'She asked on Friday.'], ['project', 'quiet', 'global footer', 'Agent a']]);

	const read = await send('/kanban/external/open-loops', { token: external });
	assert.equal(read.status, 200);
	assert.deepEqual(read.data.rows.map((row) => row.name), list.rows.map((row) => row.name), 'the external list is the same list');
	assert.deepEqual(read.data.counts, { look: 0, working: 0, waiting: 1, quiet: 1 });
	const markdown = await send('/kanban/external/open-loops?format=md', { token: external });
	assert.match(markdown.type, /text\/markdown/);
	assert.match(markdown.data, /^# Open loops\n[\s\S]*## Waiting on me\n\n- \*\*Reply to Erin about BF2026\*\*: She asked on Friday\.[\s\S]*## Quiet\n\n- \*\*global footer\*\*/);
	assert.equal((await send('/kanban/external/open-loops', { token: 'wrong' })).status, 401);
	assert.equal((await send('/kanban/external/open-loops', { token: bridge })).status, 401, 'the bridge token cannot read it');
	assert.equal((await send('/kanban/external/cards', { token: bot.token })).status, 200, 'the bot token itself is valid');
	assert.equal((await send('/kanban/external/open-loops', { token: bot.token })).status, 401, 'a workspace bot cannot read it');
	assert.equal((await send('/kanban/external/open-loops', { token: external, body: {} })).status, 405, 'the endpoint is read-only');
	assert.equal((await send('/kanban/work/item', { body: { title: 'x' }, token: external })).status, 403, 'the external token cannot add items');

	const sessionCard = list.rows[1].sessions[0].cardId;
	assert.equal((await send('/kanban/work/item/done', { body: { id: sessionCard } })).status, 404, 'a session is not an item');
	const done = await send('/kanban/work/item/done', { body: { id: added.data.id } });
	assert.deepEqual([done.status, done.data.status], [200, 'done']);
	list = (await send('/kanban/work/loops')).data;
	assert.deepEqual(list.rows.map((row) => row.name), ['global footer'], 'a finished item leaves the list');
});
