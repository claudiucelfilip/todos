// Open loops: one row per project, built from Work sessions plus the room's own cards.
import { stageOf } from './workflow.mjs';

const clip = (text, max = 160) => {
  const line = String(text || '').replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};
const firstLine = (text) => String(text || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
const time = (value) => Date.parse(value) || 0;

/** A named Herdr tab is one project; numbered or unnamed tabs give each session its own row. */
export function defaultProjectKey(session) {
  const tab = String(session.tab || '').trim();
  const named = tab && !/^\d+$/.test(tab) && tab !== session.tabId;
  return named ? `tab:${session.bridgeId || ''}:${session.workspaceId || session.workspace || ''}:${tab.toLowerCase()}` : `card:${session.cardId}`;
}

const waiting = (session) => Boolean(session.needsLook || session.needsYou);
const hiddenSession = (session, card, stage) => Boolean(card.archivedAt) || Boolean(stage?.flowStage?.finished)
  || Boolean(session.empty && !waiting(session) && session.state !== 'working');

function sessionRow(session, card, hidden) {
  return {
    cardId: session.cardId, title: card.title || session.title, agent: session.agent, workspace: session.workspace, tab: session.tab,
    state: session.state, needsLook: waiting(session), ...(waiting(session) ? { lookKind: session.lookKind || 'blocked' } : {}),
    unread: session.unread, lastActivityAt: session.lastActivityAt || session.updatedAt,
    openEnabled: Boolean(session.openEnabled), openMode: session.openMode || null, ...(hidden ? { hidden: true } : {}),
  };
}

/** The lines shown until a generated summary exists: the latest request and how the latest reply ends. */
function fallbackLines(lead) {
  const what = clip(firstLine(lead.latestRequest) || lead.title);
  const reply = lead.lookKind === 'question' ? lead.replyTail || firstLine(lead.summary) : firstLine(lead.summary) || lead.replyTail;
  return { what, next: clip(reply) };
}

export function buildOpenLoops({ sessions = [], cards = {}, labels = [], projects = {}, projectOf = {}, includeHidden = false } = {}) {
  const groups = new Map();
  const sessionCards = new Set(sessions.map((session) => session.cardId));
  for (const session of sessions) {
    const card = cards[session.cardId];
    if (!card || card.draft) continue;
    const key = projectOf[session.cardId] || defaultProjectKey(session);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ session, card, hidden: hiddenSession(session, card, stageOf(card, labels)) });
  }
  const rows = [];
  let hiddenCount = 0;
  for (const [key, members] of groups) {
    const visible = members.filter((member) => !member.hidden);
    hiddenCount += members.length - visible.length;
    const shown = includeHidden ? members : visible;
    if (!shown.length) continue;
    const byRecent = [...shown].sort((a, b) => time(b.session.lastActivityAt) - time(a.session.lastActivityAt));
    const lit = byRecent.filter((member) => !member.hidden && waiting(member.session));
    const lead = (lit[0] || byRecent.find((member) => !member.session.empty) || byRecent[0]);
    const meta = projects[key] || {};
    const state = lit.length ? 'look' : visible.some((member) => member.session.state === 'working') ? 'working' : 'quiet';
    const fallback = fallbackLines({ ...lead.session, title: lead.card.title || lead.session.title });
    // A generated summary describes one moment; once the lead session moves on it is stale.
    const fresh = meta.summaryFor && meta.summaryFor === summaryEvidence(shown.map((member) => member.session));
    rows.push({
      id: key, kind: 'project', state,
      name: meta.name || (key.startsWith('tab:') ? lead.session.tab : lead.card.title || lead.session.title),
      ...(lit.length ? { lookKind: lit.some((member) => member.session.lookKind === 'blocked' || !member.session.needsLook) ? 'blocked' : lit.some((member) => member.session.lookKind === 'question') ? 'question' : 'result' } : {}),
      what: meta.what || fallback.what,
      next: fresh && meta.next ? meta.next : fallback.next,
      summarySource: meta.what ? (fresh ? 'ai' : 'ai-stale') : 'latest',
      lastActivityAt: byRecent[0].session.lastActivityAt || byRecent[0].session.updatedAt,
      ...(lit.length ? { turnEndedAt: lit[0].session.turnEndedAt || lit[0].session.lastActivityAt } : {}),
      ...(visible.length ? {} : { hidden: true }),
      sessions: byRecent.map((member) => sessionRow(member.session, member.card, member.hidden)),
    });
  }
  // The room's own cards are loops too: anything open that is not a session card.
  for (const card of Object.values(cards)) {
    if (sessionCards.has(card.id) || card.draft || card.ext?.key?.startsWith('herdr:')) continue;
    const stage = stageOf(card, labels);
    const done = Boolean(stage?.flowStage?.finished) || card.status === 'done';
    if (card.archivedAt || done) continue;
    const todo = (card.items || []).find((item) => !item.done && item.text);
    rows.push({
      id: `item:${card.id}`, kind: 'item', state: 'waiting', name: card.title || 'Untitled', cardId: card.id,
      what: clip(firstLine(card.notes)), next: clip(todo?.text || ''), summarySource: 'card',
      lastActivityAt: card.updatedAt || card.createdAt, order: card.order ?? 0,
      ...(card.remindAt ? { remindAt: card.remindAt } : {}), sessions: [],
    });
  }
  const rank = { look: 0, working: 1, waiting: 2, quiet: 3 };
  rows.sort((a, b) => Number(Boolean(a.hidden)) - Number(Boolean(b.hidden)) || rank[a.state] - rank[b.state]
    || (a.kind === 'item' && b.kind === 'item' ? a.order - b.order : time(b.turnEndedAt || b.lastActivityAt) - time(a.turnEndedAt || a.lastActivityAt))
    || a.id.localeCompare(b.id));
  const counts = { look: 0, working: 0, waiting: 0, quiet: 0 };
  for (const row of rows) if (!row.hidden) counts[row.state]++;
  return { rows: rows.map(({ order, ...row }) => row), counts, hiddenCount }; // eslint-disable-line no-unused-vars
}

/** Identifies the transcript moment a summary was written for: every session and its latest event. */
export function summaryEvidence(sessions) {
  return sessions.filter((session) => !session.empty).map((session) => `${session.cardId}:${session.latestSeq}`).sort().join('|');
}

export function loopsMarkdown({ rows, counts }, { at = new Date().toISOString() } = {}) {
  const label = { look: 'Needs my look', working: 'Working', waiting: 'Waiting on me', quiet: 'Quiet' };
  const out = [`# Open loops`, '', `Updated ${at}. ${counts.look} need a look, ${counts.working} working, ${counts.waiting} waiting on me, ${counts.quiet} quiet.`];
  for (const state of ['look', 'working', 'waiting', 'quiet']) {
    const list = rows.filter((row) => row.state === state && !row.hidden);
    if (!list.length) continue;
    out.push('', `## ${label[state]}`, '');
    for (const row of list) {
      out.push(`- **${row.name}**${row.what ? `: ${row.what}` : ''}`);
      if (row.next) out.push(`  - Next: ${row.next}`);
      if (row.sessions.length) out.push(`  - Sessions: ${row.sessions.filter((session) => !session.hidden).map((session) => `${session.agent} in ${session.workspace} / ${session.tab} (${session.state})`).join('; ')}`);
      out.push(`  - Last activity: ${row.lastActivityAt}`);
    }
  }
  return `${out.join('\n')}\n`;
}
