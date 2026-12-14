/**
 * An installer redemption that is in flight when its organization is suspended
 * or merged away, against real Postgres with two concurrent transactions.
 *
 * The redemption transaction is driven statement by statement on its own
 * connection, with the same statements the redeem handler issues
 * (routes/installer.ts): the parent key `FOR SHARE` on its credential
 * generation, the child key INSERT linked to the token, and the consume UPDATE
 * re-checking the token's own expiry against clock_timestamp(). It pauses at a
 * chosen step while the suspension or merge starts on the shared pool, then
 * finishes. Whatever the interleaving, the redemption must not leave a usable
 * child key behind, and the two transactions must not deadlock.
 *
 * The short-link download claim (routes/enrollmentKeys.ts, claimShortLinkUse)
 * is driven through the exported function itself, inside a transaction that
 * started before the suspension. The agent enrollment's key claim is driven
 * through the real route, held at its device insert until the suspension has
 * committed.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import postgres from 'postgres';
import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import {
  restoreOrganizationTenantAccess,
  restorePartnerTenantAccess,
  revokeOrganizationTenantAccess,
  revokePartnerTenantAccess,
} from '../../services/tenantLifecycle';
import { CUSTOM_EXECUTORS } from '../../services/orgMergeCustomExecutors';
import * as orgMergeModule from '../../services/orgMerge';
import { executeOrgMerge } from '../../services/orgMerge';
import { expireEnrollmentCredentialsForOrgIds } from '../../services/enrollmentCredentialExpiry';
import { claimShortLinkUse } from '../../routes/enrollmentKeys';
import { enrollmentRoutes } from '../../routes/agents/enrollment';
import { hashEnrollmentKey } from '../../services/enrollmentKeySecurity';
import { orgRoutes } from '../../routes/orgs';

/**
 * The org routes run behind the real auth middleware's request transaction.
 * A test that sets `routeAuth` gets that transaction for a platform admin
 * without a session; every other request takes the real middleware.
 */
let routeAuth: { userId: string; email: string } | null = null;
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const dbModule = await import('../../db');
  return {
    ...actual,
    authMiddleware: async (c: any, next: any) => {
      if (!routeAuth) return actual.authMiddleware(c, next);
      c.set('auth', {
        scope: 'system',
        partnerId: null,
        partnerOrgAccess: 'all',
        orgId: null,
        accessibleOrgIds: null,
        canAccessOrg: () => true,
        user: { id: routeAuth.userId, email: routeAuth.email, name: 'Admin', isPlatformAdmin: true },
        token: { mfa: true },
      });
      return dbModule.withRequestDbAccessContext(
        actual.buildDbAccessContext({
          scope: 'system',
          orgId: null,
          accessibleOrgIds: null,
          partnerId: null,
          userId: routeAuth.userId,
        }),
        next,
      );
    },
    requireMfa: () => async (c: any, next: any) => (routeAuth ? next() : actual.requireMfa()(c, next)),
  };
});

const redeemSql = postgres(process.env.DATABASE_URL ?? '', { max: 1 });
const observerSql = postgres(process.env.DATABASE_URL ?? '', { max: 1 });
afterAll(async () => {
  await redeemSql.end({ timeout: 5 });
  await observerSql.end({ timeout: 5 });
});

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function seed(label: string) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const rows = (await asSystem(() =>
    db.execute(sql`
      WITH k AS (
        INSERT INTO enrollment_keys (org_id, site_id, name, key, expires_at)
        VALUES (${org.id}::uuid, ${site.id}::uuid, ${`parent ${label}`}, ${`p-${org.id}`}, now() + interval '30 days')
        RETURNING id, org_id, site_id, credential_generation
      )
      INSERT INTO installer_bootstrap_tokens
        (token_hash, org_id, site_id, parent_enrollment_key_id, parent_credential_generation, max_usage, consumed_count, created_at, expires_at)
      SELECT ${`token-${label}-${org.id}`}, k.org_id, k.site_id, k.id, k.credential_generation, 3, 0, now() - interval '1 day', now() + interval '5 days'
        FROM k
      RETURNING id, parent_enrollment_key_id`),
  )) as unknown as Array<{ id: string; parent_enrollment_key_id: string }>;
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, tokenId: rows[0]!.id, parentKeyId: rows[0]!.parent_enrollment_key_id };
}

type PauseAt = 'after_parent_lock' | 'after_consume';

/**
 * Runs one redemption on its own connection. `paused` resolves when it reaches
 * `pauseAt`; it continues once `resume` resolves. The result says whether the
 * consume matched (the redeem handler deletes its child key when it does not).
 */
function startRedemption(s: Awaited<ReturnType<typeof seed>>, pauseAt: PauseAt, resume: Promise<void>) {
  const paused = deferred();
  const done = redeemSql.begin(async (tx) => {
    await tx`SELECT set_config('breeze.scope', 'system', true)`;
    const [token] = await tx`
      SELECT id, org_id, site_id, parent_enrollment_key_id, parent_credential_generation
        FROM installer_bootstrap_tokens WHERE id = ${s.tokenId}::uuid`;
    const [parent] = await tx`
      SELECT id, key_secret_hash FROM enrollment_keys
       WHERE id = ${token!.parent_enrollment_key_id} AND credential_generation = ${token!.parent_credential_generation}
       FOR SHARE`;
    if (!parent) return { consumed: false };
    if (pauseAt === 'after_parent_lock') { paused.resolve(); await resume; }
    const [child] = await tx`
      INSERT INTO enrollment_keys (org_id, site_id, name, key, key_secret_hash, max_usage, expires_at, bootstrap_token_id)
      VALUES (${token!.org_id}, ${token!.site_id}, 'child', ${`c-${s.tokenId}`}, ${parent.key_secret_hash}, 1,
              now() + interval '30 days', ${token!.id})
      RETURNING id`;
    const consumed = await tx`
      UPDATE installer_bootstrap_tokens
         SET consumed_count = consumed_count + 1, consumed_at = now()
       WHERE id = ${token!.id} AND consumed_count < max_usage AND expires_at > clock_timestamp()
       RETURNING id`;
    if (consumed.length === 0) {
      await tx`DELETE FROM enrollment_keys WHERE id = ${child!.id}`;
      return { consumed: false };
    }
    if (pauseAt === 'after_consume') { paused.resolve(); await resume; }
    return { consumed: true };
  });
  // A redemption that fails before pausing must not hang the test.
  done.catch(() => paused.resolve());
  return { paused: paused.promise, done };
}

/** Resolves once some backend on this database is waiting on a lock. */
async function untilSomeoneWaitsOnALock(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = await observerSql`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (Number(row!.n) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('no backend started waiting on a lock');
}

/**
 * Lets the paused redemption go on once some backend waits on a lock. The
 * redemption is released even when no backend ever waits, and the work in
 * flight is settled before that error is rethrown, so its open transaction
 * does not hold locks into the next test.
 */
async function resumeOnceSomeoneWaits(resume: { resolve: () => void }, inFlight: Array<Promise<unknown>>): Promise<void> {
  try {
    await untilSomeoneWaitsOnALock();
  } catch (err) {
    resume.resolve();
    await Promise.allSettled(inFlight);
    throw err;
  } finally {
    resume.resolve();
  }
}

async function liveChildKeys(tokenId: string) {
  return (await asSystem(() =>
    db.execute(sql`
      SELECT org_id FROM enrollment_keys
       WHERE bootstrap_token_id = ${tokenId}::uuid
         AND (expires_at IS NULL OR expires_at > now())`),
  )) as unknown as Array<{ org_id: string }>;
}

async function mergeKeysAndTokens(loser: string, survivor: string) {
  // The two executors in registry walk order (enrollment_keys is the parent
  // table), inside one transaction, as the merge runs them.
  await asSystem(async () => {
    await db.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
    await CUSTOM_EXECUTORS.enrollment_keys!(loser, survivor);
    await CUSTOM_EXECUTORS.installer_bootstrap_tokens!(loser, survivor);
  });
}

describe('installer redemption racing a suspension', () => {
  for (const pauseAt of ['after_consume', 'after_parent_lock'] as const) {
    it(`leaves no usable child key when the suspension starts ${pauseAt.replace(/_/g, ' ')}`, async () => {
      const s = await seed(`suspend-${pauseAt}`);
      const resume = deferred();
      const redemption = startRedemption(s, pauseAt, resume.promise);
      await redemption.paused;

      const suspension = revokeOrganizationTenantAccess(s.orgId);
      await resumeOnceSomeoneWaits(resume, [redemption.done, suspension]);

      const [redeemed] = await Promise.all([redemption.done, suspension]);
      expect(typeof redeemed.consumed).toBe('boolean');
      expect(await liveChildKeys(s.tokenId)).toEqual([]);
    }, 30_000);
  }
});

describe('installer redemption racing an org merge', () => {
  for (const pauseAt of ['after_consume', 'after_parent_lock'] as const) {
    it(`moves no usable child key into the survivor when the merge starts ${pauseAt.replace(/_/g, ' ')}`, async () => {
      const s = await seed(`merge-${pauseAt}`);
      const survivor = await createOrganization({ partnerId: s.partnerId });
      const resume = deferred();
      const redemption = startRedemption(s, pauseAt, resume.promise);
      await redemption.paused;

      const merge = mergeKeysAndTokens(s.orgId, survivor.id);
      await resumeOnceSomeoneWaits(resume, [redemption.done, merge]);

      await Promise.all([redemption.done, merge]);
      expect(await liveChildKeys(s.tokenId)).toEqual([]);
    }, 30_000);
  }
});

describe('installer redemption racing a whole org merge', () => {
  // The whole merge, not only its two key executors: the walk repoints sites
  // (whose rows a child key insert locks through its foreign key) long before
  // it reaches enrollment_keys, so the merge must take the parent-key locks
  // before it moves any site.
  it('completes both, and moves no usable child key into the survivor, when the redemption holds its parent', async () => {
    const s = await seed('whole-merge');
    const survivor = await createOrganization({ partnerId: s.partnerId });
    const actor = await createUser({ partnerId: s.partnerId });
    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      const resume = deferred();
      const redemption = startRedemption(s, 'after_parent_lock', resume.promise);
      await redemption.paused;

      const merge = asSystem(() => executeOrgMerge({
        loserOrgId: s.orgId,
        survivorOrgId: survivor.id,
        partnerId: s.partnerId,
        performedBy: actor.id,
      }));
      await resumeOnceSomeoneWaits(resume, [redemption.done, merge]);

      const [redeemed, merged] = await Promise.allSettled([redemption.done, merge]);
      const outcome = (r: PromiseSettledResult<unknown>) => r.status === 'fulfilled'
        ? 'ok'
        : String((r.reason as { cause?: { code?: string } })?.cause?.code ?? (r.reason as { code?: string })?.code ?? r.reason);
      expect(outcome(redeemed)).toBe('ok');
      expect(outcome(merged)).toBe('ok');
      expect(await liveChildKeys(s.tokenId)).toEqual([]);
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }
  }, 60_000);
});

describe('short-link download claim racing a suspension', () => {
  it('claims nothing when it waited on the suspension and the suspension then committed', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const [link] = (await asSystem(() =>
      db.execute(sql`
        INSERT INTO enrollment_keys (org_id, site_id, name, key, expires_at, max_usage, short_code, installer_platform)
        VALUES (${org.id}::uuid, ${site.id}::uuid, 'short link', ${`l-${org.id}`},
                (now() AT TIME ZONE 'UTC') + interval '30 days', 10, ${`s${org.id.slice(0, 8)}`}, 'windows')
        RETURNING id, max_usage`),
    )) as unknown as Array<{ id: string; max_usage: number }>;

    // The download's transaction is open (its transaction time is fixed)
    // before the suspension starts.
    const downloadStarted = deferred();
    const claimNow = deferred();
    const download = asSystem(async () => {
      await db.execute(sql`SELECT 1`);
      downloadStarted.resolve();
      await claimNow.promise;
      return claimShortLinkUse({ id: link!.id, maxUsage: link!.max_usage });
    });
    await downloadStarted.promise;
    // A short pause so the suspension's transaction time is later than the
    // download's, as it is whenever a suspension lands mid-download.
    await new Promise((r) => setTimeout(r, 50));

    // The suspension expires the org's credentials and holds its row locks
    // until it is allowed to commit.
    const expired = deferred();
    const commitSuspension = deferred();
    const suspension = asSystem(async () => {
      await expireEnrollmentCredentialsForOrgIds([org.id]);
      expired.resolve();
      await commitSuspension.promise;
    });
    await expired.promise;

    claimNow.resolve();
    await untilSomeoneWaitsOnALock();
    commitSuspension.resolve();

    const [claimed] = await Promise.all([download, suspension]);
    expect(claimed).toBe(false);
    const [row] = (await asSystem(() =>
      db.execute(sql`SELECT usage_count FROM enrollment_keys WHERE id = ${link!.id}::uuid`),
    )) as unknown as Array<{ usage_count: number }>;
    expect(Number(row!.usage_count)).toBe(0);
  }, 30_000);
});

describe('agent enrollment racing a suspension', () => {
  it('does not consume a key the suspension expired after the enrollment began', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const rawKey = `enroll-race-${randomUUID()}`;
    await asSystem(() =>
      db.execute(sql`
        INSERT INTO enrollment_keys (org_id, site_id, name, key, expires_at)
        VALUES (${org.id}::uuid, ${site.id}::uuid, 'enroll race', ${hashEnrollmentKey(rawKey)},
                (now() AT TIME ZONE 'UTC') + interval '30 days')`),
    );

    // Hold the site row so the enrollment, once its transaction has begun,
    // waits at its device insert (the foreign key locks the site row).
    const releaseSite = deferred();
    const siteHeld = deferred();
    const blocker = redeemSql.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`SELECT id FROM sites WHERE id = ${site.id}::uuid FOR UPDATE`;
      siteHeld.resolve();
      await releaseSite.promise;
    });
    await siteHeld.promise;

    const app = new Hono();
    app.route('/agents', enrollmentRoutes);
    const enrollment = app.request('/agents/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentKey: rawKey,
        hostname: `enroll-race-${org.id.slice(0, 8)}`,
        osType: 'linux',
        osVersion: 'Integration Linux',
        architecture: 'amd64',
        agentVersion: '1.0.0-test',
      }),
    });
    await untilSomeoneWaitsOnALock();

    // The suspension expires the org's keys and commits while the enrollment
    // waits; its expiry is later than the enrollment's transaction start.
    await asSystem(() => expireEnrollmentCredentialsForOrgIds([org.id]));
    releaseSite.resolve();
    await blocker;

    const response = await enrollment;
    expect(response.status).not.toBe(201);
    const enrolled = (await asSystem(() =>
      db.execute(sql`SELECT id FROM devices WHERE org_id = ${org.id}::uuid`),
    )) as unknown as Array<{ id: string }>;
    expect(enrolled).toEqual([]);
  }, 30_000);
});

describe('org merge racing a partner suspension', () => {
  // A suspension of the partner severs every org under it, the merge's loser
  // included. Both must complete whichever starts first, and once both have
  // committed the loser's (now the survivor's) devices are suspended and its
  // API keys revoked. The merge is held at a chosen point in its transaction
  // (after it has locked the loser's enrollment keys, or after it has locked
  // the loser's devices) while the suspension starts, then released.
  afterEach(() => { vi.restoreAllMocks(); });

  type HoldAt = 'after_key_lock' | 'after_device_lock';

  async function seedMergePair(withEnrollmentKey: boolean) {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: loser.id });
    const device = await createDevice({ orgId: loser.id, siteId: site.id });
    const actor = await createUser({ partnerId: partner.id });
    await asSystem(async () => {
      await db.execute(sql`
        INSERT INTO api_keys (org_id, name, key_hash, key_prefix, created_by)
        VALUES (${loser.id}::uuid, 'merge race', ${`h-${loser.id}`}, 'brz_race', ${actor.id}::uuid)`);
      if (withEnrollmentKey) {
        await db.execute(sql`
          INSERT INTO enrollment_keys (org_id, site_id, name, key, expires_at)
          VALUES (${loser.id}::uuid, ${site.id}::uuid, 'merge race', ${`m-${loser.id}`},
                  (now() AT TIME ZONE 'UTC') + interval '30 days')`);
      }
    });
    return { partnerId: partner.id, loserId: loser.id, survivorId: survivor.id, deviceId: device.id, actorId: actor.id };
  }

  /** Pauses the merge's Phase B at `holdAt` until `release` resolves. */
  function holdMerge(holdAt: HoldAt, release: Promise<void>) {
    const held = deferred();
    if (holdAt === 'after_key_lock') {
      // Phase B calls this right after its enrollment-key lock (step 3b) and
      // before it locks any device.
      const original = orgMergeModule.assertMergeIsolationSafe;
      vi.spyOn(orgMergeModule, 'assertMergeIsolationSafe').mockImplementation(async (...args) => {
        held.resolve();
        await release;
        return original(...args);
      });
    } else {
      // The second call is Phase B's, made after the loser's devices are
      // locked (the first is the pre-fence refusal check).
      const original = orgMergeModule.collectMergeBlockers;
      let calls = 0;
      vi.spyOn(orgMergeModule, 'collectMergeBlockers').mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 2) {
          held.resolve();
          await release;
        }
        return original(...args);
      });
    }
    return held.promise;
  }

  const cases: Array<{ holdAt: HoldAt; withEnrollmentKey: boolean; title: string }> = [
    { holdAt: 'after_key_lock', withEnrollmentKey: true, title: 'while the merge holds the loser\'s enrollment keys' },
    { holdAt: 'after_device_lock', withEnrollmentKey: false, title: 'while the merge holds the loser\'s devices and the loser has an API key' },
  ];

  for (const { holdAt, withEnrollmentKey, title } of cases) {
    it(`completes both when the suspension starts ${title}`, async () => {
      const s = await seedMergePair(withEnrollmentKey);
      const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
      process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
      try {
        const release = deferred();
        const held = holdMerge(holdAt, release.promise);
        const merge = asSystem(() => executeOrgMerge({
          loserOrgId: s.loserId,
          survivorOrgId: s.survivorId,
          partnerId: s.partnerId,
          performedBy: s.actorId,
        }));
        merge.catch(() => undefined);
        await held;

        const suspension = revokePartnerTenantAccess(s.partnerId);
        suspension.catch(() => undefined);
        await untilSomeoneWaitsOnALock();
        release.resolve();

        const [merged, suspended] = await Promise.allSettled([merge, suspension]);
        const outcome = (r: PromiseSettledResult<unknown>) => r.status === 'fulfilled'
          ? 'ok'
          : String((r.reason as { cause?: { code?: string } })?.cause?.code ?? (r.reason as { code?: string })?.code ?? r.reason);
        expect({ merge: outcome(merged), suspension: outcome(suspended) }).toEqual({ merge: 'ok', suspension: 'ok' });

        const [device] = (await asSystem(() =>
          db.execute(sql`SELECT org_id, agent_token_suspended_at FROM devices WHERE id = ${s.deviceId}::uuid`),
        )) as unknown as Array<{ org_id: string; agent_token_suspended_at: Date | null }>;
        expect(device!.org_id).toBe(s.survivorId);
        expect(device!.agent_token_suspended_at).not.toBeNull();
        const liveApiKeys = (await asSystem(() =>
          db.execute(sql`
            SELECT id FROM api_keys
             WHERE org_id IN (${s.loserId}::uuid, ${s.survivorId}::uuid) AND status <> 'revoked'`),
        )) as unknown as unknown[];
        expect(liveApiKeys).toEqual([]);
        const liveEnrollmentKeys = (await asSystem(() =>
          db.execute(sql`
            SELECT id FROM enrollment_keys
             WHERE org_id IN (${s.loserId}::uuid, ${s.survivorId}::uuid)
               AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'))`),
        )) as unknown as unknown[];
        expect(liveEnrollmentKeys).toEqual([]);
      } finally {
        if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
        else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
      }
    }, 60_000);
  }

  // The same pair through the partner routes, with the route's own request
  // transaction around the status write. Neither may wait on the other with
  // nothing to end the wait: a hang is reported as a failure after a bounded
  // time, and the waiting backends are cancelled so the run can go on.
  async function cancelLockWaiters(): Promise<void> {
    await observerSql`
      SELECT pg_cancel_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
  }

  function routeApp() {
    const app = new Hono();
    app.route('/orgs', orgRoutes);
    app.onError((err, c) => c.json({ error: String((err as Error)?.message ?? err) }, 500));
    return app;
  }

  type RouteCase = {
    title: string;
    holdAt: HoldAt;
    partnerStartsSuspended: boolean;
    method: 'PATCH' | 'DELETE';
    body?: Record<string, unknown>;
    /** The same request also renames the partner (a key column of its row). */
    changesSlug?: boolean;
    deviceEndsSuspended: boolean;
  };
  const routeCases: RouteCase[] = [
    { title: 'a suspension (PATCH status suspended)', holdAt: 'after_key_lock', partnerStartsSuspended: false, method: 'PATCH', body: { status: 'suspended' }, deviceEndsSuspended: true },
    { title: 'a churn (PATCH status churned)', holdAt: 'after_key_lock', partnerStartsSuspended: false, method: 'PATCH', body: { status: 'churned' }, deviceEndsSuspended: true },
    { title: 'a partner delete', holdAt: 'after_key_lock', partnerStartsSuspended: false, method: 'DELETE', deviceEndsSuspended: true },
    { title: 'a reactivation (PATCH status active)', holdAt: 'after_device_lock', partnerStartsSuspended: true, method: 'PATCH', body: { status: 'active' }, deviceEndsSuspended: false },
    { title: 'a reactivation that also renames the partner (PATCH status active + slug)', holdAt: 'after_device_lock', partnerStartsSuspended: true, method: 'PATCH', body: { status: 'active' }, changesSlug: true, deviceEndsSuspended: false },
  ];

  for (const rc of routeCases) {
    it(`completes both when ${rc.title} goes through the partner route while the merge holds its locks`, async () => {
      const s = await seedMergePair(true);
      const admin = await createUser({ partnerId: s.partnerId, email: `route-admin-${s.partnerId}@example.com` });
      await asSystem(async () => {
        await db.execute(sql`UPDATE users SET is_platform_admin = true WHERE id = ${admin.id}::uuid`);
        if (rc.partnerStartsSuspended) {
          await db.execute(sql`UPDATE partners SET status = 'suspended' WHERE id = ${s.partnerId}::uuid`);
          await db.execute(sql`
            UPDATE devices SET agent_token_suspended_at = now(), agent_token_suspended_reason = 'tenant_suspended'
             WHERE id = ${s.deviceId}::uuid`);
        }
      });
      const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
      process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
      routeAuth = { userId: admin.id, email: admin.email };
      try {
        const release = deferred();
        const held = holdMerge(rc.holdAt, release.promise);
        const merge = asSystem(() => executeOrgMerge({
          loserOrgId: s.loserId,
          survivorOrgId: s.survivorId,
          partnerId: s.partnerId,
          performedBy: s.actorId,
        }));
        merge.catch(() => undefined);
        await held;

        const newSlug = `renamed-${s.partnerId}`;
        const body = rc.body ? { ...rc.body, ...(rc.changesSlug ? { slug: newSlug } : {}) } : undefined;
        const request = Promise.resolve(routeApp().request(`/orgs/partners/${s.partnerId}`, {
          method: rc.method,
          headers: { 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }));
        request.catch(() => undefined);
        await untilSomeoneWaitsOnALock();
        release.resolve();

        const settled = Promise.allSettled([merge, request]);
        const hung = await Promise.race([
          settled.then(() => false),
          new Promise<boolean>((r) => setTimeout(() => r(true), 12_000)),
        ]);
        if (hung) await cancelLockWaiters();
        const [merged, answered] = await settled;
        expect({ hung }).toEqual({ hung: false });
        const outcome = (r: PromiseSettledResult<unknown>) => r.status === 'fulfilled'
          ? 'ok'
          : String((r.reason as { cause?: { code?: string } })?.cause?.code ?? (r.reason as { code?: string })?.code ?? r.reason);
        expect(outcome(merged)).toBe('ok');
        expect(answered.status === 'fulfilled' ? answered.value.status : answered.reason).toBe(200);

        const [device] = (await asSystem(() =>
          db.execute(sql`SELECT org_id, agent_token_suspended_at FROM devices WHERE id = ${s.deviceId}::uuid`),
        )) as unknown as Array<{ org_id: string; agent_token_suspended_at: Date | null }>;
        expect(device!.org_id).toBe(s.survivorId);
        expect(device!.agent_token_suspended_at !== null).toBe(rc.deviceEndsSuspended);
        if (rc.changesSlug) {
          const [partner] = (await asSystem(() =>
            db.execute(sql`SELECT status, slug FROM partners WHERE id = ${s.partnerId}::uuid`),
          )) as unknown as Array<{ status: string; slug: string }>;
          expect(partner).toEqual({ status: 'active', slug: newSlug });
        }
        if (rc.deviceEndsSuspended) {
          const live = (await asSystem(() =>
            db.execute(sql`
              SELECT 'api' AS kind, id FROM api_keys
               WHERE org_id IN (${s.loserId}::uuid, ${s.survivorId}::uuid) AND status <> 'revoked'
              UNION ALL
              SELECT 'enrollment', id FROM enrollment_keys
               WHERE org_id IN (${s.loserId}::uuid, ${s.survivorId}::uuid)
                 AND (expires_at IS NULL OR expires_at > (now() AT TIME ZONE 'UTC'))`),
          )) as unknown as unknown[];
          expect(live).toEqual([]);
        }
      } finally {
        routeAuth = null;
        if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
        else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
      }
    }, 60_000);
  }
});

describe('a revocation that cannot take its locks', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // Something outside the lock order (a lock nobody foresaw) holds a row the
  // revocation needs and does not let go. The revocation's own lock timeout
  // ends each attempt, the bounded retry runs it again, and it then fails
  // with nothing written, instead of waiting for ever.
  it('gives up after its attempts with a lock timeout and leaves nothing half done', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site.id });

    const release = deferred();
    const heldRow = deferred();
    const blocker = redeemSql.begin(async (tx) => {
      await tx`SELECT set_config('breeze.scope', 'system', true)`;
      await tx`SELECT id FROM devices WHERE id = ${device.id}::uuid FOR UPDATE`;
      heldRow.resolve();
      await release.promise;
    });
    await heldRow.promise;

    const warn = vi.spyOn(console, 'warn');
    try {
      const revocation = revokeOrganizationTenantAccess(org.id);
      revocation.catch(() => undefined);
      const settled = Promise.allSettled([revocation]);
      const hung = await Promise.race([
        settled.then(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(true), 40_000)),
      ]);
      if (hung) {
        await observerSql`
          SELECT pg_cancel_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
      }
      const [result] = await settled;
      expect({ hung }).toEqual({ hung: false });
      expect(result.status).toBe('rejected');
      const reason = (result as PromiseRejectedResult).reason as { code?: string; cause?: { code?: string } };
      expect(reason.cause?.code ?? reason.code).toBe('55P03');
      const lockWarnings = warn.mock.calls.filter((args) => String(args[0]).includes('transient lock error 55P03'));
      expect(lockWarnings).toHaveLength(3);
    } finally {
      release.resolve();
      await blocker;
    }

    const [row] = (await asSystem(() =>
      db.execute(sql`SELECT agent_token_suspended_at FROM devices WHERE id = ${device.id}::uuid`),
    )) as unknown as Array<{ agent_token_suspended_at: Date | null }>;
    expect(row!.agent_token_suspended_at).toBeNull();
  }, 90_000);
});

describe('a reactivation restore that cannot take its locks', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // The restore runs beside the request that wrote the status, so a lock
  // nobody foresaw must end it the way it ends a revocation: a bounded wait
  // per attempt, a bounded number of attempts, then a clean failure that
  // leaves the agents locked out.
  for (const axis of ['organization', 'partner'] as const) {
    it(`gives up on the ${axis} restore after its attempts with a lock timeout and restores nothing`, async () => {
      const partner = await createPartner();
      const org = await createOrganization({ partnerId: partner.id });
      const site = await createSite({ orgId: org.id });
      const device = await createDevice({ orgId: org.id, siteId: site.id });
      await asSystem(() => db.execute(sql`
        UPDATE devices SET agent_token_suspended_at = now(), agent_token_suspended_reason = 'tenant_suspended'
         WHERE id = ${device.id}::uuid`));

      const release = deferred();
      const heldRow = deferred();
      const blocker = redeemSql.begin(async (tx) => {
        await tx`SELECT set_config('breeze.scope', 'system', true)`;
        await tx`SELECT id FROM devices WHERE id = ${device.id}::uuid FOR UPDATE`;
        heldRow.resolve();
        await release.promise;
      });
      await heldRow.promise;

      const warn = vi.spyOn(console, 'warn');
      try {
        const restore = axis === 'organization'
          ? restoreOrganizationTenantAccess(org.id)
          : restorePartnerTenantAccess(partner.id);
        restore.catch(() => undefined);
        const settled = Promise.allSettled([restore]);
        const hung = await Promise.race([
          settled.then(() => false),
          new Promise<boolean>((r) => setTimeout(() => r(true), 40_000)),
        ]);
        if (hung) {
          await observerSql`
            SELECT pg_cancel_backend(pid) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`;
        }
        const [result] = await settled;
        expect({ hung }).toEqual({ hung: false });
        expect(result.status).toBe('rejected');
        const reason = (result as PromiseRejectedResult).reason as { code?: string; cause?: { code?: string } };
        expect(reason.cause?.code ?? reason.code).toBe('55P03');
        const lockWarnings = warn.mock.calls.filter((args) => String(args[0]).includes('transient lock error 55P03'));
        expect(lockWarnings).toHaveLength(3);
      } finally {
        release.resolve();
        await blocker;
      }

      const [row] = (await asSystem(() =>
        db.execute(sql`SELECT agent_token_suspended_at FROM devices WHERE id = ${device.id}::uuid`),
      )) as unknown as Array<{ agent_token_suspended_at: Date | null }>;
      expect(row!.agent_token_suspended_at).not.toBeNull();
    }, 90_000);
  }
});
