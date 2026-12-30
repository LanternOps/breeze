import type { MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import type { PrinterFleetRow } from '@breeze/shared';
import { ResponsiveTable, DataCard, CardActions, CardField } from '../../shared/ResponsiveTable';
import { EntityLink } from '../../shared/EntityLink';
import { MissingValue } from '../../shared/states';
import { NetworkAssetRowActions } from '../../devices/networkDevice/NetworkAssetRowActions';
import { buildDetailHash } from '../../devices/networkDevice/settings/settingsHash';
import { formatNumber } from '@/lib/i18n/format';
import { formatDate, formatDateTime, formatRelativeTime } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { MiniSupplyBar } from './MiniSupplyBar';
import { SortableTh } from '../../shared/SortableTh';
import { ListSortSelect } from '../../shared/list/ListSortSelect';
import { nextTableSort, sortSelectProps, type TableSort } from '@/lib/tableSort';
import { PRINTER_SORT_KEYS, lowestSupply, soonestRunOut, type PrinterSortKey } from './printerFilters';

const SETTINGS_HASH = `#${buildDetailHash('overview', 'monitoring')}`;
export const printerHref = (assetId: string) => `/devices/network/${assetId}`;
const setupHref = (assetId: string) => `${printerHref(assetId)}${SETTINGS_HASH}`;

// stateReason values from the API's collection status; anything else gets the
// generic "not reporting" line and never a raw machine value.
const REASON_KEYS: Record<string, string> = {
  failing: 'printers.reason.failing',
  no_agent: 'printers.reason.noAgent',
  no_template: 'printers.reason.noTemplate',
  asset_moved: 'printers.reason.assetMoved',
  never_polled: 'printers.reason.neverPolled',
};

const DASH = '–';

export function LoadingLine() {
  const { t } = useTranslation('monitoring');
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" />
      {t('printers.loading')}
    </div>
  );
}

const stopRowClick = (e: MouseEvent) => e.stopPropagation();

/** The day of a last value, with its year when that is not the current one. */
function lastDay(at: string): string {
  const year = (value: string | Date) => formatDate(value, { year: 'numeric' });
  return formatDate(at, { day: 'numeric', month: 'short', ...(year(at) === year(new Date()) ? {} : { year: 'numeric' as const }) });
}

/**
 * `loading` renders the same table with a single progress row, so the table
 * stays mounted from the first frame to the loaded rows instead of swapping in.
 * `estimatesMissing`: the supply history was not read, so a row without an
 * estimate says nothing about its readings.
 */
export function PrinterSuppliesTable({ rows, showOrg, loading = false, estimatesMissing = false, onChanged, sort = null, onSort }: {
  rows: readonly PrinterFleetRow[];
  showOrg: boolean;
  loading?: boolean;
  estimatesMissing?: boolean;
  /** After a change from a row's menu. */
  onChanged?: () => unknown;
  sort?: TableSort<PrinterSortKey> | null;
  onSort: (sort: TableSort<PrinterSortKey> | null) => void;
}) {
  const { t } = useTranslation('monitoring');

  const renderName = (row: PrinterFleetRow) => (
    <div className="min-w-0">
      <a
        href={printerHref(row.assetId)}
        onClick={stopRowClick}
        className="font-medium text-foreground hover:underline"
      >
        {row.name}
      </a>
      {(row.model || row.ipAddress) && (
        <div className="text-xs text-muted-foreground">
          {[row.model, row.ipAddress].filter(Boolean).join(' · ')}
        </div>
      )}
    </div>
  );

  const renderStatus = (row: PrinterFleetRow): ReactNode => {
    if (row.state === 'not_monitored') {
      return (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">{t('printers.state.notMonitored')}</span>
          <a
            href={setupHref(row.assetId)}
            onClick={stopRowClick}
            data-testid={`printer-setup-${row.assetId}`}
            className="inline-flex items-center rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
          >
            {t('printers.actions.setUp')}
          </a>
        </div>
      );
    }
    if (row.state === 'no_supply_data') {
      return <span className="text-xs text-muted-foreground">{t('printers.state.noSupplyData')}</span>;
    }
    if (row.state === 'not_reporting') {
      if (row.stateReason === 'paused') {
        return <span className="text-xs text-muted-foreground">{t('printers.state.paused')}</span>;
      }
      const reasonKey = row.stateReason ? REASON_KEYS[row.stateReason] : undefined;
      return (
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-warning">
            {row.lastPolledAt
              ? t('printers.state.notReportingSince', { date: lastDay(row.lastPolledAt) })
              : t('printers.state.notReporting')}
          </div>
          {reasonKey && <div className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ reasonKey)}</div>}
        </div>
      );
    }
    return null;
  };

  const renderSupplies = (row: PrinterFleetRow) => {
    const status = renderStatus(row);
    const bars = row.supplies.length > 0 && row.state !== 'not_monitored' && row.state !== 'no_supply_data' && (
      <div className={`flex flex-wrap gap-x-3 gap-y-1 ${row.state === 'not_reporting' ? 'opacity-60' : ''}`}>
        {row.supplies.map((s) => <MiniSupplyBar key={s.instance} supply={s} />)}
      </div>
    );
    return (
      <div className="space-y-1">
        {status}
        {bars}
      </div>
    );
  };

  // The last value of a printer that stopped reporting, with the day it is from.
  const lastKnown = (row: PrinterFleetRow, value: ReactNode) => {
    if (row.state !== 'not_reporting' || !row.lastPolledAt) return value;
    return (
      <div className="text-muted-foreground">
        {value}
        <div className="text-xs">{t('printers.asOf', { date: lastDay(row.lastPolledAt) })}</div>
      </div>
    );
  };

  const renderOrg = (row: PrinterFleetRow) => <EntityLink kind="org" id={row.orgId} name={row.orgName} tone="muted" />;
  const renderSite = (row: PrinterFleetRow) => (row.siteName ? <EntityLink kind="site" id={row.siteId} name={row.siteName} tone="muted" /> : DASH);

  const renderLowest = (row: PrinterFleetRow) => {
    const lowest = lowestSupply(row);
    if (lowest && lowest.percent !== null) {
      return lastKnown(row, <span className="tabular-nums">{t('printers.supply.level', { label: lowest.label, percent: lowest.percent })}</span>);
    }
    if (row.errors.includes('noToner')) return lastKnown(row, <span className="text-destructive">{t('printers.flags.noToner')}</span>);
    if (row.errors.includes('lowToner')) return lastKnown(row, <span className="text-warning">{t('printers.flags.lowToner')}</span>);
    return <span className="text-muted-foreground">{DASH}</span>;
  };

  const renderRunsOut = (row: PrinterFleetRow) => {
    const soonest = soonestRunOut(row);
    if (soonest && soonest.runsOutInDays !== null) {
      const basis = soonest.estimateBasis
        ? t('printers.runsOut.basis', {
          from: soonest.estimateBasis.fromPercent,
          to: soonest.estimateBasis.toPercent,
          days: soonest.estimateBasis.spanDays,
        })
        : undefined;
      return lastKnown(row, (
        <span className="tabular-nums" title={basis}>
          {soonest.runsOutCapped
            ? t('printers.runsOut.capped')
            : t('printers.runsOut.days', { count: soonest.runsOutInDays })}
        </span>
      ));
    }
    if (estimatesMissing && row.state !== 'not_monitored' && row.supplies.some((s) => s.percent !== null)) {
      return <MissingValue reason="unknown" hint={t('printers.runsOut.historyTooLong')} />;
    }
    if (row.supplies.length > 0 && row.state !== 'not_monitored') {
      return <span className="text-muted-foreground" title={t('printers.runsOut.learning')}>{DASH}</span>;
    }
    return <span className="text-muted-foreground">{DASH}</span>;
  };

  const renderPages = (row: PrinterFleetRow) => {
    if (row.pages30d === null) return <span className="tabular-nums">{DASH}</span>;
    // A count over a window the readings do not fully cover is a floor, not a total.
    if (row.pages30dPartial) {
      const note = t('printers.pages30dPartial');
      return (
        <span className="tabular-nums" title={note}>
          <span aria-hidden="true">≥ </span>
          <span className="sr-only">{note}: </span>
          {formatNumber(row.pages30d)}
        </span>
      );
    }
    return <span className="tabular-nums">{formatNumber(row.pages30d)}</span>;
  };

  const renderLastReading = (row: PrinterFleetRow) => (
    <span className="text-muted-foreground" title={row.lastPolledAt ? formatDateTime(row.lastPolledAt) : undefined}>
      {row.lastPolledAt ? formatRelativeTime(row.lastPolledAt) : DASH}
    </span>
  );

  // "Not monitored" also stands for a paused printer that never reported, so
  // the row cannot tell which it is: its menu leaves polling to the settings.
  const renderActions = (row: PrinterFleetRow) => (
    <NetworkAssetRowActions
      asset={{ id: row.assetId, name: row.name, ipAddress: row.ipAddress }}
      snmp={{ configured: row.state !== 'not_monitored', isActive: row.stateReason !== 'paused' }}
      onChanged={onChanged}
    />
  );

  const open = (row: PrinterFleetRow) => () => void navigateTo(printerHref(row.assetId));
  const th = 'px-4 py-3 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground';
  const sortHeader = (key: PrinterSortKey) => ({
    sortKey: key,
    activeSort: sort?.key,
    direction: sort?.direction ?? 'asc',
    onSort: () => onSort(nextTableSort(sort, key)),
    namespace: 'common',
    className: `${th} [&>button]:uppercase`,
    testId: `printers-sort-${key}`,
  } as const);
  const td = 'px-4 py-3 align-top';
  const sortLabels: Record<PrinterSortKey, string> = {
    printer: t('printers.columns.printer'),
    org: t('printers.columns.organization'),
    site: t('printers.columns.site'),
    lowest: t('printers.columns.lowest'),
    runsOut: t('printers.columns.runsOut'),
    pages: t('printers.columns.pages30d'),
    lastReading: t('printers.columns.lastReading'),
  };

  return (
    <>
    {!loading && (
      <ListSortSelect
        options={PRINTER_SORT_KEYS.filter((key) => key !== 'org' || showOrg).map((key) => ({ key, label: sortLabels[key] }))}
        {...sortSelectProps(sort, PRINTER_SORT_KEYS, onSort)}
        testId="printers-sort"
        className="sm:hidden"
      />
    )}
    <ResponsiveTable
      table={(
        <table className="min-w-full divide-y text-sm">
          <thead className="bg-muted/40">
            <tr>
              <SortableTh label={t('printers.columns.printer')} {...sortHeader('printer')} />
              {showOrg && <SortableTh label={t('printers.columns.organization')} {...sortHeader('org')} />}
              <SortableTh label={t('printers.columns.site')} {...sortHeader('site')} />
              <th className={th}>{t('printers.columns.supplies')}</th>
              <SortableTh label={t('printers.columns.lowest')} {...sortHeader('lowest')} />
              <SortableTh label={t('printers.columns.runsOut')} {...sortHeader('runsOut')} />
              <SortableTh label={t('printers.columns.pages30d')} align="right" {...sortHeader('pages')} className={`${th} text-right [&>button]:align-top [&>button]:uppercase`} />
              <SortableTh label={t('printers.columns.lastReading')} {...sortHeader('lastReading')} />
              <th className={`${th} text-right`}>{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {loading && (
              <tr>
                <td colSpan={showOrg ? 9 : 8} className="px-4 py-8">
                  <LoadingLine />
                </td>
              </tr>
            )}
            {rows.map((row) => (
              <tr
                key={row.assetId}
                data-testid={`printer-row-${row.assetId}`}
                onClick={open(row)}
                className="cursor-pointer transition hover:bg-muted/40"
              >
                <td className={td}>{renderName(row)}</td>
                {showOrg && <td className={td}>{renderOrg(row)}</td>}
                <td className={`${td} text-muted-foreground`}>{renderSite(row)}</td>
                <td className={td}>{renderSupplies(row)}</td>
                <td className={td}>{renderLowest(row)}</td>
                <td className={td}>{renderRunsOut(row)}</td>
                <td className={`${td} text-right`}>{renderPages(row)}</td>
                <td className={td}>{renderLastReading(row)}</td>
                <td className={`${td} text-right`}>{renderActions(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      cards={loading ? <LoadingLine /> : rows.map((row) => (
        <DataCard key={row.assetId} onClick={open(row)}>
          <div data-testid={`printer-row-${row.assetId}`} className="space-y-2">
            {renderName(row)}
            {renderSupplies(row)}
            {showOrg && <CardField label={t('printers.columns.organization')}>{renderOrg(row)}</CardField>}
            <CardField label={t('printers.columns.site')}>{renderSite(row)}</CardField>
            <CardField label={t('printers.columns.lowest')}>{renderLowest(row)}</CardField>
            <CardField label={t('printers.columns.runsOut')}>{renderRunsOut(row)}</CardField>
            <CardField label={t('printers.columns.pages30d')}>{renderPages(row)}</CardField>
            <CardField label={t('printers.columns.lastReading')}>{renderLastReading(row)}</CardField>
            <CardActions>{renderActions(row)}</CardActions>
          </div>
        </DataCard>
      ))}
    />
    </>
  );
}

export default PrinterSuppliesTable;
