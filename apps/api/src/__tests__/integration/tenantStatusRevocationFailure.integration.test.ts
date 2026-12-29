/**
 * A tenant suspension, churn or delete whose credential revocation fails must
 * leave the tenant's status as it was, against real Postgres.
 *
 * The org and partner routes run behind the auth middleware's request
 * transaction, and the app's error handler answers a thrown error with a 500
 * INSIDE that transaction's `next()`, so the transaction then commits whatever
 * the handler wrote before it threw. The same holds for a tool handler whose
 * caller catches the error inside its own transaction (the MCP route does),
 * and for a tool that turns the error into an error result itself.
 * Each door is driven with the revocation rejecting the way it does after its
 * last attempt, and the status is read back afterwards.
 */
import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';

let routeAuth: { userId: string; email: string } | null = null;
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const dbModule = await import('../../db');
  return {
    ...actual,
    authMiddleware: async (c: any, next: any) => {
      if (!routeAuth) return c.json({ error: 'Unauthorized' }, 401);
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
    requireMfa: () => async (_c: any, next: any) => next(),
  };
});

import * as dbModule from '../../db';
import { db, runOutsideDbContext, withRequestDbAccessContext, withSystemDbAccessContext } from '../../db';
import { buildDbAccessContext } from '../../middleware/auth';
import { orgRoutes } from '../../routes/orgs';
import * as tenantLifecycle from '../../services/tenantLifecycle';
import { aiTools } from '../../services/aiTools';
import { runDeleteTenant } from '../../services/deleteTenant';
import { executeOrgMerge } from '../../services/orgMerge';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { queueOrganizationOffboardingDrain, queuePartnerOffboardingDrain } from '../../services/tenantOffboarding';
import { createDevice, createOrganization, createPartner, createSite, createUser, deviceAgentId } from './db-utils';

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

function lostLockRace(): Error {
  return Object.assign(new Error('deadlock detected'), { code: '40P01' });
}

function app() {
  const a = new Hono();
  a.route('/orgs', orgRoutes);
  a.onError((err, c) => c.json({ error: String((err as Error)?.message ?? err) }, 500));
  return a;
}

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const admin = await createUser({ partnerId: partner.id, email: `status-admin-${org.id}@example.com` });
  await asSystem(() => db.execute(sql`UPDATE users SET is_platform_admin = true WHERE id = ${admin.id}::uuid`));
  return { partnerId: partner.id, orgId: org.id, deviceId: device.id, admin };
}

async function readTenant(s: Awaited<ReturnType<typeof seed>>) {
  const [row] = (await asSystem(() =>
    db.execute(sql`
      SELECT o.status AS org_status, o.deleted_at AS org_deleted_at,
             p.status AS partner_status, p.deleted_at AS partner_deleted_at
        FROM organizations o JOIN partners p ON p.id = o.partner_id
       WHERE o.id = ${s.orgId}::uuid`),
  )) as unknown as Array<{ org_status: string; org_deleted_at: Date | null; partner_status: string; partner_deleted_at: Date | null }>;
  return row!;
}

const UNCHANGED = { org_status: 'active', org_deleted_at: null, partner_status: 'active', partner_deleted_at: null };

/**
 * Runs `change` just before the route opens its status write's transaction
 * (`withDbTransaction(writeThenCut)` on the org and partner PATCH routes), as a
 * request racing this one would. The request transaction has only read the
 * tenant so far and holds no lock on its row, so the change commits on its own
 * connection and the status write then sees it. The returned flag says whether
 * the change ran; a test asserts it so a route that stops writing through
 * `writeThenCut` fails here instead of passing without the race.
 */
function raceBeforeStatusWrite(change: () => Promise<unknown>) {
  const realWithDbTransaction = dbModule.withDbTransaction;
  const injected = { ran: false };
  vi.spyOn(dbModule, 'withDbTransaction').mockImplementation(async (fn) => {
    if (!injected.ran && fn.name === 'writeThenCut') {
      injected.ran = true;
      await change();
    }
    return realWithDbTransaction(fn);
  });
  return injected;
}

/**
 * Commits `change` on its own connection. The lock timeout turns a change that
 * cannot land (the row is already locked) into a failure of the request rather
 * than a hung test.
 */
function commitConcurrently(change: ReturnType<typeof sql>) {
  return () => asSystem(async () => {
    await db.execute(sql`SET LOCAL lock_timeout = '2s'`);
    await db.execute(change);
  });
}

afterEach(() => {
  routeAuth = null;
  vi.restoreAllMocks();
});

describe('a tenant status change whose revocation fails', () => {
  // The REST doors write the status first and cut beside it inside the status
  // write's transaction, so a failed cut rolls the status write back.
  const routeCases: Array<{ title: string; path: (s: Awaited<ReturnType<typeof seed>>) => string; method: 'PATCH' | 'DELETE'; body?: unknown; axis: 'org' | 'partner' }> = [
    { title: 'PATCH /organizations/:id suspended', path: (s) => `/orgs/organizations/${s.orgId}`, method: 'PATCH', body: { status: 'suspended' }, axis: 'org' },
    { title: 'PATCH /organizations/:id churned', path: (s) => `/orgs/organizations/${s.orgId}`, method: 'PATCH', body: { status: 'churned' }, axis: 'org' },
    { title: 'DELETE /organizations/:id', path: (s) => `/orgs/organizations/${s.orgId}`, method: 'DELETE', axis: 'org' },
    { title: 'PATCH /partners/:id suspended', path: (s) => `/orgs/partners/${s.partnerId}`, method: 'PATCH', body: { status: 'suspended' }, axis: 'partner' },
    { title: 'PATCH /partners/:id churned', path: (s) => `/orgs/partners/${s.partnerId}`, method: 'PATCH', body: { status: 'churned' }, axis: 'partner' },
    { title: 'DELETE /partners/:id', path: (s) => `/orgs/partners/${s.partnerId}`, method: 'DELETE', axis: 'partner' },
  ];

  for (const rc of routeCases) {
    it(`${rc.title} answers 500 and leaves the status unchanged`, async () => {
      const s = await seed();
      const revoke = rc.axis === 'org'
        ? vi.spyOn(tenantLifecycle, 'revokeOrganizationTenantAccess').mockRejectedValue(lostLockRace())
        : vi.spyOn(tenantLifecycle, 'revokePartnerTenantAccess').mockRejectedValue(lostLockRace());
      routeAuth = { userId: s.admin.id, email: s.admin.email };

      const res = await app().request(rc.path(s), {
        method: rc.method,
        headers: { 'content-type': 'application/json' },
        ...(rc.body ? { body: JSON.stringify(rc.body) } : {}),
      });

      expect(revoke).toHaveBeenCalled();
      expect(res.status).toBe(500);
      expect(await readTenant(s)).toEqual(UNCHANGED);
    }, 30_000);
  }

  it('the delete_tenant action leaves the partner undeleted when its caller catches the error', async () => {
    const s = await seed();
    const revoke = vi.spyOn(tenantLifecycle, 'revokePartnerTenantAccess').mockRejectedValue(lostLockRace());
    const [partner] = (await asSystem(() =>
      db.execute(sql`SELECT name FROM partners WHERE id = ${s.partnerId}::uuid`),
    )) as unknown as Array<{ name: string }>;
    const auth = {
      scope: 'partner',
      partnerId: s.partnerId,
      // Tenant deletion is a partner-wide action: the caller has access to every organization.
      partnerOrgAccess: 'all',
      orgId: null,
      accessibleOrgIds: [s.orgId],
      canAccessOrg: (id: string) => id === s.orgId,
      user: { id: s.admin.id, email: s.admin.email, name: 'Admin' },
    } as any;

    let caught: unknown = null;
    await withRequestDbAccessContext(
      buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: [s.orgId], partnerId: s.partnerId, userId: s.admin.id }),
      async () => {
        try {
          await runDeleteTenant({ tenant_id: s.partnerId, confirmation_phrase: `delete ${partner!.name} permanently` }, auth);
        } catch (err) {
          caught = err;
        }
      },
    );

    expect(revoke).toHaveBeenCalled();
    expect((caught as { code?: string } | null)?.code).toBe('40P01');
    expect(await readTenant(s)).toEqual(UNCHANGED);
  }, 30_000);

  it('the organization tool reports the failure and leaves the org active', async () => {
    const s = await seed();
    const revoke = vi.spyOn(tenantLifecycle, 'revokeOrganizationTenantAccessAroundStatusChange').mockRejectedValue(lostLockRace());
    const auth = {
      scope: 'system',
      partnerId: null,
      orgId: null,
      accessibleOrgIds: null,
      canAccessOrg: () => true,
      user: { id: s.admin.id, email: s.admin.email, name: 'Admin', isPlatformAdmin: true },
    } as any;

    // The tool turns a thrown error into an error result itself, so every
    // caller's transaction (a chat tool call's, or the MCP request's) ends
    // normally and commits what the handler wrote before the error.
    const result = await withRequestDbAccessContext(
      buildDbAccessContext({ scope: 'system', orgId: null, accessibleOrgIds: null, partnerId: null, userId: s.admin.id }),
      () => aiTools.get('manage_organizations')!.handler(
        { action: 'update_org', orgId: s.orgId, status: 'suspended' },
        auth,
      ),
    );

    expect(revoke).toHaveBeenCalled();
    expect(JSON.parse(result as string)).toMatchObject({ error: expect.any(String) });
    expect(await readTenant(s)).toEqual(UNCHANGED);
  }, 30_000);
});

/**
 * Entering offboarding through the routes: the status write runs first, then
 * the drain revocation inside that write's transaction, then the drain stamp
 * and the queued uninstalls. A revocation that fails, or a status write that
 * matches no row, must leave the status as it was, nothing revoked and
 * nothing queued.
 */
describe('entering offboarding through the routes', () => {
  async function readOffboarding(s: Awaited<ReturnType<typeof seed>>) {
    const [row] = (await asSystem(() =>
      db.execute(sql`
        SELECT o.status AS org_status, o.offboarding_started_at AS org_started,
               p.status AS partner_status, p.offboarding_started_at AS partner_started,
               (SELECT count(*)::int FROM device_commands c
                 WHERE c.device_id = ${s.deviceId}::uuid AND c.type = 'self_uninstall') AS uninstalls
          FROM organizations o JOIN partners p ON p.id = o.partner_id
         WHERE o.id = ${s.orgId}::uuid`),
    )) as unknown as Array<{ org_status: string; org_started: Date | null; partner_status: string; partner_started: Date | null; uninstalls: number }>;
    return row!;
  }

  const NOTHING_ENTERED = { org_status: 'active', org_started: null, partner_status: 'active', partner_started: null, uninstalls: 0 };

  for (const axis of ['org', 'partner'] as const) {
    const path = (s: Awaited<ReturnType<typeof seed>>) => axis === 'org'
      ? `/orgs/organizations/${s.orgId}`
      : `/orgs/partners/${s.partnerId}`;

    it(`PATCH ${axis === 'org' ? '/organizations' : '/partners'}/:id offboarding answers 500 and enters nothing when the revocation fails`, async () => {
      const s = await seed();
      const revoke = axis === 'org'
        ? vi.spyOn(tenantLifecycle, 'revokeOrganizationTenantAccess').mockRejectedValue(lostLockRace())
        : vi.spyOn(tenantLifecycle, 'revokePartnerTenantAccess').mockRejectedValue(lostLockRace());
      routeAuth = { userId: s.admin.id, email: s.admin.email };

      const res = await app().request(path(s), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'offboarding' }),
      });

      expect(revoke).toHaveBeenCalled();
      expect(res.status).toBe(500);
      expect(await readOffboarding(s)).toEqual(NOTHING_ENTERED);
    }, 30_000);

    it(`PATCH ${axis === 'org' ? '/organizations' : '/partners'}/:id offboarding queues nothing when its status write matches no row`, async () => {
      const s = await seed();
      // The tenant is deleted by a racing request just before the status write.
      const injected = raceBeforeStatusWrite(commitConcurrently(axis === 'org'
        ? sql`UPDATE organizations SET deleted_at = now() WHERE id = ${s.orgId}::uuid`
        : sql`UPDATE partners SET deleted_at = now() WHERE id = ${s.partnerId}::uuid`));
      const revoke = axis === 'org'
        ? vi.spyOn(tenantLifecycle, 'revokeOrganizationTenantAccess')
        : vi.spyOn(tenantLifecycle, 'revokePartnerTenantAccess');
      routeAuth = { userId: s.admin.id, email: s.admin.email };

      const res = await app().request(path(s), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'offboarding' }),
      });

      expect(injected.ran).toBe(true);
      expect(res.status).toBe(404);
      expect(revoke).not.toHaveBeenCalled();
      expect(await readOffboarding(s)).toEqual(NOTHING_ENTERED);
    }, 30_000);
  }
});

/**
 * Offboarding a suspended tenant. Its devices carry the tenant suspension, which
 * the drain must lift so the agents can collect their uninstall command, but
 * only once the tenant is offboarding: a lift that outlives a status write that
 * missed (or a drain queued after the tenant left offboarding) would leave the
 * agents live under whatever status the tenant has instead.
 */
describe('offboarding a suspended tenant', () => {
  const TENANT_SUSPENDED = 'tenant_suspended';
  const NO_REVOCATION = {
    apiKeysRevoked: 0,
    userSessionsRevoked: 0,
    oauthGrantsRevoked: 0,
    oauthRefreshTokensRevoked: 0,
    agentTokensSuspended: 0,
    enrollmentKeysInvalidated: 0,
  };

  async function seedSuspended(axis: 'org' | 'partner') {
    const s = await seed();
    await asSystem(async () => {
      if (axis === 'org') {
        await db.execute(sql`UPDATE organizations SET status = 'suspended' WHERE id = ${s.orgId}::uuid`);
      } else {
        await db.execute(sql`UPDATE partners SET status = 'suspended' WHERE id = ${s.partnerId}::uuid`);
      }
      await db.execute(sql`
        UPDATE devices SET agent_token_suspended_at = now(), agent_token_suspended_reason = ${TENANT_SUSPENDED}
         WHERE id = ${s.deviceId}::uuid`);
    });
    return s;
  }

  async function readDevice(deviceId: string) {
    const [row] = (await asSystem(() =>
      db.execute(sql`
        SELECT d.org_id, d.agent_token_suspended_reason AS reason,
               (SELECT count(*)::int FROM device_commands c
                 WHERE c.device_id = d.id AND c.type = 'self_uninstall') AS uninstalls
          FROM devices d WHERE d.id = ${deviceId}::uuid`),
    )) as unknown as Array<{ org_id: string; reason: string | null; uninstalls: number }>;
    return row!;
  }

  async function readStatuses(s: Awaited<ReturnType<typeof seed>>) {
    const [row] = (await asSystem(() =>
      db.execute(sql`
        SELECT o.status AS org_status, o.offboarding_started_at AS org_started,
               p.status AS partner_status, p.offboarding_started_at AS partner_started
          FROM organizations o JOIN partners p ON p.id = o.partner_id
         WHERE o.id = ${s.orgId}::uuid`),
    )) as unknown as Array<{ org_status: string; org_started: Date | null; partner_status: string; partner_started: Date | null }>;
    return row!;
  }

  function patch(path: string, body: unknown) {
    return app().request(path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('PATCH /organizations/:id offboarding leaves the devices suspended when a merge moves the org before its status write', async () => {
    const s = await seedSuspended('org');
    const survivor = await createOrganization({ partnerId: s.partnerId });
    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      // A merge of the org into an active survivor, committed just before the
      // route writes the status.
      const injected = raceBeforeStatusWrite(() => asSystem(() => executeOrgMerge({
        loserOrgId: s.orgId,
        survivorOrgId: survivor.id,
        partnerId: s.partnerId,
        performedBy: s.admin.id,
      })));
      const revoke = vi.spyOn(tenantLifecycle, 'revokeOrganizationTenantAccess');
      routeAuth = { userId: s.admin.id, email: s.admin.email };

      const res = await patch(`/orgs/organizations/${s.orgId}`, { status: 'offboarding' });

      expect(injected.ran).toBe(true);
      expect([404, 409]).toContain(res.status);
      expect(revoke).not.toHaveBeenCalled();
      expect(await readDevice(s.deviceId)).toEqual({ org_id: survivor.id, reason: TENANT_SUSPENDED, uninstalls: 0 });
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }
  }, 60_000);

  it('PATCH /partners/:id offboarding leaves the devices suspended when the partner is deleted before its status write', async () => {
    const s = await seedSuspended('partner');
    const injected = raceBeforeStatusWrite(commitConcurrently(
      sql`UPDATE partners SET deleted_at = now() WHERE id = ${s.partnerId}::uuid`));
    const revoke = vi.spyOn(tenantLifecycle, 'revokePartnerTenantAccess');
    routeAuth = { userId: s.admin.id, email: s.admin.email };

    const res = await patch(`/orgs/partners/${s.partnerId}`, { status: 'offboarding' });

    expect(injected.ran).toBe(true);
    expect(res.status).toBe(404);
    expect(revoke).not.toHaveBeenCalled();
    expect(await readDevice(s.deviceId)).toEqual({ org_id: s.orgId, reason: TENANT_SUSPENDED, uninstalls: 0 });
  }, 30_000);

  for (const axis of ['org', 'partner'] as const) {
    it(`PATCH ${axis === 'org' ? '/organizations' : '/partners'}/:id offboarding lets the suspended agents collect their uninstall`, async () => {
      const s = await seedSuspended(axis);
      routeAuth = { userId: s.admin.id, email: s.admin.email };

      const res = await patch(
        axis === 'org' ? `/orgs/organizations/${s.orgId}` : `/orgs/partners/${s.partnerId}`,
        { status: 'offboarding' },
      );

      expect(res.status).toBe(200);
      expect(await readDevice(s.deviceId)).toEqual({ org_id: s.orgId, reason: null, uninstalls: 1 });
      // The claim the agent makes while its tenant drains hands the uninstall over.
      const claimed = await asSystem(async () => claimPendingCommandsForDevice(
        { deviceId: s.deviceId, agentId: await deviceAgentId(s.deviceId), installIncarnation: 1 },
        10,
        'agent',
        ['self_uninstall'],
      ));
      expect(claimed.map((row) => row.type)).toEqual(['self_uninstall']);
    }, 30_000);

    it(`the ${axis} drain queue step lifts and queues nothing once a reactivation has written the status`, async () => {
      const s = await seedSuspended(axis);
      // The offboarding status written and committed on its own (the
      // suspended-organization override does this), then a reactivation's
      // status write committed before the queue step runs.
      await asSystem(async () => {
        const table = axis === 'org' ? sql`organizations` : sql`partners`;
        const id = axis === 'org' ? s.orgId : s.partnerId;
        await db.execute(sql`UPDATE ${table} SET status = 'offboarding' WHERE id = ${id}::uuid`);
        await db.execute(sql`UPDATE ${table} SET status = 'active' WHERE id = ${id}::uuid`);
      });

      if (axis === 'org') await queueOrganizationOffboardingDrain(s.orgId, s.admin.id, NO_REVOCATION);
      else await queuePartnerOffboardingDrain(s.partnerId, s.admin.id, NO_REVOCATION);

      expect(await readDevice(s.deviceId)).toEqual({ org_id: s.orgId, reason: TENANT_SUSPENDED, uninstalls: 0 });
      const statuses = await readStatuses(s);
      expect(axis === 'org' ? statuses.org_started : statuses.partner_started).toBeNull();
    }, 30_000);
  }
});
