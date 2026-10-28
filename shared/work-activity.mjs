const MAX_PROMPT_CHARS = 5_500;
const MAX_FACTS = 100;
const MAX_SUMMARY_CHARS = 1_600;

export function activityFacts(range) {
	const counts = new Map();
	for (const item of range.items) counts.set(item.type, (counts.get(item.type) || 0) + 1);
	const facts = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([type, count]) => ({
		at: range.items.filter((item) => item.type === type).at(-1)?.at,
		text: `${count} ${type.replaceAll('_', ' ')} ${count === 1 ? 'update' : 'updates'} recorded.`,
	}));
	for (const item of range.items.slice(-MAX_FACTS)) facts.push({ at: item.at, ...(item.cardId ? { cardId: item.cardId } : {}), ...(item.title ? { title: item.title } : {}), text: item.summary });
	if (range.truncated) facts.unshift({ text: `Older activity before cursor ${range.firstCursor} is no longer retained.` });
	return facts;
}

export function deterministicCatchup(range, facts = activityFacts(range)) {
	const recent = facts.filter((fact) => fact.at && fact.text).slice(-8);
	const totalItems = range.totalItems ?? range.items.length;
	const totalSessions = range.totalSessions ?? new Set(range.items.flatMap((item) => item.cardId ? [item.cardId] : [])).size;
	const head = totalItems === 0
		? 'No retained activity in this range.'
		: `${totalItems} retained updates across ${totalSessions} Work sessions${range.truncated ? '; older activity is no longer retained' : ''}.`;
	const gap = range.sourceJournalGap ? `The local bridge journal reported a capture gap of ${range.sourceJournalGap.count} events (source cursors ${range.sourceJournalGap.fromCursor}–${range.sourceJournalGap.toCursor}).` : '';
	return [head, gap, ...recent.map((fact) => `• ${fact.text}`)].filter(Boolean).join('\n').slice(0, MAX_SUMMARY_CHARS);
}

function aiEligible(item) {
	return item.type === 'transcript' || item.type === 'state';
}

export function catchupPrompt(range, facts = activityFacts(range)) {
	const selected = [];
	let size = 0;
	for (const item of range.items.slice().reverse()) {
		if (!aiEligible(item)) continue;
		const fact = { at: item.at, title: item.title, type: item.type, summary: item.summary, text: item.type === 'transcript' ? item.text.slice(0, 800) : undefined };
		const serialized = JSON.stringify(fact);
		if (size + serialized.length > MAX_PROMPT_CHARS) break;
		selected.push(fact);
		size += serialized.length;
	}
	if (!selected.length) return null;
	const eligibleCount = range.aiEligibleCount ?? range.items.filter(aiEligible).length;
	const subset = selected.length < eligibleCount;
	return `Range: ${range.since} to ${range.through}. Retained activities: ${range.totalItems ?? range.items.length}.${range.truncated ? ' Earlier server activity was truncated.' : ''}${range.sourceJournalGap ? ` The bridge reported a capture gap of ${range.sourceJournalGap.count} events at source cursors ${range.sourceJournalGap.fromCursor}–${range.sourceJournalGap.toCursor}.` : ''}${range.itemsTruncated ? ` The prompt received only the latest ${range.items.length} of ${range.totalItems} events.` : ''}\nThe prompt includes ${selected.length} of ${eligibleCount} transcript/state events${subset ? ', selecting the most recent events only' : ''}.\nLatest recorded reports: ${JSON.stringify(selected.reverse())}`;
}

export function cleanCatchupSummary(value) {
	if (typeof value !== 'string') return null;
	const clean = value.replace(/\u0000/g, '').replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, MAX_SUMMARY_CHARS);
	if (!clean || /^[\[{]/.test(clean)) return null;
	return clean;
}
