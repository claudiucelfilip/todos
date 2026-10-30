import { WORKFLOW_LABELS } from '../../shared/workflow.mjs';
import { INBOX_FILTER } from './labels';
import type { Card, CardStatus, Label } from './types';
import { repeats, remindResting } from '../../shared/repeat.mjs';

export const REPEATING_COLUMN = 'repeating';
export const REPEAT_GROUPS = [
  { key: 'hour', name: 'Hourly' }, { key: 'day', name: 'Daily' },
  { key: 'weekday', name: 'Weekdays' }, { key: 'week', name: 'Weekly' },
  { key: 'month', name: 'Monthly' },
];
export const isRepeatingCard = (card: Card) => !!card.remindAt && repeats(card) && !remindResting(card) && !card.archivedAt && !card.draft;

export const DEFAULT_BOARD_LABELS = WORKFLOW_LABELS.map((l) => l.id);
export const WORK_BOARD_LABELS = ['work:todo', 'work:active', 'work:following', 'work:done'];

/** The Work room gets its lanes once; a saved selection always wins. */
export function initialBoardSelection(isWorkRoom: boolean, savedFilter: string[] | null, labels: Label[]): string[] | null {
  if (!isWorkRoom) return DEFAULT_BOARD_LABELS;
  if (savedFilter) return savedFilter;
  return WORK_BOARD_LABELS.every((id) => labels.some((label) => label.id === id)) ? WORK_BOARD_LABELS : null;
}

export function workflowColumn(key: string): CardStatus | null {
  return ['todo', 'doing', 'done'].includes(key) ? key as CardStatus : null;
}
export function boardColumns(labels: Label[], selected: string[]) {
  const ordered = [...WORKFLOW_LABELS.map((w) => labels.find((l) => l.id === w.id) ?? w),
    ...selected.flatMap((id) => {
      const label = labels.find((l) => l.id === id);
      return label && !DEFAULT_BOARD_LABELS.includes(id) ? [label] : [];
    })];
  const columns = ordered.filter((l) => selected.includes(l.id)).map((l) => ({
    status: l.id.startsWith('workflow:') ? l.id.slice(9) : l.id,
    label: l.name, labelId: l.id, empty: `No cards in ${l.name}.`,
  }));
  if (selected.includes(INBOX_FILTER)) columns.push({ status: INBOX_FILTER, label: 'Inbox', labelId: INBOX_FILTER, empty: 'No unlabelled cards.' });
  if (columns.length) columns.unshift({ status: REPEATING_COLUMN, label: 'Repeating', labelId: REPEATING_COLUMN, empty: 'Cards with repeating reminders appear here.' });
  return columns;
}
export function belongsToColumn(card: Card, key: string): boolean {
  if (card.archivedAt || card.draft) return false;
  if (key === REPEATING_COLUMN) return isRepeatingCard(card);
  if (isRepeatingCard(card)) return false;
  return key === INBOX_FILTER ? !card.labels.length : card.labels.includes(workflowColumn(key) ? `workflow:${key}` : key);
}
