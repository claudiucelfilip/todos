import assert from 'node:assert/strict';
import test from 'node:test';
import { planWorkPending, WORK_PENDING_DELAY_MS, WORK_PENDING_REPEAT_MS } from '../shared/work-pending.mjs';

test('reminds after an unread idle reply has waited, then daily until read', () => {
  const reply = new Date(1_000_000).toISOString();
  const session = { cardId: 'a', state: 'idle', unread: 1, lastReplyAt: reply };
  const cards = { a: { labels: ['work:following'] } };
  const first = planWorkPending([session], cards, {}, 1_000_000);
  assert.equal(first.due.length, 0);
  const due = planWorkPending([session], cards, first.next, 1_000_000 + WORK_PENDING_DELAY_MS);
  assert.deepEqual(due.due, [session]);
  due.next.a.lastSentAt = 1_000_000 + WORK_PENDING_DELAY_MS;
  assert.equal(planWorkPending([session], cards, due.next, due.next.a.lastSentAt + WORK_PENDING_REPEAT_MS - 1).due.length, 0);
  assert.equal(planWorkPending([session], cards, due.next, due.next.a.lastSentAt + WORK_PENDING_REPEAT_MS).due.length, 1);
  assert.deepEqual(planWorkPending([{ ...session, unread: 0 }], cards, due.next, due.next.a.lastSentAt + WORK_PENDING_REPEAT_MS).next, {});
});

test('does not remind while working, after Done, or for old replies when new work starts', () => {
  const session = { cardId: 'a', state: 'idle', unread: 1, lastReplyAt: new Date(1_000_000).toISOString() };
  const cards = { a: { labels: ['work:following'] } };
  const prior = { a: { replyAt: session.lastReplyAt, firstSeenAt: 1_000_000, lastSentAt: null } };
  const now = 1_000_000 + WORK_PENDING_DELAY_MS;
  assert.equal(planWorkPending([{ ...session, state: 'working' }], cards, prior, now).due.length, 0);
  assert.equal(planWorkPending([session], { a: { labels: ['work:done'] } }, prior, now).due.length, 0);
  assert.equal(planWorkPending([{ ...session, lastReplyAt: new Date(now).toISOString() }], cards, prior, now).due.length, 0);
});
