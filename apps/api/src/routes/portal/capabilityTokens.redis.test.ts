import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';

// Portal invite and reset tokens on the Redis backend, against a fake client
// that runs the GET+DEL script atomically: where an issued token is stored,
// and what a release before sealing (GET+DEL of portal:invite:<sha256> /
// portal:reset:<sha256>, then JSON.parse) can see of it.

const { store, redisRef } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const client = {
    setex: vi.fn(async (key: string, _ttl: number, value: string) => { store.set(key, value); return 'OK'; }),
    eval: vi.fn(async (_script: string, _n: number, key: string) => {
      const v = store.get(key) ?? null;
      store.delete(key);
      return v;
    }),
    get: vi.fn(async (key: string) => store.get(key) ?? null),
  };
  return { store, redisRef: { current: client as unknown } };
});

vi.mock('../../services/portal/rateLimit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/portal/rateLimit')>()),
  PORTAL_USE_REDIS: true,
}));
vi.mock('../../services/redis', () => ({ getRedis: () => redisRef.current }));
vi.mock('../../db', () => ({
  db: {},
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: <T>(fn: () => T) => fn(),
}));
vi.mock('../../services/tenantStatus', () => ({ getActiveOrgTenant: vi.fn() }));
const inviteSealing = vi.hoisted(() => ({ complete: false }));
vi.mock('../../services/cachedInviteSealingState', () => ({
  unsealedInvitesRefused: vi.fn(async () => inviteSealing.complete),
}));
vi.mock('../../services/auditService', () => ({ createAuditLogAsync: vi.fn(async () => undefined) }));

import {
  consumePortalCapabilityToken,
  issuePortalCapabilityToken,
  peekPortalCapabilityToken,
  sealPortalInviteGrant,
} from './capabilityTokens';
import { PORTAL_REDIS_KEYS } from './schemas';

const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
const USER = '11111111-2222-4333-8444-555566667777';
const ORG = '7c0a1f7e-1111-4222-8333-444455556666';
const EMAIL = 'pat@contoso.example.com';
const fields = (purpose: 'invite' | 'reset') => ({ purpose, portalUserId: USER, orgId: ORG, email: EMAIL, authEpoch: 3 });
const v2 = (purpose: 'invite' | 'reset') => ({ format: 'v2', payload: { v: 2, ...fields(purpose) } });

beforeEach(() => {
  store.clear();
  inviteSealing.complete = false;
});

describe('portal capability tokens on Redis', () => {
  it.each(['invite', 'reset'] as const)('an issued %s token is not stored where a release before sealing reads it', async (purpose) => {
    const raw = await issuePortalCapabilityToken(fields(purpose));
    const legacyKey = purpose === 'invite' ? PORTAL_REDIS_KEYS.inviteToken(sha(raw!)) : PORTAL_REDIS_KEYS.resetToken(sha(raw!));

    // The earlier release's GET+DEL finds nothing, so nothing is consumed.
    expect(store.has(legacyKey)).toBe(false);
    expect(store.size).toBe(1);

    expect(await peekPortalCapabilityToken(purpose, raw!)).toEqual(v2(purpose));
    expect(await consumePortalCapabilityToken(purpose, raw!)).toEqual(v2(purpose));
    expect(await consumePortalCapabilityToken(purpose, raw!)).toBeNull();
    expect(store.size).toBe(0);
  });

  it('still reads an invite stored under the token key of the release before sealing', async () => {
    store.set(PORTAL_REDIS_KEYS.inviteToken(sha('earlier')), JSON.stringify({ v: 2, ...fields('invite') }));
    expect(await peekPortalCapabilityToken('invite', 'earlier')).toEqual(v2('invite'));
    expect(await consumePortalCapabilityToken('invite', 'earlier')).toEqual(v2('invite'));
    expect(store.size).toBe(0);

    const inPlaceKey = PORTAL_REDIS_KEYS.inviteToken(sha('sealed-in-place'));
    store.set(inPlaceKey, sealPortalInviteGrant(inPlaceKey, { v: 2, ...fields('invite') }, 60));
    inviteSealing.complete = true;
    expect(await consumePortalCapabilityToken('invite', 'sealed-in-place')).toEqual(v2('invite'));
  });
});
