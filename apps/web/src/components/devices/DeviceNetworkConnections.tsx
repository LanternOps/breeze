import { useCallback, useMemo } from 'react';
import { Network, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth } from '../../stores/auth';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import { CHIP_TONE } from '../shared/chipTones';
import { FilterBar } from '../shared/filter';
import { ObjectList, type ListColumn, type ListQueryState } from '../shared/list';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, MissingValue, StateRegion, readBody, useRead } from '../shared/states';
import { useDeviceTimezone } from './deviceTimezone';

interface ReportedConnection {
  id?: string;
  protocol?: string;
  localAddr?: string;
  localPort?: number | string;
  remoteAddr?: string | null;
  remotePort?: number | string | null;
  state?: string | null;
  processName?: string | null;
  pid?: number | string | null;
  updatedAt?: string;
}

interface Connection {
  id: string;
  protocol: string;
  local: string;
  remote: string | null;
  state: string | null;
  process: string | null;
  pid: number | string | null;
}

interface DeviceNetworkConnectionsProps {
  deviceId: string;
}

const DEFAULT_COLUMNS = ['protocol', 'local', 'remote', 'state', 'process', 'pid'];
const NONE: ReportedConnection[] = [];
/** What an agent reports. A link may name one of these while the device has no such connection. */
const PROTOCOLS = ['TCP', 'TCP6', 'UDP', 'UDP6'];
const STATES = [
  'ESTABLISHED', 'LISTEN', 'TIME_WAIT', 'CLOSE_WAIT', 'SYN_SENT', 'SYN_RECV', 'FIN_WAIT1', 'FIN_WAIT2', 'LAST_ACK', 'CLOSING', 'CLOSE', 'NONE',
];
const STATE_TONE: Record<string, string> = {
  ESTABLISHED: CHIP_TONE.success,
  LISTEN: CHIP_TONE.success,
  TIME_WAIT: CHIP_TONE.warning,
  CLOSE_WAIT: CHIP_TONE.warning,
};
const CHIP = 'inline-flex whitespace-nowrap rounded border px-1.5 py-0.5 text-xs font-medium';

const getRowId = (row: Connection) => row.id;
const rowText = (row: Connection) => [row.process, row.local, row.remote].filter(Boolean).join(' ');
const present = (values: Array<string | null>) => [...new Set(values.filter((value): value is string => !!value))].sort();

function matches(row: Connection, { filter, search }: ListQueryState): boolean {
  const protocol = valueOfField(filter, 'protocol');
  const state = valueOfField(filter, 'state');
  if (protocol !== null && row.protocol !== protocol) return false;
  if (state !== null && row.state !== state) return false;
  const wanted = search.trim().toLowerCase();
  return wanted === ''
    || [row.protocol, row.local, row.remote, row.state, row.process, row.pid]
      .some((text) => text !== null && String(text).toLowerCase().includes(wanted));
}

function connectionColumns(t: TFunction): ListColumn<Connection>[] {
  const mono = (value: string | number | null) => (
    value === null ? <MissingValue reason="none" /> : <span className="break-all font-mono text-xs text-muted-foreground">{value}</span>
  );
  return [
    {
      id: 'protocol',
      label: t('deviceNetworkConnections.table.protocol'),
      sortKey: 'protocol',
      exportValue: (row) => row.protocol,
      cell: (row) => <span className={`${CHIP} ${CHIP_TONE.neutral}`}>{row.protocol}</span>,
    },
    {
      id: 'local',
      label: t('deviceNetworkConnections.table.local'),
      sortKey: 'local',
      exportValue: (row) => row.local,
      cell: (row) => mono(row.local),
    },
    {
      id: 'remote',
      label: t('deviceNetworkConnections.table.remote'),
      sortKey: 'remote',
      exportValue: (row) => row.remote,
      cell: (row) => mono(row.remote),
    },
    {
      id: 'state',
      label: t('deviceNetworkConnections.table.state'),
      sortKey: 'state',
      exportValue: (row) => row.state,
      cell: (row) => (row.state ? <span className={`${CHIP} ${STATE_TONE[row.state] ?? CHIP_TONE.neutral}`}>{row.state}</span> : <MissingValue reason="none" />),
    },
    {
      id: 'process',
      label: t('deviceNetworkConnections.table.process'),
      locked: true,
      card: 'title',
      sortKey: 'process',
      exportValue: (row) => row.process,
      cell: (row) => (row.process ? <span className="break-all">{row.process}</span> : <MissingValue reason="notReported" />),
    },
    {
      id: 'pid',
      label: t('deviceNetworkConnections.table.pid'),
      sortKey: 'pid',
      exportValue: (row) => row.pid,
      cell: (row) => mono(row.pid),
    },
  ];
}

/** The newest time of the rows: an agent reports all of its connections at once. */
function reportedAt(connections: readonly ReportedConnection[]): string | null {
  return connections.reduce<string | null>((newest, { updatedAt }) => (
    updatedAt && (newest === null || Date.parse(updatedAt) > Date.parse(newest)) ? updatedAt : newest
  ), null);
}

/** The protocols and states of the connections shown; before there are any, the usual ones. Both read as the device names them. */
export function connectionFilterFields(t: TFunction, rows: ReadonlyArray<{ protocol: string | null; state?: string | null }> = []): FilterFieldDefinition[] {
  const field = (key: 'protocol' | 'state', label: string, usual: string[]): FilterFieldDefinition => {
    const shown = present(rows.map((row) => row[key] ?? null));
    const values = shown.length > 0 ? shown : usual;
    return {
      key, label, category: 'connection', categoryLabel: t('deviceNetworkConnections.title'), type: 'enum', operators: ['equals'],
      enumValues: values, enumLabels: Object.fromEntries(values.map((value) => [value, value])),
    };
  };
  return [
    field('protocol', t('deviceNetworkConnections.table.protocol'), PROTOCOLS),
    field('state', t('deviceNetworkConnections.table.state'), STATES),
  ];
}

/** The network connections a device reported last: the route sends every one, so the list searches, sorts and pages here. */
export default function DeviceNetworkConnections({ deviceId }: DeviceNetworkConnectionsProps) {
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  const read = useRead<ReportedConnection[]>(`/devices/${deviceId}/connections`, async (url, signal) => {
    const response = await fetchWithAuth(url);
    if (response.status === 401 && !signal.aborted) void navigateTo('/login', { replace: true });
    const body = await readBody<{ data?: unknown } | unknown[]>(response);
    const list = Array.isArray(body) ? body : body?.data;
    if (!Array.isArray(list)) throw new Error('The connections came without a list');
    return list as ReportedConnection[];
  }, { keepOnFailure: (rows) => rows.length > 0 });

  const reported = read.data ?? NONE;
  const rows = useMemo<Connection[]>(() => reported.map((item, index) => ({
    id: item.id ?? `${item.localAddr ?? 'conn'}-${index}`,
    protocol: item.protocol?.toUpperCase() ?? t('recordWords.unknown'),
    local: `${item.localAddr ?? '0.0.0.0'}:${item.localPort ?? '-'}`,
    remote: item.remoteAddr ? `${item.remoteAddr}:${item.remotePort ?? '-'}` : null,
    state: item.state || null,
    process: item.processName || null,
    pid: item.pid ?? null,
  })), [reported, t]);
  const asOf = useMemo(() => reportedAt(reported), [reported]);

  const columns = useMemo(() => connectionColumns(t), [t]);
  const fields = useMemo(() => connectionFilterFields(t, rows), [t, rows]);
  // Each system names its states itself. One that no connection is in any more finds nothing; it is no unknown filter.
  const supports = useCallback<FilterSupports>((filter) => {
    const asked = filter.conditions.flatMap((c) => (!isGroup(c) && typeof c.value === 'string' && c.value ? [c.value] : []));
    return oneValuePerField({ protocol: asked, state: asked }, t('deviceNetworkConnections.oneValue'))(filter);
  }, [t]);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs max-sm:p-4" data-testid="device-connections-card">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-lg font-semibold">
            <Network className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            {t('deviceNetworkConnections.title')}
          </h3>
          {asOf && (
            <p className="mt-1 text-sm text-muted-foreground" data-testid="device-connections-reported">
              {t('deviceNetworkConnections.reported', { time: formatDateTime(asOf, { timeZone: timezone }) })}
            </p>
          )}
        </div>
        <button
          type="button"
          // Not `disabled`, which would drop focus.
          aria-disabled={read.loading || undefined}
          onClick={() => { if (!read.loading) read.reload(); }}
          data-testid="device-connections-refresh"
          className="flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm text-muted-foreground hover:bg-muted hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('common:actions.refresh')}
        </button>
      </div>
      <StateRegion label={t('deviceNetworkConnections.title')} className="mt-4 space-y-3">
        {read.error && read.data && (
          <ReadFailed
            variant="warning"
            message={t('common:stateParts.error.refreshFailed')}
            onRetry={read.reload}
            retrying={read.loading}
            testId="device-connections-stale"
          />
        )}
        <ObjectList<Connection, never>
          listId="device-connections"
          // The address names the open tab of the device; the keys of this list stand beside it.
          hashPrefix="connections"
          label={t('deviceNetworkConnections.title')}
          object={t('deviceNetworkConnections.object')}
          columns={columns}
          defaultColumns={DEFAULT_COLUMNS}
          source={{
            kind: 'static',
            rows,
            whole: true,
            matches,
            supports,
            loading: read.loading,
            error: read.data ? null : read.error,
            onRetry: read.reload,
          }}
          sourceKey={deviceId}
          getRowId={getRowId}
          getRowLabel={rowText}
          rowSelection={false}
          toolbar={(list) => (
            <FilterBar
              state={list}
              fields={fields}
              supports={supports}
              advanced={false}
              search={{ scope: t('deviceNetworkConnections.searchPlaceholder'), wait: false }}
              testId="device-connections-filter"
            />
          )}
          states={{ empty: <EmptyState title={t('deviceNetworkConnections.empty')} testId="device-connections-empty" /> }}
          testId="device-connections"
        />
      </StateRegion>
    </div>
  );
}
