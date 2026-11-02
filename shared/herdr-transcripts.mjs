import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';

export const MAX_TRANSCRIPT_READ_BYTES = 512 * 1024;
export const MAX_TRANSCRIPT_LINE_BYTES = 256 * 1024;
export const MAX_EVENT_TEXT = 20_000;

function isoTime(value, fallback) {
	if (typeof value === 'number' && Number.isFinite(value)) {
		const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
		return new Date(milliseconds).toISOString();
	}
	const date = typeof value === 'string' ? new Date(value) : null;
	return date && Number.isFinite(date.getTime()) ? date.toISOString() : fallback;
}

function textFromContent(content, allowedTypes = new Set(['text', 'output_text'])) {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return '';
	return content
		.filter((part) => part && allowedTypes.has(part.type) && typeof (part.text ?? part.content) === 'string')
		.map((part) => part.text ?? part.content)
		.join('\n')
		.trim();
}

function cleanText(text) {
	// Terminal formatting must not make the server reject every session in the batch.
	return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/<image\b[^>]*>\s*(?:<\/image>)?/gi, '[image]').trim().slice(0, MAX_EVENT_TEXT);
}

function hasSyntheticMarkers(text) {
	return /^(?:# AGENTS\.md instructions\b|<system-reminder>|<environment_context>|<task-notification>|<command-name>|<local-command-caveat>|<available-deferred-tools>|\[\[?system\b|\[\[?compaction\b)/i.test(text.trim());
}

export function extractLinks(text) {
	const links = new Map();
	for (const match of text.matchAll(/\[([^\]]{1,180})\]\((https?:\/\/[^\s)]+)\)/g)) {
		links.set(match[2], { title: match[1], url: match[2] });
	}
	for (const match of text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
		const url = match[0].replace(/[.,!?;:]+$/, '');
		if (!links.has(url)) links.set(url, { title: url, url });
	}
	return [...links.values()].slice(0, 20);
}

function needsHumanAction(text) {
	const finalParagraph = text.split(/\n\s*\n/).at(-1) || '';
	const scrubbed = finalParagraph
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/`[^`]*`/g, ' ')
		.replace(/\[[^\]]*\]\([^)]*\)/g, ' ');
	return /\b(?:please|kindly)\s+(?:approve|confirm|choose|select|review|decide|provide|share|send|respond|reply|grant|authorize|sign off)\b/i.test(scrubbed) ||
		/\b(?:i|we)\s+need you to\s+(?:approve|confirm|choose|select|review|decide|provide|share|send|respond|reply|grant|authorize|sign off)\b/i.test(scrubbed) ||
		/\b(?:your approval|your confirmation|your decision|your input|your response)\s+(?:is needed|required|would unblock)\b/i.test(scrubbed) ||
		/\baction required from you\b/i.test(scrubbed);
}

function makeEvent({ id, role, text, at, sourceId, ordinal, fallbackTime }) {
	const clean = cleanText(text);
	if (!clean || hasSyntheticMarkers(clean)) return null;
	const stableId = id || createHash('sha256').update(`${sourceId}\0${ordinal}\0${role}\0${clean}`).digest('hex');
	const event = {
		id: String(stableId).slice(0, 200),
		kind: role === 'user' ? 'user' : 'reply',
		text: clean,
		at: isoTime(at, fallbackTime),
		links: extractLinks(clean),
	};
	if (role === 'assistant' && needsHumanAction(clean)) event.needsYou = true;
	return event;
}

function claudeUserEvent(record, options) {
	if (!record || record.isSidechain || record.type !== 'user') return null;
	const message = record.message;
	if (!message || message.role !== 'user') return null;
	const content = message.content;
	if (Array.isArray(content) && content.some((part) => part?.type === 'tool_result')) return null;
	return makeEvent({
		id: record.uuid || message.id,
		role: 'user',
		text: textFromContent(content),
		at: record.timestamp || message.timestamp,
		sourceId: options.sourceId,
		ordinal: record.uuid || record.timestamp,
		fallbackTime: options.fallbackTime,
	});
}

function claudeAssistantCandidate(record, options) {
	if (!record || record.isSidechain || record.type !== 'assistant') return { candidate: null, hadTool: false };
	const message = record.message;
	if (!message || message.role !== 'assistant') return { candidate: null, hadTool: false };
	const content = message.content;
	const hadTool = Array.isArray(content) && content.some((part) => ['tool_use', 'tool_result'].includes(part?.type));
	if (hadTool || message.stop_reason === 'tool_use') return { candidate: null, hadTool: true };
	const text = cleanText(textFromContent(content));
	if (!text) return { candidate: null, hadTool: false };
	const candidate = makeEvent({
		id: record.uuid || message.id,
		role: 'assistant',
		text,
		at: record.timestamp || message.timestamp,
		sourceId: options.sourceId,
		ordinal: record.uuid || record.timestamp,
		fallbackTime: options.fallbackTime,
	});
	return { candidate, final: message.stop_reason === 'end_turn' };
}

export function parseClaudeRecord(record, options = {}) {
	const user = claudeUserEvent(record, options);
	if (user) return user;
	const assistant = claudeAssistantCandidate(record, options);
	return assistant.final ? assistant.candidate : null;
}

export function parseCodexRecord(record, options = {}) {
	if (!record || record.type !== 'response_item') return null;
	const payload = record.payload;
	if (payload?.type !== 'message' || !['user', 'assistant'].includes(payload.role)) return null;
	if (payload.role === 'assistant' && !['final_answer', 'final'].includes(payload.phase)) return null;
	const allowedTypes = payload.role === 'user'
		? new Set(['input_text', 'output_text', 'text'])
		: new Set(['output_text', 'text']);
	return makeEvent({
		id: payload.id,
		role: payload.role,
		text: textFromContent(payload.content, allowedTypes),
		at: record.timestamp,
		sourceId: options.sourceId,
		ordinal: record.ordinal ?? payload.id,
		fallbackTime: options.fallbackTime,
	});
}

export function parsePiRecord(record, options = {}) {
	if (!record || record.type !== 'message') return null;
	const message = record.message;
	if (!message || !['user', 'assistant'].includes(message.role)) return null;
	if (message.role === 'assistant' && message.stopReason !== 'stop') return null;
	return makeEvent({
		id: record.id || message.responseId,
		role: message.role,
		text: textFromContent(message.content),
		at: record.timestamp || message.timestamp,
		sourceId: options.sourceId,
		ordinal: record.id || record.timestamp,
		fallbackTime: options.fallbackTime,
	});
}

export function parseTranscriptLine(agent, line, options) {
	let record;
	try { record = JSON.parse(line); } catch { return null; }
	if (agent === 'claude') return parseClaudeRecord(record, options);
	if (agent === 'codex') return parseCodexRecord(record, options);
	if (agent === 'pi') return parsePiRecord(record, options);
	return null;
}

function initialCursor(previous, size, maxBytes) {
	const supplied = previous && typeof previous === 'object' ? previous : previous === null ? null : { offset: previous };
	const bootstrap = supplied === null;
	const truncated = !bootstrap && supplied.offset > size;
	if (!bootstrap && !truncated) {
		return {
			bootstrap: false,
			truncated: false,
			offset: supplied.offset,
			partialLine: supplied.partialLine || '',
			lineStart: supplied.lineStart ?? supplied.offset,
			discardingLine: supplied.discardingLine === true,
		};
	}
	return {
		bootstrap,
		truncated,
		offset: Math.max(0, size - maxBytes),
		partialLine: '',
		lineStart: Math.max(0, size - maxBytes),
		discardingLine: false,
	};
}

function readCompleteLines(buffer, cursor, absoluteStart, maxLineBytes) {
	const lines = [];
	const gaps = [];
	let pending = cursor.discardingLine ? Buffer.alloc(0) : Buffer.from(cursor.partialLine, 'base64');
	let discarding = cursor.discardingLine;
	let lineStart = cursor.lineStart;
	let segmentStart = 0;
	for (let i = 0; i <= buffer.length; i++) {
		if (i !== buffer.length && buffer[i] !== 0x0a) continue;
		const segment = buffer.subarray(segmentStart, i);
		if (!discarding) {
			if (pending.length + segment.length > maxLineBytes) {
				gaps.push(lineStart);
				discarding = true;
				pending = Buffer.alloc(0);
			} else {
				pending = Buffer.concat([pending, segment]);
			}
		}
		if (i < buffer.length) {
			if (!discarding) lines.push(pending.toString('utf8'));
			pending = Buffer.alloc(0);
			discarding = false;
			lineStart = absoluteStart + i + 1;
		}
		segmentStart = i + 1;
	}
	return {
		lines,
		gaps,
		partialLine: discarding ? '' : pending.toString('base64'),
		lineStart,
		discardingLine: discarding,
	};
}

export async function readTranscriptDelta(filePath, previousOffset = null, maxBytes = MAX_TRANSCRIPT_READ_BYTES, maxLineBytes = MAX_TRANSCRIPT_LINE_BYTES) {
	const info = await stat(filePath);
	if (!info.isFile()) throw new Error('Transcript path is not a file');
	const size = info.size;
	const cursor = initialCursor(previousOffset, size, maxBytes);
	const handle = await open(filePath, 'r');
	try {
		const start = cursor.offset;
		const buffer = Buffer.alloc(Math.max(0, Math.min(maxBytes, size - start)));
		if (buffer.length) await handle.read(buffer, 0, buffer.length, start);
		let data = buffer;
		let absoluteStart = start;
		let skipPartial = false;
		if (cursor.bootstrap && start > 0) {
			const newline = data.indexOf(0x0a);
			if (newline < 0) {
				return { lines: [], gaps: [start], offset: size, partialLine: '', lineStart: size, discardingLine: false, bootstrap: true, truncated: false, hasMore: false, skippedPartial: true };
			}
			absoluteStart = start + newline + 1;
			data = data.subarray(newline + 1);
			skipPartial = true;
		}
		const parsed = readCompleteLines(data, cursor, absoluteStart, maxLineBytes);
		const offset = absoluteStart + data.length;
		return {
			...parsed,
			offset,
			bootstrap: cursor.bootstrap,
			truncated: cursor.truncated,
			hasMore: offset < size,
			skippedPartial: skipPartial,
		};
	} finally {
		await handle.close();
	}
}

export async function collectTranscriptEvents(agent, filePath, options = {}) {
	const delta = await readTranscriptDelta(
		filePath,
		options.previousState ?? options.previousOffset ?? null,
		options.maxBytes,
		options.maxLineBytes,
	);
	const events = [];
	let pendingAssistant = options.pendingAssistant ?? null;
	if (pendingAssistant) {
		const text = cleanText(pendingAssistant.text);
		pendingAssistant = text ? { ...pendingAssistant, text, links: extractLinks(text) } : null;
	}
	for (const line of delta.lines) {
		if (agent === 'claude') {
			let record;
			try { record = JSON.parse(line); } catch { continue; }
			const user = claudeUserEvent(record, options);
			if (user) {
				if (pendingAssistant) events.push(pendingAssistant);
				pendingAssistant = null;
				events.push(user);
				continue;
			}
			const result = claudeAssistantCandidate(record, options);
			if (result.hadTool) {
				pendingAssistant = null;
				continue;
			}
			if (result.final) {
				if (result.candidate) events.push(result.candidate);
				pendingAssistant = null;
			} else if (result.candidate) {
				pendingAssistant = result.candidate;
			}
			continue;
		}
		const event = parseTranscriptLine(agent, line, options);
		if (event) events.push(event);
	}
	if (agent === 'claude' && options.settled === true && pendingAssistant) {
		events.push(pendingAssistant);
		pendingAssistant = null;
	}
	for (const lineStart of delta.gaps) {
		events.push({
			id: `transcript-gap:${createHash('sha256').update(`${options.sourceId}\0${lineStart}`).digest('hex')}`,
			kind: 'note',
			text: 'A transcript line exceeded the local size limit and was skipped.',
			at: options.fallbackTime || new Date().toISOString(),
			links: [],
		});
	}
	return { ...delta, events, pendingAssistant };
}
