/**
 * The one-time invite sealing step against an in-memory cache and an
 * in-memory record of when this version started and whether the step
 * finished. Covers the paths that must never keep unsealed invites honoured:
 * a key of another type, a cache or database error part way through, the
 * cache missing at start, and the time limit passing before the step finishes.
 * Real Redis and Postgres: __tests__/integration/cachedInviteSealing.integration.test.ts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const window = vi.hoisted(() => ({
  completed: false,
  /** Remaining time before unsealed invites are refused regardless. */
  remainingMs: 60 * 60 * 1000,
  reads: 0,
  /** 1-based read numbers that throw (a database error). */
  failReads: new Set<number>(),
  marks: 0,
  /** Whether a boot has already reported the time limit passing without completion. */
  limitReported: false,
  failLimitReport: false,
}));

function readWindow() {
  window.reads += 1;
  if (window.failReads.has(window.reads)) throw new Error('connection terminated unexpectedly');
  return { completed: window.completed, remainingMs: window.completed ? 0 : window.remainingMs };
}

vi.mock('./cachedInviteSealingState', () => ({
  UNSEALED_INVITE_WINDOW_SECONDS: 60 * 60,
  monotonicMs: () => performance.now(),
  readInviteSealingWindow: vi.fn(async () => readWindow()),
  markInviteSealingComplete: vi.fn(async () => {
    window.marks += 1;
    window.completed = true;
  }),
  unsealedInvitesRefused: vi.fn(async () => window.completed || window.remainingMs <= 0),
  claimInviteSealingLimitReport: vi.fn(async () => {
    if (window.failLimitReport) throw new Error('connection terminated unexpectedly');
    if (window.limitReported) return false;
    window.limitReported = true;
    return true;
  }),
}));

const redisProvider = vi.hoisted(() => ({ next: [] as unknown[], fallback: null as unknown }));
vi.mock('./redis', () => ({
  getRedis: vi.fn(() => (redisProvider.next.length > 0 ? redisProvider.next.shift() : redisProvider.fallback)),
}));

// capabilityTokens (portal invite shapes) pulls these in; the step never queries them.
vi.mock('../db', () => ({ db: {}, withSystemDbAccessContext: (fn: () => unknown) => fn(), runOutsideDbContext: (fn: () => unknown) => fn() }));
vi.mock('./tenantStatus', () => ({ getActiveOrgTenant: vi.fn() }));
vi.mock('./auditService', () => ({ createAuditLogAsync: vi.fn(async () => undefined) }));

import { runCachedInviteSealing, sealCachedInvites } from './cachedInviteSealing';
import { openServerSealedGrant } from './serverSealedGrant';

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
/** Where a sealed invite lives: the earlier key with a `sealed:` segment before the token hash. */
const sealedKeyOf = (key: string) => key.replace(/:([0-9a-f]{64})$/, ':sealed:$1');
const DAY_MS = 24 * 60 * 60 * 1000;

type Entry = { type: 'string' | 'hash'; value: string; expiresAt: number | null };

/** Enough of Redis for the step: SCAN with MATCH/COUNT, GET, PTTL, and the compare-and-set script. */
class FakeRedis {
  entries = new Map<string, Entry>();
  /** Command name → number of upcoming calls that fail with a connection error. */
  failNext: Record<string, number> = {};
  /** Keys whose GET fails with a connection error. */
  getConnectionFailures = new Set<string>();

  setString(key: string, value: string, ttlMs: number | null) {
    this.entries.set(key, { type: 'string', value, expiresAt: ttlMs === null ? null : Date.now() + ttlMs });
  }

  setHash(key: string) {
    this.entries.set(key, { type: 'hash', value: '', expiresAt: null });
  }

  private maybeFail(cmd: string) {
    const left = this.failNext[cmd] ?? 0;
    if (left > 0) {
      this.failNext[cmd] = left - 1;
      throw new Error('Connection is closed.');
    }
  }

  private wrongType(): never {
    throw Object.assign(new Error('WRONGTYPE Operation against a key holding the wrong kind of value'), { name: 'ReplyError' });
  }

  /** Key order fixed when a walk starts, so keys moved during it shift nothing (Redis returns every key present throughout). */
  private scanOrder = new Map<string, string[]>();

  async scan(cursor: string, _m: 'MATCH', pattern: string, _c: 'COUNT', count: number): Promise<[string, string[]]> {
    this.maybeFail('scan');
    const prefix = pattern.replace(/\*$/, '');
    if (cursor === '0') this.scanOrder.set(pattern, [...this.entries.keys()].filter((k) => k.startsWith(prefix)).sort());
    const all = this.scanOrder.get(pattern)!;
    const start = Number(cursor);
    const page = all.slice(start, start + count).filter((k) => this.entries.has(k));
    const next = start + count >= all.length ? '0' : String(start + count);
    return [next, page];
  }

  async get(key: string): Promise<string | null> {
    this.maybeFail('get');
    if (this.getConnectionFailures.has(key)) throw new Error('read ECONNRESET');
    const e = this.entries.get(key);
    if (!e) return null;
    if (e.type !== 'string') this.wrongType();
    return e.value;
  }

  async pttl(key: string): Promise<number> {
    const e = this.entries.get(key);
    if (!e) return -2;
    return e.expiresAt === null ? -1 : Math.max(0, e.expiresAt - Date.now());
  }

  /** The compare-and-move script: KEYS[1] → KEYS[2] (or in place with one key), keeping the lifetime. */
  async eval(_script: string, n: number, ...args: string[]): Promise<number> {
    this.maybeFail('eval');
    const key = args[0]!;
    const dest = n >= 2 ? args[1]! : key;
    const [expected, replacement, indexFrom, indexTo] = args.slice(n);
    const e = this.entries.get(key);
    if (e && e.type !== 'string') this.wrongType();
    if (!e || e.value !== expected) return 0;
    if (e.expiresAt === null || e.expiresAt - Date.now() <= 0) return 0;
    this.entries.delete(key);
    this.entries.set(dest, { type: 'string', value: replacement!, expiresAt: e.expiresAt });
    // Optional third key: an index entry rewritten only while it still names the moved key.
    if (n === 3) {
      const index = this.entries.get(args[2]!);
      if (index && index.type === 'string' && index.value === indexFrom) index.value = indexTo!;
    }
    return 1;
  }
}

function asRedis(fake: FakeRedis) {
  return fake as unknown as import('ioredis').default;
}

function quietLogger() {
  return { error: vi.fn(), warn: vi.fn(), log: vi.fn() };
}

const noSleep = vi.fn(async (_ms: number) => undefined);

beforeEach(() => {
  window.completed = false;
  window.remainingMs = 60 * 60 * 1000;
  window.reads = 0;
  window.failReads = new Set();
  window.marks = 0;
  window.limitReported = false;
  window.failLimitReport = false;
  redisProvider.next = [];
  redisProvider.fallback = null;
  noSleep.mockClear();
});

describe('one-time invite sealing step', () => {
  it('seals earlier-release invites and records completion', async () => {
    const fake = new FakeRedis();
    const user = randomUUID();
    const key = `invite:${sha('staff')}`;
    fake.setString(key, user, 3 * DAY_MS);

    const outcome = await sealCachedInvites({ redis: asRedis(fake), logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'done', recorded: true, stats: { sealed: 1 } });
    expect(window.marks).toBe(1);
    expect(openServerSealedGrant('staff-invite', sealedKeyOf(key), fake.entries.get(sealedKeyOf(key))!.value)).toEqual({ ok: true, claims: { userId: user } });
  });

  it('moves each invite to its sealed key and removes the earlier key, keeping its lifetime, so a release before sealing finds no such token', async () => {
    const fake = new FakeRedis();
    const user = randomUUID();
    const staffKey = `invite:${sha('staff-move')}`;
    const portalKey = `portal:invite:${sha('portal-move')}`;
    fake.setString(staffKey, user, 3 * DAY_MS);
    fake.setString(portalKey, JSON.stringify({ portalUserId: user }), 2 * DAY_MS);
    const staffExpiry = fake.entries.get(staffKey)!.expiresAt;

    const outcome = await sealCachedInvites({ redis: asRedis(fake), logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'done', stats: { sealed: 2 } });
    // The earlier release reads (and, for portal invites, GET+DELs) exactly these keys.
    expect(fake.entries.has(staffKey)).toBe(false);
    expect(fake.entries.has(portalKey)).toBe(false);
    expect(fake.entries.get(sealedKeyOf(staffKey))!.expiresAt).toBe(staffExpiry);
    expect(openServerSealedGrant('staff-invite', sealedKeyOf(staffKey), fake.entries.get(sealedKeyOf(staffKey))!.value)).toEqual({ ok: true, claims: { userId: user } });
    expect(openServerSealedGrant('portal-invite', sealedKeyOf(portalKey), fake.entries.get(sealedKeyOf(portalKey))!.value)).toEqual({ ok: true, claims: { portalUserId: user } });
  });

  it("a moved staff invite's per-user index names the sealed key, so a resend on a release before sealing still revokes it", async () => {
    const fake = new FakeRedis();
    const user = randomUUID();
    const hash = sha('staff-index');
    fake.setString(`invite:${hash}`, user, 3 * DAY_MS);
    fake.setString(`invite-user:${user}`, hash, 3 * DAY_MS);
    const otherUser = randomUUID();
    const otherHash = sha('staff-index-other');
    fake.setString(`invite:${otherHash}`, otherUser, 3 * DAY_MS);
    // This user's index already names a newer invite: left alone.
    fake.setString(`invite-user:${otherUser}`, 'sealed:' + sha('newer'), 3 * DAY_MS);

    await sealCachedInvites({ redis: asRedis(fake), logger: quietLogger() });

    // That release revokes with DEL invite:<index value>, which must reach the sealed key.
    expect(fake.entries.get(`invite-user:${user}`)!.value).toBe(`sealed:${hash}`);
    expect(`invite:${fake.entries.get(`invite-user:${user}`)!.value}`).toBe(sealedKeyOf(`invite:${hash}`));
    expect(fake.entries.get(`invite-user:${otherUser}`)!.value).toBe('sealed:' + sha('newer'));
  });

  it('a key of another type under an invite name is skipped, counted, logged once in aggregate, and does not block completion', async () => {
    const fake = new FakeRedis();
    const user = randomUUID();
    const good = `invite:${sha('good')}`;
    fake.setString(good, user, DAY_MS);
    const odd = [`invite:${sha('hash-1')}`, `invite:${sha('hash-2')}`, `portal:invite:${sha('hash-3')}`];
    for (const k of odd) fake.setHash(k);
    const logger = quietLogger();

    const outcome = await sealCachedInvites({ redis: asRedis(fake), logger });

    expect(outcome).toMatchObject({ status: 'done', recorded: true, stats: { sealed: 1, unreadable: 3 } });
    expect(window.marks).toBe(1);
    expect(openServerSealedGrant('staff-invite', sealedKeyOf(good), fake.entries.get(sealedKeyOf(good))!.value)).toMatchObject({ ok: true });
    const lines = [...logger.error.mock.calls, ...logger.warn.mock.calls].map((c) => c.map(String).join(' '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('3');
    for (const k of odd) expect(lines[0]).not.toContain(k);
  });

  it('a cache error reading one key is not treated as a skipped key: the walk fails so it is retried', async () => {
    const fake = new FakeRedis();
    const key = `invite:${sha('flaky')}`;
    fake.setString(key, randomUUID(), DAY_MS);
    fake.getConnectionFailures.add(key);

    await expect(sealCachedInvites({ redis: asRedis(fake), logger: quietLogger() })).rejects.toThrow();
    expect(window.marks).toBe(0);
  });

  it('a database error between pages fails the walk (so it is retried) instead of looking like another instance finished', async () => {
    const fake = new FakeRedis();
    for (let i = 0; i < 25; i += 1) fake.setString(`invite:${sha(`db-${i}`)}`, randomUUID(), DAY_MS);
    // Read 1 is the check before the walk; read 2 is the check after the first page.
    window.failReads = new Set([2]);

    await expect(sealCachedInvites({ redis: asRedis(fake), scanCount: 10, logger: quietLogger() })).rejects.toThrow();
    expect(window.marks).toBe(0);
  });

  it('retries in the running process after a database error between pages, and then records completion', async () => {
    const fake = new FakeRedis();
    const keys = Array.from({ length: 25 }, (_, i) => `invite:${sha(`retry-${i}`)}`);
    for (const k of keys) fake.setString(k, randomUUID(), DAY_MS);
    window.failReads = new Set([2]);
    redisProvider.fallback = asRedis(fake);

    const outcome = await runCachedInviteSealing({ scanCount: 10, sleep: noSleep, logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'done', recorded: true });
    expect(window.marks).toBe(1);
    expect(noSleep).toHaveBeenCalled();
    for (const k of keys) expect(fake.entries.get(sealedKeyOf(k))!.value.startsWith('sg1.')).toBe(true);
  });

  it('retries in the running process after a SCAN error, and then records completion', async () => {
    const fake = new FakeRedis();
    fake.setString(`invite:${sha('scan')}`, randomUUID(), DAY_MS);
    fake.failNext.scan = 2;
    redisProvider.fallback = asRedis(fake);

    const outcome = await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'done', recorded: true });
    expect(noSleep).toHaveBeenCalledTimes(2);
  });

  it('the cache unreachable at start and reachable later: retried in the running process until it completes', async () => {
    const fake = new FakeRedis();
    const key = `invite:${sha('late-cache')}`;
    fake.setString(key, randomUUID(), DAY_MS);
    redisProvider.next = [null, null, null, null];
    redisProvider.fallback = asRedis(fake);

    const outcome = await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'done', recorded: true });
    expect(window.marks).toBe(1);
    expect(fake.entries.get(sealedKeyOf(key))!.value.startsWith('sg1.')).toBe(true);
  });

  it('backs off between attempts, growing up to a ceiling', async () => {
    redisProvider.next = Array.from({ length: 9 }, () => null);
    redisProvider.fallback = asRedis(new FakeRedis());

    await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });

    const delays = noSleep.mock.calls.map(([ms]) => ms as number);
    expect(delays.length).toBe(9);
    for (let i = 1; i < delays.length; i += 1) expect(delays[i]!).toBeGreaterThanOrEqual(delays[i - 1]!);
    expect(delays[delays.length - 1]!).toBeGreaterThan(delays[0]!);
    expect(Math.max(...delays)).toBeLessThanOrEqual(5 * 60 * 1000);
  });

  it('once the time limit has passed it seals nothing, records nothing and stops retrying', async () => {
    const fake = new FakeRedis();
    const key = `invite:${sha('after-limit')}`;
    const user = randomUUID();
    fake.setString(key, user, DAY_MS);
    window.remainingMs = 0;
    redisProvider.fallback = asRedis(fake);

    const outcome = await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'expired' });
    expect(window.marks).toBe(0);
    expect(fake.entries.get(key)!.value).toBe(user);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('the time limit passing without completion is reported by the first boot that sees it, not by later boots', async () => {
    window.remainingMs = 0;
    redisProvider.fallback = asRedis(new FakeRedis());

    const first = await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });
    const later = await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });

    expect(first).toMatchObject({ status: 'expired', firstReport: true });
    expect(later).toMatchObject({ status: 'expired', firstReport: false });
  });

  it('reports the time limit passing when it cannot tell whether an earlier boot already did', async () => {
    window.remainingMs = 0;
    window.failLimitReport = true;
    redisProvider.fallback = asRedis(new FakeRedis());

    const outcome = await runCachedInviteSealing({ sleep: noSleep, logger: quietLogger() });

    expect(outcome).toMatchObject({ status: 'expired', firstReport: true });
  });

  it('stops sealing part way through when the time limit passes during the walk', async () => {
    const fake = new FakeRedis();
    const keys = Array.from({ length: 30 }, (_, i) => `invite:${sha(`mid-${i}`)}`);
    for (const k of keys) fake.setString(k, randomUUID(), DAY_MS);
    window.remainingMs = 1_000;
    let clock = 1_000_000;
    const now = () => clock;
    let seen = 0;

    const outcome = await sealCachedInvites({
      redis: asRedis(fake),
      scanCount: 10,
      logger: quietLogger(),
      now,
      beforeWrite: async () => {
        seen += 1;
        if (seen === 3) clock += 2_000;
      },
    });

    expect(outcome).toMatchObject({ status: 'expired' });
    expect(window.marks).toBe(0);
    const sealedCount = keys.filter((k) => fake.entries.get(sealedKeyOf(k))?.value.startsWith('sg1.')).length;
    expect(sealedCount).toBeLessThan(keys.length);
    expect(sealedCount).toBeLessThanOrEqual(3);
  });

  it('stops sealing at the time limit even when the wall clock steps back during the walk', async () => {
    const fake = new FakeRedis();
    const keys = Array.from({ length: 30 }, (_, i) => `invite:${sha(`step-back-${i}`)}`);
    for (const k of keys) fake.setString(k, randomUUID(), DAY_MS);
    window.remainingMs = 1_000;
    const realNow = Date.now();
    let monotonic = 5_000;
    let wall = realNow;
    const wallSpy = vi.spyOn(Date, 'now').mockImplementation(() => wall);
    const monoSpy = vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    let seen = 0;
    try {
      const outcome = await sealCachedInvites({
        redis: asRedis(fake),
        scanCount: 10,
        logger: quietLogger(),
        beforeWrite: async () => {
          seen += 1;
          if (seen === 3) {
            monotonic += 2_000;
            wall -= 60 * 60 * 1000;
          }
        },
      });

      expect(outcome).toMatchObject({ status: 'expired' });
      const sealedCount = keys.filter((k) => fake.entries.get(sealedKeyOf(k))?.value.startsWith('sg1.')).length;
      expect(sealedCount).toBeLessThanOrEqual(3);
    } finally {
      wallSpy.mockRestore();
      monoSpy.mockRestore();
    }
  });

  it('stops without recording when another instance records completion during the walk', async () => {
    const fake = new FakeRedis();
    for (let i = 0; i < 25; i += 1) fake.setString(`invite:${sha(`other-${i}`)}`, randomUUID(), DAY_MS);
    let pages = 0;
    const outcome = await sealCachedInvites({
      redis: asRedis(fake),
      scanCount: 10,
      logger: quietLogger(),
      beforeWrite: async () => {
        pages += 1;
        if (pages === 5) window.completed = true;
      },
    });

    expect(outcome).toMatchObject({ status: 'superseded' });
    expect(window.marks).toBe(0);
  });

  it('is a no-op once completion is recorded', async () => {
    window.completed = true;
    const fake = new FakeRedis();
    const key = `invite:${sha('noop')}`;
    const user = randomUUID();
    fake.setString(key, user, DAY_MS);

    expect(await sealCachedInvites({ redis: asRedis(fake), logger: quietLogger() })).toEqual({ status: 'already_complete' });
    expect(fake.entries.get(key)!.value).toBe(user);
  });
});
