import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { currentAccount, currentRoom } from '../lib/account';
import { useStore } from '../hooks/useStore';
import { useWork } from '../lib/work';
import { passesLabelFilter } from '../lib/labels';
import { stageOf } from '../../shared/workflow.mjs';
import { compareDiscussions, discussionTabKey, discussionTime, discussionWorkspaceKey, isHiddenByDefault, keptDiscussionsKey, lookLabel, parseKeptDiscussions, waiting, type DiscussionSession } from '../lib/discussions';
import './DiscussionsView.css';

const stateLabel = { working: 'Working', idle: 'Idle', blocked: 'Blocked', offline: 'Offline', unknown: 'Status unknown' };
const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Time unavailable';
function Arrow() { return <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 10h12m-5-5 5 5-5 5" stroke="currentColor" strokeWidth="2" /></svg>; }
function Bookmark() { return <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 3h10v14l-5-3-5 3V3Z" stroke="currentColor" strokeWidth="2" /></svg>; }

interface Props {
  active: boolean;
  query: string;
  onQueryChange(query: string): void;
  labelFilter: string[];
  onLabelFilterChange(ids: string[]): void;
  onOpenCard(id: string): void;
}
export default function DiscussionsView({ active, query, onQueryChange, labelFilter, onLabelFilterChange, onOpenCard }: Props) {
  const store = useStore();
  const work = useWork();
  const key = keptDiscussionsKey(currentAccount()?.user || 'local', currentRoom()?.id || 'personal');
  const [kept, setKept] = useState<Set<string>>(() => {
    try { return parseKeptDiscussions(localStorage.getItem(key)); } catch { return new Set(); }
  });
  const [source, setSource] = useState('all');
  const [queue, setQueue] = useState<string[] | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const initialSelection = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const expandRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingReveal = useRef<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const allSessions = useMemo<DiscussionSession[]>(() => {
    const cards = new Map(store.cards.filter(card => !card.archivedAt && !card.draft).map(card => [card.id, card]));
    return work.sessions.flatMap(session => {
      const card = cards.get(session.cardId);
      return card ? [{ ...session, title: card.title || session.title, stage: stageOf(card, store.labels)?.name || '' }] : [];
    });
  }, [work.sessions, store.cards, store.labels]);
  const hiddenCount = allSessions.filter(isHiddenByDefault).length;
  const sessions = useMemo(() => showHidden ? allSessions : allSessions.filter(session => !isHiddenByDefault(session)), [allSessions, showHidden]);
  const inSource = (session: DiscussionSession) => source === 'all' || source === 'kept' && kept.has(session.cardId)
    || source === `w:${discussionWorkspaceKey(session)}` || source === `t:${discussionTabKey(session)}`;
  const matches = (session: DiscussionSession) => [session.title, session.agent, session.workspace, session.tab, session.latestRequest, session.summary]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase());
  const cardsById = new Map(store.cards.map(card => [card.id, card]));
  const filtered = sessions.filter(session => inSource(session) && matches(session)
    && passesLabelFilter(cardsById.get(session.cardId)!, labelFilter)
    && (!queue || queue.includes(session.cardId))
    && (queue?.includes(session.cardId) || work.filter === 'all' || (work.filter === 'unread' ? session.unread > 0 : waiting(session))));
  const queueOrder = new Map(queue?.map((id, index) => [id, index]));
  const visible = filtered.sort(queue ? (a, b) => queueOrder.get(a.cardId)! - queueOrder.get(b.cardId)! : compareDiscussions);
  const unread = visible.filter(session => session.unread > 0).length;

  useEffect(() => {
    const onStorage = (event: StorageEvent) => { if (event.key === key) setKept(parseKeptDiscussions(event.newValue)); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);
  useEffect(() => {
    if (initialSelection.current || !sessions.length) return;
    initialSelection.current = true;
    setExpanded([...sessions].sort(compareDiscussions).find(session => session.unread > 0)?.cardId || null);
  }, [sessions]);
  useEffect(() => { setQueue(null); }, [work.filter, query, labelFilter]);
  useLayoutEffect(() => {
    if (!active || !expanded || pendingReveal.current !== expanded) return;
    pendingReveal.current = null;
    const button = expandRefs.current.get(expanded);
    const row = button?.closest<HTMLElement>('.discussion-row');
    const scroller = scrollRef.current;
    if (!row || !scroller) return;
    scroller.scrollTo({
      top: scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
    button?.focus({ preventScroll: true });
  }, [active, expanded]);

  const workspaces = new Map<string, { name: string; sessions: DiscussionSession[]; tabs: Map<string, { name: string; count: number }> }>();
  for (const session of sessions) {
    const workspaceKey = discussionWorkspaceKey(session);
    if (!workspaces.has(workspaceKey)) workspaces.set(workspaceKey, { name: session.workspace, sessions: [], tabs: new Map() });
    const workspace = workspaces.get(workspaceKey)!;
    workspace.sessions.push(session);
    const tabKey = discussionTabKey(session);
    const tab = workspace.tabs.get(tabKey);
    workspace.tabs.set(tabKey, { name: session.tab, count: (tab?.count || 0) + 1 });
  }
  const selectedSource = sessions.find(inSource);
  const sourceTitle = source === 'all' ? 'All discussions' : source === 'kept' ? 'Kept close'
    : selectedSource ? source.startsWith('t:') ? `${selectedSource.workspace} / ${selectedSource.tab}` : selectedSource.workspace : 'Selected source';
  const chooseSource = (next: string) => {
    setSource(next); setQueue(null); setExpanded(null); setNotice('');
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  const toggleKept = (id: string) => {
    const next = new Set(kept);
    if (next.has(id)) next.delete(id); else next.add(id);
    setKept(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); }
    catch { setFailed(true); setNotice('Kept for this visit only; browser storage is unavailable.'); }
  };
  const reveal = (id: string, focus = false) => requestAnimationFrame(() => {
    if (!activeRef.current) return;
    const button = expandRefs.current.get(id);
    button?.scrollIntoView({ block: 'nearest' });
    if (focus) button?.focus({ preventScroll: true });
  });
  const markLooked = async (session: DiscussionSession) => {
    if (busy) return;
    setBusy(session.cardId); setNotice(''); setFailed(false);
    try {
      await work.markLooked([session.cardId]);
      setNotice('Marked seen. Board stage unchanged.');
      reveal(session.cardId, true);
    } catch (cause) { setFailed(true); setNotice((cause as Error).message || 'Could not mark it seen. Try again.'); }
    finally { setBusy(null); }
  };
  const markRead = async (session: DiscussionSession) => {
    if (busy) return;
    setBusy(session.cardId); setNotice(''); setFailed(false);
    try {
      await work.markSeen(session.cardId, session.latestSeq);
      setNotice(kept.has(session.cardId) ? 'Replies marked read. This discussion stays in Kept close.' : 'Replies marked read. Board stage unchanged.');
      reveal(session.cardId, true);
    } catch (cause) { setFailed(true); setNotice((cause as Error).message || 'Could not mark replies read. Try again.'); }
    finally { setBusy(null); }
  };
  const readThrough = () => {
    if (queue) setQueue(null);
    else {
      const ids = visible.filter(session => session.unread > 0).map(session => session.cardId);
      setQueue(ids); setExpanded(ids[0] || null);
    }
    setNotice('');
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  const nextUnread = (id: string) => {
    const index = visible.findIndex(session => session.cardId === id);
    const next = [...visible.slice(index + 1), ...visible.slice(0, index)].find(session => session.unread > 0);
    if (next) { pendingReveal.current = next.cardId; setExpanded(next.cardId); setNotice(''); }
  };
  const sourceButton = (name: string, id: string, count: number, className = '') => <button key={id} type="button" className={`discussion-source ${className}`} aria-pressed={source === id} onClick={() => chooseSource(id)}><span>{name}</span><span className="discussion-count">{count}</span></button>;

  return <section className="discussions-shell" hidden={!active} aria-label="Discussions" {...(active ? {} : { inert: '', 'aria-hidden': true })}>
    <div className="discussions-view">
      <aside className="discussion-rail" aria-label="Discussion sources">
        <h2>Discussions</h2>
        <nav className="discussion-sources" aria-label="Browse discussions">
          {sourceButton('All discussions', 'all', sessions.length)}
          {sourceButton('Kept close', 'kept', sessions.filter(session => kept.has(session.cardId)).length)}
          <div className="discussion-rail-label">Herdr sources</div>
          {[...workspaces].map(([id, workspace]) => <div className="discussion-workspace" key={id}>
            {sourceButton(workspace.name, `w:${id}`, workspace.sessions.length, 'discussion-workspace-button')}
            <div className="discussion-tabs">{[...workspace.tabs].map(([id, tab]) => sourceButton(tab.name, `t:${id}`, tab.count))}</div>
          </div>)}
        </nav>
        <p className="discussion-local-note">Kept close is personal to this account and room on this device.</p>
      </aside>
      <section className="discussion-main" aria-label="Discussion list">
        <header className="discussion-heading">
          <div className="discussion-heading-top"><div><p className="discussion-eyebrow">{queue ? 'Read through' : 'Pick up a discussion'}</p><h2>{sourceTitle}</h2></div>
            <button type="button" className="discussion-read-through" disabled={!queue && unread === 0} onClick={readThrough}>{queue ? 'Exit read-through' : <>Read unread <span>{unread}</span><Arrow /></>}</button>
          </div>
          <div className="discussion-tools"><label className="discussion-find"><span className="discussion-search-icon" aria-hidden="true">⌕</span><input type="search" aria-label="Find a discussion in this view" placeholder="Find a discussion…" value={query} onChange={event => onQueryChange(event.target.value)} /></label><span className="discussion-order">{queue ? 'Your place stays until you move on' : 'Unread first · latest reply'}</span></div>
        </header>
        {(work.error || notice) && <div className={`discussion-notice${work.error || failed ? ' is-error' : ''}`} role={work.error || failed ? 'alert' : 'status'}>{work.error || notice}{work.error && <button type="button" onClick={() => void work.refresh()}>Try again</button>}</div>}
        {!work.bridgeOnline && !work.loading && <p className="discussion-offline" role="status">Herdr connection unavailable. Showing saved conversations; live activity is unconfirmed.</p>}
        <div className="discussion-scroll" ref={scrollRef}>
          <div className="discussion-list">
            {visible.map(session => {
              const open = expanded === session.cardId;
              const isKept = kept.has(session.cardId);
              const identity = `${session.title} · ${session.agent} · ${session.workspace} / ${session.tab} · ${session.cardId.slice(-6)}`;
              return <article className={`discussion-row${open ? ' is-expanded' : ''}${session.unread > 0 ? ' is-unread' : ''}`} data-discussion-id={session.cardId} key={session.cardId}>
                <div className="discussion-row-top"><button type="button" className="discussion-expand" ref={node => { if (node) expandRefs.current.set(session.cardId, node); else expandRefs.current.delete(session.cardId); }} aria-expanded={open} aria-controls={`discussion-excerpt-${session.cardId}`} onClick={() => setExpanded(open ? null : session.cardId)}>
                  <span className="discussion-row-context"><span>{session.workspace} / {session.tab}</span><span>{session.agent} <span className="discussion-session-id">· {session.cardId.slice(-6)}</span></span></span>
                  <span className="discussion-row-title">{session.title || 'Untitled discussion'}</span><span className="discussion-row-summary">{session.summary || (session.transcriptAvailable ? 'No captured reply yet.' : 'No captured conversation available.')}</span>
                </button><button type="button" className={`discussion-keep${isKept ? ' is-kept' : ''}`} aria-pressed={isKept} aria-label={`${isKept ? 'Remove from kept close' : 'Keep close'}: ${identity}`} title={isKept ? 'Remove from kept close' : 'Keep close'} onClick={() => toggleKept(session.cardId)}><Bookmark /></button></div>
                <div className="discussion-row-meta"><span className="discussion-reply-state">{session.unread > 0 && <i aria-hidden="true" />}{session.unread > 0 ? `${session.unread} unread ${session.unread === 1 ? 'reply' : 'replies'}` : 'Read'}</span>{session.needsLook ? <span className="discussion-attention discussion-look">{lookLabel(session)}</span> : session.needsYou && <span className="discussion-attention">Needs your attention</span>}<time dateTime={discussionTime(session)}>{formatTime(discussionTime(session))}</time><span>{stateLabel[session.state] || 'Status unknown'}</span>{session.stage && <span className="discussion-stage">{session.stage}</span>}</div>
                <section className="discussion-excerpt" id={`discussion-excerpt-${session.cardId}`} hidden={!open} aria-label="Latest captured messages">
                  <div className="discussion-message discussion-request"><h3>Your latest request</h3><p>{session.latestRequest || 'No request captured.'}</p></div><div className="discussion-message discussion-reply"><h3>Latest captured reply</h3><p>{session.summary || 'No reply captured.'}</p></div>
                  <div className="discussion-row-actions"><button type="button" className="discussion-conversation" onClick={() => onOpenCard(session.cardId)}>Read conversation <Arrow /></button>{session.needsLook && <button type="button" className="discussion-mark discussion-mark-seen" disabled={busy !== null} onClick={() => void markLooked(session)}>{busy === session.cardId ? 'Marking seen…' : 'Mark seen'}</button>}{session.unread > 0 ? <button type="button" className="discussion-mark" disabled={busy !== null} onClick={() => void markRead(session)}>{busy === session.cardId ? 'Marking read…' : session.unread === 1 ? 'Mark reply read' : `Mark all ${session.unread} replies read`}</button> : <span className="discussion-read-confirmation">No unread replies</span>}{queue && <button type="button" className="discussion-next" disabled={!visible.some(item => item.cardId !== session.cardId && item.unread > 0)} onClick={() => nextUnread(session.cardId)}>Next unread <Arrow /></button>}</div>
                </section>
              </article>;
            })}
            {!visible.length && <div className="discussion-empty"><h3>{work.loading ? 'Loading discussions…' : query ? 'No matching discussions' : source === 'kept' ? 'Keep a few discussions close' : queue ? 'No discussions left in this reading queue' : 'No discussions here'}</h3><p>{source === 'kept' ? 'Use the bookmark beside a discussion to give yourself a short list to return to.' : 'Choose another source or clear the filters to continue.'}</p>{!work.loading && <button type="button" onClick={() => { onQueryChange(''); onLabelFilterChange([]); work.setFilter('all'); chooseSource('all'); }}>Show all discussions</button>}</div>}
          </div>
        </div>
        <footer className="discussion-bottom"><span>{visible.length} {visible.length === 1 ? 'discussion' : 'discussions'}{queue ? ` · ${unread} with unread replies` : ''}</span>{hiddenCount > 0 || showHidden ? <button type="button" className="discussion-show-hidden" aria-pressed={showHidden} onClick={() => setShowHidden(value => !value)}>{showHidden ? 'Hide empty sessions' : `Show ${hiddenCount} empty ${hiddenCount === 1 ? 'session' : 'sessions'}`}</button> : <span>{queue ? 'Reading does not change your Board stage' : 'Saved conversations stay available when Herdr is offline'}</span>}</footer>
      </section>
    </div>
  </section>;
}
