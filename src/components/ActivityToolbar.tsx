import SelectionMenu, { type SelectionItem } from './SelectionMenu';
import type { ReactNode } from 'react';
import './ActivityToolbar.css';

export interface ActivityFilter { id: string; label: string; count: number }

interface Props {
  filters: ActivityFilter[];
  activeFilter: string;
  onFilterChange(id: string): void;
  items: SelectionItem[];
  selectedIds: string[];
  onSelectionChange(ids: string[]): void;
  actionLabel: string;
  onAction(): void;
  actionDisabled?: boolean;
  busy?: boolean;
  status?: string;
  error?: string;
  message?: string;
  activitySummary?: ReactNode;
}

/** Connection adapters supply activity and actions; the toolbar stays source-independent. */
export default function ActivityToolbar({ filters, activeFilter, onFilterChange, items, selectedIds,
  onSelectionChange, actionLabel, onAction, actionDisabled, busy, status, error, message, activitySummary }: Props) {
  return <div className="activity-toolbar" aria-label="Card activity">
    <div className="activity-filters" role="group" aria-label="Filter card activity">
      {filters.map((filter) => <button key={filter.id} type="button" className="activity-filter"
        aria-pressed={activeFilter === filter.id} onClick={() => onFilterChange(filter.id)}>
        {filter.label}<span>{filter.count}</span>
      </button>)}
    </div>
    <div className="activity-actions">
      {status && <span className="activity-status" role="status">{status}</span>}
      {activitySummary}
      <SelectionMenu label="Select cards" searchLabel="Find cards" items={items} selectedIds={selectedIds} onChange={onSelectionChange} />
      <button type="button" className="activity-action" disabled={busy || actionDisabled} onClick={onAction}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/></svg>
        {busy ? 'Requesting…' : actionLabel}
      </button>
    </div>
    {error && <p className="activity-feedback activity-error" role="alert">{error}</p>}
    {message && <p className="activity-feedback" role="status">{message}</p>}
  </div>;
}
