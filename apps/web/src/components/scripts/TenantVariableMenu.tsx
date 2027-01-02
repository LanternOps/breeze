import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Braces } from 'lucide-react';
import { variableToken } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { cn } from '@/lib/utils';
import type { TenantVariableEntry } from '@/lib/tenantVariableTokens';
import { useMenuKeyboard } from '../billing/shared/menuKeyboard';
import { armGestureTailGuard, armTouchTailGuard } from '../shared/Dialog';

export interface VariableMenuRow {
  /** What `onSelect` gets. */
  id: string;
  label: string;
  /** Second line, e.g. the token. */
  detail: string;
  disabled?: boolean;
  /** Why the row is as it is, in amber. */
  reason?: string;
}

export interface VariableMenuGroup {
  id: string;
  /** Heading above the rows; without one the rows stand alone. */
  label?: string;
  rows: VariableMenuRow[];
}

const MENU_WIDTH_PX = 288;
const MENU_MAX_HEIGHT_PX = 320;
const MENU_GAP_PX = 4;
const EDGE_PX = 8;

/**
 * The menu of variables, for scripts and for software: a button, and a list of
 * rows in groups. Its keys are those of `ActionMenu` (which has no groups and
 * no empty state): focus goes to the first row that can be picked when it opens,
 * the arrows, Home and End move between all rows, so that the reason of one that
 * cannot be picked is read, Tab and Escape close it and go
 * back to the button, and ArrowDown on the button opens it. After a choice the
 * focus is on the button when `onSelect` runs; a caller with a field moves it on.
 *
 * It is drawn at the end of the page, so a dialog that scrolls cannot cut it off,
 * and never past the edge of the window.
 */
export function VariableMenu({
  groups,
  onSelect,
  emptyText,
  trigger,
  triggerTitle,
  triggerClassName,
}: {
  groups: VariableMenuGroup[];
  onSelect: (id: string) => void;
  /** Shown in the menu when there is no row. */
  emptyText?: string;
  trigger: ReactNode;
  /** Tooltip of the button, and the name of the menu. */
  triggerTitle: string;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const { listRef, onKeyDown: onMenuKeyDown } = useMenuKeyboard(open, close);
  const shown = groups.filter((group) => group.rows.length > 0);
  const pressedBy = useRef('mouse');

  // `useMenuKeyboard` goes to the first row, also to one that cannot be picked.
  // Without a row the menu itself has the focus, so that its text is read and its
  // keys work. Rows that are read while it is open can come or go.
  const placed = useRef(false);
  useEffect(() => {
    const menu = listRef.current;
    if (!open || !menu) { placed.current = false; return; }
    const active = document.activeElement;
    if (placed.current && active !== menu && menu.contains(active)) return;
    placed.current = true;
    (menu.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled])') ?? menu.querySelector<HTMLElement>('[role="menuitem"]') ?? menu).focus();
  }, [open, groups, listRef]);

  const [style, setStyle] = useState<CSSProperties>({ top: 0, left: 0 });
  // The focus can come before the height is known: its row must not stay below the edge.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (open && active instanceof HTMLElement && active !== listRef.current && listRef.current?.contains(active)) scrollWithinNearest(active);
  }, [open, style.maxHeight, listRef]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(MENU_WIDTH_PX, window.innerWidth - 2 * EDGE_PX);
      const wanted = Math.min(MENU_MAX_HEIGHT_PX, listRef.current?.scrollHeight ?? 0);
      const below = window.innerHeight - rect.bottom - MENU_GAP_PX - EDGE_PX;
      const above = rect.top - MENU_GAP_PX - EDGE_PX;
      const flip = wanted > below && above > below;
      setStyle({
        width,
        left: Math.max(EDGE_PX, Math.min(rect.right - width, window.innerWidth - width - EDGE_PX)),
        maxHeight: Math.min(MENU_MAX_HEIGHT_PX, Math.max(0, flip ? above : below)),
        ...(flip ? { bottom: window.innerHeight - rect.top + MENU_GAP_PX } : { top: rect.bottom + MENU_GAP_PX }),
      });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open, listRef]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!listRef.current?.contains(e.target as Node) && !triggerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    // Ahead of the dialog around it, which would close too.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, listRef]);

  /** The Enter that opened the menu, still held, must not pick, and the one that picked must not open. */
  const isHeldEnter = (event: ReactKeyboardEvent) => {
    if (event.key !== 'Enter' || !event.repeat) return false;
    event.preventDefault();
    return true;
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (isHeldEnter(event)) return;
    if (event.key === 'Tab') {
      // The menu stands at the end of the page: Tab goes on from the button.
      triggerRef.current?.focus();
      setOpen(false);
      return;
    }
    onMenuKeyDown(event);
  };

  const choose = (row: VariableMenuRow, event: ReactMouseEvent) => {
    if (row.disabled) return;
    // The rest of a double click or double tap must not press what lies under the menu.
    if (event.detail > 0) {
      armGestureTailGuard();
      if (pressedBy.current !== 'mouse') armTouchTailGuard(event);
    }
    triggerRef.current?.focus();
    setOpen(false);
    onSelect(row.id);
  };

  return (
    <div className="shrink-0">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          // Safari does not focus a button that is clicked, and the menu that closes takes the focus along.
          triggerRef.current?.focus();
          setOpen((o) => !o);
        }}
        onKeyDown={(event) => {
          if (isHeldEnter(event) || event.key !== 'ArrowDown' || open) return;
          event.preventDefault();
          setOpen(true);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        title={triggerTitle}
        className={triggerClassName}
      >
        {trigger}
      </button>

      {open &&
        createPortal(
          <div
            ref={listRef}
            role="menu"
            aria-label={triggerTitle}
            aria-describedby={shown.length === 0 ? `${menuId}-reason` : undefined}
            tabIndex={-1}
            onKeyDown={onKeyDown}
            onPointerDownCapture={(event) => { pressedBy.current = event.pointerType || 'mouse'; }}
            className="fixed z-50 overflow-y-auto overscroll-contain rounded-md border bg-card p-1 shadow-lg focus:outline-hidden"
            style={style}
          >
            {shown.length === 0 && (
              // Live: the answer can come while the menu is open, and the focus stays on the menu.
              <p id={`${menuId}-reason`} aria-live="polite" className="px-2 py-2 text-xs text-muted-foreground">
                {emptyText}
              </p>
            )}
            {shown.map((group) => (
              <div
                key={group.id}
                {...(group.label ? { role: 'group', 'aria-labelledby': `${menuId}-${group.id}`, className: 'py-1' } : {})}
              >
                {group.label && (
                  <p
                    id={`${menuId}-${group.id}`}
                    className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                  >
                    {group.label}
                  </p>
                )}
                {group.rows.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    // Not `disabled`: the arrows stop here and its reason is read.
                    aria-disabled={row.disabled || undefined}
                    onClick={(event) => choose(row, event)}
                    className="block w-full rounded px-2 py-1.5 text-left hover:bg-muted focus:bg-muted focus:outline-hidden aria-disabled:cursor-not-allowed aria-disabled:opacity-70 aria-disabled:hover:bg-transparent aria-disabled:focus:bg-muted"
                  >
                    <span className="block truncate text-sm text-foreground">{row.label}</span>
                    <span className="block truncate font-mono text-[11px] text-muted-foreground">{row.detail}</span>
                    {row.reason && (
                      <span className="mt-0.5 block text-[11px] text-amber-600 dark:text-amber-500">
                        {row.reason}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

export interface TenantVariableMenuProps {
  /** Offerable variables. Selectability is decided by {@link selectable}. */
  variables: TenantVariableEntry[];
  /**
   * Receives the KEY, never a token. Callers that want `{{var.<key>}}` build it
   * with `variableToken` themselves — the parameter-binding picker stores the
   * bare key, so the menu cannot be the thing that decides the shape.
   */
  onSelect: (key: string) => void;
  /**
   * Secondary line under each row. Defaults to the `{{var.<key>}}` token, which
   * is what the content editor inserts; the key picker passes identity.
   */
  formatDetail?: (key: string) => string;
  /**
   * Which rows can be picked. Defaults to "everything except a secret" — the
   * content editor and the plain `tenantVariable` binding both reject secrets.
   * The `tenantSecret` binding (#3409 PR4c-2) inverts it (`v => v.isSecret`),
   * which is why this is a predicate rather than a boolean flag: exactly one
   * rule decides both the `aria-disabled` attribute and the reason line, so the two
   * can never disagree.
   */
  selectable?: (variable: TenantVariableEntry) => boolean;
  /**
   * Secondary reason line for a row, rendered in amber. Defaults to the
   * secret-unavailable copy for secret rows and nothing for the rest.
   */
  disabledReason?: (variable: TenantVariableEntry) => string | undefined;
  /** Why there is no row, when that is not because no variable exists: still loading, or not read. */
  emptyText?: string;
  /** Trigger contents. Defaults to the Braces icon + the "Variables" label. */
  trigger?: ReactNode;
  triggerTitle?: string;
  triggerClassName?: string;
}

/**
 * The shared "pick a tenant variable" dropdown (#3409).
 *
 * Extracted from `ScriptVariablePicker` when PR3 added parameter bindings: the
 * two surfaces need the SAME menu — same ordering, same disabled-secret row
 * with its amber reason — but different payloads (a `{{var.x}}` token at the
 * caret vs. a bare key stored on a parameter definition). Only the payload and
 * the trigger chrome are parameterised; the rows and the keys are those of
 * `VariableMenu`, so a secret can never become selectable on one surface but
 * not the other.
 */
export default function TenantVariableMenu({
  variables,
  onSelect,
  formatDetail = variableToken,
  selectable = variable => !variable.isSecret,
  disabledReason,
  emptyText,
  trigger,
  triggerTitle,
  triggerClassName,
}: TenantVariableMenuProps) {
  const { t } = useTranslation('scripts');
  const reasonFor =
    disabledReason ??
    ((variable: TenantVariableEntry) =>
      variable.isSecret ? t('scriptForm.variables.secretUnavailable') : undefined);

  return (
    <VariableMenu
      groups={[
        {
          id: 'variables',
          rows: variables.map(v => ({
            id: v.key,
            label: v.description || v.key,
            detail: formatDetail(v.key),
            disabled: !selectable(v),
            reason: reasonFor(v),
          })),
        },
      ]}
      onSelect={onSelect}
      emptyText={emptyText ?? t('scriptForm.variables.empty')}
      trigger={
        trigger ?? (
          <>
            <Braces className="h-3.5 w-3.5" />
            {t('scriptForm.variables.button')}
          </>
        )
      }
      triggerTitle={triggerTitle ?? t('scriptForm.variables.insertTitle')}
      triggerClassName={cn(
        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition hover:bg-muted',
        triggerClassName
      )}
    />
  );
}
