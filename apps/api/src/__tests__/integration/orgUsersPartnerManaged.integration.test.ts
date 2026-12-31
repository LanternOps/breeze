/**
 * Partner-side management of an organization's members (#12683 spec D1–D5),
 * driven through the real `/orgs/:orgId/users/*` routes as breeze_app against
 * real Postgres. Only outbound mail is substituted. Proves:
 *   - a full-partner member invites into an org of their partner, with and
 *     without a site restriction, and the new account is homed in that org;
 *   - another partner's org is 404 with nothing written (RLS + canAccessOrg);
 *   - the D3 resolver refuses partner roles and another org's custom roles;
 *   - the D4 refusals: on the partner team, in another org (suspended too),
 *     already in this org;
 *   - two concurrent invites of one person into two orgs: one wins, the other
 *     gets MEMBER_OF_ANOTHER_ORG;
 *   - role change, removal and MFA reset run the shared bodies at org scope,
 *     including the account-wide refusal (assertNoMembershipOutsideScope);
 *   - the D1 re-check: a caller downgraded while the request waits on the
 *     caller's own membership row gets 409 and nothing is written;
 *   - audit rows carry actorScope 'partner' under the target org;
 *   - resend: allowed for an invite only in this org, refused otherwise;
 *   - an email held outside the partner answers like an unused one;
 *   - a caller cannot assign a role wider than their own;
 *   - a platform administrator is refused as a role, removal or MFA target;
 *   - an existing member (also a disabled SSO one) is left unchanged, and a
 *     removed account is invited again (#14847 at the partner side);
 *   - the invite acts on the account row it locked, not on an earlier read.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLogs, organizationUsers, partnerUsers, users } from '../../db/schema';
import { orgUserRoutes } from '../../routes/orgUsers';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const mail = vi.hoisted(() => ({ sendInvite: vi.fn(async () => undefined) }));
vi.mock('../../services/email', () => ({ getEmailService: () => mail }));
const writer = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });

beforeEach(() => { mail.sendInvite.mockReset(); mail.sendInvite.mockResolvedValue(undefined); });
afterAll(async () => { await writer.end({ timeout: 5 }); });

async function fixture(opts: { orgAccess?: 'all' | 'selected'; rolePermissions?: Array<{ resource: string; action: string }> } = {}) {
  const env = await setupTestEnvironment({ scope: 'partner', sessionWithSecondFactor: true, rolePermissions: opts.rolePermissions });
  if (opts.orgAccess === 'selected') {
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [env.organization.id] })
      .where(eq(partnerUsers.userId, env.user.id));
  }
  const orgA = env.organization;
  const orgB = await createOrganization({ partnerId: env.partner.id });
  const siteB = await createSite({ orgId: orgB.id });
  const otherPartner = await createPartner();
  const foreignOrg = await createOrganization({ partnerId: otherPartner.id });

  const suffix = randomUUID().slice(0, 8);
  const template = await createRole({ scope: 'organization', isSystem: true, name: `Org Template ${suffix}` });
  await grantRolePermissions(template.id, [{ resource: 'devices', action: 'read' }]);
  const templateB = await createRole({ scope: 'organization', isSystem: true, name: `Org Template B ${suffix}` });
  await grantRolePermissions(templateB.id, [{ resource: 'users', action: 'read' }]);
  const customB = await createRole({ scope: 'organization', orgId: orgB.id, partnerId: env.partner.id, name: `B custom ${suffix}` });

  const app = new Hono();
  app.route('/orgs', orgUserRoutes);
  const call = (method: string, path: string, body?: unknown) => app.request(`/orgs${path}`, {
    method,
    headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const invite = (orgId: string, body: Record<string, unknown>) => call('POST', `/${orgId}/users/invite`, {
    name: 'Synthetic invitee', roleId: template.id, ...body,
  });
  return { env, orgA, orgB, siteB, foreignOrg, template, templateB, customB, call, invite, suffix };
}

async function userByEmail(email: string) {
  const [row] = await getTestDb().select().from(users).where(eq(users.email, email)).limit(1);
  return row ?? null;
}

async function memberships(userId: string) {
  return getTestDb().select().from(organizationUsers).where(eq(organizationUsers.userId, userId));
}

async function auditRow(action: string, resourceId: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await getTestDb().select().from(auditLogs)
      .where(and(eq(auditLogs.action, action), eq(auditLogs.resourceId, resourceId))).limit(1);
    if (row) return row;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no ${action} audit row for ${resourceId}`);
}

/** A member of `orgId` only, on `roleId`. */
async function orgMember(partnerId: string, orgId: string, roleId: string, suffix: string) {
  const user = await createUser({ partnerId, orgId, email: `member-${randomUUID()}-${suffix}@example.test` });
  await assignUserToOrganization(user.id, orgId, roleId);
  return user;
}

describe('POST /orgs/:orgId/users/invite', () => {
  it('invites a new person into an org of the partner, unrestricted, homed in that org', async () => {
    const fx = await fixture();
    const email = `new-${fx.suffix}@example.test`;
    const res = await fx.invite(fx.orgA.id, { email });
    expect(res.status).toBe(201);
    const created = await userByEmail(email);
    expect(created).toMatchObject({ partnerId: fx.env.partner.id, orgId: fx.orgA.id, status: 'invited' });
    const links = await memberships(created!.id);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ orgId: fx.orgA.id, roleId: fx.template.id, siteIds: null });
    expect(mail.sendInvite).toHaveBeenCalledOnce();
    const audit = await auditRow('user.invite', created!.id);
    expect(audit.orgId).toBe(fx.orgA.id);
    expect(audit.details).toMatchObject({ actorScope: 'partner', scope: 'organization', siteIds: null });
  });

  it('stores a site restriction, and refuses an empty list or a site of another org', async () => {
    const fx = await fixture();
    const ok = await fx.invite(fx.orgA.id, { email: `sites-${fx.suffix}@example.test`, siteIds: [fx.env.site.id] });
    expect(ok.status).toBe(201);
    const created = await userByEmail(`sites-${fx.suffix}@example.test`);
    expect((await memberships(created!.id))[0]?.siteIds).toEqual([fx.env.site.id]);

    const empty = await fx.invite(fx.orgA.id, { email: `empty-${fx.suffix}@example.test`, siteIds: [] });
    expect(empty.status).toBe(400);
    const foreignSite = await fx.invite(fx.orgA.id, { email: `foreign-site-${fx.suffix}@example.test`, siteIds: [fx.siteB.id] });
    expect(foreignSite.status).toBe(400);
    expect(await userByEmail(`empty-${fx.suffix}@example.test`)).toBeNull();
    expect(await userByEmail(`foreign-site-${fx.suffix}@example.test`)).toBeNull();
  });

  it("answers 404 for another partner's org and writes nothing", async () => {
    const fx = await fixture();
    const email = `foreign-${fx.suffix}@example.test`;
    const res = await fx.invite(fx.foreignOrg.id, { email });
    expect(res.status).toBe(404);
    expect(await userByEmail(email)).toBeNull();
    const list = await fx.call('GET', `/${fx.foreignOrg.id}/users`);
    expect(list.status).toBe(404);
  });

  it("refuses a partner role and another org's custom role", async () => {
    const fx = await fixture();
    const partnerRole = await fx.invite(fx.orgA.id, { email: `pr-${fx.suffix}@example.test`, roleId: fx.env.role.id });
    expect(partnerRole.status).toBe(400);
    expect(await partnerRole.json()).toEqual({ error: 'Invalid role for this scope' });
    const otherOrgRole = await fx.invite(fx.orgA.id, { email: `or-${fx.suffix}@example.test`, roleId: fx.customB.id });
    expect(otherOrgRole.status).toBe(400);
  });

  it('refuses a full-partner caller with selected org access', async () => {
    const fx = await fixture({ orgAccess: 'selected' });
    const res = await fx.invite(fx.orgA.id, { email: `sel-${fx.suffix}@example.test` });
    expect(res.status).toBe(403);
    expect(await userByEmail(`sel-${fx.suffix}@example.test`)).toBeNull();
  });

  it('refuses someone on the partner team with PARTNER_MEMBER_USE_MOVE', async () => {
    const fx = await fixture();
    const staff = await createUser({ partnerId: fx.env.partner.id, orgId: null, email: `staff-${fx.suffix}@example.test` });
    await assignUserToPartner(staff.id, fx.env.partner.id, fx.env.role.id, 'none');
    const res = await fx.invite(fx.orgA.id, { email: staff.email });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_MEMBER_USE_MOVE' });
    expect(await memberships(staff.id)).toEqual([]);
  });

  it.each([false, true])('refuses a member of another org of the partner (suspended: %s)', async (suspended) => {
    const fx = await fixture();
    const member = await orgMember(fx.env.partner.id, fx.orgB.id, fx.customB.id, fx.suffix);
    if (suspended) {
      await getTestDb().execute(sql`UPDATE organizations SET status = 'suspended' WHERE id = ${fx.orgB.id}`);
    }
    const res = await fx.invite(fx.orgA.id, { email: member.email });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'MEMBER_OF_ANOTHER_ORG' });
    expect((await memberships(member.id)).map((m) => m.orgId)).toEqual([fx.orgB.id]);
  });

  it('keeps the existing 409 for someone already in this org', async () => {
    const fx = await fixture();
    const member = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    const res = await fx.invite(fx.orgA.id, { email: member.email });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CONFLICT', error: 'User already exists in this scope' });
  });

  it('serializes two invites of one person into two orgs: one wins, the other is MEMBER_OF_ANOTHER_ORG', async () => {
    const fx = await fixture();
    // An existing account with no membership yet (a tombstone-free, membership-less
    // row is what both invites lock), homed in neither org.
    const person = await createUser({ partnerId: fx.env.partner.id, orgId: null, email: `race-${fx.suffix}@example.test` });
    const [a, b] = await Promise.all([
      fx.invite(fx.orgA.id, { email: person.email }),
      fx.invite(fx.orgB.id, { email: person.email, roleId: fx.templateB.id }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(await loser.json()).toMatchObject({ code: 'MEMBER_OF_ANOTHER_ORG' });
    expect(await memberships(person.id)).toHaveLength(1);
  });
});

describe('invite answers (#14847 at the partner side)', () => {
  it('answers an email held outside the partner exactly like an unused one, writing nothing', async () => {
    const fx = await fixture();
    const outsider = await createUser({ orgId: fx.foreignOrg.id, partnerId: fx.foreignOrg.partnerId, email: `outsider-${fx.suffix}@example.test` });
    await assignUserToOrganization(outsider.id, fx.foreignOrg.id, fx.template.id);
    const before = await userByEmail(outsider.email);

    const held = await fx.invite(fx.orgA.id, { email: outsider.email });
    const unused = await fx.invite(fx.orgA.id, { email: `unused-${fx.suffix}@example.test` });
    expect(held.status).toBe(201);
    expect(unused.status).toBe(201);
    const heldBody = await held.json() as Record<string, unknown>;
    const unusedBody = await unused.json() as Record<string, unknown>;
    // Same keys, and the same value on every field the request does not set.
    expect(Object.keys(heldBody).sort()).toEqual(Object.keys(unusedBody).sort());
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(heldBody.id).toMatch(uuid);
    expect(unusedBody.id).toMatch(uuid);
    expect(heldBody.id).not.toBe(outsider.id);
    const { id: _heldId, email: heldEmail, ...heldRest } = heldBody;
    const { id: _unusedId, email: unusedEmail, ...unusedRest } = unusedBody;
    expect([heldEmail, unusedEmail]).toEqual([outsider.email, `unused-${fx.suffix}@example.test`]);
    expect(heldRest).toEqual(unusedRest);
    expect(heldRest).toMatchObject({ status: 'invited', inviteEmailSent: true });
    expect(await userByEmail(outsider.email)).toEqual(before);
    expect((await memberships(outsider.id)).map((m) => m.orgId)).toEqual([fx.foreignOrg.id]);
    expect(mail.sendInvite).toHaveBeenCalledTimes(1);
  });

  it('leaves a disabled SSO member of this org as it is, with the existing 409', async () => {
    const fx = await fixture();
    const sso = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    await getTestDb().update(users).set({ status: 'disabled', passwordHash: null, mfaEnabled: true, mfaSecret: 'sealed-test-secret', mfaMethod: 'totp' })
      .where(eq(users.id, sso.id));
    const before = await userByEmail(sso.email);

    const res = await fx.invite(fx.orgA.id, { email: sso.email });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CONFLICT', error: 'User already exists in this scope' });
    expect(await userByEmail(sso.email)).toEqual(before);
  });

  it('answers a disabled, passwordless member of another tenant like an unused email', async () => {
    const fx = await fixture();
    const other = await createUser({ orgId: fx.foreignOrg.id, partnerId: fx.foreignOrg.partnerId, email: `other-sso-${fx.suffix}@example.test` });
    await assignUserToOrganization(other.id, fx.foreignOrg.id, fx.template.id);
    await getTestDb().update(users).set({ status: 'disabled', passwordHash: null }).where(eq(users.id, other.id));
    const before = await userByEmail(other.email);

    const res = await fx.invite(fx.orgA.id, { email: other.email });
    expect(res.status).toBe(201);
    expect((await res.json()).id).not.toBe(other.id);
    expect(await userByEmail(other.email)).toEqual(before);
    expect((await memberships(other.id)).map((m) => m.orgId)).toEqual([fx.foreignOrg.id]);
  });

  it('invites a removed account again, as a clean invited account in this org', async () => {
    const fx = await fixture();
    const removed = await createUser({ partnerId: fx.env.partner.id, orgId: null, email: `removed-${fx.suffix}@example.test` });
    await getTestDb().update(users).set({ status: 'disabled', passwordHash: null, isPlatformAdmin: false }).where(eq(users.id, removed.id));

    const res = await fx.invite(fx.orgA.id, { email: removed.email });
    expect(res.status).toBe(201);
    const after = await userByEmail(removed.email);
    expect(after).toMatchObject({ id: removed.id, status: 'invited', orgId: fx.orgA.id, partnerId: fx.env.partner.id });
    expect((await memberships(removed.id)).map((m) => m.orgId)).toEqual([fx.orgA.id]);
  });
});

describe('resend invite from the partner side', () => {
  it('resends an invite whose only membership is this org', async () => {
    const fx = await fixture();
    const email = `resend-${fx.suffix}@example.test`;
    expect((await fx.invite(fx.orgA.id, { email })).status).toBe(201);
    const invitee = await userByEmail(email);

    const res = await fx.call('POST', `/${fx.orgA.id}/users/${invitee!.id}/resend-invite`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true });
    expect(mail.sendInvite).toHaveBeenCalledTimes(2);
    expect((await auditRow('user.invite.resend', invitee!.id)).details).toMatchObject({ actorScope: 'partner' });
  });

  it('refuses an account that is not invited, and an invite that also holds another org', async () => {
    const fx = await fixture();
    const active = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    const notInvited = await fx.call('POST', `/${fx.orgA.id}/users/${active.id}/resend-invite`);
    expect(notInvited.status).toBe(400);

    const twoOrgs = await createUser({ partnerId: fx.env.partner.id, orgId: fx.orgA.id, status: 'invited', email: `resend-two-${fx.suffix}@example.test` });
    await assignUserToOrganization(twoOrgs.id, fx.orgA.id, fx.template.id);
    await assignUserToOrganization(twoOrgs.id, fx.orgB.id, fx.customB.id);
    const outside = await fx.call('POST', `/${fx.orgA.id}/users/${twoOrgs.id}/resend-invite`);
    expect(outside.status).toBe(403);
    expect(mail.sendInvite).not.toHaveBeenCalled();
  });
});

describe('caller ceiling and platform administrators', () => {
  const NARROW = [
    { resource: 'users', action: 'read' },
    { resource: 'users', action: 'invite' },
    { resource: 'users', action: 'write' },
    { resource: 'users', action: 'delete' },
    { resource: 'devices', action: 'read' },
  ];

  it('refuses to assign a role that carries a permission the caller lacks', async () => {
    const fx = await fixture({ rolePermissions: NARROW });
    const wide = await createRole({ scope: 'organization', isSystem: true, name: `Wide ${fx.suffix}` });
    await grantRolePermissions(wide.id, [{ resource: 'devices', action: 'read' }, { resource: 'scripts', action: 'execute' }]);
    const email = `ceiling-${fx.suffix}@example.test`;

    const invite = await fx.invite(fx.orgA.id, { email, roleId: wide.id });
    expect(invite.status).toBe(403);
    expect(await userByEmail(email)).toBeNull();

    const member = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    const role = await fx.call('POST', `/${fx.orgA.id}/users/${member.id}/role`, { roleId: wide.id });
    expect(role.status).toBe(403);
    expect((await memberships(member.id))[0]?.roleId).toBe(fx.template.id);
  });

  it('refuses a platform administrator as the target of a role change, a removal and an MFA reset', async () => {
    const fx = await fixture();
    const admin = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    await getTestDb().update(users).set({ isPlatformAdmin: true, mfaEnabled: true, mfaSecret: 'sealed-test-secret', mfaMethod: 'totp' })
      .where(eq(users.id, admin.id));

    const role = await fx.call('POST', `/${fx.orgA.id}/users/${admin.id}/role`, { roleId: fx.templateB.id });
    const removed = await fx.call('DELETE', `/${fx.orgA.id}/users/${admin.id}`);
    const reset = await fx.call('POST', `/${fx.orgA.id}/users/${admin.id}/mfa/reset`);
    expect([role.status, removed.status, reset.status]).toEqual([403, 403, 403]);
    expect((await memberships(admin.id)).map((m) => m.roleId)).toEqual([fx.template.id]);
    expect(await userByEmail(admin.email)).toMatchObject({ isPlatformAdmin: true, mfaEnabled: true, status: 'active' });
  });
});

describe('managing an org member from the partner side (D5)', () => {
  it('lists, re-roles, resets MFA and removes a member whose only membership is this org', async () => {
    const fx = await fixture();
    const member = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);

    const list = await fx.call('GET', `/${fx.orgA.id}/users`);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { data: Array<{ id: string }> }).data.map((u) => u.id)).toContain(member.id);

    const role = await fx.call('POST', `/${fx.orgA.id}/users/${member.id}/role`, { roleId: fx.templateB.id });
    expect(role.status).toBe(200);
    expect((await memberships(member.id))[0]?.roleId).toBe(fx.templateB.id);
    const roleAudit = await auditRow('user.role.assign', member.id);
    expect(roleAudit.orgId).toBe(fx.orgA.id);
    expect(roleAudit.details).toMatchObject({
      actorScope: 'partner',
      roleId: fx.templateB.id,
      previousRoleId: fx.template.id,
      previousRoleName: fx.template.name,
    });

    await getTestDb().update(users).set({ mfaEnabled: true, mfaSecret: 'sealed-test-secret', mfaMethod: 'totp' })
      .where(eq(users.id, member.id));
    const reset = await fx.call('POST', `/${fx.orgA.id}/users/${member.id}/mfa/reset`);
    expect(reset.status).toBe(200);
    expect((await userByEmail(member.email))?.mfaEnabled).toBe(false);
    expect((await auditRow('user.mfa_reset', member.id)).details).toMatchObject({ actorScope: 'partner' });

    const removed = await fx.call('DELETE', `/${fx.orgA.id}/users/${member.id}`);
    expect(removed.status).toBe(200);
    expect(await memberships(member.id)).toEqual([]);
    expect((await auditRow('user.remove', member.id)).details).toMatchObject({ actorScope: 'partner', scope: 'organization' });
  });

  it('refuses account-wide actions on someone who also belongs to another org or the partner team', async () => {
    const fx = await fixture();
    const twoOrgs = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    await assignUserToOrganization(twoOrgs.id, fx.orgB.id, fx.customB.id);
    const staff = await createUser({ partnerId: fx.env.partner.id, orgId: fx.orgA.id, email: `staff-org-${fx.suffix}@example.test` });
    await assignUserToOrganization(staff.id, fx.orgA.id, fx.template.id);
    await assignUserToPartner(staff.id, fx.env.partner.id, fx.env.role.id, 'none');

    for (const target of [twoOrgs, staff]) {
      const role = await fx.call('POST', `/${fx.orgA.id}/users/${target.id}/role`, { roleId: fx.templateB.id });
      expect(role.status).toBe(403);
      const removed = await fx.call('DELETE', `/${fx.orgA.id}/users/${target.id}`);
      expect(removed.status).toBe(403);
      const orgAMembership = (await memberships(target.id)).find((m) => m.orgId === fx.orgA.id);
      expect(orgAMembership?.roleId).toBe(fx.template.id);
    }
  });

  it('answers 404 for a user with no membership in this org', async () => {
    const fx = await fixture();
    const elsewhere = await orgMember(fx.env.partner.id, fx.orgB.id, fx.customB.id, fx.suffix);
    const res = await fx.call('DELETE', `/${fx.orgA.id}/users/${elsewhere.id}`);
    expect(res.status).toBe(404);
  });
});

describe('D1 re-check under lock', () => {
  async function blockedBy(pid: number) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await getTestDb().execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active'
          AND ${pid} = ANY(pg_blocking_pids(pid))
      `);
      if (rows[0]?.waiting) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the request never waited on the caller membership lock');
  }

  it('acts on the account row it locked: a removal that commits while the invite waits is not overwritten', async () => {
    const fx = await fixture();
    // Removed from orgB while a partner admin invites them into orgA (the
    // removal disables the account because orgB was its last membership).
    const person = await orgMember(fx.env.partner.id, fx.orgB.id, fx.customB.id, fx.suffix);
    const pid = (await writer<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`)[0]!.pid;

    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
    const removal = writer.begin(async (tx) => {
      await tx`SELECT 1 FROM users WHERE id = ${person.id} FOR UPDATE`;
      locked();
      await released;
      await tx`DELETE FROM organization_users WHERE user_id = ${person.id}`;
      await tx`UPDATE users SET status = 'disabled', password_hash = NULL WHERE id = ${person.id}`;
    });
    await lockHeld;
    const request = fx.invite(fx.orgA.id, { email: person.email });
    try {
      await blockedBy(pid);
    } finally {
      release();
    }
    await removal;
    const res = await request;

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CONFLICT' });
    expect(await memberships(person.id)).toEqual([]);
    expect(await userByEmail(person.email)).toMatchObject({ status: 'disabled', passwordHash: null });

    // Asked again, the invite sweeps the removed account and re-invites it.
    const retry = await fx.invite(fx.orgA.id, { email: person.email });
    expect(retry.status).toBe(201);
    expect(await userByEmail(person.email)).toMatchObject({ id: person.id, status: 'invited', orgId: fx.orgA.id });
  });

  it.each(['remove', 'invite'] as const)('%s: a caller downgraded mid-request gets 409 and nothing is written', async (kind) => {
    const fx = await fixture();
    const member = await orgMember(fx.env.partner.id, fx.orgA.id, fx.template.id, fx.suffix);
    const email = `d1-${fx.suffix}@example.test`;
    const pid = (await writer<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`)[0]!.pid;

    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
    const downgrade = writer.begin(async (tx) => {
      await tx`SELECT 1 FROM partner_users WHERE user_id = ${fx.env.user.id} FOR UPDATE`;
      locked();
      await released;
      await tx`UPDATE partner_users SET org_access = 'selected', org_ids = ARRAY[${fx.orgA.id}]::uuid[]
        WHERE user_id = ${fx.env.user.id}`;
    });
    await lockHeld;
    const request = kind === 'remove'
      ? fx.call('DELETE', `/${fx.orgA.id}/users/${member.id}`)
      : fx.invite(fx.orgA.id, { email });
    try {
      await blockedBy(pid);
    } finally {
      release();
    }
    await downgrade;
    const res = await request;
    expect(res.status).toBe(409);
    if (kind === 'remove') {
      expect(await memberships(member.id)).toHaveLength(1);
    } else {
      expect(await userByEmail(email)).toBeNull();
    }
  });
});
