import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { JSX, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronUp, Columns3, RotateCcw, Search } from 'lucide-react';

export interface ColumnChooserItem {
  id: string;
  label: string;
  /** Cannot be hidden. */
  locked?: boolean;
  /** Listed but cannot be shown here; the reason is displayed. */
  unavailableReason?: string | null;
  /** What the column says, under its name. */
  hint?: string;
  /** The heading it is listed under while it is not shown. Absent: under "Hidden". */
  group?: { id: string; label: string };
  /** Cannot be moved: it has no move buttons, and stands after the columns that can. */
  fixedPlace?: boolean;
}

export interface ColumnChooserProps {
  /** In the user's column order. */
  items: ColumnChooserItem[];
  visibleIds: ReadonlySet<string>;
  onToggle(id: string): void;
  onMove(id: string, direction: -1 | 1): void;
  onReset(): void;
  /** Prefix of every test id; default `column-chooser`. */
  testId?: string;
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const groupHeadingClass = 'px-2 pb-0.5 pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground';

/**
 * The list "Columns" popover: a non-modal dialog with a filter box, the shown
 * columns in render order (reorderable) and the hidden rest, those of a group
 * under the group's heading. Escape closes it
 * and refocuses the trigger; an outside click closes it and refocuses the
 * trigger only if focus would otherwise be lost. Tab wraps inside the panel.
 */
export function ColumnChooser({
  items,
  visibleIds,
  onToggle,
  onMove,
  onReset,
  testId = 'column-chooser',
}: ColumnChooserProps): JSX.Element {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const headingId = useId();

  // A ticked column moves between Shown and Hidden, which unmounts the focused
  // checkbox; focus follows it to its new group so it stays in the panel.
  const refocus = useRef<{ id: string; wasShown: boolean } | null>(null);

  const close = useCallback((returnFocus: 'always' | 'ifLost') => {
    setOpen(false);
    setQuery('');
    refocus.current = null;
    if (returnFocus === 'always') {
      triggerRef.current?.focus();
      return;
    }
    // An outside click on something focusable keeps that focus; a click on
    // inert space would otherwise strand focus on <body> once the panel goes.
    setTimeout(() => {
      const active = document.activeElement;
      if (!active || active === document.body) triggerRef.current?.focus();
    }, 0);
  }, []);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const onMouseDown = (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      close('ifLost');
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open, close]);

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close('always');
      return;
    }
    if (event.key !== 'Tab' || !panelRef.current) return;
    const focusables = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const isShown = (item: ColumnChooserItem) => visibleIds.has(item.id) && !item.unavailableReason;
  const toggle = (item: ColumnChooserItem) => {
    refocus.current = { id: item.id, wasShown: isShown(item) };
    onToggle(item.id);
  };

  useIsomorphicLayoutEffect(() => {
    const pending = refocus.current;
    if (!pending || !panelRef.current) return;
    const item = items.find((i) => i.id === pending.id);
    // Not moved yet: the checkbox that had focus is still mounted and keeps it.
    if (item && isShown(item) === pending.wasShown) return;
    refocus.current = null;
    if (!item) return;
    const boxes = panelRef.current.querySelectorAll<HTMLInputElement>('input[data-column-id]');
    Array.from(boxes)
      .find((box) => box.dataset.columnId === pending.id)
      ?.focus();
  }, [items, visibleIds]);

  const needle = query.trim().toLowerCase();
  const matches = (item: ColumnChooserItem) => needle === '' || item.label.toLowerCase().includes(needle);

  // Drawn right now: visible and usable here. An unavailable column is never "shown".
  const shown = items.filter(isShown);
  const rest = items.filter((i) => !shown.includes(i));
  const shownMatches = shown.filter(matches);
  const restMatches = rest.filter(matches);
  const ungroupedMatches = restMatches.filter((i) => !i.group);
  const groupMatches = new Map<string, { label: string; items: ColumnChooserItem[] }>();
  for (const item of restMatches) {
    if (!item.group) continue;
    const group = groupMatches.get(item.group.id) ?? { label: item.group.label, items: [] };
    group.items.push(item);
    groupMatches.set(item.group.id, group);
  }
  const movable = shown.filter((i) => !i.fixedPlace);
  const nothingMatches = shownMatches.length === 0 && restMatches.length === 0;

  const hintId = (item: ColumnChooserItem) => `${panelId}-hint-${item.id}`;
  const hintLine = (item: ColumnChooserItem) =>
    item.hint ? <span id={hintId(item)} className="text-xs text-muted-foreground">{item.hint}</span> : null;

  const renderShown = (item: ColumnChooserItem) => {
    const locked = item.locked === true;
    const idx = movable.indexOf(item);
    return (
      <div
        key={item.id}
        data-testid={`${testId}-option-${item.id}`}
        className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted"
      >
        <input
          type="checkbox"
          checked
          disabled={locked}
          data-column-id={item.id}
          onChange={() => {
            if (!locked) toggle(item);
          }}
          className="h-4 w-4 rounded border-border disabled:cursor-not-allowed"
          aria-label={locked ? item.label : t('list.columns.hideColumn', { column: item.label })}
          aria-describedby={item.hint ? hintId(item) : undefined}
        />
        <span className="flex min-w-0 flex-1 cursor-default flex-col">
          <span className="truncate">{item.label}</span>
          {hintLine(item)}
          {locked && <span className="text-xs text-muted-foreground">{t('list.columns.alwaysShown')}</span>}
        </span>
        {!item.fixedPlace && (
          <>
            <button
              type="button"
              data-testid={`${testId}-move-up-${item.id}`}
              disabled={idx === 0}
              onClick={() => onMove(item.id, -1)}
              className="rounded p-0.5 hover:bg-background disabled:cursor-not-allowed disabled:opacity-30"
              aria-label={t('list.columns.moveUp', { column: item.label })}
              title={t('list.columns.moveUp', { column: item.label })}
            >
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid={`${testId}-move-down-${item.id}`}
              disabled={idx === movable.length - 1}
              onClick={() => onMove(item.id, 1)}
              className="rounded p-0.5 hover:bg-background disabled:cursor-not-allowed disabled:opacity-30"
              aria-label={t('list.columns.moveDown', { column: item.label })}
              title={t('list.columns.moveDown', { column: item.label })}
            >
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    );
  };

  const renderRest = (item: ColumnChooserItem) => {
    const reason = item.unavailableReason ?? null;
    return (
      <label
        key={item.id}
        data-testid={`${testId}-option-${item.id}`}
        className={
          reason
            ? 'flex cursor-not-allowed items-start gap-2 rounded px-2 py-1.5 text-sm text-muted-foreground'
            : 'flex cursor-pointer items-start gap-2 rounded px-2 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground'
        }
      >
        <input
          type="checkbox"
          checked={false}
          disabled={reason !== null}
          data-column-id={item.id}
          onChange={() => toggle(item)}
          className="mt-0.5 h-4 w-4 rounded border-border disabled:cursor-not-allowed"
          aria-label={t('list.columns.showColumn', { column: item.label })}
          aria-describedby={item.hint ? hintId(item) : undefined}
        />
        <span className="flex min-w-0 flex-col">
          <span>{item.label}</span>
          {hintLine(item)}
          {reason && <span className="text-xs">{reason}</span>}
        </span>
      </label>
    );
  };

  return (
    <div className="relative" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        data-testid={`${testId}-trigger`}
        onClick={() => (open ? close('always') : setOpen(true))}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted"
      >
        <Columns3 className="h-3.5 w-3.5" aria-hidden="true" />
        {t('list.columns.trigger')}
      </button>
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-modal="false"
          aria-labelledby={headingId}
          data-testid={testId}
          onKeyDown={onPanelKeyDown}
          className="absolute right-0 z-20 mt-1 flex max-h-[28rem] w-80 max-w-[calc(100vw-2rem)] flex-col rounded-md border bg-card shadow-md"
        >
          <div className="border-b p-2">
            <h2 id={headingId} className="px-1 pb-1.5 text-sm font-semibold">
              {t('list.columns.title')}
            </h2>
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                ref={searchRef}
                type="search"
                data-testid={`${testId}-search`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={t('list.columns.searchLabel')}
                placeholder={t('list.columns.searchPlaceholder')}
                className="h-9 w-full rounded-md border bg-background pl-7 pr-2 text-sm"
              />
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {nothingMatches && (
              <p data-testid={`${testId}-no-matches`} className="px-2 py-3 text-sm text-muted-foreground">
                {t('list.columns.noMatches', { query: query.trim() })}
              </p>
            )}
            {shownMatches.length > 0 && (
              <div role="group" aria-labelledby={`${headingId}-shown`} data-testid={`${testId}-shown`}>
                <h3 id={`${headingId}-shown`} className={groupHeadingClass}>
                  {t('list.columns.shown')}
                </h3>
                {shownMatches.map(renderShown)}
              </div>
            )}
            {ungroupedMatches.length > 0 && (
              <div
                role="group"
                aria-labelledby={`${headingId}-hidden`}
                data-testid={`${testId}-hidden`}
                className={shownMatches.length > 0 ? 'mt-1 border-t pt-1' : undefined}
              >
                <h3 id={`${headingId}-hidden`} className={groupHeadingClass}>
                  {t('list.columns.hidden')}
                </h3>
                {ungroupedMatches.map(renderRest)}
              </div>
            )}
            {[...groupMatches].map(([id, group], index) => (
              <div
                key={id}
                role="group"
                aria-labelledby={`${headingId}-group-${id}`}
                data-testid={`${testId}-group-${id}`}
                className={index > 0 || shownMatches.length > 0 || ungroupedMatches.length > 0 ? 'mt-1 border-t pt-1' : undefined}
              >
                <h3 id={`${headingId}-group-${id}`} className={groupHeadingClass}>
                  {group.label}
                </h3>
                {group.items.map(renderRest)}
              </div>
            ))}
          </div>
          <div className="border-t p-1">
            <button
              type="button"
              data-testid={`${testId}-reset`}
              onClick={onReset}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              {t('list.columns.reset')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
