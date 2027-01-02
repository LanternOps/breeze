/**
 * The per-period estimate of MANY contracts in one statement.
 *
 * `withEstimatedPeriodValues` (contractService.ts) values the rows of one page
 * and stays the number a row shows. Sorting by that number, and adding it up over
 * the whole book, needs it inside the database, so this is its SQL twin:
 * resolveLineQty → applyAllowance → multiplyToCurrency per line, summed per
 * contract. NULL means "no estimate", for the same contracts the row shows none.
 * billingListTotals.integration.test.ts compares both for EVERY line type; a new
 * line type has to be added here too (an unknown one yields NULL, never 0).
 */
import { and, eq, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { ZERO_DECIMAL_CURRENCY_CODES } from '@breeze/shared';
import { db } from '../db';
import { contractLines, contracts, deviceGroupMemberships, deviceGroups, devices, organizationUsers, users } from '../db/schema';
import { billableDeviceConds, billableDeviceStateConds } from './contractQuantities';
import type { ContractActor } from './contractTypes';
import { isFilterConditionGroup } from './deviceGroupFilterShape';
import {
  DEVICE_FILTER_CHUNK_SIZE, FILTER_QUERY_TIMEOUT_MS, buildGroupSQL, describeChunkFailure, withFilterStatementTimeout,
} from './filterEngine';

const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** The time all rule-based groups of one request may take together. */
const RULE_GROUPS_BUDGET_MS = 3_000;

/**
 * The rule-based groups one request has evaluated, and what is left of its time.
 * Every estimate of the request gets the same one, so no group is evaluated twice.
 * A group's count is `null` when it could not be evaluated or the time was up:
 * its contracts have no estimate, never a zero count.
 */
export interface RuleGroupCounts { readonly deadline: number; readonly counts: Map<string, number | null> }

export function startRuleGroupCounts(): RuleGroupCounts {
  return { deadline: Date.now() + RULE_GROUPS_BUDGET_MS, counts: new Map() };
}

/** A dynamic group without a rule holds its pinned devices only, like a static group holds its rows. */
const hasRule = () => and(eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions),
  sql`${deviceGroups.filterConditions} <> 'null'::jsonb`)!;

/**
 * Adds the billable devices of every rule-based group a selected contract bills
 * to `known`. The rule is evaluated live, as billing does. Its SQL exists only
 * once the rule is compiled, hence a read of its own: DEVICE_FILTER_CHUNK_SIZE
 * groups to a statement. The groups of a statement that failed are taken one by
 * one after all others, so that one broken or slow rule does not take the
 * estimate from the other groups' contracts while there is time.
 */
async function countRuleGroups(which: SQL, known: RuleGroupCounts): Promise<void> {
  const groups = await db.select({
    id: deviceGroups.id, orgId: deviceGroups.orgId, siteId: deviceGroups.siteId, rule: deviceGroups.filterConditions,
  }).from(deviceGroups).where(and(hasRule(), sql`${deviceGroups.id} IN (
    SELECT cl.device_group_id FROM ${contractLines} cl
    JOIN ${contracts} ON ${contracts.id} = cl.contract_id
    WHERE cl.line_type = 'per_device_group' AND ${which})`)).orderBy(deviceGroups.id);
  const branches: Array<{ id: string; query: SQL }> = [];
  for (const g of groups) {
    if (known.counts.has(g.id)) continue;
    known.counts.set(g.id, null);
    if (g.orgId === null || !isFilterConditionGroup(g.rule)) continue;
    let rule: SQL;
    try {
      rule = buildGroupSQL(g.rule, { machineSoftwareOnly: true });
    } catch {
      continue; // A rule that does not compile, e.g. an unknown field.
    }
    const pinned = sql`EXISTS (SELECT 1 FROM ${deviceGroupMemberships} m
      WHERE m.group_id = ${g.id} AND m.org_id = ${g.orgId} AND m.device_id = ${devices.id} AND m.is_pinned)`;
    const members = and(...billableDeviceConds(g.orgId), g.siteId ? eq(devices.siteId, g.siteId) : undefined, or(rule, pinned));
    branches.push({ id: g.id, query: sql`SELECT ${g.id}::text AS id, count(*)::int AS n FROM ${devices} WHERE ${members}` });
  }

  let leftOver = 0;
  /** Whether the statement ran; the reason is logged without its text and values, which hold the rules. */
  const count = async (chunk: typeof branches, onFailure: string): Promise<boolean> => {
    const timeoutMs = Math.min(FILTER_QUERY_TIMEOUT_MS, Math.floor(known.deadline - Date.now()));
    if (timeoutMs < 1) { leftOver += chunk.length; return true; }
    try {
      const rows = await withFilterStatementTimeout(async (tx) =>
        [...await tx.execute<{ id: string; n: number }>(sql.join(chunk.map((b) => b.query), sql` UNION ALL `))], { timeoutMs });
      for (const r of rows) known.counts.set(r.id, Number(r.n));
      return true;
    } catch (err) {
      console.warn(`[contractEstimateSql] ${onFailure} (${describeChunkFailure(err)})`);
      return false;
    }
  };
  const failedAlone = (b: { id: string }) => `device group ${b.id} could not be evaluated; its contracts have no estimate`;
  const alone: typeof branches = [];
  for (let i = 0; i < branches.length; i += DEVICE_FILTER_CHUNK_SIZE) {
    const chunk = branches.slice(i, i + DEVICE_FILTER_CHUNK_SIZE);
    if (chunk.length === 1) await count(chunk, failedAlone(chunk[0]!));
    else if (!await count(chunk, `${chunk.length} device group rules failed as one statement; evaluating each on its own`)) alone.push(...chunk);
  }
  for (const branch of alone) await count([branch], failedAlone(branch));
  if (leftOver > 0) {
    console.warn(`[contractEstimateSql] no time left for ${leftOver} of ${branches.length} device group rules; their contracts have no estimate`);
  }
}

/** One row per contract that `which` (a condition on `contracts`) selects: `id`, `value` (numeric or NULL). */
async function contractEstimateSql(which: SQL, actor: ContractActor, known: RuleGroupCounts): Promise<SQL> {
  // A site-limited actor never reaches a group line (it has no site), so a
  // contract with one has no estimate for them and no rule has to run.
  if (!actor.allowedSiteIds) await countRuleGroups(which, known);
  const ruleGroups = [...known.counts].map(([id, n]) => ({ id, n }));
  const hidden = !actor.allowedSiteIds ? sql`false`
    : actor.allowedSiteIds.length === 0 ? sql`true`
      : sql`(cl.site_id IS NULL OR cl.site_id NOT IN (${list(actor.allowedSiteIds)}))`;
  const state = and(...billableDeviceStateConds());
  return sql`
    WITH line AS (
      SELECT cl.*, ${contracts.orgId} AS contract_org_id, ${hidden} AS hidden,
        CASE WHEN upper(trim(${contracts.currencyCode})) IN (${list(ZERO_DECIMAL_CURRENCY_CODES)}) THEN 1 ELSE 100 END AS minor
      FROM ${contractLines} cl JOIN ${contracts} ON ${contracts.id} = cl.contract_id
      WHERE ${which}
    ), device_count AS (
      SELECT ${devices.orgId} AS org_id, ${devices.siteId} AS site_id, ${devices.deviceRole}::text AS role, count(*) AS n
      FROM ${devices}
      WHERE ${devices.orgId} IN (SELECT contract_org_id FROM line WHERE line_type IN ('per_device', 'per_device_role')) AND ${state}
      GROUP BY 1, 2, 3
    ), line_devices AS (
      SELECT line.id, sum(dc.n) AS n
      FROM line JOIN device_count dc ON dc.org_id = line.contract_org_id
        AND (line.site_id IS NULL OR line.site_id = dc.site_id)
        AND (line.line_type = 'per_device' OR dc.role = ANY(line.device_roles))
      WHERE line.line_type IN ('per_device', 'per_device_role')
      GROUP BY line.id
    ), seats AS (
      SELECT ou.org_id, count(DISTINCT ou.user_id) AS n
      FROM ${organizationUsers} ou JOIN ${users} u ON u.id = ou.user_id
      WHERE u.status = 'active' AND ou.org_id IN (SELECT contract_org_id FROM line WHERE line_type = 'per_seat')
      GROUP BY ou.org_id
    ), rule_group AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(ruleGroups)}::jsonb) AS counted(id uuid, n int)
    ), group_count AS (
      SELECT ${deviceGroups.id} AS id, ${deviceGroups.orgId} AS org_id,
        CASE WHEN ${hasRule()} THEN (SELECT rg.n FROM rule_group rg WHERE rg.id = ${deviceGroups.id})
        ELSE (
          SELECT count(DISTINCT ${devices.id}) FROM ${devices}
          JOIN ${deviceGroupMemberships} m ON m.device_id = ${devices.id}
          WHERE m.group_id = ${deviceGroups.id} AND m.org_id = ${deviceGroups.orgId}
            AND (${deviceGroups.type} <> 'dynamic' OR m.is_pinned)
            AND ${devices.orgId} = ${deviceGroups.orgId} AND ${state}
            AND (${deviceGroups.siteId} IS NULL OR ${devices.siteId} = ${deviceGroups.siteId})
        ) END AS n
      FROM ${deviceGroups}
      WHERE ${deviceGroups.id} IN (SELECT device_group_id FROM line WHERE line_type = 'per_device_group')
    ), quantity AS (
      SELECT line.*,
        CASE
          WHEN line.hidden THEN NULL
          WHEN line.line_type = 'flat' THEN 1
          WHEN line.line_type = 'manual' THEN line.manual_quantity
          WHEN line.line_type IN ('per_device', 'per_device_role') THEN
            -- A stamped site name without a site: the site was deleted, so there is nothing to count.
            CASE WHEN line.site_id IS NULL AND line.site_name IS NOT NULL THEN NULL ELSE COALESCE(ld.n, 0) END
          WHEN line.line_type = 'per_device_group' THEN gc.n
          WHEN line.line_type = 'per_seat' THEN COALESCE(seats.n, 0)
          WHEN line.line_type = 'hour_block' THEN CASE WHEN line.hour_block_retired_at IS NULL THEN 1 ELSE 0 END
        END::numeric AS counted,
        -- Block hours are an entitlement in hours, not an allowance of the counted quantity.
        CASE WHEN line.line_type <> 'hour_block' THEN line.included_quantity END AS allowance
      FROM line
      LEFT JOIN line_devices ld ON ld.id = line.id
      LEFT JOIN seats ON seats.org_id = line.contract_org_id
      LEFT JOIN group_count gc ON gc.id = line.device_group_id AND gc.org_id = line.contract_org_id
    ), line_value AS (
      SELECT contract_id, CASE WHEN counted IS NOT NULL THEN
        floor(COALESCE(allowance, counted) * unit_price * minor + 0.5) / minor
        + CASE WHEN overage_mode = 'bill' AND overage_unit_price IS NOT NULL AND counted > allowance
            THEN floor((counted - allowance) * overage_unit_price * minor + 0.5) / minor ELSE 0 END
        END AS value
      FROM quantity
    )
    SELECT ${contracts.id} AS id,
      CASE WHEN count(lv.contract_id) > count(lv.value) THEN NULL ELSE COALESCE(sum(lv.value), 0) END::numeric(20, 2) AS value
    FROM ${contracts} LEFT JOIN line_value lv ON lv.contract_id = ${contracts.id}
    WHERE ${which}
    GROUP BY ${contracts.id}`;
}

/** Arguments of a left join that adds `contract_estimate.value` to a read of `contracts`. */
export async function contractEstimateJoin(
  which: SQL, actor: ContractActor, known: RuleGroupCounts = startRuleGroupCounts(),
): Promise<[SQL, SQL]> {
  return [sql`(${await contractEstimateSql(which, actor, known)}) AS contract_estimate`, sql`contract_estimate.id = ${contracts.id}`];
}
