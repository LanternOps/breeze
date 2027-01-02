import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbAccessContext, withDbTransaction } from '../../db';
import {
  organizationUsers,
  organizations,
  partnerUsers,
  partners,
  permissions,
  rolePermissions,
  roles,
  users,
} from '../../db/schema';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type EpochMap = Map<string, number>;

interface Fixture {
  partnerId: string;
  orgId: string;
  userIds: string[];
  orgRoleId: string;
  otherOrgRoleId: string;
  partnerRoleId: string;
  otherPartnerRoleId: string;
  permissionIds: string[];
}

async function seedFixture(): Promise<Fixture> {
  const tdb = getTestDb();
  const suffix = randomUUID();
  const [partner] = await tdb
    .insert(partners)
    .values({
      name: `Permission epoch ${suffix}`,
      slug: `permission-epoch-${suffix}`,
      type: 'msp',
      plan: 'pro',
      status: 'active',
    })
    .returning({ id: partners.id });
  const [org] = await tdb
    .insert(organizations)
    .values({
      currencyCode: 'USD',
      partnerId: partner!.id,
      name: `Permission epoch org ${suffix}`,
      slug: `permission-epoch-org-${suffix}`,
      status: 'active',
    })
    .returning({ id: organizations.id });
  const createdUsers = await tdb
    .insert(users)
    .values(
      Array.from({ length: 5 }, (_, index) => ({
        partnerId: partner!.id,
        orgId: org!.id,
        email: `permission-epoch-${index}-${suffix}@example.test`,
        name: `Permission epoch ${index}`,
        status: 'active' as const,
      })),
    )
    .returning({ id: users.id });
  const createdRoles = await tdb
    .insert(roles)
    .values([
      { orgId: org!.id, scope: 'organization', name: `Org shared ${suffix}` },
      { orgId: org!.id, scope: 'organization', name: `Org other ${suffix}` },
      { partnerId: partner!.id, scope: 'partner', name: `Partner shared ${suffix}` },
      { partnerId: partner!.id, scope: 'partner', name: `Partner other ${suffix}` },
    ])
    .returning({ id: roles.id });
  const createdPermissions = await tdb
    .insert(permissions)
    .values([
      { resource: `epoch-a-${suffix}`, action: 'read' },
      { resource: `epoch-b-${suffix}`, action: 'read' },
    ])
    .returning({ id: permissions.id });

  return {
    partnerId: partner!.id,
    orgId: org!.id,
    userIds: createdUsers.map((user) => user.id),
    orgRoleId: createdRoles[0]!.id,
    otherOrgRoleId: createdRoles[1]!.id,
    partnerRoleId: createdRoles[2]!.id,
    otherPartnerRoleId: createdRoles[3]!.id,
    permissionIds: createdPermissions.map((permission) => permission.id),
  };
}

async function epochs(userIds: string[]): Promise<EpochMap> {
  const rows = await getTestDb()
    .select({ id: users.id, permissionsEpoch: users.permissionsEpoch })
    .from(users)
    .where(inArray(users.id, userIds));
  return new Map(rows.map((row) => [row.id, row.permissionsEpoch]));
}

async function expectEpochDelta(
  userIds: string[],
  before: EpochMap,
  expected: Record<string, number>,
): Promise<void> {
  const after = await epochs(userIds);
  for (const userId of userIds) {
    expect(after.get(userId), `permissions_epoch delta for ${userId}`).toBe(
      (before.get(userId) ?? 0) + (expected[userId] ?? 0),
    );
  }
}

describe('permission epoch database triggers', () => {
  runDb('covers organization membership insert, user/role/site updates, and delete', async () => {
    const tdb = getTestDb();
    const fixture = await seedFixture();
    const [firstUser, secondUser] = fixture.userIds;

    let before = await epochs(fixture.userIds);
    const [membership] = await tdb
      .insert(organizationUsers)
      .values({
        orgId: fixture.orgId,
        userId: firstUser!,
        roleId: fixture.orgRoleId,
        siteIds: null,
      })
      .returning({ id: organizationUsers.id });
    await expectEpochDelta(fixture.userIds, before, { [firstUser!]: 1 });

    before = await epochs(fixture.userIds);
    await tdb
      .update(organizationUsers)
      .set({ roleId: fixture.otherOrgRoleId })
      .where(eq(organizationUsers.id, membership!.id));
    await expectEpochDelta(fixture.userIds, before, { [firstUser!]: 1 });

    before = await epochs(fixture.userIds);
    await tdb
      .update(organizationUsers)
      .set({ siteIds: [] })
      .where(eq(organizationUsers.id, membership!.id));
    await expectEpochDelta(fixture.userIds, before, { [firstUser!]: 1 });

    before = await epochs(fixture.userIds);
    await tdb
      .update(organizationUsers)
      .set({ userId: secondUser! })
      .where(eq(organizationUsers.id, membership!.id));
    await expectEpochDelta(fixture.userIds, before, {
      [firstUser!]: 1,
      [secondUser!]: 1,
    });

    before = await epochs(fixture.userIds);
    await tdb.delete(organizationUsers).where(eq(organizationUsers.id, membership!.id));
    await expectEpochDelta(fixture.userIds, before, { [secondUser!]: 1 });
  });

  runDb('covers partner membership insert, user/role/access/org-list updates, and delete', async () => {
    const tdb = getTestDb();
    const fixture = await seedFixture();
    const [firstUser, secondUser] = fixture.userIds;

    let before = await epochs(fixture.userIds);
    const [membership] = await tdb
      .insert(partnerUsers)
      .values({
        partnerId: fixture.partnerId,
        userId: firstUser!,
        roleId: fixture.partnerRoleId,
        orgAccess: 'none',
        orgIds: null,
      })
      .returning({ id: partnerUsers.id });
    await expectEpochDelta(fixture.userIds, before, { [firstUser!]: 1 });

    before = await epochs(fixture.userIds);
    await tdb
      .update(partnerUsers)
      .set({ userId: secondUser! })
      .where(eq(partnerUsers.id, membership!.id));
    await expectEpochDelta(fixture.userIds, before, {
      [firstUser!]: 1,
      [secondUser!]: 1,
    });

    for (const update of [
      { roleId: fixture.otherPartnerRoleId },
      { orgAccess: 'selected' as const },
      { orgIds: [fixture.orgId] },
    ]) {
      before = await epochs(fixture.userIds);
      await tdb.update(partnerUsers).set(update).where(eq(partnerUsers.id, membership!.id));
      await expectEpochDelta(fixture.userIds, before, { [secondUser!]: 1 });
    }

    before = await epochs(fixture.userIds);
    await tdb.delete(partnerUsers).where(eq(partnerUsers.id, membership!.id));
    await expectEpochDelta(fixture.userIds, before, { [secondUser!]: 1 });
  });

  runDb('fans role-permission and role-definition changes to every assigned user only', async () => {
    const tdb = getTestDb();
    const fixture = await seedFixture();
    const [sharedA, sharedB, elsewhere] = fixture.userIds;
    await tdb.insert(organizationUsers).values([
      {
        orgId: fixture.orgId,
        userId: sharedA!,
        roleId: fixture.orgRoleId,
      },
      {
        orgId: fixture.orgId,
        userId: sharedB!,
        roleId: fixture.orgRoleId,
      },
      {
        orgId: fixture.orgId,
        userId: elsewhere!,
        roleId: fixture.otherOrgRoleId,
      },
    ]);

    let before = await epochs(fixture.userIds);
    await tdb.insert(rolePermissions).values({
      roleId: fixture.orgRoleId,
      permissionId: fixture.permissionIds[0]!,
    });
    await expectEpochDelta(fixture.userIds, before, {
      [sharedA!]: 1,
      [sharedB!]: 1,
    });

    before = await epochs(fixture.userIds);
    await tdb
      .update(rolePermissions)
      .set({ roleId: fixture.otherOrgRoleId })
      .where(eq(rolePermissions.permissionId, fixture.permissionIds[0]!));
    await expectEpochDelta(fixture.userIds, before, {
      [sharedA!]: 1,
      [sharedB!]: 1,
      [elsewhere!]: 1,
    });

    before = await epochs(fixture.userIds);
    await tdb
      .delete(rolePermissions)
      .where(eq(rolePermissions.permissionId, fixture.permissionIds[0]!));
    await expectEpochDelta(fixture.userIds, before, { [elsewhere!]: 1 });

    before = await epochs(fixture.userIds);
    await tdb
      .update(roles)
      .set({ forceMfa: true })
      .where(eq(roles.id, fixture.orgRoleId));
    await expectEpochDelta(fixture.userIds, before, {
      [sharedA!]: 1,
      [sharedB!]: 1,
    });
  });

  runDb('rolls permission epoch bumps back with the authorization mutation', async () => {
    const tdb = getTestDb();
    const fixture = await seedFixture();
    const [assigned, untouched] = fixture.userIds;
    await tdb.insert(organizationUsers).values({
      orgId: fixture.orgId,
      userId: assigned!,
      roleId: fixture.orgRoleId,
    });
    const before = await epochs(fixture.userIds);

    await expect(
      tdb.transaction(async (tx) => {
        await tx
          .update(roles)
          .set({ forceMfa: true })
          .where(eq(roles.id, fixture.orgRoleId));
        const inside = await tx
          .select({ permissionsEpoch: users.permissionsEpoch })
          .from(users)
          .where(eq(users.id, assigned!));
        expect(inside[0]!.permissionsEpoch).toBe((before.get(assigned!) ?? 0) + 1);
        throw new Error('rollback permission epoch test');
      }),
    ).rejects.toThrow('rollback permission epoch test');

    await expectEpochDelta(fixture.userIds, before, {
      [assigned!]: 0,
      [untouched!]: 0,
    });
  });
});

/**
 * The same triggers under an organization admin on the unprivileged request role.
 * The member here is partner staff with a direct membership in the organization.
 */
describe('permission epoch triggers under an organization admin (breeze_app)', () => {
  async function staffMember(opts: { member?: boolean } = {}) {
    const fixture = await seedFixture();
    const tdb = getTestDb();
    const [staff] = await tdb.insert(users).values({
      partnerId: fixture.partnerId, orgId: null,
      email: `permission-epoch-staff-${randomUUID()}@example.test`, name: 'Partner staff', status: 'active',
    }).returning({ id: users.id });
    if (opts.member !== false) {
      await tdb.insert(organizationUsers).values({ orgId: fixture.orgId, userId: staff!.id, roleId: fixture.orgRoleId });
    }
    const asOrgAdmin = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withDbAccessContext({
      scope: 'organization', orgId: fixture.orgId, accessibleOrgIds: [fixture.orgId], accessiblePartnerIds: [],
      currentPartnerId: fixture.partnerId, userId: fixture.userIds[0]!,
    }, fn));
    return { fixture, staffId: staff!.id, all: [...fixture.userIds, staff!.id], asOrgAdmin };
  }

  const contextNow = async () => {
    const [row] = await db.execute<{ role: string; scope: string; orgs: string; partners: string; visible: number }>(sql`
      SELECT current_user AS role, current_setting('breeze.scope', true) AS scope,
             current_setting('breeze.accessible_org_ids', true) AS orgs,
             current_setting('breeze.accessible_partner_ids', true) AS partners,
             (SELECT count(*)::int FROM users) AS visible`);
    return row!;
  };

  runDb('the admin really is blind to that user (control)', async () => {
    const { staffId, asOrgAdmin } = await staffMember();
    const seen = await asOrgAdmin(() => db.select({ id: users.id }).from(users).where(eq(users.id, staffId)));
    expect(seen).toEqual([]);
    expect((await asOrgAdmin(contextNow)).role).toBe('breeze_app');
  });

  runDb('advances the epoch of partner staff with a membership, on every kind of change', async () => {
    const { fixture, staffId, all, asOrgAdmin } = await staffMember({ member: false });
    const step = async (change: () => Promise<unknown>, expected = 1) => {
      const before = await epochs(all);
      await asOrgAdmin(change);
      await expectEpochDelta(all, before, { [staffId]: expected });
    };

    await step(() => db.insert(organizationUsers).values({ orgId: fixture.orgId, userId: staffId, roleId: fixture.orgRoleId }));
    await step(() => db.insert(rolePermissions).values({ roleId: fixture.orgRoleId, permissionId: fixture.permissionIds[0]! }));
    await step(() => db.delete(rolePermissions).where(eq(rolePermissions.roleId, fixture.orgRoleId)));
    await step(() => db.update(roles).set({ forceMfa: true }).where(eq(roles.id, fixture.orgRoleId)));
    // The member's own role inherits from the one that changes now.
    await step(() => db.update(roles).set({ parentRoleId: fixture.otherOrgRoleId }).where(eq(roles.id, fixture.orgRoleId)));
    await step(() => db.insert(rolePermissions).values({ roleId: fixture.otherOrgRoleId, permissionId: fixture.permissionIds[1]! }));
    await step(() => db.update(organizationUsers).set({ siteIds: [] }).where(eq(organizationUsers.userId, staffId)));
    await step(() => db.delete(organizationUsers).where(eq(organizationUsers.userId, staffId)));
    // No longer a member: nothing of this concerns the user any more.
    await step(() => db.delete(rolePermissions).where(eq(rolePermissions.roleId, fixture.otherOrgRoleId)), 0);
  });

  runDb('leaves members of other organizations alone', async () => {
    const { fixture, asOrgAdmin } = await staffMember();
    const other = await staffMember();
    // Even a role there that names this one as its parent: it inherits nothing across tenants.
    await getTestDb().update(roles).set({ parentRoleId: fixture.orgRoleId }).where(eq(roles.id, other.fixture.orgRoleId));
    const before = await epochs(other.all);
    await asOrgAdmin(() => db.insert(rolePermissions).values({ roleId: fixture.orgRoleId, permissionId: fixture.permissionIds[0]! }));
    await expectEpochDelta(other.all, before, {});
  });

  runDb('reaches the members of roles that inherited from a deleted role', async () => {
    const { fixture, staffId, all } = await staffMember();
    const tdb = getTestDb();
    await tdb.update(roles).set({ parentRoleId: fixture.otherOrgRoleId }).where(eq(roles.id, fixture.orgRoleId));
    await tdb.insert(rolePermissions).values({ roleId: fixture.otherOrgRoleId, permissionId: fixture.permissionIds[0]! });
    const before = await epochs(all);
    // The grants go with the role (ON DELETE CASCADE), when its row is already gone.
    await tdb.delete(roles).where(eq(roles.id, fixture.otherOrgRoleId));
    await expectEpochDelta(all, before, { [staffId]: 1 });
  });

  runDb('gives the scope back: after the change, after an error in a savepoint, and after one a function caught', async () => {
    const { fixture, staffId, asOrgAdmin } = await staffMember();
    const tdb = getTestDb();
    // Makes the UPDATE inside the trigger function fail for this one user.
    const suffix = randomUUID().replaceAll('-', '');
    await tdb.execute(sql.raw(`
      CREATE FUNCTION test_epoch_fail_${suffix}() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN RAISE EXCEPTION 'synthetic failure'; END $f$;
      CREATE TRIGGER test_epoch_fail_${suffix} BEFORE UPDATE ON users FOR EACH ROW
        WHEN (OLD.id = '${staffId}') EXECUTE FUNCTION test_epoch_fail_${suffix}();
      CREATE FUNCTION test_epoch_caught_${suffix}(r uuid, p uuid) RETURNS text LANGUAGE plpgsql AS $f$
      BEGIN
        INSERT INTO role_permissions(role_id, permission_id) VALUES (r, p);
        RETURN 'not reached';
      EXCEPTION WHEN raise_exception THEN RETURN current_setting('breeze.scope', true);
      END $f$;
      GRANT EXECUTE ON FUNCTION test_epoch_caught_${suffix}(uuid, uuid) TO breeze_app;`));
    const change = (index: number) => db.insert(rolePermissions)
      .values({ roleId: fixture.orgRoleId, permissionId: fixture.permissionIds[index]! });
    try {
      await asOrgAdmin(async () => {
        const before = await contextNow();
        expect(before.scope).toBe('organization');
        // drizzle wraps the driver error; the cause names the synthetic one.
        const failure = await withDbTransaction(async () => { await change(0); }).then(() => null, (error: unknown) => error);
        expect(String((failure as { cause?: unknown })?.cause ?? failure)).toContain('synthetic failure');
        expect(await contextNow()).toEqual(before);
        const [caught] = await db.execute<{ scope: string }>(sql.raw(
          `SELECT test_epoch_caught_${suffix}('${fixture.orgRoleId}', '${fixture.permissionIds[0]}') AS scope`));
        expect(caught!.scope).toBe('organization');
        expect(await contextNow()).toEqual(before);
      });
    } finally {
      await tdb.execute(sql.raw(`
        DROP TRIGGER test_epoch_fail_${suffix} ON users; DROP FUNCTION test_epoch_fail_${suffix}();
        DROP FUNCTION test_epoch_caught_${suffix}(uuid, uuid);`));
    }
    await asOrgAdmin(async () => {
      const before = await contextNow();
      await change(0);
      expect(await contextNow()).toEqual(before);
    });
  });

  runDb('the functions cannot be called by the request role on their own', async () => {
    const { asOrgAdmin } = await staffMember();
    for (const name of [
      'breeze_bump_organization_user_permissions_epoch', 'breeze_bump_partner_user_permissions_epoch',
      'breeze_bump_role_permission_users_epoch', 'breeze_bump_role_definition_users_epoch',
    ]) {
      const failure = await asOrgAdmin(() => db.execute(sql.raw(`SELECT ${name}()`))).then(() => null, (error: unknown) => error);
      expect(String((failure as { cause?: unknown })?.cause ?? failure)).toContain('can only be called as triggers');
    }
  });
});
