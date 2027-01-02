import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, MoreHorizontal } from 'lucide-react';
import { useMenuKeyboard } from '../billing/shared/menuKeyboard';
import { armGestureTailGuard, armTouchTailGuard } from './Dialog';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';

export interface ActionMenuItem {
  id: string;
  label: string;
  /** Second, muted line under the label (e.g. a contact's email and phone). */
  description?: string;
  /** What the item does, one muted line under the label. Unlike `description`,
   *  which is read as part of the name, it is the item's accessible description. */
  hint?: string;
  /** Renders the item as a real link (`<a role="menuitem">`) so `mailto:`/`tel:`
   *  and record links stay middle-clickable. `onSelect` is optional then. */
  href?: string;
  /** Required unless `href` is set; still called (after focus returns to the
   *  trigger) when both are present. */
  onSelect?: () => void;
  /** `destructive` renders the item in the destructive colour: reserve it for
   *  actions that cannot be undone (merge), not for reversible ones (archive). */
  tone?: 'default' | 'destructive';
  /** Draws a divider above this item — grouping without a separate item type. */
  separatorBefore?: boolean;
  testId?: string;
  /** An on/off option (`role="menuitemcheckbox"`, `aria-checked`, a check
   *  mark when on); `onSelect` switches it. Leave unset for a plain action. */
  checked?: boolean;
  /** Shown and announced (`aria-disabled`), still reachable by the arrow keys,
   *  but a click, Enter or Space does nothing — `description` can say why. */
  disabled?: boolean;
  /** The menu's `note` holds for this item: it is the item's accessible description. */
  describedByNote?: boolean;
  /** Extra `data-*` attributes on the item, e.g. the device registry's
   *  `data-device-action` id that menu parity tests read. */
  dataAttributes?: Record<`data-${string}`, string>;
}

export interface ActionMenuProps {
  /** Accessible name of the trigger, e.g. "More actions". */
  label: string;
  items: ActionMenuItem[];
  /** One line above the items, in view while they scroll; items it holds for set `describedByNote`. */
  note?: string;
  testId?: string;
  /** Classes on the trigger button. Defaults to the secondary-button look. */
  triggerClassName?: string;
  /** Tab index of the trigger; a roving-tabindex row passes -1 for every row but the active one. */
  triggerTabIndex?: number;
  /** Content of the trigger button in place of the default `MoreHorizontal`
   *  icon (e.g. an icon plus a visible label). `label` stays its accessible name. */
  trigger?: ReactNode;
  /** Open from the start: the press that asked for the menu came before its items were known. */
  defaultOpen?: boolean;
  /** Told of every opening and closing, but not of `defaultOpen`. */
  onOpenChange?: (open: boolean) => void;
  /** The label names something that must not appear in a tooltip (a person who asked for access). It stays the accessible name. */
  noTitle?: boolean;
}

/**
 * Overflow menu for a header's or a row's rare actions, per the WAI-ARIA
 * menu-button pattern: trigger carries `aria-haspopup="menu"` + `aria-expanded`,
 * the popup is `role="menu"` of `role="menuitem"`s, the first item takes focus
 * on open, Arrow/Home/End move between items, Tab and an outside click close,
 * and Escape closes and returns focus to the trigger. On the trigger itself
 * ArrowDown opens the menu too, except in a list row, where the arrow keys move
 * between the rows (`useRovingRows`). Renders nothing when there
 * are no items, so callers can pass a permission-filtered list without
 * guarding the trigger themselves.
 *
 * The popup renders through a portal into `document.body` with `position:
 * fixed`, anchored to the trigger's rect. A row menu lives inside
 * `ResponsiveTable`'s `overflow-x-auto` wrapper, and any non-visible overflow
 * on one axis clips BOTH axes — an `absolute` popup was cut off by the table
 * on the last rows. It flips above the trigger when there is no room below,
 * opens rightward when right-aligning it would cross the content area's left
 * edge, and follows the trigger on scroll/resize.
 *
 * What an item opens can draw a button where the item was: the rest of a double
 * click or double tap on an item is swallowed (`armGestureTailGuard`), and after
 * a tap, for half a second, any tap at that place (`armTouchTailGuard`), so it
 * cannot answer a question nobody has read.
 */
const MENU_GAP_PX = 4;

/** Closes the menu that is open. A press without a mouse button (a screen reader, a script) reaches no other menu. */
let closeOpenMenu: (() => void) | null = null;

export function ActionMenu({ label, items, note, testId, triggerClassName, triggerTabIndex, trigger, defaultOpen = false, onOpenChange, noTitle = false }: ActionMenuProps) {
  const [open, setOpen] = useState(defaultOpen);
  const menuId = useId();
  const noteId = `${menuId}-note`;
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // What pressed in the menu last. The click does not say it in every browser.
  const pressedBy = useRef<string | undefined>(undefined);
  const notePress = (event: ReactPointerEvent) => { pressedBy.current = event.pointerType || undefined; };
  const forgetPress = () => { pressedBy.current = undefined; };

  const close = useCallback(() => setOpen(false), []);
  const { listRef, onKeyDown: onMenuKeyDown } = useMenuKeyboard(open, close);

  const report = useRef(onOpenChange);
  report.current = onOpenChange;
  const reported = useRef(open);
  useEffect(() => {
    if (reported.current === open) return;
    reported.current = open;
    report.current?.(open);
  }, [open]);

  // One menu at a time.
  useEffect(() => {
    if (!open) return;
    closeOpenMenu?.();
    closeOpenMenu = close;
    return () => { if (closeOpenMenu === close) closeOpenMenu = null; };
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const onDocumentMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      // The popup is portalled out of `rootRef`, so it has to be checked too —
      // otherwise a mousedown on an item closes the menu before its click lands.
      if (rootRef.current?.contains(target) || listRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onDocumentMouseDown);
    return () => document.removeEventListener('mousedown', onDocumentMouseDown);
  }, [open]);

  const [menuStyle, setMenuStyle] = useState<CSSProperties>({ position: 'fixed', top: 0, right: 0 });

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      // The menu's full height (scrollHeight), not the height a previous cap left it.
      const menuHeight = listRef.current?.scrollHeight ?? 0;
      const below = rect.bottom + MENU_GAP_PX;
      // Flip above the trigger when the menu would run off the viewport bottom
      // and there is more room above than below.
      const flip = below + menuHeight > window.innerHeight && rect.top > window.innerHeight - rect.bottom;
      // Never past the window edge: a menu taller than the room on its side is
      // capped to that room and scrolls inside (#14049).
      const room = Math.max(0, flip ? rect.top - 2 * MENU_GAP_PX : window.innerHeight - below - MENU_GAP_PX);
      const height = Math.min(menuHeight, room);
      // Aligned to the trigger's right edge, unless that carries the menu past
      // the left edge of the content area (<main>, else the window): a trigger
      // at the start of a toolbar then opens rightward instead of over the
      // sidebar (#14316).
      const menuWidth = listRef.current?.getBoundingClientRect().width ?? 0;
      const contentLeft = trigger.closest('main')?.getBoundingClientRect().left ?? 0;
      const horizontal: CSSProperties = rect.right - menuWidth < contentLeft
        ? { left: Math.max(0, Math.min(rect.left, window.innerWidth - menuWidth)) }
        : { right: Math.max(0, window.innerWidth - rect.right) };
      setMenuStyle({
        position: 'fixed',
        top: flip ? Math.max(MENU_GAP_PX, rect.top - MENU_GAP_PX - height) : below,
        ...horizontal,
        maxHeight: room,
      });
    };
    place();
    // Capture phase: a scroll inside ANY ancestor (the table's own x-scroller
    // included) moves the trigger, and scroll events do not bubble.
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [open, listRef]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    // The popup is portalled to the end of <body>, so a natural Tab from an
    // item would leave the page. Hand focus to the trigger first (no
    // preventDefault): the browser's Tab / Shift+Tab then moves on from the row.
    if (event.key === 'Tab') triggerRef.current?.focus();
    onMenuKeyDown(event);
  };

  // Enter and Space reach the trigger as its click. A key taken here is not for
  // the page around it: one that opens the menu itself would close it again.
  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape' && open) {
      setOpen(false);
    } else if (event.key === 'ArrowDown' && !event.currentTarget.closest('tr[data-row-index]')) {
      // An open menu took focus when it opened; it is asked for again.
      if (open) onMenuKeyDown(event);
      else setOpen(true);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  if (items.length === 0) return null;

  const itemClass = (item: ActionMenuItem) =>
    `block w-full px-3 [overflow-wrap:anywhere] py-1.5 pointer-coarse:min-h-11 pointer-coarse:py-3 text-left text-sm hover:bg-accent focus-visible:bg-accent ${
      item.tone === 'destructive' ? 'text-destructive' : ''
    } ${item.disabled ? 'cursor-not-allowed opacity-50' : ''}`;

  const activate = (item: ActionMenuItem, event: ReactMouseEvent) => {
    if (item.disabled) {
      // A disabled link must not navigate either.
      event.preventDefault();
      return;
    }
    // A press by mouse or touch; a key reports 0. Before the handler, which may draw at once.
    if (event.detail > 0) {
      armGestureTailGuard();
      const by = pressedBy.current ?? (window.matchMedia?.('(pointer: coarse)')?.matches ? 'touch' : 'mouse');
      if (by !== 'mouse') armTouchTailGuard(event);
    }
    forgetPress();
    // Focus the trigger BEFORE the item unmounts and before the handler runs:
    // a dialog opened by `onSelect` captures `document.activeElement` on mount
    // as its restore target, and without this it captured <body> (the
    // menuitem was already gone in the same commit).
    triggerRef.current?.focus();
    setOpen(false);
    item.onSelect?.();
    // A link item to a tab of the page that is already open (#4229).
    if (item.href) claimSamePageHashClick(event as ReactMouseEvent<HTMLAnchorElement>, item.href);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={noTitle ? undefined : label}
        tabIndex={triggerTabIndex}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={handleTriggerKeyDown}
        className={
          triggerClassName ??
          'inline-flex h-9 items-center justify-center rounded-md border bg-background px-2.5 text-sm font-medium transition hover:bg-muted'
        }
      >
        {trigger ?? <MoreHorizontal className="h-4 w-4" aria-hidden="true" />}
      </button>
      {open && createPortal(
        <div
          ref={listRef}
          role="menu"
          aria-label={label}
          onKeyDown={handleKeyDown}
          onPointerDownCapture={notePress}
          onPointerCancelCapture={forgetPress}
          onTouchStartCapture={() => { pressedBy.current = 'touch'; }}
          style={menuStyle}
          className={`z-50 w-max min-w-44 max-w-[min(28rem,calc(100vw-1rem))] overflow-x-hidden overflow-y-auto overscroll-contain rounded-md border bg-popover py-1 shadow-md ${note ? 'scroll-pt-20' : ''}`}
        >
          {note && (
            <p id={noteId} role="none" className="sticky top-0 z-10 -mt-1 mb-1 max-w-80 border-b bg-popover px-3 py-2 text-xs text-muted-foreground">
              {note}
            </p>
          )}
          {items.map((item) => {
            const name = (
              <>
                {item.label}
                {item.description && <span className="block max-w-80 text-xs text-muted-foreground">{item.description}</span>}
              </>
            );
            const nameId = `${menuId}-${item.id}-name`;
            const hintId = `${menuId}-${item.id}-hint`;
            const text = item.hint ? (
              <>
                <span id={nameId}>{name}</span>
                <span id={hintId} className="block max-w-80 text-xs text-muted-foreground">{item.hint}</span>
              </>
            ) : name;
            const byNote = item.describedByNote && note ? noteId : undefined;
            const described = item.hint
              ? { 'aria-labelledby': nameId, 'aria-describedby': byNote ? `${byNote} ${hintId}` : hintId }
              : byNote ? { 'aria-describedby': byNote } : undefined;
            // An on/off option keeps its label in line with the others and draws the check mark in a gutter.
            const body =
              item.checked === undefined ? (
                text
              ) : (
                <span className="flex items-start gap-2">
                  <Check className={`mt-0.5 h-4 w-4 shrink-0 ${item.checked ? '' : 'invisible'}`} aria-hidden="true" />
                  <span>{text}</span>
                </span>
              );
            return (
              <Fragment key={item.id}>
                {item.separatorBefore && <div role="separator" className="my-1 border-t" />}
                {item.href ? (
                  <a {...item.dataAttributes} {...described} role="menuitem" tabIndex={-1} href={item.href} data-testid={item.testId} aria-disabled={item.disabled ? 'true' : undefined} onClick={(e) => activate(item, e)} className={itemClass(item)}>
                    {body}
                  </a>
                ) : (
                  <button
                    {...item.dataAttributes}
                    {...described}
                    type="button"
                    role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                    aria-checked={item.checked === undefined ? undefined : item.checked}
                    tabIndex={-1}
                    data-testid={item.testId}
                    aria-disabled={item.disabled ? 'true' : undefined}
                    onClick={(e) => activate(item, e)}
                    className={itemClass(item)}
                  >
                    {body}
                  </button>
                )}
              </Fragment>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}
