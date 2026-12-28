/**
 * #12956 W02 Task 7 (R1, R4, R6, R10; plan D6, wave map C7 "Stale approval")
 * — a Wisp service restart is sent only when monitoring shows the service
 * stopped at release, decided in the claim transaction, on real Postgres.
 *
 * Every case runs the real `releaseApprovedIntent` on an approved
 * `wisp_assessment` intent for `manage_services:restart`: the real claim, the
 * real check read (`service_process_check_results`, `devices`), the real
 * terminal write under the operation lock, the real outbox and the real
 * fix-watch insert. Test doubles, each passing through to the real module
 * unless a case arms it:
 *  - `executeTool` (the dispatch itself; a fake that makes the same typed
 *    report the real `manage_services` handler makes for an accepted agent
 *    result, optionally paused at a barrier);
 *  - `readNewestServiceSample` (counted; a case can make it throw);
 *  - `revalidateApprovedIntentForRelease` (a case can make it throw, to model
 *    a crash after the claim committed);
 *  - `enqueueFixWatchPhase1` (no Redis queue in this suite).
 * A crash during the refusal write is a real database error: a trigger on
 * `intent_outbox`, armed for one intent id and dropped after the case.
 *
 * The intent is created by the agent and approved through the real route,
 * then stamped with what a Wisp writer stamps at insert (`trigger_kind`, the
 * level and reason, the op and effect keys). Those columns are immutable after
 * insert, so the stamp goes through the superuser pool with triggers
 * suppressed for that one transaction (as `wispDisposition.integration`).
 *
 * Check rows are inserted with an explicit ingestion time in the session's
 * frame (`now()` minus an age, cast to `timestamp`), the way the heartbeat's
 * `DEFAULT now()` lands.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  toolCalls: 0,
  /** When set, the fake dispatch waits on it (a worker paused before its command is sent). */
  toolBarrier: null as null | Promise<void>,
  reads: 0,
  readFault: null as null | Error,
  revalidateFault: null as null | Error,
}));

vi.mock('../../services/aiTools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiTools')>();
  return {
    ...actual,
    executeTool: async (...args: unknown[]) => {
      h.toolCalls += 1;
      if (h.toolBarrier) await h.toolBarrier;
      const opts = args[3] as { reportDeviceCommand?: (r: unknown) => void } | undefined;
      opts?.reportDeviceCommand?.({ provenance: 'agent_result', status: 'completed', commandId: randomUUID() });
      return JSON.stringify({ success: true, status: 'completed' });
    },
  };
});
vi.mock('../../services/wisp/serviceChecks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/wisp/serviceChecks')>();
  return {
    ...actual,
    readNewestServiceSample: async (...args: Parameters<typeof actual.readNewestServiceSample>) => {
      h.reads += 1;
      if (h.readFault) throw h.readFault;
      return actual.readNewestServiceSample(...args);
    },
  };
});
vi.mock('../../services/actionIntents/revalidateRelease', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/actionIntents/revalidateRelease')>();
  return {
    ...actual,
    revalidateApprovedIntentForRelease: async (...args: Parameters<typeof actual.revalidateApprovedIntentForRelease>) => {
      if (h.revalidateFault) throw h.revalidateFault;
      return actual.revalidateApprovedIntentForRelease(...args);
    },
  };
});
vi.mock('../../jobs/fixWatchWorker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../jobs/fixWatchWorker')>();
  return { ...actual, enqueueFixWatchPhase1: async () => undefined };
});

import { deriveConcernProposalState } from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../../db';
import { getTestDb } from './setup';
import {
  actionIntents,
  aiAgentFixWatches,
  aiAgentRuns,
  aiAgents,
  approvalRequests,
  devices,
  intentOutbox,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { reapExpiredIntents, reapStaleExecutingWispIntents } from '../../jobs/intentExpiryReaper';
import { FIX_WATCH_JOB_NAME, processFixWatchJob } from '../../jobs/fixWatchWorker';
import type { FixWatchQueueJobData } from '../../jobs/queueSchemas';
import { loadWispAssessmentGraduation } from '../../services/aiAgents/graduationService';
import type { Job } from 'bullmq';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { wispEffectIdentity, wispServiceNameRule } from '../../services/wisp/effectIdentity';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const sys = withSystemDbAccessContext;
const DAY = 86_400_000;

const TOOL_NAME = 'manage_services';
const OP_KEY = 'manage_services:restart';

function effectivePolicyFields() {
  return {
    enabled: true,
    mode: 'shadow' as const,
    model: null,
    toolAllowlist: [TOOL_NAME],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {},
    triggers: {},
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 900,
  };
}

type Os = 'windows' | 'linux';

interface Scenario {
  partnerId: string;
  orgId: string;
  siteId: string;
  devices: Record<Os, string>;
  agentId: string;
  /** The (alert-less) assessment run the released proposals come from. */
  runId: string;
  grant: { id: string; revisionId: string };
  approver: { id: string; email: string; roleId: string };
}

async function insertDevice(orgId: string, siteId: string, osType: Os): Promise<string> {
  const unique = randomUUID().slice(0, 8);
  const [device] = await getTestDb().insert(devices).values({
    orgId,
    siteId,
    agentId: `wisp-release-agent-${osType}-${unique}`,
    hostname: `wisp-release-${osType}-${unique}`,
    osType,
    osVersion: osType === 'windows' ? '11' : '22.04',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
    enrolledAt: new Date(),
  }).returning({ id: devices.id });
  return device!.id;
}

async function seed(): Promise<Scenario> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [
    { resource: 'devices', action: 'execute' },
    { resource: 'approvals', action: 'decide' },
  ]);
  const approver = await createUser({ partnerId: partner.id, orgId: org.id, email: `approver-${randomUUID()}@wisp-release.test` });
  await assignUserToOrganization(approver.id, org.id, role.id);

  const windows = await insertDevice(org.id, site.id, 'windows');
  const linux = await insertDevice(org.id, site.id, 'linux');

  const seeded = await sys(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: partner.id, orgId: null, grantorUserId: approver.id, status: 'active',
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

    const [agent] = await db.insert(aiAgents).values({
      partnerId: partner.id, orgId: null, kind: 'triage', name: 'Wisp Release',
      ...effectivePolicyFields(), createdBy: approver.id,
    }).returning({ id: aiAgents.id });
    const [run] = await db.insert(aiAgentRuns).values({
      agentId: agent!.id,
      orgId: org.id,
      deviceId: windows,
      triggerKind: 'alert',
      dedupeKey: `wisp-release-${randomUUID()}`,
      modeAtStart: 'shadow',
      profile: 'assessment',
      policySnapshot: {
        schemaVersion: 1, agentId: agent!.id, kind: 'triage', effective: effectivePolicyFields(), resolvedAt: new Date().toISOString(),
      } as never,
    }).returning({ id: aiAgentRuns.id });
    return { grant: { id: g!.id, revisionId: r!.id }, agentId: agent!.id, runId: run!.id };
  });

  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    devices: { windows, linux },
    agentId: seeded.agentId,
    runId: seeded.runId,
    grant: seeded.grant,
    approver: { id: approver.id, email: approver.email, roleId: role.id },
  };
}

function agentAuth(s: Scenario, runId: string, deviceId: string | null) {
  return buildAgentAuthContext(
    { id: s.agentId, orgId: null, partnerId: s.partnerId, name: 'Wisp Release', kind: 'triage' },
    { id: runId, orgId: s.orgId, deviceId, deviceSiteId: deviceId ? s.siteId : null },
    { id: s.orgId, partnerId: s.partnerId },
  );
}

/** The agent proposes a restart; the approver approves through the real route; the row is stamped as a Wisp proposal. */
async function approvedWispRestart(
  s: Scenario,
  o: { os?: Os; serviceName?: string; wisp?: boolean; runId?: string } = {},
): Promise<string> {
  const os = o.os ?? 'windows';
  const deviceId = s.devices[os];
  const serviceName = o.serviceName ?? 'Spooler';
  const snapshot = await createActionIntent(agentAuth(s, o.runId ?? s.runId, deviceId), {
    toolName: TOOL_NAME,
    input: { deviceId, action: 'restart', serviceName },
    source: 'ai_agent',
    scope: { deviceId },
  });
  expect(snapshot.status).toBe('pending_approval');
  const [approval] = await sys(() =>
    db.select({ id: approvalRequests.id }).from(approvalRequests).where(eq(approvalRequests.intentId, snapshot.id)));
  const payload: Omit<TokenPayload, 'type'> = {
    sub: s.approver.id, email: s.approver.email, roleId: s.approver.roleId, orgId: s.orgId,
    partnerId: s.partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  };
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  const res = await app.request(`/approvals/${approval!.id}/approve`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await createAccessToken(payload)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);

  if (o.wisp !== false) {
    const identity = wispEffectIdentity(TOOL_NAME, { deviceId, action: 'restart', serviceName }, wispServiceNameRule(os));
    if (!identity.ok) throw new Error('unkeyable');
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE action_intents
           SET trigger_kind = 'wisp_assessment',
               assessment_autonomy = 'ask',
               assessment_autonomy_reason = 'grant_default',
               wisp_op_key = ${identity.opKey},
               wisp_effect_key = ${identity.effectKey}
         WHERE id = ${snapshot.id}::uuid`);
    });
  }
  const row = await readIntent(snapshot.id);
  expect(row.status).toBe('approved');
  expect(row.scopeDeviceId, 'the proposal targets the device').toBe(deviceId);
  expect(row.executionStartedAt).toBeNull();
  return snapshot.id;
}

async function readIntent(id: string) {
  const [row] = await sys(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

/** One check row, ingested `ageSeconds` ago (the session's wall clock, as the heartbeat's `DEFAULT now()` stores it). */
async function checkRow(
  s: Scenario,
  o: {
    os?: Os;
    name?: string;
    status: 'running' | 'stopped' | 'not_found' | 'error';
    ageSeconds?: number;
    watchType?: 'service' | 'process';
    /** The agent's local auto-restart outcome for this observation (unset: none attempted). */
    autoRestartSucceeded?: boolean;
  },
): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (${s.orgId}, ${s.devices[o.os ?? 'windows']}, ${o.watchType ?? 'service'}, ${o.name ?? 'Spooler'}, ${o.status},
            ${o.autoRestartSucceeded !== undefined}, ${o.autoRestartSucceeded ?? null}::boolean,
            CAST(now() - make_interval(secs => ${o.ageSeconds ?? 60}::double precision) AS timestamp))`);
}

async function outboxEvents(intentId: string): Promise<string[]> {
  const rows = await sys(() => db.select({ eventType: intentOutbox.eventType }).from(intentOutbox)
    .where(eq(intentOutbox.intentId, intentId)));
  return rows.map((r) => r.eventType).sort();
}

async function watchesFor(intentId: string) {
  return sys(() => db.select().from(aiAgentFixWatches).where(eq(aiAgentFixWatches.intentId, intentId)));
}

async function expectRefused(id: string, errorCode: 'wisp_service_running' | 'wisp_service_unconfirmed') {
  const row = await readIntent(id);
  expect({ status: row.status, errorCode: row.errorCode, dispatch: row.wispDispatch, executedAt: row.executedAt })
    .toEqual({ status: 'failed', errorCode, dispatch: 'not_dispatched', executedAt: null });
  expect(row.executionStartedAt, 'the refusal committed with its claim').not.toBeNull();
  expect(h.toolCalls, 'nothing was sent').toBe(0);
  expect(deriveConcernProposalState(row)).toBe('not_run');
  expect(await outboxEvents(id)).toContain('intent_failed');
  expect(await watchesFor(id)).toHaveLength(0);
  return row;
}

async function expectDispatched(id: string) {
  const row = await readIntent(id);
  expect({ status: row.status, errorCode: row.errorCode, dispatch: row.wispDispatch })
    .toEqual({ status: 'completed', errorCode: null, dispatch: 'dispatched' });
  expect(h.toolCalls).toBe(1);
  return row;
}

/** The SQLSTATE of a driver error, through any wrapping. */
function pgCode(err: unknown): string | undefined {
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Every message in an error's cause chain (the driver wraps the database's). */
function errorChainText(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) parts.push(String((e as { message?: unknown }).message ?? e));
  return parts.join(' <- ');
}

async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let s: Scenario;

beforeEach(async () => {
  h.toolCalls = 0;
  h.toolBarrier = null;
  h.reads = 0;
  h.readFault = null;
  h.revalidateFault = null;
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED', 'false');
  s = await seed();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ===========================================================================
// R1 — the lost claim
// ===========================================================================

describe('Wisp release — the claim (R1)', () => {
  runDb('a worker that loses the claim writes nothing', async () => {
    await checkRow(s, { status: 'stopped' });
    const id = await approvedWispRestart(s);

    let open!: () => void;
    h.toolBarrier = new Promise<void>((r) => { open = r; });
    // Worker A claims, passes the check, and is paused before its command is sent.
    const a = releaseApprovedIntent(id);
    for (let i = 0; h.toolCalls === 0; i += 1) {
      if (i > 300) throw new Error('worker A never reached dispatch');
      await new Promise((r) => setTimeout(r, 50));
    }
    const claimed = await readIntent(id);
    expect(claimed.status).toBe('executing');
    expect(h.reads).toBe(1);
    const outboxBefore = await outboxEvents(id);

    // The service is now running: a worker that read it would refuse.
    await checkRow(s, { status: 'running', ageSeconds: 0 });

    // Worker B loaded the same approved row; its claim loses.
    await releaseApprovedIntent(id);

    expect(h.reads, 'the losing worker read nothing').toBe(1);
    const after = await readIntent(id);
    expect({ status: after.status, errorCode: after.errorCode, dispatch: after.wispDispatch, changed: after.statusChangedAt })
      .toEqual({ status: 'executing', errorCode: null, dispatch: null, changed: claimed.statusChangedAt });
    expect(await outboxEvents(id), 'the losing worker wrote nothing').toEqual(outboxBefore);
    expect(h.toolCalls).toBe(1);

    open();
    await a;
    await expectDispatched(id);
  }, 60_000);

  runDb('the claim time is the database clock, not the worker clock', async () => {
    // Verification compares the claim time with check rows the database
    // stamped, so a worker whose clock is an hour ahead must not move it.
    await checkRow(s, { status: 'running' });
    const id = await approvedWispRestart(s);
    const workerNow = new Date(Date.now() + 60 * 60 * 1000);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(workerNow);
      await releaseApprovedIntent(id);
    } finally {
      vi.useRealTimers();
    }
    await expectRefused(id, 'wisp_service_running');
    const [drift] = (await getTestDb().execute(sql`
      SELECT abs(extract(epoch FROM (execution_started_at - now())))::float8 AS seconds
        FROM action_intents WHERE id = ${id}::uuid`)) as unknown as Array<{ seconds: number }>;
    expect(Number(drift!.seconds), 'execution_started_at is within seconds of the database now()').toBeLessThan(30);
  }, 60_000);
});

// ===========================================================================
// D6 — the three outcomes of the check
// ===========================================================================

describe('Wisp release — monitoring decides at release (D6, R4)', () => {
  runDb('stopped and fresh → dispatched, and a watch opened from the claimed row', async () => {
    await checkRow(s, { status: 'stopped' });
    const id = await approvedWispRestart(s);

    await releaseApprovedIntent(id);

    const row = await expectDispatched(id);
    expect(row.executionStartedAt, 'the claim time is on the row').not.toBeNull();
    const [watch, ...more] = await watchesFor(id);
    expect(more).toHaveLength(0);
    expect(watch).toMatchObject({
      orgId: s.orgId,
      deviceId: s.devices.windows,
      runId: s.runId,
      subjectKind: 'service_down',
      subjectKey: 'Spooler',
      sourceKind: 'intent',
      opKeys: [OP_KEY],
    });
  }, 60_000);

  runDb('a name over 200 characters opens a watch whose subject is the first 200 (the name graded stays the intent\'s)', async () => {
    const longName = `svc-${'x'.repeat(240)}`;
    await checkRow(s, { status: 'stopped', name: longName });
    const id = await approvedWispRestart(s, { serviceName: longName });

    await releaseApprovedIntent(id);

    await expectDispatched(id);
    const [watch] = await watchesFor(id);
    expect(watch!.subjectKey).toBe(longName.slice(0, 200));
    expect((await readIntent(id)).arguments).toMatchObject({ serviceName: longName });
  }, 60_000);

  runDb('running → wisp_service_running, nothing sent, card not_run, and the next proposal for the effect is a card', async () => {
    await checkRow(s, { status: 'running' });
    const id = await approvedWispRestart(s);

    // Control: while the approval is live it holds the effect (Task 4's guard).
    const runA = await newGrantedRun(s);
    const guarded = await proposeRestart(s, runA);
    expect(guarded.effectGuardedBy?.intentId).toBe(id);

    await releaseApprovedIntent(id);

    await expectRefused(id, 'wisp_service_running');
    expect(h.reads).toBe(1);
    // not_dispatched never holds: a new proposal for the same effect is its own card.
    const runB = await newGrantedRun(s);
    const next = await proposeRestart(s, runB);
    expect(next.effectGuardedBy).toBeUndefined();
    expect(next.status).toBe('pending_approval');
    expect(next.id).not.toBe(id);
  }, 60_000);

  const unconfirmed: Array<[string, (s: Scenario) => Promise<void>]> = [
    ['no check row at all', async () => {}],
    ['only a stale stopped row (older than 30 minutes)', async (sc) => { await checkRow(sc, { status: 'stopped', ageSeconds: 31 * 60 }); }],
    ['newest error (an older fresh stopped row beneath it)', async (sc) => {
      await checkRow(sc, { status: 'stopped', ageSeconds: 120 });
      await checkRow(sc, { status: 'error', ageSeconds: 30 });
    }],
    ['newest not_found (an older fresh stopped row beneath it)', async (sc) => {
      await checkRow(sc, { status: 'stopped', ageSeconds: 120 });
      await checkRow(sc, { status: 'not_found', ageSeconds: 30 });
    }],
    ['only a process watch of that name says stopped', async (sc) => {
      await checkRow(sc, { status: 'stopped', watchType: 'process' });
    }],
  ];
  for (const [title, arrange] of unconfirmed) {
    runDb(`${title} → wisp_service_unconfirmed, nothing sent`, async () => {
      await arrange(s);
      const id = await approvedWispRestart(s);
      await releaseApprovedIntent(id);
      await expectRefused(id, 'wisp_service_unconfirmed');
    }, 60_000);
  }

  runDb('a fresh stopped row the monitor already restarted (auto-restart succeeded) → wisp_service_unconfirmed, nothing sent', async () => {
    await checkRow(s, { status: 'stopped', autoRestartSucceeded: true });
    const id = await approvedWispRestart(s);
    await releaseApprovedIntent(id);
    await expectRefused(id, 'wisp_service_unconfirmed');
    const [commands] = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM device_commands WHERE device_id = ${s.devices.windows}`)) as unknown as Array<{ n: number }>;
    expect(commands!.n, 'no device command').toBe(0);
  }, 60_000);

  runDb('control: a fresh stopped row whose local auto-restart failed admits', async () => {
    await checkRow(s, { status: 'stopped', autoRestartSucceeded: false });
    const id = await approvedWispRestart(s);
    await releaseApprovedIntent(id);
    await expectDispatched(id);
  }, 60_000);

  runDb('the device is ephemeral → wisp_service_unconfirmed', async () => {
    await checkRow(s, { status: 'stopped' });
    const id = await approvedWispRestart(s);
    await getTestDb().update(devices).set({ isEphemeral: true }).where(eq(devices.id, s.devices.windows));
    await releaseApprovedIntent(id);
    await expectRefused(id, 'wisp_service_unconfirmed');
  }, 60_000);

  runDb('control: a non-Wisp restart keeps today\'s claim (no check read; sent with no check row)', async () => {
    const id = await approvedWispRestart(s, { wisp: false });
    await releaseApprovedIntent(id);
    const row = await readIntent(id);
    expect({ status: row.status, dispatch: row.wispDispatch }).toEqual({ status: 'completed', dispatch: null });
    expect(h.reads).toBe(0);
    expect(h.toolCalls).toBe(1);
  }, 60_000);
});

// ===========================================================================
// R6 — the platform name rule
// ===========================================================================

describe('Wisp release — the service-name rule (R6)', () => {
  runDb('a Windows device whose rows say SPOOLER admits a proposal of Spooler', async () => {
    await checkRow(s, { status: 'stopped', name: 'SPOOLER' });
    const id = await approvedWispRestart(s, { os: 'windows', serviceName: 'Spooler' });
    await releaseApprovedIntent(id);
    await expectDispatched(id);
  }, 60_000);

  runDb('a Windows row stored with surrounding spaces is the same service (a newer padded running row refuses)', async () => {
    await checkRow(s, { status: 'stopped', name: 'Spooler', ageSeconds: 120 });
    await checkRow(s, { status: 'running', name: ' Spooler ', ageSeconds: 30 });
    const id = await approvedWispRestart(s, { os: 'windows', serviceName: 'Spooler' });
    await releaseApprovedIntent(id);
    await expectRefused(id, 'wisp_service_running');
  }, 60_000);

  runDb('a Linux device whose rows say SPOOLER does not confirm a proposal of Spooler', async () => {
    await checkRow(s, { os: 'linux', status: 'stopped', name: 'SPOOLER' });
    const id = await approvedWispRestart(s, { os: 'linux', serviceName: 'Spooler' });
    await releaseApprovedIntent(id);
    await expectRefused(id, 'wisp_service_unconfirmed');
  }, 60_000);

  runDb('control: the Linux device with the exact name admits', async () => {
    await checkRow(s, { os: 'linux', status: 'stopped', name: 'Spooler' });
    const id = await approvedWispRestart(s, { os: 'linux', serviceName: 'Spooler' });
    await releaseApprovedIntent(id);
    await expectDispatched(id);
  }, 60_000);
});

// ===========================================================================
// R10 and crashes — nothing half-done
// ===========================================================================

describe('Wisp release — a fault leaves the approval intact (R10, Review Focus 4)', () => {
  runDb('telemetry read timeout leaves approved', async () => {
    await checkRow(s, { status: 'stopped' });
    const id = await approvedWispRestart(s);

    // A second connection holds the table so the read waits past its statement timeout.
    let unlock!: () => void;
    const gate = new Promise<void>((r) => { unlock = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE service_process_check_results IN ACCESS EXCLUSIVE MODE`);
      locked();
      await gate;
    });
    await isLocked;
    let failure: unknown;
    try {
      failure = await within(releaseApprovedIntent(id).then(() => null, (err: unknown) => err), 10_000, 'the bounded release');
    } finally {
      unlock();
      await holder;
    }
    expect(pgCode(failure), String(failure)).toBe('57014');

    const row = await readIntent(id);
    expect({ status: row.status, started: row.executionStartedAt, dispatch: row.wispDispatch })
      .toEqual({ status: 'approved', started: null, dispatch: null });
    expect(h.toolCalls).toBe(0);
    expect(await outboxEvents(id)).not.toContain('intent_failed');

    // The job's retry claims it again and decides.
    await releaseApprovedIntent(id);
    await expectDispatched(id);
  }, 60_000);

  runDb('a crash inside the claim transaction (the read) → approved', async () => {
    await checkRow(s, { status: 'stopped' });
    const id = await approvedWispRestart(s);
    h.readFault = new Error('worker died during the check');
    await expect(releaseApprovedIntent(id)).rejects.toBe(h.readFault);
    const row = await readIntent(id);
    expect({ status: row.status, started: row.executionStartedAt }).toEqual({ status: 'approved', started: null });
    expect(h.toolCalls).toBe(0);
  }, 60_000);

  runDb('a crash during the refusal write → approved (the claim and the refusal commit together or not at all)', async () => {
    await checkRow(s, { status: 'running' });
    const id = await approvedWispRestart(s);
    // The refusal's CAS has run; its outbox insert (the last write of the
    // refusal) fails, for this intent only.
    const fn = `wisp_release_test_fail_${randomUUID().replaceAll('-', '')}`;
    await getTestDb().execute(sql.raw(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.intent_id = '${id}'::uuid THEN RAISE EXCEPTION 'worker died during the refusal'; END IF;
        RETURN NEW;
      END $$`));
    await getTestDb().execute(sql.raw(`CREATE TRIGGER ${fn} BEFORE INSERT ON intent_outbox FOR EACH ROW EXECUTE FUNCTION ${fn}()`));
    try {
      const failure = await releaseApprovedIntent(id).then(() => null, (err: unknown) => err);
      expect(errorChainText(failure)).toMatch(/worker died during the refusal/);
    } finally {
      await getTestDb().execute(sql.raw(`DROP TRIGGER ${fn} ON intent_outbox`));
      await getTestDb().execute(sql.raw(`DROP FUNCTION ${fn}()`));
    }
    const row = await readIntent(id);
    expect({ status: row.status, started: row.executionStartedAt, errorCode: row.errorCode, dispatch: row.wispDispatch })
      .toEqual({ status: 'approved', started: null, errorCode: null, dispatch: null });
    expect(await outboxEvents(id)).not.toContain('intent_failed');
    expect(h.toolCalls).toBe(0);
  }, 60_000);

  runDb('a crash after a passing check → executing, then the reaper ends it indeterminate', async () => {
    await checkRow(s, { status: 'stopped' });
    const id = await approvedWispRestart(s);
    h.revalidateFault = new Error('worker died after the check');
    await expect(releaseApprovedIntent(id)).rejects.toBe(h.revalidateFault);
    const claimed = await readIntent(id);
    expect(claimed.status).toBe('executing');
    expect(claimed.executionStartedAt).not.toBeNull();

    await sys(() => db.execute(sql`
      UPDATE action_intents SET execution_started_at = now() - interval '30 minutes' WHERE id = ${id}::uuid`));
    expect(await sys(() => reapStaleExecutingWispIntents())).toBe(1);
    const row = await readIntent(id);
    expect({ status: row.status, errorCode: row.errorCode, dispatch: row.wispDispatch })
      .toEqual({ status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
  }, 60_000);
});

// ===========================================================================
// A pause before send: the claim is undone, so the expired row never held
// ===========================================================================

describe('Wisp release — a release paused before send holds nothing (wave map C7 "Guard")', () => {
  /** Test-only grant state move (superuser, triggers off); the release reads it through the real ceiling resolver. */
  async function setGrantPaused(sc: Scenario, paused: boolean): Promise<void> {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(paused
        ? sql`UPDATE wisp_grants SET status = 'paused', paused_reason = 'user_paused', paused_at = now() WHERE id = ${sc.grant.id}::uuid`
        : sql`UPDATE wisp_grants SET status = 'active', paused_reason = NULL, paused_at = NULL WHERE id = ${sc.grant.id}::uuid`);
    });
  }

  runDb('claimed, paused before dispatch (grant paused), expired by the lease reaper → the next proposal is a new card', async () => {
    await checkRow(s, { status: 'stopped' });
    const runA = await newGrantedRun(s);
    const id = await approvedWispRestart(s, { runId: runA });

    // The claim and the check pass; the release authority finds the grant paused and pauses the release.
    await setGrantPaused(s, true);
    await releaseApprovedIntent(id);
    expect(h.reads, 'the claim ran its check').toBe(1);
    expect(h.toolCalls, 'nothing was sent').toBe(0);
    expect((await readIntent(id)).status, 'the release paused back to approved').toBe('approved');

    // Nothing releases it before its lease ends; the lease reaper expires it.
    await sys(() => db.execute(sql`UPDATE action_intents SET release_by = now() - interval '1 minute' WHERE id = ${id}::uuid`));
    await sys(() => reapExpiredIntents());
    const expired = await readIntent(id);
    expect({ status: expired.status, dispatch: expired.wispDispatch, executedAt: expired.executedAt })
      .toEqual({ status: 'expired', dispatch: null, executedAt: null });

    await setGrantPaused(s, false);
    const runB = await newGrantedRun(s);
    const next = await proposeRestart(s, runB);
    expect(next.effectGuardedBy, 'an attempt that ended without sending anything holds nothing').toBeUndefined();
    expect(next.id).not.toBe(id);
    expect(next.status).toBe('pending_approval');
  }, 60_000);
});

// ===========================================================================
// Graduation (wave map C10 "Graduation (W02)"): the lane is credited by the
// watch's verdict, and only by `held`
// ===========================================================================

describe('Wisp release — the lane is credited only by the verdict (wave map C10 "Graduation (W02)")', () => {
  type Anchor = 'done' | 'rec' | 'due';

  /** done = the terminal transition's time; rec / due = the watch's recovery and due times. */
  function anchorSql(intentId: string, watchId: string, anchor: Anchor) {
    switch (anchor) {
      case 'done':
        return sql`(SELECT status_changed_at FROM action_intents WHERE id = ${intentId}::uuid)`;
      case 'rec':
        return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${watchId}::uuid)`;
      case 'due':
        return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${watchId}::uuid)`;
    }
  }

  /** One Spooler check row ingested `offsetSec` from an anchor, computed in SQL (the heartbeat's frame). */
  async function observed(intentId: string, watchId: string, status: 'running' | 'stopped', anchor: Anchor, offsetSec: number) {
    await getTestDb().execute(sql`
      INSERT INTO service_process_check_results
        (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
      VALUES (${s.orgId}, ${s.devices.windows}, 'service', 'Spooler', ${status}, false, NULL,
              CAST((${anchorSql(intentId, watchId, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp))`);
  }

  /**
   * Test-only time move (superuser, triggers off): the attempt, its watch and
   * the device's Spooler rows so far all happened `by` earlier, so the hold
   * window is over when phase two runs. Nobody waits real minutes.
   */
  async function backdateAttempt(intentId: string, watchId: string, by: string) {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE action_intents
           SET execution_started_at = execution_started_at - ${by}::interval,
               executed_at = executed_at - ${by}::interval,
               status_changed_at = status_changed_at - ${by}::interval,
               created_at = created_at - ${by}::interval
         WHERE id = ${intentId}::uuid`);
      await tx.execute(sql`UPDATE ai_agent_fix_watches SET created_at = created_at - ${by}::interval WHERE id = ${watchId}::uuid`);
      await tx.execute(sql`
        UPDATE service_process_check_results SET "timestamp" = "timestamp" - ${by}::interval
         WHERE device_id = ${s.devices.windows} AND name = 'Spooler'`);
    });
  }

  /** The fix-watch queue's real job body, as the worker runs it. */
  function fixWatchJob(phase: 'phase1' | 'phase2', watchId: string): Promise<void> {
    const job = { id: `test-${phase}-${watchId}`, name: FIX_WATCH_JOB_NAME, data: { phase, watchId } };
    return processFixWatchJob(job as unknown as Job<FixWatchQueueJobData>);
  }

  async function watchState(watchId: string): Promise<string> {
    const [row] = await sys(() => db.select({ state: aiAgentFixWatches.state }).from(aiAgentFixWatches)
      .where(eq(aiAgentFixWatches.id, watchId)));
    return row!.state;
  }

  /** The watch's verdict evidence rows (source id `<watchId>:<opKey>`). */
  async function verdictEvidence(watchId: string): Promise<string[]> {
    const rows = (await getTestDb().execute(sql`
      SELECT metric FROM ai_agent_op_evidence
       WHERE org_id = ${s.orgId} AND source_kind = 'watch' AND source_id LIKE ${`${watchId}%`}
       ORDER BY metric`)) as unknown as Array<{ metric: string }>;
    return rows.map((r) => r.metric);
  }

  /** Wisp's own lane for the restart, through the graduation read the trust report uses. */
  async function lane() {
    const graduation = await loadWispAssessmentGraduation(s.orgId, OP_KEY);
    expect(graduation, 'the org has a triage agent, so Wisp has a lane').not.toBeNull();
    return graduation!;
  }

  /**
   * An approved restart released through the real worker (the agent's answer:
   * completed), its watch opened by the release, and phase one run on two
   * monitor passes after the command. No verdict yet, so no credit yet.
   */
  async function releasedAndRecovered(): Promise<{ id: string; watchId: string }> {
    // The row that admits the release, five minutes before the claim.
    await checkRow(s, { status: 'stopped', ageSeconds: 300 });
    const id = await approvedWispRestart(s);
    await releaseApprovedIntent(id);
    await expectDispatched(id);
    const [watch, ...more] = await watchesFor(id);
    expect(more).toHaveLength(0);
    const watchId = watch!.id;
    expect(watch!.state).toBe('pending');
    const released = await lane();
    expect(released.assessmentVerified, 'no lane credit at release').toBe(0);

    await backdateAttempt(id, watchId, '4 hours');
    // Two running rows after the command, more than 30 s apart: the restart is observed.
    await observed(id, watchId, 'running', 'done', 1);
    await observed(id, watchId, 'running', 'done', 60);
    await fixWatchJob('phase1', watchId);
    expect(await watchState(watchId)).toBe('watching');

    expect((await readIntent(id)).wispVerification, 'no verdict yet').toBeNull();
    expect((await lane()).assessmentVerified, 'no lane credit before the verdict').toBe(0);
    expect(await verdictEvidence(watchId), 'no verdict evidence before the verdict').toEqual([]);
    return { id, watchId };
  }

  async function expectVerdict(id: string, watchId: string, watch: string, verification: string, evidence: string[]) {
    expect(await watchState(watchId)).toBe(watch);
    const row = await readIntent(id);
    expect({ verification: row.wispVerification, stamped: row.wispVerifiedAt !== null }).toEqual({ verification, stamped: true });
    expect(await verdictEvidence(watchId)).toEqual(evidence);
  }

  runDb('held: release, watch, phase one, phase two → the verdict is stamped; no lane credit without a proof', async () => {
    const { id, watchId } = await releasedAndRecovered();
    await observed(id, watchId, 'running', 'due', -300);
    await fixWatchJob('phase2', watchId);
    // W03a (plan D5): a held verdict alone earns no lane credit; credit needs
    // the proof read as well (wispCredit.integration.test.ts).
    expect((await lane()).assessmentVerified, 'a held verdict without a proof earns no credit').toBe(0);
    await expectVerdict(id, watchId, 'held_qualified', 'held', ['verified']);
  }, 60_000);

  runDb('did_not_hold: a stop inside the hold window → the verdict is stamped and the lane is not credited', async () => {
    const { id, watchId } = await releasedAndRecovered();
    await observed(id, watchId, 'stopped', 'rec', 1200);
    await observed(id, watchId, 'running', 'due', -300);
    await fixWatchJob('phase2', watchId);
    expect((await lane()).assessmentVerified, 'a fix that did not hold earns no credit').toBe(0);
    await expectVerdict(id, watchId, 'recurred', 'did_not_hold', ['recurred']);
  }, 60_000);

  runDb('unknown: no row near the due time → the verdict is stamped and the lane is not credited', async () => {
    const { id, watchId } = await releasedAndRecovered();
    // 55 minutes before due_at: too old to say the service was running at due_at.
    await observed(id, watchId, 'running', 'rec', 300);
    await fixWatchJob('phase2', watchId);
    expect((await lane()).assessmentVerified, 'an unknown outcome earns no credit').toBe(0);
    await expectVerdict(id, watchId, 'inconclusive', 'unknown', []);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// The guard's writer (Task 4), for "the next proposal is a card"
// ---------------------------------------------------------------------------

async function newGrantedRun(sc: Scenario): Promise<string> {
  const [run] = await sys(() => db.insert(aiAgentRuns).values({
    agentId: sc.agentId,
    orgId: sc.orgId,
    deviceId: null,
    triggerKind: 'schedule',
    dedupeKey: `wisp-release-next-${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: {
      schemaVersion: 1, agentId: sc.agentId, kind: 'triage', effective: effectivePolicyFields(), resolvedAt: new Date().toISOString(),
    } as never,
    profile: 'assessment',
    grantId: sc.grant.id,
    grantRevisionId: sc.grant.revisionId,
    status: 'running' as never,
  }).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

function proposeRestart(sc: Scenario, runId: string) {
  const deviceId = sc.devices.windows;
  return createActionIntent(agentAuth(sc, runId, null), {
    toolName: TOOL_NAME,
    input: { deviceId, action: 'restart', serviceName: 'Spooler' },
    source: 'ai_agent',
    orgId: sc.orgId,
    scope: { deviceId },
    reason: 'Wisp release test',
    wispAssessment: { level: 'ask', reason: 'grant_live:ask', ordinal: 0, concernId: null },
  });
}
