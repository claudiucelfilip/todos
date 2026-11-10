import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Card } from '../lib/types';
import { askDisabledReason, canAskSession, newWorkRequestId, reuseRequestAttempt, workOpenAction, workOpenRequestNotice, type RequestAttempt } from '../lib/work-helpers';
import { useWork, type WorkCommand } from '../lib/work';
import { isHttpUrl } from '../lib/labels';
import { stripMd } from '../../shared/notes.mjs';
import { linkify } from '../lib/linkify';
import './WorkPanel.css';

const stateLabel = (state: string) => ({ working: 'Working', idle: 'Idle', blocked: 'Blocked', offline: 'Offline', unknown: 'Status unknown' }[state] || 'Status unknown');
const timeLabel = (value?: string) => value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Not checked yet';
const safeWorkLink = (value: string) => {
  if (!isHttpUrl(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
};
function commandStatus(command: WorkCommand): string {
  if (command.kind === 'ask') return command.status === 'sent' ? 'Delivered to original discussion' : command.status;
  if (command.status === 'sent') {
    if (command.outcome === 'focused') return 'Focused in Herdr';
    if (command.outcome === 'resumed') return 'Resumed in Herdr';
    return 'Sent to Herdr; awaiting confirmation';
  }
  return command.status === 'queued' ? 'Queued for Herdr' : command.status;
}
export function WorkCardStatus({ cardId, readOnly = false }: { cardId: string; readOnly?: boolean }) {
  const work = useWork();
  const { roomWork, sessions } = work;
  const session = sessions.find((item) => item.cardId === cardId);
  const openAttempt = useRef<RequestAttempt | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const [now, setNow] = useState(Date.now);
  const openRequest = session?.latestOpenRequest;
  const pendingOpen = openRequest?.status === 'queued' || openRequest?.status === 'claimed';
  useEffect(() => {
    setNow(Date.now());
    if (!openRequest?.finishedAt || ['queued', 'claimed'].includes(openRequest.status)) return;
    const remaining = Date.parse(openRequest.finishedAt) + 5_000 - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), remaining + 1);
    return () => window.clearTimeout(timer);
  }, [openRequest?.requestId, openRequest?.status, openRequest?.finishedAt]);
  useEffect(() => {
    if (openAttempt.current?.requestId !== openRequest?.requestId) return;
    openAttempt.current = null;
    setOpenError('');
  }, [openRequest?.requestId]);
  if (!roomWork || !session) return null;
  const openAction = workOpenAction(session);
  const openNotice = workOpenRequestNotice(openRequest, now);
  const preview = session.summary ? stripMd(session.summary).replace(/\s+/g, ' ').slice(0, 90) : '';
  const openMode = openAction.mode;
  const openDiscussion = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!openAction.enabled || !openMode || opening || pendingOpen) return;
    const attempt = reuseRequestAttempt(openAttempt.current, `open:${cardId}:${openMode}`, newWorkRequestId);
    openAttempt.current = attempt;
    setOpening(true);
    setOpenError('');
    try {
      await work.openInHerdr(cardId, attempt.requestId, openMode);
      openAttempt.current = null;
    } catch (cause) { setOpenError((cause as Error).message); }
    finally { setOpening(false); }
  };
  return <span className={`work-card-state${session.needsYou || session.needsLook ? ' needs-you' : ''}`} title={`${session.agent} · ${stateLabel(session.state)}${session.unread ? ` · ${session.unread} unread` : ''}`}>
    <span className="work-card-dot" aria-hidden="true" />
    <strong className="work-card-agent">{session.agent}</strong>
    <span>{stateLabel(session.state)}</span>
    {session.needsLook ? <span>Needs your look</span> : session.needsYou && <span>Needs attention</span>}
    {session.unread > 0 && <span className="work-card-unread">{session.unread} unread</span>}
    {preview && <span className="work-card-preview" title={preview}>{preview}</span>}
    {!readOnly && openAction.enabled && openMode && <button type="button" className="work-card-open" onPointerDown={(event) => event.stopPropagation()} onClick={openDiscussion} disabled={opening || pendingOpen} aria-label={`${openAction.label}: ${session.title || session.agent}`} title={openMode === 'resume' ? 'Resume this session in Herdr' : 'Open this session in Herdr'}>{opening || pendingOpen ? 'Opening…' : openMode === 'resume' ? 'Resume' : 'Open'}</button>}
    {openNotice && <span className="work-card-open-queued">{openNotice}</span>}
    {openError && <span className="work-card-open-error" role="alert">{openError}</span>}
    <span className="sr-only" aria-live="polite">{openNotice}</span>
  </span>;
}

export default function WorkPanel({ card }: { card: Card }) {
  const work = useWork();
  const session = work.sessions.find((item) => item.cardId === card.id);
  const cached = work.cachedConversation(card.id);
  const pendingOpen = session?.latestOpenRequest?.status === 'queued' || session?.latestOpenRequest?.status === 'claimed';
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const askAttempt = useRef<RequestAttempt | null>(null);
  const openAttempt = useRef<RequestAttempt | null>(null);
  const historyScrollRef = useRef<HTMLDivElement | null>(null);
  const events = cached?.events ?? [];
  const latestDisplayedSeq = useMemo(() => events.reduce((max, event) => Math.max(max, event.seq), 0), [events]);

  useLayoutEffect(() => {
    const scroller = historyScrollRef.current;
    if (!scroller) return;
    const outer = scroller.closest<HTMLElement>('.dt-scroll');
    const footer = outer?.parentElement?.querySelector<HTMLElement>(':scope > .dt-foot');
    const revealLatest = () => {
      const footerHeight = Math.ceil(footer?.getBoundingClientRect().height || 0);
      scroller.style.setProperty('--work-footer-height', `${footerHeight}px`);
      const focused = document.activeElement;
      if (focused && outer?.contains(focused) && focused.matches('input, textarea, [contenteditable="true"]')) return;
      scroller.scrollTop = scroller.scrollHeight;
      if (!outer) return;
      const bottom = Math.min(outer.getBoundingClientRect().bottom, footerHeight ? footer!.getBoundingClientRect().top : Infinity);
      const overlap = scroller.getBoundingClientRect().bottom - bottom;
      if (overlap > 0) outer.scrollTop += Math.ceil(overlap);
    };
    revealLatest();
    const observer = new ResizeObserver(revealLatest);
    observer.observe(scroller);
    if (outer) observer.observe(outer);
    if (footer) observer.observe(footer);
    return () => observer.disconnect();
  }, [card.id, latestDisplayedSeq]);

  useEffect(() => {
    if (!session) return;
    let live = true;
    const load = async () => {
      try { await work.conversation(card.id, true); if (live) setError(''); }
      catch (cause) { if (live) setError((cause as Error).message); }
    };
    void load();
    const timer = window.setInterval(() => void load(), 20000);
    return () => { live = false; window.clearInterval(timer); };
  }, [card.id, !!session, session?.latestOpenRequest?.requestId, session?.latestOpenRequest?.status, work.conversation]);

  if (!work.roomWork || !session) return null;
  const run = async (task: () => Promise<unknown>, success: string) => {
    setBusy(true); setError(''); setNotice('');
    try { await task(); setNotice(success); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!message.trim() || busy) return;
    const text = message.trim();
    if (!canAskSession(session)) { setError(askDisabledReason(session) || 'This session cannot accept requests.'); return; }
    const attempt = reuseRequestAttempt(askAttempt.current, `${card.id}\n${text}`);
    askAttempt.current = attempt;
    setBusy(true); setError(''); setNotice('');
    void work.ask(card.id, text, attempt.requestId).then(() => {
      askAttempt.current = null;
      setMessage('');
      setNotice('Request queued for this session.');
    }).catch((cause) => {
      setError((cause as Error).message);
    }).finally(() => setBusy(false));
  };
  const open = () => {
    if (busy || pendingOpen) return;
    const openAction = workOpenAction(session);
    if (!openAction.enabled || !openAction.mode) { setError(openAction.reason); return; }
    const mode = openAction.mode;
    const attempt = reuseRequestAttempt(openAttempt.current, `open:${card.id}:${mode}`);
    openAttempt.current = attempt;
    setBusy(true); setError(''); setNotice('');
    void work.openInHerdr(card.id, attempt.requestId, mode).then(() => {
      openAttempt.current = null;
    }).catch((cause) => {
      setError((cause as Error).message);
    }).finally(() => setBusy(false));
  };
  const commands = (cached?.commands ?? []).filter(command =>
    command.kind !== 'open' || command.status !== 'sent' || !command.outcome);
  const openAction = workOpenAction(session);
  const openReason = openAction.reason;
  const askReason = askDisabledReason(session);

  return <section className="work-panel" aria-label="Card activity">
    <header className="work-panel-head">
      <div className="work-panel-title"><h3>Activity</h3></div>
      <div className={`work-connection${session.connected ? ' online' : ''}`}><span aria-hidden="true" />{session.connected ? 'Connected' : 'Disconnected'}</div>
    </header>
    <div className="work-session-meta">
      <span>Herdr · <strong>{session.agent}</strong> · {session.workspace} / {session.tab}</span>
      <span>{stateLabel(session.state)} · {session.lastCheckRequestedAt ? `updates requested ${timeLabel(session.lastCheckRequestedAt)}` : 'no updates requested'}</span>
    </div>
    <details className="work-connection-details">
      <summary>Connection details</summary>
      <dl>
        <dt>Source ID</dt><dd><code>{session.sourceId}</code></dd>
        {session.identity.paneId && <><dt>Pane ID</dt><dd><code>{session.identity.paneId}</code></dd></>}
        {session.identity.terminalId && <><dt>Terminal ID</dt><dd><code>{session.identity.terminalId}</code></dd></>}
        {session.identity.sessionId && <><dt>Session ID</dt><dd><code>{session.identity.sessionId}</code></dd></>}
      </dl>
    </details>
    <div className="work-panel-actions">
      <button type="button" className="work-button work-primary" disabled={busy || pendingOpen || !openAction.enabled || !openAction.mode} title={openReason || (openAction.mode === 'resume' ? 'Resume this saved session in Herdr' : 'Open this session in Herdr')} onClick={open}>{pendingOpen ? 'Opening…' : openAction.label}</button>
      {session.unread > 0 && latestDisplayedSeq > 0 && <button type="button" className="work-button" disabled={busy} onClick={() => void run(() => work.markSeen(card.id, latestDisplayedSeq), 'Shown replies marked read.')}>Mark read · {session.unread}</button>}
    </div>
    {session.needsYou && <p className="work-needs-you" role="status">This card needs your attention.</p>}
    {!openAction.enabled && <p className="work-open-reason" role="status">{openReason}</p>}
    {commands.length > 0 && <div className="work-queued" aria-label="Activity requests">
      {commands.map((command) => <div className="work-queued-row" key={command.requestId}>
        <span><strong>{command.kind === 'open' ? command.mode === 'resume' ? 'Resume request' : 'Open request' : command.purpose === 'check' ? 'Source check' : 'Ask request'}</strong> · {commandStatus(command)}{command.purpose !== 'check' && command.message ? ` · ${command.message}` : ''}{command.error ? ` · ${command.error}` : ''}</span>
        {command.status === 'queued' && <button type="button" disabled={busy} onClick={() => void run(() => work.cancel(command.requestId), 'Request cancelled.')}>Cancel</button>}
      </div>)}
    </div>}
    {error && <p className="work-error" role="alert">{error}</p>}
    {notice && <p className="work-notice" role="status">{notice}</p>}
    <div className="work-history" aria-label="Conversation">
      <div className="work-history-head"><strong>Conversation</strong><span>{events.length ? `${events.length} updates` : 'No updates yet'}</span></div>
      <div className="work-history-list" ref={historyScrollRef} role="log" aria-label="Messages" aria-live="polite">
        {events.map((event) => <article className={`work-event work-event-${event.kind}`} key={event.id} data-seq={event.seq}>
          <div className="work-event-meta"><strong>{event.kind === 'user' ? 'You' : event.kind === 'reply' ? session.agent : event.kind === 'attention' ? 'Needs attention' : 'Update'}</strong><time dateTime={event.at}>{timeLabel(event.at)}</time></div>
          <p>{linkify(event.text)}</p>
          {!!event.links?.some((link) => safeWorkLink(link.url) && !event.text.includes(link.url)) && <ul>{event.links.filter((link) => safeWorkLink(link.url) && !event.text.includes(link.url)).map((link, index) => <li key={`${event.id}-${index}`}><a href={link.url} target="_blank" rel="noopener noreferrer">{link.title || link.url}</a></li>)}</ul>}
        </article>)}
        {!session.transcriptAvailable && <p className="work-history-empty">Transcript history isn’t available for this session.{['codex', 'pi'].includes(session.agent.toLowerCase()) ? ' Start a new trusted session so its hooks can register it.' : ''}</p>}
      </div>
    </div>
    <form className="work-composer" onSubmit={submit}>
      <label htmlFor={`work-message-${card.id}`}>Follow up</label>
      <textarea id={`work-message-${card.id}`} maxLength={4000} value={message} onChange={(event) => {
        const next = event.target.value;
        if (askAttempt.current && askAttempt.current.fingerprint !== `${card.id}\n${next.trim()}`) askAttempt.current = null;
        setMessage(next);
      }} placeholder="Write a follow-up…" disabled={busy || !!askReason} />
      <div className="work-composer-footer"><span>{askReason || 'Sent means delivered to the original discussion.'}</span><button className="work-button work-primary" type="submit" disabled={busy || !message.trim() || !!askReason}>{busy ? 'Sending…' : 'Send'}</button></div>
    </form>
  </section>;
}
