export interface WorkActivityItem {
  cursor: number;
  id: string;
  at: string;
  type: string;
  cardId?: string;
  sourceId?: string;
  title?: string;
  agent?: string;
  workspace?: string;
  tab?: string;
  summary?: string;
  text?: string;
  kind?: string;
  needsYou?: boolean;
  links?: { title?: string; url: string }[];
  fromState?: string;
  toState?: string;
}

export interface WorkActivityFeed {
  since: number;
  through: number;
  cursor: number;
  firstCursor: number;
  truncated: boolean;
  sourceJournalGap?: SourceJournalGap | null;
  hasMore: boolean;
  items: WorkActivityItem[];
}

export interface WorkActivityFact {
  at?: string;
  cardId?: string;
  title?: string;
  text: string;
}

export interface SourceJournalGap {
  count: number;
  fromCursor: number;
  toCursor: number;
  activityCursor: number;
}

export interface WorkCatchup extends WorkActivityFeed {
  itemsTruncated?: boolean;
  facts: WorkActivityFact[];
  summary?: string;
  summarySource: 'ai' | 'deterministic';
}

export function workActivityReviewKey(username: string, roomId: string): string {
  return `todos:activity-reviewed:${encodeURIComponent(username)}:${encodeURIComponent(roomId)}`;
}

export function parseActivityCursor(value: string | null): number {
  if (value == null || !/^\d+$/.test(value)) return 0;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
}

export function sourceJournalGapMessage(gap?: SourceJournalGap | null): string | null {
  if (!gap || !Number.isSafeInteger(gap.count) || gap.count < 1) return null;
  return `Herdr’s local activity journal recorded ${gap.count} dropped event${gap.count === 1 ? '' : 's'}, spanning source cursors ${gap.fromCursor}–${gap.toCursor}. Summaries use only events that were captured.`;
}

export function isActivityCursorAhead(code?: string): boolean {
  return code === 'activity_cursor_ahead';
}
