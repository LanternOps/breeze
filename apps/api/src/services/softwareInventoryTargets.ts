/**
 * Software Inventory "all matching" resolution and the bulk route's re-read
 * of the titles it was sent (#7947 W1).
 *
 *  - resolveSoftwareTitleTargets answers POST /software-inventory/query/targets:
 *    the titles the list's filter matches in one organization, minus the ones
 *    the person unticked and the ones the action would not change. At most
 *    SOFTWARE_TITLE_BULK_MAX + 1 titles are read; above the cap no keys are
 *    returned and the action is refused with its reason.
 *  - findInventoryTitlesInOrg re-reads, under the request's RLS context, each
 *    title the bulk route was sent in the organization's own inventory, so a
 *    key taken from another organization's list writes nothing.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { SOFTWARE_RULE_LISTS, type SoftwareRuleList } from '@breeze/shared';
import { SOFTWARE_TITLE_BULK_MAX } from '@breeze/shared/constants';
import type { SoftwareTitleBulkAction, SoftwareTitleKey, SoftwareTitleSkipReason } from '@breeze/shared/types';
import { titleKeyIdentity, type SoftwarePolicyStatusFilter } from '@breeze/shared/validators';
import { db } from '../db';
import { devices, softwareInventory, softwarePolicies } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { UserPermissions } from './permissions';
import {
  buildInventoryTitleFilter,
  titleStatusJoin,
  withTitles,
  type InventoryReadError,
} from './softwareInventoryReads';
import { DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_NAME, placeDenial, readDefaultLists } from './softwareInventoryDefaultLists';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

/** The answer of POST /software-inventory/query/targets (the web's MatchingResolution). */
export interface SoftwareTitleTargets {
  /** Empty when over the cap. */
  eligibleIds: SoftwareTitleKey[];
  eligibleCount: number;
  maxTargets: number;
  overCap: boolean;
  blockReason: null;
  skipped: Partial<Record<SoftwareTitleSkipReason, number>>;
  /** Clear only: the eligible titles that keep removing, which Clear ends. */
  keepRemovingCount?: number;
  /** Device lists name the device-reported fields that chose the set; titles have none. */
  deviceReportedFields: string[];
}

function emptyTargets(): SoftwareTitleTargets {
  return {
    eligibleIds: [], eligibleCount: 0, maxTargets: SOFTWARE_TITLE_BULK_MAX, overCap: false,
    blockReason: null, skipped: {}, deviceReportedFields: [],
  };
}

/**
 * `default_list`: the organization's two default lists. `default_rule`: their
 * rules in all three arrays (`stored`), one row per rule, keyed like the titles. Only the rules the write treats as a title's own count: a
 * name with `*` counts only when it is marked literal (softwareInventoryDefaultLists.ts).
 * `list` is 'allow' for the Default Allowlist (allowlist mode), 'block' for
 * the Default Blocklist (blocklist mode); `active_default` marks any active row
 * of either name, which is what Clear removes from. `every_version` marks a
 * rule without a version or a catalog limit.
 */
function defaultRuleCte(orgId: string): SQL {
  const lists = sql.join(SOFTWARE_RULE_LISTS.map((list) => sql`(${sql.raw(`'${list}'`)}, l.rules->${sql.raw(`'${list}'`)})`), sql`, `);
  return sql`default_list AS (
      SELECT ${softwarePolicies.id} AS id, ${softwarePolicies.rules} AS rules, ${softwarePolicies.isActive} AS active_default,
        CASE
          WHEN ${softwarePolicies.name} = ${DEFAULT_ALLOWLIST_NAME} AND ${softwarePolicies.mode} = 'allowlist' THEN 'allow'
          WHEN ${softwarePolicies.name} = ${DEFAULT_BLOCKLIST_NAME} AND ${softwarePolicies.mode} = 'blocklist' THEN 'block'
          ELSE 'other'
        END AS list
      FROM ${softwarePolicies}
      WHERE ${softwarePolicies.orgId} = ${orgId}
        AND ${softwarePolicies.name} IN (${DEFAULT_ALLOWLIST_NAME}, ${DEFAULT_BLOCKLIST_NAME})
        AND ${softwarePolicies.managedByLinkId} IS NULL
    ),
    default_rule AS (
      SELECT l.id AS list_id, l.list, l.active_default, stored.list AS stored,
        LOWER(rule->>'name') AS name_key,
        LOWER(COALESCE(rule->>'vendor', '')) AS vendor_key,
        btrim(concat(rule->>'minVersion', rule->>'maxVersion', rule->>'catalogId')) = '' AS every_version,
        COALESCE(rule->'autoRemove' = 'true'::jsonb, false) AS keeps_removing
      FROM default_list l
      CROSS JOIN LATERAL (VALUES ${lists}) AS stored(list, items)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(stored.items) = 'array' THEN stored.items ELSE '[]'::jsonb END
      ) AS rule
      WHERE jsonb_typeof(rule) = 'object'
        AND jsonb_typeof(rule->'name') = 'string'
        AND (strpos(rule->>'name', '*') = 0 OR rule->'literalName' = 'true'::jsonb)
    )`;
}

/** The title has a default list rule of its own for which `cond` holds. */
const has = (cond: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM default_rule d WHERE d.name_key = t.name_key AND d.vendor_key = t.vendor_key AND ${cond})`;

/**
 * True for a title the action would not change (the write would answer
 * `unchanged`). `createsBlocklist`: a Deny would create the Default Blocklist,
 * so it changes every title.
 */
function alreadyApplied(action: SoftwareTitleBulkAction, createsBlocklist: boolean): SQL {
  const active = (list: 'allow' | 'block') => sql`SELECT 1 FROM default_list l WHERE l.active_default AND l.list = ${sql.raw(`'${list}'`)}`;
  // Every active list of the kind holds the title for every version in this array.
  const onEvery = (list: 'allow' | 'block', stored: SoftwareRuleList) =>
    sql`NOT EXISTS (${active(list)} AND NOT ${has(sql`d.list_id = l.id AND d.stored = ${sql.raw(`'${stored}'`)} AND d.every_version`)})`;
  const anyActive = sql`(EXISTS (${active('allow')}) OR EXISTS (${active('block')}))`;
  const denied = has(sql`d.active_default AND ((d.list = 'block' AND d.stored = 'software') OR (d.list = 'allow' AND d.stored = 'denied'))`);
  const allowed = has(sql`d.active_default AND ((d.list = 'allow' AND d.stored = 'software') OR (d.list = 'block' AND d.stored = 'approved'))`);
  // As planApprove and planDeny: the answer is on every active default list, and the opposite one on none.
  if (action === 'approve') {
    return sql`(${anyActive} AND NOT ${denied} AND ${onEvery('allow', 'software')} AND ${onEvery('block', 'approved')})`;
  }
  if (action === 'deny') {
    if (createsBlocklist) return sql`false`;
    return sql`(${anyActive} AND NOT ${allowed} AND ${onEvery('allow', 'denied')} AND ${onEvery('block', 'software')})`;
  }
  // Clear: on no active default list.
  return sql`(NOT ${has(sql`d.active_default`)})`;
}

/** True when a Deny would create the Default Blocklist: there is none, and it would decide a device (placeDenial). */
async function denyCreatesBlocklist(orgId: string): Promise<boolean> {
  const rows = await readDefaultLists(orgId);
  if (rows.some((row) => row.name === DEFAULT_BLOCKLIST_NAME && row.mode === 'blocklist')) return false;
  // Without an active allowlist no title is denied yet, wherever the Deny would go.
  if (!rows.some((row) => row.isActive && row.name === DEFAULT_ALLOWLIST_NAME && row.mode === 'allowlist')) return true;
  const placement = await placeDenial(orgId, rows);
  return 'list' in placement && placement.list === 'blocklist';
}

/**
 * POST /software-inventory/query/targets: the titles an action would act on
 * when "all N matching" is confirmed, in one organization. One statement
 * reads the count of each skip reason and at most cap + 1 eligible keys, so
 * the counts and the keys describe the same set; over the cap no key is
 * returned. The filter is the list's own (buildInventoryTitleFilter), so the
 * count the person saw, the page and this resolution select the same titles.
 */
export async function resolveSoftwareTitleTargets(params: {
  auth: AuthContext;
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined;
  query: {
    orgId: string;
    siteId?: string;
    search?: string;
    vendor?: string;
    policyStatus?: readonly SoftwarePolicyStatusFilter[];
  };
  excluded: SoftwareTitleKey[];
  action: SoftwareTitleBulkAction;
}): Promise<SoftwareTitleTargets | InventoryReadError> {
  const { auth, perms, query, excluded, action } = params;
  const filter = await buildInventoryTitleFilter({
    auth,
    perms,
    orgId: query.orgId,
    siteId: query.siteId,
    search: query.search,
    vendor: query.vendor,
    policyStatus: query.policyStatus,
  });
  if ('error' in filter) return filter;
  if (filter.kind === 'empty') return emptyTargets();

  const createsBlocklist = action === 'deny' && await denyCreatesBlocklist(query.orgId);
  const unticked = JSON.stringify(excluded.map((k) => ({ n: k.name, v: k.vendor ?? '' })));
  const rows = await db.execute(sql`
    ${withTitles(filter, sql`MIN(${softwareInventory.name}) AS name, MIN(${softwareInventory.vendor}) AS vendor`)},
    excluded_key AS (
      SELECT DISTINCT LOWER(BTRIM(k->>'n')) AS name_key, LOWER(BTRIM(k->>'v')) AS vendor_key
      FROM jsonb_array_elements(${unticked}::jsonb) AS k
    ),
    ${defaultRuleCte(query.orgId)},
    classified AS (
      SELECT t.name, t.vendor, t.name_key, t.vendor_key,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM excluded_key e WHERE e.name_key = BTRIM(t.name_key) AND e.vendor_key = BTRIM(t.vendor_key)
          ) THEN 'excluded'
          WHEN ${alreadyApplied(action, createsBlocklist)} THEN 'alreadyApplied'
          ELSE NULL
        END AS skip,
        ${action === 'clear' ? has(sql`d.active_default AND d.keeps_removing AND ((d.list = 'block' AND d.stored = 'software') OR (d.list = 'allow' AND d.stored = 'denied'))`) : sql`false`} AS keeps_removing
      FROM titles t
      ${filter.statusFiltered ? titleStatusJoin : sql``}
      WHERE ${filter.statusPredicate}
    )
    SELECT 'count'::text AS kind, c.skip AS skip, count(*)::int AS n,
           (count(*) FILTER (WHERE c.keeps_removing))::int AS kept, NULL::text AS name, NULL::text AS vendor
      FROM classified c GROUP BY c.skip
    UNION ALL
    (SELECT 'key'::text, NULL::text, NULL::int, NULL::int, c.name, c.vendor
       FROM classified c WHERE c.skip IS NULL
      ORDER BY c.name_key ASC, c.vendor_key ASC
      LIMIT ${SOFTWARE_TITLE_BULK_MAX + 1})
  `);

  const result = emptyTargets();
  if (action === 'clear') result.keepRemovingCount = 0;
  const keys: SoftwareTitleKey[] = [];
  for (const row of rows as unknown as Array<{ kind: string; skip: string | null; n: number | null; kept?: number | null; name: string | null; vendor: string | null }>) {
    if (row.kind === 'count') {
      const n = Number(row.n ?? 0);
      if (row.skip === null) {
        result.eligibleCount = n;
        if (action === 'clear') result.keepRemovingCount = Number(row.kept ?? 0);
      }
      else if (row.skip === 'excluded' || row.skip === 'alreadyApplied') result.skipped[row.skip] = n;
    } else if (row.name !== null) {
      keys.push({ name: row.name, vendor: row.vendor && row.vendor.trim() !== '' ? row.vendor : null });
    }
  }
  result.overCap = result.eligibleCount > SOFTWARE_TITLE_BULK_MAX;
  result.eligibleIds = result.overCap ? [] : keys;
  return result;
}

/**
 * The titles of `keys` the organization's inventory holds (current devices
 * only, as the list counts them), keyed by title identity, each with the name
 * and vendor as a device reported them. Matching is case-insensitive on name
 * and vendor, a missing vendor equal to an empty one, as the list groups.
 */
export async function findInventoryTitlesInOrg(
  orgId: string,
  keys: SoftwareTitleKey[],
): Promise<Map<string, SoftwareTitleKey>> {
  const found = new Map<string, SoftwareTitleKey>();
  if (keys.length === 0) return found;
  // One parameter for every key (a 1,000-title request stays one bind).
  const wanted = JSON.stringify(keys.map((k) => ({ n: k.name, v: k.vendor ?? '' })));
  const rows = await db.execute(sql`
    SELECT DISTINCT ON (LOWER(BTRIM(${softwareInventory.name})), LOWER(BTRIM(COALESCE(${softwareInventory.vendor}, ''))))
      ${softwareInventory.name} AS name,
      ${softwareInventory.vendor} AS vendor
    FROM ${softwareInventory}
    INNER JOIN ${devices}
      ON ${softwareInventory.deviceId} = ${devices.id}
      AND ${softwareInventory.orgId} = ${devices.orgId}
    WHERE ${and(
      eq(softwareInventory.orgId, orgId),
      eq(devices.orgId, orgId),
      eq(devices.isEphemeral, false),
      notParkedDeviceCondition(),
    )}
      AND (LOWER(BTRIM(${softwareInventory.name})), LOWER(BTRIM(COALESCE(${softwareInventory.vendor}, '')))) IN (
        SELECT LOWER(BTRIM(k->>'n')), LOWER(BTRIM(k->>'v'))
        FROM jsonb_array_elements(${wanted}::jsonb) AS k
      )
    ORDER BY LOWER(BTRIM(${softwareInventory.name})), LOWER(BTRIM(COALESCE(${softwareInventory.vendor}, ''))),
      ${softwareInventory.name}, ${softwareInventory.vendor} NULLS FIRST
  `);
  for (const row of rows as unknown as Array<{ name: string; vendor: string | null }>) {
    const vendor = typeof row.vendor === 'string' && row.vendor.trim() !== '' ? row.vendor : null;
    found.set(titleKeyIdentity({ name: row.name, vendor }), { name: row.name, vendor });
  }
  return found;
}
