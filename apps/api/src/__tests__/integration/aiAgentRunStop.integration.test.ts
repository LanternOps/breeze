/**
 * #12951 — a person stops an AI agent run that is queued, running or parked
 * `awaiting_approval`; switching an agent off stops its queued and running runs.
 *
 * Real Postgres as `breeze_app`, because every property here is a property of
 * real rows under forced RLS: the compare-and-set on the run row is the stop
 * signal, the route's org and site predicates decide who can see the run, and
 * the daily budget and circuit read the rows the stop leaves behind.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/eventBus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/eventBus')>();
  return { ...actual, publishEvent: vi.fn(async () => 'test-event-id') };
});

import { withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentCircuitState, aiAgentRuns, aiAgents, auditLogs, devices, organizationUsers } from '../../db/schema';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { getCircuitState } from '../../services/aiAgents/agentCircuit';
import { loadAgentSpendToday } from '../../services/aiAgents/dailyBudgetShare';
import { executeAgentRun } from '../../services/aiAgents/runLoop';
import { reapStalledAgentRuns, transitionRunStatus } from '../../services/aiAgents/runService';
import { recordStoppedRunSpend, stopAgentRun, stopRunsOfSwitchedOffAgent } from '../../services/aiAgents/runStop';
import { publishEvent } from '../../services/eventBus';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import { insertAgentIntent } from './agentRunLineageFixtures';
import { createIntegrationTestClient, createOrganization, createSite, type TestEnvironment } from './db-utils';
import { usePlatformAiKeyPlaceholder } from './helpers/platformAiKey';
import { getTestDb } from './setup';

usePlatformAiKeyPlaceholder();

const runDb = it.runIf(!!process.env.DATABASE_URL);
type RunStatus = typeof aiAgentRuns.$inferSelect.status;

function makeApp() {
  const app = new Hono();
  app.route('/api/v1/ai/agents', aiAgentsRoutes);
  return app;
}

/** A session for `env`'s user, with or without MFA satisfied. */
async function sessionFor(app: Hono, env: TestEnvironment, opts: { mfa?: boolean; scope?: 'organization' | 'partner' } = {}) {
  const scope = opts.scope ?? 'organization';
  const token = await createAccessToken({
    sub: env.user.id,
    email: env.user.email,
    roleId: env.role.id,
    orgId: scope === 'organization' ? env.organization.id : null,
    partnerId: env.partner.id,
    scope,
    mfa: opts.mfa ?? true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  } as Omit<TokenPayload, 'type'>);
  const send = (method: string, path: string) => Promise.resolve(app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }));
  return {
    stop: (runId: string) => send('POST', `/api/v1/ai/agents/runs/${runId}/cancel`),
    disable: (agentId: string) => send('DELETE', `/api/v1/ai/agents/${agentId}`),
  };
}

async function seedAgent(env: TestEnvironment, kind: 'triage' | 'patch' = 'triage') {
  const [agent] = await getTestDb().insert(aiAgents).values({
    orgId: env.organization.id,
    partnerId: null,
    kind,
    name: `Stop ${kind}`,
    // A live agent: the column defaults are switched off (enabled false, mode off).
    enabled: true,
    mode: 'shadow',
    createdBy: env.user.id,
  }).returning();
  if (!agent) throw new Error('agent fixture insert failed');
  return agent;
}

async function seedDevice(orgId: string, siteId: string) {
  const [device] = await getTestDb().insert(devices).values({
    orgId,
    siteId,
    agentId: `run-stop-${randomUUID().slice(0, 8)}`,
    hostname: `run-stop-${randomUUID().slice(0, 6)}`,
    osType: 'linux',
    osVersion: '1',
    architecture: 'amd64',
    agentVersion: '1',
    status: 'online',
  }).returning();
  if (!device) throw new Error('device fixture insert failed');
  return device;
}

async function seedRun(agentId: string, orgId: string, status: RunStatus, extra: Partial<typeof aiAgentRuns.$inferInsert> = {}) {
  const [run] = await getTestDb().insert(aiAgentRuns).values({
    agentId,
    orgId,
    triggerKind: 'manual',
    dedupeKey: `run-stop:${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: { schemaVersion: 1 } as never,
    status,
    startedAt: status === 'queued' ? null : new Date(),
    ...extra,
  }).returning();
  if (!run) throw new Error('run fixture insert failed');
  return run;
}

async function readRun(runId: string) {
  const [row] = await getTestDb().select().from(aiAgentRuns).where(eq(aiAgentRuns.id, runId));
  return row!;
}

async function stopAudits(runId: string) {
  return getTestDb().select().from(auditLogs).where(and(
    eq(auditLogs.resourceId, runId),
    eq(auditLogs.action, 'ai_agent.run.stop'),
  ));
}

/** Route audits are written after the response; wait for one to land. */
async function waitForStopAudit(runId: string) {
  await vi.waitFor(async () => { expect(await stopAudits(runId)).toHaveLength(1); }, { timeout: 5_000, interval: 50 });
  return (await stopAudits(runId))[0]!;
}

async function restrictUserToSites(env: TestEnvironment, siteIds: string[] | null) {
  await getTestDb().update(organizationUsers).set({ siteIds }).where(and(
    eq(organizationUsers.userId, env.user.id),
    eq(organizationUsers.orgId, env.organization.id),
  ));
  await clearPermissionCache(env.user.id);
}

beforeEach(() => {
  vi.mocked(publishEvent).mockClear();
});

describe('POST /ai/agents/runs/:runId/cancel (real PostgreSQL as breeze_app)', () => {
  runDb.each(['queued', 'running', 'awaiting_approval'] as const)(
    'stops a %s run: cancelled with the reason, audited once, its waiters told',
    async (status) => {
      const app = makeApp();
      const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
      const agent = await seedAgent(env);
      const run = await seedRun(agent.id, env.organization.id, status);
      const person = await sessionFor(app, env);

      const res = await person.stop(run.id);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { runId: run.id, status: 'cancelled', previousStatus: status } });
      const row = await readRun(run.id);
      expect(row.status).toBe('cancelled');
      expect(row.errorCode).toBe('stopped_by_user');
      expect(row.finishedAt).not.toBeNull();

      const audit = await waitForStopAudit(run.id);
      expect(audit.actorId).toBe(env.user.id);
      expect(audit.orgId).toBe(env.organization.id);
      expect(audit.resourceType).toBe('ai_agent_run');
      expect(audit.details).toMatchObject({ reason: 'stopped_by_user', previousStatus: status, agentId: agent.id });

      expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(
        'ai.agent.run.failed',
        env.organization.id,
        expect.objectContaining({ runId: run.id, status: 'cancelled', errorCode: 'stopped_by_user' }),
        expect.anything(),
      );
    },
  );

  runDb('stopping twice is harmless: the second answers 409 run_not_live and writes no second audit', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'running');
    const person = await sessionFor(app, env);

    expect((await person.stop(run.id)).status).toBe(200);
    await waitForStopAudit(run.id);
    const second = await person.stop(run.id);

    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'Run is not live', code: 'run_not_live', status: 'cancelled' });
    // Give a stray second audit the same time the first one needed to land.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await stopAudits(run.id)).toHaveLength(1);
  });

  runDb.each(['completed', 'failed', 'skipped', 'expired'] as const)(
    'answers 409 run_not_live for a %s run and leaves it as it was',
    async (status) => {
      const app = makeApp();
      const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
      const agent = await seedAgent(env);
      const run = await seedRun(agent.id, env.organization.id, status, { finishedAt: new Date() });
      const person = await sessionFor(app, env);

      const res = await person.stop(run.id);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'run_not_live', status });
      expect((await readRun(run.id)).status).toBe(status);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await stopAudits(run.id)).toHaveLength(0);
    },
  );

  runDb('answers 404 to a person in another organization and leaves the run running', async () => {
    const app = makeApp();
    const { env: owner } = await createIntegrationTestClient(app, { scope: 'organization' });
    const { env: stranger } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(owner);
    const run = await seedRun(agent.id, owner.organization.id, 'running');

    const res = await (await sessionFor(app, stranger)).stop(run.id);

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Run not found' });
    expect((await readRun(run.id)).status).toBe('running');
    // Positive control: the owner's session can stop the same run.
    expect((await (await sessionFor(app, owner)).stop(run.id)).status).toBe(200);
  });

  runDb('answers 404 to a person restricted to other sites and leaves the run running', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const hiddenSite = await createSite({ orgId: env.organization.id });
    const hiddenDevice = await seedDevice(env.organization.id, hiddenSite.id);
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'running', { deviceId: hiddenDevice.id });
    await restrictUserToSites(env, [env.site.id]);

    const res = await (await sessionFor(app, env)).stop(run.id);

    expect(res.status).toBe(404);
    expect((await readRun(run.id)).status).toBe('running');

    // Positive control: the same person, unrestricted, can stop it.
    await restrictUserToSites(env, null);
    expect((await (await sessionFor(app, env)).stop(run.id)).status).toBe(200);
  });

  runDb('refuses a session that has not satisfied MFA', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'running');

    const res = await (await sessionFor(app, env, { mfa: false })).stop(run.id);

    expect(res.status).toBe(403);
    expect((await res.json() as { code?: string }).code).toBe('MFA_REQUIRED');
    expect((await readRun(run.id)).status).toBe('running');
  });

  runDb('refuses a person holding only ai_agents:read', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, {
      scope: 'organization',
      rolePermissions: [{ resource: 'ai_agents', action: 'read' }],
    });
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'running');

    const res = await (await sessionFor(app, env)).stop(run.id);

    expect(res.status).toBe(403);
    expect((await readRun(run.id)).status).toBe('running');
  });

  runDb('a stopped run\'s spend still counts toward the agent\'s daily budget, and the stop is not a circuit failure', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'running', { costCents: 37 });
    // A failure streak in progress: a stop must neither extend it (a failure)
    // nor clear it (a success) — it is not evidence about the agent either way.
    await getTestDb().insert(aiAgentCircuitState).values({
      orgId: env.organization.id, agentId: agent.id, partnerId: env.partner.id,
      consecutiveFailures: 2, state: 'closed',
    });

    expect((await (await sessionFor(app, env)).stop(run.id)).status).toBe(200);

    const spend = await withSystemDbAccessContext(() => loadAgentSpendToday(
      (column) => eq(column, env.organization.id),
      [agent.id],
    ));
    expect(spend.get(agent.id)?.[0]?.totalCents).toBe(37);

    const circuit = await getCircuitState(env.organization.id, agent.id);
    expect(circuit.state).toBe('closed');
    expect(circuit.consecutiveFailures).toBe(2);
  });
});

describe('a stopped run stays stopped (real PostgreSQL)', () => {
  runDb('a worker that already picked up the job of a run stopped while queued never starts it', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'queued');
    expect((await stopAgentRun(run.id, 'stopped_by_user')).kind).toBe('stopped');

    await executeAgentRun(run.id);

    const row = await readRun(run.id);
    expect(row.status).toBe('cancelled');
    expect(row.startedAt).toBeNull();
    expect(row.turnCount ?? 0).toBe(0);
  });

  runDb('the stalled-run reaper (a worker restart) leaves a stopped run cancelled', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const run = await seedRun(agent.id, env.organization.id, 'running', { startedAt: longAgo, queuedAt: longAgo });
    const staleControl = await seedRun(agent.id, env.organization.id, 'running', { startedAt: longAgo, queuedAt: longAgo });
    expect((await stopAgentRun(run.id, 'stopped_by_user')).kind).toBe('stopped');

    const reaped = await reapStalledAgentRuns({ agentId: agent.id, orgId: env.organization.id });

    // Positive control: the reaper did run, and reaped the stale live row.
    expect(reaped).toEqual([staleControl.id]);
    const row = await readRun(run.id);
    expect(row.status).toBe('cancelled');
    expect(row.errorCode).toBe('stopped_by_user');
  });

  runDb('a stop racing the run\'s own completion ends in exactly one terminal status', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const outcomes = new Set<string>();

    for (let i = 0; i < 12; i += 1) {
      const run = await seedRun(agent.id, env.organization.id, 'running');
      const [completed, stopped] = await Promise.all([
        transitionRunStatus(run.id, 'running', 'completed', { finishedAt: new Date(), costCents: 5 }),
        stopAgentRun(run.id, 'stopped_by_user'),
      ]);
      const row = await readRun(run.id);
      const stopWon = stopped.kind === 'stopped';
      expect(Boolean(completed) !== stopWon, `run ${i}: exactly one writer wins`).toBe(true);
      expect(row.status).toBe(stopWon ? 'cancelled' : 'completed');
      if (!stopWon) expect(stopped).toEqual({ kind: 'not_live', status: 'completed' });
      outcomes.add(row.status);
    }
    // Informational: which side won is timing; the invariant holds for both.
    expect([...outcomes].every((s) => s === 'cancelled' || s === 'completed')).toBe(true);
  });
});

describe('switching an agent off stops its live runs (real PostgreSQL)', () => {
  runDb('DELETE /ai/agents/:id cancels that agent\'s queued and running runs only, naming the person', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const target = await seedAgent(env, 'triage');
    const other = await seedAgent(env, 'patch');
    const queued = await seedRun(target.id, env.organization.id, 'queued');
    const running = await seedRun(target.id, env.organization.id, 'running');
    const parked = await seedRun(target.id, env.organization.id, 'awaiting_approval');
    const intentId = await insertAgentIntent(env.organization.id, env.partner.id, target.id, parked.id);
    const otherRunning = await seedRun(other.id, env.organization.id, 'running');

    const res = await (await sessionFor(app, env)).disable(target.id);
    expect(res.status).toBe(200);

    // The sweep runs after the disable commits.
    await vi.waitFor(async () => {
      expect((await readRun(queued.id)).status).toBe('cancelled');
      expect((await readRun(running.id)).status).toBe('cancelled');
    }, { timeout: 5_000, interval: 50 });
    expect((await readRun(queued.id)).errorCode).toBe('agent_disabled');
    expect((await readRun(running.id)).errorCode).toBe('agent_disabled');

    const audit = await waitForStopAudit(running.id);
    expect(audit.actorId).toBe(env.user.id);
    expect(audit.details).toMatchObject({ reason: 'agent_disabled', previousStatus: 'running', agentId: target.id });

    // Left alone: the parked run and its pending step, and another agent's run.
    expect((await readRun(parked.id)).status).toBe('awaiting_approval');
    const [intent] = await getTestDb().select({ status: actionIntents.status }).from(actionIntents).where(eq(actionIntents.id, intentId));
    expect(intent?.status).toBe('pending_approval');
    expect((await readRun(otherRunning.id)).status).toBe('running');
    expect(await stopAudits(otherRunning.id)).toHaveLength(0);
  });
});

describe('a stopped run\'s spend and compute (real PostgreSQL)', () => {
  runDb('the loop\'s spend lands on the cancelled row and counts toward the daily budget; a finished row is never touched', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const run = await seedRun(agent.id, env.organization.id, 'running');
    const finished = await seedRun(agent.id, env.organization.id, 'completed', { costCents: 4, finishedAt: new Date() });
    expect((await stopAgentRun(run.id, 'stopped_by_user')).kind).toBe('stopped');

    await expect(recordStoppedRunSpend(run.id, { costCents: 21, turnCount: 3, summary: 'stopped' })).resolves.toBe(true);
    await expect(recordStoppedRunSpend(finished.id, { costCents: 999, turnCount: 99 })).resolves.toBe(false);

    const row = await readRun(run.id);
    expect(row.status).toBe('cancelled');
    expect(row.errorCode).toBe('stopped_by_user');
    expect(row.costCents).toBe(21);
    expect(row.turnCount).toBe(3);
    expect((await readRun(finished.id)).costCents).toBe(4);
    const spend = await withSystemDbAccessContext(() => loadAgentSpendToday(
      (column) => eq(column, env.organization.id),
      [agent.id],
    ));
    expect(spend.get(agent.id)?.[0]?.totalCents).toBe(25);
  });

  runDb('stopping a running run leaves its compute reservation for the loop to settle at the measured usage', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const running = await seedRun(agent.id, env.organization.id, 'running', { computeReservedCents: 50, fundingSource: 'partner_key' });
    const queued = await seedRun(agent.id, env.organization.id, 'queued', { computeReservedCents: 50, fundingSource: 'partner_key' });

    expect((await stopAgentRun(running.id, 'stopped_by_user')).kind).toBe('stopped');
    expect((await stopAgentRun(queued.id, 'stopped_by_user')).kind).toBe('stopped');

    const live = await readRun(running.id);
    expect(live.computeReservedCents).toBe(50);
    expect(live.computeSettledAt).toBeNull();
    // A queued run never ran a sandbox: released at 0, as before.
    const neverStarted = await readRun(queued.id);
    expect(neverStarted.computeSettledAt).not.toBeNull();
    expect(neverStarted.computeCents).toBe(0);
  });

  runDb('the stalled-run reaper settles, at the reservation, a stopped run whose loop never settled its compute', async () => {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'organization' });
    const agent = await seedAgent(env);
    const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const abandoned = await seedRun(agent.id, env.organization.id, 'running', {
      computeReservedCents: 50, fundingSource: 'partner_key', startedAt: longAgo, queuedAt: longAgo,
    });
    const recent = await seedRun(agent.id, env.organization.id, 'running', { computeReservedCents: 50, fundingSource: 'partner_key' });
    expect((await stopAgentRun(abandoned.id, 'stopped_by_user')).kind).toBe('stopped');
    expect((await stopAgentRun(recent.id, 'stopped_by_user')).kind).toBe('stopped');
    // The worker died long ago: the stop is past the reaper's cutoff.
    await getTestDb().update(aiAgentRuns).set({ finishedAt: longAgo }).where(eq(aiAgentRuns.id, abandoned.id));

    await reapStalledAgentRuns({ agentId: agent.id, orgId: env.organization.id });

    const settled = await readRun(abandoned.id);
    expect(settled.status).toBe('cancelled');
    expect(settled.computeSettledAt).not.toBeNull();
    expect(settled.computeCents).toBe(50);
    expect(settled.computeReservedCents).toBeNull();
    // A stop inside the cutoff still belongs to its live loop.
    expect((await readRun(recent.id)).computeSettledAt).toBeNull();
  });
});

describe('the switch-off sweep stops only what the start gate now refuses (real PostgreSQL)', () => {
  // The resolver (like the start gate) reads every agent as switched off while
  // the feature flag is off.
  beforeEach(() => { vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function partnerWithTwoOrgs() {
    const app = makeApp();
    const { env } = await createIntegrationTestClient(app, { scope: 'partner' });
    const orgB = await createOrganization({ partnerId: env.partner.id });
    const [baseline] = await getTestDb().insert(aiAgents).values({
      orgId: null, partnerId: env.partner.id, kind: 'triage', name: 'Baseline triage',
      enabled: true, mode: 'shadow', createdBy: env.user.id,
    }).returning();
    const [overrideA] = await getTestDb().insert(aiAgents).values({
      orgId: env.organization.id, partnerId: null, kind: 'triage', name: 'Org A triage',
      enabled: true, mode: 'shadow', createdBy: env.user.id,
    }).returning();
    // Runs record the partner baseline's id, in every org.
    const runA = await seedRun(baseline!.id, env.organization.id, 'running');
    const runB = await seedRun(baseline!.id, orgB.id, 'running');
    return { env, orgB, baseline: baseline!, overrideA: overrideA!, runA, runB };
  }
  const actor = (env: TestEnvironment) => ({ userId: env.user.id, email: env.user.email });

  runDb('archiving an org\'s override hands the org back to the live baseline and stops nothing', async () => {
    const t = await partnerWithTwoOrgs();
    await getTestDb().update(aiAgents).set({ enabled: false, disabledAt: new Date() }).where(eq(aiAgents.id, t.overrideA.id));

    const result = await stopRunsOfSwitchedOffAgent(
      { id: t.overrideA.id, orgId: t.env.organization.id, partnerId: null, kind: 'triage' }, actor(t.env),
    );

    expect(result.stopped).toEqual([]);
    expect((await readRun(t.runA.id)).status).toBe('running');
    expect((await readRun(t.runB.id)).status).toBe('running');
  });

  runDb('switching an org\'s override off stops that org\'s runs only, never a sibling org\'s', async () => {
    const t = await partnerWithTwoOrgs();
    await getTestDb().update(aiAgents).set({ enabled: false }).where(eq(aiAgents.id, t.overrideA.id));

    const result = await stopRunsOfSwitchedOffAgent(
      { id: t.overrideA.id, orgId: t.env.organization.id, partnerId: null, kind: 'triage' }, actor(t.env),
    );

    expect(result.stopped).toEqual([t.runA.id]);
    expect((await readRun(t.runA.id)).status).toBe('cancelled');
    expect((await readRun(t.runB.id)).status).toBe('running');
  });

  runDb('switching the partner baseline off stops its runs in every org', async () => {
    const t = await partnerWithTwoOrgs();
    await getTestDb().update(aiAgents).set({ mode: 'off' }).where(eq(aiAgents.id, t.baseline.id));

    const result = await stopRunsOfSwitchedOffAgent(
      { id: t.baseline.id, orgId: null, partnerId: t.env.partner.id, kind: 'triage' }, actor(t.env),
    );

    expect(result.stopped.sort()).toEqual([t.runA.id, t.runB.id].sort());
    expect((await readRun(t.runA.id)).errorCode).toBe('agent_disabled');
    expect((await readRun(t.runB.id)).errorCode).toBe('agent_disabled');
  });
});
