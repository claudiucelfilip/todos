import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDropdownPresence } from '../hooks/useDropdownPresence';
import { menuPosition } from '../lib/menu-position';
import { isHttpUrl } from '../lib/labels';
import { sourceJournalGapMessage, type SourceJournalGap } from '../lib/work-activity';
import { usePopover } from './Labels';
import './ActivitySummary.css';

export interface ActivitySummaryItem {
  id: string;
  cursor: number;
  at: string;
  title?: string;
  summary?: string;
  text?: string;
  description?: string;
  cardId?: string;
  links?: { title?: string; url: string }[];
}

export interface ActivitySummaryFact {
  at?: string;
  cardId?: string;
  title?: string;
  text: string;
}

export interface ActivitySummaryResult {
  since: number;
  through: number;
  items: ActivitySummaryItem[];
  facts: ActivitySummaryFact[];
  summary?: string;
  summarySource: 'ai' | 'deterministic';
  truncated?: boolean;
  itemsTruncated?: boolean;
}

interface Props {
  count: number;
  loading?: boolean;
  error?: string;
  items: ActivitySummaryItem[];
  since: number;
  through: number;
  truncated?: boolean;
  cursorAhead?: boolean;
  onResetReviewPoint?(): void;
  sourceJournalGap?: SourceJournalGap | null;
  hasMore?: boolean;
  busy?: boolean;
  result?: ActivitySummaryResult | null;
  onCatchUp(ai: boolean, through: number): void;
  onLoadMore(through: number, since: number): Promise<{ items: ActivitySummaryItem[]; hasMore: boolean }>;
  onMarkReviewed(through: number): void;
  onReviewEarlier?(): void;
}

const validLink = (value: string) => {
  if (!isHttpUrl(value)) return false;
  try { const url = new URL(value); return !url.username && !url.password; } catch { return false; }
};
const dateLabel = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const excerpt = (value?: string) => (value || '').replace(/\s+/g, ' ').trim();

export default function ActivitySummary({ count, loading, error, items, since, through, truncated, cursorAhead, onResetReviewPoint, sourceJournalGap, hasMore, busy, result, onCatchUp, onLoadMore, onMarkReviewed, onReviewEarlier }: Props) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<{ count: number; items: ActivitySummaryItem[]; since: number; through: number; truncated?: boolean; hasMore?: boolean; sourceJournalGap?: SourceJournalGap | null } | null>(null);
  const presence = useDropdownPresence(open);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const onPageLoaded = useCallback((pageThrough: number, pageItems: ActivitySummaryItem[], pageHasMore: boolean) => {
    setSnapshot((current) => {
      if (!current || current.through !== pageThrough) return current;
      const seen = new Set(current.items.map((item) => item.cursor));
      const nextItems = [...current.items, ...pageItems.filter((item) => !seen.has(item.cursor))];
      return { ...current, count: nextItems.length, items: nextItems, hasMore: pageHasMore };
    });
  }, []);
  useEffect(() => {
    if (!open) { setSnapshot(null); return; }
    if (!snapshot || loading || snapshot.count === 0) setSnapshot({ count, items, since, through, truncated, hasMore, sourceJournalGap });
  }, [open, snapshot, loading, count, items, since, through, truncated, hasMore, sourceJournalGap]);
  return <div className="activity-summary-anchor">
    <button ref={trigger} type="button" className="activity-summary-trigger label-filter-btn" aria-label={`Since you left${count > 0 ? ` ${count}` : ''}`} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <span className="activity-summary-label-wide" aria-hidden="true">Since you left</span><span className="activity-summary-label-compact" aria-hidden="true">Catch up</span>{count > 0 && <span className="activity-summary-count" aria-hidden="true">{count}{truncated || hasMore ? '+' : ''}</span>}
    </button>
    {presence.mounted && createPortal(<ActivitySummaryPopup
      count={snapshot?.count ?? count} loading={loading} error={error} cursorAhead={cursorAhead} onResetReviewPoint={onResetReviewPoint} sourceJournalGap={snapshot ? snapshot.sourceJournalGap : sourceJournalGap} items={snapshot?.items ?? items} since={snapshot?.since ?? since} through={snapshot?.through ?? through} truncated={snapshot?.truncated ?? truncated} hasMore={snapshot?.hasMore ?? hasMore}
      busy={busy} result={result} onCatchUp={onCatchUp} onMarkReviewed={onMarkReviewed} onReviewEarlier={onReviewEarlier}
      onLoadMore={onLoadMore}
      onPageLoaded={onPageLoaded}
      onClose={close} closing={presence.closing} trigger={trigger}
    />, document.querySelector('.app') ?? document.body)}
  </div>;
}

function ActivitySummaryPopup({
  count, loading, error, cursorAhead, onResetReviewPoint, sourceJournalGap, items, since, through, truncated, hasMore, busy, result, onCatchUp, onLoadMore, onPageLoaded, onMarkReviewed, onReviewEarlier, onClose, closing, trigger,
}: Props & { onClose(): void; onPageLoaded(through: number, items: ActivitySummaryItem[], hasMore: boolean): void; closing: boolean; trigger: React.RefObject<HTMLButtonElement> }) {
  const popup = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<React.CSSProperties>({ visibility: 'hidden' });
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState('');
  const onPopoverKeyDown = usePopover(popup, trigger, onClose);

  useLayoutEffect(() => {
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const menu = popup.current;
      if (!anchor || !menu) return;
      const bounds = menuPosition(anchor, { width: menu.offsetWidth, height: menu.offsetHeight });
      setPosition({ position: 'fixed', top: bounds.top, left: bounds.left, width: Math.min(440, bounds.maxWidth), maxHeight: Math.min(560, bounds.maxHeight), visibility: 'visible' });
    };
    place();
    const observer = popup.current ? new ResizeObserver(place) : null;
    if (popup.current) observer?.observe(popup.current);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
    };
  }, [trigger]);

  useEffect(() => {
    if (position.visibility === 'visible') requestAnimationFrame(() => closeButton.current?.focus());
  }, [position.visibility]);

  const rows = items;
  const facts = result?.facts ?? [];
  const canReview = through > 0 && (count > 0 || !!truncated) && !hasMore;
  const loadMore = async () => {
    if (!hasMore || loadingMore) return;
    const lastCursor = rows[rows.length - 1]?.cursor ?? since;
    setLoadingMore(true); setPageError('');
    try {
      const page = await onLoadMore(through, lastCursor);
      if (!page.items.length && page.hasMore) throw new Error('No more activity was returned. Refresh and try again.');
      onPageLoaded(through, page.items, page.hasMore);
    } catch (cause) { setPageError((cause as Error).message); }
    finally { setLoadingMore(false); }
  };
  const onBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || popup.current?.contains(next) || trigger.current?.contains(next)) return;
    onClose();
  };

  return <section ref={popup} className="label-pop activity-summary-pop" role="dialog" aria-label="Since you left" aria-hidden={closing || undefined} data-closing={closing || undefined} data-theme="tint-dark" data-panel="ink" onKeyDown={onPopoverKeyDown} onBlur={onBlur} style={position}>
    <header className="activity-summary-head"><div><span className="activity-summary-kicker">ACTIVITY REVIEW</span><h2>Since your last review</h2></div><button ref={closeButton} type="button" aria-label="Close activity summary" onClick={() => { onClose(); trigger.current?.focus(); }}>×</button></header>
    <div className="activity-summary-body">
      {loading && <p className="activity-summary-status" role="status">Loading recorded activity…</p>}
      {error && <div className="activity-summary-error" role="alert"><p>{error}</p>{cursorAhead && <button type="button" onClick={onResetReviewPoint}>Reset review point and show available history</button>}</div>}
      {pageError && <p className="activity-summary-error" role="alert">{pageError}</p>}
      {truncated && <p className="activity-summary-warning">Older activity has expired; this view shows the retained updates.</p>}
      {sourceJournalGapMessage(sourceJournalGap) && <p className="activity-summary-warning">{sourceJournalGapMessage(sourceJournalGap)}</p>}
      {hasMore && <p className="activity-summary-warning">This list is limited. Catch-up covers the full retained range.</p>}
      {!loading && !error && count === 0 && <p className="activity-summary-status">{truncated ? 'No retained activity is available to show.' : 'No new activity since your last review.'}</p>}

      {count > 0 && <div className="activity-summary-actions">
        <button type="button" className="activity-summary-primary" disabled={busy || loading} onClick={() => onCatchUp(false, through)}>{busy ? 'Preparing…' : 'Review recorded changes'}</button>
        <button type="button" className="activity-summary-secondary" disabled={busy || loading} onClick={() => onCatchUp(true, through)}>{busy ? 'Preparing…' : 'Ask AI to summarize'}</button>
      </div>}

      {result && <section className="activity-summary-result" aria-live="polite">
        <h3>{result.summarySource === 'ai' ? 'AI summary' : result.summary ? 'Factual summary' : 'Recorded changes'}</h3>
        {result.summary && <p className="activity-summary-text">{result.summary}</p>}
        {!!facts.length && <ul className="activity-summary-facts">{facts.map((fact, index) => <li key={`${fact.cardId || 'activity'}-${fact.at}-${index}`}>
          <span>{fact.title || 'Update'}</span><p>{fact.text}</p>
          {fact.cardId && <a href={`#card/${encodeURIComponent(fact.cardId)}`} onClick={onClose}>Open card</a>}
        </li>)}</ul>}
        {result.summarySource === 'deterministic' && <p className="activity-summary-source">Factual summary based on captured activity; no AI summary was produced.</p>}
        {result.itemsTruncated && <p className="activity-summary-source">The summary uses a compact sample; the full captured activity is listed below.</p>}
      </section>}

      {(count > 0 || hasMore) && <section className="activity-summary-feed"><h3>Captured activity <span>{count}{truncated || hasMore ? '+' : ''}</span></h3>
        <ul>{[...rows].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.cursor - a.cursor).map((item) => <li key={item.id}>
          <div className="activity-summary-row-head"><strong>{item.title || 'Activity'}</strong><time dateTime={item.at}>{dateLabel(item.at)}</time></div>
          {item.description && <p className="activity-summary-description">{item.description}</p>}
          {(item.summary || item.text) && <p className="activity-summary-text">{excerpt(item.summary || item.text)}</p>}
          <div className="activity-summary-links">
            {item.cardId && <a href={`#card/${encodeURIComponent(item.cardId)}`} onClick={onClose}>Open card</a>}
            {item.links?.filter((link) => validLink(link.url)).map((link, index) => <a key={`${item.id}-link-${index}`} href={link.url} target="_blank" rel="noopener noreferrer">{link.title || link.url}</a>)}
          </div>
        </li>)}</ul>
        {hasMore && <button type="button" className="activity-summary-load-more" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading…' : 'Load more activity'}</button>}
      </section>}
    </div>
    <footer className="activity-summary-foot">
      <span>{count ? 'Replies remain unread until opened.' : 'Nothing new to review'}</span>
      <div className="activity-summary-review-actions">
        {since > 0 && onReviewEarlier && <button type="button" disabled={loading || busy} onClick={onReviewEarlier}>Review earlier activity</button>}
        <button type="button" disabled={!canReview || loading || busy} onClick={() => onMarkReviewed(through)}>Mark reviewed</button>
      </div>
    </footer>
  </section>;
}
