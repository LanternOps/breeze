import { and, asc, eq, gt, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { optionalQueryBoolean, type TimeSyncHealth } from '@breeze/shared';
import { db } from '../../db';
import {
  devices,
  organizations,
  sites,
  deviceTimeStatus,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { deviceScopeCondition, siteScopeCondition } from '../aiToolsSiteScope';
import { deviceSearchCondition } from '../../routes/devices/searchFilter';
import {
  natural,
  naturalName,
  sortDirection,
} from '../deviceListQuery/sort';
import { managementFindings, readEnforcement } from './enforcement';
import { healthForFindings } from './findings';
import {
  getDeviceTimeStatusViews,
  storedFindings,
  type DeviceTimeStatusView,
} from './view';
import { notParkedDeviceCondition } from '../unassignedPool/selectorPredicate';
import {
  fleetReportFiltersSchema as reportFiltersSchema,
  fleetTimeFiltersSchema,
  type FleetTimeFilters as ReportFilters,
} from './fleetFilters';
export { fleetTimeFiltersSchema };
/** The columns of the report that have an order. Findings are a set of things and have none. */
export const FLEET_TIME_SORT_KEYS = [
  'device',
  'organization',
  'health',
  'role',
  'source',
  'received',
] as const;
/** The filters of the domains, which stand in an order of their own (worst health first). */
export const fleetDomainFiltersSchema = reportFiltersSchema.extend({
  /** Part of the hostname or the display name. */
  search: z.string().trim().max(255).optional(),
  /** `false` leaves removed devices out, as the Devices list does. */
  includeDecommissioned: optionalQueryBoolean,
});
/** The filters of the list and of both exports. */
export const fleetReportFiltersSchema = fleetDomainFiltersSchema.extend({
  sort: z.enum(FLEET_TIME_SORT_KEYS).optional(),
  /** Belongs to `sort`: without one the report keeps its own order, and this is taken but not used. */
  sortDir: z.enum(['asc', 'desc']).optional(),
});
/** The most devices that one read of the list takes by id. */
const MAX_DEVICE_IDS = 100;
const deviceIdsSchema = z
  .array(z.string().uuid())
  .min(1)
  .max(MAX_DEVICE_IDS)
  .refine(
    (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
    'Name each device once',
  );
const oneOrSeveralDevices = (q: { deviceId?: string; deviceIds?: string[] }) =>
  !(q.deviceId && q.deviceIds);
const notBoth = {
  message: 'Use deviceId or deviceIds, not both',
  path: ['deviceIds'],
};
/** The filters of the list alone: those of the report, and several devices by id. */
const fleetListFiltersSchema = fleetReportFiltersSchema
  .extend({ deviceIds: deviceIdsSchema.optional() })
  .refine(oneOrSeveralDevices, notBoth);
/** The same as a query string, where the ids are a comma separated list. */
export const fleetListQuerySchema = fleetReportFiltersSchema
  .extend({
    deviceIds: z
      .string()
      .transform((value) => value.split(','))
      .pipe(deviceIdsSchema)
      .optional(),
  })
  .refine(oneOrSeveralDevices, notBoth);
export type FleetTimeDomainFilters = ReportFilters & {
  search?: string;
  includeDecommissioned?: boolean;
};
export type FleetTimeFilters = FleetTimeDomainFilters & {
  sort?: (typeof FLEET_TIME_SORT_KEYS)[number];
  sortDir?: 'asc' | 'desc';
};
export type FleetTimeListFilters = FleetTimeFilters & {
  deviceIds?: string[];
};
export interface FleetTimeRow {
  deviceId: string;
  hostname: string;
  displayName: string | null;
  /** `decommissioned`: a removed device, which takes no command. */
  status: (typeof devices.$inferSelect)['status'];
  orgId: string;
  orgName: string;
  siteId: string | null;
  siteName: string | null;
  view: DeviceTimeStatusView;
}
export interface FleetTimeDomain {
  orgId: string;
  domainDns: string;
  pdcEnrolled: boolean;
  pdcExpected: boolean;
  pdc: FleetTimeRow | null;
}
export interface FleetTimeResult {
  data: FleetTimeRow[];
  total: number;
  page: number;
  limit: number;
  domains: FleetTimeDomain[];
}
export class FleetTimeForbidden extends Error {
  constructor() {
    super('Access to this organization denied');
  }
}
const t = deviceTimeStatus;
const projection = {
  deviceId: devices.id,
  hostname: devices.hostname,
  displayName: devices.displayName,
  status: devices.status,
  orgId: devices.orgId,
  orgName: organizations.name,
  siteId: devices.siteId,
  siteName: sites.name,
};
const pdcRank = sql<number>`CASE WHEN ${t.domainRole}='forest_root_pdc_emulator' THEN 0 WHEN ${t.domainRole}='pdc_emulator' THEN 1 ELSE 2 END`;
const fleetOrder = [
  asc(devices.orgId),
  asc(t.domainDns),
  pdcRank,
  asc(devices.hostname),
  asc(devices.id),
];
/** The name on screen, as `shownName` gives it. */
const nameValue = sql`coalesce(${naturalName(sql`${devices.displayName}`)}, ${naturalName(sql`${devices.hostname}`)})`;
/** The value of a column that the database orders by; blank where the row has none. */
const sortValues: Record<
  Exclude<(typeof FLEET_TIME_SORT_KEYS)[number], 'health'>,
  () => SQL[]
> = {
  device: () => [],
  organization: () => [
    natural(sql`${organizations.name}`),
    natural(sql`${sites.name}`),
  ],
  // The device that a domain takes its time from first; an unknown role is a missing one.
  role: () => [
    sql`CASE ${t.domainRole} WHEN 'forest_root_pdc_emulator' THEN 0 WHEN 'pdc_emulator' THEN 1 WHEN 'dc' THEN 2 WHEN 'member' THEN 3 WHEN 'entra_only' THEN 4 WHEN 'workgroup' THEN 5 END`,
  ],
  source: () => [naturalName(sql`${t.source}`)],
  received: () => [sql`${t.receivedAt}`],
};
/** The order of the rows; equal values stand by name, then by id. Without a sort: the order of the report. */
function rowOrder({ sort, sortDir = 'asc' }: ParsedFleetFilters): SQL[] {
  if (!sort || sort === 'health') return fleetOrder;
  const names = sort === 'device' ? sortDir : 'asc';
  return [
    ...sortValues[sort]().map((value) => sql`${value} ${sortDirection(sortDir)}`),
    sql`${nameValue} ${sortDirection(names)}`,
    asc(devices.id),
  ];
}
// Policy-dependent findings and health are evaluated from the canonical device
// view. SQL limits only authorization and policy-independent candidate selection.
export function fleetScope(
  filters: FleetTimeListFilters,
  auth: AuthContext,
  displayFilters = true,
): SQL | undefined {
  if (filters.orgId && !auth.canAccessOrg(filters.orgId))
    throw new FleetTimeForbidden();
  return and(
    auth.orgCondition(devices.orgId),
    siteScopeCondition(auth, devices.siteId),
    deviceScopeCondition(auth, devices.id),
    eq(devices.osType, 'windows'),
    eq(devices.isEphemeral, false),
    notParkedDeviceCondition(),
    // Not a display filter: a removed device is no time source of its domain either.
    filters.includeDecommissioned === false
      ? ne(devices.status, 'decommissioned')
      : undefined,
    filters.orgId ? eq(devices.orgId, filters.orgId) : undefined,
    filters.deviceId ? eq(devices.id, filters.deviceId) : undefined,
    // A display filter: the time source of a domain may not be among the devices asked for.
    displayFilters && filters.deviceIds
      ? inArray(devices.id, filters.deviceIds)
      : undefined,
    displayFilters && filters.siteId
      ? eq(devices.siteId, filters.siteId)
      : undefined,
    displayFilters && filters.role ? eq(t.domainRole, filters.role) : undefined,
    displayFilters && filters.domain
      ? eq(t.domainDns, filters.domain)
      : undefined,
    // A device without a report has no row here, and no domain either.
    displayFilters && filters.noDomain
      ? sql`coalesce(${t.domainDns}, '') = ''`
      : undefined,
    displayFilters && filters.search
      ? deviceSearchCondition(filters.search)
      : undefined,
  );
}
export function fleetRowsQuery() {
  return db
    .select(projection)
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .leftJoin(sites, eq(sites.id, devices.siteId))
    .leftJoin(t, eq(t.deviceId, devices.id));
}
/** The name on screen, as the web's `deviceDisplayLabel` gives it. */
const shownName = (row: { hostname: string; displayName: string | null }) =>
  row.displayName?.trim() || row.hostname.trim();
export async function hydrate(
  rows: Array<Omit<FleetTimeRow, 'view'>>,
): Promise<FleetTimeRow[]> {
  const views = await getDeviceTimeStatusViews(rows.map((row) => row.deviceId));
  return rows.flatMap((row) => {
    const view = views.get(row.deviceId);
    return view ? [{ ...row, view }] : [];
  });
}
export type ParsedFleetFilters = ReturnType<
  typeof fleetReportFiltersSchema.parse
>;
type Status = Pick<
  typeof t.$inferSelect,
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
  deviceId: string;
  /** The name on screen: the display name, else the hostname. */
  name: string;
  orgId: string;
  orgName: string;
  domainDns: string | null;
  health: TimeSyncHealth;
}
const HEALTH_BATCH = 1000;
/** Health and domain of every device the filters select, by the rules of the list. */
export async function* fleetHealth(
  q: ParsedFleetFilters,
  where: SQL | undefined,
): AsyncGenerator<DeviceHealth> {
  if (q.finding) {
    for await (const row of hydratedFleetRows(q, where))
      yield {
        deviceId: row.deviceId,
        name: shownName(row),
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
        hostname: devices.hostname,
        displayName: devices.displayName,
        orgId: devices.orgId,
        orgName: organizations.name,
        domainDns: t.domainDns,
        status: {
          findings: t.findings,
          findingDetails: t.findingDetails,
          statusMethod: t.statusMethod,
          enforcement: t.enforcement,
          policyManagedValues: t.policyManagedValues,
        },
      })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .leftJoin(t, eq(t.deviceId, devices.id))
      .where(and(where, after ? gt(devices.id, after) : undefined))
      .orderBy(asc(devices.id))
      .limit(HEALTH_BATCH);
    const views = await getDeviceTimeStatusViews(
      rows
        .filter(({ status }) => healthWithoutPolicy(status) === null)
        .map((row) => row.deviceId),
    );
    for (const { status, hostname, displayName, domainDns, ...row } of rows) {
      const health =
        healthWithoutPolicy(status) ?? views.get(row.deviceId)?.health;
      // Gone since the batch was read.
      if (!health) continue;
      if (q.health && health !== q.health) continue;
      yield {
        ...row,
        name: shownName({ hostname, displayName }),
        domainDns: domainDns || null,
        health,
      };
    }
    if (rows.length < HEALTH_BATCH) return;
    after = rows[rows.length - 1]!.deviceId;
  }
}
/** Worst last; an unknown health is a missing one and stands last in both directions. */
const HEALTH_RANK: Record<TimeSyncHealth, number | null> = {
  healthy: 0,
  warning: 1,
  critical: 2,
  unknown: null,
};
const byName = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
/**
 * The ids of all candidates by health. The live policy decides about health,
 * so the database cannot order by it. `fleetHealth` reads it in batches and
 * asks the canonical view only about a device whose policy could change it, or
 * about every one when a finding is looked for, which only the view knows.
 */
async function idsByHealth(
  q: ParsedFleetFilters,
  where: SQL | undefined,
): Promise<string[]> {
  const found: DeviceHealth[] = [];
  // Without the sort: with a finding `fleetHealth` reads the rows of the report,
  // and in the order of health those would ask for these ids again.
  for await (const row of fleetHealth({ ...q, sort: undefined }, where))
    found.push(row);
  const sign = q.sortDir === 'desc' ? -1 : 1;
  return found
    .sort((a, b) => {
      const [x, y] = [HEALTH_RANK[a.health], HEALTH_RANK[b.health]];
      return (
        Number(x === null) - Number(y === null) ||
        sign * ((x ?? 0) - (y ?? 0)) ||
        byName.compare(a.name, b.name) ||
        (a.deviceId < b.deviceId ? -1 : 1)
      );
    })
    .map((row) => row.deviceId);
}
/** The rows of these ids, in their order; `where` applies to them again. */
async function rowsOfIds(ids: string[], where: SQL | undefined) {
  if (!ids.length) return [];
  const rows = await fleetRowsQuery().where(and(where, inArray(devices.id, ids)));
  const byId = new Map(rows.map((row) => [row.deviceId, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}
/** All candidates in the order of the rows, in batches. */
async function* fleetCandidates(q: ParsedFleetFilters, where: SQL | undefined) {
  const batchSize = 200;
  if (q.sort === 'health') {
    const ids = await idsByHealth(q, where);
    for (let start = 0; start < ids.length; start += batchSize)
      yield await rowsOfIds(ids.slice(start, start + batchSize), where);
    return;
  }
  for (let offset = 0; ; offset += batchSize) {
    const candidates = await fleetRowsQuery()
      .where(where)
      .orderBy(...rowOrder(q))
      .limit(batchSize)
      .offset(offset);
    yield candidates;
    if (candidates.length < batchSize) return;
  }
}
// Every statically eligible candidate is hydrated through the same uncached,
// policy-aware view used for device display; finding/health filters are applied
// only after that. One pass is O(visible candidates), read batch by batch on the
// ambient request connection. The batch uses the resolver of the single-device
// view; never restore a SQL prefilter on policy findings. Callers that need every
// row (the CSV exports) consume this stream once rather than re-walking it per page.
export async function* hydratedFleetRows(
  q: ParsedFleetFilters,
  where: SQL | undefined,
): AsyncGenerator<FleetTimeRow> {
  for await (const candidates of fleetCandidates(q, where)) {
    for (const row of await hydrate(candidates)) {
      if (q.health && row.view.health !== q.health) continue;
      if (
        q.finding &&
        !row.view.findings.some((finding) => finding.code === q.finding)
      )
        continue;
      yield row;
    }
  }
}
/**
 * Every visible row that passes the health/finding filters, in report order,
 * ignoring page/limit. Throws FleetTimeForbidden synchronously (at call time).
 */
export function iterateFleetTimeRows(
  filters: FleetTimeFilters,
  auth: AuthContext,
): AsyncGenerator<FleetTimeRow> {
  const q = fleetReportFiltersSchema.parse(filters);
  return hydratedFleetRows(
    q,
    and(
      fleetScope(q, auth),
      siteScopeCondition(auth, devices.siteId),
      deviceScopeCondition(auth, devices.id),
    ),
  );
}
export async function listFleetTimeStatus(
  filters: FleetTimeListFilters,
  auth: AuthContext,
): Promise<FleetTimeResult> {
  const q = fleetListFiltersSchema.parse(filters),
    // Site + device axes named at the entry point (idempotent with fleetScope)
    // so the aiToolsDeviceScope/SiteScope contracts can verify this delegate.
    where = and(
      fleetScope(q, auth),
      siteScopeCondition(auth, devices.siteId),
      deviceScopeCondition(auth, devices.id),
    );
  let data: FleetTimeRow[] = [];
  let total = 0;
  const start = (q.page - 1) * q.limit;
  if (q.sort === 'health') {
    // The ids are those the health and finding filters select, so only the page is hydrated.
    const ids = await idsByHealth(q, where);
    total = ids.length;
    data = await hydrate(
      await rowsOfIds(ids.slice(start, start + q.limit), where),
    );
  } else if (!q.health && !q.finding) {
    // No policy-dependent filter: the static candidate set IS the result set,
    // so the SQL count is exact and only the requested page is hydrated (still
    // through the canonical policy-aware view). The full pass below is reserved
    // for health/finding filters, where totals need every candidate resolved.
    const [count] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .leftJoin(sites, eq(sites.id, devices.siteId))
      .leftJoin(t, eq(t.deviceId, devices.id))
      .where(where);
    total = count?.total ?? 0;
    data = await hydrate(
      await fleetRowsQuery()
        .where(where)
        .orderBy(...rowOrder(q))
        .limit(q.limit)
        .offset(start),
    );
  } else {
    for await (const row of hydratedFleetRows(q, where)) {
      if (total >= start && data.length < q.limit) data.push(row);
      total += 1;
    }
  }
  const keys = [
    ...new Map(
      data
        .filter((r) => r.view.domain?.domainDns)
        .map((r) => [
          `${r.orgId}:${r.view.domain!.domainDns}`,
          { orgId: r.orgId, domainDns: r.view.domain!.domainDns! },
        ]),
    ).values(),
  ];
  const domains = await domainSources(keys, q, auth);
  return { data, total, page: q.page, limit: q.limit, domains };
}
/**
 * The time source (the PDC emulator) of each of these domains, among the
 * devices the caller may see. The display filters do not apply to it.
 */
export async function domainSources(
  keys: Array<{ orgId: string; domainDns: string }>,
  q: ParsedFleetFilters,
  auth: AuthContext,
): Promise<FleetTimeDomain[]> {
  const domains: FleetTimeDomain[] = [];
  if (!keys.length) return domains;
  const domainRows = await db
    .select({
      orgId: devices.orgId,
      domainDns: t.domainDns,
      pdcExpected: sql<boolean>`bool_or(${t.pdcName} IS NOT NULL)`,
      pdcId: sql<
        string | null
      >`(array_agg(${devices.id} ORDER BY ${pdcRank},${devices.id}) FILTER (WHERE ${t.domainRole} IN ('forest_root_pdc_emulator','pdc_emulator')))[1]`,
    })
    .from(devices)
    .innerJoin(t, eq(t.deviceId, devices.id))
    .where(
      and(
        fleetScope(q, auth, false),
        or(
          ...keys.map((k) =>
            and(eq(devices.orgId, k.orgId), eq(t.domainDns, k.domainDns)),
          ),
        ),
      ),
    )
    .groupBy(devices.orgId, t.domainDns);
  const ids = domainRows.flatMap((r) => (r.pdcId ? [r.pdcId] : []));
  const pdcs = ids.length
    ? await hydrate(
        await fleetRowsQuery().where(
          and(fleetScope(q, auth, false), inArray(devices.id, ids)),
        ),
      )
    : [];
  for (const row of domainRows) {
    const pdc = pdcs.find((p) => p.deviceId === row.pdcId) ?? null;
    domains.push({
      orgId: row.orgId,
      domainDns: row.domainDns!,
      pdcExpected: row.pdcExpected,
      pdcEnrolled: pdc !== null,
      pdc,
    });
  }
  return domains;
}
