export const WORK_PENDING_DELAY_MS = 60 * 60 * 1000;
export const WORK_PENDING_REPEAT_MS = 24 * 60 * 60 * 1000;

export function planWorkPending(sessions, cards, previous = {}, now = Date.now()) {
  const next = {};
  const due = [];
  for (const session of sessions) {
    const card = cards[session.cardId];
    if (session.state !== 'idle' || session.unread < 1 || !session.lastReplyAt || !card || card.archivedAt || card.labels?.includes('work:done')) continue;
    const replyAt = Date.parse(session.lastReplyAt);
    if (!Number.isFinite(replyAt)) continue;
    const old = previous[session.cardId];
    const firstSeenAt = old?.replyAt === session.lastReplyAt && Number.isFinite(old.firstSeenAt) ? old.firstSeenAt : now;
    const lastSentAt = old?.replyAt === session.lastReplyAt && Number.isFinite(old.lastSentAt) ? old.lastSentAt : null;
    next[session.cardId] = { replyAt: session.lastReplyAt, firstSeenAt, lastSentAt };
    if (now - firstSeenAt >= WORK_PENDING_DELAY_MS && (lastSentAt === null || now - lastSentAt >= WORK_PENDING_REPEAT_MS)) due.push(session);
  }
  return { next, due };
}
