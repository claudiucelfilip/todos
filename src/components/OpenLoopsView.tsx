import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../hooks/useStore';
import { useWork, workRequest } from '../lib/work';
import { sync } from '../lib/sync-boot';
import { ago, loopStateLabel, loopsSummary, matchesLoop, type LoopRow, type LoopSession, type LoopsResponse } from '../lib/open-loops';
import './OpenLoopsView.css';

const sessionState = { working: 'Working', idle: 'Idle', blocked: 'Blocked', offline: 'Closed', unknown: 'Status unknown' };

interface Props {
  active: boolean;
  query: string;
  onOpenCard(id: string): void;
}
export default function OpenLoopsView({ active, query, onOpenCard }: Props) {
  const store = useStore();
  const work = useWork();
  const [data, setData] = useState<LoopsResponse | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [newItem, setNewItem] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const revision = useRef(0);

  const load = useCallback(async () => {
    const mine = ++revision.current;
    try {
      const next = await workRequest<LoopsResponse>(`/kanban/work/loops${showHidden ? '?hidden=1' : ''}`);
      if (revision.current !== mine) return;
      setData(next); setError(''); setNow(Date.now());
    } catch (cause) { if (revision.current === mine) setError((cause as Error).message || 'Could not load open loops.'); }
  }, [showHidden]);
  // The room's own cards are rows too, so a change to them refreshes the list.
  const cardsKey = useMemo(() => store.cards.reduce((key, card) => `${key}${card.archivedAt ? '' : card.id.slice(0, 4) + card.updatedAt}`, ''), [store.cards]);
  useEffect(() => { if (active) void load(); }, [active, load, work.sessions, cardsKey]);

  const act = async (id: string, task: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id); setError('');
    try { await task(); await load(); }
    catch (cause) { setError((cause as Error).message || 'That did not work. Try again.'); }
    finally { setBusy(null); }
  };
  const markSeen = (row: LoopRow) => act(row.id, () => work.markLooked(row.sessions.filter((session) => session.needsLook && !session.hidden).map((session) => session.cardId)));
  const rename = (row: LoopRow) => {
    const name = draftName.trim();
    setRenaming(null);
    if (name === row.name) return;
    void act(row.id, () => workRequest('/kanban/work/project', { key: row.id, name }));
  };
  const move = (session: LoopSession, key: string) => act(session.cardId, () => workRequest('/kanban/work/assign', { cardIds: [session.cardId], key }));
  const openInHerdr = (session: LoopSession) => act(session.cardId, () => work.openInHerdr(session.cardId, crypto.randomUUID(), session.openMode!));
  const addItem = () => {
    const title = newItem.trim();
    if (!title || busy) return;
    // The card is made on the server; pull it so it can be opened straight away.
    void act('add', async () => { await workRequest('/kanban/work/item', { title }); setNewItem(''); await sync.sync(); });
  };
  const finishItem = (row: LoopRow) => act(row.id, async () => { await workRequest('/kanban/work/item/done', { id: row.cardId }); await sync.sync(); });
  const openItem = async (id: string) => {
    if (!store.cards.some((card) => card.id === id)) await sync.sync();
    onOpenCard(id);
  };
  const toggle = (id: string) => setExpanded((old) => { const next = new Set(old); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  const rows = (data?.rows ?? []).filter((row) => matchesLoop(row, query)
    && (work.filter === 'all' || (work.filter === 'needs-you' ? row.state === 'look' : row.sessions.some((session) => session.unread > 0))));
  const projects = (data?.rows ?? []).filter((row) => row.kind === 'project' && !row.hidden);

  return <section className="loops-shell" hidden={!active} aria-label="Open loops" {...(active ? {} : { inert: '', 'aria-hidden': true })}>
    <div className="loops-view">
      <header className="loops-heading">
        <h2>Open loops</h2>
        <p className="loops-summary" role="status">{data ? loopsSummary(data.counts) : 'Loading…'}</p>
      </header>
      {error && <p className="loops-notice is-error" role="alert">{error} <button type="button" onClick={() => void load()}>Try again</button></p>}
      {data && !data.bridgeOnline && <p className="loops-notice" role="status">Herdr connection unavailable. This is the last saved state; live activity is unconfirmed.</p>}
      {!store.readOnly && <form className="loops-add" onSubmit={(event) => { event.preventDefault(); addItem(); }}>
        <input aria-label="Add something that is not a tab" placeholder="Add something that isn’t a tab…" value={newItem} maxLength={200} onChange={(event) => setNewItem(event.target.value)} />
        <button type="submit" disabled={!newItem.trim() || busy !== null}>{busy === 'add' ? 'Adding…' : 'Add'}</button>
      </form>}
      <div className="loops-scroll">
        <div className="loops-list">
          {rows.map((row) => {
            const open = expanded.has(row.id);
            const lead = row.sessions.find((session) => !session.hidden) ?? row.sessions[0];
            const visibleSessions = row.sessions.filter((session) => showHidden || !session.hidden);
            const agents = [...new Set(visibleSessions.map((session) => session.agent))].join(', ');
            return <article className={`loop-row is-${row.hidden ? 'hidden' : row.state}`} data-loop-id={row.id} data-loop-state={row.state} key={row.id}>
              <div className="loop-top">
                <span className="loop-state">{loopStateLabel(row)}</span>
                <span className="loop-meta">{agents && <span>{agents}</span>}<time dateTime={row.turnEndedAt || row.lastActivityAt}>{ago(row.turnEndedAt || row.lastActivityAt, now)}</time></span>
              </div>
              {renaming === row.id
                ? <input className="loop-rename" aria-label="Project name" autoFocus value={draftName} maxLength={80} onChange={(event) => setDraftName(event.target.value)}
                    onBlur={() => rename(row)} onKeyDown={(event) => { if (event.key === 'Enter') rename(row); if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); } }} />
                : <h3 className="loop-name">{row.name}</h3>}
              {row.what && <p className="loop-what">{row.what}</p>}
              {row.next && <p className="loop-next"><span className="loop-next-label">{row.nextLabel || 'Next'}</span>{row.next}</p>}
              <div className="loop-actions">
                {row.state === 'look' && !row.hidden && <button type="button" className="loop-seen" disabled={busy !== null} onClick={() => void markSeen(row)}>{busy === row.id ? 'Marking seen…' : 'Mark seen'}</button>}
                {row.kind === 'item' && row.cardId && !store.readOnly && <button type="button" className="loop-seen" disabled={busy !== null} onClick={() => void finishItem(row)}>{busy === row.id ? 'Finishing…' : 'Done'}</button>}
                {row.kind === 'item' && row.cardId && <button type="button" onClick={() => void openItem(row.cardId!)}>Open</button>}
                {row.kind === 'project' && lead && <button type="button" onClick={() => onOpenCard(lead.cardId)}>Read conversation</button>}
                {row.kind === 'project' && lead?.openEnabled && lead.openMode && <button type="button" disabled={busy !== null} onClick={() => void openInHerdr(lead)}>{lead.openMode === 'resume' ? 'Resume in Herdr' : 'Open in Herdr'}</button>}
                {row.kind === 'project' && <button type="button" className="loop-toggle" aria-expanded={open} aria-controls={`loop-sessions-${row.id}`} onClick={() => toggle(row.id)}>{visibleSessions.length} {visibleSessions.length === 1 ? 'session' : 'sessions'}</button>}
                {row.kind === 'project' && !row.hidden && <button type="button" className="loop-quiet-action" onClick={() => { setDraftName(row.name); setRenaming(row.id); }}>Rename</button>}
              </div>
              {row.kind === 'project' && <ul className="loop-sessions" id={`loop-sessions-${row.id}`} hidden={!open}>
                {visibleSessions.map((session) => <li key={session.cardId} className={session.needsLook ? 'is-look' : ''}>
                  <button type="button" className="loop-session-title" onClick={() => onOpenCard(session.cardId)}>{session.title || 'Untitled discussion'}</button>
                  <span className="loop-session-meta">{session.agent} in {session.workspace} / {session.tab}, {session.needsLook ? loopStateLabel({ state: 'look', lookKind: session.lookKind }).toLowerCase() : sessionState[session.state].toLowerCase()}, {ago(session.lastActivityAt, now)}{session.hidden ? ', hidden' : ''}</span>
                  <select className="loop-move" aria-label={`Move ${session.title} to another row`} value="" disabled={busy !== null} onChange={(event) => { if (event.target.value) void move(session, event.target.value); }}>
                    <option value="">Move to…</option>
                    {projects.filter((project) => project.id !== row.id).map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                    {row.sessions.length > 1 && <option value="own">Its own row</option>}
                  </select>
                </li>)}
              </ul>}
            </article>;
          })}
          {data && !rows.length && <div className="loops-empty"><h3>{query || work.filter !== 'all' ? 'Nothing matches' : 'Nothing open'}</h3><p>{query || work.filter !== 'all' ? 'Clear the search or the filter to see every loop.' : 'Finished tabs and things waiting on you will show up here.'}</p></div>}
        </div>
      </div>
      <footer className="loops-bottom">
        <span>{rows.length} {rows.length === 1 ? 'row' : 'rows'}</span>
        {data && (data.hiddenCount > 0 || showHidden) && <button type="button" className="loops-show-hidden" aria-pressed={showHidden} onClick={() => setShowHidden((value) => !value)}>{showHidden ? 'Hide empty and archived sessions' : `Show ${data.hiddenCount} hidden ${data.hiddenCount === 1 ? 'session' : 'sessions'}`}</button>}
      </footer>
    </div>
  </section>;
}
