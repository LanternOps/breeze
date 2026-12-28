/**
 * User delete / re-invite resurrection + login-hole proof (#1367).
 *
 * Drives the real DELETE /users/:id and POST /users/invite routes against the
 * real docker postgres as breeze_app, proving three things the unit tests
 * (Drizzle mocks) cannot:
 *
 *   1. Deleting a user's last membership NEUTRALIZES the orphaned `users` row
 *      (status='disabled', password_hash=NULL). This closes the security hole
 *      where a "deleted" user could still authenticate — login.ts bounces on
 *      a null password_hash / non-active status, so a tombstone can't log in.
 *
 *   2. A user who holds a membership outside the caller's authority is never
 *      removed, so never neutralized as a false orphan: a partner admin may
 *      not remove partner staff who also belong to an organization (the
 *      partner admin's request context, with no accessible orgs, would hide
 *      that membership), and an org-B admin may not remove a user who still
 *      belongs to org A. Both refusals change nothing.
 *
 *   3. Re-inviting the same email RESETS the tombstone to a clean invited
 *      state (status='invited', password_hash=NULL, new name) + a fresh
 *      membership — so the new invitee can set a password via the magic link
 *      instead of hitting "invite already accepted".
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

type AuthCtx = {
  scope: 'partner' | 'organization' | 'system';
  partnerId: string | null;
  orgId: string | null;
  accessibleOrgIds: string[] | null;
  accessiblePartnerIds: string[] | null;
  // The id of the user MAKING the request. The partner-wide user-management
  // gate in users.ts (#1887) looks the caller up in partnerUsers and 403s
  // unless they hold an orgAccess='all' membership, so partner-scope cases
  // must seed a real full-access caller and pass its id here.
  userId?: string | null;
};

let activeAuthContext: AuthCtx | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeAuthContext) return c.json({ error: 'Unauthorized' }, 401);
      const ctx = activeAuthContext;
      c.set('auth', {
        scope: ctx.scope,
        partnerId: ctx.partnerId,
        orgId: ctx.orgId,
        accessibleOrgIds: ctx.accessibleOrgIds ?? [],
        user: { id: ctx.userId ?? null, email: 'integration@test' },
      });
      return withDbAccessContext(
        {
          scope: ctx.scope,
          orgId: ctx.orgId,
          accessibleOrgIds: ctx.accessibleOrgIds,
          accessiblePartnerIds: ctx.accessiblePartnerIds,
          userId: ctx.userId ?? null,
        },
        () => next(),
      );
    },
    hasSatisfiedMfa: () => true,
    requireMfa: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
  };
});

import { db, withSystemDbAccessContext } from '../../db';
import { users, partnerUsers, organizationUsers, userPasskeys } from '../../db/schema';
import {
  createPartner,
  createOrganization,
  createRole,
  createUser,
  assignUserToPartner,
  assignUserToOrganization,
} from './db-utils';
import { getTestDb } from './setup';

async function buildApp() {
  const { userRoutes } = await import('../../routes/users');
  const { authMiddleware } = await import('../../middleware/auth');
  const app = new Hono();
  app.use('*', authMiddleware as never);
  app.route('/users', userRoutes);
  return app;
}

async function readUser(id: string) {
  const [row] = await getTestDb()
    .select()
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  if (!row) throw new Error(`user ${id} not found`);
  return row;
}

beforeEach(() => {
  activeAuthContext = null;
});

afterEach(() => {
  activeAuthContext = null;
  vi.clearAllMocks();
});

describe('user delete → neutralize orphan (#1367)', () => {
  it('neutralizes the orphaned users row when the last membership is deleted', async () => {
    const partner = await createPartner();
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    // The caller making the DELETE: a full-access (orgAccess='all') partner
    // admin, as required by the partner-wide user-management gate (#1887).
    const caller = await createUser({
      partnerId: partner.id,
      email: `caller-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToPartner(caller.id, partner.id, role.id, 'all');
    const target = await createUser({
      partnerId: partner.id,
      email: `orphan-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToPartner(target.id, partner.id, role.id);

    activeAuthContext = {
      scope: 'partner',
      partnerId: partner.id,
      orgId: null,
      accessibleOrgIds: [],
      accessiblePartnerIds: [partner.id],
      userId: caller.id,
    };

    const app = await buildApp();
    const res = await app.request(`/users/${target.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);

    // The users row survives (FKs reference it) but is neutralized: disabled +
    // no password = cannot authenticate (the login hole is closed).
    const row = await readUser(target.id);
    expect(row.status).toBe('disabled');
    expect(row.passwordHash).toBeNull();
    expect(row.disabledReason).toBe('removed');

    // Membership is gone.
    const [link] = await getTestDb()
      .select({ id: partnerUsers.id })
      .from(partnerUsers)
      .where(eq(partnerUsers.userId, target.id))
      .limit(1);
    expect(link).toBeUndefined();
  });

  it('refuses a partner admin removing staff who still belongs to org A, changing nothing', async () => {
    // The partner admin's request context carries no accessible orgs, so RLS
    // hides the user's org-A membership. A partner-scope caller is never
    // compared against the account's organization role, so the account-wide
    // removal is refused outright: the user keeps both memberships and stays
    // loginable (never neutralized as a false orphan).
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const partnerRole = await createRole({ scope: 'partner', partnerId: partner.id });
    const orgRole = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
    const caller = await createUser({
      partnerId: partner.id,
      email: `caller-p-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToPartner(caller.id, partner.id, partnerRole.id, 'all');
    const target = await createUser({
      partnerId: partner.id,
      orgId: orgA.id,
      email: `multi-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToOrganization(target.id, orgA.id, orgRole.id);
    await assignUserToPartner(target.id, partner.id, partnerRole.id);

    activeAuthContext = {
      scope: 'partner',
      partnerId: partner.id,
      orgId: null,
      accessibleOrgIds: [],
      accessiblePartnerIds: [partner.id],
      userId: caller.id,
    };

    const app = await buildApp();
    const res = await app.request(`/users/${target.id}`, { method: 'DELETE' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: string }).error).toContain('also a member of a customer organization');

    const row = await readUser(target.id);
    expect(row.status).toBe('active');
    expect(row.passwordHash).not.toBeNull();

    const remaining = await getTestDb()
      .select({ orgId: organizationUsers.orgId })
      .from(organizationUsers)
      .where(eq(organizationUsers.userId, target.id));
    expect(remaining.map((r) => r.orgId)).toEqual([orgA.id]);
    const [partnerLink] = await getTestDb()
      .select({ partnerId: partnerUsers.partnerId })
      .from(partnerUsers)
      .where(eq(partnerUsers.userId, target.id))
      .limit(1);
    expect(partnerLink).toEqual({ partnerId: partner.id });
  });

  it('refuses an org-B admin removing a user who still belongs to org A, changing nothing', async () => {
    const partner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    const role = await createRole({ scope: 'organization', orgId: orgB.id, partnerId: partner.id });
    const target = await createUser({
      partnerId: partner.id,
      orgId: orgA.id,
      email: `multiorg-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToOrganization(target.id, orgA.id, role.id);
    await assignUserToOrganization(target.id, orgB.id, role.id);
    const caller = await createUser({
      partnerId: partner.id,
      orgId: orgB.id,
      email: `caller-b-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToOrganization(caller.id, orgB.id, role.id);

    activeAuthContext = {
      scope: 'organization',
      partnerId: null,
      orgId: orgB.id,
      accessibleOrgIds: [orgB.id],
      accessiblePartnerIds: null,
      userId: caller.id,
    };

    const app = await buildApp();
    const res = await app.request(`/users/${target.id}`, { method: 'DELETE' });
    expect(res.status).toBe(403);

    expect((await readUser(target.id)).status).toBe('active');
    const remaining = await getTestDb()
      .select({ orgId: organizationUsers.orgId })
      .from(organizationUsers)
      .where(eq(organizationUsers.userId, target.id));
    expect(remaining.map((r) => r.orgId).sort()).toEqual([orgA.id, orgB.id].sort());
  });
});

describe('user re-invite → resurrect tombstone (#1367)', () => {
  it('resets a neutralized tombstone to a clean invited state on re-invite', async () => {
    const partner = await createPartner();
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    // Full-access partner admin issuing the re-invite (gate requirement, #1887).
    const caller = await createUser({
      partnerId: partner.id,
      email: `caller-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToPartner(caller.id, partner.id, role.id, 'all');
    const email = `revive-${Date.now()}@example.com`;

    // Seed a tombstone directly: the state a prior delete (or the backfill
    // migration) leaves behind — disabled, no password, no membership.
    const target = await createUser({
      partnerId: partner.id,
      email,
      name: 'Old Name',
      status: 'active',
    });
    await withSystemDbAccessContext(async () =>
      db
        .update(users)
        .set({ status: 'disabled', disabledReason: 'removed', passwordHash: null })
        .where(eq(users.id, target.id)),
    );

    activeAuthContext = {
      scope: 'partner',
      partnerId: partner.id,
      orgId: null,
      accessibleOrgIds: [],
      accessiblePartnerIds: [partner.id],
      userId: caller.id,
    };

    const app = await buildApp();
    const res = await app.request('/users/invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, name: 'New Name', roleId: role.id, orgAccess: 'none' }),
    });
    expect(res.status).toBe(201);

    // Same row, resurrected cleanly so the magic-link set-password flow works
    // (accept-invite requires status='invited').
    const row = await readUser(target.id);
    expect(row.id).toBe(target.id);
    expect(row.status).toBe('invited');
    expect(row.passwordHash).toBeNull();
    expect(row.name).toBe('New Name');

    // A fresh membership was created.
    const [link] = await getTestDb()
      .select({ id: partnerUsers.id })
      .from(partnerUsers)
      .where(eq(partnerUsers.userId, target.id))
      .limit(1);
    expect(link).toBeDefined();
  });

  it('a re-invited removed account does not keep platform-admin or its verified address', async () => {
    const partner = await createPartner();
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    const caller = await createUser({
      partnerId: partner.id,
      email: `caller-${Date.now()}@example.com`,
      status: 'active',
    });
    await assignUserToPartner(caller.id, partner.id, role.id, 'all');
    const email = `returning-${Date.now()}@example.com`;

    // A removed account whose previous holder was a platform admin with a
    // verified address.
    const target = await createUser({ partnerId: partner.id, email, status: 'active' });
    await withSystemDbAccessContext(async () =>
      db
        .update(users)
        .set({
          status: 'disabled',
          disabledReason: 'removed',
          passwordHash: null,
          isPlatformAdmin: true,
          emailVerifiedAt: new Date(),
        })
        .where(eq(users.id, target.id)),
    );

    activeAuthContext = {
      scope: 'partner',
      partnerId: partner.id,
      orgId: null,
      accessibleOrgIds: [],
      accessiblePartnerIds: [partner.id],
      userId: caller.id,
    };

    const app = await buildApp();
    const res = await app.request('/users/invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, name: 'New Holder', roleId: role.id, orgAccess: 'none' }),
    });
    expect(res.status).toBe(201);

    const row = await readUser(target.id);
    expect(row.status).toBe('invited');
    expect(row.isPlatformAdmin).toBe(false);
    expect(row.emailVerifiedAt).toBeNull();
  });
});

describe('user reactivation through PATCH /users/:id', () => {
  async function seedFlaggedUser(opts: { removed: boolean }) {
    const partner = await createPartner();
    const email = `reactivated-${opts.removed ? 'removed' : 'disabled'}-${Date.now()}@example.com`;
    const target = await createUser({ partnerId: partner.id, email, status: 'active' });
    const verifiedAt = new Date();
    await withSystemDbAccessContext(async () =>
      db
        .update(users)
        .set(
          opts.removed
            ? { status: 'disabled', disabledReason: 'removed', passwordHash: null, isPlatformAdmin: true, emailVerifiedAt: verifiedAt }
            : { status: 'disabled', disabledReason: null, isPlatformAdmin: true, emailVerifiedAt: verifiedAt },
        )
        .where(eq(users.id, target.id)),
    );
    activeAuthContext = {
      scope: 'system',
      partnerId: null,
      orgId: null,
      accessibleOrgIds: null,
      accessiblePartnerIds: null,
      userId: null,
    };
    return target;
  }

  async function reactivate(id: string) {
    const app = await buildApp();
    return app.request(`/users/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
  }

  it('a reactivated removed account does not keep platform-admin or its verified address', async () => {
    const target = await seedFlaggedUser({ removed: true });
    const res = await reactivate(target.id);
    expect(res.status).toBe(200);

    const row = await readUser(target.id);
    expect(row.status).toBe('active');
    expect(row.isPlatformAdmin).toBe(false);
    expect(row.emailVerifiedAt).toBeNull();
  });

  it('setting a removed account back to invited does not keep platform-admin or its verified address', async () => {
    const target = await seedFlaggedUser({ removed: true });
    const app = await buildApp();
    const res = await app.request(`/users/${target.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'invited' }),
    });
    expect(res.status).toBe(200);

    const row = await readUser(target.id);
    expect(row.status).toBe('invited');
    expect(row.isPlatformAdmin).toBe(false);
    expect(row.emailVerifiedAt).toBeNull();
  });

  it('re-enabling a disabled account that still has its password keeps platform-admin and its verified address', async () => {
    const target = await seedFlaggedUser({ removed: false });
    const res = await reactivate(target.id);
    expect(res.status).toBe(200);

    const row = await readUser(target.id);
    expect(row.status).toBe('active');
    expect(row.isPlatformAdmin).toBe(true);
    expect(row.emailVerifiedAt).not.toBeNull();
  });
});

async function seedPasskey(userId: string) {
  await getTestDb().insert(userPasskeys).values({
    userId, credentialId: `cred-${userId}`, publicKey: 'dGVzdC1wdWJsaWMta2V5', counter: 0, deviceType: 'singleDevice', backedUp: false, name: 'stale',
  });
}

async function passkeyCount(userId: string) {
  return (await getTestDb().select({ id: userPasskeys.id }).from(userPasskeys).where(eq(userPasskeys.userId, userId))).length;
}

describe('user delete / re-invite → factors stripped (RMM-QA-166)', () => {
  it('I-7: last-membership removal neutralizes TOTP, phone and passkeys and advances both epochs', async () => {
    const partner = await createPartner();
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    const caller = await createUser({ partnerId: partner.id, email: `caller-${Date.now()}@example.com`, status: 'active' });
    await assignUserToPartner(caller.id, partner.id, role.id, 'all');
    const target = await createUser({ partnerId: partner.id, email: `factors-${Date.now()}@example.com`, status: 'active', mfaEnabled: true });
    await assignUserToPartner(target.id, partner.id, role.id);
    await getTestDb().update(users).set({ mfaMethod: 'totp', mfaSecret: 'enc:seed', mfaRecoveryCodes: ['h'], phoneNumber: '+15550100', phoneVerified: true }).where(eq(users.id, target.id));
    await seedPasskey(target.id);
    const before = await readUser(target.id);

    activeAuthContext = { scope: 'partner', partnerId: partner.id, orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partner.id], userId: caller.id };
    const app = await buildApp();
    const res = await app.request(`/users/${target.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);

    const row = await readUser(target.id);
    expect(row).toMatchObject({
      status: 'disabled', passwordHash: null,
      mfaEnabled: false, mfaMethod: null, mfaSecret: null, mfaRecoveryCodes: null, phoneNumber: null, phoneVerified: false,
    });
    expect(await passkeyCount(target.id)).toBe(0);
    expect(row.authEpoch).toBeGreaterThan(before.authEpoch);
    expect(row.mfaEpoch).toBeGreaterThan(before.mfaEpoch);
  });

  it('I-8: re-inviting a tombstone that still carries a stale passkey sweeps it before resurrection', async () => {
    const partner = await createPartner();
    const role = await createRole({ scope: 'partner', partnerId: partner.id });
    const caller = await createUser({ partnerId: partner.id, email: `caller-${Date.now()}@example.com`, status: 'active' });
    await assignUserToPartner(caller.id, partner.id, role.id, 'all');
    const email = `stale-${Date.now()}@example.com`;
    const target = await createUser({ partnerId: partner.id, email, name: 'Old Name', status: 'active' });
    // Tombstone as the pre-fix code (or the 2026-06-18 backfill) leaves it: disabled,
    // no password, no membership — but with a passkey row and a verified phone.
    await withSystemDbAccessContext(async () =>
      db.update(users).set({ status: 'disabled', disabledReason: 'removed', passwordHash: null, phoneNumber: '+15550100', phoneVerified: true }).where(eq(users.id, target.id)),
    );
    await seedPasskey(target.id);

    activeAuthContext = { scope: 'partner', partnerId: partner.id, orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [partner.id], userId: caller.id };
    const app = await buildApp();
    const res = await app.request('/users/invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, name: 'New Name', roleId: role.id, orgAccess: 'none' }),
    });
    expect(res.status).toBe(201);

    const row = await readUser(target.id);
    expect(row.status).toBe('invited');
    expect(await passkeyCount(target.id)).toBe(0);
    expect(row.phoneVerified).toBe(false);
    expect(row.phoneNumber).toBeNull();
  });
});
