/**
 * #14876 — the claim-time requester check of `script`, `reboot`,
 * `software_install` and the other types with their own re-check
 * (`revalidateRequesterPermission`) judges an inherited permission and a Quick
 * Support device the way a request does.
 *
 * Real Postgres, as `breeze_app`, in the context the heartbeat builds
 * (organization scope, no partner axis). Three parts:
 *  - both cases through the real claim, for three command types;
 *  - a comparison: one set of fixtures, judged by the decision
 *    `breeze_command_requester_authority` alone gives and by the live check.
 *    They may differ only in those two cases, and there the live check allows;
 *  - the statements one claim costs, counted with the postgres.js `debug` hook
 *    as in commandAuthorizationSubject.integration.test.ts.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = (typeof args[0] === 'string' ? args[1] : args[0]) as
      | { connection?: { application_name?: string } }
      | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    const instrumented = {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    };
    return typeof args[0] === 'string' ? original(args[0], instrumented) : original(instrumented);
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { deviceCommands, devices, organizationUsers, partnerUsers, permissions, rolePermissions, roles, users } from '../../db/schema';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { canAccessOrg, canAccessSite, hasPermission, PERMISSIONS, type Permission } from '../../services/permissions';
import { revalidateRequesterPermission, toRequesterPermissions } from '../../services/scriptCommandRevalidation';
import { findDevicesOutsideRequesterScriptAuthority } from '../../services/scriptRequesterAuthority';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole, createSite, createUser,
  deviceAgentId, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const AGENT_CAPS = { peripheralPolicyProtocolVersion: 2, rollbackProtocolVersion: 1, pamLifetimeProtocolVersion: 2 } as const;
const READ = PERMISSIONS.DEVICES_READ;
const GRANTS: Permission[] = [READ, PERMISSIONS.SCRIPTS_EXECUTE, PERMISSIONS.DEVICES_EXECUTE];
const TYPES: ReadonlyArray<{ type: string; permission: Permission; payload: () => Record<string, unknown> }> = [
  {
    type: 'script',
    permission: PERMISSIONS.SCRIPTS_EXECUTE,
    payload: () => ({ scriptId: randomUUID(), executionId: randomUUID(), language: 'bash', content: 'echo hi' }),
  },
  { type: 'reboot', permission: PERMISSIONS.DEVICES_EXECUTE, payload: () => ({}) },
  { type: 'software_install', permission: PERMISSIONS.DEVICES_EXECUTE, payload: () => ({ name: 'Example App' }) },
];

type Tenant = { partnerId: string; orgId: string; siteId: string; deviceId: string };

describe('requester authority of the types with their own claim-time check (#14876)', () => {
  let t: Tenant;

  async function tenant(partnerId: string, type: 'customer' | 'quick_support' = 'customer'): Promise<Tenant> {
    const org = await createOrganization({ partnerId, type });
    const site = await createSite({ orgId: org.id });
    const [device] = await getTestDb().insert(devices).values({
      orgId: org.id,
      siteId: site!.id,
      agentId: `req-authority-${randomUUID()}`,
      hostname: `host-${randomUUID().slice(0, 8)}`,
      osType: 'linux',
      osVersion: 'test',
      architecture: 'x64',
      agentVersion: '0.0.0-test',
      status: 'online',
    }).returning();
    return { partnerId, orgId: org.id, siteId: site!.id, deviceId: device!.id };
  }

  beforeEach(async () => {
    t = await tenant((await createPartner()).id);
  });

  const agentContext = (at: Tenant): DbAccessContext => ({
    scope: 'organization', orgId: at.orgId, accessibleOrgIds: [at.orgId], accessiblePartnerIds: [], currentPartnerId: at.partnerId,
  });

  async function newUser(over: { partnerId?: string; orgId?: string | null; status?: 'active' | 'disabled' } = {}) {
    return (await createUser({ partnerId: t.partnerId, orgId: null, email: `u-${randomUUID()}@example.com`, ...over })).id;
  }
  type RoleScope = { scope: 'partner'; partnerId: string } | { scope: 'organization'; orgId: string; partnerId: string };
  const partnerScope = (partnerId = t.partnerId): RoleScope => ({ scope: 'partner', partnerId });
  const orgScope = (): RoleScope => ({ scope: 'organization', orgId: t.orgId, partnerId: t.partnerId });
  async function role(scope: RoleScope, grants: Permission[], parentRoleId?: string) {
    const created = (await createRole({ ...scope, name: `r-${randomUUID()}` }))!;
    await grantRolePermissions(created.id, grants);
    if (parentRoleId) await getTestDb().update(roles).set({ parentRoleId }).where(eq(roles.id, created.id));
    return created.id;
  }
  /** A role with only devices:read of its own that inherits GRANTS through `levels` parents. */
  async function inheriting(scope: RoleScope, levels: number) {
    const top = await role(scope, GRANTS);
    let id = top;
    for (let i = 0; i < levels; i++) id = await role(scope, [READ], id);
    return { id, top };
  }
  async function technician(
    roleId: string,
    access: { orgAccess?: 'all' | 'selected' | 'none'; orgIds?: string[] } = {},
    userId?: string,
  ) {
    const id = userId ?? await newUser();
    await assignUserToPartner(id, t.partnerId, roleId, access.orgAccess ?? 'all');
    if (access.orgIds) await getTestDb().update(partnerUsers).set({ orgIds: access.orgIds }).where(eq(partnerUsers.userId, id));
    return id;
  }
  async function orgMember(roleId: string, siteIds?: string[], userId?: string) {
    const id = userId ?? await newUser({ orgId: t.orgId });
    await assignUserToOrganization(id, t.orgId, roleId);
    if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, id));
    return id;
  }
  async function platformAdmin(userId?: string) {
    const id = userId ?? await newUser();
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, id));
    return id;
  }
  async function removeGrants(roleId: string, grants: Permission[]) {
    for (const grant of grants) {
      const [row] = await getTestDb().select({ id: permissions.id }).from(permissions)
        .where(and(eq(permissions.resource, grant.resource), eq(permissions.action, grant.action))).limit(1);
      const gone = await getTestDb().delete(rolePermissions)
        .where(and(eq(rolePermissions.roleId, roleId), eq(rolePermissions.permissionId, row!.id)))
        .returning({ roleId: rolePermissions.roleId });
      expect(gone).toHaveLength(1);
    }
  }

  async function queue(createdBy: string, spec = TYPES[0]!) {
    const [row] = await getTestDb().insert(deviceCommands).values({
      deviceId: t.deviceId,
      type: spec.type,
      payload: spec.payload(),
      status: 'pending',
      targetRole: 'agent',
      createdBy,
      submittedOrgId: t.orgId,
      deliverBy: new Date(Date.now() + 60 * 60 * 1000),
    }).returning();
    return row!.id;
  }
  async function claim() {
    const agentId = await deviceAgentId(t.deviceId);
    const claimed = await withDbAccessContext(agentContext(t), () => claimPendingCommandsForDevice(
      { deviceId: t.deviceId, agentId, installIncarnation: 1 }, 10, 'agent', undefined, { ...AGENT_CAPS },
    ));
    return claimed.map((c) => c.id).sort();
  }
  async function stored(id: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)).limit(1);
    return { status: row!.status, reason: (row!.result as { reason?: string } | null)?.reason };
  }

  describe.each(TYPES)('$type through the real claim', (spec) => {
    it('a permission the role inherits: delivered; once the parent role loses it: cancelled', async () => {
      const { id: roleId, top } = await inheriting(partnerScope(), 1);
      const userId = await technician(roleId);
      const kept = await queue(userId, spec);
      expect(await claim()).toEqual([kept]);
      expect(await stored(kept)).toMatchObject({ status: 'sent' });

      await getTestDb().update(deviceCommands).set({ status: 'completed' }).where(eq(deviceCommands.id, kept));
      await removeGrants(top, [spec.permission]);
      const lost = await queue(userId, spec);
      expect(await claim()).toEqual([]);
      expect(await stored(lost)).toEqual({ status: 'cancelled', reason: 'scope_changed' });
    });

    it('a technician limited to selected organizations, on a Quick Support device: delivered', async () => {
      const customer = t;
      t = await tenant(customer.partnerId, 'quick_support');
      const userId = await technician(await role(partnerScope(), GRANTS), { orgAccess: 'selected', orgIds: [customer.orgId] });
      const kept = await queue(userId, spec);
      expect(await claim()).toEqual([kept]);
      expect(await stored(kept)).toMatchObject({ status: 'sent' });
    });
  });

  describe('compared with the decision of breeze_command_requester_authority alone', () => {
    /** That decision, spelled out here so that it cannot move with the service. */
    async function resolverAloneAllows(userId: string, permission: Permission) {
      const raw = await withDbAccessContext(agentContext(t), async () => ((await db.execute(
        sql`SELECT public.breeze_command_requester_authority(${userId}::uuid, ${t.orgId}::uuid) AS authority`,
      )) as unknown as Array<{ authority: unknown }>)[0]?.authority);
      const perms = toRequesterPermissions(raw, t.orgId);
      return !!perms
        && hasPermission(perms, permission.resource, permission.action)
        && canAccessOrg(perms, t.orgId)
        && canAccessSite(perms, t.siteId);
    }
    async function liveCheckAllows(userId: string, type: string, permission: Permission) {
      const refusal = await withDbAccessContext(agentContext(t), () => db.transaction((tx) => revalidateRequesterPermission(
        tx, { id: randomUUID(), type, deviceId: t.deviceId, payload: {}, createdBy: userId }, permission,
      )));
      expect([null, 'scope_changed']).toContain(refusal);
      return refusal === null;
    }

    type Fixture = {
      name: string;
      requester: () => Promise<string>;
      before: boolean;
      now: boolean;
    };
    const quickSupport = async () => {
      const customer = t;
      t = await tenant(customer.partnerId, 'quick_support');
      return customer;
    };
    const FIXTURES: Fixture[] = [
      // The two cases: refused before, allowed now.
      { name: 'permission inherited one level', requester: async () => technician((await inheriting(partnerScope(), 1)).id), before: false, now: true },
      { name: 'permission inherited two levels', requester: async () => technician((await inheriting(partnerScope(), 2)).id), before: false, now: true },
      { name: 'permission inherited by an organization role', requester: async () => orgMember((await inheriting(orgScope(), 1)).id), before: false, now: true },
      {
        name: 'permission inherited, selected organizations including this one',
        requester: async () => technician((await inheriting(partnerScope(), 1)).id, { orgAccess: 'selected', orgIds: [t.orgId] }),
        before: false, now: true,
      },
      {
        name: 'permission inherited, site-limited person inside the site',
        requester: async () => orgMember((await inheriting(orgScope(), 1)).id, [t.siteId]),
        before: false, now: true,
      },
      {
        name: 'Quick Support device, selected organizations',
        requester: async () => {
          const customer = await quickSupport();
          return technician(await role(partnerScope(), GRANTS), { orgAccess: 'selected', orgIds: [customer.orgId] });
        },
        before: false, now: true,
      },
      {
        name: 'Quick Support device, selected organizations, permission inherited',
        requester: async () => {
          const customer = await quickSupport();
          return technician((await inheriting(partnerScope(), 1)).id, { orgAccess: 'selected', orgIds: [customer.orgId] });
        },
        before: false, now: true,
      },
      // Everything else: the same answer.
      { name: 'direct permission, partner role, all organizations', requester: async () => technician(await role(partnerScope(), GRANTS)), before: true, now: true },
      { name: 'partner role without the permission', requester: async () => technician(await role(partnerScope(), [READ])), before: false, now: false },
      {
        name: 'permission removed from the parent role',
        requester: async () => {
          const { id, top } = await inheriting(partnerScope(), 1);
          const userId = await technician(id);
          await removeGrants(top, [PERMISSIONS.SCRIPTS_EXECUTE, PERMISSIONS.DEVICES_EXECUTE]);
          return userId;
        },
        before: false, now: false,
      },
      {
        name: 'parent role of another partner',
        requester: async () => {
          const foreign = await role(partnerScope((await createPartner()).id), GRANTS);
          return technician(await role(partnerScope(), [READ], foreign));
        },
        before: false, now: false,
      },
      { name: 'organization role', requester: async () => orgMember(await role(orgScope(), GRANTS)), before: true, now: true },
      { name: 'organization role without the permission', requester: async () => orgMember(await role(orgScope(), [READ])), before: false, now: false },
      {
        name: 'partner role, selected organizations including this one',
        requester: async () => technician(await role(partnerScope(), GRANTS), { orgAccess: 'selected', orgIds: [t.orgId] }),
        before: true, now: true,
      },
      {
        name: 'partner role, selected organizations excluding this one',
        requester: async () => technician(await role(partnerScope(), GRANTS), {
          orgAccess: 'selected', orgIds: [(await createOrganization({ partnerId: t.partnerId })).id],
        }),
        before: false, now: false,
      },
      {
        name: 'permission inherited, selected organizations excluding this one',
        requester: async () => technician((await inheriting(partnerScope(), 1)).id, {
          orgAccess: 'selected', orgIds: [(await createOrganization({ partnerId: t.partnerId })).id],
        }),
        before: false, now: false,
      },
      { name: 'partner role, no organization access', requester: async () => technician(await role(partnerScope(), GRANTS), { orgAccess: 'none' }), before: false, now: false },
      {
        name: 'Quick Support device, all organizations',
        requester: async () => { await quickSupport(); return technician(await role(partnerScope(), GRANTS)); },
        before: true, now: true,
      },
      {
        name: 'Quick Support device, no organization access',
        requester: async () => { await quickSupport(); return technician(await role(partnerScope(), GRANTS), { orgAccess: 'none' }); },
        before: false, now: false,
      },
      {
        name: 'Quick Support device, selected organizations, without the permission',
        requester: async () => {
          const customer = await quickSupport();
          return technician(await role(partnerScope(), [READ]), { orgAccess: 'selected', orgIds: [customer.orgId] });
        },
        before: false, now: false,
      },
      { name: 'site-limited person inside the site', requester: async () => orgMember(await role(orgScope(), GRANTS), [t.siteId]), before: true, now: true },
      {
        name: 'site-limited person outside the site',
        requester: async () => orgMember(await role(orgScope(), GRANTS), [(await createSite({ orgId: t.orgId }))!.id]),
        before: false, now: false,
      },
      {
        name: 'permission inherited, site-limited person outside the site',
        requester: async () => orgMember((await inheriting(orgScope(), 1)).id, [(await createSite({ orgId: t.orgId }))!.id]),
        before: false, now: false,
      },
      {
        name: 'two roles, only the organization one grants it',
        requester: async () => technician(await role(partnerScope(), [READ]), {}, await orgMember(await role(orgScope(), GRANTS))),
        before: true, now: true,
      },
      {
        name: 'two roles, only the partner one grants it',
        requester: async () => technician(await role(partnerScope(), GRANTS), {}, await orgMember(await role(orgScope(), [READ]))),
        before: false, now: false,
      },
      {
        name: 'two roles, the organization one limited to another site',
        requester: async () => technician(await role(partnerScope(), GRANTS), {}, await orgMember(
          await role(orgScope(), GRANTS), [(await createSite({ orgId: t.orgId }))!.id],
        )),
        before: false, now: false,
      },
      { name: 'platform admin without a membership', requester: async () => platformAdmin(), before: false, now: false },
      {
        name: 'platform admin with a role in this partner',
        requester: async () => platformAdmin(await technician(await role(partnerScope(), GRANTS))),
        before: true, now: true,
      },
      {
        name: 'platform admin with a role in this partner that does not grant it',
        requester: async () => platformAdmin(await technician(await role(partnerScope(), [READ]))),
        before: false, now: false,
      },
      {
        name: 'platform admin whose role is in their own, other partner',
        requester: async () => {
          const home = (await createPartner()).id;
          const userId = await platformAdmin(await newUser({ partnerId: home }));
          await assignUserToPartner(userId, home, await role(partnerScope(home), GRANTS), 'all');
          return userId;
        },
        before: true, now: true,
      },
      {
        name: 'platform admin of another partner with a role in both',
        requester: async () => {
          const home = (await createPartner()).id;
          const userId = await platformAdmin(await newUser({ partnerId: home }));
          await assignUserToPartner(userId, home, await role(partnerScope(home), [READ]), 'all');
          return technician(await role(partnerScope(), GRANTS), {}, userId);
        },
        before: false, now: false,
      },
      {
        name: 'platform admin of another partner with one built-in role in both, this organization selected only here',
        requester: async () => {
          const home = (await createPartner()).id;
          const [builtIn] = await getTestDb().insert(roles).values({ name: `builtin-${randomUUID()}`, scope: 'partner', isSystem: true }).returning();
          await grantRolePermissions(builtIn!.id, GRANTS);
          const userId = await platformAdmin(await newUser({ partnerId: home }));
          for (const [partnerId, orgIds] of [[home, []], [t.partnerId, [t.orgId]]] as const) {
            await getTestDb().insert(partnerUsers).values({ userId, partnerId, roleId: builtIn!.id, orgAccess: 'selected', orgIds: [...orgIds] });
          }
          return userId;
        },
        before: false, now: false,
      },
      {
        name: 'user of another partner',
        requester: async () => {
          const home = (await createPartner()).id;
          const userId = await newUser({ partnerId: home });
          await assignUserToPartner(userId, home, await role(partnerScope(home), GRANTS), 'all');
          return userId;
        },
        before: false, now: false,
      },
      {
        // The requester-active gate refuses this row before the check runs; see the claim below.
        name: 'disabled user',
        requester: async () => technician(await role(partnerScope(), GRANTS), {}, await newUser({ status: 'disabled' })),
        before: true, now: true,
      },
    ];

    it.each(FIXTURES)('$name: before $before, now $now', async ({ requester, before, now }) => {
      const userId = await requester();
      for (const spec of TYPES) {
        expect(await resolverAloneAllows(userId, spec.permission), `${spec.type}, before`).toBe(before);
        expect(await liveCheckAllows(userId, spec.type, spec.permission), `${spec.type}, now`).toBe(now);
      }
      // Admission applies the delivery rule (#13624), so it gives the same answer.
      const outside = await findDevicesOutsideRequesterScriptAuthority(userId, [{ id: t.deviceId, orgId: t.orgId, siteId: t.siteId }]);
      expect(outside.has(t.deviceId)).toBe(!now);
    });

    it('a disabled user is refused at the claim, whatever they inherit', async () => {
      const userId = await technician((await inheriting(partnerScope(), 1)).id, {}, await newUser({ status: 'disabled' }));
      const id = await queue(userId);
      expect(await claim()).toEqual([]);
      expect(await stored(id)).toEqual({ status: 'cancelled', reason: 'requester_inactive' });
    });
  });

  it('a read failure holds every row of that requester; the rest is delivered and the next claim answers them', async () => {
    const userId = await technician((await inheriting(partnerScope(), 1)).id);
    const waiting = [await queue(userId), await queue(userId, TYPES[2])].sort();
    const other = await queue(userId, { type: 'refresh_inventory', permission: READ, payload: () => ({}) });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A real SQL error inside the claim transaction: the role may not call the resolver.
    await getTestDb().execute(sql`REVOKE EXECUTE ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) FROM breeze_app`);
    try {
      expect(await claim()).toEqual([other]);
    } finally {
      await getTestDb().execute(sql`GRANT EXECUTE ON FUNCTION public.breeze_command_requester_memberships(uuid[], uuid) TO breeze_app`);
      errors.mockRestore();
    }
    for (const id of waiting) expect(await stored(id)).toMatchObject({ status: 'pending' });
    expect(await claim()).toEqual(waiting);
  });

  describe('cost of a claim', () => {
    async function measuredClaim() {
      recorder.statements = [];
      recorder.recording = true;
      try {
        const claimed = await claim();
        return { claimed, statements: [...recorder.statements] };
      } finally {
        recorder.recording = false;
      }
    }
    const reads = (s: string[]) => s.filter((q) => q.includes('breeze_command_requester_memberships')).length;
    /** Work after an earlier claim can open a context of its own while this one is recorded. */
    const STRAY = 3;
    const finish = () => getTestDb().update(deviceCommands).set({ status: 'completed' }).where(eq(deviceCommands.deviceId, t.deviceId));

    it('one read per requester, however many rows and types share them', async () => {
      const first = await technician((await inheriting(partnerScope(), 1)).id);
      const second = await technician(await role(partnerScope(), GRANTS));
      const install = TYPES.find((s) => s.type === 'software_install')!;

      await queue(first);
      const one = await measuredClaim();
      expect(one.claimed).toHaveLength(1);
      expect(reads(one.statements)).toBe(1);
      // Both resolvers are asked in that one statement.
      expect(one.statements.filter((q) => q.includes('breeze_command_requester_authority'))).toHaveLength(1);
      // A claim of one row costs 16, as with a single resolver in the statement.
      expect(one.statements.length).toBeLessThanOrEqual(16 + STRAY);
      await finish();

      for (let i = 0; i < 6; i++) await queue(first, i % 2 ? TYPES[0] : install);
      const six = await measuredClaim();
      expect(six.claimed).toHaveLength(6);
      expect(reads(six.statements)).toBe(1);
      expect(six.statements.filter((q) => q.includes('breeze_command_requester_authority'))).toHaveLength(1);
      // 25; 40 with one read per row.
      expect(six.statements.length).toBeLessThanOrEqual(25 + STRAY);
      await finish();

      for (let i = 0; i < 6; i++) await queue(i % 2 ? first : second);
      const mixed = await measuredClaim();
      expect(mixed.claimed).toHaveLength(6);
      expect(reads(mixed.statements)).toBe(2);
      // 30; 42 with one read per row.
      expect(mixed.statements.length).toBeLessThanOrEqual(30 + STRAY);
    });
  });
});
