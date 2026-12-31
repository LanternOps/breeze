/**
 * Refresh-Token Family Revocation Integration Tests
 *
 * Verifies that when a revoked refresh-token JTI is replayed (token-reuse
 * detection), the entire token family is revoked — so the legitimate user's
 * later refresh ALSO fails. This is the OAuth 2.1 "automatic reuse detection"
 * pattern (RFC 9700 / draft-ietf-oauth-security-topics §4.13.2).
 *
 * Without family revocation, an attacker who races the legitimate user could
 * hold a fully-valid parallel session: rotation only invalidates the *old*
 * jti, so whichever side gets there first establishes a new token pair and
 * the other side gets one rejection. Family revocation closes the race by
 * killing every token derived from the originally-stolen pair.
 *
 * See Task 7 of the launch-readiness fixes plan.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { generate, generateSecret } from 'otplib';
import { authRoutes } from '../../routes/auth';
import { encryptMfaTotpSecret } from '../../services/mfaSecretCrypto';
import { auditLogs, refreshTokenFamilies, users } from '../../db/schema';
import { verifyToken } from '../../services/jwt';
import * as tokenRevocation from '../../services/tokenRevocation';
import { rotateRefreshTokenFamilyCurrentJti } from '../../services/refreshTokenFamily';
import { db, withSystemDbAccessContext } from '../../db';
import { getRedis } from '../../services/redis';
import { bootstrapAuthBinding, createPartner, createUser } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

// Import setup to initialize database connection
import './setup';

interface RefreshCookies {
  refreshCookieValue: string;
  csrfCookieValue: string;
  csrfHeaderValue: string;
}

function extractCookies(setCookieHeader: string): RefreshCookies | null {
  const parts = setCookieHeader
    .split(',')
    .map((part) => part.trim());
  const refreshCookie = parts.find((part) => part.startsWith('breeze_refresh_token='));
  const csrfCookie = parts.find((part) => part.startsWith('breeze_csrf_token='));
  if (!refreshCookie || !csrfCookie) return null;

  const refreshCookieValue = refreshCookie.split(';')[0];
  const csrfCookieValue = csrfCookie.split(';')[0];
  if (!refreshCookieValue || !csrfCookieValue) return null;

  const csrfHeaderValue = decodeURIComponent(csrfCookieValue.split('=')[1] ?? '');
  return { refreshCookieValue, csrfCookieValue, csrfHeaderValue };
}

async function loginAndExtractCookies(
  app: Hono,
  email: string,
  password: string,
  binding: string
): Promise<RefreshCookies> {
  const res = await app.request('/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: binding },
    body: JSON.stringify({ email, password })
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const cookies = extractCookies(setCookie);
  if (!cookies) {
    throw new Error(`Failed to extract refresh/csrf cookies from login: ${setCookie}`);
  }
  return cookies;
}

async function refreshWithCookies(
  app: Hono,
  cookies: RefreshCookies,
  binding: string
): Promise<{ response: Response; status: number; nextCookies: RefreshCookies | null }> {
  const res = await app.request('/auth/refresh', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-breeze-csrf': cookies.csrfHeaderValue,
      // /auth/refresh is a session-issuance path too — a successful
      // login/refresh never rotates the binding (only a
      // 428/rotation-required response does), so the same binding cookie
      // captured at login remains valid across every refresh in a test.
      Cookie: `${cookies.refreshCookieValue}; ${cookies.csrfCookieValue}; ${binding}`
    },
    body: JSON.stringify({})
  });

  const setCookie = res.headers.get('set-cookie') ?? '';
  const nextCookies = res.status === 200 ? extractCookies(setCookie) : null;
  return { response: res, status: res.status, nextCookies };
}

function rejectRefreshJtiReads() {
  const redis = getRedis();
  if (!redis) throw new Error('A Redis client is required for the refresh test');

  const get = redis.get.bind(redis);
  return vi.spyOn(redis, 'get').mockImplementation((key, callback) => {
    if (String(key).startsWith('token:refresh:revoked:')) {
      return Promise.reject(new Error('Command timed out'));
    }
    return get(key, callback);
  });
}

async function refreshClaims(cookies: RefreshCookies) {
  const value = cookies.refreshCookieValue.slice('breeze_refresh_token='.length);
  const claims = await verifyToken(decodeURIComponent(value));
  if (!claims?.fam || !claims.jti) throw new Error('Expected a family and JTI in the refresh cookie');
  return { familyId: claims.fam, marker: `token:refresh:revoked:${claims.jti}` };
}

describe('Refresh-Token Family Revocation (Task 7)', () => {
  let app: Hono;
  let testPartnerId: string;
  let prevGrace: string | undefined;
  let binding: string;

  beforeEach(async () => {
    // These tests assert the STRICT reuse-detection contract: an immediate
    // replay of a revoked jti kills the family. The #1107 rotation-leeway
    // (default 15s) would otherwise treat that immediate replay as a benign
    // race, so we pin leeway to 0 here. The benign-race behaviour is covered
    // separately below.
    prevGrace = process.env.REFRESH_ROTATION_GRACE_SECONDS;
    process.env.REFRESH_ROTATION_GRACE_SECONDS = '0';
    app = new Hono();
    app.route('/auth', authRoutes);
    const partner = await createPartner();
    testPartnerId = partner.id;
    binding = (await bootstrapAuthBinding()).cookie;
  });

  afterEach(() => {
    if (prevGrace === undefined) delete process.env.REFRESH_ROTATION_GRACE_SECONDS;
    else process.env.REFRESH_ROTATION_GRACE_SECONDS = prevGrace;
  });

  it('preserves the family through a JTI read outage and rotates on retry', async () => {
    const email = 'refresh-retry@example.com';
    const password = 'FamilyPass123!';
    await createUser({ partnerId: testPartnerId, withMembership: true, email, password });
    const cookies = await loginAndExtractCookies(app, email, password, binding);
    const read = rejectRefreshJtiReads();
    try {
      expect((await refreshWithCookies(app, cookies, binding)).status).toBe(503);
      expect(read).toHaveBeenCalledWith(expect.stringMatching(/^token:refresh:revoked:/));
    } finally {
      read.mockRestore();
    }

    const retry = await refreshWithCookies(app, cookies, binding);
    expect(retry.status).toBe(200);
    expect(retry.nextCookies).toBeTruthy();
  });

  async function rotateOnce(email: string) {
    const password = 'FamilyPass123!';
    await createUser({ partnerId: testPartnerId, withMembership: true, email, password });
    const spent = await loginAndExtractCookies(app, email, password, binding);
    const rotated = await refreshWithCookies(app, spent, binding);
    expect(rotated.status).toBe(200);
    if (!rotated.nextCookies) throw new Error('Expected successor cookies');
    return { spent, current: rotated.nextCookies };
  }

  it('keeps the spent cookie’s family intact until a confirmed replay', async ({ onTestFinished }) => {
    const touch = vi.spyOn(tokenRevocation, 'touchFamilyLastUsed');
    onTestFinished(() => { touch.mockRestore(); });
    const { spent, current } = await rotateOnce('spent-retry@example.com');
    const { familyId, marker } = await refreshClaims(spent);
    // Finish the successful rotation’s telemetry before comparing the full row.
    expect(touch).toHaveBeenCalledExactlyOnceWith(familyId);
    await touch.mock.results[0]?.value;

    const readFamily = async () => {
      const [row] = await getTestDb().select().from(refreshTokenFamilies)
        .where(eq(refreshTokenFamilies.familyId, familyId));
      return row;
    };
    const before = await readFamily();
    expect(before?.revokedAt).toBeNull();
    expect(await getTestRedis().get(marker)).toBe('1');
    const read = rejectRefreshJtiReads();
    // Within the grace window the family row cannot tell a race from a replay (#13513).
    process.env.REFRESH_ROTATION_GRACE_SECONDS = '3600';
    try {
      const refusal = await refreshWithCookies(app, spent, binding);
      expect(refusal.status).toBe(503);
      expect(refusal.response.headers.get('retry-after')).toBe('1');
      expect(read).toHaveBeenCalledWith(marker);
      expect(await readFamily()).toEqual(before);
    } finally {
      read.mockRestore();
      process.env.REFRESH_ROTATION_GRACE_SECONDS = '0';
    }

    expect((await refreshWithCookies(app, spent, binding)).status).toBe(401);
    expect(await readFamily()).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'reuse-detected' });
    expect((await refreshWithCookies(app, current, binding)).status).toBe(401);
  });

  it('ends the family of a token replaced before the grace window, also during a JTI read outage (#13513)', async () => {
    const { spent, current } = await rotateOnce('spent-outage@example.com');
    const { familyId } = await refreshClaims(spent);
    const readFamily = async () => (await getTestDb().select().from(refreshTokenFamilies)
      .where(eq(refreshTokenFamilies.familyId, familyId)))[0];
    const read = rejectRefreshJtiReads();
    try {
      // The current token is no replay, whatever its age.
      expect((await refreshWithCookies(app, current, binding)).status).toBe(503);
      expect((await readFamily())?.revokedAt).toBeNull();
      expect((await refreshWithCookies(app, spent, binding)).status).toBe(401);
    } finally {
      read.mockRestore();
    }
    expect(await readFamily()).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'reuse-detected' });
    expect((await refreshWithCookies(app, current, binding)).status).toBe(401);
  });

  it('enforces durable currentness and family revocation after JTI marker loss', async () => {
    const { spent, current } = await rotateOnce('marker-loss@example.com');
    const { familyId, marker } = await refreshClaims(spent);
    const redis = getTestRedis();
    expect(await redis.del(marker)).toBe(1);

    // Inside the grace a spent token without its marker is a race, as with it.
    process.env.REFRESH_ROTATION_GRACE_SECONDS = '15';
    const stale = await refreshWithCookies(app, spent, binding);
    expect(stale.status).toBe(401);
    expect(await stale.response.json()).toMatchObject({ reason: 'refresh_raced' });

    const rotated = await refreshWithCookies(app, current, binding);
    expect(rotated.status).toBe(200);
    if (!rotated.nextCookies) throw new Error('Expected successor cookies');
    expect(await redis.del((await refreshClaims(current)).marker)).toBe(1);
    const revoked = await getTestDb().update(refreshTokenFamilies)
      .set({ revokedAt: new Date() })
      .where(eq(refreshTokenFamilies.familyId, familyId))
      .returning({ revokedAt: refreshTokenFamilies.revokedAt });
    expect(revoked).toEqual([{ revokedAt: expect.any(Date) }]);
    expect(await redis.get(`refresh-fam-revoked:${familyId}`)).toBeNull();

    const refusal = await refreshWithCookies(app, rotated.nextCookies, binding);
    expect(refusal.status).toBe(401);
    expect(await refusal.response.json()).toEqual({ error: 'Invalid refresh token' });
  });

  it('revokes the entire family when a revoked jti is replayed (reuse detected)', async () => {
    // Seed
    await createUser({
      partnerId: testPartnerId,
      withMembership: true,
      email: 'family@example.com',
      password: 'FamilyPass123!'
    });

    // Step 1: legitimate login → refresh-cookie A
    const cookiesA = await loginAndExtractCookies(
      app,
      'family@example.com',
      'FamilyPass123!',
      binding
    );

    // Step 2: legitimate first refresh → A revoked, cookie B issued
    const r2 = await refreshWithCookies(app, cookiesA, binding);
    expect(r2.status).toBe(200);
    expect(r2.nextCookies).not.toBeNull();
    const cookiesB = r2.nextCookies!;

    // Step 3: attacker replays cookie A (jti is already revoked).
    // Replay must:
    //   - reject the replay (401)
    //   - mark the family as compromised — so subsequent refreshes from ANY
    //     derived token are dead, not just the replayed one.
    const replay = await refreshWithCookies(app, cookiesA, binding);
    expect(replay.status).toBe(401);

    // Step 4: legitimate user's "valid" cookie B is now ALSO dead because
    // the family was revoked. This is the critical assertion that proves
    // family revocation (vs per-jti revocation) is active. Before Task 7
    // this would return 200 because cookie B's jti was never individually
    // revoked.
    const followup = await refreshWithCookies(app, cookiesB, binding);
    expect(followup.status).toBe(401);
  });

  it('rejects a refresh whose family was revoked by an earlier reuse', async () => {
    await createUser({
      partnerId: testPartnerId,
      withMembership: true,
      email: 'famrevoke@example.com',
      password: 'FamilyPass123!'
    });

    const cookiesA = await loginAndExtractCookies(
      app,
      'famrevoke@example.com',
      'FamilyPass123!',
      binding
    );

    // Rotate twice — family is now A→B→C
    const r2 = await refreshWithCookies(app, cookiesA, binding);
    expect(r2.status).toBe(200);
    const cookiesB = r2.nextCookies!;

    const r3 = await refreshWithCookies(app, cookiesB, binding);
    expect(r3.status).toBe(200);
    const cookiesC = r3.nextCookies!;

    // Attacker holds cookie A. Replay triggers family-wide revocation.
    const replay = await refreshWithCookies(app, cookiesA, binding);
    expect(replay.status).toBe(401);

    // Cookie C — the freshest legit token — must also be dead.
    const followup = await refreshWithCookies(app, cookiesC, binding);
    expect(followup.status).toBe(401);
  });

  it('MFA verify path produces a family-tagged refresh token (reuse detection covers MFA cohort)', async () => {
    // Seed an MFA-enabled user with a known TOTP secret so we can drive
    // /mfa/verify deterministically. We then assert family revocation via
    // the same reuse-replay mechanism as the password-only test above —
    // proving the MFA branch attaches a `fam` claim without needing to
    // decode the JWT directly.
    const password = 'MfaFamilyPass123!';
    const email = 'mfafam@example.com';
    const user = await createUser({
      partnerId: testPartnerId,
      withMembership: true,
      email,
      password,
      mfaEnabled: true,
    });

    // Provision MFA secret + method directly. Uses the same encryption path
    // /mfa/enable writes through, so /mfa/verify's decryptMfaSecretForMigration
    // can read it back.
    const mfaSecret = generateSecret({ length: 20 });
    const db = getTestDb() as any;
    await db
      .update(users)
      .set({
        mfaSecret: encryptMfaTotpSecret(mfaSecret),
        mfaMethod: 'totp',
      })
      .where(eq(users.id, user.id));

    // Step 1: /login → mfaRequired=true + tempToken. The pending record's
    // transitionId/browserGeneration is captured from THIS binding cookie, so
    // /mfa/verify below must present the SAME one.
    const loginRes = await app.request('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: binding },
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { mfaRequired: boolean; tempToken: string };
    expect(loginBody.mfaRequired).toBe(true);
    expect(loginBody.tempToken).toBeTruthy();

    // Step 2: /mfa/verify → emits the real refresh cookie
    const totpCode = await generate({ secret: mfaSecret });
    const mfaRes = await app.request('/auth/mfa/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: binding },
      body: JSON.stringify({ tempToken: loginBody.tempToken, code: totpCode }),
    });
    expect(mfaRes.status).toBe(200);
    const mfaSetCookie = mfaRes.headers.get('set-cookie') ?? '';
    const cookiesA = extractCookies(mfaSetCookie);
    expect(cookiesA).not.toBeNull();

    // Step 3: rotate once → cookie B issued, A revoked
    const r2 = await refreshWithCookies(app, cookiesA!, binding);
    expect(r2.status).toBe(200);
    expect(r2.nextCookies).not.toBeNull();
    const cookiesB = r2.nextCookies!;

    // Step 4: replay A → reuse-detection must kill the entire family.
    // If /mfa/verify hadn't tagged the token with `fam`, this would only
    // revoke A's jti and B would survive — the exact bug this test guards
    // against.
    const replay = await refreshWithCookies(app, cookiesA!, binding);
    expect(replay.status).toBe(401);

    // Step 5: B must now also be dead — proof that the MFA-minted token
    // carried a family id.
    const followup = await refreshWithCookies(app, cookiesB, binding);
    expect(followup.status).toBe(401);
  });

  it('issues a new family on each /login (independent revocation scope)', async () => {
    await createUser({
      partnerId: testPartnerId,
      withMembership: true,
      email: 'twofam@example.com',
      password: 'FamilyPass123!'
    });

    // Two separate /login flows = two independent families.
    const cookiesFam1 = await loginAndExtractCookies(
      app,
      'twofam@example.com',
      'FamilyPass123!',
      binding
    );
    const cookiesFam2 = await loginAndExtractCookies(
      app,
      'twofam@example.com',
      'FamilyPass123!',
      binding
    );

    // Rotate family 1, then replay original → kills family 1.
    const r1 = await refreshWithCookies(app, cookiesFam1, binding);
    expect(r1.status).toBe(200);
    const cookiesFam1B = r1.nextCookies!;

    const replay = await refreshWithCookies(app, cookiesFam1, binding);
    expect(replay.status).toBe(401);

    // Family 1's derived token is dead…
    const dead = await refreshWithCookies(app, cookiesFam1B, binding);
    expect(dead.status).toBe(401);

    // …but family 2 must still be alive — separate /login = separate family.
    const stillAlive = await refreshWithCookies(app, cookiesFam2, binding);
    expect(stillAlive.status).toBe(200);
  });
});

describe('Refresh-Token Rotation Leeway (#1107)', () => {
  let app: Hono;
  let testPartnerId: string;
  let prevGrace: string | undefined;
  let binding: string;

  beforeEach(async () => {
    // Exercise the leeway path with a generous window so an immediate replay
    // lands inside it.
    prevGrace = process.env.REFRESH_ROTATION_GRACE_SECONDS;
    process.env.REFRESH_ROTATION_GRACE_SECONDS = '30';
    app = new Hono();
    app.route('/auth', authRoutes);
    const partner = await createPartner();
    testPartnerId = partner.id;
    binding = (await bootstrapAuthBinding()).cookie;
  });

  afterEach(() => {
    if (prevGrace === undefined) delete process.env.REFRESH_ROTATION_GRACE_SECONDS;
    else process.env.REFRESH_ROTATION_GRACE_SECONDS = prevGrace;
  });

  it('does NOT kill the family when a just-rotated jti is replayed within the leeway window', async () => {
    await createUser({
      partnerId: testPartnerId,
      withMembership: true,
      email: 'leeway@example.com',
      password: 'FamilyPass123!'
    });

    // login → A
    const cookiesA = await loginAndExtractCookies(app, 'leeway@example.com', 'FamilyPass123!', binding);

    // rotate A → B (A revoked, grace marker dropped for A)
    const r2 = await refreshWithCookies(app, cookiesA, binding);
    expect(r2.status).toBe(200);
    const cookiesB = r2.nextCookies!;

    // Replay A immediately (multi-tab / reload-mid-flight). Within the leeway
    // window this is a benign race: rejected (can't mint) but the family must
    // SURVIVE so the winning sibling's cookie B keeps working.
    const replay = await refreshWithCookies(app, cookiesA, binding);
    expect(replay.status).toBe(401);

    // The critical assertion: B is still alive — the family was NOT revoked.
    const followup = await refreshWithCookies(app, cookiesB, binding);
    expect(followup.status).toBe(200);
  });
});

/**
 * The family row decides on its own whether a presented token was exchanged
 * before, so none of these cases depends on what Redis remembers. Redis is
 * emptied in every test (a restart without data, a failover to a standby that
 * was behind).
 */
describe('Refresh-token reuse decided from the family row', () => {
  const GRACE_SECONDS = 1;
  const password = 'FamilyPass123!';
  const pastTheGrace = () => new Promise((resolve) => setTimeout(resolve, GRACE_SECONDS * 1000 + 1_100));
  let app: Hono;
  let partnerId: string;
  let binding: string;
  let prevGrace: string | undefined;

  beforeEach(async () => {
    prevGrace = process.env.REFRESH_ROTATION_GRACE_SECONDS;
    process.env.REFRESH_ROTATION_GRACE_SECONDS = String(GRACE_SECONDS);
    app = new Hono();
    app.route('/auth', authRoutes);
    partnerId = (await createPartner()).id;
    binding = (await bootstrapAuthBinding()).cookie;
  });

  afterEach(() => {
    if (prevGrace === undefined) delete process.env.REFRESH_ROTATION_GRACE_SECONDS;
    else process.env.REFRESH_ROTATION_GRACE_SECONDS = prevGrace;
  });

  async function signedInAndRotatedOnce(email: string) {
    await createUser({ partnerId, withMembership: true, email, password });
    const spent = await loginAndExtractCookies(app, email, password, binding);
    const { familyId } = await refreshClaims(spent);
    const [beforeRotation] = await getTestDb().select().from(refreshTokenFamilies)
      .where(eq(refreshTokenFamilies.familyId, familyId));
    const rotated = await refreshWithCookies(app, spent, binding);
    expect(rotated.status).toBe(200);
    return { spent, current: rotated.nextCookies!, familyId, beforeRotation: beforeRotation! };
  }

  const emptyRedis = () => getTestRedis().flushdb();
  const family = async (familyId: string) => (await getTestDb().select().from(refreshTokenFamilies)
    .where(eq(refreshTokenFamilies.familyId, familyId)))[0]!;

  it('ends the chain, and records it, when a spent token comes back after the grace', async () => {
    const { spent, current, familyId } = await signedInAndRotatedOnce('row-reuse@example.com');
    await emptyRedis();
    await pastTheGrace();

    const replay = await refreshWithCookies(app, spent, binding);
    expect(replay.status).toBe(401);
    expect(await replay.response.json()).toEqual({ error: 'Invalid refresh token' });
    expect(await family(familyId)).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'reuse-detected' });
    expect((await refreshWithCookies(app, current, binding)).status).toBe(401);

    await vi.waitFor(async () => {
      const rows = await getTestDb().select({ details: auditLogs.details }).from(auditLogs).where(and(
        eq(auditLogs.action, 'auth.refresh.reuse_detected'),
        eq(auditLogs.resourceId, familyId),
      ));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({ detection: 'family_record' });
    });
  });

  it('keeps the person signed in who holds the current token, however long the pause was', async () => {
    const { current } = await signedInAndRotatedOnce('row-current@example.com');
    await emptyRedis();
    await pastTheGrace();
    const next = await refreshWithCookies(app, current, binding);
    expect(next.status).toBe(200);
    expect((await refreshWithCookies(app, next.nextCookies!, binding)).status).toBe(200);
  });

  it('treats a spent token inside the grace as a race and leaves the chain alone', async () => {
    process.env.REFRESH_ROTATION_GRACE_SECONDS = '60';
    const { spent, current, familyId } = await signedInAndRotatedOnce('row-race@example.com');
    await emptyRedis();
    const loser = await refreshWithCookies(app, spent, binding);
    expect(loser.status).toBe(401);
    expect(await loser.response.json()).toMatchObject({ reason: 'refresh_raced' });
    expect(loser.response.headers.get('set-cookie')).toBeNull();
    expect((await family(familyId)).revokedAt).toBeNull();
    expect((await refreshWithCookies(app, current, binding)).status).toBe(200);
  });

  it('never calls a request reuse that lost its rotation while it waited, however long that took', async () => {
    await createUser({ partnerId, withMembership: true, email: 'row-slow@example.com', password });
    const shared = await loginAndExtractCookies(app, 'row-slow@example.com', password, binding);
    const { familyId } = await refreshClaims(shared);
    await emptyRedis();

    // Hold the family row longer than the grace: all requests read it as
    // current, then queue for the lock and exchange one after the other.
    let requests!: Promise<Awaited<ReturnType<typeof refreshWithCookies>>[]>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM refresh_token_families WHERE family_id = ${familyId} FOR UPDATE`);
      requests = Promise.all(Array.from({ length: 4 }, () => refreshWithCookies(app, shared, binding)));
      // At least one is past its own read of the row and waits for the lock.
      await vi.waitFor(async () => {
        const [row] = await getTestDb().execute<{ waiting: number }>(sql`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND usename = 'breeze_app'`);
        expect(Number(row!.waiting)).toBeGreaterThan(0);
      }, { timeout: 10_000, interval: 50 });
      await pastTheGrace();
    });
    const results = await requests;

    const winners = results.filter((result) => result.status === 200);
    expect(winners).toHaveLength(1);
    expect((await family(familyId)).revokedAt).toBeNull();
    expect((await refreshWithCookies(app, winners[0]!.nextCookies!, binding)).status).toBe(200);
  });

  /**
   * One rotation in its own transaction, as /refresh does it, stalled for
   * longer than the grace: before the row is written (a wait for a lock) or
   * between the write and the commit. `afterCommit` is what the route does then.
   */
  async function stalledRotation(spent: RefreshCookies, stall: 'before the write' | 'before the commit') {
    const claims = await verifyToken(decodeURIComponent(spent.refreshCookieValue.slice('breeze_refresh_token='.length)));
    await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      if (stall === 'before the write') await pastTheGrace();
      await rotateRefreshTokenFamilyCurrentJti(tx, {
        familyId: claims!.fam!, userId: claims!.sub, presentedJti: claims!.jti!, successorJti: 'synthetic-successor',
      });
      if (stall === 'before the commit') await pastTheGrace();
    }));
    return async () => {
      await tokenRevocation.markRefreshTokenJtiRotated(claims!.jti!);
      await tokenRevocation.touchFamilyLastUsed(claims!.fam!);
    };
  }

  it.each(['before the write', 'before the commit'] as const)(
    'a sibling that reads just after a rotation that stalled %s lost a race',
    async (stall) => {
      const email = `row-stall-${stall.replaceAll(' ', '-')}@example.com`;
      await createUser({ partnerId, withMembership: true, email, password });
      const shared = await loginAndExtractCookies(app, email, password, binding);
      const { familyId } = await refreshClaims(shared);
      const afterCommit = await stalledRotation(shared, stall);

      // The winner has committed; its marker lands a moment later.
      const sibling = refreshWithCookies(app, shared, binding);
      await new Promise((resolve) => setTimeout(resolve, 150));
      await afterCommit();

      const answer = await sibling;
      expect(answer.status).toBe(401);
      expect(await answer.response.json()).toMatchObject({ reason: 'refresh_raced' });
      expect((await family(familyId)).revokedAt).toBeNull();
    },
  );

  it('leaves a family alone that has no record of its current token yet', async () => {
    const { current, familyId } = await signedInAndRotatedOnce('row-legacy@example.com');
    await getTestDb().update(refreshTokenFamilies).set({ currentRefreshJtiDigest: null })
      .where(eq(refreshTokenFamilies.familyId, familyId));
    await emptyRedis();
    await pastTheGrace();
    expect((await refreshWithCookies(app, current, binding)).status).toBe(200);
    expect(await family(familyId)).toMatchObject({ revokedAt: null, currentRefreshJtiDigest: expect.any(String) });
  });

  it('does not punish the holder of the latest token when the database lost the rotation that issued it', async ({ onTestFinished }) => {
    const touch = vi.spyOn(tokenRevocation, 'touchFamilyLastUsed');
    onTestFinished(() => { touch.mockRestore(); });
    const { current, familyId, beforeRotation } = await signedInAndRotatedOnce('row-lost-commit@example.com');
    await touch.mock.results[0]?.value;
    // What a standby that was behind shows after it took over: the row as it was
    // before the rotation. Two seconds earlier, so the whole-second `iat` of the
    // client's token is later than it.
    await getTestDb().update(refreshTokenFamilies).set({
      currentRefreshJtiDigest: beforeRotation.currentRefreshJtiDigest,
      lastUsedAt: new Date(beforeRotation.lastUsedAt.getTime() - 2_000),
    }).where(eq(refreshTokenFamilies.familyId, familyId));
    await emptyRedis();
    await pastTheGrace();

    const refused = await refreshWithCookies(app, current, binding);
    expect(refused.status).toBe(401);
    expect(await refused.response.json()).toMatchObject({ reason: 'refresh_raced' });
    expect((await family(familyId)).revokedAt).toBeNull();
  });
});
