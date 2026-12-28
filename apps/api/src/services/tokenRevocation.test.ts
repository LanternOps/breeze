import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import { withHostTimeZone } from '../testUtils/hostTimeZone';

const dbMocks = vi.hoisted(() => ({
  update: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn())
}));

// Mock the redis module before importing the module under test
vi.mock('./redis', () => ({
  getRedis: vi.fn()
}));

vi.mock('../db', () => ({
  db: {
    update: dbMocks.update
  },
  withSystemDbAccessContext: dbMocks.withSystemDbAccessContext
}));

import { getRedis } from './redis';
import {
  isUserTokenRevoked,
  revokeAllUserTokens,
  revokeAllRefreshTokenFamiliesForUser,
  isTokenIssuedBeforePasswordChange,
  lookupRefreshTokenJti,
  revokeRefreshTokenJti,
  markRefreshTokenJtiRotated,
  wasRefreshTokenJtiRecentlyRotated
} from './tokenRevocation';

const mockGetRedis = vi.mocked(getRedis);

function createMockRedis(overrides: Partial<Record<'get' | 'set' | 'setex' | 'multi', unknown>> = {}) {
  const mockMulti = {
    setex: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([[null, 'OK'], [null, 'OK']])
  };

  return {
    redis: {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
      setex: vi.fn().mockResolvedValue('OK'),
      multi: vi.fn(() => mockMulti),
      ...overrides
    } as unknown as Redis,
    mockMulti
  };
}

describe('tokenRevocation', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    dbMocks.where.mockResolvedValue(undefined);
    dbMocks.set.mockReturnValue({ where: dbMocks.where });
    dbMocks.update.mockReturnValue({ set: dbMocks.set });
    dbMocks.withSystemDbAccessContext.mockImplementation(async (fn: () => Promise<unknown>) => fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isUserTokenRevoked', () => {
    it('returns true (fail-closed) when Redis is unavailable', async () => {
      mockGetRedis.mockReturnValue(null as unknown as Redis);

      const result = await isUserTokenRevoked('user-1');

      expect(result).toBe(true);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Redis unavailable — failing closed (treating token as revoked)')
      );
    });

    it('returns true when redis.get() throws (fail-closed)', async () => {
      const { redis } = createMockRedis({
        get: vi.fn().mockRejectedValue(new Error('Connection lost'))
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1');

      expect(result).toBe(true);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to check token revocation state — failing closed'),
        expect.any(Error)
      );
    });

    it('returns true when user access token is revoked', async () => {
      const { redis } = createMockRedis({
        get: vi.fn().mockResolvedValue('1')
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1');

      expect(result).toBe(true);
    });

    it('returns true when blanket revocation active and tokenIssuedAt <= revokedAfter', async () => {
      const revokedAfter = Math.floor(Date.now() / 1000);
      const tokenIssuedAt = revokedAfter - 5; // issued before logout

      const { redis } = createMockRedis({
        get: vi.fn()
          .mockResolvedValueOnce('1')                    // blanket revocation active
          .mockResolvedValueOnce(String(revokedAfter))   // revoked_after timestamp
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', tokenIssuedAt);

      expect(result).toBe(true);
    });

    it('returns false when blanket revocation active but token issued after revocation (new login)', async () => {
      const revokedAfter = Math.floor(Date.now() / 1000);
      const tokenIssuedAt = revokedAfter + 10; // issued after logout (new login)

      const { redis } = createMockRedis({
        get: vi.fn()
          .mockResolvedValueOnce('1')                    // blanket revocation active
          .mockResolvedValueOnce(String(revokedAfter))   // revoked_after timestamp
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', tokenIssuedAt);

      expect(result).toBe(false);
    });

    it('returns false when no revocation key exists and no tokenIssuedAt', async () => {
      const { redis } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1');

      expect(result).toBe(false);
    });

    it('returns false when no revocation key exists with tokenIssuedAt', async () => {
      const { redis } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', Math.floor(Date.now() / 1000));

      expect(result).toBe(false);
    });

    it('returns true when tokenIssuedAt <= revokedAfter', async () => {
      const revokedAfter = Math.floor(Date.now() / 1000);
      const tokenIssuedAt = revokedAfter - 10; // issued 10s before revocation

      const { redis } = createMockRedis({
        get: vi.fn()
          .mockResolvedValueOnce(null) // access key not set
          .mockResolvedValueOnce(String(revokedAfter)) // revoked_after timestamp
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', tokenIssuedAt);

      expect(result).toBe(true);
    });

    it('returns true when tokenIssuedAt equals revokedAfter', async () => {
      const revokedAfter = Math.floor(Date.now() / 1000);

      const { redis } = createMockRedis({
        get: vi.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(String(revokedAfter))
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', revokedAfter);

      expect(result).toBe(true);
    });

    it('returns false when tokenIssuedAt > revokedAfter', async () => {
      const revokedAfter = Math.floor(Date.now() / 1000);
      const tokenIssuedAt = revokedAfter + 10; // issued 10s after revocation

      const { redis } = createMockRedis({
        get: vi.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(String(revokedAfter))
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', tokenIssuedAt);

      expect(result).toBe(false);
    });

    it('returns false when tokenIssuedAt is NaN', async () => {
      const { redis } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', NaN);

      expect(result).toBe(false);
    });

    it('returns false when tokenIssuedAt is Infinity', async () => {
      const { redis } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', Infinity);

      expect(result).toBe(false);
    });

    it('returns false when revokedAfter value is non-numeric', async () => {
      const { redis } = createMockRedis({
        get: vi.fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce('not-a-number')
      });
      mockGetRedis.mockReturnValue(redis);

      const result = await isUserTokenRevoked('user-1', Math.floor(Date.now() / 1000));

      expect(result).toBe(false);
    });

    it('queries the correct Redis keys', async () => {
      const mockGet = vi.fn().mockResolvedValue(null);
      const { redis } = createMockRedis({ get: mockGet });
      mockGetRedis.mockReturnValue(redis);

      await isUserTokenRevoked('user-123', 1000);

      expect(mockGet).toHaveBeenCalledWith('token:revoked:user-123');
      expect(mockGet).toHaveBeenCalledWith('token:revoked_after:user-123');
    });
  });

  describe('revokeAllUserTokens', () => {
    it('throws when Redis is unavailable', async () => {
      mockGetRedis.mockReturnValue(null as unknown as Redis);

      await expect(revokeAllUserTokens('user-1')).rejects.toThrow(
        'Redis unavailable — cannot revoke user tokens'
      );
    });

    // #4480: a caller that mints a REPLACEMENT session and then runs this
    // cleanup would otherwise revoke its own brand-new token whenever more
    // than a second elapsed between mint and cleanup — `iat <= now - 1` reads
    // as revoked at /auth/refresh. Clamping the cutoff below the issuance
    // instant keeps the replacement alive while still cutting off every token
    // that predates it.
    it('clamps the cutoff below a caller-supplied issuance instant', async () => {
      const { redis, mockMulti } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);
      const issuedAt = Math.floor(Date.now() / 1000) - 30;

      await revokeAllUserTokens('user-1', { preserveTokensIssuedAtOrAfter: issuedAt });

      expect(mockMulti.setex).toHaveBeenCalledWith(
        'token:revoked_after:user-1',
        expect.any(Number),
        String(issuedAt - 1)
      );
    });

    it('never widens the cutoff past the default when the issuance instant is in the future', async () => {
      const { redis, mockMulti } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);
      const defaultCutoff = Math.floor(Date.now() / 1000) - 1;

      await revokeAllUserTokens('user-1', {
        preserveTokensIssuedAtOrAfter: Math.floor(Date.now() / 1000) + 3600,
      });

      const cutoffCall = mockMulti.setex.mock.calls.find(
        (call: unknown[]) => call[0] === 'token:revoked_after:user-1'
      );
      expect(Number(cutoffCall?.[2])).toBeLessThanOrEqual(defaultCutoff);
    });

    it('sets both access and revoked_after keys via multi', async () => {
      const { redis, mockMulti } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);

      await revokeAllUserTokens('user-1');

      expect(redis.multi).toHaveBeenCalled();
      expect(mockMulti.setex).toHaveBeenCalledWith(
        'token:revoked:user-1',
        15 * 60, // ACCESS_TOKEN_REVOCATION_TTL_SECONDS
        '1'
      );
      expect(mockMulti.setex).toHaveBeenCalledWith(
        'token:revoked_after:user-1',
        7 * 24 * 60 * 60 + 15 * 60, // USER_REVOCATION_TTL_SECONDS
        expect.stringMatching(/^\d+$/)
      );
      expect(mockMulti.exec).toHaveBeenCalled();
    });

    it('re-throws when multi exec fails', async () => {
      const { redis, mockMulti } = createMockRedis();
      mockMulti.exec.mockRejectedValue(new Error('EXECABORT'));
      mockGetRedis.mockReturnValue(redis);

      await expect(revokeAllUserTokens('user-1')).rejects.toThrow('EXECABORT');
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to revoke user tokens'),
        expect.any(Error)
      );
    });
  });

  describe('revokeAllRefreshTokenFamiliesForUser', () => {
    it('revokes every refresh-token family for the user under system DB context', async () => {
      await revokeAllRefreshTokenFamiliesForUser('user-1', 'password-reset');

      expect(dbMocks.withSystemDbAccessContext).toHaveBeenCalledWith(expect.any(Function));
      expect(dbMocks.update).toHaveBeenCalled();
      expect(dbMocks.set).toHaveBeenCalledWith({
        revokedAt: expect.anything(),
        revokedReason: expect.anything(),
      });
      expect(dbMocks.where).toHaveBeenCalled();
    });
  });

  describe('isTokenIssuedBeforePasswordChange', () => {
    // `passwordChangedAt` comes from a Drizzle read of `users.password_changed_at`
    // (`timestamp`, no tz). Drizzle decodes that column as UTC, so the Date
    // already holds the stored instant on any host; the real-Postgres proof is
    // `__tests__/integration/offsetlessTimestampRead.integration.test.ts`.
    // Fixtures are therefore plain `new Date(ms)`.
    it('rejects tokens issued before passwordChangedAt', () => {
      expect(
        isTokenIssuedBeforePasswordChange(1_700_000_000, new Date(1_700_000_010_000))
      ).toBe(true);
    });

    it('allows tokens issued in the same second as passwordChangedAt', () => {
      expect(
        isTokenIssuedBeforePasswordChange(1_700_000_010, new Date(1_700_000_010_500))
      ).toBe(false);
    });

    it('fails closed for missing iat after a password change', () => {
      expect(isTokenIssuedBeforePasswordChange(undefined, new Date())).toBe(true);
    });

    it('treats an ISO string with an explicit offset as the same instant as the Date', () => {
      const changedAt = '2026-01-01T12:00:00.000Z';
      const changeSeconds = Date.UTC(2026, 0, 1, 12) / 1000;
      expect(isTokenIssuedBeforePasswordChange(changeSeconds - 1, changedAt)).toBe(true);
      expect(isTokenIssuedBeforePasswordChange(changeSeconds, changedAt)).toBe(false);
    });

    // The verdict must not depend on the API host's zone. Each case runs the
    // check on a host west and east of UTC.
    const HOSTS = ['America/Denver', 'Asia/Tokyo'] as const;
    const changedAtMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const changeSeconds = changedAtMs / 1000;

    it.each(HOSTS)('rejects a token issued an hour before the password change on a %s host', (zone) => {
      withHostTimeZone(zone, () => {
        expect(isTokenIssuedBeforePasswordChange(changeSeconds - 3600, new Date(changedAtMs))).toBe(true);
      });
    });

    it.each(HOSTS)('accepts a token issued an hour after the password change on a %s host', (zone) => {
      withHostTimeZone(zone, () => {
        expect(isTokenIssuedBeforePasswordChange(changeSeconds + 3600, new Date(changedAtMs))).toBe(false);
      });
    });
  });

  describe('lookupRefreshTokenJti', () => {
    const warning = '[token-revocation] Refresh token lookup unavailable';

    it.each([
      { marker: '1', answer: 'revoked' },
      { marker: null, answer: 'clean' },
      { marker: '', answer: 'unavailable' },
      { marker: 'unexpected', answer: 'unavailable' },
    ])('classifies marker "$marker" as $answer', async ({ marker, answer }) => {
      const { redis } = createMockRedis({ get: vi.fn(async (_key: string) => marker) });
      mockGetRedis.mockReturnValue(redis);

      expect(await lookupRefreshTokenJti('jti-abc')).toBe(answer);
      expect(vi.mocked(console.warn).mock.calls).toEqual(answer === 'unavailable' ? [[warning]] : []);
    });

    it('reports unavailable when the client is missing', async () => {
      mockGetRedis.mockReturnValue(null);

      expect(await lookupRefreshTokenJti('jti-abc')).toBe('unavailable');
      expect(vi.mocked(console.warn).mock.calls).toEqual([[warning]]);
    });

    it.each(['Connection closed', 'Command timed out'])('reports unavailable for a rejected GET (%s)', async (message) => {
      const { redis } = createMockRedis({
        get: vi.fn<(_key: string) => Promise<string | null>>().mockRejectedValue(new Error(message)),
      });
      mockGetRedis.mockReturnValue(redis);

      expect(await lookupRefreshTokenJti('jti-abc')).toBe('unavailable');
      expect(vi.mocked(console.warn).mock.calls).toEqual([[warning]]);
    });

    it('reports unavailable after two seconds waiting for a GET', async ({ onTestFinished }) => {
      vi.useFakeTimers();
      onTestFinished(() => { vi.useRealTimers(); });
      const { redis } = createMockRedis({
        get: vi.fn((_key: string) => new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_001))),
      });
      mockGetRedis.mockReturnValue(redis);

      const lookup = lookupRefreshTokenJti('jti-abc');
      await vi.advanceTimersByTimeAsync(2_001);
      expect(await lookup).toBe('unavailable');
      expect(vi.mocked(console.warn).mock.calls).toEqual([[warning]]);
    });

    it('queries the correct Redis key', async () => {
      const mockGet = vi.fn().mockResolvedValue(null);
      const { redis } = createMockRedis({ get: mockGet });
      mockGetRedis.mockReturnValue(redis);

      await lookupRefreshTokenJti('jti-xyz');

      expect(mockGet).toHaveBeenCalledWith('token:refresh:revoked:jti-xyz');
    });
  });

  describe('revokeRefreshTokenJti', () => {
    it('throws when Redis is unavailable', async () => {
      mockGetRedis.mockReturnValue(null as unknown as Redis);

      await expect(revokeRefreshTokenJti('jti-abc')).rejects.toThrow(
        'Redis unavailable — cannot revoke refresh token'
      );
    });

    it('claims the revocation atomically with SET NX EX', async () => {
      const { redis } = createMockRedis();
      mockGetRedis.mockReturnValue(redis);

      const won = await revokeRefreshTokenJti('jti-abc');

      expect(won).toBe(true);
      expect(redis.set).toHaveBeenCalledWith(
        'token:refresh:revoked:jti-abc',
        '1',
        'EX',
        7 * 24 * 60 * 60, // REFRESH_TOKEN_REVOCATION_TTL_SECONDS
        'NX'
      );
    });

    it('returns false when another caller already claimed the jti (NX miss)', async () => {
      const { redis } = createMockRedis({
        set: vi.fn().mockResolvedValue(null)
      });
      mockGetRedis.mockReturnValue(redis);

      const won = await revokeRefreshTokenJti('jti-abc');

      expect(won).toBe(false);
    });

    it('re-throws when redis.set() fails', async () => {
      const { redis } = createMockRedis({
        set: vi.fn().mockRejectedValue(new Error('READONLY'))
      });
      mockGetRedis.mockReturnValue(redis);

      await expect(revokeRefreshTokenJti('jti-abc')).rejects.toThrow('READONLY');
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to revoke refresh token'),
        expect.any(Error)
      );
    });
  });

  describe('rotation-grace markers (#1107)', () => {
    it('markRefreshTokenJtiRotated writes a short-lived grace key (default 15s)', async () => {
      const prev = process.env.REFRESH_ROTATION_GRACE_SECONDS;
      delete process.env.REFRESH_ROTATION_GRACE_SECONDS; // pin the default, don't rely on global state
      try {
        const { redis } = createMockRedis();
        mockGetRedis.mockReturnValue(redis);

        await markRefreshTokenJtiRotated('jti-rot');

        expect(redis.setex).toHaveBeenCalledWith('refresh-rotated-grace:jti-rot', 15, '1');
      } finally {
        if (prev === undefined) delete process.env.REFRESH_ROTATION_GRACE_SECONDS;
        else process.env.REFRESH_ROTATION_GRACE_SECONDS = prev;
      }
    });

    it('parses REFRESH_ROTATION_GRACE_SECONDS: honors a custom value, falls back to 15 on garbage/negative', async () => {
      const prev = process.env.REFRESH_ROTATION_GRACE_SECONDS;
      try {
        // Custom positive value flows into the marker TTL end-to-end.
        process.env.REFRESH_ROTATION_GRACE_SECONDS = '30';
        let redis = createMockRedis().redis;
        mockGetRedis.mockReturnValue(redis);
        await markRefreshTokenJtiRotated('jti-30');
        expect(redis.setex).toHaveBeenCalledWith('refresh-rotated-grace:jti-30', 30, '1');

        // Non-numeric → default 15.
        process.env.REFRESH_ROTATION_GRACE_SECONDS = 'abc';
        redis = createMockRedis().redis;
        mockGetRedis.mockReturnValue(redis);
        await markRefreshTokenJtiRotated('jti-nan');
        expect(redis.setex).toHaveBeenCalledWith('refresh-rotated-grace:jti-nan', 15, '1');

        // Negative → default 15 (the `raw >= 0` guard rejects it).
        process.env.REFRESH_ROTATION_GRACE_SECONDS = '-5';
        redis = createMockRedis().redis;
        mockGetRedis.mockReturnValue(redis);
        await markRefreshTokenJtiRotated('jti-neg');
        expect(redis.setex).toHaveBeenCalledWith('refresh-rotated-grace:jti-neg', 15, '1');
      } finally {
        if (prev === undefined) delete process.env.REFRESH_ROTATION_GRACE_SECONDS;
        else process.env.REFRESH_ROTATION_GRACE_SECONDS = prev;
      }
    });

    it('strict mode (REFRESH_ROTATION_GRACE_SECONDS=0) writes no marker and never reports recent rotation', async () => {
      const prev = process.env.REFRESH_ROTATION_GRACE_SECONDS;
      process.env.REFRESH_ROTATION_GRACE_SECONDS = '0';
      try {
        const { redis } = createMockRedis({ get: vi.fn().mockResolvedValue('1') });
        mockGetRedis.mockReturnValue(redis);

        await markRefreshTokenJtiRotated('jti-rot');
        expect(redis.setex).not.toHaveBeenCalled();
        await expect(wasRefreshTokenJtiRecentlyRotated('jti-rot')).resolves.toBe(false);
      } finally {
        if (prev === undefined) delete process.env.REFRESH_ROTATION_GRACE_SECONDS;
        else process.env.REFRESH_ROTATION_GRACE_SECONDS = prev;
      }
    });

    it('markRefreshTokenJtiRotated is a no-op (does not throw) when Redis is unavailable', async () => {
      mockGetRedis.mockReturnValue(null as unknown as Redis);

      await expect(markRefreshTokenJtiRotated('jti-rot')).resolves.toBeUndefined();
    });

    it('markRefreshTokenJtiRotated swallows Redis errors', async () => {
      const { redis } = createMockRedis({
        setex: vi.fn().mockRejectedValue(new Error('boom'))
      });
      mockGetRedis.mockReturnValue(redis);

      await expect(markRefreshTokenJtiRotated('jti-rot')).resolves.toBeUndefined();
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to set refresh rotation-grace marker'),
        expect.any(Error)
      );
    });

    it('wasRefreshTokenJtiRecentlyRotated returns true when the grace key is present', async () => {
      const { redis } = createMockRedis({
        get: vi.fn().mockResolvedValue('1')
      });
      mockGetRedis.mockReturnValue(redis);

      await expect(wasRefreshTokenJtiRecentlyRotated('jti-rot')).resolves.toBe(true);
      expect(redis.get).toHaveBeenCalledWith('refresh-rotated-grace:jti-rot');
    });

    it('wasRefreshTokenJtiRecentlyRotated returns false on grace-key miss', async () => {
      const { redis } = createMockRedis({
        get: vi.fn().mockResolvedValue(null)
      });
      mockGetRedis.mockReturnValue(redis);

      await expect(wasRefreshTokenJtiRecentlyRotated('jti-rot')).resolves.toBe(false);
    });

    it('wasRefreshTokenJtiRecentlyRotated fails toward false (genuine replay) when Redis is unavailable', async () => {
      mockGetRedis.mockReturnValue(null as unknown as Redis);

      await expect(wasRefreshTokenJtiRecentlyRotated('jti-rot')).resolves.toBe(false);
    });

    it('wasRefreshTokenJtiRecentlyRotated fails toward false when redis.get() throws', async () => {
      const { redis } = createMockRedis({
        get: vi.fn().mockRejectedValue(new Error('boom'))
      });
      mockGetRedis.mockReturnValue(redis);

      await expect(wasRefreshTokenJtiRecentlyRotated('jti-rot')).resolves.toBe(false);
    });
  });
});
