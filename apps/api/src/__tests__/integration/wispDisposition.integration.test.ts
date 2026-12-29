/**
 * #12956 W02 Task 6 (R2, R3; plan D4, wave map C7 "Disposition") — whether a
 * released Wisp attempt's command was sent, on real Postgres, through the real
 * release pipeline.
 *
 * Every case runs `releaseApprovedIntent` on an approved `wisp_assessment`
 * intent for `manage_services` and lets the REAL handler, `aiExecuteCommand`,
 * `executeCommand`, the command row, the claim, the release of an undelivered
 * claim and `waitForCommandResult` run. `executeTool` is never mocked. The
 * agent is simulated the way a real one is heard: its result frame goes through
 * the real agent WebSocket handler, whose terminal compare-and-set is
 * `commandAcceptsAgentResultCondition` (commandResultAcceptance.ts).
 *
 * Test doubles, each defaulting to the real implementation and overridden only
 * by the case that names it: the WebSocket push (`dispatchCommandToAgent`, no
 * agent socket exists in a test), the remote-tools policy decision, the
 * partner-trust decision at precheck and at claim, and the claim-time payload
 * refresh.
 *
 * The intent is created by the agent and approved through the real route, then
 * stamped with what a Wisp writer stamps at insert (`trigger_kind`, the
 * autonomy level and reason, the op and effect keys). Those columns are
 * immutable after insert, so the stamp goes through the superuser pool with
 * triggers suppressed for that one transaction; the CHECKs still apply. The
 * same approach as `aiAgentOpEvidence.integration.test.ts`.
 *
 * Asserted per case: the intent's terminal status, `error_code`,
 * `wisp_dispatch`, and the command row's state where one exists.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  /** The WebSocket push. `null` → the real relay. */
  push: null as null | ((agentId: string, frame: unknown) => Promise<{ status: string }>),
  pushCalls: 0,
  /** The remote-tools policy decision. `null` → the real check. */
  policy: null as null | ((deviceId: string, type: string) => Promise<unknown>),
  /** Precheck trust. `null` → the real gate. */
  precheckTrust: null as null | ((deviceId: string, type: string) => Promise<void>),
  /** Claim-time trust. `null` → the real gate. */
  claimTrust: null as null | ((type: string) => Promise<void>),
  /** Claim-time payload refresh. `null` → the real refresh. */
  refresh: null as null | (() => Promise<unknown>),
  /** The release worker's outer timeout for the tool, in ms. `null` → the real one. */
  toolTimeoutMs: null as null | number,
  /** The remediation core `remediate_vulnerability` calls. `null` → the real one. */
  remediate: null as null | (() => Promise<unknown>),
}));

vi.mock('../../services/agentCommandRelay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/agentCommandRelay')>();
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: never, opts?: never) => {
      h.pushCalls += 1;
      return h.push ? h.push(agentId, frame) : actual.dispatchCommandToAgent(agentId, frame, opts);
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
vi.mock('../../services/partnerTrust.commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/partnerTrust.commands')>();
  return {
    ...actual,
    assertDeviceExecuteAllowed: (deviceId: string, type: string, userId?: string | null) =>
      (h.precheckTrust ? h.precheckTrust(deviceId, type) : actual.assertDeviceExecuteAllowed(deviceId, type, userId)),
    createDeviceExecuteBatchGate: (deviceId: string, read: never) => {
      const real = actual.createDeviceExecuteBatchGate(deviceId, read);
      return (type: string, userId?: string | null) => (h.claimTrust ? h.claimTrust(type) : real(type, userId));
    },
  };
});
vi.mock('../../services/toolTimeouts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/toolTimeouts')>();
  return {
    ...actual,
    getToolTimeout: (toolName: string) => h.toolTimeoutMs ?? actual.getToolTimeout(toolName),
  };
});
vi.mock('../../services/vulnerabilityRemediation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/vulnerabilityRemediation')>();
  return {
    ...actual,
    remediateVulnerabilities: (...args: Parameters<typeof actual.remediateVulnerabilities>) =>
      (h.remediate ? h.remediate() : actual.remediateVulnerabilities(...args)) as ReturnType<typeof actual.remediateVulnerabilities>,
  };
});
vi.mock('../../services/commandDelivery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/commandDelivery')>();
  return {
    ...actual,
    refreshClaimedPayloadForPush: (...args: Parameters<typeof actual.refreshClaimedPayloadForPush>) =>
      (h.refresh ? h.refresh() : actual.refreshClaimedPayloadForPush(...args)) as ReturnType<typeof actual.refreshClaimedPayloadForPush>,
  };
});

import { db, systemDbAccessContext, withSystemDbAccessContext } from '../../db';
import { getTestDb } from './setup';
import {
  deriveConcernProposalState,
  deriveProposalVerification,
  isWispWatchableOpKey,
} from '@breeze/shared';
import {
  actionIntents,
  aiAgentFixWatches,
  aiAgentOpEvidence,
  aiAgentRuns,
  aiAgents,
  approvalRequests,
  deviceCommands,
  devices,
} from '../../db/schema';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { reapStaleExecutingIntents, reapStaleExecutingWispIntents, WispStaleReapError } from '../../jobs/intentExpiryReaper';
import { approvalRoutes } from '../../routes/approvals';
import { createAgentWsHandlers } from '../../routes/agentWs';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import { TrustDeniedError } from '../../services/partnerTrust.commands';
import { aiTools } from '../../services/aiTools';
import { withAuthDbAccessContext } from '../../middleware/auth';
import { createMemoryBlobStorage, setBlobStorageForTests } from '../../services/artifacts/blobStorage';
import type { DeviceCommandReport } from '../../services/commandQueue';
import { classifyWispDisposition } from '../../services/actionIntents/wispDisposition';
import { readWispOperationSuspension } from '../../services/wisp/operationSuspension';
import { loadWispTrustReport } from '../../services/wisp/trustReport';
import { findWispEffectHolder } from '../../services/actionIntents/wispEffectGuard';
import { wispEffectIdentity, wispOperationLockKey, wispServiceNameRule, type WispNameRule } from '../../services/wisp/effectIdentity';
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

const TOOL_NAME = 'manage_services';
const SERVICE_NAME = 'Spooler';
const OP_KEY = 'manage_services:restart';
/** MAX_RESULT_BYTES in the release worker is 64 KiB. */
const OVER_64_KIB = 70 * 1024;

function effectivePolicyFields() {
  return {
    enabled: true,
    mode: 'shadow' as const,
    model: null,
    toolAllowlist: [TOOL_NAME, 'execute_command', 'remediate_vulnerability'],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: {},
    triggers: {},
    recipients: { userIds: [], roleIds: [] },
    instructions: null,
    cooldownSeconds: 900,
  };
}

interface Scenario {
  partnerId: string;
  orgId: string;
  siteId: string;
  deviceId: string;
  agentWsId: string;
  agentId: string;
  runId: string;
  approver: { id: string; email: string; roleId: string };
}

/** Partner-baseline triage agent, an assessment run, one online device (Windows unless named), one eligible approver. */
async function seed(os: 'windows' | 'linux' = 'windows'): Promise<Scenario> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const creator = await createUser({ partnerId: partner.id, orgId: org.id, email: `creator-${randomUUID()}@disposition.test` });

  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [{ resource: 'devices', action: 'execute' }]);
  const approver = await createUser({ partnerId: partner.id, orgId: org.id, email: `approver-${randomUUID()}@disposition.test` });
  await assignUserToOrganization(approver.id, org.id, role.id);

  const unique = randomUUID().slice(0, 8);
  const agentWsId = `disposition-agent-${unique}`;
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: agentWsId,
    hostname: `disposition-host-${unique}`,
    osType: os,
    osVersion: os === 'windows' ? '11' : '22.04',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
    enrolledAt: new Date(),
  }).returning({ id: devices.id });

  const [agent] = await sys(() => db.insert(aiAgents).values({
    partnerId: partner.id, orgId: null, kind: 'triage', name: 'Disposition Triage',
    ...effectivePolicyFields(), createdBy: creator.id,
  }).returning({ id: aiAgents.id }));

  const [run] = await sys(() => db.insert(aiAgentRuns).values({
    agentId: agent!.id,
    orgId: org.id,
    deviceId: device!.id,
    triggerKind: 'alert',
    dedupeKey: `disposition-${randomUUID()}`,
    modeAtStart: 'shadow',
    profile: 'assessment',
    policySnapshot: {
      schemaVersion: 1, agentId: agent!.id, kind: 'triage', effective: effectivePolicyFields(), resolvedAt: new Date().toISOString(),
    } as never,
  }).returning({ id: aiAgentRuns.id }));

  return {
    partnerId: partner.id,
    orgId: org.id,
    siteId: site.id,
    deviceId: device!.id,
    agentWsId,
    agentId: agent!.id,
    runId: run!.id,
    approver: { id: approver.id, email: approver.email, roleId: role.id },
  };
}

function agentAuth(s: Scenario) {
  return buildAgentAuthContext(
    { id: s.agentId, orgId: null, partnerId: s.partnerId, name: 'Disposition Triage', kind: 'triage' },
    { id: s.runId, orgId: s.orgId, deviceId: s.deviceId, deviceSiteId: s.siteId },
    { id: s.orgId, partnerId: s.partnerId },
  );
}

/** The agent proposes a restart (or the call named); the approver approves through the real route. */
async function createApproved(s: Scenario, call?: { toolName: string; input: Record<string, unknown> }): Promise<string> {
  const snapshot = await createActionIntent(agentAuth(s), {
    toolName: call?.toolName ?? TOOL_NAME,
    input: call?.input ?? { deviceId: s.deviceId, action: 'restart', serviceName: SERVICE_NAME },
    source: 'ai_agent',
    // A Wisp proposal always names its device (the release check reads it).
    scope: { deviceId: s.deviceId },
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
  return snapshot.id;
}

/** What a Wisp writer stamps at insert. `legacy` leaves the keys NULL, as on a row written before this wave. */
async function stampWisp(
  intentId: string,
  o: { legacy?: boolean; call?: { toolName: string; input: Record<string, unknown> }; rule?: WispNameRule } = {},
): Promise<void> {
  const identity = o.call
    ? wispEffectIdentity(o.call.toolName, o.call.input, o.rule ?? 'case_insensitive')
    : wispEffectIdentity(TOOL_NAME, { deviceId: 'x', action: 'restart', serviceName: SERVICE_NAME }, 'case_insensitive');
  if (!identity.ok) throw new Error('unkeyable');
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents
         SET trigger_kind = 'wisp_assessment',
             assessment_autonomy = 'ask',
             assessment_autonomy_reason = 'grant_default',
             wisp_op_key = ${o.legacy ? null : identity.opKey},
             wisp_effect_key = ${o.legacy ? null : identity.effectKey}
       WHERE id = ${intentId}::uuid`);
  });
}

async function approvedWispIntent(s: Scenario, o: { legacy?: boolean } = {}): Promise<string> {
  const id = await createApproved(s);
  await stampWisp(id, o);
  // #12956 W02 Task 7 (plan D6): a Wisp restart is sent only when monitoring
  // shows the service stopped at release; this suite is about what happens
  // after it is sent, so the service is down (a fresh `stopped` check, UTC).
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
    VALUES (${s.orgId}, ${s.deviceId}, 'service', ${SERVICE_NAME}, 'stopped', (now() AT TIME ZONE 'UTC') - interval '1 minute')`);
  const row = await readIntent(id);
  expect(row.triggerKind).toBe('wisp_assessment');
  expect(row.status).toBe('approved');
  return id;
}

async function readIntent(id: string) {
  const [row] = await sys(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

async function commandsFor(deviceId: string) {
  return getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The restart command row once it is in `status`. */
function commandIn(s: Scenario, status: string, extra: (row: typeof deviceCommands.$inferSelect) => boolean = () => true) {
  return waitFor(async () => {
    const rows = await commandsFor(s.deviceId);
    return rows.find((r) => r.type === 'restart_service' && r.status === status && extra(r));
  }, `a restart_service row in ${status}`);
}

/** The agent's result frame through the real WebSocket handler (commandAcceptsAgentResultCondition). */
async function agentResult(s: Scenario, commandId: string, body: Record<string, unknown>): Promise<void> {
  const fakeWs = { send: () => {} } as unknown as Parameters<ReturnType<typeof createAgentWsHandlers>['onMessage']>[1];
  const handlers = createAgentWsHandlers(s.agentWsId, {
    agentId: s.agentWsId, siteId: s.siteId, installIncarnation: 1, deviceId: s.deviceId, orgId: s.orgId, partnerId: s.partnerId,
  });
  await handlers.onOpen({}, fakeWs);
  await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, ...body }) } as MessageEvent, fakeWs);
  await handlers.onClose({}, fakeWs);
}

async function expectTerminal(
  id: string,
  want: { status: 'completed' | 'failed'; errorCode: string | null; dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate' | null },
) {
  const row = await readIntent(id);
  expect({ status: row.status, errorCode: row.errorCode, dispatch: row.wispDispatch }).toEqual(want);
  return row;
}

let s: Scenario;

beforeEach(async () => {
  h.push = async () => ({ status: 'sent' });
  h.pushCalls = 0;
  h.policy = null;
  h.precheckTrust = null;
  h.claimTrust = null;
  h.refresh = null;
  h.toolTimeoutMs = null;
  h.remediate = null;
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  s = await seed();
});

afterEach(() => {
  vi.unstubAllEnvs();
  setBlobStorageForTests(null);
});

// ===========================================================================
// Refused before anything was sent → not_dispatched
// ===========================================================================

describe('Wisp disposition — refused before send', () => {
  runDb('the handler refuses on device access (device offline): refused_before_send → not_dispatched', async () => {
    const id = await approvedWispIntent(s);
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, s.deviceId));

    await releaseApprovedIntent(id);

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);

  runDb('a refusal before send stamps no executed_at: no `failed` evidence, and the org\'s promoted key is not demoted', async () => {
    const id = await approvedWispIntent(s);
    // The org holds the key unattended (an org override row carrying it), the
    // shape `demoteSupervisedKey` revokes on an attempted failure. Seeded after
    // the approval so it cannot change how the proposal was decided.
    const [orgAgent] = await sys(() => db.insert(aiAgents).values({
      orgId: s.orgId, partnerId: null, kind: 'triage', name: 'Disposition Triage',
      ...effectivePolicyFields(),
      actAssets: { supervisedActionKeys: [OP_KEY] },
      createdBy: s.approver.id,
    }).returning({ id: aiAgents.id }));
    await getTestDb().update(devices).set({ status: 'offline' }).where(eq(devices.id, s.deviceId));

    await releaseApprovedIntent(id);

    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    // Soft: each of the three is reported on its own.
    expect.soft(row.executedAt, 'nothing left the server: no attempt time').toBeNull();
    const evidence = await sys(() => db.select({ metric: aiAgentOpEvidence.metric }).from(aiAgentOpEvidence)
      .where(and(eq(aiAgentOpEvidence.orgId, s.orgId), eq(aiAgentOpEvidence.sourceId, id))));
    expect.soft(evidence.map((e) => e.metric), 'no failed (or any) evidence for an attempt never sent').toEqual([]);
    const [kept] = await sys(() => db.select({ actAssets: aiAgents.actAssets }).from(aiAgents)
      .where(eq(aiAgents.id, orgAgent!.id)));
    expect.soft(kept!.actAssets?.supervisedActionKeys, 'the promoted key survives').toEqual([OP_KEY]);
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);

  runDb('the remote-tools policy refuses in aiExecuteCommand: refused_before_send → not_dispatched', async () => {
    const id = await approvedWispIntent(s);
    h.policy = async () => ({ allowed: false, reason: 'disabled', error: 'REMOTE_TOOLS_DISABLED_BY_POLICY: disabled' });

    await releaseApprovedIntent(id);

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);

  runDb('the precheck refuses before a row exists (no commandId): no_row → not_dispatched', async () => {
    const id = await approvedWispIntent(s);
    h.precheckTrust = async (deviceId, type) => {
      throw new TrustDeniedError('trust_untrusted' as never, 'test', deviceId, type);
    };

    await releaseApprovedIntent(id);

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);

  runDb('a claim-time cancellation: refused_before_send → not_dispatched', async () => {
    const id = await approvedWispIntent(s);
    h.claimTrust = async (type) => {
      throw new TrustDeniedError('trust_untrusted' as never, 'test', s.deviceId, type);
    };

    await releaseApprovedIntent(id);

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    const [cmd] = await commandsFor(s.deviceId);
    expect(cmd!.status).toBe('cancelled');
    expect(h.pushCalls).toBe(0);
  }, 60_000);

  runDb('a payload-refresh refusal after the claim: refused_before_send → not_dispatched', async () => {
    const id = await approvedWispIntent(s);
    h.refresh = async () => ({ ok: false, refusal: 'delivery refused by the test' });

    await releaseApprovedIntent(id);

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    expect(h.pushCalls).toBe(0);
  }, 60_000);

  runDb('"Unknown action" (unreachable through release: the input schema rejects it first) reports refused_before_send', async () => {
    const reports: DeviceCommandReport[] = [];
    const auth = agentAuth(s);
    const out = await withAuthDbAccessContext(auth, () => aiTools.get(TOOL_NAME)!.handler(
      { deviceId: s.deviceId, action: 'bogus' },
      auth,
      { reportDeviceCommand: (r) => { reports.push(r); } },
    ));
    expect(JSON.parse(out)).toEqual({ error: 'Unknown action: bogus' });
    expect(reports).toEqual([{ provenance: 'refused_before_send', status: 'failed' }]);
    expect(classifyWispDisposition({ kind: 'tool_returned', toolName: TOOL_NAME, report: reports[0]!, returnedError: true }))
      .toEqual({ disposition: 'not_dispatched', status: 'failed', errorCode: 'tool_returned_error' });
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);
});

// ===========================================================================
// An accepted agent result → dispatched
// ===========================================================================

describe('Wisp disposition — the agent answered', () => {
  async function releaseWithAgentFrame(id: string, frame: Record<string, unknown>) {
    const release = releaseApprovedIntent(id);
    const cmd = await commandIn(s, 'sent');
    await agentResult(s, cmd.id, frame);
    await release;
    return cmd.id;
  }

  runDb('agent result completed → dispatched, intent completed', async () => {
    const id = await approvedWispIntent(s);
    await releaseWithAgentFrame(id, { status: 'completed', exitCode: 0, stdout: 'restarted' });
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'dispatched' });
  }, 60_000);

  runDb('agent result failed with an error → dispatched, adverse (intent failed)', async () => {
    const id = await approvedWispIntent(s);
    await releaseWithAgentFrame(id, { status: 'failed', exitCode: 1, error: 'service did not start' });
    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
  }, 60_000);

  runDb('stderr-only failure → dispatched, adverse (the model-facing string has no `error`)', async () => {
    const id = await approvedWispIntent(s);
    await releaseWithAgentFrame(id, { status: 'failed', exitCode: 1, stderr: 'Access is denied.' });
    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
    expect(row.result).not.toHaveProperty('error');
  }, 60_000);

  runDb('oversized failure → dispatched, adverse (the stored result is truncated)', async () => {
    const id = await approvedWispIntent(s);
    await releaseWithAgentFrame(id, { status: 'failed', exitCode: 1, error: 'failed', stdout: 'x'.repeat(OVER_64_KIB) });
    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
    expect(row.result).toEqual({ truncated: true });
  }, 60_000);

  runDb('captured result → classified from the report, not from the captured string', async () => {
    vi.stubEnv('BREEZE_AI_ARTIFACT_CAPTURE_ENABLED', 'true');
    setBlobStorageForTests(createMemoryBlobStorage());
    const id = await approvedWispIntent(s);
    // Over the 8,000-character capture threshold, under the 64 KiB store cap.
    await releaseWithAgentFrame(id, { status: 'failed', exitCode: 1, error: 'failed', stdout: 'y'.repeat(20_000) });
    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
    // The string the worker saw was replaced by capture: it holds no commandId
    // or provenance at its top level.
    const stored = row.result as Record<string, unknown>;
    expect(stored).not.toHaveProperty('provenance');
    expect(stored).not.toHaveProperty('commandId');
    expect(stored).toHaveProperty('artifact');
    expect(stored).toHaveProperty('compacted');
  }, 60_000);

  runDb('the outer tool timeout fires after the agent failure was reported (capture still storing) → the report decides: dispatched, adverse', async () => {
    vi.stubEnv('BREEZE_AI_ARTIFACT_CAPTURE_ENABLED', 'true');
    // The artifact store never answers until the case ends: capture is still
    // pending when the release worker's own timeout for the tool fires.
    let unblock!: () => void;
    const blocked = new Promise<void>((r) => { unblock = r; });
    const memory = createMemoryBlobStorage();
    let puts = 0;
    setBlobStorageForTests({ ...memory, put: async (input) => { puts += 1; await blocked; return memory.put(input); } });
    h.toolTimeoutMs = 8_000;
    try {
      const id = await approvedWispIntent(s);
      const release = releaseApprovedIntent(id);
      const cmd = await commandIn(s, 'sent');
      // Over the capture threshold: the handler reports the failure, then capture starts.
      await agentResult(s, cmd.id, { status: 'failed', exitCode: 1, stderr: 'z'.repeat(20_000) });
      await release;
      expect(puts, 'capture was storing when the timeout fired').toBe(1);

      await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
      const adverse = await sys(() => readWispOperationSuspension(s.orgId, OP_KEY));
      expect(adverse.map((a) => ({ intentId: a.intentId, kind: a.kind }))).toEqual([{ intentId: id, kind: 'failed' }]);
    } finally {
      unblock();
    }
  }, 60_000);

  runDb('released claim then late agent failure → dispatched, adverse, while device_commands.executed_at is NULL', async () => {
    const id = await approvedWispIntent(s);
    h.push = async () => ({ status: 'offline' });
    const release = releaseApprovedIntent(id);
    // Every push attempt answered offline; the claim is released back to pending.
    const cmd = await commandIn(s, 'pending', () => h.pushCalls >= 3);
    expect(cmd.executedAt).toBeNull();
    await agentResult(s, cmd.id, { status: 'failed', exitCode: 1, error: 'service did not start' });
    await release;

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
    const [after] = await commandsFor(s.deviceId);
    expect(after!.status).toBe('failed');
    expect(after!.executedAt, 'nothing on the row says it was delivered').toBeNull();
  }, 60_000);

  runDb('an agent-reported timeout is stored as an agent failure (ingest collapses it) → dispatched, adverse', async () => {
    const id = await approvedWispIntent(s);
    await releaseWithAgentFrame(id, { status: 'timeout', exitCode: 1 });
    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
  }, 60_000);
});

// ===========================================================================
// Anything ambiguous → indeterminate
// ===========================================================================

describe('Wisp disposition — ambiguous outcomes', () => {
  runDb('server timeout after delivery (the stale reaper marker) → indeterminate', async () => {
    const id = await approvedWispIntent(s);
    const release = releaseApprovedIntent(id);
    const cmd = await commandIn(s, 'sent');
    // Exactly what staleCommandReaper writes: a server marker, reopenable by a late agent result.
    await getTestDb().update(deviceCommands).set({
      status: 'failed',
      completedAt: new Date(),
      result: { status: 'timeout', error: 'Command expired', timedOutBy: 'server' },
    }).where(and(eq(deviceCommands.id, cmd.id), eq(deviceCommands.status, 'sent')));
    await release;
    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'indeterminate' });
  }, 60_000);

  runDb('cancelled after a send attempt → indeterminate', async () => {
    const id = await approvedWispIntent(s);
    h.push = async () => ({ status: 'offline' });
    const release = releaseApprovedIntent(id);
    const cmd = await commandIn(s, 'pending', () => h.pushCalls >= 3);
    // A server cancel writer (the device-decommission shape) on the released row.
    await getTestDb().update(deviceCommands).set({
      status: 'cancelled',
      completedAt: new Date(),
      result: { status: 'cancelled', reason: 'device_decommissioned' },
    }).where(and(eq(deviceCommands.id, cmd.id), eq(deviceCommands.status, 'pending')));
    await release;
    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'indeterminate' });
  }, 60_000);

  runDb('undelivered send: every push offline, the claim released, no answer by the wait deadline → indeterminate', async () => {
    const id = await approvedWispIntent(s);
    h.push = async () => ({ status: 'offline' });
    // The tool's own 30 s wait runs out; waitForCommandResult writes the server timeout marker.
    await releaseApprovedIntent(id);
    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'indeterminate' });
    const [cmd] = await commandsFor(s.deviceId);
    expect(cmd!.status).toBe('failed');
    expect((cmd!.result as Record<string, unknown>).timedOutBy).toBe('server');
    expect(h.pushCalls).toBe(3);
  }, 90_000);

  runDb('the handler threw before it reported → execution_error, indeterminate', async () => {
    const id = await approvedWispIntent(s);
    h.policy = async () => { throw new Error('policy lookup exploded'); };
    await releaseApprovedIntent(id);
    await expectTerminal(id, { status: 'failed', errorCode: 'execution_error', dispatch: 'indeterminate' });
  }, 60_000);

  runDb('reaper execution_lost on a Wisp attempt → indeterminate', async () => {
    const id = await approvedWispIntent(s);
    await sys(() => db.execute(sql`
      UPDATE action_intents SET status = 'executing', execution_started_at = now() - interval '30 minutes'
       WHERE id = ${id}::uuid`));
    // The general pass leaves Wisp rows to the Wisp pass, which takes the operation lock first.
    await sys(() => reapStaleExecutingIntents());
    expect((await readIntent(id)).status).toBe('executing');
    expect(await sys(() => reapStaleExecutingWispIntents())).toBe(1);
    await expectTerminal(id, { status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
  }, 60_000);
});

// ===========================================================================
// The operation lock, legacy rows, and the non-Wisp control
// ===========================================================================

describe('Wisp disposition — lock, legacy row, control', () => {
  /** Hold `wisp-operation:<org>:<op>` on another connection until `release()`. */
  async function holdOperationLock(orgId: string) {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(orgId, OP_KEY)}, 0))`);
      locked();
      await gate;
    });
    await isLocked;
    return { release: async () => { release(); await holder; } };
  }

  runDb('the claim and the terminal write each wait for the operation lock before their CAS', async () => {
    const id = await approvedWispIntent(s);
    // #12956 W03b (B10): the claim takes the operation lock before its
    // approved -> executing CAS, so while the lock is held nothing is claimed or sent.
    const claimLock = await holdOperationLock(s.orgId);
    let release: Promise<void> | null = null;
    try {
      release = releaseApprovedIntent(id);
      await new Promise((r) => setTimeout(r, 1_500));
      expect((await readIntent(id)).status, 'the claim waits on the operation lock').toBe('approved');
      expect(await commandsFor(s.deviceId)).toEqual([]);
    } finally {
      await claimLock.release();
    }
    const cmd = await commandIn(s, 'sent');
    const lock = await holdOperationLock(s.orgId);
    try {
      await agentResult(s, cmd.id, { status: 'completed', exitCode: 0, stdout: 'restarted' });
      // The command is answered and the tool has returned; the CAS waits on the lock.
      await waitFor(async () => (await commandsFor(s.deviceId))[0]?.status === 'completed', 'the command row completed');
      await new Promise((r) => setTimeout(r, 1_500));
      expect((await readIntent(id)).status).toBe('executing');
    } finally {
      await lock.release();
    }
    await release;
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'dispatched' });
  }, 60_000);

  runDb('the reaper holds one operation lock at a time: a busy operation is left for the next pass, the others are reaped', async () => {
    const other = await seed();
    const a = await approvedWispIntent(s);
    const b = await approvedWispIntent(other);
    for (const id of [a, b]) {
      await sys(() => db.execute(sql`
        UPDATE action_intents SET status = 'executing', execution_started_at = now() - interval '30 minutes'
         WHERE id = ${id}::uuid`));
    }
    // Org B's operation is busy (a release worker or an acknowledgement holds its lock).
    const lockB = await holdOperationLock(other.orgId);
    const reap = sys(() => reapStaleExecutingWispIntents());
    try {
      const outcome = await Promise.race([
        reap.then(() => 'returned' as const),
        new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), 5_000)),
      ]);
      expect(outcome, 'the pass returns while org B\'s operation lock is held').toBe('returned');
      expect(await reap).toBe(1);
      await expectTerminal(a, { status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
      // The lock comes before the CAS: the busy operation's row is untouched.
      expect((await readIntent(b)).status).toBe('executing');
    } finally {
      await lockB.release();
      await reap.catch(() => undefined);
    }
    // The next pass reaps it.
    expect(await sys(() => reapStaleExecutingWispIntents())).toBe(1);
    await expectTerminal(b, { status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
  }, 60_000);

  runDb('a group that fails is reported, and the groups after it are still reaped in the same pass', async () => {
    const other = await seed();
    const a = await approvedWispIntent(s);
    const b = await approvedWispIntent(other);
    for (const id of [a, b]) {
      await sys(() => db.execute(sql`
        UPDATE action_intents SET status = 'executing', execution_started_at = now() - interval '30 minutes'
         WHERE id = ${id}::uuid`));
    }
    // Groups run in lock-key order, the same order every pass: the one that
    // fails is the FIRST, so a pass that stopped at it would starve the other.
    const keyOf = (orgId: string) => wispOperationLockKey(orgId, OP_KEY);
    const [failing, later] = keyOf(s.orgId) < keyOf(other.orgId) ? [a, b] : [b, a];
    // A write inside the failing group's transaction (its outbox row) raises.
    const fn = `test_fail_outbox_${randomUUID().replace(/-/g, '')}`;
    await getTestDb().execute(sql.raw(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.intent_id = '${failing}'::uuid THEN RAISE EXCEPTION 'injected outbox failure'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${fn} BEFORE INSERT ON intent_outbox FOR EACH ROW EXECUTE FUNCTION ${fn}();`));
    let outcome: { reaped: number } | { error: unknown };
    try {
      outcome = await sys(() => reapStaleExecutingWispIntents()).then(
        (reaped) => ({ reaped }),
        (error: unknown) => ({ error }),
      );
    } finally {
      await getTestDb().execute(sql.raw(`DROP TRIGGER ${fn} ON intent_outbox; DROP FUNCTION ${fn}();`));
    }
    await expectTerminal(later, { status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
    // The failed group rolled back whole: its row is untouched for the next pass.
    expect((await readIntent(failing)).status).toBe('executing');
    // The pass does not return as if it were clean: it rejects, naming the group.
    expect('error' in outcome, 'the pass reports the failed group').toBe(true);
    const error = (outcome as { error: unknown }).error;
    expect(error).toBeInstanceOf(WispStaleReapError);
    expect((error as WispStaleReapError).reaped).toBe(1);
    expect((error as WispStaleReapError).failures.map((f) => ({ lockKey: f.lockKey, intentIds: f.intentIds })))
      .toEqual([{ lockKey: keyOf(failing === a ? s.orgId : other.orgId), intentIds: [failing] }]);
    // The next pass reaps it.
    expect(await sys(() => reapStaleExecutingWispIntents())).toBe(1);
    await expectTerminal(failing, { status: 'failed', errorCode: 'execution_lost', dispatch: 'indeterminate' });
  }, 60_000);

  runDb('a legacy Wisp row (no stored op key) is locked and classified the same way', async () => {
    const id = await approvedWispIntent(s, { legacy: true });
    expect((await readIntent(id)).wispOpKey).toBeNull();
    const release = releaseApprovedIntent(id);
    const cmd = await commandIn(s, 'sent');
    await agentResult(s, cmd.id, { status: 'failed', exitCode: 1, stderr: 'Access is denied.' });
    await release;
    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
  }, 60_000);

  runDb('control: a non-Wisp intent records no disposition and keeps today\'s classification', async () => {
    const id = await createApproved(s);
    const release = releaseApprovedIntent(id);
    const cmd = await commandIn(s, 'sent');
    await agentResult(s, cmd.id, { status: 'failed', exitCode: 1, stderr: 'Access is denied.' });
    await release;
    // Unchanged for every non-Wisp row: the string heuristic still reads this as a completion.
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: null });
  }, 60_000);
});

// ===========================================================================
// #12956 W02 review A1, A2/B5: the name that is sent, and every device tool
// ===========================================================================

type Call = { toolName: string; input: Record<string, unknown> };

/** An approved Wisp intent for `call`, keyed under the device's rule, with no check row. */
async function approvedWispCall(sc: Scenario, call: Call, os: 'windows' | 'linux'): Promise<string> {
  const id = await createApproved(sc, call);
  await stampWisp(id, { call, rule: wispServiceNameRule(os) });
  return id;
}

/** A fresh `stopped` service check row stored under `name` (what the monitor was configured with). */
async function stoppedRow(sc: Scenario, name: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
    VALUES (${sc.orgId}, ${sc.deviceId}, 'service', ${name}, 'stopped', (now() AT TIME ZONE 'UTC') - interval '1 minute')`);
}

/**
 * Releases `id`. When a command row reaches `sent`, answers it with `frame` and
 * returns the row as it was sent (its payload is what the agent received);
 * null when the release ended without sending anything.
 */
async function releaseAndAnswer(sc: Scenario, id: string, frame: Record<string, unknown>) {
  const release = releaseApprovedIntent(id);
  let done = false;
  void release.finally(() => { done = true; });
  for (;;) {
    const sent = (await commandsFor(sc.deviceId)).find((r) => r.status === 'sent');
    if (sent) {
      await agentResult(sc, sent.id, frame);
      await release;
      return sent;
    }
    if (done) {
      await release;
      return null;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

const sentName = (row: { payload: unknown } | null) => (row?.payload as { name?: unknown } | null | undefined)?.name;

describe('Wisp release — the name sent is the name the release check read (A1)', () => {
  runDb('Linux `nginx.service`: the check reads `nginx`, and the agent receives `nginx`', async () => {
    const sc = await seed('linux');
    const call = { toolName: TOOL_NAME, input: { deviceId: sc.deviceId, action: 'restart', serviceName: 'nginx.service' } };
    const id = await approvedWispCall(sc, call, 'linux');
    await stoppedRow(sc, 'nginx');

    const sent = await releaseAndAnswer(sc, id, { status: 'completed', exitCode: 0 });

    expect(sentName(sent)).toBe('nginx');
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'dispatched' });
  }, 60_000);

  runDb('Linux `nginx.service` against a monitor configured as `nginx.service`: one service, the agent receives `nginx`', async () => {
    const sc = await seed('linux');
    const call = { toolName: TOOL_NAME, input: { deviceId: sc.deviceId, action: 'restart', serviceName: 'nginx.service' } };
    const id = await approvedWispCall(sc, call, 'linux');
    await stoppedRow(sc, 'nginx.service');

    const sent = await releaseAndAnswer(sc, id, { status: 'completed', exitCode: 0 });

    expect(sentName(sent)).toBe('nginx');
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'dispatched' });
  }, 60_000);

  runDb('Windows `" Spooler "`: the check reads `Spooler`, and the agent receives `Spooler`', async () => {
    const call = { toolName: TOOL_NAME, input: { deviceId: s.deviceId, action: 'restart', serviceName: ' Spooler ' } };
    const id = await approvedWispCall(s, call, 'windows');
    await stoppedRow(s, 'Spooler');

    const sent = await releaseAndAnswer(s, id, { status: 'completed', exitCode: 0 });

    expect(sentName(sent)).toBe('Spooler');
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'dispatched' });
  }, 60_000);

  runDb('Linux `backup.timer` (a row approved before the creation refusal): nothing is sent, not adverse', async () => {
    const sc = await seed('linux');
    const call = { toolName: TOOL_NAME, input: { deviceId: sc.deviceId, action: 'restart', serviceName: 'backup.timer' } };
    const id = await approvedWispCall(sc, call, 'linux');
    await stoppedRow(sc, 'backup.timer');

    const sent = await releaseAndAnswer(sc, id, { status: 'completed', exitCode: 0 });

    expect(sent).toBeNull();
    await expectTerminal(id, { status: 'failed', errorCode: 'wisp_service_unconfirmed', dispatch: 'not_dispatched' });
    expect(await commandsFor(sc.deviceId)).toHaveLength(0);
  }, 60_000);
});

describe('Wisp disposition — every device-command tool a Wisp intent can carry (A2, B5)', () => {
  const restartCall = (deviceId: string): Call => ({
    toolName: 'execute_command',
    input: { deviceId, commandType: 'restart_service', payload: { name: SERVICE_NAME } },
  });

  runDb('execute_command restart_service with a stderr-only agent failure → dispatched, adverse (never completed)', async () => {
    const id = await approvedWispCall(s, restartCall(s.deviceId), 'windows');

    const sent = await releaseAndAnswer(s, id, { status: 'failed', exitCode: 1, stderr: 'Access is denied.' });

    expect(sent).not.toBeNull();
    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'dispatched' });
    expect(row.result).not.toHaveProperty('error');
  }, 60_000);

  runDb('execute_command restart_service answered completed → dispatched, completed', async () => {
    const id = await approvedWispCall(s, restartCall(s.deviceId), 'windows');

    const sent = await releaseAndAnswer(s, id, { status: 'completed', exitCode: 0 });

    expect(sent).not.toBeNull();
    await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'dispatched' });
  }, 60_000);

  runDb('execute_command refused by the remote-tools policy before a row exists → not_dispatched', async () => {
    const id = await approvedWispCall(s, restartCall(s.deviceId), 'windows');
    h.policy = async () => ({ allowed: false, reason: 'disabled', error: 'REMOTE_TOOLS_DISABLED_BY_POLICY: disabled' });

    await releaseApprovedIntent(id);

    await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);
});

// Item 1 of the owner decisions on PR #13012: a tool that queues work and
// returns without waiting (`WISP_DEVICE_WORK_QUEUEING_TOOLS`). The real
// `remediate_vulnerability` handler runs; only the remediation core it calls
// is replaced (`h.remediate`), since queueing an install needs a catalogue,
// findings and approved patches this suite does not seed.
describe('Wisp disposition — a tool that queues work and does not wait (remediate_vulnerability)', () => {
  const remediateCall = (deviceId: string): Call => ({
    toolName: 'remediate_vulnerability',
    input: { deviceId, deviceVulnerabilityIds: [randomUUID()] },
  });

  runDb('returned without an error → completed / indeterminate: a done card, counted done and indeterminate, holds the effect, never adverse', async () => {
    h.remediate = async () => ({ scheduled: 1, installs: 1, alreadyQueued: [], skipped: [] });
    const id = await approvedWispCall(s, remediateCall(s.deviceId), 'windows');

    await releaseApprovedIntent(id);

    const row = await expectTerminal(id, { status: 'completed', errorCode: null, dispatch: 'indeterminate' });
    expect(row.wispOpKey).toBe('remediate_vulnerability');
    expect(h.pushCalls).toBe(0);

    // The card (C8): done; the operation is not watched and no watch was opened → not_checked.
    expect(await getTestDb().select({ id: aiAgentFixWatches.id }).from(aiAgentFixWatches)
      .where(eq(aiAgentFixWatches.intentId, id))).toHaveLength(0);
    const state = deriveConcernProposalState({ status: row.status, errorCode: row.errorCode });
    expect(state).toBe('done');
    expect(deriveProposalVerification({
      state, verdict: row.wispVerification, watchState: null, watchable: isWispWatchableOpKey(row.wispOpKey!),
    })).toBe('not_checked');

    // The trust report: in done AND in indeterminate, never in failed.
    const report = await sys(() => loadWispTrustReport(s.orgId, 30, undefined, { access: systemDbAccessContext() }));
    const op = report.operations.find((o) => o.opKey === 'remediate_vulnerability');
    expect(op?.counts).toMatchObject({ proposed: 1, done: 1, indeterminate: 1, failed: 0, notChecked: 1 });
    expect(op?.adverseCount).toBe(0);

    // The effect guard: a possibly sent attempt with no verdict and no watch holds the effect.
    expect(await sys(() => findWispEffectHolder({
      orgId: s.orgId, deviceId: s.deviceId, effectKey: row.wispEffectKey!, rule: 'case_insensitive', newIsRecordOnly: false,
    }))).toEqual({ intentId: id, status: 'completed' });

    // Suspension: never adverse.
    expect(await sys(() => readWispOperationSuspension(s.orgId, 'remediate_vulnerability'))).toEqual([]);
  }, 60_000);

  runDb('returned an error → failed / indeterminate, not adverse', async () => {
    h.remediate = async () => { throw new Error('queue unavailable'); };
    const id = await approvedWispCall(s, remediateCall(s.deviceId), 'windows');

    await releaseApprovedIntent(id);

    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'indeterminate' });
    expect(row.result).toHaveProperty('error');
    expect(await sys(() => readWispOperationSuspension(s.orgId, 'remediate_vulnerability'))).toEqual([]);
  }, 60_000);

  // #13017: every finding was skipped before a command row existed.
  runDb('scheduled nothing: failed / not_dispatched, with no attempt time and no command row', async () => {
    const call = remediateCall(s.deviceId);
    const [findingId] = call.input.deviceVulnerabilityIds as string[];
    h.remediate = async () => ({
      scheduled: 0, installs: 0, alreadyQueued: [], skipped: [{ id: findingId!, reason: 'patch_not_approved' }],
    });
    const id = await approvedWispCall(s, call, 'windows');

    await releaseApprovedIntent(id);

    const row = await expectTerminal(id, { status: 'failed', errorCode: 'tool_returned_error', dispatch: 'not_dispatched' });
    expect(row.executedAt).toBeNull();
    expect(row.result).toHaveProperty('error');
    expect(await commandsFor(s.deviceId)).toHaveLength(0);
  }, 60_000);
});
