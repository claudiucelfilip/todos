import assert from 'node:assert/strict';
import { compareDiscussions, discussionTabKey, discussionWorkspaceKey, keptDiscussionsKey, parseKeptDiscussions } from '../src/lib/discussions';
import type { WorkSession } from '../src/lib/work';

const session = (id: string, extra: Partial<WorkSession> = {}): WorkSession => ({
  cardId: id, sourceId: id, title: id, agent: 'codex', workspace: 'Local', tab: 'Todos',
  bridgeId: 'desk', workspaceId: 'workspace-1', tabId: 'tab-1', state: 'offline', connected: false,
  identity: {}, openEnabled: false, openMode: null, transcriptAvailable: true, unread: 0, needsYou: false,
  latestSeq: 1, updatedAt: '2026-11-03T10:00:00Z', ...extra,
});
assert.notEqual(keptDiscussionsKey('owner-a', 'work'), keptDiscussionsKey('owner-b', 'work'));
assert.notEqual(keptDiscussionsKey('owner', 'work-a'), keptDiscussionsKey('owner', 'work-b'));
assert.deepEqual([...parseKeptDiscussions('["one","one",null,12,"two"]')], ['one', 'two']);
assert.deepEqual([...parseKeptDiscussions('{"wrong":"shape"}')], []);
assert.deepEqual([...parseKeptDiscussions('broken')], []);
assert.notEqual(discussionWorkspaceKey(session('a')), discussionWorkspaceKey(session('b', { bridgeId: 'laptop' })), 'equal names on different machines stay separate');
assert.notEqual(discussionTabKey(session('a')), discussionTabKey(session('b', { tabId: 'tab-2' })), 'renamed or same-named tabs retain their identity');
const rows = [session('read'), session('unread-old', { unread: 2, lastReplyAt: '2026-11-03T08:00:00Z' }), session('unread-new', { unread: 1, lastReplyAt: '2026-11-03T09:00:00Z' }), session('attention', { needsYou: true })];
assert.deepEqual(rows.sort(compareDiscussions).map(s => s.cardId), ['attention', 'unread-new', 'unread-old', 'read']);
console.log('Discussion ordering, source identity and bookmark isolation: all checks passed');
