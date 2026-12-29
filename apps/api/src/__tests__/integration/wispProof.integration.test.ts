/**
 * #12956 W03a Task 4 (A1, A2, A3, A5, A6, A7, A8; plan D4, wave map C7
 * "Proof (W03a)") — the one read-only proof read after a held Wisp restart,
 * on real Postgres, through the real worker path.
 *
 * Every case grades a real Wisp restart the way wave 2 does: the intent is
 * written as the release worker leaves it (executing → completed, dispatched),
 * its fix watch is opened by `createSweepFixWatchRow`, every timestamp of the
 * attempt is moved four hours back with triggers off, check rows are inserted
 * from the attempt's own anchors (computed in SQL), and the real phase 1 and
 * phase 2 record recovery and stamp `held`. Then `sweepWispProofs` /
 * `proveWispHeld` run for real: the reservation, the consent read
 * (`resolveGrantCeiling` on the run's grant), the AI door
 * (`aiExecuteCommandWithSystemPrecheck`, the real precheck, the real command
 * row, claim and `waitForCommandResult`) and the record step with its
 * database guard.
 *
 * The agent is simulated the way a real one is heard: the WebSocket push
 * (`dispatchCommandToAgent`, no agent socket exists in a test) is replaced by
 * `h.agent`, which answers through the real agent WebSocket handler, whose
 * terminal compare-and-set is `commandAcceptsAgentResultCondition`. The answer
 * shape is the agent's `GetService` success: stdout = JSON
 * `{ name, displayName, status, startupType }`, `name` as sent.
 *
 * Other test doubles, each passing through to the real module unless a case
 * arms it: the remote-tools policy decision (`h.policy`), the AI door (counted;
 * `h.dispatchFault` throws in it, which models a worker dying between the
 * reservation and the send), and `captureException` (recorded).
 *
 * Lives under `src/__tests__/integration/` (`./setup` truncates the tenant
 * tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';

type Frame = { id: string; type: string; payload: Record<string, unknown> };

const h = vi.hoisted(() => ({
  /** Every push the read made: the frames the simulated agent received. */
  frames: [] as Array<{ agentId: string; frame: Frame }>,
  /** The simulated agent, run when the read is pushed (before the push returns). */
  agent: null as null | ((frame: Frame) => Promise<void>),
  /** The remote-tools policy decision. `null` → the real check. */
  policy: null as null | ((deviceId: string, type: string) => Promise<unknown>),
  /** Thrown by the AI door before it runs: a worker that dies after reserving. */
  dispatchFault: null as null | Error,
  dispatchCalls: 0,
  captured: [] as unknown[],
  /** `captureMessage` calls: the event code each was reported under. */
  messages: [] as Array<{ message: string; eventCode: string }>,
  /** Run once when the record step reads the hold window: the last read before the proof is written. */
  beforeHoldWindow: null as null | (() => Promise<void>),
}));

vi.mock('../../services/agentCommandRelay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agentCommandRelay')>();
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: Frame) => {
      h.frames.push({ agentId, frame });
      if (h.agent) await h.agent(frame);
      return { status: 'sent' };
    },
  };
});
vi.mock('../../services/aiRemoteToolsPolicy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiRemoteToolsPolicy')>();
  return {
    ...actual,
    checkAiRemoteToolsPolicy: (deviceId: string, type: string) =>
      (h.policy ? h.policy(deviceId, type) : actual.checkAiRemoteToolsPolicy(deviceId, type)),
  };
});
vi.mock('../../services/aiDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiDispatch')>();
  return {
    ...actual,
    aiExecuteCommandWithSystemPrecheck: async (...args: Parameters<typeof actual.aiExecuteCommandWithSystemPrecheck>) => {
      h.dispatchCalls += 1;
      if (h.dispatchFault) throw h.dispatchFault;
      return actual.aiExecuteCommandWithSystemPrecheck(...args);
    },
  };
});
vi.mock('../../services/wisp/serviceVerification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/wisp/serviceVerification')>();
  return {
    ...actual,
    readWispHoldWindow: async (...args: Parameters<typeof actual.readWispHoldWindow>) => {
      const hook = h.beforeHoldWindow;
      h.beforeHoldWindow = null;
      if (hook) await hook();
      return actual.readWispHoldWindow(...args);
    },
  };
});
vi.mock('../../services/sentry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/sentry')>();
  return {
    ...actual,
    captureException: (error: unknown, ...rest: unknown[]) => {
      h.captured.push(error);
      return (actual.captureException as (...a: unknown[]) => unknown)(error, ...rest);
    },
    captureMessage: (message: string, options: Parameters<typeof actual.captureMessage>[1]) => {
      h.messages.push({ message, eventCode: options.eventCode });
      return actual.captureMessage(message, options);
    },
  };
});

import * as dbContext from '../../db';
import { db, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  devices,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { checkFixWatchPhase1, checkFixWatchPhase2, createSweepFixWatchRow } from '../../services/aiAgents/fixWatch';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { resolveGrantCeiling } from '../../services/wisp/grantAuthority';
import { getConcernForCeiling, upsertConcern } from '../../services/wisp/concerns';
import { proveWispHeld, sweepWispProofs, WISP_PROOF_WINDOW_HOURS } from '../../services/wisp/serviceProof';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'b'.repeat(64)}`;
const GRANTOR_KEYS = ['ai_sessions:use', 'devices:read', 'devices:execute'];
const DAY = 86_400_000;

type Os = 'windows' | 'linux' | 'macos';

interface World {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  agentWsId: string;
  aiAgentId: string;
  grant: { id: string; revisionId: string };
  grantorId: string;
  grantorRoleId: string;
}

interface Attempt {
  w: World;
  intentId: string;
  runId: string;
  watchId: string;
  name: string;
}

type Anchor = 'claim' | 'done' | 'rec' | 'due';

const perm = (key: string) => {
  const [resource, action] = key.split(':') as [string, string];
  return { resource, action };
};

/**
 * Partner, org, site, an online device on `os`, an org triage agent, and a
 * live partner-wide grant whose ceiling reaches the org and, unless
 * `everySite`, exactly this site.
 */
async function seedWorld(os: Os = 'windows', o: { everySite?: boolean } = {}): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const grantor = await createUser({ partnerId: partner.id, email: `wisp-proof-grantor-${randomUUID()}@wisp.test` });
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, GRANTOR_KEYS.map(perm));
  await assignUserToPartner(grantor.id, partner.id, role.id, 'all');

  const agentWsId = `wisp-proof-agent-${randomUUID().slice(0, 8)}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: agentWsId,
    hostname: `wisp-proof-${agentWsId}`,
    osType: os,
    osVersion: os === 'windows' ? '11' : os === 'linux' ? '22.04' : '15',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
    enrolledAt: new Date(),
  }).returning({ id: devices.id });

  const snapshot: WispCeilingSnapshot = {
    version: 1, permissionKeys: GRANTOR_KEYS, orgIds: [org.id], siteIds: o.everySite ? null : [site.id],
    toolAllowlist: null, deniedTools: [], partnerWide: true,
  };
  const seeded = await withSystemDbAccessContext(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: grantor.id, status: 'active',
      expiresAt: new Date(Date.now() + 30 * DAY),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: partner.id, revision: 1, ceilingSnapshot: snapshot,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    const [agent] = await db.insert(aiAgents).values({
      orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp proof', createdBy: grantor.id,
    }).returning({ id: aiAgents.id });
    return { grant: { id: g!.id, revisionId: r!.id }, aiAgentId: agent!.id };
  });

  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    deviceId: device!.id,
    agentWsId,
    aiAgentId: seeded.aiAgentId,
    grant: seeded.grant,
    grantorId: grantor.id,
    grantorRoleId: role.id,
  };
}

/** Moves every timestamp of one attempt (intent and watch) back by `by`, triggers off. */
async function backdate(intentId: string, watchId: string, by: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents
         SET execution_started_at = execution_started_at - ${by}::interval,
             executed_at = executed_at - ${by}::interval,
             status_changed_at = status_changed_at - ${by}::interval,
             created_at = created_at - ${by}::interval
       WHERE id = ${intentId}`);
    await tx.execute(sql`UPDATE ai_agent_fix_watches SET created_at = created_at - ${by}::interval WHERE id = ${watchId}`);
  });
}

function anchorSql(a: Attempt, anchor: Anchor): SQL {
  switch (anchor) {
    case 'claim':
      return sql`(SELECT execution_started_at FROM action_intents WHERE id = ${a.intentId})`;
    case 'done':
      return sql`(SELECT status_changed_at FROM action_intents WHERE id = ${a.intentId})`;
    case 'rec':
      return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${a.watchId})`;
    case 'due':
      return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${a.watchId})`;
  }
}

/** One service check row, ingested `offsetSec` from an anchor, stored as the heartbeat's `DEFAULT now()` stores it. */
async function checkRow(a: Attempt, status: 'running' | 'stopped', anchor: Anchor, offsetSec: number): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (${a.w.orgId}, ${a.w.deviceId}, 'service'::monitoring_watch_type, ${a.name}, ${status}::check_result_status,
            false, NULL,
            CAST((${anchorSql(a, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp))`);
}

/**
 * A Wisp restart of `name`, graded `held` by wave 2's real phases, proposed by
 * a run admitted under the world's grant. `restartStdout` is the agent's
 * stdout the release worker stored with the restart's result.
 */
async function heldAttempt(w: World, o: { name?: string; restartStdout?: string } = {}): Promise<Attempt> {
  const name = o.name ?? 'Spooler';
  const { intentId, runId } = await withSystemDbAccessContext(async () => {
    const [run] = await db.insert(aiAgentRuns).values({
      agentId: w.aiAgentId,
      orgId: w.orgId,
      triggerKind: 'alert',
      dedupeKey: `wisp-proof-${randomUUID()}`,
      modeAtStart: 'shadow',
      grantId: w.grant.id,
      grantRevisionId: w.grant.revisionId,
      // Recipients resolve to nobody: a recurrence notice would send nothing.
      policySnapshot: { schemaVersion: 1, effective: { recipients: { userIds: [], roleIds: [] } } } as never,
    }).returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId: w.orgId,
      partnerId: w.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.aiAgentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: { deviceId: w.deviceId, action: 'restart', serviceName: name },
      argumentDigest: 'b'.repeat(64),
      targetSummary: 'Restart a service',
      impactSummary: 'The service restarts',
      reason: 'Wisp proof fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: w.deviceId,
      decidedByUserId: w.grantorId,
      status: 'executing',
      executionStartedAt: sql`now() - interval '2 minutes'` as unknown as Date,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: EFFECT_KEY,
    };
    const [intent] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    // The release worker's terminal transition, with the manage_services result it stores.
    const stored = {
      status: 'completed',
      exitCode: 0,
      stdout: o.restartStdout ?? JSON.stringify({ name, action: 'restart', success: true }),
      commandId: randomUUID(),
      provenance: 'agent_result',
    };
    await db.execute(sql`UPDATE action_intents
                            SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched',
                                result = ${JSON.stringify(stored)}::jsonb
                          WHERE id = ${intent!.id}`);
    return { intentId: intent!.id, runId: run!.id };
  });
  const watchId = await withSystemDbAccessContext(() => createSweepFixWatchRow({
    intentId,
    orgId: w.orgId,
    runId,
    agentId: w.aiAgentId,
    deviceId: w.deviceId,
    subjectKind: 'service_down',
    subjectKey: name.slice(0, 200),
    opKey: OP_KEY,
  }));
  expect(watchId).toBeTruthy();
  await backdate(intentId, watchId!, '4 hours');
  const a: Attempt = { w, intentId, runId, watchId: watchId!, name };
  // Wave 2: stopped at the claim, recovered after the command, running at due_at.
  await checkRow(a, 'stopped', 'claim', -300);
  await checkRow(a, 'running', 'done', 1);
  await checkRow(a, 'running', 'done', 60);
  await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'recovered' });
  await checkRow(a, 'running', 'due', -300);
  await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'held_qualified' });
  expect(await verdictOf(a)).toMatchObject({ verification: 'held' });
  return a;
}

async function verdictOf(a: Attempt): Promise<{ verification: string | null; verifiedAt: string | null }> {
  const [r] = (await getTestDb().execute(sql`
    SELECT wisp_verification, wisp_verified_at::text AS verified_at FROM action_intents WHERE id = ${a.intentId}`,
  )) as unknown as Array<{ wisp_verification: string | null; verified_at: string | null }>;
  return { verification: r!.wisp_verification, verifiedAt: r!.verified_at };
}

interface ProofColumns {
  reserved: boolean;
  epoch: number | null;
  commandId: string | null;
}

async function proofOf(a: Attempt): Promise<ProofColumns> {
  const [r] = (await getTestDb().execute(sql`
    SELECT wisp_proof_reserved_at IS NOT NULL AS reserved, wisp_proof_ownership_epoch AS epoch, wisp_proof_command_id AS command_id
      FROM ai_agent_fix_watches WHERE id = ${a.watchId}`,
  )) as unknown as Array<{ reserved: boolean; epoch: number | null; command_id: string | null }>;
  return { reserved: r!.reserved, epoch: r!.epoch === null ? null : Number(r!.epoch), commandId: r!.command_id };
}

async function getServiceRows(deviceId: string): Promise<Array<{ id: string; status: string }>> {
  return (await getTestDb().execute(sql`
    SELECT id, status FROM device_commands WHERE device_id = ${deviceId} AND type = 'get_service' ORDER BY created_at`,
  )) as unknown as Array<{ id: string; status: string }>;
}

async function epochOf(deviceId: string): Promise<number> {
  const [r] = (await getTestDb().execute(sql`SELECT ownership_epoch FROM devices WHERE id = ${deviceId}`)) as unknown as Array<{ ownership_epoch: number }>;
  return Number(r!.ownership_epoch);
}

/** An agent's result frame through the real agent WebSocket handler. */
async function agentSays(
  w: World,
  commandId: string,
  body: Record<string, unknown>,
  as: { agentWsId: string; deviceId: string } = w,
): Promise<void> {
  const fakeWs = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(as.agentWsId, {
    agentId: as.agentWsId, siteId: w.siteId, installIncarnation: 1, deviceId: as.deviceId, orgId: w.orgId, partnerId: w.partnerId,
  });
  await handlers.onOpen({}, fakeWs);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, fakeWs);
  await handlers.onClose({}, fakeWs);
}

/** The agent's `GetService` success: stdout = the service as JSON. */
function serviceAnswer(name: string, status: string): Record<string, unknown> {
  return {
    status: 'completed',
    exitCode: 0,
    stdout: JSON.stringify({ name, displayName: name, status, startupType: 'Automatic' }),
    durationMs: 3,
  };
}

/** What the server's own wait writes when no agent answer arrives (`waitForCommandResult`'s timeout marker). */
async function serverTimesOut(commandId: string): Promise<void> {
  await getTestDb().execute(sql`
    UPDATE device_commands
       SET status = 'failed', completed_at = now(),
           result = ${JSON.stringify({ status: 'timeout', error: 'Command timed out after 30000ms', timedOutBy: 'server' })}::jsonb
     WHERE id = ${commandId} AND status IN ('pending', 'sent')`);
}

/** The agent answers the read with the name it was sent and `status`. */
function answersWith(w: World, status: string, name?: (sent: string) => string): (frame: Frame) => Promise<void> {
  return (frame) => agentSays(w, frame.id, serviceAnswer(name ? name(String(frame.payload.name)) : String(frame.payload.name), status));
}

/** A second device in the world's org and site, with its own agent. */
async function otherDevice(w: World): Promise<{ deviceId: string; agentWsId: string }> {
  const agentWsId = `wisp-proof-other-${randomUUID().slice(0, 8)}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: w.orgId, siteId: w.siteId, agentId: agentWsId, hostname: `wisp-proof-${agentWsId}`,
    osType: 'windows', osVersion: '11', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online', enrolledAt: new Date(),
  }).returning({ id: devices.id });
  return { deviceId: device!.id, agentWsId };
}

/**
 * Two real org moves of the device (the route's transaction body), out to
 * `away` and back, in one transaction: the device ends in its own org under an
 * ownership epoch two higher. Every constraint and trigger is enforced: a
 * move never re-stamps the watch (#13033), so the held watch stays in its org.
 */
async function moveDeviceAwayAndBack(
  w: World,
  away: { orgId: string; siteId: string },
): Promise<void> {
  const move = (tx: Parameters<typeof moveDeviceOrgInTransaction>[0], from: string, to: string, toSite: string) =>
    moveDeviceOrgInTransaction(tx, {
      deviceId: w.deviceId, sourceOrgId: from, targetOrgId: to, targetSiteId: toSite,
      targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: w.grantorId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    });
  await withSystemDbAccessContext(() => db.transaction(async (tx) => {
    await move(tx, w.orgId, away.orgId, away.siteId);
    await move(tx, away.orgId, w.orgId, w.siteId);
  }));
}

/** One real org move of the device (the route's transaction body), in its own transaction. */
async function moveDeviceAway(w: World, away: { orgId: string; siteId: string }): Promise<void> {
  await withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId: w.deviceId, sourceOrgId: w.orgId, targetOrgId: away.orgId, targetSiteId: away.siteId,
    targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: w.grantorId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  })));
}

/** Takes one permission from the grantor's role (the grantor's live authority shrinks). */
async function revokeGrantorPermission(w: World, key: string): Promise<void> {
  const { resource, action } = perm(key);
  await getTestDb().execute(sql`
    DELETE FROM role_permissions
     WHERE role_id = ${w.grantorRoleId}
       AND permission_id IN (SELECT id FROM permissions WHERE resource = ${resource} AND action = ${action})`);
}

/** Moves the verdict `mins` minutes into the past, triggers off (time passing, not a writer). */
async function verdictStampedAgo(a: Attempt, mins: number): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents SET wisp_verified_at = now() - make_interval(mins => ${mins}) WHERE id = ${a.intentId}`);
  });
}

/**
 * Runs `fn` right after the proof's reservation transaction has committed,
 * before anything else the read does: the gap between the reservation and the send.
 */
function afterReservation(fn: () => Promise<void>): { fired: () => boolean } {
  let fired = false;
  const original = dbContext.withSystemDbAccessContext;
  vi.spyOn(dbContext, 'withSystemDbAccessContext').mockImplementation((async (body: () => Promise<unknown>, label?: string) => {
    const out = await original(body, label);
    if (label === 'wispProof.reserve' && !fired) {
      fired = true;
      await fn();
    }
    return out;
  }) as never);
  return { fired: () => fired };
}

/** Contexts this module's sweep opened, by label. */
function spyContexts(): { labels: string[]; restore: () => void } {
  const labels: string[] = [];
  const original = dbContext.withSystemDbAccessContext;
  const spy = vi.spyOn(dbContext, 'withSystemDbAccessContext').mockImplementation((fn, label) => {
    labels.push(label ?? '');
    return original(fn, label);
  });
  return { labels, restore: () => spy.mockRestore() };
}

beforeEach(() => {
  h.frames = [];
  h.agent = null;
  h.policy = null;
  h.dispatchFault = null;
  h.dispatchCalls = 0;
  h.captured = [];
  h.messages = [];
  h.beforeHoldWindow = null;
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the flag (A1)', () => {
  it('flag off reserves and sends nothing', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'false');

    const contexts = spyContexts();
    try {
      await expect(sweepWispProofs(10)).resolves.toBe(0);
      // Not even the candidate page is read: an old worker and a flag-off worker behave alike.
      expect(contexts.labels.filter((l) => l.startsWith('wispProof'))).toEqual([]);
      await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    } finally {
      contexts.restore();
    }

    expect(await getServiceRows(w.deviceId)).toEqual([]);
    expect(await proofOf(a)).toEqual({ reserved: false, epoch: null, commandId: null });
    expect(h.frames).toEqual([]);
  }, 60_000);
});

describe('one read per watch, ever (A2)', () => {
  it('two sweeps send one read', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    const reservedAtPush: boolean[] = [];
    h.agent = async (frame) => {
      // Committed before the send: another connection sees the reservation.
      reservedAtPush.push((await proofOf(a)).reserved);
      await answersWith(w, 'Running')(frame);
    };

    const [first, second] = await Promise.all([sweepWispProofs(10), sweepWispProofs(10)]);
    await expect(sweepWispProofs(10)).resolves.toBe(0);

    expect(first + second).toBe(1);
    expect(reservedAtPush).toEqual([true]);
    const rows = await getServiceRows(w.deviceId);
    expect(rows).toHaveLength(1);
    expect(h.frames).toHaveLength(1);
    expect(await proofOf(a)).toEqual({ reserved: true, epoch: await epochOf(w.deviceId), commandId: rows[0]!.id });
  }, 60_000);

  it('a crash after reserving leaves no proof and no second read', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    h.dispatchFault = new Error('worker died between the reservation and the send');

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    expect(h.dispatchCalls).toBe(1);
    // The reservation is durable (in the row), so it survives the worker.
    expect(await proofOf(a)).toEqual({ reserved: true, epoch: await epochOf(w.deviceId), commandId: null });
    expect(h.captured).toContain(h.dispatchFault);

    // A recovered worker, a recreated job, a direct call: nothing more is sent.
    h.dispatchFault = null;
    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'lost_reservation' });
    expect(h.dispatchCalls).toBe(1);
    expect(await getServiceRows(w.deviceId)).toEqual([]);
    expect(h.frames).toEqual([]);
    expect((await proofOf(a)).commandId).toBeNull();
  }, 60_000);
});

describe('the tick budget counts every read sent', () => {
  it('a read whose reservation changed after the send still spends the budget', async () => {
    const w = await seedWorld();
    const first = await heldAttempt(w, { name: 'Spooler' });
    const second = await heldAttempt(w, { name: 'W32Time' });
    h.agent = async (frame) => {
      await answersWith(w, 'Running')(frame);
      // Between the send and the record, the reservation is no longer the one
      // this worker took (another epoch is written over it, guard off).
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`
          UPDATE ai_agent_fix_watches
             SET wisp_proof_ownership_epoch = wisp_proof_ownership_epoch + 1
           WHERE id = ${first.watchId}`);
      });
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(sweepWispProofs(1)).resolves.toBe(0);
    await expect(proveWispHeld(first.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'lost_reservation' });

    // One read was sent, so a budget of one is spent: the second candidate waits for a later tick.
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]!.frame.payload).toEqual({ name: 'Spooler' });
    expect((await proofOf(first)).commandId).toBeNull();
    expect(await proofOf(second)).toEqual({ reserved: false, epoch: null, commandId: null });
  }, 60_000);

  it('the outcome after the send names the changed reservation', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = async (frame) => {
      await answersWith(w, 'Running')(frame);
      await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL session_replication_role = replica`);
        await tx.execute(sql`
          UPDATE ai_agent_fix_watches
             SET wisp_proof_ownership_epoch = wisp_proof_ownership_epoch + 1
           WHERE id = ${a.watchId}`);
      });
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'reservation_changed' });
    expect(h.frames).toHaveLength(1);
  }, 60_000);
});

describe('a proof is the agent\'s answer to exactly this read (A3)', () => {
  it('a matching Running answer records the command id', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');

    const outcome = await proveWispHeld(a.watchId);

    const rows = await getServiceRows(w.deviceId);
    expect(rows).toEqual([{ id: expect.any(String), status: 'completed' }]);
    expect(outcome).toEqual({ kind: 'proven', commandId: rows[0]!.id });
    expect(await proofOf(a)).toEqual({ reserved: true, epoch: await epochOf(w.deviceId), commandId: rows[0]!.id });
    // The read named the service, through the AI door, once.
    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]!.frame).toMatchObject({ type: 'get_service', payload: { name: 'Spooler' } });
    expect(h.frames[0]!.agentId).toBe(w.agentWsId);
    expect(h.dispatchCalls).toBe(1);
  }, 60_000);

  it('a Linux unit named with .service is sent without it, and the answer naming what was sent → proven', async () => {
    const w = await seedWorld('linux');
    const a = await heldAttempt(w, { name: 'nginx.service' });
    // The Linux agent answers with the name it was sent (services_linux.go `getServiceOS`).
    h.agent = answersWith(w, 'Running');

    const outcome = await proveWispHeld(a.watchId);

    expect(h.frames[0]!.frame.payload).toEqual({ name: 'nginx' });
    expect(outcome.kind).toBe('proven');
    expect((await proofOf(a)).commandId).not.toBeNull();
  }, 60_000);

  it('a Linux answer is compared with the exact name sent: metrics.service.service is sent as metrics.service, and an answer naming metrics is no proof', async () => {
    const w = await seedWorld('linux');
    const a = await heldAttempt(w, { name: 'metrics.service.service' });
    h.agent = answersWith(w, 'Running', () => 'metrics');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await proveWispHeld(a.watchId);

    expect(h.frames[0]!.frame.payload).toEqual({ name: 'metrics.service' });
    expect(outcome).toEqual({ kind: 'no_proof', reason: 'not_matching' });
    expect((await proofOf(a)).commandId).toBeNull();
  }, 60_000);

  it('a Windows device answering in another case → proven', async () => {
    const w = await seedWorld('windows');
    const a = await heldAttempt(w, { name: 'Spooler' });
    h.agent = answersWith(w, 'Running', (sent) => sent.toUpperCase());

    await expect(proveWispHeld(a.watchId)).resolves.toMatchObject({ kind: 'proven' });
    expect((await proofOf(a)).commandId).not.toBeNull();
  }, 60_000);

  type NonProof = {
    label: string;
    os?: Os;
    name?: string;
    reason: 'not_matching' | 'not_running';
    agent: (w: World, frame: Frame) => Promise<void>;
  };
  const nonProofs: NonProof[] = [
    {
      label: 'another command id (its Running answer is not this read\'s)',
      reason: 'not_running',
      agent: async (w, frame) => {
        // Another get_service read of the same device, sent after this one, answered Running.
        const [other] = (await getTestDb().execute(sql`
          INSERT INTO device_commands (device_id, type, target_role, payload, status)
          VALUES (${w.deviceId}, 'get_service', 'agent', ${JSON.stringify({ name: frame.payload.name })}::jsonb, 'sent')
          RETURNING id`)) as unknown as Array<{ id: string }>;
        await agentSays(w, other!.id, serviceAnswer(String(frame.payload.name), 'Running'));
        await agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'Stopped'));
      },
    },
    {
      label: 'another device (its agent answers this command id)',
      reason: 'not_matching',
      agent: async (w, frame) => {
        const other = await otherDevice(w);
        await agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'Running'), other);
        // Its answer is refused at ingest; nothing else answers, so the server's wait times out.
        await serverTimesOut(frame.id);
      },
    },
    { label: 'another name', reason: 'not_matching', agent: (w, frame) => agentSays(w, frame.id, serviceAnswer('Spooler2', 'Running')) },
    { label: 'Paused', reason: 'not_running', agent: (w, frame) => agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'Paused')) },
    { label: 'Unknown', reason: 'not_running', agent: (w, frame) => agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'Unknown')) },
    { label: 'StartPending', reason: 'not_running', agent: (w, frame) => agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'StartPending')) },
    { label: 'lower-case running (not the raw Running)', reason: 'not_running', agent: (w, frame) => agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'running')) },
    {
      label: 'Linux Failed', os: 'linux', name: 'nginx', reason: 'not_running',
      agent: (w, frame) => agentSays(w, frame.id, serviceAnswer(String(frame.payload.name), 'Failed')),
    },
    {
      label: 'Linux name in another case', os: 'linux', name: 'nginx', reason: 'not_matching',
      agent: (w, frame) => agentSays(w, frame.id, serviceAnswer('NGINX', 'Running')),
    },
    {
      label: 'Linux answer with a .service the name sent does not have', os: 'linux', name: 'nginx', reason: 'not_matching',
      agent: (w, frame) => agentSays(w, frame.id, serviceAnswer(`${String(frame.payload.name)}.service`, 'Running')),
    },
    { label: 'a server outcome (no agent answer)', reason: 'not_matching', agent: (_w, frame) => serverTimesOut(frame.id) },
    {
      label: 'an agent failure',
      reason: 'not_matching',
      agent: (w, frame) => agentSays(w, frame.id, { status: 'failed', exitCode: 1, error: 'service not found', durationMs: 2 }),
    },
    {
      label: 'an unknown-command answer (an agent too old for get_service)',
      reason: 'not_matching',
      agent: (w, frame) => agentSays(w, frame.id, { status: 'failed', exitCode: 1, error: 'unknown command type: get_service', durationMs: 1 }),
    },
    {
      label: 'a success whose stdout is not the service JSON',
      reason: 'not_matching',
      agent: (w, frame) => agentSays(w, frame.id, { status: 'completed', exitCode: 0, stdout: 'Running', durationMs: 1 }),
    },
  ];

  it.each(nonProofs)('$label → no proof', async ({ os, name, reason, agent }) => {
    const w = await seedWorld(os ?? 'windows');
    const a = await heldAttempt(w, name ? { name } : {});
    h.agent = (frame) => agent(w, frame);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason });

    // Reserved and sent once; reserved without a command id is "no proof".
    expect(await proofOf(a)).toEqual({ reserved: true, epoch: await epochOf(w.deviceId), commandId: null });
    expect(h.frames).toHaveLength(1);
    // Every no-proof after the reservation is logged with the read's outcome,
    // never with what the device said.
    const logged = warn.mock.calls.filter(([line]) => String(line).startsWith('[wispProof]'));
    expect(logged).toEqual([[
      expect.any(String),
      { watchId: a.watchId, reason, provenance: expect.any(String), status: expect.any(String) },
    ]]);
    expect(JSON.stringify(logged)).not.toContain('displayName');
    // A read the agent never answered is reported; an agent's own answer is not.
    const provenance = (logged[0]![1] as { provenance: string }).provenance;
    expect(h.messages.map((m) => m.eventCode)).toEqual(
      reason === 'not_matching' && provenance !== 'agent_result' ? ['wisp_proof_read_not_answered'] : [],
    );
  }, 60_000);

  it('a read refused before it was sent is logged and reported', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.policy = async () => ({ allowed: false, error: 'REMOTE_TOOLS_DISABLED_BY_POLICY', reason: 'remote tools are off' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'not_sent' });

    expect(warn.mock.calls.filter(([line]) => String(line).startsWith('[wispProof]'))).toEqual([[
      expect.any(String),
      { watchId: a.watchId, reason: 'not_sent', provenance: 'refused_before_send', status: expect.any(String) },
    ]]);
    expect(h.messages.map((m) => m.eventCode)).toEqual(['wisp_proof_read_not_sent']);
  }, 60_000);
});

describe('consent at the reservation, and the remote-tools policy at the send (A5)', () => {
  async function expectNothingSent(a: Attempt): Promise<void> {
    expect(await getServiceRows(a.w.deviceId)).toEqual([]);
    expect(h.frames).toEqual([]);
    expect((await proofOf(a)).commandId).toBeNull();
  }

  it('revoked grant', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    await getTestDb().update(wispGrants).set({ status: 'revoked', revokedAt: new Date() }).where(eq(wispGrants.id, w.grant.id));

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expectNothingSent(a);
    expect((await proofOf(a)).reserved).toBe(false);
  }, 60_000);

  it('expired grant', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    // Time passing, not a writer: the update guard (which admits only pause,
    // revoke and budget changes) is suppressed for this one fixture write.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`UPDATE wisp_grants SET expires_at = now() - interval '1 minute' WHERE id = ${w.grant.id}`);
    });

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expectNothingSent(a);
    expect((await proofOf(a)).reserved).toBe(false);
  }, 60_000);

  it('site no longer in reach', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    // The grant's ceiling names the device's original site only.
    const elsewhere = await createSite({ orgId: w.orgId });
    await getTestDb().update(devices).set({ siteId: elsewhere.id }).where(eq(devices.id, w.deviceId));

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expectNothingSent(a);
    expect((await proofOf(a)).reserved).toBe(false);
  }, 60_000);

  it('Wisp off', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    vi.stubEnv('BREEZE_WISP_ENABLED', 'false');

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expectNothingSent(a);
    expect((await proofOf(a)).reserved).toBe(false);
  }, 60_000);

  it('remote tools off', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    const asked: string[] = [];
    h.policy = async (_deviceId, type) => {
      asked.push(type);
      return { allowed: false, error: 'REMOTE_TOOLS_DISABLED_BY_POLICY', reason: 'remote tools are off for this device' };
    };

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'not_sent' });
    expect(asked).toEqual(['get_service']);
    await expectNothingSent(a);
    // Consent held, so the one read was reserved; it was refused before any row existed, and is not retried.
    expect((await proofOf(a)).reserved).toBe(true);
    h.policy = null;
    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expectNothingSent(a);
  }, 60_000);
});

describe('consent holds at the reservation, at the send and at the record (A5)', () => {
  async function expectNothingSent(a: Attempt): Promise<void> {
    expect(await getServiceRows(a.w.deviceId)).toEqual([]);
    expect(h.frames).toEqual([]);
    expect(h.dispatchCalls).toBe(0);
    expect((await proofOf(a)).commandId).toBeNull();
  }

  it('the grantor no longer holds devices:execute → nothing reserved, nothing sent', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    // After the approved restart, only the permission a live service read needs is taken away.
    await revokeGrantorPermission(w, 'devices:execute');

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expectNothingSent(a);
    // A refusal before the reservation spends nothing: with the permission given
    // back inside the window, the next sweep reads.
    expect((await proofOf(a)).reserved).toBe(false);
    await grantRolePermissions(w.grantorRoleId, [perm('devices:execute')]);
    await expect(sweepWispProofs(10)).resolves.toBe(1);
    expect(h.frames).toHaveLength(1);
  }, 60_000);

  it('a grant expired by the database clock is refused though the worker\'s clock is behind', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`UPDATE wisp_grants SET expires_at = now() - interval '1 minute' WHERE id = ${w.grant.id}`);
    });
    // The worker's clock runs ten minutes behind the database's.
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() - 10 * 60_000);

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expectNothingSent(a);
    expect((await proofOf(a)).reserved).toBe(false);
  }, 60_000);

  it.each([
    {
      label: 'the grant revoked',
      change: async (a: Attempt) => {
        await getTestDb().update(wispGrants).set({ status: 'revoked', revokedAt: new Date() }).where(eq(wispGrants.id, a.w.grant.id));
      },
    },
    { label: 'devices:execute taken from the grantor', change: (a: Attempt) => revokeGrantorPermission(a.w, 'devices:execute') },
    {
      label: 'the device moved to a site the grant does not reach',
      change: async (a: Attempt) => {
        const elsewhere = await createSite({ orgId: a.w.orgId });
        await getTestDb().update(devices).set({ siteId: elsewhere.id }).where(eq(devices.id, a.w.deviceId));
      },
    },
    { label: 'the two-hour limit passed', change: (a: Attempt) => verdictStampedAgo(a, WISP_PROOF_WINDOW_HOURS * 60 + 1) },
    { label: 'proof collection switched off', change: async () => { vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'false'); } },
  ])('$label after the reservation → nothing sent, the one read spent', async ({ change }) => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    const hook = afterReservation(() => change(a));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });

    expect(hook.fired()).toBe(true);
    await expectNothingSent(a);
    expect((await proofOf(a)).reserved).toBe(true);
    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expectNothingSent(a);
  }, 60_000);

  it.each([
    {
      label: 'the grant revoked',
      change: async (a: Attempt) => {
        await getTestDb().update(wispGrants).set({ status: 'revoked', revokedAt: new Date() }).where(eq(wispGrants.id, a.w.grant.id));
      },
    },
    { label: 'devices:execute taken from the grantor', change: (a: Attempt) => revokeGrantorPermission(a.w, 'devices:execute') },
    { label: 'the two-hour limit passed', change: (a: Attempt) => verdictStampedAgo(a, WISP_PROOF_WINDOW_HOURS * 60 + 1) },
    { label: 'proof collection switched off', change: async () => { vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'false'); } },
  ])('$label while the read was out → its Running answer records nothing', async ({ change }) => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = async (frame) => {
      await answersWith(w, 'Running')(frame);
      await change(a);
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });

    expect(h.frames).toHaveLength(1);
    expect(await getServiceRows(w.deviceId)).toEqual([{ id: expect.any(String), status: 'completed' }]);
    expect((await proofOf(a)).commandId).toBeNull();
  }, 60_000);

  it('a lapse after the reservation spends the tick budget', async () => {
    const w = await seedWorld();
    const first = await heldAttempt(w, { name: 'Spooler' });
    const second = await heldAttempt(w, { name: 'W32Time' });
    h.agent = answersWith(w, 'Running');
    afterReservation(() => verdictStampedAgo(first, WISP_PROOF_WINDOW_HOURS * 60 + 1));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(sweepWispProofs(1)).resolves.toBe(0);

    expect(h.frames).toEqual([]);
    expect((await proofOf(first)).reserved).toBe(true);
    expect((await proofOf(second)).reserved).toBe(false);
  }, 60_000);
});

describe('exclusions: no reservation, no read (A6)', () => {
  it.each([
    { os: 'windows' as const, name: 'BreezeAgent' },
    { os: 'windows' as const, name: 'breezeagent' },
    { os: 'linux' as const, name: 'breeze-agent' },
    { os: 'linux' as const, name: 'Breeze-Agent' },
    { os: 'linux' as const, name: 'breeze-agent.service' },
    { os: 'windows' as const, name: 'COM.Breeze.Agent' },
  ])('the agent\'s own service: $name on $os', async ({ os, name }) => {
    const w = await seedWorld(os);
    const a = await heldAttempt(w, { name });
    h.agent = answersWith(w, 'Running');

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'excluded' });

    expect(await proofOf(a)).toEqual({ reserved: false, epoch: null, commandId: null });
    expect(await getServiceRows(w.deviceId)).toEqual([]);
    expect(h.frames).toEqual([]);
  }, 60_000);

  it('a macOS device', async () => {
    const w = await seedWorld('macos');
    const a = await heldAttempt(w, { name: 'com.example.helper' });
    h.agent = answersWith(w, 'Running');

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'excluded' });

    expect(await proofOf(a)).toEqual({ reserved: false, epoch: null, commandId: null });
    expect(await getServiceRows(w.deviceId)).toEqual([]);
    expect(h.frames).toEqual([]);
  }, 60_000);

  it('a delayed result', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w, {
      name: 'Spooler',
      restartStdout: JSON.stringify({ name: 'Spooler', action: 'restart', delayed: true }),
    });
    h.agent = answersWith(w, 'Running');

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'excluded' });

    expect(await proofOf(a)).toEqual({ reserved: false, epoch: null, commandId: null });
    expect(await getServiceRows(w.deviceId)).toEqual([]);
    expect(h.frames).toEqual([]);
  }, 60_000);
});

describe('ownership and the hold window at record time (A7, D5)', () => {
  it('a real device move between send and record', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    const away = await createOrganization({ partnerId: w.partnerId });
    const awaySite = await createSite({ orgId: away.id });
    const epochAtReserve = await epochOf(w.deviceId);
    let moved = false;
    h.agent = async (frame) => {
      await answersWith(w, 'Running')(frame);
      // After the answer and before the record: out to another org and back.
      // The device is in the watch's org again, under a new ownership epoch.
      await moveDeviceAwayAndBack(w, { orgId: away.id, siteId: awaySite.id });
      moved = true;
    };

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'moved' });

    expect(moved).toBe(true);
    expect(await epochOf(w.deviceId)).toBe(epochAtReserve + 2);
    expect(await proofOf(a)).toEqual({ reserved: true, epoch: epochAtReserve, commandId: null });
  }, 60_000);

  it('a device moved to another org after the held verdict and before the read: nothing reserved, nothing sent, no proof (#13033)', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    const away = await createOrganization({ partnerId: w.partnerId });
    const awaySite = await createSite({ orgId: away.id });
    // A real move, every constraint and trigger enforced: the held watch stays
    // in its org with the same device id; the device is now elsewhere.
    await moveDeviceAway(w, { orgId: away.id, siteId: awaySite.id });
    const [watch] = (await getTestDb().execute(sql`
      SELECT org_id, device_id, state FROM ai_agent_fix_watches WHERE id = ${a.watchId}`)) as unknown as Array<{ org_id: string; device_id: string; state: string }>;
    expect(watch).toMatchObject({ org_id: w.orgId, device_id: w.deviceId });

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'consent_lapsed' });
    await expect(sweepWispProofs(10)).resolves.toBe(0);
    expect(h.frames).toEqual([]);
    expect(await getServiceRows(w.deviceId)).toEqual([]);
    expect(await proofOf(a)).toMatchObject({ reserved: false, commandId: null });
  }, 60_000);

  it('a device move committed during the record step cannot leave a proof behind it', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    const away = await createOrganization({ partnerId: w.partnerId });
    const awaySite = await createSite({ orgId: away.id });
    const epochAtReserve = await epochOf(w.deviceId);
    h.agent = answersWith(w, 'Running');
    let move: Promise<void> | null = null;
    let movedBeforeWrite: boolean | null = null;
    // The barrier: after the record step read the device's epoch, just before
    // the proof is written. A real move out and back starts in its own
    // transaction on another connection (outside the record's context, which
    // it would otherwise join); the barrier waits until it has committed or is
    // waiting on a lock.
    h.beforeHoldWindow = async () => {
      let done = false;
      move = dbContext.runOutsideDbContext(() => moveDeviceAwayAndBack(w, { orgId: away.id, siteId: awaySite.id }))
        .then(() => { done = true; });
      for (let i = 0; i < 100 && !done; i++) {
        const [waiting] = (await getTestDb().execute(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
        )) as unknown as Array<{ n: number }>;
        if (waiting!.n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      movedBeforeWrite = done;
    };

    const outcome = await proveWispHeld(a.watchId);
    await move;

    // Never a proof behind a move that committed before it was written: either
    // the move waited for the record (the proof was taken in the org, at the
    // reserved epoch), or the record saw the move.
    if (movedBeforeWrite) {
      expect({ outcome, movedBeforeWrite }).toEqual({ outcome: { kind: 'no_proof', reason: 'moved' }, movedBeforeWrite: true });
      expect((await proofOf(a)).commandId).toBeNull();
    } else {
      expect(outcome.kind).toBe('proven');
      expect(await proofOf(a)).toEqual({ reserved: true, epoch: epochAtReserve, commandId: expect.any(String) });
    }
    expect(await epochOf(w.deviceId)).toBe(epochAtReserve + 2);
  }, 60_000);

  it('a dirty hold window at record time → no proof', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    // A heartbeat that committed after the verdict: a stopped row inside (recovery, due_at].
    await checkRow(a, 'stopped', 'rec', 120);
    h.agent = answersWith(w, 'Running');

    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'window_dirty' });
    expect((await proofOf(a)).commandId).toBeNull();
    // The verdict is wave 2's and stays.
    expect((await verdictOf(a)).verification).toBe('held');
  }, 60_000);

  /** Moves the verdict (and the worker's `evaluated_at`) to `mins` minutes ago, triggers off. */
  async function verdictAged(a: Attempt, mins: number): Promise<void> {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE action_intents SET wisp_verified_at = now() - make_interval(mins => ${mins}) WHERE id = ${a.intentId}`);
      await tx.execute(sql`
        UPDATE ai_agent_fix_watches SET evaluated_at = now() - make_interval(mins => ${mins}) WHERE id = ${a.watchId}`);
    });
  }

  it('a verdict 1 h 59 min old is read', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    await verdictAged(a, WISP_PROOF_WINDOW_HOURS * 60 - 1);

    await expect(sweepWispProofs(10)).resolves.toBe(1);
    expect(h.frames).toHaveLength(1);
    expect((await proofOf(a)).commandId).not.toBeNull();
  }, 60_000);

  it('a verdict 2 h 01 min old is not read, though its row is inside the 3-hour index range', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    await verdictAged(a, WISP_PROOF_WINDOW_HOURS * 60 + 1);
    // The index range (evaluated_at, three hours) admits the row, so only the
    // database's two-hour comparison on wisp_verified_at can be what refuses it.
    const [inRange] = (await getTestDb().execute(sql`
      SELECT evaluated_at > now() - interval '3 hours' AS in_range FROM ai_agent_fix_watches WHERE id = ${a.watchId}`,
    )) as unknown as Array<{ in_range: boolean }>;
    expect(inRange!.in_range).toBe(true);

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'excluded' });
    expect(await proofOf(a)).toEqual({ reserved: false, epoch: null, commandId: null });
    expect(h.frames).toEqual([]);
  }, 60_000);

  it('a verdict older than 2 hours is not read', async () => {
    const w = await seedWorld();
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE action_intents
           SET wisp_verified_at = now() - make_interval(hours => ${WISP_PROOF_WINDOW_HOURS}, mins => 1)
         WHERE id = ${a.intentId}`);
    });

    await expect(sweepWispProofs(10)).resolves.toBe(0);
    await expect(proveWispHeld(a.watchId)).resolves.toEqual({ kind: 'no_proof', reason: 'excluded' });
    expect(await proofOf(a)).toEqual({ reserved: false, epoch: null, commandId: null });
    expect(await getServiceRows(w.deviceId)).toEqual([]);
  }, 60_000);
});

describe('excluded watches leave the candidate set', () => {
  it('200 excluded watches ahead of one eligible: the eligible one is read on the first sweep', async () => {
    const w = await seedWorld();
    const eligible = await heldAttempt(w, { name: 'Spooler' });
    const [mac] = await getTestDb().insert(devices).values({
      orgId: w.orgId, siteId: w.siteId, agentId: `wisp-proof-mac-${randomUUID().slice(0, 8)}`, hostname: `wisp-proof-mac-${randomUUID().slice(0, 8)}`,
      osType: 'macos', osVersion: '15', architecture: 'arm64', agentVersion: '0.0.0-test', status: 'online', enrolledAt: new Date(),
    }).returning({ id: devices.id });
    // 200 copies of the eligible attempt, each excluded one way (a macOS device,
    // the agent's own service, a delayed restart), every verdict older than the
    // eligible one's, so all of them sort ahead of it.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        CREATE TEMP TABLE excluded_copies ON COMMIT DROP AS
        SELECT g, gen_random_uuid() AS intent_id, gen_random_uuid() AS watch_id FROM generate_series(1, 200) g`);
      await tx.execute(sql`
        INSERT INTO action_intents
        SELECT (jsonb_populate_record(NULL::action_intents, to_jsonb(i) || jsonb_build_object(
                  'id', c.intent_id,
                  'idempotency_key', 'wisp-proposal:' || i.requesting_agent_run_id || ':' || c.g,
                  'correlation_id', gen_random_uuid(),
                  'scope_device_id', CASE WHEN c.g % 3 = 0 THEN ${mac!.id}::uuid ELSE i.scope_device_id END,
                  'arguments', CASE
                    WHEN c.g % 3 = 0 THEN jsonb_set(i.arguments, '{deviceId}', to_jsonb(${mac!.id}::text))
                    WHEN c.g % 3 = 1 THEN jsonb_set(i.arguments, '{serviceName}', '"BreezeAgent"')
                    ELSE i.arguments END,
                  'result', CASE WHEN c.g % 3 = 2
                    THEN jsonb_set(i.result, '{stdout}', to_jsonb('{"name":"Spooler","action":"restart","delayed":true}'::text))
                    ELSE i.result END))).*
          FROM action_intents i, excluded_copies c
         WHERE i.id = ${eligible.intentId}`);
      await tx.execute(sql`
        INSERT INTO ai_agent_fix_watches
        SELECT (jsonb_populate_record(NULL::ai_agent_fix_watches, to_jsonb(fw) || jsonb_build_object(
                  'id', c.watch_id,
                  'intent_id', c.intent_id,
                  'device_id', CASE WHEN c.g % 3 = 0 THEN ${mac!.id}::uuid ELSE fw.device_id END,
                  'evaluated_at', fw.evaluated_at - make_interval(secs => 300 - c.g)))).*
          FROM ai_agent_fix_watches fw, excluded_copies c
         WHERE fw.id = ${eligible.watchId}`);
    });
    h.agent = answersWith(w, 'Running');

    await expect(sweepWispProofs(10)).resolves.toBe(1);

    expect(h.frames).toHaveLength(1);
    expect(h.frames[0]!.frame.payload).toEqual({ name: 'Spooler' });
    expect((await proofOf(eligible)).commandId).not.toBeNull();
    const [copies] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n, count(*) FILTER (WHERE wisp_proof_reserved_at IS NOT NULL)::int AS reserved
        FROM ai_agent_fix_watches WHERE org_id = ${w.orgId} AND id <> ${eligible.watchId}`,
    )) as unknown as Array<{ n: number; reserved: number }>;
    expect(copies).toEqual({ n: 200, reserved: 0 });
    // The query only narrows: the reservation's own checks exclude each kind too.
    const oneOfEach = (await getTestDb().execute(sql`
      SELECT id FROM ai_agent_fix_watches
       WHERE org_id = ${w.orgId} AND id <> ${eligible.watchId}
       ORDER BY evaluated_at DESC LIMIT 3`,
    )) as unknown as Array<{ id: string }>;
    expect(oneOfEach).toHaveLength(3);
    for (const { id } of oneOfEach) {
      await expect(proveWispHeld(id)).resolves.toEqual({ kind: 'no_proof', reason: 'excluded' });
    }
  }, 120_000);
});

describe('the card is unchanged (A8)', () => {
  it('the card is unchanged', async () => {
    // A site-restricted reader is shown no concerns, so this grant reaches every site.
    const w = await seedWorld('windows', { everySite: true });
    const a = await heldAttempt(w);
    h.agent = answersWith(w, 'Running');
    const { id: concernId } = await upsertConcern({
      partnerId: w.partnerId,
      orgId: w.orgId,
      subject: { kind: 'device', id: w.deviceId },
      summary: 'The print spooler keeps stopping',
      severity: 'medium',
      evidence: { approvalIntentId: a.intentId },
    });
    const ceiling = await resolveGrantCeiling(w.grant.id, w.grant.revisionId);
    const before = await getConcernForCeiling(ceiling, concernId);
    const verdictBefore = await verdictOf(a);
    expect(before?.proposal).toMatchObject({ intentId: a.intentId, state: 'done', verification: 'held' });

    await expect(sweepWispProofs(10)).resolves.toBe(1);
    expect((await proofOf(a)).commandId).not.toBeNull();

    const after = await getConcernForCeiling(ceiling, concernId);
    expect(after?.proposal).toEqual(before?.proposal);
    expect(after?.approvalIntentId).toEqual(before?.approvalIntentId);
    expect(await verdictOf(a)).toEqual(verdictBefore);
  }, 60_000);
});
