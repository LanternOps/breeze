// The columns only Printers has: supplies, what runs out and when, pages, last reading.
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import type { NetworkAssetListRow, NetworkAssetPrinterFacts } from '@breeze/shared';
import { formatDate, formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { buildDetailHash } from '../devices/networkDevice/settings/settingsHash';
import { MiniSupplyBar } from '../monitoring/printers/MiniSupplyBar';
import { STATE_ORDER, lowestSupply, soonestRunOut } from '../monitoring/printers/printerFilters';
import { entityHref } from '../shared/EntityLink';
import type { ListColumn } from '../shared/list/types';
import { MissingValue } from '../shared/states';

// A reason this version does not know gets no line, never the raw value.
const REASON_KEYS: Record<string, string> = {
  failing: 'monitoring:printers.reason.failing',
  no_agent: 'monitoring:printers.reason.noAgent',
  no_template: 'monitoring:printers.reason.noTemplate',
  asset_moved: 'monitoring:printers.reason.assetMoved',
  never_polled: 'monitoring:printers.reason.neverPolled',
};

/** The day of a last value, with its year when that is not the current one. */
function lastDay(at: string): string {
  const year = (value: string | Date) => formatDate(value, { year: 'numeric' });
  return formatDate(at, { day: 'numeric', month: 'short', ...(year(at) === year(new Date()) ? {} : { year: 'numeric' as const }) });
}

/** The last value of a printer that stopped reporting, with the day it is from. */
function lastKnown(t: TFunction, printer: NetworkAssetPrinterFacts, value: ReactNode): ReactNode {
  if (printer.state !== 'not_reporting' || !printer.lastPolledAt) return value;
  return (
    <div className="text-muted-foreground">
      {value}
      <div className="text-xs">{t('monitoring:printers.asOf', { date: lastDay(printer.lastPolledAt) })}</div>
    </div>
  );
}

function statusLine(t: TFunction, id: string, printer: NetworkAssetPrinterFacts): ReactNode {
  const quiet = (words: string) => <span className="text-xs text-muted-foreground">{words}</span>;
  // Also a printer that was paused before it ever reported: it is set up already.
  if (printer.stateReason === 'paused') return quiet(t('monitoring:printers.state.paused'));
  if (printer.state === 'not_monitored') {
    return (
      <div className="flex flex-wrap items-center gap-2">
        {quiet(t('monitoring:printers.state.notMonitored'))}
        <a
          href={entityHref('networkDevice', id, buildDetailHash('overview', 'monitoring'))}
          onClick={(e) => e.stopPropagation()}
          data-testid={`printer-setup-${id}`}
          className="inline-flex items-center rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
        >
          {t('monitoring:printers.actions.setUp')}
        </a>
      </div>
    );
  }
  if (printer.state === 'no_supply_data') return quiet(t('monitoring:printers.state.noSupplyData'));
  if (printer.state !== 'not_reporting') return null;
  const reasonKey = printer.stateReason ? REASON_KEYS[printer.stateReason] : undefined;
  return (
    <div className="space-y-0.5">
      <div className="text-xs font-medium text-warning-ink">
        {printer.lastPolledAt
          ? t('monitoring:printers.state.notReportingSince', { date: lastDay(printer.lastPolledAt) })
          : t('monitoring:printers.state.notReporting')}
      </div>
      {reasonKey && <div className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ reasonKey)}</div>}
    </div>
  );
}

function suppliesCell(t: TFunction, id: string, printer: NetworkAssetPrinterFacts): ReactNode {
  const status = statusLine(t, id, printer);
  const bars = printer.supplies.length > 0 && printer.state !== 'not_monitored' && printer.state !== 'no_supply_data';
  if (!status && !bars) return <MissingValue reason="notReported" />;
  return (
    <div className="space-y-1">
      {status}
      {bars && (
        <div className={`flex flex-wrap gap-x-3 gap-y-1 ${printer.state === 'not_reporting' ? 'opacity-60' : ''}`}>
          {printer.supplies.map((s) => <MiniSupplyBar key={s.instance} supply={s} />)}
        </div>
      )}
    </div>
  );
}

function lowestCell(t: TFunction, printer: NetworkAssetPrinterFacts): ReactNode {
  const lowest = lowestSupply(printer);
  if (lowest && lowest.percent !== null) {
    return lastKnown(t, printer, (
      <span className="tabular-nums">{t('monitoring:printers.supply.level', { label: lowest.label, percent: lowest.percent })}</span>
    ));
  }
  if (printer.errors.includes('noToner')) {
    return lastKnown(t, printer, <span className="text-destructive-ink">{t('monitoring:printers.flags.noToner')}</span>);
  }
  if (printer.errors.includes('lowToner')) {
    return lastKnown(t, printer, <span className="text-warning-ink">{t('monitoring:printers.flags.lowToner')}</span>);
  }
  return <MissingValue reason="notReported" />;
}

function runsOutCell(t: TFunction, printer: NetworkAssetPrinterFacts, historyMissing: boolean): ReactNode {
  const soonest = soonestRunOut(printer);
  if (soonest && soonest.runsOutInDays !== null) {
    const basis = soonest.estimateBasis
      ? t('monitoring:printers.runsOut.basis', {
        from: soonest.estimateBasis.fromPercent,
        to: soonest.estimateBasis.toPercent,
        days: soonest.estimateBasis.spanDays,
      })
      : undefined;
    return lastKnown(t, printer, (
      <span className="tabular-nums" title={basis}>
        {soonest.runsOutCapped
          ? t('monitoring:printers.runsOut.capped')
          : t('monitoring:printers.runsOut.days', { count: soonest.runsOutInDays })}
      </span>
    ));
  }
  // Only a supply with a level can get a date, however many readings there are.
  if (printer.state === 'not_monitored' || printer.supplies.every((s) => s.percent === null)) return <MissingValue reason="notReported" />;
  if (historyMissing) {
    return <MissingValue reason="unknown" hint={t('networkAssets:cells.historyMissing')} />;
  }
  return <MissingValue reason="notReported" hint={t('monitoring:printers.runsOut.learning')} />;
}

function pagesCell(t: TFunction, printer: NetworkAssetPrinterFacts): ReactNode {
  if (printer.pages30d === null) return <MissingValue reason="notReported" />;
  const pages = formatNumber(printer.pages30d);
  if (!printer.pages30dPartial) return <span className="tabular-nums">{pages}</span>;
  // A count over a window the readings do not fully cover is a floor, not a total.
  const note = t('monitoring:printers.pages30dPartial');
  return (
    <span className="tabular-nums" title={note}>
      <span aria-hidden="true">≥ </span>
      <span className="sr-only">{note}: </span>
      {pages}
    </span>
  );
}

/** A printer without a known level stands after every level of its state. */
const NO_LEVEL = 999;

export function networkAssetPrinterColumns(t: TFunction, o: { supplyHistoryMissing?: boolean }): ListColumn<NetworkAssetListRow>[] {
  const column = (
    id: 'supplies' | 'lowest' | 'runsOut' | 'pages' | 'lastReading',
    label: string,
    value: (printer: NetworkAssetPrinterFacts) => number | null,
    cell: (printer: NetworkAssetPrinterFacts, assetId: string) => ReactNode,
  ): ListColumn<NetworkAssetListRow> => ({
    id, label, sortKey: id,
    exportValue: (row) => (row.printer ? value(row.printer) : null),
    cell: (row) => (row.printer ? cell(row.printer, row.id) : <MissingValue reason="notApplicable" />),
  });

  return [
    // What needs attention first, then the lowest level.
    column('supplies', t('networkAssets:columns.supplies'),
      (p) => STATE_ORDER[p.state] * 1000 + (lowestSupply(p)?.percent ?? NO_LEVEL),
      (p, id) => suppliesCell(t, id, p)),
    column('lowest', t('networkAssets:columns.lowest'), (p) => lowestSupply(p)?.percent ?? null, (p) => lowestCell(t, p)),
    column('runsOut', t('networkAssets:columns.runsOut'),
      (p) => soonestRunOut(p)?.runsOutInDays ?? null,
      (p) => runsOutCell(t, p, o.supplyHistoryMissing === true)),
    { ...column('pages', t('networkAssets:columns.pages'), (p) => p.pages30d, (p) => pagesCell(t, p)), align: 'right' },
    column('lastReading', t('networkAssets:columns.lastReading'),
      (p) => (p.lastPolledAt ? Date.parse(p.lastPolledAt) : null),
      (p) => (p.lastPolledAt
        ? <span title={formatDateTime(p.lastPolledAt)}>{formatRelativeTime(p.lastPolledAt)}</span>
        : <span className="text-muted-foreground">{t('networkAssets:cells.never')}</span>)),
  ];
}
