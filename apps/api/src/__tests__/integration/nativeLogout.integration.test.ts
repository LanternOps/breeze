/**
 * The phone app signs out with `POST /auth/native/logout`, presenting only its
 * signed native binding. The requests here carry exactly the headers the app
 * sends: no Origin, no cookie-derived CSRF value, no usable access token.
 *
 * Real route handlers, real Postgres (RLS-enforced `breeze_app`) and Redis.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/nativeLogout.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { auditLogs, mobileDevices, refreshTokenFamilies, users } from '../../db/schema';
import { authRoutes } from '../../routes/auth';
import { mobileRoutes } from '../../routes/mobile';
import { AUTH_BINDING_COOKIE_NAME, NATIVE_AUTH_BINDING_HEADER } from '../../routes/auth/binding';
import { getUserPushTokens } from '../../services/expoPush';
import { previousStaffInvite } from '../../testUtils/previousVersionLinks';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
} from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const PASSWORD = 'NativeLogout123!';
const DEVICE_HEADER = 'x-breeze-mobile-device-id';

let app: Hono;

beforeAll(() => {
  app = new Hono();
  app.route('/auth', authRoutes);
  app.route('/mobile', mobileRoutes);
});

async function seedUser(sameCompanyAs?: { partnerId: string | null; orgId: string | null }) {
  const partner = sameCompanyAs ? { id: sameCompanyAs.partnerId! } : await createPartner();
  const org = sameCompanyAs ? { id: sameCompanyAs.orgId! } : await createOrganization({ partnerId: partner.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  if (!role) throw new Error('role fixture failed');
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `native-logout-${randomUUID()}@example.com`,
    password: PASSWORD,
  });
  await assignUserToOrganization(user.id, org.id, role.id);
  return user;
}

function cookiesOf(res: Response): string {
  return res.headers.getSetCookie().map((v) => v.split(';')[0]!.trim()).join('; ');
}

function csrfOf(cookies: string): string {
  return decodeURIComponent(/breeze_csrf_token=([^;]*)/.exec(cookies)?.[1] ?? '');
}

/** Sign in the way the app does: 428 hands out a binding, the retry uses it. */
async function phoneSignIn(email: string, installationId = randomUUID()) {
  const send = (binding?: string) => app.request('/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-breeze-csrf': '1',
      'x-breeze-auth-transition': 'v1',
      [DEVICE_HEADER]: installationId,
      ...(binding ? { [NATIVE_AUTH_BINDING_HEADER]: binding } : {}),
    },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const first = await send();
  expect(first.status).toBe(428);
  const binding = first.headers.get(NATIVE_AUTH_BINDING_HEADER);
  if (!binding) throw new Error('no native binding issued');
  const res = await send(binding);
  expect(res.status).toBe(200);
  const { tokens } = await res.clone().json() as { tokens: { accessToken: string } };
  return { binding, installationId, cookies: cookiesOf(res), accessToken: tokens.accessToken };
}

async function browserSignIn(email: string) {
  const boot = await app.request('/auth/browser-binding/bootstrap', { method: 'POST' });
  const bindingCookie = cookiesOf(boot);
  const res = await app.request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: bindingCookie },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  return { bindingCookie, cookies: cookiesOf(res) };
}

function phoneSignOut(
  phone: Awaited<ReturnType<typeof phoneSignIn>>,
  headers: Record<string, string> = {},
) {
  return app.request('/auth/native/logout', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-breeze-csrf': '1',
      [DEVICE_HEADER]: phone.installationId,
      [NATIVE_AUTH_BINDING_HEADER]: phone.binding,
      cookie: phone.cookies,
      ...headers,
    },
  });
}

function phoneRefresh(phone: Awaited<ReturnType<typeof phoneSignIn>>) {
  return app.request('/auth/refresh', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-breeze-csrf': csrfOf(phone.cookies),
      'x-breeze-auth-transition': 'v1',
      [DEVICE_HEADER]: phone.installationId,
      [NATIVE_AUTH_BINDING_HEADER]: phone.binding,
      cookie: phone.cookies,
    },
    body: '{}',
  });
}

const familiesOf = (userId: string) => getTestDb()
  .select({ revokedAt: refreshTokenFamilies.revokedAt, reason: refreshTokenFamilies.revokedReason })
  .from(refreshTokenFamilies)
  .where(eq(refreshTokenFamilies.userId, userId));

/** What the app does after each sign-in. The OS gives one token per install, whoever signs in. */
async function registerPush(phone: Awaited<ReturnType<typeof phoneSignIn>>, token = pushTokenOf(phone)) {
  expect((await phonePost(phone, '/mobile/notifications/register', { token, platform: 'ios' })).status).toBe(200);
}

const phonePost = (phone: Awaited<ReturnType<typeof phoneSignIn>>, path: string, body: unknown, method = 'POST') =>
  app.request(path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${phone.accessToken}`,
      [DEVICE_HEADER]: phone.installationId,
    },
    body: JSON.stringify(body),
  });

const pushTokenOf = (phone: { installationId: string }) => `apns-${phone.installationId}`;

const pushTargets = async (userId: string) =>
  (await withSystemDbAccessContext(() => getUserPushTokens(userId))).map((t) => t.token);

describe('POST /auth/native/logout', () => {
  it('ends the phone session: its refresh token stops working', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);

    const res = await phoneSignOut(phone);

    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((v) => /^breeze_refresh_token=;/.test(v))).toBe(true);
    expect(await familiesOf(user.id)).toEqual([
      { revokedAt: expect.any(Date), reason: 'terminal_logout' },
    ]);
    expect((await phoneRefresh(phone)).status).toBe(401);
  });

  it('control: without the sign-out the same refresh succeeds', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    expect((await phoneRefresh(phone)).status).toBe(200);
  });

  it('leaves the same person signed in on the web and on another phone', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    const otherPhone = await phoneSignIn(user.email);
    const browser = await browserSignIn(user.email);
    const [before] = await getTestDb().select({ epoch: users.authEpoch }).from(users).where(eq(users.id, user.id));

    expect((await phoneSignOut(phone)).status).toBe(200);

    const [after] = await getTestDb().select({ epoch: users.authEpoch }).from(users).where(eq(users.id, user.id));
    expect(after!.epoch).toBe(before!.epoch);
    expect((await phoneRefresh(otherPhone)).status).toBe(200);
    const web = await app.request('/auth/refresh', {
      method: 'POST',
      headers: {
        'x-breeze-csrf': csrfOf(browser.cookies),
        Origin: 'http://localhost',
        cookie: `${browser.cookies}; ${browser.bindingCookie}`,
      },
    });
    expect(web.status).toBe(200);
  });

  it('ends every session of this phone, older ones too', async () => {
    const user = await seedUser();
    const old = await phoneSignIn(user.email);
    const current = await phoneSignIn(user.email, old.installationId);

    expect((await phoneSignOut(current)).status).toBe(200);

    expect((await familiesOf(user.id)).map((f) => f.revokedAt !== null)).toEqual([true, true]);
    expect((await phoneRefresh(old)).status).toBe(401);
  });

  it('answers a repeated sign-out the same way, and the phone can sign in again', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    expect((await phoneSignOut(phone)).status).toBe(200);
    expect((await phoneSignOut(phone)).status).toBe(200);
    const again = await phoneSignIn(user.email, phone.installationId);
    expect((await phoneRefresh(again)).status).toBe(200);
  });

  it('a repeated old sign-out does not end the session that came after it', async () => {
    const user = await seedUser();
    const first = await phoneSignIn(user.email);
    expect((await phoneSignOut(first)).status).toBe(200);
    const second = await phoneSignIn(user.email, first.installationId);

    expect((await phoneSignOut(first)).status).toBe(200);

    expect((await phoneRefresh(second)).status).toBe(200);
  });

  it('an old sign-out that arrives late does not end the session that came after it', async () => {
    const user = await seedUser();
    const first = await phoneSignIn(user.email);
    const second = await phoneSignIn(user.email, first.installationId);

    expect((await phoneSignOut(first)).status).toBe(200);

    expect((await phoneRefresh(first)).status).toBe(401);
    expect((await phoneRefresh(second)).status).toBe(200);
  });

  it('ends a session that carries no installation id, and one of a disabled user', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    await getTestDb().update(refreshTokenFamilies).set({ mobileDeviceId: null })
      .where(eq(refreshTokenFamilies.userId, user.id));
    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, user.id));
    expect((await phoneSignOut(phone)).status).toBe(200);
    expect((await familiesOf(user.id)).map((f) => f.revokedAt !== null)).toEqual([true]);
  });

  it('refuses a forged binding and a browser binding sent as a native one', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    const browser = await browserSignIn(user.email);
    const browserBinding = browser.bindingCookie.split(`${AUTH_BINDING_COOKIE_NAME}=`)[1]!.split(';')[0]!;

    for (const value of ['', 'a'.repeat(64), browserBinding]) {
      const res = await phoneSignOut(phone, { [NATIVE_AUTH_BINDING_HEADER]: value });
      expect(res.status).toBe(401);
    }
    expect((await familiesOf(user.id)).every((f) => f.revokedAt === null)).toBe(true);
  });

  it('refuses a request that comes from a web page', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    expect((await phoneSignOut(phone, { Origin: 'http://localhost' })).status).toBe(403);
    expect((await phoneSignOut(phone, { 'sec-fetch-site': 'same-origin' })).status).toBe(403);
    expect((await familiesOf(user.id)).every((f) => f.revokedAt === null)).toBe(true);
  });

  it('stops push notifications to the phone that signed out, and only to that phone', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    const otherPhone = await phoneSignIn(user.email);
    await registerPush(phone);
    await registerPush(otherPhone);
    expect((await pushTargets(user.id)).sort()).toEqual([pushTokenOf(phone), pushTokenOf(otherPhone)].sort());

    expect((await phoneSignOut(phone)).status).toBe(200);

    expect(await pushTargets(user.id)).toEqual([pushTokenOf(otherPhone)]);
  });

  it('stops push notifications to a phone whose session began with an accepted invitation', async () => {
    const colleague = await seedUser();
    const user = await seedUser(colleague);
    await getTestDb().update(users).set({ status: 'invited', passwordHash: null }).where(eq(users.id, user.id));
    const token = randomUUID();
    for (const { key, value, ttlSeconds } of previousStaffInvite(token, user.id)) await getTestRedis().setex(key, ttlSeconds, value);
    const installationId = randomUUID();
    const accept = (binding?: string) => app.request('/auth/accept-invite', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [DEVICE_HEADER]: installationId,
        ...(binding ? { [NATIVE_AUTH_BINDING_HEADER]: binding } : {}),
      },
      body: JSON.stringify({ token, password: PASSWORD }),
    });
    const binding = (await accept()).headers.get(NATIVE_AUTH_BINDING_HEADER)!;
    const res = await accept(binding);
    expect(res.status).toBe(200);
    const { tokens } = await res.clone().json() as { tokens: { accessToken: string } };
    const phone = { binding, installationId, cookies: cookiesOf(res), accessToken: tokens.accessToken };
    await registerPush(phone);
    expect(await pushTargets(user.id)).toEqual([pushTokenOf(phone)]);

    expect((await phoneSignOut(phone)).status).toBe(200);

    expect(await pushTargets(user.id)).toEqual([]);
  });

  it('a registration that arrives after the sign-out does not bring push notifications back', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    await registerPush(phone);
    const [row] = await getTestDb().select({ id: mobileDevices.id }).from(mobileDevices).where(eq(mobileDevices.userId, user.id));
    expect((await phoneSignOut(phone)).status).toBe(200);

    const token = pushTokenOf(phone);
    expect((await phonePost(phone, '/mobile/notifications/register', { token, platform: 'ios' })).status).toBe(401);
    expect((await phonePost(phone, `/mobile/devices/${row!.id}/settings`, { enabled: true }, 'PATCH')).status).toBe(401);
    expect(await pushTargets(user.id)).toEqual([]);

    // The same for a phone that has no entry yet.
    await getTestDb().delete(mobileDevices).where(eq(mobileDevices.userId, user.id));
    expect((await phonePost(phone, '/mobile/notifications/register', { token, platform: 'ios' })).status).toBe(401);
    expect((await phonePost(phone, '/mobile/devices', { platform: 'ios', apnsToken: token, deviceId: phone.installationId })).status).toBe(401);
    expect(await pushTargets(user.id)).toEqual([]);
  });

  it.each(['with', 'without'])('a registration at the same moment as the sign-out leaves push off, %s an entry', async (entry) => {
    for (let round = 0; round < 5; round += 1) {
      const user = await seedUser();
      const phone = await phoneSignIn(user.email);
      if (entry === 'with') await registerPush(phone);
      const [out] = await Promise.all([
        phoneSignOut(phone),
        phonePost(phone, '/mobile/notifications/register', { token: pushTokenOf(phone), platform: 'ios' }),
      ]);
      expect(out.status).toBe(200);
      expect(await pushTargets(user.id)).toEqual([]);
    }
  });

  it('stops push notifications that were registered beside the entry of another person', async () => {
    const colleague = await seedUser();
    const user = await seedUser(colleague);
    const first = await phoneSignIn(colleague.email);
    await registerPush(first);
    // The OS gave the phone a new push token since, so it cannot take that entry over.
    const phone = await phoneSignIn(user.email, first.installationId);
    const otherPhone = await phoneSignIn(user.email);
    await registerPush(phone, 'apns-rotated');
    await registerPush(otherPhone);
    expect((await pushTargets(user.id)).sort()).toEqual(['apns-rotated', pushTokenOf(otherPhone)].sort());

    expect((await phoneSignOut(phone)).status).toBe(200);

    expect(await pushTargets(user.id)).toEqual([pushTokenOf(otherPhone)]);
    expect(await pushTargets(colleague.id)).toEqual([pushTokenOf(first)]);
  });

  it('push notifications come back at the next sign-in, with the same quiet hours', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    await registerPush(phone);
    const quietHours = { start: '22:00', end: '07:00' };
    await getTestDb().update(mobileDevices).set({ quietHours }).where(eq(mobileDevices.userId, user.id));
    expect((await phoneSignOut(phone)).status).toBe(200);
    expect(await pushTargets(user.id)).toEqual([]);

    await registerPush(await phoneSignIn(user.email, phone.installationId));

    expect(await pushTargets(user.id)).toEqual([pushTokenOf(phone)]);
    expect(await getTestDb().select({ quietHours: mobileDevices.quietHours }).from(mobileDevices)
      .where(eq(mobileDevices.userId, user.id))).toEqual([{ quietHours }]);
  });

  it.each(['late', 'repeated'])('a %s old sign-out leaves push on for the session that came after it', async (kind) => {
    const user = await seedUser();
    const first = await phoneSignIn(user.email);
    await registerPush(first);
    if (kind === 'repeated') expect((await phoneSignOut(first)).status).toBe(200);
    const second = await phoneSignIn(user.email, first.installationId);
    await registerPush(second);

    expect((await phoneSignOut(first)).status).toBe(200);

    expect(await pushTargets(user.id)).toEqual([pushTokenOf(second)]);
  });

  it('a second person who signs in on the same phone gets its device entry, so blocking still works', async () => {
    const user = await seedUser();
    const colleague = await seedUser(user);
    const phone = await phoneSignIn(user.email);
    await registerPush(phone);
    expect((await phoneSignOut(phone)).status).toBe(200);

    await registerPush(await phoneSignIn(colleague.email, phone.installationId));

    expect(await getTestDb().select({ userId: mobileDevices.userId }).from(mobileDevices)
      .where(eq(mobileDevices.deviceId, phone.installationId))).toEqual([{ userId: colleague.id }]);
    expect(await pushTargets(colleague.id)).toEqual([pushTokenOf(phone)]);
    expect(await pushTargets(user.id)).toEqual([]);
  });

  it('writes one sign-out to the audit log under the person who signed out', async () => {
    const user = await seedUser();
    const phone = await phoneSignIn(user.email);
    expect((await phoneSignOut(phone)).status).toBe(200);
    // A repeat ends nothing, so it adds no second entry. Entries are written
    // after the response, so leave time for a wrong one to arrive.
    expect((await phoneSignOut(phone)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await vi.waitFor(async () => {
      const rows = await getTestDb()
        .select({ result: auditLogs.result, email: auditLogs.actorEmail, orgId: auditLogs.orgId })
        .from(auditLogs)
        .where(and(eq(auditLogs.actorId, user.id), eq(auditLogs.action, 'user.logout')));
      expect(rows).toEqual([{ result: 'success', email: user.email, orgId: user.orgId }]);
    });
  });
});
