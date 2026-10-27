import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { accountStore } from '../shared/accounts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 'qaowner';
const PASSWORD = 'qa-work-password';
const API_TOKEN = 'qa-fixture-api-token-local-only';
const BRIDGE_ID = 'qa-fixture-bridge';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-work-fixture-'));
fs.chmodSync(DATA_DIR, 0o700);
let child;
let healthServer;
let heartbeatTimer;
let heartbeatBusy = false;
let stopping = false;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(base) {
  const until = Date.now() + 15000;
  let lastError;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`Fixture backend exited early (${child.exitCode}).`);
    try {
      const response = await fetch(`${base}/kanban/session`);
      if (response.status === 401) return;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Fixture backend did not become ready: ${lastError?.message || 'timed out'}`);
}

async function jsonRequest(base, route, { method = 'GET', token = API_TOKEN, body } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${route} failed (${response.status}): ${result.error || 'unknown error'}`);
  return result;
}

function event(id, kind, text, at, links = []) {
  return { id, kind, text, at: new Date(at).toISOString(), ...(kind === 'attention' ? { needsYou: true } : {}), links };
}

function makeSession({ key, title, state, agent, tab, events }) {
  return {
    sourceId: `qa:${key}`,
    identity: { paneId: `qa-pane-${key}`, terminalId: `qa-terminal-${key}`, sessionId: `qa-session-${key}`, agent: 'fixture' },
    workspaceId: 'qa-todos-project', workspace: 'Todos browser QA',
    tabId: `qa-tab-${key}`, tab,
    title, agent, state, connected: true, transcriptAvailable: true, askEnabled: true,
    historyWindow: 'recent', events,
  };
}

async function seed(base, roomId, workToken, healthUrl) {
  const start = Date.now() - 4 * 60_000;
  const fixtures = [
    makeSession({
      key: 'blocked', title: 'QA: blocked session needs attention', state: 'blocked', agent: 'QA Agent', tab: 'Needs you',
      events: [
        event('blocked-user', 'user', 'Please inspect the failing fixture check.', start),
        event('blocked-attention', 'attention', 'The fixture is waiting for a decision about the expected behavior.', start + 1000),
      ],
    }),
    makeSession({
      key: 'working', title: 'QA: active implementation session', state: 'working', agent: 'QA Agent', tab: 'Implementation',
      events: [
        event('working-user', 'user', 'Continue the small UI implementation.', start),
        event('working-reply', 'reply', 'The first pass is in place. I am checking the interaction now.', start + 2000, [{ title: 'Fixture health check', url: healthUrl }]),
      ],
    }),
    makeSession({
      key: 'following', title: 'QA: queued request session', state: 'idle', agent: 'QA Agent', tab: 'Catch-up',
      events: [
        event('following-user', 'user', 'Check for recent project changes.', start),
        event('following-reply', 'reply', 'No new changes were visible when this fixture conversation began.', start + 3000),
      ],
    }),
    makeSession({
      key: 'done', title: 'QA: latest result with unread reply', state: 'idle', agent: 'QA Agent', tab: 'Completed result',
      events: [
        event('done-user', 'user', 'Summarize the latest browser check.', start),
        event('done-reply-initial', 'reply', 'The initial fixture setup is ready.', start + 4000, [{ title: 'Fixture health check', url: healthUrl }]),
      ],
    }),
  ];
  const syncBody = {
    bridgeId: BRIDGE_ID, machine: 'QA fixture machine', serverSession: 'qa-fixture-session', completeInventory: true, sessions: fixtures,
  };
  await jsonRequest(base, '/kanban/work/bridge/sync', { method: 'POST', token: workToken, body: syncBody });

  const overview = await jsonRequest(base, `/kanban/work?room=${encodeURIComponent(roomId)}`);
  if (overview.sessions.length !== 4) throw new Error(`Expected 4 Work sessions, found ${overview.sessions.length}.`);
  const bySource = Object.fromEntries(overview.sessions.map((session) => [session.sourceId, session]));

  const stages = ['work:todo', 'work:active', 'work:following', 'work:done'];
  const cards = await jsonRequest(base, `/kanban/snapshot?room=${encodeURIComponent(roomId)}`);
  const stageByKey = { blocked: stages[0], working: stages[1], following: stages[2], done: stages[3] };
  const actions = Object.entries(stageByKey).map(([key, stage], index) => {
    const session = bySource[`qa:${key}`];
    const card = cards.cards.find((item) => item.id === session.cardId);
    if (!card) throw new Error(`Work card for ${key} was not projected to the room board.`);
    const labels = [...card.labels.filter((id) => !stages.includes(id)), stage];
    return {
      id: crypto.randomUUID(), type: 'card.set', ts: new Date(Date.now() + index).toISOString(),
      payload: { id: card.id, fields: { labels } },
    };
  });
  await jsonRequest(base, `/kanban/push?room=${encodeURIComponent(roomId)}`, { method: 'POST', body: { deviceId: 'qa-fixture', actions } });

  const nextEvents = fixtures.map((session) => ({ ...session, events: [...session.events] }));
  const done = nextEvents.find((session) => session.sourceId === 'qa:done');
  done.events.push(event('done-reply-unread', 'reply', 'Browser check finished: the board displays all four Work lanes and the unread marker is current.', Date.now(), [{ title: 'Fixture health check', url: healthUrl }]));
  const heartbeatBody = { ...syncBody, sessions: nextEvents };
  await jsonRequest(base, '/kanban/work/bridge/sync', { method: 'POST', token: workToken, body: heartbeatBody });

  const updated = await jsonRequest(base, `/kanban/work?room=${encodeURIComponent(roomId)}`);
  const projected = await jsonRequest(base, `/kanban/snapshot?room=${encodeURIComponent(roomId)}`);
  for (const [key, stage] of Object.entries(stageByKey)) {
    const session = updated.sessions.find((item) => item.sourceId === `qa:${key}`);
    const card = projected.cards.find((item) => item.id === session?.cardId);
    if (!card?.labels.includes(stage)) throw new Error(`Fixture card ${key} was not moved into ${stage}.`);
    const workStages = card.labels.filter((id) => stages.includes(id));
    if (workStages.length !== 1) throw new Error(`Fixture card ${key} has ${workStages.length} Work stages.`);
    if ((stage === 'work:done') !== (card.status === 'done')) throw new Error(`Fixture card ${key} has an unexpected derived Done status.`);
  }
  const blocked = updated.sessions.find((session) => session.sourceId === 'qa:blocked');
  const unread = updated.sessions.find((session) => session.sourceId === 'qa:done');
  const following = updated.sessions.find((session) => session.sourceId === 'qa:following');
  if (!blocked?.needsYou) throw new Error('Blocked fixture session did not become needs-you.');
  if (unread?.unread !== 1) throw new Error(`Expected one unread reply, found ${unread?.unread}.`);
  await jsonRequest(base, `/kanban/work/ask?room=${encodeURIComponent(roomId)}`, {
    method: 'POST', body: { id: following.cardId, requestId: crypto.randomUUID(), message: 'Fixture queued request; no bridge worker will deliver it.' },
  });
  const conversation = await jsonRequest(base, `/kanban/work/conversation?room=${encodeURIComponent(roomId)}&id=${encodeURIComponent(following.cardId)}`);
  if (!conversation.commands.some((command) => command.status === 'queued')) throw new Error('Expected a queued Work request for the fixture.');
  return heartbeatBody;
}

async function stop(signal = 'SIGTERM') {
  if (stopping) return;
  stopping = true;
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (healthServer?.listening) await new Promise((resolve) => healthServer.close(resolve));
  if (child && child.exitCode === null && !child.killed) {
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill(signal);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
}

try {
  const accounts = accountStore(DATA_DIR, OWNER);
  const workRoom = accounts.ensureWork(OWNER);
  for (const name of ['sherlock', 'claw', 'lurch']) accounts.ensureBot(OWNER, name);

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const healthPort = await freePort();
  const healthUrl = `http://127.0.0.1:${healthPort}/fixture-healthz`;
  healthServer = http.createServer((req, res) => {
    if (req.url !== '/fixture-healthz') { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, fixture: 'Todos Work browser QA' }));
  });
  await new Promise((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(healthPort, '127.0.0.1', resolve);
  });

  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR, PORT: String(port), TODOS_USER: OWNER, TODOS_PASS: PASSWORD,
      API_TOKEN, WORK_ENABLED: '1', NTFY_SERVER: 'http://127.0.0.1:9',
      APP_URL: base,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await waitForServer(base);
  const workToken = fs.readFileSync(path.join(DATA_DIR, 'work-bridge-token'), 'utf8').trim();
  const heartbeatBody = await seed(base, workRoom.id, workToken, healthUrl);
  heartbeatTimer = setInterval(async () => {
    if (heartbeatBusy || stopping) return;
    heartbeatBusy = true;
    try {
      await jsonRequest(base, '/kanban/work/bridge/sync', { method: 'POST', token: workToken, body: heartbeatBody });
    } catch { /* Keep the fixture quiet; the backend still expires it if the heartbeat fails. */ }
    finally { heartbeatBusy = false; }
  }, 20_000);

  console.log(`base=${base}`);
  console.log(`roomId=${workRoom.id}`);
  console.log(`ownerLogin=${OWNER} / ${PASSWORD}`);
  process.once('SIGINT', () => void stop('SIGINT').finally(() => process.exit(0)));
  process.once('SIGTERM', () => void stop('SIGTERM').finally(() => process.exit(0)));
  await new Promise((resolve) => child.once('exit', resolve));
  await stop();
} catch (error) {
  await stop();
  console.error(error.message);
  process.exitCode = 1;
}
