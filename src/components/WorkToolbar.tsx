import { useRef, useState } from 'react';
import { useStore } from '../hooks/useStore';
import { canAskSession, reuseRequestAttempt, targetDisabledReason, visibleWorkSessions, type RequestAttempt } from '../lib/work-helpers';
import { useWork } from '../lib/work';
import './WorkPanel.css';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'needs-you', label: 'Needs you' },
  { id: 'unread', label: 'Unread' },
] as const;

export default function WorkToolbar() {
  const work = useWork();
  const store = useStore();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const checkAttempt = useRef<RequestAttempt | null>(null);
  if (!work.roomWork) return null;

  const sessions = visibleWorkSessions(work.sessions, store.cards);
  const shown = sessions.filter((session) => work.filter === 'all' || (work.filter === 'needs-you' ? session.needsYou : session.unread > 0));
  const counts = {
    all: sessions.length,
    'needs-you': sessions.filter((session) => session.needsYou).length,
    unread: sessions.filter((session) => session.unread > 0).length,
  };
  const selectable = shown.filter(canAskSession);
  const selected = selectable.filter((session) => selectedIds.includes(session.cardId));
  const selectedKey = selected.map((session) => session.cardId).sort().join(',');
  const check = async () => {
    if (!selected.length || busy) return;
    const attempt = reuseRequestAttempt(checkAttempt.current, selectedKey);
    checkAttempt.current = attempt;
    setBusy(true); setError(''); setMessage('');
    try {
      const queued = await work.check(selected.map((session) => session.cardId), attempt.requestId);
      checkAttempt.current = null;
      setMessage(queued ? `${queued} update ${queued === 1 ? 'request' : 'requests'} queued.` : 'No new requests were queued.');
    }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };
  const toggle = (cardId: string, checked: boolean) => {
    setSelectedIds((ids) => checked ? [...new Set([...ids, cardId])] : ids.filter((id) => id !== cardId));
    setError(''); setMessage('');
  };

  return <div className="work-toolbar" aria-label="Work filters">
    <div className="work-filter-group" role="group" aria-label="Filter work sessions">
      {FILTERS.map((filter) => <button key={filter.id} type="button" className={`work-filter${work.filter === filter.id ? ' is-active' : ''}`} aria-pressed={work.filter === filter.id} onClick={() => work.setFilter(filter.id)}>
        {filter.label}<span>{counts[filter.id]}</span>
      </button>)}
    </div>
    <details className="work-targets">
      <summary>Choose sessions <span>{selected.length} selected</span></summary>
      <div className="work-target-list">
        <div className="work-target-actions"><button type="button" onClick={() => { setSelectedIds((ids) => [...new Set([...ids, ...selectable.map((session) => session.cardId)])]); setMessage(''); }}>Select filtered</button><button type="button" onClick={() => { setSelectedIds([]); checkAttempt.current = null; setMessage(''); }}>Clear</button></div>
        {shown.map((session) => {
          const reason = targetDisabledReason(session) || (session.askEnabled === false ? session.askDisabledReason || 'This session is not accepting requests.' : '');
          const enabled = canAskSession(session);
          return <label className={`work-target${enabled ? '' : ' is-disabled'}`} key={session.cardId} title={reason || undefined}>
            <input type="checkbox" checked={selectedIds.includes(session.cardId)} disabled={!enabled} onChange={(event) => toggle(session.cardId, event.target.checked)} />
            <span><strong>{session.agent}</strong> · {session.workspace} / {session.tab}{reason && <small>{reason}</small>}</span>
          </label>;
        })}
        {!shown.length && <p className="work-target-empty">No sessions match this filter.</p>}
      </div>
    </details>
    <div className="work-toolbar-status">
      <span className={`work-bridge${work.bridgeOnline ? ' online' : ''}`}><i aria-hidden="true" />{work.bridgeOnline ? 'Herdr connected' : 'Herdr offline'}</span>
      <button type="button" className="work-check-button" disabled={busy || !selected.length} onClick={() => void check()}>{busy ? 'Queueing…' : `Check updates${selected.length ? ` · ${selected.length}` : ''}`}</button>
    </div>
    {work.error && <p className="work-toolbar-error" role="status">{work.error}</p>}
    {error && <p className="work-toolbar-error" role="alert">{error}</p>}
    {message && <p className="work-toolbar-message" role="status">{message}</p>}
  </div>;
}
