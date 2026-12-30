import { useTranslation } from 'react-i18next';
import type { ListSelectionApi } from '../../shared/list/useListSelection';
import { formatDateTime } from '../../../lib/dateTimeFormat';
import type { TimeSyncHealth } from '@breeze/shared';
import { formatNumber } from '../../../lib/i18n/format';
import { EntityLink } from '../../shared/EntityLink';
import { MissingValue } from '../../shared/states/MissingValue';
import { DeviceCell } from '../../shared/list';
import { SortableTh } from '../../shared/SortableTh';
import { deviceDisplayLabel, deviceLabelWithHostname } from '../../../lib/deviceDisplayLabel';
import { FLEET_SORT_KEYS, type FleetSortKey } from './fleetState';
import type { FleetTimeDomainSummary, FleetTimeRow } from './fleetTypes';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
const colors = {
  healthy: 'bg-success/15 text-success border-success/30',
  warning: 'bg-warning/15 text-warning border-warning/30',
  critical: 'bg-destructive/15 text-destructive border-destructive/30',
  unknown: 'bg-muted text-muted-foreground border-border',
};
/** The columns in their order; the findings of a device are a set, which has no order. */
const COLUMNS = ['device', 'organization', 'health', 'findings', 'role', 'source', 'received'] as const;
const isSortKey = (key: string): key is FleetSortKey => (FLEET_SORT_KEYS as readonly string[]).includes(key);
export function TimeRows({ rows, selection, busy, sort, onSort }: {
  rows: FleetTimeRow[];
  /** The ticked devices; absent for a reader who cannot act on them. */
  selection?: ListSelectionApi<FleetTimeRow, unknown>;
  /** The next rows are being read: these take no ticks any more. */
  busy: boolean;
  /** The order the server gave; null: its own. */
  sort: { key: FleetSortKey; dir: 'asc' | 'desc' } | null;
  onSort: (key: FleetSortKey) => void;
}) {
  const { t } = useTranslation('devices');
  const pageState = selection?.pageState(rows);
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" aria-busy={busy ? true : undefined}>
        <thead>
          <tr className="text-left">
            {selection && (
              <th scope="col" className="w-10 p-3">
                <input
                  type="checkbox"
                  data-testid="time-select-page"
                  aria-label={t('common:list.selection.selectPage')}
                  disabled={busy}
                  checked={pageState === 'all'}
                  ref={(input) => {
                    if (input) input.indeterminate = pageState === 'some';
                  }}
                  onChange={() => selection.togglePage(rows)}
                />
              </th>
            )}
            {COLUMNS.map((key) => isSortKey(key) ? (
              <SortableTh
                key={key}
                label={t(/* i18n-dynamic */ `timeFleet.${key}`)}
                sortKey={key}
                activeSort={sort?.key}
                direction={sort?.dir ?? 'asc'}
                onSort={onSort}
                namespace="common"
                testId={`time-sort-${key}`}
              />
            ) : (
              <th key={key} scope="col" className="p-3 font-medium">
                {t(/* i18n-dynamic */ `timeFleet.${key}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={busy ? 'opacity-60' : undefined}>
          {rows.map((r) => {
            const name = deviceDisplayLabel(r.displayName, r.hostname);
            const removed = r.status === 'decommissioned';
            return (
            <tr
              key={r.deviceId}
              data-testid={`time-row-${r.deviceId}`}
              className="border-t border-border"
            >
              {selection && (
                <td className="p-3">
                  <input
                    type="checkbox"
                    data-testid={`time-sync-select-${r.deviceId}`}
                    aria-label={t('common:list.selection.selectRow', { name })}
                    title={selection.selectableReason(r) ?? undefined}
                    disabled={busy || selection.selectableReason(r) !== null}
                    checked={selection.isSelected(r.deviceId)}
                    onChange={(event) => selection.toggleRow(r, {
                      shiftKey: (event.nativeEvent as MouseEvent).shiftKey,
                      pageRows: rows,
                    })}
                  />
                </td>
              )}
              <td className="p-3">
                {/* A removed device says so in words, so it needs no dot. */}
                <DeviceCell
                  device={{ id: r.deviceId, name, hostname: r.hostname, status: removed ? null : r.status }}
                  showOrg={false}
                />
                {removed && (
                  <span
                    data-testid={`time-removed-${r.deviceId}`}
                    className={`mt-1 inline-block rounded border px-2 py-0.5 text-xs ${colors.unknown}`}
                  >
                    {t('deviceList.statuses.full.decommissioned')}
                  </span>
                )}
              </td>
              <td className="p-3">
                <EntityLink kind="org" id={r.orgId} name={r.orgName} tone="muted" />
                {r.siteId && r.siteName && (
                  <div className="text-xs">
                    <EntityLink kind="site" id={r.siteId} name={r.siteName} tone="muted" />
                  </div>
                )}
              </td>
              <td className="p-3">
                <span
                  className={`rounded border px-2 py-0.5 ${colors[r.view.health]}`}
                >
                  {t(/* i18n-dynamic */ `timeFleet.healthLabels.${r.view.health}`)}
                </span>
                {r.view.stale && (
                  <div className="mt-1 text-warning">
                    {t('timeFleet.stale')}
                  </div>
                )}
                {r.view.state === 'not_reported' && (
                  <div className="mt-1 text-muted-foreground">
                    {t('timeFleet.noData')}
                  </div>
                )}
              </td>
              <td className="p-3">
                {r.view.findings.length
                  ? r.view.findings.map((f) => (
                      <div key={f.code}>
                        {t(/* i18n-dynamic */ `timeSync.findings.${f.code}.label`)}
                      </div>
                    ))
                  : t('timeFleet.none')}
              </td>
              <td className="p-3">
                {t(/* i18n-dynamic */ `timeFleet.roles.${r.view.domain?.role ?? 'unknown'}`)}
              </td>
              <td className="p-3">
                {r.view.status?.source ?? t('timeFleet.unknown')}
              </td>
              <td className="p-3 whitespace-nowrap">
                {r.view.receivedAt
                  ? formatDateTime(r.view.receivedAt)
                  : t('timeFleet.never')}
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
const HEALTH_COLUMNS = ['critical', 'warning', 'unknown', 'healthy'] as const;
/** The domains of the report, each with its numbers over all of its devices. */
export default function DomainGroupView({
  domains,
  busy = false,
  devicesHref,
}: {
  domains: FleetTimeDomainSummary[];
  /** The next rows are being read. */
  busy?: boolean;
  /** The list of exactly the devices that a number counts. */
  devicesHref: (domain: FleetTimeDomainSummary, health?: TimeSyncHealth) => string;
}) {
  const { t } = useTranslation('devices');
  const th = 'p-3 text-xs font-medium text-muted-foreground';
  const number = (domain: FleetTimeDomainSummary, count: number, name: string, health?: TimeSyncHealth) =>
    count === 0 ? (
      <span className="text-muted-foreground">0</span>
    ) : (
      <a
        className="text-primary underline"
        href={devicesHref(domain, health)}
        onClick={(event) => claimSamePageHashClick(event)}
        data-testid={`time-domain-${health ?? 'devices'}`}
        aria-label={t('timeFleet.openDevices', {
          domain: domain.domainDns ?? t('timeFleet.noDomain'),
          name,
          shown: formatNumber(count),
        })}
      >
        {formatNumber(count)}
      </a>
    );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" aria-busy={busy ? true : undefined}>
        <thead className="bg-muted/40">
          <tr>
            {(['domain', 'organization', 'source'] as const).map((key) => (
              <th key={key} scope="col" className={`${th} text-left`}>
                {t(/* i18n-dynamic */ `timeFleet.${key}`)}
              </th>
            ))}
            <th scope="col" className={`${th} text-right`}>{t('timeFleet.list')}</th>
            {HEALTH_COLUMNS.map((health) => (
              <th key={health} scope="col" className={`${th} text-right`}>
                {t(/* i18n-dynamic */ `timeFleet.healthLabels.${health}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className={busy ? 'opacity-60' : undefined}>
          {domains.map((domain) => (
            <tr
              key={`${domain.orgId}:${domain.domainDns ?? ''}`}
              data-testid="time-domain-row"
              className="border-t border-border"
            >
              <td className="p-3 font-medium">{domain.domainDns ?? t('timeFleet.noDomain')}</td>
              <td className="p-3"><EntityLink kind="org" id={domain.orgId} name={domain.orgName} tone="muted" /></td>
              <td className="p-3" data-testid="time-domain-source">
                {domain.pdc ? (
                  <>
                    {domain.pdc.view.status?.source ?? <MissingValue reason="notReported" />}
                    <div className="text-xs text-muted-foreground">
                      {t('timeFleet.readFromPdc')}{' '}
                      <a className="text-primary underline" href={`/devices/${domain.pdc.deviceId}`}>
                        {deviceLabelWithHostname(domain.pdc.displayName, domain.pdc.hostname)}
                      </a>
                    </div>
                  </>
                ) : domain.pdcExpected ? (
                  <span className="text-warning" data-testid="time-pdc-warning">
                    {t('timeFleet.pdcMissing')}
                  </span>
                ) : (
                  <MissingValue reason={domain.domainDns === null ? 'notApplicable' : 'notReported'} />
                )}
              </td>
              <td className="p-3 text-right tabular-nums">
                {number(domain, domain.devices, t('timeFleet.list'))}
              </td>
              {HEALTH_COLUMNS.map((health) => (
                <td key={health} className="p-3 text-right tabular-nums">
                  {number(domain, domain.health[health], t(/* i18n-dynamic */ `timeFleet.healthLabels.${health}`), health)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
