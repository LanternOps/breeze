/**
 * Network and manual assets in the device list (feature #13852 W3a1, OD-2).
 *
 * The list has three row classes, each from its own table:
 * - agent: `devices` (W1a: `scope.ts`, `filter.ts`, the list search);
 * - network: `discovered_assets`, approved and not linked to an agent device
 *   (the rule of `GET /devices/network`);
 * - manual: `manual_assets`, not retired and linked to nothing (the rule of
 *   `GET /devices/manual`).
 *
 * Each class is a branch with its own WHERE: the same organization and site
 * rules (`orgAndSiteConditions`), the class's own inclusion rule, the request's
 * filter compiled for that class, and its search. Class `all` pages a
 * `UNION ALL` of the three branches ordered by one sort value, then the row's
 * class and id, so a row keeps one place across pages; a single class reads
 * only its branch. Row identity is `(class, id)`: the ids come from three
 * tables.
 *
 * A filter condition on a field a class does not have fails that leaf for the
 * class, whatever its operator (`notEquals` and `notIn` too), so the other side
 * of an `OR` can still match: an absent value never matches. Device groups
 * hold agent devices only, so a `groupId` condition and `scope.groupIds` select
 * no network or manual row.
 *
 * A network row's status is its reachability, derived at read time from
 * several sources (`services/assetReachability.ts`), so there is no stored
 * value to filter or sort by: a status condition never matches a network row,
 * and a status sort puts network rows last. Manual rows are always `unknown`.
 *
 * A projection (`include`, `projections/`) reads data only agent devices have
 * (software inventory, patches, policy results). Its lateral joins the agent
 * branch alone; a network or manual row carries the projection's empty value
 * (`run.ts`), a projection filter field fails its leaf like any field the
 * class lacks, and a projection sort key is a typed blank there, so those rows
 * sort last in both directions.
 */
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import {
  DEVICE_LIST_PROJECTION_SORT_KEYS,
  type DeviceListQueryInput,
  type DeviceListSortDir,
  type DeviceListSortKey,
  type DeviceRowClass,
  type FilterCondition,
  type FilterConditionGroup,
} from '@breeze/shared';
import {
  deviceHardware,
  deviceHardwareHealth,
  deviceReliability,
  devices,
  discoveredAssets,
  manualAssets,
  organizations,
  sites,
} from '../../db/schema';
import { applyOperator, dayCountSql, escapeLikePattern, tagsContainsSQL } from '../filterEngine';
import { candidateKeysCtes, LIST_KEYS, listKeyId, listKeyValue } from './candidates';
import { invalidListQuery } from './errors';
import { projectionColumns, type CompiledDeviceListProjections, type CompiledProjectionSortKey } from './projections/compile';
import {
  agentRowColumns,
  agentRowJoins,
  manualRowSelect,
  networkRowSelect,
  type DeviceListField,
} from './rows';
import { orgAndSiteConditions, type DeviceListAuth, type DeviceListPermissions } from './scope';
import { agentSortExpression, natural, naturalName, sortDirection, STATUS_RANK } from './sort';

export type AssetClass = Exclude<DeviceRowClass, 'agent'>;

/** Every row class, in the order the class tie-break sorts them. */
export const ROW_CLASSES: readonly DeviceRowClass[] = ['agent', 'manual', 'network'];

export function classesOf(cls: DeviceListQueryInput['class']): DeviceRowClass[] {
  return cls === 'all' ? [...ROW_CLASSES] : [cls];
}

const isGroup = (node: FilterCondition | FilterConditionGroup): node is FilterConditionGroup =>
  'conditions' in node && Array.isArray((node as FilterConditionGroup).conditions);

// ---------------------------------------------------------------------------
// Filter leaves

/** Catalogued filter fields a network asset has, as its own column. */
function networkFilterFields(): Record<string, SQL> {
  const da = discoveredAssets;
  return {
    hostname: sql`${da.hostname}`,
    displayName: sql`${da.label}`,
    tags: sql`coalesce(${da.tags}, '{}'::text[])`,
    enrolledAt: sql`${da.firstSeenAt}`,
    lastSeenAt: sql`${da.lastSeenAt}`,
    daysSinceEnrolled: sql`EXTRACT(EPOCH FROM (NOW() - ${da.firstSeenAt})) / 86400`,
    daysSinceLastSeen: sql`EXTRACT(EPOCH FROM (NOW() - ${da.lastSeenAt})) / 86400`,
    'hardware.manufacturer': sql`${da.manufacturer}`,
    'hardware.model': sql`${da.model}`,
    'network.ipAddress': sql`host(${da.ipAddress})`,
    'network.macAddress': sql`${da.macAddress}`,
    orgId: sql`${da.orgId}`,
    siteId: sql`${da.siteId}`,
  };
}

/** Catalogued filter fields a manual asset has, as its own column. */
function manualFilterFields(): Record<string, SQL> {
  const ma = manualAssets;
  return {
    hostname: sql`${ma.name}`,
    displayName: sql`${ma.name}`,
    tags: sql`${ma.tags}`,
    enrolledAt: sql`${ma.createdAt}`,
    daysSinceEnrolled: sql`EXTRACT(EPOCH FROM (NOW() - ${ma.createdAt})) / 86400`,
    'hardware.manufacturer': sql`${ma.manufacturer}`,
    'hardware.model': sql`${ma.model}`,
    'hardware.serialNumber': sql`${ma.serialNumber}`,
    orgId: sql`${ma.orgId}`,
    siteId: sql`${ma.siteId}`,
  };
}

/** The filter fields each asset class has (tests read it). */
export function assetFilterFields(cls: AssetClass): string[] {
  return Object.keys(cls === 'network' ? networkFilterFields() : manualFilterFields());
}

/**
 * The request's filter as one condition on a network or manual asset. A leaf
 * on a field the class has compares that column with the filter engine's own
 * operator semantics, an absent (null) value never matching; any other leaf is
 * `FALSE`. The filter was validated against the catalog before this runs.
 */
export function buildGroupSQLForClass(group: FilterConditionGroup, cls: AssetClass): SQL {
  return compileGroup(group, cls === 'network' ? networkFilterFields() : manualFilterFields());
}

function compileGroup(group: FilterConditionGroup, fields: Record<string, SQL>): SQL {
  if (group.conditions.length === 0) return sql`TRUE`;
  const parts = group.conditions.map((node) => (isGroup(node as FilterCondition | FilterConditionGroup)
    ? compileGroup(node as FilterConditionGroup, fields)
    : compileLeaf(node as FilterCondition, fields)));
  return sql`(${sql.join(parts, group.operator === 'AND' ? sql` AND ` : sql` OR `)})`;
}

function compileLeaf(condition: FilterCondition, fields: Record<string, SQL>): SQL {
  if (!Object.prototype.hasOwnProperty.call(fields, condition.field)) return sql`FALSE`;
  // #14329: ILIKE has no operator for the text[] tags column (Postgres 42883).
  if (condition.field === 'tags' && condition.operator === 'contains') {
    return tagsContainsSQL(fields.tags!, condition.value);
  }
  return sql`coalesce(${applyOperator(dayCountSql(condition.field, condition.operator, fields[condition.field]!), condition.operator, condition.value)}, false)`;
}

// ---------------------------------------------------------------------------
// Branch WHERE

/** Case-insensitive substring search on an asset's identity fields, wildcards literal. */
export function assetSearchCondition(term: string, cls: AssetClass): SQL {
  const pattern = `%${escapeLikePattern(term)}%`;
  if (cls === 'network') {
    const da = discoveredAssets;
    return sql`(${da.hostname} ILIKE ${pattern} OR ${da.label} ILIKE ${pattern} OR ${da.url} ILIKE ${pattern}
      OR host(${da.ipAddress}) ILIKE ${pattern} OR ${da.macAddress} ILIKE ${pattern})`;
  }
  const ma = manualAssets;
  return sql`(${ma.name} ILIKE ${pattern} OR ${ma.serialNumber} ILIKE ${pattern} OR ${ma.assetTag} ILIKE ${pattern})`;
}

/**
 * The WHERE of a network or manual branch. Throws the same 403s as the agent
 * branch for an organization or site the caller may not name.
 */
export function assetBranchWhere(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: Pick<DeviceListQueryInput, 'scope' | 'filter' | 'search'>,
  cls: AssetClass,
): SQL {
  const inclusion = cls === 'network'
    ? [
      ...orgAndSiteConditions(auth, permissions, query, { orgId: discoveredAssets.orgId, siteId: discoveredAssets.siteId }),
      eq(discoveredAssets.approvalStatus, 'approved'),
      isNull(discoveredAssets.linkedDeviceId),
    ]
    : [
      ...orgAndSiteConditions(auth, permissions, query, { orgId: manualAssets.orgId, siteId: manualAssets.siteId }),
      isNull(manualAssets.retiredAt),
      isNull(manualAssets.linkedDeviceId),
      isNull(manualAssets.linkedDiscoveredAssetId),
    ];
  return and(
    ...inclusion,
    // Groups hold agent devices only.
    (query.scope.groupIds ?? []).length > 0 ? sql`false` : undefined,
    query.filter ? buildGroupSQLForClass(query.filter, cls) : undefined,
    query.search ? assetSearchCondition(query.search, cls) : undefined,
  ) as SQL;
}

// ---------------------------------------------------------------------------
// Sort

type SortType = 'text' | 'int' | 'timestamptz';

/**
 * The keys class `all` sorts by: the common projection of the three classes
 * (name, class, organization, site, status, last seen, IP), each cast to one
 * type so the union's sort column has one type. Any other key is a 400 for
 * class `all`; a single class sorts by its own keys.
 */
const UNION_SORT_TYPES: Partial<Record<DeviceListSortKey, SortType | null>> = {
  hostname: 'text',
  class: null,
  organization: 'text',
  site: 'text',
  status: 'int',
  lastSeen: 'timestamptz',
  lanIp: 'text',
};

// Text sort values order naturally, as the agent branch's do (`sort.ts`).
const blankless = (expr: SQL): SQL => natural(sql`nullif(btrim(${expr}), '')`);
const tagsText = (expr: SQL): SQL => natural(sql`nullif(array_to_string(${expr}, ', '), '')`);

function networkSort(): Partial<Record<DeviceListSortKey, SQL | null>> {
  const da = discoveredAssets;
  return {
    // The name the row shows: label, hostname, URL, IP.
    hostname: naturalName(sql`coalesce(nullif(btrim(${da.label}), ''), nullif(btrim(${da.hostname}), ''), nullif(btrim(${da.url}), ''), host(${da.ipAddress}))`),
    class: null,
    organization: natural(sql`${organizations.name}`),
    site: natural(sql`${sites.name}`),
    status: sql`NULL::int`,
    lastSeen: sql`${da.lastSeenAt}`,
    lanIp: natural(sql`host(${da.ipAddress})`),
    type: natural(sql`${da.assetType}::text`),
    source: natural(sql`${da.source}::text`),
    enrolled: sql`${da.firstSeenAt}`,
    tags: tagsText(sql`${da.tags}`),
  };
}

function manualSort(): Partial<Record<DeviceListSortKey, SQL | null>> {
  const ma = manualAssets;
  return {
    hostname: naturalName(sql`${ma.name}`),
    class: null,
    organization: natural(sql`${organizations.name}`),
    site: natural(sql`${sites.name}`),
    status: sql`${STATUS_RANK.unknown}::int`,
    lastSeen: sql`NULL::timestamptz`,
    lanIp: sql`NULL::text`,
    type: natural(sql`${ma.assetType}::text`),
    enrolled: sql`${ma.createdAt}`,
    tags: tagsText(sql`${ma.tags}`),
    serial: blankless(sql`${ma.serialNumber}`),
    assetTag: blankless(sql`${ma.assetTag}`),
    location: blankless(sql`${ma.location}`),
  };
}

function sortExpressionFor(cls: DeviceRowClass, key: DeviceListSortKey): SQL | null | undefined {
  if (cls === 'agent') return agentSortExpression(key);
  const expressions = cls === 'network' ? networkSort() : manualSort();
  return Object.prototype.hasOwnProperty.call(expressions, key) ? expressions[key] : undefined;
}

/** How a page of one or more asset classes is ordered: one sort value per branch. */
export interface ClassUnionOrder {
  /** The sort value of each class branch (null: the same for every row). */
  value: Partial<Record<DeviceRowClass, SQL>>;
  dir: DeviceListSortDir;
  /** The agent branch's extra join its sort value reads (a projection's lateral). */
  agentLateralJoin?: SQL;
  /**
   * The statement that reads the agent branch's sort value over its matching
   * devices (`candidates.ts`); that branch then selects from `list_keys`.
   */
  agentCandidateKeys?: SQL;
}

/**
 * The order of a page that is not class `agent` alone. No sort is the natural
 * order (the row's name, ascending). Throws INVALID_LIST_QUERY for a key a
 * requested class does not have, a `custom.*` key (custom fields belong to
 * agent devices), or, with more than one class, a key outside the common
 * projection.
 */
export function buildClassUnionOrder(
  sort: { key: DeviceListSortKey; dir: DeviceListSortDir } | undefined,
  classes: readonly DeviceRowClass[],
  projectionKeys: Readonly<Record<string, CompiledProjectionSortKey>> = {},
): ClassUnionOrder {
  const key: DeviceListSortKey = sort?.key ?? 'hostname';
  const dir = sort?.dir ?? 'asc';
  const label = classes.length > 1 ? 'class all' : `${classes[0]} rows`;
  if (Object.prototype.hasOwnProperty.call(projectionKeys, key)) {
    return projectionUnionOrder(key, dir, classes, projectionKeys[key]!, label);
  }
  if ((DEVICE_LIST_PROJECTION_SORT_KEYS as readonly string[]).includes(key)) {
    throw invalidListQuery(`Sort key ${key} needs its projection in include`, ['sort', 'key']);
  }
  const unionType = UNION_SORT_TYPES[key];
  if (classes.length > 1 && unionType === undefined) {
    throw invalidListQuery(`Sort key ${key} is not valid for ${label}`, ['sort', 'key']);
  }
  const value: Partial<Record<DeviceRowClass, SQL>> = {};
  for (const cls of classes) {
    const expr = key.startsWith('custom.') ? undefined : sortExpressionFor(cls, key);
    if (expr === undefined) throw invalidListQuery(`Sort key ${key} is not valid for ${label}`, ['sort', 'key']);
    const typed = expr === null ? sql`NULL` : expr;
    value[cls] = classes.length > 1 && unionType ? sql`(${typed})::${sql.raw(unionType)}` : typed;
  }
  return { value, dir };
}

/**
 * A projection's sort key: the agent branch orders by the projection's value,
 * through its lateral or read over its matching devices at once; a network or
 * manual branch has no value, so it carries a NULL of the key's type and sorts
 * last in both directions.
 */
function projectionUnionOrder(
  key: string,
  dir: DeviceListSortDir,
  classes: readonly DeviceRowClass[],
  projectionKey: CompiledProjectionSortKey,
  label: string,
): ClassUnionOrder {
  if (classes.length > 1 && !projectionKey.type) {
    throw invalidListQuery(`Sort key ${key} is not valid for ${label}`, ['sort', 'key']);
  }
  const blank = projectionKey.type ? sql`NULL::${sql.raw(projectionKey.type)}` : sql`NULL`;
  const value: Partial<Record<DeviceRowClass, SQL>> = {};
  const agentValue = projectionKey.candidateKeys ? listKeyValue() : projectionKey.expr;
  for (const cls of classes) value[cls] = cls === 'agent' ? agentValue : blank;
  if (!classes.includes('agent')) return { value, dir };
  return projectionKey.candidateKeys
    ? { value, dir, agentCandidateKeys: projectionKey.candidateKeys }
    : { value, dir, agentLateralJoin: projectionKey.lateralJoin };
}

// ---------------------------------------------------------------------------
// Statements

/** The FROM clause of a branch's ordering select: the table and what its sort value reads. */
function branchFrom(cls: DeviceRowClass, order: ClassUnionOrder): SQL {
  if (cls === 'agent') {
    return sql`${devices}
        LEFT JOIN ${organizations} ON ${organizations.id} = ${devices.orgId}
        LEFT JOIN ${sites} ON ${sites.id} = ${devices.siteId}
        LEFT JOIN ${deviceHardware} ON ${deviceHardware.deviceId} = ${devices.id}
        LEFT JOIN ${deviceReliability} ON ${deviceReliability.deviceId} = ${devices.id}
        LEFT JOIN ${deviceHardwareHealth} ON ${deviceHardwareHealth.deviceId} = ${devices.id}
        ${order.agentLateralJoin ?? sql``}`;
  }
  const table = cls === 'network' ? discoveredAssets : manualAssets;
  return sql`${table}
        LEFT JOIN ${organizations} ON ${organizations.id} = ${table.orgId}
        LEFT JOIN ${sites} ON ${sites.id} = ${table.siteId}`;
}

const idColumn = (cls: DeviceRowClass) => (cls === 'agent' ? devices.id : cls === 'network' ? discoveredAssets.id : manualAssets.id);

type RowProjections = Pick<CompiledDeviceListProjections, 'columns' | 'joins'>;

/**
 * One row's columns, read by id from `list_page` (a lateral subquery per
 * class). An agent row also reads each included projection's value; the other
 * classes have none of a projection's data.
 */
function rowSubquery(cls: DeviceRowClass, fields: ReadonlySet<DeviceListField>, projections: RowProjections, vmGuestReadable?: SQL): SQL {
  if (cls === 'agent') {
    return sql`SELECT ${agentRowColumns(fields, vmGuestReadable)}${projectionColumns(projections)} FROM ${devices} ${agentRowJoins(fields)}
      ${sql.join(projections.joins, sql` `)} WHERE ${devices.id} = list_page.id`;
  }
  const table = cls === 'network' ? discoveredAssets : manualAssets;
  const select = cls === 'network' ? networkRowSelect() : manualRowSelect();
  return sql`SELECT ${select.columns} FROM ${table} ${select.joins} WHERE ${table.id} = list_page.id`;
}

export interface ClassUnionPage {
  classes: readonly DeviceRowClass[];
  where: Record<DeviceRowClass, SQL>;
  order: ClassUnionOrder;
  fields: ReadonlySet<DeviceListField>;
  /** The included projections' columns and joins (none: no projection). */
  projections?: RowProjections;
  /** Which guests a VM host's total counts (`agentRowColumns`). */
  vmGuestReadable?: SQL;
  limit: number;
  offset: number;
}

/**
 * One page of the requested classes in one statement. `list_page` orders the
 * union of the branches' (class, id, sort value) and cuts the page; each class
 * then reads its rows' columns by id, as one JSON object per row, so the three
 * row shapes share one result. Rows come back in page order (`rn`).
 */
export function classUnionPageStatement(page: ClassUnionPage): SQL {
  const d = sortDirection(page.order.dir);
  const tie = sql.raw(page.order.dir === 'desc' ? 'DESC' : 'ASC');
  const orderBy = sql`list_rows.sort_value ${d}, list_rows.cls ${tie}, list_rows.id ${tie}`;
  const { agentCandidateKeys } = page.order;
  const branches = page.classes.map((cls) => {
    const value = page.order.value[cls] ?? sql`NULL`;
    return cls === 'agent' && agentCandidateKeys
      ? sql`
      SELECT ${cls}::text AS cls, ${listKeyId()} AS id, ${value} AS sort_value FROM ${sql.raw(LIST_KEYS)}`
      : sql`
      SELECT ${cls}::text AS cls, ${idColumn(cls)} AS id, ${value} AS sort_value
        FROM ${branchFrom(cls, page.order)}
       WHERE ${page.where[cls]}`;
  });
  const rows = page.classes.map((cls) => sql`
    SELECT list_page.rn AS rn, list_page.cls AS cls, to_jsonb(list_row) AS row
      FROM list_page
      CROSS JOIN LATERAL (${rowSubquery(cls, page.fields, page.projections ?? { columns: [], joins: [] }, page.vmGuestReadable)}) list_row
     WHERE list_page.cls = ${cls}`);
  return sql`
    WITH ${agentCandidateKeys ? sql`${candidateKeysCtes(page.where.agent, agentCandidateKeys)},
    ` : sql``}list_page AS (
      SELECT list_rows.cls, list_rows.id, row_number() OVER (ORDER BY ${orderBy}) AS rn
        FROM (${sql.join(branches, sql` UNION ALL `)}) list_rows
       ORDER BY ${orderBy}
       LIMIT ${page.limit} OFFSET ${page.offset}
    )
    ${sql.join(rows, sql` UNION ALL `)}
    ORDER BY rn`;
}

/**
 * The count of every class in one statement, whatever class the request
 * lists: the class segment shows each class's count for the same filter. Each
 * count uses its branch's WHERE, so a class's count equals the rows that class
 * lists.
 */
export function classCountsStatement(where: Record<DeviceRowClass, SQL>): SQL {
  return sql`SELECT
      (SELECT count(*)::int FROM ${devices} WHERE ${where.agent}) AS agent_count,
      (SELECT count(*)::int FROM ${discoveredAssets} WHERE ${where.network}) AS network_count,
      (SELECT count(*)::int FROM ${manualAssets} WHERE ${where.manual}) AS manual_count`;
}
