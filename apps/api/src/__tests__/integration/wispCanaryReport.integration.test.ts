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
import { eq, sql, type SQL } from 'drizzle-orm';
import { AI_AGENT_LIMIT_DEFAULTS } from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentFixWatches, aiAgentRuns, auditLogs, deviceCommands, organizationUsers, wispGrantRevisions, wispGrants } from '../../db/schema';
import { approvalRequests } from '../../db/schema/approvals';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { createAccessToken } from '../../services/jwt';
import { reportWispUnattendedAttempt } from '../../services/wisp/actionReports';
import type { WispCanaryReportWire } from '../../services/wisp/canaryReport';
import { decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { deliverWispUnattended } from '../../services/wisp/unattendedDelivery';
import { wispUnattendedAuditId } from '../../services/wisp/unattendedAudit';
import { getRequestPoolAdmission } from '../../db/poolAdmission';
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
async function approvalOf(w: UnattendedBaseWorld, intentId: string, status: 'approved' | 'denied' | 'pending' | 'expired' | 'reported'): Promise<void> {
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

/** One service check row for `name`, ingested `offsetSec` from `anchor` (computed in SQL, the column's frame). */
async function checkAt(w: UnattendedBaseWorld, name: string, status: 'running' | 'stopped', anchor: SQL, offsetSec: number): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${name}, ${status}::check_result_status,
      false, NULL::boolean,
      CAST((${anchor}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp)
    )`);
}

/**
 * A completed, dispatched attempt graded `held` by wave 2: its fix watch with
 * a hold window (claim 3 h ago, recovery 2 h ago, the verdict due 1 h ago) and
 * the readings that graded it, and (`proof`) W03a's proof recorded the way the
 * proof read records it (reserve, send, record). `stoppedInside` adds a
 * stopped reading inside the hold window, which W03a's credit judgment refuses.
 */
async function heldWindow(
  w: UnattendedBaseWorld,
  intentId: string,
  name: string,
  o: { proof: boolean; stoppedInside?: boolean },
): Promise<void> {
  await withTriggersOff([sql`UPDATE action_intents SET execution_started_at = clock_timestamp() - interval '3 hours' WHERE id = ${intentId}`]);
  const rows = (await getTestDb().execute(sql`SELECT requesting_agent_run_id AS run FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ run: string }>;
  const [watch] = await withSystemDbAccessContext(() => db.insert(aiAgentFixWatches).values({
    orgId: w.orgId, partnerId: w.partnerId, agentId: w.agentId, runId: rows[0]!.run, deviceId: w.deviceId,
    state: 'held_qualified', sourceKind: 'intent', intentId, opKeys: [OP_KEY],
    recoveryObservedAt: sql`now() - interval '2 hours'` as unknown as Date,
    dueAt: sql`now() - interval '1 hour'` as unknown as Date,
  }).returning({ id: aiAgentFixWatches.id }));
  const claimAt = sql`(SELECT execution_started_at FROM action_intents WHERE id = ${intentId})`;
  const recAt = sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${watch!.id})`;
  const dueAt = sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${watch!.id})`;
  await checkAt(w, name, 'stopped', claimAt, -300);
  await checkAt(w, name, 'running', recAt, 0);
  if (o.stoppedInside) await checkAt(w, name, 'stopped', recAt, 600);
  await checkAt(w, name, 'running', dueAt, -300);
  await withSystemDbAccessContext(async () => {
    expect(await runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${intentId}`)).toBe(1);
  });
  if (!o.proof) return;
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE ai_agent_fix_watches
       SET wisp_proof_reserved_at = clock_timestamp(),
           wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
     WHERE id = ${watch!.id} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
  const [cmd] = await withSystemDbAccessContext(() => db.insert(deviceCommands)
    .values({ deviceId: w.deviceId, type: 'get_service', payload: { name }, status: 'completed' } as never)
    .returning({ id: deviceCommands.id }));
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${watch!.id}`))).toBe(1);
}

/** A completed, dispatched attempt graded `held`, with its fix watch, a clean hold window and W03a's proof. */
async function holdWithProof(w: UnattendedBaseWorld, intentId: string): Promise<void> {
  await heldWindow(w, intentId, w.serviceName, { proof: true });
}

/**
 * The claim with a REAL command row: an authorised attempt bound to a
 * `device_commands` row holding `command` (what the agent's answer, or the
 * server's own outcome, left there).
 */
async function claimWithCommand(
  w: UnattendedBaseWorld,
  intentId: string,
  command: { status: string; result: Record<string, unknown> | null },
): Promise<string> {
  const [cmd] = await withSystemDbAccessContext(() => db.insert(deviceCommands)
    .values({ deviceId: w.deviceId, type: 'manage_services', payload: { action: 'restart' }, status: command.status, result: command.result } as never)
    .returning({ id: deviceCommands.id }));
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE action_intents
       SET status = 'executing', execution_started_at = clock_timestamp(), wisp_command_id = ${cmd!.id}
     WHERE id = ${intentId} AND status = 'approved'`))).toBe(1);
  return cmd!.id;
}

/** An act-level proposal for `name` on a fresh run under the world's grant, authorised by D4's statement. */
async function authorizedProposal(w: UnattendedBaseWorld, name: string = w.serviceName): Promise<string> {
  const id = await seedIntent({ ...w, runId: await seedRun(w) }, name);
  await authorize(id);
  return id;
}

type CanaryBody = WispCanaryReportWire;

async function canaryOf(token: string, w: Pick<UnattendedBaseWorld, 'orgId' | 'grantId'>, opKey = OP_KEY): Promise<CanaryBody> {
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 3_600_000).toISOString();
  const res = await get(app, token, canaryPath(w, from, to, opKey));
  expect(res.status).toBe(200);
  return (await res.json() as { data: CanaryBody }).data;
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
    const body = await res.json() as { data: WispCanaryReportWire };
    const r = body.data;

    expect(r).toMatchObject({ orgId: c.w.orgId, opKey: OP_KEY, grantId: c.w.grantId, from: c.from, to: c.to });
    expect(r.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // 10 proposals of this grant in the window; another grant's, the one before
    // the window and the grantless one are not in it.
    expect(r.cohort).toBe(10);
    // The four stages, each over ALL candidates: handed, authorised (awaiting
    // claim), withdrawn, not sent, unconfirmed, held. The grantless proposal
    // is in none of this grant's numbers: it is reported once, below.
    expect(r.authorized).toEqual({ value: 5, denominator: 6, missing: 0, unavailable: null, label: null });
    // Claimed: not sent, unconfirmed, held. Missing: the authorised one still awaiting its claim.
    expect(r.claimed).toEqual({ value: 3, denominator: 6, missing: 1, unavailable: null, label: 'claim_not_write' });
    // A device result: the held one. The unconfirmed one has none on record (missing); the not-sent one was never sent.
    expect(r.deviceResult).toEqual({ value: 1, denominator: 6, missing: 1, unavailable: null, label: null });
    expect(r.provenHold).toEqual({ value: 1, denominator: 6, missing: 0, unavailable: null, label: null });
    expect(r.failedResults).toEqual({ value: 0, denominator: 1, missing: 1, unavailable: null, label: null });
    expect(r.didNotHold).toEqual({ value: 0, denominator: 1, missing: 0, unavailable: null, label: null });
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
    expect(r.handedToPerson).toEqual({ value: 1, denominator: 6, missing: 0, unavailable: null, label: 'first_gate_only' });
    expect(r.handedToPersonByReason).toEqual({ [c.handedReason]: 1 });
    // The proposal whose run has no grant link: once, under the org, operation and window.
    expect(r.unattributed).toEqual({ population: 'org_operation_window', proposals: 1, candidates: 1, askRows: 0 });

    // Authorised: 5; the not-delivered attempt's final audit entry was never written.
    expect(r.auditComplete).toEqual({ value: 4, denominator: 5, missing: 1, unavailable: null, label: null });

    // Suspensions: the open one from before the window (a breach) and the
    // unconfirmed one, acknowledged at once. Every grant's attempts of the
    // org and operation: labelled as that population.
    expect(r.suspensions).toMatchObject({ population: 'org_operation', label: 'different_population' });
    expect(r.suspensions.items).toEqual([
      expect.objectContaining({ intentId: rows.outside, kind: 'failed', acknowledgedAt: null, hoursToAcknowledge: null, breached: true, openBeforeFrom: true }),
      expect.objectContaining({ intentId: rows.unconfirmed, kind: 'unconfirmed', breached: false, openBeforeFrom: false }),
    ]);
    expect(r.suspensions.items[1]!.acknowledgedAt).not.toBeNull();
    expect(r.suspensions.items[1]!.hoursToAcknowledge).toBeLessThan(1);
    expect(r.suspensions.breaches).toBe(1);

    expect(r.lateFailureRevocations).toEqual({
      value: 1, denominator: null, missing: 0, unavailable: null, label: 'different_population', population: 'org_operation',
    });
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
    const r = (await empty.json() as { data: WispCanaryReportWire }).data;
    expect(r.cohort).toBe(0);
    expect(r.authorized).toEqual({ value: 0, denominator: 0, missing: 0, unavailable: null, label: null });
    expect(r.socketAccepted).toMatchObject({ value: null, unavailable: 'not_persisted' });
  });
});

describe('GET /ai/agents/wisp-trust/canary: what each number measures (W03b, B30)', () => {
  it('the device result is the accepted result on the bound command; the delivery outcome is kept apart', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const token = await signIn(w.orgId, w.partnerId);

    // The device answered `completed` and the answer is on the command, but the
    // attempt was recorded "could not confirm" (the worker stopped before it read it).
    const answered = await authorizedProposal(w);
    await claimWithCommand(w, answered, { status: 'completed', result: { status: 'completed', exitCode: 0 } });
    await endAttempt(answered, 'indeterminate');
    // Recorded "could not confirm", then the device's failure was accepted late.
    const lateFailure = await authorizedProposal(w);
    await claimWithCommand(w, lateFailure, { status: 'failed', result: { status: 'failed', exitCode: 1, error: 'The service did not start' } });
    await endAttempt(lateFailure, 'indeterminate');
    // The server's own timeout marker is not a device result.
    const serverTimeout = await authorizedProposal(w);
    await claimWithCommand(w, serverTimeout, { status: 'failed', result: { status: 'timeout', timedOutBy: 'server' } });
    await endAttempt(serverTimeout, 'indeterminate');
    // Authorised, still waiting for its claim.
    await authorizedProposal(w);

    const r = await canaryOf(token, w);
    expect(r.cohort).toBe(4);
    // Every stage over all four candidates.
    expect(r.authorized).toEqual({ value: 4, denominator: 4, missing: 0, unavailable: null, label: null });
    expect(r.claimed).toEqual({ value: 3, denominator: 4, missing: 1, unavailable: null, label: 'claim_not_write' });
    expect(r.deviceResult).toEqual({ value: 2, denominator: 4, missing: 1, unavailable: null, label: null });
    expect(r.failedResults).toEqual({ value: 1, denominator: 2, missing: 1, unavailable: null, label: null });
    // The answered one has no verdict yet: its hold is missing, not failed.
    expect(r.provenHold).toEqual({ value: 0, denominator: 4, missing: 1, unavailable: null, label: null });
    expect(r.didNotHold).toEqual({ value: 0, denominator: 1, missing: 1, unavailable: null, label: null });
    // The delivery outcome as recorded: all three claims could not be confirmed.
    expect(r.couldNotConfirm).toEqual({ value: 3, denominator: 3, missing: 0, unavailable: null, label: null });
    expect(r.notSent).toEqual({ value: 0, denominator: 3, missing: 0, unavailable: null, label: null });
  });

  it('a proven hold is W03a credit judged at the report: a stopped reading in the hold window is not one; a held watch without proof is missing', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const token = await signIn(w.orgId, w.partnerId);
    const completed = { status: 'completed', result: { status: 'completed', exitCode: 0 } };

    const clean = await authorizedProposal(w, 'CleanSvc');
    await claimWithCommand(w, clean, completed);
    await endAttempt(clean, 'dispatched', 'completed');
    await heldWindow(w, clean, 'CleanSvc', { proof: true });

    const dirty = await authorizedProposal(w, 'DirtySvc');
    await claimWithCommand(w, dirty, completed);
    await endAttempt(dirty, 'dispatched', 'completed');
    await heldWindow(w, dirty, 'DirtySvc', { proof: true, stoppedInside: true });

    const unproven = await authorizedProposal(w, 'UnprovenSvc');
    await claimWithCommand(w, unproven, completed);
    await endAttempt(unproven, 'dispatched', 'completed');
    await heldWindow(w, unproven, 'UnprovenSvc', { proof: false });

    const r = await canaryOf(token, w);
    expect(r.deviceResult).toEqual({ value: 3, denominator: 3, missing: 0, unavailable: null, label: null });
    expect(r.provenHold).toEqual({ value: 1, denominator: 3, missing: 1, unavailable: null, label: null });
    expect(r.didNotHold).toEqual({ value: 0, denominator: 3, missing: 0, unavailable: null, label: null });
  });

  it('proposals with no grant link are reported once, under the org, operation and window, never as a grant\'s missing data', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const token = await signIn(w.orgId, w.partnerId);
    await seedIntent({ ...w, runId: await grantlessRun(w) }, w.serviceName);
    await seedIntent({ ...w, runId: await grantlessRun(w) }, w.serviceName, { assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask' });
    // A second grant of the org with no proposals at all.
    const other = await otherGrantOf(w);

    const empty = await canaryOf(token, { orgId: w.orgId, grantId: other.grantId });
    expect(empty.cohort).toBe(0);
    expect(empty.authorized).toEqual({ value: 0, denominator: 0, missing: 0, unavailable: null, label: null });
    expect(empty.handedToPerson).toMatchObject({ value: 0, denominator: 0, missing: 0 });
    expect(empty.askSample.sampled).toMatchObject({ value: 0, denominator: 0, missing: 0 });
    expect(empty.unattributed).toEqual({ population: 'org_operation_window', proposals: 2, candidates: 1, askRows: 1 });

    const own = await canaryOf(token, w);
    expect(own.authorized).toMatchObject({ denominator: 0, missing: 0 });
    expect(own.unattributed).toEqual({ population: 'org_operation_window', proposals: 2, candidates: 1, askRows: 1 });
  });

  it('a legacy attempt (no stored operation key) that still blocks the operation is listed among the suspensions', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const token = await signIn(w.orgId, w.partnerId);
    const legacyFailure = async (args: Record<string, unknown>): Promise<string> => {
      const id = await seedIntent({ ...w, runId: await seedRun(w) }, w.serviceName, {
        assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
        status: 'executing', decidedVia: 'web', decidedByUserId: w.approverId, executionStartedAt: new Date(Date.now() - 60_000),
        wispOpKey: null, wispEffectKey: null, arguments: args,
      });
      expect(await withSystemDbAccessContext(() => runSql(sql`
        UPDATE action_intents SET status = 'failed', executed_at = now(), error_code = 'execution_error'
         WHERE id = ${id}`))).toBe(1);
      await withTriggersOff([sql`
        UPDATE action_intents
           SET created_at = created_at - interval '2 days', status_changed_at = status_changed_at - interval '2 days',
               executed_at = executed_at - interval '2 days'
         WHERE id = ${id}`]);
      return id;
    };
    const legacy = await legacyFailure({ action: 'restart', serviceName: w.serviceName });
    // The same tool, another operation (keyed from its stored arguments): not this operation's suspension.
    await legacyFailure({ action: 'stop', serviceName: w.serviceName });

    const r = await canaryOf(token, w);
    expect(r.suspensions.items).toEqual([
      expect.objectContaining({ intentId: legacy, kind: 'failed', acknowledgedAt: null, breached: true, openBeforeFrom: true }),
    ]);
  });

  it('audit completeness expects the attempt phase\'s entry once an executing attempt owes it; a direct final report stays complete', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const token = await signIn(w.orgId, w.partnerId);

    const executing = await authorizedProposal(w);
    await claim(executing);
    await auditDecision(w, executing);
    const before = await canaryOf(token, w);
    expect(before.auditComplete, 'the attempt phase is owed and not yet written').toEqual({ value: 0, denominator: 1, missing: 1, unavailable: null, label: null });

    expect(await reportWispUnattendedAttempt(executing)).toMatchObject({ outcome: 'reported', phase: 'attempt' });
    const after = await canaryOf(token, w);
    expect(after.auditComplete).toEqual({ value: 1, denominator: 1, missing: 0, unavailable: null, label: null });

    // Ended before the attempt phase was reported: straight to the final report.
    const direct = await authorizedProposal(w, 'DirectSvc');
    await claim(direct);
    await endAttempt(direct, 'dispatched', 'completed');
    await auditDecision(w, direct);
    expect(await reportWispUnattendedAttempt(direct)).toMatchObject({ outcome: 'reported', phase: 'final' });
    const both = await canaryOf(token, w);
    expect(both.auditComplete).toEqual({ value: 2, denominator: 2, missing: 0, unavailable: null, label: null });
  });

  it('a person reporting a sampled Ask proposal as suspicious is a decline, whatever its expired siblings', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const token = await signIn(w.orgId, w.partnerId);
    const ask = await askProposal(w);
    expect(await decideWispUnattended(ask)).not.toBe('not_candidate');
    expect(await reasonOf(ask)).toBe('sample:level:recorded');
    await approvalOf(w, ask, 'reported');
    await approvalOf(w, ask, 'expired');
    await approvalOf(w, ask, 'expired');

    const r = await canaryOf(token, w);
    expect(r.askSample).toMatchObject({ approved: 0, declined: 1, expired: 0, pending: 0 });
  });

  it('the window is validated, filtered and echoed at one precision (milliseconds)', async () => {
    const w = await seedBaseWorld();
    const token = await signIn(w.orgId, w.partnerId);
    const to = new Date(Math.floor(Date.now() / 1000) * 1000);
    const toIso = to.toISOString();
    const ninetyDays = 90 * 86_400_000;
    // Finer than a millisecond: refused, never rounded one way for the check and another for the filter.
    const startIso = new Date(to.getTime() - ninetyDays).toISOString();
    for (const [from, until] of [
      // A positive window shorter than a millisecond.
      ['2026-01-01T00:00:00.0001Z', '2026-01-01T00:00:00.0009Z'],
      // 90 days and 0.9 ms: over the limit, though both ends read to the millisecond are exactly 90 days apart.
      [startIso, toIso.replace('.000Z', '.0009Z')],
      [startIso.replace('.000Z', '.000001Z'), toIso],
    ] as const) {
      const res = await get(app, token, canaryPath(w, from, until));
      expect(res.status, `${from} .. ${until}`).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_window' });
    }
    const over = await get(app, token, canaryPath(w, new Date(to.getTime() - ninetyDays - 1).toISOString(), toIso));
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({ code: 'window_too_long' });
    // Exactly 90 days, the start given with an offset: accepted and echoed in UTC at milliseconds.
    const from = new Date(to.getTime() - ninetyDays);
    const offsetFrom = `${new Date(from.getTime() + 2 * 3_600_000).toISOString().slice(0, 23)}+02:00`;
    const ok = await get(app, token, canaryPath(w, offsetFrom, toIso));
    expect(ok.status).toBe(200);
    expect((await ok.json() as { data: CanaryBody }).data).toMatchObject({ from: from.toISOString(), to: toIso });
  });

  it('the report reads in its own transaction: the request holds no other connection while it does', async () => {
    const w = await seedBaseWorld();
    const token = await signIn(w.orgId, w.partnerId);
    const admission = getRequestPoolAdmission();
    expect(admission, 'the request pool gate is registered').not.toBeNull();
    const acquire = vi.spyOn(admission!, 'acquire');
    try {
      await canaryOf(token, w);
      expect(acquire).toHaveBeenCalled();
      const nested = acquire.mock.calls.filter(([, options]) => options?.nested === true).map(([label]) => label);
      expect(nested, 'no permit is taken while the request already holds one').toEqual([]);
    } finally {
      acquire.mockRestore();
    }
  });
});
