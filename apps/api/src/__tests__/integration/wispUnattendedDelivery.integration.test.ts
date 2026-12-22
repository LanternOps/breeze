/**
 * #12956 W03b Task 6 (B6-B9, B12, B18-B20; plan D5, D6, D7; wave map C11
 * "The claim", C7 "Disposition") — delivering one unattended Wisp restart, on
 * a live database and real Redis.
 *
 * Every proposal is created by the REAL `createActionIntent` (the agent's
 * auth, a `wispAssessment` input), decided by the REAL `intent_created`
 * consumer (`processIntentReleaseJob`, which runs the unattended decision)
 * and delivered by the REAL `intent_approved` consumer, which routes the
 * policy-decided Wisp row to `deliverWispUnattended`. No agent process
 * exists: the agent's socket is a fake registered in the socket map
 * (`registerConnection`) with its presence lease set in Redis, the way
 * `wispOneShotDelivery.integration.test.ts` builds it, and the agent's answer
 * goes through the real agent WebSocket handler (the real result
 * acceptance). Races and faults are forced with the delivery's test hooks
 * (`__setWispDeliveryTestHooks`), never with sleeps standing in for order.
 *
 * Times are the database's. Stored times are moved with triggers suppressed
 * for that one statement (`withTriggersOff`).
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispUnattendedDelivery.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';

const h = vi.hoisted(() => ({
  /** A tier `getToolTier` answers for `manage_services`; `null` → the real registry. */
  tier: null as null | number,
  /** What the delivery claim answers for the inserted command; `null` → the real claim. */
  claim: null as null | 'held' | 'cancelled' | 'not_claimable' | 'throw',
}));

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
// Only the single-command delivery claim is replaceable; the heartbeat claim
// (`claimPendingCommandsForDevice`) stays the real one.
vi.mock('../../services/commandDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/commandDispatch')>();
  return {
    ...actual,
    claimPendingCommandForDelivery: async (...args: Parameters<typeof actual.claimPendingCommandForDelivery>) => {
      const [id] = args;
      switch (h.claim) {
        case null: return actual.claimPendingCommandForDelivery(...args);
        case 'held': return { status: 'held', id, reason: 'claim_lock_conflict' } as const;
        case 'cancelled': return { status: 'cancelled', id, reason: 'device_lifecycle' } as const;
        case 'not_claimable': return { status: 'not_claimable', id } as const;
        case 'throw': throw new Error('delivery claim fault');
      }
    },
  };
});
vi.mock('../../services/aiTools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiTools')>();
  return {
    ...actual,
    getToolTier: (name: string) => (h.tier !== null && name === 'manage_services' ? h.tier : actual.getToolTier(name)),
  };
});

import { db, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
} from '../../db/schema';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { initializeAgentCommandRelayWorker, shutdownAgentCommandRelayWorker } from '../../jobs/agentCommandRelayWorker';
import { registerConnection } from '../../routes/agentWs';
import { setAgentPresence } from '../../services/agentPresence';
import { reapStaleDeviceCommands } from '../../jobs/staleCommandReaper';
import { classifyIntentAwaitingApproval } from '../../services/aiAgents/runLoop';
import { transitionRunStatus } from '../../services/aiAgents/runService';
import { stopAgentRun } from '../../services/aiAgents/runStop';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { runInstallIncarnationBoundary } from '../../services/deviceInstallBoundary';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { readAiKillState } from '../../services/aiKillState';
import { checkRemoteAccess } from '../../services/remoteAccessPolicy';
import { wispServiceDispatchName } from '../../services/wisp/serviceNames';
import { wispServiceNameRule } from '../../services/wisp/effectIdentity';
import {
  __setWispDeliveryTestHooks,
  deliverWispUnattended,
} from '../../services/wisp/unattendedDelivery';
import * as actionReports from '../../services/wisp/actionReports';
import { createDevice } from './db-utils';
import {
  acknowledge,
  armActing,
  asSystem,
  installFakeAgent,
  proposeAndDecide,
  repromote,
  seedApprover,
  seedBaseWorld,
  seedPolicyAttempt,
  setDevice,
  setKill,
  withTriggersOff,
  type UnattendedBaseWorld,
  type WorldOptions,
} from './wispUnattendedFixtures';

type World = UnattendedBaseWorld & { agentWsId: string };

beforeEach(async () => {
  h.tier = null;
  h.claim = null;
  await setKill(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  __setWispDeliveryTestHooks({});
});

afterAll(async () => {
  const relay = await import('../../services/agentCommandRelay');
  await relay.shutdownAgentCommandRelayQueue();
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

async function world(opts: WorldOptions = {}): Promise<World> {
  const w = await seedBaseWorld(opts);
  armActing(w.orgId);
  // A person who could decide the card: without one the card closes at creation.
  await seedApprover(w);
  const [row] = await q<{ agent_id: string }>(sql`SELECT agent_id FROM devices WHERE id = ${w.deviceId}`);
  return { ...w, agentWsId: row!.agent_id };
}

/** One proposal through the real creation path and the real decision; returns the authorised intent. */
async function authorized(w: World, o: { runId?: string } = {}): Promise<string> {
  const intentId = await proposeAndDecide(w, o);
  const row = await readIntent(intentId);
  expect(row.status, 'the decision authorised the proposal').toBe('approved');
  expect(row.decidedVia).toBe('policy');
  expect(row.wispUnattendedReason).toBe('authorized');
  return intentId;
}

/** The `intent_approved` event, through the real consumer. */
function deliverEvent(intentId: string) {
  return processIntentReleaseJob({ intentId, eventType: 'intent_approved' });
}

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function commandsFor(deviceId: string) {
  return getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
}

async function outbox(intentId: string): Promise<string[]> {
  return (await q<{ event_type: string }>(sql`SELECT event_type FROM intent_outbox WHERE intent_id = ${intentId}`))
    .map((r) => r.event_type).sort();
}

/** The agent's fake socket and presence lease (`installFakeAgent`); the frames written to it. */
async function installAgent(w: World, o: { socket?: boolean; instanceId?: string } = {}): Promise<string[]> {
  return (await installFakeAgent(w, o)).frames;
}

/** The agent's result frame through the real agent WebSocket handler (the real result acceptance). */
async function agentResult(w: World, commandId: string, body: Record<string, unknown>): Promise<void> {
  const { createAgentWsHandlers } = await import('../../routes/agentWs');
  const fakeWs = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(w.agentWsId, {
    agentId: w.agentWsId, siteId: w.siteId, installIncarnation: 1, deviceId: w.deviceId, orgId: w.orgId, partnerId: w.partnerId,
  });
  // The real handler accepts results only from the socket it opened.
  await handlers.onOpen({}, fakeWs);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, fakeWs);
  await handlers.onClose({}, fakeWs);
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false> | T | null | undefined | false, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A withdrawn attempt: cancelled with the reason, no command row, the terminal outbox row. */
async function expectWithdrawn(w: World, intentId: string, reason: string): Promise<void> {
  const row = await readIntent(intentId);
  expect({ status: row.status, errorCode: row.errorCode, command: row.wispCommandId }).toEqual({
    status: 'cancelled', errorCode: `wisp_withdrawn:${reason}`, command: null,
  });
  expect(await commandsFor(w.deviceId)).toEqual([]);
  expect(await outbox(intentId)).toContain('intent_cancelled');
}

/** What the device's next heartbeat would be handed, through the real heartbeat claim. */
async function heartbeatClaims(w: World): Promise<string[]> {
  const [device] = await q<{ n: number }>(sql`SELECT install_incarnation AS n FROM devices WHERE id = ${w.deviceId}`);
  const claimed = await withSystemDbAccessContext(() => claimPendingCommandsForDevice({
    deviceId: w.deviceId, agentId: w.agentWsId, installIncarnation: Number(device!.n),
  }));
  return claimed.map((c) => c.id);
}

/** The real reinstall boundary for the device (a new install incarnation). */
async function reinstall(w: World): Promise<void> {
  const [row] = await q<{ n: number }>(sql`SELECT install_incarnation AS n FROM devices WHERE id = ${w.deviceId}`);
  await withSystemDbAccessContext(() => runInstallIncarnationBoundary({
    deviceId: w.deviceId, expectedIncarnation: Number(row!.n), actorUserId: null,
  }));
}

/** The grantor's role loses `devices:execute` (the tool's permission on the target). */
async function grantorLosesExecute(w: World): Promise<void> {
  await getTestDb().execute(sql`
    DELETE FROM role_permissions rp USING permissions p, partner_users pu
     WHERE rp.permission_id = p.id AND p.resource = 'devices' AND p.action = 'execute'
       AND pu.user_id = ${w.grantorId} AND rp.role_id = pu.role_id`);
}

describe('the claim delivers an eligible restart once, end to end', () => {
  it('authorised → claimed → sent → the device completes → completed, dispatched, the fix watch opened', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);

    const done = deliverEvent(intentId);
    const frame = await waitFor(() => frames[0], 'the restart frame');
    const sent = JSON.parse(frame) as { id: string; type: string; payload: Record<string, unknown> };
    // B12: the agent is sent the dispatch name, with the handler's timeout.
    expect(sent.type).toBe('restart_service');
    const dispatchName = wispServiceDispatchName(w.serviceName, wispServiceNameRule('windows'));
    expect(dispatchName.ok).toBe(true);
    expect(sent.payload).toEqual({ name: dispatchName.ok ? dispatchName.name : null, timeoutSeconds: 30 });

    const executing = await readIntent(intentId);
    expect(executing.status).toBe('executing');
    expect(executing.wispCommandId).toBe(sent.id);
    expect(executing.executionStartedAt).not.toBeNull();

    await agentResult(w, sent.id, { status: 'completed', exitCode: 0, stdout: 'restarted' });
    await done;

    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch, errorCode: row.errorCode }).toEqual({
      status: 'completed', dispatch: 'dispatched', errorCode: null,
    });
    const [cmd, ...more] = await commandsFor(w.deviceId);
    expect(more).toEqual([]);
    expect({ id: cmd!.id, status: cmd!.status }).toEqual({ id: sent.id, status: 'completed' });
    const watches = await q<{ id: string }>(sql`SELECT id FROM ai_agent_fix_watches WHERE intent_id = ${intentId}`);
    expect(watches).toHaveLength(1);
    expect(frames).toHaveLength(1);
    expect(await outbox(intentId)).toContain('intent_completed');
    expect(await outbox(intentId)).not.toContain('intent_failed');

    // Redelivery after the committed claim does nothing.
    await deliverEvent(intentId);
    expect(frames).toHaveLength(1);
    expect(await commandsFor(w.deviceId)).toHaveLength(1);
  }, 30_000);

  it('the device fails the restart → a dispatched failure', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    const done = deliverEvent(intentId);
    const sent = JSON.parse(await waitFor(() => frames[0], 'the restart frame')) as { id: string };
    await agentResult(w, sent.id, { status: 'failed', exitCode: 1, stderr: 'Access is denied.' });
    await done;
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'failed', dispatch: 'dispatched' });
  }, 30_000);
});

describe('D12: the delivery reports each phase itself, without waiting for the reconciler', () => {
  async function reportState(intentId: string) {
    const [row] = await q<{ reported: string | null; audits: string[] }>(sql`
      SELECT a.wisp_reported AS reported,
             COALESCE((SELECT array_agg(l.action ORDER BY l.action) FROM audit_logs l
                        WHERE l.resource_type = 'action_intent' AND l.resource_id = a.id
                          AND l.action LIKE 'action_intent.wisp_%'), '{}') AS audits
        FROM action_intents a WHERE a.id = ${intentId}`);
    return row!;
  }

  it('the attempt is reported once bound (before the device answers), the outcome once it ends', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    const done = deliverEvent(intentId);
    const sent = JSON.parse(await waitFor(() => frames[0], 'the restart frame')) as { id: string };
    expect(await reportState(intentId)).toEqual({ reported: 'attempt', audits: ['action_intent.wisp_attempt'] });
    await agentResult(w, sent.id, { status: 'completed', exitCode: 0, stdout: 'restarted' });
    await done;
    expect(await reportState(intentId)).toEqual({
      reported: 'final', audits: ['action_intent.wisp_attempt', 'action_intent.wisp_outcome'],
    });
  }, 30_000);

  it('a withdrawn attempt (device offline) is reported final', async () => {
    const w = await world();
    const intentId = await authorized(w);
    await deliverEvent(intentId);
    expect((await readIntent(intentId)).status).toBe('cancelled');
    expect((await reportState(intentId)).reported).toBe('final');
  });

  it('a not-sent attempt is reported final', async () => {
    const w = await world();
    await installAgent(w, { socket: false });
    const intentId = await authorized(w);
    await deliverEvent(intentId);
    expect((await readIntent(intentId)).wispDispatch).toBe('not_dispatched');
    expect((await reportState(intentId)).reported).toBe('final');
  });
});

describe('D12: a failing immediate report never disturbs the send or the settlement', () => {
  it('the report throws on every call: one frame, the call resolves, the intent completes; the reconciler later reports it', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    const spy = vi.spyOn(actionReports, 'reportWispUnattendedAttempt').mockRejectedValue(new Error('report fault'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const done = deliverWispUnattended(intentId);
      const sent = JSON.parse(await waitFor(() => frames[0], 'the restart frame')) as { id: string };
      await agentResult(w, sent.id, { status: 'completed', exitCode: 0, stdout: 'restarted' });
      await expect(done, 'the failing report did not reject the delivery').resolves.toMatchObject({ outcome: 'settled' });
      expect(spy, 'the report was attempted (the spy intercepts the delivery\'s own import)').toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      spy.mockRestore();
    }
    expect(frames).toHaveLength(1);
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'completed', dispatch: 'dispatched' });
    const [behind] = await q<{ reported: string | null }>(sql`SELECT wisp_reported AS reported FROM action_intents WHERE id = ${intentId}`);
    expect(behind!.reported, 'nothing was reported while the report threw').toBeNull();

    // The reconciler (the real report restored) catches the row up; a page may hold other rows, so bounded passes.
    let reported: string | null = null;
    for (let i = 0; i < 50 && reported !== 'final'; i++) {
      await actionReports.reconcileWispActionReports();
      reported = (await q<{ reported: string | null }>(sql`SELECT wisp_reported AS reported FROM action_intents WHERE id = ${intentId}`))[0]!.reported;
    }
    expect(reported).toBe('final');
  }, 60_000);
});

describe('the claim re-reads the operation block and the 24-hour device rule', () => {
  /** An attempt of the world's org and operation on another device of the same site, ended as given. */
  async function priorOnAnotherDevice(w: World, dispatch: 'indeterminate' | 'dispatched'): Promise<string> {
    const other = await createDevice({ orgId: w.orgId, siteId: w.siteId });
    await setDevice(other.id, { os: w.os, status: 'online' });
    return seedPolicyAttempt({ ...w, deviceId: other.id, intentId: '' }, w.serviceName, dispatch, dispatch === 'dispatched' ? 'completed' : 'failed');
  }

  it('an unconfirmed attempt of the operation ended after the decision → withdrawn blocked, nothing bound, nothing sent', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    await priorOnAnotherDevice(w, 'indeterminate');
    // Were the block not re-read, the send would wait for a device answer; keep that wait short.
    __setWispDeliveryTestHooks({ resultWaitMs: 500 });
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'withdrawn', reason: 'blocked' });
    await expectWithdrawn(w, intentId, 'blocked');
    expect(frames).toEqual([]);
  }, 30_000);

  it('once the earlier attempt is acknowledged, a fresh authorised attempt is sent', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const prior = await priorOnAnotherDevice(w, 'indeterminate');
    await acknowledge({ ...w, intentId: '' }, prior);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ resultWaitMs: 500 });
    await expect(deliverWispUnattended(intentId)).resolves.toMatchObject({ outcome: 'settled' });
    expect(frames).toHaveLength(1);
    expect((await readIntent(intentId)).wispCommandId).not.toBeNull();
  }, 30_000);

  it('another attempt on the same device within 24 h (another service) → withdrawn device:repeat_24h, nothing sent', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    await seedPolicyAttempt({ ...w, intentId: '' }, 'Dnscache', 'dispatched', 'completed');
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'withdrawn', reason: 'device:repeat_24h' });
    await expectWithdrawn(w, intentId, 'device:repeat_24h');
    expect(frames).toEqual([]);
  }, 30_000);
});

describe('B6: the claim reads no cache', () => {
  it('kill: the cache warmed while not killed, the switch engaged in the database → withdrawn kill:engaged', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    expect((await readAiKillState()).killed).toBe(false);
    await setKill(true);
    expect((await readAiKillState()).killed, 'the process cache still says not killed').toBe(false);
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'kill:engaged');
  });

  it('remote access: the cache warmed allowing, the policy then denies remote tools → withdrawn, no command', async () => {
    const w = await world();
    await installAgent(w);
    const tdb = getTestDb();
    const [policy] = await tdb.insert(configurationPolicies).values({
      orgId: w.orgId, name: `Remote ${randomUUID()}`, status: 'active',
    }).returning({ id: configurationPolicies.id });
    const [link] = await tdb.insert(configPolicyFeatureLinks).values({
      configPolicyId: policy!.id, featureType: 'remote_access', inlineSettings: { remoteTools: true },
    }).returning({ id: configPolicyFeatureLinks.id });
    await tdb.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device', targetId: w.deviceId });
    const intentId = await authorized(w);

    await asSystem(async () => expect((await checkRemoteAccess(w.deviceId, 'remoteTools')).allowed).toBe(true));
    await tdb.update(configPolicyFeatureLinks).set({ inlineSettings: { remoteTools: false } })
      .where(eq(configPolicyFeatureLinks.id, link!.id));
    await asSystem(async () =>
      expect((await checkRemoteAccess(w.deviceId, 'remoteTools')).allowed, 'the cache still allows').toBe(true));

    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'release:other');
  });
});

describe('B7: the release checks run at the claim', () => {
  it('a protected resource added to the agent policy since the decision → withdrawn release:guardrail', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await getTestDb().execute(sql`
      UPDATE ai_agents SET protected_resources = ${JSON.stringify({ services: [w.serviceName] })}::jsonb
       WHERE id IN (${w.agentId}, ${w.orgAgentId})`);
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'release:guardrail');
  });

  it('the tool\'s tier raised since the decision → withdrawn release:tier', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    h.tier = 4;
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'release:tier');
  });

  it('the grantor lost the tool\'s permission → withdrawn, nothing sent', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await getTestDb().execute(sql`
      DELETE FROM role_permissions rp USING permissions p, partner_users pu
       WHERE rp.permission_id = p.id AND p.resource = 'devices' AND p.action = 'execute'
         AND pu.user_id = ${w.grantorId} AND rp.role_id = pu.role_id`);
    await deliverEvent(intentId);
    const row = await readIntent(intentId);
    expect(row.status).toBe('cancelled');
    expect(row.errorCode).toMatch(/^wisp_withdrawn:(release:permission|grant:outside_ceiling|grant:)/);
    expect(await commandsFor(w.deviceId)).toEqual([]);
  });

  it('the grantor loses the tool\'s permission after the last check passed → withdrawn exactly release:permission', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    // The last check (eligibility) has read the permission; only the release check reads it again.
    __setWispDeliveryTestHooks({ afterLastCheck: () => grantorLosesExecute(w), resultWaitMs: 500 });
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'release:permission');
    expect(frames).toEqual([]);
  });

  it('the scope device tombstoned → withdrawn claim:scope_mismatch', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await withTriggersOff([sql`UPDATE action_intents SET scope_device_id = NULL WHERE id = ${intentId}`]);
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'claim:scope_mismatch');
  });
});

describe('B8: the binding statement holds only inside the release lease', () => {
  it('held past release_by before the binding statement → no command, withdrawn lease_expired', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    await withTriggersOff([sql`UPDATE action_intents SET release_by = clock_timestamp() + interval '1 second' WHERE id = ${intentId}`]);
    __setWispDeliveryTestHooks({
      beforeBind: async () => { await new Promise((r) => setTimeout(r, 1_500)); },
    });
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'lease_expired');
    expect(frames).toEqual([]);
  });
});

describe('B9: the claim compares identities, not validity', () => {
  it('a new grant revision since the decision → grant:revision_changed', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await asSystem(async () => {
      const rows = (await db.execute(sql`
        INSERT INTO wisp_grant_revisions (grant_id, partner_id, revision, ceiling_snapshot, factor_proof)
        SELECT grant_id, partner_id, 2, ceiling_snapshot, factor_proof FROM wisp_grant_revisions WHERE id = ${w.revisionId}
        RETURNING id`)) as unknown as Array<{ id: string }>;
      await db.execute(sql`UPDATE wisp_grants SET current_revision_id = ${rows[0]!.id} WHERE id = ${w.grantId}`);
    });
    const result = await deliverWispUnattended(intentId);
    expect(result).toEqual({ outcome: 'withdrawn', reason: 'grant:revision_changed' });
    await expectWithdrawn(w, intentId, 'grant:revision_changed');
  });

  it('the promotion revoked and re-promoted since the decision (valid, but another one) → promotion:changed', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await repromote(w);
    const result = await deliverWispUnattended(intentId);
    expect(result).toEqual({ outcome: 'withdrawn', reason: 'promotion:changed' });
    await expectWithdrawn(w, intentId, 'promotion:changed');
  });

  it('the kill switch engaged and cleared since the decision → kill:epoch_changed', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await getTestDb().execute(sql`UPDATE ai_kill_state SET killed = true, epoch = epoch + 1 WHERE id = 'global'`);
    await getTestDb().execute(sql`UPDATE ai_kill_state SET killed = false, epoch = epoch + 1 WHERE id = 'global'`);
    const result = await deliverWispUnattended(intentId);
    expect(result).toEqual({ outcome: 'withdrawn', reason: 'kill:epoch_changed' });
  });
});

describe('B18: run states at the claim, written by the real finalizer and the real stop', () => {
  /**
   * The run finalizer's own move for a run whose proposal is still waiting on
   * a person: its classifier, then its status writer (`finishRun` →
   * `transitionRunStatus(running → awaiting_approval)`).
   */
  async function finalizeParked(w: World, intentId: string): Promise<void> {
    expect(classifyIntentAwaitingApproval([intentId], []), 'a proposal on a card parks the run').toBe(true);
    expect(await transitionRunStatus(w.runId, 'running', 'awaiting_approval', {
      intentIds: [intentId], finishedAt: new Date(),
    })).toBe(true);
  }

  async function runStatus(w: World): Promise<string> {
    const [row] = await q<{ status: string }>(sql`SELECT status FROM ai_agent_runs WHERE id = ${w.runId}`);
    return row!.status;
  }

  it('a parked run (awaiting approval) is admitted: the restart is sent', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    await finalizeParked(w, intentId);
    expect(await runStatus(w)).toBe('awaiting_approval');
    __setWispDeliveryTestHooks({ resultWaitMs: 500 });
    await deliverEvent(intentId);
    expect(frames).toHaveLength(1);
    expect((await readIntent(intentId)).wispCommandId).not.toBeNull();
  }, 30_000);

  it('a parked run a person stopped after the decision → withdrawn run:stopped', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    await finalizeParked(w, intentId);
    expect((await stopAgentRun(w.runId, 'stopped_by_user')).kind).toBe('stopped');
    expect(await runStatus(w)).toBe('cancelled');
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'run:stopped');
    expect(frames).toEqual([]);
  });

  it('a running run a person stopped after the decision → withdrawn run:stopped', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    expect(await stopAgentRun(w.runId, 'stopped_by_user')).toMatchObject({ kind: 'stopped', from: 'running' });
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'run:stopped');
  });

  it('the agent disabled after the decision → withdrawn agent:disabled', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    await getTestDb().execute(sql`UPDATE ai_agents SET enabled = false WHERE id IN (${w.agentId}, ${w.orgAgentId})`);
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'agent:disabled');
  });
});

describe('B19: a refusal or a fault leaves no command; the claim is the commit', () => {
  it('device offline (no presence lease) → withdrawn device:offline, and a heartbeat claims nothing', async () => {
    const w = await world();
    const intentId = await authorized(w);
    await deliverEvent(intentId);
    await expectWithdrawn(w, intentId, 'device:offline');
    const pending = await q<{ n: string }>(sql`
      SELECT count(*)::text AS n FROM device_commands WHERE device_id = ${w.deviceId} AND status IN ('pending', 'sent')`);
    expect(pending[0]!.n).toBe('0');
  });

  it.each(['held', 'cancelled', 'not_claimable'] as const)(
    'the delivery claim answers %s → withdrawn claim:not_claimed; no command row; a heartbeat claims nothing',
    async (answer) => {
      const w = await world();
      const frames = await installAgent(w);
      const intentId = await authorized(w);
      h.claim = answer;
      __setWispDeliveryTestHooks({ resultWaitMs: 500 });
      await deliverEvent(intentId);
      h.claim = null;
      await expectWithdrawn(w, intentId, 'claim:not_claimed');
      expect(await heartbeatClaims(w)).toEqual([]);
      expect(frames).toEqual([]);
    },
  );

  it('an unexpected fault inside the nested transaction → withdrawn other, committed; no command; a heartbeat claims nothing; a retry sends nothing', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    h.claim = 'throw';
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'withdrawn', reason: 'other' });
    h.claim = null;
    await expectWithdrawn(w, intentId, 'other');
    expect(await heartbeatClaims(w)).toEqual([]);
    // Inside the release lease, a retry finds the attempt ended.
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'not_applicable' });
    expect(frames).toEqual([]);
    expect(await commandsFor(w.deviceId)).toEqual([]);
  });

  it('the outer commit fails after the binding statement → nothing: the intent still approved, no command', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ afterBind: () => { throw new Error('commit fault'); } });
    await expect(deliverWispUnattended(intentId)).rejects.toThrow('commit fault');
    const row = await readIntent(intentId);
    expect({ status: row.status, command: row.wispCommandId }).toEqual({ status: 'approved', command: null });
    expect(await commandsFor(w.deviceId)).toEqual([]);
    expect(frames).toEqual([]);
  });

  it('a crash after the commit → one sent command, the intent executing; redelivery loses; the stale-command reaper times the command out', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ afterCommit: () => { throw new Error('crash'); } });
    await expect(deliverWispUnattended(intentId)).rejects.toThrow('crash');
    __setWispDeliveryTestHooks({});
    const [cmd, ...more] = await commandsFor(w.deviceId);
    expect(more).toEqual([]);
    expect(cmd!.status).toBe('sent');
    const row = await readIntent(intentId);
    expect({ status: row.status, command: row.wispCommandId }).toEqual({ status: 'executing', command: cmd!.id });

    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'not_applicable' });
    expect(frames).toEqual([]);
    expect(await commandsFor(w.deviceId)).toHaveLength(1);

    await getTestDb().execute(sql`
      UPDATE device_commands
         SET executed_at = date_trunc('milliseconds', now() - interval '2 days'),
             created_at = now() - interval '2 days'
       WHERE id = ${cmd!.id}`);
    await asSystem(() => reapStaleDeviceCommands());
    const [timedOut] = await commandsFor(w.deviceId);
    expect(timedOut!.status).toBe('failed');
  });
});

describe('B20: what was sent, end to end', () => {
  it('not sent (the lease names this process, no connection) → command cancelled; intent failed, not_dispatched, wisp_not_delivered', async () => {
    const w = await world();
    await installAgent(w, { socket: false });
    const intentId = await authorized(w);
    await deliverEvent(intentId);
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch, errorCode: row.errorCode }).toEqual({
      status: 'failed', dispatch: 'not_dispatched', errorCode: 'wisp_not_delivered',
    });
    const [cmd] = await commandsFor(w.deviceId);
    expect(cmd!.status).toBe('cancelled');
    expect(cmd!.id).toBe(row.wispCommandId);
  });

  it('no answer after the send → indeterminate (blocks the operation)', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ resultWaitMs: 1_000 });
    await deliverEvent(intentId);
    expect(frames).toHaveLength(1);
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'failed', dispatch: 'indeterminate' });
  }, 30_000);
});

describe('B20/D6: settling a refusal before the write', () => {
  it('the server cancelled the bound command (a reinstall) before the refusal is settled → failed, not_dispatched, wisp_not_delivered', async () => {
    const w = await world();
    await installAgent(w, { socket: false });
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ afterCommit: () => reinstall(w) });
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'not_sent' });
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch, errorCode: row.errorCode }).toEqual({
      status: 'failed', dispatch: 'not_dispatched', errorCode: 'wisp_not_delivered',
    });
    const [cmd, ...more] = await commandsFor(w.deviceId);
    expect(more).toEqual([]);
    expect({ id: cmd!.id, status: cmd!.status, reason: (cmd!.result as { reason?: string } | null)?.reason }).toEqual({
      id: row.wispCommandId, status: 'cancelled', reason: 'superseded_by_reattach',
    });
  });

  it('the device\'s accepted result is already on the bound command → honoured through the terminal tail', async () => {
    const w = await world();
    await installAgent(w, { socket: false });
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({
      afterCommit: async () => {
        const bound = await readIntent(intentId);
        await agentResult(w, bound.wispCommandId!, { status: 'completed', exitCode: 0, stdout: 'restarted' });
      },
    });
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'settled', delivery: 'result_present' });
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'completed', dispatch: 'dispatched' });
    expect(await q<{ id: string }>(sql`SELECT id FROM ai_agent_fix_watches WHERE intent_id = ${intentId}`)).toHaveLength(1);
  });
});

describe('B23/D7: the result wait ends, then the attempt is settled from the command as it stands', () => {
  it('a device result accepted after the wait expired and before the attempt ended → completed, dispatched, no intent_failed', async () => {
    const w = await world();
    const frames = await installAgent(w);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({
      resultWaitMs: 500,
      afterResultWait: async () => {
        const bound = await readIntent(intentId);
        // The wait has written its timeout marker; the device's answer replaces it.
        const [cmd] = await commandsFor(w.deviceId);
        expect((cmd!.result as { status?: string } | null)?.status).toBe('timeout');
        await agentResult(w, bound.wispCommandId!, { status: 'completed', exitCode: 0, stdout: 'restarted' });
      },
    });
    await deliverEvent(intentId);
    expect(frames).toHaveLength(1);
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'completed', dispatch: 'dispatched' });
    expect(await q<{ id: string }>(sql`SELECT id FROM ai_agent_fix_watches WHERE intent_id = ${intentId}`)).toHaveLength(1);
    expect(await outbox(intentId)).not.toContain('intent_failed');
  }, 30_000);

  it('no device answer by the time the attempt is settled → indeterminate', async () => {
    const w = await world();
    await installAgent(w);
    const intentId = await authorized(w);
    __setWispDeliveryTestHooks({ resultWaitMs: 500 });
    await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'settled', delivery: 'written' });
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'failed', dispatch: 'indeterminate' });
  }, 30_000);
});

/**
 * A relay hand-off between two API processes in one test process. The socket
 * owner is THIS process (the module graph the test imported); the producer is
 * a second process: a fresh module graph (`vi.resetModules`) with its own
 * INSTANCE_ID, whose `deliverWispUnattended` claims, relays and settles
 * entirely inside its own graph (one `db`, one context store, as in
 * production).
 */
async function deliverFromAnotherProcess(
  w: World,
  o: { socket: boolean },
): Promise<{ result: unknown; frames: string[]; intentId: string }> {
  // The owner's modules are the file's static imports: this graph, whatever
  // an earlier case reset.
  const ownerWorker = { initializeAgentCommandRelayWorker, shutdownAgentCommandRelayWorker };
  const intentId = await authorized(w);
  const frames: string[] = [];
  const token = `tok-${randomUUID()}`;
  if (o.socket) {
    registerConnection(w.agentWsId, { readyState: 1, send: (data: string) => frames.push(data) }, {
      partnerId: w.partnerId, trustState: 'trusted', connectionToken: token,
    });
  }
  await setAgentPresence(w.agentWsId, { instanceId: INSTANCE_ID, connectionToken: token });
  await ownerWorker.initializeAgentCommandRelayWorker();

  // The producer's claim must be its own graph's (its own `db` context), not
  // this file's replaceable one.
  vi.doUnmock('../../services/commandDispatch');
  vi.resetModules();
  const identityP = await import('../../services/instanceIdentity');
  const deliveryP = await import('../../services/wisp/unattendedDelivery');
  const relayP = await import('../../services/agentCommandRelay');
  const redisP = await import('../../services/redis');
  expect(identityP.INSTANCE_ID).not.toBe(INSTANCE_ID);
  try {
    deliveryP.__setWispDeliveryTestHooks({ resultWaitMs: 1_000 });
    const result = await deliveryP.deliverWispUnattended(intentId);
    return { result, frames, intentId };
  } finally {
    deliveryP.__setWispDeliveryTestHooks({});
    await relayP.shutdownAgentCommandRelayQueue();
    await redisP.closeRedis();
    await ownerWorker.shutdownAgentCommandRelayWorker();
  }
}

describe('B20: a relay hand-off acked offline is could-not-confirm, never not-sent', () => {
  it('the lease names another live instance that has no socket for the agent → indeterminate', async () => {
    const w = await world();
    const { result, intentId } = await deliverFromAnotherProcess(w, { socket: false });
    expect(result).toEqual({ outcome: 'settled', delivery: 'could_not_confirm' });
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'failed', dispatch: 'indeterminate' });
    expect((row.result as Record<string, unknown> | null)?.relayReportedWrite).toBe(false);
    const [cmd] = await commandsFor(w.deviceId);
    expect(cmd!.status).not.toBe('cancelled');
  }, 30_000);
});

describe('B20/D6: the relay\'s report of a write is kept with the attempt', () => {
  it('the bound instance reports a write and the device never answers → indeterminate, the attempt records relayReportedWrite', async () => {
    const w = await world();
    const { result, frames, intentId } = await deliverFromAnotherProcess(w, { socket: true });
    expect(result).toEqual({ outcome: 'settled', delivery: 'could_not_confirm' });
    expect(frames).toHaveLength(1);
    const row = await readIntent(intentId);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'failed', dispatch: 'indeterminate' });
    expect((row.result as Record<string, unknown> | null)?.relayReportedWrite).toBe(true);
  }, 30_000);
});
