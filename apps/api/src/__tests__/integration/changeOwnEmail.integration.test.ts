/**
 * A person changes the own email address, the whole way: PATCH /users/me, GET
 * /users/me, the link in the mail, GET /users/me again. The real sign-in check,
 * password and second-factor checks, row security and link; only the mail
 * service is replaced, to read the link out of the mail.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { generate } from 'otplib';
import { emailVerificationTokens, users } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { encryptMfaSecret } from '../../routes/auth/helpers';
import { mfaRoutes } from '../../routes/auth/mfa';
import { verifyEmailRoutes } from '../../routes/auth/verifyEmail';
import { userRoutes } from '../../routes/users';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole, createUser,
} from './db-utils';
import { getTestDb } from './setup';

const { mail } = vi.hoisted(() => ({
  mail: { sendVerificationEmail: vi.fn(), sendEmailChanged: vi.fn() },
}));
vi.mock('../../services/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/email')>()),
  getEmailService: () => mail,
}));

const PASSWORD = 'TestPass123!';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

const app = new Hono();
app.route('/auth', mfaRoutes);
app.route('/auth', verifyEmailRoutes);
app.use('/users/*', authMiddleware);
app.route('/users', userRoutes);

beforeEach(() => {
  mail.sendVerificationEmail.mockReset().mockResolvedValue(undefined);
  mail.sendEmailChanged.mockReset().mockResolvedValue(undefined);
});

async function person(scope: 'partner' | 'organization', secondFactor: boolean) {
  const partner = await createPartner();
  const org = scope === 'organization' ? await createOrganization({ partnerId: partner.id }) : null;
  const user = await createUser({ partnerId: partner.id, orgId: org?.id, password: PASSWORD, status: 'active' });
  const role = await createRole({ scope, partnerId: partner.id, orgId: org?.id });
  if (org) await assignUserToOrganization(user.id, org.id, role.id);
  else await assignUserToPartner(user.id, partner.id, role.id, 'all');
  if (secondFactor) {
    await getTestDb().update(users)
      .set({ mfaEnabled: true, mfaMethod: 'totp', mfaSecret: encryptMfaSecret(SECRET) })
      .where(eq(users.id, user.id));
  }
  const signIn = async () => {
    const [live] = await getTestDb().select().from(users).where(eq(users.id, user.id)).limit(1);
    return createAccessToken({
      sub: user.id, email: live!.email, roleId: role.id, orgId: org?.id ?? null, partnerId: org ? null : partner.id,
      scope, mfa: secondFactor, aep: live!.authEpoch, mep: live!.mfaEpoch, sid: randomUUID(),
    });
  };
  return { user, signIn, newEmail: `new-${randomUUID()}@example.com` };
}

const call = async (token: string | null, method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as Record<string, any> };
};

const linkToken = () =>
  new URL(mail.sendVerificationEmail.mock.calls.at(-1)![0].verificationUrl).searchParams.get('token')!;

it.each(['partner', 'organization'] as const)(
  'the new address is pending until its link is opened, then it is the address (%s session)',
  async (scope) => {
    const { user, signIn, newEmail } = await person(scope, false);
    const token = await signIn();
    expect((await call(token, 'GET', '/users/me')).body).toMatchObject({ pendingEmail: null, pendingEmailRequestedAt: null });

    const asked = await call(token, 'PATCH', '/users/me', { email: newEmail.toUpperCase(), currentPassword: PASSWORD });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body).toMatchObject({ email: user.email, pendingEmail: newEmail, verificationSent: true });

    const waiting = await call(token, 'GET', '/users/me');
    expect(waiting.body).toMatchObject({ email: user.email, pendingEmail: newEmail });
    expect(Date.parse(waiting.body.pendingEmailRequestedAt)).not.toBeNaN();

    expect((await call(null, 'POST', '/auth/verify-email', { token: linkToken() })).status).toBe(200);
    // The session that asked has ended with the change.
    expect((await app.request('/users/me', { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
    expect((await call(await signIn(), 'GET', '/users/me')).body)
      .toMatchObject({ email: newEmail, pendingEmail: null, pendingEmailRequestedAt: null });
  },
);

it.each([
  ['has run out', { expiresAt: new Date(Date.now() - 1000) }],
  ['was used', { consumedAt: new Date() }],
  ['was replaced', { supersededAt: new Date() }],
  ['belongs to an earlier state of the account', { emailEpoch: 0 }],
  ['is for another purpose', { purpose: 'signup' }],
  ['is for another address', { email: 'another@example.com' }],
])('nothing is pending any more once the link %s', async (_name, link) => {
  const { user, signIn, newEmail } = await person('organization', false);
  const token = await signIn();
  expect((await call(token, 'PATCH', '/users/me', { email: newEmail, currentPassword: PASSWORD })).status).toBe(200);
  await getTestDb().update(emailVerificationTokens)
    .set(link)
    .where(eq(emailVerificationTokens.userId, user.id));
  expect((await call(token, 'GET', '/users/me')).body)
    .toMatchObject({ email: user.email, pendingEmail: null, pendingEmailRequestedAt: null });
});

it('a second request replaces the first: only the newest address is pending', async () => {
  const { signIn, newEmail } = await person('organization', false);
  const token = await signIn();
  await call(token, 'PATCH', '/users/me', { email: newEmail, currentPassword: PASSWORD });
  const second = `second-${newEmail}`;
  await call(token, 'PATCH', '/users/me', { email: second, currentPassword: PASSWORD });
  expect((await call(token, 'GET', '/users/me')).body.pendingEmail).toBe(second);
});

// What the profile page relies on: the operation it asks the confirmation for,
// a wrong password that leaves the confirmation usable, and its code.
it('with a second factor the change takes an `add_factor` confirmation, which a wrong password does not use up', async () => {
  const { signIn, newEmail } = await person('partner', true);
  const token = await signIn();
  const change = (extra: Record<string, unknown>) => call(token, 'PATCH', '/users/me', { email: newEmail, ...extra });

  expect(await change({ currentPassword: PASSWORD }))
    .toMatchObject({ status: 403, body: { error: 'existing_factor_step_up_required' } });

  const minted = await call(token, 'POST', '/auth/mfa/step-up', {
    method: 'totp', code: await generate({ secret: SECRET }), operation: 'add_factor',
  });
  expect(minted.status, JSON.stringify(minted.body)).toBe(200);
  const { stepUpGrantId } = minted.body;

  expect(await change({ currentPassword: 'not-the-password', stepUpGrantId }))
    .toMatchObject({ status: 401, body: { code: 'invalid_credentials' } });
  expect(await change({ currentPassword: PASSWORD, stepUpGrantId }))
    .toMatchObject({ status: 200, body: { pendingEmail: newEmail, verificationSent: true } });
  // Used once.
  expect(await change({ currentPassword: PASSWORD, stepUpGrantId }))
    .toMatchObject({ status: 403, body: { error: 'existing_factor_step_up_required' } });
});

it('a confirmation for another operation does not change the address', async () => {
  const { signIn, newEmail } = await person('partner', true);
  const token = await signIn();
  const minted = await call(token, 'POST', '/auth/mfa/step-up', {
    method: 'totp', code: await generate({ secret: SECRET }), operation: 'rotate_recovery_codes',
  });
  expect(minted.status, JSON.stringify(minted.body)).toBe(200);
  expect(await call(token, 'PATCH', '/users/me', { email: newEmail, currentPassword: PASSWORD, stepUpGrantId: minted.body.stepUpGrantId }))
    .toMatchObject({ status: 403, body: { error: 'existing_factor_step_up_required' } });
  expect((await call(token, 'GET', '/users/me')).body.pendingEmail).toBeNull();
});
