/**
 * #12956 W03b: the trust report and the canary report read in the READER's
 * own access context, on real Postgres, with system visibility only for the
 * reads that name why the reader's context would answer wrongly, each on the
 * same READ ONLY snapshot (`withSystemReadInReadOnlyTransaction`).
 *
 *  - The scope each report's own statements actually run under, read from
 *    the transaction itself (`current_setting('breeze.scope')`).
 *  - The canary's approval decisions: an approval request is visible only to
 *    its recipient, so the one system read there counts decisions made by
 *    other people, for intents of the checked org only. A second org's
 *    decisions, including one addressed to the reader themself, never enter
 *    a number.
 *  - The raised read itself: refused outside a READ ONLY transaction, the
 *    same snapshot, and the reader's context back afterwards (also after a
 *    throw).
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql, type SQL } from 'drizzle-orm';
import {
  db,
  getCurrentDbAccessContext,
  runOutsideDbContext,
  withDbAccessContext,
  withSystemReadInReadOnlyTransaction,
  type DbAccessContext,
} from '../../db';
import { approvalRequests } from '../../db/schema/approvals';
import { createAccessToken } from '../../services/jwt';
import { readWispCanaryApprovals, type WispCanaryReportWire } from '../../services/wisp/canaryReport';
import { loadWispTrustReport } from '../../services/wisp/trustReport';
import { decideWispUnattended } from '../../services/wisp/unattendedDecision';
import { indexMounts, loadMountedRouter } from '../helpers/indexMounts';
import { assignUserToOrganization, createOrganization, createRole, createUser, grantRolePermissions } from './db-utils';
import {
  OP_KEY,
  armActing,
  seedBaseWorld,
  seedIntent,
  seedRun,
  setKill,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

interface ScopeSeen { scope: string; user_id: string }

/** What `computeExposureBudget` saw: it runs in the canary's own (non-raised) part. */
const probe = vi.hoisted(() => ({ seen: [] as Array<{ scope: string; user_id: string }> }));

vi.mock('../../services/actionIntents/exposureBudget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/actionIntents/exposureBudget')>();
  const { db: database } = await import('../../db');
  const { sql: q } = await import('drizzle-orm');
  return {
    ...actual,
    computeExposureBudget: async (...args: Parameters<typeof actual.computeExposureBudget>) => {
      const rows = Array.from((await database.execute(q`
        SELECT current_setting('breeze.scope', true) AS scope, current_setting('breeze.user_id', true) AS user_id`)) as unknown as Iterable<{ scope: string; user_id: string }>);
      probe.seen.push(rows[0]!);
      return actual.computeExposureBudget(...args);
    },
  };
});

async function buildApp(): Promise<Hono> {
  const mounts = indexMounts.filter((m) => m.owner === 'api' && (m.path === '/ai/agents' || m.path.startsWith('/ai/agents/')));
  const api = new Hono();
  for (const mount of mounts) api.route(mount.path, await loadMountedRouter(mount.expression));
  const app = new Hono();
  app.route('/api/v1', api);
  return app;
}

/** An organization user with every permission, signed in with MFA satisfied. Not the world's approver. */
async function signIn(orgId: string, partnerId: string): Promise<{ token: string; userId: string }> {
  const user = await createUser({ partnerId, orgId, email: `wisp-scope-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization',
    mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return { token, userId: user.id };
}

/** The org reader's own context, as `dbAccessContextFromAuth` builds it for an organization token. */
function orgReader(w: Pick<UnattendedBaseWorld, 'orgId' | 'partnerId'>, userId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId: w.orgId,
    accessibleOrgIds: [w.orgId],
    accessiblePartnerIds: [],
    userId,
    currentPartnerId: w.partnerId,
  };
}

async function rowsOf<T>(statement: SQL): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

async function scopeNow(): Promise<ScopeSeen> {
  const [row] = await rowsOf<ScopeSeen>(sql`
    SELECT current_setting('breeze.scope', true) AS scope, current_setting('breeze.user_id', true) AS user_id`);
  return row!;
}

/** A READ ONLY, repeatable-read transaction in `context`, as the reports open theirs. */
function readOnlyIn<T>(context: DbAccessContext, fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withDbAccessContext(context, async () => {
    await db.execute(sql`SET TRANSACTION READ ONLY`);
    return fn();
  }, { isolationLevel: 'repeatable read' }));
}

async function askProposal(w: UnattendedBaseWorld): Promise<string> {
  const runId = await seedRun(w);
  return seedIntent({ ...w, runId }, w.serviceName, {
    assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
  });
}

/** An approval request on `intentId`, addressed to `userId`. */
async function approvalOf(userId: string, intentId: string, status: 'approved' | 'denied' | 'pending'): Promise<void> {
  await getTestDb().insert(approvalRequests).values({
    userId,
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

function canaryPath(w: Pick<UnattendedBaseWorld, 'orgId' | 'grantId'>): string {
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 3_600_000).toISOString();
  const q = new URLSearchParams({ orgId: w.orgId, opKey: OP_KEY, grantId: w.grantId, from, to });
  return `/api/v1/ai/agents/wisp-trust/canary?${q.toString()}`;
}

let app: Hono;

beforeEach(async () => {
  app = await buildApp();
  await setKill(false);
  probe.seen.length = 0;
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('the Wisp reports read in the reader\'s own context (W03b)', () => {
  it('the trust report runs its own statements in the reader\'s context, and still checks and describes the grant', async () => {
    const w = await seedBaseWorld();
    const seen: ScopeSeen[] = [];
    const executor = {
      execute: async (statement: SQL) => {
        seen.push(await scopeNow());
        return db.execute(statement);
      },
    };
    const report = await loadWispTrustReport(w.orgId, 30, executor as never, {
      access: orgReader(w, w.userId),
      reader: { userId: w.userId },
      grantId: w.grantId,
    });
    // The clock, the counts and the legacy rows at least.
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const s of seen) expect(s).toEqual({ scope: 'organization', user_id: w.userId });
    // The grant is a partner row the reader cannot see in their own context;
    // its check and the acting line read it with system visibility.
    const pilot = report.operations.find((o) => o.opKey === OP_KEY)!;
    expect(pilot.promotion!.acting!.grantId).toBe(w.grantId);
  });

  it('the canary report runs in the reader\'s context: the exposure read sees the reader\'s scope and user', async () => {
    const w = await seedBaseWorld();
    armActing(w.orgId);
    const reader = await signIn(w.orgId, w.partnerId);
    probe.seen.length = 0;
    const res = await app.request(canaryPath(w), { headers: { Authorization: `Bearer ${reader.token}` } });
    expect(res.status).toBe(200);
    expect(probe.seen).toEqual([{ scope: 'organization', user_id: reader.userId }]);
  });
});

describe('the canary\'s approval decisions: the one cohort read with system visibility (W03b)', () => {
  it('counts a decision someone else made, which the reader\'s own context cannot see; a second org\'s decisions never enter a number', async () => {
    const a = await seedBaseWorld();
    armActing(a.orgId);
    const reader = await signIn(a.orgId, a.partnerId);
    const askA = await askProposal(a);
    expect(await decideWispUnattended(askA)).not.toBe('not_candidate');
    await approvalOf(a.approverId, askA, 'approved');

    // A second organization (another partner), with the same operation in the
    // same window, and decisions of every kind, one of them addressed to the
    // reader themself (an approval request is visible to its recipient).
    const b = await seedBaseWorld();
    const askB = await askProposal(b);
    const askB2 = await askProposal(b);
    await approvalOf(b.approverId, askB, 'denied');
    await approvalOf(b.approverId, askB2, 'pending');
    await approvalOf(reader.userId, askB2, 'approved');

    // Why it needs system visibility: in the reader's own context the
    // approver's decision does not exist.
    const visible = await readOnlyIn(orgReader(a, reader.userId), () => rowsOf<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM approval_requests WHERE intent_id = ${askA}`));
    expect(visible[0]!.n).toBe(0);

    const res = await app.request(canaryPath(a), { headers: { Authorization: `Bearer ${reader.token}` } });
    expect(res.status).toBe(200);
    const r = (await res.json() as { data: WispCanaryReportWire }).data;
    expect(r.cohort).toBe(1);
    expect(r.askSample).toMatchObject({ approved: 1, declined: 0, pending: 0, expired: 0 });
    expect(r.askSample.sampled).toMatchObject({ value: 1, denominator: 1, missing: 0 });
  });

  it('reads only intents of the checked org, whatever ids it is given, and returns flags and counts only', async () => {
    const a = await seedBaseWorld();
    const b = await seedBaseWorld();
    const askA = await askProposal(a);
    const askB = await askProposal(b);
    await approvalOf(a.approverId, askA, 'approved');
    await approvalOf(a.approverId, askA, 'pending');
    await approvalOf(b.approverId, askB, 'denied');

    const approvals = await readOnlyIn(orgReader(a, a.userId), () => readWispCanaryApprovals(a.orgId, [askA, askB]));
    expect([...approvals.keys()]).toEqual([askA]);
    expect(approvals.get(askA)).toEqual({ approved: true, declined: false, pending: true, total: 2 });
  });
});

describe('withSystemReadInReadOnlyTransaction', () => {
  it('raises to system for the read only, on the same snapshot, and gives the reader\'s context back', async () => {
    const w = await seedBaseWorld();
    const context = orgReader(w, w.userId);
    const result = await readOnlyIn(context, async () => {
      const before = await scopeNow();
      // Committed after this transaction's snapshot was taken.
      const later = await createOrganization({ partnerId: w.partnerId });
      const inside = await withSystemReadInReadOnlyTransaction('test.read', async () => ({
        scope: await scopeNow(),
        meta: getCurrentDbAccessContext()?.scope,
        later: (await rowsOf<{ n: number }>(sql`SELECT count(*)::int AS n FROM organizations WHERE id = ${later.id}`))[0]!.n,
        own: (await rowsOf<{ n: number }>(sql`SELECT count(*)::int AS n FROM organizations WHERE id = ${w.orgId}`))[0]!.n,
      }));
      return { before, inside, after: await scopeNow(), metaAfter: getCurrentDbAccessContext()?.scope };
    });
    expect(result.before).toEqual({ scope: 'organization', user_id: w.userId });
    expect(result.inside).toEqual({ scope: { scope: 'system', user_id: '' }, meta: 'system', later: 0, own: 1 });
    expect(result.after).toEqual({ scope: 'organization', user_id: w.userId });
    expect(result.metaAfter).toBe('organization');
  });

  it('is refused in a transaction that can write, before anything runs raised', async () => {
    const w = await seedBaseWorld();
    const ran = vi.fn(async () => scopeNow());
    await expect(runOutsideDbContext(() => withDbAccessContext(orgReader(w, w.userId), () =>
      withSystemReadInReadOnlyTransaction('test.write', ran)))).rejects.toThrow(/not READ ONLY/);
    expect(ran).not.toHaveBeenCalled();
  });

  it('gives the reader\'s context back when the read throws', async () => {
    const w = await seedBaseWorld();
    const after = await readOnlyIn(orgReader(w, w.userId), async () => {
      await expect(withSystemReadInReadOnlyTransaction('test.throw', async () => {
        throw new Error('read refused');
      })).rejects.toThrow('read refused');
      return { scope: await scopeNow(), meta: getCurrentDbAccessContext()?.scope };
    });
    expect(after).toEqual({ scope: { scope: 'organization', user_id: w.userId }, meta: 'organization' });
  });
});
