export interface WorkTarget {
  identity?: { paneId?: string; terminalId?: string; sessionId?: string };
  connected: boolean;
  askEnabled?: boolean;
  askDisabledReason?: string;
}

export interface RequestAttempt { fingerprint: string; requestId: string }

export function visibleWorkSessions<T extends { cardId: string }>(
  sessions: T[], cards: { id: string; archivedAt?: string | null }[],
): T[] {
  const available = new Set(cards.filter((card) => !card.archivedAt).map((card) => card.id));
  return sessions.filter((session) => available.has(session.cardId));
}

export function workFilterStorageKey(accountId: string, roomId: string): string {
  return `todos:work-filter:${accountId}:${roomId}`;
}

export function parseWorkFilter(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((id) => typeof id === 'string') ? parsed : null;
  } catch { return null; }
}

export function includeDoneForWorkFilter(isDone: boolean, isWorkRoom: boolean, filter: string): boolean {
  return isDone && isWorkRoom && filter !== 'all';
}

export function newWorkRequestId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  if (bytes.every((byte) => byte === 0)) for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function reuseRequestAttempt(current: RequestAttempt | null, fingerprint: string, createId = newWorkRequestId): RequestAttempt {
  return current?.fingerprint === fingerprint ? current : { fingerprint, requestId: createId() };
}

export function targetDisabledReason(session?: WorkTarget): string | null {
  if (!session) return 'This work session is unavailable.';
  const identity = session.identity;
  if (!identity?.terminalId?.trim() || !(identity.paneId?.trim() || identity.sessionId?.trim())) return 'This session has no stable terminal and pane identity.';
  if (!session.connected) return 'Reconnect this session before sending a request.';
  return null;
}

export function canTargetSession(session?: WorkTarget): session is WorkTarget {
  return targetDisabledReason(session) === null;
}

export function askDisabledReason(session?: WorkTarget): string | null {
  const reason = targetDisabledReason(session);
  if (reason) return reason;
  if (session?.askEnabled === false) return session.askDisabledReason || 'This session is not accepting requests.';
  return null;
}

export function canAskSession(session?: WorkTarget): session is WorkTarget {
  return askDisabledReason(session) === null;
}
