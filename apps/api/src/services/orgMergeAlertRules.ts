import { sql, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { extractRowCount } from '../db/rowCount';
import { rekeyRuleCooldowns } from './alertCooldown';
import { BUILT_IN_ALERT_RULE_SOURCES } from './builtInAlertRules';
import { buildRepoint } from './orgMergeExecutors';
import type { CustomMergeExecutor } from './orgMergeCustomExecutors';

/**
 * alert_rules in an org merge: a plain repoint, except for Breeze's own
 * built-in rules (builtInAlertRules.ts), of which an organization has one live
 * row per name (`alert_rules_builtin_anchor_uidx`). Where both organizations
 * have one, the merged-away organization's rule is folded into the survivor's,
 * with the semantics of 2026-12-03-120000-builtin-alert-rule-unique-index.sql.
 *
 * Two halves, because the engine moves policies and rules together between the
 * walk's passes (LINKED_POLICY_TABLES):
 *  - resolve: close open alerts that would collide, point everything that names
 *    the folded rule at the survivor's, let "off" win, and set the folded rule
 *    aside (retired, FOLDED_REASON), which takes it out of the unique index;
 *  - move: a policy's link may only name a rule of its own organization, so it
 *    follows once the policy has moved. An alert can still open on the folded
 *    rule between the halves: the rule is locked, which waits for such writers
 *    and stops new ones, and what they wrote follows too. Locking it already in
 *    `resolve` would deadlock with them. Then the folded rule is deleted.
 * A rule set aside never outlives the merge transaction. If the survivor
 * creates its rule after the resolve half, the index refuses the move and the
 * merge rolls back; nothing is deleted on a second look.
 */
const FOLDED_REASON = 'org_merge';

/** Columns that name an alert rule and follow it to the survivor's. */
export const ALERT_RULE_REFERENCES = [
  ['alerts', 'rule_id'],
  ['ai_agent_fix_watches', 'rule_id'],
  ['monitor_conversion_outputs', 'source_rule_id'],
] as const;

/**
 * Settings that may list alert rules by id. One left on the old id would match
 * nothing any more: an agent, a watch, ticketing or an automation would stop
 * reacting without a word.
 *
 * A partner-wide automation is left as it is and named to the operator: writing
 * one takes the partner's exclusive export lock, which a merge cannot have (see
 * stampTerminalShell in orgMerge.ts).
 */
export const ALERT_RULE_ID_FILTERS = [
  ['ai_agents', 'triggers'],
  ['automations', 'trigger'],
  ['psa_connections', 'alert_ticketing'],
  ['wisp_watches', 'params'],
] as const;

/** Columns that name an alert rule and stay as they are, with the reason. */
export const ALERT_RULE_REFERENCES_KEPT: Readonly<Record<string, string>> = {
  'ai_agent_op_evidence.rule_id': 'a copy kept as evidence; nothing looks a rule up by it',
  'offline_transition_effects.rule_id': 'immutable history of offline rules; no built-in rule is one',
  'monitor_definitions.compiled_alert_rule_id': "a monitor's own rule, which is never a built-in rule",
};

const uuid = (value: string) => sql`${value}::uuid`;
const run = async (statement: SQL) => extractRowCount(await dbModule.db.execute(statement));

/** The predicate of `alert_rules_builtin_anchor_uidx`. */
const isLiveBuiltIn = (alias: string) => {
  const rule = sql.raw(alias);
  return sql`${rule}.retired_at IS NULL AND ${rule}.managed_by_monitor_id IS NULL
    AND ${rule}.override_settings->>'source' IN (${sql.join(BUILT_IN_ALERT_RULE_SOURCES.map((source) => sql`${source}`), sql`, `)})`;
};
const bothHave = (loser: string, survivor: string) => sql`
  FROM alert_rules t JOIN alert_rules s ON s.org_id = ${uuid(survivor)} AND s.name = t.name AND ${isLiveBuiltIn('s')}
 WHERE t.org_id = ${uuid(loser)} AND ${isLiveBuiltIn('t')}`;

export const foldedAlertRuleCount = (loser: string, survivor: string) =>
  sql`SELECT count(*)::int AS n ${bothHave(loser, survivor)}`;
/** Rules the survivor has on and the merge switches off. */
export const switchedOffAlertRuleCount = (loser: string, survivor: string) =>
  sql`${foldedAlertRuleCount(loser, survivor)} AND s.is_active AND NOT t.is_active`;
/** Condition on `automations`: it names a rule that will be folded. */
export const automationNamesFoldedRule = (loser: string, survivor: string) =>
  sql`EXISTS (SELECT 1 ${bothHave(loser, survivor)} AND automations.trigger::text LIKE '%' || t.id::text || '%')`;

type Pair = { folded: string; kept: string };
const mapOf = (pairs: Pair[]) =>
  sql`(VALUES ${sql.join(pairs.map((p) => sql`(${uuid(p.folded)}, ${uuid(p.kept)})`), sql`, `)}) AS m(folded, kept)`;

/** Points everything that names a folded rule by column at the kept one; returns how many open alerts it closed. */
async function followKeptRule(pairs: Pair[]): Promise<number> {
  const map = mapOf(pairs);
  // alerts_open_rule_device_subject_uidx: the survivor's own open alert stays.
  // This happens when a device was in both organizations.
  const closed = await run(sql`
    UPDATE alerts a
       SET status = 'resolved', resolved_at = now(), resolution_reason = 'source_retired',
           resolution_note = 'Closed as a duplicate when two organizations were merged'
      FROM ${map}
     WHERE a.rule_id = m.folded AND a.status IN ('active', 'acknowledged', 'suppressed')
       AND EXISTS (
         SELECT 1 FROM alerts o
          WHERE o.rule_id = m.kept AND o.status IN ('active', 'acknowledged', 'suppressed')
            AND o.device_id = a.device_id AND COALESCE(o.subject_key, '') = COALESCE(a.subject_key, ''))`);
  // By rule, not by organization: an alert follows its device to a third one.
  for (const [table, column] of ALERT_RULE_REFERENCES) {
    const col = sql.identifier(column);
    await run(sql`UPDATE ${sql.identifier(table)} r SET ${col} = m.kept FROM ${map} WHERE r.${col} = m.folded`);
  }
  return closed;
}

export const resolveAlertRules: CustomMergeExecutor = async (loser, survivor) => {
  // The kept rule is locked, so it is still there and still live in the move half.
  const pairs = (await dbModule.db.execute(sql`
    SELECT t.id AS folded, s.id AS kept, t.name, t.is_active IS DISTINCT FROM s.is_active AS differs
    ${bothHave(loser, survivor)} ORDER BY t.name FOR NO KEY UPDATE OF s`)) as unknown as Array<Pair & { name: string; differs: boolean }>;
  if (pairs.length === 0) return { moved: 0, dropped: 0, notes: [] };
  const map = mapOf(pairs);
  const closed = await followKeptRule(pairs);
  const partnerWide = sql`(SELECT partner_id FROM organizations WHERE id = ${uuid(survivor)})`;
  for (const [table, column] of ALERT_RULE_ID_FILTERS) {
    const col = sql.identifier(column);
    const named = (await dbModule.db.execute(sql`
      SELECT r.id, m.folded, m.kept FROM ${sql.identifier(table)} r JOIN ${map} ON r.${col}::text LIKE '%' || m.folded::text || '%'
       WHERE r.org_id IN (${uuid(loser)}, ${uuid(survivor)})
          ${table === 'automations' ? sql`` : sql`OR r.partner_id = ${partnerWide}`}`,
    )) as unknown as Array<{ id: string; folded: string; kept: string }>;
    for (const { id, folded, kept } of named) {
      await run(sql`UPDATE ${sql.identifier(table)} SET ${col} = replace(${col}::text, ${folded}::text, ${kept}::text)::jsonb WHERE id = ${uuid(id)}`);
    }
  }

  // "Off" wins: somebody switched this rule off.
  await run(sql`
    UPDATE alert_rules s SET is_active = false
      FROM ${map}, alert_rules t
     WHERE s.id = m.kept AND t.id = m.folded AND s.is_active AND NOT t.is_active`);
  await run(sql`
    UPDATE alert_rules t SET retired_at = now(), retired_reason = ${FOLDED_REASON} FROM ${map} WHERE t.id = m.folded`);

  const off = pairs.filter((p) => p.differs).map((p) => p.name);
  // A flow's published version cannot be changed, so the operator has to; the
  // draft and the version that runs may each name the rule.
  const [left] = (await dbModule.db.execute(sql`
    SELECT (SELECT count(DISTINCT f.id)::int FROM flows f
              LEFT JOIN flow_versions v ON v.flow_id = f.id AND v.publication_seq = f.enabled_publication_seq
              JOIN ${map} ON f.definition::text LIKE '%' || m.folded::text || '%' OR v.definition::text LIKE '%' || m.folded::text || '%'
             WHERE f.org_id IN (${uuid(loser)}, ${uuid(survivor)}) OR f.partner_id = ${partnerWide}) AS flows,
           (SELECT count(DISTINCT a.id)::int FROM automations a JOIN ${map} ON a.trigger::text LIKE '%' || m.folded::text || '%'
             WHERE a.partner_id = ${partnerWide}) AS automations`,
  )) as unknown as Array<{ flows: number; automations: number }>;
  return {
    moved: 0,
    dropped: 0,
    notes: [
      `alert_rules: combined ${pairs.length} built-in alert rule(s) from the merged-away org with the survivor's rule of the same name (every alert kept)`
      + (closed > 0 ? ` and closed ${closed} open alert(s) that the survivor's rule already had open for the same device and subject` : ''),
      ...(off.length > 0
        ? [`alert_rules: one organization had these built-in alert rules on and the other off; they are now switched off in the surviving organization: ${off.join(', ')} — switch them on again if you want these alerts`]
        : []),
      ...((left?.automations ?? 0) > 0
        ? [`automations: ${left!.automations} partner-wide automation(s) filter on a combined alert rule and no longer match — choose the survivor's rule in them`]
        : []),
      ...((left?.flows ?? 0) > 0
        ? [`flows: ${left!.flows} flow(s) filter on a combined alert rule and no longer match — choose the survivor's rule in them and publish again`]
        : []),
    ],
  };
};

export const mergeAlertRules: CustomMergeExecutor = async (loser, survivor) => {
  const moved = await run(buildRepoint('alert_rules', loser, survivor));
  const pairs = (await dbModule.db.execute(sql`
    SELECT t.id AS folded, s.id AS kept
      FROM alert_rules t JOIN alert_rules s ON s.org_id = t.org_id AND s.name = t.name AND ${isLiveBuiltIn('s')}
     WHERE t.org_id = ${uuid(survivor)} AND t.retired_reason = ${FOLDED_REASON} ORDER BY t.id FOR UPDATE OF t`)) as unknown as Pair[];
  if (pairs.length === 0) return { moved, dropped: 0, notes: [] };
  const closed = await followKeptRule(pairs);
  await run(sql`
    UPDATE config_policy_feature_links l SET feature_policy_id = m.kept FROM ${mapOf(pairs)}
     WHERE l.feature_type = 'alert_rule' AND l.feature_policy_id = m.folded`);
  const dropped = await run(sql`DELETE FROM alert_rules WHERE org_id = ${uuid(survivor)} AND retired_reason = ${FOLDED_REASON}`);
  // The folded rules were moved along with the others and counted there; they did not stay.
  return {
    moved: moved - dropped,
    dropped,
    notes: closed > 0 ? [`alert_rules: closed ${closed} open alert(s) that opened during the merge and that the survivor's rule already had open`] : [],
    foldedAlertRules: pairs,
  };
};

/** After the commit: alerts the folded rules held back stay held back. Never throws. */
export async function carryFoldedRuleCooldowns(pairs: Pair[]): Promise<void> {
  try {
    for (const { folded, kept } of pairs) await rekeyRuleCooldowns(folded, kept);
  } catch (err) {
    console.error('[orgMerge] alert cooldowns of combined built-in rules were not carried over; such an alert may repeat early:', err);
  }
}
