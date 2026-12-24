import { eq, sql, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { automations } from '../db/schema';
import { retryOnTransientLockError } from '../utils/pgErrors';
import { BUILT_IN_ALERT_RULE_SOURCES } from './builtInAlertRules';

/**
 * What still names a built-in alert rule after an organization merge folded it
 * into the survivor's (orgMergeAlertRules.ts). The merge records the pairs in
 * `org_merge_events.summary.foldedAlertRules`, in its own transaction, so they
 * can be read at any time afterwards.
 */
export type FoldedAlertRule = { folded: string; kept: string; name: string };

/** Settings that may list alert rules by id: [table, column]. */
export const ALERT_RULE_ID_FILTERS = [
  ['ai_agents', 'triggers'],
  ['automations', 'trigger'],
  ['psa_connections', 'alert_ticketing'],
  ['wisp_watches', 'params'],
] as const;

const uuid = (value: string) => sql`${value}::uuid`;

/** The predicate of `alert_rules_builtin_anchor_uidx`. */
export const isLiveBuiltIn = (alias: string): SQL => {
  const rule = sql.raw(alias);
  return sql`${rule}.retired_at IS NULL AND ${rule}.managed_by_monitor_id IS NULL
    AND ${rule}.override_settings->>'source' IN (${sql.join(BUILT_IN_ALERT_RULE_SOURCES.map((source) => sql`${source}`), sql`, `)})`;
};

/** The rule a deleted rule was combined into, if a merge did that. */
export async function keptAlertRuleOf(ruleId: string): Promise<string | null> {
  const [row] = (await dbModule.db.execute(sql`
    SELECT p->>'kept' AS kept FROM org_merge_events e, jsonb_array_elements(e.summary->'foldedAlertRules') p
     WHERE jsonb_typeof(e.summary->'foldedAlertRules') = 'array' AND p->>'folded' = ${ruleId}
     ORDER BY e.created_at DESC LIMIT 1`)) as unknown as Array<{ kept: string }>;
  return row?.kept ?? null;
}

/**
 * The device's organization at the moment an alert is written. It waits for a
 * move of the device that is under way (an organization merge, a device move)
 * and then reads the new one; the caller read `orgId` before.
 */
export const currentDeviceOrg = (deviceId: string, orgId: string): SQL<string> =>
  sql<string>`COALESCE((SELECT org_id FROM devices WHERE id = ${uuid(deviceId)} FOR KEY SHARE), ${uuid(orgId)})`;

/** The same built-in rule in the organization a device has moved to. */
export async function builtInRuleTwin(ruleId: string, orgId: string): Promise<string | null> {
  const [row] = (await dbModule.db.execute(sql`
    SELECT s.id FROM alert_rules t JOIN alert_rules s ON s.org_id = ${uuid(orgId)} AND s.name = t.name AND ${isLiveBuiltIn('s')}
     WHERE t.id = ${uuid(ruleId)} AND t.org_id <> s.org_id AND ${isLiveBuiltIn('t')}`)) as unknown as Array<{ id: string }>;
  return row?.id ?? null;
}

const outside = <T>(fn: () => Promise<T>) => dbModule.runOutsideDbContext(() => dbModule.withSystemDbAccessContext(fn));

/**
 * After the commit: point what still names a folded rule at the kept one, each
 * row in a transaction of its own, which takes the partner export locks the way
 * a normal save does. The merge itself cannot do this for partner-wide
 * automations, and somebody may have saved the old id at its last moment.
 * Repeating it changes nothing. Returns the names of what could not be changed.
 */
export async function followFoldedAlertRules(event: { partnerId: string; survivorOrgId: string; rules: FoldedAlertRule[] }): Promise<string[]> {
  const left: string[] = [];
  if (event.rules.length === 0) return left;
  const map = sql`(VALUES ${sql.join(event.rules.map((r) => sql`(${uuid(r.folded)}, ${uuid(r.kept)})`), sql`, `)}) AS m(folded, kept)`;
  const attempt = async (label: string, name: string, fn: () => Promise<unknown>) => {
    try {
      await retryOnTransientLockError(label, () => outside(fn));
    } catch (err) {
      left.push(name);
      console.error(`[foldedAlertRules] ${label}: "${name}" still names a combined alert rule; the tenant sweep tries again for a day:`, err);
    }
  };

  for (const [table, column] of ALERT_RULE_ID_FILTERS) {
    const [t, col] = [sql.identifier(table), sql.identifier(column)];
    let named: Array<{ id: string; name: string; folded: string; kept: string }> = [];
    await attempt('foldedAlertRules.read', table, async () => {
      named = (await dbModule.db.execute(sql`
        SELECT r.id, ${table === 'automations' ? sql`r.name` : sql`${`${table} `}::text || r.id::text`} AS name, m.folded, m.kept FROM ${t} r JOIN ${map} ON r.${col}::text LIKE '%' || m.folded::text || '%'
         WHERE r.org_id = ${uuid(event.survivorOrgId)} OR r.partner_id = ${uuid(event.partnerId)}`)) as unknown as typeof named;
    });
    for (const { id, name, folded, kept } of named) {
      await attempt(`foldedAlertRules.${table}`, name, async () => {
        const [previous] = table === 'automations'
          ? await dbModule.db.select().from(automations).where(eq(automations.id, id)).limit(1) : [];
        await dbModule.db.execute(sql`
          UPDATE ${t} SET ${col} = replace(${col}::text, ${folded}::text, ${kept}::text)::jsonb, updated_at = now() WHERE id = ${uuid(id)}`);
        if (!previous) return;
        // As in a save: a changed source restarts the counters of a conversion to a flow.
        const { resetShadowIfChanged } = await import('./flows/conversion/ledger');
        await resetShadowIfChanged(dbModule.db, { automationId: id, previous });
      });
    }
  }
  await attempt('foldedAlertRules.fixWatches', 'fix watches', () => dbModule.db.execute(sql`
    UPDATE ai_agent_fix_watches w SET rule_id = m.kept FROM ${map} WHERE w.rule_id = m.folded`));
  return left;
}

/**
 * The tenant sweep's repeat, for merges of the last day: a save that was under
 * way when the merge committed, a form that was open, or a first run that failed.
 */
export async function followRecentFoldedAlertRules(): Promise<number> {
  const events = (await outside(() => dbModule.db.execute(sql`
    SELECT partner_id AS "partnerId", survivor_org_id AS "survivorOrgId", summary->'foldedAlertRules' AS rules
      FROM org_merge_events
     WHERE created_at > now() - interval '1 day' AND jsonb_typeof(summary->'foldedAlertRules') = 'array'
     ORDER BY created_at`))) as unknown as Array<Parameters<typeof followFoldedAlertRules>[0]>;
  let left = 0;
  for (const event of events) left += (await followFoldedAlertRules(event)).length;
  return left;
}

