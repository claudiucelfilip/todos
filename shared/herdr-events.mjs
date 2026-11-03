import { randomUUID } from 'node:crypto';
import net from 'node:net';

export const HERDR_EVENT_SUBSCRIPTIONS = Object.freeze([
	'workspace.created', 'workspace.updated', 'workspace.metadata_updated', 'workspace.renamed', 'workspace.moved', 'workspace.reordered', 'workspace.closed',
	'tab.created', 'tab.renamed', 'tab.moved', 'tab.closed',
	'pane.created', 'pane.updated', 'pane.closed', 'pane.moved', 'pane.exited', 'pane.agent_detected', 'layout.updated',
]);

const JOURNAL_TYPES = new Set([
	'workspace_created', 'workspace_updated', 'workspace_metadata_updated', 'workspace_renamed', 'workspace_moved', 'workspace_reordered', 'workspace_closed',
	'tab_created', 'tab_renamed', 'tab_moved', 'tab_closed',
	'pane_created', 'pane_updated', 'pane_closed', 'pane_moved', 'pane_exited', 'pane_agent_detected', 'layout_updated',
	'pane_agent_status_changed',
]);

const MAX_TEXT = 200;
const MAX_EVENTS = 10_000;
const MAX_BYTES = 5 * 1024 * 1024;

function droppedRange(dropped) {
	let fromCursor = Infinity;
	let toCursor = 0;
	let count = 0;
	const sessions = new Set();
	for (const event of dropped) {
		if (event.serverSession) sessions.add(event.serverSession);
		if (event.type === 'event_journal_gap') {
			fromCursor = Math.min(fromCursor, event.data.fromCursor);
			toCursor = Math.max(toCursor, event.data.toCursor);
			count += event.data.count;
		} else {
			fromCursor = Math.min(fromCursor, event.cursor);
			toCursor = Math.max(toCursor, event.cursor);
			count++;
		}
	}
	return { fromCursor, toCursor, count, ...(sessions.size === 1 ? { serverSession: [...sessions][0] } : {}) };
}

function boundedJournal(events, nextCursor, maxEvents = MAX_EVENTS, maxBytes = MAX_BYTES, at = new Date().toISOString()) {
	const retained = [...events].sort((a, b) => a.cursor - b.cursor);
	const dropped = [];
	const maxCount = Math.max(1, maxEvents);
	while (true) {
		const gap = dropped.length ? droppedRange(dropped) : null;
		const marker = gap ? {
			id: `gap:${gap.fromCursor}:${gap.toCursor}:${gap.count}`.slice(0, 200),
			at,
			type: 'event_journal_gap',
			data: { fromCursor: gap.fromCursor, toCursor: gap.toCursor, count: gap.count },
			...(gap.serverSession ? { serverSession: gap.serverSession } : {}),
			cursor: nextCursor + 1,
		} : null;
		const candidate = marker ? [...retained, marker] : retained;
		const byteCount = candidate.reduce((total, event) => total + Buffer.byteLength(JSON.stringify(event), 'utf8'), 0);
		if (candidate.length <= maxCount && byteCount <= maxBytes) {
			return {
				nextCursor: marker?.cursor ?? nextCursor,
				acknowledgedCursor: 0,
				oldestCursor: candidate[0]?.cursor || 0,
				events: candidate,
			};
		}
		if (!retained.length) {
			if (marker && Buffer.byteLength(JSON.stringify(marker), 'utf8') <= maxBytes) return { nextCursor: marker.cursor, acknowledgedCursor: 0, oldestCursor: marker.cursor, events: [marker] };
			throw new Error('Event journal capacity is too small to retain its capture-gap marker');
		}
		dropped.push(retained.shift());
	}
}

function short(value) {
	return typeof value === 'string' && value.length ? value.slice(0, MAX_TEXT) : undefined;
}

function eventData(raw, verifiedPane) {
	const data = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
	const type = data?.type || raw?.event;
	if (!JOURNAL_TYPES.has(type)) return null;
	const pane = data.pane;
	const tab = data.tab;
	const workspace = data.workspace;
	const paneId = short(pane?.pane_id ?? data.pane_id ?? verifiedPane?.paneId);
	const identity = {
		workspaceId: short(pane?.workspace_id ?? tab?.workspace_id ?? workspace?.workspace_id ?? data.workspace_id ?? verifiedPane?.workspaceId),
		tabId: short(pane?.tab_id ?? tab?.tab_id ?? data.tab_id ?? verifiedPane?.tabId),
		paneId,
		terminalId: short(pane?.terminal_id ?? verifiedPane?.terminalId),
		agent: short(pane?.agent ?? data.agent ?? verifiedPane?.agent),
		sessionId: short(verifiedPane?.sessionId),
	};
	for (const key of Object.keys(identity)) if (!identity[key]) delete identity[key];
	const activity = {};
	const label = ['workspace_created', 'workspace_renamed', 'workspace_closed'].includes(type)
		? workspace?.label ?? data.label
		: ['tab_created', 'tab_renamed', 'tab_closed'].includes(type)
			? tab?.label ?? data.label
			: type === 'pane_updated' ? pane?.label : undefined;
	const fields = {
		label,
		agentStatus: type === 'pane_agent_status_changed' ? data.agent_status : undefined,
		previousPaneId: type === 'pane_moved' ? data.previous_pane_id : undefined,
		previousTabId: type === 'pane_moved' ? data.previous_tab_id : undefined,
		previousWorkspaceId: type === 'pane_moved' ? data.previous_workspace_id : undefined,
	};
	for (const [key, value] of Object.entries(fields)) {
		const text = short(value);
		if (text) activity[key] = text;
	}
	return { type, ...identity, data: activity };
}

// Herdr's EventEnvelope has no stable cursor or event ID, so a reconnect can replay a frame.
export function normalizeHerdrEvent(message, { at = new Date().toISOString(), id = randomUUID(), verifiedPane } = {}) {
	const candidate = message?.event && typeof message.event === 'object'
		? message.event
		: message?.result?.event && typeof message.result.event === 'object'
			? message.result.event
			: message;
	const normalized = eventData(candidate, verifiedPane);
	if (!normalized) return null;
	return {
		id: String(id).slice(0, 200),
		at,
		...normalized,
	};
}

export function buildHerdrSubscriptions(paneIds = []) {
	const subscriptions = HERDR_EVENT_SUBSCRIPTIONS.map((type) => ({ type }));
	for (const paneId of [...new Set(paneIds.filter((value) => typeof value === 'string' && value))]) {
		subscriptions.push({ type: 'pane.agent_status_changed', pane_id: paneId });
	}
	return subscriptions;
}

export function appendHerdrJournal(journal = {}, event, { maxEvents = MAX_EVENTS, maxBytes = MAX_BYTES } = {}) {
	if (!event?.id || !event?.type || !event?.data) return journal;
	const entries = Array.isArray(journal.events) ? [...journal.events] : [];
	if (entries.some((item) => item.id === event.id)) return journal;
	const nextCursor = Number(journal.nextCursor) || 0;
	entries.push({ ...event, cursor: nextCursor + 1 });
	const bounded = boundedJournal(entries, nextCursor + 1, maxEvents, maxBytes, event.at);
	return { ...bounded, acknowledgedCursor: Number(journal.acknowledgedCursor) || 0 };
}

export function acknowledgeHerdrJournal(journal = {}, cursor) {
	const through = Number(cursor);
	if (!Number.isSafeInteger(through) || through < 0) return journal;
	const events = (journal.events || []).filter((event) => event.cursor > through);
	return { ...journal, acknowledgedCursor: Math.max(Number(journal.acknowledgedCursor) || 0, through), events, oldestCursor: events[0]?.cursor || 0 };
}

export function mergeHerdrJournals(current = {}, incoming = {}) {
	const acknowledgedCursor = Math.max(Number(current.acknowledgedCursor) || 0, Number(incoming.acknowledgedCursor) || 0);
	const byCursor = new Map();
	for (const event of [...(current.events || []), ...(incoming.events || [])]) {
		if (Number.isSafeInteger(event.cursor) && event.cursor > acknowledgedCursor) byCursor.set(event.cursor, event);
	}
	const nextCursor = Math.max(Number(current.nextCursor) || 0, Number(incoming.nextCursor) || 0);
	const merged = [...byCursor.values()];
	return { ...boundedJournal(merged, nextCursor), acknowledgedCursor };
}

export function parseHerdrFrames(buffer, chunk) {
	const combined = `${buffer}${chunk}`;
	const lines = combined.split('\n');
	const rest = lines.pop() || '';
	const messages = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try { messages.push(JSON.parse(line)); } catch { /* Ignore malformed frames and keep the stream alive. */ }
	}
	return { buffer: rest.slice(-1024 * 1024), messages };
}

export function subscribeHerdrEvents({ socketPath, paneIds = [], onEvent, onStatus = () => {}, netModule = net } = {}) {
	if (!socketPath || typeof onEvent !== 'function') throw new Error('Herdr socket path and event callback are required');
	const socket = netModule.createConnection(socketPath);
	socket.setEncoding('utf8');
	let buffer = '';
	let ready = false;
	let closed = false;
	socket.on('connect', () => {
		socket.write(`${JSON.stringify({
			id: `todos-work-events:${process.pid}:${Date.now()}`,
			method: 'events.subscribe',
			params: { subscriptions: buildHerdrSubscriptions(paneIds) },
		})}\n`);
	});
	socket.on('data', (chunk) => {
		const parsed = parseHerdrFrames(buffer, chunk);
		buffer = parsed.buffer;
		for (const message of parsed.messages) {
			if (message.result?.type === 'subscription_started') {
				ready = true;
				onStatus({ state: 'ready' });
				continue;
			}
			if (message.error) {
				onStatus({ state: 'error', error: String(message.error.message || message.error.code || 'Subscription failed').slice(0, MAX_TEXT) });
				continue;
			}
			const event = normalizeHerdrEvent(message);
			if (event) onEvent(event);
		}
	});
	socket.on('error', (error) => onStatus({ state: 'error', error: String(error.code || error.message).slice(0, MAX_TEXT) }));
	socket.on('close', () => { closed = true; onStatus({ state: ready ? 'disconnected' : 'failed' }); });
	return {
		socket,
		get ready() { return ready; },
		get closed() { return closed; },
		close() { socket.end(); },
	};
}

export async function runCommandLoop({ pollCycle, signal, retryMs = 1000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), onError = () => {} }) {
	while (!signal?.aborted) {
		let delay = 100;
		try {
			const results = await pollCycle();
			if (results?.some(result => !result.handled || result.reason === 'busy-deferred')) delay = retryMs;
		} catch (error) { onError(error); delay = retryMs; }
		if (!signal?.aborted) await sleep(delay);
	}
}

export async function runEventDriven({
	runCycle,
	pollCycle,
	getPaneIds,
	subscribe = subscribeHerdrEvents,
	appendEvent,
	signal,
	debounceMs = 250,
	catchupMs = 500,
	reconcileMs = 30_000,
	pollMs = 3_000,
	reconnectMs = 500,
	socketPath = process.env.HERDR_SOCKET_PATH,
	sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	onError = () => {},
} = {}) {
	if (typeof runCycle !== 'function' || typeof appendEvent !== 'function' || typeof getPaneIds !== 'function') throw new Error('Event loop dependencies are required');
	let timer;
	let pendingCycle = Promise.resolve();
	let active;
	let streamGeneration = 0;
	let restartSubscription = false;
	let restartAt = 0;
	let catchupAt = Infinity;
	const cycle = async () => {
		catchupAt = Infinity;
		try {
			const result = await runCycle();
			if (result?.hasMore) catchupAt = Date.now() + catchupMs;
		} catch (error) { onError(error); }
	};
	const poll = async () => {
		try { await pollCycle?.(); } catch (error) { onError(error); }
	};
	const requestRestart = (delay = 0) => {
		restartSubscription = true;
		restartAt = Math.max(restartAt, Date.now() + delay);
	};
	const trigger = () => {
		clearTimeout(timer);
		timer = setTimeout(() => { pendingCycle = pendingCycle.then(cycle); }, debounceMs);
	};
	const start = async () => {
		const generation = ++streamGeneration;
		active?.close();
		active = subscribe({
			socketPath,
			paneIds: await getPaneIds(),
			onEvent: (event) => {
				if (generation !== streamGeneration) return;
				void Promise.resolve(appendEvent(event)).catch(onError).finally(() => {
					trigger();
					if (event.type === 'pane_created' || event.type === 'pane_agent_detected') requestRestart(100);
				});
			},
			onStatus: ({ state }) => {
				if (generation === streamGeneration && ['disconnected', 'failed', 'error'].includes(state)) requestRestart(reconnectMs);
			},
		});
	};
	try { await start(); } catch { requestRestart(reconnectMs); }
	await cycle();
	let lastReconcile = Date.now();
	let lastPoll = Date.now();
	while (!signal?.aborted) {
		await sleep(100);
		// Drain accepted transcript chunks without waiting for another Herdr lifecycle event.
		if (Date.now() >= catchupAt) {
			catchupAt = Infinity;
			pendingCycle = pendingCycle.then(cycle);
		}
		if (restartSubscription && Date.now() >= restartAt) {
			restartSubscription = false;
			clearTimeout(timer);
			pendingCycle = pendingCycle.then(cycle);
			await pendingCycle;
			try { await start(); } catch { requestRestart(reconnectMs); }
		}
		if (pollCycle && Date.now() - lastPoll >= pollMs) {
			lastPoll = Date.now();
			pendingCycle = pendingCycle.then(poll);
		}
		if (Date.now() - lastReconcile >= reconcileMs) {
			lastReconcile = Date.now();
			pendingCycle = pendingCycle.then(cycle);
		}
	}
	clearTimeout(timer);
	streamGeneration++;
	active?.close();
	await pendingCycle;
}
