import { useRef, useState } from 'react';
import { useStore } from '../hooks/useStore';
import { canAskSession, reuseRequestAttempt, targetDisabledReason, visibleWorkSessions, type RequestAttempt } from '../lib/work-helpers';
import { useWork } from '../lib/work';
import ActivityToolbar from './ActivityToolbar';
import WorkActivity from './WorkActivity';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'needs-you', label: 'Needs attention' },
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
  const shown = sessions.filter((session) => work.filter === 'all' || (work.filter === 'needs-you' ? session.needsYou || !!session.needsLook : session.unread > 0));
  const counts = {
    all: sessions.length,
    'needs-you': sessions.filter((session) => session.needsYou || session.needsLook).length,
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
  const byId = new Map(store.cards.map((card) => [card.id, card]));
  return <ActivityToolbar
    filters={FILTERS.map((filter) => ({ ...filter, count: counts[filter.id] }))}
    activeFilter={work.filter}
    onFilterChange={(id) => work.setFilter(id as typeof work.filter)}
    items={shown.map((session) => ({
      id: session.cardId,
      title: byId.get(session.cardId)?.title || session.title || 'Untitled card',
      description: `${session.agent} · ${session.workspace} / ${session.tab}`,
      disabledReason: targetDisabledReason(session) || (session.askEnabled === false ? session.askDisabledReason || 'This connection is not accepting requests.' : undefined),
    }))}
    selectedIds={selected.map((session) => session.cardId)}
    onSelectionChange={(ids) => { setSelectedIds(ids); setError(''); setMessage(''); }}
    actionLabel={`Check updates${selected.length ? ` · ${selected.length}` : ''}`}
    actionDisabled={!selected.length}
    busy={busy}
    onAction={() => void check()}
    status={!work.bridgeOnline ? 'Connections offline' : undefined}
    error={error || work.error}
    message={message}
    activitySummary={<WorkActivity />}
  />;
}
