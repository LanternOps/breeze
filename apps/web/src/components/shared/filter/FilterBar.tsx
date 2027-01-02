import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { SlidersHorizontal } from 'lucide-react';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { useMediaQuery } from '../../../hooks/useMediaQuery';
import { formatNumber } from '../../../lib/i18n/format';
import { defaultConditionForField } from '../../filters/defaultFilterValue';
import { ActiveChips } from './ActiveChips';
import { AddFilter } from './AddFilter';
import { AdvancedFilter } from './AdvancedFilter';
import { ChipStrip } from './ChipStrip';
import { conditionIsReady } from './conditionIsReady';
import { conditionText } from './conditionText';
import { unreadableValue } from '../list/listFilterCodec';
import { fieldLookup, fieldsToAdd } from './fieldLookup';
import { dropOrphans, mayOffer, mergeChoices, ownConditions, quickFilterOn, toggleQuickFilter, withCondition } from './filterGroup';
import { FilterDrawer } from './FilterDrawer';
import type { PartId } from './partId';
import { SearchBox } from './SearchBox';
import type { FilterBarProps, QuickFilter, SetListFilter } from './types';

const NO_CHIPS: readonly QuickFilter[] = [];

/**
 * The one filter bar for a list: search, one-click filters, Add filter,
 * Groups and Advanced in a row, and under it what is applied. It knows only
 * the fields it is given and keeps its state where the page says (`state`).
 * Below `sm` the last three open from one Filters button, in a drawer, and with
 * `foldEnd` the page's own controls too.
 */
export function FilterBar({
  state,
  fields,
  deviceFields,
  quickFilters = NO_CHIPS,
  impliedConditions,
  hiddenFields,
  supports,
  search = false,
  groups,
  advanced: advancedWanted = true,
  presetChip,
  conditionEditor,
  describe,
  valueFooter,
  filterFooter,
  onFieldsOpen,
  end,
  foldEnd,
  testId,
  testIds,
}: FilterBarProps): JSX.Element {
  const { t } = useTranslation('common');
  const narrow = useMediaQuery('(max-width: 639.98px)');
  const { filter } = state;
  // Without a field to filter on, Add filter, Advanced and the drawer would open an empty list.
  const fieldless = fields.length === 0 && deviceFields === undefined && !groups;
  const advanced = advancedWanted && !fieldless;
  // Without a drawer it stays in the bar.
  const endInDrawer = foldEnd !== undefined && narrow && !fieldless;
  const searchOnly = fieldless && quickFilters.length === 0 && !end;
  // What is on screen to be edited. A draft or an open edit is of one of these and goes when it changes,
  // so it is never applied to a filter the person did not see when starting it.
  const filterKey = JSON.stringify([state.listKey, state.unreadable, state.unreadableFilter, filter]);
  const idOf: PartId = (part) => testIds?.(part) ?? `${testId}-${part}`;
  const lookup = useMemo(() => fieldLookup(fields, deviceFields, hiddenFields), [fields, deviceFields, hiddenFields]);
  const addable = useMemo(() => fieldsToAdd(lookup, filter, supports), [lookup, filter, supports]);
  // A chip on a field the list pins says nothing; one the page cannot send stays only while it is on, to turn off.
  const chips = useMemo(
    () =>
      quickFilters.filter(
        (chip) =>
          !hiddenFields?.includes(chip.condition.field) &&
          (quickFilterOn(filter, chip, lookup.holdsOne) || mayOffer(supports, filter, toggleQuickFilter(filter, chip, quickFilters, lookup.holdsOne))),
      ),
    [quickFilters, hiddenFields, filter, supports, lookup],
  );

  // The most room that the chips asked for since the bar stands here. Where their counts follow the typing, a bar that
  // takes one line with two chips and two with four would move the list with each key.
  const [asked, setAsked] = useState(0);
  const ask = useCallback((width: number) => setAsked((most) => Math.max(most, width)), []);

  // A cleared search box starts again, with nothing waiting in it.
  const [clears, setClears] = useState(0);
  const [started, setStarted] = useState<{ condition: FilterCondition; on: string } | null>(null);
  // Gone for good, so going back to the first filter does not bring it back.
  if (started && started.on !== filterKey) setStarted(null);
  const draft = started?.on === filterKey ? started.condition : null;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Opened from four places: the button, a chip, a group's rule and a link that cannot be read.
  const fieldsOpen = useRef(onFieldsOpen);
  fieldsOpen.current = onFieldsOpen;
  useEffect(() => {
    if (advancedOpen) fieldsOpen.current?.();
  }, [advancedOpen]);
  const addRef = useRef<HTMLButtonElement>(null);
  const filtersRef = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<number | FilterCondition | null>(null);
  const focusFallback = useCallback(() => (addRef.current ?? filtersRef.current)?.focus(), []);
  const rootRef = useRef<HTMLDivElement>(null);
  // Clear starts the search again and has no button to give the focus to: the new box takes it.
  useEffect(() => {
    if (fieldless && clears > 0) rootRef.current?.querySelector<HTMLElement>('[data-list-search]')?.focus();
  }, [clears]);

  // Keyed on each message, so the same words said twice are read twice.
  const [said, setSaid] = useState({ n: 0, text: '' });
  const say = (text: string) => setSaid((prev) => ({ n: prev.n + 1, text }));

  const normalize = (before: FilterConditionGroup | null, next: FilterConditionGroup | null) =>
    mergeChoices(before, next, (key) => lookup.holdsOne(key) && lookup.get(key)?.operators.includes('in') === true);
  const textOf = (condition: FilterCondition): string => {
    const field = lookup.get(condition.field);
    return field ? (describe?.(field, condition) ?? conditionText(field, condition)) : condition.field;
  };

  const add = (condition: FilterCondition) => {
    state.setFilter(normalize(filter, dropOrphans(filter, withCondition(filter, condition, lookup.holdsOne), quickFilters, lookup.holdsOne)));
    say(t('filterBar.announce.added', { filter: textOf(condition) }));
  };
  const startAdding = (field: FilterFieldDefinition) => {
    setDrawerOpen(false);
    const condition = defaultConditionForField(field);
    // Yes on a yes/no field, the first status: applied as they stand. A text waits for its value.
    if (conditionIsReady(condition, field)) {
      // The menu goes, and what had the focus with it.
      focusNext.current = condition;
      add(condition);
    } else {
      setStarted({ condition, on: filterKey });
    }
  };
  const toggle = (chip: QuickFilter) => {
    const next = toggleQuickFilter(filter, chip, quickFilters, lookup.holdsOne);
    state.setFilter(normalize(filter, next));
    say(quickFilterOn(next, chip, lookup.holdsOne) ? t('filterBar.announce.added', { filter: textOf(chip.condition) }) : t('filterBar.announce.removed'));
  };
  const clear = () => {
    setStarted(null);
    setClears((n) => n + 1);
    state.clearFilters();
    say(t('filterBar.announce.cleared'));
    // The button goes with the filters.
    focusFallback();
  };

  const activeCount = ownConditions(filter, impliedConditions).length + (state.unreadable ? 1 : 0);
  const drawerCount = activeCount + (endInDrawer ? foldEnd.on : 0);
  // The box itself is where a search that stands alone is emptied.
  const clearable = activeCount > 0 || (state.search !== '' && !searchOnly) || presetChip?.clearedWithFilters === true;

  // A dialog the page opens from here must not have the drawer over it.
  const closingDrawer = (run: () => void) => () => {
    setDrawerOpen(false);
    run();
  };
  const create = groups?.create;
  const onSaveAsGroup = groups?.onSaveAsGroup;
  // As it is, not merged: a group's rule and a reference to it mean what they say.
  const applyFromGroups: SetListFilter = (next, opts) => {
    state.setFilter(next, opts);
    // A rule with a part that cannot be read is held, not applied: Advanced says which part.
    if (!advanced || !opts?.stored || unreadableValue(next) === null) return;
    setAdvancedOpen(true);
    if (narrow) setDrawerOpen(true);
  };

  const addFilter = (
    <AddFilter
      fields={addable}
      onSelect={startAdding}
      onOpen={onFieldsOpen}
      triggerRef={addRef}
      inline={narrow}
      create={create && { ...create, onSelect: closingDrawer(create.onSelect) }}
      idOf={idOf}
    />
  );
  const groupMenu = groups?.menu({
    value: filter,
    onApply: applyFromGroups,
    onSaveAsGroup: onSaveAsGroup && closingDrawer(onSaveAsGroup),
    ruleBlockedReason: groups.ruleBlockedReason,
    unreadable: state.unreadable,
  });
  const advancedToggle = advanced && (
    <button
      type="button"
      aria-expanded={advancedOpen}
      onClick={() => setAdvancedOpen((open) => !open)}
      data-testid={idOf('advanced')}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors ${narrow ? 'min-h-10' : 'min-h-6'} ${
        advancedOpen ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
      }`}
    >
      <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
      {t('filterBar.advanced')}
    </button>
  );
  const advancedPanel = advanced && advancedOpen && (
    <AdvancedFilter
      filter={filter}
      filterKey={filterKey}
      unreadableFilter={state.unreadableFilter}
      lookup={lookup}
      supports={supports}
      normalize={normalize}
      onChange={state.setFilter}
      conditionEditor={conditionEditor}
      footer={filterFooter}
      stacked={narrow}
      testId={idOf('advanced-panel')}
    />
  );

  return (
    // Beside a page's own buttons it takes its own line before it gets too narrow, and shrinks instead of overflowing.
    <div ref={rootRef} className={searchOnly ? 'min-w-0 grow basis-64 space-y-2 sm:max-w-md' : 'min-w-0 grow basis-3xl space-y-2'} data-testid={testId}>
      <div role="status" aria-live="polite" className="sr-only" data-testid={idOf('live')}>
        <span key={said.n}>{said.text}</span>
      </div>
      <div className="space-y-2 rounded-lg border bg-background px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          {search && <SearchBox key={clears} value={state.search} onChange={state.setSearch} scope={search.scope} wait={search.wait} maxLength={search.maxLength} testId={idOf('search')} />}
          {search && chips.length > 0 && <div className="hidden h-5 w-px shrink-0 bg-border sm:block" aria-hidden="true" />}
          {chips.length > 0 || (asked > 0 && !searchOnly) ? (
            <ChipStrip chips={chips} filter={filter} holdsOne={lookup.holdsOne} onToggle={toggle} asked={asked} onAsk={ask} idOf={idOf} />
          ) : (
            !searchOnly && <div className="hidden flex-1 sm:block" />
          )}
          {!searchOnly && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {fieldless ? null : narrow ? (
              <button
                ref={filtersRef}
                type="button"
                aria-haspopup="dialog"
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen(true)}
                data-testid={idOf('filters')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted"
              >
                <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
                {drawerCount > 0
                  ? t('filterBar.filtersActive', { count: drawerCount, formatted: formatNumber(drawerCount) })
                  : t('filterBar.filters')}
              </button>
            ) : (
              <>
                {addFilter}
                {groupMenu}
                {advancedToggle}
              </>
            )}
            {!endInDrawer && end}
          </div>
          )}
        </div>
        <ActiveChips
          filter={filter}
          filterKey={filterKey}
          lookup={lookup}
          supports={supports}
          impliedConditions={impliedConditions}
          draft={draft}
          presetChip={presetChip}
          unreadable={state.unreadable}
          labelFor={(condition) => {
            const quick = quickFilters.find(
              (chip) => chip.activeLabel && !chip.requires?.length && JSON.stringify(chip.condition) === JSON.stringify(condition),
            );
            const field = lookup.get(condition.field);
            return quick?.activeLabel ?? (field && describe?.(field, condition));
          }}
          valueFooter={valueFooter}
          conditionEditor={conditionEditor}
          onEdit={(next) => state.setFilter(normalize(filter, next))}
          onRemove={(next) => {
            state.setFilter(next);
            say(t('filterBar.announce.removed'));
          }}
          onDraftDone={(condition) => {
            setStarted(null);
            if (condition) add(condition);
          }}
          onOpenAdvanced={
            advanced
              ? () => {
                  setAdvancedOpen(true);
                  if (narrow) setDrawerOpen(true);
                }
              : undefined
          }
          focusNext={focusNext}
          focusFallback={focusFallback}
          onClear={clearable ? clear : undefined}
          idOf={idOf}
        />
      </div>
      {!narrow && advancedPanel}
      {narrow && !fieldless && (
        <FilterDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} testId={idOf('drawer')}>
          {addFilter}
          {groupMenu}
          {advancedToggle}
          {advancedPanel}
          {endInDrawer && end}
        </FilterDrawer>
      )}
    </div>
  );
}
