import { useCallback, useMemo, useRef, useState, type JSX } from 'react';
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
import { fieldLookup, fieldsToAdd } from './fieldLookup';
import { dropOrphans, mayOffer, mergeChoices, quickFilterOn, toggleQuickFilter, withCondition } from './filterGroup';
import { FilterDrawer } from './FilterDrawer';
import { SearchBox } from './SearchBox';
import type { FilterBarProps, QuickFilter } from './types';

const NO_CHIPS: readonly QuickFilter[] = [];

/**
 * The one filter bar for a list: search, one-click filters, Add filter,
 * Groups and Advanced in a row, and under it what is applied. It knows only
 * the fields it is given and keeps its state where the page says (`state`).
 * Below `sm` the last three open from one Filters button, in a drawer.
 */
export function FilterBar({
  state,
  fields,
  deviceFields,
  quickFilters = NO_CHIPS,
  hiddenFields,
  supports,
  search = false,
  groups,
  advanced = true,
  presetChip,
  valueFooter,
  end,
  testId,
}: FilterBarProps): JSX.Element {
  const { t } = useTranslation('common');
  const narrow = useMediaQuery('(max-width: 639.98px)');
  const { filter } = state;
  const lookup = useMemo(() => fieldLookup(fields, deviceFields, hiddenFields), [fields, deviceFields, hiddenFields]);
  const addable = useMemo(() => fieldsToAdd(lookup, filter, supports), [lookup, filter, supports]);
  // A chip on a field the list pins says nothing; one the page cannot send stays only while it is on, to turn off.
  const chips = useMemo(
    () =>
      quickFilters.filter(
        (chip) =>
          !hiddenFields?.includes(chip.condition.field) &&
          (quickFilterOn(filter, chip) || mayOffer(supports, filter, toggleQuickFilter(filter, chip, quickFilters))),
      ),
    [quickFilters, hiddenFields, filter, supports],
  );

  // A cleared search box starts again, with nothing waiting in it.
  const [clears, setClears] = useState(0);
  const [draft, setDraft] = useState<FilterCondition | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const filtersRef = useRef<HTMLButtonElement>(null);
  const focusFallback = useCallback(() => (addRef.current ?? filtersRef.current)?.focus(), []);

  // Keyed on each message, so the same words said twice are read twice.
  const [said, setSaid] = useState({ n: 0, text: '' });
  const say = (text: string) => setSaid((prev) => ({ n: prev.n + 1, text }));

  const normalize = (next: FilterConditionGroup | null) =>
    mergeChoices(next, (key) => lookup.get(key)?.operators.includes('in') === true);
  const textOf = (condition: FilterCondition): string => {
    const field = lookup.get(condition.field);
    return field ? conditionText(field, condition) : condition.field;
  };

  const add = (condition: FilterCondition) => {
    state.setFilter(normalize(dropOrphans(filter, withCondition(filter, condition), quickFilters)));
    say(t('filterBar.announce.added', { filter: textOf(condition) }));
  };
  const startAdding = (field: FilterFieldDefinition) => {
    setDrawerOpen(false);
    const condition = defaultConditionForField(field);
    // Yes on a yes/no field, the first status: applied as they stand. A text waits for its value.
    if (conditionIsReady(condition, field)) add(condition);
    else setDraft(condition);
  };
  const toggle = (chip: QuickFilter) => {
    const next = toggleQuickFilter(filter, chip, quickFilters);
    state.setFilter(normalize(next));
    say(quickFilterOn(next, chip) ? t('filterBar.announce.added', { filter: textOf(chip.condition) }) : t('filterBar.announce.removed'));
  };
  const clear = () => {
    setDraft(null);
    setClears((n) => n + 1);
    state.clearFilters();
    say(t('filterBar.announce.cleared'));
    // The button goes with the filters.
    focusFallback();
  };

  const activeCount = (filter?.conditions.length ?? 0) + (state.unreadable ? 1 : 0);
  const clearable = activeCount > 0 || state.search !== '';

  const addFilter = (
    <AddFilter fields={addable} onSelect={startAdding} triggerRef={addRef} inline={narrow} testId={testId} />
  );
  const groupMenu = groups?.menu({
    value: filter,
    // As it is, not merged: a group's rule and a reference to it mean what they say.
    onApply: state.setFilter,
    onSaveAsGroup: groups.onSaveAsGroup,
    ruleBlockedReason: groups.ruleBlockedReason,
    unreadable: state.unreadable,
  });
  const advancedToggle = advanced && (
    <button
      type="button"
      aria-expanded={advancedOpen}
      onClick={() => setAdvancedOpen((open) => !open)}
      data-testid={`${testId}-advanced`}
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
      lookup={lookup}
      supports={supports}
      normalize={normalize}
      onChange={state.setFilter}
      stacked={narrow}
      testId={testId}
    />
  );

  return (
    <div className="min-w-0 space-y-2" data-testid={testId}>
      <div role="status" aria-live="polite" className="sr-only" data-testid={`${testId}-live`}>
        <span key={said.n}>{said.text}</span>
      </div>
      <div className="space-y-2 rounded-lg border bg-background px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {search && <SearchBox key={clears} value={state.search} onChange={state.setSearch} scope={search.scope} testId={testId} />}
          {search && chips.length > 0 && <div className="hidden h-5 w-px shrink-0 bg-border sm:block" aria-hidden="true" />}
          {chips.length > 0 ? (
            <ChipStrip chips={chips} filter={filter} onToggle={toggle} testId={testId} />
          ) : (
            <div className="hidden flex-1 sm:block" />
          )}
          <div className="flex shrink-0 items-center gap-2">
            {narrow ? (
              <button
                ref={filtersRef}
                type="button"
                aria-haspopup="dialog"
                aria-expanded={drawerOpen}
                onClick={() => setDrawerOpen(true)}
                data-testid={`${testId}-filters`}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted"
              >
                <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
                {activeCount > 0
                  ? t('filterBar.filtersActive', { count: activeCount, formatted: formatNumber(activeCount) })
                  : t('filterBar.filters')}
              </button>
            ) : (
              <>
                {addFilter}
                {groupMenu}
                {advancedToggle}
              </>
            )}
            {end}
          </div>
        </div>
        <ActiveChips
          filter={filter}
          lookup={lookup}
          supports={supports}
          draft={draft}
          presetChip={presetChip}
          unreadable={state.unreadable}
          labelFor={(condition) =>
            quickFilters.find((chip) => chip.activeLabel && !chip.requires?.length && JSON.stringify(chip.condition) === JSON.stringify(condition))
              ?.activeLabel
          }
          valueFooter={valueFooter}
          onEdit={(next) => state.setFilter(normalize(next))}
          onRemove={(next) => {
            state.setFilter(next);
            say(t('filterBar.announce.removed'));
          }}
          onDraftDone={(condition) => {
            setDraft(null);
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
          focusFallback={focusFallback}
          onClear={clearable ? clear : undefined}
          testId={testId}
        />
      </div>
      {!narrow && advancedPanel}
      {narrow && (
        <FilterDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} testId={testId}>
          {addFilter}
          {groupMenu}
          {advancedToggle}
          {advancedPanel}
        </FilterDrawer>
      )}
    </div>
  );
}
