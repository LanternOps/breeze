/**
 * Required MFA enrollment of an account without a password, end to end against
 * real Postgres and Redis: enrollment options, the identity provider
 * re-authentication that returns to the enrollment page, and the TOTP
 * enrollment that spends its grant. Only the provider's network calls are
 * stubbed; authMiddleware, the SSO and MFA routes, the grant store and the
 * enrollment policy are the real ones.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { generate } from 'otplib';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { partners, roles, ssoProviders, ssoSessions, userSsoIdentities, users } from '../../db/schema';
import { hashPassword } from '../../services/password';
import { mintStepUpGrant } from '../../services/mfaStepUpGrant';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import { getRedis } from '../../services/redis';
import { mintRefreshTokenFamily } from '../../services/refreshTokenFamily';
import { encryptSecret } from '../../services/secretCrypto';
import { assignUserToPartner, createPartner, createRole } from './db-utils';
import { getTestDb } from './setup';

process.env.APP_ENCRYPTION_KEY =
  process.env.APP_ENCRYPTION_KEY || 'integration-test-app-encryption-key-32-bytes!';

vi.mock('../../services/sso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sso')>()),
  exchangeCodeForTokens: vi.fn(),
  getUserInfo: vi.fn(),
  verifyIdTokenSignature: vi.fn(),
}));

import { exchangeCodeForTokens, getUserInfo, verifyIdTokenSignature } from '../../services/sso';
import { authRoutes } from '../../routes/auth';
import { ssoRoutes } from '../../routes/sso';
import { authMiddleware } from '../../middleware/auth';

const ISSUER = 'https://idp.example.test';
const DAY_MS = 86_400_000;
const ENROLL_PAGE = '/auth/mfa/setup';

const originalForce = process.env.MFA_FORCE_FOR_PARTNER_ADMIN;
afterAll(() => {
  if (originalForce === undefined) delete process.env.MFA_FORCE_FOR_PARTNER_ADMIN;
  else process.env.MFA_FORCE_FOR_PARTNER_ADMIN = originalForce;
});

type Person = {
  id: string; email: string; sub: string; token: string; binding: string; partnerId: string; providerId: string;
};

const app = new Hono();
app.route('/api/v1/auth', authRoutes);
app.route('/api/v1/sso', ssoRoutes);
// Stands for the rest of the API behind the same middleware.
app.get('/api/v1/devices', authMiddleware, (c) => c.json({ data: [] }));

async function seedProvider(partnerId: string, over: Partial<typeof ssoProviders.$inferInsert> = {}): Promise<string> {
  const [provider] = await getTestDb().insert(ssoProviders).values({
    partnerId,
    name: `IdP ${randomUUID()}`,
    type: 'oidc',
    status: 'active',
    issuer: ISSUER,
    clientId: 'test-client-id',
    clientSecret: encryptSecret('test-client-secret'),
    authorizationUrl: `${ISSUER}/authorize`,
    tokenUrl: `${ISSUER}/token`,
    userInfoUrl: `${ISSUER}/userinfo`,
    jwksUrl: `${ISSUER}/jwks`,
    redirectUriMode: 'per_provider',
    ...over,
  }).returning({ id: ssoProviders.id });
  return provider!.id;
}

/** A member of a role that forces MFA, who has never held a factor. */
async function seedPerson(opts: { password?: string; deadline: 'open' | 'passed' }): Promise<Person> {
  const db = getTestDb();
  const partner = await createPartner();
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await db.update(roles).set({ forceMfa: true }).where(eq(roles.id, role.id));
  const email = `enroll-${randomUUID()}@example.test`;
  const grantedAt = new Date(Date.now() - 20 * DAY_MS);
  const [user] = await db.insert(users).values({
    partnerId: partner.id,
    email,
    name: 'Test User',
    status: 'active',
    passwordHash: opts.password ? await hashPassword(opts.password) : null,
    mfaEnrollmentGraceGrantedAt: opts.deadline === 'passed' ? grantedAt : new Date(),
    mfaEnrollmentDeadline: new Date(Date.now() + (opts.deadline === 'passed' ? -DAY_MS : 10 * DAY_MS)),
  }).returning();
  await assignUserToPartner(user!.id, partner.id, role.id, 'all');

  const providerId = await seedProvider(partner.id);
  const sub = `sub-${randomUUID()}`;
  await db.insert(userSsoIdentities).values({ userId: user!.id, providerId, externalId: sub, email });

  const sid = await mintRefreshTokenFamily(user!.id);
  const token = await createAccessToken({
    sub: user!.id,
    email,
    roleId: role.id,
    orgId: null,
    partnerId: partner.id,
    scope: 'partner',
    mfa: false,
    aep: user!.authEpoch,
    mep: user!.mfaEpoch,
    sid,
  });
  const bootstrap = await app.request('/api/v1/auth/browser-binding/bootstrap', { method: 'POST' });
  const binding = /breeze_auth_binding=[0-9a-f]{64}/.exec(bootstrap.headers.get('set-cookie') ?? '')?.[0];
  if (!binding) throw new Error('bootstrap did not return an auth binding');
  return { id: user!.id, email, sub, token, binding, partnerId: partner.id, providerId };
}

function call(person: Person, method: string, path: string, body?: unknown) {
  return app.request(`/api/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${person.token}`,
      cookie: person.binding,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Starts the round trip and lets the provider answer as `answeredBy`. Returns where the browser lands. */
async function reauthenticate(person: Person, opts: { answeredBy?: string; authTime?: number } = {}): Promise<string> {
  const start = await call(person, 'POST', '/sso/reauth/start', { returnTo: 'mfa_enrollment' });
  expect(start.status).toBe(200);
  const authUrl = new URL((await start.json() as { authUrl: string }).authUrl);
  expect(authUrl.searchParams.get('prompt')).toBe('login');
  expect(authUrl.searchParams.get('max_age')).toBe('0');
  const state = authUrl.searchParams.get('state')!;
  const [row] = await getTestDb().select().from(ssoSessions).where(eq(ssoSessions.state, state));
  expect(row!.reauthUserId).toBe(person.id);

  const now = Math.floor(Date.now() / 1000);
  const sub = opts.answeredBy ?? person.sub;
  vi.mocked(verifyIdTokenSignature).mockResolvedValue({
    iss: ISSUER, sub, aud: 'test-client-id', nonce: row!.nonce, email: person.email, email_verified: true,
    iat: now, exp: now + 3600, auth_time: opts.authTime ?? now,
  } as never);
  vi.mocked(getUserInfo).mockResolvedValue({ sub, email: person.email, name: 'Test User' } as never);

  const stateCookie = /breeze_sso_state=[^;,]+/.exec(start.headers.get('set-cookie') ?? '')?.[0];
  const callback = await app.request(
    `/api/v1/sso/callback/${row!.providerId}?code=idp-code&state=${encodeURIComponent(state)}`,
    { headers: { cookie: stateCookie ?? '' } },
  );
  expect(callback.status).toBe(302);
  return callback.headers.get('location')!;
}

function grantOf(location: string): string {
  const match = new RegExp(`^${ENROLL_PAGE}#ssoReauthGrant=(.+)$`).exec(location);
  if (!match) throw new Error(`no grant in ${location}`);
  return match[1]!;
}

async function startTotp(person: Person, proof: object): Promise<string> {
  const setup = await call(person, 'POST', '/auth/mfa/setup', proof);
  expect(setup.status, await setup.clone().text()).toBe(200);
  return (await setup.json() as { secret: string }).secret;
}

async function mfaRow(userId: string) {
  const [row] = await getTestDb()
    .select({ mfaEnabled: users.mfaEnabled, mfaMethod: users.mfaMethod, authEpoch: users.authEpoch, mfaEpoch: users.mfaEpoch })
    .from(users).where(eq(users.id, userId));
  return row!;
}

const sidOf = (token: string) =>
  (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid: string }).sid;

describe('required MFA enrollment without a password', () => {
  beforeEach(() => {
    process.env.MFA_FORCE_FOR_PARTNER_ADMIN = 'true';
    clearPermissionCache();
    vi.mocked(exchangeCodeForTokens).mockReset().mockResolvedValue({
      access_token: 'idp-access-token', token_type: 'Bearer', expires_in: 3600, id_token: 'header.payload.signature',
    } as never);
  });

  it.each(['open', 'passed'] as const)('completes with the enrollment deadline %s', async (deadline) => {
    const person = await seedPerson({ deadline });
    const required = deadline === 'passed';
    expect((await call(person, 'GET', '/devices')).status).toBe(required ? 428 : 200);
    const options = await call(person, 'GET', '/auth/mfa/enrollment-options');
    expect(await options.json()).toMatchObject({ hasPassword: false, mfaEnrollmentRequired: required });

    const ssoReauthGrantId = grantOf(await reauthenticate(person));
    const secret = await startTotp(person, { ssoReauthGrantId });

    // A mistyped code does not cost the proof.
    const wrong = await call(person, 'POST', '/auth/mfa/enable', { code: '000000', ssoReauthGrantId });
    expect(await wrong.json()).toMatchObject({ code: 'mfa_code_invalid' });

    const enable = await call(person, 'POST', '/auth/mfa/enable', { code: await generate({ secret }), ssoReauthGrantId });
    expect(enable.status, await enable.clone().text()).toBe(200);
    const done = await enable.json() as { recoveryCodes: string[]; tokens: { accessToken: string } };
    expect(done.recoveryCodes.length).toBeGreaterThan(0);
    expect(await mfaRow(person.id)).toMatchObject({ mfaEnabled: true, mfaMethod: 'totp' });
    expect((await call({ ...person, token: done.tokens.accessToken }, 'GET', '/devices')).status).toBe(200);
  });

  it('keeps the password road for an account with a password', async () => {
    const person = await seedPerson({ deadline: 'passed', password: 'Correct-horse-9' });
    const options = await call(person, 'GET', '/auth/mfa/enrollment-options');
    expect(await options.json()).toMatchObject({ hasPassword: true });
    expect((await call(person, 'POST', '/sso/reauth/start', { returnTo: 'mfa_enrollment' })).status).toBe(400);

    const secret = await startTotp(person, { currentPassword: 'Correct-horse-9' });
    const enable = await call(person, 'POST', '/auth/mfa/enable', {
      code: await generate({ secret }), currentPassword: 'Correct-horse-9',
    });
    expect(enable.status).toBe(200);
  });

  it('refuses the grant for an account with a password, whoever it was minted for', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const ssoReauthGrantId = grantOf(await reauthenticate(person));
    await getTestDb().update(users).set({ passwordHash: await hashPassword('Correct-horse-9') }).where(eq(users.id, person.id));
    const res = await call(person, 'POST', '/auth/mfa/setup', { ssoReauthGrantId });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_credentials' });
  });

  it('refuses no proof, and the proof of another user', async () => {
    const [person, other] = [await seedPerson({ deadline: 'passed' }), await seedPerson({ deadline: 'passed' })];
    const none = await call(person, 'POST', '/auth/mfa/setup', {});
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: 'enrollment_proof_required' });

    const foreign = grantOf(await reauthenticate(other));
    const res = await call(person, 'POST', '/auth/mfa/setup', { ssoReauthGrantId: foreign });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'enrollment_grant_expired' });
  });

  it('returns to the enrollment page without a grant when another identity or an old sign-in answers', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    expect(await reauthenticate(person, { answeredBy: 'sub-of-someone-else' }))
      .toBe(`${ENROLL_PAGE}?ssoReauthError=identity_mismatch`);
    expect(await reauthenticate(person, { authTime: Math.floor(Date.now() / 1000) - 7200 }))
      .toBe(`${ENROLL_PAGE}?ssoReauthError=reauth_not_fresh`);
  });

  it('refuses a proof minted for another purpose', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const { authEpoch, mfaEpoch } = await mfaRow(person.id);
    const bind = { userId: person.id, authEpoch, mfaEpoch, sid: sidOf(person.token) };
    const wrong = await mintStepUpGrant({ ...bind, operation: 'sso_reauth_manage_factor' });
    const res = await call(person, 'POST', '/auth/mfa/setup', { ssoReauthGrantId: wrong });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'enrollment_grant_expired' });
    // Control: the same tuple for this purpose is accepted.
    await startTotp(person, { ssoReauthGrantId: await mintStepUpGrant({ ...bind, operation: 'enroll_first_factor' }) });
  });

  it('refuses an expired proof', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const ssoReauthGrantId = grantOf(await reauthenticate(person));
    const secret = await startTotp(person, { ssoReauthGrantId });
    const redis = getRedis()!;
    const [key] = await redis.keys(`*${ssoReauthGrantId}*`);
    const ttl = await redis.ttl(key!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);
    await redis.pexpire(key!, 1);
    await vi.waitFor(async () => expect(await redis.exists(key!)).toBe(0));

    const res = await call(person, 'POST', '/auth/mfa/enable', { code: await generate({ secret }), ssoReauthGrantId });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'enrollment_grant_expired' });
    expect(await mfaRow(person.id)).toMatchObject({ mfaEnabled: false });
  });

  it('spends the proof once', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const ssoReauthGrantId = grantOf(await reauthenticate(person));
    const secret = await startTotp(person, { ssoReauthGrantId });
    const redis = getRedis()!;
    const [key] = await redis.keys(`*${ssoReauthGrantId}*`);
    const code = await generate({ secret });
    expect((await call(person, 'POST', '/auth/mfa/enable', { code, ssoReauthGrantId })).status).toBe(200);
    expect(await redis.exists(key!)).toBe(0);

    // Back to an unenrolled account on a live session: the same id is dead.
    await getTestDb().update(users)
      .set({ mfaEnabled: false, mfaMethod: null, mfaSecret: null })
      .where(eq(users.id, person.id));
    const { authEpoch, mfaEpoch } = await mfaRow(person.id);
    const sid = await mintRefreshTokenFamily(person.id);
    const [partner] = await getTestDb().select({ id: partners.id }).from(partners)
      .innerJoin(users, eq(users.partnerId, partners.id)).where(eq(users.id, person.id));
    const token = await createAccessToken({
      sub: person.id, email: person.email, roleId: null, orgId: null, partnerId: partner!.id,
      scope: 'partner', mfa: false, aep: authEpoch, mep: mfaEpoch, sid,
    });
    const again = await call({ ...person, token }, 'POST', '/auth/mfa/setup', { ssoReauthGrantId });
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ code: 'enrollment_grant_expired' });
  });

  it('does not let an enrollment proof manage a factor that exists', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const first = grantOf(await reauthenticate(person));
    const secret = await startTotp(person, { ssoReauthGrantId: first });
    const enable = await call(person, 'POST', '/auth/mfa/enable', { code: await generate({ secret }), ssoReauthGrantId: first });
    const token = (await enable.json() as { tokens: { accessToken: string } }).tokens.accessToken;
    const { authEpoch, mfaEpoch } = await mfaRow(person.id);
    const bind = { userId: person.id, authEpoch, mfaEpoch, sid: sidOf(token) };
    const enrollmentGrant = await mintStepUpGrant({ ...bind, operation: 'enroll_first_factor' });

    const res = await call({ ...person, token }, 'POST', '/auth/mfa/disable', {
      code: '123456', ssoReauthGrantId: enrollmentGrant,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'sso_reauth_grant_expired' });
    expect(await mfaRow(person.id)).toMatchObject({ mfaEnabled: true });
  });

  it('gives an enrollment-only session nothing but the enrollment', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const ssoReauthGrantId = grantOf(await reauthenticate(person));
    expect((await call(person, 'GET', '/devices')).status).toBe(428);
    expect((await call(person, 'GET', '/sso/link/options')).status).toBe(428);
    expect((await call(person, 'GET', '/sso/providers')).status).toBe(428);
    // Still usable for its own purpose.
    await startTotp(person, { ssoReauthGrantId });
  });
});

describe('which linked identity a re-authentication uses', () => {
  beforeEach(() => {
    process.env.MFA_FORCE_FOR_PARTNER_ADMIN = 'true';
    clearPermissionCache();
  });

  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY_MS);

  /** Replaces the person's identities; the first one is linked first. */
  async function linkIdentities(
    person: Person,
    links: Array<{ provider?: Partial<typeof ssoProviders.$inferInsert>; lastLoginAt?: Date | null; createdAt?: Date }>,
  ): Promise<string[]> {
    const db = getTestDb();
    await db.delete(userSsoIdentities).where(eq(userSsoIdentities.userId, person.id));
    const providerIds: string[] = [];
    for (const [index, link] of links.entries()) {
      const providerId = await seedProvider(person.partnerId, link.provider);
      await db.insert(userSsoIdentities).values({
        userId: person.id, providerId, externalId: `sub-${randomUUID()}`, email: person.email,
        lastLoginAt: link.lastLoginAt ?? null, createdAt: link.createdAt ?? at(100 - index),
      });
      providerIds.push(providerId);
    }
    return providerIds;
  }

  const start = (person: Person) => call(person, 'POST', '/sso/reauth/start', { returnTo: 'mfa_enrollment' });

  async function startedProvider(person: Person): Promise<string> {
    const res = await start(person);
    expect(res.status, await res.clone().text()).toBe(200);
    const state = new URL((await res.json() as { authUrl: string }).authUrl).searchParams.get('state')!;
    const [row] = await getTestDb().select().from(ssoSessions).where(eq(ssoSessions.state, state));
    expect(row!.reauthUserId).toBe(person.id);
    return row!.providerId;
  }

  it.each([
    ['inactive', { status: 'inactive' }],
    ['not OpenID Connect', { type: 'saml' }],
  ] as const)('passes over an older provider that is %s, also when it was used last', async (_label, older) => {
    const person = await seedPerson({ deadline: 'passed' });
    const [, usable] = await linkIdentities(person, [
      { provider: older, lastLoginAt: at(1) },
      { lastLoginAt: at(5) },
    ]);
    expect(await startedProvider(person)).toBe(usable);
  });

  it('takes the provider used last when several are usable', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const [, newest] = await linkIdentities(person, [{ lastLoginAt: at(9) }, { lastLoginAt: at(2) }, { lastLoginAt: at(4) }]);
    expect(await startedProvider(person)).toBe(newest);
  });

  it('puts a never used identity last, then goes by the date it was linked', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const [, used] = await linkIdentities(person, [{}, { lastLoginAt: at(50) }]);
    expect(await startedProvider(person)).toBe(used);
    const [, firstLinked] = await linkIdentities(person, [{ createdAt: at(3) }, { createdAt: at(8) }]);
    expect(await startedProvider(person)).toBe(firstLinked);
  });

  it('keeps the answers for a person without a usable provider', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const answer = async () => {
      const res = await start(person);
      return [res.status, await res.json()];
    };
    await linkIdentities(person, [{ provider: { status: 'inactive' } }, { provider: { status: 'inactive' } }]);
    expect(await answer()).toEqual([404, { error: 'Provider not found' }]);
    await linkIdentities(person, [{ provider: { type: 'saml' } }]);
    expect(await answer()).toEqual([400, { error: 'Only OIDC re-authentication is currently supported' }]);
    await linkIdentities(person, []);
    expect(await answer()).toEqual([404, { error: 'No linked SSO identity' }]);
  });

  it("never counts another user's identity, in the same partner or elsewhere", async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const elsewhere = await seedPerson({ deadline: 'passed' });
    const [colleague] = await getTestDb().insert(users).values({
      partnerId: person.partnerId, email: `colleague-${randomUUID()}@example.test`, name: 'Colleague', status: 'active',
    }).returning({ id: users.id });
    const [own] = await linkIdentities(person, [{ lastLoginAt: at(30) }]);
    const sameProviderPartner = await seedProvider(person.partnerId);
    await getTestDb().insert(userSsoIdentities).values({
      userId: colleague!.id, providerId: sameProviderPartner, externalId: `sub-${randomUUID()}`,
      email: 'colleague@example.test', lastLoginAt: at(0),
    });
    await linkIdentities(elsewhere, [{ lastLoginAt: at(0) }]);
    expect(await startedProvider(person)).toBe(own);

    await linkIdentities(person, []);
    expect((await start(person)).status).toBe(404);
  });
});

describe('a refused sign-in is not a re-authentication', () => {
  it('stays on the sign-in page and keeps its transaction', async () => {
    const person = await seedPerson({ deadline: 'passed' });
    const login = await app.request(`/api/v1/sso/login/partner/${person.partnerId}`, {
      headers: { cookie: person.binding },
    });
    expect(login.status).toBe(302);
    const state = new URL(login.headers.get('location')!).searchParams.get('state')!;
    const stateCookie = /breeze_sso_state=[^;,]+/.exec(login.headers.get('set-cookie') ?? '')?.[0];
    expect(stateCookie).toBeDefined();

    const refused = await app.request(
      `/api/v1/sso/callback/${person.providerId}?error=access_denied&error_description=nope&state=${encodeURIComponent(state)}`,
      { headers: { cookie: stateCookie! } },
    );
    expect(refused.headers.get('location')).toBe('/login?error=sso_error&message=nope');
    const rows = await getTestDb().select().from(ssoSessions).where(eq(ssoSessions.state, state));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reauthUserId).toBeNull();
  });
});
