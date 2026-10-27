import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkStore, WorkError } from '../shared/work-store.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todos-work-store-'));
const file = path.join(dir, 'work.json');
let now = new Date('2026-10-26T10:00:00.000Z');
const store = () => createWorkStore({ file, now: () => now });
const event = (id, kind, text = id, at = now.toISOString(), links, needsYou) => ({ id, kind, text, at, ...(links ? { links } : {}), ...(needsYou === undefined ? {} : { needsYou }) });
const session = (sourceId, events = [], extra = {}) => ({
	sourceId,
	identity: { paneId: `pane-${sourceId}`, terminalId: `terminal-${sourceId}`, agent: 'codex' },
	workspaceId: `workspace-${sourceId}`,
	workspace: '/work/project',
	tabId: `tab-${sourceId}`,
	tab: 'Project',
	title: `Agent ${sourceId}`,
	agent: 'codex',
	state: 'working',
	connected: true,
	transcriptAvailable: true,
	historyWindow: 'recent',
	askEnabled: true,
	events,
	...extra,
});
const sync = (target, bridgeId = 'bridge-a', sessions = [], extra = {}) => target.sync({
	bridgeId, machine: 'desk', serverSession: `server-${bridgeId}`, completeInventory: true, sessions, ...extra,
});
const expectWorkError = (fn, status, code) => assert.throws(fn, (error) => error instanceof WorkError && error.status === status && error.code === code);

try {
	let work = store();
	const bootstrap = sync(work, 'bridge-a', [session('source-1', [event('u1', 'user', 'Please inspect this.'), event('r1', 'reply', 'I checked the project.')])]);
	const first = bootstrap.sessions[0];
	assert.match(first.cardId, /^[0-9a-f-]{36}$/);
	assert.equal(first.unread, 0, 'the first transcript import is treated as historical');
	assert.equal(first.latestRequest, 'Please inspect this.');
	assert.equal(first.summary, 'I checked the project.');
	assert.equal(first.historyWindow, 'recent');
	assert.equal(first.needsYou, false);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the store file is private');

	work = store();
	assert.equal(work.overview().sessions[0].cardId, first.cardId, 'card identity persists through restart');
	assert.equal(work.conversation(first.cardId).events.length, 2, 'transcript persists through restart');
	const duplicate = sync(work, 'bridge-a', [session('source-1', [event('u1', 'user', 'Please inspect this.'), event('r1', 'reply', 'I checked the project.')])]);
	assert.equal(duplicate.eventsAdded.length, 0, 'duplicate transcript events do not reappear');
	assert.equal(duplicate.sessions[0].unread, 0);
	assert.equal(work.conversation(first.cardId).events.length, 2);

	const future = sync(work, 'bridge-a', [session('source-1', [
		event('u1', 'user', 'Please inspect this.'), event('r1', 'reply', 'I checked the project.'),
		event('u2', 'user', 'One more thing.'), event('r2', 'reply', 'Second update.'), event('a1', 'attention', 'Please review this choice.'),
	])]);
	assert.equal(future.sessions[0].unread, 2, 'new replies and attention events count as unread');
	assert.equal(future.sessions[0].needsYou, true, 'attention after the latest user request needs the user');
	assert.equal(future.sessions[0].latestRequest, 'One more thing.');
	assert.equal(future.sessions[0].summary, 'Please review this choice.', 'attention text is also the latest assistant response');
	assert.equal(future.sessions[0].lastReplyAt, now.toISOString());
	const legacyDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
	const legacyCard = legacyDisk.cards[first.cardId];
	for (const stored of legacyCard.events) {
		const { kind, text, at, links } = stored;
		legacyCard.eventFingerprints[stored.id] = createHash('sha256').update(JSON.stringify({ kind, text, at, links })).digest('hex');
		delete stored.needsYou;
	}
	fs.writeFileSync(file, JSON.stringify(legacyDisk));
	work = store();
	const migratedReplay = sync(work, 'bridge-a', [session('source-1', [
		event('u1', 'user', 'Please inspect this.'), event('r1', 'reply', 'I checked the project.'),
		event('u2', 'user', 'One more thing.'), event('r2', 'reply', 'Second update.'), event('a1', 'attention', 'Please review this choice.'),
	])]);
	assert.equal(migratedReplay.eventsAdded.length, 0, 'legacy event fingerprints migrate without reimporting history');
	assert.equal(work.conversation(first.cardId).events.find((item) => item.id === 'a1').needsYou, true);
	const [u1, r1, u2, r2, attention] = work.conversation(first.cardId).events;
	const afterUser = work.markSeen({ id: first.cardId, through: u2.seq });
	assert.equal(afterUser.unread, 2, 'seeing a user message does not mark subsequent replies read');
	assert.equal(afterUser.needsYou, true, 'reading earlier messages does not clear attention');
	const afterReply = work.markSeen({ id: first.cardId, through: r2.seq });
	assert.equal(afterReply.unread, 1, 'marking seen through an exact sequence leaves later events unread');
	assert.equal(afterReply.needsYou, true);
	const afterAttention = work.markSeen({ id: first.cardId, through: attention.seq });
	assert.equal(afterAttention.unread, 0);
	assert.equal(afterAttention.needsYou, true, 'marking an unanswered attention event read does not dismiss it');
	assert.equal(work.markSeen({ id: first.cardId, through: r1.seq }).unread, 0, 'read state never moves backwards');
	assert.ok(u1.seq < r1.seq && r1.seq < u2.seq);
	const withAlert = sync(work, 'bridge-a', [session('source-1', [
		event('u1', 'user', 'Please inspect this.'), event('r1', 'reply', 'I checked the project.'),
		event('u2', 'user', 'One more thing.'), event('r2', 'reply', 'Second update.'), event('a1', 'attention', 'Please review this choice.'),
		event('a2', 'reply', 'Would you confirm this?', now.toISOString(), undefined, true),
	])]);
	assert.equal(withAlert.sessions[0].needsYou, true, 'a new explicit attention request reopens Needs You');
	assert.equal(work.conversation(first.cardId).events.find((item) => item.id === 'a2').needsYou, true, 'reply attention is preserved in the conversation stream');
	const resolved = sync(work, 'bridge-a', [session('source-1', [
		event('u1', 'user', 'Please inspect this.'), event('r1', 'reply', 'I checked the project.'),
		event('u2', 'user', 'One more thing.'), event('r2', 'reply', 'Second update.'), event('a1', 'attention', 'Please review this choice.'),
		event('a2', 'reply', 'Would you confirm this?', now.toISOString(), undefined, true), event('r3', 'reply', 'All set.'),
	])]);
	assert.equal(resolved.sessions[0].needsYou, false, 'a later final reply without an attention flag resolves stale attention');
	assert.equal(resolved.sessions[0].summary, 'All set.');
	assert.equal(resolved.sessions[0].latestSeq, work.conversation(first.cardId).events.at(-1).seq);

	expectWorkError(() => sync(work, 'bridge-b', [session('source-1')]), 409, 'source_owned');
	expectWorkError(() => sync(work, 'bridge-a', [session('source-1', [event('r2', 'reply', 'changed content')])]), 409, 'event_conflict');
	assert.equal(work.conversation(first.cardId).events.length, 7, 'a rejected sync does not partially mutate stored state');

	const identityStoreFile = path.join(dir, 'identity-promotion.json');
	const identityStore = () => createWorkStore({ file: identityStoreFile, now: () => now });
	const identitySync = (target, sourceId, identity, events = []) => target.sync({
		bridgeId: 'bridge-identity', machine: 'desk', serverSession: 'server-identity', completeInventory: true,
		sessions: [session(sourceId, events, { identity, state: 'idle' })],
	});
	let identityWork = identityStore();
	const fallbackIdentity = { paneId: 'pane-identity', terminalId: 'term-identity', processId: 'pid-123', agent: 'codex' };
	const fallbackSync = identitySync(identityWork, 'fallback-pane:1', fallbackIdentity, [event('identity-u1', 'user', 'Keep this history.')]);
	const fallbackCard = fallbackSync.sessions[0].cardId;
	const promoted = identitySync(identityWork, 'codex-session:abc', { ...fallbackIdentity, sessionId: 'abc' }, [
		event('identity-u1', 'user', 'Keep this history.'), event('identity-r1', 'reply', 'New reply.'),
	]);
	assert.equal(promoted.sessions[0].cardId, fallbackCard, 'native session enrichment keeps the original card');
	assert.equal(promoted.sessions[0].unread, 1, 'promotion preserves history and counts only the new reply');
	assert.equal(promoted.sessions[0].identity.sessionId, 'abc');
	assert.equal(identityWork.overview().sessions.length, 1, 'promotion does not create a duplicate card');
	const temporaryFallback = identitySync(identityWork, 'fallback-pane:1', fallbackIdentity, [
		event('identity-u1', 'user', 'Keep this history.'), event('identity-r1', 'reply', 'New reply.'),
	]);
	assert.equal(temporaryFallback.sessions[0].cardId, fallbackCard);
	assert.equal(temporaryFallback.sessions[0].identity.sessionId, 'abc', 'missing native ids do not downgrade canonical identity');
	assert.equal(identityWork.overview().sessions.length, 1);
	const replacementProcess = identitySync(identityWork, 'codex-session:pid-456', { ...fallbackIdentity, processId: 'pid-456', sessionId: 'pid-456-session' });
	assert.notEqual(replacementProcess.sessions[0].cardId, fallbackCard, 'different processes do not promote into the fallback card');
	const replacementNative = identitySync(identityWork, 'codex-session:def', { ...fallbackIdentity, sessionId: 'def' });
	assert.notEqual(replacementNative.sessions[0].cardId, fallbackCard, 'different native session ids remain separate');
	assert.equal(identityWork.overview().sessions.length, 3);

	const asked = work.ask({ id: first.cardId, requestId: 'ask-1', message: 'Give me a status.' });
	assert.deepEqual(asked, { requestId: 'ask-1', status: 'queued' });
	work = store();
	assert.equal(work.commands('bridge-a').commands[0].requestId, 'ask-1', 'queued commands persist through restart');
	assert.deepEqual(work.ask({ id: first.cardId, requestId: 'ask-1', message: 'Give me a status.' }), asked, 'retries are idempotent');
	expectWorkError(() => work.ask({ id: first.cardId, requestId: 'ask-1', message: 'Different body' }), 409, 'request_conflict');
	assert.equal(work.commands('bridge-a').commands.length, 1);
	expectWorkError(() => work.claim({ requestId: 'ask-1', bridgeId: 'bridge-b' }), 403, 'wrong_bridge');

	const opened = work.open({ id: first.cardId, requestId: 'open-1' });
	assert.equal(opened.status, 'queued');
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-replaced', terminalId: 'terminal-replaced', agent: 'codex' } })]);
	assert.equal(work.conversation(first.cardId).commands.find((c) => c.requestId === 'open-1').status, 'failed', 'identity changes invalidate queued commands');
	expectWorkError(() => work.claim({ requestId: 'ask-1', bridgeId: 'bridge-a' }), 409, 'not_queued');

	const reconnected = sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' } })]);
	const currentId = reconnected.sessions[0].cardId;
	assert.equal(currentId, first.cardId);
	assert.equal(work.open({ id: currentId, requestId: 'server-change' }).status, 'queued');
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' } })], { serverSession: 'server-a-restarted' });
	assert.equal(work.conversation(currentId).commands.find((command) => command.requestId === 'server-change').status, 'failed', 'server-session replacements invalidate queued targets');
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' } })], { serverSession: 'server-a-restarted' });
	work.ask({ id: currentId, requestId: 'stale-poll', message: 'Wait for the bridge heartbeat.' });
	now = new Date(now.getTime() + 121_000);
	assert.equal(work.commands('bridge-a').commands.length, 0, 'stale bridge heartbeats cannot retrieve commands');
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' } })], { serverSession: 'server-a-restarted' });
	assert.equal(work.commands('bridge-a').commands.some((command) => command.requestId === 'stale-poll'), true, 'a fresh sync restores command polling');
	assert.equal(work.commands('bridge-a').commands.find((command) => command.requestId === 'stale-poll').sourceId, 'source-1');
	assert.equal(work.commands('bridge-a').commands.find((command) => command.requestId === 'stale-poll').identity.agent, 'codex');
	work.cancel({ requestId: 'stale-poll' });
	work.ask({ id: currentId, requestId: 'disabled-ask-test', message: 'This should be sent.' });
	// The capability can change while the source identity stays stable.
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' }, askEnabled: false, askDisabledReason: 'No safe process identity.' })], { serverSession: 'server-a-restarted' });
	assert.equal(work.conversation(currentId).session.askEnabled, false);
	assert.equal(work.conversation(currentId).session.askDisabledReason, 'No safe process identity.');
	assert.equal(work.conversation(currentId).commands.find((command) => command.requestId === 'disabled-ask-test').status, 'failed');
	expectWorkError(() => work.ask({ id: currentId, requestId: 'ask-disabled', message: 'No.' }), 409, 'unsafe_target');
	assert.equal(work.open({ id: currentId, requestId: 'open-disabled' }).status, 'queued', 'opening remains available with a safe pane identity');
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' } })], { serverSession: 'server-a-restarted' });
	work.ask({ id: currentId, requestId: 'ask-crash', message: 'This will be claimed, then the bridge crashes.' });
	assert.equal(work.claim({ requestId: 'ask-crash', bridgeId: 'bridge-a' }).command.requestId, 'ask-crash');
	expectWorkError(() => work.result({ requestId: 'ask-crash', bridgeId: 'bridge-b', status: 'sent' }), 403, 'wrong_bridge');
	now = new Date(now.getTime() + 50_000);
	assert.equal(work.claim({ requestId: 'ask-crash', bridgeId: 'bridge-a' }).command.requestId, 'ask-crash', 'same bridge claim renews an active deferred command');
	now = new Date(now.getTime() + 50_000);
	assert.equal(work.conversation(currentId).commands.find((command) => command.requestId === 'ask-crash').status, 'claimed', 'claim renewal prevents premature unknown state');
	now = new Date(now.getTime() + 61_000);
	assert.equal(work.commands('bridge-a').commands.some((command) => command.requestId === 'ask-crash'), false, 'expired claims are never resent');
	assert.equal(work.conversation(currentId).commands.find((command) => command.requestId === 'ask-crash').status, 'unknown');
	expectWorkError(() => work.claim({ requestId: 'ask-crash', bridgeId: 'bridge-a' }), 409, 'not_queued');
	sync(work, 'bridge-a', [session('source-1', [], { identity: { paneId: 'pane-current', terminalId: 'terminal-current', agent: 'codex' } })], { serverSession: 'server-a-restarted' });
	work.ask({ id: currentId, requestId: 'ask-result', message: 'Complete this command.' });
	work.claim({ requestId: 'ask-result', bridgeId: 'bridge-a' });
	assert.deepEqual(work.result({ requestId: 'ask-result', bridgeId: 'bridge-a', status: 'sent' }), { requestId: 'ask-result', status: 'sent' });
	assert.deepEqual(work.result({ requestId: 'ask-result', bridgeId: 'bridge-a', status: 'sent' }), { requestId: 'ask-result', status: 'sent' }, 'same result replays idempotently');

	const checked = work.check({ ids: [currentId], requestId: 'check-all' });
	assert.equal(checked.queued, 1);
	assert.equal(checked.commands[0].status, 'queued');
	const checkCommand = work.commands('bridge-a').commands.find((command) => command.purpose === 'check');
	assert.equal(checkCommand.kind, 'ask', 'catch-up uses the bridge-supported ask command');
	assert.match(checkCommand.message, /Do not edit files/);
	assert.equal(work.conversation(currentId).session.lastCheckRequestedAt, now.toISOString());
	assert.equal(work.conversation(currentId).session.lastCheckedAt, undefined, 'a queued request is not reported as a completed check');
	assert.deepEqual(work.check({ ids: [currentId], requestId: 'check-all' }), checked);
	work.claim({ requestId: checkCommand.requestId, bridgeId: 'bridge-a' });
	work.result({ requestId: checkCommand.requestId, bridgeId: 'bridge-a', status: 'sent' });
	assert.equal(work.conversation(currentId).session.lastCheckedAt, undefined, 'sending a check request does not confirm source coverage');
	assert.equal(work.conversation(currentId).session.lastCheckRequestedAt, now.toISOString());
	const checkReplay = work.check({ ids: [currentId], requestId: 'check-all' });
	assert.equal(checkReplay.queued, 0);
	assert.equal(checkReplay.commands[0].status, 'sent');
	work.check({ ids: [currentId], requestId: 'check-cancel' });
	const cancellableCheck = work.commands('bridge-a').commands.find((command) => command.purpose === 'check');
	assert.notEqual(cancellableCheck.requestId, checkCommand.requestId);
	assert.deepEqual(work.cancel({ requestId: cancellableCheck.requestId }), { requestId: cancellableCheck.requestId, status: 'cancelled' });
	assert.deepEqual(work.cancel({ requestId: cancellableCheck.requestId }), { requestId: cancellableCheck.requestId, status: 'cancelled' });

	const other = sync(work, 'bridge-b', [session('source-2')]).sessions[0];
	const bridgeACommands = work.commands('bridge-a').commands;
	assert.equal(bridgeACommands.some((command) => command.cardId === other.cardId), false, 'bridges receive only their own commands');
	const identityCheck = work.ask({ id: other.cardId, requestId: 'other-ask', message: 'Hello.' });
	assert.equal(identityCheck.status, 'queued');
	expectWorkError(() => work.claim({ requestId: 'other-ask', bridgeId: 'bridge-a' }), 403, 'wrong_bridge');
	expectWorkError(() => work.result({ requestId: 'other-ask', bridgeId: 'bridge-a', status: 'failed' }), 403, 'wrong_bridge');

	const delayed = sync(work, 'bridge-b', [session('source-3', [], { transcriptAvailable: false })]).sessions[0];
	const imported = sync(work, 'bridge-b', [session('source-3', [event('old-user', 'user', 'Old request.'), event('old-reply', 'reply', 'Old response.')])]).sessions[0];
	assert.equal(imported.cardId, delayed.cardId);
	assert.equal(imported.unread, 0, 'the first available transcript is imported as a baseline');
	const newReply = sync(work, 'bridge-b', [session('source-3', [event('old-user', 'user', 'Old request.'), event('old-reply', 'reply', 'Old response.'), event('new-reply', 'reply', 'New response.')])]).sessions[0];
	assert.equal(newReply.unread, 1, 'replies after the first transcript baseline are unread');

	sync(work, 'bridge-a', []);
	const missing = work.overview().sessions.find((item) => item.cardId === currentId);
	assert.equal(missing.state, 'offline');
	assert.equal(missing.connected, false);
	assert.notEqual(missing.state, 'done', 'a missing inventory session is never marked completed');
	assert.ok(work.overview().sessions.some((item) => item.cardId === other.cardId));

	const historyFile = path.join(dir, 'work-large-history.json');
	const historyStore = createWorkStore({ file: historyFile, now: () => now });
	const firstBatch = Array.from({ length: 500 }, (_, i) => session(`history-${i}`));
	expectWorkError(() => sync(historyStore, 'history-bridge-a', [...firstBatch, session('too-many-in-one-sync')]), 400, 'invalid_input');
	sync(historyStore, 'history-bridge-a', firstBatch);
	sync(historyStore, 'history-bridge-b', [session('history-500')]);
	assert.equal(historyStore.overview().sessions.length, 501, 'historical tracking grows beyond the per-sync inventory limit');

	const cappedFile = path.join(dir, 'work-at-cap.json');
	const trackedCards = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`card-${i}`, {}]));
	fs.writeFileSync(cappedFile, JSON.stringify({ version: 1, updatedAt: now.toISOString(), nextSeq: 1, cards: trackedCards, sourceOwners: {}, connections: {}, commands: {} }));
	const cappedStore = createWorkStore({ file: cappedFile, now: () => now });
	let capacityError;
	try { sync(cappedStore, 'bridge-cap', [session('overflow')]); } catch (error) { capacityError = error; }
	assert.equal(capacityError?.status, 503);
	assert.equal(capacityError?.code, 'capacity');
	assert.match(capacityError?.message || '', /Work updates stopped.*10,000-session history limit/);
	assert.equal(Object.keys(JSON.parse(fs.readFileSync(cappedFile, 'utf8')).cards).length, 10_000, 'capacity rejection preserves old history');

	expectWorkError(() => sync(work, 'bridge-a', [session('bad-link', [event('e', 'reply', 'hello', now.toISOString(), [{ title: 'unsafe', url: 'javascript:alert(1)' }])])]), 400, 'invalid_input');
	expectWorkError(() => sync(work, 'bridge-a', [session('bad-state', [], { state: 'done' })]), 400, 'invalid_input');
	expectWorkError(() => sync(work, 'bridge-a', [session('bad-history-window', [], { historyWindow: 'full' })]), 400, 'invalid_input');
	expectWorkError(() => sync(work, 'bridge-a', [session('bad-needs-you', [event('bad-needs-you', 'reply', 'bad', now.toISOString(), undefined, 'yes')])]), 400, 'invalid_input');
	expectWorkError(() => sync(work, 'bridge-a', [session('duplicate'), session('duplicate')]), 400, 'duplicate_source');
	expectWorkError(() => sync(work, 'bridge-a', [session('incomplete')], { completeInventory: false }), 400, 'invalid_input');

	console.log('PASS: Work store persistence, event safety, unread tracking, inventory, and command delivery');
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
