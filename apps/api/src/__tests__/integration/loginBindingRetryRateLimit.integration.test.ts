/**
 * #13084: what one browser sign-in costs on the per-(client, email) login
 * limiter, with and without the browser-binding bootstrap the web sign-in form
 * now sends first.
 *
 * The server is unchanged by #13084. A browser with no binding cookie gets 428
 * `auth_binding_rotation_required` on its first POST /auth/login and retries,
 * and the limiter counts both requests. The web form now calls
 * POST /auth/browser-binding/bootstrap first (the endpoint the SSO buttons
 * already use), so the sign-in is answered on the first try. These tests pin
 * both sides: with the bootstrap a correct sign-in costs one slot, without it
 * two, and wrong passwords hit 429 at the same count either way.
 *
 * Real route handlers, real Postgres (RLS-enforced `breeze_app`) and the real
 * Redis-backed limiters. Nothing in the rate-limit path is mocked. Redis is
 * flushed before each test (setup.ts).
 *
 * Run:
 *   pnpm test-stack up
 *   pnpm --filter @breeze/api exec vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/loginBindingRetryRateLimit.integration.test.ts
 */
import './setup';
import { beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { getTestRedis } from './setup';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
} from './db-utils';
import { authRoutes } from '../../routes/auth';
import { AUTH_BINDING_COOKIE_NAME } from '../../routes/auth/binding';
import { loginLimiter } from '../../services/rate-limit';

const PASSWORD = 'MeasureLogin123!';
const WRONG_PASSWORD = 'WrongPassword123!';

let app: Hono;

beforeAll(() => {
  app = new Hono();
  app.route('/auth', authRoutes);
});

async function seedUser() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  if (!role) throw new Error('role fixture failed');
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `login-slots-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
    password: PASSWORD,
  });
  await assignUserToOrganization(user.id, org.id, role.id);
  return user;
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0]!.trim();
}

function bindingFrom(res: Response): string | null {
  const header = res.headers.getSetCookie().find((v) => v.startsWith(`${AUTH_BINDING_COOKIE_NAME}=`));
  return header ? cookiePair(header) : null;
}

/**
 * Slots used in `login:<client>:<email>` (loginLimiter), the limiter the
 * reporter hit. Not `login:ip:*` and not `login:account-fail:*`.
 */
async function loginSlots(email: string): Promise<number> {
  const redis = getTestRedis();
  const keys = (await redis.keys(`login:*:${email}`)).filter((k) => !k.startsWith('login:account-fail:'));
  expect(keys.length).toBeLessThanOrEqual(1);
  if (keys.length === 0) return 0;
  return redis.zcard(keys[0]!);
}

/** What the web sign-in form now sends first (lib/authBinding.ts). */
async function bootstrap(binding: string | null) {
  const res = await app.request('/auth/browser-binding/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(binding ? { cookie: binding } : {}) },
  });
  return { status: res.status, binding: bindingFrom(res) ?? binding };
}

async function login(email: string, password: string, binding: string | null) {
  return app.request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(binding ? { cookie: binding } : {}) },
    body: JSON.stringify({ email, password }),
  });
}

/**
 * One click on Sign in as the web client does it: POST, and on a 428
 * binding-rotation answer, install the replacement binding and retry once
 * (fetchAuthIssuerWithBindingRetry).
 */
async function browserSignIn(email: string, password: string, binding: string | null) {
  const statuses: number[] = [];
  let res = await login(email, password, binding);
  statuses.push(res.status);
  let current = bindingFrom(res) ?? binding;
  if (res.status === 428) {
    res = await login(email, password, current);
    statuses.push(res.status);
    current = bindingFrom(res) ?? current;
  }
  return { res, statuses, binding: current };
}

async function logout(signedIn: Response, binding: string) {
  const body = await signedIn.json() as { tokens: { accessToken: string } };
  const all = signedIn.headers.getSetCookie();
  const refresh = cookiePair(all.find((v) => v.startsWith('breeze_refresh_token='))!);
  const csrf = cookiePair(all.find((v) => v.startsWith('breeze_csrf_token='))!);
  const res = await app.request('/auth/logout', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${body.tokens.accessToken}`,
      'x-breeze-csrf': decodeURIComponent(csrf.split('=')[1] ?? ''),
      Origin: 'http://localhost',
      cookie: `${refresh}; ${csrf}; ${binding}`,
    },
  });
  return { res, binding: bindingFrom(res) ?? binding };
}

describe('#13084 login limiter slots per sign-in', () => {
  it('bootstrap, then one correct sign-in: 200 on the first try and ONE login slot', async () => {
    const user = await seedUser();

    const boot = await bootstrap(null);
    expect(boot.status).toBe(204);
    expect(boot.binding).not.toBeNull();
    // The bootstrap is not a login attempt and touches no login counter.
    expect(await loginSlots(user.email)).toBe(0);

    const { statuses } = await browserSignIn(user.email, PASSWORD, boot.binding);

    expect(statuses).toEqual([200]);
    expect(await loginSlots(user.email)).toBe(1);
  });

  it('without the bootstrap the server still answers 428 then 200 and counts TWO slots (server unchanged)', async () => {
    const user = await seedUser();

    const { statuses } = await browserSignIn(user.email, PASSWORD, null);

    expect(statuses).toEqual([428, 200]);
    expect(await loginSlots(user.email)).toBe(2);
  });

  async function firstRateLimitedAttempt(email: string, binding: string | null) {
    const statuses: number[] = [];
    for (let attempt = 1; attempt <= loginLimiter.limit + 3; attempt += 1) {
      const res = await login(email, WRONG_PASSWORD, binding);
      statuses.push(res.status);
      if (res.status === 429) return { attempt, statuses };
    }
    return { attempt: null, statuses };
  }

  it('wrong passwords reach 429 at the same attempt with the bootstrap as without it', async () => {
    const withBootstrapUser = await seedUser();
    const boot = await bootstrap(null);
    expect(boot.status).toBe(204);
    const withBootstrap = await firstRateLimitedAttempt(withBootstrapUser.email, boot.binding);

    // Separate test-local Redis state for the second half: the per-IP bucket
    // (10 per 5 minutes) is shared by every request in this test.
    await getTestRedis().flushdb();

    const withoutBootstrapUser = await seedUser();
    const withoutBootstrap = await firstRateLimitedAttempt(withoutBootstrapUser.email, null);

    // A wrong password is refused before the binding is looked at, so it never
    // takes a 428 and the bootstrap changes nothing about guess counting.
    expect(withBootstrap.statuses).toEqual([...Array(loginLimiter.limit).fill(401), 429]);
    expect(withoutBootstrap.statuses).toEqual(withBootstrap.statuses);
    expect(withBootstrap.attempt).toBe(loginLimiter.limit + 1);
  });

  it('sign-in / sign-out cycles with the bootstrap before each sign-in: 5 complete, the 6th sign-in answers 429', async () => {
    const user = await seedUser();
    let binding: string | null = null;
    const signInStatuses: number[][] = [];
    let completed = 0;
    for (let cycle = 1; cycle <= loginLimiter.limit + 2; cycle += 1) {
      // The web app signs out without a page load and resets its bootstrap
      // attempt, so every sign-in on the same document bootstraps first. The
      // bootstrap's own answer does not matter to the sign-in (409 while a
      // logout is pending is tolerated by the form), so it is not asserted.
      binding = (await bootstrap(binding)).binding;
      const signIn = await browserSignIn(user.email, PASSWORD, binding);
      binding = signIn.binding;
      signInStatuses.push(signIn.statuses);
      if (signIn.res.status !== 200) break;
      completed += 1;
      binding = (await logout(signIn.res, binding!)).binding;
    }

    // Successful sign-ins still count (a separate decision, unchanged here):
    // the 6th within 5 minutes is refused.
    expect(completed).toBe(loginLimiter.limit);
    expect(signInStatuses).toEqual([...Array(loginLimiter.limit).fill([200]), [429]]);
  });

  it('sign-in / sign-out cycles from a browser with no binding and no bootstrap: 2 complete, the 3rd answers 428 then 429', async () => {
    const user = await seedUser();
    const signInStatuses: number[][] = [];
    let completed = 0;
    for (let cycle = 1; cycle <= loginLimiter.limit + 2; cycle += 1) {
      const signIn = await browserSignIn(user.email, PASSWORD, null);
      signInStatuses.push(signIn.statuses);
      if (signIn.res.status !== 200) break;
      completed += 1;
      await logout(signIn.res, signIn.binding!);
    }

    expect(completed).toBe(2);
    expect(signInStatuses).toEqual([[428, 200], [428, 200], [428, 429]]);
  });
});
