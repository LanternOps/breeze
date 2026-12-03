/**
 * #12956 W02 Task 12 (R9, plan D8/D10, wave map C10) — the Wisp trust report
 * and the acknowledgement route, end to end on real Postgres and Redis.
 *
 * The app is composed from index.ts's own `/ai/agents*` mounts, in index.ts's
 * order, with no injected auth: each router's `authMiddleware` reads a real
 * JWT and opens the real request context (`withDbAccessContext`), so a router
 * that is unmounted, shadowed by `aiAgentsRoutes`' `/:id`, or missing its own
 * auth gate does not reach its handler. Step-up grants are minted into the
 * real grant store for the exact binding the route computes.
 *
 * What is proved here:
 *  - the counts by operation key, including legacy rows keyed from their
 *    stored arguments, `execute_command` sub-operations as separate rows, and
 *    legacy redacted refusals counted as `unclassified`;
 *  - the site rule: a site-restricted caller gets `withheld` from both GETs;
 *  - the suspensions page is independent of the operations list (an operation
 *    past the report's top 50 is still listed) and pages by cursor;
 *  - the acknowledgement needs a step-up grant bound to exactly the attempts
 *    shown — an MFA session alone is refused — writes its audit row exactly
 *    once in the same transaction, and a failed audit insert leaves the
 *    attempts unacknowledged;
 *  - W03a (A20, wave map C10 "Trust row"): the pilot operation is always
 *    listed for an authorized reader, with its credited count, bar, earliest
 *    credited success, blocked reason, and its promotion (who requested, who
 *    approved, when) or why it no longer counts, with acting off; a quiet
 *    promoted org still shows the row, and its revoke works by the id shown.
 *
 * Fixtures are per-test (`./setup` truncates Postgres and flushes Redis before
 * each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { generate, generateSecret } from 'otplib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { getRequestPoolAdmission } from '../../db/poolAdmission';
import { authRoutes } from '../../routes/auth';
import { encryptMfaTotpSecret } from '../../services/mfaSecretCrypto';
import { AI_AGENT_LIMIT_DEFAULTS, type WispAcknowledgeKind, type WispActingLineDto } from '@breeze/shared';
import {
  actionIntents,
  aiAgentFixWatches,
  aiAgentOpEvidence,
  aiAgentRuns,
  aiAgents,
  auditLogs,
  deviceCommands,
  organizationUsers,
  users,
} from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { createAccessToken } from '../../services/jwt';
import { mintStepUpGrant, wispAcknowledgeResourceDigest } from '../../services/mfaStepUpGrant';
import { indexMounts, loadMountedRouter } from '../helpers/indexMounts';
import { captureWispTrustFixture } from '../helpers/wispTrustFixtures';
import { readWispPromotion } from '../../services/wisp/promotions';
import { loadWispTrustReport } from '../../services/wisp/trustReport';
import * as unattended from './wispUnattendedFixtures';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';

// One test forces the audit insert to fail: the row it builds carries an actor
// id the uuid column refuses, so the INSERT itself errors inside the
// acknowledgement's transaction.
const { auditFault } = vi.hoisted(() => ({ auditFault: { on: false } }));
vi.mock('../../services/auditEvents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auditEvents')>();
  return {
    ...actual,
    buildAuditLogParams: (...args: Parameters<typeof actual.buildAuditLogParams>) => {
      const params = actual.buildAuditLogParams(...args);
      return auditFault.on ? { ...params, actorId: 'not-a-uuid' } : params;
    },
  };
});

// The graduation lanes are read through the real service; one test commits a
// credited hold just before they are read, to prove they come from the
// report's own snapshot (the hook runs once, then clears).
const { graduationHook } = vi.hoisted(() => ({ graduationHook: { before: null as null | (() => Promise<void>) } }));
vi.mock('../../services/aiAgents/graduationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/aiAgents/graduationService')>();
  return {
    ...actual,
    loadWispAssessmentGraduations: async (...args: Parameters<typeof actual.loadWispAssessmentGraduations>) => {
      const before = graduationHook.before;
      graduationHook.before = null;
      if (before) await before();
      return actual.loadWispAssessmentGraduations(...args);
    },
  };
});

const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'a'.repeat(64)}`;
const STEP_UP_REQUIRED = { error: 'Step-up required', code: 'STEP_UP_REQUIRED' };

/**
 * The web's parser tests (apps/web/src/lib/wispTrustReport.test.ts) read the
 * real bodies of these routes from committed files under the web app's
 * `src/lib/__fixtures__/wispTrust/`. They are rewritten when
 * WISP_TRUST_FIXTURE_DIR names that directory; otherwise each live body's shape
 * is compared with the committed file (`captureWispTrustFixture`).
 */
function writeFixture(name: string, status: number, body: unknown): void {
  captureWispTrustFixture(name, { status, body }, 'src/__tests__/integration/wispTrustReport.integration.test.ts');
}

/** The `/ai/agents*` mounts of index.ts, in its order, under `/api/v1`. */
async function buildApp(): Promise<Hono> {
  const mounts = indexMounts.filter((m) => m.owner === 'api' && (m.path === '/ai/agents' || m.path.startsWith('/ai/agents/')));
  expect(mounts.map((m) => m.path)).toContain('/ai/agents/wisp-trust');
  const api = new Hono();
  for (const mount of mounts) api.route(mount.path, await loadMountedRouter(mount.expression));
  const app = new Hono();
  app.route('/api/v1', api);
  return app;
}

interface Person {
  userId: string;
  sid: string;
  token: string;
}

interface World {
  orgId: string;
  partnerId: string;
  siteId: string;
  deviceId: string;
  agentId: string;
  admin: Person;
}

/** An organization user with every permission, signed in with MFA satisfied. */
async function signIn(orgId: string, partnerId: string, siteIds?: string[]): Promise<Person> {
  const user = await createUser({ partnerId, orgId, email: `wisp-trust-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) {
    await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  }
  const sid = randomUUID();
  const token = await createAccessToken({
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId,
    partnerId,
    scope: 'organization',
    // A session that satisfied MFA at login: not a step-up for this action.
    mfa: true,
    aep: 1,
    mep: 1,
    sid,
  });
  return { userId: user.id, sid, token };
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  await getTestDb().execute(sql`UPDATE devices SET display_name = 'Front desk PC' WHERE id = ${device.id}`);
  const admin = await signIn(org.id, partner.id);
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp trust', createdBy: admin.userId })
      .returning({ id: aiAgents.id }),
  );
  return { orgId: org.id, partnerId: partner.id, siteId: site.id, deviceId: device.id, agentId: agent!.id, admin };
}

/** One agent run (under `agentId`, the world's agent by default) and one Wisp intent under it, inserted in system scope. */
async function seedIntent(w: World, over: Partial<NewActionIntent> = {}, agentId: string = w.agentId): Promise<{ id: string; runId: string }> {
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-trust-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });
    const [row] = await db
      .insert(actionIntents)
      .values({
        orgId: w.orgId,
        partnerId: w.partnerId,
        requestedByUserId: null,
        requestingApiKeyId: null,
        requestingAgentRunId: run!.id,
        source: 'ai_agent',
        originPrincipalKind: 'ai_agent',
        originPrincipalId: agentId,
        actionName: 'manage_services',
        actionVersion: 1,
        arguments: { action: 'restart', serviceName: 'Spooler' },
        argumentDigest: 'a'.repeat(64),
        targetSummary: 'Restart Spooler',
        impactSummary: 'The service restarts',
        reason: 'Wisp trust fixture',
        riskTier: 3,
        idempotencyKey: `wisp-proposal:${run!.id}:0`,
        correlationId: randomUUID(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        scopeKind: 'device',
        scopeDeviceId: w.deviceId,
        triggerKind: 'wisp_assessment',
        assessmentAutonomy: 'ask',
        assessmentAutonomyReason: 'grant_live:ask',
        wispOpKey: OP_KEY,
        wispEffectKey: EFFECT_KEY,
        status: 'pending_approval',
        ...over,
      })
      .returning({ id: actionIntents.id });
    return { id: row!.id, runId: run!.id };
  });
}

async function runSql(statement: SQL): Promise<number> {
  const res = (await db.execute(statement)) as unknown as { count?: number; rowCount?: number };
  return res.count ?? res.rowCount ?? -1;
}

/** A claimed attempt ended the way the release worker ends it (system scope, one statement). */
async function seedTerminal(
  w: World,
  to: 'completed' | 'failed',
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate' | null,
  over: Partial<NewActionIntent> = {},
  errorCode: string | null = to === 'failed' ? 'tool_returned_error' : null,
): Promise<{ id: string; runId: string }> {
  const s = await seedIntent(w, {
    status: 'executing',
    decidedVia: 'web',
    decidedByUserId: w.admin.userId,
    executionStartedAt: new Date(Date.now() - 60_000),
    ...over,
  });
  const n = await withSystemDbAccessContext(() => runSql(sql`
    UPDATE action_intents
       SET status = ${to}, executed_at = now(), wisp_dispatch = ${dispatch}, error_code = ${errorCode}
     WHERE id = ${s.id}`));
  expect(n).toBe(1);
  return s;
}

function seedDispatchedFailure(w: World, over: Partial<NewActionIntent> = {}) {
  return seedTerminal(w, 'failed', 'dispatched', over);
}

async function seedVerdict(w: World, verdict: 'held' | 'did_not_hold' | 'unknown', over: Partial<NewActionIntent> = {}) {
  const s = await seedTerminal(w, 'completed', 'dispatched', over);
  const state: AiAgentFixWatchState = verdict === 'held' ? 'held_qualified' : verdict === 'did_not_hold' ? 'recurred' : 'inconclusive';
  await withSystemDbAccessContext(async () => {
    await db.insert(aiAgentFixWatches).values({
      orgId: w.orgId,
      partnerId: w.partnerId,
      agentId: w.agentId,
      runId: s.runId,
      deviceId: w.deviceId,
      state,
      sourceKind: 'intent',
      intentId: s.id,
      opKeys: [OP_KEY],
    });
    expect(await runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict} WHERE id = ${s.id}`)).toBe(1);
  });
  return s;
}

function request(app: Hono, person: Person, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${person.token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
}

interface ShownAttempt { intentId: string; kind: WispAcknowledgeKind; adverseAt: string }

async function grantFor(w: World, person: Person, opKey: string, attempts: ShownAttempt[], reason: string): Promise<string> {
  const grant = await mintStepUpGrant({
    userId: person.userId,
    operation: 'wisp_acknowledge_failures',
    authEpoch: 1,
    mfaEpoch: 1,
    sid: person.sid,
    resourceDigest: wispAcknowledgeResourceDigest({ orgId: w.orgId, opKey, attempts, reason }),
  });
  if (!grant) throw new Error('grant mint failed (Redis?)');
  return grant;
}

async function suspensions(app: Hono, w: World, person: Person = w.admin, cursor?: string) {
  const query = cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`;
  const res = await request(app, person, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}${query}`);
  expect(res.status).toBe(200);
  return (await res.json()).data as {
    items: Array<ShownAttempt & { opKey: string; deviceName: string | null }>;
    next: { adverseAt: string; intentId: string } | null;
  };
}

function shown(items: readonly ShownAttempt[]): ShownAttempt[] {
  return items.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt }));
}

async function ackRows(ids: string[]) {
  return getTestDb()
    .select({ id: actionIntents.id, wispAckAt: actionIntents.wispAckAt, wispAckByUserId: actionIntents.wispAckByUserId, wispAckReason: actionIntents.wispAckReason })
    .from(actionIntents)
    .where(inArray(actionIntents.id, ids));
}

async function expectUnacknowledged(ids: string[]): Promise<void> {
  const rows = await ackRows(ids);
  expect(rows).toHaveLength(ids.length);
  for (const row of rows) expect(row).toMatchObject({ wispAckAt: null, wispAckByUserId: null, wispAckReason: null });
}

async function ackAudits(orgId: string) {
  return getTestDb()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.orgId, orgId), eq(auditLogs.action, 'wisp.failures.acknowledged')));
}

let app: Hono;
beforeEach(async () => {
  auditFault.on = false;
  graduationHook.before = null;
  app = await buildApp();
});

describe('GET /ai/agents/wisp-trust', () => {
  it('GET reaches the handler: mounted before /ai/agents, behind its own authMiddleware', async () => {
    const w = await seedWorld();
    const res = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=7`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toMatchObject({ orgId: w.orgId, windowDays: 7, unclassified: 0, legacyRowsOmitted: 0 });
    // Only the always-listed pilot operation.
    expect(data.operations.map((o: { opKey: string }) => o.opKey)).toEqual([OP_KEY]);
    expect(data.totals.proposed).toBe(0);
    expect(Date.parse(data.generatedAt)).not.toBeNaN();

    // Without credentials the router's own gate answers, not a handler.
    const bare = await app.request(`/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`);
    expect(bare.status).toBe(401);
  });

  it('counts each attempt by its operation, from status, codes, decision channel, disposition and verdict', async () => {
    const w = await seedWorld();
    await seedIntent(w); // awaiting approval
    await seedIntent(w, { status: 'cancelled', errorCode: 'wisp_record_only' });
    await seedIntent(w, { status: 'cancelled', errorCode: 'wisp_refused:outside_ceiling', arguments: { action: 'restart' } });
    await seedIntent(w, { status: 'rejected', decidedVia: 'web', decidedByUserId: w.admin.userId });
    await seedIntent(w, { status: 'expired' });
    await seedIntent(w, { status: 'approved', decidedVia: 'policy' });
    await seedDispatchedFailure(w);
    await seedTerminal(w, 'failed', 'indeterminate');
    await seedTerminal(w, 'failed', 'not_dispatched', {}, 'wisp_service_running');
    await seedTerminal(w, 'failed', 'not_dispatched', {}, 'wisp_service_unconfirmed');
    // Approved, never sent for another reason: a command with no row, a stop before the tool ran.
    await seedTerminal(w, 'failed', 'not_dispatched', {}, 'tool_returned_error');
    await seedTerminal(w, 'failed', 'not_dispatched', {}, 'session_required');
    await seedVerdict(w, 'held');
    await seedVerdict(w, 'did_not_hold');
    // Outside a 7-day window, inside 30 days.
    await seedIntent(w, { createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000) });

    const res = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=7`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.operations).toHaveLength(1);
    const [restart] = data.operations;
    expect(restart.opKey).toBe(OP_KEY);
    expect(restart.counts).toEqual({
      proposed: 14,
      notSent: 2,
      awaitingApproval: 1,
      acceptedByPerson: 8,
      acceptedByPolicy: 1,
      declined: 1,
      expiredOrWithdrawn: 1,
      notRunRunning: 1,
      notRunUnconfirmed: 1,
      notRunOther: 2,
      // W03b: nothing here was withdrawn or left undelivered after a policy authorisation.
      notRunWithdrawn: 0,
      notRunNotDelivered: 0,
      done: 2,
      failed: 1,
      indeterminate: 1,
      held: 1,
      didNotHold: 1,
      unknown: 0,
      checking: 0,
      notChecked: 0,
    });
    expect(data.totals).toEqual(restart.counts);
    // The dispatched failure and the fix that did not hold.
    expect(restart.adverseCount).toBe(2);

    const wider = (await (await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=30`)).json()).data;
    expect(wider.totals.proposed).toBe(15);
  });

  it('a failure that may have run is indeterminate, never "failed after it was sent": a legacy reaped row too', async () => {
    const w = await seedWorld();
    // Written before dispositions: claimed, then reaped.
    await seedIntent(w, {
      status: 'failed',
      errorCode: 'execution_lost',
      decidedVia: 'web',
      decidedByUserId: w.admin.userId,
      executionStartedAt: new Date(Date.now() - 60_000),
      wispOpKey: null,
      wispEffectKey: null,
    });
    await seedTerminal(w, 'failed', 'indeterminate');
    const { data } = await (await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`)).json();
    expect(data.totals).toMatchObject({ proposed: 2, acceptedByPerson: 2, failed: 0, indeterminate: 2 });
    expect(data.operations[0].adverseCount).toBe(0);
  });

  it('two execute_command sub-operations are two rows, keyed or legacy', async () => {
    const w = await seedWorld();
    await seedIntent(w, { actionName: 'execute_command', arguments: { commandType: 'flush_dns' }, wispOpKey: 'execute_command:flush_dns' });
    await seedIntent(w, { actionName: 'execute_command', arguments: { commandType: 'flush_dns' }, wispOpKey: null, wispEffectKey: null });
    await seedIntent(w, { actionName: 'execute_command', arguments: { commandType: 'clear_temp' }, wispOpKey: null, wispEffectKey: null });

    const { data } = await (await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`)).json();
    expect(data.operations.map((o: { opKey: string; counts: { proposed: number } }) => [o.opKey, o.counts.proposed])).toEqual([
      ['execute_command:flush_dns', 2],
      ['execute_command:clear_temp', 1],
      // The pilot operation is always listed, with no rows in the window.
      [OP_KEY, 0],
    ]);
  });

  it('two legacy redacted refusals are unclassified: 2', async () => {
    const w = await seedWorld();
    for (let i = 0; i < 2; i++) {
      await seedIntent(w, {
        actionName: 'execute_command',
        arguments: { action: 'run' },
        wispOpKey: null,
        wispEffectKey: null,
        status: 'cancelled',
        errorCode: 'wisp_refused:outside_ceiling',
      });
    }
    const { data } = await (await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`)).json();
    expect(data.unclassified).toBe(2);
    // Under no operation: only the always-listed pilot row, with nothing in it.
    expect(data.operations.map((o: { opKey: string; counts: { proposed: number } }) => [o.opKey, o.counts.proposed])).toEqual([[OP_KEY, 0]]);
    expect(data.totals).toMatchObject({ proposed: 2, notSent: 2 });
  });

  it('site-restricted caller sees no device names: both GETs are withheld', async () => {
    const w = await seedWorld();
    await seedDispatchedFailure(w);
    const restricted = await signIn(w.orgId, w.partnerId, [w.siteId]);

    const report = await request(app, restricted, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`);
    expect(report.status).toBe(200);
    expect(await report.json()).toEqual({ data: { withheld: 'site_restricted' } });

    const page = await request(app, restricted, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}`);
    expect(page.status).toBe(200);
    expect(await page.json()).toEqual({ data: { withheld: 'site_restricted' } });

    // An unrestricted caller sees the device by name.
    expect((await suspensions(app, w)).items.map((i) => i.deviceName)).toEqual(['Front desk PC']);
  });
});

// --- W03a: the pilot row and its promotion (A20) -----------------------------

const PROMOTE_THRESHOLD = 5;
const SWEEP_PROMOTE_THRESHOLD = 6;
/** Wisp's bar under the baseline's limits: the larger threshold. */
const BAR = Math.max(PROMOTE_THRESHOLD, SWEEP_PROMOTE_THRESHOLD);
/** Wisp's bar with no baseline to read limits from. */
const DEFAULT_BAR = Math.max(AI_AGENT_LIMIT_DEFAULTS.promoteThreshold, AI_AGENT_LIMIT_DEFAULTS.sweepPromoteThreshold);
const REQUESTER_NAME = 'Requesting operator';
const APPROVER_NAME = 'Approving operator';

interface PromotionWorld extends World {
  /** The partner baseline triage agent (org_id NULL): what Wisp's evidence and promotions are keyed by. */
  baselineId: string;
  requesterId: string;
  approverId: string;
}

async function seedPromotionWorld(): Promise<PromotionWorld> {
  const w = await seedWorld();
  const [baseline] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({
        partnerId: w.partnerId,
        orgId: null,
        kind: 'triage',
        name: 'Wisp trust baseline',
        enabled: true,
        mode: 'shadow',
        limits: { promoteThreshold: PROMOTE_THRESHOLD, sweepPromoteThreshold: SWEEP_PROMOTE_THRESHOLD },
        createdBy: w.admin.userId,
      })
      .returning({ id: aiAgents.id }),
  );
  // The org's own triage row carries the same thresholds: the bar is the
  // MAX-merge of the baseline's and the org row's (graduationService).
  await withSystemDbAccessContext(() => runSql(sql`
    UPDATE ai_agents
       SET limits = ${JSON.stringify({ promoteThreshold: PROMOTE_THRESHOLD, sweepPromoteThreshold: SWEEP_PROMOTE_THRESHOLD })}::jsonb
     WHERE id = ${w.agentId}`));
  const requester = await createUser({ partnerId: w.partnerId, orgId: w.orgId, name: REQUESTER_NAME, email: `wisp-trust-r-${randomUUID()}@example.com` });
  const approver = await createUser({ partnerId: w.partnerId, orgId: w.orgId, name: APPROVER_NAME, email: `wisp-trust-a-${randomUUID()}@example.com` });
  return { ...w, baselineId: baseline!.id, requesterId: requester.id, approverId: approver.id };
}

/** The promotion executor's write: system scope, unrevoked, stamped with the database's clock. */
async function seedPromotion(w: PromotionWorld): Promise<string> {
  const rows = (await withSystemDbAccessContext(() =>
    db.execute(sql`
      INSERT INTO wisp_operation_promotions
        (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
      VALUES (${w.orgId}, ${w.baselineId}, ${OP_KEY}, ${randomUUID()}, ${w.requesterId}, ${w.approverId}, clock_timestamp())
      RETURNING id`),
  )) as unknown as Array<{ id: string }>;
  return rows[0]!.id;
}

type Anchor = 'claim' | 'rec' | 'due';

interface Fix { intentId: string; watchId: string; name: string }

function anchorSql(f: Fix, anchor: Anchor): SQL {
  switch (anchor) {
    case 'claim': return sql`(SELECT execution_started_at FROM action_intents WHERE id = ${f.intentId})`;
    case 'rec': return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${f.watchId})`;
    case 'due': return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${f.watchId})`;
  }
}

/** One service check row, ingested `offsetSec` from an anchor (computed in SQL, the column's frame). */
async function checkRow(w: World, f: Fix, status: 'running' | 'stopped', anchor: Anchor, offsetSec: number): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${w.orgId}, ${w.deviceId}, 'service'::monitoring_watch_type, ${f.name}, ${status}::check_result_status,
      false, NULL::boolean,
      CAST((${anchorSql(f, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp)
    )`);
}

/**
 * A person-approved Wisp restart graded `held` by wave 2 under the baseline
 * agent, with its clean hold window and its `verified` evidence, written the
 * way the writers leave them (wispCredit.integration.test.ts does the same).
 * `proof`: the proof read recorded its `get_service` command, which is what
 * makes it credited (plan D5).
 */
async function seedHeldFix(w: PromotionWorld, proof: boolean): Promise<Fix> {
  const name = `Svc-${randomUUID().slice(0, 8)}`;
  const s = await seedIntent(w, {
    status: 'executing',
    decidedVia: 'web',
    decidedByUserId: w.admin.userId,
    arguments: { action: 'restart', serviceName: name },
    executionStartedAt: sql`now() - interval '3 hours'` as unknown as Date,
  }, w.baselineId);
  await withSystemDbAccessContext(async () => {
    expect(await runSql(sql`
      UPDATE action_intents SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
       WHERE id = ${s.id}`)).toBe(1);
  });
  const [watch] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgentFixWatches)
      .values({
        orgId: w.orgId,
        partnerId: w.partnerId,
        agentId: w.baselineId,
        runId: s.runId,
        deviceId: w.deviceId,
        state: 'held_qualified',
        sourceKind: 'intent',
        intentId: s.id,
        opKeys: [OP_KEY],
        recoveryObservedAt: sql`now() - interval '2 hours'` as unknown as Date,
        dueAt: sql`now() - interval '1 hour'` as unknown as Date,
      })
      .returning({ id: aiAgentFixWatches.id }),
  );
  const f: Fix = { intentId: s.id, watchId: watch!.id, name };
  // The hold window wave 2 graded `held`: the stop that admitted the release, recovery, a running endpoint.
  await checkRow(w, f, 'stopped', 'claim', -300);
  await checkRow(w, f, 'running', 'rec', 0);
  await checkRow(w, f, 'running', 'due', -300);
  await withSystemDbAccessContext(async () => {
    expect(await runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${s.id}`)).toBe(1);
    await db.insert(aiAgentOpEvidence).values({
      orgId: w.orgId,
      agentId: w.baselineId,
      namespace: 'policy_key',
      opKey: OP_KEY,
      ruleId: null,
      sourceKind: 'watch',
      sourceId: `${f.watchId}:${OP_KEY}`,
      metric: 'verified',
      runId: s.runId,
      occurredAt: sql`now()` as unknown as Date,
    });
  });
  if (proof) {
    // Three transactions, as the proof read runs them: reserve, send (the
    // command row is created after the reservation), record.
    expect(await withSystemDbAccessContext(() => runSql(sql`
      UPDATE ai_agent_fix_watches
         SET wisp_proof_reserved_at = clock_timestamp(),
             wisp_proof_ownership_epoch = (SELECT ownership_epoch FROM devices WHERE id = ${w.deviceId})
       WHERE id = ${f.watchId} AND wisp_proof_reserved_at IS NULL`))).toBe(1);
    const [cmd] = await withSystemDbAccessContext(() =>
      db
        .insert(deviceCommands)
        .values({ deviceId: w.deviceId, type: 'get_service', payload: { name }, status: 'completed' } as never)
        .returning({ id: deviceCommands.id }),
    );
    expect(await withSystemDbAccessContext(() => runSql(sql`
      UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${cmd!.id} WHERE id = ${f.watchId}`))).toBe(1);
  }
  return f;
}

/** The verdict time of a fix, as the report writes times (UTC, milliseconds). */
async function verdictAt(f: Fix): Promise<string> {
  const rows = (await getTestDb().execute(sql`
    SELECT to_char(wisp_verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
      FROM action_intents WHERE id = ${f.intentId}`)) as unknown as Array<{ at: string }>;
  return rows[0]!.at;
}

interface PilotRow {
  opKey: string;
  counts: Record<string, number>;
  graduation: { assessmentVerified: number; bar: number; blockedReason: string | null; promoted: boolean } | null;
  adverseCount: number;
  promotion: {
    creditedHeld: number;
    bar: number;
    earliestCreditedAt: string | null;
    blockedReason: string | null;
    current: {
      id: string; promotedAt: string; requestedBy: string; approvedBy: string; valid: boolean; invalidBy: string | null;
    } | null;
    pendingRequest: { requestedBy: string; requestedAt: string } | null;
    requestRefusal: string | null;
    actingAvailable: boolean;
    acting: WispActingLineDto | null;
  } | null;
}

async function reportBody(w: World, person: Person = w.admin, windowDays = 30) {
  const res = await request(app, person, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=${windowDays}`);
  expect(res.status).toBe(200);
  return { status: res.status, body: await res.json() as { data: { operations: PilotRow[] } } };
}

function pilotRowOf(body: { data: { operations: PilotRow[] } }): PilotRow {
  const rows = body.data.operations.filter((o) => o.opKey === OP_KEY);
  expect(rows, 'the pilot operation is listed exactly once').toHaveLength(1);
  return rows[0]!;
}

/** Wisp on, and its proof collection (the promotion lane's flag). */
function evidenceOn(): void {
  vi.stubEnv('IS_HOSTED', 'true');
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
  vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'true');
}

/** Moves a credited fix's verdict and evidence back 20 days: past the minimum age, inside the window. */
async function ageFix(f: Fix): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`UPDATE action_intents SET wisp_verified_at = wisp_verified_at - interval '20 days' WHERE id = ${f.intentId}`);
    await tx.execute(sql`UPDATE ai_agent_op_evidence SET occurred_at = occurred_at - interval '20 days'
                          WHERE source_kind = 'watch' AND source_id = ${`${f.watchId}:${OP_KEY}`}`);
  });
}

describe('GET /ai/agents/wisp-trust — the pilot row and its promotion (W03a, A20)', () => {
  beforeEach(evidenceOn);
  afterEach(() => { vi.unstubAllEnvs(); });

  it('the pilot row is listed with zero counts for an org with no Wisp activity', async () => {
    const w = await seedWorld();
    const { body } = await reportBody(w, w.admin, 7);
    expect(body.data.operations).toHaveLength(1);
    const row = pilotRowOf(body);
    expect(Object.values(row.counts).every((n) => n === 0)).toBe(true);
    expect(row.adverseCount).toBe(0);
    // No baseline agent, so nothing of Wisp's own: zero against the default bar.
    expect(row.promotion).toEqual({
      creditedHeld: 0,
      bar: DEFAULT_BAR,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
      current: null,
      pendingRequest: null,
      requestRefusal: 'blocked',
      actingAvailable: false,
      // W03b: acting is off, no baseline agent opted in, no promotion, nothing blocks, no grant selected.
      acting: {
        available: false,
        policyOptIn: false,
        promotionValid: false,
        blocked: false,
        grantId: null,
        grantLevel: null,
        limitedBy: null,
      },
    });
  });

  it('with proof collection switched off, the row says a promotion cannot be requested for that reason', async () => {
    vi.stubEnv('BREEZE_WISP_EVIDENCE_ENABLED', 'false');
    const w = await seedPromotionWorld();
    for (let i = 0; i < BAR; i += 1) await ageFix(await seedHeldFix(w, true));
    const row = pilotRowOf((await reportBody(w)).body);
    // The proven restarts recorded while it was on still show; the reason is the switch, not the count.
    expect(row.promotion).toMatchObject({ creditedHeld: BAR, blockedReason: null, requestRefusal: 'evidence_off', pendingRequest: null });
  });

  it('who can request is said per reader: nobody else to approve, then a second person, then the request waiting with who asked and when', async () => {
    const w = await seedPromotionWorld();
    for (let i = 0; i < BAR; i += 1) await ageFix(await seedHeldFix(w, true));

    // The admin is the only person here who can approve: the request would be
    // cancelled at creation (no_eligible_approvers), so it is not offered.
    let row = pilotRowOf((await reportBody(w)).body);
    expect(row.promotion).toMatchObject({ creditedHeld: BAR, blockedReason: null, pendingRequest: null, requestRefusal: 'no_second_person' });
    const refused = await request(app, w.admin, '/api/v1/ai/agents/graduation/promote', { orgId: w.orgId, kind: 'triage', opKey: OP_KEY, lane: 'wisp' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'no_eligible_approvers' });

    // A second person who can approve: either of them may now ask.
    const second = await signIn(w.orgId, w.partnerId);
    row = pilotRowOf((await reportBody(w)).body);
    expect(row.promotion).toMatchObject({ pendingRequest: null, requestRefusal: null });
    expect(pilotRowOf((await reportBody(w, second)).body).promotion).toMatchObject({ requestRefusal: null });

    const raised = await request(app, w.admin, '/api/v1/ai/agents/graduation/promote', { orgId: w.orgId, kind: 'triage', opKey: OP_KEY, lane: 'wisp' });
    expect(raised.status).toBe(201);
    const { intentId } = await raised.json() as { intentId: string };
    const [admin] = (await getTestDb().execute(sql`SELECT name FROM users WHERE id = ${w.admin.userId}`)) as unknown as Array<{ name: string }>;

    // Every reader sees the waiting request, from the server, on every read.
    for (const reader of [w.admin, second]) {
      const { status, body } = await reportBody(w, reader);
      row = pilotRowOf(body);
      expect(row.promotion).toMatchObject({ requestRefusal: 'request_pending', pendingRequest: { requestedBy: admin!.name } });
      expect(Number.isNaN(Date.parse(row.promotion!.pendingRequest!.requestedAt))).toBe(false);
      expect(JSON.stringify(row.promotion)).not.toContain(w.admin.userId);
      expect(JSON.stringify(row.promotion)).not.toContain(intentId);
      if (reader === w.admin) writeFixture('report-promotion-pending', status, body);
    }

    // Its approval deadline passes: nothing is waiting any more, and it can be asked again.
    expect(await withSystemDbAccessContext(() => runSql(sql`
      UPDATE action_intents SET approval_expires_at = now() - interval '1 minute' WHERE id = ${intentId}`))).toBe(1);
    row = pilotRowOf((await reportBody(w)).body);
    expect(row.promotion).toMatchObject({ pendingRequest: null, requestRefusal: null });
  });

  it('with the partner baseline triage agent switched off, the record still shows and a request is not offered (the executor needs it on)', async () => {
    const w = await seedPromotionWorld();
    for (let i = 0; i < BAR; i += 1) await ageFix(await seedHeldFix(w, true));
    const second = await signIn(w.orgId, w.partnerId);
    expect(pilotRowOf((await reportBody(w)).body).promotion).toMatchObject({ requestRefusal: null });

    expect(await withSystemDbAccessContext(() => runSql(sql`
      UPDATE ai_agents SET enabled = false WHERE id = ${w.baselineId}`))).toBe(1);
    for (const reader of [w.admin, second]) {
      expect(pilotRowOf((await reportBody(w, reader)).body).promotion).toMatchObject({
        creditedHeld: BAR, blockedReason: null, requestRefusal: 'baseline_off',
      });
    }
    // The executor would refuse it at approval with no enabled baseline
    // (supervisedKeyGrant.test "refuses with no enabled baseline"), so the page does not offer it.
  });

  it('a promotion never removed holds back a new request until it is removed', async () => {
    const w = await seedPromotionWorld();
    for (let i = 0; i < BAR; i += 1) await ageFix(await seedHeldFix(w, true));
    await signIn(w.orgId, w.partnerId);
    const promotionId = await seedPromotion(w);
    // Valid, and then ended by a failure but never removed: both hold back a new one.
    expect(pilotRowOf((await reportBody(w)).body).promotion).toMatchObject({
      current: { id: promotionId, valid: true }, requestRefusal: 'promotion_not_removed',
    });
    await seedDispatchedFailure(w);
    expect(pilotRowOf((await reportBody(w)).body).promotion).toMatchObject({
      current: { id: promotionId, valid: false, invalidBy: 'adverse_after' }, requestRefusal: 'promotion_not_removed',
    });
    const revoke = await request(app, w.admin, '/api/v1/ai/agents/graduation/revoke', {
      orgId: w.orgId, opKey: OP_KEY, lane: 'wisp', promotionId,
    });
    expect(revoke.status).toBe(200);
    // Removed: what holds it back now is the evidence (the failure restarted the count).
    expect(pilotRowOf((await reportBody(w)).body).promotion).toMatchObject({
      current: { id: promotionId, invalidBy: 'revoked' }, blockedReason: 'below_assessment_threshold', requestRefusal: 'blocked',
    });
  });

  it('a quiet promoted org still shows the row and its revoke', async () => {
    const w = await seedPromotionWorld();
    const promotionId = await seedPromotion(w);
    // No intent of any kind in the window.
    const { status, body } = await reportBody(w);
    const row = pilotRowOf(body);
    expect(Object.values(row.counts).every((n) => n === 0)).toBe(true);
    expect(row.promotion).toMatchObject({
      creditedHeld: 0,
      bar: BAR,
      earliestCreditedAt: null,
      blockedReason: 'below_assessment_threshold',
      current: {
        id: promotionId,
        requestedBy: REQUESTER_NAME,
        approvedBy: APPROVER_NAME,
        valid: true,
        invalidBy: null,
      },
      actingAvailable: false,
    });
    expect(Number.isNaN(Date.parse(row.promotion!.current!.promotedAt))).toBe(false);
    // Wisp's `promoted` is the Wisp promotion, not the ordinary grant (which this org does not hold).
    expect(row.graduation?.promoted).toBe(true);
    writeFixture('report-promoted', status, body);

    // The revoke, by the id the row shows.
    const revoke = await request(app, w.admin, '/api/v1/ai/agents/graduation/revoke', {
      orgId: w.orgId, opKey: OP_KEY, lane: 'wisp', promotionId: row.promotion!.current!.id, reason: 'Pausing the pilot.',
    });
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toEqual({ revoked: true, promotionId });

    // Still listed, now saying why it no longer counts.
    const after = pilotRowOf((await reportBody(w)).body);
    expect(after.promotion?.current).toMatchObject({ id: promotionId, valid: false, invalidBy: 'revoked' });
    expect(after.graduation?.promoted).toBe(false);
  });

  it('an invalidated promotion shows why: a failure after it (adverse_after)', async () => {
    const w = await seedPromotionWorld();
    const promotionId = await seedPromotion(w);
    // A dispatched failure committed after the promotion: its adverse time is later.
    await seedDispatchedFailure(w);
    const { status, body } = await reportBody(w);
    const row = pilotRowOf(body);
    expect(row.promotion?.current).toMatchObject({
      id: promotionId, requestedBy: REQUESTER_NAME, approvedBy: APPROVER_NAME, valid: false, invalidBy: 'adverse_after',
    });
    expect(row.promotion?.actingAvailable).toBe(false);
    expect(row.graduation?.promoted).toBe(false);
    expect(row.adverseCount).toBe(1);
    expect(row.counts).toMatchObject({ proposed: 1, failed: 1 });
    writeFixture('report-promotion-invalid', status, body);
  });

  it('credited count excludes uncredited holds; the earliest credited success is a credited one', async () => {
    const w = await seedPromotionWorld();
    // Held by wave 2 but never proven: the oldest held restart, and no credit.
    const unproven = await seedHeldFix(w, false);
    const first = await seedHeldFix(w, true);
    await seedHeldFix(w, true);
    const { body } = await reportBody(w);
    const row = pilotRowOf(body);
    // Wave 2's verdicts are unchanged: three held restarts.
    expect(row.counts).toMatchObject({ done: 3, held: 3 });
    expect(row.promotion).toMatchObject({
      creditedHeld: 2,
      bar: BAR,
      earliestCreditedAt: await verdictAt(first),
      blockedReason: 'below_assessment_threshold',
      current: null,
      actingAvailable: false,
    });
    expect(await verdictAt(unproven) < row.promotion!.earliestCreditedAt!).toBe(true);
    // The graduation lane reads the same credit.
    expect(row.graduation).toMatchObject({ assessmentVerified: 2, bar: BAR, promoted: false });
  });

  it('a site-restricted reader is still withheld, and another org\'s reader is refused, with a promotion present', async () => {
    const w = await seedPromotionWorld();
    const promotionId = await seedPromotion(w);
    const restricted = await signIn(w.orgId, w.partnerId, [w.siteId]);
    const res = await request(app, restricted, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { withheld: 'site_restricted' } });

    const other = await seedWorld();
    const cross = await request(app, other.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`);
    expect(cross.status).toBe(403);
    expect(await cross.text()).not.toContain(promotionId);
  });
});

describe('GET /ai/agents/wisp-trust/suspensions', () => {
  it('pages past the top-50 operations: every suspended operation is listed, 50 at a time', async () => {
    const w = await seedWorld();
    const ids: string[] = [];
    // 51 operations, one dispatched failure each. The report lists 50.
    for (let i = 0; i < 51; i++) {
      const name = `svc${String(i).padStart(2, '0')}`;
      ids.push((await seedDispatchedFailure(w, { arguments: { action: name }, wispOpKey: `manage_services:${name}` })).id);
    }
    const report = (await (await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`)).json()).data;
    expect(report.operations).toHaveLength(50);
    expect(report.totals.failed).toBe(51);
    const listed = new Set(report.operations.map((o: { opKey: string }) => o.opKey));
    expect(listed.has('manage_services:svc50')).toBe(false);
    // The pilot row keeps its slot under the cap, though it has no row here.
    expect(listed.has(OP_KEY)).toBe(true);

    const first = await suspensions(app, w);
    expect(first.items).toHaveLength(50);
    expect(first.next).not.toBeNull();
    const second = await suspensions(app, w, w.admin, `${first.next!.adverseAt}|${first.next!.intentId}`);
    expect(second.items).toHaveLength(1);
    expect(second.next).toBeNull();
    const all = [...first.items, ...second.items];
    expect(new Set(all.map((i) => i.intentId))).toEqual(new Set(ids));
    expect(all.map((i) => i.opKey)).toContain('manage_services:svc50');
    expect(all.every((i) => i.deviceName === 'Front desk PC')).toBe(true);
  });

  it('a malformed cursor is 400', async () => {
    const w = await seedWorld();
    const res = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}&cursor=${encodeURIComponent('yesterday|nope')}`);
    expect(res.status).toBe(400);
    // The right shape, but no such instant: refused before the timestamp cast.
    const impossible = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}&cursor=${encodeURIComponent(`2026-99-99T00:00:00.000000Z|${randomUUID()}`)}`);
    expect(impossible.status).toBe(400);
    expect(await impossible.json()).toMatchObject({ code: 'invalid_cursor' });
  });
});

describe('the routes\' real bodies, for the web parsers', () => {
  it('report, suspension pages, withheld, acknowledgement, 409 not_as_shown and 403 STEP_UP_REQUIRED', async () => {
    const w = await seedWorld();
    await seedIntent(w);
    await seedIntent(w, { status: 'cancelled', errorCode: 'wisp_record_only' });
    await seedTerminal(w, 'failed', 'not_dispatched', {}, 'wisp_service_running');
    // Approved, never sent for another reason (no command row): the body carries a non-zero notRunOther.
    await seedTerminal(w, 'failed', 'not_dispatched', {}, 'tool_returned_error');
    await seedTerminal(w, 'failed', 'indeterminate');
    await seedVerdict(w, 'held');
    const adverse: string[] = [];
    // 51 adverse attempts: the first suspensions page carries `next`.
    for (let i = 0; i < 50; i++) adverse.push((await seedDispatchedFailure(w)).id);
    adverse.push((await seedVerdict(w, 'did_not_hold')).id);

    const report = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=30`);
    expect(report.status).toBe(200);
    const reportBody = await report.json();
    expect(reportBody.data.operations[0]).toMatchObject({ opKey: OP_KEY, adverseCount: 51, counts: { notRunOther: 1, failed: 50 } });
    writeFixture('report', report.status, reportBody);

    const first = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}`);
    const firstBody = await first.json();
    expect(first.status).toBe(200);
    expect(firstBody.data.items).toHaveLength(50);
    expect(firstBody.data.next).not.toBeNull();
    writeFixture('suspensions-page-1', first.status, firstBody);
    const cursor = `${firstBody.data.next.adverseAt}|${firstBody.data.next.intentId}`;
    const second = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}&cursor=${encodeURIComponent(cursor)}`);
    const secondBody = await second.json();
    expect(second.status).toBe(200);
    expect(secondBody.data).toMatchObject({ next: null });
    writeFixture('suspensions-page-2', second.status, secondBody);

    const restricted = await signIn(w.orgId, w.partnerId, [w.siteId]);
    const withheld = await request(app, restricted, `/api/v1/ai/agents/wisp-trust/suspensions?orgId=${w.orgId}`);
    const withheldBody = await withheld.json();
    expect(withheldBody).toEqual({ data: { withheld: 'site_restricted' } });
    writeFixture('withheld', withheld.status, withheldBody);

    const reason = 'Restarted it by hand and watched it stay up.';
    const page: Array<ShownAttempt & { intentId: string }> = [...firstBody.data.items, ...secondBody.data.items];
    const two = shown(page.slice(0, 2));

    const noGrant = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', { orgId: w.orgId, opKey: OP_KEY, attempts: two, reason });
    const noGrantBody = await noGrant.json();
    expect(noGrant.status).toBe(403);
    expect(noGrantBody).toEqual(STEP_UP_REQUIRED);
    writeFixture('acknowledge-403-step-up-required', noGrant.status, noGrantBody);

    const pending = await seedIntent(w);
    const changed = [...two, { intentId: pending.id, kind: 'failed' as const, adverseAt: two[0]!.adverseAt }];
    const changedRes = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: changed, reason, stepUpGrantId: await grantFor(w, w.admin, OP_KEY, changed, reason),
    });
    const changedBody = await changedRes.json();
    expect(changedRes.status).toBe(409);
    expect(changedBody).toMatchObject({ code: 'not_as_shown' });
    writeFixture('acknowledge-409-not-as-shown', changedRes.status, changedBody);

    const ok = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: two, reason, stepUpGrantId: await grantFor(w, w.admin, OP_KEY, two, reason),
    });
    const okBody = await ok.json();
    expect(ok.status).toBe(200);
    expect(okBody.data).toMatchObject({ alreadyAcknowledged: [], stillSuspended: true });
    expect(okBody.data.acknowledged).toHaveLength(2);
    writeFixture('acknowledge-200', ok.status, okBody);
  });
});

describe('POST /ai/agents/wisp-trust/acknowledge', () => {
  const REASON = '  Restarted it by hand and watched it stay up.  ';

  it('a reason of 251 emoji (502 UTF-16 units, 251 characters) is accepted and stored whole', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const attempts = shown((await suspensions(app, w)).items);
    const reason = '\u{1F600}'.repeat(251);
    const res = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts, reason, stepUpGrantId: await grantFor(w, w.admin, OP_KEY, attempts, reason),
    });
    expect(res.status).toBe(200);
    const [row] = await ackRows([a.id]);
    expect(row!.wispAckReason).toBe(reason);
  });

  it('password-only session refused: an MFA session with no step-up grant cannot acknowledge', async () => {
    const w = await seedWorld();
    const s = await seedDispatchedFailure(w);
    const page = await suspensions(app, w);

    const res = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId,
      opKey: OP_KEY,
      attempts: shown(page.items),
      reason: REASON,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(STEP_UP_REQUIRED);
    await expectUnacknowledged([s.id]);
    expect(await ackAudits(w.orgId)).toHaveLength(0);
  });

  it('a grant for other attempts is refused', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const b = await seedVerdict(w, 'did_not_hold');
    const page = await suspensions(app, w);
    const all = shown(page.items);
    const onlyA = all.filter((i) => i.intentId === a.id);
    const grant = await grantFor(w, w.admin, OP_KEY, onlyA, REASON);

    const res = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: all, reason: REASON, stepUpGrantId: grant,
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(STEP_UP_REQUIRED);
    // Nor another reason, or another person's session.
    const other = await signIn(w.orgId, w.partnerId);
    const forAll = await grantFor(w, w.admin, OP_KEY, all, REASON);
    expect((await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: all, reason: 'another reason', stepUpGrantId: forAll,
    })).status).toBe(403);
    expect((await request(app, other, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: all, reason: REASON, stepUpGrantId: forAll,
    })).status).toBe(403);
    await expectUnacknowledged([a.id, b.id]);
  });

  it('acknowledges exactly the shown attempts under the grant, audits once, and spends the grant', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const b = await seedVerdict(w, 'did_not_hold');
    const page = await suspensions(app, w);
    // The client may list them in any order; the server canonicalizes.
    const attempts = shown(page.items).reverse();
    const grant = await grantFor(w, w.admin, OP_KEY, attempts, REASON);
    const body = { orgId: w.orgId, opKey: OP_KEY, attempts, reason: REASON, stepUpGrantId: grant };

    const res = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { acknowledged: [a.id, b.id].sort(), alreadyAcknowledged: [], stillSuspended: false },
    });

    const rows = await ackRows([a.id, b.id]);
    for (const row of rows) {
      expect(row.wispAckAt).not.toBeNull();
      expect(row).toMatchObject({ wispAckByUserId: w.admin.userId, wispAckReason: REASON.trim() });
    }
    const audits = await ackAudits(w.orgId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: w.admin.userId, resourceType: 'action_intent', result: 'success' });
    expect(audits[0]!.details).toMatchObject({ opKey: OP_KEY, acknowledged: [a.id, b.id].sort(), stillSuspended: false });

    // Cleared: the suspensions are gone and the report shows no adverse attempt.
    expect((await suspensions(app, w)).items).toEqual([]);
    const report = (await (await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}`)).json()).data;
    expect(report.operations[0].adverseCount).toBe(0);

    // The grant was single-use.
    const replay = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', body);
    expect(replay.status).toBe(403);
    expect(await ackAudits(w.orgId)).toHaveLength(1);
  });

  it('forced audit failure leaves the attempts unacknowledged', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const page = await suspensions(app, w);
    const attempts = shown(page.items);
    const grant = await grantFor(w, w.admin, OP_KEY, attempts, REASON);

    auditFault.on = true;
    const res = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts, reason: REASON, stepUpGrantId: grant,
    });
    auditFault.on = false;
    expect(res.status).toBe(500);
    await expectUnacknowledged([a.id]);
    expect(await ackAudits(w.orgId)).toHaveLength(0);
    // Still suspended, and the request's own transaction was not poisoned:
    // the same person reads the page again.
    expect((await suspensions(app, w)).items.map((i) => i.intentId)).toEqual([a.id]);
  });

  it('an attempt that was not adverse as shown is 409 not_as_shown, nothing written, the grant unspent', async () => {
    const w = await seedWorld();
    const failed = await seedDispatchedFailure(w);
    const pending = await seedIntent(w);
    const page = await suspensions(app, w);
    // The page showed the pending attempt with a time it never had.
    const attempts: ShownAttempt[] = [
      ...shown(page.items),
      { intentId: pending.id, kind: 'failed', adverseAt: page.items[0]!.adverseAt },
    ];
    const grant = await grantFor(w, w.admin, OP_KEY, attempts, REASON);
    const res = await request(app, w.admin, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts, reason: REASON, stepUpGrantId: grant,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'not_as_shown' });
    await expectUnacknowledged([failed.id, pending.id]);
    expect(await ackAudits(w.orgId)).toHaveLength(0);
  });
});

// --- Reads that agree with each other (one snapshot) ------------------------
//
// As wispPromotionRaces.integration: a THIRD connection (the superuser) holds a
// lock a reader needs at a chosen point, and the catalog says where the reader
// waits (`pg_blocking_pids`), so a reader caught anywhere else fails the
// barrier instead of passing vacuously.

interface Holder { pid: number; release: () => Promise<void> }

/** One superuser connection runs `statements` in a transaction and keeps it open until `release()` (then commits). */
async function hold(statements: string[]): Promise<Holder> {
  const client = postgres(process.env.DATABASE_URL ?? '', { max: 1, onnotice: () => {} });
  let unlock!: () => void;
  const gate = new Promise<void>((r) => { unlock = r; });
  let ready!: (pid: number) => void;
  let failed!: (err: unknown) => void;
  const isReady = new Promise<number>((resolve, reject) => { ready = resolve; failed = reject; });
  const done = client.begin(async (tx) => {
    const [me] = await tx`SELECT pg_backend_pid() AS pid`;
    for (const statement of statements) await tx.unsafe(statement);
    ready(Number(me!.pid));
    await gate;
  }).catch((err: unknown) => { failed(err); });
  const pid = await isReady;
  let released = false;
  return {
    pid,
    release: async () => {
      if (released) return;
      released = true;
      unlock();
      await done;
      await client.end({ timeout: 5 });
    },
  };
}

/** The reader's queries (as `breeze_app`) blocked behind `pid`. */
async function queriesBlockedBy(pid: number): Promise<string[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT query, pg_blocking_pids(pid) AS blockers
      FROM pg_stat_activity
     WHERE datname = current_database() AND usename = 'breeze_app' AND cardinality(pg_blocking_pids(pid)) > 0`,
  )) as unknown as Array<{ query: string; blockers: number[] }>;
  return rows.filter((r) => (r.blockers ?? []).map(Number).includes(pid)).map((r) => r.query);
}

/** Sessions blocked by `pid` while waiting for a lock on `relation`. */
async function waitersOnRelationHeldBy(pid: number, relation: string): Promise<number> {
  const rows = (await getTestDb().execute(sql`
    SELECT count(*)::int AS n
      FROM pg_locks l
     WHERE NOT l.granted
       AND l.relation = to_regclass(${relation})
       AND ${pid}::int = ANY (pg_blocking_pids(l.pid))`,
  )) as unknown as Array<{ n: number }>;
  return rows[0]?.n ?? 0;
}

async function waitUntil(what: string, check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`barrier: ${what} did not happen within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function settle<T>(p: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
}

/** The org reader's own access context, as `authMiddleware` builds it. */
function orgReaderAccess(w: World): DbAccessContext {
  return {
    scope: 'organization',
    orgId: w.orgId,
    accessibleOrgIds: [w.orgId],
    accessiblePartnerIds: [],
    userId: w.admin.userId,
    currentPartnerId: w.partnerId,
  };
}

/** The org reader's own request context, as `authMiddleware` opens it. */
function asOrgReader<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(orgReaderAccess(w), fn);
}

describe('the promotion reads agree with each other (one snapshot)', () => {
  let holder: Holder | null = null;
  afterEach(async () => {
    await holder?.release();
    holder = null;
  });

  it('a promotion is never read valid from two moments: a revoke and a baseline re-enable committed mid-read', async () => {
    const w = await seedPromotionWorld();
    const promotionId = await seedPromotion(w);
    // The baseline is switched off: the promotion does not count.
    expect(await withSystemDbAccessContext(() => runSql(sql`UPDATE ai_agents SET enabled = false WHERE id = ${w.baselineId}`))).toBe(1);
    expect(await readWispPromotion(w.orgId, OP_KEY)).toMatchObject({ valid: false, invalidBy: 'baseline_replaced' });

    // One transaction, uncommitted while the read runs: an operator revokes
    // the promotion and the baseline is switched back on. It holds
    // `ai_agents`, which the baseline check reads.
    holder = await hold([
      'LOCK TABLE ai_agents IN ACCESS EXCLUSIVE MODE',
      `SELECT set_config('breeze.scope', 'system', true)`,
      `UPDATE wisp_operation_promotions
          SET revoked_at = clock_timestamp(), revoked_by_user_id = '${w.admin.userId}',
              revoked_via = 'operator', revoked_reason = 'Removed by an operator.'
        WHERE id = '${promotionId}'`,
      `UPDATE ai_agents SET enabled = true WHERE id = '${w.baselineId}'`,
    ]);
    const holderPid = holder.pid;
    const reading = settle(readWispPromotion(w.orgId, OP_KEY));
    await waitUntil('the read waits on the baseline check', async () =>
      (await queriesBlockedBy(holderPid)).some((q) => /ai_agents/.test(q)));
    await holder.release();
    holder = null;

    const result = await reading;
    if (!result.ok) throw result.error;
    // Before the commit it was not valid (baseline off); after it, it is
    // revoked. No moment had it valid.
    expect(result.value).toMatchObject({ valid: false });
  });

  it('the report never shows a promotion valid beside the failure that ended it', async () => {
    const w = await seedPromotionWorld();
    await seedPromotion(w);
    // The credit evidence is read for the promotion's progress, after the
    // promotion itself and before anything about suspensions.
    holder = await hold(['LOCK TABLE ai_agent_op_evidence IN ACCESS EXCLUSIVE MODE']);
    const holderPid = holder.pid;
    const report = settle(asOrgReader(w, () => loadWispTrustReport(w.orgId, 30, undefined, { access: orgReaderAccess(w) })));
    // By the lock it waits on, not the statement's text: the credit statement
    // is longer than pg_stat_activity keeps, so its table name may be cut off.
    await waitUntil('the report waits on the credit evidence', async () =>
      (await waitersOnRelationHeldBy(holderPid, 'ai_agent_op_evidence')) > 0);
    // A dispatched failure commits while the report is part-way through.
    await seedDispatchedFailure(w);
    await holder.release();
    holder = null;

    const result = await report;
    if (!result.ok) throw result.error;
    const row = result.value.operations.find((o) => o.opKey === OP_KEY)!;
    expect(row.promotion?.current).not.toBeNull();
    // Either the failure is not seen at all (valid, nothing suspended) or it
    // is seen everywhere (ended by it, suspended): never valid AND suspended.
    const seen = { valid: row.promotion!.current!.valid, adverseCount: row.adverseCount };
    expect([{ valid: true, adverseCount: 0 }, { valid: false, adverseCount: 1 }]).toContainEqual(seen);
  });
});

// --- W03b (#12956): the acting line, the unconfirmed acknowledgement, the new not-run buckets ---

/** A W03b world (grant, revision, both agent rows opted in, a promotion) and a signed-in person of its org. */
async function seedActingWorld(): Promise<{ u: unattended.UnattendedBaseWorld; person: Person; w: World }> {
  const u = await unattended.seedBaseWorld();
  const person = await signIn(u.orgId, u.partnerId);
  const w: World = { orgId: u.orgId, partnerId: u.partnerId, siteId: u.siteId, deviceId: u.deviceId, agentId: u.agentId, admin: person };
  return { u, person, w };
}

/** A policy-authorised attempt that was withdrawn before sending (`withdrawAttempt`'s statement, system scope). */
async function seedWithdrawn(u: unattended.UnattendedBaseWorld, code: string): Promise<string> {
  const runId = await unattended.seedRun(u);
  const id = await unattended.seedIntent({ ...u, runId }, u.serviceName);
  await unattended.authorize(id);
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE action_intents SET status = 'cancelled', error_code = ${code}
     WHERE id = ${id} AND status = 'approved' AND wisp_command_id IS NULL AND decided_via = 'policy'`))).toBe(1);
  return id;
}

/** A claimed policy attempt whose command was never delivered (the delivery's `terminalizeIntent`, system scope). */
async function seedNotDelivered(u: unattended.UnattendedBaseWorld): Promise<string> {
  const runId = await unattended.seedRun(u);
  const id = await unattended.seedIntent({ ...u, runId }, u.serviceName);
  await unattended.authorize(id);
  await unattended.claim(id);
  expect(await withSystemDbAccessContext(() => runSql(sql`
    UPDATE action_intents SET status = 'failed', executed_at = now(), wisp_dispatch = 'not_dispatched', error_code = 'wisp_not_delivered'
     WHERE id = ${id}`))).toBe(1);
  return id;
}

async function actingOf(app: Hono, w: World, person: Person, grantId?: string): Promise<{ row: PilotRow; acting: WispActingLineDto | null; actingAvailable: boolean }> {
  const q = grantId === undefined ? '' : `&grantId=${grantId}`;
  const res = await request(app, person, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=30${q}`);
  expect(res.status).toBe(200);
  const body = await res.json() as { data: { operations: PilotRow[] } };
  const row = pilotRowOf(body);
  expect(row.promotion, 'the pilot row carries its promotion').not.toBeNull();
  return { row, acting: row.promotion!.acting, actingAvailable: row.promotion!.actingAvailable };
}

describe('W03b: the trust report\'s acting line, grant selection and new buckets', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('armed, with the grant selected: available, opted in, promotion valid, not blocked, the grant at act_within_policy', async () => {
    const { u, person, w } = await seedActingWorld();
    unattended.armActing(u.orgId);
    const { acting, actingAvailable } = await actingOf(app, w, person, u.grantId);
    expect(actingAvailable).toBe(true);
    expect(acting).toEqual({
      available: true,
      policyOptIn: true,
      promotionValid: true,
      blocked: false,
      grantId: u.grantId,
      grantLevel: 'act_within_policy',
      limitedBy: null,
    });
    // The web parser reads this body (acting non-null) from report-acting.json.
    const res = await request(app, person, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=30&grantId=${u.grantId}`);
    writeFixture('report-acting', res.status, await res.json());
  });

  it('without the rollout switches the grant is held at ask by the rollout flag; with no grant selected, no grant line', async () => {
    const { u, person, w } = await seedActingWorld();
    evidenceOn();
    const selected = await actingOf(app, w, person, u.grantId);
    expect(selected.actingAvailable).toBe(false);
    expect(selected.acting).toMatchObject({ available: false, grantId: u.grantId, grantLevel: 'ask', limitedBy: 'rollout_flag' });
    const none = await actingOf(app, w, person);
    expect(none.acting).toMatchObject({ grantId: null, grantLevel: null, limitedBy: null });
  });

  it('the org\'s own policy opt-in is read from the effective policy: the org row turning it off reads false', async () => {
    const { u, person, w } = await seedActingWorld();
    unattended.armActing(u.orgId);
    await withSystemDbAccessContext(() => runSql(sql`
      UPDATE ai_agents SET act_assets = jsonb_set(act_assets, '{wispActAllowed}', 'false'::jsonb) WHERE id = ${u.orgAgentId}`));
    const { acting } = await actingOf(app, w, person, u.grantId);
    expect(acting).toMatchObject({ policyOptIn: false, available: true });
  });

  it('a grant of another partner, or an unknown id, is 404 grant_not_found', async () => {
    const { person, w } = await seedActingWorld();
    const other = await unattended.seedBaseWorld();
    for (const grantId of [other.grantId, randomUUID()]) {
      const res = await request(app, person, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&grantId=${grantId}`);
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'grant_not_found' });
    }
  });

  it('adverseCount counts what blocks unattended work and equals the suspension list\'s length (adverse + unconfirmed)', async () => {
    const { u, person, w } = await seedActingWorld();
    unattended.armActing(u.orgId);
    const full = { ...u, intentId: randomUUID() };
    await unattended.seedPolicyAttempt(full, u.serviceName, 'dispatched');
    await unattended.seedPolicyAttempt(full, u.serviceName, 'indeterminate');
    const { row, acting } = await actingOf(app, w, person, u.grantId);
    const listed = await suspensions(app, w, person);
    expect(listed.items.map((i) => i.kind).sort()).toEqual(['failed', 'unconfirmed']);
    expect(row.adverseCount).toBe(2);
    expect(row.adverseCount).toBe(listed.items.length);
    expect(acting).toMatchObject({ blocked: true });
  });

  it('withdrawn and not-delivered attempts are counted in their own not-run buckets, and an unknown reason in notRunOther', async () => {
    const { u, person, w } = await seedActingWorld();
    evidenceOn();
    await seedWithdrawn(u, 'wisp_withdrawn:device:offline');
    await seedWithdrawn(u, 'wisp_withdrawn:lease_expired');
    await seedNotDelivered(u);
    const { row } = await actingOf(app, w, person);
    expect(row.counts).toMatchObject({ notRunWithdrawn: 2, notRunNotDelivered: 1, notRunUnconfirmed: 0, notRunOther: 0 });
  });

  it('B22: an unconfirmed attempt is acknowledged through the route under a real wisp_acknowledge_failures step-up', async () => {
    const { u, person, w } = await seedActingWorld();
    unattended.armActing(u.orgId);
    const attempt = await unattended.seedPolicyAttempt({ ...u, intentId: randomUUID() }, u.serviceName, 'indeterminate');
    const listed = await suspensions(app, w, person);
    const attempts = shown(listed.items);
    expect(attempts).toEqual([{ intentId: attempt, kind: 'unconfirmed', adverseAt: expect.any(String) }]);
    const reason = 'Checked the service by hand.';
    const res = await request(app, person, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts, reason, stepUpGrantId: await grantFor(w, person, OP_KEY, attempts, reason),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ acknowledged: [attempt], alreadyAcknowledged: [], stillSuspended: false });
    const [ack] = await ackRows([attempt]);
    expect(ack).toMatchObject({ wispAckByUserId: person.userId, wispAckReason: reason });
    expect((await suspensions(app, w, person)).items).toEqual([]);
  });
});

// --- W03b fix round: one snapshot, current grant reach, the real step-up ------

/** Enrols `person` in an authenticator app (TOTP) the step-up route verifies; returns its secret. */
async function enrolTotp(person: Person): Promise<string> {
  const secret = generateSecret({ length: 20 });
  await getTestDb().update(users).set({ mfaEnabled: true, mfaMethod: 'totp', mfaSecret: encryptMfaTotpSecret(secret) })
    .where(eq(users.id, person.userId));
  return secret;
}

/**
 * A `wisp_acknowledge_failures` step-up proved through the real
 * `POST /auth/mfa/step-up` with an authenticator code, bound to exactly these
 * attempts. `step` picks the code's time step relative to now (a code is
 * accepted once per step, so successive proofs use successive steps).
 */
async function stepUpThroughRoute(
  person: Person,
  secret: string,
  step: 0 | 1,
  resource: { orgId: string; opKey: string; attempts: ShownAttempt[]; reason: string },
): Promise<Response> {
  const authApp = new Hono();
  authApp.route('/auth', authRoutes);
  const code = await generate({ secret, epoch: Math.floor(Date.now() / 1000) + 30 * step });
  return authApp.request('/auth/mfa/step-up', {
    method: 'POST',
    headers: { Authorization: `Bearer ${person.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'totp', code, operation: 'wisp_acknowledge_failures', resource }),
  });
}

describe('W03b fix round: the trust report and the acknowledgement', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('acknowledging the failed attempt while an unconfirmed one stays open answers stillSuspended: true, under a real authenticator step-up', async () => {
    const { u, person, w } = await seedActingWorld();
    unattended.armActing(u.orgId);
    const secret = await enrolTotp(person);
    const failed = await unattended.seedPolicyAttempt({ ...u, intentId: randomUUID() }, u.serviceName, 'dispatched');
    const unconfirmed = await unattended.seedPolicyAttempt({ ...u, intentId: randomUUID() }, u.serviceName, 'indeterminate');
    const listed = shown((await suspensions(app, w, person)).items);
    const onlyFailed = listed.filter((a) => a.intentId === failed);
    const onlyUnconfirmed = listed.filter((a) => a.intentId === unconfirmed);
    expect(onlyFailed).toEqual([{ intentId: failed, kind: 'failed', adverseAt: expect.any(String) }]);
    expect(onlyUnconfirmed).toEqual([{ intentId: unconfirmed, kind: 'unconfirmed', adverseAt: expect.any(String) }]);
    const reason = 'Restarted it by hand and watched it stay up.';

    // Control: a proof bound to a DIFFERENT attempt set is refused for this one; nothing is written.
    const other = await stepUpThroughRoute(person, secret, 0, { orgId: w.orgId, opKey: OP_KEY, attempts: onlyUnconfirmed, reason });
    expect(other.status).toBe(200);
    const otherGrant = (await other.json() as { stepUpGrantId: string }).stepUpGrantId;
    const refused = await request(app, person, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: onlyFailed, reason, stepUpGrantId: otherGrant,
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual(STEP_UP_REQUIRED);
    await expectUnacknowledged([failed, unconfirmed]);

    // The proof for exactly the failed attempt, spent through the real acknowledge route.
    const proof = await stepUpThroughRoute(person, secret, 1, { orgId: w.orgId, opKey: OP_KEY, attempts: onlyFailed, reason });
    expect(proof.status).toBe(200);
    const res = await request(app, person, '/api/v1/ai/agents/wisp-trust/acknowledge', {
      orgId: w.orgId, opKey: OP_KEY, attempts: onlyFailed, reason,
      stepUpGrantId: (await proof.json() as { stepUpGrantId: string }).stepUpGrantId,
    });
    expect(res.status).toBe(200);
    // The unconfirmed attempt still holds unattended work: the operation is still suspended.
    expect((await res.json()).data).toEqual({ acknowledged: [failed], alreadyAcknowledged: [], stillSuspended: true });
    const [audit] = await ackAudits(w.orgId);
    expect(audit?.details).toMatchObject({ acknowledged: [failed], stillSuspended: true });
    expect((await suspensions(app, w, person)).items.map((i) => i.intentId)).toEqual([unconfirmed]);
  });

  it('the graduation lane and the promotion are read in one snapshot: a credited hold committed mid-report is in neither', async () => {
    evidenceOn();
    const w = await seedPromotionWorld();
    await seedHeldFix(w, true);
    // Committed (in its own transaction) after the report's snapshot began, just before the lanes are read.
    let seeded = false;
    graduationHook.before = async () => {
      await runOutsideDbContext(() => seedHeldFix(w, true));
      seeded = true;
    };
    const { body } = await reportBody(w);
    expect(seeded, 'the hold was committed while the report read').toBe(true);
    const row = pilotRowOf(body);
    expect(row.promotion!.creditedHeld).toBe(1);
    expect(row.graduation, 'the lane reads the same credit as the promotion').toMatchObject({ assessmentVerified: row.promotion!.creditedHeld });
    // Read again, both see both holds.
    const again = pilotRowOf((await reportBody(w)).body);
    expect(again.promotion!.creditedHeld).toBe(2);
    expect(again.graduation).toMatchObject({ assessmentVerified: 2 });
  });

  it('the report reads in its own transaction: the request holds no other connection while it does', async () => {
    const { u, person, w } = await seedActingWorld();
    const admission = getRequestPoolAdmission();
    expect(admission, 'the request pool gate is registered').not.toBeNull();
    const acquire = vi.spyOn(admission!, 'acquire');
    try {
      await actingOf(app, w, person, u.grantId);
      expect(acquire).toHaveBeenCalled();
      const nested = acquire.mock.calls.filter(([, options]) => options?.nested === true).map(([label]) => label);
      expect(nested, 'no permit is taken while the request already holds one').toEqual([]);
    } finally {
      acquire.mockRestore();
    }
  });

  it('the acting line describes a grant only while it is current authority in the org: a grant that reached it only in an older revision is not the line\'s grant', async () => {
    const { u, person, w } = await seedActingWorld();
    unattended.armActing(u.orgId);
    // Control: the grant as seeded (its current revision lists the org).
    expect((await actingOf(app, w, person, u.grantId)).acting).toMatchObject({ grantId: u.grantId, grantLevel: 'act_within_policy' });

    // A new current revision that no longer lists this org (it lists another of the partner's).
    const otherOrg = await createOrganization({ partnerId: u.partnerId });
    await withSystemDbAccessContext(async () => {
      const rows = (await db.execute(sql`
        INSERT INTO wisp_grant_revisions (grant_id, partner_id, revision, ceiling_snapshot, factor_proof)
        SELECT grant_id, partner_id, 2, jsonb_set(ceiling_snapshot, '{orgIds}', jsonb_build_array(${otherOrg.id}::text)), factor_proof
          FROM wisp_grant_revisions WHERE grant_id = ${u.grantId} AND revision = 1
        RETURNING id`)) as unknown as Array<{ id: string }>;
      expect(rows).toHaveLength(1);
      expect(await runSql(sql`UPDATE wisp_grants SET current_revision_id = ${rows[0]!.id} WHERE id = ${u.grantId}`)).toBe(1);
    });

    // Still a grant of this org's history (a report may name it), but not current authority here.
    const { acting } = await actingOf(app, w, person, u.grantId);
    expect(acting).toMatchObject({ grantId: null, grantLevel: null, limitedBy: null, available: true, policyOptIn: true });
  });
});
