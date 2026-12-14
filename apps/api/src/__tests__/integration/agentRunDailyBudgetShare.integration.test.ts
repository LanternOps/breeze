/**
 * #12950 — one busy run shape cannot use up an agent's whole daily budget.
 *
 * Admission (`createAndEnqueueAgentRun`, step 7a) refuses an alert verdict, an
 * alert-started full triage run or a Wisp assessment once THAT shape has spent
 * `AI_AGENT_DAILY_BUDGET_SHARE_PERCENT` of the agent's effective
 * `maxBudgetCentsPerDay` in this org since UTC midnight. Every other shape is
 * held only by the total, which still refuses everything at 100%.
 *
 * Real Postgres, because the rule is a property of real rows: the share sums
 * `cost_cents` over runs of one (agent, org, profile[, trigger_kind]), and the
 * spend is seeded here as runs that admission itself wrote, with costs set the
 * way the run loop settles them.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';

vi.mock('../../services/eventBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/eventBus')>();
  return { ...actual, publishEvent: vi.fn(async () => 'test-event-id') };
});

import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents, devices, wispGrantRevisions, wispGrants } from '../../db/schema';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import {
  createAndEnqueueAgentRun,
  registerAgentRunEnqueuer,
  type CreateAgentRunInput,
  type CreateAgentRunResult,
} from '../../services/aiAgents/runService';
import { loadAgentSpendToday, startOfUtcDay } from '../../services/aiAgents/dailyBudgetShare';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { usePlatformAiKeyPlaceholder } from './helpers/platformAiKey';

usePlatformAiKeyPlaceholder();

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

/** Wide per-profile caps, so only the spend rules can refuse a probe. */
const WIDE_LIMITS = {
  maxConcurrentRuns: 10, maxRunsPerHour: 500,
  maxConcurrentVerdictRuns: 20, maxVerdictRunsPerHour: 2000,
  maxConcurrentSweepRuns: 10, maxSweepRunsPerHour: 200,
};

function agentFields(limits: Record<string, number>) {
  return {
    enabled: true,
    mode: 'shadow' as const,
    model: null,
    toolAllowlist: ['query_devices'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: { ...WIDE_LIMITS, ...limits },
    triggers: { alertSeverities: ['critical', 'high'], respectMaintenanceWindows: false },
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 0,
  };
}

async function seedTenant(opts: { partnerDailyCents: number; orgDailyCents?: number }) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const grantor = await createUser({ partnerId: partner.id, email: `share-${randomUUID()}@budgetshare.test` });
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, [
    { resource: 'ai_sessions', action: 'use' },
    { resource: 'ai_agents', action: 'write' },
    { resource: 'devices', action: 'read' },
  ]);
  await assignUserToPartner(grantor.id, partner.id, role.id, 'all');

  const unique = randomUUID().slice(0, 8);
  const [device] = await sys(() => db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `share-${unique}`, hostname: `share-${unique}`,
    osType: 'linux', osVersion: '22.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }));

  await sys(() => db.insert(aiAgents).values({
    partnerId: partner.id, orgId: null, kind: 'triage', name: 'Partner Triage',
    ...agentFields({ maxBudgetCentsPerDay: opts.partnerDailyCents }), createdBy: grantor.id,
  } as never));
  const orgDailyCents = opts.orgDailyCents;
  if (orgDailyCents !== undefined) {
    await sys(() => db.insert(aiAgents).values({
      partnerId: null, orgId: org.id, kind: 'triage', name: 'Org Triage',
      ...agentFields({ maxBudgetCentsPerDay: orgDailyCents }), createdBy: grantor.id,
    } as never));
  }

  const grant = await sys(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: grantor.id, status: 'active',
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    const snapshot: WispCeilingSnapshot = {
      version: 1,
      permissionKeys: ['ai_sessions:use', 'ai_agents:write', 'devices:read'],
      orgIds: [org.id], siteIds: null, toolAllowlist: null, deniedTools: [],
    };
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    return { grantId: g!.id, grantRevisionId: r!.id };
  });

  return { partner, org, deviceId: device!.id, grant };
}
type Tenant = Awaited<ReturnType<typeof seedTenant>>;

/** A second org (with a device) under the same partner, so the partner-wide agent serves both. */
async function addOrg(t: Tenant): Promise<Tenant> {
  const org = await createOrganization({ partnerId: t.partner.id });
  const site = await createSite({ orgId: org.id });
  const unique = randomUUID().slice(0, 8);
  const [device] = await sys(() => db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `share-${unique}`, hostname: `share-${unique}`,
    osType: 'linux', osVersion: '22.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }));
  return { ...t, org, deviceId: device!.id };
}

async function partnerAgentId(t: Tenant): Promise<string> {
  const [agent] = await sys(() => db.select({ id: aiAgents.id }).from(aiAgents)
    .where(eq(aiAgents.partnerId, t.partner.id)));
  return agent!.id;
}

type Shape = 'verdict' | 'alertTriage' | 'assessment' | 'sweep' | 'manual' | 'operatorAlert';

function input(t: Tenant, shape: Shape): CreateAgentRunInput {
  const base = { orgId: t.org.id, kind: 'triage' as const, dedupeKey: `${shape}:${randomUUID()}` };
  switch (shape) {
    case 'verdict':
      return { ...base, triggerKind: 'alert', profile: 'verdict', deviceId: t.deviceId };
    case 'alertTriage':
      // automationRuntime's ai_triage action: the default `full` profile.
      return { ...base, triggerKind: 'alert', deviceId: t.deviceId };
    case 'operatorAlert':
      // Stands in for an AI Operator task run whose task came from an alert:
      // taskCoordinator.ts admits those with the same full/alert pair.
      return { ...base, triggerKind: 'alert', deviceId: t.deviceId, triggerRef: { operatorTask: true } };
    case 'assessment':
      return { ...base, triggerKind: 'schedule', profile: 'assessment', deviceId: null, grant: t.grant };
    case 'sweep':
      return { ...base, triggerKind: 'schedule', profile: 'sweep', deviceId: null };
    case 'manual':
      return { ...base, triggerKind: 'manual', deviceId: t.deviceId };
  }
}

const admit = (t: Tenant, shape: Shape): Promise<CreateAgentRunResult> => createAndEnqueueAgentRun(input(t, shape));

function expectAdmitted(result: CreateAgentRunResult, shape: string) {
  if (!result.created) throw new Error(`expected ${shape} to be admitted, got skip "${result.skipped}"`);
  return result.run;
}

/** A run admission wrote, settled with `costCents` the way the run loop records spend. */
async function spend(t: Tenant, shape: Shape, costCents: number): Promise<void> {
  const run = expectAdmitted(await admit(t, shape), shape);
  await sys(() => db.update(aiAgentRuns)
    .set({ status: 'completed', costCents, finishedAt: new Date() })
    .where(eq(aiAgentRuns.id, run.id)));
}

beforeEach(() => {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  registerAgentRunEnqueuer(async (runId) => ({ enqueued: true, jobId: `agent-run:${runId}` }));
});
afterEach(() => {
  registerAgentRunEnqueuer(null);
  vi.unstubAllEnvs();
});

describe('daily budget share per run shape (#12950, real Postgres)', () => {
  it('a verdict burst at its share refuses the next verdict; sweep, assessment and full triage still run', async () => {
    // Cap 100 -> each capped shape may spend 40.
    const t = await seedTenant({ partnerDailyCents: 100 });
    await spend(t, 'verdict', 25);
    await spend(t, 'verdict', 14);
    // 39 < 40: still under the share.
    await spend(t, 'verdict', 1);
    // 40 >= 40: the verdict share is used up.
    expect(await admit(t, 'verdict')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });

    expectAdmitted(await admit(t, 'sweep'), 'sweep');
    expectAdmitted(await admit(t, 'assessment'), 'assessment');
    expectAdmitted(await admit(t, 'alertTriage'), 'alertTriage');
    expectAdmitted(await admit(t, 'manual'), 'manual');
  });

  it('full triage started by an alert has its own share; manual full runs are never refused by it', async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    await spend(t, 'alertTriage', 30);
    // An Operator task run that came from an alert counts in the same share.
    await spend(t, 'operatorAlert', 10);
    expect(await admit(t, 'alertTriage')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });
    // Same profile (`full`), other trigger kind: only the total applies.
    await spend(t, 'manual', 45);
    expectAdmitted(await admit(t, 'manual'), 'manual');
    expectAdmitted(await admit(t, 'verdict'), 'verdict');
  });

  it('a Wisp assessment is refused at its share', async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    await spend(t, 'assessment', 40);
    expect(await admit(t, 'assessment')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });
    expectAdmitted(await admit(t, 'verdict'), 'verdict');
  });

  it('two capped shapes at their share still leave room for everything else', async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    await spend(t, 'verdict', 40);
    await spend(t, 'alertTriage', 40);
    expect(await admit(t, 'verdict')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });
    expect(await admit(t, 'alertTriage')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });
    expectAdmitted(await admit(t, 'sweep'), 'sweep');
  });

  it('at 100% of the total every shape is refused with the existing code', async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    // Verdicts and alert triage are ALSO at their share: the total is checked
    // first, so they get the total's code, not the share's.
    await spend(t, 'verdict', 40);
    await spend(t, 'alertTriage', 40);
    await spend(t, 'manual', 20);
    for (const shape of ['verdict', 'alertTriage', 'assessment', 'sweep', 'manual'] as const) {
      expect(await admit(t, shape)).toEqual({ created: false, skipped: 'agent_daily_budget_exceeded' });
    }
  });

  it('an uncapped shape is never refused by the share, only by the total', async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    await spend(t, 'sweep', 90);
    expectAdmitted(await admit(t, 'sweep'), 'sweep');
    expectAdmitted(await admit(t, 'manual'), 'manual');
  });

  it('the share follows the EFFECTIVE daily cap, not the shipped default', async () => {
    // Partner 1000, org override 50 -> effective 50 (limits merge with min),
    // so the share is 20 cents. Against the shipped 1000 it would be 400.
    const t = await seedTenant({ partnerDailyCents: 1000, orgDailyCents: 50 });
    await spend(t, 'verdict', 19);
    expectAdmitted(await admit(t, 'verdict'), 'verdict');
    await spend(t, 'verdict', 1);
    expect(await admit(t, 'verdict')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });
  });

  it("yesterday's spend and another org's spend do not count", async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    const other = await seedTenant({ partnerDailyCents: 100 });
    await spend(other, 'verdict', 90);
    const run = expectAdmitted(await admit(t, 'verdict'), 'verdict');
    const yesterday = new Date();
    yesterday.setUTCHours(0, 0, 0, 0);
    yesterday.setUTCMinutes(-30);
    await sys(() => db.update(aiAgentRuns)
      .set({ status: 'completed', costCents: 90, queuedAt: yesterday })
      .where(eq(aiAgentRuns.id, run.id)));
    expectAdmitted(await admit(t, 'verdict'), 'verdict');
  });

  it('one partner-wide agent: a verdict burst in one org does not refuse verdicts in another org', async () => {
    const t = await seedTenant({ partnerDailyCents: 100 });
    const second = await addOrg(t);
    await spend(t, 'verdict', 40);
    expect(await admit(t, 'verdict')).toEqual({ created: false, skipped: 'agent_profile_daily_budget_exceeded' });
    expectAdmitted(await admit(second, 'verdict'), 'verdict in the second org');

    // The report keeps the two orgs apart under the one agent.
    await spend(second, 'alertTriage', 9);
    const agentId = await partnerAgentId(t);
    const byAgent = await sys(() => loadAgentSpendToday(
      () => inArray(aiAgentRuns.orgId, [t.org.id, second.org.id]), [agentId],
    ));
    const entries = byAgent.get(agentId) ?? [];
    expect(entries).toHaveLength(2);
    expect(entries.find((e) => e.orgId === t.org.id)?.byShare)
      .toEqual({ verdict: 40, alert_triage: 0, assessment: 0, other: 0 });
    expect(entries.find((e) => e.orgId === second.org.id)?.byShare)
      .toEqual({ verdict: 0, alert_triage: 9, assessment: 0, other: 0 });
  });

  it("loadAgentSpendToday reports today's spend per share for each org", async () => {
    const t = await seedTenant({ partnerDailyCents: 1000 });
    await spend(t, 'verdict', 12);
    await spend(t, 'verdict', 3);
    await spend(t, 'alertTriage', 20);
    await spend(t, 'operatorAlert', 5);
    await spend(t, 'assessment', 7);
    await spend(t, 'sweep', 4);
    await spend(t, 'manual', 6);
    // Yesterday's spend is not today's.
    const old = expectAdmitted(await admit(t, 'verdict'), 'verdict');
    const yesterday = startOfUtcDay();
    yesterday.setUTCMinutes(-30);
    await sys(() => db.update(aiAgentRuns)
      .set({ status: 'completed', costCents: 300, queuedAt: yesterday })
      .where(eq(aiAgentRuns.id, old.id)));
    const agent = { id: await partnerAgentId(t) };

    const byAgent = await sys(() => loadAgentSpendToday(() => eq(aiAgentRuns.orgId, t.org.id), [agent.id]));
    expect(byAgent.get(agent.id)).toEqual([{
      orgId: t.org.id,
      orgName: expect.any(String),
      totalCents: 57,
      byShare: { verdict: 15, alert_triage: 25, assessment: 7, other: 10 },
    }]);

    // The org condition is applied: an org the caller cannot see reports nothing.
    const hidden = await sys(() => loadAgentSpendToday(() => eq(aiAgentRuns.orgId, randomUUID()), [agent.id]));
    expect(hidden.get(agent.id)).toBeUndefined();
  });
});
