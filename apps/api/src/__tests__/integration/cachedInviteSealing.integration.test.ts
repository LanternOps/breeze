/**
 * The one-time invite sealing step against real Redis and real Postgres:
 * invites stored by an earlier release are moved, sealed, to their sealed key
 * with their remaining lifetime (the earlier key is removed), completion is recorded in the database, a second run (or a second
 * replica) does nothing more, and once it has finished the readers refuse an
 * unsealed invite like an unknown token. Also: a key of another type does not
 * block completion, the time limit closes the window when the step never
 * completes, and two instances with no shared in-process state agree.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run -c vitest.integration.config.ts \
 *     src/__tests__/integration/cachedInviteSealing.integration.test.ts
 */
import './setup';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { getTestDb, getTestRedis } from './setup';
import { systemOneTimeTasks } from '../../db/schema';

const RUN = !!process.env.REDIS_URL;

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
/** Where a sealed invite lives: the earlier key with a `sealed:` segment before the token hash. */
const sealedKeyOf = (key: string) => key.replace(/:([0-9a-f]{64})$/, ':sealed:$1');
const DAY_MS = 24 * 60 * 60 * 1000;

describe.skipIf(!RUN)('one-time invite sealing (real Redis + Postgres)', () => {
  type Sealing = typeof import('../../services/cachedInviteSealing');
  type SealingState = typeof import('../../services/cachedInviteSealingState');
  type StaffGrant = typeof import('../../services/staffInviteGrant');
  type Tokens = typeof import('../../routes/portal/capabilityTokens');
  type Sealed = typeof import('../../services/serverSealedGrant');
  type RedisMod = typeof import('../../services/redis');
  let sealing: Sealing;
  let state: SealingState;
  let staff: StaffGrant;
  let tokens: Tokens;
  let sealed: Sealed;
  let redisMod: RedisMod;
  const savedBackend = process.env.PORTAL_STATE_BACKEND;

  beforeAll(async () => {
    // The portal readers pick their backend at module load: take Redis.
    process.env.PORTAL_STATE_BACKEND = 'redis';
    vi.resetModules();
    sealing = await import('../../services/cachedInviteSealing');
    state = await import('../../services/cachedInviteSealingState');
    staff = await import('../../services/staffInviteGrant');
    tokens = await import('../../routes/portal/capabilityTokens');
    sealed = await import('../../services/serverSealedGrant');
    redisMod = await import('../../services/redis');
    expect((await import('../../routes/portal/schemas')).PORTAL_USE_REDIS).toBe(true);
  });

  afterAll(async () => {
    await redisMod?.closeRedis();
    if (savedBackend === undefined) delete process.env.PORTAL_STATE_BACKEND;
    else process.env.PORTAL_STATE_BACKEND = savedBackend;
    vi.resetModules();
  });

  beforeEach(async () => {
    await getTestDb().delete(systemOneTimeTasks).where(inArray(systemOneTimeTasks.taskKey, ['seal-cached-invites:v1', 'seal-cached-invites:v1:limit-reported']));
    state.__testOnly.reset();
    await getTestRedis().flushdb();
  });

  const portalV2 = (over: Record<string, unknown> = {}) => ({
    v: 2, purpose: 'invite', portalUserId: randomUUID(), orgId: randomUUID(), email: 'pat@acme.example', authEpoch: 2, ...over,
  });

  /** Rows recording that the step finished (the row itself is written when this version first starts). */
  async function markerRows(): Promise<number> {
    const rows = await getTestDb()
      .select()
      .from(systemOneTimeTasks)
      .where(and(eq(systemOneTimeTasks.taskKey, 'seal-cached-invites:v1'), isNotNull(systemOneTimeTasks.completedAt)));
    return rows.length;
  }

  it('seals earlier-release invites with their remaining lifetime, leaves everything else alone, and records completion', async () => {
    const redis = getTestRedis();
    const staffUser = randomUUID();
    const staffKey = `invite:${sha('staff-token')}`;
    const v2 = portalV2();
    const portalKey = `portal:invite:${sha('portal-token')}`;
    const legacyPortalUser = randomUUID();
    const legacyKey = `portal:invite:${sha('legacy-token')}`;
    const junkStaffKey = `invite:${sha('junk-staff')}`;
    const junkPortalKey = `portal:invite:${sha('junk-portal')}`;
    const foreverKey = `invite:${sha('no-lifetime')}`;
    const tooLongKey = `invite:${sha('too-long')}`;
    const oddKey = 'invite:not-a-token-hash';
    const indexKey = `invite-user:${staffUser}`;
    const resetKey = `portal:reset:${sha('reset-token')}`;

    await redis.set(staffKey, staffUser, 'PX', 3 * DAY_MS);
    await redis.set(portalKey, JSON.stringify(v2), 'PX', 2 * DAY_MS);
    await redis.set(legacyKey, JSON.stringify({ portalUserId: legacyPortalUser }), 'PX', DAY_MS);
    await redis.set(junkStaffKey, 'not-a-user-id', 'PX', DAY_MS);
    await redis.set(junkPortalKey, JSON.stringify({ v: 2, purpose: 'reset', portalUserId: 'x', orgId: 'y', email: 'z', authEpoch: 1 }), 'PX', DAY_MS);
    await redis.set(foreverKey, randomUUID());
    await redis.set(tooLongKey, randomUUID(), 'PX', 30 * DAY_MS);
    await redis.set(oddKey, randomUUID(), 'PX', DAY_MS);
    await redis.set(indexKey, sha('staff-token'), 'PX', 3 * DAY_MS);
    await redis.set(resetKey, JSON.stringify({ v: 2, purpose: 'reset' }), 'PX', 60_000);
    const staffTtlBefore = await redis.pttl(staffKey);

    const outcome = await sealing.sealCachedInvites({ redis: redisMod.getRedis(), scanCount: 10 });

    expect(outcome).toEqual({
      status: 'done',
      recorded: true,
      stats: { scanned: 7, sealed: 3, alreadySealed: 0, contended: 0, skipped: 4, unreadable: 0 },
    });
    expect(await markerRows()).toBe(1);

    // Moved to its sealed key and sealed for it, same claims, remaining lifetime
    // kept; the earlier key, which a release before sealing reads, is gone.
    expect(await redis.exists(staffKey, portalKey, legacyKey)).toBe(0);
    const staffRaw = (await redis.get(sealedKeyOf(staffKey)))!;
    expect(sealed.openServerSealedGrant('staff-invite', sealedKeyOf(staffKey), staffRaw)).toEqual({ ok: true, claims: { userId: staffUser } });
    const staffTtlAfter = await redis.pttl(sealedKeyOf(staffKey));
    expect(staffTtlAfter).toBeLessThanOrEqual(staffTtlBefore);
    expect(staffTtlAfter).toBeGreaterThan(staffTtlBefore - 10_000);
    expect(sealed.openServerSealedGrant('portal-invite', sealedKeyOf(portalKey), (await redis.get(sealedKeyOf(portalKey)))!))
      .toEqual({ ok: true, claims: v2 });
    expect(sealed.openServerSealedGrant('portal-invite', sealedKeyOf(legacyKey), (await redis.get(sealedKeyOf(legacyKey)))!))
      .toEqual({ ok: true, claims: { portalUserId: legacyPortalUser } });
    expect(await redis.pttl(sealedKeyOf(portalKey))).toBeGreaterThan(2 * DAY_MS - 10_000);

    // The per-user index now names the sealed key, so an earlier release's
    // resend (`DEL invite:<index value>`) still revokes the moved invite.
    expect(await redis.get(indexKey)).toBe(`sealed:${sha('staff-token')}`);

    // Untouched: wrong shape, no lifetime, too long a lifetime, other key shapes and families.
    expect(await redis.get(junkStaffKey)).toBe('not-a-user-id');
    expect((await redis.get(junkPortalKey))!.startsWith('{')).toBe(true);
    expect(await redis.pttl(foreverKey)).toBe(-1);
    expect((await redis.get(tooLongKey))!.startsWith('sg1.')).toBe(false);
    expect((await redis.get(oddKey))!.startsWith('sg1.')).toBe(false);
    expect(await redis.get(resetKey)).toBe(JSON.stringify({ v: 2, purpose: 'reset' }));

    // The readers now honour the sealed invites…
    expect(await staff.readStaffInviteGrant(redis, sha('staff-token'))).toEqual({ status: 'ok', userId: staffUser, legacy: false });
    expect(await tokens.peekPortalCapabilityToken('invite', 'portal-token')).toEqual({ format: 'v2', payload: v2 });
    expect(await tokens.consumePortalCapabilityToken('invite', 'legacy-token')).toEqual({ format: 'legacy', portalUserId: legacyPortalUser });
    // …and refuse what was left unsealed, like an unknown token.
    expect(await staff.readStaffInviteGrant(redis, sha('no-lifetime'))).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: expect.any(String), key: expect.stringMatching(/^invite:[0-9a-f]{64}$/) } });
    expect(await tokens.consumePortalCapabilityToken('invite', 'junk-portal')).toBeNull();
  });

  it('a second run is a no-op, and an unsealed invite written after completion is neither sealed nor honoured', async () => {
    const redis = getTestRedis();
    await redis.set(`invite:${sha('before')}`, randomUUID(), 'PX', DAY_MS);
    expect(await sealing.sealCachedInvites({ redis: redisMod.getRedis() })).toMatchObject({ status: 'done', recorded: true });

    const lateUser = randomUUID();
    const lateKey = `invite:${sha('late')}`;
    await redis.set(lateKey, lateUser, 'PX', DAY_MS);
    // A fresh process (cleared in-process answer) still reads completion from the database,
    // even when the cache has been cleared of everything else.
    state.__testOnly.reset();
    expect(await sealing.sealCachedInvites({ redis: redisMod.getRedis() })).toEqual({ status: 'already_complete' });
    expect(await redis.get(lateKey)).toBe(lateUser);
    state.__testOnly.reset();
    expect(await staff.readStaffInviteGrant(redis, sha('late'))).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: expect.any(String), key: expect.stringMatching(/^invite:[0-9a-f]{64}$/) } });
  });

  it('two replicas at once: every invite is sealed exactly once and nothing fails', async () => {
    const redis = getTestRedis();
    const users = Array.from({ length: 60 }, () => randomUUID());
    for (const [i, user] of users.entries()) {
      await redis.set(`invite:${sha(`concurrent-${i}`)}`, user, 'PX', DAY_MS);
    }

    const [a, b] = await Promise.all([
      sealing.sealCachedInvites({ redis: redisMod.getRedis(), scanCount: 10 }),
      sealing.sealCachedInvites({ redis: redisMod.getRedis(), scanCount: 10 }),
    ]);

    const statsOf = (o: typeof a) => ('stats' in o ? o.stats : null);
    const total = [statsOf(a), statsOf(b)].filter(Boolean).reduce((n, s) => n + s!.sealed, 0);
    expect(total).toBe(users.length);
    for (const o of [a, b]) {
      expect(['done', 'superseded', 'already_complete']).toContain(o.status);
      if ('stats' in o) expect(o.stats?.unreadable).toBe(0);
    }
    for (const [i, user] of users.entries()) {
      const key = sealedKeyOf(`invite:${sha(`concurrent-${i}`)}`);
      expect(sealed.openServerSealedGrant('staff-invite', key, (await redis.get(key))!)).toEqual({ ok: true, claims: { userId: user } });
    }
    expect(await markerRows()).toBe(1);
  });

  it('a value changed between read and write is left as changed (compare-and-move)', async () => {
    const redis = getTestRedis();
    const key = `invite:${sha('raced')}`;
    await redis.set(key, randomUUID(), 'PX', DAY_MS);
    const replacement = randomUUID();

    const outcome = await sealing.sealCachedInvites({
      redis: redisMod.getRedis(),
      beforeWrite: async (k) => { if (k === key) await redis.set(key, replacement, 'PX', DAY_MS); },
    });

    expect(outcome).toMatchObject({ status: 'done', recorded: true, stats: { sealed: 0, contended: 1, unreadable: 0 } });
    expect(await redis.get(key)).toBe(replacement);
    expect(await redis.exists(sealedKeyOf(key))).toBe(0);
  });
  it('a key of another type under an invite name is skipped and does not keep completion from being recorded', async () => {
    const redis = getTestRedis();
    const user = randomUUID();
    const goodKey = `invite:${sha('good')}`;
    await redis.set(goodKey, user, 'PX', DAY_MS);
    await redis.hset(`invite:${sha('a-hash')}`, 'a', 'b');
    await redis.rpush(`portal:invite:${sha('a-list')}`, 'x');

    const outcome = await sealing.sealCachedInvites({ redis: redisMod.getRedis(), scanCount: 10 });

    expect(outcome).toMatchObject({ status: 'done', recorded: true, stats: { sealed: 1, unreadable: 2 } });
    expect(await markerRows()).toBe(1);
    expect(sealed.openServerSealedGrant('staff-invite', sealedKeyOf(goodKey), (await redis.get(sealedKeyOf(goodKey)))!)).toEqual({ ok: true, claims: { userId: user } });
    // Once recorded, an unsealed invite planted later is refused.
    await redis.set(`invite:${sha('planted')}`, randomUUID(), 'PX', DAY_MS);
    state.__testOnly.reset();
    expect(await staff.readStaffInviteGrant(redis, sha('planted'))).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: expect.any(String), key: expect.stringMatching(/^invite:[0-9a-f]{64}$/) } });
  });

  it('the time limit passes with the step never completing: readers refuse unsealed invites and the step seals nothing', async () => {
    const redis = getTestRedis();
    const staffUser = randomUUID();
    await redis.set(`invite:${sha('stale-staff')}`, staffUser, 'PX', DAY_MS);
    await redis.set(`portal:invite:${sha('stale-portal')}`, JSON.stringify(portalV2()), 'PX', DAY_MS);

    // Before the limit and before completion, the readers honour them (and the
    // first read records when this version started).
    expect(await staff.readStaffInviteGrant(redis, sha('stale-staff'))).toEqual({ status: 'ok', userId: staffUser, legacy: true });
    const startRows = await getTestDb().select().from(systemOneTimeTasks).where(eq(systemOneTimeTasks.taskKey, 'seal-cached-invites:v1'));
    expect(startRows).toHaveLength(1);
    expect(startRows[0]?.completedAt).toBeNull();

    // This version first started longer ago than the limit; the step never ran.
    await getTestDb()
      .update(systemOneTimeTasks)
      .set({ startedAt: sql`now() - make_interval(secs => ${state.UNSEALED_INVITE_WINDOW_SECONDS + 60})` })
      .where(eq(systemOneTimeTasks.taskKey, 'seal-cached-invites:v1'));
    state.__testOnly.reset();

    expect(await staff.readStaffInviteGrant(redis, sha('stale-staff'))).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: expect.any(String), key: expect.stringMatching(/^invite:[0-9a-f]{64}$/) } });
    expect(await tokens.peekPortalCapabilityToken('invite', 'stale-portal')).toBeNull();

    expect(await sealing.sealCachedInvites({ redis: redisMod.getRedis() })).toMatchObject({ status: 'expired' });
    expect(await redis.get(`invite:${sha('stale-staff')}`)).toBe(staffUser);
    expect(await markerRows()).toBe(0);

    // Reported by the first boot that sees it, not by later boots.
    const noSleep = async () => undefined;
    expect(await sealing.runCachedInviteSealing({ redis: redisMod.getRedis(), sleep: noSleep })).toMatchObject({ status: 'expired', firstReport: true });
    expect(await sealing.runCachedInviteSealing({ redis: redisMod.getRedis(), sleep: noSleep })).toMatchObject({ status: 'expired', firstReport: false });
    expect(await markerRows()).toBe(0);
  });

  it('two instances that share no in-process state agree through the database', async () => {
    const redis = getTestRedis();
    // A second, separate copy of the step, the record and the staff reader.
    vi.resetModules();
    const sealingB = await import('../../services/cachedInviteSealing');
    const stateB = await import('../../services/cachedInviteSealingState');
    const staffB = await import('../../services/staffInviteGrant');
    expect(stateB).not.toBe(state);

    const users = Array.from({ length: 40 }, () => randomUUID());
    for (const [i, user] of users.entries()) {
      await redis.set(`invite:${sha(`pair-${i}`)}`, user, 'PX', DAY_MS);
    }
    // B reads first and caches "still honoured" for a short while.
    const earlyUser = randomUUID();
    await redis.set(`invite:${sha('early')}`, earlyUser, 'PX', DAY_MS);
    expect(await staffB.readStaffInviteGrant(redis, sha('early'))).toEqual({ status: 'ok', userId: earlyUser, legacy: true });

    const [a, b] = await Promise.all([
      sealing.sealCachedInvites({ redis: redisMod.getRedis(), scanCount: 10 }),
      sealingB.sealCachedInvites({ redis: redisMod.getRedis(), scanCount: 10 }),
    ]);
    const sealedBy = (o: typeof a) => ('stats' in o ? (o.stats?.sealed ?? 0) : 0);
    expect(sealedBy(a) + sealedBy(b)).toBe(users.length + 1);
    expect(await markerRows()).toBe(1);

    // An unsealed invite planted after completion: A refuses it, and so does B
    // once its short cache has lapsed, without anything shared in process.
    await redis.set(`invite:${sha('after')}`, randomUUID(), 'PX', DAY_MS);
    expect(await staff.readStaffInviteGrant(redis, sha('after'))).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: expect.any(String), key: expect.stringMatching(/^invite:[0-9a-f]{64}$/) } });
    const realNow = Date.now;
    const later = realNow() + stateB.UNSEALED_INVITE_ANSWER_CACHE_MS + 1_000;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => later);
    try {
      expect(await staffB.readStaffInviteGrant(redis, sha('after'))).toEqual({ status: 'refused', reason: 'unsealed', redis: { raw: expect.any(String), key: expect.stringMatching(/^invite:[0-9a-f]{64}$/) } });
    } finally {
      spy.mockRestore();
    }
  });
});
