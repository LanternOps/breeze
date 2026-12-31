/**
 * Merging two organizations that both have one of Breeze's built-in alert rules.
 *
 * `alert_rules_builtin_anchor_uidx` allows one live built-in rule per
 * organization and name. The producers create these rules themselves the first
 * time they fire, so two organizations of one partner usually have the same
 * ones, and moving the merged-away organization's rule across is refused. The
 * merge folds it into the survivor's instead (services/orgMergeAlertRules.ts).
 *
 * Rules are created by the product's own producers; the merge is the real
 * `executeOrgMerge`.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { aiAgents, alertRules, alerts, automations, devices } from '../../db/schema';
import * as alertCooldown from '../../services/alertCooldown';
import { createAlert, createSourcedAlert } from '../../services/alertService';
import { BUILT_IN_ALERT_RULE_SOURCES } from '../../services/builtInAlertRules';
import { ensureRule as ensureComplianceRule } from '../../services/configComplianceAlertBridge';
import { addFeatureLink, createConfigPolicy } from '../../services/configurationPolicy';
import { emitRunFailingAlert } from '../../services/oemUpdates/alerts';
import { executeOrgMerge, previewOrgMerge } from '../../services/orgMerge';
import { ALERT_RULE_REFERENCES, ALERT_RULE_REFERENCES_KEPT } from '../../services/orgMergeAlertRules';
import { emitPatchJobFailureAlert, ensurePatchAlertRule, ensurePatchJobFailureRule, ensureRebootPendingRule } from '../../services/patchAlerts';
import { APP_MISSING_ALERT_SOURCE, APP_MISSING_TEMPLATE_NAME } from '../../services/patchOutcomes/alerts';
import { ensureRule as ensurePolicyRule } from '../../services/policyAlertBridge';
import { sweepOffboardingTenants } from '../../services/tenantOffboarding';
import { ensureRemoteToolRule } from '../../services/remoteToolAlerts/alerts';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const PATCH = 'Patch job failures';
const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
beforeAll(() => { process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
afterAll(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

afterEach(() => { vi.restoreAllMocks(); });

const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const rows = async <T>(query: SQL) => (await getTestDb().execute(query)) as unknown as T[];

async function seedPair() {
  const partner = await createPartner();
  const [loser, survivor] = [await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id })];
  const user = await createUser({ partnerId: partner.id, orgId: null, email: `rules-${randomUUID().slice(0, 8)}@example.test` });
  const site: Record<string, { id: string }> = { [loser.id]: await createSite({ orgId: loser.id }), [survivor.id]: await createSite({ orgId: survivor.id }) };
  const device = async (orgId: string) => (await getTestDb().insert(devices).values({
    orgId, siteId: site[orgId]!.id, agentId: randomUUID(), hostname: `h-${randomUUID().slice(0, 6)}`, osType: 'windows',
    osVersion: '11', architecture: 'amd64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }))[0]!.id;
  const merge = () => executeOrgMerge({ loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id, performedBy: user.id });
  return { partnerId: partner.id, loser: loser.id, survivor: survivor.id, userId: user.id, device, merge };
}
type Pair = Awaited<ReturnType<typeof seedPair>>;

const both = async (t: Pair, ensure: (orgId: string) => Promise<string>) =>
  [await system(() => ensure(t.loser)), await system(() => ensure(t.survivor))] as const;
const raise = async (ruleId: string, orgId: string, deviceId: string, subjectKey?: string) => {
  const id = await system(() => createAlert({ ruleId, orgId, deviceId, severity: 'high', title: 'T', message: 'M', ...(subjectKey ? { subjectKey } : {}) }));
  expect(id).toBeTruthy();
  return id!;
};
const alertOf = async (id: string) => (await rows<{ rule_id: string | null; org_id: string; status: string; resolution_reason: string | null }>(
  sql`SELECT rule_id, org_id, status, resolution_reason FROM alerts WHERE id = ${id}`))[0];
const rulesOf = (orgId: string) => rows<{ id: string; name: string; is_active: boolean }>(
  sql`SELECT id, name, is_active FROM alert_rules WHERE org_id = ${orgId} ORDER BY name, id`);
const setRule = (id: string, values: Partial<typeof alertRules.$inferInsert>) =>
  getTestDb().update(alertRules).set(values).where(eq(alertRules.id, id));

/** One creator per built-in source. The partner's policy and compliance rules carry an id both organizations share. */
const shared = { policyId: randomUUID(), linkId: randomUUID() };
const CREATORS: Record<(typeof BUILT_IN_ALERT_RULE_SOURCES)[number], (t: Pair, orgId: string) => Promise<unknown>> = {
  'patch-job-finalizer': (_t, orgId) => ensurePatchJobFailureRule(orgId),
  'maintenance-reboot-sweep': (_t, orgId) => ensureRebootPendingRule(orgId),
  'policy-evaluation': (_t, orgId) => ensurePolicyRule(orgId, shared.policyId, 'Baseline', 'enforce'),
  'config-policy-compliance': (t, orgId) => ensureComplianceRule(orgId, {
    id: randomUUID(), name: 'Keep the agent installed', enforcementLevel: 'enforce', featureLinkId: shared.linkId,
    policyId: randomUUID(), policyName: 'Baseline', policyOrgId: null, policyPartnerId: t.partnerId,
  }),
  'oem-updates': async (t, orgId) => emitRunFailingAlert({
    deviceId: await t.device(orgId), orgId, occurrenceKey: '2027-02', lastOutcome: 'failed', commandId: null,
  }),
  'management-posture': (_t, orgId) => ensureRemoteToolRule(orgId, { name: 'UltraViewer', category: 'remoteAccess' }),
  'patch-outcome': (_t, orgId) => ensurePatchAlertRule(orgId, APP_MISSING_TEMPLATE_NAME, {
    name: APP_MISSING_TEMPLATE_NAME, severity: 'high', cooldownMinutes: 60, conditions: { source: APP_MISSING_ALERT_SOURCE },
    titleTemplate: 't', messageTemplate: 'm',
  }),
};

describe('what the fold relies on in the database', () => {
  it('knows every column that names an alert rule', async () => {
    // A foreign key says so. A plain copy has none, so every uuid column called
    // *rule_id without any foreign key counts too. Add a new one to
    // ALERT_RULE_REFERENCES (it follows the rule) or ALERT_RULE_REFERENCES_KEPT.
    const found = await rows<{ name: string }>(sql`
      SELECT c.relname || '.' || a.attname AS name
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        LEFT JOIN pg_constraint k ON k.contype = 'f' AND k.conrelid = c.oid AND a.attnum = ANY (k.conkey)
       WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype
       GROUP BY 1
      HAVING bool_or(k.confrelid = 'alert_rules'::regclass) OR (bool_and(k.oid IS NULL) AND max(a.attname) LIKE '%rule_id')`);
    expect(found.map((r) => r.name).sort())
      .toEqual([...ALERT_RULE_REFERENCES.map((r) => r.join('.')), ...Object.keys(ALERT_RULE_REFERENCES_KEPT)].sort());
  });

  it('folds exactly the rules the unique index covers', async () => {
    const [index] = await rows<{ key: string; predicate: string }>(sql`
      SELECT pg_get_indexdef(i.indexrelid) AS key, pg_get_expr(i.indpred, i.indrelid) AS predicate
        FROM pg_index i WHERE i.indexrelid = 'alert_rules_builtin_anchor_uidx'::regclass`);
    expect(index!.key).toContain('UNIQUE INDEX alert_rules_builtin_anchor_uidx ON public.alert_rules USING btree (org_id, name) WHERE');
    const sources = BUILT_IN_ALERT_RULE_SOURCES.map((source) => `'${source}'::text`).join(', ');
    expect(index!.predicate).toBe('((org_id IS NOT NULL) AND (retired_at IS NULL) AND (managed_by_monitor_id IS NULL) '
      + `AND ((override_settings ->> 'source'::text) = ANY (ARRAY[${sources}])))`);
  });
});

describe('merging organizations with built-in alert rules', () => {
  it.each(BUILT_IN_ALERT_RULE_SOURCES)('both have the rule of source %s', async (source) => {
    const t = await seedPair();
    for (const orgId of [t.loser, t.survivor]) await system(() => CREATORS[source](t, orgId));
    const [kept] = await rulesOf(t.survivor);
    expect(kept).toBeDefined();
    expect(await rulesOf(t.loser)).toMatchObject([{ name: kept!.name }]);

    await t.merge();
    expect(await rulesOf(t.survivor)).toEqual([kept]);
    expect(await rulesOf(t.loser)).toEqual([]);
  }, 60_000);

  it('only the merged-away organization has it: the rule and its alerts move', async () => {
    const t = await seedPair();
    const rule = await system(() => ensurePatchJobFailureRule(t.loser));
    const alert = await raise(rule, t.loser, await t.device(t.loser));

    const { summary, warnings } = await t.merge();
    expect(await rulesOf(t.survivor)).toEqual([{ id: rule, name: PATCH, is_active: true }]);
    expect(await alertOf(alert)).toMatchObject({ rule_id: rule, org_id: t.survivor, status: 'active' });
    expect(summary.alert_rules).toEqual({ moved: 1, dropped: 0 });
    expect(JSON.stringify(warnings)).not.toContain('built-in alert rule');
  }, 60_000);

  it.each([
    ['neither', true, true, true], ["the merged-away organization's", false, true, false],
    ["the survivor's", true, false, false], ['both', false, false, false],
  ] as const)('switched off: %s', async (_name, loserOn, survivorOn, expected) => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    await setRule(gone, { isActive: loserOn });
    await setRule(kept, { isActive: survivorOn });

    const { warnings } = await t.merge();
    expect(await rulesOf(t.survivor)).toEqual([{ id: kept, name: PATCH, is_active: expected }]);
    // The operator is told whenever one organization's devices stop alerting here.
    expect(JSON.stringify(warnings).includes(`switched off in the surviving organization: ${PATCH}`)).toBe(loserOn !== survivorOn);
  }, 60_000);

  it('keeps every alert: open ones, closed ones, and one of two open for the same subject', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const [a, b, c] = [await t.device(t.loser), await t.device(t.survivor), await t.device(t.survivor)];
    const loserOpen = await raise(gone, t.loser, a);
    const loserClosed = await raise(gone, t.loser, await t.device(t.loser));
    await getTestDb().update(alerts).set({ status: 'resolved', resolvedAt: new Date(), resolutionReason: 'manual' }).where(eq(alerts.id, loserClosed));
    const survivorOpen = await raise(kept, t.survivor, b);
    // A device that was in the merged-away organization before: its alert there followed it and is still open.
    const both1 = [await raise(gone, t.survivor, c), await raise(kept, t.survivor, c)] as const;
    const both2 = [await raise(gone, t.survivor, c, 'disk:0'), await raise(kept, t.survivor, c, 'disk:1')] as const;
    // An alert that is only silenced is open too.
    const silenced = [await raise(gone, t.survivor, c, 'disk:2'), await raise(kept, t.survivor, c, 'disk:2')] as const;
    await getTestDb().update(alerts).set({ status: 'suppressed' }).where(eq(alerts.id, silenced[0]));
    // The same, moved on to a third organization of the partner.
    const third = await createOrganization({ partnerId: t.partnerId });
    const thirdSite = await createSite({ orgId: third.id });
    const thirdDevice = await t.device(t.loser);
    await getTestDb().update(devices).set({ orgId: third.id, siteId: thirdSite.id }).where(eq(devices.id, thirdDevice));
    const elsewhere = await raise(gone, third.id, thirdDevice);
    const [before] = await rows(sql`SELECT count(*)::int AS n FROM alerts`);

    const { summary, warnings } = await t.merge();
    expect((await rows(sql`SELECT count(*)::int AS n FROM alerts`))[0]).toEqual(before);
    for (const id of [loserOpen, survivorOpen, both1[1], silenced[1], ...both2]) {
      expect(await alertOf(id)).toEqual({ rule_id: kept, org_id: t.survivor, status: 'active', resolution_reason: null });
    }
    expect(await alertOf(loserClosed)).toEqual({ rule_id: kept, org_id: t.survivor, status: 'resolved', resolution_reason: 'manual' });
    for (const id of [both1[0], silenced[0]]) {
      expect(await alertOf(id)).toEqual({ rule_id: kept, org_id: t.survivor, status: 'resolved', resolution_reason: 'source_retired' });
    }
    expect(await alertOf(elsewhere)).toEqual({ rule_id: kept, org_id: third.id, status: 'active', resolution_reason: null });
    expect(summary.alert_rules).toEqual({ moved: 0, dropped: 1 });
    expect(JSON.stringify(warnings)).toContain(`alert_rules: combined 1 built-in alert rule`);
    expect(JSON.stringify(warnings)).toContain('closed 2 open alert');
  }, 60_000);

  it('leaves retired, monitor-managed and operator-made rules of the same name alone', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    // The merged-away organization's built-in rule was retired: history that moves with its alerts.
    const alert = await raise(gone, t.loser, await t.device(t.loser));
    await setRule(gone, { retiredAt: new Date(), retiredReason: 'operator' });
    const [{ templateId }] = await getTestDb().select({ templateId: alertRules.templateId }).from(alertRules).where(eq(alertRules.id, kept)) as [{ templateId: string }];
    const [monitor] = await rows<{ id: string }>(sql`
      INSERT INTO monitor_definitions (org_id, name, kind, condition, severity) VALUES (${t.loser}, 'M', 'offline', '{}', 'high') RETURNING id`);
    const own = await getTestDb().insert(alertRules).values([
      { orgId: t.loser, templateId, name: PATCH, targetType: 'org', targetId: t.loser },
      { orgId: t.loser, templateId, name: PATCH, targetType: 'monitor', targetId: monitor!.id, managedByMonitorId: monitor!.id, overrideSettings: { source: 'patch-job-finalizer' } },
    ]).returning({ id: alertRules.id });

    const { summary } = await t.merge();
    expect((await rulesOf(t.survivor)).map((r) => r.id).sort()).toEqual([gone, kept, ...own.map((r) => r.id)].sort());
    expect(await alertOf(alert)).toMatchObject({ rule_id: gone, status: 'active' });
    expect(summary.alert_rules).toEqual({ moved: 3, dropped: 0 });
  }, 60_000);

  it("the survivor's rule is retired: nothing to fold into, the live rule moves", async () => {
    const t = await seedPair();
    const [moving, retired] = await both(t, ensurePatchJobFailureRule);
    await setRule(retired, { retiredAt: new Date(), retiredReason: 'operator' });
    const alert = await raise(moving, t.loser, await t.device(t.loser));

    const { summary } = await t.merge();
    expect((await rulesOf(t.survivor)).map((r) => r.id).sort()).toEqual([moving, retired].sort());
    expect(await alertOf(alert)).toMatchObject({ rule_id: moving, status: 'active' });
    expect(summary.alert_rules).toEqual({ moved: 1, dropped: 0 });
  }, 60_000);

  it('a policy, an agent, a watch, ticketing and an automation that name the rule follow it', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const other = await system(() => ensureRebootPendingRule(t.loser));
    const [policyId, linkId] = await system(async () => {
      const policy = await createConfigPolicy({ orgId: t.loser }, { name: 'Linked' }, t.userId);
      const link = await addFeatureLink(policy.id, 'alert_rule' as Parameters<typeof addFeatureLink>[1], gone);
      return [policy.id, link!.id] as const;
    });
    const deviceId = await t.device(t.loser);
    const watchId = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`INSERT INTO ai_agent_fix_watches (id, org_id, partner_id, agent_id, run_id, device_id, rule_id)
        VALUES (${watchId}, ${t.survivor}, ${t.partnerId}, ${randomUUID()}, ${randomUUID()}, ${deviceId}, ${gone})`);
      await tx.execute(sql`INSERT INTO wisp_watches (id, org_id, partner_id, grant_id, owner_user_id, kind, params, cadence_minutes, next_due_at)
        VALUES (${watchId}, ${t.survivor}, ${t.partnerId}, ${randomUUID()}, ${t.userId}, 'alert_pattern', ${JSON.stringify({ ruleId: gone })}::jsonb, 60, now() + interval '1 day')`);
    });
    const [agent] = await getTestDb().insert(aiAgents).values({
      partnerId: t.partnerId, orgId: null, kind: 'triage', name: 'Triage', createdBy: t.userId,
      triggers: { alertSeverities: ['high'], alertRuleIds: [gone, other] } as never,
    }).returning({ id: aiAgents.id });
    const [connection] = await rows<{ id: string }>(sql`
      INSERT INTO psa_connections (partner_id, provider, name, credentials, alert_ticketing)
      VALUES (${t.partnerId}, 'connectwise', 'CW', '{}', ${JSON.stringify({ minSeverity: 'high', ruleIds: [gone] })}::jsonb) RETURNING id`);
    const [automation] = await getTestDb().insert(automations).values({
      orgId: t.survivor, name: 'A', trigger: { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } }, actions: [], createdBy: t.userId,
    }).returning({ id: automations.id });

    // A flow's published versions cannot change: the operator is told instead.
    await getTestDb().execute(sql`INSERT INTO flows (org_id, slug, name, definition, effective_tier)
      VALUES (${t.survivor}, 'rule_flow', 'F', ${JSON.stringify({ triggers: [{ kind: 'event', filter: { ruleId: gone } }] })}::jsonb, 1)`);

    const { warnings } = await t.merge();
    expect(JSON.stringify(warnings)).toContain('flows: these filter on an alert rule that was combined');
    expect(await rows(sql`SELECT feature_policy_id, config_policy_id FROM config_policy_feature_links WHERE id = ${linkId}`))
      .toEqual([{ feature_policy_id: kept, config_policy_id: policyId }]);
    expect(await rows(sql`SELECT rule_id FROM ai_agent_fix_watches WHERE id = ${watchId}`)).toEqual([{ rule_id: kept }]);
    expect(await rows(sql`SELECT params FROM wisp_watches WHERE id = ${watchId}`)).toEqual([{ params: { ruleId: kept } }]);
    expect(await rows(sql`SELECT triggers FROM ai_agents WHERE id = ${agent!.id}`))
      .toEqual([{ triggers: { alertSeverities: ['high'], alertRuleIds: [kept, other] } }]);
    expect(await rows(sql`SELECT alert_ticketing FROM psa_connections WHERE id = ${connection!.id}`))
      .toEqual([{ alert_ticketing: { minSeverity: 'high', ruleIds: [kept] } }]);
    expect(await rows(sql`SELECT trigger->'filter' AS filter FROM automations WHERE id = ${automation!.id}`)).toEqual([{ filter: { ruleId: kept } }]);
  }, 60_000);

  it('partner-wide settings, with a third organization: all of them follow', async () => {
    const t = await seedPair();
    await createOrganization({ partnerId: t.partnerId });
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const trigger = { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } };
    const [automation] = await getTestDb().insert(automations)
      .values({ partnerId: t.partnerId, orgId: null, name: 'A', trigger, actions: [], createdBy: t.userId }).returning({ id: automations.id });
    const [agent] = await getTestDb().insert(aiAgents).values({
      partnerId: t.partnerId, orgId: null, kind: 'triage', name: 'Triage', createdBy: t.userId, triggers: { alertRuleIds: [gone] } as never,
    }).returning({ id: aiAgents.id });
    const [connection] = await rows<{ id: string }>(sql`
      INSERT INTO psa_connections (partner_id, provider, name, credentials, alert_ticketing)
      VALUES (${t.partnerId}, 'connectwise', 'CW', '{}', ${JSON.stringify({ ruleIds: [gone] })}::jsonb) RETURNING id`);
    const watchId = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`INSERT INTO wisp_watches (id, partner_id, grant_id, owner_user_id, kind, params, cadence_minutes, next_due_at)
        VALUES (${watchId}, ${t.partnerId}, ${randomUUID()}, ${t.userId}, 'alert_pattern', ${JSON.stringify({ ruleId: gone })}::jsonb, 60, now() + interval '1 day')`);
    });

    const { warnings } = await t.merge();
    expect(await rows(sql`SELECT triggers FROM ai_agents WHERE id = ${agent!.id}`)).toEqual([{ triggers: { alertRuleIds: [kept] } }]);
    expect(await rows(sql`SELECT alert_ticketing FROM psa_connections WHERE id = ${connection!.id}`)).toEqual([{ alert_ticketing: { ruleIds: [kept] } }]);
    expect(await rows(sql`SELECT params FROM wisp_watches WHERE id = ${watchId}`)).toEqual([{ params: { ruleId: kept } }]);
    expect(await rows(sql`SELECT trigger FROM automations WHERE id = ${automation!.id}`)).toEqual([{ trigger: { ...trigger, filter: { ruleId: kept } } }]);
    expect(warnings.filter((w) => w.startsWith('settings: '))).toEqual([]);
  }, 60_000);

  it.each([
    ["an organization's draft", 'org', 'draft'], ["an organization's published version", 'org', 'published'],
    ["a partner's draft", 'partner', 'draft'], ["a partner's published version", 'partner', 'published'],
    ['an earlier version that no longer runs', 'org', 'earlier'],
  ] as const)('a flow names the rule: %s', async (_name, owner, where) => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const names = (ruleId: string) => sql`${JSON.stringify({ triggers: [{ kind: 'event', filter: { ruleId } }] })}::jsonb`;
    const [orgId, partnerId] = owner === 'org' ? [t.survivor, null] : [null, t.partnerId];
    const [flow] = await rows<{ id: string }>(sql`
      INSERT INTO flows (org_id, partner_id, slug, name, definition, effective_tier, status, enabled_publication_seq)
      VALUES (${orgId}, ${partnerId}, 'rule_flow', 'F', ${names(where === 'draft' ? gone : randomUUID())}, 1, 'enabled', 2) RETURNING id`);
    for (const [seq, version] of [[1, 'earlier'], [2, 'published']] as const) {
      await getTestDb().execute(sql`
        INSERT INTO flow_versions (flow_id, org_id, partner_id, publication_seq, definition_version, definition, effective_tier, step_pins)
        VALUES (${flow!.id}, ${orgId}, ${partnerId}, ${seq}, ${seq}, ${names(where === version ? gone : randomUUID())}, 1, '[]')`);
    }

    const { warnings } = await t.merge();
    expect(warnings.filter((w) => w.startsWith('flows: ')))
      .toEqual(where === 'earlier' ? [] : [expect.stringContaining(`F (set the alert rule to ${PATCH}, ${kept})`)]);
  }, 60_000);

  it('an archived flow that names the rule is marked: it cannot be changed before it is unarchived (#14905)', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    await getTestDb().execute(sql`
      INSERT INTO flows (org_id, slug, name, definition, effective_tier, status, archived_at)
      VALUES (${t.loser}, 'old_flow', 'Old', ${JSON.stringify({ triggers: [{ kind: 'event', filter: { ruleId: gone } }] })}::jsonb, 1, 'disabled', now())`);
    const { warnings } = await t.merge();
    expect(warnings.filter((w) => w.startsWith('flows: ')))
      .toEqual([expect.stringContaining(`Old (archived, unarchive it first; set the alert rule to ${PATCH}, ${kept})`)]);
  }, 60_000);

  it('the preview does not count a rule that is off already', async () => {
    const t = await seedPair();
    for (const id of await both(t, ensurePatchJobFailureRule)) await setRule(id, { isActive: false });
    const { warnings } = await previewOrgMerge(t.loser, t.survivor, t.partnerId);
    expect(warnings.filter((w) => w.includes('SWITCH OFF'))).toEqual([]);
  }, 60_000);

  it('the preview counts the rules that will be combined', async () => {
    const t = await seedPair();
    const [gone] = await both(t, ensurePatchJobFailureRule);
    await setRule(gone, { isActive: false });
    await system(() => ensureRebootPendingRule(t.loser));
    const { tables, warnings } = await previewOrgMerge(t.loser, t.survivor, t.partnerId);
    expect(tables.find(({ table }) => table === 'alert_rules')).toEqual({ table: 'alert_rules', policy: 'custom', loserRows: 2, wouldDrop: 1 });
    expect(warnings.filter((w) => w.includes('SWITCH OFF 1 built-in alert rule'))).toHaveLength(1);
  }, 60_000);

  it('new alerts of either organization\'s devices use the one rule afterwards', async () => {
    const t = await seedPair();
    const [, kept] = await both(t, ensurePatchJobFailureRule);
    const device = await t.device(t.loser);
    await t.merge();
    const id = await emitPatchJobFailureAlert({ orgId: t.survivor, deviceId: device, patchJobId: randomUUID(), failedCount: 1, errorMessage: null });
    expect(await alertOf(id!)).toMatchObject({ rule_id: kept, org_id: t.survivor, status: 'active' });
  }, 60_000);

  it.each([['carries cooldowns over', false], ['still merges when that fails', true]] as const)('%s', async (_name, fails) => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const device = await t.device(t.loser);
    await alertCooldown.setCooldown(gone, device, 60);
    // One app on a device has a cooldown of its own, and a longer one of the kept rule stays.
    const [app, longer] = [await t.device(t.loser), await t.device(t.survivor)];
    await alertCooldown.setCooldown(gone, app, 60, 'winget:Some.App');
    await alertCooldown.setCooldown(gone, longer, 5);
    await alertCooldown.setCooldown(kept, longer, 60);
    if (fails) vi.spyOn(alertCooldown, 'rekeyRuleCooldowns').mockRejectedValue(new Error('no redis'));

    await t.merge();
    expect(await rows(sql`SELECT deleted_at IS NOT NULL AS stamped FROM organizations WHERE id = ${t.loser}`)).toEqual([{ stamped: true }]);
    expect(await alertCooldown.isCooldownActive(kept, device)).toBe(!fails);
    expect(await alertCooldown.isCooldownActive(kept, app, 'winget:Some.App')).toBe(!fails);
    expect(await alertCooldown.isCooldownActive(kept, app)).toBe(false);
    expect(await alertCooldown.getCooldownRemaining(kept, longer)).toBeGreaterThan(50 * 60);
  }, 60_000);
});

describe('while the merge runs', () => {
  const blocked = async (query: string) => {
    for (let i = 0; i < 400; i++) {
      if ((await rows(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ~ ${query}`)).length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`nothing waits on: ${query}`);
  };

  it.each([['committed before the rule goes', false], ['still open when the rule goes', true]] as const)('an alert that opens on the folded rule, %s, follows it', async (_name, open) => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    // The merge moves a device of the merged-away organization first and would wait for an open alert there.
    const from = open ? t.survivor : t.loser;
    const [device, shared2] = [await t.device(from), await t.device(t.survivor)];
    const already = await raise(kept, t.survivor, shared2);
    const policy = await system(() => createConfigPolicy({ orgId: t.loser }, { name: 'Holds the merge' }, t.userId));
    const watchId = randomUUID();
    let late = ''; let duplicate = '';
    let merging!: Promise<unknown>;
    let raising!: Promise<void>;
    // The merge stops at the joint move of the policies, after the rule was folded.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM configuration_policies WHERE id = ${policy.id} FOR UPDATE`);
      merging = t.merge();
      merging.catch(() => undefined);
      await blocked('moved_configuration_policies');
      let written!: () => void;
      const ready = new Promise<void>((resolve) => { written = resolve; });
      raising = system(async () => {
        late = await raise(gone, from, device);
        duplicate = await raise(gone, t.survivor, shared2);
        written();
        // Held open until the merge waits for it at the folded rule itself.
        if (open) await blocked('FOR UPDATE OF t|^DELETE FROM alert_rules');
      });
      await (open ? ready : raising);
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`INSERT INTO ai_agent_fix_watches (id, org_id, partner_id, agent_id, run_id, device_id, rule_id)
        VALUES (${watchId}, ${t.survivor}, ${t.partnerId}, ${randomUUID()}, ${randomUUID()}, ${shared2}, ${gone})`);
    });
    await raising;
    expect(JSON.stringify((await merging as { warnings: string[] }).warnings)).toContain('closed 1 open alert(s) that opened during the merge');
    expect(await alertOf(late)).toEqual({ rule_id: kept, org_id: t.survivor, status: 'active', resolution_reason: null });
    expect(await alertOf(duplicate)).toEqual({ rule_id: kept, org_id: t.survivor, status: 'resolved', resolution_reason: 'source_retired' });
    expect(await alertOf(already)).toMatchObject({ rule_id: kept, status: 'active' });
    expect(await rows(sql`SELECT rule_id FROM ai_agent_fix_watches WHERE id = ${watchId}`)).toEqual([{ rule_id: kept }]);
  }, 60_000);

  it("saving a survivor's automation that names the rule waits, and both finish", async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const device = await t.device(t.loser);
    const [automation] = await getTestDb().insert(automations).values({
      orgId: t.survivor, name: 'A', trigger: { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } }, actions: [], createdBy: t.userId,
    }).returning({ id: automations.id });
    let merging!: Promise<unknown>; let saving!: Promise<unknown>;
    // The merge holds the export locks and stops at the devices.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM devices WHERE id = ${device} FOR UPDATE`);
      merging = t.merge();
      merging.catch(() => undefined);
      await blocked('FROM devices WHERE org_id');
      saving = getTestDb().transaction((own) => own.execute(sql`UPDATE automations SET name = 'B' WHERE id = ${automation!.id}`));
      saving.catch(() => undefined);
      await blocked('UPDATE automations SET name');
    });
    await merging;
    await saving;
    expect(await rows(sql`SELECT name, trigger->'filter' AS filter FROM automations WHERE id = ${automation!.id}`)).toEqual([{ name: 'B', filter: { ruleId: kept } }]);
  }, 60_000);

  it("the survivor's rule cannot be retired under the fold", async () => {
    const t = await seedPair();
    const [, kept] = await both(t, ensurePatchJobFailureRule);
    const policy = await system(() => createConfigPolicy({ orgId: t.loser }, { name: 'Holds the merge' }, t.userId));
    let merging!: Promise<unknown>; let retiring!: Promise<unknown>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM configuration_policies WHERE id = ${policy.id} FOR UPDATE`);
      merging = t.merge();
      merging.catch(() => undefined);
      await blocked('moved_configuration_policies');
      retiring = getTestDb().transaction((own) => own.execute(sql`UPDATE alert_rules SET retired_at = now() WHERE id = ${kept}`));
      retiring.catch(() => undefined);
      await blocked('UPDATE alert_rules SET retired_at = now\\(\\) WHERE id');
    });
    await merging;
    await retiring;
    expect((await rulesOf(t.survivor)).map((rule) => rule.id)).toEqual([kept]);
  }, 60_000);

  /** Holds the merge after the devices moved, before (`analytics_dashboards`) or after (`access_reviews`) the rules did. */
  async function held(t: Pair, where: 'analytics_dashboards' | 'access_reviews', during: () => Promise<void>) {
    const [row] = await rows<{ id: string }>(sql`INSERT INTO ${sql.identifier(where)} (org_id, name) VALUES (${t.loser}, 'Holds the merge') RETURNING id`);
    let merging!: ReturnType<Pair['merge']>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM ${sql.identifier(where)} WHERE id = ${row!.id} FOR UPDATE`);
      merging = t.merge();
      merging.catch(() => undefined);
      await blocked(`UPDATE "${where}"`);
      await during();
    });
    return merging;
  }
  const alertsOf = (deviceId: string) => rows(sql`SELECT rule_id, org_id, status FROM alerts WHERE device_id = ${deviceId}`);

  it.each([
    ['analytics_dashboards', true], ['access_reviews', true], ['analytics_dashboards', false], ['access_reviews', false],
  ] as const)('an alert raised while its device moves is not lost (held at %s, both have the rule: %s)', async (where, bothHaveIt) => {
    const t = await seedPair();
    const gone = await system(() => ensurePatchJobFailureRule(t.loser));
    const kept = bothHaveIt ? await system(() => ensurePatchJobFailureRule(t.survivor)) : gone;
    const [device, app, other] = [await t.device(t.loser), await t.device(t.loser), await t.device(t.loser)];
    let raised!: Promise<(string | null)[]>;
    await held(t, where, async () => {
      raised = Promise.all([
        emitPatchJobFailureAlert({ orgId: t.loser, deviceId: device, patchJobId: randomUUID(), failedCount: 1, errorMessage: null }),
        system(() => createAlert({ ruleId: gone, orgId: t.loser, deviceId: app, severity: 'high', title: 'T', message: 'M', subjectKey: 'winget:Some.App' })),
        // A producer without a rule.
        system(() => createSourcedAlert({ deviceId: other, orgId: t.loser, severity: 'high', title: 'T', message: 'M', context: { source: 'warranty' }, publisher: 'test' })),
      ]);
      raised.catch(() => undefined);
      await blocked('INSERT INTO "?alerts');
    });
    expect((await raised).every(Boolean)).toBe(true);
    const own = { org_id: t.survivor, status: 'active' };
    expect(await alertsOf(device)).toEqual([{ rule_id: kept, ...own }]);
    expect(await alertsOf(app)).toEqual([{ rule_id: kept, ...own }]);
    expect(await alertsOf(other)).toEqual([{ rule_id: null, ...own }]);

    // The survivor's next one meets it, and so does an old event that still names the merged-away organization.
    for (const orgId of [t.survivor, t.loser]) {
      await emitPatchJobFailureAlert({ orgId, deviceId: device, patchJobId: randomUUID(), failedCount: 1, errorMessage: null });
    }
    expect(await alertsOf(device)).toEqual([{ rule_id: kept, ...own }]);
  }, 60_000);

  it('a rule that was combined just before the alert is written is found', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const device = await t.device(t.loser);
    await t.merge();
    expect(await system(() => createAlert({ ruleId: gone, orgId: t.loser, deviceId: device, severity: 'high', title: 'T', message: 'M' }))).toBeTruthy();
    expect(await alertsOf(device)).toEqual([{ rule_id: kept, org_id: t.survivor, status: 'active' }]);
    // A rule that never was combined is still simply gone.
    expect(await system(() => createAlert({ ruleId: randomUUID(), orgId: t.survivor, deviceId: device, severity: 'high', title: 'T', message: 'M' }))).toBeNull();
  }, 60_000);

  it('an automation saved and a watch written with the old rule at the last moment are found by the sweep', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    await t.merge();
    const trigger = { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } };
    const saved = await getTestDb().insert(automations).values([
      { orgId: t.survivor, name: 'A', trigger, actions: [], createdBy: t.userId },
      { orgId: null, partnerId: t.partnerId, name: 'B', trigger, actions: [], createdBy: t.userId },
    ]).returning({ id: automations.id });
    const watchId = randomUUID();
    const device = await t.device(t.survivor);
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`INSERT INTO ai_agent_fix_watches (id, org_id, partner_id, agent_id, run_id, device_id, rule_id)
        VALUES (${watchId}, ${t.survivor}, ${t.partnerId}, ${randomUUID()}, ${randomUUID()}, ${device}, ${gone})`);
    });

    expect((await sweepOffboardingTenants(new Date())).failures).toBe(0);
    for (const { id } of saved) {
      expect(await rows(sql`SELECT trigger->'filter' AS filter FROM automations WHERE id = ${id}`)).toEqual([{ filter: { ruleId: kept } }]);
    }
    expect(await rows(sql`SELECT rule_id FROM ai_agent_fix_watches WHERE id = ${watchId}`)).toEqual([{ rule_id: kept }]);
  }, 60_000);

  it('the step after the commit restarts the counters of a flow conversion, and leaves other partners alone', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const stranger = await seedPair();
    const values = { name: 'A', trigger: { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } }, actions: [], createdBy: t.userId };
    const [own] = await getTestDb().insert(automations).values({ ...values, partnerId: t.partnerId, orgId: null }).returning({ id: automations.id });
    const [foreign] = await getTestDb().insert(automations).values({ ...values, partnerId: stranger.partnerId, orgId: null }).returning({ id: automations.id });
    const [flow] = await rows<{ id: string }>(sql`INSERT INTO flows (partner_id, slug, name, definition, effective_tier) VALUES (${t.partnerId}, 'converted', 'F', '{}', 1) RETURNING id`);
    const [conversion] = await rows<{ id: string }>(sql`
      INSERT INTO flow_automation_conversions (partner_id, automation_id, flow_id, fidelity, source_digest, source_snapshot, document_digest, shadow_runs, shadow_divergences)
      VALUES (${t.partnerId}, ${own!.id}, ${flow!.id}, 'exact', ${'a'.repeat(64)}, '{}', ${'b'.repeat(64)}, 5, 2) RETURNING id`);

    await t.merge();
    const ruleOf = (id: string) => rows(sql`SELECT trigger->'filter'->>'ruleId' AS rule FROM automations WHERE id = ${id}`);
    expect(await ruleOf(own!.id)).toEqual([{ rule: kept }]);
    expect(await ruleOf(foreign!.id)).toEqual([{ rule: gone }]);
    expect(await rows(sql`SELECT shadow_runs, shadow_divergences FROM flow_automation_conversions WHERE id = ${conversion!.id}`)).toEqual([{ shadow_runs: 0, shadow_divergences: 0 }]);
  }, 60_000);

  it('the sweep looks a day back, not further', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    await t.merge();
    const [late] = await getTestDb().insert(automations).values({
      orgId: t.survivor, name: 'A', trigger: { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } }, actions: [], createdBy: t.userId,
    }).returning({ id: automations.id });
    const rule = () => rows(sql`SELECT trigger->'filter'->>'ruleId' AS rule FROM automations WHERE id = ${late!.id}`);
    const mergedHoursAgo = (hours: number) => getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`); // The record is append-only.
      await tx.execute(sql`UPDATE org_merge_events SET created_at = now() - make_interval(hours => ${hours}::int)`);
    });
    await mergedHoursAgo(25);
    await sweepOffboardingTenants(new Date());
    expect(await rule()).toEqual([{ rule: gone }]);
    await mergedHoursAgo(23);
    await sweepOffboardingTenants(new Date());
    expect(await rule()).toEqual([{ rule: kept }]);
  }, 60_000);

  it('a step after the commit that fails does not fail the merge, names what is left, and the sweep finishes it', async () => {
    const t = await seedPair();
    const [gone, kept] = await both(t, ensurePatchJobFailureRule);
    const [automation] = await getTestDb().insert(automations).values({
      partnerId: t.partnerId, orgId: null, name: 'Ticket on failure', trigger: { type: 'event', event: 'alert.triggered', filter: { ruleId: gone } }, actions: [], createdBy: t.userId,
    }).returning({ id: automations.id });
    const filter = () => rows(sql`SELECT trigger->'filter' AS filter FROM automations WHERE id = ${automation!.id}`);
    await getTestDb().execute(sql.raw(`
      CREATE FUNCTION test_refuse_automation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
      CREATE TRIGGER test_refuse_automation BEFORE UPDATE ON automations FOR EACH ROW EXECUTE FUNCTION test_refuse_automation()`));
    let warnings: string[];
    try {
      ({ warnings } = await t.merge());
    } finally {
      await getTestDb().execute(sql.raw('DROP TRIGGER test_refuse_automation ON automations; DROP FUNCTION test_refuse_automation()'));
    }
    expect(warnings.filter((w) => w.startsWith('settings: '))).toEqual([expect.stringContaining('automation "Ticket on failure"')]);
    expect(await filter()).toEqual([{ filter: { ruleId: gone } }]);
    await sweepOffboardingTenants(new Date());
    expect(await filter()).toEqual([{ filter: { ruleId: kept } }]);
  }, 60_000);
});
