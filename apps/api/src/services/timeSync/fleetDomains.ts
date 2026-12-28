import { and } from 'drizzle-orm';
import type { TimeSyncHealth } from '@breeze/shared';
import { devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { deviceScopeCondition, siteScopeCondition } from '../aiToolsSiteScope';
import {
  domainSources,
  fleetDomainFiltersSchema,
  fleetHealth,
  fleetScope,
  type FleetTimeDomain,
  type FleetTimeDomainFilters,
} from './fleet';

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
  filters: FleetTimeDomainFilters,
  auth: AuthContext,
): Promise<FleetTimeDomainsResult> {
  const q = fleetDomainFiltersSchema.parse(filters);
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
