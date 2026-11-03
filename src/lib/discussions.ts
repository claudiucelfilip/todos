import type { WorkSession } from './work';

export interface DiscussionSession extends WorkSession { stage: string }
export const keptDiscussionsKey = (user: string, room: string) => `todos:work:kept:${encodeURIComponent(user)}:${encodeURIComponent(room)}`;
export const discussionWorkspaceKey = (session: WorkSession) => JSON.stringify([session.bridgeId || '', session.workspaceId || session.workspace]);
export const discussionTabKey = (session: WorkSession) => JSON.stringify([session.bridgeId || '', session.workspaceId || session.workspace, session.tabId || session.tab]);
export const discussionTime = (session: WorkSession) => session.lastReplyAt || session.updatedAt;
export function compareDiscussions(a: WorkSession, b: WorkSession): number {
  return Number(b.needsYou) - Number(a.needsYou) || Number(b.unread > 0) - Number(a.unread > 0)
    || (Date.parse(discussionTime(b)) || 0) - (Date.parse(discussionTime(a)) || 0) || a.cardId.localeCompare(b.cardId);
}
export function parseKeptDiscussions(value: string | null): Set<string> {
  try {
    const parsed: unknown = JSON.parse(value || '[]');
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
  } catch { return new Set(); }
}
