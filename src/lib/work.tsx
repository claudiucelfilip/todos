import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { currentAccount, currentRoom } from './account';
import { shouldPollWorkQuickly, type WorkOpenRequestStatus } from './work-helpers';

export type WorkStateName = 'working' | 'idle' | 'blocked' | 'offline' | 'unknown';
export type WorkOpenMode = 'focus' | 'resume';
export type WorkFilter = 'all' | 'needs-you' | 'unread';
export interface WorkSession {
  cardId: string;
  sourceId: string;
  title: string;
  agent: string;
  workspace: string;
  tab: string;
  bridgeId?: string;
  workspaceId?: string;
  tabId?: string;
  identity: { paneId?: string; terminalId?: string; sessionId?: string };
  askEnabled?: boolean;
  askDisabledReason?: string;
  openEnabled: boolean;
  openMode: WorkOpenMode | null;
  openDisabledReason?: string;
  latestOpenRequest?: WorkOpenRequestStatus;
  state: WorkStateName;
  connected: boolean;
  transcriptAvailable: boolean;
  summary?: string;
  latestRequest?: string;
  lastReplyAt?: string;
  lastCheckRequestedAt?: string;
  needsYou: boolean;
  /** A turn ended and has not been marked seen. */
  needsLook?: boolean;
  lookKind?: 'question' | 'result' | 'blocked';
  turnEndedAt?: string;
  empty?: boolean;
  lastActivityAt?: string;
  unread: number;
  latestSeq: number;
  updatedAt: string;
}
export interface WorkEvent {
  id: string;
  seq: number;
  kind: 'user' | 'reply' | 'attention' | 'note';
  text: string;
  at: string;
  links?: { title: string; url: string }[];
}
export interface WorkCommand {
  requestId: string;
  kind: 'ask' | 'open';
  mode?: WorkOpenMode;
  outcome?: 'focused' | 'resumed';
  purpose?: 'check';
  message?: string;
  status: 'queued' | 'claimed' | 'sent' | 'failed' | 'unknown' | 'cancelled';
  error?: string;
  createdAt: string;
}
export interface WorkConversation { session: WorkSession; events: WorkEvent[]; commands: WorkCommand[] }
interface WorkResponse { enabled: boolean; /** Open-loops rows waiting for a look. */ lookRows?: number; bridgeOnline: boolean; connections: { bridgeId: string; machine: string; lastSeenAt: string }[]; sessions: WorkSession[] }
interface WorkContextValue extends WorkResponse {
  roomWork: boolean;
  filter: WorkFilter;
  setFilter(value: WorkFilter): void;
  loading: boolean;
  error: string;
  refresh(): Promise<void>;
  conversation(cardId: string, force?: boolean): Promise<WorkConversation>;
  cachedConversation(cardId: string): WorkConversation | undefined;
  markSeen(cardId: string, through: number): Promise<void>;
  markLooked(cardIds: string[]): Promise<void>;
  ask(cardId: string, message: string, requestId: string): Promise<void>;
  openInHerdr(cardId: string, requestId: string, mode: WorkOpenMode): Promise<void>;
  cancel(requestId: string): Promise<void>;
  check(ids: string[], requestId: string): Promise<number>;
  passesFilter(cardId: string): boolean;
}

const EMPTY: WorkResponse = { enabled: false, bridgeOnline: false, connections: [], sessions: [] };
const WorkContext = createContext<WorkContextValue | null>(null);
export const workRequest = request;
async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? { credentials: 'same-origin' } : {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.error || `Work request failed (${response.status})`);
  return result as T;
}

export function WorkProvider({ children, following = false }: { children: ReactNode; following?: boolean }) {
  const account = currentAccount();
  const room = currentRoom();
  const roomWork = !!room?.work;
  const scopeKey = `${account?.user || 'local'}:${room?.id || ''}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const refreshRevision = useRef(0);
  const responseRevision = useRef(0);
  const appliedResponseRevision = useRef(0);
  const conversationRevisions = useRef<Record<string, number>>({});
  const conversationsRef = useRef<Record<string, WorkConversation>>({});
  const conversationsScopeRef = useRef(scopeKey);
  if (conversationsScopeRef.current !== scopeKey) {
    conversationsScopeRef.current = scopeKey;
    conversationsRef.current = {};
    conversationRevisions.current = {};
  }
  const [data, setData] = useState<WorkResponse>(EMPTY);
  const [loading, setLoading] = useState(roomWork);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<WorkFilter>('all');
  const [conversations, setConversations] = useState<Record<string, WorkConversation>>({});
  const quickPoll = shouldPollWorkQuickly(data.sessions);

  const refresh = useCallback(async () => {
    const scope = scopeKey;
    const revision = ++refreshRevision.current;
    const response = ++responseRevision.current;
    if (!roomWork) { setData(EMPTY); setLoading(false); return; }
    try {
      const next = await request<WorkResponse>('/kanban/work');
      if (scopeRef.current !== scope || refreshRevision.current !== revision || response < appliedResponseRevision.current) return;
      appliedResponseRevision.current = response;
      setData({ ...next, sessions: Array.isArray(next.sessions) ? next.sessions : [], connections: Array.isArray(next.connections) ? next.connections : [] });
      setError('');
    } catch (cause) { if (scopeRef.current === scope && refreshRevision.current === revision) setError((cause as Error).message); }
    finally { if (scopeRef.current === scope && refreshRevision.current === revision) setLoading(false); }
  }, [roomWork, scopeKey]);

  useEffect(() => {
    setData(EMPTY); setConversations({}); conversationsRef.current = {}; conversationRevisions.current = {};
    setFilter('all'); setLoading(roomWork); setError('');
    if (!roomWork) return;
    void refresh();
    return () => { refreshRevision.current++; responseRevision.current++; appliedResponseRevision.current = responseRevision.current; };
  }, [roomWork, scopeKey, refresh]);

  useEffect(() => {
    if (!roomWork) return;
    const update = () => { if (document.visibilityState === 'visible') void refresh(); };
    const timer = window.setInterval(update, quickPoll ? 500 : following ? 5000 : 30000);
    window.addEventListener('focus', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [roomWork, scopeKey, refresh, quickPoll, following]);

  const conversation = useCallback(async (cardId: string, force = false) => {
    if (!force && conversationsRef.current[cardId]) return conversationsRef.current[cardId];
    const scope = scopeKey;
    const revision = (conversationRevisions.current[cardId] ?? 0) + 1;
    conversationRevisions.current[cardId] = revision;
    const response = ++responseRevision.current;
    const result = await request<WorkConversation>(`/kanban/work/conversation?id=${encodeURIComponent(cardId)}`);
    if (scopeRef.current !== scope || conversationRevisions.current[cardId] !== revision || response < appliedResponseRevision.current) return result;
    conversationsRef.current = { ...conversationsRef.current, [cardId]: result };
    setConversations((old) => ({ ...old, [cardId]: result }));
    appliedResponseRevision.current = response;
    setData((old) => ({ ...old, sessions: old.sessions.map((session) => session.cardId === cardId ? result.session : session) }));
    return result;
  }, [scopeKey]);

  const cachedConversation = useCallback((cardId: string) => conversations[cardId], [conversations]);
  const markSeen = useCallback(async (cardId: string, through: number) => {
    await request('/kanban/work/seen', { id: cardId, through });
    await Promise.all([refresh(), conversation(cardId, true)]);
  }, [conversation, refresh]);
  const markLooked = useCallback(async (cardIds: string[]) => {
    await request('/kanban/work/looked', { ids: cardIds });
    await Promise.all([refresh(), ...cardIds.filter((cardId) => conversationsRef.current[cardId]).map((cardId) => conversation(cardId, true))]);
  }, [conversation, refresh]);
  const ask = useCallback(async (cardId: string, message: string, id: string) => {
    await request('/kanban/work/ask', { id: cardId, requestId: id, message });
    await Promise.all([refresh(), conversation(cardId, true)]);
  }, [conversation, refresh]);
  const openInHerdr = useCallback(async (cardId: string, id: string, mode: WorkOpenMode) => {
    await request('/kanban/work/open', { id: cardId, requestId: id, mode });
    await Promise.all([refresh(), conversation(cardId, true)]);
  }, [conversation, refresh]);
  const cancel = useCallback(async (id: string) => {
    await request('/kanban/work/cancel', { requestId: id });
    await Promise.all([refresh(), ...Object.keys(conversationsRef.current).map((cardId) => conversation(cardId, true))]);
  }, [conversation, refresh]);
  const check = useCallback(async (ids: string[], id: string) => {
    const result = await request<{ queued: number }>('/kanban/work/check', { ids, requestId: id });
    await refresh();
    return result.queued;
  }, [refresh]);
  const passesFilter = useCallback((cardId: string) => {
    if (!roomWork || filter === 'all') return true;
    const session = data.sessions.find((item) => item.cardId === cardId);
    return filter === 'needs-you' ? !!(session?.needsYou || session?.needsLook) : !!session?.unread;
  }, [data.sessions, filter, roomWork]);

  const value = useMemo<WorkContextValue>(() => ({
    ...data, roomWork, filter, setFilter, loading, error, refresh, conversation, cachedConversation,
    markSeen, markLooked, ask, openInHerdr, cancel, check, passesFilter,
  }), [data, roomWork, filter, loading, error, refresh, conversation, cachedConversation, markSeen, markLooked, ask, openInHerdr, cancel, check, passesFilter]);
  return <WorkContext.Provider value={value}>{children}</WorkContext.Provider>;
}

export function useWork(): WorkContextValue {
  return useContext(WorkContext) ?? {
    ...EMPTY, roomWork: false, filter: 'all', setFilter: () => {}, loading: false, error: '',
    refresh: async () => {}, conversation: async () => { throw new Error('Work is unavailable.'); }, cachedConversation: () => undefined,
    markSeen: async () => {}, markLooked: async () => {}, ask: async () => {}, openInHerdr: async () => {}, cancel: async () => {}, check: async () => 0, passesFilter: () => true,
  };
}
