import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SMTPServer } from 'smtp-server';
import { accountStore } from '../shared/accounts.mjs';
import { diffCards } from '../shared/merge.mjs';
import { WORK_STAGES, projectWorkCard, workLabels } from '../shared/work-board.mjs';
import { startServer, stopServer } from './test-server.mjs';

test('Work projection preserves text, completion, and source-label identity', () => {
  const session = { cardId: 'card-1', sourceId: 'source-1', bridgeId: 'bridge-1', workspaceId: 'w1', workspace: 'Workspace', tabId: 'w1:t1', tab: 'Task', title: 'Original task', state: 'working' };
  let labels = [...WORK_STAGES, ...workLabels(session)];
  const first = projectWorkCard(session, null, labels);
  assert.equal(first.status, 'doing');
  const finished = { ...first, title: 'My title', titleBy: 'user', notes: 'Keep my notes.', labels: ['work:done', ...workLabels(session).map(label => label.id)] };
  const renamed = { ...session, title: 'Different source title', workspace: 'Renamed workspace', tab: 'Renamed tab', state: 'idle' };
  labels = [...WORK_STAGES, ...workLabels(renamed)];
  const after = projectWorkCard(renamed, finished, labels);
  assert.equal(after.title, 'My title');
  assert.equal(after.notes, 'Keep my notes.');
  assert.equal(after.status, 'done');
  assert.deepEqual(workLabels(session).map(label => label.id), workLabels(renamed).map(label => label.id));
});

test('Work API owns a private room and preserves routing, read-through and normal sync', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-work-server-'));
  const mail = [];
  const smtp = new SMTPServer({ secure: false, authOptional: true, disabledCommands: ['STARTTLS'], onData(stream, session, callback) {
    let raw = ''; stream.on('data', chunk => raw += chunk); stream.on('end', () => { mail.push({ to: session.envelope.rcptTo[0].address, raw: raw.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))) }); callback(); });
  } });
  await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));
  const accounts = accountStore(dir, 'owner');
  const shared = accounts.createRoom('owner', 'Shared');
  accounts.register('guest', 'guest-password', accounts.invite('owner', shared.id));
  const workInvite = accounts.invite('owner', shared.id);
  const email = accounts.requestEmail('member@example.test', { invite: workInvite });
  accounts.consumeEmail(email.token);
  const seededAccounts = JSON.parse(fs.readFileSync(path.join(dir, "accounts.json"), "utf8"));
  seededAccounts.emailRequests = {};
  fs.writeFileSync(path.join(dir, "accounts.json"), JSON.stringify(seededAccounts));
  const server = await startServer('server.js', { env: { DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'fixture-password', WORK_OWNER: 'member@example.test', API_TOKEN: 'fixture-api', WORK_ENABLED: '1', TODOS_SMTP_HOST: '127.0.0.1', TODOS_SMTP_PORT: String(smtp.server.address().port), TODOS_MAIL_FROM: 'Todos <todos@example.test>' } });
  t.after(async () => { await stopServer(server.child); await new Promise(resolve => smtp.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  const login = async (username, password) => {
    const res = await fetch(server.base + '/kanban/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
    assert.equal(res.status, 200);
    return res.headers.getSetCookie()[0].split(';')[0];
  };
  const cookie = await login('owner', 'fixture-password');
  const emailRequest = await fetch(server.base + '/kanban/email/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'member@example.test' }) });
  assert.equal(emailRequest.status, 200);
  let emailToken;
  for (let attempt = 0; attempt < 60 && !emailToken; attempt++) {
    const message = mail.find(item => item.to === 'member@example.test');
    emailToken = message?.raw.match(/#signin\/([a-zA-Z0-9_-]{43})/)?.[1];
    if (!emailToken) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(emailToken, 'the isolated SMTP sink receives the member sign-in token');
  const signedMember = await fetch(server.base + '/kanban/email/consume', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: emailToken }) });
  assert.equal(signedMember.status, 200);
  const memberCookie = signedMember.headers.getSetCookie()[0].split(';')[0];
  const guest = await login('guest', 'guest-password');
  const token = fs.readFileSync(path.join(dir, 'work-bridge-token'), 'utf8').trim();
  const call = async (route, { body, headers = {}, cookie: session = cookie } = {}) => {
    const res = await fetch(server.base + route, { method: body === undefined ? 'GET' : 'POST', headers: { ...(session ? { cookie: session } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await res.json();
    return { status: res.status, data };
  };
  const info = (await call('/kanban/account')).data;
  const memberInfo = (await call('/kanban/account', { cookie: memberCookie })).data;
  assert.equal(memberInfo.email, 'member@example.test');
  assert.equal(info.rooms.some(item => item.work), false, 'the legacy bootstrap account does not own Work');
  const room = memberInfo.rooms.find(item => item.work);
  assert.ok(room && room.private);
  assert.equal((await call('/kanban/work', { cookie })).status, 403, 'the legacy bootstrap account cannot open the configured member Work room');
  assert.equal((await call('/kanban/work', { cookie: memberCookie })).status, 200);
  assert.equal((await call('/kanban/account', { cookie: guest })).data.rooms.some(item => item.work), false);
  assert.equal((await call('/kanban/work', { cookie: '' })).status, 403);
  assert.equal((await call('/kanban/work', { cookie: guest })).status, 403);
  assert.equal((await call('/kanban/work?room=personal')).status, 403);
  assert.equal((await call('/kanban/work', { headers: { Origin: 'https://untrusted.invalid' } })).status, 403);
  assert.equal((await call('/kanban/work', { cookie: '', headers: { Authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await call('/kanban/snapshot', { cookie: '', headers: { Authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await call('/kanban/work/bridge/commands?bridgeId=local')).status, 403);
  const workHeaders = { 'X-Todos-Room': room.id };
  const board = () => call('/kanban/snapshot', { headers: workHeaders, cookie: memberCookie });
  assert.deepEqual((await board()).data.labels.filter(label => label.flowStage).map(label => label.id).sort(), WORK_STAGES.map(label => label.id).sort());
  const session = {
    sourceId: 'local:discussion-1', title: 'Investigate page rendering', agent: 'codex',
    workspaceId: 'w1', workspace: 'Website', tabId: 'w1:t1', tab: 'Rendering', state: 'idle',
    identity: { paneId: 'w1:p1', terminalId: 'term-1', sessionId: 'discussion-1', agent: 'codex' },
    connected: true, transcriptAvailable: true, askEnabled: true,
    events: [{ id: 'first', kind: 'reply', text: 'Initial context.', at: '2026-10-26T09:00:00Z' }],
  };
  const syncBody = { bridgeId: 'local', machine: 'Desk', serverSession: 'herdr-default', completeInventory: true, sessions: [session] };
  const sync = body => call('/kanban/work/bridge/sync', { cookie: '', headers: { Authorization: `Bearer ${token}` }, body });
  assert.equal((await sync(syncBody)).status, 200);
  let work = (await call('/kanban/work', { headers: workHeaders, cookie: memberCookie })).data;
  assert.equal(work.sessions.length, 1);
  assert.equal(work.sessions[0].unread, 0);
  const id = work.sessions[0].cardId;
  const card = (await board()).data.cards.find(item => item.id === id);
  assert.ok(card.labels.includes('work:following'));
  assert.equal((await call('/kanban/snapshot', { cookie: memberCookie })).data.cards.length, 0);
  const after = { ...card, title: 'My rendering work', titleBy: 'user', notes: 'My decision remains here.', labels: [...card.labels.filter(label => !label.startsWith('work:following')), 'work:done'] };
  const actions = diffCards([card], [after], new Date().toISOString(), 'fixture');
  assert.equal((await call('/kanban/push', { headers: workHeaders, cookie: memberCookie, body: { deviceId: 'fixture', actions } })).status, 200);
  const reply = { id: 'second', kind: 'reply', text: 'Ready for review.', at: '2026-10-26T10:00:00Z' };
  session.events = [reply];
  session.title = 'Source renamed';
  assert.equal((await sync(syncBody)).status, 200);
  work = (await call('/kanban/work', { cookie: memberCookie })).data;
  assert.equal(work.sessions[0].unread, 1);
  let current = (await board()).data.cards.find(item => item.id === id);
  assert.equal(current.title, 'My rendering work'); assert.equal(current.notes, after.notes); assert.equal(current.status, 'done');
  const through = work.sessions[0].latestSeq;
  session.events = [{ ...reply, id: 'third', text: 'Another result.', at: '2026-10-26T11:00:00Z' }];
  await sync(syncBody);
  await call('/kanban/work/seen', { cookie: memberCookie, body: { id, through } });
  assert.equal((await call('/kanban/work', { cookie: memberCookie })).data.sessions[0].unread, 1);
  const ask = { id, requestId: 'ask-1', message: 'Please explain the result.' };
  assert.equal((await call('/kanban/work/ask', { cookie: memberCookie, body: ask })).status, 200);
  assert.equal((await call('/kanban/work/ask', { cookie: memberCookie, body: ask })).status, 200);
  assert.equal((await call('/kanban/work/ask', { cookie: memberCookie, body: { ...ask, message: 'Different question.' } })).status, 409);
  const bridge = (route, body) => call('/kanban/work/bridge/' + route, { cookie: '', headers: { Authorization: `Bearer ${token}` }, ...(body ? { body } : {}) });
  const command = (await bridge('commands?bridgeId=local')).data.commands[0];
  assert.equal(command.sourceId, session.sourceId);
  assert.equal(command.identity.agent, 'codex');
  const claim = await bridge('claim', { bridgeId: 'local', requestId: 'ask-1' });
  assert.equal(claim.status, 200);
  assert.equal((await bridge('result', { bridgeId: 'local', requestId: 'ask-1', status: 'sent' })).status, 200);
  assert.equal((await bridge('commands?bridgeId=local')).data.commands.length, 0);
  const conv = (await call('/kanban/work/conversation?id=' + id, { cookie: memberCookie })).data;
  assert.equal(conv.commands[0].status, 'sent');
  assert.equal(conv.events.at(-1).text, 'Another result.');
  await sync({ ...syncBody, sessions: [] });
  assert.equal((await call('/kanban/work', { cookie: memberCookie })).data.sessions[0].state, 'offline');
  current = (await board()).data.cards.find(item => item.id === id);
  assert.equal(current.status, 'done');
  const malformed = await fetch(server.base + '/kanban/work/ask', { method: 'POST', headers: { cookie: memberCookie, 'Content-Type': 'application/json' }, body: '{broken' });
  assert.equal(malformed.status, 400);
});
