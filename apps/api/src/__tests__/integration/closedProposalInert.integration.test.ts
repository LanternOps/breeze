/**
 * #12956 W01 Task 13 — a closed Wisp proposal is inert on every path that can
 * change an action intent's status (wave map C1, "The proof: every path that
 * changes an intent's status", and Review Focus 5).
 *
 * A closed proposal is one `action_intents` row that is terminal from its
 * first write: `status 'cancelled'`, `error_code` `wisp_record_only` or
 * `wisp_refused:<code>`, `policy_decision_state 'human_required'`, and no
 * `approval_requests`, `intent_outbox` or `ai_unattended_exposure` row. Every
 * row here is seeded through the REAL writers — `createActionIntent(...,
 * { wispAssessment: { level: 'record_only' } })` and `recordRefusedProposal` —
 * under the `ai_agent` principal of a granted assessment run, never a raw
 * insert, so the test sees exactly what production stores.
 *
 * One fixture per `it`: each case seeds its own closed row (and, where the
 * path needs one, its own forged child row), snapshots the row's lifecycle
 * columns and its child-row counts AFTER seeding, calls exactly one path, and
 * asserts nothing moved. A path that refuses is fine as long as nothing moved;
 * each refusal is pinned to its expected shape so a fixture crash cannot pass
 * as "inert".
 *
 * More cases pin C1 rows 5-6 on non-Wisp agent intents (the deferred
 * fan-out CAS requires pending_approval): an intent cancelled or expired while
 * still `unattempted` gets no cards from a flag-off `attemptPolicyDecision`,
 * and a pending one redelivered twice fans out exactly once. Those fixtures
 * have an eligible approver, so a lost status predicate would show up as
 * approval rows. The zero-approver cases cover the other half: with nobody
 * eligible, a lost status predicate would reach the no-approver cancel, which
 * rewrites status and error_code and publishes intent_cancelled.
 *
 * `revokeIntentsForSubject` and `cancelOpenFlowRunIntents` are structurally
 * unreachable for a Wisp row: their selection excludes it (no binding, no
 * flow run), and their status predicates are pinned by
 * actionIntentStatusWriters.contract.test.ts. Their cases here only show the
 * call leaves the closed row alone.
 *
 * `bumpPlanRevisionInTx` and the task-dispatch claims need a task-linked
 * intent, which a Wisp proposal never is (`action_intents_task_link_chk`);
 * the static inventory (actionIntentStatusWriters.contract.test.ts) covers
 * them.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, count, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  aiUnattendedExposure,
  approvalRequests,
  devices,
  intentOutbox,
  organizationUsers,
  userNotifications,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import type { ActionIntentStatus } from '../../db/schema/actionIntents';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import {
  cancelActionIntent,
  createActionIntent,
  runDeferredHumanFanout,
  transitionIntent,
} from '../../services/actionIntents/intentService';
import { recordRefusedProposal } from '../../services/actionIntents/closedProposal';
import { attemptPolicyDecision } from '../../services/actionIntents/policyDecide';
import { revokeIntentsForSubject } from '../../services/actionIntents/revokeIntentsForSubject';
import { closeOutUndecidedIntent } from '../../services/actionIntents/intentExpiry';
import { canonicalizeArguments, computeArgumentDigest } from '../../services/actionIntents/canonicalize';
import { denyIntentForProposal } from '../../services/scriptProposals/intentLink';
import { cancelOpenFlowRunIntents } from '../../services/flows/versions';
import { casIntentApprovedToCancelled, casIntentApprovedToExecuting } from '../../services/flows/intentClaimStore';
import { _resetAiKillStateCacheForTest, bumpAiKillState } from '../../services/aiKillState';
import { processIntentReleaseJob, releaseApprovedIntent } from '../../jobs/intentReleaseWorker';
import { decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { bindAttempt, deliverWispUnattended, withdrawWispAttempt } from '../../services/wisp/unattendedDelivery';
import { armActing } from './wispUnattendedFixtures';
import { reapExpiredIntents, reapStaleExecutingIntents } from '../../jobs/intentExpiryReaper';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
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
const SERVICE_NAME = 'spooler';
const POLICY_DECIDE_FLAG = 'BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED';

const ALL_STATUSES: readonly ActionIntentStatus[] = [
  'pending_approval', 'approved', 'executing', 'completed', 'failed', 'rejected', 'expired', 'cancelled',
];
const LIVE_STATUSES: readonly ActionIntentStatus[] = ['pending_approval', 'approved', 'executing'];

/** Shadow mode, manage_services allowlisted: the agent proposes, never acts unilaterally. */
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

interface Fixture {
  partner: { id: string };
  org: { id: string };
  site: { id: string };
  device: { id: string; hostname: string };
  agent: { id: string; name: string };
  grantId: string;
  /** The granted assessment run every closed proposal is stored under. */
  assessmentRun: { id: string };
  /** An ordinary (non-Wisp) device-bound alert run, for the C1 rows 5-6 cases. */
  alertRun: { id: string };
  /** Org member with devices:execute + approvals:decide and no site restriction: an eligible approver. */
  approver: { id: string; email: string };
  approverRoleId: string;
}

async function seedFixture(): Promise<Fixture> {
  const adminDb = getTestDb() as any;
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });

  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [
    { resource: 'devices', action: 'execute' },
    { resource: 'approvals', action: 'decide' },
  ]);
  const approver = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `approver-${randomUUID()}@closed-proposal.test`,
  });
  await assignUserToOrganization(approver.id, org.id, role.id);

  const unique = randomUUID().slice(0, 8);
  const hostname = `closed-proposal-host-${unique}`;
  const [device] = await adminDb
    .insert(devices)
    .values({
      orgId: org.id,
      siteId: site.id,
      agentId: `closed-proposal-agent-${unique}`,
      hostname,
      osType: 'linux',
      osVersion: '22.04',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
    })
    .returning();

  const seeded = await sys(async () => {
    const [grant] = await db.insert(wispGrants).values({
      partnerId: partner.id,
      orgId: null,
      grantorUserId: approver.id,
      status: 'active',
      expiresAt: new Date(Date.now() + 30 * DAY),
    }).returning({ id: wispGrants.id });
    const [revision] = await db.insert(wispGrantRevisions).values({
      grantId: grant!.id,
      partnerId: partner.id,
      revision: 1,
      ceilingSnapshot: {
        version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [org.id], siteIds: null, toolAllowlist: null, deniedTools: [],
      },
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: revision!.id }).where(eq(wispGrants.id, grant!.id));

    // PARTNER-owned baseline agent (orgId NULL), the shape resolveEffectiveAgent requires.
    const [agent] = await db.insert(aiAgents).values({
      partnerId: partner.id,
      orgId: null,
      kind: 'triage',
      name: 'Wisp Assessment',
      ...effectivePolicyFields(),
      createdBy: approver.id,
    }).returning();

    const snapshot = {
      schemaVersion: 1,
      agentId: agent!.id,
      kind: 'triage',
      effective: effectivePolicyFields(),
      resolvedAt: new Date().toISOString(),
    };
    // An assessment run is device-less, as admission creates it; a proposal
    // names its device through the intent's scope.
    const [assessmentRun] = await db.insert(aiAgentRuns).values({
      agentId: agent!.id,
      orgId: org.id,
      deviceId: null,
      triggerKind: 'schedule',
      dedupeKey: `closed-proposal-assessment-${randomUUID()}`,
      modeAtStart: 'shadow',
      policySnapshot: snapshot as never,
      profile: 'assessment',
      grantId: grant!.id,
      grantRevisionId: revision!.id,
      status: 'running' as never,
    }).returning({ id: aiAgentRuns.id });
    const [alertRun] = await db.insert(aiAgentRuns).values({
      agentId: agent!.id,
      orgId: org.id,
      deviceId: device.id,
      triggerKind: 'alert',
      dedupeKey: `closed-proposal-alert-${randomUUID()}`,
      modeAtStart: 'shadow',
      policySnapshot: snapshot as never,
    }).returning({ id: aiAgentRuns.id });
    return { grantId: grant!.id, agent: agent!, assessmentRun: assessmentRun!, alertRun: alertRun! };
  });

  return {
    partner,
    org,
    site,
    device: { id: device.id, hostname },
    agent: { id: seeded.agent.id, name: seeded.agent.name },
    grantId: seeded.grantId,
    assessmentRun: seeded.assessmentRun,
    alertRun: seeded.alertRun,
    approver: { id: approver.id, email: approver.email },
    approverRoleId: role.id,
  };
}

/** The ai_agent principal of the (device-less) assessment run. */
function agentAuthFor(fx: Fixture, runId: string): AuthContext {
  return buildAgentAuthContext(
    { id: fx.agent.id, orgId: null, partnerId: fx.partner.id, name: fx.agent.name, kind: 'triage' },
    { id: runId, orgId: fx.org.id, deviceId: null, deviceSiteId: null },
    { id: fx.org.id, partnerId: fx.partner.id },
  );
}

/** The approver's own session, as the cancel route would build it. */
function approverAuth(fx: Fixture): AuthContext {
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures([fx.org.id]);
  return {
    principal: { kind: 'user_session' },
    user: { id: fx.approver.id, email: fx.approver.email, name: 'Approver', isPlatformAdmin: false },
    token: {
      sub: fx.approver.id, email: fx.approver.email, roleId: fx.approverRoleId, orgId: fx.org.id,
      partnerId: fx.partner.id, scope: 'organization', type: 'access', mfa: true,
    },
    partnerId: fx.partner.id,
    orgId: fx.org.id,
    scope: 'organization',
    accessibleOrgIds: [fx.org.id],
    orgCondition,
    canAccessOrg,
  } as AuthContext;
}

function restartInput(fx: Fixture): Record<string, unknown> {
  return { deviceId: fx.device.id, action: 'restart', serviceName: SERVICE_NAME };
}

// ---------------------------------------------------------------------------
// Closed rows, through the real writers
// ---------------------------------------------------------------------------

type Variant = 'record_only' | 'refused';

async function seedClosed(fx: Fixture, variant: Variant): Promise<string> {
  const agentAuth = agentAuthFor(fx, fx.assessmentRun.id);
  if (variant === 'record_only') {
    const snapshot = await createActionIntent(agentAuth, {
      toolName: TOOL_NAME,
      input: restartInput(fx),
      source: 'ai_agent',
      orgId: fx.org.id,
      scope: { deviceId: fx.device.id },
      reason: 'Closed proposal inert test',
      wispAssessment: { level: 'record_only', reason: 'grant_live', ordinal: 0, concernId: null },
    });
    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.errorCode).toBe('wisp_record_only');
    return snapshot.id;
  }
  const refused = await recordRefusedProposal({
    agentAuth,
    run: { id: fx.assessmentRun.id, orgId: fx.org.id, agentId: fx.agent.id },
    partnerId: fx.partner.id,
    ordinal: 1,
    toolName: TOOL_NAME,
    input: restartInput(fx),
    reason: 'Closed proposal inert test',
    tier: 3,
    refusal: 'tool_blocked',
    level: 'ask',
    levelReason: 'grant_live',
    concernId: null,
    target: { deviceId: fx.device.id, displayName: fx.device.hostname },
  });
  expect(refused.replayed).toBe(false);
  return refused.id;
}

// ---------------------------------------------------------------------------
// Snapshot + inertness
// ---------------------------------------------------------------------------

async function readLifecycle(intentId: string) {
  const [row] = await sys(() => db
    .select({
      status: actionIntents.status,
      errorCode: actionIntents.errorCode,
      decidedAt: actionIntents.decidedAt,
      decidedByUserId: actionIntents.decidedByUserId,
      decidedVia: actionIntents.decidedVia,
      releaseBy: actionIntents.releaseBy,
      policyDecisionState: actionIntents.policyDecisionState,
      statusChangedAt: actionIntents.statusChangedAt,
    })
    .from(actionIntents)
    .where(eq(actionIntents.id, intentId))
    .limit(1));
  expect(row, `intent ${intentId} must still exist`).toBeDefined();
  return row!;
}

async function childCounts(intentId: string) {
  return sys(async () => {
    const [approvals] = await db.select({ n: count() }).from(approvalRequests).where(eq(approvalRequests.intentId, intentId));
    const [outbox] = await db.select({ n: count() }).from(intentOutbox).where(eq(intentOutbox.intentId, intentId));
    const [exposure] = await db.select({ n: count() }).from(aiUnattendedExposure).where(eq(aiUnattendedExposure.intentId, intentId));
    // Bell rows about this intent: producers stamp its id in `metadata`
    // (approval request) or in `dedupe_key` (policy-authorized, outcome).
    const [notifications] = await db.select({ n: count() }).from(userNotifications).where(sql`
      ${userNotifications.metadata}->>'intentId' = ${intentId}
      OR ${userNotifications.dedupeKey} LIKE ${`%:${intentId}%`}`);
    return { approvals: approvals!.n, outbox: outbox!.n, exposure: exposure!.n, notifications: notifications!.n };
  });
}

async function snapshotOf(intentId: string) {
  return { row: await readLifecycle(intentId), counts: await childCounts(intentId) };
}
type Snapshot = Awaited<ReturnType<typeof snapshotOf>>;

async function expectUnchanged(intentId: string, before: Snapshot, label: string): Promise<void> {
  // One comparison, so a failure shows the lifecycle columns AND the child-row counts.
  expect(await snapshotOf(intentId), `${label}: lifecycle columns and child-row counts`).toEqual(before);
}

/** The closed-row shape both writers promise (wave map C1). */
function expectClosedShape(snap: Snapshot, variant: Variant): void {
  expect(snap.row.status).toBe('cancelled');
  expect(snap.row.errorCode).toBe(variant === 'record_only' ? 'wisp_record_only' : 'wisp_refused:tool_blocked');
  expect(snap.row.policyDecisionState).toBe('human_required');
  expect(snap.row.decidedAt).toBeInstanceOf(Date);
  expect(snap.row.decidedByUserId).toBeNull();
  expect(snap.row.decidedVia).toBeNull();
  expect(snap.row.releaseBy).toBeNull();
  expect(snap.counts).toEqual({ approvals: 0, outbox: 0, exposure: 0, notifications: 0 });
}

/**
 * Moves the closed row's release deadline into the future through the test
 * superuser connection with triggers off (the column is DB-immutable to the
 * app). A closed row's `expires_at` is its insert time, so a release claim
 * would already lose on the deadline; this makes the STATUS predicate the
 * only thing that can stop the claim. Part of seeding: done before the
 * snapshot.
 */
/** W03b: the unattended release lease (`release_by`) open, so only the status keeps the claim's writers out. */
async function openReleaseLease(intentId: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`UPDATE action_intents SET release_by = now() + interval '1 hour' WHERE id = ${intentId}`);
  });
}

async function openReleaseDeadline(intentId: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents
         SET expires_at = now() + interval '1 hour',
             approval_expires_at = now() + interval '1 hour'
       WHERE id = ${intentId}`);
  });
}

/** Backdates decided_at past the stale-executing timeout (same superuser route), so only status guards the reaper. */
async function backdateDecidedAt(intentId: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`UPDATE action_intents SET decided_at = now() - interval '1 day' WHERE id = ${intentId}`);
  });
}

/** A forged pending approval row for the approver, pointing at the closed intent. */
async function forgeApprovalRow(fx: Fixture, intentId: string): Promise<string> {
  const adminDb = getTestDb() as any;
  const [intent] = await sys(() => db
    .select({ argumentDigest: actionIntents.argumentDigest })
    .from(actionIntents)
    .where(eq(actionIntents.id, intentId)));
  const [row] = await adminDb
    .insert(approvalRequests)
    .values({
      userId: fx.approver.id,
      requestingClientLabel: 'Wisp Assessment',
      actionLabel: 'Restart spooler',
      actionToolName: TOOL_NAME,
      actionArguments: restartInput(fx),
      riskTier: 'high',
      riskSummary: 'forged row for the closed-proposal inert test',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      intentId,
      boundArgumentDigest: intent!.argumentDigest,
    })
    .returning({ id: approvalRequests.id });
  return row.id as string;
}

async function approvalRowStatus(id: string): Promise<string> {
  const adminDb = getTestDb() as any;
  const [row] = await adminDb.select({ status: approvalRequests.status }).from(approvalRequests).where(eq(approvalRequests.id, id));
  return row.status as string;
}

async function accessTokenFor(fx: Fixture): Promise<string> {
  const payload: Omit<TokenPayload, 'type'> = {
    sub: fx.approver.id,
    email: fx.approver.email,
    roleId: fx.approverRoleId,
    orgId: fx.org.id,
    partnerId: fx.partner.id,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  };
  return createAccessToken(payload);
}

async function postApprovals(fx: Fixture, path: string, body: unknown): Promise<Response> {
  const app = new Hono();
  app.route('/approvals', approvalRoutes);
  return app.request(`/approvals${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessTokenFor(fx)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  // The agents kill switch defaults OFF; every agent guardrail reads it at call time.
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv(POLICY_DECIDE_FLAG, 'false');
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetAiKillStateCacheForTest();
});

// ---------------------------------------------------------------------------
// Every path, against a closed row
// ---------------------------------------------------------------------------

interface PathCtx {
  fx: Fixture;
  intentId: string;
  /** Set by `prepare` when the path needs its own forged child row. */
  forgedApprovalId?: string;
  before: Snapshot;
}

interface PathCase {
  name: string;
  /** Extra seeding for this path only; runs before the snapshot. */
  prepare?: (ctx: Omit<PathCtx, 'before'>) => Promise<Partial<PathCtx>>;
  /** Calls exactly one path; asserts its own refusal shape. */
  call: (ctx: PathCtx) => Promise<void>;
}

const PATHS: PathCase[] = [
  {
    name: 'C1 row 1: decideApprovalRequest approve, forged approval row',
    prepare: async ({ fx, intentId }) => ({ forgedApprovalId: await forgeApprovalRow(fx, intentId) }),
    call: async ({ fx, intentId, forgedApprovalId }) => {
      const res = await postApprovals(fx, `/${forgedApprovalId}/approve`, {});
      const body = await res.json();
      // The decide core reaches its CAS (both scopes pass the authority and
      // assurance checks for this approver), records the approve on the forged
      // row, and loses the intent CAS: `status = 'pending_approval'` is false.
      // So the forged row changes (a child-row change) and the intent does not.
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(body.approval).toMatchObject({ id: forgedApprovalId, status: 'approved', intentId });
      expect(await approvalRowStatus(forgedApprovalId!)).toBe('approved');
    },
  },
  {
    name: 'C1 row 1: decideApprovalRequest deny, forged approval row',
    prepare: async ({ fx, intentId }) => ({ forgedApprovalId: await forgeApprovalRow(fx, intentId) }),
    call: async ({ fx, forgedApprovalId }) => {
      const res = await postApprovals(fx, `/${forgedApprovalId}/deny`, { reason: 'not wanted' });
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      // The forged row records the deny (child-row change); the intent CAS lost.
      expect(await approvalRowStatus(forgedApprovalId!)).toBe('denied');
    },
  },
  {
    name: 'C1 row 2: report-suspicious route, forged approval row',
    prepare: async ({ fx, intentId }) => ({ forgedApprovalId: await forgeApprovalRow(fx, intentId) }),
    call: async ({ fx, forgedApprovalId }) => {
      const res = await postApprovals(fx, `/${forgedApprovalId}/report-suspicious`, {});
      const body = await res.json();
      // The intent CAS lost: the route answers "already decided", never 204.
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(body.error).toBe('already_decided');
      // Child-row change: the forged row itself is marked reported.
      expect(await approvalRowStatus(forgedApprovalId!)).toBe('reported');
    },
  },
  {
    name: 'C1 row 3: denyIntentForProposal',
    call: async ({ fx, intentId }) => {
      const denied = await sys(() => denyIntentForProposal(db as never, { intentId }, 'changes_requested', fx.approver.id));
      expect(denied).toBe(false);
    },
  },
  {
    name: 'C1 row 7: cancelActionIntent',
    call: async ({ fx, intentId }) => {
      const result = await cancelActionIntent(approverAuth(fx), intentId).then(
        (value) => ({ value, error: null as unknown }),
        (error: unknown) => ({ value: null, error }),
      );
      expect(result.error ?? null, String(result.error)).toBeNull();
      expect(result.value).toEqual({ ok: false, status: 'cancelled' });
    },
  },
  ...LIVE_STATUSES.map((from): PathCase => ({
    name: `C1 row 8: transitionIntent from '${from}' to every status`,
    call: async ({ intentId, before }) => {
      for (const to of ALL_STATUSES) {
        expect(await transitionIntent(intentId, from, to), `${from} -> ${to}`).toBe(false);
        await expectUnchanged(intentId, before, `transitionIntent ${from} -> ${to}`);
      }
    },
  })),
  {
    name: 'C1 row 8: releaseApprovedIntent (release deadline open)',
    prepare: async ({ intentId }) => { await openReleaseDeadline(intentId); return {}; },
    call: async ({ intentId }) => {
      await expect(releaseApprovedIntent(intentId)).resolves.toBeUndefined();
    },
  },
  {
    name: "processIntentReleaseJob 'intent_approved' (release deadline open)",
    prepare: async ({ intentId }) => { await openReleaseDeadline(intentId); return {}; },
    call: async ({ intentId }) => {
      // `released` reports that the job was handled (releaseAndNotify), not that
      // the intent moved; the row assertions after the call are the proof.
      await expect(processIntentReleaseJob({ intentId, eventType: 'intent_approved' })).resolves.toEqual({ released: true });
    },
  },
  {
    name: "processIntentReleaseJob 'intent_created'",
    call: async ({ intentId }) => {
      await expect(processIntentReleaseJob({ intentId, eventType: 'intent_created' })).resolves.toEqual({ released: false });
    },
  },
  {
    name: 'C1 rows 4-5: attemptPolicyDecision, policy-decide flag ON',
    call: async ({ intentId }) => {
      vi.stubEnv(POLICY_DECIDE_FLAG, 'true');
      await expect(attemptPolicyDecision(intentId)).resolves.toBeUndefined();
    },
  },
  {
    name: 'C1 rows 5-6: attemptPolicyDecision, policy-decide flag OFF',
    call: async ({ intentId }) => {
      vi.stubEnv(POLICY_DECIDE_FLAG, 'false');
      await expect(attemptPolicyDecision(intentId)).resolves.toBeUndefined();
    },
  },
  {
    name: 'C1 rows 5-6: runDeferredHumanFanout',
    call: async ({ intentId }) => {
      await expect(runDeferredHumanFanout(intentId)).resolves.toBeUndefined();
    },
  },
  {
    // Structurally unreachable for a Wisp row (selection excludes it; the
    // status predicate is pinned by actionIntentStatusWriters.contract).
    name: 'C1 row 11: revokeIntentsForSubject (structurally unreachable for a Wisp row: selection excludes it; status predicate pinned by actionIntentStatusWriters.contract)',
    call: async ({ fx }) => {
      const result = await revokeIntentsForSubject({ orgId: fx.org.id, bindingIds: [randomUUID()], verificationId: randomUUID() });
      expect(result).toEqual({ cancelled: [], alreadyExecuting: [], alreadyDispatched: [] });
    },
  },
  {
    // Structurally unreachable for a Wisp row (selection excludes it; the
    // status predicate is pinned by actionIntentStatusWriters.contract).
    name: 'C1 row 13: cancelOpenFlowRunIntents (structurally unreachable for a Wisp row: selection excludes it; status predicate pinned by actionIntentStatusWriters.contract)',
    call: async ({ fx }) => {
      expect(await sys(() => cancelOpenFlowRunIntents([fx.assessmentRun.id]))).toBe(0);
    },
  },
  {
    // #12956 W03b (C11): the Wisp decision's three writers (authorise, refusal,
    // sample), with acting armed for the closed row's org, called directly and
    // through the intent_created consumer.
    name: 'C1 row 4 (Wisp unattended decision, C11): decideWispUnattended and the intent_created consumer, acting armed',
    prepare: async ({ fx }) => { armActing(fx.org.id); return {}; },
    call: async ({ intentId }) => {
      expect(await decideWispUnattended(intentId)).toBe('not_candidate');
      await expect(processIntentReleaseJob({ intentId, eventType: 'intent_created' })).resolves.toEqual({ released: false });
    },
  },
  {
    // #12956 W03b (C11): the claim's two intent writers (the withdrawal and the
    // binding statement) and the delivery entry point, acting armed, the
    // release lease open.
    name: 'C1 row 4 (Wisp unattended claim, C11): withdrawWispAttempt, bindAttempt and deliverWispUnattended, acting armed',
    prepare: async ({ fx, intentId }) => { armActing(fx.org.id); await openReleaseLease(intentId); return {}; },
    call: async ({ fx, intentId }) => {
      expect(await sys(() => withdrawWispAttempt({ id: intentId, orgId: fx.org.id }, 'other'))).toBe(false);
      expect(await sys(() => bindAttempt(intentId, randomUUID()))).toBe(false);
      await expect(deliverWispUnattended(intentId)).resolves.toEqual({ outcome: 'not_applicable' });
    },
  },
  {
    name: 'C1 row 10: casIntentApprovedToExecuting (release deadline open)',
    prepare: async ({ intentId }) => { await openReleaseDeadline(intentId); return {}; },
    call: async ({ intentId }) => {
      expect(await sys(() => casIntentApprovedToExecuting(intentId))).toBe(false);
    },
  },
  {
    name: 'C1 row 10: casIntentApprovedToCancelled',
    call: async ({ intentId }) => {
      expect(await sys(() => casIntentApprovedToCancelled(intentId, 'flow_refused', { refused: true }))).toBe(false);
    },
  },
  {
    name: 'C1 row 14: reapExpiredIntents (deadline already past)',
    call: async ({ intentId }) => {
      // The closed row's deadlines are its insert time, so only its status keeps it out of the sweep.
      const [row] = await sys(() => db.select({ expiresAt: actionIntents.expiresAt }).from(actionIntents).where(eq(actionIntents.id, intentId)));
      expect(row!.expiresAt.getTime()).toBeLessThan(Date.now());
      await sys(() => reapExpiredIntents());
    },
  },
  {
    name: 'C1 row 15: reapStaleExecutingIntents (decided_at backdated)',
    prepare: async ({ intentId }) => { await backdateDecidedAt(intentId); return {}; },
    call: async () => {
      await sys(() => reapStaleExecutingIntents());
    },
  },
  {
    name: 'C1 row 16: closeOutUndecidedIntent (deadline already past)',
    call: async ({ intentId }) => {
      // The expiry UPDATE matches nothing; the fresh read reports the closed row as decided.
      expect(await closeOutUndecidedIntent(intentId)).toEqual({ kind: 'decided', status: 'cancelled' });
    },
  },
  {
    name: 'C1 row 17: kill-and-clear, then a release attempt (release deadline open)',
    prepare: async ({ intentId }) => { await openReleaseDeadline(intentId); return {}; },
    call: async ({ intentId }) => {
      const killed = await bumpAiKillState(true, 'closed proposal inert test');
      const cleared = await bumpAiKillState(false, 'closed proposal inert test');
      expect(killed.killed).toBe(true);
      expect(cleared.killed).toBe(false);
      expect(cleared.epoch).toBeGreaterThan(killed.epoch);
      await expect(releaseApprovedIntent(intentId)).resolves.toBeUndefined();
    },
  },
];

describe.each<Variant>(['record_only', 'refused'])('a closed %s proposal is inert (wave map C1)', (variant) => {
  it.each(PATHS.map((p) => [p.name, p] as const))('%s', async (_name, path) => {
    const fx = await seedFixture();
    const intentId = await seedClosed(fx, variant);
    // What the real writers stored, before any path-specific seeding.
    expectClosedShape(await snapshotOf(intentId), variant);
    const extra = path.prepare ? await path.prepare({ fx, intentId }) : {};
    const before = await snapshotOf(intentId);
    // A forged approval row is part of this path's own seeding, so it is in the baseline.
    expect(before.counts).toEqual({ approvals: extra.forgedApprovalId ? 1 : 0, outbox: 0, exposure: 0, notifications: 0 });
    const ctx: PathCtx = { fx, intentId, before, ...extra };

    await path.call(ctx);

    await expectUnchanged(intentId, before, path.name);
  });
});

// ---------------------------------------------------------------------------
// C1 rows 5-6 on non-Wisp agent intents (the deferred fan-out CAS)
// ---------------------------------------------------------------------------

/**
 * A pending, still-`unattempted` agent intent on the alert run, as
 * createActionIntent leaves one whose policy attempt is deferred. Inserted
 * directly: with the policy-decide flag off, createActionIntent never leaves
 * `unattempted` behind, and the race this pins is exactly that state.
 */
async function seedUnattemptedAgentIntent(fx: Fixture): Promise<string> {
  const args = restartInput(fx);
  const [row] = await sys(() => db.insert(actionIntents).values({
    orgId: fx.org.id,
    partnerId: fx.partner.id,
    requestedByUserId: null,
    requestingApiKeyId: null,
    requestingAgentRunId: fx.alertRun.id,
    source: 'ai_agent',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: fx.agent.id,
    requestingClientLabel: fx.agent.name,
    actionName: TOOL_NAME,
    actionVersion: 1,
    arguments: args,
    argumentDigest: computeArgumentDigest(canonicalizeArguments(args)),
    targetSummary: `Restart ${SERVICE_NAME}`,
    impactSummary: 'The service restarts',
    reason: 'C1 rows 5-6 race fixture',
    riskTier: 3,
    approvalScope: 'supervised',
    idempotencyKey: `closed-proposal-race-${randomUUID()}`,
    correlationId: randomUUID(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    approvalExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    policyDecisionState: 'unattempted',
  }).returning({ id: actionIntents.id }));
  return row!.id;
}

/** Push both approval deadlines into the past through the app path's own column writes (superuser, triggers off). */
async function expireDeadlines(intentId: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents
         SET expires_at = now() - interval '1 minute',
             approval_expires_at = now() - interval '1 minute'
       WHERE id = ${intentId}`);
  });
}

describe('C1 rows 5-6: a terminal intent still marked unattempted gets no fan-out (Review Focus 5)', () => {
  it.each<[string, (fx: Fixture, id: string) => Promise<ActionIntentStatus>]>([
    ['cancelActionIntent wins the race', async (fx, id) => {
      await cancelActionIntent(approverAuth(fx), id);
      return 'cancelled';
    }],
    ['the expiry reaper wins the race', async (_fx, id) => {
      await expireDeadlines(id);
      expect(await sys(() => reapExpiredIntents())).toBeGreaterThanOrEqual(1);
      return 'expired';
    }],
  ])('%s, then a flag-off attemptPolicyDecision changes nothing', async (_label, terminate) => {
    const fx = await seedFixture();
    const intentId = await seedUnattemptedAgentIntent(fx);
    const expectedStatus = await terminate(fx, intentId);

    const before = await snapshotOf(intentId);
    expect(before.row.status).toBe(expectedStatus);
    expect(before.row.policyDecisionState).toBe('unattempted');
    expect(before.counts.approvals).toBe(0);

    vi.stubEnv(POLICY_DECIDE_FLAG, 'false');
    await attemptPolicyDecision(intentId);

    await expectUnchanged(intentId, before, 'flag-off attemptPolicyDecision on a terminal unattempted intent');
  });

  it('a pending non-Wisp intent redelivered twice with the flag off fans out exactly once', async () => {
    const fx = await seedFixture();
    const intentId = await seedUnattemptedAgentIntent(fx);
    expect((await childCounts(intentId)).approvals).toBe(0);

    vi.stubEnv(POLICY_DECIDE_FLAG, 'false');
    await attemptPolicyDecision(intentId);
    const first = await snapshotOf(intentId);
    expect(first.row.status).toBe('pending_approval');
    expect(first.row.policyDecisionState).toBe('human_required');
    // The eligible approver got a card: the fixture can see a fan-out at all.
    const rows = await sys(() => db
      .select({ userId: approvalRequests.userId })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.intentId, intentId), eq(approvalRequests.status, 'pending'))));
    expect(rows.map((r) => r.userId)).toEqual([fx.approver.id]);

    await attemptPolicyDecision(intentId);
    await expectUnchanged(intentId, first, 'second intent_created delivery');
  });

  /** intent_cancelled outbox rows for the intent: the no-approver cancel publishes one. */
  const cancelledOutboxRows = (intentId: string) => sys(async () => {
    const [row] = await db.select({ n: count() }).from(intentOutbox)
      .where(and(eq(intentOutbox.intentId, intentId), eq(intentOutbox.eventType, 'intent_cancelled')));
    return row!.n;
  });

  it.each<[string, (fx: Fixture, id: string) => Promise<ActionIntentStatus>]>([
    ['cancelActionIntent wins the race', async (fx, id) => {
      await cancelActionIntent(approverAuth(fx), id);
      return 'cancelled';
    }],
    ['the expiry reaper wins the race', async (_fx, id) => {
      await expireDeadlines(id);
      expect(await sys(() => reapExpiredIntents())).toBeGreaterThanOrEqual(1);
      return 'expired';
    }],
  ])('zero eligible approvers: %s, then a flag-off attemptPolicyDecision changes nothing', async (_label, terminate) => {
    const fx = await seedFixture();
    const intentId = await seedUnattemptedAgentIntent(fx);
    const expectedStatus = await terminate(fx, intentId);
    // The fixture's only eligible approver leaves the org: nobody can decide.
    await getTestDb().delete(organizationUsers)
      .where(and(eq(organizationUsers.userId, fx.approver.id), eq(organizationUsers.orgId, fx.org.id)));

    const before = await snapshotOf(intentId);
    expect(before.row.status).toBe(expectedStatus);
    expect(before.row.policyDecisionState).toBe('unattempted');
    // The no-approver cancel would write this code; the terminal row holds another.
    expect(before.row.errorCode).not.toBe('no_eligible_approvers');
    expect(before.counts.approvals).toBe(0);
    const cancelledBefore = await cancelledOutboxRows(intentId);

    vi.stubEnv(POLICY_DECIDE_FLAG, 'false');
    await expect(attemptPolicyDecision(intentId)).resolves.toBeUndefined();

    await expectUnchanged(intentId, before, 'flag-off attemptPolicyDecision on a terminal unattempted intent with no approver');
    expect(await cancelledOutboxRows(intentId)).toBe(cancelledBefore);
  });
});
