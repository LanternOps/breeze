/**
 * Member management for a user whose account reaches beyond the caller's
 * tenant.
 *
 * MFA reset, role change, removal, access-review completion and invite resend
 * all act on the whole account: every factor, every refresh family, every
 * remote session, or (resend) the credential the account is activated with.
 * A caller's rank is only proven inside their own tenant, so these actions are
 * refused when the target also holds a membership the caller has no authority
 * over:
 *   - organization scope: any partner membership, or a membership in another
 *     organization;
 *   - partner scope: a membership in another partner, or any organization
 *     membership (the partner-scope rank check never compares the caller
 *     against the account's organization role, even in one of its own
 *     partner's organizations).
 * A partner invite of an existing customer-organization member is refused for
 * the same reason, so the two memberships are not created together.
 *
 * Controls: an org admin still manages a plain org member, and a partner admin
 * still manages their own staff who hold no organization membership.
 *
 * Drives the real routes as breeze_app against real Postgres and Redis.
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   pnpm --filter @breeze/api exec vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/userManageMultiMembership.integration.test.ts
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';

type AuthCtx =
  | { scope: 'organization'; orgId: string; partnerId: string; userId: string }
  | { scope: 'partner'; partnerId: string; orgIds: string[]; userId: string };

let activeAuthContext: AuthCtx | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeAuthContext) return c.json({ error: 'Unauthorized' }, 401);
      const ctx = activeAuthContext;
      if (ctx.scope === 'organization') {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          orgId: ctx.orgId,
          accessibleOrgIds: [ctx.orgId],
          user: { id: ctx.userId, email: 'org-admin@integration.test' },
          token: { mfa: true },
        });
        return withDbAccessContext(
          {
            scope: 'organization',
            orgId: ctx.orgId,
            accessibleOrgIds: [ctx.orgId],
            accessiblePartnerIds: null,
            userId: ctx.userId,
          },
          () => next(),
        );
      }
      c.set('auth', {
        scope: 'partner',
        partnerId: ctx.partnerId,
        partnerOrgAccess: 'all',
        orgId: null,
        accessibleOrgIds: ctx.orgIds,
        user: { id: ctx.userId, email: 'partner-admin@integration.test' },
        token: { mfa: true },
      });
      return withDbAccessContext(
        {
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: ctx.orgIds,
          accessiblePartnerIds: [ctx.partnerId],
          userId: ctx.userId,
        },
        () => next(),
      );
    },
    hasSatisfiedMfa: () => true,
    requireMfa: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
  };
});

import {
  accessReviewItems,
  accessReviews,
  organizationUsers,
  partnerUsers,
  refreshTokenFamilies,
  users,
} from '../../db/schema';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const USER_ADMIN_PERMS = [
  { resource: 'users', action: 'read' },
  { resource: 'users', action: 'write' },
  { resource: 'users', action: 'delete' },
  { resource: 'users', action: 'invite' },
];
const USER_READ = [{ resource: 'users', action: 'read' }];

async function buildApp() {
  const { userRoutes } = await import('../../routes/users');
  const { accessReviewRoutes } = await import('../../routes/accessReviews');
  const { authMiddleware } = await import('../../middleware/auth');
  const app = new Hono();
  app.use('*', authMiddleware as never);
  app.route('/users', userRoutes);
  app.route('/access-reviews', accessReviewRoutes);
  return app;
}

function post(app: Hono, path: string, body?: unknown) {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function readUser(id: string) {
  const [row] = await getTestDb().select().from(users).where(eq(users.id, id)).limit(1);
  if (!row) throw new Error(`user ${id} not found`);
  return row;
}

async function orgMembership(userId: string, orgId: string) {
  const [row] = await getTestDb()
    .select({ roleId: organizationUsers.roleId })
    .from(organizationUsers)
    .where(and(eq(organizationUsers.userId, userId), eq(organizationUsers.orgId, orgId)))
    .limit(1);
  return row ?? null;
}

async function partnerMembership(userId: string, partnerId: string) {
  const [row] = await getTestDb()
    .select({ roleId: partnerUsers.roleId })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, partnerId)))
    .limit(1);
  return row ?? null;
}

async function seedFamily(userId: string) {
  const familyId = randomUUID();
  await getTestDb().insert(refreshTokenFamilies).values({
    familyId,
    userId,
    absoluteExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  return familyId;
}

async function familyRevoked(familyId: string) {
  const [row] = await getTestDb()
    .select({ revokedAt: refreshTokenFamilies.revokedAt })
    .from(refreshTokenFamilies)
    .where(eq(refreshTokenFamilies.familyId, familyId));
  return row?.revokedAt != null;
}

async function enrollTotp(userId: string) {
  await getTestDb()
    .update(users)
    .set({ mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc:seeded' })
    .where(eq(users.id, userId));
}

/**
 * Partner P with orgs A and B. Org A has an admin (the org-scope caller) and
 * three targets, each holding a low org-A role the admin outranks:
 *   - plain:     org A only;
 *   - partnered: org A plus a partner-P membership (partner admin role);
 *   - crossOrg:  homed in org B with an org-B membership, plus org A.
 * P also has a full-access partner admin (the partner-scope caller).
 */
async function seed() {
  const suffix = randomUUID().slice(0, 8);
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });

  const orgAdminRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id, name: `a-admin-${suffix}` });
  await grantRolePermissions(orgAdminRole.id, USER_ADMIN_PERMS);
  const orgMemberRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id, name: `a-member-${suffix}` });
  await grantRolePermissions(orgMemberRole.id, USER_READ);
  const orgNewRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id, name: `a-new-${suffix}` });
  const orgBRole = await createRole({ scope: 'organization', orgId: orgB.id, partnerId: partner.id, name: `b-member-${suffix}` });
  await grantRolePermissions(orgBRole.id, USER_ADMIN_PERMS);

  const partnerAdminRole = await createRole({ scope: 'partner', partnerId: partner.id, name: `p-admin-${suffix}` });
  await grantRolePermissions(partnerAdminRole.id, USER_ADMIN_PERMS);
  const partnerStaffRole = await createRole({ scope: 'partner', partnerId: partner.id, name: `p-staff-${suffix}` });
  await grantRolePermissions(partnerStaffRole.id, USER_READ);
  const partnerNewRole = await createRole({ scope: 'partner', partnerId: partner.id, name: `p-new-${suffix}` });

  const orgAdmin = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `a-admin-${suffix}@example.com`, status: 'active' });
  await assignUserToOrganization(orgAdmin.id, orgA.id, orgAdminRole.id);

  const partnerAdmin = await createUser({ partnerId: partner.id, email: `p-admin-${suffix}@example.com`, status: 'active' });
  await assignUserToPartner(partnerAdmin.id, partner.id, partnerAdminRole.id, 'all');

  const plain = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `plain-${suffix}@example.com`, status: 'active' });
  await assignUserToOrganization(plain.id, orgA.id, orgMemberRole.id);

  const partnered = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `partnered-${suffix}@example.com`, status: 'active' });
  await assignUserToOrganization(partnered.id, orgA.id, orgMemberRole.id);
  await assignUserToPartner(partnered.id, partner.id, partnerStaffRole.id, 'all');

  const crossOrg = await createUser({ partnerId: partner.id, orgId: orgB.id, email: `cross-${suffix}@example.com`, status: 'active' });
  await assignUserToOrganization(crossOrg.id, orgB.id, orgBRole.id);
  await assignUserToOrganization(crossOrg.id, orgA.id, orgMemberRole.id);

  return {
    suffix, partner, orgA, orgB,
    orgAdminRole, orgMemberRole, orgNewRole, orgBRole,
    partnerAdminRole, partnerStaffRole, partnerNewRole,
    orgAdmin, partnerAdmin, plain, partnered, crossOrg,
  };
}

type Seed = Awaited<ReturnType<typeof seed>>;

function actAsOrgAdmin(s: Seed) {
  activeAuthContext = { scope: 'organization', orgId: s.orgA.id, partnerId: s.partner.id, userId: s.orgAdmin.id };
}

function actAsPartnerAdmin(s: Seed) {
  activeAuthContext = { scope: 'partner', partnerId: s.partner.id, orgIds: [s.orgA.id, s.orgB.id], userId: s.partnerAdmin.id };
}

async function seedReview(
  owner: string | { partnerId: string },
  revokedUserId: string,
  roleId: string,
) {
  const ownerColumns = typeof owner === 'string' ? { orgId: owner } : { partnerId: owner.partnerId };
  const [review] = await getTestDb()
    .insert(accessReviews)
    .values({ ...ownerColumns, name: `review-${randomUUID().slice(0, 8)}`, status: 'in_progress' })
    .returning();
  await getTestDb()
    .insert(accessReviewItems)
    .values({ reviewId: review!.id, userId: revokedUserId, roleId, decision: 'revoked' });
  return review!;
}

async function reviewStatus(id: string) {
  const [row] = await getTestDb().select({ status: accessReviews.status }).from(accessReviews).where(eq(accessReviews.id, id));
  return row?.status;
}

beforeEach(() => {
  activeAuthContext = null;
});

afterEach(() => {
  activeAuthContext = null;
  vi.clearAllMocks();
});

describe('organization admin and a member who also belongs to the partner', () => {
  it('refuses POST /:id/mfa/reset and leaves factors and sessions intact', async () => {
    const s = await seed();
    await enrollTotp(s.partnered.id);
    const familyId = await seedFamily(s.partnered.id);
    const before = await readUser(s.partnered.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/users/${s.partnered.id}/mfa/reset`);
    expect(res.status).toBe(403);

    const after = await readUser(s.partnered.id);
    expect(after.mfaSecret).toBe('enc:seeded');
    expect(after.mfaEnabled).toBe(true);
    expect(after.mfaEpoch).toBe(before.mfaEpoch);
    expect(await familyRevoked(familyId)).toBe(false);
  });

  it('refuses POST /:id/role and leaves the membership and sessions intact', async () => {
    const s = await seed();
    const familyId = await seedFamily(s.partnered.id);
    const before = await readUser(s.partnered.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/users/${s.partnered.id}/role`, { roleId: s.orgNewRole.id });
    expect(res.status).toBe(403);

    expect(await orgMembership(s.partnered.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
    expect((await readUser(s.partnered.id)).authEpoch).toBe(before.authEpoch);
    expect(await familyRevoked(familyId)).toBe(false);
  });

  it('refuses DELETE /:id and leaves the membership and sessions intact', async () => {
    const s = await seed();
    const familyId = await seedFamily(s.partnered.id);
    const before = await readUser(s.partnered.id);
    actAsOrgAdmin(s);

    const res = await (await buildApp()).request(`/users/${s.partnered.id}`, { method: 'DELETE' });
    expect(res.status).toBe(403);

    expect(await orgMembership(s.partnered.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
    expect(await partnerMembership(s.partnered.id, s.partner.id)).toEqual({ roleId: s.partnerStaffRole.id });
    expect((await readUser(s.partnered.id)).authEpoch).toBe(before.authEpoch);
    expect(await familyRevoked(familyId)).toBe(false);
  });

  it('refuses access-review completion that would revoke them, applying nothing', async () => {
    const s = await seed();
    const familyId = await seedFamily(s.partnered.id);
    const review = await seedReview(s.orgA.id, s.partnered.id, s.orgMemberRole.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/access-reviews/${review.id}/complete`);
    expect(res.status).toBe(403);

    expect(await orgMembership(s.partnered.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
    expect(await reviewStatus(review.id)).toBe('in_progress');
    expect(await familyRevoked(familyId)).toBe(false);
  });

  it('refuses POST /resend-invite for a pending invitee and issues no link', async () => {
    const s = await seed();
    const invitee = await createUser({ partnerId: s.partner.id, orgId: s.orgA.id, email: `pending-${s.suffix}@example.com`, status: 'invited' });
    await assignUserToOrganization(invitee.id, s.orgA.id, s.orgMemberRole.id);
    await assignUserToPartner(invitee.id, s.partner.id, s.partnerStaffRole.id, 'all');
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), '/users/resend-invite', { userId: invitee.id });
    expect(res.status).toBe(403);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.inviteUrl).toBeUndefined();
  });
});

describe('organization admin and a member who also belongs to another organization', () => {
  it('refuses MFA reset, role change and removal', async () => {
    const s = await seed();
    await enrollTotp(s.crossOrg.id);
    const familyId = await seedFamily(s.crossOrg.id);
    actAsOrgAdmin(s);
    const app = await buildApp();

    expect((await post(app, `/users/${s.crossOrg.id}/mfa/reset`)).status).toBe(403);
    expect((await post(app, `/users/${s.crossOrg.id}/role`, { roleId: s.orgNewRole.id })).status).toBe(403);
    expect((await app.request(`/users/${s.crossOrg.id}`, { method: 'DELETE' })).status).toBe(403);

    expect((await readUser(s.crossOrg.id)).mfaSecret).toBe('enc:seeded');
    expect(await orgMembership(s.crossOrg.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
    expect(await orgMembership(s.crossOrg.id, s.orgB.id)).toEqual({ roleId: s.orgBRole.id });
    expect(await familyRevoked(familyId)).toBe(false);
  });

  it('refuses access-review completion that would revoke them', async () => {
    const s = await seed();
    const review = await seedReview(s.orgA.id, s.crossOrg.id, s.orgMemberRole.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/access-reviews/${review.id}/complete`);
    expect(res.status).toBe(403);
    expect(await orgMembership(s.crossOrg.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
    expect(await reviewStatus(review.id)).toBe('in_progress');
  });
});

describe('organization admin and a plain organization member (unchanged)', () => {
  it('resets MFA', async () => {
    const s = await seed();
    await enrollTotp(s.plain.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/users/${s.plain.id}/mfa/reset`);
    expect(res.status).toBe(200);
    expect((await readUser(s.plain.id)).mfaSecret).toBeNull();
  });

  it('changes the role and cuts existing sessions', async () => {
    const s = await seed();
    const familyId = await seedFamily(s.plain.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/users/${s.plain.id}/role`, { roleId: s.orgNewRole.id });
    expect(res.status).toBe(200);
    expect(await orgMembership(s.plain.id, s.orgA.id)).toEqual({ roleId: s.orgNewRole.id });
    expect(await familyRevoked(familyId)).toBe(true);
  });

  it('removes the member', async () => {
    const s = await seed();
    actAsOrgAdmin(s);

    const res = await (await buildApp()).request(`/users/${s.plain.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await orgMembership(s.plain.id, s.orgA.id)).toBeNull();
  });

  it('completes an access review that revokes the member', async () => {
    const s = await seed();
    const review = await seedReview(s.orgA.id, s.plain.id, s.orgMemberRole.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/access-reviews/${review.id}/complete`);
    expect(res.status).toBe(200);
    expect(await orgMembership(s.plain.id, s.orgA.id)).toBeNull();
    expect(await reviewStatus(review.id)).toBe('completed');
  });
});

describe('partner admin and their own staff (unchanged)', () => {
  /** Partner-P staff with no organization membership, a role the partner admin outranks. */
  async function seedStaff(s: Seed) {
    const staff = await createUser({ partnerId: s.partner.id, email: `staff-${s.suffix}@example.com`, status: 'active' });
    await assignUserToPartner(staff.id, s.partner.id, s.partnerStaffRole.id, 'all');
    return staff;
  }

  it('resets MFA of a staff member', async () => {
    const s = await seed();
    const staff = await seedStaff(s);
    await enrollTotp(staff.id);
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), `/users/${staff.id}/mfa/reset`);
    expect(res.status).toBe(200);
    expect((await readUser(staff.id)).mfaSecret).toBeNull();
  });

  it('changes the partner role of a staff member', async () => {
    const s = await seed();
    const staff = await seedStaff(s);
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), `/users/${staff.id}/role`, { roleId: s.partnerNewRole.id });
    expect(res.status).toBe(200);
    expect(await partnerMembership(staff.id, s.partner.id)).toEqual({ roleId: s.partnerNewRole.id });
  });

  it('removes a staff member from the partner', async () => {
    const s = await seed();
    const staff = await seedStaff(s);
    actAsPartnerAdmin(s);

    const res = await (await buildApp()).request(`/users/${staff.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await partnerMembership(staff.id, s.partner.id)).toBeNull();
  });
});

describe('partner admin and a staff member who also belongs to one of the partner organizations', () => {
  // The partner-scope rank check compares only the partner role; the account's
  // role inside the organization is never compared against the caller, so any
  // organization membership refuses the account-wide change.
  it('refuses MFA reset, role change and removal, changing nothing', async () => {
    const s = await seed();
    await enrollTotp(s.partnered.id);
    const familyId = await seedFamily(s.partnered.id);
    actAsPartnerAdmin(s);
    const app = await buildApp();

    for (const res of [
      await post(app, `/users/${s.partnered.id}/mfa/reset`),
      await post(app, `/users/${s.partnered.id}/role`, { roleId: s.partnerNewRole.id }),
      await app.request(`/users/${s.partnered.id}`, { method: 'DELETE' }),
    ]) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error?: string }).error).toContain('also a member of a customer organization');
    }

    const after = await readUser(s.partnered.id);
    expect(after.mfaSecret).toBe('enc:seeded');
    expect(after.status).toBe('active');
    expect(await partnerMembership(s.partnered.id, s.partner.id)).toEqual({ roleId: s.partnerStaffRole.id });
    expect(await orgMembership(s.partnered.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
    expect(await familyRevoked(familyId)).toBe(false);
  });
});

describe('partner admin and a staff member who also belongs to another partner', () => {
  it('refuses MFA reset, role change and removal', async () => {
    const s = await seed();
    const otherPartner = await createPartner();
    const otherRole = await createRole({ scope: 'partner', partnerId: otherPartner.id, name: `q-${s.suffix}` });
    const staff = await createUser({ partnerId: s.partner.id, email: `two-partners-${s.suffix}@example.com`, status: 'active' });
    await assignUserToPartner(staff.id, s.partner.id, s.partnerStaffRole.id, 'all');
    await assignUserToPartner(staff.id, otherPartner.id, otherRole.id, 'all');
    await enrollTotp(staff.id);
    actAsPartnerAdmin(s);
    const app = await buildApp();

    expect((await post(app, `/users/${staff.id}/mfa/reset`)).status).toBe(403);
    expect((await post(app, `/users/${staff.id}/role`, { roleId: s.partnerNewRole.id })).status).toBe(403);
    expect((await app.request(`/users/${staff.id}`, { method: 'DELETE' })).status).toBe(403);

    expect((await readUser(staff.id)).mfaSecret).toBe('enc:seeded');
    expect(await partnerMembership(staff.id, s.partner.id)).toEqual({ roleId: s.partnerStaffRole.id });
  });
});

describe('partner admin and a staff member who also belongs to an organization of another partner', () => {
  it('refuses MFA reset, role change and removal', async () => {
    const s = await seed();
    const otherPartner = await createPartner();
    const otherOrg = await createOrganization({ partnerId: otherPartner.id });
    const otherOrgRole = await createRole({ scope: 'organization', orgId: otherOrg.id, partnerId: otherPartner.id, name: `q-org-${s.suffix}` });
    const staff = await createUser({ partnerId: s.partner.id, email: `other-org-${s.suffix}@example.com`, status: 'active' });
    await assignUserToPartner(staff.id, s.partner.id, s.partnerStaffRole.id, 'all');
    await assignUserToOrganization(staff.id, otherOrg.id, otherOrgRole.id);
    await enrollTotp(staff.id);
    const familyId = await seedFamily(staff.id);
    actAsPartnerAdmin(s);
    const app = await buildApp();

    expect((await post(app, `/users/${staff.id}/mfa/reset`)).status).toBe(403);
    expect((await post(app, `/users/${staff.id}/role`, { roleId: s.partnerNewRole.id })).status).toBe(403);
    expect((await app.request(`/users/${staff.id}`, { method: 'DELETE' })).status).toBe(403);

    expect((await readUser(staff.id)).mfaSecret).toBe('enc:seeded');
    expect(await partnerMembership(staff.id, s.partner.id)).toEqual({ roleId: s.partnerStaffRole.id });
    expect(await orgMembership(staff.id, otherOrg.id)).toEqual({ roleId: otherOrgRole.id });
    expect(await familyRevoked(familyId)).toBe(false);
  });
});

describe('partner admin, access reviews and invite resend for staff who also belong to another partner', () => {
  async function seedTwoPartnerStaff(s: Seed, status: 'active' | 'invited') {
    const otherPartner = await createPartner();
    const otherRole = await createRole({ scope: 'partner', partnerId: otherPartner.id, name: `q2-${s.suffix}` });
    const staff = await createUser({ partnerId: s.partner.id, email: `two-p-${status}-${s.suffix}@example.com`, status });
    await assignUserToPartner(staff.id, s.partner.id, s.partnerStaffRole.id, 'all');
    await assignUserToPartner(staff.id, otherPartner.id, otherRole.id, 'all');
    return staff;
  }

  it('refuses access-review completion that would revoke them, applying nothing', async () => {
    const s = await seed();
    const staff = await seedTwoPartnerStaff(s, 'active');
    const familyId = await seedFamily(staff.id);
    const review = await seedReview({ partnerId: s.partner.id }, staff.id, s.partnerStaffRole.id);
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), `/access-reviews/${review.id}/complete`);
    expect(res.status).toBe(403);
    expect(await partnerMembership(staff.id, s.partner.id)).toEqual({ roleId: s.partnerStaffRole.id });
    expect(await reviewStatus(review.id)).toBe('in_progress');
    expect(await familyRevoked(familyId)).toBe(false);
  });

  it('refuses POST /resend-invite and issues no link', async () => {
    const s = await seed();
    const staff = await seedTwoPartnerStaff(s, 'invited');
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), '/users/resend-invite', { userId: staff.id });
    expect(res.status).toBe(403);
    expect(((await res.json()) as Record<string, unknown>).inviteUrl).toBeUndefined();
  });
});

describe('access review naming a user who already left the organization', () => {
  it('completes without gating or signing out that user', async () => {
    const s = await seed();
    // Reviewed while a member of org A, then removed; still belongs to org B.
    const review = await seedReview(s.orgA.id, s.crossOrg.id, s.orgMemberRole.id);
    await getTestDb()
      .delete(organizationUsers)
      .where(and(eq(organizationUsers.userId, s.crossOrg.id), eq(organizationUsers.orgId, s.orgA.id)));
    const familyId = await seedFamily(s.crossOrg.id);
    const before = await readUser(s.crossOrg.id);
    actAsOrgAdmin(s);

    const res = await post(await buildApp(), `/access-reviews/${review.id}/complete`);
    expect(res.status).toBe(200);
    expect(await reviewStatus(review.id)).toBe('completed');
    expect((await readUser(s.crossOrg.id)).authEpoch).toBe(before.authEpoch);
    expect(await familyRevoked(familyId)).toBe(false);
    expect(await orgMembership(s.crossOrg.id, s.orgB.id)).toEqual({ roleId: s.orgBRole.id });
  });
});

describe('partner invite of an existing organization member', () => {
  it('is refused with 409 and creates no partner membership', async () => {
    const s = await seed();
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), '/users/invite', {
      email: s.plain.email,
      name: 'Existing member',
      roleId: s.partnerStaffRole.id,
      orgAccess: 'none',
    });
    expect(res.status).toBe(409);
    expect(await partnerMembership(s.plain.id, s.partner.id)).toBeNull();
    expect(await orgMembership(s.plain.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
  });

  it('is refused for an account homed in an organization even with no membership row', async () => {
    const s = await seed();
    const homed = await createUser({ partnerId: s.partner.id, orgId: s.orgA.id, email: `homed-${s.suffix}@example.com`, status: 'active' });
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), '/users/invite', {
      email: homed.email, name: 'Homed', roleId: s.partnerStaffRole.id, orgAccess: 'none',
    });
    expect(res.status).toBe(409);
    expect(await partnerMembership(homed.id, s.partner.id)).toBeNull();
  });

  it('is refused for a partner-homed account that holds an organization membership', async () => {
    const s = await seed();
    const member = await createUser({ partnerId: s.partner.id, email: `p-homed-${s.suffix}@example.com`, status: 'active' });
    await assignUserToOrganization(member.id, s.orgA.id, s.orgMemberRole.id);
    actAsPartnerAdmin(s);

    const res = await post(await buildApp(), '/users/invite', {
      email: member.email, name: 'Member', roleId: s.partnerStaffRole.id, orgAccess: 'none',
    });
    expect(res.status).toBe(409);
    expect(await partnerMembership(member.id, s.partner.id)).toBeNull();
  });

  it('still invites a new email', async () => {
    const s = await seed();
    actAsPartnerAdmin(s);

    const email = `new-staff-${s.suffix}@example.com`;
    const res = await post(await buildApp(), '/users/invite', {
      email,
      name: 'New staff',
      roleId: s.partnerStaffRole.id,
      orgAccess: 'none',
    });
    expect(res.status).toBe(201);
    const [created] = await getTestDb().select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    expect(created).toBeDefined();
    expect(await partnerMembership(created!.id, s.partner.id)).toEqual({ roleId: s.partnerStaffRole.id });
  });
});
