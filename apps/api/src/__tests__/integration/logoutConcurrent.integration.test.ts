/**
 * #13567: two POST /auth/logout requests for one session, sent together (two
 * browser tabs signing out on the idle timer at the same moment), must both
 * answer 200. Before the fix the request that lost the race for the auth
 * binding row found it already retired and answered 500
 * `durable_revocation_failed`.
 *
 * Real route handlers, real Postgres (RLS-enforced `breeze_app`) and Redis.
 * A separate connection holds the binding row lock until both logouts are
 * waiting on it, so both have passed authentication before either commits.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/logoutConcurrent.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { authBrowserTransitions, refreshTokenFamilies, users } from '../../db/schema';
import { authRoutes } from '../../routes/auth';
import { AUTH_BINDING_COOKIE_NAME } from '../../routes/auth/binding';
import { resolveAuthBinding } from '../../services/authBrowserTransition';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
} from './db-utils';
import { getTestDb } from './setup';

const PASSWORD = 'ConcurrentLogout123!';
const DATABASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test';

let app: Hono;

beforeAll(() => {
  app = new Hono();
  app.route('/auth', authRoutes);
});

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0]!.trim();
}

function cookieValue(res: Response, name: string): string | null {
  const header = res.headers.getSetCookie().find((v) => v.startsWith(`${name}=`));
  return header ? cookiePair(header).slice(name.length + 1) : null;
}

async function seedUser() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  if (!role) throw new Error('role fixture failed');
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `concurrent-logout-${randomUUID()}@example.com`,
    password: PASSWORD,
  });
  await assignUserToOrganization(user.id, org.id, role.id);
  return user;
}

/** Bootstrap a browser binding, sign in, and return what a tab holds. */
async function signIn(email: string) {
  const boot = await app.request('/auth/browser-binding/bootstrap', { method: 'POST' });
  expect(boot.status).toBe(204);
  const binding = cookieValue(boot, AUTH_BINDING_COOKIE_NAME);
  if (!binding) throw new Error('bootstrap returned no binding');

  const res = await app.request('/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: `${AUTH_BINDING_COOKIE_NAME}=${binding}`,
    },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { tokens: { accessToken: string } };
  const all = res.headers.getSetCookie();
  const refresh = cookiePair(all.find((v) => v.startsWith('breeze_refresh_token='))!);
  const csrf = cookiePair(all.find((v) => v.startsWith('breeze_csrf_token='))!);
  return { accessToken: body.tokens.accessToken, refresh, csrf, binding };
}

function logout(session: Awaited<ReturnType<typeof signIn>>) {
  return app.request('/auth/logout', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'x-breeze-csrf': decodeURIComponent(session.csrf.split('=')[1] ?? ''),
      Origin: 'http://localhost',
      cookie: `${session.refresh}; ${session.csrf}; ${AUTH_BINDING_COOKIE_NAME}=${session.binding}`,
    },
  });
}

/**
 * Count backends waiting on the binding row. The first waiter is blocked by
 * the holder; the second queues behind the first, so count every backend
 * blocked on an auth_browser_transitions lock rather than the holder's pid.
 */
async function waitForBlockedLogouts(holderPid: number, expectedWaiters: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const rows = await getTestDb().execute<{ waiting: number }>(sql`
      SELECT count(*)::int AS waiting
      FROM pg_catalog.pg_stat_activity
      WHERE datname = current_database()
        AND state = 'active'
        AND pid <> ${holderPid}
        AND cardinality(pg_catalog.pg_blocking_pids(pid)) > 0
        AND query ILIKE '%auth_browser_transitions%'
    `);
    if ((rows[0]?.waiting ?? 0) >= expectedWaiters) return;
    if (Date.now() > deadline) {
      throw new Error(`expected ${expectedWaiters} logouts blocked on the binding row`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Hold the binding row lock from another connection, start both logouts, and
 * release only once both are waiting on that lock: both have passed
 * authMiddleware, and exactly one can win the binding.
 */
async function logoutTwiceTogether(session: Awaited<ReturnType<typeof signIn>>) {
  const digest = resolveAuthBinding({ kind: 'browser', value: session.binding }).bindingDigest;
  const holder: Sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
  try {
    const holderPid = (await holder<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`)[0]?.pid;
    if (holderPid === undefined) throw new Error('could not determine the lock holder PID');
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
    const barrier = holder.begin(async (tx) => {
      const rows = await tx`
        SELECT id FROM auth_browser_transitions WHERE binding_digest = ${digest} FOR UPDATE
      `;
      if (rows.length !== 1) throw new Error('binding row not found');
      locked();
      await released;
    });
    await lockHeld;
    try {
      const both = Promise.all([logout(session), logout(session)]);
      await waitForBlockedLogouts(holderPid, 2);
      release();
      await barrier;
      return await both;
    } finally {
      release();
    }
  } finally {
    await holder.end({ timeout: 1 });
  }
}

describe('#13567 concurrent logout for one session', () => {
  it('answers 200 to both, clears both cookies, and revokes the session exactly once', async () => {
    const user = await seedUser();
    const session = await signIn(user.email);
    const [before] = await getTestDb().select({ authEpoch: users.authEpoch })
      .from(users).where(eq(users.id, user.id)).limit(1);

    const responses = await logoutTwiceTogether(session);

    const bodies = await Promise.all(responses.map((res) => res.json()));
    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    expect(bodies).toEqual([{ success: true }, { success: true }]);
    for (const res of responses) {
      // Refresh cookie cleared (empty value) on both answers.
      expect(cookieValue(res, 'breeze_refresh_token')).toBe('');
    }
    // Both answers install the same successor binding, whatever order the
    // browser applies them in.
    const successors = responses.map((res) => cookieValue(res, AUTH_BINDING_COOKIE_NAME));
    expect(successors[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(successors[1]).toBe(successors[0]);
    expect(successors[0]).not.toBe(session.binding);

    const [after] = await getTestDb().select({ authEpoch: users.authEpoch })
      .from(users).where(eq(users.id, user.id)).limit(1);
    // One global sign-out: the loser found the bearer already dead.
    expect(after!.authEpoch).toBe(before!.authEpoch + 1);
    const families = await getTestDb().select({ revokedAt: refreshTokenFamilies.revokedAt })
      .from(refreshTokenFamilies).where(eq(refreshTokenFamilies.userId, user.id));
    expect(families.length).toBeGreaterThan(0);
    expect(families.every((family) => family.revokedAt instanceof Date)).toBe(true);
    const digest = resolveAuthBinding({ kind: 'browser', value: session.binding }).bindingDigest;
    const [c1] = await getTestDb().select({ state: authBrowserTransitions.state })
      .from(authBrowserTransitions).where(eq(authBrowserTransitions.bindingDigest, digest)).limit(1);
    expect(c1?.state).toBe('retired');
  });

  it('a logout replayed after the first committed is refused by authentication, not a 500', async () => {
    const user = await seedUser();
    const session = await signIn(user.email);

    const first = await logout(session);
    expect(first.status).toBe(200);
    const replay = await logout(session);

    // authMiddleware sees the advanced auth epoch; the logout handler never runs.
    expect(replay.status).toBe(401);
  });
});
