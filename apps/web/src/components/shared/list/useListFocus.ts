import { useEffect, useRef, type RefObject } from 'react';
import { borrow } from '../states/StateRegion';

const MODAL = '[role="dialog"][aria-modal="true"]';
/** Drawn over the list and opened from it: focus in one has not left the list. */
const OVERLAY = `${MODAL},[role="menu"]`;
const ROW = '[data-focus-row]';
const CONTROL = 'a[href],button,input,select,textarea,[tabindex]';
const HEADING = 'h1,h2,h3,h4,h5,h6';
const SEARCH = 'input[type="search"],[role="search"] input,[data-list-search]';
/** `Dialog` gives focus back in an effect that can run some frames after it went. */
const GIVE_BACK_MS = 50;

/** Where the focus is: enough to find the place again once the control is gone. */
interface Place {
  control: Element;
  tag: string;
  name: string;
  /** The row it is in, or null. */
  row: string | null;
  /** The number of rows before it. */
  index: number;
}

const nameOf = (el: Element): string => (el.getAttribute('aria-label') ?? el.textContent ?? '').trim();

/** Each row once, in order: a responsive list draws it as a table row and as a card. */
function rowsOf(root: Element): Map<string, HTMLElement[]> {
  const rows = new Map<string, HTMLElement[]>();
  for (const el of root.querySelectorAll<HTMLElement>(ROW)) {
    const key = el.dataset.focusRow!;
    rows.set(key, [...(rows.get(key) ?? []), el]);
  }
  return rows;
}

function placeOf(root: Element, control: Element): Place {
  const row = control.closest<HTMLElement>(ROW)?.dataset.focusRow ?? null;
  const rows = [...rowsOf(root)];
  const index = row !== null
    ? rows.findIndex(([key]) => key === row)
    : rows.filter(([, els]) => els.some((el) => control.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING)).length;
  return { control, tag: control.tagName, name: nameOf(control), row, index };
}

/** False when it cannot take focus: disabled, or in the layout that is not shown at this width. */
type Take = (el: HTMLElement) => boolean;

const controlsOf = (root: Element): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(CONTROL)].filter((el) => !el.matches(':disabled'));

/** The control that was lost, drawn again. */
const again = (controls: HTMLElement[], { tag, name }: Place): HTMLElement[] =>
  name === '' ? [] : controls.filter((el) => el.tagName === tag && nameOf(el) === name);

/** What a row offers first: what its `data-focus-first` marks, or what is in its name cell. */
const naming = (controls: HTMLElement[]): HTMLElement[] =>
  controls.filter((el) => el.matches('[data-focus-first]') || (el.closest('[data-name-cell]') && !el.closest('[data-row-lead]')));

function takeRow(take: Take, els: HTMLElement[] | undefined, was?: Place): boolean {
  return (els ?? []).some((el) => {
    const controls = controlsOf(el);
    return [...(was ? again(controls, was) : []), ...naming(controls), ...controls].some(take);
  });
}

/** The control outside the rows, drawn again. Two of one name can be of two things, so neither is it. */
function takeAgain(take: Take, root: Element, was: Place): boolean {
  const same = again(controlsOf(root).filter((el) => !el.closest(ROW)), was);
  return same.length === 1 && take(same[0]!);
}

const headingOf = (root: Element): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>(HEADING)].find((el) => !el.closest(ROW));

/**
 * The one rule for focus in a list whose controls come and go. When the control
 * that had it is gone (its row left the list, the list was read again, the last
 * page was loaded, the filters were cleared) and focus would be left on the
 * page's body, it goes to:
 *  1. the same control, if it is drawn again;
 *  2. its row, else the row that took its place. For a control under the rows
 *     ("Load more") that is the first new row;
 *  3. for a control above the rows, or a list without any: the first heading
 *     inside `root`, else its search field, else `root` itself.
 * While the list is being read, focus waits on the heading or on `root`, until
 * a key or a press shows that the person went on from there.
 *
 * `root` stays mounted around the whole list. Its rows carry `data-focus-row`
 * with their id, and what opens a row `data-focus-first` unless it is in the
 * row's name cell. Focus that the person moves or drops is left alone.
 */
export function useListFocus(root: RefObject<HTMLElement | null>, label: string): void {
  const labelRef = useRef(label);
  labelRef.current = label;

  useEffect(() => {
    let last: Place | null = null;
    /** Holds the focus until the rows are there. */
    let standIn: HTMLElement | null = null;
    /** The person works with keys: focus that moves is to be seen. After a press they may have scrolled on. */
    let byKeyboard = true;
    const take: Take = (el) => {
      el.focus({ preventScroll: !byKeyboard });
      return document.activeElement === el;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;

    const forget = () => {
      last = standIn = null;
      clearTimeout(timer);
      timer = undefined;
      observer.disconnect();
    };
    const note = (target: EventTarget | null) => {
      if (!(target instanceof Element) || target === standIn) return;
      if (root.current?.contains(target)) {
        last = placeOf(root.current, target);
        standIn = null;
        observer.observe(document.body, { childList: true, subtree: true });
      } else if (!target.closest(OVERLAY)) forget();
    };

    const lend = (el: HTMLElement) => {
      borrow(el, el === root.current ? { tabindex: '-1', role: 'group', 'aria-label': labelRef.current } : { tabindex: '-1' });
      // The person may have scrolled on since.
      el.focus({ preventScroll: true });
    };
    const land = (el: HTMLElement, was: Place) => {
      const rows = rowsOf(el);
      const inRows = was.row !== null || was.index > 0;
      if (was.row !== null ? takeRow(take, rows.get(was.row), was) : takeAgain(take, el, was)) return;
      if (inRows && takeRow(take, [...rows.values()][Math.min(was.index, rows.size - 1)])) return;
      const heading = headingOf(el);
      // Not the search for a control of the rows: they can still be on their way.
      if (!heading && !inRows && [...el.querySelectorAll<HTMLElement>(SEARCH)].some(take)) return;
      standIn = heading ?? el;
      if (document.activeElement !== standIn) lend(standIn);
    };

    const check = () => {
      timer = undefined;
      const el = root.current;
      if (!el || !last || document.querySelector(MODAL)) return;
      const active = document.activeElement;
      const nowhere = !active || active === document.body;
      if (last.control.isConnected) {
        // Rows can have come or gone around it.
        if (el.contains(last.control)) last = placeOf(el, last.control);
      } else if (nowhere || active === standIn) land(el, last);
    };
    // Not at once: a dialog that closes gives focus back itself when it can.
    const observer = new MutationObserver(() => {
      timer ??= setTimeout(check, GIVE_BACK_MS);
    });

    const onFocusIn = (event: FocusEvent) => note(event.target);
    // A press on nothing drops the focus on purpose. A press on a control counts
    // as using it: not every browser focuses a pressed button.
    const onPointerDown = ({ target }: PointerEvent) => {
      byKeyboard = false;
      const control = target instanceof Element ? target.closest(CONTROL) : null;
      if (control) note(control);
      else if (!(target instanceof Element && target.closest(OVERLAY))) forget();
    };
    const onKeyDown = () => {
      byKeyboard = true;
      // Whoever goes on from the heading is not taken away from it.
      if (standIn) forget();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      forget();
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [root]);
}
