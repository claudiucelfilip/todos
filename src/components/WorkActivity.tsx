import { useEffect, useRef, useState } from 'react';
import { currentAccount, currentRoom } from '../lib/account';
import { useStore } from '../hooks/useStore';
import type { ActivitySummaryItem } from './ActivitySummary';
import ActivitySummary from './ActivitySummary';
import { isActivityCursorAhead, parseActivityCursor, workActivityReviewKey, type WorkActivityFeed, type WorkCatchup } from '../lib/work-activity';
import { useWork } from '../lib/work';

async function workRequest<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? { credentials: 'same-origin' } : {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(typeof result?.error === 'string' ? result.error : `Activity request failed (${response.status})`) as Error & { status: number; code?: string };
    error.status = response.status;
    error.code = typeof result?.code === 'string' ? result.code : undefined;
    throw error;
  }
  return result as T;
}

function readReviewedCursor(key: string): { cursor: number; error?: string } {
  try { return { cursor: parseActivityCursor(localStorage.getItem(key)) }; }
  catch { return { cursor: 0, error: 'Browser storage could not be read; review progress may not persist.' }; }
}

function activityKind(type: string): string {
  if (type === 'transcript') return 'Conversation update';
  if (type === 'state') return 'Session status';
  if (type === 'session') return 'Session activity';
  return type.replaceAll(/[_-]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase());
}

function toActivityItem(item: WorkActivityFeed['items'][number], availableCards: Set<string>): ActivitySummaryItem {
  return {
    id: item.id,
    cursor: item.cursor,
    at: item.at,
    title: item.title || item.agent || 'Activity',
    summary: item.summary,
    text: item.text,
    description: [activityKind(item.type), item.agent, item.workspace, item.tab, item.fromState && item.toState ? `${item.fromState} → ${item.toState}` : ''].filter(Boolean).join(' · '),
    cardId: item.cardId && availableCards.has(item.cardId) ? item.cardId : undefined,
    links: item.links,
  };
}

export default function WorkActivity() {
  const work = useWork();
  const store = useStore();
  const account = currentAccount();
  const room = currentRoom();
  const scopeKey = `${account?.user || 'local'}:${room?.id || ''}`;
  const storageKey = workActivityReviewKey(account?.user || 'local', room?.id || 'personal');
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const [review, setReview] = useState<{ scope: string; cursor: number; ready: boolean }>({ scope: '', cursor: 0, ready: false });
  const [feedState, setFeedState] = useState<{ scope: string; value: WorkActivityFeed } | null>(null);
  const [resultState, setResultState] = useState<{ scope: string; value: WorkCatchup } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedError, setFeedError] = useState<{ message: string; code?: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [storageWarning, setStorageWarning] = useState('');

  useEffect(() => {
    const stored = readReviewedCursor(storageKey);
    setReview({ scope: scopeKey, cursor: stored.cursor, ready: true });
    setFeedState(null);
    setResultState(null);
    setLoading(true);
    setBusy(false);
    setFeedError(null);
    setActionError('');
    setStorageWarning(stored.error || '');
  }, [scopeKey, storageKey]);

  const reviewReady = review.scope === scopeKey && review.ready;
  const reviewedThrough = reviewReady ? review.cursor : 0;
  useEffect(() => {
    if (!work.roomWork || !reviewReady) return;
    let active = true;
    let localRevision = 0;
    const load = async () => {
      const revision = ++localRevision;
      try {
        const query = new URLSearchParams({ since: String(reviewedThrough), limit: '500' });
        const feed = await workRequest<WorkActivityFeed>(`/kanban/work/activity?${query}`);
        if (!active || scopeRef.current !== scopeKey || revision !== localRevision) return;
        setFeedState({ scope: scopeKey, value: feed });
        setFeedError(null);
      } catch (cause) {
        if (active && scopeRef.current === scopeKey && revision === localRevision) {
          const error = cause as Error & { code?: string };
          setFeedError({ message: error.message, code: error.code });
        }
      } finally {
        if (active && scopeRef.current === scopeKey && revision === localRevision) setLoading(false);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 30000);
    return () => { active = false; localRevision++; window.clearInterval(timer); };
  }, [work.roomWork, reviewReady, reviewedThrough, scopeKey]);

  const feed = feedState?.scope === scopeKey ? feedState.value : null;
  const availableCards = new Set(store.cards.map((card) => card.id));
  const resultStateValue = resultState?.scope === scopeKey ? resultState.value : null;
  const result: WorkCatchup | null = resultStateValue ? {
    ...resultStateValue,
    items: resultStateValue.items.map((item) => ({ ...item, cardId: item.cardId && availableCards.has(item.cardId) ? item.cardId : undefined })),
    facts: resultStateValue.facts.map((fact) => ({ ...fact, cardId: fact.cardId && availableCards.has(fact.cardId) ? fact.cardId : undefined })),
  } : null;
  const items = (feed?.items || []).map((item) => toActivityItem(item, availableCards));

  const catchUp = async (ai: boolean, through: number) => {
    if (!feed || busy || !items.length) return;
    const scope = scopeKey;
    if (through < reviewedThrough || through > feed.cursor) return;
    setBusy(true);
    setActionError('');
    setResultState(null);
    try {
      const body = { since: reviewedThrough, through, ...(ai ? { ai: true } : {}) };
      const result = await workRequest<WorkCatchup>('/kanban/work/catch-up', body);
      if (result.through !== through) throw new Error('Catch-up returned a different activity snapshot. Try again.');
      if (scopeRef.current === scope) setResultState({ scope, value: result });
    } catch (cause) {
      if (scopeRef.current === scope) setActionError((cause as Error).message);
    } finally {
      if (scopeRef.current === scope) setBusy(false);
    }
  };

  const markReviewed = (through: number) => {
    if (!feed || through < reviewedThrough || through > feed.cursor || scopeRef.current !== scopeKey) return;
    try { localStorage.setItem(storageKey, String(through)); }
    catch { setActionError('Could not save your review point. It was not changed.'); return; }
    setReview({ scope: scopeKey, cursor: through, ready: true });
    setFeedState(null);
    setResultState(null);
    setLoading(true);
    setFeedError(null);
    setActionError('');
  };

  const resetReviewPoint = () => {
    if (!isActivityCursorAhead(feedError?.code) || scopeRef.current !== scopeKey) return;
    try { localStorage.setItem(storageKey, '0'); }
    catch { setActionError('Could not save the reset review point. It was not changed.'); return; }
    setReview({ scope: scopeKey, cursor: 0, ready: true });
    setFeedState(null);
    setResultState(null);
    setLoading(true);
    setFeedError(null);
    setActionError('');
  };

  const reviewEarlier = () => {
    if (!reviewReady || reviewedThrough === 0 || scopeRef.current !== scopeKey) return;
    try { localStorage.setItem(storageKey, '0'); }
    catch { setActionError('Could not reopen earlier activity. Your review point was not changed.'); return; }
    setReview({ scope: scopeKey, cursor: 0, ready: true });
    setFeedState(null); setResultState(null); setLoading(true);
    setFeedError(null); setActionError('');
  };

  const loadMore = async (through: number, since: number) => {
    if (!feed || through > feed.cursor || since < reviewedThrough || since >= through) throw new Error('This activity snapshot is no longer available. Refresh and try again.');
    const query = new URLSearchParams({ since: String(since), through: String(through), limit: '500' });
    const page = await workRequest<WorkActivityFeed>(`/kanban/work/activity?${query}`);
    if (page.through !== through) throw new Error('Activity feed returned a different snapshot. Refresh and try again.');
    return { items: page.items.map((item) => toActivityItem(item, availableCards)), hasMore: page.hasMore };
  };

  if (!work.roomWork) return null;
  return <ActivitySummary
    count={items.length}
    loading={!reviewReady || loading}
    error={actionError || feedError?.message || storageWarning}
    cursorAhead={isActivityCursorAhead(feedError?.code)}
    onResetReviewPoint={resetReviewPoint}
    sourceJournalGap={feed?.sourceJournalGap}
    items={items}
    since={reviewedThrough}
    through={feed?.through || 0}
    truncated={feed?.truncated}
    hasMore={feed?.hasMore}
    busy={busy}
    result={result}
    onCatchUp={(ai, through) => void catchUp(ai, through)}
    onLoadMore={loadMore}
    onMarkReviewed={markReviewed}
    onReviewEarlier={reviewEarlier}
  />;
}
