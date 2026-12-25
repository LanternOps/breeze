/**
 * Moving a partner team member into an organization (#12683 spec D6), driven
 * through the real `POST /users/:id/move-to-org` route as breeze_app against
 * real Postgres and Redis. Proves:
 *   - a valid move: the exact row state (one org membership, no partner
 *     membership, users.org_id, auth_epoch + 1), refresh families revoked
 *     with `moved-to-org`, the person's human API keys revoked on every org of
 *     the partner and on no other partner's org, an org service-principal key
 *     left live and listed, the audit rows on their axes, and the caller
 *     still holding a full-access membership;
 *   - the grant is bound to the role and gone after the move, and a grant
 *     consumed elsewhere while the move waits gets 403 with nothing written;
 *   - refusals write nothing and record one partner-axis refused row, except
 *     the grant-less first request of a step-up flow;
 *   - the locked re-check: a target re-roled or added to an org, a caller who
 *     loses full access and an org that stops being active, each while the
 *     move waits on the row being changed, get 409 and nothing is written;
 *   - lock order: A moving B while B moves A, a move racing a D4 invite of the
 *     same person, and a move against a removal, org-access update, role change
 *     and admin MFA reset of either person, end with one outcome per request,
 *     no deadlock and no 500;
 *   - after commit: the audit rows are saved while the ticket re-check is still
 *     running, and each ticket is re-checked in its own transaction.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiKeys,
  auditLogs,
  organizationUsers,
  partnerServicePrincipals,
  partnerUsers,
  refreshTokenFamilies,
  servicePrincipals,
  ssoProviders,
  tickets,
  users,
} from '../../db/schema';
import { userMoveToOrgRoutes } from '../../routes/userMoveToOrg';
import { orgUserRoutes } from '../../routes/orgUsers';
import { userRoutes } from '../../routes/users';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import {
  consumeStepUpGrant,
  mintStepUpGrant,
  userMoveOrgResourceDigest,
  validateStepUpGrant,
  type StepUpGrantBinding,
} from '../../services/mfaStepUpGrant';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const twoFa = vi.hoisted(() => ({ on: true }));
vi.mock('../../routes/auth/schemas', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../routes/auth/schemas')>();
  return { ...actual, get ENABLE_2FA() { return twoFa.on; } };
});
const mail = vi.hoisted(() => ({ sendInvite: vi.fn(async () => undefined) }));
vi.mock('../../services/email', () => ({ getEmailService: () => mail }));

const writer = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => undefined });
afterAll(async () => { await writer.end({ timeout: 5 }); });
beforeEach(() => { twoFa.on = true; });

const app = new Hono();
app.route('/users', userMoveToOrgRoutes);
app.route('/users', userRoutes);
app.route('/orgs', orgUserRoutes);

interface Session { userId: string; sid: string; token: string }

async function sessionFor(user: { id: string; email: string }, partnerId: string, roleId: string): Promise<Session> {
  const sid = randomUUID();
  const payload: Omit<TokenPayload, 'type'> = {
    sub: user.id, email: user.email, roleId, orgId: null, partnerId, scope: 'partner',
    mfa: true, mfa_src: 'factor', aep: 1, mep: 1, sid,
  };
  return { userId: user.id, sid, token: await createAccessToken(payload) };
}

function call(session: Session, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface MoveResource { userId: string; orgId: string; roleId: string; siteIds?: string[] | null }

function bindingFor(session: Session, resource: MoveResource): StepUpGrantBinding {
  return {
    userId: session.userId, operation: 'user_move_org', authEpoch: 1, mfaEpoch: 1, sid: session.sid,
    resourceDigest: userMoveOrgResourceDigest(resource),
  };
}

async function grantFor(session: Session, resource: MoveResource) {
  const grant = await mintStepUpGrant(bindingFor(session, resource));
  if (!grant) throw new Error('grant mint failed (Redis?)');
  return grant;
}

async function fixture() {
  // Explicit permissions, not the default wildcard: the rank check lets nobody
  // but a system caller manage a holder of `*`, and the concurrency tests need
  // two admins who can act on each other.
  const env = await setupTestEnvironment({
    scope: 'partner', sessionWithSecondFactor: true,
    rolePermissions: [
      { resource: 'users', action: 'read' }, { resource: 'users', action: 'write' },
      { resource: 'users', action: 'invite' }, { resource: 'users', action: 'delete' },
      { resource: 'devices', action: 'read' },
    ],
  });
  const partnerId = env.partner.id;
  const orgA = env.organization;
  const orgB = await createOrganization({ partnerId });
  const otherPartner = await createPartner();
  const foreignOrg = await createOrganization({ partnerId: otherPartner.id });
  const suffix = randomUUID().slice(0, 8);

  const technician = await createRole({ scope: 'partner', partnerId, name: `Technician ${suffix}` });
  await grantRolePermissions(technician.id, [{ resource: 'devices', action: 'read' }]);
  const otherRole = await createRole({ scope: 'partner', partnerId, name: `Other ${suffix}` });
  const orgRole = await createRole({ scope: 'organization', isSystem: true, name: `Org Template ${suffix}` });
  await grantRolePermissions(orgRole.id, [{ resource: 'devices', action: 'read' }]);
  const orgRole2 = await createRole({ scope: 'organization', isSystem: true, name: `Org Template 2 ${suffix}` });
  await grantRolePermissions(orgRole2.id, [{ resource: 'users', action: 'read' }]);

  const target = await createUser({ partnerId, orgId: null, email: `target-${suffix}@example.test` });
  await assignUserToPartner(target.id, partnerId, technician.id, 'selected');
  await getTestDb().update(partnerUsers).set({ orgIds: [orgA.id, orgB.id] }).where(eq(partnerUsers.userId, target.id));

  const caller = await sessionFor(env.user, partnerId, env.role.id);
  return { env, partnerId, orgA, orgB, foreignOrg, otherPartner, technician, otherRole, orgRole, orgRole2, target, caller, suffix };
}

type Fx = Awaited<ReturnType<typeof fixture>>;

async function snapshot(userId: string) {
  const db = getTestDb();
  const [account] = await db.select().from(users).where(eq(users.id, userId));
  return {
    account,
    partner: await db.select().from(partnerUsers).where(eq(partnerUsers.userId, userId)),
    orgs: await db.select().from(organizationUsers).where(eq(organizationUsers.userId, userId)),
    families: await db.select().from(refreshTokenFamilies).where(eq(refreshTokenFamilies.userId, userId)),
    keys: await db.select().from(apiKeys).where(eq(apiKeys.createdBy, userId)),
  };
}

async function addFamily(userId: string) {
  await getTestDb().insert(refreshTokenFamilies).values({
    familyId: randomUUID(), userId, absoluteExpiresAt: new Date(Date.now() + 86_400_000),
  } as typeof refreshTokenFamilies.$inferInsert);
}

async function addKey(userId: string, orgId: string, extra: Partial<typeof apiKeys.$inferInsert> = {}) {
  const [key] = await getTestDb().insert(apiKeys).values({
    orgId, name: `key-${randomUUID().slice(0, 6)}`, keyHash: randomUUID(), keyPrefix: `brz_${randomUUID().slice(0, 6)}`,
    createdBy: userId, ...extra,
  }).returning();
  return key!;
}

async function auditRows(action: string, resourceId: string, wait = true) {
  const deadline = Date.now() + (wait ? 5_000 : 300);
  let rows: Array<typeof auditLogs.$inferSelect> = [];
  while (Date.now() < deadline) {
    rows = await getTestDb().select().from(auditLogs)
      .where(and(eq(auditLogs.action, action), eq(auditLogs.resourceId, resourceId)));
    if (rows.length > 0 && wait) return rows;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (wait) throw new Error(`no ${action} audit row for ${resourceId}`);
  return rows;
}

async function moveWithGrant(fx: Fx, body: { orgId: string; roleId: string; siteIds?: string[] }, session = fx.caller, userId = fx.target.id) {
  const stepUpGrant = await grantFor(session, { userId, ...body });
  return call(session, 'POST', `/users/${userId}/move-to-org`, { ...body, stepUpGrant });
}

describe('POST /users/:id/move-to-org: a valid move', () => {
  it('swaps the membership, signs the person out, revokes their human keys on the partner only, and audits both axes', async () => {
    const fx = await fixture();
    await addFamily(fx.target.id);
    const keyA = await addKey(fx.target.id, fx.orgA.id);
    const keyB = await addKey(fx.target.id, fx.orgB.id);
    const foreignKey = await addKey(fx.target.id, fx.foreignOrg.id);
    const [orgPrincipal] = await getTestDb().insert(servicePrincipals).values({
      orgId: fx.orgB.id, name: `sp-${fx.suffix}`, createdBy: fx.env.user.id,
    }).returning();
    const spKey = await addKey(fx.target.id, fx.orgB.id, { principalType: 'service', principalId: orgPrincipal!.id });
    const before = await snapshot(fx.target.id);

    const res = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: fx.target.id, orgId: fx.orgA.id, roleId: fx.orgRole.id, siteIds: null });

    const after = await snapshot(fx.target.id);
    expect(after.partner).toEqual([]);
    expect(after.orgs).toHaveLength(1);
    expect(after.orgs[0]).toMatchObject({ orgId: fx.orgA.id, roleId: fx.orgRole.id, siteIds: null, deviceGroupIds: null });
    expect(after.account).toMatchObject({ orgId: fx.orgA.id, partnerId: fx.partnerId, status: 'active' });
    expect(after.account!.authEpoch).toBe(before.account!.authEpoch + 1);
    expect(after.account!.mfaEpoch).toBe(before.account!.mfaEpoch);
    expect(after.account!.passwordHash).toBe(before.account!.passwordHash);
    expect(after.families).toHaveLength(1);
    expect(after.families[0]).toMatchObject({ revokedReason: 'moved-to-org' });
    expect(after.families[0]!.revokedAt).not.toBeNull();
    const status = Object.fromEntries(after.keys.map((k) => [k.id, k.status]));
    expect(status).toEqual({ [keyA.id]: 'revoked', [keyB.id]: 'revoked', [foreignKey.id]: 'active', [spKey.id]: 'active' });

    // The caller keeps a full-access membership (no last-admin refusal needed).
    const [callerMembership] = await getTestDb().select().from(partnerUsers).where(eq(partnerUsers.userId, fx.env.user.id));
    expect(callerMembership).toMatchObject({ partnerId: fx.partnerId, orgAccess: 'all' });

    const [source] = await auditRows('user.move_to_org.source', fx.target.id);
    const [target] = await auditRows('user.move_to_org.target', fx.target.id);
    expect(source).toMatchObject({ orgId: null, partnerId: fx.partnerId, actorId: fx.env.user.id });
    expect(target!.orgId).toBe(fx.orgA.id);
    const sourceDetails = source!.details as Record<string, unknown>;
    const targetDetails = target!.details as Record<string, unknown>;
    expect(targetDetails.moveId).toBe(sourceDetails.moveId);
    expect(sourceDetails).toMatchObject({
      stepUp: 'grant',
      previousPartnerRoleId: fx.technician.id,
      previousOrgAccess: 'selected',
      previousOrgIds: [fx.orgA.id, fx.orgB.id],
      liveServicePrincipalKeys: [{ id: spKey.id, orgId: fx.orgB.id, principalId: orgPrincipal!.id, keyPrefix: spKey.keyPrefix }],
    });
    expect((sourceDetails.revokedApiKeys as Array<{ id: string }>).map((k) => k.id).sort()).toEqual([keyA.id, keyB.id].sort());
    expect(targetDetails.revokedApiKeyCount).toBe(1);
    expect(JSON.stringify(targetDetails)).not.toContain(fx.orgB.id);

    for (const key of [keyA, keyB]) {
      const [row] = await auditRows('api_key.revoke', key.id);
      expect(row!.orgId).toBe(key.orgId);
      expect(row!.details).toMatchObject({ reason: 'moved-to-org', moveId: sourceDetails.moveId });
    }
    expect(await auditRows('api_key.revoke', foreignKey.id, false)).toEqual([]);
  });

  it('stores a site restriction, and the grant is gone after the move', async () => {
    const fx = await fixture();
    const body = { orgId: fx.orgA.id, roleId: fx.orgRole.id, siteIds: [fx.env.site.id] };
    const stepUpGrant = await grantFor(fx.caller, { userId: fx.target.id, ...body });
    const first = await call(fx.caller, 'POST', `/users/${fx.target.id}/move-to-org`, { ...body, stepUpGrant });
    expect(first.status).toBe(200);
    expect((await snapshot(fx.target.id)).orgs[0]?.siteIds).toEqual([fx.env.site.id]);

    expect(await validateStepUpGrant(stepUpGrant, bindingFor(fx.caller, { userId: fx.target.id, ...body }))).toBe(false);
    // A replay stops earlier: the person is no longer on the team.
    const replay = await call(fx.caller, 'POST', `/users/${fx.target.id}/move-to-org`, { ...body, stepUpGrant });
    expect(replay.status).toBe(404);
  });

  it('with ENABLE_2FA off, needs no grant and records disabled_2fa', async () => {
    twoFa.on = false;
    const fx = await fixture();
    const res = await call(fx.caller, 'POST', `/users/${fx.target.id}/move-to-org`, { orgId: fx.orgB.id, roleId: fx.orgRole.id });
    expect(res.status).toBe(200);
    const [source] = await auditRows('user.move_to_org.source', fx.target.id);
    expect((source!.details as Record<string, unknown>).stepUp).toBe('disabled_2fa');
  });
});

describe('POST /users/:id/move-to-org: refusals write nothing', () => {
  async function expectUnchanged(fx: Fx, before: Awaited<ReturnType<typeof snapshot>>) {
    expect(await snapshot(fx.target.id)).toEqual(before);
  }

  it('asks for a step-up grant with no refused row, and refuses a grant bound to another role with one', async () => {
    const fx = await fixture();
    const before = await snapshot(fx.target.id);
    const none = await call(fx.caller, 'POST', `/users/${fx.target.id}/move-to-org`, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(none.status).toBe(403);
    expect(await none.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(await auditRows('user.move_to_org.refused', fx.target.id, false)).toEqual([]);

    const stepUpGrant = await grantFor(fx.caller, { userId: fx.target.id, orgId: fx.orgA.id, roleId: fx.orgRole2.id });
    const wrong = await call(fx.caller, 'POST', `/users/${fx.target.id}/move-to-org`, { orgId: fx.orgA.id, roleId: fx.orgRole.id, stepUpGrant });
    expect(wrong.status).toBe(403);
    const [refused] = await auditRows('user.move_to_org.refused', fx.target.id);
    expect(refused).toMatchObject({ orgId: null, partnerId: fx.partnerId });
    expect(refused!.details).toMatchObject({ code: 'step_up_refused', phase: 'precheck', orgId: fx.orgA.id });
    await expectUnchanged(fx, before);
  });

  it.each([
    {
      refusal: '3: a platform administrator', status: 403, code: 'USER_MOVE_PLATFORM_ADMIN', reason: 'platform_admin',
      arrange: (fx: Fx) => getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, fx.target.id)),
    },
    {
      refusal: '4: a second partner membership', status: 409, code: 'USER_MOVE_OTHER_PARTNER', reason: 'other_partner',
      arrange: async (fx: Fx) => {
        const role = await createRole({ scope: 'partner', partnerId: fx.otherPartner.id, name: `Elsewhere ${fx.suffix}` });
        await assignUserToPartner(fx.target.id, fx.otherPartner.id, role.id, 'none');
      },
    },
    {
      refusal: '5: an account homed under another partner', status: 409, code: 'USER_MOVE_PARTNER_MISMATCH', reason: 'partner_mismatch',
      arrange: (fx: Fx) => getTestDb().update(users).set({ partnerId: fx.otherPartner.id }).where(eq(users.id, fx.target.id)),
    },
    {
      refusal: '8: an account that is not active', status: 409, code: 'USER_MOVE_NOT_ACTIVE', reason: 'not_active',
      arrange: (fx: Fx) => getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, fx.target.id)),
    },
  ].map((c) => [c.refusal, c] as const))('refusal %s', async (_name, { arrange, status, code, reason }) => {
    const fx = await fixture();
    await addFamily(fx.target.id);
    await addKey(fx.target.id, fx.orgA.id);
    await arrange(fx);
    const before = await snapshot(fx.target.id);
    const res = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(res.status).toBe(status);
    const body = await res.json() as Record<string, unknown>;
    expect(body.code).toBe(code);
    expect(JSON.stringify(body)).not.toContain(fx.otherPartner.id);
    await expectUnchanged(fx, before);
    expect((await auditRows('user.move_to_org.refused', fx.target.id))[0]!.details).toMatchObject({ code: reason, phase: 'precheck' });
  });

  it('refusal 7: lists the active partner service principals the person owns', async () => {
    const fx = await fixture();
    const [principal] = await getTestDb().insert(partnerServicePrincipals).values({
      partnerId: fx.partnerId, name: `owned-${fx.suffix}`, scopes: ['ai:read'], createdBy: fx.target.id, updatedBy: fx.target.id,
    }).returning();
    const before = await snapshot(fx.target.id);
    const res = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: 'USER_MOVE_OWNS_SERVICE_PRINCIPALS',
      servicePrincipals: [{ id: principal!.id, name: principal!.name }],
    });
    await expectUnchanged(fx, before);
    expect((await auditRows('user.move_to_org.refused', fx.target.id))[0]!.details).toMatchObject({ code: 'owns_service_principals' });
  });

  it('refusal 6: an org membership, listed by the partner\'s org ids; 4: another partner\'s org, with no ids', async () => {
    const fx = await fixture();
    await getTestDb().insert(organizationUsers).values({ orgId: fx.orgB.id, userId: fx.target.id, roleId: fx.orgRole.id });
    const res = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'USER_MOVE_HAS_ORG_MEMBERSHIP', orgIds: [fx.orgB.id] });

    await getTestDb().insert(organizationUsers).values({ orgId: fx.foreignOrg.id, userId: fx.target.id, roleId: fx.orgRole.id });
    const foreign = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(foreign.status).toBe(409);
    const body = await foreign.json() as Record<string, unknown>;
    expect(body.code).toBe('USER_MOVE_OTHER_PARTNER');
    expect(JSON.stringify(body)).not.toContain(fx.foreignOrg.id);
    expect((await snapshot(fx.target.id)).partner).toHaveLength(1);
  });

  it('refusal 9: no password and no active SSO provider in the org', async () => {
    const fx = await fixture();
    await getTestDb().update(users).set({ passwordHash: null }).where(eq(users.id, fx.target.id));
    const before = await snapshot(fx.target.id);
    const res = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'USER_MOVE_NO_SIGN_IN' });
    await expectUnchanged(fx, before);
  });

  it("refusal 9 answers the same for another partner's org whatever its SSO configuration", async () => {
    const fx = await fixture();
    await getTestDb().update(users).set({ passwordHash: null }).where(eq(users.id, fx.target.id));
    const before = await snapshot(fx.target.id);
    const withoutSso = await moveWithGrant(fx, { orgId: fx.foreignOrg.id, roleId: fx.orgRole.id });
    await getTestDb().insert(ssoProviders).values({
      orgId: fx.foreignOrg.id, name: `Foreign SSO ${fx.suffix}`, type: 'oidc', status: 'active',
    });
    const withSso = await moveWithGrant(fx, { orgId: fx.foreignOrg.id, roleId: fx.orgRole.id });
    expect([withoutSso.status, withSso.status]).toEqual([409, 409]);
    expect(await withSso.json()).toEqual(await withoutSso.json());
    await expectUnchanged(fx, before);

    // An active provider in an org of the caller's partner satisfies it.
    await getTestDb().insert(ssoProviders).values({
      orgId: fx.orgA.id, name: `Own SSO ${fx.suffix}`, type: 'oidc', status: 'active',
    });
    const own = await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    expect(own.status).toBe(200);
  });

  it("refusal 11 and 12: another partner's org is 404, a partner role is 400", async () => {
    const fx = await fixture();
    const before = await snapshot(fx.target.id);
    expect((await moveWithGrant(fx, { orgId: fx.foreignOrg.id, roleId: fx.orgRole.id })).status).toBe(404);
    expect((await moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.technician.id })).status).toBe(400);
    await expectUnchanged(fx, before);
  });
});

describe('POST /users/:id/move-to-org: concurrency', () => {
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
    throw new Error('the move never waited on the held lock');
  }

  type WriterTx = postgres.TransactionSql;

  /**
   * Holds a row lock, starts a request that has to wait for it, then commits
   * `change` and returns the request's answer: `change` lands after the
   * pre-checks and before the locked re-check.
   */
  async function changeWhileWaiting(opts: {
    hold: (tx: WriterTx) => Promise<unknown>;
    change: (tx: WriterTx) => Promise<unknown>;
    request: () => Promise<Response>;
  }): Promise<Response> {
    const pid = (await writer<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`)[0]!.pid;
    let request!: Promise<Response>;
    await writer.begin(async (tx) => {
      await opts.hold(tx);
      request = opts.request();
      // A failure below must not leave the request's own rejection unhandled.
      request.catch(() => undefined);
      await blockedBy(pid);
      await opts.change(tx);
    });
    return request;
  }

  it('a target re-roled while the move waits on their membership gets 409, nothing written', async () => {
    const fx = await fixture();
    const before = await snapshot(fx.target.id);
    const res = await changeWhileWaiting({
      hold: (tx) => tx`SELECT 1 FROM partner_users WHERE user_id = ${fx.target.id} FOR UPDATE`,
      change: (tx) => tx`UPDATE partner_users SET role_id = ${fx.otherRole.id} WHERE user_id = ${fx.target.id}`,
      request: () => moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id }),
    });
    expect(res.status).toBe(409);
    const after = await snapshot(fx.target.id);
    expect(after.orgs).toEqual([]);
    expect(after.partner[0]?.roleId).toBe(fx.otherRole.id);
    // The re-role's own trigger touches the users row; the move did not.
    expect(after.account).toMatchObject({ orgId: before.account!.orgId, authEpoch: before.account!.authEpoch });
    expect(after.families).toEqual(before.families);
    expect((await auditRows('user.move_to_org.refused', fx.target.id))[0]!.details).toMatchObject({ code: 'changed', phase: 'locked' });
  });

  it.each([
    {
      // Only the second assertMoveTargetEligible call sees this one.
      name: 'the person is added to an org', code: 'USER_MOVE_HAS_ORG_MEMBERSHIP', reason: 'organization_member', joinsOrgB: true,
      hold: (fx: Fx) => (tx: WriterTx) => tx`SELECT 1 FROM partner_users WHERE user_id = ${fx.target.id} FOR UPDATE`,
      change: (fx: Fx) => (tx: WriterTx) => tx`
        INSERT INTO organization_users (org_id, user_id, role_id) VALUES (${fx.orgB.id}, ${fx.target.id}, ${fx.orgRole.id})`,
    },
    {
      name: 'the caller loses full access', code: 'CONFLICT', reason: 'changed', joinsOrgB: false,
      hold: (fx: Fx) => (tx: WriterTx) => tx`SELECT 1 FROM partner_users WHERE user_id = ${fx.caller.userId} FOR UPDATE`,
      change: (fx: Fx) => (tx: WriterTx) => tx`
        UPDATE partner_users SET org_access = 'selected', org_ids = ARRAY[${fx.orgA.id}]::uuid[] WHERE user_id = ${fx.caller.userId}`,
    },
    {
      name: 'the org stops being active', code: 'CONFLICT', reason: 'org_unavailable', joinsOrgB: false,
      hold: (fx: Fx) => (tx: WriterTx) => tx`SELECT 1 FROM organizations WHERE id = ${fx.orgA.id} FOR NO KEY UPDATE`,
      change: (fx: Fx) => (tx: WriterTx) => tx`UPDATE organizations SET status = 'suspended' WHERE id = ${fx.orgA.id}`,
    },
  ].map((c) => [c.name, c] as const))('%s while the move waits: 409 from the locked re-check, nothing written', async (_name, { hold, change, code, reason, joinsOrgB }) => {
    const fx = await fixture();
    await addFamily(fx.target.id);
    await addKey(fx.target.id, fx.orgA.id);
    const before = await snapshot(fx.target.id);
    const res = await changeWhileWaiting({
      hold: hold(fx),
      change: change(fx),
      request: () => moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code });
    const after = await snapshot(fx.target.id);
    expect(after.orgs.map((m) => m.orgId)).toEqual(joinsOrgB ? [fx.orgB.id] : []);
    expect(after.partner).toEqual(before.partner);
    expect(after.account).toMatchObject({ orgId: before.account!.orgId, authEpoch: before.account!.authEpoch });
    expect(after.families).toEqual(before.families);
    expect(after.keys).toEqual(before.keys);
    expect((await auditRows('user.move_to_org.refused', fx.target.id))[0]!.details).toMatchObject({ code: reason, phase: 'locked' });
  });

  it('the grant is consumed elsewhere while the move waits: 403, nothing written', async () => {
    const fx = await fixture();
    await addFamily(fx.target.id);
    await addKey(fx.target.id, fx.orgA.id);
    const before = await snapshot(fx.target.id);
    const body = { orgId: fx.orgA.id, roleId: fx.orgRole.id };
    const resource = { userId: fx.target.id, ...body };
    const stepUpGrant = await grantFor(fx.caller, resource);
    const res = await changeWhileWaiting({
      hold: (tx) => tx`SELECT 1 FROM partner_users WHERE user_id = ${fx.target.id} FOR UPDATE`,
      // The move validated the grant in its pre-checks; the racing consume wins it.
      change: async () => expect(await consumeStepUpGrant(stepUpGrant, bindingFor(fx.caller, resource))).toBe(true),
      request: async () => call(fx.caller, 'POST', `/users/${fx.target.id}/move-to-org`, { ...body, stepUpGrant }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect(await snapshot(fx.target.id)).toEqual(before);
    expect((await auditRows('user.move_to_org.refused', fx.target.id))[0]!.details).toMatchObject({ code: 'step_up_refused', phase: 'locked' });
  });

  /** Waits until `count` backends of this database wait on a lock. */
  async function lockWaiters(count: number) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const rows = await getTestDb().execute<{ waiting: number }>(sql`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `);
      if ((rows[0]?.waiting ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`never saw ${count} requests waiting on a lock`);
  }

  /**
   * Holds a row, starts `first` and then `next` so both queue on locks in that
   * order, releases the row and returns both answers. Fails if either request
   * lost a deadlock: the move retries one, so its status alone would not show it.
   */
  async function queueBoth(
    hold: (tx: WriterTx) => Promise<unknown>,
    first: () => Promise<Response>,
    next: () => Promise<Response>,
  ): Promise<[Response, Response]> {
    const warn = vi.spyOn(console, 'warn');
    try {
      const started: Array<Promise<Response>> = [];
      await writer.begin(async (tx) => {
        await hold(tx);
        for (const start of [first, next]) {
          const request = start();
          request.catch(() => undefined);
          started.push(request);
          await lockWaiters(started.length);
        }
      });
      const answers = await Promise.all(started) as [Response, Response];
      expect(warn.mock.calls.filter(([line]) => String(line).includes('transient lock error'))).toEqual([]);
      return answers;
    } finally {
      warn.mockRestore();
    }
  }

  // The lower-id membership is held, so both moves queue on it. A move that
  // always locked its target first, or always its caller, would already hold
  // the other row and close the cycle in one of the two starting orders.
  it.each([true, false])('A moves B while B moves A (the move of the lower id starts first: %s): one moves, no deadlock', async (lowerFirst) => {
    const fx = await fixture();
    const peer = await createUser({ partnerId: fx.partnerId, orgId: null, email: `peer-${fx.suffix}@example.test` });
    await assignUserToPartner(peer.id, fx.partnerId, fx.env.role.id, 'all');
    const peerSession = await sessionFor(peer, fx.partnerId, fx.env.role.id);
    const [lower, higher] = [fx.caller, peerSession].sort((a, b) => (a.userId < b.userId ? -1 : 1)) as [Session, Session];
    const body = { orgId: fx.orgA.id, roleId: fx.orgRole.id };
    const moveLower = () => moveWithGrant(fx, body, higher, lower.userId);
    const moveHigher = () => moveWithGrant(fx, body, lower, higher.userId);
    const [winner, loser] = await queueBoth(
      (tx) => tx`SELECT 1 FROM partner_users WHERE user_id = ${lower.userId} FOR UPDATE`,
      ...(lowerFirst ? [moveLower, moveHigher] as const : [moveHigher, moveLower] as const),
    );
    // The loser's caller is no longer on the team.
    expect([winner.status, loser.status]).toEqual([200, 409]);
    const ids = [lower.userId, higher.userId];
    const movedId = lowerFirst ? lower.userId : higher.userId;
    const moved = await getTestDb().select().from(organizationUsers).where(inArray(organizationUsers.userId, ids));
    expect(moved.map((m) => m.userId)).toEqual([movedId]);
    const remaining = await getTestDb().select().from(partnerUsers).where(inArray(partnerUsers.userId, ids));
    expect(remaining.map((m) => m.userId)).toEqual(ids.filter((id) => id !== movedId));
  });

  it('a move racing a D4 invite of the same person: at most one org membership, no 500', async () => {
    const fx = await fixture();
    const [moveRes, inviteRes] = await Promise.all([
      moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id }),
      call(fx.caller, 'POST', `/orgs/${fx.orgB.id}/users/invite`, { email: fx.target.email, name: 'Synthetic', roleId: fx.orgRole2.id }),
    ]);
    expect(moveRes.status).toBe(200);
    expect(inviteRes.status).toBe(409);
    expect(['PARTNER_MEMBER_USE_MOVE', 'MEMBER_OF_ANOTHER_ORG']).toContain(((await inviteRes.json()) as { code: string }).code);
    const orgs = (await snapshot(fx.target.id)).orgs;
    expect(orgs.map((m) => m.orgId)).toEqual([fx.orgA.id]);
  });

  const RIVALS = {
    removal: (admin: Session, _fx: Fx, id: string) => call(admin, 'DELETE', `/users/${id}`),
    'org-access update': (admin: Session, _fx: Fx, id: string) => call(admin, 'POST', `/users/${id}/org-access`, { orgAccess: 'none' }),
    'role change': (admin: Session, fx: Fx, id: string) => call(admin, 'POST', `/users/${id}/role`, { roleId: fx.otherRole.id }),
    'MFA reset': (admin: Session, _fx: Fx, id: string) => call(admin, 'POST', `/users/${id}/mfa/reset`),
  };
  // Statuses when the rival commits first; when the move does, it answers 200.
  const RIVAL_FIRST = {
    target: { removal: 409, 'org-access update': 200, 'role change': 409, 'MFA reset': 200 },
    caller: { removal: 409, 'org-access update': 409, 'role change': 409, 'MFA reset': 403 },
  };
  const LOCK_ORDER_CASES = (['target', 'caller'] as const).flatMap((subject) =>
    (Object.keys(RIVALS) as Array<keyof typeof RIVALS>).flatMap((rival) =>
      [true, false].map((moveFirst) => [rival, subject, moveFirst] as const)));

  // The subject's `users` row is held, so the first request stops there with
  // its membership locks taken and the second queues behind it. A writer that
  // took `users` before memberships would close the cycle on release.
  it.each(LOCK_ORDER_CASES)('a move against a %s of the %s (move first: %s): no deadlock', async (rival, subject, moveFirst) => {
    const fx = await fixture();
    const second = await createUser({ partnerId: fx.partnerId, orgId: null, email: `admin2-${fx.suffix}@example.test` });
    await assignUserToPartner(second.id, fx.partnerId, fx.env.role.id, 'all');
    const admin = await sessionFor(second, fx.partnerId, fx.env.role.id);
    const subjectId = subject === 'target' ? fx.target.id : fx.caller.userId;
    if (rival === 'MFA reset') await getTestDb().update(users).set({ mfaEnabled: true }).where(eq(users.id, subjectId));

    const move = () => moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id });
    const other = async () => RIVALS[rival](admin, fx, subjectId);
    const answers = await queueBoth(
      (tx) => tx`SELECT 1 FROM users WHERE id = ${subjectId} FOR UPDATE`,
      ...(moveFirst ? [move, other] as const : [other, move] as const),
    );
    const [moveRes, rivalRes] = moveFirst ? answers : [answers[1], answers[0]];
    // Once moved, the person is no longer on the team for the rival to act on.
    expect({ move: moveRes.status, rival: rivalRes.status }).toEqual({
      move: moveFirst ? 200 : RIVAL_FIRST[subject][rival],
      rival: moveFirst && subject === 'target' ? 404 : 200,
    });
    const after = await snapshot(fx.target.id);
    expect(after.orgs.map((m) => m.orgId)).toEqual(moveRes.status === 200 ? [fx.orgA.id] : []);
    const removed = subject === 'target' && rival === 'removal' && !moveFirst;
    expect(after.partner).toHaveLength(moveRes.status === 200 || removed ? 0 : 1);
  });

  it('saves the audit rows before the ticket re-check, and re-checks each ticket in its own transaction', async () => {
    const fx = await fixture();
    const rows = await getTestDb().insert(tickets).values([1, 2].map((n) => ({
      orgId: fx.orgB.id, partnerId: fx.partnerId, ticketNumber: `MOVE-${n}-${fx.suffix}`,
      subject: `Assigned ${n}`, source: 'manual' as const, assignedTo: fx.target.id,
    }))).returning({ id: tickets.id });
    const [firstId, secondId] = rows.map((r) => r.id).sort() as [string, string];
    const assignee = async (id: string) =>
      (await getTestDb().select({ assignedTo: tickets.assignedTo }).from(tickets).where(eq(tickets.id, id)))[0]!.assignedTo;

    const res = await changeWhileWaiting({
      hold: (tx) => tx`SELECT 1 FROM tickets WHERE id = ${secondId} FOR UPDATE`,
      // The loop is stopped on the second ticket here.
      change: async () => {
        await auditRows('user.move_to_org.source', fx.target.id);
        await auditRows('user.move_to_org.target', fx.target.id);
        expect(await assignee(firstId)).toBeNull();
        expect(await assignee(secondId)).toBe(fx.target.id);
      },
      request: () => moveWithGrant(fx, { orgId: fx.orgA.id, roleId: fx.orgRole.id }),
    });
    expect(res.status).toBe(200);
    expect(await assignee(secondId)).toBeNull();
  });
});
