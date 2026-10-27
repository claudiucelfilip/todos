import crypto from 'node:crypto';
import { migrateWorkflow, stageOf } from './workflow.mjs';

export const WORK_STAGES = [
  { id: 'work:todo', name: 'To do', color: '#64748B', group: 'Work', flowStage: { order: 0, finished: false } },
  { id: 'work:active', name: 'In progress', color: '#C2410C', group: 'Work', flowStage: { order: 1, finished: false } },
  { id: 'work:following', name: 'Following', color: '#356859', group: 'Work', flowStage: { order: 2, finished: false } },
  { id: 'work:done', name: 'Done', color: '#0F766E', group: 'Work', flowStage: { order: 3, finished: true } },
];

const sourceLabel = (type, source, name, color) => ({
  id: `work:${type}:${crypto.createHash('sha256').update(source).digest('hex').slice(0, 20)}`,
  name: String(name || 'Untitled').trim().slice(0, 40), color,
});

export function workLabels(session) {
  return [
    sourceLabel('workspace', `${session.bridgeId}:${session.workspaceId}`, session.workspace, '#5B7399'),
    sourceLabel('tab', `${session.bridgeId}:${session.tabId}`, session.tab, '#826A92'),
  ];
}

export function projectWorkCard(session, existing, labels, at = new Date().toISOString()) {
  const source = workLabels(session);
  const stage = existing && stageOf(existing, labels);
  const flow = stage ? [] : [session.state === 'working' ? 'work:active' : 'work:following'];
  const card = existing ? { ...existing } : {
    id: session.cardId, title: session.title || 'Untitled discussion', notes: '', items: [],
    status: 'doing', order: Date.now() * -1, createdAt: at, updatedAt: at,
    completedAt: null, archivedAt: null, someday: false, repeat: false, titleBy: 'auto',
    workflowVersion: 1, labels: [], ext: { key: `herdr:${session.sourceId}` },
  };
  // User text and workflow choices survive every background refresh.
  if (card.titleBy !== 'user' && session.title) card.title = session.title.slice(0, 200);
  card.labels = [...card.labels.filter(id => !/^work:(workspace|tab):/.test(id)), ...flow, ...source.map(label => label.id)];
  return migrateWorkflow(card, labels);
}
