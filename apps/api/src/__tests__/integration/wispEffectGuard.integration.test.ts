/**
 * #12956 W02 Task 4 (R7, plan D5, wave map C7 "Guard") — one live proposal per
 * effect, on real Postgres.
 *
 * Both Wisp writers — `createActionIntent` with `wispAssessment`, and
 * `recordRefusedProposal` when the target resolved to a device — take the
 * effect lock in their creation transaction, return the writer's own
 * (run, ordinal) row first, and then look for a same-effect holder on the
 * device. A hit stores nothing and returns the holder (`effectGuardedBy`).
 *
 * Every row is written through the REAL writers under the `ai_agent` principal
 * of a granted assessment run. Lifecycle moves (approve, claim, terminal
 * write, disposition, verdict) are made the legal way: system scope, one
 * statement each, so the lifecycle trigger accepts them. Only TIME is moved by
 * a test-only update on the superuser connection with triggers off
 * (`session_replication_role = replica`): `status_changed_at` is stamped by a
 * trigger and the watch's `created_at` by its default, and a test cannot wait
 * 25 hours. The guard reads the database's `now()`, so every moved timestamp
 * is written relative to `now()` as well.
 *
 * Each case names its sequence; fixtures are per-test (`./setup` truncates
 * the tenant tables before each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, count, eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentFixWatches,
  aiAgentRuns,
  aiAgents,
  devices,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import type { ActionIntentStatus } from '../../db/schema/actionIntents';
import type { AuthContext } from '../../middleware/auth';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { ActionIntentError, createActionIntent } from '../../services/actionIntents/intentService';
import { classifyCreateError, recordRefusedProposal } from '../../services/actionIntents/closedProposal';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const sys = withSystemDbAccessContext;
const DAY = 86_400_000;
const TOOL_NAME = 'manage_services';

function effectivePolicyFields() {
  return {
    enabled: true,
    mode: 'shadow' as const,
    model: null,
    toolAllowlist: [TOOL_NAME, 'execute_command', 'manage_processes'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {},
    triggers: {},
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 900,
  };
}

interface Device { id: string; hostname: string }

interface Fixture {
  partnerId: string;
  orgId: string;
  agent: { id: string; name: string };
  /** Two grants of one grantor (partner-wide and org-scoped): "another grant's run". */
  grants: { first: { id: string; revisionId: string }; second: { id: string; revisionId: string } };
  windows: Device;
  linux: Device;
}

async function insertDevice(orgId: string, siteId: string, osType: 'windows' | 'linux'): Promise<Device> {
  const unique = randomUUID().slice(0, 8);
  const hostname = `effect-guard-${osType}-${unique}`;
  const [row] = await (getTestDb() as any)
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `effect-guard-agent-${unique}`,
      hostname,
      osType,
      osVersion: osType === 'windows' ? '11' : '22.04',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
    })
    .returning({ id: devices.id });
  return { id: row.id as string, hostname };
}

async function seedFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });

  // An eligible approver, so an Ask card fans out and stays pending.
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [
    { resource: 'devices', action: 'execute' },
    { resource: 'approvals', action: 'decide' },
  ]);
  const approver = await createUser({ partnerId: partner.id, orgId: org.id, email: `approver-${randomUUID()}@effect-guard.test` });
  await assignUserToOrganization(approver.id, org.id, role.id);

  const windows = await insertDevice(org.id, site.id, 'windows');
  const linux = await insertDevice(org.id, site.id, 'linux');

  const seeded = await sys(async () => {
    const grant = async (orgId: string | null) => {
      const [g] = await db.insert(wispGrants).values({
        partnerId: partner.id, orgId, grantorUserId: approver.id, status: 'active',
        expiresAt: new Date(Date.now() + 30 * DAY),
      }).returning({ id: wispGrants.id });
      const [r] = await db.insert(wispGrantRevisions).values({
        grantId: g!.id, partnerId: partner.id, revision: 1,
        ceilingSnapshot: {
          version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [org.id], siteIds: null, toolAllowlist: null, deniedTools: [],
        },
        factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
      }).returning({ id: wispGrantRevisions.id });
      await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
      return { id: g!.id, revisionId: r!.id };
    };
    const first = await grant(null);
    const second = await grant(org.id);
    const [agent] = await db.insert(aiAgents).values({
      partnerId: partner.id, orgId: null, kind: 'triage', name: 'Wisp Assessment',
      ...effectivePolicyFields(), createdBy: approver.id,
    }).returning({ id: aiAgents.id, name: aiAgents.name });
    return { first, second, agent: agent! };
  });

  return {
    partnerId: partner.id,
    orgId: org.id,
    agent: seeded.agent,
    grants: { first: seeded.first, second: seeded.second },
    windows,
    linux,
  };
}

/** A device-less, granted assessment run, as admission creates it. */
async function newRun(fx: Fixture, grant: 'first' | 'second' = 'first'): Promise<string> {
  const g = fx.grants[grant];
  const [run] = await sys(() => db.insert(aiAgentRuns).values({
    agentId: fx.agent.id,
    orgId: fx.orgId,
    deviceId: null,
    triggerKind: 'schedule',
    dedupeKey: `effect-guard-${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: {
      schemaVersion: 1, agentId: fx.agent.id, kind: 'triage', effective: effectivePolicyFields(), resolvedAt: new Date().toISOString(),
    } as never,
    profile: 'assessment',
    grantId: g.id,
    grantRevisionId: g.revisionId,
    status: 'running' as never,
  }).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

function agentAuthFor(fx: Fixture, runId: string): AuthContext {
  return buildAgentAuthContext(
    { id: fx.agent.id, orgId: null, partnerId: fx.partnerId, name: fx.agent.name, kind: 'triage' },
    { id: runId, orgId: fx.orgId, deviceId: null, deviceSiteId: null },
    { id: fx.orgId, partnerId: fx.partnerId },
  );
}

const restart = (device: Device, serviceName: string) => ({ deviceId: device.id, action: 'restart', serviceName });

/** One assessment proposal through the real createActionIntent (Ask card or Record only). */
function propose(
  fx: Fixture,
  runId: string,
  o: { device?: Device; serviceName?: string; level?: 'ask' | 'record_only'; ordinal?: number; input?: Record<string, unknown>; toolName?: string } = {},
) {
  const device = o.device ?? fx.windows;
  return createActionIntent(agentAuthFor(fx, runId), {
    toolName: o.toolName ?? TOOL_NAME,
    input: o.input ?? restart(device, o.serviceName ?? 'Spooler'),
    source: 'ai_agent',
    orgId: fx.orgId,
    scope: { deviceId: device.id },
    reason: 'Effect guard test',
    wispAssessment: { level: o.level ?? 'ask', reason: `grant_live:${o.level ?? 'ask'}`, ordinal: o.ordinal ?? 0, concernId: null },
  });
}

/** One refused proposal through the real recordRefusedProposal. `target: null` = refused before C5 resolved a device. */
function refuse(
  fx: Fixture,
  runId: string,
  o: { target: Device | null; serviceName?: string; refusal?: Parameters<typeof recordRefusedProposal>[0]['refusal']; ordinal?: number; input?: Record<string, unknown> },
) {
  return recordRefusedProposal({
    agentAuth: agentAuthFor(fx, runId),
    run: { id: runId, orgId: fx.orgId, agentId: fx.agent.id },
    partnerId: fx.partnerId,
    ordinal: o.ordinal ?? 0,
    toolName: TOOL_NAME,
    input: o.input ?? restart(o.target ?? fx.windows, o.serviceName ?? 'Spooler'),
    reason: 'Effect guard test',
    tier: 3,
    refusal: o.refusal ?? 'agent_policy_denied',
    level: 'ask',
    levelReason: 'grant_live:ask',
    concernId: null,
    target: o.target ? { deviceId: o.target.id, displayName: o.target.hostname } : null,
  });
}

async function rowsForRun(runId: string) {
  return sys(() => db.select().from(actionIntents).where(eq(actionIntents.requestingAgentRunId, runId)));
}

async function rowCount(): Promise<number> {
  const [row] = await sys(() => db.select({ n: count() }).from(actionIntents));
  return row!.n;
}

async function readIntent(id: string) {
  const [row] = await sys(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)));
  return row!;
}

/** One lifecycle statement in system scope (the legal writer). */
async function sysUpdate(statement: ReturnType<typeof sql>): Promise<void> {
  await sys(() => db.execute(statement));
}

/** pending_approval → approved → executing (claim time set), each the legal way. */
async function claim(id: string): Promise<void> {
  await sysUpdate(sql`UPDATE action_intents SET status = 'approved', decided_at = now() WHERE id = ${id}`);
  await sysUpdate(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${id}`);
}

/** A claimed attempt leaves executing with (or without) a disposition, as the release worker writes it. */
async function terminal(
  id: string,
  to: 'completed' | 'failed',
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate' | null,
  o: { errorCode?: string | null; executed?: boolean } = {},
): Promise<void> {
  await claim(id);
  const executed = o.executed ?? dispatch !== 'not_dispatched';
  await sysUpdate(sql`
    UPDATE action_intents
       SET status = ${to},
           executed_at = ${executed ? sql`now()` : sql`NULL`},
           wisp_dispatch = ${dispatch},
           error_code = ${o.errorCode ?? (to === 'failed' ? 'tool_returned_error' : null)}
     WHERE id = ${id}`);
}

/** Test-only time move (superuser, triggers off): the row's last status change happened `ago` before now(). */
async function statusChangedAgo(id: string, ago: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`UPDATE action_intents SET status_changed_at = now() - ${ago}::interval WHERE id = ${id}`);
  });
}

/** Test-only: strip the identity columns, as on a row written before this wave (superuser, triggers off). */
async function makeLegacy(id: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`UPDATE action_intents SET wisp_op_key = NULL, wisp_effect_key = NULL WHERE id = ${id}`);
  });
}

/** The intent's fix watch, `pending`, created `ago` before now(). */
async function watchFor(fx: Fixture, intentId: string, ago: string): Promise<string> {
  const intent = await readIntent(intentId);
  const [watch] = await sys(() => db.insert(aiAgentFixWatches).values({
    orgId: fx.orgId,
    partnerId: fx.partnerId,
    agentId: fx.agent.id,
    runId: intent.requestingAgentRunId!,
    deviceId: intent.scopeDeviceId!,
    state: 'pending',
    sourceKind: 'intent',
    intentId,
    opKeys: ['manage_services:restart'],
  }).returning({ id: aiAgentFixWatches.id }));
  await watchCreatedAgo(watch!.id, ago);
  return watch!.id;
}

async function watchCreatedAgo(watchId: string, ago: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`UPDATE ai_agent_fix_watches SET created_at = now() - ${ago}::interval WHERE id = ${watchId}`);
  });
}

/** The new proposal stored nothing and names the holder. */
async function expectGuarded(
  res: { id: string; effectGuardedBy?: { intentId: string; status: ActionIntentStatus } },
  holderId: string,
  newRunId: string,
): Promise<void> {
  expect(res.effectGuardedBy, 'the new proposal is guarded by the holder').toEqual({
    intentId: holderId,
    status: (await readIntent(holderId)).status,
  });
  expect(res.id).toBe(holderId);
  expect(await rowsForRun(newRunId), 'a guarded proposal stores nothing').toHaveLength(0);
}

/** The new proposal is its own card. */
async function expectCard(res: { id: string; status: string; effectGuardedBy?: unknown }, newRunId: string): Promise<void> {
  expect(res.effectGuardedBy).toBeUndefined();
  expect(res.status).toBe('pending_approval');
  const rows = await rowsForRun(newRunId);
  expect(rows.map((r) => r.id)).toEqual([res.id]);
}

beforeEach(() => {
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('one live proposal per effect (R7, wave map C7)', () => {
  it('another grant\'s run, live effect → guarded', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx, 'first');
    const a = await propose(fx, runA);
    expect(a.status).toBe('pending_approval');
    const stored = await readIntent(a.id);
    expect(stored.wispOpKey).toBe('manage_services:restart');
    expect(stored.wispEffectKey).toMatch(/^sha256:[0-9a-f]{64}$/);

    const runB = await newRun(fx, 'second');
    const b = await propose(fx, runB);
    const ofEffect = await sys(() => db.select({ id: actionIntents.id }).from(actionIntents).where(and(
      eq(actionIntents.orgId, fx.orgId),
      eq(actionIntents.scopeDeviceId, fx.windows.id),
      eq(actionIntents.wispEffectKey, stored.wispEffectKey!),
    )));
    expect(ofEffect.map((r) => r.id), 'one row for the effect across both grants').toEqual([a.id]);
    await expectGuarded(b, a.id, runB);
  });

  it('reject A, card B, replay A → A', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await sysUpdate(sql`UPDATE action_intents SET status = 'rejected', decided_at = now() WHERE id = ${a.id}`);

    const runB = await newRun(fx);
    const b = await propose(fx, runB);
    await expectCard(b, runB);

    // A's own (run, ordinal) row is read before any holder: the replay returns A, never B.
    const replay = await propose(fx, runA);
    expect(replay.effectGuardedBy).toBeUndefined();
    expect(replay.id).toBe(a.id);
    expect(replay.status).toBe('rejected');
    expect(replay.replayed).toBe(true);
  });

  it.each([
    ['rejected', async (id: string) => sysUpdate(sql`UPDATE action_intents SET status = 'rejected', decided_at = now() WHERE id = ${id}`)],
    ['expired', async (id: string) => sysUpdate(sql`UPDATE action_intents SET status = 'expired', error_code = 'approval_expired' WHERE id = ${id}`)],
    ['cancelled', async (id: string) => sysUpdate(sql`UPDATE action_intents SET status = 'cancelled', error_code = 'cancelled_by_user' WHERE id = ${id}`)],
    // Claimed, then stopped before the tool ran: an explicit not_dispatched wins over the claim time.
    ['not_dispatched', async (id: string) => terminal(id, 'failed', 'not_dispatched', { errorCode: 'wisp_service_unconfirmed' })],
  ] as const)('a %s attempt → not holding: a new card follows', async (_label, end) => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await end(a.id);

    const runB = await newRun(fx);
    await expectCard(await propose(fx, runB), runB);
  });

  it('a refused proposal → not holding: a new card follows', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const refused = await refuse(fx, runA, { target: fx.windows });
    expect(refused.effectGuardedBy).toBeUndefined();
    expect(refused.replayed).toBe(false);
    expect((await readIntent(refused.id)).errorCode).toBe('wisp_refused:agent_policy_denied');

    const runB = await newRun(fx);
    await expectCard(await propose(fx, runB), runB);
  });

  // Every verdict stops holding, not only `held`: the watch state each one
  // needs is the lifecycle trigger's (a verdict must match its watch).
  it.each([
    ['held', 'held_qualified'],
    ['did_not_hold', 'recurred'],
    ['unknown', 'inconclusive'],
    ['unknown', 'cancelled'],
  ] as const)('completed with a pending watch → holds; verdict %s (watch %s) stamped → a new card allowed', async (verdict, watchState) => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await terminal(a.id, 'completed', 'dispatched');
    const watchId = await watchFor(fx, a.id, '1 hour');
    // Two days since the status change: only the watch can keep A holding.
    await statusChangedAgo(a.id, '2 days');

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB), a.id, runB);

    // The verdict, the legal way: the watch reaches its state, then system scope stamps it.
    await sysUpdate(sql`UPDATE ai_agent_fix_watches SET state = ${watchState}, evaluated_at = now() WHERE id = ${watchId}`);
    await sysUpdate(sql`UPDATE action_intents SET wisp_verification = ${verdict}, wisp_verified_at = now() WHERE id = ${a.id}`);
    expect((await readIntent(a.id)).wispVerification).toBe(verdict);

    const b = await propose(fx, runB);
    await expectCard(b, runB);
    expect(b.id, 'a new row, not the holder').not.toBe(a.id);
  });

  it('late phase one cannot revive a replaced holder', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await terminal(a.id, 'completed', 'dispatched');
    // The watch was created at T, as A completed. Now = T + 24 h 30 min: phase one
    // has not recorded a recovery, but a late run could still record one at
    // T + 23 h 59 min and hold until T + 24 h 59 min. Still guarded.
    const watchId = await watchFor(fx, a.id, '24 hours 30 minutes');
    await statusChangedAgo(a.id, '24 hours 30 minutes');

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB), a.id, runB);

    // Now = T + 25 h 01 min: past the latest possible deadline. B is a card.
    await watchCreatedAgo(watchId, '25 hours 1 minute');
    await statusChangedAgo(a.id, '25 hours 1 minute');
    const b = await propose(fx, runB);
    await expectCard(b, runB);

    // Phase one runs late and records a recovery at T + 23 h 59 min (due at T + 24 h 59 min).
    await sysUpdate(sql`
      UPDATE ai_agent_fix_watches
         SET state = 'watching',
             recovery_observed_at = created_at + interval '23 hours 59 minutes',
             due_at = created_at + interval '24 hours 59 minutes'
       WHERE id = ${watchId}`);

    // B is unaffected...
    expect(await readIntent(b.id)).toMatchObject({ status: 'pending_approval' });
    // ...and A stays non-holding: with B out of the way, a new proposal is a card.
    await sysUpdate(sql`UPDATE action_intents SET status = 'rejected', decided_at = now() WHERE id = ${b.id}`);
    const runC = await newRun(fx);
    await expectCard(await propose(fx, runC), runC);
  });

  it('completed with no watch → holds 24 hours', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await terminal(a.id, 'completed', 'dispatched');
    await statusChangedAgo(a.id, '23 hours 59 minutes');

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB), a.id, runB);

    await statusChangedAgo(a.id, '24 hours 1 minute');
    await expectCard(await propose(fx, runB), runB);
  });

  it.each([
    ['no disposition (written before this wave)', null],
    ['indeterminate', 'indeterminate'],
  ] as const)('execution_lost (%s) → holds 24 hours', async (_label, dispatch) => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    // The reaper's shape: failed / execution_lost, executed_at NULL.
    await terminal(a.id, 'failed', dispatch, { errorCode: 'execution_lost', executed: false });
    await statusChangedAgo(a.id, '23 hours 59 minutes');

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB), a.id, runB);

    await statusChangedAgo(a.id, '24 hours 1 minute');
    await expectCard(await propose(fx, runB), runB);
  });

  it('a failed indeterminate attempt (no watch) → holds', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await terminal(a.id, 'failed', 'indeterminate', { errorCode: 'execution_error' });

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB), a.id, runB);
  });

  it('NULL disposition with execution_started_at → holds', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await terminal(a.id, 'completed', null);
    expect((await readIntent(a.id)).wispDispatch).toBeNull();

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB), a.id, runB);
  });

  it('Record only vs Record only within 24 hours → guarded', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA, { level: 'record_only' });
    expect(a).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only' });
    expect((await readIntent(a.id)).wispEffectKey).toMatch(/^sha256:/);

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB, { level: 'record_only' }), a.id, runB);

    await statusChangedAgo(a.id, '24 hours 1 minute');
    const b = await propose(fx, runB, { level: 'record_only' });
    expect(b.effectGuardedBy).toBeUndefined();
    expect(b).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only' });
    expect((await rowsForRun(runB)).map((r) => r.id)).toEqual([b.id]);
  });

  it('a card after Record only → a card', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    await propose(fx, runA, { level: 'record_only' });

    const runB = await newRun(fx);
    await expectCard(await propose(fx, runB), runB);
  });

  it('legacy keyless row → holds (keyed from its stored arguments)', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);
    await makeLegacy(a.id);
    expect(await readIntent(a.id)).toMatchObject({ wispOpKey: null, wispEffectKey: null });

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB, { serviceName: 'SPOOLER' }), a.id, runB);
    // Another service on the device is another effect.
    await expectCard(await propose(fx, runB, { serviceName: 'W32Time' }), runB);
  });

  it('legacy refused row → not holding', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const refused = await refuse(fx, runA, { target: fx.windows, refusal: 'tool_blocked' });
    await makeLegacy(refused.id);
    // A refused row keeps `{ action }` only, so its computed key is not the restart's.
    expect((await readIntent(refused.id)).arguments).toEqual({ action: 'restart' });

    const runB = await newRun(fx);
    await expectCard(await propose(fx, runB), runB);
  });

  it('resolved-target refusal guarded', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA);

    const runB = await newRun(fx);
    const res = await refuse(fx, runB, { target: fx.windows, refusal: 'agent_policy_denied' });
    expect(res.effectGuardedBy).toEqual({ intentId: a.id, status: 'pending_approval' });
    expect(res.id).toBe(a.id);
    expect(res.replayed).toBe(true);
    expect(await rowsForRun(runB)).toHaveLength(0);
  });

  it('early refusal (no resolved target) → not guarded: stored', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    await propose(fx, runA);

    const runB = await newRun(fx);
    const res = await refuse(fx, runB, { target: null, refusal: 'tier_not_proposable' });
    expect(res.effectGuardedBy).toBeUndefined();
    expect(res.replayed).toBe(false);
    const [row] = await rowsForRun(runB);
    expect(row).toMatchObject({
      id: res.id,
      status: 'cancelled',
      errorCode: 'wisp_refused:tier_not_proposable',
      scopeDeviceId: null,
      // Keys come from the FULL input (exact rule: no device), never the stored `{ action }`.
      wispOpKey: 'manage_services:restart',
    });
    expect(row!.wispEffectKey).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('op key over 200 → create_refused', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const input = { deviceId: fx.windows.id, action: 'a'.repeat(185), serviceName: 'Spooler' };
    const before = await rowCount();

    let raised: unknown;
    try {
      await propose(fx, runA, { input });
    } catch (err) {
      raised = err;
    }
    expect(raised).toBeInstanceOf(ActionIntentError);
    expect((raised as ActionIntentError).code).toBe('wisp_effect_unkeyable');
    expect(classifyCreateError(raised as ActionIntentError)).toEqual({ kind: 'refusal', code: 'create_refused' });
    expect(await rowCount(), 'the refused create stored nothing').toBe(before);

    // The finalizer then stores it refused; the row has no identity to key.
    const res = await refuse(fx, runA, { target: fx.windows, refusal: 'create_refused', input });
    expect(res.replayed).toBe(false);
    expect(await readIntent(res.id)).toMatchObject({
      status: 'cancelled',
      errorCode: 'wisp_refused:create_refused',
      wispOpKey: null,
      wispEffectKey: null,
    });
  });

  it('Windows: Spooler then spooler → guarded', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA, { device: fx.windows, serviceName: 'Spooler' });

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB, { device: fx.windows, serviceName: 'spooler' }), a.id, runB);
  });

  it('Linux: Spooler then spooler → two cards', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA, { device: fx.linux, serviceName: 'Spooler' });
    expect(a.status).toBe('pending_approval');

    const runB = await newRun(fx);
    await expectCard(await propose(fx, runB, { device: fx.linux, serviceName: 'spooler' }), runB);
    // The same name exactly is the same unit.
    const runC = await newRun(fx);
    await expectGuarded(await propose(fx, runC, { device: fx.linux, serviceName: 'Spooler' }), a.id, runC);
  });

  it('a holder on another device does not guard this one', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    await propose(fx, runA, { device: fx.windows, serviceName: 'Spooler' });

    const runB = await newRun(fx);
    const b = await propose(fx, runB, { device: fx.linux, serviceName: 'Spooler' });
    await expectCard(b, runB);
    expect(await sys(() => db.select({ id: actionIntents.id }).from(actionIntents)
      .where(and(eq(actionIntents.scopeDeviceId, fx.linux.id), eq(actionIntents.triggerKind, 'wisp_assessment'))))).toHaveLength(1);
  });
});

/** The create's refusal, or a failed assertion when it stored a row. */
async function createRefusal(p: Promise<unknown>): Promise<ActionIntentError> {
  let raised: unknown;
  try {
    await p;
  } catch (err) {
    raised = err;
  }
  expect(raised).toBeInstanceOf(ActionIntentError);
  return raised as ActionIntentError;
}

describe('one service name for the key, the check and the command (review A1)', () => {
  it('Linux: nginx.service then nginx → guarded (one unit)', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA, { device: fx.linux, serviceName: 'nginx.service' });
    expect(a.status).toBe('pending_approval');

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB, { device: fx.linux, serviceName: 'nginx' }), a.id, runB);
  });

  it('Windows: " Spooler " then Spooler → guarded', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA, { device: fx.windows, serviceName: ' Spooler ' });
    expect(a.status).toBe('pending_approval');

    const runB = await newRun(fx);
    await expectGuarded(await propose(fx, runB, { device: fx.windows, serviceName: 'Spooler' }), a.id, runB);
  });

  it('Linux: a non-service unit (backup.timer) is refused at creation → create_refused, nothing stored', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const before = await rowCount();

    const err = await createRefusal(propose(fx, runA, { device: fx.linux, serviceName: 'backup.timer' }));

    expect(classifyCreateError(err)).toEqual({ kind: 'refusal', code: 'create_refused' });
    expect(await rowCount(), 'the refused create stored nothing').toBe(before);
  });

  it('Windows: a name ending in .timer is an ordinary service name → a card', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    await expectCard(await propose(fx, runA, { device: fx.windows, serviceName: 'backup.timer' }), runA);
  });
});

describe('the effect of an execute_command service call is the command it dispatches (review A3)', () => {
  const restartVia = (device: Device, payload: Record<string, unknown>) => ({
    deviceId: device.id, commandType: 'restart_service', payload,
  });

  it('payload.name, then the payload.serviceName alias → guarded by the first; one row', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const a = await propose(fx, runA, { toolName: 'execute_command', input: restartVia(fx.windows, { name: 'Spooler' }) });
    expect(a.status).toBe('pending_approval');

    const runB = await newRun(fx);
    const b = await propose(fx, runB, { toolName: 'execute_command', input: restartVia(fx.windows, { serviceName: 'Spooler' }) });
    await expectGuarded(b, a.id, runB);
    expect(await sys(() => db.select({ id: actionIntents.id }).from(actionIntents)
      .where(eq(actionIntents.triggerKind, 'wisp_assessment')))).toHaveLength(1);
  });

  it('two different services through execute_command → two cards', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    await propose(fx, runA, { toolName: 'execute_command', input: restartVia(fx.windows, { name: 'Spooler' }) });
    const runB = await newRun(fx);
    await expectCard(
      await propose(fx, runB, { toolName: 'execute_command', input: restartVia(fx.windows, { serviceName: 'W32Time' }) }),
      runB,
    );
  });
});

describe('a device tool outside the complete-target set cannot be a Wisp intent (review A2/B5 reachability)', () => {
  it('manage_processes kill on a device → refused at creation, nothing stored', async () => {
    const fx = await seedFixture();
    const runA = await newRun(fx);
    const before = await rowCount();

    const err = await createRefusal(propose(fx, runA, {
      toolName: 'manage_processes',
      input: { action: 'kill', deviceId: fx.windows.id, processId: '4242' },
    }));

    expect(classifyCreateError(err).kind).toBe('refusal');
    expect(await rowCount(), 'the refused create stored nothing').toBe(before);
  });
});
