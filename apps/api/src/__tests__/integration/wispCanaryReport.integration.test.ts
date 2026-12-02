/**
 * #12956 W03b (plan B30, "What the canary measures"; wave map C10): the canary
 * report through the real route on real Postgres.
 *
 * One armed world under one grant, and a cohort that holds every kind of
 * proposal the report must count: an Ask proposal sampled as individually
 * eligible (and approved by a person), one a person approved before any
 * sample, one never sampled, one nobody could approve, one handed to a person
 * by the unattended decision, one authorised by the REAL decision (awaiting
 * its claim), one withdrawn by the REAL delivery, one not delivered, one that
 * could not be confirmed, one completed and held with its proof. The Ask,
 * fast-approved, unsampled, no-approver and handed-to-person proposals carry
 * NULL `wisp_decision_promotion_id` (the lifecycle guard requires a promotion
 * id on every authorised row, so the authorised ones carry one). Excluded:
 * a proposal of another grant, and one created before the window. Counted as
 * missing: a proposal whose run has no grant link, and the not-delivered
 * attempt's absent final audit entry.
 *
 * Fixture: the body is captured as `canary.json` for the web parser tests
 * (`captureWispTrustFixture`; regenerate with WISP_TRUST_FIXTURE_DIR).
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { AI_AGENT_LIMIT_DEFAULTS, type WispCanaryReportDto } from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentFixWatches, aiAgentRuns, auditLogs, deviceCommands, organizationUsers, wispGrantRevisions, wispGrants } from '../../db/schema';
import { approvalRequests } from '../../db/schema/approvals';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { createAccessToken } from '../../services/jwt';
import { reportWispUnattendedAttempt } from '../../services/wisp/actionReports';
import { decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import { wispUnattendedAuditId } from '../../services/wisp/unattendedAudit';
import { indexMounts, loadMountedRouter } from '../helpers/indexMounts';
import { captureWispTrustFixture } from '../helpers/wispTrustFixtures';
import { assignUserToOrganization, createRole, createUser, grantRolePermissions } from './db-utils';
import {
  OP_KEY,
  acknowledge,
  armActing,
  authorize,
  claim,
  endAttempt,
  repromote,
  runSql,
  seedBaseWorld,
  seedIntent,
  seedRun,
  setKill,
  withTriggersOff,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

const TEST_FILE = 'src/__tests__/integration/wispCanaryReport.integration.test.ts';
const DEFAULT_BAR = Math.max(AI_AGENT_LIMIT_DEFAULTS.promoteThreshold, AI_AGENT_LIMIT_DEFAULTS.sweepPromoteThreshold);

async function buildApp(): Promise<Hono> {
  const mounts = indexMounts.filter((m) => m.owner === 'api' && (m.path === '/ai/agents' || m.path.startsWith('/ai/agents/')));
  const api = new Hono();
  for (const mount of mounts) api.route(mount.path, await loadMountedRouter(mount.expression));
  const app = new Hono();
  app.route('/api/v1', api);
  return app;
}

/** An organization user with every permission, signed in with MFA satisfied (optionally site-restricted). */
async function signIn(orgId: string, partnerId: string, siteIds?: string[]): Promise<string> {
  const user = await createUser({ partnerId, orgId, email: `wisp-canary-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization',
    mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

function get(app: Hono, token: string, path: string): Promise<Response> {
  return Promise.resolve(app.request(path, { headers: { Authorization: `Bearer ${token}` } }));
}

function canaryPath(w: Pick<UnattendedBaseWorld, 'orgId' | 'grantId'>, from: string, to: string, opKey = OP_KEY): string {
  const q = new URLSearchParams({ orgId: w.orgId, opKey, grantId: w.grantId, from, to });
  return `/api/v1/ai/agents/wisp-trust/canary?${q.toString()}`;
}

async function reasonOf(intentId: string): Promise<string | null> {
  const rows = (await getTestDb().execute(sql`SELECT wisp_unattended_reason AS r FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ r: string | null }>;
  return rows[0]!.r;
}

async function promotionIdOf(intentId: string): Promise<string | null> {
  const rows = (await getTestDb().execute(sql`SELECT wisp_decision_promotion_id AS p FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ p: string | null }>;
  return rows[0]!.p;
}

/** The decision's audit entry, for an attempt authorised by the test's own D4 statement (the real decision writes its own). */
async function auditDecision(w: UnattendedBaseWorld, intentId: string): Promise<void> {
  await withSystemDbAccessContext(() => db.insert(auditLogs).values({
    id: wispUnattendedAuditId(intentId, 'decision', 'authorized'),
    orgId: w.orgId,
    actorType: 'ai_agent',
    actorId: w.agentId,
    action: 'action_intent.approved',
    resourceType: 'action_intent',
    resourceId: intentId,
    result: 'success',
  } as never));
}

/** A person's answer on an Ask proposal's approval request. */
async function approvalOf(w: UnattendedBaseWorld, intentId: string, status: 'approved' | 'denied' | 'pending' | 'expired'): Promise<void> {
  await getTestDb().insert(approvalRequests).values({
    userId: w.approverId,
    intentId,
    requestingClientLabel: 'Wisp',
    actionLabel: 'Restart a service',
    actionToolName: 'manage_services',
    riskTier: 'medium',
    riskSummary: 'The service restarts',
    status,
    expiresAt: new Date(Date.now() + 3_600_000),
    ...(status === 'pending' ? {} : { decidedAt: new Date() }),
  } as never);
}

/** A fresh run of the baseline agent under the world's grant, and an act-level proposal on it. */
async function actProposal(w: UnattendedBaseWorld): Promise<string> {
  const runId = await seedRun(w);
  return seedIntent({ ...w, runId }, w.serviceName);
}

async function askProposal(w: UnattendedBaseWorld, over: Partial<NewActionIntent> = {}): Promise<string> {
  const runId = await seedRun(w);
  return seedIntent({ ...w, runId }, w.serviceName, {
    assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask', ...over,
  });
}

/** A completed, dispatched attempt graded `held`, with its fix watch and W03a's proof (reserve, send, record). */
async function holdWithProof(w: UnattendedBaseWorld, intentId: string): Promise<void> {
  const rows = (await getTestDb().execute(sql`SELECT requesting_agent_run_id AS run FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ run: string }>;
  const [watch] = await withSystemDbAccessContext(() => db.insert(aiAgentFixWatches).values({
    orgId: w.orgId, partnerId: w.partnerId, agentId: w.agentId, runId: rows[0]!.run, deviceId: w.deviceId,
    state: 'held_qualified', sourceKind: 'intent', intentId, opKeys: [OP_KEY],
  }).returning({ id: aiAgentFixWatches.id }));
  await withSystemDbAccessContext(async () => {
    expect(await runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${intentId}`)).toBe(1);
  });
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
     WHERE id = ${watch!.id} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
  const [cmd] = await withSystemDbAccessContext(() => db.insert(deviceCommands)
    .values({ deviceId: w.deviceId, type: 'get_service', payload: { name: w.serviceName }, status: 'completed' } as never)
    .returning({ id: deviceCommands.id }));
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${watch!.id}`))).toBe(1);
}

/** A second, org-scoped grant of the same partner for the same org (its proposals are not this grant's cohort). */
async function otherGrantOf(w: UnattendedBaseWorld): Promise<{ grantId: string; revisionId: string }> {
  return withSystemDbAccessContext(async () => {
    const [g] = await db.insert(wispGrants).values({
      partnerId: w.partnerId, orgId: w.orgId, grantorUserId: w.grantorId, status: 'active',
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: g!.id, partnerId: w.partnerId, revision: 1,
      ceilingSnapshot: { version: 1, permissionKeys: [], orgIds: [w.orgId], siteIds: null, toolAllowlist: null, deniedTools: [], partnerWide: false } as never,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, g!.id));
    return { grantId: g!.id, revisionId: r!.id };
  });
}

/** A run of the baseline agent that carries no grant link (an assessment run cannot be placed under any grant). */
async function grantlessRun(w: UnattendedBaseWorld): Promise<string> {
  const [run] = await withSystemDbAccessContext(() => db.insert(aiAgentRuns).values({
    agentId: w.agentId, orgId: w.orgId, deviceId: null, triggerKind: 'schedule',
    dedupeKey: `wisp-canary-${randomUUID()}`, modeAtStart: 'shadow', policySnapshot: { schemaVersion: 1 } as never,
  }).returning({ id: aiAgentRuns.id }));
  return run!.id;
}

interface Cohort {
  w: UnattendedBaseWorld;
  token: string;
  from: string;
  to: string;
  rows: Record<string, string>;
  withdrawnReason: string;
  handedReason: string;
}

async function seedCohort(): Promise<Cohort> {
  const w = await seedBaseWorld();
  armActing(w.orgId);
  const token = await signIn(w.orgId, w.partnerId);
  const rows: Record<string, string> = {};

  // Decisions first, while nothing blocks the operation and no attempt is in flight.
  rows.askSampled = await askProposal(w);
  expect(await decideWispUnattended(rows.askSampled)).not.toBe('not_candidate');
  expect(await reasonOf(rows.askSampled), 'the Ask proposal was sampled as individually eligible').toBe('sample:level:recorded');
  await approvalOf(w, rows.askSampled, 'approved');

  rows.policyAuthorized = await actProposal(w);
  await decideWispUnattended(rows.policyAuthorized);
  expect(await reasonOf(rows.policyAuthorized), 'the real decision authorised it').toBe('authorized');

  // A service the policy does not list: the real decision hands it to a person.
  rows.handed = await seedIntent({ ...w, runId: await seedRun(w) }, 'W32Time');
  await decideWispUnattended(rows.handed);
  const handed = await reasonOf(rows.handed);
  expect(handed, 'the real decision handed it to a person').toMatch(/^person:/);

  rows.fastApproved = await askProposal(w, {
    status: 'approved', decidedVia: 'web', decidedByUserId: w.approverId, decidedAt: new Date(),
  });
  expect(await decideWispUnattended(rows.fastApproved)).toBe('not_candidate');
  await approvalOf(w, rows.fastApproved, 'approved');

  rows.unsampled = await askProposal(w);
  rows.noApprover = await askProposal(w, { status: 'cancelled', errorCode: 'no_eligible_approvers' });

  // Withdrawn by the REAL delivery (its claim re-checks every term; nothing has an agent to send to).
  rows.withdrawn = await actProposal(w);
  await decideWispUnattended(rows.withdrawn);
  expect(await reasonOf(rows.withdrawn), 'the real decision authorised it').toBe('authorized');
  const delivered = await deliverWispUnattended(rows.withdrawn);
  expect(delivered.outcome, 'the delivery withdrew the attempt').toBe('withdrawn');
  const withdrawnReason = (delivered as { reason: string }).reason;
  await reportWispUnattendedAttempt(rows.withdrawn);

  // Not delivered: claimed, the command never sent (the delivery's own terminal write).
  rows.notSent = await actProposal(w);
  await authorize(rows.notSent);
  await claim(rows.notSent);
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE action_intents SET status = 'failed', executed_at = now(), wisp_dispatch = 'not_dispatched', error_code = 'wisp_not_delivered'
     WHERE id = ${rows.notSent}`))).toBe(1);
  await auditDecision(w, rows.notSent);
  // Its final report is never written: the audit entry is missing, and counted.

  rows.unconfirmed = await actProposal(w);
  await authorize(rows.unconfirmed);
  await claim(rows.unconfirmed);
  await endAttempt(rows.unconfirmed, 'indeterminate');
  await auditDecision(w, rows.unconfirmed);
  await reportWispUnattendedAttempt(rows.unconfirmed);
  await acknowledge({ ...w, intentId: rows.unconfirmed }, rows.unconfirmed);

  rows.held = await actProposal(w);
  await authorize(rows.held);
  await claim(rows.held);
  await endAttempt(rows.held, 'dispatched', 'completed');
  await holdWithProof(w, rows.held);
  await auditDecision(w, rows.held);
  await reportWispUnattendedAttempt(rows.held);

  // Excluded: another grant's proposal.
  const other = await otherGrantOf(w);
  const otherRun = await seedRun({ ...w, grantId: other.grantId, revisionId: other.revisionId });
  rows.otherGrant = await seedIntent({ ...w, runId: otherRun }, w.serviceName);

  // Counted as missing: a proposal whose run carries no grant link.
  rows.unattributed = await seedIntent({ ...w, runId: await grantlessRun(w) }, w.serviceName);

  // Excluded: created before the window. A person-approved dispatched failure
  // two days old and never acknowledged: still listed as a suspension open
  // before the window, and a breach.
  rows.outside = await askProposal(w, {
    status: 'executing', decidedVia: 'web', decidedByUserId: w.approverId, executionStartedAt: new Date(Date.now() - 60_000),
  });
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE action_intents SET status = 'failed', executed_at = now(), wisp_dispatch = 'dispatched', error_code = 'execution_error'
     WHERE id = ${rows.outside}`))).toBe(1);
  await withTriggersOff([sql`
    UPDATE action_intents
       SET created_at = created_at - interval '2 days',
           status_changed_at = status_changed_at - interval '2 days',
           executed_at = executed_at - interval '2 days'
     WHERE id = ${rows.outside}`]);

  // A late failure ended the promotion inside the window.
  await repromote(w);

  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 3_600_000).toISOString();
  return { w, token, from, to, rows, withdrawnReason, handedReason: handed!.slice('person:'.length) };
}

let app: Hono;
beforeEach(async () => {
  app = await buildApp();
  await setKill(false);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('GET /ai/agents/wisp-trust/canary (W03b, B30)', () => {
  it('counts every proposal of the grant in the window, joins what exists, and counts what is missing', async () => {
    const c = await seedCohort();
    const { rows } = c;
    // The cohort is not filtered by the promotion: these carry none.
    for (const key of ['askSampled', 'fastApproved', 'unsampled', 'noApprover', 'handed']) {
      expect(await promotionIdOf(rows[key]!), `${key} has no decision promotion`).toBeNull();
    }

    const res = await get(app, c.token, canaryPath(c.w, c.from, c.to));
    expect(res.status).toBe(200);
    const body = await res.json() as { data: WispCanaryReportDto };
    const r = body.data;

    expect(r).toMatchObject({ orgId: c.w.orgId, opKey: OP_KEY, grantId: c.w.grantId, from: c.from, to: c.to });
    expect(r.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // 10 proposals of this grant in the window; another grant's, the one before
    // the window and the grantless one are not in it.
    expect(r.cohort).toBe(10);
    // Candidates: handed, authorised (awaiting claim), withdrawn, not sent, unconfirmed, held.
    // Missing: the grantless act proposal (it cannot be attributed).
    expect(r.authorized).toEqual({ value: 5, denominator: 6, missing: 1, unavailable: null, label: null });
    // Claimed: not sent, unconfirmed, held. Missing: the authorised one still awaiting its claim.
    expect(r.claimed).toEqual({ value: 3, denominator: 5, missing: 1, unavailable: null, label: 'claim_not_write' });
    expect(r.deviceResult).toEqual({ value: 1, denominator: 3, missing: 0, unavailable: null, label: null });
    expect(r.provenHold).toEqual({ value: 1, denominator: 1, missing: 0, unavailable: null, label: null });
    expect(r.socketAccepted).toEqual({ value: null, denominator: 3, missing: 0, unavailable: 'not_persisted', label: null });
    expect(r.notSent).toEqual({ value: 1, denominator: 3, missing: 0, unavailable: null, label: null });
    expect(r.couldNotConfirm).toEqual({ value: 1, denominator: 3, missing: 0, unavailable: null, label: null });
    expect(r.withdrawn).toEqual({ value: 1, denominator: 5, missing: 1, unavailable: null, label: null });
    expect(r.withdrawnByReason).toEqual({ [c.withdrawnReason]: 1 });
    expect(r.deviceTimeouts).toEqual({ value: null, denominator: 1, missing: 0, unavailable: 'stored_as_failed', label: null });

    // Ask rows: sampled, fast-approved, unsampled, no-approver.
    expect(r.askSample).toEqual({
      sampled: { value: 1, denominator: 4, missing: 2, unavailable: null, label: 'individually_eligible_when_sampled' },
      approved: 1, declined: 0, expired: 0, pending: 0, noApprover: 1, notSampled: 2,
    });
    expect(r.handedToPerson).toEqual({ value: 1, denominator: 6, missing: 1, unavailable: null, label: 'first_gate_only' });
    expect(r.handedToPersonByReason).toEqual({ [c.handedReason]: 1 });

    // Authorised: 5; the not-delivered attempt's final audit entry was never written.
    expect(r.auditComplete).toEqual({ value: 4, denominator: 5, missing: 1, unavailable: null, label: null });

    // Suspensions: the open one from before the window (a breach) and the unconfirmed one, acknowledged at once.
    expect(r.suspensions.items).toEqual([
      expect.objectContaining({ intentId: rows.outside, kind: 'failed', acknowledgedAt: null, hoursToAcknowledge: null, breached: true, openBeforeFrom: true }),
      expect.objectContaining({ intentId: rows.unconfirmed, kind: 'unconfirmed', breached: false, openBeforeFrom: false }),
    ]);
    expect(r.suspensions.items[1]!.acknowledgedAt).not.toBeNull();
    expect(r.suspensions.items[1]!.hoursToAcknowledge).toBeLessThan(1);
    expect(r.suspensions.breaches).toBe(1);

    expect(r.lateFailureRevocations).toEqual({ value: 1, denominator: null, missing: 0, unavailable: null, label: null });
    expect(r.provenHolds).toEqual({ value: 0, denominator: null, missing: 0, unavailable: null, label: 'different_population', bar: DEFAULT_BAR });
    expect(r.proposedAnyway).toEqual({ value: null, denominator: null, missing: 0, unavailable: 'external', label: 'external' });
    // The real decision reserved the one device; one device at 100% allows one.
    expect(r.exposureUsed).toEqual({ value: 1, denominator: 1, missing: 0, unavailable: null, label: 'point_in_time' });

    captureWispTrustFixture('canary', { status: res.status, body }, TEST_FILE);
  });

  it('a site-restricted reader is withheld; more than 90 days is 400; a grant of another partner is 404', async () => {
    const w = await seedBaseWorld();
    const token = await signIn(w.orgId, w.partnerId);
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date().toISOString();

    const restricted = await signIn(w.orgId, w.partnerId, [w.siteId]);
    const withheld = await get(app, restricted, canaryPath(w, from, to));
    expect(withheld.status).toBe(200);
    expect(await withheld.json()).toEqual({ data: { withheld: 'site_restricted' } });

    const long = await get(app, token, canaryPath(w, new Date(Date.now() - 91 * 86_400_000).toISOString(), to));
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({ code: 'window_too_long' });

    const other = await seedBaseWorld();
    const foreign = await get(app, token, canaryPath({ orgId: w.orgId, grantId: other.grantId }, from, to));
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ code: 'grant_not_found' });

    // An empty window is a report of zeros over zero, never a missing number.
    const empty = await get(app, token, canaryPath(w, from, to, 'manage_services:stop'));
    expect(empty.status).toBe(200);
    const r = (await empty.json() as { data: WispCanaryReportDto }).data;
    expect(r.cohort).toBe(0);
    expect(r.authorized).toEqual({ value: 0, denominator: 0, missing: 0, unavailable: null, label: null });
    expect(r.socketAccepted).toMatchObject({ value: null, unavailable: 'not_persisted' });
  });
});
