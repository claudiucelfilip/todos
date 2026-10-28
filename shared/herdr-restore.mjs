import path from 'node:path';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';

const MAX_HEADER_BYTES = 512 * 1024;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/;

function rootsFor(agent, home) {
	if (agent === 'codex') return path.join(home, '.codex', 'sessions');
	if (agent === 'claude') return path.join(home, '.claude', 'projects');
	if (agent === 'pi') return path.join(home, '.pi', 'agent', 'sessions');
	return null;
}

function inside(root, candidate) {
	return candidate.startsWith(`${root}${path.sep}`);
}

function transcriptHeader(agent, lines, sessionId) {
	if (agent === 'codex' || agent === 'pi') {
		for (const line of lines) {
			try {
				const record = JSON.parse(line);
				const id = agent === 'codex' ? record?.payload?.id ?? record?.payload?.session_id : record?.id;
				const isHeader = agent === 'codex' ? record?.type === 'session_meta' : record?.type === 'session';
				const cwd = agent === 'codex' ? record?.payload?.cwd : record?.cwd;
				if (isHeader && id === sessionId) return { matched: true, cwd: typeof cwd === 'string' && cwd ? cwd : null };
			} catch { /* Ignore partial or unrelated transcript rows. */ }
		}
		return { matched: false, cwd: null };
	}
	if (agent === 'claude') {
		for (const line of lines) {
			try {
				const record = JSON.parse(line);
				if (record?.sessionId === sessionId || record?.session_id === sessionId) {
					if (typeof record.cwd === 'string' && record.cwd) return { matched: true, cwd: record.cwd };
				}
			} catch { /* Ignore partial or unrelated transcript rows. */ }
		}
	}
	return { matched: false, cwd: null };
}

function transcriptIdentity(agent, lines) {
	if (agent === 'codex' || agent === 'pi') {
		for (const line of lines) {
			try {
				const record = JSON.parse(line);
				const id = agent === 'codex' ? record?.payload?.id ?? record?.payload?.session_id : record?.id;
				const isHeader = agent === 'codex' ? record?.type === 'session_meta' : record?.type === 'session';
				const cwd = agent === 'codex' ? record?.payload?.cwd : record?.cwd;
				if (isHeader && SESSION_ID.test(id || '') && typeof cwd === 'string' && cwd) return { sessionId: id, cwd };
			} catch { /* Ignore partial or unrelated transcript rows. */ }
		}
	}
	if (agent === 'claude') {
		for (const line of lines) {
			try {
				const record = JSON.parse(line);
				const id = record?.sessionId ?? record?.session_id;
				if (SESSION_ID.test(id || '') && typeof record.cwd === 'string' && record.cwd) return { sessionId: id, cwd: record.cwd };
			} catch { /* Ignore partial or unrelated transcript rows. */ }
		}
	}
	return null;
}

async function readPrefix(filename, maxBytes) {
	const file = await open(filename, 'r');
	try {
		const buffer = Buffer.alloc(maxBytes);
		const { bytesRead } = await file.read(buffer, 0, maxBytes, 0);
		const prefix = buffer.toString('utf8', 0, bytesRead);
		const lastNewline = prefix.lastIndexOf('\n');
		return prefix.slice(0, lastNewline < 0 ? prefix.length : lastNewline).split('\n');
	} finally {
		await file.close();
	}
}

/** Read a resume target only when its transcript path carries a verified native header. */
export async function inspectResumeTranscriptPath(agent, transcriptPath, {
	home = homedir(),
	realpathFn = realpath,
	statFn = stat,
	readPrefixFn = readPrefix,
} = {}) {
	if (typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
	const root = rootsFor(agent, home);
	if (!root) return null;
	try {
		const [canonicalRoot, canonicalTranscript] = await Promise.all([realpathFn(root), realpathFn(transcriptPath)]);
		if (!inside(canonicalRoot, canonicalTranscript) || !(await statFn(canonicalTranscript)).isFile()) return null;
		const identity = transcriptIdentity(agent, await readPrefixFn(canonicalTranscript, MAX_HEADER_BYTES));
		if (!identity || !path.isAbsolute(identity.cwd)) return null;
		const cwd = await realpathFn(identity.cwd);
		if (!(await statFn(cwd)).isDirectory()) return null;
		return { agent, ...identity, transcriptPath: canonicalTranscript, cwd };
	} catch {
		return null;
	}
}

/** Resolve only a native transcript whose exact session identity and recorded CWD are valid. */
export async function inspectResumeTranscript(agent, sessionId, transcriptPath, {
	home = homedir(),
	realpathFn = realpath,
	statFn = stat,
	readPrefixFn = readPrefix,
} = {}) {
	if (!SESSION_ID.test(sessionId || '') || typeof transcriptPath !== 'string' || !path.isAbsolute(transcriptPath)) return null;
	const root = rootsFor(agent, home);
	if (!root) return null;
	try {
		const [canonicalRoot, canonicalTranscript] = await Promise.all([realpathFn(root), realpathFn(transcriptPath)]);
		if (!inside(canonicalRoot, canonicalTranscript)) return null;
		if (!(await statFn(canonicalTranscript)).isFile()) return null;
		const header = transcriptHeader(agent, await readPrefixFn(canonicalTranscript, MAX_HEADER_BYTES), sessionId);
		if (!header.matched || !header.cwd || !path.isAbsolute(header.cwd)) return null;
		const cwd = await realpathFn(header.cwd);
		if (!(await statFn(cwd)).isDirectory()) return null;
		return { agent, sessionId, transcriptPath: canonicalTranscript, cwd };
	} catch {
		return null;
	}
}

export async function findUniqueResumeTranscript(agent, sessionId, {
	home = homedir(),
	readdirFn = (directory) => readdir(directory, { withFileTypes: true }),
} = {}) {
	if (!SESSION_ID.test(sessionId || '')) return null;
	const root = rootsFor(agent, home);
	if (!root) return null;
	const expectedName = agent === 'claude' ? `${sessionId}.jsonl`
		: agent === 'codex' ? `-${sessionId}.jsonl`
			: `_${sessionId}.jsonl`;
	const pending = [root];
	const matches = [];
	let visited = 0;
	while (pending.length && visited++ < 10_000) {
		const directory = pending.pop();
		let entries = [];
		try { entries = await readdirFn(directory); } catch { continue; }
		for (const entry of entries) {
			const candidate = path.join(directory, entry.name);
			if (entry.isDirectory() && !entry.isSymbolicLink()) pending.push(candidate);
			else if (entry.isFile() && entry.name.endsWith(expectedName)) {
				try {
					const lines = await readPrefix(candidate, MAX_HEADER_BYTES);
					if (transcriptHeader(agent, lines, sessionId).matched) matches.push(candidate);
				} catch { /* Ignore unreadable session candidates. */ }
			}
		}
	}
	return matches.length === 1 ? inspectResumeTranscript(agent, sessionId, matches[0], { home }) : null;
}

export function resumeArguments(target) {
	if (!target || !SESSION_ID.test(target.sessionId || '') || !path.isAbsolute(target.cwd) || !path.isAbsolute(target.transcriptPath)) {
		throw new Error('Resume target is incomplete');
	}
	if (target.agent === 'codex') return ['resume', target.sessionId];
	if (target.agent === 'claude') return ['--resume', target.sessionId];
	if (target.agent === 'pi') return ['--session', target.transcriptPath];
	throw new Error('This agent does not have a verified native resume command');
}

export function restoreLabel(title, requestId) {
	const readable = (String(title || 'Saved discussion').replace(/[\r\n\0]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 56).trim()) || 'Saved discussion';
	const nonce = String(requestId || '').replace(/[^A-Za-z0-9]/g, '').slice(-8);
	if (!nonce) throw new Error('Restore request ID is invalid');
	return `Work · ${readable} · ${nonce}`.slice(0, 96);
}
