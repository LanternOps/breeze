import { and, asc, eq, gt, type SQL } from 'drizzle-orm';
import type { TimeSyncHealth } from '@breeze/shared';
import { db } from '../../db';
import { deviceTimeStatus, devices, organizations } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { deviceScopeCondition, siteScopeCondition } from '../aiToolsSiteScope';
import { managementFindings, readEnforcement } from './enforcement';
import { healthForFindings } from './findings';
import {
  domainSources,
  fleetReportFiltersSchema,
  fleetScope,
  hydratedFleetRows,
  type FleetTimeDomain,
  type FleetTimeFilters,
  type ParsedFleetFilters,
} from './fleet';
import { getDeviceTimeStatusView, storedFindings } from './view';

export interface FleetTimeDomainSummary extends Omit<
  FleetTimeDomain,
  'domainDns'
> {
  orgName: string;
  /** Null: the devices of this organization that report no domain. */
  domainDns: string | null;
  devices: number;
  health: Record<TimeSyncHealth, number>;
}
export interface FleetTimeDomainsResult {
  data: FleetTimeDomainSummary[];
  /** The number of domains, not of devices. */
  total: number;
  page: number;
  limit: number;
}
type Status = Pick<
  typeof deviceTimeStatus.$inferSelect,
  | 'findings'
  | 'findingDetails'
  | 'statusMethod'
  | 'enforcement'
  | 'policyManagedValues'
>;
/**
 * The health of a report where no policy can change it, else null: then only
 * the canonical view of the device knows it.
 */
export function healthWithoutPolicy(status: Status | null): TimeSyncHealth | null {
  if (!status) return 'unknown';
  const stored = storedFindings(status);
  const health = healthForFindings(stored, status.statusMethod);
  if (health === 'critical' || health === 'warning') return health;
  // An info finding (a timezone that a policy expects) makes this one healthy.
  if (health === 'unknown') return null;
  // What a policy that enforces everything would find; any other finds less.
  const possible = managementFindings(
    readEnforcement(status.enforcement),
    status.policyManagedValues,
    { enforceNtp: true, timezoneAutoFix: true },
  );
  return possible.some((finding) => finding.severity !== 'info') ? null : health;
}
interface DeviceHealth {
  orgId: string;
  orgName: string;
  domainDns: string | null;
  health: TimeSyncHealth;
}
const BATCH = 1000;
/** Health and domain of every device the filters select, by the rules of the list. */
async function* fleetHealth(
  q: ParsedFleetFilters,
  where: SQL | undefined,
): AsyncGenerator<DeviceHealth> {
  if (q.finding) {
    for await (const row of hydratedFleetRows(q, where))
      yield {
        orgId: row.orgId,
        orgName: row.orgName,
        domainDns: row.view.domain?.domainDns || null,
        health: row.view.health,
      };
    return;
  }
  let after: string | undefined;
  for (;;) {
    const rows = await db
      .select({
        deviceId: devices.id,
        orgId: devices.orgId,
        orgName: organizations.name,
        domainDns: deviceTimeStatus.domainDns,
        status: {
          findings: deviceTimeStatus.findings,
          findingDetails: deviceTimeStatus.findingDetails,
          statusMethod: deviceTimeStatus.statusMethod,
          enforcement: deviceTimeStatus.enforcement,
          policyManagedValues: deviceTimeStatus.policyManagedValues,
        },
      })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .leftJoin(deviceTimeStatus, eq(deviceTimeStatus.deviceId, devices.id))
      .where(and(where, after ? gt(devices.id, after) : undefined))
      .orderBy(asc(devices.id))
      .limit(BATCH);
    for (const { deviceId, status, domainDns, ...row } of rows) {
      const health =
        healthWithoutPolicy(status) ??
        (await getDeviceTimeStatusView(deviceId))?.health;
      // Gone since the batch was read.
      if (!health) continue;
      if (q.health && health !== q.health) continue;
      yield { ...row, domainDns: domainDns || null, health };
    }
    if (rows.length < BATCH) return;
    after = rows[rows.length - 1]!.deviceId;
  }
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Worst first; "unknown" stands before "healthy", as in the daily evidence. */
const worst = ({ health }: FleetTimeDomainSummary) =>
  health.critical ? 0 : health.warning ? 1 : health.unknown ? 2 : 3;
/** Worst health, then name (no domain last), then organization. The pair of organization and domain is unique, so no two are equal. */
function byWorstHealth(
  a: FleetTimeDomainSummary,
  b: FleetTimeDomainSummary,
): number {
  return (
    worst(a) - worst(b) ||
    Number(a.domainDns === null) - Number(b.domainDns === null) ||
    compare(
      (a.domainDns ?? '').toLowerCase(),
      (b.domainDns ?? '').toLowerCase(),
    ) ||
    compare(a.orgName.toLowerCase(), b.orgName.toLowerCase()) ||
    compare(a.orgId, b.orgId) ||
    compare(a.domainDns ?? '', b.domainDns ?? '')
  );
}
/**
 * The AD domains of the devices that listFleetTimeStatus gives for the same
 * filters: the numbers add up to its total. `page` and `limit` count domains.
 */
export async function listFleetTimeDomains(
  filters: FleetTimeFilters,
  auth: AuthContext,
): Promise<FleetTimeDomainsResult> {
  const q = fleetReportFiltersSchema.parse(filters);
  const where = and(
    fleetScope(q, auth),
    siteScopeCondition(auth, devices.siteId),
    deviceScopeCondition(auth, devices.id),
  );
  const groups = new Map<string, FleetTimeDomainSummary>();
  for await (const row of fleetHealth(q, where)) {
    const key = JSON.stringify([row.orgId, row.domainDns]);
    let group = groups.get(key);
    if (!group) {
      group = {
        orgId: row.orgId,
        orgName: row.orgName,
        domainDns: row.domainDns,
        devices: 0,
        health: { healthy: 0, warning: 0, critical: 0, unknown: 0 },
        pdcExpected: false,
        pdcEnrolled: false,
        pdc: null,
      };
      groups.set(key, group);
    }
    group.devices += 1;
    group.health[row.health] += 1;
  }
  const start = (q.page - 1) * q.limit;
  const data = [...groups.values()]
    .sort(byWorstHealth)
    .slice(start, start + q.limit);
  const sources = await domainSources(
    data.flatMap(({ orgId, domainDns }) =>
      domainDns === null ? [] : [{ orgId, domainDns }],
    ),
    q,
    auth,
  );
  for (const row of data) {
    const source = sources.find(
      (s) => s.orgId === row.orgId && s.domainDns === row.domainDns,
    );
    if (source) Object.assign(row, source);
  }
  return { data, total: groups.size, page: q.page, limit: q.limit };
}
