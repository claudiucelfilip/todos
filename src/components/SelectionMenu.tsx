import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDropdownPresence } from '../hooks/useDropdownPresence';
import { menuPosition } from '../lib/menu-position';
import { NO_AUTOFILL } from '../lib/keys';
import { usePopover } from './Labels';
import './SelectionMenu.css';

export interface SelectionItem {
  id: string;
  title: string;
  description?: string;
  disabledReason?: string;
}

export type SelectionMenuItem = SelectionItem;

export interface SelectionMenuProps {
  label: string;
  searchLabel?: string;
  items: SelectionMenuItem[];
  selectedIds: string[];
  onChange(ids: string[]): void;
}

export default function SelectionMenu({ label, searchLabel = 'Find items', items, selectedIds, onChange }: SelectionMenuProps) {
  const [open, setOpen] = useState(false);
  const presence = useDropdownPresence(open);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const count = selectedIds.length;

  return <div className="selection-menu-anchor">
    <button
      ref={trigger}
      type="button"
      className={`label-filter-btn${count ? ' active' : ''}`}
      aria-haspopup="dialog"
      aria-expanded={open}
      onClick={() => setOpen((value) => !value)}
    >
      <span>{count ? `${count} selected` : label}</span>
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    {presence.mounted && createPortal(
      <SelectionPopup
        label={label}
        searchLabel={searchLabel}
        items={items}
        selectedSet={selectedSet}
        onChange={onChange}
        onClose={close}
        closing={presence.closing}
        trigger={trigger}
      />,
      document.querySelector('.app') ?? document.body,
    )}
  </div>;
}

function SelectionPopup({
  label, searchLabel, items, selectedSet, onChange, onClose, closing, trigger,
}: {
  label: string;
  searchLabel: string;
  items: SelectionMenuItem[];
  selectedSet: Set<string>;
  onChange(ids: string[]): void;
  onClose(): void;
  closing: boolean;
  trigger: React.RefObject<HTMLButtonElement>;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const focused = useRef(false);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState<React.CSSProperties>({ visibility: 'hidden' });
  const onPopoverKeyDown = usePopover(menu, trigger, onClose);
  const shown = items.filter((item) => `${item.title} ${item.description ?? ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const available = shown.filter((item) => !item.disabledReason);

  useLayoutEffect(() => {
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const popup = menu.current;
      if (!anchor || !popup) return;
      const bounds = menuPosition(anchor, { width: popup.offsetWidth, height: popup.offsetHeight });
      setPosition({ position: 'fixed', top: bounds.top, left: bounds.left, width: Math.min(380, bounds.maxWidth), maxHeight: Math.min(480, bounds.maxHeight), overflowY: bounds.overflowY, visibility: 'visible' });
    };
    place();
    const observer = menu.current ? new ResizeObserver(place) : null;
    if (menu.current) observer?.observe(menu.current);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
    };
  }, [trigger]);

  useEffect(() => {
    if (closing) { focused.current = false; return; }
    if (position.visibility !== 'visible' || focused.current) return;
    focused.current = true;
    requestAnimationFrame(() => search.current?.focus());
  }, [closing, position]);

  const toggle = (id: string) => {
    onChange(selectedSet.has(id) ? [...selectedSet].filter((item) => item !== id) : [...selectedSet, id]);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    onPopoverKeyDown(event);
    if (event.key === 'Tab') {
      const controls = Array.from(menu.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)') ?? []);
      const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
      if (document.activeElement === edge) onClose();
      return;
    }
    if (event.defaultPrevented || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.target === search.current && ['Home', 'End'].includes(event.key)) return;
    const rows = Array.from(menu.current?.querySelectorAll<HTMLInputElement>('[data-selection-row] input:not(:disabled)') ?? []);
    if (!rows.length) return;
    event.preventDefault();
    const current = rows.indexOf(document.activeElement as HTMLInputElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : event.key === 'ArrowDown' ? (current + 1 + rows.length) % rows.length : (current <= 0 ? rows.length : current) - 1;
    rows[next]?.focus();
  };
  const onBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || menu.current?.contains(next) || trigger.current?.contains(next)) return;
    onClose();
  };

  return <div
    ref={menu}
    className="label-pop selection-menu"
    role="dialog"
    aria-label={label}
    aria-hidden={closing || undefined}
    data-closing={closing || undefined}
    data-theme="tint-dark"
    data-panel="ink"
    onKeyDown={onKeyDown}
    onBlur={onBlur}
    style={position}
  >
    <header className="selection-menu-head">
      <h2>{label}</h2>
      <button type="button" aria-label="Close selection menu" onClick={() => { onClose(); trigger.current?.focus(); }}>×</button>
    </header>
    <label className="labels-find selection-menu-search">
      <svg className="selection-menu-search-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
      </svg>
      <input ref={search} type="search" value={query} placeholder={searchLabel} aria-label={searchLabel} {...NO_AUTOFILL} onChange={(event) => setQuery(event.target.value)} />
    </label>
    <div className="selection-menu-actions">
      <button type="button" onClick={() => onChange([...new Set([...selectedSet, ...available.map((item) => item.id)])])} disabled={!available.length}>Select visible</button>
      <button type="button" onClick={() => { search.current?.focus(); onChange([]); }} disabled={!selectedSet.size}>Clear</button>
    </div>
    <ul className="selection-menu-list">
      {shown.map((item) => <li key={item.id} data-selection-row>
        <label className={`selection-menu-item${item.disabledReason ? ' is-disabled' : ''}`} title={item.disabledReason || undefined}>
          <input type="checkbox" checked={selectedSet.has(item.id)} disabled={!!item.disabledReason} onChange={() => toggle(item.id)} />
          <span className="selection-menu-copy"><strong>{item.title}</strong>{item.description && <span>{item.description}</span>}{item.disabledReason && <small>{item.disabledReason}</small>}</span>
        </label>
      </li>)}
      {!shown.length && <li className="selection-menu-empty">No matches.</li>}
    </ul>
    <footer className="selection-menu-footer"><span>{countLabel(selectedSet.size)}</span><button type="button" className="selection-menu-done" onClick={() => { onClose(); trigger.current?.focus(); }}>Done</button></footer>
  </div>;
}

function countLabel(count: number): string {
  return `${count} selected`;
}
