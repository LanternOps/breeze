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
 *    attempts unacknowledged.
 *
 * Fixtures are per-test (`./setup` truncates Postgres and flushes Redis before
 * each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentRuns, aiAgents, auditLogs, organizationUsers } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { createAccessToken } from '../../services/jwt';
import { mintStepUpGrant, wispAcknowledgeResourceDigest } from '../../services/mfaStepUpGrant';
import { indexMounts, loadMountedRouter } from '../helpers/indexMounts';
import { captureWispTrustFixture } from '../helpers/wispTrustFixtures';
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

/** One agent run and one Wisp intent under it, inserted in system scope. */
async function seedIntent(w: World, over: Partial<NewActionIntent> = {}): Promise<{ id: string; runId: string }> {
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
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
        originPrincipalId: w.agentId,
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

interface ShownAttempt { intentId: string; kind: 'failed' | 'did_not_hold'; adverseAt: string }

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
  app = await buildApp();
});

describe('GET /ai/agents/wisp-trust', () => {
  it('GET reaches the handler: mounted before /ai/agents, behind its own authMiddleware', async () => {
    const w = await seedWorld();
    const res = await request(app, w.admin, `/api/v1/ai/agents/wisp-trust?orgId=${w.orgId}&window=7`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toMatchObject({ orgId: w.orgId, windowDays: 7, operations: [], unclassified: 0, legacyRowsOmitted: 0 });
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
    expect(data.operations).toEqual([]);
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
