import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';

// Portal registration W6 (plan D8): the `self_register` link. New links are in
// `mail_links` (an in-memory stand-in here); links of an earlier version are
// planted in a fake Redis.

const { redisStore, redisRef, evalMock } = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  const evalMock = vi.fn(async (_script: string, _n: number, key: string) => {
    const value = redisStore.get(key) ?? null;
    redisStore.delete(key);
    return value;
  });
  return { redisStore, evalMock, redisRef: { current: null as unknown } };
});
vi.mock('../../services/portal/rateLimit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/portal/rateLimit')>()),
  PORTAL_USE_REDIS: true,
}));
vi.mock('../../services/redis', () => ({ getRedis: () => redisRef.current }));
vi.mock('../../services/mailLinks/store', async () => (await import('../../testUtils/fakeMailLinkStore')).fakeMailLinkStore);
vi.mock('../../db', () => ({
  db: {},
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: <T>(fn: () => T) => fn(),
}));
vi.mock('../../services/tenantStatus', () => ({ getActiveOrgTenant: vi.fn() }));
vi.mock('../../services/auditService', () => ({ createAuditLogAsync: vi.fn(async () => undefined) }));

import { fakeMailLinks, fakeMailLinkStore, resetFakeMailLinks } from '../../testUtils/fakeMailLinkStore';
import { previousAccessRequest } from '../../testUtils/previousVersionLinks';
import {
  consumePortalCapabilityToken,
  consumePortalSelfRegistrationToken,
  issuePortalCapabilityToken,
  peekPortalCapabilityToken,
  portalSelfRegistrationClaims,
} from './capabilityTokens';
import { PORTAL_REDIS_KEYS } from './schemas';

const ORG = '7c0a1f7e-1111-4222-8333-444455556666';
const USER = '11111111-2222-4333-8444-555566667777';
const EMAIL = 'pat@contoso.example.com';
const FP = 'a'.repeat(64);
const sha = (raw: string) => createHash('sha256').update(raw).digest('hex');
const request = { orgId: ORG, email: EMAIL, name: 'Pat Doe', domain: 'contoso.example.com', policyFingerprint: FP };
const claims = { v: 2, purpose: 'self_register', ...request };

/** A link as the worker stores it, with these claims. */
const link = (token: string, stored: Record<string, unknown> = claims) =>
  fakeMailLinkStore.createMailLink({ subject: { purpose: 'portal_self_register', address: EMAIL }, claims: stored, token, delivery: 'mail' });

beforeEach(() => {
  redisStore.clear();
  resetFakeMailLinks();
  evalMock.mockClear();
  redisRef.current = { eval: evalMock, get: async (key: string) => redisStore.get(key) ?? null };
});
afterEach(() => vi.restoreAllMocks());

describe('self_register link (W6 D8)', () => {
  it('normalizes the address and the domain it proves', () => {
    expect(portalSelfRegistrationClaims({ ...request, email: 'Pat@Contoso.Example.com ', domain: 'Contoso.Example.com' })).toEqual(claims);
  });

  it('is honoured once, also when many use it at the same moment, and without Redis', async () => {
    redisRef.current = null;
    await link('token');
    const results = await Promise.all(Array.from({ length: 8 }, () => consumePortalSelfRegistrationToken('token')));
    expect(results.filter((r) => r !== null)).toEqual([claims]);
  });

  it('an unknown or empty token returns null', async () => {
    expect(await consumePortalSelfRegistrationToken('never-issued')).toBeNull();
    expect(await consumePortalSelfRegistrationToken('')).toBeNull();
    redisRef.current = null;
    expect(await consumePortalSelfRegistrationToken('never-issued')).toBeNull();
  });

  it('is never accepted by the invite or reset consumers, and vice versa', async () => {
    await link('token');
    expect(await consumePortalCapabilityToken('invite', 'token')).toBeNull();
    expect(await consumePortalCapabilityToken('reset', 'token')).toBeNull();
    expect(await peekPortalCapabilityToken('invite', 'token')).toBeNull();
    // The other consumers did not use it up.
    expect(await consumePortalSelfRegistrationToken('token')).not.toBeNull();

    const invite = await issuePortalCapabilityToken({ purpose: 'invite', portalUserId: USER, orgId: ORG, email: EMAIL, authEpoch: 1 });
    const reset = await issuePortalCapabilityToken({ purpose: 'reset', portalUserId: USER, orgId: ORG, email: EMAIL, authEpoch: 1 });
    expect(await consumePortalSelfRegistrationToken(invite)).toBeNull();
    expect(await consumePortalSelfRegistrationToken(reset)).toBeNull();
    expect(await consumePortalCapabilityToken('invite', invite)).not.toBeNull();
  });

  it.each([
    ['another purpose', { ...claims, purpose: 'invite' }],
    ['another version', { ...claims, v: 3 }],
    ['another shape', { portalUserId: USER }],
    ['no fingerprint', { ...claims, policyFingerprint: undefined }],
    ['no organization', { ...claims, orgId: '' }],
    ['a numeric address', { ...claims, email: 5 }],
    ['no name', { ...claims, name: '' }],
    ['nothing that opens', null],
  ])('with %s it is refused, used up, and logged without the token or the address', async (_name, stored) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await link('token');
    fakeMailLinks[0]!.claims = stored;
    expect(await consumePortalSelfRegistrationToken('token')).toBeNull();
    expect(fakeMailLinks[0]!.used).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(new RegExp(`${sha('token')}|${EMAIL}`));
  });
});

describe('a self_register link of the previous version', () => {
  const plant = (token: string, value: string) => { redisStore.set(PORTAL_REDIS_KEYS.selfRegisterToken(sha(token)), value); };

  it('is honoured once, through the atomic script', async () => {
    const [entry] = previousAccessRequest('previous', request);
    redisStore.set(entry!.key, entry!.value);
    const results = await Promise.all([consumePortalSelfRegistrationToken('previous'), consumePortalSelfRegistrationToken('previous')]);
    expect(results.filter((r) => r !== null)).toEqual([claims]);
    expect(evalMock).toHaveBeenCalledWith(expect.stringContaining("redis.call('DEL'"), 1, `portal:self-register:sealed:${sha('previous')}`);
  });

  it.each([
    ['unsealed', () => JSON.stringify(claims)],
    ['moved from another token', () => previousAccessRequest('theirs', request)[0]!.value],
    ['not even JSON', () => 'not json'],
  ])('is refused and removed when it is %s', async (_name, value) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    plant('planted', value());
    expect(await consumePortalSelfRegistrationToken('planted')).toBeNull();
    expect(redisStore.size).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
