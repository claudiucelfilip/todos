import type { WorkOpenMode, WorkStateName } from './work';

export type LoopState = 'look' | 'working' | 'waiting' | 'quiet';
export type LookKind = 'question' | 'result' | 'blocked';
export interface LoopSession {
  cardId: string;
  title: string;
  agent: string;
  workspace: string;
  tab: string;
  state: WorkStateName;
  needsLook: boolean;
  lookKind?: LookKind;
  unread: number;
  lastActivityAt: string;
  openEnabled: boolean;
  openMode: WorkOpenMode | null;
  hidden?: boolean;
}
export interface LoopRow {
  id: string;
  kind: 'project' | 'item';
  state: LoopState;
  name: string;
  lookKind?: LookKind;
  what: string;
  next: string;
  nextLabel?: 'Waiting on me' | 'Next' | 'Working on';
  summarySource: 'ai' | 'ai-stale' | 'latest' | 'card';
  lastActivityAt: string;
  turnEndedAt?: string;
  hidden?: boolean;
  cardId?: string;
  remindAt?: string;
  sessions: LoopSession[];
}
export interface LoopsResponse {
  rows: LoopRow[];
  counts: Record<LoopState, number>;
  hiddenCount: number;
  bridgeOnline: boolean;
  generatedAt: string;
}

export function loopStateLabel(row: Pick<LoopRow, 'state' | 'lookKind' | 'hidden'>): string {
  if (row.hidden) return 'Hidden';
  if (row.state === 'look') return row.lookKind === 'question' ? 'Asked you something' : row.lookKind === 'blocked' ? 'Blocked, needs you' : 'Finished, needs your look';
  return row.state === 'working' ? 'Working' : row.state === 'waiting' ? 'Waiting on me' : 'Quiet';
}

/** "just now", "12 min ago", "3 h ago", "yesterday", then a short date. */
export function ago(value: string, now = Date.now()): string {
  const then = Date.parse(value);
  if (!Number.isFinite(then)) return '';
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  if (minutes < 48 * 60) return 'yesterday';
  return new Date(then).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function loopsSummary(counts: Record<LoopState, number>): string {
  const parts = [
    counts.look && `${counts.look} ${counts.look === 1 ? 'needs' : 'need'} your look`,
    counts.working && `${counts.working} working`,
    counts.waiting && `${counts.waiting} waiting on you`,
    counts.quiet && `${counts.quiet} quiet`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Nothing open';
}

export function matchesLoop(row: LoopRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [row.name, row.what, row.next, ...row.sessions.flatMap((session) => [session.title, session.agent, session.workspace, session.tab])]
    .join(' ').toLowerCase().includes(needle);
}
