/**
 * A person who signs out also ends their direct (WebRTC) desktops; the console
 * signing them out for inactivity does not.
 *
 * Real route handlers, real Postgres (RLS-enforced `breeze_app`) and Redis. The
 * desktop itself is a session row: it "goes on" when the lease renewal the
 * agent asks for every 25 s is granted.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/signOutEndsDirectDesktop.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import postgres, { type Sql } from 'postgres';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The teardown after a sign-out is the fast way; the record in Postgres is what
 * has to hold when it does not get through. Off unless a test turns it on.
 */
const teardown = vi.hoisted(() => ({ runs: false, started: [] as Promise<unknown>[] }));
vi.mock('../../services/remoteSessionTeardown', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/remoteSessionTeardown')>();
  return {
    ...real,
    terminateSignedOutDesktops: (userId: string) => {
      const run = teardown.runs ? real.terminateSignedOutDesktops(userId) : Promise.resolve(0);
      teardown.started.push(run);
      return run;
    },
  };
});

/** Redis away, for the code that asks through getRedis(). */
const redis = vi.hoisted(() => ({ away: false }));
vi.mock('../../services/redis', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../services/redis')>();
  return { ...real, getRedis: () => (redis.away ? null : real.getRedis()) };
});

import { auditLogs, devices, remoteSessions, users } from '../../db/schema';
import { authRoutes } from '../../routes/auth';
import { AUTH_BINDING_COOKIE_NAME } from '../../routes/auth/binding';
import { resolveAuthBinding } from '../../services/authBrowserTransition';
import { createDesktopWsRoutes } from '../../routes/desktopWs';
import { createViewerAccessToken, verifyToken } from '../../services/jwt';
import { recordLateDeliberateSignOut } from '../../services/deliberateSignOut';
import { signInSnapshotOfToken } from '../../services/remoteSessionSignIn';
import { renewRevocationLease } from '../../services/remoteRevocationLease';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const PASSWORD = 'SignOutDesktop123!';
const DATABASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://breeze_test:breeze_test@localhost:5433/breeze_test';

let app: Hono;

beforeAll(() => {
  app = new Hono();
  app.route('/auth', authRoutes);
  app.route('/desktop-ws', createDesktopWsRoutes((() => async () => {}) as never));
});

beforeEach(() => {
  redis.away = false;
  teardown.runs = false;
  teardown.started = [];
});

const cookiePair = (setCookie: string) => setCookie.split(';')[0]!.trim();

async function seed() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role!.id, [{ resource: 'remote', action: 'access' }]);
  const person = async () => {
    const user = await createUser({
      partnerId: partner.id,
      orgId: org.id,
      email: `sign-out-desktop-${randomUUID()}@example.com`,
      password: PASSWORD,
    });
    await assignUserToOrganization(user.id, org.id, role!.id);
    return user;
  };
  const device = async () => {
    const [row] = await getTestDb().insert(devices).values({
      orgId: org.id,
      siteId: site.id,
      agentId: `sign-out-agent-${randomUUID()}`,
      hostname: 'sign-out-host',
      osType: 'linux',
      osVersion: '22.04',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
      revocationLeaseProtocolVersion: 1,
      desktopFenceProtocolVersion: 1,
    }).returning();
    return row!;
  };
  return { org, person, device, user: await person() };
}

type Tab = Awaited<ReturnType<typeof signIn>>;

/** Bootstrap a browser binding, sign in, and return what that browser holds. */
async function signIn(email: string) {
  const boot = await app.request('/auth/browser-binding/bootstrap', { method: 'POST' });
  const binding = cookiePair(boot.headers.getSetCookie()
    .find((v) => v.startsWith(`${AUTH_BINDING_COOKIE_NAME}=`))!).slice(AUTH_BINDING_COOKIE_NAME.length + 1);
  const res = await app.request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: `${AUTH_BINDING_COOKIE_NAME}=${binding}` },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  const { tokens } = await res.json() as { tokens: { accessToken: string } };
  const all = res.headers.getSetCookie();
  return {
    accessToken: tokens.accessToken,
    refresh: cookiePair(all.find((v) => v.startsWith('breeze_refresh_token='))!),
    csrf: cookiePair(all.find((v) => v.startsWith('breeze_csrf_token='))!),
    binding,
  };
}

function signOut(tab: Tab, body?: string, path = '/auth/logout') {
  return app.request(path, {
    method: 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${tab.accessToken}`,
      'x-breeze-csrf': decodeURIComponent(tab.csrf.split('=')[1] ?? ''),
      Origin: 'http://localhost',
      cookie: `${tab.refresh}; ${tab.csrf}; ${AUTH_BINDING_COOKIE_NAME}=${tab.binding}`,
    },
    ...(body === undefined ? {} : { body }),
  });
}

/** What another tab of the same browser holds after `answer`: its own token, the shared cookies. */
function sameBrowserAfter(tab: Tab, answer: Response): Tab {
  const set = (name: string) => answer.headers.getSetCookie().map(cookiePair).find((v) => v.startsWith(`${name}=`));
  return {
    accessToken: tab.accessToken,
    refresh: set('breeze_refresh_token') ?? tab.refresh,
    csrf: set('breeze_csrf_token') ?? tab.csrf,
    binding: set(AUTH_BINDING_COOKIE_NAME)?.slice(AUTH_BINDING_COOKIE_NAME.length + 1) ?? tab.binding,
  };
}

const PERSON = JSON.stringify({ trigger: 'user_request' });
const INACTIVITY = JSON.stringify({ trigger: 'inactivity' });

/** A direct desktop opened with this tab's access token. */
async function openDesktop(
  s: Awaited<ReturnType<typeof seed>>,
  userId: string,
  tab: Tab,
  session: Partial<typeof remoteSessions.$inferInsert> = {},
) {
  const device = await s.device();
  const token = await verifyToken(tab.accessToken);
  const [live] = await getTestDb().select({ permissionsEpoch: users.permissionsEpoch })
    .from(users).where(eq(users.id, userId));
  const [row] = await getTestDb().insert(remoteSessions).values({
    deviceId: device.id,
    orgId: s.org.id,
    userId,
    type: 'desktop',
    status: 'active',
    startedAt: new Date(),
    permissionsEpochSnapshot: Number(live!.permissionsEpoch),
    ...signInSnapshotOfToken(token),
    ...session,
  }).returning();
  return row!.id;
}

const renewal = async (sessionId: string) => {
  const result = await renewRevocationLease(sessionId);
  return result.status === 'revoked' ? result.reason : result.status;
};

const sessionRow = async (sessionId: string) => {
  const [row] = await getTestDb().select({
    status: remoteSessions.status,
    errorMessage: remoteSessions.errorMessage,
    endReason: remoteSessions.endReason,
  }).from(remoteSessions).where(eq(remoteSessions.id, sessionId));
  return row!;
};

const lastAudit = async (userId: string) => {
  const read = () => getTestDb().select({ result: auditLogs.result, details: auditLogs.details })
    .from(auditLogs)
    .where(and(eq(auditLogs.actorId, userId), eq(auditLogs.action, 'user.logout')))
    .orderBy(desc(auditLogs.timestamp));
  await vi.waitFor(async () => expect((await read()).length).toBeGreaterThan(0));
  return (await read())[0]!;
};

describe('a person signs out', () => {
  it('ends every direct desktop of theirs at the next renewal, on all devices, and no one else\'s', async () => {
    const s = await seed();
    const colleague = await s.person();
    const tab = await signIn(s.user.email);
    const otherBrowser = await signIn(s.user.email);
    const mine = [await openDesktop(s, s.user.id, tab), await openDesktop(s, s.user.id, otherBrowser)];
    const theirs = await openDesktop(s, colleague.id, await signIn(colleague.email));
    expect(await renewal(mine[0]!)).toBe('renewed');

    expect((await signOut(tab, PERSON)).status).toBe(200);

    expect(await Promise.all(mine.map(renewal))).toEqual(['signed_out', 'signed_out']);
    expect(await sessionRow(mine[0]!)).toEqual({
      status: 'disconnected', errorMessage: 'revoked:signed_out', endReason: 'access_revoked',
    });
    expect(await renewal(theirs)).toBe('renewed');
    expect(await lastAudit(s.user.id)).toMatchObject({ result: 'success', details: { signOut: 'user_request' } });
  });

  it('decides without Redis', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    await signOut(tab, PERSON);
    expect(await renewRevocationLease(desktop, { redis: null })).toEqual({ status: 'revoked', reason: 'signed_out' });
  });

  it('leaves a desktop alone that was opened after signing in again', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const before = await openDesktop(s, s.user.id, tab);
    await signOut(tab, PERSON);

    const again = await signIn(s.user.email);
    const after = await openDesktop(s, s.user.id, again);
    // The same request once more, late: the old token must not reach the new sign-in.
    expect((await signOut(tab, PERSON)).status).toBe(401);

    expect(await renewal(before)).toBe('signed_out');
    expect(await renewal(after)).toBe('renewed');
  });

  it('ends them at once through the teardown, with the same reason, and spares the later ones', async () => {
    teardown.runs = true;
    const s = await seed();
    const tab = await signIn(s.user.email);
    const before = await openDesktop(s, s.user.id, tab);
    const unrecorded = await openDesktop(s, s.user.id, tab, { authEpochSnapshot: null, mfaEpochSnapshot: null });
    const terminal = await openDesktop(s, s.user.id, tab, { type: 'terminal' });
    const colleague = await s.person();
    const theirs = await openDesktop(s, colleague.id, await signIn(colleague.email));

    expect((await signOut(tab, PERSON)).status).toBe(200);
    const after = await openDesktop(s, s.user.id, await signIn(s.user.email));
    await Promise.all(teardown.started);

    expect((await sessionRow(theirs)).status).toBe('active');
    expect(teardown.started).toHaveLength(1);
    expect(await sessionRow(before)).toEqual({
      status: 'disconnected', errorMessage: 'revoked:signed_out', endReason: 'access_revoked',
    });
    // A renewal that comes after the teardown still names the sign-out.
    expect(await renewal(before)).toBe('signed_out');
    for (const id of [unrecorded, terminal, after]) expect((await sessionRow(id)).status).toBe('active');
  });

  it('tells the viewer why, although its token is no longer good for anything else', async () => {
    teardown.runs = true;
    const s = await seed();
    const tab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    const endedOtherwise = await openDesktop(s, s.user.id, tab, { status: 'disconnected', errorMessage: 'capture failed' });
    const viewer = async (sessionId: string, path: string) => app.request(`/desktop-ws/${sessionId}/viewer/${path}`, {
      headers: { Authorization: `Bearer ${await createViewerAccessToken({
        sub: s.user.id, email: s.user.email, sessionId, exchangeOrigin: 'viewer', mfaSatisfied: true,
      })}` },
    });
    expect((await viewer(desktop, 'session')).status).toBe(200);

    await signOut(tab, PERSON);
    await Promise.all(teardown.started);

    // What the viewer does when the stream drops: ask to reconnect, then why not.
    expect((await viewer(desktop, 'ice-servers')).status).toBe(401);
    const answer = await viewer(desktop, 'session');
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      status: 'disconnected', errorMessage: 'revoked:signed_out', webrtcAnswer: null, agentIceCandidates: [],
    });
    // Only that row: the sign-in is over, so nothing else of it is readable.
    expect((await viewer(endedOtherwise, 'session')).status).not.toBe(200);
  });

  it('works while Redis is away: signed out in Postgres, and the desktop ends', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    redis.away = true;

    expect((await signOut({ ...tab, accessToken: `${tab.accessToken}x` }, PERSON)).status).toBe(401);
    expect((await signOut(tab, PERSON)).status).toBe(200);
    expect(await renewal(desktop)).toBe('signed_out');

    redis.away = false;
    expect((await app.request('/auth/me', { headers: { Authorization: `Bearer ${tab.accessToken}` } })).status).toBe(401);
    expect(await lastAudit(s.user.id)).toMatchObject({ result: 'success', details: { signOut: 'user_request' } });
  });

  it('for inactivity while Redis is away keeps the desktop', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    redis.away = true;
    expect((await signOut(tab, INACTIVITY)).status).toBe(200);
    expect(await renewal(desktop)).toBe('renewed');
  });

  it('through the Cloudflare Access sign-out counts the same', async () => {
    vi.stubEnv('AUTH_BROWSER_TERMINAL_PREPARATION_ENABLED', 'true');
    try {
      const s = await seed();
      const tab = await signIn(s.user.email);
      const desktop = await openDesktop(s, s.user.id, tab);
      expect((await signOut(tab, PERSON, '/auth/cf-access-logout/prepare')).status).toBe(200);
      expect(await renewal(desktop)).toBe('signed_out');
      expect(await lastAudit(s.user.id)).toMatchObject({ result: 'success', details: { signOut: 'user_request' } });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('a sign-out nobody asked for, or that does not say', () => {
  it.each([
    ['for inactivity', INACTIVITY, 'inactivity'],
    ['from a client that sends nothing', undefined, 'not_stated'],
    ['with a value this server does not know', JSON.stringify({ trigger: 'whatever' }), 'not_stated'],
    ['with a body that is not JSON', '{', 'not_stated'],
  ])('%s signs out and keeps the desktop', async (_label, body, recorded) => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);

    expect((await signOut(tab, body)).status).toBe(200);

    expect((await app.request('/auth/me', { headers: { Authorization: `Bearer ${tab.accessToken}` } })).status).toBe(401);
    expect(await renewal(desktop)).toBe('renewed');
    expect(teardown.started).toHaveLength(0);
    expect(await lastAudit(s.user.id)).toMatchObject({ result: 'success', details: { signOut: recorded } });
  });

  it('ends only desktops whose sign-in is recorded', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const old = await openDesktop(s, s.user.id, tab, { authEpochSnapshot: null, mfaEpochSnapshot: null });
    await signOut(tab, PERSON);
    expect(await renewal(old)).toBe('renewed');
  });
});

describe('both kinds of sign-out, in any order', () => {
  it('inactivity after the person: the desktop stays ended', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const otherTab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    expect((await signOut(tab, PERSON)).status).toBe(200);
    expect((await signOut(otherTab, INACTIVITY)).status).toBe(401);
    expect(await renewal(desktop)).toBe('signed_out');
  });

  it('the person after inactivity, in another tab of the same browser, whose cookies are gone by then', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    const otherTab = sameBrowserAfter(tab, await signOut(tab, INACTIVITY));
    expect(otherTab.csrf).toBe('breeze_csrf_token=');
    expect((await signOut(otherTab, PERSON)).status).toBe(401);
    expect(await renewal(desktop)).toBe('signed_out');
  });

  it('inactivity twice, from two tabs: the desktop goes on', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const otherTab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    expect((await signOut(tab, INACTIVITY)).status).toBe(200);
    expect((await signOut(otherTab, INACTIVITY)).status).toBe(401);
    expect(teardown.started).toHaveLength(0);
    expect(await renewal(desktop)).toBe('renewed');
  });

  it('records only a sign-in that is over, and an older request never lowers the record', async () => {
    const s = await seed();
    const record = async () => (await getTestDb().select({ live: users.authEpoch, ended: users.signedOutAuthEpoch })
      .from(users).where(eq(users.id, s.user.id)))[0]!;
    const { live } = await record();
    expect(await recordLateDeliberateSignOut(s.user.id, live)).toBe(false);
    expect((await record()).ended).toBeNull();

    await getTestDb().update(users).set({ authEpoch: live + 2 }).where(eq(users.id, s.user.id));
    expect(await recordLateDeliberateSignOut(s.user.id, live + 1)).toBe(true);
    expect(await recordLateDeliberateSignOut(s.user.id, live)).toBe(false);
    expect((await record()).ended).toBe(live + 1);
  });

  it('the person after inactivity: another tab whose token is no longer good still counts, once', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const otherTab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    expect((await signOut(tab, INACTIVITY)).status).toBe(200);
    expect(await renewal(desktop)).toBe('renewed');

    // Refused as before: this token cannot sign anyone out any more.
    expect((await signOut(otherTab, PERSON)).status).toBe(401);
    expect(await renewal(desktop)).toBe('signed_out');
    expect(await lastAudit(s.user.id)).toMatchObject({
      result: 'success', details: { signOut: 'user_request', alreadySignedOut: true },
    });

    expect((await signOut(otherTab, PERSON)).status).toBe(401);
    expect(teardown.started).toHaveLength(1);
  });

  it('the person signs in again after inactivity and then signs out: the older desktop ends too', async () => {
    const s = await seed();
    const idle = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, idle);
    await signOut(idle, INACTIVITY);
    const again = await signIn(s.user.email);
    expect(await renewal(desktop)).toBe('renewed');
    await signOut(again, PERSON);
    expect(await renewal(desktop)).toBe('signed_out');
  });

  it('a late request with a forged token, or with another kind of token, records nothing', async () => {
    const s = await seed();
    const tab = await signIn(s.user.email);
    const otherTab = await signIn(s.user.email);
    const desktop = await openDesktop(s, s.user.id, tab);
    await signOut(tab, INACTIVITY);
    const refreshToken = decodeURIComponent(otherTab.refresh.slice('breeze_refresh_token='.length));
    expect((await verifyToken(refreshToken))?.type).toBe('refresh');
    expect((await signOut({ ...otherTab, accessToken: refreshToken }, PERSON)).status).toBe(401);
    expect((await signOut({ ...otherTab, accessToken: `${otherTab.accessToken}x` }, PERSON)).status).toBe(401);
    expect(await renewal(desktop)).toBe('renewed');
  });

  it.each([['the person first', [PERSON, INACTIVITY]], ['inactivity first', [INACTIVITY, PERSON]]])(
    'at the same moment, %s: signed out once, and the desktop ends',
    async (_label, bodies) => {
      const s = await seed();
      const tab = await signIn(s.user.email);
      const desktop = await openDesktop(s, s.user.id, tab);
      const digest = resolveAuthBinding({ kind: 'browser', value: tab.binding }).bindingDigest;
      const [before] = await getTestDb().select({ authEpoch: users.authEpoch }).from(users).where(eq(users.id, s.user.id));

      const holder: Sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
      try {
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        let locked!: () => void;
        const lockHeld = new Promise<void>((resolve) => { locked = resolve; });
        const barrier = holder.begin(async (tx) => {
          await tx`SELECT id FROM auth_browser_transitions WHERE binding_digest = ${digest} FOR UPDATE`;
          locked();
          await released;
        });
        await lockHeld;
        const waiting = async (count: number) => vi.waitFor(async () => {
          const rows = await getTestDb().execute<{ waiting: number }>(sql`
            SELECT count(*)::int AS waiting FROM pg_catalog.pg_stat_activity
            WHERE datname = current_database() AND state = 'active'
              AND cardinality(pg_catalog.pg_blocking_pids(pid)) > 0
              AND query ILIKE '%auth_browser_transitions%'`);
          expect(rows[0]?.waiting).toBe(count);
        }, { timeout: 10_000, interval: 10 });
        try {
          // Queue them one after the other: the first in line wins the lock.
          const first = signOut(tab, bodies[0]);
          await waiting(1);
          const second = signOut(tab, bodies[1]);
          await waiting(2);
          release();
          await barrier;
          expect((await Promise.all([first, second])).map((res) => res.status)).toEqual([200, 200]);
        } finally {
          release();
        }
      } finally {
        await holder.end({ timeout: 1 });
      }

      const [after] = await getTestDb().select({ authEpoch: users.authEpoch }).from(users).where(eq(users.id, s.user.id));
      expect(after!.authEpoch).toBe(before!.authEpoch + 1);
      expect(await renewal(desktop)).toBe('signed_out');
    },
  );
});
