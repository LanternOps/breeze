// Typeahead organization picker — a select-shaped disclosure for surfaces where
// a native <select> stops scaling: an MSP with 150 orgs gets an unsearchable
// browser list. The trigger shows the current org as real text that truncates to
// a `title` tooltip (or wraps, `wraps`); opening it reveals a search input over a
// filtered listbox, where long names wrap. In a form, in place of a <select>, use
// `shared/OrgChoice.tsx`, which puts this or the browser's own choice.
//
// ARIA shape: this is NOT CatalogItemPicker's inline-input combobox — the
// trigger has to show the selected org at rest, so the text input lives inside
// the popup. The combobox role therefore belongs to the SEARCH INPUT (the
// element that actually holds focus while the user types and arrows), not to the
// trigger, which is a plain disclosure button. Arrow keys move
// `aria-activedescendant` across options whose `aria-selected` tracks the
// keyboard cursor — the committed org is conveyed by the trigger's own
// accessible name, not by aria-selected. Getting this backwards (aria-selected
// on the committed value, no activedescendant) makes arrow navigation
// completely silent to assistive tech, which on the quote header means
// committing a customer reassignment the user was never told about.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { cn } from '../../../lib/utils';
import { armGestureTailGuard, armTouchTailGuard } from '../../shared/Dialog';
import { scrollWithinNearest } from '../../../lib/scrollWithin';
import { SEARCH_MAX_LENGTH } from './usePagedBillingList';

export interface OrgComboboxOption {
  id: string;
  name: string;
  /** What tells two entries of one name apart: a line of its own in the list, in brackets in the closed field. */
  detail?: string;
}

/** An entry as the closed field shows it. */
export const inOneLine = ({ name, detail }: OrgComboboxOption) => (detail ? `${name} (${detail})` : name);

interface Props {
  options: OrgComboboxOption[];
  /** Selected org id — must be present in `options`. Build the array with
   *  `orgComboboxOptions()` below, which guarantees it. */
  value: string;
  onSelect: (id: string) => void;
  disabled?: boolean;
  /** Accessible name for the trigger (e.g. "Customer"). */
  label: string;
  /** Trigger look: 'seamless' for the header meta line (borderless until
   *  hover/focus), 'field' for form rows (always-bordered input look). */
  variant?: 'seamless' | 'field';
  /** For a form, see `shared/OrgChoice.tsx`: the id a `<label>` points to, and the id of that label,
   *  which then names the field together with what is chosen. */
  id?: string;
  labelledBy?: string;
  /** Said in the closed field while `value` is '' and no entry has that id. */
  placeholder?: string;
  invalid?: boolean;
  describedBy?: string;
  /** The closed field, e.g. to put the focus on it when Save is refused. */
  fieldRef?: Ref<HTMLButtonElement>;
  /** Look of the closed field in place of that of 'field'. */
  fieldClassName?: string;
  /** The closed field shows a long name in full, on several lines. */
  wraps?: boolean;
  /** Said when nothing matches. Defaults to the organization text. */
  noResultsText?: string;
  testId: string;
  /** Server-search mode. When set, every change to the search text is reported
   *  here and `options` is shown exactly as given — no local filtering and no
   *  result cap — because the parent supplies the server's matches (with the
   *  selected entry first). Omit it for the default local-filter behaviour. */
  onQueryChange?: (query: string) => void;
  /** What the search box holds when the list opens: for a parent that keeps the
   *  typed text. Without it the box starts empty. */
  initialQuery?: string;
  /** Text for the search box (placeholder and accessible name). Defaults to the
   *  organization search text; pass one when the list holds something else. */
  searchPlaceholder?: string;
  /** Server-search mode: what the parent has to say about its results (searching,
   *  no match, failed, only the first ones), shown and announced above the list. */
  note?: ReactNode;
  /** Adds Retry to the note, for a search that failed. */
  onRetry?: () => void;
  /** Server-search mode: reads the next matches. Given while there are more. */
  onMore?: () => void;
}

const MAX_RESULTS = 50;

/** Between the field and its list, and between the list and the edge of the window. */
const GAP_PX = 4;
/** `w-72`, for a field that is narrower. */
const LIST_WIDTH_PX = 288;
/** With less room than this beside the field, the list covers it: the keyboard of a phone leaves little. */
const LIST_ROOM_PX = 220;

/**
 * Puts the list under its field, or above it where there is more room, inside what one sees of the
 * window: the keyboard of a phone makes that smaller (`visualViewport`), not the window itself.
 * Returns the height that the list asked for.
 */
function placeList(list: HTMLElement, field: HTMLElement): number {
  const at = field.getBoundingClientRect();
  const seen = window.visualViewport;
  const top = (seen?.offsetTop ?? 0) + GAP_PX;
  const bottom = (seen?.offsetTop ?? 0) + (seen?.height ?? window.innerHeight) - GAP_PX;
  const width = Math.min(Math.max(at.width, LIST_WIDTH_PX), window.innerWidth - 2 * GAP_PX);
  list.style.width = `${width}px`;
  list.style.maxHeight = '';
  const wanted = list.offsetHeight;
  const below = bottom - at.bottom - GAP_PX;
  const above = at.top - GAP_PX - top;
  const over = wanted > below && above > below;
  const height = Math.min(wanted, bottom - top, Math.max(over ? above : below, LIST_ROOM_PX));
  const wish = over ? at.top - GAP_PX - height : at.bottom + GAP_PX;
  list.style.maxHeight = `${height}px`;
  list.style.top = `${Math.max(top, Math.min(wish, bottom - height))}px`;
  list.style.left = `${Math.max(GAP_PX, Math.min(at.left, window.innerWidth - width - GAP_PX))}px`;
  return wanted;
}

/** The height of a list without the limit that `placeList` gave it. */
function fullHeight(list: HTMLElement): number {
  const limit = list.style.maxHeight;
  list.style.maxHeight = '';
  const height = list.offsetHeight;
  list.style.maxHeight = limit;
  return height;
}

/**
 * Builds an options array that satisfies the `value ∈ options` invariant: sorts
 * by name and prepends the selected org when the caller's list doesn't contain
 * it (an All-orgs scope that hasn't loaded it, a cross-partner quote, ...).
 *
 * This exists as a function because both call sites had hand-rolled the same
 * six-line prepend, each ending in an `as` cast that fabricated a partial
 * Organization to satisfy the array's element type. Mapping down to `{id, name}`
 * is what removes the need for the cast — the wide type was never wanted here.
 */
export function orgComboboxOptions(
  orgs: readonly { id: string; name: string }[],
  selectedId: string,
  selectedFallbackName: string,
): OrgComboboxOption[] {
  const sorted = orgs
    .map((o) => ({ id: o.id, name: o.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return sorted.some((o) => o.id === selectedId)
    ? sorted
    : [{ id: selectedId, name: selectedFallbackName }, ...sorted];
}

export function OrgCombobox({ options, value, onSelect, disabled, label, variant = 'field', testId, id, labelledBy, placeholder, invalid, describedBy, fieldRef, fieldClassName, wraps = false, noResultsText, onQueryChange, initialQuery = '', searchPlaceholder, note, onRetry, onMore }: Props) {
  const { t } = useTranslation('billing');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const valueId = useId();
  const listId = useId();
  const capNoteId = useId();
  const optionId = (id: string) => `${listId}-opt-${id}`;
  const serverMode = onQueryChange !== undefined;
  const searchText = searchPlaceholder ?? t('billingUi.orgCombobox.searchPlaceholder');

  // Query reporting (server mode). Nothing is reported on mount: the query
  // starts empty, and the parent's initial options already answer ''. After
  // that, every change is reported — including the reset to `initialQuery` when
  // the popup reopens, so the parent never keeps showing results for a query the
  // input no longer holds. The last-reported ref suppresses duplicate reports.
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;
  const lastReportedRef = useRef('');
  const changeQuery = (next: string) => {
    setQuery(next);
    if (next !== lastReportedRef.current) {
      lastReportedRef.current = next;
      onQueryChangeRef.current?.(next);
    }
  };

  const selected = options.find((o) => o.id === value);

  const { results, truncated } = useMemo(() => {
    // Server mode: the parent already searched; show its list untouched.
    if (serverMode) return { results: options, truncated: false };
    // Each word may stand in the name or in the detail: "harbour main" finds the site Main of Harbour.
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = options.filter((o) => {
      const text = `${o.name} ${o.detail ?? ''}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    // Truncation must be ANNOUNCED, not merely drawn: an org past position 50
    // silently missing from the browse list reads as "not a valid target" — the
    // exact failure this component exists to prevent. Focus sits in the search
    // field, so the cap note is wired to its aria-describedby below; a bare <p>
    // beside it would never reach a screen-reader user.
    const shown = matches.slice(0, MAX_RESULTS);
    // The one that is chosen is always in view while nothing is searched: past the cap it comes first.
    const chosen = words.length === 0 ? matches.findIndex((o) => o.id === value) : -1;
    if (chosen >= MAX_RESULTS) shown.splice(0, MAX_RESULTS, matches[chosen]!, ...matches.slice(0, MAX_RESULTS - 1));
    return { results: shown, truncated: matches.length > MAX_RESULTS };
  }, [options, query, serverMode, value]);

  // Where the cursor starts: at the first match, or in the whole list at the entry that is chosen. When
  // none is chosen it starts nowhere (-1): Enter on a list just opened must not choose the first
  // organization of the alphabet.
  const firstActive = (typed: string) => {
    if (serverMode || typed.trim() !== '') return 0;
    const at = options.findIndex((o) => o.id === value);
    // Past the cap it stands first, see `results`.
    return at < MAX_RESULTS ? at : 0;
  };
  useEffect(() => { setActive(firstActive(query)); }, [query]);
  // Server results arrive after the query changes, so the list can shrink under
  // the cursor; keep it on a real option.
  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(results.length - 1, 0)));
  }, [results.length]);
  // Focus lands in the search field on open; the list resets to the top. Focus
  // that moves on (Tab) closes the list, see `onBlur` below.
  // The top layer of the browser draws the list over a window, a drawer and every bar, and nothing around
  // it cuts it off, while it stays where it is in the page: the Tab order, the focus trap of a window and
  // `aria-modal` need no exception. jsdom and old browsers have none; there it is a fixed box.
  useLayoutEffect(() => {
    const list = popupRef.current;
    if (!open || !list || !('showPopover' in list)) return;
    // Here and not in the markup: where nothing can open it, the attribute alone would hide the list.
    list.popover = 'manual';
    if (!list.matches(':popover-open')) list.showPopover();
  }, [open]);
  /** The height that the list asked for when it got its place. */
  const placedFor = useRef(0);
  useLayoutEffect(() => {
    const list = popupRef.current, field = triggerRef.current;
    if (!open || !list || !field) return;
    const place = (e?: Event) => {
      // Its own list scrolls without the field moving.
      if (!(e?.target instanceof Node && list.contains(e.target))) placedFor.current = placeList(list, field);
    };
    place();
    const seen = window.visualViewport;
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    seen?.addEventListener('resize', place);
    seen?.addEventListener('scroll', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      seen?.removeEventListener('resize', place);
      seen?.removeEventListener('scroll', place);
    };
  }, [open]);
  // The search box stays where it is while the person types and the list gets shorter. Only a list that is
  // longer than the one that got the place gets a new one: the first answer of a server, for instance.
  useLayoutEffect(() => {
    const list = popupRef.current, field = triggerRef.current;
    if (open && list && field && fullHeight(list) > placedFor.current) placedFor.current = placeList(list, field);
  }, [open, results, note]);
  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    // Behind the letter that opened the list.
    searchRef.current?.setSelectionRange(query.length, query.length);
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // Arrow keys walk past the visible part of a long list.
  const activeRef = useRef<HTMLLIElement>(null);
  /** The pointer stands on the entry already: a list that scrolls then brings another one under it. */
  const byPointer = useRef(false);
  useEffect(() => {
    if (open && activeRef.current && !byPointer.current) scrollWithinNearest(activeRef.current);
    byPointer.current = false;
  }, [active, open]);

  // The text goes in together with the list and not after it: who types on at once would lose the first letter.
  const openWith = (text: string) => {
    changeQuery(text);
    setActive(firstActive(text));
    setOpen(true);
  };
  const close = () => { setOpen(false); triggerRef.current?.focus(); };

  const choose = (id: string, press?: MouseEvent) => {
    // The rest of a double click or double tap must not reach what the list lay over.
    if (press && press.detail > 0) {
      armGestureTailGuard();
      if ((press as Partial<PointerEvent>).pointerType === 'touch') armTouchTailGuard(press);
    }
    close();
    onSelect(id);
  };

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, results.length - 1)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); return; }
    // Without a match, too: Enter must not send the form around it.
    if (e.key === 'Enter') { e.preventDefault(); if (results[active] && !e.repeat) choose(results[active].id); }
  };

  const triggerLook =
    variant === 'seamless'
      ? 'h-7 max-w-72 gap-1 rounded-md border border-transparent bg-transparent px-1.5 text-sm text-muted-foreground hover:border-border focus:border-border'
      : 'h-9 w-full gap-2 rounded-md border bg-background px-3 text-sm';

  return (
    <div
      ref={wrapRef}
      className={`relative ${variant === 'field' ? 'w-full' : 'min-w-0'}`}
      onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      data-testid={testId}
    >
      {/* A disclosure button, not the combobox — the combobox is the search
          input this opens (see the ARIA note at the top of the file). */}
      <button
        ref={(el) => {
          triggerRef.current = el;
          if (typeof fieldRef === 'function') fieldRef(el);
          else if (fieldRef) fieldRef.current = el;
        }}
        id={id}
        type="button"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={labelledBy ? undefined : label}
        aria-labelledby={labelledBy && `${labelledBy} ${valueId}`}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        title={selected && inOneLine(selected)}
        disabled={disabled}
        // Safari puts no focus on a pressed button: the search box would lose it to the window around, which
        // closes the list before the click, and the click would open it again.
        onMouseDown={(e) => { if (open) e.preventDefault(); }}
        onClick={() => { if (open) close(); else openWith(initialQuery); }}
        onKeyDown={(e) => {
          if (open && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); return; }
          // A key that is held, such as the Enter that just chose, opens nothing again.
          if (!open && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); if (!e.repeat) openWith(initialQuery); return; }
          // As a <select> goes to the name that one types.
          if (!open && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey && !e.repeat) {
            e.preventDefault();
            openWith(e.key);
          }
        }}
        data-testid={`${testId}-trigger`}
        className={cn(
          'inline-flex min-w-0 items-center transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60',
          triggerLook,
          fieldClassName,
          wraps && ['h-auto py-1.5', fieldClassName?.includes('h-10') ? 'min-h-10' : 'min-h-9'],
        )}
      >
        {/* Falling back to the raw id is deliberately ugly: a blank trigger is
            indistinguishable from "no customer", so a violated `value ∈ options`
            invariant should look broken rather than look empty. */}
        <span id={valueId} className={cn('min-w-0 flex-1 text-left', wraps ? 'wrap-anywhere' : 'truncate', !selected && value === '' && 'text-muted-foreground')}>
          {selected ? inOneLine(selected) : value || placeholder}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={popupRef}
          // A press beside the entries, on a note or an edge, leaves the focus in the search box: from
          // the page itself the next Escape would close the window around.
          onMouseDown={(e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}
          // Closes only the list, not a dialog around it, wherever in the list the focus is.
          onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}
          className="fixed inset-auto z-50 m-0 flex flex-col overflow-hidden rounded-md border bg-card p-0 text-left text-foreground shadow-lg print:hidden"
          data-testid={`${testId}-popover`}
        >
          <div className="shrink-0 border-b p-1.5">
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => changeQuery(e.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder={searchText}
              maxLength={serverMode ? SEARCH_MAX_LENGTH : undefined}
              aria-label={searchText}
              role="combobox"
              aria-expanded
              // Only reference ids that are actually in the DOM: the list is not
              // rendered on a no-match query, and a dangling aria-controls on an
              // expanded combobox is worse than none.
              aria-controls={results.length > 0 ? listId : undefined}
              aria-activedescendant={results[active] ? optionId(results[active].id) : undefined}
              aria-describedby={truncated || note ? capNoteId : undefined}
              aria-autocomplete="list"
              data-testid={`${testId}-search`}
              className="h-8 w-full rounded-sm border-0 bg-transparent px-2 text-sm focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          {truncated && (
            <p id={capNoteId} className="border-b px-3 py-1.5 text-xs text-muted-foreground" data-testid={`${testId}-cap-note`}>
              {t('billingUi.orgCombobox.capNote', { count: MAX_RESULTS })}
            </p>
          )}
          {note && (
            <p id={capNoteId} role="status" className="border-b px-3 py-1.5 text-xs text-muted-foreground" data-testid={`${testId}-note`}>
              {note}
              {onRetry && (
                <button
                  type="button"
                  // The button goes away with the failure; typing goes on in the search box.
                  onClick={() => { searchRef.current?.focus(); onRetry(); }}
                  className="ml-1 font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`${testId}-retry`}
                >
                  {t('common:stateParts.error.retry')}
                </button>
              )}
            </p>
          )}
          {results.length > 0 ? (
            // Not a stop for Tab, which a box that scrolls is in some browsers: the arrows walk through it.
            <ul id={listId} role="listbox" tabIndex={-1} aria-label={label} className="max-h-64 min-h-0 overflow-y-auto overscroll-contain py-1" data-testid={`${testId}-list`}>
              {results.map((o, idx) => (
                // aria-selected tracks the KEYBOARD cursor, not the committed
                // value — that is what makes arrow navigation audible. The
                // committed org is already carried by the trigger's accessible
                // name, and is shown here visually by the bold weight.
                <li key={o.id} ref={idx === active ? activeRef : undefined} id={optionId(o.id)} role="option" aria-selected={idx === active}>
                  <button
                    type="button"
                    tabIndex={-1}
                    onMouseEnter={() => { if (idx !== active) { byPointer.current = true; setActive(idx); } }}
                    onClick={(e) => choose(o.id, e.nativeEvent)}
                    title={inOneLine(o)}
                    data-testid={`${testId}-option-${o.id}`}
                    className={`block w-full wrap-anywhere px-3 py-1.5 text-left text-sm ${idx === active ? 'bg-muted' : ''} ${o.id === value ? 'font-medium' : ''}`}
                  >
                    {o.detail ? (
                      <>
                        <span className="block wrap-anywhere">{o.name}</span>{' '}
                        <span className="block text-xs text-muted-foreground wrap-anywhere">{o.detail}</span>
                      </>
                    ) : o.name}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-3 py-2 text-xs text-muted-foreground" data-testid={`${testId}-noresults`}>
              {noResultsText ?? t('billingUi.orgCombobox.noResults')}
            </p>
          )}
          {onMore && (
            <div className="border-t p-1.5">
              <button
                type="button"
                // As with Retry: the button can go away, and typing goes on in the search box.
                onClick={() => { searchRef.current?.focus(); onMore(); }}
                className="w-full rounded-sm px-2 py-1 text-xs font-medium text-primary hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`${testId}-more`}
              >
                {t('billingUi.listFooter.loadMore')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default OrgCombobox;
