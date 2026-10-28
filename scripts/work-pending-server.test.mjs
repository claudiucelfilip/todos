import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer, stopServer } from './test-server.mjs';

test('a finished unread Work reply sends one private-topic reminder after the delay', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-work-pending-'));
  const pushes = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => { pushes.push(JSON.parse(body)); res.writeHead(200); res.end('{}'); });
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  let server;
  t.after(async () => {
    await stopServer(server?.child);
    await new Promise(resolve => receiver.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const env = { DATA_DIR: dir, TODOS_USER: 'owner', TODOS_PASS: 'password', API_TOKEN: 'api-test', WORK_ENABLED: '1', NTFY_SERVER: `http://127.0.0.1:${receiver.address().port}` };
  server = await startServer('server.js', { env });
  const token = fs.readFileSync(path.join(dir, 'work-bridge-token'), 'utf8').trim();
  const sync = async events => {
    const res = await fetch(`${server.base}/kanban/work/bridge/sync`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ bridgeId: 'local', machine: 'Desk', serverSession: 'fixture', completeInventory: true, sessions: [{ sourceId: 'session', identity: { paneId: 'pane', terminalId: 'term', sessionId: 'session', agent: 'codex' }, workspace: 'Work', tab: 'Task', title: 'Private task', agent: 'codex', state: 'idle', connected: true, transcriptAvailable: true, askEnabled: true, events }] }) });
    assert.equal(res.status, 200);
  };
  await sync([{ id: 'baseline', kind: 'reply', text: 'Older reply', at: new Date().toISOString() }]);
  const config = await fetch(`${server.base}/kanban/work/bridge/history-targets?bridgeId=local`, { headers: { Authorization: `Bearer ${token}` } }).then(res => res.json());
  assert.equal(config.notifications.topic, fs.readFileSync(path.join(dir, 'work-ntfy-topic'), 'utf8').trim());
  await sync([{ id: 'new', kind: 'reply', text: 'Ready for review', at: new Date().toISOString() }]);
  const overview = await fetch(`${server.base}/kanban/work`, { headers: { Authorization: 'Bearer api-test' } }).then(res => res.json());
  assert.equal(overview.sessions[0].unread, 1);
  const pendingFile = path.join(dir, 'work-pending-notifications.json');
  for (let i = 0; i < 30 && !fs.existsSync(pendingFile); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(pendingFile));
  assert.equal(pushes.length, 0);
  await stopServer(server.child);
  const pending = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  pending[overview.sessions[0].cardId].firstSeenAt = Date.now() - 60 * 60 * 1000 - 1000;
  fs.writeFileSync(pendingFile, JSON.stringify(pending));
  server = await startServer('server.js', { env });
  for (let i = 0; i < 40 && !pushes.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].message, 'An agent finished, and its reply is still unread.');
  assert.ok(pushes[0].click.includes(`#card/${overview.sessions[0].cardId}`));
  assert.equal(pushes[0].topic, fs.readFileSync(path.join(dir, 'work-ntfy-topic'), 'utf8').trim());
  assert.notEqual(pushes[0].topic, fs.readFileSync(path.join(dir, 'ntfy-topic'), 'utf8').trim());
});
