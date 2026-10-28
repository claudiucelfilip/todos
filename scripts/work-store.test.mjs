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

	const imageCompatibilityFile = path.join(dir, 'legacy-image-compatibility.json');
	const imageStore = () => createWorkStore({ file: imageCompatibilityFile, now: () => now });
	let imageCompatibility = imageStore();
	const legacyImageEvent = event('legacy-image', 'user', '<image name="fixture.png">\n</image>\nPlease review this screenshot.', now.toISOString());
	const cleanImageEvent = event('legacy-image', 'user', '[image]\nPlease review this screenshot.', now.toISOString());
	const imageBaseline = sync(imageCompatibility, 'image-bridge', [session('image-source', [legacyImageEvent])]).sessions[0];
	const imageReplay = sync(imageCompatibility, 'image-bridge', [session('image-source', [cleanImageEvent])]);
	assert.equal(imageReplay.eventsAdded.length, 0, 'legacy image markup and its new placeholder normalize as the same transcript event');
	assert.equal(imageCompatibility.conversation(imageBaseline.cardId).events[0].text, legacyImageEvent.text, 'image compatibility preserves the stored transcript text');
	assert.equal(sync(imageCompatibility, 'image-bridge', [session('image-source', [cleanImageEvent])]).eventsAdded.length, 0, 'repeated normalized syncs keep a fingerprint compatible with preserved history');
	imageCompatibility = imageStore();
	assert.equal(sync(imageCompatibility, 'image-bridge', [session('image-source', [cleanImageEvent])]).eventsAdded.length, 0, 'normalized image replay remains deduplicated after restart');
	const deployedMismatch = JSON.parse(fs.readFileSync(imageCompatibilityFile, 'utf8'));
	deployedMismatch.cards[imageBaseline.cardId].eventFingerprints['legacy-image'] = createHash('sha256').update(JSON.stringify({
		kind: 'user', needsYou: false, text: cleanImageEvent.text, at: cleanImageEvent.at, links: [],
	})).digest('hex');
	fs.writeFileSync(imageCompatibilityFile, JSON.stringify(deployedMismatch));
	imageCompatibility = imageStore();
	assert.equal(sync(imageCompatibility, 'image-bridge', [session('image-source', [cleanImageEvent])]).eventsAdded.length, 0, 'deployed normalized fingerprints are repaired only when they match an equivalent incoming event');
	imageCompatibility = imageStore();
	assert.equal(sync(imageCompatibility, 'image-bridge', [session('image-source', [cleanImageEvent])]).eventsAdded.length, 0, 'repaired fingerprints remain stable after another restart');
	expectWorkError(() => sync(imageCompatibility, 'image-bridge', [session('image-source', [event('legacy-image', 'user', '<image name="fixture.png">changed content</image>\nPlease review this screenshot.', now.toISOString())])]), 409, 'event_conflict');

	const transcriptGapFile = path.join(dir, 'transcript-gap-replay.json');
	const transcriptGapStore = () => createWorkStore({ file: transcriptGapFile, now: () => now });
	const gapId = `transcript-gap:${'a'.repeat(64)}`;
	const gapEvent = (at, text = 'A transcript line exceeded the local size limit and was skipped.') => event(gapId, 'note', text, at);
	let gapWork = transcriptGapStore();
	const firstGapAt = now.toISOString();
	const laterGapAt = new Date(now.getTime() + 1000).toISOString();
	const regularNote = event('regular-note', 'note', 'Ordinary note', firstGapAt);
	const gapBaseline = sync(gapWork, 'gap-bridge', [session('gap-source', [gapEvent(firstGapAt), regularNote])]).sessions[0];
	assert.equal(sync(gapWork, 'gap-bridge', [session('gap-source', [gapEvent(laterGapAt)])]).eventsAdded.length, 0, 'synthetic transcript gaps dedupe when replay time changes');
	assert.equal(gapWork.conversation(gapBaseline.cardId).events[0].at, firstGapAt, 'gap replay preserves its original timestamp');
	gapWork = transcriptGapStore();
	assert.equal(sync(gapWork, 'gap-bridge', [session('gap-source', [gapEvent(new Date(now.getTime() + 2000).toISOString())])]).eventsAdded.length, 0, 'synthetic gap replay remains deduplicated after restart');
	expectWorkError(() => sync(gapWork, 'gap-bridge', [session('gap-source', [gapEvent(new Date(now.getTime() + 3000).toISOString(), 'A transcript line exceeded the local size limit and different content was skipped.')])]), 409, 'event_conflict');
	expectWorkError(() => sync(gapWork, 'gap-bridge', [session('gap-source', [event('regular-note', 'note', 'Ordinary note', laterGapAt)])]), 409, 'event_conflict');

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

	const resumeFile = path.join(dir, 'resume-reconciliation.json');
	const resumeStore = () => createWorkStore({ file: resumeFile, now: () => now });
	const resumeSync = (target, serverSession, sessions, bridgeId = 'resume-bridge') => target.sync({
		bridgeId, machine: 'desk', serverSession, completeInventory: true, sessions,
	});
	let resume = resumeStore();
	const originalSource = 'fallback:original';
	const originalIdentity = { paneId: 'pane-before', terminalId: 'terminal-before', processId: 'pid-before', agent: 'codex' };
	const originalEvents = Array.from({ length: 23 }, (_, index) => event(
		`old-event-${index + 1}`, index === 22 ? 'reply' : index % 2 ? 'reply' : 'user',
		index === 22 ? 'Shared historical answer.' : `Historical message ${index + 1}.`,
		new Date(Date.parse('2026-10-26T08:00:00.000Z') + index * 1000).toISOString(),
	));
	const originalFirst = session(originalSource, originalEvents, { identity: originalIdentity, state: 'working' });
	const initialOriginal = resumeSync(resume, 'server-before', [originalFirst]).sessions[0];
	assert.equal(initialOriginal.unread, 0);
	resume.markSeen({ id: initialOriginal.cardId, through: initialOriginal.latestSeq });
	const originalReply = event('old-event-24', 'reply', 'Original unread reply.', '2026-10-26T08:01:00.000Z');
	const originalWithReply = [...originalEvents, originalReply];
	resumeSync(resume, 'server-before', [session(originalSource, originalWithReply, { identity: originalIdentity, state: 'working' })]);
	assert.equal(resume.overview().sessions[0].unread, 1);
	const queuedOld = resume.ask({ id: initialOriginal.cardId, requestId: 'resume-queued-old', message: 'Old target ask.' });
	const claimedOld = resume.open({ id: initialOriginal.cardId, requestId: 'resume-claimed-old' });
	assert.equal(queuedOld.status, 'queued');
	assert.equal(claimedOld.status, 'queued');
	assert.equal(resume.claim({ requestId: 'resume-claimed-old', bridgeId: 'resume-bridge' }).command.status, 'claimed');
	const duplicateSource = 'native:session-1';
	const nativeIdentity = { paneId: 'pane-after', terminalId: 'terminal-after', processId: 'pid-after', sessionId: 'native-session-1', agent: 'codex' };
	const sharedAt = originalEvents[22].at;
	const duplicateShared = event('new-event-23', 'reply', 'Shared historical answer.', sharedAt);
	const duplicateDetail = event('native-detail', 'reply', 'Native duplicate detail.', '2026-10-26T08:01:10.000Z');
	const duplicateOnlyEvent = event('native-new-reply', 'reply', 'New native result.', '2026-10-26T08:01:20.000Z');
	resumeSync(resume, 'server-before', [
		session(originalSource, originalWithReply, { identity: originalIdentity, state: 'working' }),
		session(duplicateSource, [duplicateShared, duplicateDetail], { identity: nativeIdentity, state: 'working' }),
	]);
	const duplicateCardId = resume.overview().sessions.find(item => item.sourceId === duplicateSource).cardId;
	assert.notEqual(duplicateCardId, initialOriginal.cardId, 'the fixture represents a previously created duplicate');
	assert.equal(resume.ask({ id: duplicateCardId, requestId: 'resume-duplicate-queued', message: 'Duplicate card ask.' }).status, 'queued');
	assert.equal(resume.open({ id: duplicateCardId, requestId: 'resume-duplicate-claimed' }).status, 'queued');
	resume.claim({ requestId: 'resume-duplicate-claimed', bridgeId: 'resume-bridge' });
	resumeSync(resume, 'server-before', [
		session(originalSource, originalWithReply, { identity: originalIdentity, state: 'working' }),
		session(duplicateSource, [duplicateShared, duplicateDetail, duplicateOnlyEvent], { identity: nativeIdentity, state: 'working' }),
	]);
	assert.equal(resume.overview().sessions.find(item => item.cardId === duplicateCardId).unread, 1);
	const reconnectedEvents = [
		...originalEvents.map((old) => event(`rekeyed-${old.id}`, old.kind, old.text, old.at, old.links)),
		event('rekeyed-original-unread', originalReply.kind, originalReply.text, originalReply.at),
		duplicateShared,
		duplicateDetail,
		duplicateOnlyEvent,
	];
	const resumeResult = resumeSync(resume, 'server-after-restart', [
		session(originalSource, originalWithReply, { identity: originalIdentity, connected: false, state: 'offline', askEnabled: false }),
		session(duplicateSource, reconnectedEvents, { identity: { ...nativeIdentity, paneId: 'pane-replaced' }, state: 'idle', reconnectFromSourceId: originalSource }),
	]);
	assert.equal(resumeResult.sessions[0].cardId, initialOriginal.cardId, 'offline fallback inventory resolves to the canonical card');
	assert.equal(resumeResult.sessions[1].cardId, initialOriginal.cardId, 'explicit reconnect retains the original card id');
	assert.equal(resumeResult.eventsAdded.length, 0, 'source-derived event ids alias the original history without adding replay events');
	const canonicalConversation = resume.conversation(initialOriginal.cardId);
	const duplicateConversation = resume.conversation(duplicateCardId);
	assert.equal(duplicateConversation.session.cardId, initialOriginal.cardId, 'duplicate card ids resolve to the canonical conversation');
	assert.equal(canonicalConversation.events.length, 26, 'all unique original and duplicate events remain available');
	assert.equal(canonicalConversation.events.filter(item => item.text === 'Shared historical answer.').length, 1, 'content-identical rekeyed events appear once');
	assert.equal(canonicalConversation.session.unread, 2, 'original and duplicate new replies remain unread without double counting replay');
	assert.equal(canonicalConversation.session.connected, true, 'same-cycle stale fallback inventory cannot mark the active native session offline');
	assert.equal(canonicalConversation.session.identity.sessionId, 'native-session-1');
	assert.equal(canonicalConversation.session.latestRequest, 'Historical message 21.', 'the original latest user request survives history reconciliation');
	assert.deepEqual(resume.mergedCards(), [{ mergedCardId: duplicateCardId, canonicalCardId: initialOriginal.cardId }]);
	assert.equal(canonicalConversation.commands.find(command => command.requestId === 'resume-queued-old').status, 'failed');
	assert.equal(canonicalConversation.commands.find(command => command.requestId === 'resume-claimed-old').status, 'unknown');
	assert.equal(canonicalConversation.commands.find(command => command.requestId === 'resume-duplicate-queued').status, 'failed');
	assert.equal(canonicalConversation.commands.find(command => command.requestId === 'resume-duplicate-claimed').status, 'unknown');
	assert.equal(resume.commands('resume-bridge').commands.some(command => command.requestId === 'resume-queued-old'), false, 'old queued commands never reappear after reconnect');
	resume = resumeStore();
	const replayAfterRestart = resumeSync(resume, 'server-after-restart', [session(duplicateSource, reconnectedEvents, { identity: { ...nativeIdentity, paneId: 'pane-replaced' }, state: 'idle', reconnectFromSourceId: originalSource })]);
	assert.equal(replayAfterRestart.eventsAdded.length, 0, 'event aliases survive a store restart without reimporting the tail');
	assert.equal(replayAfterRestart.sessions[0].unread, 2);
	const newServerSessionResume = resumeSync(resume, 'server-new-again', [session('native:session-1:next', [], { identity: { ...nativeIdentity, paneId: 'pane-third' }, state: 'idle' })]);
	assert.equal(newServerSessionResume.sessions[0].cardId, initialOriginal.cardId, 'exact native identity resumes the same canonical card across server sessions and panes');
	expectWorkError(() => resumeSync(resume, 'server-new-again', [session('bad-agent-source', [], { identity: nativeIdentity, agent: 'pi', reconnectFromSourceId: originalSource })]), 409, 'reconnect_conflict');
	expectWorkError(() => resumeSync(resume, 'server-new-again', [session('bad-session-source', [], { identity: { ...nativeIdentity, sessionId: 'different-native-session' }, reconnectFromSourceId: originalSource })]), 409, 'reconnect_conflict');
	expectWorkError(() => resumeSync(resume, 'server-new-again', [session('cross-bridge-source', [], { identity: nativeIdentity, reconnectFromSourceId: originalSource })], 'other-bridge'), 409, 'source_owned');
	assert.equal(resume.overview().sessions.length, 1, 'rejected or superseded sessions do not create extra cards');
	const ambiguousDisk = JSON.parse(fs.readFileSync(resumeFile, 'utf8'));
	const ambiguousId = 'ambiguous-native-card';
	const ambiguousCard = JSON.parse(JSON.stringify(ambiguousDisk.cards[initialOriginal.cardId]));
	ambiguousCard.cardId = ambiguousId;
	ambiguousCard.sourceId = 'legacy-native-duplicate';
	ambiguousDisk.cards[ambiguousId] = ambiguousCard;
	ambiguousDisk.sourceOwners['legacy-native-duplicate'] = { bridgeId: 'resume-bridge', cardId: ambiguousId };
	fs.writeFileSync(resumeFile, JSON.stringify(ambiguousDisk));
	resume = resumeStore();
	expectWorkError(() => resumeSync(resume, 'server-new-again', [session('ambiguous-unlinked', [], { identity: { ...nativeIdentity, paneId: 'pane-ambiguous' } })]), 409, 'native_identity_ambiguous');
	const explicitlyResolved = resumeSync(resume, 'server-new-again', [session('ambiguous-resolved', [], { identity: { ...nativeIdentity, paneId: 'pane-ambiguous' }, reconnectFromSourceId: originalSource })]);
	assert.equal(explicitlyResolved.sessions[0].cardId, initialOriginal.cardId, 'an explicit prior-source link selects the canonical card among exact-identity duplicates');
	assert.equal(resume.overview().sessions.length, 1);
	assert.ok(resume.mergedCards().some(item => item.mergedCardId === ambiguousId && item.canonicalCardId === initialOriginal.cardId));
	const conflictDisk = JSON.parse(fs.readFileSync(resumeFile, 'utf8'));
	const conflictId = 'conflicting-native-card';
	const conflictCard = JSON.parse(JSON.stringify(conflictDisk.cards[initialOriginal.cardId]));
	conflictCard.cardId = conflictId;
	conflictCard.sourceId = 'legacy-conflicting-duplicate';
	conflictCard.events = [];
	conflictCard.eventFingerprints = { 'old-event-1': createHash('sha256').update(JSON.stringify({ kind: 'user', needsYou: false, text: 'Changed historical content.', at: originalEvents[0].at, links: [] })).digest('hex') };
	conflictCard.eventAliases = {};
	conflictDisk.cards[conflictId] = conflictCard;
	conflictDisk.sourceOwners['legacy-conflicting-duplicate'] = { bridgeId: 'resume-bridge', cardId: conflictId };
	fs.writeFileSync(resumeFile, JSON.stringify(conflictDisk));
	resume = resumeStore();
	expectWorkError(() => resumeSync(resume, 'server-new-again', [session('conflict-attempt', [], { identity: nativeIdentity, reconnectFromSourceId: originalSource })]), 409, 'event_conflict');
	assert.equal(resume.overview().sessions.length, 2, 'a conflicting history merge rolls back without deleting either card');

	const chronologyFile = path.join(dir, 'chronology-reconciliation.json');
	const chronologyStore = () => createWorkStore({ file: chronologyFile, now: () => now });
	const chronologySync = (target, sessions) => target.sync({
		bridgeId: 'chronology-bridge', machine: 'desk', serverSession: 'chronology-server', completeInventory: true, sessions,
	});
	const chronology = chronologyStore();
	const chronologyOriginalSource = 'fallback:chronology';
	const chronologyNativeSource = 'native:chronology';
	const chronologyFallbackIdentity = { paneId: 'pane-chronology-old', terminalId: 'terminal-chronology-old', processId: 'pid-chronology-old', agent: 'codex' };
	const chronologyNativeIdentity = { paneId: 'pane-chronology-new', terminalId: 'terminal-chronology-new', processId: 'pid-chronology-new', sessionId: 'native-chronology', agent: 'codex' };
	const timelineUser = event('timeline-user', 'user', 'Original request.', '2026-10-26T09:00:00.000Z');
	const timelineReply = event('timeline-reply', 'reply', 'Initial answer.', '2026-10-26T09:01:00.000Z');
	const timelineAttention = event('timeline-attention', 'attention', 'Please choose this option.', '2026-10-26T09:03:00.000Z');
	const timelineSharedUser = event('native-timeline-user', 'user', timelineUser.text, timelineUser.at);
	const timelineSharedReply = event('native-timeline-reply', 'reply', timelineReply.text, timelineReply.at);
	const timelineOldReply = event('native-timeline-old-reply', 'reply', 'Older imported reply.', '2026-10-26T09:02:00.000Z');
	const originalChronologySession = (events) => session(chronologyOriginalSource, events, { identity: chronologyFallbackIdentity });
	const nativeChronologySession = (events, extra = {}) => session(chronologyNativeSource, events, {
		identity: chronologyNativeIdentity, reconnectFromSourceId: chronologyOriginalSource, ...extra,
	});
	const chronologyOriginal = chronologySync(chronology, [originalChronologySession([timelineUser, timelineReply, timelineAttention])]).sessions[0];
	chronologySync(chronology, [session(chronologyNativeSource, [timelineSharedUser, timelineSharedReply], { identity: chronologyNativeIdentity })]);
	chronologySync(chronology, [session(chronologyNativeSource, [timelineSharedUser, timelineSharedReply, timelineOldReply], { identity: chronologyNativeIdentity })]);
	const chronologicalNotes = [
		event('timeline-note-1', 'note', 'Imported note one.', '2026-10-26T09:00:30.000Z'),
		event('timeline-note-2', 'note', 'Imported note two.', '2026-10-26T09:00:40.000Z'),
	];
	chronologySync(chronology, [originalChronologySession([timelineUser, timelineReply, timelineAttention, ...chronologicalNotes])]);
	const targetRead = chronology.markSeen({ id: chronologyOriginal.cardId, through: chronology.conversation(chronologyOriginal.cardId).session.latestSeq });
	assert.equal(targetRead.unread, 0);
	const mergedChronology = chronologySync(chronology, [nativeChronologySession([timelineSharedUser, timelineSharedReply, timelineOldReply])]);
	assert.equal(mergedChronology.sessions[0].cardId, chronologyOriginal.cardId);
	assert.equal(mergedChronology.sessions[0].summary, 'Please choose this option.', 'older duplicate history cannot replace the chronologically latest reply');
	assert.equal(mergedChronology.sessions[0].lastReplyAt, timelineAttention.at);
	assert.equal(mergedChronology.sessions[0].needsYou, true, 'older duplicate replies cannot resolve a newer attention request');
	assert.equal(mergedChronology.sessions[0].latestSeq >= targetRead.latestSeq, true);
	assert.equal(chronology.conversation(chronologyOriginal.cardId).session.unread, 1, 'a unique unread reply survives merge even below the canonical read watermark');
	const mergedUniqueUnread = chronology.conversation(chronologyOriginal.cardId).events.find((item) => item.id === timelineOldReply.id);
	assert.ok(mergedUniqueUnread.seq <= targetRead.latestSeq, 'fixture places the duplicate unread event below the canonical read watermark');
	const chronologyNewUser = event('timeline-new-user', 'user', 'Newer request.', '2026-10-26T09:04:00.000Z');
	chronologySync(chronology, [nativeChronologySession([timelineSharedUser, timelineSharedReply, timelineOldReply, chronologyNewUser])]);
	assert.equal(chronology.conversation(chronologyOriginal.cardId).session.needsYou, false, 'a later user request clears older attention');
	assert.equal(chronology.conversation(chronologyOriginal.cardId).session.latestRequest, chronologyNewUser.text);
	const chronologyLateReply = event('timeline-late-reply', 'reply', 'Late imported older reply.', '2026-10-26T09:02:00.000Z');
	const afterLateReply = chronologySync(chronology, [nativeChronologySession([timelineSharedUser, timelineSharedReply, timelineOldReply, chronologyNewUser, chronologyLateReply])]);
	assert.equal(afterLateReply.sessions[0].summary, 'Please choose this option.', 'late older replies do not regress the summary');
	assert.equal(afterLateReply.sessions[0].needsYou, false, 'late older replies do not reopen resolved attention');
	assert.equal(afterLateReply.sessions[0].latestRequest, chronologyNewUser.text);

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

	const resumeOpenFile = path.join(dir, 'resume-open.json');
	const resumeOpenStore = () => createWorkStore({ file: resumeOpenFile, now: () => now });
	let resumeOpen = resumeOpenStore();
	const nativeOffline = session('native-resume-source', [], {
		identity: { paneId: 'closed-pane', terminalId: 'closed-terminal', sessionId: 'verified-session-uuid', agent: 'codex' },
		state: 'offline', connected: false, askEnabled: false, transcriptAvailable: true,
		resumeEnabled: true, resumeDisabledReason: null,
	});
	const resumeTarget = sync(resumeOpen, 'resume-bridge', [nativeOffline]).sessions[0];
	assert.equal(resumeTarget.connected, false, 'resume capability does not mark a saved session connected');
	assert.equal(resumeTarget.openMode, 'resume');
	assert.equal(resumeTarget.openEnabled, true);
	const savedResumeTarget = resumeOpen.bridgeResumeTargets('resume-bridge')[0];
	assert.equal(savedResumeTarget.identity.sessionId, 'verified-session-uuid');
	assert.equal(savedResumeTarget.transcriptAvailable, true, 'resume capability targets distinguish transcript-backed saved cards from missing-history recovery');
	assert.equal(savedResumeTarget.title, nativeOffline.title);
	assert.equal(savedResumeTarget.historyWindow, 'recent');
	const capabilityRefresh = sync(resumeOpen, 'resume-bridge', [{
		...savedResumeTarget, state: 'offline', connected: false, askEnabled: false,
		resumeEnabled: true, events: [],
	}]).sessions[0];
	assert.equal(capabilityRefresh.title, nativeOffline.title, 'resume capability refresh preserves the saved human title');
	assert.equal(capabilityRefresh.historyWindow, 'recent');
	const resumeQueued = resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-open', mode: 'resume' });
	assert.deepEqual(resumeQueued, { requestId: 'resume-open', status: 'queued', mode: 'resume' });
	assert.deepEqual(resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-open' }), resumeQueued, 'replaying the same resume request is idempotent');
	expectWorkError(() => resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-open-duplicate', mode: 'resume' }), 409, 'resume_pending');
	const resumeCommand = resumeOpen.commands('resume-bridge').commands[0];
	assert.equal(resumeCommand.mode, 'resume');
	assert.equal(resumeCommand.workspace, nativeOffline.workspace);
	const claimedResume = resumeOpen.claim({ requestId: 'resume-open', bridgeId: 'resume-bridge' });
	assert.equal(claimedResume.command.mode, 'resume');
	const restoredPane = { ...nativeOffline, identity: { ...nativeOffline.identity, paneId: 'restored-pane', terminalId: 'restored-terminal', processId: 'new-process' }, state: 'idle', connected: true, resumeEnabled: false };
	sync(resumeOpen, 'resume-bridge', [restoredPane]);
	assert.equal(resumeOpen.conversation(resumeTarget.cardId).commands[0].status, 'claimed', 'verified native resume survives the expected pane/process replacement');
	assert.equal(resumeOpen.claim({ requestId: 'resume-open', bridgeId: 'resume-bridge' }).command.status, 'claimed', 'claimed resume can renew against its exact native session in the restored pane');
	assert.deepEqual(resumeOpen.result({ requestId: 'resume-open', bridgeId: 'resume-bridge', status: 'sent', outcome: 'focused' }), { requestId: 'resume-open', status: 'sent', outcome: 'focused' }, 'bridge may confirm that the exact session was already live');
	resumeOpen = resumeOpenStore();
	assert.equal(resumeOpen.conversation(resumeTarget.cardId).commands[0].outcome, 'focused', 'resume outcome persists after restart');
	assert.deepEqual(resumeOpen.result({ requestId: 'resume-open', bridgeId: 'resume-bridge', status: 'sent', outcome: 'focused' }), { requestId: 'resume-open', status: 'sent', outcome: 'focused' });
	assert.equal(resumeOpen.open({ id: resumeTarget.cardId, requestId: 'focus-after-resume' }).mode, 'focus', 'a completed resume can be followed by a normal focus action');

	sync(resumeOpen, 'resume-bridge', [nativeOffline]);
	const staleResume = resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-stale', mode: 'resume' });
	assert.equal(staleResume.status, 'queued');
	sync(resumeOpen, 'resume-bridge', [nativeOffline], { serverSession: 'replacement-herdr-session' });
	assert.equal(resumeOpen.conversation(resumeTarget.cardId).commands.find((command) => command.requestId === 'resume-stale').status, 'failed', 'a Herdr server-session replacement invalidates queued resume commands');
	assert.equal(resumeOpen.commands('resume-bridge').commands.some((command) => command.requestId === 'resume-stale'), false);
	const unverifiedOffline = sync(resumeOpen, 'resume-bridge', [session('native-resume-source', [], {
		...nativeOffline, resumeEnabled: false, resumeDisabledReason: 'No exact local transcript match.',
	})], { serverSession: 'replacement-herdr-session' }).sessions[0];
	assert.equal(unverifiedOffline.openEnabled, false);
	assert.equal(unverifiedOffline.openDisabledReason, 'No exact local transcript match.');
	expectWorkError(() => resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-unverified', mode: 'resume' }), 409, 'unsafe_target');
	const verifiedAgain = sync(resumeOpen, 'resume-bridge', [nativeOffline], { serverSession: 'replacement-herdr-session' }).sessions[0];
	assert.equal(verifiedAgain.openMode, 'resume');
	resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-unknown', mode: 'resume' });
	resumeOpen.claim({ requestId: 'resume-unknown', bridgeId: 'resume-bridge' });
	resumeOpen.result({ requestId: 'resume-unknown', bridgeId: 'resume-bridge', status: 'unknown', error: 'Herdr did not confirm whether it opened the session.' });
	assert.equal(resumeOpen.commands('resume-bridge').commands.some((command) => command.requestId === 'resume-unknown'), false, 'unknown resume delivery is never replayed to the bridge');
	assert.equal(resumeOpen.overview().sessions[0].latestOpenRequest.status, 'unknown');
	assert.match(resumeOpen.overview().sessions[0].openDisabledReason, /Herdr did not confirm/);
	expectWorkError(() => resumeOpen.open({ id: resumeTarget.cardId, requestId: 'resume-after-unknown', mode: 'resume' }), 409, 'resume_pending');
	sync(resumeOpen, 'resume-bridge', [{ ...nativeOffline, identity: { ...nativeOffline.identity, paneId: 'late-restored-pane' }, state: 'idle', connected: true, resumeEnabled: false }], { serverSession: 'replacement-herdr-session' });
	assert.equal(resumeOpen.overview().sessions[0].openMode, 'focus', 'a later exact native session appearance resolves the pending resume gate');

	const activeMergeFile = path.join(dir, 'active-native-wins.json');
	const activeMerge = createWorkStore({ file: activeMergeFile, now: () => now });
	const activeIdentity = { paneId: 'old-pane', terminalId: 'old-terminal', sessionId: 'shared-native-session', agent: 'codex' };
	const oldSource = session('old-offline-source', [event('saved-user', 'user', 'Saved request.'), event('saved-reply', 'reply', 'Saved answer.')], {
		identity: activeIdentity, state: 'offline', connected: false, askEnabled: false,
	});
	const oldCard = sync(activeMerge, 'active-bridge', [oldSource]).sessions[0];
	const liveSource = session('new-live-source', [], {
		identity: { ...activeIdentity, paneId: 'new-pane', terminalId: 'new-terminal', processId: 'new-process' },
		state: 'idle', connected: true,
	});
	const staleOffline = { ...oldSource, events: [], resumeEnabled: true };
	const activeMergeResult = activeMerge.sync({
		bridgeId: 'active-bridge', machine: 'desk', serverSession: 'server-active-bridge', completeInventory: true,
		sessions: [staleOffline, liveSource],
	});
	assert.equal(activeMergeResult.sessions[0].cardId, oldCard.cardId);
	assert.equal(activeMergeResult.sessions[1].cardId, oldCard.cardId);
	assert.equal(activeMerge.overview().sessions.length, 1);
	assert.equal(activeMerge.overview().sessions[0].connected, true, 'a stale offline resume row cannot overwrite a live exact native session');
	assert.equal(activeMerge.overview().sessions[0].identity.paneId, 'new-pane');
	assert.equal(activeMerge.conversation(oldCard.cardId).events.length, 2, 'skipping the stale offline row preserves the saved transcript');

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
