import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { activityFacts } from './work-activity.mjs';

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
const MAX_ACTIVITY_ITEMS = 5_000;
const MAX_ACTIVITY_IDS = 20_000;
const MAX_ACTIVITY_SUMMARIES = 100;
const MAX_ACTIVITY_TEXT = 4_000;
const MAX_ACTIVITY_RANGE = 5_000;
const MAX_ACTIVITY_PAGE = 500;
const MAX_BRIDGE_SESSIONS = 1_000;
const BRIDGE_ONLINE_MS = 120_000;
const CLAIM_LEASE_MS = 60_000;
const BRIDGE_ACTIVITY_TYPES = [
	'workspace_created', 'workspace_renamed', 'workspace_closed',
	'workspace_updated', 'workspace_metadata_updated', 'workspace_moved', 'workspace_reordered',
	'tab_created', 'tab_renamed', 'tab_closed', 'tab_moved',
	'layout_updated', 'pane_created', 'pane_updated', 'pane_closed', 'pane_moved', 'pane_exited', 'pane_agent_detected', 'pane_agent_status_changed',
	'event_journal_gap',
];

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
function sameEventContent(left, right) {
	const normalizeLegacyImage = (value) => value.replace(/<image(?:\s+[^>]*)?>\s*<\/image>/gi, '[image]');
	const isTranscriptGap = (event) => /^transcript-gap:[0-9a-f]{64}$/.test(event.id)
		&& event.kind === 'note'
		&& event.text === 'A transcript line exceeded the local size limit and was skipped.'
		&& event.needsYou !== true
		&& (!event.links || event.links.length === 0);
	const sameSyntheticGap = left.id === right.id && isTranscriptGap(left) && isTranscriptGap(right);
	return left.kind === right.kind && left.at === right.at
		&& normalizeLegacyImage(left.text) === normalizeLegacyImage(right.text)
		&& JSON.stringify(left.links || []) === JSON.stringify(right.links || [])
		|| sameSyntheticGap;
}
function fingerprintMatchesEvent(fingerprint, event) {
	return fingerprint === eventFingerprint(event) || fingerprint === eventFingerprint(event, false);
}
// Context-continuation summaries and local command output are not requests.
const SYNTHETIC_USER = /^\s*(?:This session is being continued from a previous conversation|<local-command-(?:stdout|stderr|caveat)>|<command-(?:name|message|args)>|<task-notification>|<system-reminder>)/;
function isRequest(event) { return event.kind === 'user' && !SYNTHETIC_USER.test(event.text || ''); }
const LOOK_RECENT_MS = 15 * 60_000;
function lastLine(text) { return String(text || '').trim().split('\n').filter((line) => line.trim()).at(-1) || ''; }
function lookKind(card) {
	if (card.state === 'blocked') return 'blocked';
	const reply = card.latestReplyMarker && compareTimeline(card.latestReplyMarker, card.latestUserMarker) > 0 ? card.latestReplyMarker.text : '';
	return /\?["'”’)*_`\s]*$/.test(lastLine(reply)) ? 'question' : 'result';
}
function needsLook(card) {
	return card.state !== 'working' && Boolean(card.turnEndedAt)
		&& (!card.lookSeenAt || Date.parse(card.turnEndedAt) > Date.parse(card.lookSeenAt));
}
function lastActivityAt(card) {
	return [card.latestReplyMarker?.at, card.latestUserMarker?.at, card.turnEndedAt, card.createdAt]
		.filter((value) => Number.isFinite(Date.parse(value))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || card.updatedAt;
}
function timelineRank(event) {
	if (event.kind === 'user') return 0;
	if (event.kind === 'note') return 1;
	return 2;
}
function timelineMarker(event) {
	return { at: event.at, tie: `${timelineRank(event)}:${event.id}`, id: event.id, seq: event.seq, text: event.text, kind: event.kind, needsYou: event.needsYou === true };
}
// Import sequence numbers do not establish transcript chronology.
function compareTimeline(left, right) {
	if (!left) return right ? -1 : 0;
	if (!right) return 1;
	const time = Date.parse(left.at) - Date.parse(right.at);
	const sequence = (left.seq || 0) - (right.seq || 0);
	return time || sequence || String(left.tie).localeCompare(String(right.tie));
}
function latestMarker(left, right) { return compareTimeline(left, right) >= 0 ? left : right; }
function applyTimelineMarker(card, event) {
	const marker = timelineMarker(event);
	if (isRequest(event)) card.latestUserMarker = card.latestUserMarker?.id === event.id ? marker : latestMarker(card.latestUserMarker, marker);
	if (event.kind === 'reply' || event.kind === 'attention') card.latestReplyMarker = card.latestReplyMarker?.id === event.id ? marker : latestMarker(card.latestReplyMarker, marker);
	card.latestRequest = card.latestUserMarker?.text ?? null;
	card.summary = card.latestReplyMarker?.text.slice(0, 1_200) ?? null;
	card.lastReplyAt = card.latestReplyMarker?.at ?? null;
	if (card.latestUserMarker) card.latestUserSeq = card.latestUserMarker.seq;
	if (card.latestReplyMarker) card.latestReplySeq = card.latestReplyMarker.seq;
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

function normalizeBridgeActivityEvent(input) {
	const raw = object(input, 'activity event');
	const allowed = ['id', 'at', 'type', 'workspaceId', 'tabId', 'paneId', 'terminalId', 'agent', 'sessionId', 'data'];
	if (Object.keys(raw).some((key) => !allowed.includes(key))) fail(400, 'invalid_input', 'activity event contains unsupported fields');
	const type = enumValue(raw.type, BRIDGE_ACTIVITY_TYPES, 'activity event type');
	const data = object(raw.data ?? {}, 'activity event data');
	const dataKeys = type === 'event_journal_gap' ? ['fromCursor', 'toCursor', 'count']
		: type === 'pane_agent_status_changed' ? ['agentStatus']
		: type === 'pane_moved' ? ['previousPaneId', 'previousTabId', 'previousWorkspaceId']
		: type.startsWith('workspace_') || type.startsWith('tab_') || type === 'pane_updated' ? ['label'] : [];
	if (Object.keys(data).some((key) => !dataKeys.includes(key))) fail(400, 'invalid_input', 'activity event data contains unsupported fields');
	const cleanData = {};
	for (const key of dataKeys) {
		if (data[key] === undefined || data[key] === null) continue;
		if (type === 'event_journal_gap') {
			if (!Number.isSafeInteger(data[key]) || data[key] < 0) fail(400, 'invalid_input', `activity event data.${key} must be a non-negative integer`);
			safeSet(cleanData, key, data[key]);
		} else safeSet(cleanData, key, string(data[key], `activity event data.${key}`, 300));
	}
	if (type === 'event_journal_gap' && (!Number.isSafeInteger(cleanData.fromCursor) || !Number.isSafeInteger(cleanData.toCursor) || !Number.isSafeInteger(cleanData.count) || cleanData.toCursor < cleanData.fromCursor || cleanData.count < 1)) {
		fail(400, 'invalid_input', 'event journal gap requires valid fromCursor, toCursor, and positive count');
	}
	const identity = {};
	for (const key of ['workspaceId', 'tabId', 'paneId', 'terminalId', 'agent', 'sessionId']) {
		if (raw[key] !== undefined && raw[key] !== null) safeSet(identity, key, string(raw[key], `activity event ${key}`, 200));
	}
	return { id: string(raw.id, 'activity event id', MAX_ID), at: iso(raw.at, 'activity event at'), type, identity, data: cleanData };
}

function activitySummary(item) {
	if (item.type === 'transcript') return `${item.kind === 'user' ? 'User' : 'Assistant'}: ${item.text.slice(0, 500)}`;
	if (item.type === 'state') return `${item.title} changed from ${item.fromState || 'unknown'} to ${item.toState}.`;
	if (item.type === 'session') return `${item.title} was first seen as ${item.toState}.`;
	if (item.type === 'rename') return `${item.title} context changed: ${item.changes.join(', ')}.`;
	if (item.type === 'event_journal_gap') return `The local bridge journal dropped ${item.data.count} event${item.data.count === 1 ? '' : 's'} between source cursors ${item.data.fromCursor} and ${item.data.toCursor}; activity capture was incomplete.`;
	const label = item.data?.label ? `: ${item.data.label}` : '';
	const status = item.data?.agentStatus ? ` (${item.data.agentStatus})` : '';
	return `${item.type.replaceAll('_', ' ')}${label}${status}.`;
}

function makeActivityEntry(data, entry, dedupeKey) {
	if (own(data.activitySeen, dedupeKey)) return null;
	const item = { cursor: ++data.activityCursor, ...entry, id: entry.id || dedupeKey };
	item.summary ??= activitySummary(item);
	data.activity.push(item);
	if (data.activity.length > MAX_ACTIVITY_ITEMS) data.activity.splice(0, data.activity.length - MAX_ACTIVITY_ITEMS);
	safeSet(data.activitySeen, dedupeKey, item.cursor);
	const ids = Object.keys(data.activitySeen);
	if (ids.length > MAX_ACTIVITY_IDS) {
		ids.sort((a, b) => data.activitySeen[a] - data.activitySeen[b]);
		for (const id of ids.slice(0, ids.length - MAX_ACTIVITY_IDS)) delete data.activitySeen[id];
	}
	return item;
}

function activityRange(data, { since, through = data.activityCursor, limit = MAX_ACTIVITY_ITEMS } = {}) {
	if (!Number.isSafeInteger(since) || since < 0) fail(400, 'invalid_input', 'since must be a non-negative activity cursor');
	if (since > data.activityCursor || (Number.isSafeInteger(through) && through > data.activityCursor)) fail(400, 'activity_cursor_ahead', 'Activity cursor is ahead of the current journal. Refresh the feed and choose a retained cursor.');
	if (!Number.isSafeInteger(through) || through < since) fail(400, 'invalid_input', 'through must be an activity cursor between since and the current cursor');
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ACTIVITY_RANGE) fail(400, 'invalid_input', `limit must be between 1 and ${MAX_ACTIVITY_RANGE}`);
	const firstCursor = data.activity[0]?.cursor ?? data.activityCursor + 1;
	const retained = data.activity.filter((item) => item.cursor > since && item.cursor <= through);
	const items = retained.slice(0, limit);
	const gaps = retained.filter((item) => item.type === 'event_journal_gap');
	const sourceJournalGap = gaps.length ? {
		count: gaps.reduce((total, item) => total + item.data.count, 0),
		fromCursor: Math.min(...gaps.map((item) => item.data.fromCursor)),
		toCursor: Math.max(...gaps.map((item) => item.data.toCursor)),
		activityCursor: gaps.at(-1).cursor,
	} : null;
	return {
		since, through, cursor: data.activityCursor, firstCursor,
		truncated: since < firstCursor - 1,
		sourceJournalGap,
		hasMore: retained.length > items.length,
		items: clone(items),
	};
}

function activityEvidenceKey(range) {
	return createHash('sha256').update(JSON.stringify({ since: range.since, through: range.through, truncated: range.truncated, items: range.items })).digest('hex');
}

function normalizeSession(input) {
	const raw = object(input, 'session');
	const state = enumValue(raw.state, ['working', 'idle', 'blocked', 'offline', 'unknown'], 'session.state');
	return {
		sourceId: string(raw.sourceId, 'session.sourceId', MAX_ID),
		reconnectFromSourceId: optionalString(raw.reconnectFromSourceId, 'session.reconnectFromSourceId', MAX_ID),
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
		resumeEnabled: raw.resumeEnabled === undefined ? false : bool(raw.resumeEnabled, 'session.resumeEnabled'),
		resumeDisabledReason: optionalString(raw.resumeDisabledReason, 'session.resumeDisabledReason', 500),
		historyWindow: raw.historyWindow == null ? undefined : enumValue(raw.historyWindow, ['recent'], 'session.historyWindow'),
		events: boundedArray(raw.events, 'session.events', MAX_EVENTS_PER_SYNC).map(normalizeEvent),
	};
}

function normalizeBridgeId(value) { return string(value, 'bridgeId', 200); }
const MAX_PROJECTS = 2_000;
function projectKey(value) {
	const key = string(value, 'key', 600);
	if (!/^(?:tab|card):/.test(key)) fail(400, 'invalid_input', 'key must name a project row');
	return key;
}

function online(connection, at) {
	return !!connection && Date.parse(at) - Date.parse(connection.lastSeenAt) <= BRIDGE_ONLINE_MS && Date.parse(at) >= Date.parse(connection.lastSeenAt);
}

function sessionView(store, card, at = store.updatedAt) {
	const connection = own(store.connections, card.bridgeId) ? store.connections[card.bridgeId] : null;
	const bridgeUp = online(connection, at);
	const effectiveState = !bridgeUp || !card.connected ? 'offline' : card.state;
	const safePane = Boolean(card.identity.paneId && card.identity.terminalId);
	const currentResumeTarget = Boolean(bridgeUp && card.serverSession === connection.serverSession
		&& card.resumeEnabled && card.identity.sessionId);
	const pendingResume = Object.values(store.commands || {}).find((command) => command.cardId === card.cardId
		&& command.kind === 'open' && command.mode === 'resume'
		&& (['queued', 'claimed'].includes(command.state)
			|| command.state === 'unknown' && !command.resumeObservedAt && !card.connected
			|| command.state === 'sent' && ['focused', 'resumed'].includes(command.outcome) && !command.resumeObservedAt && !card.connected));
	const latestOpenCommand = Object.values(store.commands || {}).reduce((latest, command) =>
		command.cardId === card.cardId && command.kind === 'open'
			&& (!latest || Date.parse(command.createdAt) >= Date.parse(latest.createdAt)) ? command : latest, null);
	const openMode = bridgeUp && card.connected && card.state !== 'offline' && safePane
		? 'focus'
		: currentResumeTarget && !pendingResume ? 'resume' : null;
	const needsYou = effectiveState === 'blocked' || Boolean(card.latestReplyMarker?.needsYou
		&& compareTimeline(card.latestReplyMarker, card.latestUserMarker) > 0);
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
		...(latestOpenCommand ? { latestOpenRequest: {
			requestId: latestOpenCommand.requestId, status: latestOpenCommand.state,
			...(latestOpenCommand.mode ? { mode: latestOpenCommand.mode } : {}),
			...(latestOpenCommand.outcome ? { outcome: latestOpenCommand.outcome } : {}),
			...(latestOpenCommand.error ? { error: latestOpenCommand.error } : {}),
			...(latestOpenCommand.finishedAt ? { finishedAt: latestOpenCommand.finishedAt } : {}),
		} } : {}),
		openEnabled: openMode !== null,
		openMode,
		...(!openMode ? { openDisabledReason: !bridgeUp
			? 'The Herdr bridge is offline.'
			: pendingResume?.error || (pendingResume?.state === 'unknown'
				? 'Herdr did not confirm whether this session opened. Check Herdr before retrying.'
				: pendingResume?.state === 'sent'
					? 'Herdr confirmed the session resumed; waiting for the session list to refresh.'
					: pendingResume ? 'A resume request is already in progress.'
						: card.resumeDisabledReason || 'This session cannot be safely reopened from its saved identity.') } : {}),
		...(card.summary ? { summary: card.summary } : {}),
		...(card.latestRequest ? { latestRequest: card.latestRequest } : {}),
		...(card.lastReplyAt ? { lastReplyAt: card.lastReplyAt } : {}),
		...(card.latestReplyMarker ? { replyTail: lastLine(card.latestReplyMarker.text).slice(0, 400) } : {}),
		...(card.lastCheckRequestedAt ? { lastCheckRequestedAt: card.lastCheckRequestedAt } : {}),
		needsYou,
		needsLook: needsLook(card),
		...(needsLook(card) ? { lookKind: lookKind(card) } : {}),
		...(card.turnEndedAt ? { turnEndedAt: card.turnEndedAt } : {}),
		...(card.autoArchivedAt ? { autoArchivedAt: card.autoArchivedAt } : {}),
		empty: !card.latestUserMarker && !card.latestReplyMarker,
		lastActivityAt: lastActivityAt(card),
		createdAt: card.createdAt,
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
	data.mergedCards ||= {};
	data.projects ||= {};
	data.projectOf ||= {};
	data.activity ||= [];
	data.activityCursor ??= data.activity.at(-1)?.cursor || 0;
	data.activitySeen ||= {};
	data.activitySummaries ||= {};
	if (data.activity.length > MAX_ACTIVITY_ITEMS) data.activity.splice(0, data.activity.length - MAX_ACTIVITY_ITEMS);
	const oldActivityIds = Object.keys(data.activitySeen);
	if (oldActivityIds.length > MAX_ACTIVITY_IDS) {
		oldActivityIds.sort((a, b) => data.activitySeen[a] - data.activitySeen[b]);
		for (const id of oldActivityIds.slice(0, oldActivityIds.length - MAX_ACTIVITY_IDS)) delete data.activitySeen[id];
	}
	const oldSummaryKeys = Object.keys(data.activitySummaries);
	if (oldSummaryKeys.length > MAX_ACTIVITY_SUMMARIES) {
		oldSummaryKeys.sort((a, b) => Date.parse(data.activitySummaries[a].createdAt) - Date.parse(data.activitySummaries[b].createdAt));
		for (const key of oldSummaryKeys.slice(0, oldSummaryKeys.length - MAX_ACTIVITY_SUMMARIES)) delete data.activitySummaries[key];
	}
	for (const card of Object.values(data.cards)) {
		card.resumeEnabled ??= false;
		card.resumeDisabledReason ??= null;
		card.events ||= [];
		if (card.latestUserMarker && SYNTHETIC_USER.test(card.latestUserMarker.text || '')) { card.latestUserMarker = null; card.latestRequest = null; }
		card.latestUserMarker ??= card.events.filter(isRequest).map(timelineMarker).reduce(latestMarker, null);
		card.latestReplyMarker ??= card.events.filter((event) => event.kind === 'reply' || event.kind === 'attention').map(timelineMarker).reduce(latestMarker, null);
		if (!card.latestUserMarker && card.latestRequest && !SYNTHETIC_USER.test(card.latestRequest)) card.latestUserMarker = { at: card.updatedAt, tie: '0:legacy-user', id: '', seq: card.latestUserSeq || 0, text: card.latestRequest, kind: 'user', needsYou: false };
		if (!card.latestReplyMarker && card.summary) card.latestReplyMarker = { at: card.lastReplyAt || card.updatedAt, tie: '2:legacy-reply', id: '', seq: card.latestReplySeq || 0, text: card.summary, kind: 'reply', needsYou: (card.latestAttentionSeq || 0) > Math.max(card.latestUserSeq || 0, card.attentionResolvedSeq || 0) };
		card.latestReplySeq ??= card.latestReplyMarker?.seq || 0;
		card.latestUserSeq ??= card.latestUserMarker?.seq || 0;
		card.latestRequest = card.latestUserMarker?.text ?? card.latestRequest ?? null;
		card.summary = card.latestReplyMarker?.text.slice(0, 1_200) ?? card.summary ?? null;
		card.lastReplyAt = card.latestReplyMarker?.at ?? card.lastReplyAt ?? null;
		card.eventAliases ||= {};
		// First load with look tracking: only live sessions whose reply is still unanswered start lit.
		if (card.turnEndedAt === undefined) {
			const live = card.connected && card.state !== 'offline' && card.state !== 'working';
			card.turnEndedAt = live && card.latestReplyMarker && compareTimeline(card.latestReplyMarker, card.latestUserMarker) > 0 ? card.latestReplyMarker.at : null;
			card.lookSeenAt = null;
		}
		card.lookSeenAt ??= null;
		card.autoArchivedAt ??= null;
		card.archiveHoldUntil ??= null;
	}
	for (const command of Object.values(data.commands)) {
		if (command.kind !== 'open' || command.mode) continue;
		const card = data.cards[command.cardId];
		if (!card) continue;
		command.mode = 'focus';
		Object.assign(command, {
			workspaceId: card.workspaceId, workspace: card.workspace, tab: card.tab, title: card.title, agent: card.agent,
		});
		command.fingerprint = JSON.stringify({
			cardId: command.cardId, kind: command.kind, mode: 'focus', purpose: command.purpose ?? null,
			message: command.message ?? null, workspaceId: command.workspaceId, workspace: command.workspace,
			tab: command.tab, title: command.title, agent: command.agent, identity: clone(command.identity),
			serverSession: command.serverSession, bridgeId: command.bridgeId,
		});
	}
	for (const connection of Object.values(data.connections)) {
		const known = new Set([
			...(Array.isArray(connection.knownServerSessions) ? connection.knownServerSessions : []),
			connection.serverSession,
			...Object.values(data.cards).filter((card) => card.bridgeId === connection.bridgeId).map((card) => card.serverSession),
		].filter(Boolean));
		connection.knownServerSessions = [...known].slice(-MAX_BRIDGE_SESSIONS);
	}
	if (!data.activityInitialized) {
		const recent = Object.values(data.cards)
			.filter((card) => !own(data.mergedCards, card.cardId))
			.flatMap((card) => card.events.filter((event) => ['user', 'reply', 'attention'].includes(event.kind)).slice(-8)
				.map((event) => ({ card, event })))
			.sort((a, b) => a.event.seq - b.event.seq)
			.slice(-MAX_ACTIVITY_ITEMS);
		for (const { card, event } of recent) {
			makeActivityEntry(data, {
				id: `legacy:${card.cardId}:${event.id}`, at: event.at, type: 'transcript',
				cardId: card.cardId, sourceId: card.sourceId, title: card.title, agent: card.agent,
				workspace: card.workspace, tab: card.tab, kind: event.kind, needsYou: event.needsYou, text: event.text.slice(0, MAX_ACTIVITY_TEXT), links: clone(event.links || []),
			}, `legacy:${card.cardId}:${event.id}`);
		}
		data.activityInitialized = true;
	}
	return data;
}

export function createWorkStore({ file, now = () => new Date() } = {}) {
	if (typeof file !== 'string' || !file) throw new TypeError('file is required');
	const clock = () => nowIso(now);
	let data = { version: VERSION, updatedAt: clock(), nextSeq: 1, cards: {}, sourceOwners: {}, connections: {}, commands: {}, mergedCards: {}, projects: {}, projectOf: {}, activity: [], activityCursor: 0, activitySeen: {}, activitySummaries: {}, activityInitialized: true };
	let persistActivityMigration = false;
	if (fs.existsSync(file)) {
		try {
			const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
			persistActivityMigration = !loaded.activityInitialized
				|| Object.values(loaded.commands || {}).some((command) => command.kind === 'open' && !command.mode);
			data = normalizeLoaded(loaded);
		}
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
	if (persistActivityMigration) persist();

	function canonicalCardId(id) {
		const seen = new Set();
		let current = id;
		while (own(data.mergedCards, current)) {
			if (seen.has(current)) fail(503, 'store_corrupt', 'Work card alias cycle detected');
			seen.add(current);
			current = data.mergedCards[current];
		}
		return current;
	}

	function cardById(id) {
		const canonical = canonicalCardId(id);
		return own(data.cards, canonical) ? data.cards[canonical] : null;
	}

	function mergeCardHistory(target, duplicate) {
		const originalTargetEventIds = new Set(Object.keys(target.eventFingerprints));
		const eventsById = new Map(target.events.map((event) => [event.id, event]));
		const targetContent = new Map(target.events.map((event) => [eventFingerprint(event, false), event]));
		const fingerprints = { ...target.eventFingerprints };
		const eventAliases = { ...target.eventAliases };
		const duplicateToTarget = new Map();
		for (const [eventId, fingerprint] of Object.entries(duplicate.eventFingerprints)) {
			if (own(fingerprints, eventId) && fingerprints[eventId] !== fingerprint) {
				const targetEvent = target.events.find((item) => item.id === eventId);
				const duplicateEvent = duplicate.events.find((item) => item.id === eventId);
				if (!targetEvent || !duplicateEvent || !sameEventContent(targetEvent, duplicateEvent)
					|| !fingerprintMatchesEvent(fingerprints[eventId], targetEvent) || !fingerprintMatchesEvent(fingerprint, duplicateEvent)) {
					fail(409, 'event_conflict', 'Duplicate Work cards contain conflicting event ids');
				}
			}
			safeSet(fingerprints, eventId, fingerprint);
		}
		for (const event of duplicate.events) {
			const current = eventsById.get(event.id);
			if (current && !sameEventContent(current, event)) {
				fail(409, 'event_conflict', 'Duplicate Work cards contain conflicting event ids');
			}
			if (current) duplicateToTarget.set(event.id, current.id);
			else {
				const sameContent = targetContent.get(eventFingerprint(event, false)) || target.events.find((item) => sameEventContent(item, event));
				if (sameContent) {
					duplicateToTarget.set(event.id, sameContent.id);
					safeSet(eventAliases, event.id, sameContent.id);
				} else {
					eventsById.set(event.id, clone(event));
					duplicateToTarget.set(event.id, event.id);
				}
			}
		}
		for (const [aliasId, canonicalId] of Object.entries(duplicate.eventAliases || {})) {
			safeSet(eventAliases, aliasId, duplicateToTarget.get(canonicalId) || canonicalId);
		}
		target.eventFingerprints = fingerprints;
		target.eventAliases = eventAliases;
		if (Object.keys(fingerprints).length > MAX_EVENT_IDS_PER_CARD) fail(503, 'capacity', 'Event deduplication history is full for this session');
		target.events = [...eventsById.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_EVENTS);
		const targetUnreadEventIds = new Set(target.events.filter((event) => target.unreadSeqs.includes(event.seq)).map((event) => event.id));
		const unread = new Set(target.unreadSeqs);
		for (const seq of duplicate.unreadSeqs) {
			const event = duplicate.events.find((item) => item.seq === seq);
			const canonicalId = event && duplicateToTarget.get(event.id);
			if (!event || !canonicalId || originalTargetEventIds.has(canonicalId)) continue;
			if (!targetUnreadEventIds.has(canonicalId)) unread.add(seq);
		}
		target.unreadSeqs = [...unread].sort((a, b) => a - b);
		target.latestSeq = Math.max(target.latestSeq, duplicate.latestSeq);
		target.latestUserMarker = latestMarker(target.latestUserMarker, duplicate.latestUserMarker);
		target.latestReplyMarker = latestMarker(target.latestReplyMarker, duplicate.latestReplyMarker);
		target.latestUserSeq = target.latestUserMarker?.seq ?? 0;
		target.latestAttentionSeq = Math.max(target.latestAttentionSeq, duplicate.latestAttentionSeq);
		target.attentionResolvedSeq = Math.max(target.attentionResolvedSeq ?? 0, duplicate.attentionResolvedSeq ?? 0);
		target.latestReplySeq = target.latestReplyMarker?.seq ?? 0;
		target.latestRequest = target.latestUserMarker?.text ?? null;
		target.summary = target.latestReplyMarker?.text.slice(0, 1_200) ?? null;
		target.lastReplyAt = target.latestReplyMarker?.at ?? null;
		target.eventBaselineCaptured ||= duplicate.eventBaselineCaptured;
		const later = (a, b) => !a ? b ?? null : !b ? a : Date.parse(a) >= Date.parse(b) ? a : b;
		target.turnEndedAt = later(target.turnEndedAt, duplicate.turnEndedAt);
		target.lookSeenAt = later(target.lookSeenAt, duplicate.lookSeenAt);
	}

	function mergeCardInto(target, duplicate, nextCards, at) {
		target = cardById(target.cardId) || target;
		duplicate = cardById(duplicate.cardId) || duplicate;
		if (target.cardId === duplicate.cardId) return target;
		if (target.bridgeId !== duplicate.bridgeId || target.agent !== duplicate.agent) {
			fail(409, 'reconnect_conflict', 'Work cards cannot be merged across bridges or agents');
		}
		mergeCardHistory(target, duplicate);
		for (const command of Object.values(data.commands)) {
			if (command.cardId !== duplicate.cardId) continue;
			command.cardId = target.cardId;
			if (command.state === 'queued') {
				command.state = 'failed';
				command.error = 'Target identity changed while duplicate Work history was merged.';
				command.finishedAt = at;
			} else if (command.state === 'claimed') {
				command.state = 'unknown';
				command.error = 'Delivery status is unknown after duplicate Work history was merged.';
				command.finishedAt = at;
			}
		}
		for (const [sourceId, owner] of Object.entries(data.sourceOwners)) {
			if (owner.cardId === duplicate.cardId || canonicalCardId(owner.cardId) === target.cardId) {
				safeSet(data.sourceOwners, sourceId, { bridgeId: target.bridgeId, cardId: target.cardId });
			}
		}
		const aliases = Object.keys(data.mergedCards);
		for (const alias of aliases) if (canonicalCardId(alias) === duplicate.cardId) safeSet(data.mergedCards, alias, target.cardId);
		safeSet(data.mergedCards, duplicate.cardId, target.cardId);
		if (own(nextCards, duplicate.cardId)) delete nextCards[duplicate.cardId];
		delete data.cards[duplicate.cardId];
		return target;
	}

	function activityCardFor(bridgeId, event) {
		const identity = event.identity;
		if (!identity.agent) return null;
		const candidates = Object.values(data.cards).filter((card) => card.bridgeId === bridgeId
			&& card.agent === identity.agent
			&& (identity.sessionId
				? card.identity.sessionId === identity.sessionId
				: identity.terminalId && identity.paneId && card.identity.terminalId === identity.terminalId && card.identity.paneId === identity.paneId)
			&& (!identity.paneId || card.identity.paneId === identity.paneId)
			&& (!identity.terminalId || card.identity.terminalId === identity.terminalId)
			&& (!identity.workspaceId || card.workspaceId === identity.workspaceId)
			&& (!identity.tabId || card.tabId === identity.tabId));
		return candidates.length === 1 ? candidates[0] : null;
	}

	function activityContext(card) {
		return card ? {
			cardId: card.cardId, sourceId: card.sourceId, title: card.title, agent: card.agent,
			workspace: card.workspace, tab: card.tab,
		} : {};
	}

	function activityEntry({ id, at, type, card, ...fields }, dedupeKey) {
		return makeActivityEntry(data, { id, at, type, ...activityContext(card), ...fields }, dedupeKey);
	}

	// The cap is checked before anything is stored, so a refused request leaves no entry behind.
	function projectEntry(id) {
		if (own(data.projects, id)) return data.projects[id];
		if (Object.keys(data.projects).length >= MAX_PROJECTS) fail(503, 'capacity', 'Too many Work projects are stored');
		return {};
	}

	function getCard(id) {
		const cardId = string(id, 'id', MAX_ID);
		const card = cardById(cardId);
		if (!card) fail(404, 'not_found', 'Work session not found');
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

	function requestCommand({ requestId, kind, mode, purpose, card, message }) {
		const id = string(requestId, 'requestId', MAX_ID);
		const existing = own(data.commands, id) ? data.commands[id] : null;
		const expected = {
			cardId: card.cardId, kind, ...(mode ? { mode } : {}), purpose: purpose ?? null, message: message ?? null,
			...(kind === 'open' ? { workspaceId: card.workspaceId, workspace: card.workspace, tab: card.tab, title: card.title, agent: card.agent } : {}),
			identity: clone(card.identity), serverSession: card.serverSession, bridgeId: card.bridgeId,
		};
		if (existing) {
			if (existing.fingerprint !== JSON.stringify(expected)) fail(409, 'request_conflict', 'requestId was already used for a different command');
			return existing;
		}
		const command = addCommand({ ...expected, requestId: id, fingerprint: JSON.stringify(expected), state: 'queued', createdAt: clock() });
		if (purpose === 'check') card.lastCheckRequestedAt = command.createdAt;
		return command;
	}

	function sameResumeIdentity(command, card) {
		return command.kind === 'open' && command.mode === 'resume'
			&& command.bridgeId === card.bridgeId && command.identity?.sessionId
			&& command.identity.sessionId === card.identity.sessionId
			&& command.identity.agent === card.agent && command.identity.agent === card.identity.agent;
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
				const activeNativeKeys = new Set(inputSessions
					.filter((session) => session.identity.sessionId && session.connected && session.state !== 'offline')
					.map((session) => `${session.agent}\0${session.identity.sessionId}`));
				const orderedSessions = [...inputSessions].sort((left, right) => {
					const leftActive = Boolean(left.identity.sessionId && left.connected && left.state !== 'offline');
					const rightActive = Boolean(right.identity.sessionId && right.connected && right.state !== 'offline');
					return Number(rightActive) - Number(leftActive);
				});
				const activeReconnectSources = new Set(inputSessions
					.filter((session) => session.identity.sessionId && session.connected && session.state !== 'offline' && session.reconnectFromSourceId)
					.map((session) => session.reconnectFromSourceId));
				for (const session of orderedSessions) {
					const owner = own(data.sourceOwners, session.sourceId) ? data.sourceOwners[session.sourceId] : null;
					if (owner && owner.bridgeId !== bridgeId) fail(409, 'source_owned', 'sourceId is already owned by another bridge');
					let card = owner ? cardById(owner.cardId) : null;
					const nativeKey = session.identity.sessionId ? `${session.agent}\0${session.identity.sessionId}` : null;
					if (nativeKey && activeNativeKeys.has(nativeKey) && (!session.connected || session.state === 'offline')) {
						const matches = [...Object.values(data.cards), ...Object.values(nextCards)].filter((candidate) =>
							candidate.bridgeId === bridgeId && candidate.agent === session.agent && candidate.identity.sessionId === session.identity.sessionId);
						if (matches.length > 1) fail(409, 'native_identity_ambiguous', 'Multiple Work histories match this native session');
						if (matches.length === 1) {
						const activeCard = cardById(matches[0].cardId) || matches[0];
						if (card && canonicalCardId(card.cardId) !== canonicalCardId(activeCard.cardId)) {
							fail(409, 'reconnect_conflict', 'Offline history does not resolve to the active native session card');
						}
						safeSet(data.sourceOwners, session.sourceId, { bridgeId, cardId: activeCard.cardId });
						seenCards.add(activeCard.cardId);
						continue;
					}
					}
					if (!session.identity.sessionId && card && (activeReconnectSources.has(session.sourceId)
						|| (card.identity.sessionId && activeNativeKeys.has(`${card.agent}\0${card.identity.sessionId}`)))) {
						seenCards.add(card.cardId);
						continue;
					}
					let promoted = false;
					if (session.reconnectFromSourceId) {
						if (!session.identity.sessionId) fail(409, 'reconnect_conflict', 'Reconnect links require a native session id');
						const link = own(data.sourceOwners, session.reconnectFromSourceId) ? data.sourceOwners[session.reconnectFromSourceId] : null;
						if (!link) fail(409, 'reconnect_not_found', 'Reconnect source does not exist in Work history');
						if (link.bridgeId !== bridgeId) fail(409, 'source_owned', 'Reconnect source belongs to another bridge');
						const linked = cardById(link.cardId);
						if (!linked || linked.bridgeId !== bridgeId || linked.agent !== session.agent
							|| (linked.identity.sessionId && linked.identity.sessionId !== session.identity.sessionId)) {
							fail(409, 'reconnect_conflict', 'Reconnect source does not match this bridge, agent, and native session');
						}
						if (card && card.cardId !== linked.cardId) {
							if (card.bridgeId !== bridgeId || card.agent !== session.agent || card.identity.sessionId !== session.identity.sessionId) {
								fail(409, 'reconnect_conflict', 'The current source already belongs to a different native session');
							}
							card = mergeCardInto(linked, card, nextCards, at);
							promoted = true;
						} else card = linked;
						for (const candidate of Object.values(data.cards)) {
							if (candidate.cardId !== card.cardId && candidate.bridgeId === bridgeId && candidate.agent === session.agent
								&& candidate.identity.sessionId === session.identity.sessionId) {
								card = mergeCardInto(card, candidate, nextCards, at);
								promoted = true;
							}
						}
					} else if (session.identity.sessionId) {
						const allCards = [...Object.values(data.cards), ...Object.values(nextCards)];
						const exact = allCards.filter((candidate) => candidate.bridgeId === bridgeId
							&& candidate.agent === session.agent && candidate.identity.sessionId === session.identity.sessionId);
						if (card && !exact.some((candidate) => candidate.cardId === card.cardId) && exact.length) {
							fail(409, 'native_identity_ambiguous', 'A reconnect source is required to join this native session to existing Work history');
						}
						if (!card && exact.length > 1) fail(409, 'native_identity_ambiguous', 'Multiple Work histories match this native session; a reconnect source is required');
						if (!card && exact.length === 1) { card = exact[0]; promoted = true; }
						if (!card) {
							const candidates = Object.values(data.cards).filter((candidate) => candidate.bridgeId === bridgeId
								&& candidate.agent === session.agent && !candidate.identity.sessionId && sameFallbackProcess(candidate.identity, session.identity));
							if (candidates.length === 1) { card = candidates[0]; promoted = true; }
							else if (candidates.length > 1) fail(409, 'native_identity_ambiguous', 'Multiple fallback Work histories match this native session');
						}
					}
					if (card && (card.bridgeId !== bridgeId || card.agent !== session.agent)) fail(409, 'source_owned', 'sourceId is already owned by another bridge or agent');
					if (card?.identity.sessionId && session.identity.sessionId && card.identity.sessionId !== session.identity.sessionId) fail(409, 'source_identity_conflict', 'sourceId is already owned by another native session');
					if (!card && owner) fail(409, 'source_owned', 'sourceId history is unavailable');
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
							resumeEnabled: session.resumeEnabled, resumeDisabledReason: session.resumeDisabledReason ?? null,
							createdAt: at, updatedAt: at, latestSeq: 0, latestUserSeq: 0, latestAttentionSeq: 0, attentionResolvedSeq: 0, latestReplySeq: 0,
							latestRequest: null, summary: null, lastReplyAt: null, latestUserMarker: null, latestReplyMarker: null,
							eventBaselineCaptured: session.transcriptAvailable,
							readThrough: 0, unreadSeqs: [], events: [], eventFingerprints: {}, eventAliases: {},
							turnEndedAt: null, lookSeenAt: null, autoArchivedAt: null, archiveHoldUntil: null,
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
					const isBaseline = isNew || (!card.eventBaselineCaptured && card.latestSeq === 0 && session.transcriptAvailable);
					const previous = isNew ? null : {
						state: card.state, title: card.title, workspace: card.workspace, tab: card.tab,
					};
					Object.assign(card, {
						identity: clone(incomingIdentity), machine, serverSession,
						workspaceId: session.workspaceId ?? null, workspace: session.workspace,
						tabId: session.tabId ?? null, tab: session.tab, title: session.title, agent: session.agent,
						state: session.state, connected: session.connected, transcriptAvailable: session.transcriptAvailable, historyWindow: session.historyWindow ?? null,
						askEnabled: session.askEnabled, askDisabledReason: session.askDisabledReason ?? null,
						resumeEnabled: session.resumeEnabled, resumeDisabledReason: session.resumeDisabledReason ?? null, updatedAt: at,
					});
					if (promoted || session.reconnectFromSourceId) card.sourceId = session.sourceId;
					safeSet(data.sourceOwners, session.sourceId, { bridgeId, cardId: card.cardId });
					seenCards.add(card.cardId);
					if (previous?.state === 'working' && ['idle', 'blocked'].includes(session.state)) card.turnEndedAt = at;
					if (!previous) {
						activityEntry({ id: `session:${card.cardId}:${serverSession}`, at, type: 'session', card, toState: session.state }, `session:${card.cardId}:${serverSession}`);
					} else if (previous.state !== session.state) {
						activityEntry({ id: `state:${card.cardId}:${at}:${session.state}`, at, type: 'state', card, fromState: previous.state, toState: session.state }, `state:${card.cardId}:${at}:${session.state}`);
					}
					const changes = [];
					for (const key of ['title', 'workspace', 'tab']) if (previous && previous[key] !== session[key]) changes.push(key);
					if (changes.length) activityEntry({ id: `rename:${card.cardId}:${at}`, at, type: 'rename', card, changes }, `rename:${card.cardId}:${at}`);
					for (const command of Object.values(data.commands)) {
						if (command.cardId === card.cardId && command.kind === 'open' && command.mode === 'resume'
							&& ['unknown', 'sent'].includes(command.state) && command.outcome !== 'focused'
							&& session.connected && command.identity?.sessionId === session.identity.sessionId
							&& command.identity?.agent === session.agent) command.resumeObservedAt ||= at;
						if (command.cardId !== card.cardId || !['queued', 'claimed'].includes(command.state)) continue;
						const safeResumeIdentity = sameResumeIdentity(command, card)
							&& (command.state === 'claimed' || !session.connected && session.state === 'offline' && session.resumeEnabled);
						const unsafeAsk = command.kind === 'ask' && !session.askEnabled;
						const unsafeResume = command.kind === 'open' && command.mode === 'resume' && !safeResumeIdentity;
						const unavailableFocus = command.kind === 'open' && command.mode !== 'resume' && (!session.connected || session.state === 'offline');
						const invalid = (identityChanged && !safeResumeIdentity) || serverSessionChanged
							|| unavailableFocus || unsafeAsk || unsafeResume;
						if (!invalid) continue;
						command.state = command.state === 'claimed' ? 'unknown' : 'failed';
						command.error = command.state === 'unknown'
							? 'Delivery status is unknown because the target identity changed or went offline.'
							: serverSessionChanged || identityChanged && !safeResumeIdentity
								? 'Target identity changed before delivery.'
								: unsafeAsk ? 'Asking is disabled for this session.'
									: unsafeResume ? 'The exact saved session is no longer available for resume.'
										: 'Target session is offline.';
						command.finishedAt = at;
					}
					const known = new Set(Object.keys(card.eventFingerprints));
					const verifiedReconnect = Boolean(session.reconnectFromSourceId || promoted);
					const baselineTail = new Set(session.events.filter((event) => ['user', 'reply', 'attention'].includes(event.kind)).slice(-8).map((event) => event.id));
					for (const event of session.events) {
						const fingerprint = eventFingerprint(event);
						if (known.has(event.id)) {
							const stored = card.events.find((item) => item.id === event.id);
							const storedFingerprintValid = stored && sameEventContent(stored, event)
								&& (fingerprintMatchesEvent(card.eventFingerprints[event.id], stored) || fingerprintMatchesEvent(card.eventFingerprints[event.id], event));
							if (storedFingerprintValid) {
								stored.needsYou = event.needsYou;
								safeSet(card.eventFingerprints, event.id, eventFingerprint(stored));
								applyTimelineMarker(card, stored);
							}
							else if (stored || card.eventFingerprints[event.id] !== fingerprint) fail(409, 'event_conflict', 'An event id was reused for different content');
							continue;
						}
						if (verifiedReconnect) {
							const equivalent = card.events.find((stored) => eventFingerprint(stored, false) === eventFingerprint(event, false));
							if (equivalent) {
								if (known.size >= MAX_EVENT_IDS_PER_CARD) fail(503, 'capacity', 'Event deduplication history is full for this session');
								equivalent.needsYou = event.needsYou;
								applyTimelineMarker(card, equivalent);
								safeSet(card.eventFingerprints, equivalent.id, eventFingerprint(equivalent));
								known.add(event.id);
								safeSet(card.eventFingerprints, event.id, fingerprint);
								safeSet(card.eventAliases, event.id, equivalent.id);
								continue;
							}
						}
						if (known.size >= MAX_EVENT_IDS_PER_CARD) fail(503, 'capacity', 'Event deduplication history is full for this session');
						known.add(event.id);
						const stored = { ...event, seq: data.nextSeq++ };
						safeSet(card.eventFingerprints, event.id, fingerprint);
						card.events.push(stored);
						card.latestSeq = stored.seq;
						if (event.kind === 'user') card.latestUserSeq = stored.seq;
						if (event.needsYou || event.kind === 'attention') card.latestAttentionSeq = stored.seq;
						else if (event.kind === 'reply' && stored.seq > card.latestAttentionSeq) card.attentionResolvedSeq = stored.seq;
						applyTimelineMarker(card, stored);
						if (!isBaseline && ['reply', 'attention'].includes(event.kind)) card.unreadSeqs.push(stored.seq);
						if (!isBaseline && ['reply', 'attention'].includes(event.kind) && session.connected && ['idle', 'blocked'].includes(session.state)
							&& Date.parse(at) - Date.parse(event.at) < LOOK_RECENT_MS && (!card.lookSeenAt || Date.parse(event.at) > Date.parse(card.lookSeenAt))) card.turnEndedAt = at;
						additions.push({ cardId: card.cardId, event: publicEvent(stored) });
						if (!isBaseline || baselineTail.has(event.id)) {
							activityEntry({ id: event.id, at: event.at, type: 'transcript', card, kind: event.kind, needsYou: event.needsYou, text: event.text.slice(0, MAX_ACTIVITY_TEXT), links: clone(event.links) }, `work:${bridgeId}:${serverSession}:${card.cardId}:${event.id}`);
						}
					}
					if (card.events.length > MAX_RETAINED_EVENTS) card.events.splice(0, card.events.length - MAX_RETAINED_EVENTS);
					if (isBaseline) { card.readThrough = card.latestSeq; card.unreadSeqs = []; }
					if (session.transcriptAvailable) card.eventBaselineCaptured = true;
				}
				const priorConnection = own(data.connections, bridgeId) ? data.connections[bridgeId] : {};
				const knownServerSessions = [...new Set([
					...(Array.isArray(priorConnection.knownServerSessions) ? priorConnection.knownServerSessions : []), priorConnection.serverSession, serverSession,
				].filter(Boolean))].slice(-MAX_BRIDGE_SESSIONS);
				safeSet(data.connections, bridgeId, { ...priorConnection, bridgeId, machine, serverSession, knownServerSessions, lastSeenAt: at });
				if (Object.keys(data.connections).length > MAX_CONNECTIONS) fail(503, 'capacity', 'Work bridge capacity is full');
				Object.assign(data.cards, nextCards);
				for (const card of Object.values(nextCards)) safeSet(data.sourceOwners, card.sourceId, { bridgeId, cardId: card.cardId });
				for (const card of Object.values(data.cards)) {
					if (card.bridgeId === bridgeId && !seenCards.has(card.cardId)) {
						if (card.connected && card.state !== 'offline') activityEntry({
							id: `state:${card.cardId}:${at}:offline`, at, type: 'state', card,
							fromState: card.state, toState: 'offline',
						}, `state:${card.cardId}:${at}:offline`);
						card.connected = false;
						card.state = 'offline';
						card.resumeEnabled = false;
						card.resumeDisabledReason = 'This session is no longer available from the current Herdr inventory.';
						card.updatedAt = at;
						for (const command of Object.values(data.commands)) {
							if (command.cardId === card.cardId && ['queued', 'claimed'].includes(command.state)) {
								command.state = command.state === 'claimed' ? 'unknown' : 'failed'; command.error = command.state === 'unknown' ? 'Delivery status is unknown because the target left the bridge inventory.' : 'Target session is no longer in the bridge inventory.'; command.finishedAt = at;
							}
						}
					}
				}
				persist();
				return { sessions: inputSessions.map((session) => sessionView(data, cardById(data.sourceOwners[session.sourceId].cardId), at)), eventsAdded: additions };
			} catch (error) {
				data = before;
				throw error;
			}
		},

		recordBridgeEvents(input) {
			const raw = object(input, 'bridge activity batch');
			if (Object.keys(raw).some((key) => !['bridgeId', 'machine', 'serverSession', 'cursor', 'events'].includes(key))) fail(400, 'invalid_input', 'bridge activity batch contains unsupported fields');
			const bridgeId = normalizeBridgeId(raw.bridgeId);
			const machine = string(raw.machine, 'machine', 200);
			const serverSession = string(raw.serverSession, 'serverSession', 200);
			if (!Number.isSafeInteger(raw.cursor) || raw.cursor < 0) fail(400, 'invalid_input', 'cursor must be a non-negative integer');
			const events = boundedArray(raw.events, 'events', 100).map(normalizeBridgeActivityEvent);
			const connection = own(data.connections, bridgeId) ? data.connections[bridgeId] : null;
			if (!connection || connection.machine !== machine || !(connection.serverSession === serverSession || connection.knownServerSessions?.includes(serverSession))) {
				fail(409, 'unknown_bridge_session', 'Activity belongs to a Herdr session not previously seen by this bridge');
			}
			if (raw.cursor < (connection.eventCursor || 0)) fail(409, 'stale_activity_cursor', 'Activity cursor moved backwards');
			const before = clone(data);
			try {
				let added = 0;
				for (const event of events) {
					const card = activityCardFor(bridgeId, event);
					const identity = Object.keys(event.identity).length ? { identity: event.identity } : {};
					const item = activityEntry({
						id: event.id, at: event.at, type: event.type, card,
						...identity, data: event.data,
					}, `bridge:${bridgeId}:${serverSession}:${event.id}`);
					if (item) added++;
				}
				connection.eventCursor = raw.cursor;
				persist();
				return { acceptedCursor: raw.cursor, added, activityCursor: data.activityCursor };
			} catch (error) {
				data = before;
				throw error;
			}
		},

		activity({ since, through, limit } = {}) {
			const pageLimit = limit ?? 100;
			if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_ACTIVITY_PAGE) fail(400, 'invalid_input', `limit must be between 1 and ${MAX_ACTIVITY_PAGE}`);
			return activityRange(data, { since, through, limit: pageLimit });
		},

		catchup({ since, through } = {}) {
			if (through === undefined) fail(400, 'invalid_input', 'through is required for a pinned catch-up range');
			const range = activityRange(data, { since, through, limit: MAX_ACTIVITY_RANGE });
			const evidenceKey = activityEvidenceKey(range);
			const totalSessions = new Set(range.items.flatMap((item) => item.cardId ? [item.cardId] : [])).size;
			const aiEligibleCount = range.items.filter((item) => item.type === 'transcript' || item.type === 'state').length;
			return { ...range, totalItems: range.items.length, totalSessions, aiEligibleCount, items: range.items.slice(-100), itemsTruncated: range.items.length > 100, facts: activityFacts(range), evidenceKey };
		},

		getCatchupSummary(evidenceKey) {
			const key = string(evidenceKey, 'evidenceKey', 100);
			return own(data.activitySummaries, key) ? data.activitySummaries[key].summary : null;
		},

		cacheCatchupSummary({ since, through, evidenceKey, summary }) {
			const key = string(evidenceKey, 'evidenceKey', 100);
			const clean = string(summary, 'summary', 1_600);
			const current = activityRange(data, { since, through, limit: MAX_ACTIVITY_RANGE });
			if (activityEvidenceKey(current) !== key) return false;
			safeSet(data.activitySummaries, key, { since, through, evidenceKey: key, summary: clean, createdAt: clock() });
			const keys = Object.keys(data.activitySummaries);
			if (keys.length > MAX_ACTIVITY_SUMMARIES) {
				keys.sort((a, b) => Date.parse(data.activitySummaries[a].createdAt) - Date.parse(data.activitySummaries[b].createdAt));
				for (const expired of keys.slice(0, keys.length - MAX_ACTIVITY_SUMMARIES)) delete data.activitySummaries[expired];
			}
			persist();
			return true;
		},

		overview() {
			const at = clock();
			const connections = Object.values(data.connections)
				.filter((connection) => online(connection, at))
				.map((connection) => ({ bridgeId: connection.bridgeId, machine: connection.machine, lastSeenAt: connection.lastSeenAt }));
			return { enabled: true, bridgeOnline: connections.length > 0, connections, sessions: Object.values(data.cards).filter((card) => !own(data.mergedCards, card.cardId)).map((card) => sessionView(data, card, at)) };
		},

		mergedCards() {
			return Object.keys(data.mergedCards).map((mergedCardId) => ({ mergedCardId, canonicalCardId: canonicalCardId(mergedCardId) }));
		},

		bridgeHistoryTargets(bridgeId) {
			const id = normalizeBridgeId(bridgeId);
			return Object.values(data.cards).filter((card) => !own(data.mergedCards, card.cardId))
				.filter((card) => card.bridgeId === id && !card.transcriptAvailable)
				.map((card) => ({
					sourceId: card.sourceId, identity: clone(card.identity),
					workspaceId: card.workspaceId, workspace: card.workspace,
					tabId: card.tabId, tab: card.tab, title: card.title, agent: card.agent,
				}));
		},

		bridgeResumeTargets(bridgeId) {
			const id = normalizeBridgeId(bridgeId);
			return Object.values(data.cards).filter((card) => !own(data.mergedCards, card.cardId))
				.filter((card) => card.bridgeId === id && card.identity.sessionId)
				.map((card) => ({
					sourceId: card.sourceId, identity: clone(card.identity), agent: card.agent,
					workspaceId: card.workspaceId, workspace: card.workspace,
					tabId: card.tabId, tab: card.tab, title: card.title,
					historyWindow: card.historyWindow,
					transcriptAvailable: card.transcriptAvailable,
				}));
		},

		conversation(cardId) {
			const card = getCard(cardId);
			return {
				session: sessionView(data, card, clock()),
				events: card.events.map(publicEvent),
				commands: Object.values(data.commands).filter((command) => command.cardId === card.cardId).map((command) => ({ requestId: command.requestId, kind: command.kind, ...(command.mode ? { mode: command.mode } : {}), ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, status: command.state, ...(command.outcome ? { outcome: command.outcome } : {}), createdAt: command.createdAt, ...(command.error ? { error: command.error } : {}) })),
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

		// Mark seen: clears the look state and the unread replies of each session.
		looked({ ids }) {
			const list = boundedArray(ids, 'ids', 200).map((id) => getCard(id));
			const at = clock();
			for (const card of list) {
				card.lookSeenAt = at;
				card.readThrough = Math.max(card.readThrough, card.latestSeq);
				card.unreadSeqs = [];
			}
			persist();
			return { sessions: list.map((card) => sessionView(data, card, at)) };
		},

		projectData() { return { projects: clone(data.projects), projectOf: clone(data.projectOf) }; },

		// Rename a row; an empty name returns it to the automatic one.
		setProject({ key, name }) {
			const id = projectKey(key);
			const clean = name == null ? '' : string(name, 'name', 80, { empty: true });
			const project = projectEntry(id);
			if (clean) project.name = clean; else delete project.name;
			safeSet(data.projects, id, project);
			persist();
			return { key: id, name: project.name ?? null };
		},

		// Move sessions to another row; the choice sticks until it is changed.
		assign({ cardIds, key }) {
			const list = boundedArray(cardIds, 'cardIds', 200).map((id) => getCard(id));
			const target = key === 'own' ? null : projectKey(key);
			for (const card of list) safeSet(data.projectOf, card.cardId, target || `card:${card.cardId}`);
			persist();
			return { assigned: list.length };
		},

		setProjectSummary({ key, what, next, summaryFor }) {
			const id = projectKey(key);
			const project = projectEntry(id);
			Object.assign(project, { what: string(what, 'what', 240), next: string(next, 'next', 240), summaryFor: string(summaryFor, 'summaryFor', 20_000), summaryAt: clock() });
			safeSet(data.projects, id, project);
			persist();
		},

		// Sessions quiet for `days` with nothing waiting; the caller checks the board card before archiving.
		archiveCandidates({ days = 7 } = {}) {
			const at = clock();
			const cutoff = Date.parse(at) - days * 86_400_000;
			return Object.values(data.cards).filter((card) => !own(data.mergedCards, card.cardId)
				&& card.state !== 'working' && card.state !== 'blocked' && !needsLook(card)
				&& !(card.archiveHoldUntil && Date.parse(card.archiveHoldUntil) > Date.parse(at))
				&& Date.parse(lastActivityAt(card)) < cutoff).map((card) => ({ cardId: card.cardId, autoArchivedAt: card.autoArchivedAt }));
		},

		setAutoArchive(changes) {
			const at = clock();
			let changed = false;
			for (const { cardId, archived, holdDays } of changes) {
				const card = cardById(cardId);
				if (!card) continue;
				card.autoArchivedAt = archived ? at : null;
				card.archiveHoldUntil = holdDays ? new Date(Date.parse(at) + holdDays * 86_400_000).toISOString() : card.archiveHoldUntil;
				changed = true;
			}
			if (changed) persist();
		},

		ask({ id, requestId, message }) {
			const card = liveSession(getCard(id));
			if (!card.askEnabled) fail(409, 'unsafe_target', card.askDisabledReason || 'Asking is disabled for this session');
			const clean = string(message, 'message', 10_000);
			const command = requestCommand({ requestId, kind: 'ask', card, message: clean });
			persist();
			return { requestId: command.requestId, status: command.state };
		},

		open({ id, requestId, mode }) {
			const card = getCard(id);
			const commandId = string(requestId, 'requestId', MAX_ID);
			const existing = own(data.commands, commandId) ? data.commands[commandId] : null;
			if (existing) {
				const replay = requestCommand({ requestId: commandId, kind: 'open', mode: existing.mode, card });
				return { requestId: replay.requestId, status: replay.state, ...(replay.mode ? { mode: replay.mode } : {}) };
			}
			const connection = own(data.connections, card.bridgeId) ? data.connections[card.bridgeId] : null;
			if (!online(connection, clock())) fail(409, 'offline', 'Herdr bridge is offline');
			const selectedMode = mode === undefined
				? sessionView(data, card, clock()).openMode
				: enumValue(mode, ['focus', 'resume'], 'mode');
			if (selectedMode === 'focus') {
				liveSession(card);
				if (!card.identity.paneId || !card.identity.terminalId) fail(409, 'unsafe_target', 'This session does not have a safe pane identity');
				const pending = Object.values(data.commands).find(command => command.cardId === card.cardId
					&& command.kind === 'open' && command.mode === 'focus' && ['queued', 'claimed'].includes(command.state)
					&& command.serverSession === card.serverSession && identityKey(command.identity) === identityKey(card.identity));
				if (pending) return { requestId: pending.requestId, status: pending.state, mode: 'focus' };
			} else if (selectedMode === 'resume') {
				if (card.connected && card.state !== 'offline') fail(409, 'unsafe_target', 'This session is already open in Herdr');
				if (card.serverSession !== connection.serverSession || !card.resumeEnabled || !card.identity.sessionId) {
					fail(409, 'unsafe_target', card.resumeDisabledReason || 'This session cannot be safely resumed by the current Herdr bridge');
				}
				const otherAttempt = Object.values(data.commands).find((command) => command.requestId !== commandId
					&& command.cardId === card.cardId && command.kind === 'open' && command.mode === 'resume'
					&& (['queued', 'claimed'].includes(command.state)
						|| command.state === 'unknown' && !command.resumeObservedAt
						|| command.state === 'sent' && ['focused', 'resumed'].includes(command.outcome) && !command.resumeObservedAt));
				if (otherAttempt) fail(409, 'resume_pending', otherAttempt.error || (otherAttempt.state === 'unknown'
					? 'Herdr did not confirm whether this session opened. Check Herdr before retrying.'
					: 'A resume request is already queued or running.'));
			} else fail(409, 'unsafe_target', 'This session has no safe Herdr open action');
			const command = requestCommand({ requestId: commandId, kind: 'open', mode: selectedMode, card });
			persist();
			return { requestId: command.requestId, status: command.state, mode: selectedMode };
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
				const connection = own(data.connections, id) ? data.connections[id] : null;
				const identityMatches = card && (identityKey(card.identity) === identityKey(command.identity) || sameResumeIdentity(command, card));
				const currentIdentity = card && card.serverSession === command.serverSession && identityMatches;
				const safeResume = command.kind === 'open' && command.mode === 'resume' && card?.resumeEnabled
					&& !card.connected && card.state === 'offline' && card.identity.sessionId;
				const safeFocus = command.kind === 'open' && command.mode !== 'resume' && card?.connected && card.state !== 'offline';
				const safeAsk = command.kind === 'ask' && card?.connected && card.state !== 'offline' && card.askEnabled;
				const safe = card && currentIdentity && connection?.serverSession === command.serverSession && online(connection, at)
					&& (safeResume || safeFocus || safeAsk);
				if (!safe) {
					command.state = 'failed'; command.error = 'Target is offline, unsafe, or has changed identity.'; command.finishedAt = at;
					changed = true;
					continue;
				}
				commands.push({ requestId: command.requestId, cardId: command.cardId, sourceId: card.sourceId, kind: command.kind, ...(command.mode ? { mode: command.mode } : {}), ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, identity: clone(command.identity), ...(command.kind === 'open' ? { workspaceId: command.workspaceId, workspace: command.workspace, tab: command.tab, title: command.title, agent: command.agent } : {}), status: command.state, createdAt: command.createdAt });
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
			const identityMatches = card && (identityKey(card.identity) === identityKey(command.identity) || sameResumeIdentity(command, card));
			const sameCurrentTarget = card && card.serverSession === command.serverSession && connection?.serverSession === command.serverSession && online(connection, clock()) && identityMatches;
			const targetIsCurrent = sameCurrentTarget && (command.kind === 'ask'
				? card.connected && card.state !== 'offline' && card.askEnabled
				: command.mode === 'resume'
					? command.state === 'claimed' && command.claimedBy === bridge
						? Boolean(card.identity.sessionId)
						: card.resumeEnabled && !card.connected && card.state === 'offline' && Boolean(card.identity.sessionId)
					: card.connected && card.state !== 'offline');
			if (command.state === 'claimed' && command.claimedBy === bridge && targetIsCurrent) {
				command.claimedAt = clock();
				persist();
				return { command: { requestId: command.requestId, cardId: command.cardId, sourceId: card.sourceId, kind: command.kind, ...(command.mode ? { mode: command.mode } : {}), ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, identity: clone(command.identity), ...(command.kind === 'open' ? { workspaceId: command.workspaceId, workspace: command.workspace, tab: command.tab, title: command.title, agent: command.agent } : {}), status: command.state }, session: sessionView(data, card, clock()) };
			}
			if (command.state !== 'queued') fail(409, 'not_queued', 'Command is no longer queued');
			if (!targetIsCurrent) {
				command.state = 'failed'; command.error = 'Target is offline or has changed identity.'; command.finishedAt = clock(); persist();
				fail(409, 'target_changed', command.error);
			}
			command.state = 'claimed'; command.claimedAt = clock(); command.claimedBy = bridge;
			persist();
			return { command: { requestId: command.requestId, cardId: command.cardId, sourceId: card.sourceId, kind: command.kind, ...(command.mode ? { mode: command.mode } : {}), ...(command.purpose ? { purpose: command.purpose } : {}), message: command.message, identity: clone(command.identity), ...(command.kind === 'open' ? { workspaceId: command.workspaceId, workspace: command.workspace, tab: command.tab, title: command.title, agent: command.agent } : {}), status: command.state }, session: sessionView(data, card, clock()) };
		},

		result({ requestId, bridgeId, status, error, outcome }) {
			const id = string(requestId, 'requestId', MAX_ID);
			const bridge = normalizeBridgeId(bridgeId);
			const finalStatus = enumValue(status, ['sent', 'failed', 'unknown'], 'status');
			const cleanError = optionalString(error, 'error', 2_000);
			const cleanOutcome = outcome === undefined ? undefined : enumValue(outcome, ['focused', 'resumed'], 'outcome');
			const command = own(data.commands, id) ? data.commands[id] : null;
			if (!command) fail(404, 'not_found', 'Work command not found');
			if (command.bridgeId !== bridge) fail(403, 'wrong_bridge', 'Command belongs to another bridge');
			if (cleanOutcome !== undefined && (finalStatus !== 'sent' || command.kind !== 'open'
				|| (command.mode !== 'resume' && cleanOutcome !== 'focused'))) fail(400, 'invalid_input', 'Command outcome does not match the open action');
			if (command.state === finalStatus && (command.error ?? undefined) === cleanError && (command.outcome ?? undefined) === cleanOutcome) return { requestId: id, status: command.state, ...(command.outcome ? { outcome: command.outcome } : {}) };
			if (command.state !== 'claimed' || command.claimedBy !== bridge) fail(409, 'not_claimed', 'Command was not claimed by this bridge');
			command.state = finalStatus;
			if (cleanError !== undefined) command.error = cleanError;
			if (cleanOutcome !== undefined) {
				command.outcome = cleanOutcome;
				if (command.mode === 'resume' && cleanOutcome === 'focused') command.resumeObservedAt = clock();
			}
			command.finishedAt = clock();
			persist();
			return { requestId: id, status: command.state, ...(command.outcome ? { outcome: command.outcome } : {}) };
		},
	};
}
