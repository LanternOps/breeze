import { useTranslation } from 'react-i18next';
import type { PrinterFleetSummary } from '@breeze/shared';
import { MissingValue } from '../../shared/states';
import { StatCard } from '../../billing/shared/StatCard';
import { formatNumber } from '@/lib/i18n/format';
import type { PrinterStateFilter } from './printerFilters';

type CardId = 'monitored' | 'low' | 'runsOutSoon' | 'notReporting' | 'notMonitored';

const CARDS: ReadonlyArray<{ id: CardId; filter: PrinterStateFilter; labelKey: string; value: (s: PrinterFleetSummary) => number }> = [
  { id: 'monitored', filter: 'monitored', labelKey: 'printers.cards.monitored', value: (s) => s.monitored },
  { id: 'low', filter: 'attention', labelKey: 'printers.cards.low', value: (s) => s.low + s.critical },
  { id: 'runsOutSoon', filter: 'runs_out_soon', labelKey: 'printers.cards.runsOutSoon', value: (s) => s.runsOutSoon },
  { id: 'notReporting', filter: 'not_reporting', labelKey: 'printers.cards.notReporting', value: (s) => s.notReporting },
  { id: 'notMonitored', filter: 'not_monitored', labelKey: 'printers.cards.notMonitored', value: (s) => s.notMonitored },
];

/** The card filters, in card order, for the state select. */
export const CARD_FILTER_OPTIONS = CARDS.map(({ filter, labelKey }) => ({ filter, labelKey }));

/**
 * Each card is a filter; clicking the active card clears it. Without estimates
 * nobody knows which printers run out, so that card is neither a count nor a filter.
 */
export function PrinterSummaryCards({
  summary,
  estimatesMissing,
  active,
  onSelect,
}: {
  summary: PrinterFleetSummary;
  estimatesMissing: boolean;
  active: PrinterStateFilter;
  onSelect: (filter: PrinterStateFilter) => void;
}) {
  const { t } = useTranslation('monitoring');
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="printers-cards">
      {CARDS.map((card) => {
        const missing = estimatesMissing && card.filter === 'runs_out_soon';
        return (
          <StatCard
            key={card.id}
            label={t(/* i18n-dynamic */ card.labelKey)}
            value={missing
              ? <MissingValue reason="unknown" hint={t('printers.runsOut.historyTooLong')} />
              : formatNumber(card.value(summary))}
            onClick={missing ? undefined : () => onSelect(active === card.filter ? 'all' : card.filter)}
            active={active === card.filter}
            testId={`printers-card-${card.id}`}
          />
        );
      })}
    </div>
  );
}

export default PrinterSummaryCards;
