import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

const FOCUSABLE = 'a[href],button,input,select,textarea,[tabindex]';
const ROW = 'tr[data-row-index]';
const MODAL = '[role="dialog"][aria-modal="true"]';

/** Keys a text entry or a select uses for itself; the list leaves them alone there. */
const OWN_KEYS_TARGET = 'select,textarea,input:not([type="checkbox"]):not([type="radio"])';

/**
 * Controls that do something on Enter themselves (follow, press, open a menu):
 * Enter on them is theirs, never "open the row". A checkbox does nothing on
 * Enter (Space ticks it), so Enter there opens the row.
 */
const OWN_ENTER_TARGET = [
  'a[href]',
  'button',
  'summary',
  'select',
  'textarea',
  'input:not([type="checkbox"])',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="switch"]',
  '[role="option"]',
  '[role="combobox"]',
].join(',');

export interface RovingRows {
  tbodyRef: RefObject<HTMLTableSectionElement | null>;
  onBodyKeyDown(event: ReactKeyboardEvent<HTMLElement>): void;
  onBodyFocus(event: ReactFocusEvent<HTMLElement>): void;
  activeIndex: number;
}

function rowsOf(body: HTMLElement | null): HTMLElement[] {
  return body ? Array.from(body.querySelectorAll<HTMLElement>(ROW)) : [];
}

function focusablesOf(row: Element): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>(FOCUSABLE));
}

/** A control in the name cell's lead (`[data-row-lead]`: a group toggle, a link beside it) is not the name. */
const notLead = (el: HTMLElement) => !el.closest('[data-row-lead]');

/**
 * The link of the row's name cell: what clicking the row's name opens. A row
 * whose name opens a dialog instead of a page marks its button `data-row-open`.
 */
function nameLink(row: Element): HTMLElement | null {
  const links = row.querySelectorAll<HTMLElement>('[data-name-cell] a[href], [data-name-cell] button[data-row-open]');
  return Array.from(links).find(notLead) ?? null;
}

/** The row's name link, or its first control when it has none. */
function nameTarget(row: Element): HTMLElement | null {
  const nameCell = row.querySelector('[data-name-cell]');
  const inName = nameCell ? focusablesOf(nameCell).find(notLead) : undefined;
  if (inName) return inName;
  return focusablesOf(row).find((el) => !el.hasAttribute('disabled') && notLead(el)) ?? null;
}

/**
 * One active row instead of one tab stop per row: only the active row's
 * controls are in the tab order, Up/Down/Home/End move the active row and focus
 * its name link, and a row that disappears under focus hands focus to the row
 * that took its place. The rows are `tr[data-row-index]` inside `tbodyRef`.
 *
 * With `openOnEnter`, Enter from the row (its checkbox, or anything focusable
 * that has no Enter of its own) opens it: it clicks the name cell's link, so it
 * goes where clicking the name goes (or presses its `data-row-open` button). Space still ticks the checkbox, and Enter
 * on a link, button or menu inside the row is left to it. A row whose name has
 * no link opens nothing.
 */
export function useRovingRows({
  rowKeys,
  openOnEnter = false,
}: {
  rowKeys: readonly string[];
  openOnEnter?: boolean;
}): RovingRows {
  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const lastFocused = useRef<{ key: string; index: number } | null>(null);
  const rowCount = rowKeys.length;
  const clamped = rowCount === 0 ? 0 : Math.min(activeIndex, rowCount - 1);

  const applyTabStops = useCallback((active: number) => {
    rowsOf(tbodyRef.current).forEach((row, index) => {
      const tabIndex = index === active ? 0 : -1;
      for (const el of focusablesOf(row)) el.tabIndex = tabIndex;
    });
  }, []);

  const focusRow = useCallback(
    (index: number) => {
      const row = rowsOf(tbodyRef.current)[index];
      if (!row) return;
      applyTabStops(index);
      setActiveIndex(index);
      nameTarget(row)?.focus();
    },
    [applyTabStops],
  );

  // Runs after every render: cell content is rendered by callers and can bring
  // new controls at any time, so their tab stops are set from the DOM.
  useIsomorphicLayoutEffect(() => {
    applyTabStops(clamped);
    if (clamped !== activeIndex) setActiveIndex(clamped);

    const last = lastFocused.current;
    if (!last || rowCount === 0) return;
    const active = document.activeElement;
    const focusLost = !active || active === document.body;
    // Behind an open dialog the focus is the dialog's; once it closed, `useListFocus` finds the place.
    if (focusLost && !rowKeys.includes(last.key) && !document.querySelector(MODAL)) {
      lastFocused.current = null;
      focusRow(Math.min(last.index, rowCount - 1));
    }
  });

  const onBodyFocus = useCallback(
    (event: ReactFocusEvent<HTMLElement>) => {
      const row = (event.target as HTMLElement).closest<HTMLElement>(ROW);
      if (!row || !tbodyRef.current?.contains(row)) return;
      const index = Number(row.dataset.rowIndex);
      if (!Number.isInteger(index)) return;
      lastFocused.current = { key: rowKeys[index] ?? '', index };
      if (index !== activeIndex) {
        applyTabStops(index);
        setActiveIndex(index);
      }
    },
    [activeIndex, applyTabStops, rowKeys],
  );

  const onBodyKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement;
      if (target.matches(OWN_KEYS_TARGET)) return;
      const row = target.closest<HTMLElement>(ROW);
      if (!row) return;
      if (event.key === 'Enter') {
        // Only a plain, first press opens: Shift+Enter would click the name link
        // as a plain click (not a new window), a held key would open it again,
        // and an Enter a control handled (or owns) is that control's.
        if (!openOnEnter || event.shiftKey || event.repeat || event.defaultPrevented || target.matches(OWN_ENTER_TARGET)) return;
        const link = nameLink(row);
        if (!link) return;
        event.preventDefault();
        link.click();
        return;
      }
      const current = Number(row.dataset.rowIndex);
      let next: number;
      switch (event.key) {
        case 'ArrowDown':
          next = Math.min(current + 1, rowCount - 1);
          break;
        case 'ArrowUp':
          next = Math.max(current - 1, 0);
          break;
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = rowCount - 1;
          break;
        default:
          return;
      }
      event.preventDefault();
      focusRow(next);
    },
    [focusRow, rowCount, openOnEnter],
  );

  return { tbodyRef, onBodyKeyDown, onBodyFocus, activeIndex: clamped };
}
