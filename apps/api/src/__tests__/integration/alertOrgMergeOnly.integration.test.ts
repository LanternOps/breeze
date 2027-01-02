/**
 * Which organization an alert belongs to when its device changes organization
 * while the alert is being written.
 *
 * An alert is about the organization its producer read. A device that moves to
 * another customer does not take it along: the text and the ids are the first
 * customer's. Only an organization MERGE does, because the first organization
 * is then part of the second. Every writer of device alerts is held at its
 * insert by a real move and by a real merge.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { alertRules, alerts, alertTemplates, devices, monitorDefinitions, monitorDeviceState, monitorEpisodes, networkChangeEvents } from '../../db/schema';
import { recordActVerifyFailureAlert } from '../../services/aiAgents/actVerify';
import { createAutomationStyleAlert } from '../../services/alertCreation';
import { createAlert } from '../../services/alertService';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { fireEscalationLatch } from '../../services/monitors/escalationLatch';
import { createNetworkChangeAlert } from '../../services/networkBaseline';
import { executeOrgMerge } from '../../services/orgMerge';
import { emitPatchJobFailureAlert, ensurePatchJobFailureRule } from '../../services/patchAlerts';
import { drainSubjectAlertOutbox } from '../../services/subjectAlertOutbox';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
beforeAll(() => { process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
afterAll(() => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
});

const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const rows = async <T>(query: SQL) => [...(await getTestDb().execute(query)) as unknown as T[]];
const orgContext = (orgId: string): DbAccessContext => ({ scope: 'organization', orgId, accessibleOrgIds: [orgId] });
const base = { severity: 'high' as const, title: 'T', message: 'M' };
const INSERT = 'insert into "?alerts';
async function blocked(query: string) {
  for (let i = 0; i < 400; i++) {
    if ((await rows(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ~* ${query}`)).length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`nothing waits on: ${query}`);
}
/** Runs `fn` with no database context of the caller. */
const detached = <T>(fn: () => Promise<T>) => {
  const result = runOutsideDbContext(() => new Promise<T>((resolve, reject) => { setImmediate(() => { fn().then(resolve, reject); }); }));
  result.catch(() => undefined);
  return result;
};

async function world(size = 2) {
  const partner = await createPartner();
  const user = await createUser({ partnerId: partner.id, orgId: null, email: `follow-${randomUUID().slice(0, 8)}@example.test` });
  const orgs: Array<{ id: string; site: string }> = [];
  for (let i = 0; i < size; i++) {
    const org = await createOrganization({ partnerId: partner.id });
    orgs.push({ id: org.id, site: (await createSite({ orgId: org.id })).id });
  }
  const [a, b] = [orgs[0]!, orgs[1]!];
  const device = async (org = a) => (await getTestDb().insert(devices).values({
    orgId: org.id, siteId: org.site, agentId: randomUUID(), hostname: `h-${randomUUID().slice(0, 6)}`, osType: 'windows',
    osVersion: '11', architecture: 'amd64', agentVersion: '0.0.0-test', status: 'online', lastSeenAt: new Date(),
  }).returning({ id: devices.id }))[0]!.id;
  const move = (deviceId: string) => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId, sourceOrgId: a.id, targetOrgId: b.id, targetSiteId: b.site, targetOrgName: 'Target',
    deviceLinkGroupId: null, acceptCurrencyMismatch: false, actor: { userId: user.id, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  } as never));
  const merge = (loser = a, survivor = b) =>
    executeOrgMerge({ loserOrgId: loser.id, survivorOrgId: survivor.id, partnerId: partner.id, performedBy: user.id });
  /** `during` runs while the device move is done but not committed. */
  const whileMoving = (deviceId: string, during: () => Promise<void>) =>
    system(async () => { await move(deviceId); await runOutsideDbContext(during); });
  /** `during` runs while the merge has moved the devices and not committed. */
  const whileMerging = async (during: () => Promise<void>) => {
    const [row] = await rows<{ id: string }>(sql`INSERT INTO analytics_dashboards (org_id, name) VALUES (${a.id}, 'Holds the merge') RETURNING id`);
    let merging!: ReturnType<typeof merge>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM analytics_dashboards WHERE id = ${row!.id} FOR UPDATE`);
      merging = merge();
      merging.catch(() => undefined);
      await blocked('UPDATE "analytics_dashboards"');
      await during();
    });
    await merging;
  };
  return { partnerId: partner.id, userId: user.id, orgs, a, b, device, move, merge, whileMoving, whileMerging };
}
type World = Awaited<ReturnType<typeof world>>;
const alertsOf = (deviceId: string) => rows<{ org_id: string; rule_id: string | null; status: string; title: string }>(
  sql`SELECT org_id, rule_id, status, title FROM alerts WHERE device_id = ${deviceId} ORDER BY created_at, id`);
const visibleTo = (orgId: string, deviceId: string) => withDbAccessContext(orgContext(orgId), () =>
  db.select({ id: alerts.id }).from(alerts).where(eq(alerts.deviceId, deviceId)));

async function latched(w: World, deviceId: string) {
  const [monitor] = await getTestDb().insert(monitorDefinitions).values({
    orgId: w.a.id, name: 'Clock', kind: 'time_sync', severity: 'medium', condition: {},
  }).returning();
  const [episode] = await getTestDb().insert(monitorEpisodes).values({ monitorId: monitor!.id, deviceId, orgId: w.a.id }).returning({ id: monitorEpisodes.id });
  return { monitor: monitor!, episodeId: episode!.id };
}

/** Each writer, prepared for one device of organization A; returns what raises the alert. */
const WRITERS: Record<string, (w: World, deviceId: string) => Promise<() => Promise<unknown>>> = {
  'a rule alert': async (w, deviceId) => () =>
    emitPatchJobFailureAlert({ orgId: w.a.id, deviceId, patchJobId: randomUUID(), failedCount: 1, errorMessage: null }),
  'a rule alert of one subject': async (w, deviceId) => {
    const ruleId = await system(() => ensurePatchJobFailureRule(w.a.id));
    return () => system(() => createAlert({ ruleId, orgId: w.a.id, deviceId, ...base, subjectKey: 'winget:Some.App' }));
  },
  'an AI verification': async (w, deviceId) => {
    const run = { id: randomUUID(), orgId: w.a.id, deviceId, agentId: randomUUID() };
    return () => recordActVerifyFailureAlert({
      run, op: { key: 'manage_services:restart' }, target: { kind: 'service', serviceName: 'Spooler' } as never, detail: 'service still stopped',
    });
  },
  'a network baseline change': async (w) => {
    const [baseline] = await rows<{ id: string }>(sql`INSERT INTO network_baselines (org_id, site_id, subnet) VALUES (${w.a.id}, ${w.a.site}, '10.9.0.0/24') RETURNING id`);
    const [event] = await getTestDb().insert(networkChangeEvents).values({
      orgId: w.a.id, siteId: w.a.site, baselineId: baseline!.id, eventType: 'new_device', ipAddress: '10.9.0.77', macAddress: 'aa:bb:cc:dd:ee:ff', hostname: 'nas-of-a',
    }).returning();
    return () => system(() => createNetworkChangeAlert('new_device', event!, { alertSettings: {} }));
  },
  'an automation alert': async (w, deviceId) => () => system(() => createAutomationStyleAlert({
    orgId: w.a.id, deviceId, ...base, provenance: { kind: 'automation', automationId: randomUUID(), runId: randomUUID() },
  })),
  'a monitor escalation': async (w, deviceId) => {
    const { monitor, episodeId } = await latched(w, deviceId);
    return () => system(() => fireEscalationLatch({ monitor, deviceId, orgId: w.a.id, episodeId, episodesInWindow: 3 }));
  },
};
const names = Object.keys(WRITERS);

describe('an ordinary device move', () => {
  it.each(names)('%s stays with the organization it is about', async (name) => {
    const w = await world();
    const ruleA = await system(() => ensurePatchJobFailureRule(w.a.id));
    await system(() => ensurePatchJobFailureRule(w.b.id));
    const deviceId = await w.device();
    const write = await WRITERS[name]!(w, deviceId);
    let writing!: Promise<unknown>;
    await w.whileMoving(deviceId, async () => {
      writing = detached(write);
      await blocked(INSERT);
    });
    await writing;
    const found = await alertsOf(deviceId);
    expect(found).toMatchObject([{ org_id: w.a.id, status: 'active' }]);
    if (name.startsWith('a rule alert')) expect(found[0]!.rule_id).toBe(ruleA);
    expect(await visibleTo(w.b.id, deviceId)).toEqual([]);
    expect(await visibleTo(w.a.id, deviceId)).toHaveLength(1);
  }, 60_000);

  it('an AI verification that is recorded again after the move is still one alert', async () => {
    const w = await world();
    const deviceId = await w.device();
    const write = await WRITERS['an AI verification']!(w, deviceId);
    await system(() => w.move(deviceId));
    await write();
    await write();
    expect(await alertsOf(deviceId)).toMatchObject([{ org_id: w.a.id, status: 'active' }]);
  }, 60_000);

  it('a caller in the context of the first organization writes there, during and after the move', async () => {
    const w = await world();
    const ruleId = await system(() => ensurePatchJobFailureRule(w.a.id));
    const deviceId = await w.device();
    const write = (subjectKey: string) => withDbAccessContext(orgContext(w.a.id), () => createAlert({ ruleId, orgId: w.a.id, deviceId, ...base, subjectKey }));
    let writing!: Promise<unknown>;
    await w.whileMoving(deviceId, async () => {
      writing = detached(() => write('during'));
      await blocked(INSERT);
    });
    expect(await writing).toBeTruthy();
    expect(await write('after')).toBeTruthy();
    expect(await alertsOf(deviceId)).toMatchObject([{ org_id: w.a.id, rule_id: ruleId }, { org_id: w.a.id, rule_id: ruleId }]);
  }, 60_000);

  it('a staged subject escalation is left to the next drain, which finds the device where it is', async () => {
    const w = await world();
    const deviceId = await w.device();
    const { monitor, episodeId } = await latched(w, deviceId);
    await getTestDb().insert(monitorDeviceState).values({
      monitorId: monitor.id, deviceId, orgId: w.a.id, currentEpisodeId: episodeId, episodesInWindow: 3, escalatedAt: new Date(), responsesPaused: true, lastState: 'breach',
    });
    await w.whileMoving(deviceId, async () => { await detached(() => drainSubjectAlertOutbox(deviceId)); });
    expect(await alertsOf(deviceId)).toEqual([]);
  }, 60_000);
});

describe('an organization merge', () => {
  it.each(names)('%s follows it', async (name) => {
    const w = await world();
    await system(() => ensurePatchJobFailureRule(w.a.id));
    const kept = await system(() => ensurePatchJobFailureRule(w.b.id));
    const deviceId = await w.device();
    const write = await WRITERS[name]!(w, deviceId);
    let writing!: Promise<unknown>;
    await w.whileMerging(async () => {
      writing = detached(write);
      await blocked(INSERT);
    });
    await writing;
    const found = await alertsOf(deviceId);
    expect(found).toMatchObject([{ org_id: w.b.id, status: 'active' }]);
    if (name.startsWith('a rule alert')) expect(found[0]!.rule_id).toBe(kept);
    expect(await visibleTo(w.b.id, deviceId)).toHaveLength(1);
  }, 60_000);

  it('a staged subject escalation is left to the next drain, which writes it in the survivor', async () => {
    // Its state row changes organization with the device, in one statement, and the drain skips a locked one.
    const w = await world();
    const deviceId = await w.device();
    const { monitor, episodeId } = await latched(w, deviceId);
    await getTestDb().insert(monitorDeviceState).values({
      monitorId: monitor.id, deviceId, orgId: w.a.id, currentEpisodeId: episodeId, episodesInWindow: 3, escalatedAt: new Date(), responsesPaused: true, lastState: 'breach',
    });
    await w.whileMerging(async () => { await detached(() => drainSubjectAlertOutbox(deviceId)); });
    expect(await alertsOf(deviceId)).toEqual([]);
    await drainSubjectAlertOutbox(deviceId);
    expect(await alertsOf(deviceId)).toMatchObject([{ org_id: w.b.id, status: 'active' }]);
  }, 60_000);

  it.each([[2, 'one merge'], [3, 'two merges in a row'], [4, 'three merges in a row']] as const)('an alert that still names the first organization and its rule, after %s organizations became one (%s)', async (size, _merges) => {
    const w = await world(size);
    const rules: string[] = [];
    for (const org of w.orgs) rules.push(await system(() => ensurePatchJobFailureRule(org.id)));
    const [deviceId, other] = [await w.device(), await w.device()];
    for (let i = 0; i + 1 < size; i++) await w.merge(w.orgs[i]!, w.orgs[i + 1]!);
    const last = w.orgs[size - 1]!.id;

    expect(await system(() => createAlert({ ruleId: rules[0]!, orgId: w.a.id, deviceId, ...base }))).toBeTruthy();
    expect(await alertsOf(deviceId)).toMatchObject([{ org_id: last, rule_id: rules[size - 1] }]);
    await (await WRITERS['an automation alert']!(w, other))().catch(() => undefined);
    for (const alert of await alertsOf(other)) expect(alert.org_id).toBe(last);
  }, 120_000);

  it('an AI verification that is recorded again after the merge is still one alert', async () => {
    const w = await world();
    const deviceId = await w.device();
    const write = await WRITERS['an AI verification']!(w, deviceId);
    await w.merge();
    await write();
    await write();
    expect(await alertsOf(deviceId)).toMatchObject([{ org_id: w.b.id, status: 'active' }]);
  }, 60_000);

  it('a device that moved on to a third customer after the merge does not take the alert there', async () => {
    const w = await world(3);
    const deviceId = await w.device();
    await w.merge();
    await getTestDb().update(devices).set({ orgId: w.orgs[2]!.id, siteId: w.orgs[2]!.site }).where(eq(devices.id, deviceId));
    await (await WRITERS['an AI verification']!(w, deviceId))();
    expect(await visibleTo(w.orgs[2]!.id, deviceId)).toEqual([]);
  }, 60_000);

  it("an operator's own rule of the same name is not exchanged for the survivor's", async () => {
    const w = await world();
    const [{ templateId }] = await getTestDb().select({ templateId: alertRules.templateId }).from(alertRules)
      .where(eq(alertRules.id, await system(() => ensurePatchJobFailureRule(w.a.id)))) as [{ templateId: string }];
    const deviceId = await w.device();
    await w.merge();
    // Made for the merged-away organization at the last moment, so the merge did not move it.
    const [own] = await getTestDb().insert(alertRules).values([w.a, w.b].map((org) => (
      { orgId: org.id, templateId, name: 'Mine', targetType: 'org', targetId: org.id, overrideSettings: org === w.b ? { source: 'patch-job-finalizer' } : {} }
    ))).returning({ id: alertRules.id });
    expect(await system(() => createAlert({ ruleId: own!.id, orgId: w.a.id, deviceId, ...base }))).toBeTruthy();
    expect(await alertsOf(deviceId)).toMatchObject([{ org_id: w.b.id, rule_id: own!.id }]);
  }, 60_000);

  it('an alert written under the kept rule takes the settings of that rule', async () => {
    const w = await world();
    const gone = await system(() => ensurePatchJobFailureRule(w.a.id));
    const kept = await system(() => ensurePatchJobFailureRule(w.b.id));
    await getTestDb().execute(sql`UPDATE alert_rules SET override_settings = override_settings || '{"cooldownMinutes": 77}' WHERE id = ${kept}`);
    const deviceId = await w.device();
    await w.merge();
    const lifecycle = { cooldownMinutes: 5, autoResolve: false, rearmMode: 'on_new_evidence', rearmDelayMinutes: null, sources: {} };
    await system(() => createAlert({ ruleId: gone, orgId: w.a.id, deviceId, ...base, resolvedLifecycle: lifecycle as never }));
    expect(await rows(sql`SELECT rule_id, context->'_subjectDispatch'->'cooldownMinutes' AS cooldown, context->'lifecycle'->'cooldownMinutes' AS own FROM alerts WHERE device_id = ${deviceId}`))
      .toMatchObject([{ rule_id: kept, own: 77 }]);
  }, 60_000);
});

describe('no move and no merge', () => {
  // The insert looks at the rule only where every rule is visible. A caller in the
  // scope of an organization cannot see a partner-wide rule, and still raises its alert.
  const SCOPES: Record<string, (orgId: string, partnerId: string) => DbAccessContext | null> = {
    system: () => null,
    organization: (orgId, partnerId) => ({ scope: 'organization', orgId, accessibleOrgIds: [orgId], currentPartnerId: partnerId }),
    partner: (orgId, partnerId) => ({ scope: 'partner', orgId: null, accessibleOrgIds: [orgId], accessiblePartnerIds: [partnerId], currentPartnerId: partnerId }),
    'partner without partner-wide access': (orgId, partnerId) => ({ scope: 'partner', orgId: null, accessibleOrgIds: [orgId], accessiblePartnerIds: [], currentPartnerId: partnerId }),
  };

  it.each(Object.keys(SCOPES))('in %s scope an alert is written once, under a rule of the organization and under a partner-wide rule', async (scope) => {
    const w = await world();
    const own = await system(() => ensurePatchJobFailureRule(w.a.id));
    const [template] = await getTestDb().insert(alertTemplates).values({
      orgId: null, partnerId: w.partnerId, name: 'Partner-wide', conditions: {}, severity: 'high', titleTemplate: 'T', messageTemplate: 'M',
    }).returning({ id: alertTemplates.id });
    const [wide] = await getTestDb().insert(alertRules).values({
      orgId: null, partnerId: w.partnerId, templateId: template!.id, name: 'Partner-wide', targetType: 'all', targetId: w.partnerId,
    }).returning({ id: alertRules.id });
    const context = SCOPES[scope]!(w.a.id, w.partnerId);

    for (const ruleId of [own, wide!.id]) for (const subjectKey of [undefined, 'winget:Some.App']) for (const nested of [false, true]) {
      const deviceId = await w.device();
      const raise = () => createAlert({ ruleId, orgId: w.a.id, deviceId, ...base, ...(subjectKey ? { subjectKey } : {}) });
      const run = () => (nested ? withDbTransaction(raise) : raise());
      const id = await runOutsideDbContext(() => (context ? withDbAccessContext(context, run) : system(run)));
      expect(id, `${ruleId === own ? 'own' : 'partner-wide'} rule, subject ${subjectKey ?? 'none'}, nested ${nested}`).toBeTruthy();
      expect(await alertsOf(deviceId)).toMatchObject([{ org_id: w.a.id, rule_id: ruleId, status: 'active' }]);
    }
  }, 60_000);
});
