import assert from 'node:assert/strict';
import { boardColumns, initialBoardSelection, WORK_BOARD_LABELS, belongsToColumn } from '../src/lib/board-columns';
import { askDisabledReason, canAskSession, canTargetSession, includeDoneForWorkFilter, newWorkRequestId, parseWorkFilter, reuseRequestAttempt, targetDisabledReason, visibleWorkSessions, workFilterStorageKey } from '../src/lib/work-helpers';
import { isActivityCursorAhead, parseActivityCursor, sourceJournalGapMessage, workActivityReviewKey } from '../src/lib/work-activity';

const connected = {
  connected: true,
  identity: { terminalId: 'terminal-1', paneId: 'pane-1' },
  askEnabled: true,
};

const first = reuseRequestAttempt(null, 'card-1\nCheck the source', () => 'request-1');
const retry = reuseRequestAttempt(first, 'card-1\nCheck the source', () => 'request-2');
const edited = reuseRequestAttempt(retry, 'card-1\nCheck the other source', () => 'request-3');
assert.equal(retry.requestId, 'request-1', 'an identical network retry keeps its idempotency key');
assert.equal(edited.requestId, 'request-3', 'an edited request receives a new idempotency key');

assert.match(newWorkRequestId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
assert.equal(canTargetSession(connected), true);
assert.equal(canAskSession(connected), true);
assert.equal(canTargetSession({ ...connected, askEnabled: false }), true, 'opening remains available when asking is disabled');
assert.equal(canAskSession({ ...connected, askEnabled: false, askDisabledReason: 'Read-only session.' }), false);
assert.equal(askDisabledReason({ ...connected, askEnabled: false, askDisabledReason: 'Read-only session.' }), 'Read-only session.');
assert.equal(targetDisabledReason({ ...connected, identity: { terminalId: '', paneId: '' } }), 'This session has no stable terminal and pane identity.');
assert.equal(canTargetSession({ ...connected, connected: false }), false);

const stages = WORK_BOARD_LABELS.map((id, order) => ({ id, name: id, color: '#356859', group: 'Work', flowStage: { order, finished: order === 3 } }));
assert.deepEqual(initialBoardSelection(true, null, stages), WORK_BOARD_LABELS, 'a new Work room selects its four lanes');
assert.deepEqual(initialBoardSelection(true, ['work:todo'], stages), ['work:todo'], 'a saved Work selection is preserved');
assert.deepEqual(initialBoardSelection(true, [], stages), [], 'an intentionally empty Work selection is preserved');
assert.equal(initialBoardSelection(true, null, stages.slice(1)), null, 'Work lanes wait until all server labels arrive');
assert.deepEqual(initialBoardSelection(false, null, stages), ['workflow:todo', 'workflow:doing', 'workflow:done'], 'other rooms keep the normal board lanes');
assert.equal(workFilterStorageKey('account-1', 'room-a') === workFilterStorageKey('account-2', 'room-a'), false, 'Work filters are separated by account');
assert.equal(workFilterStorageKey('account-1', 'room-a') === workFilterStorageKey('account-1', 'room-b'), false, 'Work filters are separated by room');
assert.notEqual(workActivityReviewKey('account-1', 'room-a'), workActivityReviewKey('account-2', 'room-a'), 'review cursors are separated by account');
assert.notEqual(workActivityReviewKey('account-1', 'room-a'), workActivityReviewKey('account-1', 'room-b'), 'review cursors are separated by room');
assert.equal(parseActivityCursor('81'), 81);
assert.equal(parseActivityCursor('invalid'), 0);
assert.equal(parseActivityCursor('9007199254740992'), 0, 'unsafe cursors are ignored');
assert.equal(isActivityCursorAhead('activity_cursor_ahead'), true, 'only the typed server cursor error enables the explicit reset action');
assert.equal(isActivityCursorAhead('invalid_input'), false, 'other activity errors never offer a review reset');
assert.match(sourceJournalGapMessage({ count: 2, fromCursor: 4, toCursor: 5, activityCursor: 9 }) || '', /recorded 2 dropped events, spanning source cursors 4–5/);
assert.equal(sourceJournalGapMessage(null), null);
assert.deepEqual(parseWorkFilter('[]'), [], 'an empty saved Work selection remains intentional');
assert.equal(parseWorkFilter('invalid'), null, 'malformed saved filters are ignored');
assert.equal(includeDoneForWorkFilter(true, true, 'unread'), true, 'Unread includes matching Done sessions in Notes');
assert.equal(includeDoneForWorkFilter(true, true, 'needs-you'), true, 'Needs you includes matching Done sessions in Notes');
assert.equal(includeDoneForWorkFilter(true, true, 'all'), false, 'the normal Notes finished-card rule remains under All');
assert.equal(includeDoneForWorkFilter(true, false, 'unread'), false, 'other rooms keep the normal Notes finished-card rule');
assert.deepEqual(visibleWorkSessions(
  [{ cardId: 'todo' }, { cardId: 'done' }, { cardId: 'archived' }, { cardId: 'deleted' }],
  [{ id: 'todo' }, { id: 'done' }, { id: 'archived', archivedAt: '2026-10-27T00:00:00Z' }],
), [{ cardId: 'todo' }, { cardId: 'done' }], 'toolbar targets include Done cards and exclude archived or missing cards');
const lanes = boardColumns(stages, WORK_BOARD_LABELS);
const workCards = stages.map((stage, index) => ({ id: `work-${index}`, labels: [stage.id], archivedAt: null, draft: false }));
assert.deepEqual(lanes.map((lane) => workCards.filter((card) => belongsToColumn(card as never, lane.status)).map((card) => card.id)), [['work-0'], ['work-1'], ['work-2'], ['work-3']], 'one session card appears in each Work lane');

console.log('Work UI request and target safety: all checks passed');
