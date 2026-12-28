/**
 * An org suspension or churn cuts the org's credentials and writes its status
 * in one transaction, with the org row locked first, against real Postgres.
 *
 *  - A status write that fails after the cutoff rolls the cutoff back: the
 *    org never reads `active` with its agents locked out.
 *  - The cutoff waits for a concurrent status writer's row lock before it
 *    touches any credential, so a reactivation (which locks the row for its
 *    status write, then restores agent tokens) cannot run between the cutoff
 *    and the suspension's status write and leave a suspended org with live
 *    agent tokens.
 *  - The status write keeps the caller's tenant scope though it runs in a
 *    system transaction: a partner caller whose scope does not cover the org
 *    changes nothing and revokes nothing.
 *
 * Both doors are driven: PATCH /orgs/organizations/:id and the
 * manage_organizations tool's update_org. The tool runs the status write
 * inside the revocation's transaction; the route writes the status first and
 * cuts beside it inside that write's transaction, holding the org row. Both
 * shapes must give the outcomes above.
 */
import './setup';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';

// `partner` set: a partner-scoped caller whose accessible orgs are
// `accessibleOrgIds` (its app-layer canAccessOrg answers yes for every org, so
// only the database-level scope stands between it and the write).
let routeAuth: {
  userId: string;
  email: string;
  partner?: { partnerId: string; accessibleOrgIds: string[] };
} | null = null;
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const dbModule = await import('../../db');
  return {
    ...actual,
    authMiddleware: async (c: any, next: any) => {
      if (!routeAuth) return c.json({ error: 'Unauthorized' }, 401);
      const partner = routeAuth.partner;
      c.set('auth', partner
        ? {
          scope: 'partner',
          partnerId: partner.partnerId,
          partnerOrgAccess: 'all',
          orgId: null,
          accessibleOrgIds: partner.accessibleOrgIds,
          canAccessOrg: () => true,
          user: { id: routeAuth.userId, email: routeAuth.email, name: 'Tech', isPlatformAdmin: true },
          token: { mfa: true },
        }
        : {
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
        actual.buildDbAccessContext(partner
          ? {
            scope: 'partner',
            orgId: null,
            accessibleOrgIds: partner.accessibleOrgIds,
            partnerId: partner.partnerId,
            userId: routeAuth.userId,
          }
          : {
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

import { db, runOutsideDbContext, withRequestDbAccessContext, withSystemDbAccessContext } from '../../db';
import { buildDbAccessContext } from '../../middleware/auth';
import { orgRoutes } from '../../routes/orgs';
import * as tenantOffboarding from '../../services/tenantOffboarding';
import { aiTools } from '../../services/aiTools';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

function lostLockRace(): Error {
  return Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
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
  const admin = await createUser({ partnerId: partner.id, email: `status-tx-admin-${org.id}@example.com` });
  await asSystem(() => db.execute(sql`UPDATE users SET is_platform_admin = true WHERE id = ${admin.id}::uuid`));
  return { orgId: org.id, deviceId: device.id, admin };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function readState(s: Seeded) {
  const [row] = (await asSystem(() =>
    db.execute(sql`
      SELECT o.status AS org_status,
             (d.agent_token_suspended_at IS NOT NULL) AS agent_token_suspended
        FROM organizations o JOIN devices d ON d.org_id = o.id
       WHERE o.id = ${s.orgId}::uuid AND d.id = ${s.deviceId}::uuid`),
  )) as unknown as Array<{ org_status: string; agent_token_suspended: boolean }>;
  return row!;
}

type PartnerCaller = { partnerId: string; accessibleOrgIds: string[] };

function toolAuth(s: Seeded, partner?: PartnerCaller) {
  if (partner) {
    return {
      scope: 'partner',
      partnerId: partner.partnerId,
      partnerOrgAccess: 'all',
      orgId: null,
      accessibleOrgIds: partner.accessibleOrgIds,
      canAccessOrg: () => true,
      user: { id: s.admin.id, email: s.admin.email, name: 'Tech', isPlatformAdmin: true },
    } as any;
  }
  return {
    scope: 'system',
    partnerId: null,
    orgId: null,
    accessibleOrgIds: null,
    canAccessOrg: () => true,
    user: { id: s.admin.id, email: s.admin.email, name: 'Admin', isPlatformAdmin: true },
  } as any;
}

/**
 * Drive one door to `status`; resolves to whether it reported success. With
 * `partner`, the caller is partner-scoped to that partner and those orgs.
 */
async function changeStatus(door: 'route' | 'tool', s: Seeded, status: string, partner?: PartnerCaller): Promise<boolean> {
  if (door === 'route') {
    routeAuth = { userId: s.admin.id, email: s.admin.email, ...(partner ? { partner } : {}) };
    const res = await app().request(`/orgs/organizations/${s.orgId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    return res.status === 200;
  }
  const context = partner
    ? buildDbAccessContext({ scope: 'partner', orgId: null, accessibleOrgIds: partner.accessibleOrgIds, partnerId: partner.partnerId, userId: s.admin.id })
    : buildDbAccessContext({ scope: 'system', orgId: null, accessibleOrgIds: null, partnerId: null, userId: s.admin.id });
  const result = await withRequestDbAccessContext(
    context,
    () => aiTools.get('manage_organizations')!.handler(
      { action: 'update_org', orgId: s.orgId, status },
      toolAuth(s, partner),
    ),
  );
  return !('error' in JSON.parse(result as string));
}

afterEach(() => {
  routeAuth = null;
  vi.restoreAllMocks();
});

describe('an org suspension cuts credentials and writes the status in one transaction', () => {
  for (const door of ['route', 'tool'] as const) {
    it(`${door}: a status write that fails after the cutoff leaves the agents and the status as they were`, async () => {
      const s = await seed();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      // The drain abort's bounded lock wait gives up, as it does when another
      // writer holds the org row past it.
      const abort = vi.spyOn(tenantOffboarding, 'abortOrganizationOffboardingAroundStatusChange')
        .mockRejectedValue(lostLockRace());

      const ok = await changeStatus(door, s, 'suspended');

      expect(abort).toHaveBeenCalled();
      expect(ok).toBe(false);
      expect(await readState(s)).toEqual({ org_status: 'active', agent_token_suspended: false });
    }, 60_000);

    it(`${door}: a partner caller whose scope does not cover the org changes nothing`, async () => {
      const s = await seed();
      // Another partner's caller, scoped to its own org only.
      const otherPartner = await createPartner();
      const otherOrg = await createOrganization({ partnerId: otherPartner.id });

      const ok = await changeStatus(door, s, 'suspended', {
        partnerId: otherPartner.id,
        accessibleOrgIds: [otherOrg.id],
      });

      expect(ok).toBe(false);
      expect(await readState(s)).toEqual({ org_status: 'active', agent_token_suspended: false });
    }, 60_000);

    it(`${door}: the cutoff waits for a concurrent status writer's row lock before it touches any credential`, async () => {
      const s = await seed();
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let lockTaken!: () => void;
      const taken = new Promise<void>((resolve) => { lockTaken = resolve; });
      // Another status writer (a reactivation, say) holds the org row the way
      // its status write does, on its own connection.
      const holder = asSystem(async () => {
        await db.execute(sql`SELECT id FROM organizations WHERE id = ${s.orgId}::uuid FOR NO KEY UPDATE`);
        lockTaken();
        await released;
      });
      await taken;

      const pending = changeStatus(door, s, 'suspended');
      // Well inside the cutoff's 5 s lock wait.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const whileHeld = await readState(s);
      release();
      await holder;
      const ok = await pending;

      expect(whileHeld).toEqual({ org_status: 'active', agent_token_suspended: false });
      expect(ok).toBe(true);
      expect(await readState(s)).toEqual({ org_status: 'suspended', agent_token_suspended: true });
    }, 60_000);
  }
});
