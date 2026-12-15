/**
 * The order of a `POST /devices/query` page (feature #13852, contract C2): a
 * whitelist of sort keys (`DEVICE_LIST_SORT` in `@breeze/shared`), each the
 * value its column shows, blanks last in both directions, then the row's
 * identity so every row has one place across pages.
 *
 * Expressions read `devices` and the tables the page statement joins one to one
 * (`organizations`, `sites`, `device_hardware`, `device_reliability`,
 * `device_hardware_health`); one-to-many sources are scalar subqueries with
 * `LIMIT 1`, so ordering never multiplies rows. A `custom.<key>` sort reads the
 * device's value through one lateral join (`CUSTOM_SORT_ALIAS`).
 *
 * Text orders naturally under the `public.natural_sort` ICU collation (migration
 * `2027-02-18-110000-natural-sort-collation.sql`): digit runs by value
 * (`host-2` before `host-10`), case and accents folded, as the old browser list
 * compared every text column (`Intl.Collator(undefined, { numeric: true,
 * sensitivity: 'base' })`; the server uses the root locale, one order for
 * everyone). The collation is nondeterministic, so names it calls equal
 * (`host-2`, `HOST-02`) fall to the tie-breakers (class, then id), as the
 * browser's default order falls to id. It is applied only to the sort value,
 * never to a column, a filter or the search (Postgres refuses ILIKE under a
 * nondeterministic collation, and LIKE before 18).
 * Version columns order by their numeric parts.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  DEVICE_LIST_PROJECTION_SORT_KEYS,
  HARDWARE_HEALTH_RANK,
  type DeviceListAgentSortKey,
  type DeviceListSortDir,
  type DeviceListSortKey,
} from '@breeze/shared';
import {
  deviceCustomFieldValues,
  deviceHardware,
  deviceHardwareHealth,
  deviceMetrics,
  deviceNetwork,
  deviceReliability,
  devices,
  deviceWarranty,
  organizations,
  sites,
} from '../../db/schema';
import { jsTrimSql, softwareVersionKeySql } from '../filterEngine';
import { listKeyId, listKeyValue } from './candidates';
import { getCustomFieldKey } from '../filterFieldCatalog';
import { invalidListQuery } from './errors';
import type { CompiledProjectionSortKey } from './projections/compile';

/** The alias of the lateral join a `custom.<key>` sort adds to the page statement. */
export const CUSTOM_SORT_ALIAS = 'list_sort_custom';

/** Status order of the Devices list today (`DeviceList.tsx` statusSortRank). */
export const STATUS_RANK: Record<string, number> = {
  online: 0,
  updating: 1,
  pending: 2,
  maintenance: 3,
  quarantined: 4,
  offline: 5,
  decommissioned: 6,
  unknown: 7,
};

/** A text sort value in natural order. Apply it to the value as sorted, after any trim or `nullif`. */
export const natural = (expr: SQL): SQL => sql`${expr} COLLATE public.natural_sort`;

const blankless = (expr: SQL): SQL => natural(sql`nullif(btrim(${expr}), '')`);

/**
 * A row name as the old list's natural order read it: trimmed as JS `trim()`
 * trims, blank (sorted last) when nothing is left.
 */
export const naturalName = (expr: SQL): SQL => natural(sql`nullif(${jsTrimSql(expr)}, '')`);

function rankCase(expr: SQL, ranks: Record<string, number>): SQL {
  const arms = Object.entries(ranks).map(([value, rank]) => sql`WHEN ${value} THEN ${rank}::int`);
  return sql`(CASE ${expr} ${sql.join(arms, sql` `)} END)`;
}

/** The latest sample of one metric column, only while the device is online (the cell shows a dash otherwise). */
function onlineLatestMetric(column: typeof deviceMetrics.cpuPercent | typeof deviceMetrics.ramPercent): SQL {
  return sql`(CASE WHEN ${devices.status} = 'online' THEN (
    SELECT ${column} FROM ${deviceMetrics}
     WHERE ${deviceMetrics.deviceId} = ${devices.id}
     ORDER BY ${deviceMetrics.timestamp} DESC LIMIT 1) END)`;
}

/**
 * The LAN address the list shows for a device: the same ranking as
 * `GET /devices` (`routes/devices/core.ts`): primary interface, IPv4, routable
 * before link-local or loopback, then interface name.
 */
export function lanIpSql(): SQL {
  return sql`(SELECT ${deviceNetwork.ipAddress} FROM ${deviceNetwork}
     WHERE ${deviceNetwork.deviceId} = ${devices.id}
       AND ${deviceNetwork.ipAddress} IS NOT NULL
     ORDER BY ${deviceNetwork.isPrimary} DESC,
              (${deviceNetwork.ipType} = 'ipv4') DESC,
              (${deviceNetwork.ipAddress} LIKE '169.254.%'
                OR ${deviceNetwork.ipAddress} LIKE '127.%'
                OR ${deviceNetwork.ipAddress} ILIKE 'fe80:%'
                OR ${deviceNetwork.ipAddress} = '::1') ASC,
              ${deviceNetwork.interfaceName} ASC
     LIMIT 1)`;
}

/**
 * The natural order and the Device column: display name, else hostname
 * (`displayName || hostname` in the browser: only an empty display name falls
 * back), then trimmed, so a name of spaces only is blank and sorts last.
 */
export const nameExpr = (): SQL => naturalName(sql`coalesce(nullif(${devices.displayName}, ''), ${devices.hostname})`);

/**
 * Agent-device sort expressions. `null` means the value is the same for every
 * agent row (the order falls to the tie-breakers). Typed by the shared
 * `DeviceListAgentSortKey`, so the keys here are exactly the ones the web
 * offers as sortable on an agent page; a key absent here (the asset-only
 * columns) is not valid for agent rows.
 */
function buildAgentSort(): Record<DeviceListAgentSortKey, SQL | null> {
  return {
  hostname: nameExpr(),
  class: null,
  organization: natural(sql`${organizations.name}`),
  site: natural(sql`${sites.name}`),
  os: natural(sql`${devices.osType}::text`),
  osVersion: blankless(sql`${devices.osVersion}`),
  osBuild: blankless(sql`${devices.osBuild}`),
  architecture: blankless(sql`${devices.architecture}`),
  role: blankless(sql`${devices.deviceRole}`),
  isHeadless: sql`(CASE WHEN ${devices.isHeadless} THEN 1 ELSE 0 END)`,
  status: rankCase(sql`${devices.status}::text`, STATUS_RANK),
  pendingReboot: sql`(CASE WHEN ${devices.pendingReboot} THEN 1 END)`,
  cpu: onlineLatestMetric(deviceMetrics.cpuPercent),
  ram: onlineLatestMetric(deviceMetrics.ramPercent),
  power: sql`(CASE WHEN ${devices.batteryStatus}->>'present' = 'true'
                    AND jsonb_typeof(${devices.batteryStatus}->'percent') = 'number'
               THEN (${devices.batteryStatus}->>'percent')::numeric END)`,
  cpuModel: blankless(sql`${deviceHardware.cpuModel}`),
  cores: sql`${deviceHardware.cpuCores}`,
  ramTotal: sql`${deviceHardware.ramTotalMb}`,
  diskTotal: sql`${deviceHardware.diskTotalGb}`,
  lastSeen: sql`${devices.lastSeenAt}`,
  agentVersion: softwareVersionKeySql(sql`${devices.agentVersion}`),
  watchdogVersion: softwareVersionKeySql(sql`${devices.watchdogVersion}`),
  helperVersion: softwareVersionKeySql(sql`${devices.helperVersion}`),
  serverUrl: natural(sql`substring(${devices.agentServerUrl} from '^[A-Za-z][A-Za-z0-9+.-]*://([^/?#:]+)')`),
  wanIp: blankless(sql`${devices.lastSeenIp}`),
  // Collated here, not in lanIpSql(): it also feeds the `lan_ip` row column, which stays uncollated.
  lanIp: natural(lanIpSql()),
  tags: natural(sql`nullif(array_to_string(${devices.tags}, ', '), '')`),
  lastUser: blankless(sql`${devices.lastUser}`),
  uptime: sql`(CASE WHEN ${devices.status} = 'online' THEN ${devices.uptimeSeconds} END)`,
  enrolled: sql`${devices.enrolledAt}`,
  desktopAccess: natural(sql`nullif(${devices.desktopAccess}->>'mode', '')`),
  reliability: sql`${deviceReliability.reliabilityScore}`,
  hardwareHealth: rankCase(sql`${deviceHardwareHealth.health}::text`, HARDWARE_HEALTH_RANK),
  warranty: sql`(SELECT ${deviceWarranty.warrantyEndDate} FROM ${deviceWarranty}
                  WHERE ${deviceWarranty.deviceId} = ${devices.id} LIMIT 1)`,
  serial: blankless(sql`${deviceHardware.serialNumber}`),
  productSku: blankless(sql`${deviceHardware.productSku}`),
  hardwareModel: blankless(sql`${deviceHardware.model}`),
  };
}

/**
 * Built per call, not at import: modules that import the device routes may mock
 * the schema partially, and a module-level cache would need a replica
 * classification for no gain (the map is a few dozen SQL fragments).
 */
function agentSort(): Partial<Record<DeviceListSortKey, SQL | null>> {
  return buildAgentSort();
}

export interface DeviceListOrder {
  orderBy: SQL[];
  /** A `LEFT JOIN LATERAL ... ON true` the page statement adds, when the sort needs one. */
  lateralJoin?: SQL;
  /**
   * The statement that reads the sort value over the matching devices
   * (`candidates.ts`). When set, `orderBy` reads `list_keys` and the page is
   * cut from it, not from `devices`.
   */
  candidateKeys?: SQL;
}

export interface DeviceListTieBreak {
  id: SQL;
  /** The row class, once a statement unions classes (W3a1); one class needs none. */
  cls?: SQL;
}

const direction = (dir: DeviceListSortDir): SQL => sql.raw(dir === 'desc' ? 'DESC NULLS LAST' : 'ASC NULLS LAST');

/** A sort key of a projection the request includes, with what its value reads. */
export type DeviceListProjectionSortKeys = Readonly<Record<string, CompiledProjectionSortKey>>;

/**
 * The ORDER BY terms. With no sort, the natural order (display name, else
 * hostname, ascending). Throws INVALID_LIST_QUERY for a key that agent rows do
 * not have, and for a projection's key (`software.app.version`) when the
 * request does not include that projection.
 */
export function buildDeviceListOrder(
  sort: { key: DeviceListSortKey; dir: DeviceListSortDir } | undefined,
  tieBreak: DeviceListTieBreak = { id: sql`${devices.id}` },
  projectionKeys: DeviceListProjectionSortKeys = {},
): DeviceListOrder {
  const dir = sort?.dir ?? 'asc';
  const tiesOn = (id: SQL): SQL[] => [...(tieBreak.cls ? [sql`${tieBreak.cls} ${sql.raw(dir === 'desc' ? 'DESC' : 'ASC')}`] : []),
    sql`${id} ${sql.raw(dir === 'desc' ? 'DESC' : 'ASC')}`];
  const ties = tiesOn(tieBreak.id);

  if (!sort) return { orderBy: [sql`${nameExpr()} ASC NULLS LAST`, ...ties] };

  if (Object.prototype.hasOwnProperty.call(projectionKeys, sort.key)) {
    const key = projectionKeys[sort.key]!;
    if (key.candidateKeys) {
      return { candidateKeys: key.candidateKeys, orderBy: [sql`${listKeyValue()} ${direction(sort.dir)}`, ...tiesOn(listKeyId())] };
    }
    return { lateralJoin: key.lateralJoin, orderBy: [sql`${key.expr} ${direction(sort.dir)}`, ...ties] };
  }
  if ((DEVICE_LIST_PROJECTION_SORT_KEYS as readonly string[]).includes(sort.key)) {
    throw invalidListQuery(`Sort key ${sort.key} needs its projection in include`, ['sort', 'key']);
  }

  const customKey = sort.key.startsWith('custom.') ? getCustomFieldKey(sort.key) : null;
  if (sort.key.startsWith('custom.')) {
    if (!customKey) throw invalidListQuery(`Unknown sort key: ${sort.key}`, ['sort', 'key']);
    return customOrder(customKey, sort.dir, ties);
  }

  const expressions = agentSort();
  if (!Object.prototype.hasOwnProperty.call(expressions, sort.key)) {
    throw invalidListQuery(`Sort key ${sort.key} is not valid for agent devices`, ['sort', 'key']);
  }
  const expr = expressions[sort.key];
  return { orderBy: expr ? [sql`${expr} ${direction(sort.dir)}`, ...ties] : ties };
}

/**
 * A custom field's value, whatever its type: number, date, boolean, then text
 * (dropdowns store text). One definition owns a key in an organization, so a
 * device's value sits in one of the four columns and the others are blank for
 * every device; a device with no value (or a key defined only by another
 * organization) is blank in all four and sorts last.
 */
function customOrder(fieldKey: string, dir: DeviceListSortDir, ties: SQL[]): DeviceListOrder {
  const alias = sql.raw(CUSTOM_SORT_ALIAS);
  const lateralJoin = sql`LEFT JOIN LATERAL (
    SELECT v.value_number, v.value_date, v.value_bool, v.value_text
      FROM ${deviceCustomFieldValues} v
     WHERE v.device_id = ${devices.id} AND v.field_key = ${fieldKey}
     LIMIT 1) ${alias} ON true`;
  const d = direction(dir);
  return {
    lateralJoin,
    orderBy: [
      sql`${alias}.value_number ${d}`,
      sql`${alias}.value_date ${d}`,
      sql`${alias}.value_bool ${d}`,
      sql`${natural(sql`${alias}.value_text`)} ${d}`,
      ...ties,
    ],
  };
}

/**
 * The agent branch's value for a sort key in the class union (`classes.ts`):
 * the expression, `null` for a key whose value is the same for every agent row,
 * `undefined` for a key agent rows do not have. Reads the same joins as the
 * agent page statement.
 */
export function agentSortExpression(key: DeviceListSortKey): SQL | null | undefined {
  const expressions = agentSort();
  return Object.prototype.hasOwnProperty.call(expressions, key) ? expressions[key] : undefined;
}

/** `ASC NULLS LAST` or `DESC NULLS LAST`: blanks last in both directions. */
export function sortDirection(dir: DeviceListSortDir): SQL {
  return direction(dir);
}

/** The sort keys agent rows accept (tests and the benchmark walk them). */
export function agentSortKeys(): DeviceListSortKey[] {
  return Object.keys(agentSort()) as DeviceListSortKey[];
}
