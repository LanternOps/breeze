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
 * An invite resets only an account that holds no membership anywhere: a
 * disabled member without a password (an SSO member) is left unchanged.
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
import { and, eq, sql } from 'drizzle-orm';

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

// Runs after the real factor sweep and before the invite transaction.
const { afterFactorSweep } = vi.hoisted(() => ({ afterFactorSweep: { run: null as null | (() => Promise<void>) } }));
vi.mock('../../services/mfaFactorReset', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/mfaFactorReset')>();
  return {
    ...actual,
    resetAllFactorsAndInvalidate: async (...args: Parameters<typeof actual.resetAllFactorsAndInvalidate>) => {
      const result = await actual.resetAllFactorsAndInvalidate(...args);
      await afterFactorSweep.run?.();
      return result;
    },
  };
});

import {
  accessReviewItems,
  accessReviews,
  organizationUsers,
  partnerUsers,
  refreshTokenFamilies,
  userPasskeys,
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
  afterFactorSweep.run = null;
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

describe('invite of a disabled account that has no password', () => {
  /** Disabled, no password, every factor, and the flags a reset would clear. */
  async function seedDisabled(s: Seed, label: string, orgId?: string) {
    const account = await createUser({
      partnerId: s.partner.id, orgId, email: `${label}-${s.suffix}@example.com`, name: 'Original name', status: 'active',
    });
    await getTestDb()
      .update(users)
      .set({
        status: 'disabled', disabledReason: 'partner_suspended', passwordHash: null,
        mfaEnabled: true, mfaMethod: 'totp', mfaSecret: 'enc:seeded', mfaRecoveryCodes: ['h'],
        phoneNumber: '+15550100', phoneVerified: true,
        pendingEmail: `next-${label}-${s.suffix}@example.com`,
        isPlatformAdmin: true, emailVerifiedAt: new Date('2026-01-01T00:00:00Z'),
      })
      .where(eq(users.id, account.id));
    await getTestDb().insert(userPasskeys).values({
      userId: account.id, credentialId: `cred-${account.id}`, publicKey: 'dGVzdC1wdWJsaWMta2V5',
      counter: 0, deviceType: 'singleDevice', backedUp: false, name: 'key',
    });
    await seedFamily(account.id);
    return account;
  }

  /** Everything an invite could write for the account, across all tenants.
   * `permissionsEpoch` is left out: a trigger advances it on any membership insert. */
  async function snapshot(userId: string) {
    const { permissionsEpoch: _permissionsEpoch, ...account } = await readUser(userId);
    const tdb = getTestDb();
    return {
      account,
      passkeys: await tdb.select().from(userPasskeys).where(eq(userPasskeys.userId, userId)),
      families: await tdb.select().from(refreshTokenFamilies).where(eq(refreshTokenFamilies.userId, userId)),
      orgMemberships: await tdb.select().from(organizationUsers).where(eq(organizationUsers.userId, userId)),
      partnerMemberships: await tdb.select().from(partnerUsers).where(eq(partnerUsers.userId, userId)),
    };
  }

  const orgInvite = async (s: Seed, email: string) => {
    actAsOrgAdmin(s);
    return post(await buildApp(), '/users/invite', { email, name: 'New name', roleId: s.orgMemberRole.id });
  };
  const partnerInvite = async (s: Seed, email: string) => {
    actAsPartnerAdmin(s);
    return post(await buildApp(), '/users/invite', { email, name: 'New name', roleId: s.partnerStaffRole.id, orgAccess: 'none' });
  };
  const body = async (res: Response) => (await res.json()) as Record<string, unknown>;

  /** Insert a membership in an open transaction; it commits on `commit()`. */
  async function openMembershipInsert(userId: string, orgId: string, roleId: string) {
    let commit!: () => void;
    const released = new Promise<void>((resolve) => { commit = resolve; });
    let inserted!: () => void;
    const ready = new Promise<void>((resolve) => { inserted = resolve; });
    const done = getTestDb().transaction(async (tx) => {
      await tx.insert(organizationUsers).values({ userId, orgId, roleId });
      inserted();
      await released;
    });
    await Promise.race([ready, done]);
    return { commit: async () => { commit(); await done; } };
  }

  /** Resolves once a session waits on a lock, or once the request is over. */
  async function blockedOrFinished(request: Promise<unknown>) {
    let finished = false;
    void request.finally(() => { finished = true; }).catch(() => undefined);
    const deadline = Date.now() + 10_000;
    while (!finished) {
      const [row] = (await getTestDb().execute(
        sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      )) as unknown as Array<{ n: number }>;
      if (row!.n > 0) return;
      if (Date.now() > deadline) throw new Error('the invite neither finished nor waited on the account row');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it('organization scope: an existing member gets 409 and is left unchanged', async () => {
    const s = await seed();
    const member = await seedDisabled(s, 'member', s.orgA.id);
    await assignUserToOrganization(member.id, s.orgA.id, s.orgMemberRole.id);
    const before = await snapshot(member.id);

    const res = await orgInvite(s, member.email);

    expect(res.status).toBe(409);
    expect((await body(res)).error).toBe('User already exists in this scope');
    expect(await snapshot(member.id)).toEqual(before);
  });

  it('partner scope: an existing staff member gets 409 and is left unchanged', async () => {
    const s = await seed();
    const staff = await seedDisabled(s, 'staff');
    await assignUserToPartner(staff.id, s.partner.id, s.partnerStaffRole.id, 'all');
    const before = await snapshot(staff.id);

    const res = await partnerInvite(s, staff.email);

    expect(res.status).toBe(409);
    expect((await body(res)).error).toBe('User already exists in this scope');
    expect(await snapshot(staff.id)).toEqual(before);
  });

  it('partner scope: a customer organization member is still refused and left unchanged', async () => {
    const s = await seed();
    const member = await seedDisabled(s, 'customer', s.orgA.id);
    await assignUserToOrganization(member.id, s.orgA.id, s.orgMemberRole.id);
    const before = await snapshot(member.id);

    const res = await partnerInvite(s, member.email);

    expect(res.status).toBe(409);
    expect((await body(res)).error).toMatch(/customer organization/);
    expect(await snapshot(member.id)).toEqual(before);
  });

  it('a membership the caller cannot see answers like an email held in another tenant', async () => {
    const s = await seed();
    const otherPartner = await createPartner();
    const elsewhere = await createUser({ partnerId: otherPartner.id, email: `elsewhere-${s.suffix}@example.com`, status: 'active' });
    const reference = await orgInvite(s, elsewhere.email);
    expect(reference.status).toBe(201);
    const referenceBody = await body(reference);
    // Each answer carries its own invite link, as a real invite's does.
    const link = referenceBody.inviteUrl === undefined ? undefined : expect.stringMatching(/\/accept-invite\?token=/);

    // Homed in org A, so its row is visible there, but a member only elsewhere.
    const inOrgB = await seedDisabled(s, 'in-org-b', s.orgA.id);
    await assignUserToOrganization(inOrgB.id, s.orgB.id, s.orgBRole.id);
    const inPartner = await seedDisabled(s, 'in-partner', s.orgA.id);
    await assignUserToPartner(inPartner.id, s.partner.id, s.partnerStaffRole.id, 'all');

    for (const account of [inOrgB, inPartner]) {
      const before = await snapshot(account.id);
      const res = await orgInvite(s, account.email);
      expect(res.status).toBe(201);
      expect(await body(res)).toEqual({ ...referenceBody, id: expect.any(String), inviteUrl: link, email: account.email });
      expect(await snapshot(account.id)).toEqual(before);
    }

    // Partner scope: homed at P, a member only of another partner.
    const otherRole = await createRole({ scope: 'partner', partnerId: otherPartner.id, name: `q-${s.suffix}` });
    const inOtherPartner = await seedDisabled(s, 'in-other-partner');
    await assignUserToPartner(inOtherPartner.id, otherPartner.id, otherRole.id, 'all');
    const before = await snapshot(inOtherPartner.id);
    const res = await partnerInvite(s, inOtherPartner.email);
    expect(res.status).toBe(201);
    expect(await body(res)).toEqual({
      ...referenceBody, id: expect.any(String), inviteUrl: link, email: inOtherPartner.email, roleId: s.partnerStaffRole.id,
    });
    expect(await snapshot(inOtherPartner.id)).toEqual(before);
  });

  it('organization scope: a removed account is invited again with its factors swept', async () => {
    const s = await seed();
    const removed = await seedDisabled(s, 'removed', s.orgA.id);
    const before = await snapshot(removed.id);

    const res = await orgInvite(s, removed.email);

    expect(res.status).toBe(201);
    expect(await body(res)).toMatchObject({ id: removed.id, status: 'invited' });
    const after = await snapshot(removed.id);
    expect(after.account).toMatchObject({
      status: 'invited', name: 'New name', disabledReason: null, passwordHash: null, pendingEmail: null,
      mfaEnabled: false, mfaMethod: null, mfaSecret: null, mfaRecoveryCodes: null, phoneNumber: null, phoneVerified: false,
      isPlatformAdmin: false, emailVerifiedAt: null,
    });
    expect(after.account.mfaEpoch).toBeGreaterThan(before.account.mfaEpoch);
    expect(after.passkeys).toEqual([]);
    expect(after.families.every((family) => family.revokedAt !== null)).toBe(true);
    expect(await orgMembership(removed.id, s.orgA.id)).toEqual({ roleId: s.orgMemberRole.id });
  });

  it('a membership committed while the factor sweep waits leaves the account unchanged', async () => {
    const s = await seed();
    const account = await seedDisabled(s, 'race-sweep', s.orgA.id);
    const before = await snapshot(account.id);
    const membership = await openMembershipInsert(account.id, s.orgA.id, s.orgMemberRole.id);

    const pending = orgInvite(s, account.email);
    try {
      await blockedOrFinished(pending);
    } finally {
      await membership.commit();
    }

    expect((await pending).status).toBe(409);
    const after = await snapshot(account.id);
    expect(after.orgMemberships).toHaveLength(1);
    expect(after).toEqual({ ...before, orgMemberships: after.orgMemberships });
  });

  it('a membership committed between the factor sweep and the account lock keeps the account from being reset', async () => {
    const s = await seed();
    const account = await seedDisabled(s, 'race-reset', s.orgA.id);
    let membership: Awaited<ReturnType<typeof openMembershipInsert>> | undefined;
    let swept: Awaited<ReturnType<typeof snapshot>> | undefined;
    let sweepDone!: () => void;
    const sweepFinished = new Promise<void>((resolve) => { sweepDone = resolve; });
    afterFactorSweep.run = async () => {
      swept = await snapshot(account.id);
      membership = await openMembershipInsert(account.id, s.orgA.id, s.orgMemberRole.id);
      sweepDone();
    };

    const pending = orgInvite(s, account.email);
    await sweepFinished;
    try {
      await blockedOrFinished(pending);
    } finally {
      await membership!.commit();
    }

    expect((await pending).status).toBe(409);
    const after = await snapshot(account.id);
    expect(after.account).toMatchObject({ status: 'disabled', isPlatformAdmin: true });
    expect(after.orgMemberships).toHaveLength(1);
    expect(after).toEqual({ ...swept!, orgMemberships: after.orgMemberships });
  });
});
