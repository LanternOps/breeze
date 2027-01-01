import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { useOpensRecords } from '../../../hooks/useOpensRecords';
import { EntityLink } from '../../shared/EntityLink';
import { ColumnChooser, DeviceCell, useListPreferences } from '../../shared/list';
import { ListCards } from '../../shared/list/ListCards';
import { ListSortSelect } from '../../shared/list/ListSortSelect';
import { ListTable, resolveColumns } from '../../shared/list/ListTable';
import type { ListRowSelection } from '../../shared/list/parts';
import type { ListColumn, ListContext } from '../../shared/list/types';
import type { ListSelectionApi } from '../../shared/list/useListSelection';
import { DeviceMenuOnDemand } from '../DeviceMenu';
import type { Device } from '../deviceTypes';
import type { DeviceChange } from '../useDeviceRecordActions';
import { FLEET_PAGE_SIZE, type FleetSortKey } from './fleetState';
import type { FleetTimeRow } from './fleetTypes';

const TIME_DEVICES_LIST_ID = 'devices.time-sync';
/** No column depends on the organization or on a permission. */
const CONTEXT: ListContext = { scope: 'all', orgId: null, permissions: new Set() };
const HEALTH_BADGE = {
  healthy: 'bg-success/15 text-success border-success/30',
  warning: 'bg-warning/15 text-warning border-warning/30',
  critical: 'bg-destructive/15 text-destructive border-destructive/30',
  unknown: 'bg-muted text-muted-foreground border-border',
};
const rowId = (row: FleetTimeRow) => row.deviceId;
const rowName = (row: FleetTimeRow) => deviceDisplayLabel(row.displayName, row.hostname);
const isRemoved = (row: Pick<FleetTimeRow, 'status'>) => row.status === 'decommissioned';
/** Whether the row says something else of the device than its menu has just read; the page shows the status by itself. */
export const isOutdated = (row: FleetTimeRow, device: Device) =>
  isRemoved(device) !== isRemoved(row) || device.orgId !== row.orgId
  || (device.siteId || null) !== row.siteId
  || (device.displayName || null) !== (row.displayName || null) || device.hostname !== row.hostname;

function useTimeColumns(): ListColumn<FleetTimeRow>[] {
  const { t } = useTranslation('devices');
  const opens = useOpensRecords();
  return useMemo(() => [
    {
      id: 'device',
      label: t('timeFleet.device'),
      sortKey: 'device',
      locked: true,
      card: 'title',
      cell: (row) => (
        <>
          {/* A removed device says so in words, so it needs no dot. */}
          <DeviceCell
            device={{ id: row.deviceId, name: rowName(row), hostname: row.hostname, status: isRemoved(row) ? null : row.status }}
            showOrg={false}
          />
          {isRemoved(row) && (
            <span
              data-testid={`time-removed-${row.deviceId}`}
              className={`mt-1 inline-block rounded border px-2 py-0.5 text-xs ${HEALTH_BADGE.unknown}`}
            >
              {t('deviceList.statuses.full.decommissioned')}
            </span>
          )}
        </>
      ),
    },
    {
      id: 'organization',
      label: t('timeFleet.organization'),
      sortKey: 'organization',
      card: 'subtitle',
      cell: (row) => <EntityLink kind="org" id={opens.org ? row.orgId : ''} name={row.orgName} tone="muted" />,
    },
    {
      id: 'site',
      label: t('timeFleet.site'),
      cell: (row) => row.siteId && row.siteName
        ? <EntityLink kind="site" id={opens.site ? row.siteId : ''} name={row.siteName} tone="muted" />
        : t('timeFleet.none'),
    },
    {
      id: 'health',
      label: t('timeFleet.health'),
      sortKey: 'health',
      cell: (row) => (
        <>
          <span className={`rounded border px-2 py-0.5 ${HEALTH_BADGE[row.view.health]}`}>
            {t(/* i18n-dynamic */ `timeFleet.healthLabels.${row.view.health}`)}
          </span>
          {row.view.stale && <div className="mt-1 text-warning">{t('timeFleet.stale')}</div>}
          {row.view.state === 'not_reported' && (
            <div className="mt-1 text-muted-foreground">{t('timeFleet.noData')}</div>
          )}
        </>
      ),
    },
    // The findings of a device are a set, which has no order.
    {
      id: 'findings',
      label: t('timeFleet.findings'),
      cell: (row) => row.view.findings.length
        ? row.view.findings.map((finding) => (
          <div key={finding.code}>{t(/* i18n-dynamic */ `timeSync.findings.${finding.code}.label`)}</div>
        ))
        : t('timeFleet.none'),
    },
    {
      id: 'role',
      label: t('timeFleet.role'),
      sortKey: 'role',
      cell: (row) => t(/* i18n-dynamic */ `timeFleet.roles.${row.view.domain?.role ?? 'unknown'}`),
    },
    {
      id: 'source',
      label: t('timeFleet.source'),
      sortKey: 'source',
      cell: (row) => row.view.status?.source ?? t('timeFleet.unknown'),
    },
    {
      id: 'received',
      label: t('timeFleet.received'),
      sortKey: 'received',
      cell: (row) => (
        <span className="whitespace-nowrap">
          {row.view.receivedAt ? formatDateTime(row.view.receivedAt) : t('timeFleet.never')}
        </span>
      ),
    },
  ], [t, opens.org, opens.site]);
}

/** "Select all on this page" above the cards; the table has it in its head. */
function PageTick({ selection, busy }: { selection: ListRowSelection<FleetTimeRow>; busy: boolean }) {
  const { t } = useTranslation('common');
  const box = useRef<HTMLInputElement>(null);
  const { pageState } = selection;
  useEffect(() => {
    if (box.current) box.current.indeterminate = pageState === 'some';
  }, [pageState]);
  return (
    <label className="mb-3 flex min-h-11 items-center gap-3 px-4 text-sm">
      <input
        ref={box}
        type="checkbox"
        className="h-5 w-5 shrink-0"
        checked={pageState === 'all'}
        disabled={busy}
        onChange={() => selection.onTogglePage()}
        data-testid="time-cards-select-page"
      />
      {t('list.selection.selectPage')}
    </label>
  );
}

type Sort = { key: FleetSortKey; dir: 'asc' | 'desc' };

/**
 * The devices of the time report, drawn with the parts of the shared list. Not
 * `DeviceListView`: that one reads `POST /devices/query`, which has no time status.
 */
export default function TimeDeviceList({ rows, total, page, summary, selection, busy, sort, onSort, onSortChange, nameOrganization, onRead, onChanged }: {
  rows: FleetTimeRow[];
  total: number;
  page: number;
  /** Beside the choice of the columns: how many devices match. */
  summary: ReactNode;
  /** The ticked devices; absent for a reader who cannot act on them. */
  selection?: ListSelectionApi<FleetTimeRow, unknown>;
  /** The next rows are being read: these take no ticks any more. */
  busy: boolean;
  /** The order the server gave; null: its own. */
  sort: Sort | null;
  /** A click on a column heading. */
  onSort: (key: FleetSortKey) => void;
  /** The order chosen above the cards; null: the server's own. */
  onSortChange: (sort: Sort | null) => void;
  /** Devices of more than one organization stand here: the questions of the menu say whose one is. */
  nameOrganization: boolean;
  /** The menu read the device; null: it is gone. `asked`: the number of the request. */
  onRead: (row: FleetTimeRow, device: Device | null, asked: number) => void;
  /** The menu moved, removed or restored the device. */
  onChanged: (row: FleetTimeRow, change: DeviceChange) => void;
}) {
  const { t } = useTranslation('devices');
  const columns = useTimeColumns();
  const ids = useMemo(() => columns.map(({ id }) => id), [columns]);
  const locked = useMemo(() => columns.filter((column) => column.locked).map(({ id }) => id), [columns]);
  const prefs = useListPreferences({
    listId: TIME_DEVICES_LIST_ID,
    columnIds: ids,
    defaultColumns: ids,
    lockedColumns: locked,
  });
  const visible = useMemo(() => new Set(prefs.visibleColumnIds), [prefs.visibleColumnIds]);
  const { shown, chooserItems } = useMemo(
    () => resolveColumns(columns, prefs.preferences.columns.map(({ id }) => id), visible, CONTEXT),
    [columns, prefs.preferences, visible],
  );
  // The choice of the order stands above the cards, so theirs is left out.
  const cardColumns = useMemo(() => shown.map((column) => ({ ...column, sortKey: undefined })), [shown]);
  const ticks: ListRowSelection<FleetTimeRow> | undefined = selection && {
    isSelected: selection.isSelected,
    selectableReason: (row) => (busy ? t('timeFleet.loading') : selection.selectableReason(row)),
    onToggleRow: (row, shiftKey) => selection.toggleRow(row, { shiftKey, pageRows: rows }),
    pageState: selection.pageState(rows),
    onTogglePage: () => { if (!busy) selection.togglePage(rows); },
    rowLabel: rowName,
  };
  const menu = (testId: string) => (row: FleetTimeRow) => (
    <DeviceMenuOnDemand
      deviceId={row.deviceId}
      name={rowName(row)}
      testId={`${testId}-${row.deviceId}`}
      nameOrganization={nameOrganization}
      onRead={(device, asked) => onRead(row, device, asked)}
      onChanged={(change) => onChanged(row, change)}
    />
  );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {summary}
        <ColumnChooser
          items={chooserItems}
          visibleIds={visible}
          onToggle={prefs.toggleColumn}
          onMove={prefs.moveColumn}
          onReset={prefs.resetColumns}
          testId="time-columns"
        />
      </div>
      <ListTable
        label={t('timeFleet.title')}
        columns={shown}
        rows={rows}
        getRowId={rowId}
        sort={sort}
        onSort={(key) => onSort(key as FleetSortKey)}
        total={total}
        offset={(page - 1) * FLEET_PAGE_SIZE}
        selection={ticks}
        renderRowActions={menu('time-menu')}
        busy={busy}
        testId="time"
        cards={
          <>
            {/* The orders of all columns: the list keeps its order when the column is hidden. */}
            <ListSortSelect
              options={columns.flatMap(({ sortKey, label }) => (sortKey ? [{ key: sortKey, label }] : []))}
              sort={sort}
              onSortChange={(next) => onSortChange(next as Sort | null)}
              testId="time-cards-sort"
            />
            {ticks && <PageTick selection={ticks} busy={busy} />}
            <ListCards
              columns={cardColumns}
              rows={rows}
              getRowId={rowId}
              sort={null}
              onSortChange={() => {}}
              selection={ticks}
              renderRowActions={menu('time-cards-menu')}
              testId="time-cards"
            />
          </>
        }
      />
    </div>
  );
}
