import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Card } from '../lib/types';
import { askDisabledReason, canAskSession, canTargetSession, reuseRequestAttempt, targetDisabledReason, type RequestAttempt } from '../lib/work-helpers';
import { useWork } from '../lib/work';
import { isHttpUrl } from '../lib/labels';
import { stripMd } from '../../shared/notes.mjs';
import { linkify, plainText } from '../lib/linkify';
import './WorkPanel.css';

const stateLabel = (state: string) => ({ working: 'Working', idle: 'Idle', blocked: 'Blocked', offline: 'Offline', unknown: 'Status unknown' }[state] || 'Status unknown');
const timeLabel = (value?: string) => value ? new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Not checked yet';
const safeWorkLink = (value: string) => {
  if (!isHttpUrl(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
};
const previewText = (value: string, limit: number) => {
  const text = stripMd(plainText(value)).replace(/https?:\/\/\S+/g, 'link').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
};

export function WorkCardStatus({ cardId }: { cardId: string }) {
  const { roomWork, sessions } = useWork();
  const session = sessions.find((item) => item.cardId === cardId);
  if (!roomWork || !session) return null;
  const preview = session.summary ? stripMd(session.summary).replace(/\s+/g, ' ').slice(0, 90) : '';
  return <span className={`work-card-state${session.needsYou ? ' needs-you' : ''}`} title={`${session.agent} · ${stateLabel(session.state)}${session.unread ? ` · ${session.unread} unread` : ''}`}>
    <span className="work-card-dot" aria-hidden="true" />
    <strong className="work-card-agent">{session.agent}</strong>
    <span>{session.needsYou ? 'Needs attention' : session.unread ? `${session.unread} unread` : stateLabel(session.state)}</span>
    {preview && <span className="work-card-preview" title={preview}>{preview}</span>}
  </span>;
}

export default function WorkPanel({ card }: { card: Card }) {
  const work = useWork();
  const session = work.sessions.find((item) => item.cardId === card.id);
  const cached = work.cachedConversation(card.id);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const askAttempt = useRef<RequestAttempt | null>(null);
  const openAttempt = useRef<RequestAttempt | null>(null);
  const lastEventRef = useRef<HTMLElement | null>(null);
  const events = cached?.events ?? [];
  const latestDisplayedSeq = useMemo(() => events.reduce((max, event) => Math.max(max, event.seq), 0), [events]);

  useLayoutEffect(() => {
    const last = lastEventRef.current;
    const scroller = last?.closest<HTMLElement>('.dt-scroll');
    if (!last || !scroller) return;
    const item = last.getBoundingClientRect();
    const viewport = scroller.getBoundingClientRect();
    const topInset = scroller.closest('.dt-panel') ? 76 : 12;
    scroller.scrollTop += item.height > viewport.height - topInset - 12
      ? item.top - viewport.top - topInset
      : item.bottom - viewport.bottom + 12;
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
  }, [card.id, !!session, work.conversation]);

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
    if (busy) return;
    if (!canTargetSession(session)) { setError(targetDisabledReason(session) || 'This session cannot accept requests.'); return; }
    const attempt = reuseRequestAttempt(openAttempt.current, `open:${card.id}`);
    openAttempt.current = attempt;
    setBusy(true); setError(''); setNotice('');
    void work.openInHerdr(card.id, attempt.requestId).then(() => {
      openAttempt.current = null;
      setNotice('Open request queued for this session.');
    }).catch((cause) => {
      setError((cause as Error).message);
    }).finally(() => setBusy(false));
  };
  const commands = cached?.commands ?? [];
  const targetReason = targetDisabledReason(session);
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
    {session.summary && <p className="work-summary" title={session.summary}><strong>Latest reply</strong>{previewText(session.summary, 220)}</p>}
    {session.latestRequest && <p className="work-latest-request" title={session.latestRequest}><strong>Latest request</strong>{previewText(session.latestRequest, 180)}</p>}
    <div className="work-panel-actions">
      <button type="button" className="work-button work-primary" disabled={busy || !!targetReason} title={targetReason || 'Open the connected discussion in Herdr'} onClick={open}>Open original</button>
      {session.unread > 0 && latestDisplayedSeq > 0 && <button type="button" className="work-button" disabled={busy} onClick={() => void run(() => work.markSeen(card.id, latestDisplayedSeq), 'Shown replies marked read.')}>Mark read · {session.unread}</button>}
    </div>
    {session.needsYou && <p className="work-needs-you" role="status">This card needs your attention.</p>}
    {commands.length > 0 && <div className="work-queued" aria-label="Activity requests">
      {commands.map((command) => <div className="work-queued-row" key={command.requestId}>
        <span><strong>{command.kind === 'open' ? 'Open request' : command.purpose === 'check' ? 'Source check' : 'Ask request'}</strong> · {command.status === 'sent' ? command.kind === 'open' ? 'Focused in Herdr' : 'Delivered to original discussion' : command.status}{command.purpose !== 'check' && command.message ? ` · ${command.message}` : ''}{command.error ? ` · ${command.error}` : ''}</span>
        {command.status === 'queued' && <button type="button" disabled={busy} onClick={() => void run(() => work.cancel(command.requestId), 'Request cancelled.')}>Cancel</button>}
      </div>)}
    </div>}
    {error && <p className="work-error" role="alert">{error}</p>}
    {notice && <p className="work-notice" role="status">{notice}</p>}
    <form className="work-composer" onSubmit={submit}>
      <label htmlFor={`work-message-${card.id}`}>Follow up</label>
      <textarea id={`work-message-${card.id}`} maxLength={4000} value={message} onChange={(event) => {
        const next = event.target.value;
        if (askAttempt.current && askAttempt.current.fingerprint !== `${card.id}\n${next.trim()}`) askAttempt.current = null;
        setMessage(next);
      }} placeholder="Write a follow-up…" disabled={busy || !!askReason} />
      <div className="work-composer-footer"><span>{askReason || 'Sent means delivered to the original discussion.'}</span><button className="work-button work-primary" type="submit" disabled={busy || !message.trim() || !!askReason}>{busy ? 'Sending…' : 'Send'}</button></div>
    </form>
    <div className="work-history" aria-label="Conversation">
      <div className="work-history-head"><strong>Conversation</strong><span>{events.length ? `${events.length} updates` : 'No updates yet'}</span></div>
      {events.map((event, index) => <article ref={index === events.length - 1 ? lastEventRef : undefined} className={`work-event work-event-${event.kind}`} key={event.id} data-seq={event.seq}>
        <div className="work-event-meta"><strong>{event.kind === 'user' ? 'You' : event.kind === 'reply' ? session.agent : event.kind === 'attention' ? 'Needs attention' : 'Update'}</strong><time dateTime={event.at}>{timeLabel(event.at)}</time></div>
        <p>{linkify(event.text)}</p>
        {!!event.links?.some((link) => safeWorkLink(link.url) && !event.text.includes(link.url)) && <ul>{event.links.filter((link) => safeWorkLink(link.url) && !event.text.includes(link.url)).map((link, index) => <li key={`${event.id}-${index}`}><a href={link.url} target="_blank" rel="noopener noreferrer">{link.title || link.url}</a></li>)}</ul>}
      </article>)}
      {!session.transcriptAvailable && <p className="work-history-empty">Transcript history isn’t available for this session.{['codex', 'pi'].includes(session.agent.toLowerCase()) ? ' Start a new trusted session so its hooks can register it.' : ''}</p>}
    </div>
  </section>;
}
