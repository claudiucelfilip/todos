import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VERSION = 1;
const MAX_INCOMING_SESSIONS = 500;
const MAX_TRACKED_SESSIONS = 10_000;
const MAX_EVENTS_PER_SYNC = 2_000;
const MAX_EVENT_IDS_PER_CARD = 100_000;
const MAX_RETAINED_EVENTS = 500;
const MAX_COMMANDS = 10_000;
const MAX_CONNECTIONS = 500;
const MAX_SYNC_BYTES = 16 * 1024 * 1024;
const MAX_STORE_BYTES = 64 * 1024 * 1024;
const MAX_TEXT = 20_000;
const MAX_ID = 200;
const BRIDGE_ONLINE_MS = 120_000;
const CLAIM_LEASE_MS = 60_000;

export class WorkError extends Error {
	constructor(status, code, message) {
		super(message);
		this.name = 'WorkError';
		this.status = status;
		this.code = code;
	}
}

function fail(status, code, message) { throw new WorkError(status, code, message); }

function object(value, label) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_input', `${label} must be an object`);
	return value;
}

function string(value, label, max = MAX_TEXT, { empty = false } = {}) {
	if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
		fail(400, 'invalid_input', `${label} must be a string of at most ${max} characters`);
	}
	return value.trim();
}

function optionalString(value, label, max = MAX_TEXT) {
	return value == null ? undefined : string(value, label, max, { empty: true });
}

function bool(value, label) {
	if (typeof value !== 'boolean') fail(400, 'invalid_input', `${label} must be a boolean`);
	return value;
}

function enumValue(value, values, label) {
	if (!values.includes(value)) fail(400, 'invalid_input', `${label} is invalid`);
	return value;
}

function iso(value, label) {
	if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) fail(400, 'invalid_input', `${label} must be a valid date`);
	return new Date(value).toISOString();
}

function nowIso(now) {
	const value = typeof now === 'function' ? now() : now;
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (!Number.isFinite(date.getTime())) throw new TypeError('now() must return a valid Date or date string');
	return date.toISOString();
}

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function own(objectValue, key) { return Object.hasOwn(objectValue, key); }
function safeSet(objectValue, key, value) {
	Object.defineProperty(objectValue, key, { value, writable: true, enumerable: true, configurable: true });
}

function boundedArray(value, label, max) {
	if (!Array.isArray(value) || value.length > max) fail(400, 'invalid_input', `${label} must be an array of at most ${max} items`);
	return value;
}

function normalizeIdentity(input) {
	const raw = object(input, 'identity');
	const result = {};
	for (const key of ['paneId', 'terminalId', 'sessionId', 'processId', 'agent']) {
		if (raw[key] !== undefined && raw[key] !== null) result[key] = string(raw[key], `identity.${key}`, 200);
	}
	if (!result.paneId && !result.terminalId && !result.sessionId) fail(400, 'invalid_input', 'identity needs a paneId, terminalId, or sessionId');
	return result;
}

function identityKey(identity) { return JSON.stringify(identity); }
function sameFallbackProcess(left, right) {
	return Boolean(left.terminalId && right.terminalId && left.terminalId === right.terminalId
		&& left.agent && right.agent && left.agent === right.agent
		&& left.processId && right.processId && left.processId === right.processId);
}
function eventFingerprint(event, includeNeedsYou = true) {
	const fields = { kind: event.kind, ...(includeNeedsYou ? { needsYou: event.needsYou } : {}), text: event.text, at: event.at, links: event.links };
	return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function normalizeLinks(input) {
	if (input === undefined) return [];
	return boundedArray(input, 'event.links', 20).map((item) => {
		const link = object(item, 'event link');
		const title = string(link.title, 'event link title', 180);
		const url = string(link.url, 'event link URL', 2_000);
		let parsed;
		try { parsed = new URL(url); } catch { fail(400, 'invalid_input', 'event link URL is invalid'); }
		if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) fail(400, 'invalid_input', 'event link URL is unsafe');
		return { title, url: parsed.href };
	});
}

function normalizeEvent(input) {
	const raw = object(input, 'event');
	const kind = enumValue(raw.kind, ['user', 'reply', 'attention', 'note'], 'event.kind');
	const needsYou = raw.needsYou === undefined ? kind === 'attention' : bool(raw.needsYou, 'event.needsYou');
	if (needsYou && !['reply', 'attention'].includes(kind)) fail(400, 'invalid_input', 'event.needsYou is only valid for assistant replies');
	if (kind === 'attention' && !needsYou) fail(400, 'invalid_input', 'attention events must need the user');
	return {
		id: string(raw.id, 'event.id', MAX_ID),
		kind,
		needsYou,
		text: string(raw.text, 'event.text', MAX_TEXT),
		at: iso(raw.at, 'event.at'),
		links: normalizeLinks(raw.links),
	};
}

function normalizeSession(input) {
	const raw = object(input, 'session');
	const state = enumValue(raw.state, ['working', 'idle', 'blocked', 'offline', 'unknown'], 'session.state');
	return {
		sourceId: string(raw.sourceId, 'session.sourceId', MAX_ID),
		identity: normalizeIdentity(raw.identity),
		workspaceId: optionalString(raw.workspaceId, 'session.workspaceId', 200),
		workspace: string(raw.workspace, 'session.workspace', 500),
		tabId: optionalString(raw.tabId, 'session.tabId', 200),
		tab: string(raw.tab, 'session.tab', 300),
		title: string(raw.title, 'session.title', 300),
		agent: string(raw.agent, 'session.agent', 80),
		state,
		connected: bool(raw.connected, 'session.connected'),
		transcriptAvailable: bool(raw.transcriptAvailable, 'session.transcriptAvailable'),
		askEnabled: bool(raw.askEnabled, 'session.askEnabled'),
		askDisabledReason: optionalString(raw.askDisabledReason, 'session.askDisabledReason', 500),
		historyWindow: raw.historyWindow == null ? undefined : enumValue(raw.historyWindow, ['recent'], 'session.historyWindow'),
		events: boundedArray(raw.events, 'session.events', MAX_EVENTS_PER_SYNC).map(normalizeEvent),
	};
}

function normalizeBridgeId(value) { return string(value, 'bridgeId', 200); }

function online(connection, at) {
	return !!connection && Date.parse(at) - Date.parse(connection.lastSeenAt) <= BRIDGE_ONLINE_MS && Date.parse(at) >= Date.parse(connection.lastSeenAt);
}

function sessionView(store, card, at = store.updatedAt) {
	const connection = own(store.connections, card.bridgeId) ? store.connections[card.bridgeId] : null;
	const bridgeUp = online(connection, at);
	const effectiveState = !bridgeUp || !card.connected ? 'offline' : card.state;
	const needsYou = effectiveState === 'blocked' || card.latestAttentionSeq > Math.max(card.latestUserSeq, card.attentionResolvedSeq ?? 0);
	return {
		cardId: card.cardId,
		sourceId: card.sourceId,
		title: card.title,
		agent: card.agent,
		workspace: card.workspace,
		tab: card.tab,
		workspaceId: card.workspaceId,
		tabId: card.tabId,
		identity: clone(card.identity),
		bridgeId: card.bridgeId,
		machine: connection?.machine ?? card.machine,
		serverSession: card.serverSession,
		state: effectiveState,
		connected: card.connected && bridgeUp,
		transcriptAvailable: card.transcriptAvailable,
		...(card.historyWindow ? { historyWindow: card.historyWindow } : {}),
		askEnabled: card.askEnabled,
		...(card.askDisabledReason ? { askDisabledReason: card.askDisabledReason } : {}),
		...(card.summary ? { summary: card.summary } : {}),
		...(card.latestRequest ? { latestRequest: card.latestRequest } : {}),
		...(card.lastReplyAt ? { lastReplyAt: card.lastReplyAt } : {}),
		...(card.lastCheckRequestedAt ? { lastCheckRequestedAt: card.lastCheckRequestedAt } : {}),
		needsYou,
		unread: card.unreadSeqs.length,
		latestSeq: card.latestSeq,
		updatedAt: card.updatedAt,
	};
}

function publicEvent(event) {
	return { id: event.id, seq: event.seq, kind: event.kind, needsYou: event.needsYou, text: event.text, at: event.at, links: clone(event.links) };
}

function normalizeLoaded(data) {
	if (!data || data.version !== VERSION || !data.cards || !data.sourceOwners || !data.connections || !data.commands || !Number.isSafeInteger(data.nextSeq)) {
		throw new Error('Unsupported or corrupt Work store file');
	}
	return data;
}

export function createWorkStore({ file, now = () => new Date() } = {}) {
	if (typeof file !== 'string' || !file) throw new TypeError('file is required');
	const clock = () => nowIso(now);
	let data = { version: VERSION, updatedAt: clock(), nextSeq: 1, cards: {}, sourceOwners: {}, connections: {}, commands: {} };
	if (fs.existsSync(file)) {
		try { data = normalizeLoaded(JSON.parse(fs.readFileSync(file, 'utf8'))); }
		catch (error) { throw new Error(`Unable to load Work store: ${error.message}`, { cause: error }); }
	}

	function persist() {
		data.updatedAt = clock();
		const serialized = JSON.stringify(data);
		if (Buffer.byteLength(serialized) > MAX_STORE_BYTES) fail(503, 'capacity', 'Work updates stopped because the 64 MB history limit was reached.');
		const directory = path.dirname(file);
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
		let fd;
		try {
			fd = fs.openSync(temp, 'wx', 0o600);
			fs.writeFileSync(fd, serialized);
			fs.fsyncSync(fd);
			fs.closeSync(fd); fd = undefined;
			fs.renameSync(temp, file);
			fs.chmodSync(file, 0o600);
			try {
				const dirFd = fs.openSync(directory, 'r');
				try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
			} catch { /* Some filesystems do not support syncing directory descriptors. */ }
		} finally {
			if (fd !== undefined) fs.closeSync(fd);
			try { fs.unlinkSync(temp); } catch { /* Renamed or already removed. */ }
		}
	}

	function getCard(id) {
		const cardId = string(id, 'id', MAX_ID);
		const card = data.cards[cardId];
		if (!own(data.cards, cardId) || !card) fail(404, 'not_found', 'Work session not found');
		return card;
	}

	function liveSession(card) {
		const connection = own(data.connections, card.bridgeId) ? data.connections[card.bridgeId] : null;
		if (!card.connected || card.state === 'offline' || !online(connection, clock())) fail(409, 'offline', 'Work session is offline');
		return card;
	}

	function addCommand(command) {
		if (Object.keys(data.commands).length >= MAX_COMMANDS) fail(503, 'capacity', 'Work command history is full');
		safeSet(data.commands, command.requestId, command);
		return command;
	}

	function requestCommand({ requestId, kind, purpose, card, message }) {
		const id = string(requestId, 'requestId', MAX_ID);
		const existing = own(data.commands, id) ? data.commands[id] : null;
		const expected = { cardId: card.cardId, kind, purpose: purpose ?? null, message: message ?? null, identity: clone(card.identity), serverSession: card.serverSession, bridgeId: card.bridgeId };
		if (existing) {
			if (existing.fingerprint !== JSON.stringify(expected)) fail(409, 'request_conflict', 'requestId was already used for a different command');
			return existing;
		}
		const command = addCommand({ ...expected, requestId: id, fingerprint: JSON.stringify(expected), state: 'queued', createdAt: clock() });
		if (purpose === 'check') card.lastCheckRequestedAt = command.createdAt;
		return command;
	}

	function expireClaims() {
		const cutoff = Date.parse(clock()) - CLAIM_LEASE_MS;
		let changed = false;
		for (const command of Object.values(data.commands)) {
			if (command.state === 'claimed' && Date.parse(command.claimedAt) <= cutoff) {
				command.state = 'unknown'; command.error = 'Bridge stopped responding after claiming this command.'; command.finishedAt = clock(); changed = true;
			}
		}
		if (changed) persist();
	}

	return {
		sync(body) {
			const before = clone(data);
			try {
				const raw = object(body, 'sync');
				const bridgeId = normalizeBridgeId(raw.bridgeId);
				const machine = string(raw.machine, 'machine', 200);
				const serverSession = string(raw.serverSession, 'serverSession', 200);
				if (raw.completeInventory !== true) fail(400, 'invalid_input', 'completeInventory must be true');
				const rawSessions = boundedArray(raw.sessions, 'sessions', MAX_INCOMING_SESSIONS);
				if (Buffer.byteLength(JSON.stringify(raw)) > MAX_SYNC_BYTES) fail(413, 'payload_too_large', 'sync payload is too large');
				const rawEventCount = rawSessions.reduce((total, item) => total + (Array.isArray(item?.events) ? item.events.length : 0), 0);
				if (rawEventCount > MAX_EVENTS_PER_SYNC) fail(400, 'invalid_input', 'sync contains too many events');
				const inputSessions = rawSessions.map(normalizeSession);
				const seen = new Set();
				for (const session of inputSessions) {
					if (seen.has(session.sourceId)) fail(400, 'duplicate_source', 'sync contains duplicate sourceId values');
					seen.add(session.sourceId);
				}
				const allEvents = inputSessions.reduce((total, session) => total + session.events.length, 0);
				if (allEvents > MAX_EVENTS_PER_SYNC) fail(400, 'invalid_input', 'sync contains too many events');
				const at = clock();
				const additions = [];
				const nextCards = {};
				const seenCards = new Set();
				for (const session of inputSessions) {
					const owner = own(data.sourceOwners, session.sourceId) ? data.sourceOwners[session.sourceId] : null;
					if (owner && owner.bridgeId !== bridgeId) fail(409, 'source_owned', 'sourceId is already owned by another bridge');
					let card = owner ? data.cards[owner.cardId] : null;
					let promoted = false;
					if (!card && session.identity.sessionId) {
						const candidates = Object.values(data.cards).filter((candidate) => candidate.bridgeId === bridgeId
							&& candidate.serverSession === serverSession && !candidate.identity.sessionId
							&& sameFallbackProcess(candidate.identity, session.identity));
						if (candidates.length === 1) { card = candidates[0]; promoted = true; }
					}
					const isNew = !card;
					if (!card) {
						if (Object.keys(data.cards).length + Object.keys(nextCards).length >= MAX_TRACKED_SESSIONS) {
							fail(503, 'capacity', 'Work updates stopped because the 10,000-session history limit was reached.');
						}
						card = {
							cardId: randomUUID(), sourceId: session.sourceId, bridgeId, machine, serverSession,
							identity: clone(session.identity), workspaceId: session.workspaceId ?? null, workspace: session.workspace,
							tabId: session.tabId ?? null, tab: session.tab, title: session.title, agent: session.agent,
							state: session.state, connected: session.connected, transcriptAvailable: session.transcriptAvailable, historyWindow: session.historyWindow ?? null,
							askEnabled: session.askEnabled, askDisabledReason: session.askDisabledReason ?? null,
							createdAt: at, updatedAt: at, latestSeq: 0, latestUserSeq: 0, latestAttentionSeq: 0, attentionResolvedSeq: 0,
							latestRequest: null, summary: null, lastReplyAt: null,
							eventBaselineCaptured: session.transcriptAvailable,
							readThrough: 0, unreadSeqs: [], events: [], eventFingerprints: {},
						};
						nextCards[card.cardId] = card;
					} else if (card.bridgeId !== bridgeId) {
						fail(409, 'source_owned', 'sourceId is already owned by another bridge');
					}
					if (!promoted && session.sourceId !== card.sourceId && card.identity.sessionId
						&& !session.identity.sessionId && !sameFallbackProcess(card.identity, session.identity)) {
						fail(409, 'source_identity_conflict', 'A fallback sourceId cannot replace a native session without matching process identity');
					}
					const incomingIdentity = !promoted && card.identity.sessionId && !session.identity.sessionId
						&& sameFallbackProcess(card.identity, session.identity)
						? { ...session.identity, sessionId: card.identity.sessionId }
						: session.identity;
					const identityChanged = identityKey(card.identity) !== identityKey(incomingIdentity);
					const serverSessionChanged = card.serverSession !== serverSession;
					const isBaseline = isNew || (!card.eventBaselineCaptured && session.transcriptAvailable);
					Object.assign(card, {
						identity: clone(incomingIdentity), machine, serverSession,
						workspaceId: session.workspaceId ?? null, workspace: session.workspace,
						tabId: session.tabId ?? null, tab: session.tab, title: session.title, agent: session.agent,
						state: session.state, connected: session.connected, transcriptAvailable: session.transcriptAvailable, historyWindow: session.historyWindow ?? null,
						askEnabled: session.askEnabled, askDisabledReason: session.askDisabledReason ?? null, updatedAt: at,
					});
					if (promoted) card.sourceId = session.sourceId;
					safeSet(data.sourceOwners, session.sourceId, { bridgeId, cardId: card.cardId });
					seenCards.add(card.cardId);
					if (identityChanged || serverSessionChanged || !session.connected || session.state === 'offline' || !session.askEnabled) {
						for (const command of Object.values(data.commands)) {
							const unsafeAsk = command.kind === 'ask' && !session.askEnabled;
							if (command.cardId === card.cardId && command.state === 'queued' && (identityChanged || serverSessionChanged || !session.connected || session.state === 'offline' || unsafeAsk)) {
								command.state = 'failed';
								command.error = identityChanged || serverSessionChanged ? 'Target identity changed before delivery.' : unsafeAsk ? 'Asking is disabled for this session.' : 'Target session is offline.';
								command.finishedAt = at;
							}
						}
					}
					const known = new Set(Object.keys(card.eventFingerprints));
					for (const event of session.events) {
						const fingerprint = eventFingerprint(event);
						if (known.has(event.id)) {
							if (card.eventFingerprints[event.id] === eventFingerprint(event, false)) {
								safeSet(card.eventFingerprints, event.id, fingerprint);
								const stored = card.events.find((item) => item.id === event.id);
								if (stored) stored.needsYou = event.needsYou;
							}
							else if (card.eventFingerprints[event.id] !== fingerprint) fail(409, 'event_conflict', 'An event id was reused for different content');
							continue;
						}
						if (known.size >= MAX_EVENT_IDS_PER_CARD) fail(503, 'capacity', 'Event deduplication history is full for this session');
						known.add(event.id);
						const stored = { ...event, seq: data.nextSeq++ };
						safeSet(card.eventFingerprints, event.id, fingerprint);
						card.events.push(stored);
						card.latestSeq = stored.seq;
						if (event.kind === 'user') { card.latestUserSeq = stored.seq; card.latestRequest = event.text; }
						if (event.needsYou || event.kind === 'attention') card.latestAttentionSeq = stored.seq;
						else if (event.kind === 'reply' && stored.seq > card.latestAttentionSeq) card.attentionResolvedSeq = stored.seq;
						if (event.kind === 'reply' || event.kind === 'attention') { card.summary = event.text.slice(0, 1_200); card.lastReplyAt = event.at; }
						if (!isBaseline && ['reply', 'attention'].includes(event.kind)) card.unreadSeqs.push(stored.seq);
						additions.push({ cardId: card.cardId, event: publicEvent(stored) });
					}
					if (card.events.length > MAX_RETAINED_EVENTS) card.events.splice(0, card.events.length - MAX_RETAINED_EVENTS);
					if (isBaseline) { card.readThrough = card.latestSeq; card.unreadSeqs = []; }
					if (session.transcriptAvailable) card.eventBaselineCaptured = true;
				}
				safeSet(data.connections, bridgeId, { bridgeId, machine, serverSession, lastSeenAt: at });
				if (Object.keys(data.connections).length > MAX_CONNECTIONS) fail(503, 'capacity', 'Work bridge capacity is full');
				Object.assign(data.cards, nextCards);
				for (const card of Object.values(nextCards)) safeSet(data.sourceOwners, card.sourceId, { bridgeId, cardId: card.cardId });
				for (const card of Object.values(data.cards)) {
					if (card.bridgeId === bridgeId && !seenCards.has(card.cardId)) {
						card.connected = false;
						card.state = 'offline';
						card.updatedAt = at;
						for (const command of Object.values(data.commands)) {
							if (command.cardId === card.cardId && command.state === 'queued') {
								command.state = 'failed'; command.error = 'Target session is no longer in the bridge inventory.'; command.finishedAt = at;
							}
						}
					}
				}
				persist();
				return { sessions: inputSessions.map((session) => sessionView(data, data.cards[data.sourceOwners[session.sourceId].cardId], at)), eventsAdded: additions };
			} catch (error) {
				data = before;
				throw error;
			}
		},

		overview() {
			const at = clock();
			const connections = Object.values(data.connections)
				.filter((connection) => online(connection, at))
				.map((connection) => ({ bridgeId: connection.bridgeId, machine: connection.machine, lastSeenAt: connection.lastSeenAt }));
			return { enabled: true, bridgeOnline: connections.length > 0, connections, sessions: Object.values(data.cards).map((card) => sessionView(data, card, at)) };
		},

		bridgeHistoryTargets(bridgeId) {
			const id = normalizeBridgeId(bridgeId);
			return Object.values(data.cards)
				.filter((card) => card.bridgeId === id && !card.transcriptAvailable && card.identity.sessionId)
				.map((card) => ({
					sourceId: card.sourceId, identity: clone(card.identity),
					workspaceId: card.workspaceId, workspace: card.workspace,
					tabId: card.tabId, tab: card.tab, title: card.title, agent: card.agent,
				}));
		},

		conversation(cardId) {
			const card = getCard(cardId);
			return {
				session: sessionView(data, card, clock()),
				events: card.events.map(publicEvent),
				commands: Object.values(data.commands).filter((command) => command.cardId === card.cardId).map((command) => ({ requestId: command.requestId, kind: command.kind, ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, status: command.state, createdAt: command.createdAt, ...(command.error ? { error: command.error } : {}) })),
			};
		},

		markSeen({ id, through }) {
			const card = getCard(id);
			if (!Number.isSafeInteger(through) || through < 0 || through > card.latestSeq) fail(400, 'invalid_input', 'through must be an event sequence on this session');
			card.readThrough = Math.max(card.readThrough, through);
			card.unreadSeqs = card.unreadSeqs.filter((seq) => seq > card.readThrough);
			persist();
			return sessionView(data, card, clock());
		},

		ask({ id, requestId, message }) {
			const card = liveSession(getCard(id));
			if (!card.askEnabled) fail(409, 'unsafe_target', card.askDisabledReason || 'Asking is disabled for this session');
			const clean = string(message, 'message', 10_000);
			const command = requestCommand({ requestId, kind: 'ask', card, message: clean });
			persist();
			return { requestId: command.requestId, status: command.state };
		},

		open({ id, requestId }) {
			const card = liveSession(getCard(id));
			if (!card.identity.paneId || !card.identity.terminalId) fail(409, 'unsafe_target', 'This session does not have a safe pane identity');
			const command = requestCommand({ requestId, kind: 'open', card });
			persist();
			return { requestId: command.requestId, status: command.state };
		},

		check({ ids, requestId }) {
			const cardIds = [...new Set(boundedArray(ids, 'ids', 100).map((id) => string(id, 'id', MAX_ID)))];
			if (!cardIds.length) fail(400, 'invalid_input', 'ids must contain at least one session id');
			const baseId = string(requestId, 'requestId', MAX_ID);
			const targets = cardIds.map((id) => liveSession(getCard(id)));
			const plans = targets.map((card) => {
				const suffix = createHash('sha256').update(card.cardId).digest('hex').slice(0, 16);
				const subrequest = `${baseId.slice(0, MAX_ID - suffix.length - 1)}:${suffix}`;
				if (!card.askEnabled) fail(409, 'unsafe_target', card.askDisabledReason || 'Asking is disabled for this session');
				const message = 'Check the project sources for new developments since the latest reported update. Report what you checked, what changed, and any blockers. Do not edit files, send messages, publish, or make external changes.';
				return { card, subrequest, message, expected: JSON.stringify({ cardId: card.cardId, kind: 'ask', purpose: 'check', message, identity: card.identity, serverSession: card.serverSession, bridgeId: card.bridgeId }) };
			});
			for (const plan of plans) {
				const existing = own(data.commands, plan.subrequest) ? data.commands[plan.subrequest] : null;
				if (existing && existing.fingerprint !== plan.expected) fail(409, 'request_conflict', 'requestId was already used for a different command');
			}
			if (Object.keys(data.commands).length + plans.filter((plan) => !own(data.commands, plan.subrequest)).length > MAX_COMMANDS) fail(503, 'capacity', 'Work command history is full');
			const commands = plans.map(({ card, subrequest, message }) => requestCommand({ requestId: subrequest, kind: 'ask', purpose: 'check', card, message }));
			persist();
			const publicCommands = commands.map(({ requestId: id, state }) => ({ requestId: id, status: state }));
			return { queued: publicCommands.filter((command) => command.status === 'queued').length, commands: publicCommands };
		},

		cancel({ requestId }) {
			const id = string(requestId, 'requestId', MAX_ID);
			const command = own(data.commands, id) ? data.commands[id] : null;
			if (!command) fail(404, 'not_found', 'Work command not found');
			if (command.state === 'cancelled') return { requestId: id, status: command.state };
			if (command.state !== 'queued') fail(409, 'not_cancellable', 'Only queued Work commands can be cancelled');
			command.state = 'cancelled'; command.finishedAt = clock();
			persist();
			return { requestId: id, status: command.state };
		},

		commands(bridgeId) {
			expireClaims();
			const id = normalizeBridgeId(bridgeId);
			const at = clock();
			if (!online(own(data.connections, id) ? data.connections[id] : null, at)) return { commands: [] };
			let changed = false;
			const commands = [];
			for (const command of Object.values(data.commands)) {
				if (command.bridgeId !== id || command.state !== 'queued') continue;
				const card = data.cards[command.cardId];
				const safe = card && card.connected && card.state !== 'offline' && card.serverSession === command.serverSession && identityKey(card.identity) === identityKey(command.identity);
				if (!safe || (command.kind === 'ask' && !card.askEnabled)) {
					command.state = 'failed'; command.error = 'Target is offline, unsafe, or has changed identity.'; command.finishedAt = at;
					changed = true;
					continue;
				}
				commands.push({ requestId: command.requestId, cardId: command.cardId, sourceId: card.sourceId, kind: command.kind, ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, identity: clone(command.identity), status: command.state, createdAt: command.createdAt });
			}
			if (changed) persist();
			return { commands };
		},

		claim({ requestId, bridgeId }) {
			expireClaims();
			const id = string(requestId, 'requestId', MAX_ID);
			const bridge = normalizeBridgeId(bridgeId);
			const command = own(data.commands, id) ? data.commands[id] : null;
			if (!command) fail(404, 'not_found', 'Work command not found');
			if (command.bridgeId !== bridge) fail(403, 'wrong_bridge', 'Command belongs to another bridge');
			const card = data.cards[command.cardId];
			const connection = own(data.connections, bridge) ? data.connections[bridge] : null;
			const targetIsCurrent = card && card.connected && card.state !== 'offline' && card.serverSession === command.serverSession && online(connection, clock()) && identityKey(card.identity) === identityKey(command.identity) && (command.kind !== 'ask' || card.askEnabled);
			if (command.state === 'claimed' && command.claimedBy === bridge && targetIsCurrent) {
				command.claimedAt = clock();
				persist();
				return { command: { requestId: command.requestId, cardId: command.cardId, sourceId: card.sourceId, kind: command.kind, ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, identity: clone(command.identity), status: command.state }, session: sessionView(data, card, clock()) };
			}
			if (command.state !== 'queued') fail(409, 'not_queued', 'Command is no longer queued');
			if (!targetIsCurrent) {
				command.state = 'failed'; command.error = 'Target is offline or has changed identity.'; command.finishedAt = clock(); persist();
				fail(409, 'target_changed', command.error);
			}
			command.state = 'claimed'; command.claimedAt = clock(); command.claimedBy = bridge;
			persist();
			return { command: { requestId: command.requestId, cardId: command.cardId, sourceId: card.sourceId, kind: command.kind, ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, identity: clone(command.identity), status: command.state }, session: sessionView(data, card, clock()) };
		},

		result({ requestId, bridgeId, status, error }) {
			const id = string(requestId, 'requestId', MAX_ID);
			const bridge = normalizeBridgeId(bridgeId);
			const finalStatus = enumValue(status, ['sent', 'failed', 'unknown'], 'status');
			const cleanError = optionalString(error, 'error', 2_000);
			const command = own(data.commands, id) ? data.commands[id] : null;
			if (!command) fail(404, 'not_found', 'Work command not found');
			if (command.bridgeId !== bridge) fail(403, 'wrong_bridge', 'Command belongs to another bridge');
			if (command.state === finalStatus && (command.error ?? undefined) === cleanError) return { requestId: id, status: command.state };
			if (command.state !== 'claimed' || command.claimedBy !== bridge) fail(409, 'not_claimed', 'Command was not claimed by this bridge');
			command.state = finalStatus;
			if (cleanError !== undefined) command.error = cleanError;
			command.finishedAt = clock();
			persist();
			return { requestId: id, status: command.state };
		},
	};
}
