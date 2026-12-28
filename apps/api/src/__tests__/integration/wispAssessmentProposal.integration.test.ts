/**
 * #12956 W01 Task 12 (#12958): a Wisp assessment proposal becomes exactly one
 * `action_intents` row, on real Postgres.
 *
 * The finalizer's unit suite mocks `createActionIntent`, which is how a
 * proposal that every real creation refused (`agent_policy_denied`: an
 * assessment run has no device, and nothing scoped the intent to one) went
 * unnoticed: it was caught, logged, and nothing survived. This suite drives
 * `finalizeAssessment` with the REAL `createActionIntent`,
 * `recordRefusedProposal`, `resolveGrantCeiling`, `readLiveAssessmentAutonomy`
 * and concern store. Only the delivery seams (`notifyUser`) and the partner
 * rollup are stubbed.
 *
 * It proves, per proposal:
 *  - Ask: a pending card scoped to the server-resolved device, with approval
 *    rows, linked from the concern;
 *  - Record only (and a grant lowered to it before finalization): one closed
 *    row and nothing else (no approval, outbox or exposure row);
 *  - a device in another org: a `wisp_refused:target_not_in_org` row;
 *  - a ticket proposal: refused visibly (no ticket scope yet);
 *  - a run finalized twice, or by two executors at once (at Ask, at Record
 *    only and for a refusal): one row per ordinal, and the first stored
 *    outcome is final even when the grant is raised before the second;
 *  - the concern reads back through `listConcernsForCeiling` with the
 *    proposal's state, and links a card only while it waits for a person.
 *
 * No site-restricted case: an org reached only through a site restriction is
 * skipped before any proposal is processed (wave map C5), so
 * `target_outside_reach` is unit-tested only.
 *
 * Lives under `src/__tests__/integration/` so the integration config picks it
 * up — anywhere else runs in zero CI jobs.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.hoisted(() => {
  process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
});

// Delivery and the best-effort partner rollup are the only seams stubbed.
const seams = vi.hoisted(() => ({
  notifyUser: vi.fn(async () => ({ inApp: true, pushed: 0, suppressed: null })),
  rollupPartnerPicture: vi.fn(async () => null),
}));
vi.mock('../../services/wisp/notifyUser', () => ({ notifyUser: seams.notifyUser }));
vi.mock('../../services/wisp/assessment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/wisp/assessment')>()),
  rollupPartnerPicture: seams.rollupPartnerPicture,
}));

import {
  wispProposalIdempotencyKey,
  type AssessmentAutonomyLevel,
  type AssessmentOutcome,
  type ProposeActionInput,
} from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  aiUnattendedExposure,
  approvalRequests,
  intentOutbox,
  userNotifications,
  wispConcerns,
  wispGrantRevisions,
  wispGrants,
} from '../../db/schema';
import { tickets } from '../../db/schema/portal';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import { buildActionLabel } from '../../services/actionIntents/actionLabel';
import { recordRefusedProposal } from '../../services/actionIntents/closedProposal';
import { finalizeAssessment } from '../../services/aiAgents/runFinalizers';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import type { AssessmentRunContext, LoopResult, RunContext } from '../../services/aiAgents/runLoopTypes';
import { listConcernsForCeiling, updateConcern, upsertConcern } from '../../services/wisp/concerns';
import { resolveGrantCeiling } from '../../services/wisp/grantAuthority';
import { getOrCreateThread } from '../../services/wisp/threads';
import { getTestDb } from './setup';
import {
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DAY = 86_400_000;

/** The grantor reaches every org of the partner (org_access 'all'), with no site restriction. */
const GRANTOR_PERMISSIONS = [
  { resource: 'approvals', action: 'decide' },
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'execute' },
  { resource: 'tickets', action: 'read' },
  { resource: 'tickets', action: 'write' },
  { resource: 'ai_sessions', action: 'use' },
];
const AGENT_TOOLS = ['manage_services', 'manage_tickets'];

beforeEach(() => {
  // wispEnabled() = hosted + agents + Wisp; off, every grant reads as paused.
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  seams.notifyUser.mockClear();
  seams.rollupPartnerPicture.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/**
 * Partner → org A (assessed) + org B, a site and a device in each, a ticket in
 * A. A partner-level triage agent policy in shadow mode that may use the
 * proposed tools; a Wisp grant (partner-wide, both orgs) with a pinned revision
 * and its thread, for a grantor holding `approvals:decide`; an open concern in A.
 */
async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const deviceA = await createDevice({ orgId: orgA.id, siteId: siteA.id, hostname: 'proposal-host-a' });
  const deviceB = await createDevice({ orgId: orgB.id, siteId: siteB.id, hostname: 'proposal-host-b' });

  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role!.id, GRANTOR_PERMISSIONS);
  const grantor = await createUser({ partnerId: partner.id, orgId: null, email: `wisp-proposal-${randomUUID()}@wisp.test` });
  await assignUserToPartner(grantor.id, partner.id, role!.id, 'all');

  const [ticket] = await getTestDb()
    .insert(tickets)
    .values({
      orgId: orgA.id,
      partnerId: partner.id,
      ticketNumber: `WISP-PROP-${randomUUID().slice(0, 8)}`,
      subject: 'wisp assessment proposal',
      source: 'manual',
    })
    .returning();

  const snapshot: WispCeilingSnapshot = {
    version: 1,
    permissionKeys: GRANTOR_PERMISSIONS.map((p) => `${p.resource}:${p.action}`),
    orgIds: [orgA.id, orgB.id],
    siteIds: null,
    toolAllowlist: null,
    deniedTools: [],
    partnerWide: true,
  };
  const { grantId, revisionId, agentId, agentName } = await withSystemDbAccessContext(async () => {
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
      partnerId: partner.id, orgId: null, kind: 'triage', name: 'Triage', enabled: true, mode: 'shadow',
      toolAllowlist: AGENT_TOOLS, protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      limits: {}, triggers: {}, recipients: { userIds: [], roleIds: [] }, createdBy: grantor.id,
    }).returning({ id: aiAgents.id, name: aiAgents.name });
    return { grantId: g!.id, revisionId: r!.id, agentId: agent!.id, agentName: agent!.name };
  });
  const thread = await getOrCreateThread(grantId);

  const { id: concernId } = await upsertConcern({
    partnerId: partner.id,
    orgId: orgA.id,
    subject: { kind: 'device', id: deviceA.id },
    summary: 'The print spooler keeps stopping',
    severity: 'medium',
    evidence: { observed: 'spooler stopped 3 times today' },
    raisedByGrantId: grantId,
  });

  return {
    partnerId: partner.id,
    orgAId: orgA.id,
    orgBId: orgB.id,
    deviceAId: deviceA.id,
    deviceBId: deviceB.id,
    ticketId: ticket!.id,
    grantorId: grantor.id,
    grantId,
    revisionId,
    agentId,
    agentName,
    threadId: thread.id,
    concernId,
  };
}
type Fx = Awaited<ReturnType<typeof seed>>;

/** A Wisp grant a run is admitted under: its id, pinned revision and thread. */
type GrantRef = { grantId: string; revisionId: string; threadId: string };

const setLiveLevel = (grantId: string, level: AssessmentAutonomyLevel) => withSystemDbAccessContext(() =>
  db.update(wispGrants).set({ assessmentAutonomy: level }).where(eq(wispGrants.id, grantId)));

/**
 * A second grant of the same grantor, scoped to org A only (the seed's grant
 * is partner-wide): "two grants in one org".
 */
async function secondGrant(fx: Fx): Promise<GrantRef> {
  const snapshot: WispCeilingSnapshot = {
    version: 1,
    permissionKeys: GRANTOR_PERMISSIONS.map((p) => `${p.resource}:${p.action}`),
    orgIds: [fx.orgAId],
    siteIds: null,
    toolAllowlist: null,
    deniedTools: [],
    partnerWide: false,
  };
  const ref = await withSystemDbAccessContext(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: fx.partnerId, orgId: fx.orgAId, grantorUserId: fx.grantorId, status: 'active',
      expiresAt: new Date(Date.now() + 30 * DAY),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: fx.partnerId, revision: 1, ceilingSnapshot: snapshot,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    return { grantId: g!.id, revisionId: r!.id };
  });
  const thread = await getOrCreateThread(ref.grantId);
  return { ...ref, threadId: thread.id };
}

/**
 * An assessment run as admission leaves it (profile 'assessment', the grant,
 * the shadow snapshot and the admitted level), marked running, plus the
 * RunContext and LoopResult the run loop hands the finalizer. Under the
 * seed's grant unless `grant` names another.
 */
async function assessmentRun(
  fx: Fx,
  o: { live: AssessmentAutonomyLevel; admitted?: AssessmentAutonomyLevel; proposals: ProposeActionInput[]; grant?: GrantRef },
): Promise<{ ctx: RunContext; result: () => LoopResult }> {
  const grant: GrantRef = o.grant ?? { grantId: fx.grantId, revisionId: fx.revisionId, threadId: fx.threadId };
  await setLiveLevel(grant.grantId, o.live);
  const admitted = o.admitted ?? o.live;
  const policySnapshot = {
    effective: {
      enabled: true,
      mode: 'shadow',
      toolAllowlist: AGENT_TOOLS,
      protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      limits: {},
      triggers: {},
    },
    wispAssessmentAutonomy: { level: admitted, limitedBy: null, reason: `grant_live:${admitted}` },
  };
  const run = await withSystemDbAccessContext(async () => {
    const [row] = await db.insert(aiAgentRuns).values({
      agentId: fx.agentId,
      orgId: fx.orgAId,
      deviceId: null,
      triggerKind: 'schedule',
      dedupeKey: `wisp-assessment-test-${randomUUID()}`,
      modeAtStart: 'shadow',
      policySnapshot: policySnapshot as never,
      profile: 'assessment',
      grantId: grant.grantId,
      grantRevisionId: grant.revisionId,
      triggerRef: { wisp: { grantId: grant.grantId, grantRevisionId: grant.revisionId, reason: { kind: 'tick' }, watermark: null } },
      status: 'running',
    }).returning();
    return row!;
  });

  const assessment: AssessmentRunContext = {
    grantId: grant.grantId, grantRevisionId: grant.revisionId, grantorUserId: fx.grantorId, threadId: grant.threadId,
    threadSummary: '', openConcerns: [], changedSince: null,
    digest: { alerts: [], tickets: [], incidents: [], runs: [], intents: [], anomalies: [] },
    watch: null, reason: { kind: 'tick' }, readiness: null, nudgeFeedback: [], firstLook: false, noEarlierAssessment: false,
    anomaliesReadFailed: false,
  } as AssessmentRunContext;
  const ctx = {
    run,
    agent: { id: fx.agentId, orgId: null, partnerId: fx.partnerId, name: fx.agentName, kind: 'triage', recipients: {} },
    orgPartnerId: fx.partnerId,
    device: null,
    assessment,
  } as unknown as RunContext;

  const calls: AssessmentOutcome = {
    concernsRaised: [], concernsUpdated: [], nudges: [], proposedActions: o.proposals, specialistRequests: [],
  };
  // A fresh LoopResult per finalization, as each executor holds its own.
  const result = (): LoopResult => ({
    summary: '', costCents: 0, turnCount: 1, intentIds: [],
    outcome: { proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0, assessment: calls },
    agentAuth: buildAgentAuthContext(
      { id: fx.agentId, orgId: null, partnerId: fx.partnerId, name: fx.agentName, kind: 'triage' },
      { id: run.id, orgId: fx.orgAId, deviceId: null, deviceSiteId: null },
      { id: fx.orgAId, partnerId: fx.partnerId },
    ),
  } as LoopResult);
  return { ctx, result };
}

const restartService = (deviceId: string, serviceName: string, concernId?: string): ProposeActionInput => ({
  toolName: 'manage_services',
  input: { deviceId, action: 'restart', serviceName },
  reason: `restart ${serviceName}`,
  ...(concernId ? { concernId } : {}),
});

const closeTicket = (ticketId: string): ProposeActionInput => ({
  toolName: 'manage_tickets',
  input: { action: 'update_status', ticketId, status: 'closed' },
  reason: 'the customer confirmed the fix',
});

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const intentsForRun = (runId: string) => sys(() =>
  db.select().from(actionIntents).where(eq(actionIntents.requestingAgentRunId, runId)).orderBy(actionIntents.idempotencyKey));
const approvalRowsFor = (intentId: string) => sys(() =>
  db.select({ id: approvalRequests.id }).from(approvalRequests).where(eq(approvalRequests.intentId, intentId)));
const outboxRowsFor = (intentId: string) => sys(() =>
  db.select({ id: intentOutbox.id }).from(intentOutbox).where(eq(intentOutbox.intentId, intentId)));
const exposureRowsFor = (intentId: string) => sys(() =>
  db.select({ id: aiUnattendedExposure.id }).from(aiUnattendedExposure).where(eq(aiUnattendedExposure.intentId, intentId)));
/**
 * Bell rows about this intent. Producers stamp the intent id in `metadata`
 * (approval request) or in `dedupe_key` (policy-authorized, outcome), so both
 * are matched.
 */
const notificationRowsFor = (intentId: string) => sys(() =>
  db.select({ id: userNotifications.id }).from(userNotifications).where(sql`
    ${userNotifications.metadata}->>'intentId' = ${intentId}
    OR ${userNotifications.dedupeKey} LIKE ${`%:${intentId}%`}`));
/** The concern as the grant's own concern list returns it (the real read path). */
const listedConcern = async (fx: Fx) => {
  const ceiling = await resolveGrantCeiling(fx.grantId, fx.revisionId);
  const listed = await listConcernsForCeiling(ceiling);
  const concern = listed.find((c) => c.id === fx.concernId);
  expect(concern, 'the seeded concern is visible to the grant').toBeDefined();
  return concern!;
};
const concernEvidence = async (concernId: string) => {
  const [row] = await sys(() => db.select({ evidence: wispConcerns.evidence }).from(wispConcerns).where(eq(wispConcerns.id, concernId)));
  return (row?.evidence ?? {}) as Record<string, unknown>;
};

describe('a Wisp assessment proposal becomes one record (real Postgres, #12958)', () => {
  runDb('Ask: a device proposal from a real assessment is a pending, scoped card with approval rows', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler', fx.concernId)] });
    const r = result();
    expect(await finalizeAssessment(ctx, r)).toBeNull();

    const intents = await intentsForRun(ctx.run.id);
    expect(intents).toHaveLength(1);
    const [intent] = intents;
    expect(intent).toMatchObject({
      status: 'pending_approval',
      triggerKind: 'wisp_assessment',
      triggerRefId: ctx.run.id,
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      scopeKind: 'device',
      scopeDeviceId: fx.deviceAId,
      policyDecisionState: 'human_required',
      idempotencyKey: wispProposalIdempotencyKey(ctx.run.id, 0),
    });
    expect(await approvalRowsFor(intent!.id)).not.toHaveLength(0);
    expect((await concernEvidence(fx.concernId)).approvalIntentId).toBe(intent!.id);
    // Read back through the real concern list: the card waits for a person.
    const concern = await listedConcern(fx);
    expect(concern.approvalIntentId).toBe(intent!.id);
    expect(concern.proposal).toMatchObject({ intentId: intent!.id, state: 'awaiting_approval' });
    // The card is what the run counts; nothing was skipped.
    expect(r.intentIds).toEqual([intent!.id]);
    expect(r.outcome.assessmentSkipped).toBeUndefined();
  });

  runDb('Record only: the same proposal is one closed row and nothing else', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'record_only', proposals: [restartService(fx.deviceAId, 'Spooler', fx.concernId)] });
    const r = result();
    expect(await finalizeAssessment(ctx, r)).toBeNull();

    const intents = await intentsForRun(ctx.run.id);
    expect(intents).toHaveLength(1);
    const [intent] = intents;
    expect(intent).toMatchObject({
      status: 'cancelled',
      errorCode: 'wisp_record_only',
      policyDecisionState: 'human_required',
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'record_only',
      scopeDeviceId: fx.deviceAId,
      idempotencyKey: wispProposalIdempotencyKey(ctx.run.id, 0),
    });
    expect(await approvalRowsFor(intent!.id)).toHaveLength(0);
    expect(await outboxRowsFor(intent!.id)).toHaveLength(0);
    expect(await exposureRowsFor(intent!.id)).toHaveLength(0);
    expect(await notificationRowsFor(intent!.id)).toHaveLength(0);
    // The raw evidence keeps the link to the closed row...
    expect((await concernEvidence(fx.concernId)).approvalIntentId).toBe(intent!.id);
    // ...but the concern list links no card: nothing waits for a person.
    const concern = await listedConcern(fx);
    expect(concern.approvalIntentId).toBeNull();
    expect(concern.proposal).toMatchObject({ intentId: intent!.id, state: 'would_do' });
    expect(r.intentIds).toEqual([]);
  });

  runDb('a grant lowered to Record only after admission at Ask: the proposal is a closed row (live level re-read)', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', admitted: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler')] });
    await setLiveLevel(fx.grantId, 'record_only');
    await finalizeAssessment(ctx, result());

    const [intent] = await intentsForRun(ctx.run.id);
    expect(intent).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only', assessmentAutonomy: 'record_only' });
    expect(await approvalRowsFor(intent!.id)).toHaveLength(0);
  });

  runDb('a device in another org is a refused row, never a card', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceBId, 'Spooler')] });
    expect(await finalizeAssessment(ctx, result())).toBeNull();

    const intents = await intentsForRun(ctx.run.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      status: 'cancelled',
      errorCode: 'wisp_refused:target_not_in_org',
      orgId: fx.orgAId,
      scopeDeviceId: null,
      policyDecisionState: 'human_required',
    });
    expect(await approvalRowsFor(intents[0]!.id)).toHaveLength(0);
  });

  runDb('a ticket proposal is refused visibly (no ticket scope yet)', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', proposals: [closeTicket(fx.ticketId)] });
    expect(await finalizeAssessment(ctx, result())).toBeNull();

    const intents = await intentsForRun(ctx.run.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('cancelled');
    expect(intents[0]!.errorCode).toBe('wisp_refused:agent_policy_denied');
  });

  runDb('finalizing the same run twice writes one row per ordinal', async () => {
    const fx = await seed();
    const run = await assessmentRun(fx, {
      live: 'record_only',
      proposals: [restartService(fx.deviceAId, 'Spooler'), restartService(fx.deviceAId, 'W32Time')],
    });
    expect(await finalizeAssessment(run.ctx, run.result())).toBeNull();
    // The second finalization finds both identities held: a clean replay,
    // not a failure and not a skip.
    const second = run.result();
    expect(await finalizeAssessment(run.ctx, second)).toBeNull();
    expect(second.outcome.assessmentSkipped).toBeUndefined();

    const intents = await intentsForRun(run.ctx.run.id);
    expect(intents.map((i) => i.idempotencyKey)).toEqual([
      wispProposalIdempotencyKey(run.ctx.run.id, 0),
      wispProposalIdempotencyKey(run.ctx.run.id, 1),
    ]);
  });

  runDb('the first stored outcome is final: a Record-only row stays closed when the grant is raised to Ask and the run is finalized again', async () => {
    const fx = await seed();
    // Admitted at Ask, live at Record only: the first finalization stores a closed row.
    const run = await assessmentRun(fx, { live: 'record_only', admitted: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler')] });
    expect(await finalizeAssessment(run.ctx, run.result())).toBeNull();
    const [first] = await intentsForRun(run.ctx.run.id);
    expect(first).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only' });

    // The grant goes back to Ask; the same run is finalized again. It now
    // resolves to Ask, so a second writer would file a card if the closed row
    // did not hold the proposal's identity.
    await setLiveLevel(fx.grantId, 'ask');
    const second = run.result();
    expect(await finalizeAssessment(run.ctx, second)).toBeNull();
    expect(second.outcome.assessmentSkipped).toBeUndefined();
    expect(second.intentIds).toEqual([]);

    const intents = await intentsForRun(run.ctx.run.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      id: first!.id,
      status: 'cancelled',
      errorCode: 'wisp_record_only',
      assessmentAutonomy: 'record_only',
    });
    expect(await approvalRowsFor(first!.id)).toHaveLength(0);
    expect(await outboxRowsFor(first!.id)).toHaveLength(0);
  });

  runDb('two concurrent finalizations at Ask write one card, one set of approval rows and one outbox row', async () => {
    const fx = await seed();
    const run = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler')] });
    const results = await Promise.all([finalizeAssessment(run.ctx, run.result()), finalizeAssessment(run.ctx, run.result())]);

    // Whatever each call returned, the proposal is one card with one fan-out.
    const intents = await intentsForRun(run.ctx.run.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ status: 'pending_approval', idempotencyKey: wispProposalIdempotencyKey(run.ctx.run.id, 0) });
    // One fan-out: the grantor (the only eligible approver) has one card.
    const approvals = await sys(() => db.select({ userId: approvalRequests.userId })
      .from(approvalRequests).where(eq(approvalRequests.intentId, intents[0]!.id)));
    expect(approvals.map((a) => a.userId)).toEqual([fx.grantorId]);
    expect(await outboxRowsFor(intents[0]!.id)).toHaveLength(1);

    // Usually both succeed: the loser meets the winner's row on the arbiter
    // and replays it. Under load the loser can instead race past the arbiter
    // pre-check, wait on the winner in the live index and raise 23505 (the
    // race intentService documents, wave map C1b fault): that call reports
    // 'assessment_partially_applied' and stores nothing. Both were observed
    // on a local stack. Never two failures: the winner always succeeds.
    expect(results.filter((r) => r === null).length, JSON.stringify(results)).toBeGreaterThanOrEqual(1);
    for (const r of results) expect([null, 'assessment_partially_applied']).toContain(r);
  });

  runDb('two concurrent finalizations at Record only write one closed row and both succeed', async () => {
    const fx = await seed();
    const run = await assessmentRun(fx, { live: 'record_only', proposals: [restartService(fx.deviceAId, 'Spooler')] });
    const first = run.result();
    const second = run.result();
    expect(await Promise.all([finalizeAssessment(run.ctx, first), finalizeAssessment(run.ctx, second)])).toEqual([null, null]);
    expect(first.outcome.assessmentSkipped).toBeUndefined();
    expect(second.outcome.assessmentSkipped).toBeUndefined();

    const intents = await intentsForRun(run.ctx.run.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only', idempotencyKey: wispProposalIdempotencyKey(run.ctx.run.id, 0) });
    expect(await approvalRowsFor(intents[0]!.id)).toHaveLength(0);
    expect(await outboxRowsFor(intents[0]!.id)).toHaveLength(0);
  });

  runDb('two concurrent finalizations of a refused proposal write one refused row and both succeed', async () => {
    const fx = await seed();
    const run = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceBId, 'Spooler')] });
    const first = run.result();
    const second = run.result();
    expect(await Promise.all([finalizeAssessment(run.ctx, first), finalizeAssessment(run.ctx, second)])).toEqual([null, null]);
    expect(first.outcome.assessmentSkipped).toBeUndefined();
    expect(second.outcome.assessmentSkipped).toBeUndefined();

    const intents = await intentsForRun(run.ctx.run.id);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ status: 'cancelled', errorCode: 'wisp_refused:target_not_in_org', idempotencyKey: wispProposalIdempotencyKey(run.ctx.run.id, 0) });
    expect(await approvalRowsFor(intents[0]!.id)).toHaveLength(0);
    expect(await outboxRowsFor(intents[0]!.id)).toHaveLength(0);
  });
});

// #12978: the card describes the proposal in a person's words, in every state,
// with the label the approvals page shows: the approval request's own label
// when the proposal reached a person, else buildActionLabel over the stored
// action name and arguments. Never the audit signature, never "Target not
// resolved".
describe('a concern describes its proposal in a person\'s words (real Postgres, #12978)', () => {
  const approvalLabelsFor = (intentId: string) => sys(() =>
    db.select({ actionLabel: approvalRequests.actionLabel }).from(approvalRequests).where(eq(approvalRequests.intentId, intentId)));

  runDb('Ask: the card reads the approval request\'s label, the one the approvals page shows', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler', fx.concernId)] });
    expect(await finalizeAssessment(ctx, result())).toBeNull();
    const [intent] = await intentsForRun(ctx.run.id);
    const labels = await approvalLabelsFor(intent!.id);
    expect(labels.length).toBeGreaterThan(0);

    const concern = await listedConcern(fx);
    expect(concern.proposal).toMatchObject({ intentId: intent!.id, state: 'awaiting_approval' });
    expect(concern.proposal?.actionLabel).toBe(labels[0]!.actionLabel);
    expect(concern.proposal?.actionLabel).toBe('Restart service "Spooler" on proposal-host-a');
    // The audit signature is still on the wire, unchanged.
    expect(concern.proposal?.targetSummary).toBe(intent!.targetSummary);
    expect(concern.proposal?.targetSummary).toContain('manage_services(');
  });

  runDb('Record only: no approval request, so the card reads buildActionLabel over the stored intent', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'record_only', proposals: [restartService(fx.deviceAId, 'Spooler', fx.concernId)] });
    expect(await finalizeAssessment(ctx, result())).toBeNull();
    const [intent] = await intentsForRun(ctx.run.id);

    const concern = await listedConcern(fx);
    expect(concern.proposal).toMatchObject({ intentId: intent!.id, state: 'would_do' });
    expect(concern.proposal?.actionLabel)
      .toBe(buildActionLabel({ toolName: 'manage_services', input: intent!.arguments as Record<string, unknown> }));
    expect(concern.proposal?.actionLabel).toBe('Manage services: restart Spooler');
  });

  runDb('a refusal with no resolved device says what Wisp wanted, never "Target not resolved"', async () => {
    const fx = await seed();
    // An argument manage_services does not take: refused before any device is resolved.
    const proposal = restartService(fx.deviceAId, 'Spooler', fx.concernId);
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', proposals: [{ ...proposal, input: { ...proposal.input, force: true } }] });
    expect(await finalizeAssessment(ctx, result())).toBeNull();
    const [intent] = await intentsForRun(ctx.run.id);
    expect(intent).toMatchObject({ errorCode: 'wisp_refused:unknown_arguments', targetSummary: 'Target not resolved', scopeDeviceId: null });

    const concern = await listedConcern(fx);
    expect(concern.proposal).toMatchObject({ intentId: intent!.id, state: 'refused', refusal: 'unknown_arguments' });
    expect(concern.proposal?.actionLabel).toBe(buildActionLabel({ toolName: 'manage_services', input: { action: 'restart' } }));
    expect(concern.proposal?.actionLabel).toBe('Manage services: restart');
    expect(concern.proposal?.actionLabel).not.toContain('Target not resolved');
  });

  runDb('a refusal with a resolved device is described the same way, from its stored action', async () => {
    const fx = await seed();
    const { ctx, result } = await assessmentRun(fx, { live: 'ask', proposals: [] });
    const row = await recordRefusedProposal({
      agentAuth: result().agentAuth,
      run: { id: ctx.run.id, orgId: fx.orgAId, agentId: fx.agentId },
      partnerId: fx.partnerId,
      ordinal: 0,
      toolName: 'manage_services',
      input: { deviceId: fx.deviceAId, action: 'restart', serviceName: 'Spooler' },
      reason: 'restart Spooler',
      tier: 3,
      refusal: 'agent_policy_denied',
      level: 'ask',
      levelReason: 'grant_live:ask',
      concernId: fx.concernId,
      target: { deviceId: fx.deviceAId, displayName: 'proposal-host-a' },
    });
    await updateConcern(fx.concernId, { evidence: { approvalIntentId: row.id } });
    const [intent] = await intentsForRun(ctx.run.id);
    expect(intent).toMatchObject({ id: row.id, scopeDeviceId: fx.deviceAId, targetSummary: 'proposal-host-a', arguments: { action: 'restart' } });

    const concern = await listedConcern(fx);
    expect(concern.proposal).toMatchObject({ intentId: row.id, state: 'refused', refusal: 'agent_policy_denied' });
    expect(concern.proposal?.actionLabel).toBe(buildActionLabel({ toolName: 'manage_services', input: { action: 'restart' } }));
  });
});

// #12956 W02 Task 5 (wave map C7 "Guard", plan D5): one live proposal per
// effect, through the REAL finalizer. A proposal whose effect another Wisp row
// still holds stores nothing; the finalizer records `effect_guarded`, links
// the concern to the holder, and never counts the holder as a card this run
// minted.
describe('a guarded proposal links its concern to the holder (real Postgres, W02)', () => {
  /** A second open concern in org A (a ticket subject, so it never shares the seed concern's slot). */
  const ticketConcern = (fx: Fx, grantId: string) => upsertConcern({
    partnerId: fx.partnerId,
    orgId: fx.orgAId,
    subject: { kind: 'ticket', id: fx.ticketId },
    summary: 'The customer reports printing fails',
    severity: 'medium',
    evidence: { observed: 'ticket says nothing prints' },
    raisedByGrantId: grantId,
  });
  /** The concern as the given grant's concern list returns it. */
  const listedFor = async (grant: { grantId: string; revisionId: string }, concernId: string) => {
    const listed = await listConcernsForCeiling(await resolveGrantCeiling(grant.grantId, grant.revisionId));
    const concern = listed.find((c) => c.id === concernId);
    expect(concern, 'the concern is visible to the grant').toBeDefined();
    return concern!;
  };
  /** Every Wisp row of org A with this service name on device A, any run. */
  const effectRows = (fx: Fx, serviceName: string) => sys(() => db.select().from(actionIntents).where(sql`
    ${actionIntents.orgId} = ${fx.orgAId}
    AND ${actionIntents.triggerKind} = 'wisp_assessment'
    AND ${actionIntents.scopeDeviceId} = ${fx.deviceAId}
    AND ${actionIntents.arguments}->>'serviceName' = ${serviceName}`));

  runDb('two grants → one card: the second run records effect_guarded and links its concern to the first card', async () => {
    const fx = await seed();
    const other = await secondGrant(fx);
    const { id: otherConcernId } = await ticketConcern(fx, other.grantId);

    // Grant 1 (partner-wide): a pending card for the effect.
    const first = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler', fx.concernId)] });
    const r1 = first.result();
    expect(await finalizeAssessment(first.ctx, r1)).toBeNull();
    const [card] = await intentsForRun(first.ctx.run.id);
    expect(card).toMatchObject({ status: 'pending_approval', scopeDeviceId: fx.deviceAId });
    expect(r1.intentIds).toEqual([card!.id]);
    const approvalsBefore = await approvalRowsFor(card!.id);
    expect(approvalsBefore).not.toHaveLength(0);

    // Grant 2 (org A only), another run: the same effect for another concern.
    const second = await assessmentRun(fx, {
      live: 'ask', grant: other, proposals: [restartService(fx.deviceAId, 'Spooler', otherConcernId)],
    });
    const r2 = second.result();
    expect(await finalizeAssessment(second.ctx, r2)).toBeNull();

    // Exactly one card for the effect; the second run stored nothing.
    expect(await intentsForRun(second.ctx.run.id)).toHaveLength(0);
    const rows = await effectRows(fx, 'Spooler');
    expect(rows.map((r) => r.id)).toEqual([card!.id]);
    expect(rows[0]).toMatchObject({ status: 'pending_approval' });
    // Not a card this run minted, and recorded as guarded.
    expect(r2.intentIds).toEqual([]);
    expect(r2.outcome.assessmentSkipped).toEqual(['effect_guarded']);
    // No second fan-out for the holder.
    expect(await approvalRowsFor(card!.id)).toHaveLength(approvalsBefore.length);
    expect(await outboxRowsFor(card!.id)).toHaveLength(1);
    // The second concern links the first card, which still waits for a person.
    expect((await concernEvidence(otherConcernId)).approvalIntentId).toBe(card!.id);
    const listed = await listedFor(other, otherConcernId);
    expect(listed.approvalIntentId).toBe(card!.id);
    expect(listed.proposal).toMatchObject({ intentId: card!.id, state: 'awaiting_approval' });
    // The first concern is untouched.
    expect((await concernEvidence(fx.concernId)).approvalIntentId).toBe(card!.id);
  });

  // Wave map "Open rulings" 2 is the owner's. Until it is ruled, C8 stands as
  // written: the latest proposal for a concern replaces
  // `evidence.approvalIntentId`, even while the link points at a still-pending
  // card. For a guarded proposal the latest proposal IS the holder, so the
  // link ends on the holder; when the holder is the pending card the concern
  // already links, the link is unchanged. If the owner picks Option B, this
  // is the one test that changes (plan D12).
  runDb('ruling 2 (as written): a guarded proposal moves a concern\'s link from its pending card to the holder; a holder that is that card leaves it unchanged', async () => {
    const fx = await seed();
    const other = await secondGrant(fx);
    const { id: otherConcernId } = await ticketConcern(fx, other.grantId);

    // The seed concern links a pending card P for one effect (W32Time).
    const runP = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceAId, 'W32Time', fx.concernId)] });
    expect(await finalizeAssessment(runP.ctx, runP.result())).toBeNull();
    const [pendingCard] = await intentsForRun(runP.ctx.run.id);
    expect(pendingCard).toMatchObject({ status: 'pending_approval' });
    expect((await concernEvidence(fx.concernId)).approvalIntentId).toBe(pendingCard!.id);

    // The other concern links holder H, a pending card for another effect (Spooler), from grant 2.
    const runH = await assessmentRun(fx, { live: 'ask', grant: other, proposals: [restartService(fx.deviceAId, 'Spooler', otherConcernId)] });
    expect(await finalizeAssessment(runH.ctx, runH.result())).toBeNull();
    const [holder] = await intentsForRun(runH.ctx.run.id);
    expect(holder).toMatchObject({ status: 'pending_approval' });

    // (1) A Spooler proposal for the seed concern is guarded by H: the link moves from P to H.
    const moved = await assessmentRun(fx, { live: 'ask', proposals: [restartService(fx.deviceAId, 'Spooler', fx.concernId)] });
    const rMoved = moved.result();
    expect(await finalizeAssessment(moved.ctx, rMoved)).toBeNull();
    expect(rMoved.outcome.assessmentSkipped).toEqual(['effect_guarded']);
    expect(rMoved.intentIds).toEqual([]);
    expect(await intentsForRun(moved.ctx.run.id)).toHaveLength(0);
    expect((await concernEvidence(fx.concernId)).approvalIntentId).toBe(holder!.id);
    expect((await listedFor(fx, fx.concernId)).approvalIntentId).toBe(holder!.id);
    // P left the concern but still waits in the approvals inbox.
    const [stillPending] = await sys(() => db.select().from(actionIntents).where(eq(actionIntents.id, pendingCard!.id)));
    expect(stillPending).toMatchObject({ status: 'pending_approval' });
    expect(await approvalRowsFor(pendingCard!.id)).not.toHaveLength(0);

    // (2) A Spooler proposal for the other concern is guarded by the card that concern already links: unchanged.
    const same = await assessmentRun(fx, { live: 'ask', grant: other, proposals: [restartService(fx.deviceAId, 'Spooler', otherConcernId)] });
    const rSame = same.result();
    expect(await finalizeAssessment(same.ctx, rSame)).toBeNull();
    expect(rSame.outcome.assessmentSkipped).toEqual(['effect_guarded']);
    expect(rSame.intentIds).toEqual([]);
    expect((await concernEvidence(otherConcernId)).approvalIntentId).toBe(holder!.id);
    expect((await listedFor(other, otherConcernId)).approvalIntentId).toBe(holder!.id);
  });
});
