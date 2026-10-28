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
  const serverEnv = { DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'fixture-password', WORK_OWNER: 'member@example.test', API_TOKEN: 'fixture-api', WORK_ENABLED: '1', TODOS_SMTP_HOST: '127.0.0.1', TODOS_SMTP_PORT: String(smtp.server.address().port), TODOS_MAIL_FROM: 'Todos <todos@example.test>' };
  let server = await startServer('server.js', { env: serverEnv });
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
    historyWindow: 'recent',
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
  const focusedOpen = await call('/kanban/work/open', { cookie: memberCookie, body: { id, requestId: 'open-focus', mode: 'focus' } });
  assert.equal(focusedOpen.status, 200);
  assert.equal(focusedOpen.data.mode, 'focus');
  const focusCommand = (await bridge('commands?bridgeId=local')).data.commands.find(item => item.requestId === 'open-focus');
  assert.equal(focusCommand.mode, 'focus');
  assert.equal(focusCommand.title, session.title);
  assert.equal((await bridge('claim', { bridgeId: 'local', requestId: 'open-focus' })).status, 200);
  assert.equal((await bridge('result', { bridgeId: 'local', requestId: 'open-focus', status: 'sent', outcome: 'focused' })).status, 200);
  const claim = await bridge('claim', { bridgeId: 'local', requestId: 'ask-1' });
  assert.equal(claim.status, 200);
  assert.equal((await bridge('result', { bridgeId: 'local', requestId: 'ask-1', status: 'sent' })).status, 200);
  assert.equal((await bridge('commands?bridgeId=local')).data.commands.length, 0);
  const conv = (await call('/kanban/work/conversation?id=' + id, { cookie: memberCookie })).data;
  assert.equal(conv.commands[0].status, 'sent');
  assert.equal(conv.commands.find(item => item.requestId === 'open-focus').outcome, 'focused');
  assert.equal(conv.events.at(-1).text, 'Another result.');
  await sync({ ...syncBody, sessions: [] });
  assert.equal((await call('/kanban/work', { cookie: memberCookie })).data.sessions[0].state, 'offline');
  current = (await board()).data.cards.find(item => item.id === id);
  assert.equal(current.status, 'done');
  const malformed = await fetch(server.base + '/kanban/work/ask', { method: 'POST', headers: { cookie: memberCookie, 'Content-Type': 'application/json' }, body: '{broken' });
  assert.equal(malformed.status, 400);
  session.transcriptAvailable = false;
  session.identity = { paneId: 'w1:p1', terminalId: 'term-1', agent: 'codex' };
  session.events = [];
  await sync(syncBody);
  const history = await bridge('history-targets?bridgeId=local');
  assert.equal(history.status, 200);
  assert.deepEqual(history.data.sessions.map(item => item.sourceId), [session.sourceId]);
  assert.equal(history.data.sessions[0].identity.sessionId, undefined);
  assert.equal((await call('/kanban/work/bridge/history-targets?bridgeId=local', { cookie: memberCookie })).status, 403);
  session.transcriptAvailable = true;
  session.connected = false;
  session.state = 'offline';
  session.askEnabled = false;
  session.events = [{ id: 'recovered', kind: 'user', text: 'Original discussion context.', at: '2026-10-26T08:00:00Z' }];
  assert.equal((await sync(syncBody)).status, 200);
  const recovered = (await call('/kanban/work/conversation?id=' + id, { cookie: memberCookie })).data;
  assert.equal(recovered.events.at(-1).text, 'Original discussion context.');
  assert.equal(recovered.session.unread, 1);
  assert.equal(recovered.session.connected, false);
  const syncMany = sessions => sync({ ...syncBody, sessions });
  const duplicateSource = 'local:native-duplicate';
  const duplicateReply = { id: 'native-result', kind: 'reply', text: 'A new native result.', at: '2026-10-26T08:01:00Z' };
  const duplicateSession = {
    ...session, sourceId: duplicateSource, title: 'Duplicate discussion', state: 'idle', connected: true,
    askEnabled: true, identity: { paneId: 'w1:p2', terminalId: 'term-2', processId: 'pid-2', sessionId: 'discussion-1', agent: 'codex' },
    events: [{ id: 'native-replay', kind: 'user', text: 'Original discussion context.', at: '2026-10-26T08:00:00Z' }],
  };
  assert.equal((await syncMany([duplicateSession])).status, 200);
  const duplicateWork = (await call('/kanban/work', { cookie: memberCookie })).data;
  const duplicateId = duplicateWork.sessions.find(item => item.sourceId === duplicateSource).cardId;
  assert.notEqual(duplicateId, id);
  let duplicateCard = (await board()).data.cards.find(item => item.id === duplicateId);
  const editedDuplicate = { ...duplicateCard, title: 'Keep this duplicate title', titleBy: 'user', notes: 'Keep this duplicate note.', items: [{ id: 'kept-item', text: 'Keep this checklist item.', done: true }] };
  const duplicateEditAt = new Date(Date.now() + 60_000).toISOString();
  const duplicateActions = diffCards([duplicateCard], [editedDuplicate], duplicateEditAt, 'fixture-duplicate');
  assert.equal((await call('/kanban/push', { headers: workHeaders, cookie: memberCookie, body: { deviceId: 'fixture-duplicate', actions: duplicateActions } })).status, 200);
  assert.equal((await board()).data.cards.find(item => item.id === duplicateId).title, 'Keep this duplicate title', 'user edits land before duplicate reconciliation');
  duplicateSession.events = [...duplicateSession.events, duplicateReply];
  assert.equal((await syncMany([duplicateSession])).status, 200);
  const fallbackOffline = { ...session, connected: false, state: 'offline', askEnabled: false };
  const resumedSession = { ...duplicateSession, reconnectFromSourceId: session.sourceId, title: 'Current discussion', paneId: undefined };
  assert.equal((await syncMany([fallbackOffline, resumedSession])).status, 200);
  const resumedWork = (await call('/kanban/work', { cookie: memberCookie })).data;
  assert.equal(resumedWork.sessions.length, 1, 'reconnect reconciliation leaves one canonical Work session');
  assert.equal(resumedWork.sessions[0].cardId, id);
  const mergedConversation = (await call('/kanban/work/conversation?id=' + duplicateId, { cookie: memberCookie })).data;
  assert.equal(mergedConversation.session.cardId, id, 'old duplicate card ids resolve to the canonical session');
  assert.equal(mergedConversation.events.filter(item => item.text === 'Original discussion context.').length, 1);
  const mergedBoard = (await board()).data.cards;
  const canonicalBoardCard = mergedBoard.find(item => item.id === id);
  const archivedDuplicate = mergedBoard.find(item => item.id === duplicateId);
  assert.equal(canonicalBoardCard.title, 'My rendering work');
  assert.equal(canonicalBoardCard.notes, 'My decision remains here.');
  assert.equal(canonicalBoardCard.status, 'done');
  assert.ok(archivedDuplicate.archivedAt, 'duplicate board card is archived instead of deleted');
  assert.equal(archivedDuplicate.title, 'Keep this duplicate title');
  assert.equal(archivedDuplicate.notes, 'Keep this duplicate note.');
  assert.deepEqual(archivedDuplicate.items, [{ id: 'kept-item', text: 'Keep this checklist item.', done: true }]);
  const resurrectedDuplicate = { ...archivedDuplicate, archivedAt: null, updatedAt: new Date(Date.now() + 120_000).toISOString() };
  const unarchiveActions = diffCards([archivedDuplicate], [resurrectedDuplicate], resurrectedDuplicate.updatedAt, 'fixture-unarchive');
  assert.equal((await call('/kanban/push', { headers: workHeaders, cookie: memberCookie, body: { deviceId: 'fixture-unarchive', actions: unarchiveActions } })).status, 200);
  await stopServer(server.child);
  server = await startServer('server.js', { env: serverEnv, port: server.port });
  const healedCards = (await board()).data.cards;
  const healedDuplicate = healedCards.find(item => item.id === duplicateId);
  assert.ok(healedDuplicate.archivedAt, 'startup projection repairs a duplicate that was unarchived after sidecar merge');
  assert.equal(healedDuplicate.notes, 'Keep this duplicate note.');

  const resumeSession = {
    ...session, sourceId: 'local:resume-discussion', title: 'Saved resume discussion',
    identity: { paneId: 'resume-pane', terminalId: 'resume-terminal', sessionId: 'resume-session-2', agent: 'codex' },
    state: 'idle', connected: true, askEnabled: true, events: [],
  };
  assert.equal((await syncMany([resumeSession])).status, 200);
  const resumeCardId = (await call('/kanban/work', { cookie: memberCookie })).data.sessions.find(item => item.sourceId === resumeSession.sourceId).cardId;
  const offlineResumeSession = { ...resumeSession, state: 'offline', connected: false, askEnabled: false, resumeEnabled: true };
  assert.equal((await syncMany([offlineResumeSession])).status, 200);
  const resumeWork = (await call('/kanban/work', { cookie: memberCookie })).data;
  const resumeView = resumeWork.sessions.find(item => item.cardId === resumeCardId);
  assert.equal(resumeView.openMode, 'resume');
  assert.equal(resumeView.connected, false);
  const historyWithResume = await bridge('history-targets?bridgeId=local');
  assert.ok(historyWithResume.data.resumeTargets.some(item => item.identity.sessionId === 'resume-session-2'));
  const savedResumeTarget = historyWithResume.data.resumeTargets.find(item => item.identity.sessionId === 'resume-session-2');
  assert.equal(savedResumeTarget.transcriptAvailable, true);
  assert.equal(savedResumeTarget.title, 'Saved resume discussion');
  assert.equal(savedResumeTarget.historyWindow, 'recent');
  const resumeRequest = await call('/kanban/work/open', { cookie: memberCookie, body: { id: resumeCardId, requestId: 'open-resume', mode: 'resume' } });
  assert.equal(resumeRequest.status, 200);
  const resumeCommand = (await bridge('commands?bridgeId=local')).data.commands.find(item => item.requestId === 'open-resume');
  assert.equal(resumeCommand.mode, 'resume');
  assert.equal(resumeCommand.identity.sessionId, 'resume-session-2');
  assert.equal((await bridge('claim', { bridgeId: 'local', requestId: 'open-resume' })).status, 200);
  assert.equal((await bridge('result', { bridgeId: 'local', requestId: 'open-resume', status: 'sent', outcome: 'resumed' })).status, 200);
  const resumeConversation = (await call('/kanban/work/conversation?id=' + resumeCardId, { cookie: memberCookie })).data;
  assert.equal(resumeConversation.commands.find(item => item.requestId === 'open-resume').outcome, 'resumed');
});
