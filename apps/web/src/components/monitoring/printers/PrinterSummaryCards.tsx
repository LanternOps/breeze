import { useTranslation } from 'react-i18next';
import type { FilterCondition, FilterConditionGroup, PrinterFleetSummary } from '@breeze/shared';
import { MissingValue } from '../../shared/states';
import { StatCard } from '../../billing/shared/StatCard';
import { sameFilter } from '../../devices/deviceGroupMenuData';
import type { ListFilterHashState } from '../../shared/filter/useListFilterHash';
import { PRINTER_LEGACY_KEYS } from '../../networkAssets/legacyPrinterKeys';
import { formatNumber } from '@/lib/i18n/format';
import type { PrinterStateFilter } from './printerFilters';

type CardId = 'monitored' | 'low' | 'runsOutSoon' | 'notReporting' | 'notMonitored';

/** What a card counts, from the one place that says what its word means: an old link and the card are the same filter. */
const only = (state: Exclude<PrinterStateFilter, 'all'>): FilterConditionGroup => ({
  operator: 'AND',
  conditions: [PRINTER_LEGACY_KEYS.state!([state]) as FilterCondition],
});

/** The printers with a supply that runs out within the days of its card. */
export const RUNS_OUT_SOON = only('runs_out_soon');

const CARDS: ReadonlyArray<{ id: CardId; filter: FilterConditionGroup; labelKey: string; value: (s: PrinterFleetSummary) => number }> = [
  { id: 'monitored', filter: only('monitored'), labelKey: 'printers.cards.monitored', value: (s) => s.monitored },
  { id: 'low', filter: only('attention'), labelKey: 'printers.cards.low', value: (s) => s.low + s.critical },
  { id: 'runsOutSoon', filter: RUNS_OUT_SOON, labelKey: 'printers.cards.runsOutSoon', value: (s) => s.runsOutSoon },
  { id: 'notReporting', filter: only('not_reporting'), labelKey: 'printers.cards.notReporting', value: (s) => s.notReporting },
  { id: 'notMonitored', filter: only('not_monitored'), labelKey: 'printers.cards.notMonitored', value: (s) => s.notMonitored },
];

/**
 * Each card is a filter; clicking the active card clears it. A press replaces
 * filter and search, so that the list holds as many printers as the card
 * counts. Without estimates nobody knows which printers run out, so that card
 * is neither a count nor a filter.
 */
export function PrinterSummaryCards({
  summary,
  estimatesMissing,
  filterState,
}: {
  summary: PrinterFleetSummary;
  estimatesMissing: boolean;
  filterState: ListFilterHashState;
}) {
  const { t } = useTranslation('monitoring');
  const { filter: shown, search, unreadable } = filterState;
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="printers-cards">
      {CARDS.map((card) => {
        const missing = estimatesMissing && card.filter === RUNS_OUT_SOON;
        const active = !unreadable && search === '' && sameFilter(shown, card.filter);
        return (
          <StatCard
            key={card.id}
            label={t(/* i18n-dynamic */ card.labelKey)}
            value={missing
              ? <MissingValue reason="unknown" hint={t('printers.runsOut.historyTooLong')} />
              : formatNumber(card.value(summary))}
            onClick={missing ? undefined : () => (active ? filterState.clearFilters() : filterState.replace({ filter: card.filter, search: '' }))}
            active={active}
            testId={`printers-card-${card.id}`}
          />
        );
      })}
    </div>
  );
}

export default PrinterSummaryCards;
