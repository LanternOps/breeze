import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';

const store = new Map<string, string>();
const secondsLeft = new Map<string, number>();
const fakeRedis = {
  ttl: vi.fn(async (key: string) => (store.has(key) ? secondsLeft.get(key) ?? 3600 : -2)),
  eval: vi.fn(async (_script: string, _keys: number, key: string, named: string) => (store.get(key) === named && store.delete(key) ? 1 : 0)),
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  del: vi.fn(async (...keys: string[]) => keys.filter((key) => store.delete(key)).length),
  getdel: vi.fn(async (key: string) => {
    const value = store.get(key) ?? null;
    store.delete(key);
    return value;
  }),
};
const getRedisMock = vi.fn(() => fakeRedis as never);
vi.mock('./redis', () => ({ getRedis: () => getRedisMock() }));
vi.mock('./mailLinks/store', async () => (await import('../testUtils/fakeMailLinkStore')).fakeMailLinkStore);

import { fakeMailLinkFailure, fakeMailLinks, resetFakeMailLinks } from '../testUtils/fakeMailLinkStore';
import { previousSignup, type PreviousVersionEntry } from '../testUtils/previousVersionLinks';
import { adoptPendingRegistration, createPendingRegistration, consumePendingRegistration, peekPendingRegistration, signupOf } from './pendingRegistration';
import { encryptSecret } from './secretCrypto';
import { sealServerSealedGrant } from './serverSealedGrant';

const baseRecord = {
  email: 'new@corp.com',
  companyName: 'Acme',
  name: 'Admin',
  passwordHash: 'argon2-hash',
  acceptTerms: true,
  termsVersion: 'v1',
  hostedExpectation: true,
  signupIp: '203.0.113.7',
  signupUserAgent: 'Mozilla/5.0 (signup)',
};
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const put = (entries: PreviousVersionEntry[]) => { for (const { key, value } of entries) store.set(key, value); };

/** Gives a stored request its link, as the worker does when it mails it. */
function link(id: string, token: string): string {
  const row = fakeMailLinks.find((l) => l.id === id)!;
  row.tokenHash = sha256(token);
  row.claims = {};
  return row.tokenHash;
}

beforeEach(() => {
  store.clear();
  secondsLeft.clear();
  resetFakeMailLinks();
  getRedisMock.mockReturnValue(fakeRedis as never);
});

describe('a new sign-up', () => {
  it('is stored as a request, under the normalized address, and Redis is not involved', async () => {
    getRedisMock.mockReturnValue(null as never);
    const id = await createPendingRegistration({ ...baseRecord, email: ' New@Corp.com' });
    expect(fakeMailLinks).toEqual([expect.objectContaining({ id, purpose: 'signup', subject: 'new@corp.com', tokenHash: null })]);
    expect(signupOf(fakeMailLinks[0]!.mail)).toEqual({ ...baseRecord, signupIntent: { intent: 'cloud' }, createdAt: expect.any(Number) });
  });

  it('keeps the sign-up intent and drops a smuggled legacy launch tuple', async () => {
    const signupIntent = { intent: 'wisp' as const, offer: 'founding' };
    await createPendingRegistration({ ...baseRecord, signupIntent, purchaseSelection: { plan: 'x' } } as never);
    expect(fakeMailLinks[0]!.mail.signupIntent).toEqual(signupIntent);
    expect(fakeMailLinks[0]!.mail).not.toHaveProperty('purchaseSelection');
  });

  it('keeps the time zone of the sign-up until the link is used', async () => {
    const hash = link(await createPendingRegistration({ ...baseRecord, timezone: 'America/Denver' }), 'token');
    expect(await consumePendingRegistration(hash)).toMatchObject({ timezone: 'America/Denver' });
  });

  it.each([['unknown', { intent: 'nope' }], ['shapeless', 'wisp']])('rejects an %s intent', async (_name, signupIntent) => {
    await expect(createPendingRegistration({ ...baseRecord, signupIntent: signupIntent as never })).rejects.toThrow();
    expect(fakeMailLinks).toEqual([]);
  });

  it('fails closed when it cannot be stored', async () => {
    fakeMailLinkFailure.error = new Error('postgres down');
    await expect(createPendingRegistration(baseRecord)).rejects.toThrow('postgres down');
  });

  it('can be read any number of times and used up once, without Redis', async () => {
    getRedisMock.mockReturnValue(null as never);
    const hash = link(await createPendingRegistration(baseRecord), 'token');
    expect(await peekPendingRegistration(hash)).toMatchObject(baseRecord);
    expect(await peekPendingRegistration(hash)).toMatchObject(baseRecord);
    const uses = await Promise.all([consumePendingRegistration(hash), consumePendingRegistration(hash)]);
    expect(uses.filter((u) => u !== null)).toEqual([expect.objectContaining(baseRecord)]);
    expect(await peekPendingRegistration(hash)).toBeNull();
  });

  it('that does not open reads as no sign-up, and Redis is not asked instead', async () => {
    const hash = link(await createPendingRegistration(baseRecord), 'token');
    fakeMailLinks[0]!.claims = null;
    put(previousSignup('token', baseRecord));
    expect(await peekPendingRegistration(hash)).toBeNull();
  });

  it('ends a sign-up of the previous version for the same address, and only that', async () => {
    put(previousSignup('mine', baseRecord));
    put(previousSignup('theirs', { ...baseRecord, email: 'other@corp.com' }));
    await createPendingRegistration({ ...baseRecord, email: 'NEW@corp.com' });
    expect(await peekPendingRegistration(sha256('mine'))).toBeNull();
    expect(await peekPendingRegistration(sha256('theirs'))).not.toBeNull();
  });

  it('is absent once the previous version has stored a newer one for the address', async () => {
    const hash = link(await createPendingRegistration(baseRecord), 'token');
    put(previousSignup('newer', { ...baseRecord, passwordHash: 'argon2-hash-of-the-newer' }));
    expect(await peekPendingRegistration(hash)).toBeNull();
    // One from before, that Redis kept because it was away when this one was stored.
    secondsLeft.set(`pending-reg-email:${sha256(baseRecord.email)}`, 3600 - 60);
    expect(await peekPendingRegistration(hash)).toMatchObject(baseRecord);
  });

  it('is not replaced by itself: Redis still holds what was moved here', async () => {
    const id = await createPendingRegistration(baseRecord);
    const hash = link(id, 'token');
    const { createdAt } = (await peekPendingRegistration(hash))!;
    put(previousSignup('moved', { ...baseRecord, createdAt }));
    expect(await peekPendingRegistration(hash)).toMatchObject(baseRecord);
    // An index whose sign-up is gone is not known to be the same one.
    store.delete(`pending-reg:${sha256('moved')}`);
    expect(await peekPendingRegistration(hash)).toBeNull();
  });

  it('is accepted although the old one could not be ended', async () => {
    fakeRedis.get.mockRejectedValueOnce(new Error('redis blip'));
    await expect(createPendingRegistration(baseRecord)).resolves.toEqual(expect.any(String));
  });
});

describe('a sign-up of the previous version', () => {
  it('can still be confirmed, once, and its token goes no further', async () => {
    put(previousSignup('old-token', baseRecord));
    const hash = sha256('old-token');
    expect(await peekPendingRegistration(hash)).toMatchObject(baseRecord);
    expect(await peekPendingRegistration(hash)).not.toHaveProperty('rawToken');
    const uses = await Promise.all([consumePendingRegistration(hash), consumePendingRegistration(hash)]);
    expect(uses.filter((u) => u !== null)).toHaveLength(1);
    expect(store.size).toBe(0);
  });

  it('leaves Redis when it is moved, and nothing else does', async () => {
    put(previousSignup('mine', baseRecord));
    const mine = (await peekPendingRegistration(sha256('mine')))!;
    expect(await adoptPendingRegistration(mine, sha256('mine'))).toEqual(expect.any(String));
    expect(signupOf(fakeMailLinks[0]!.mail)).toMatchObject({ ...baseRecord, createdAt: mine.createdAt });
    expect(store.size).toBe(0);

    // A newer one took the address over after this one was read.
    put(previousSignup('mine', baseRecord));
    put(previousSignup('newer', { ...baseRecord, passwordHash: 'argon2-hash-of-the-newer' }));
    await adoptPendingRegistration(mine, sha256('mine'));
    expect([...store.keys()].sort()).toEqual([`pending-reg-email:${sha256(baseRecord.email)}`, `pending-reg:${sha256('newer')}`].sort());
  });

  it('is absent, not an error, without Redis', async () => {
    getRedisMock.mockReturnValue(null as never);
    expect(await peekPendingRegistration('a'.repeat(64))).toBeNull();
    expect(await consumePendingRegistration('a'.repeat(64))).toBeNull();
  });

  const key = `pending-reg:${sha256('old-token')}`;
  const record = { ...baseRecord, createdAt: 1, rawToken: 'old-token' };
  const encrypted = (purpose: string, storageKey: string, r: unknown) =>
    encryptSecret(JSON.stringify({ p: purpose, k: storageKey, r }), { aad: `server-sealed-grant:pending-registration\0${key}` });
  const seal = (claims: Record<string, unknown>) => sealServerSealedGrant('pending-registration', key, claims, { ttlSeconds: 60 });
  it.each([
    ['bare JSON', () => JSON.stringify(record)],
    ['a sealed record of an earlier format', () => seal(record)],
    ['a record copied from another token', () => previousSignup('another-token', baseRecord)[0]!.value],
    ['an edited record', () => previousSignup('old-token', baseRecord)[0]!.value.replace(/\.(.)/, (_m, c: string) => `.${c === 'e' ? 'f' : 'e'}`)],
    ['a body that does not decrypt', () => seal({ body: 'enc:v1:AAAA.BBBB.CCCC' })],
    ['a body written for another purpose', () => seal({ body: encrypted('password-reset', key, record) })],
    ['a body written for another key', () => seal({ body: encrypted('pending-registration', 'pending-reg:other', record) })],
    ['a body for another token', () => seal({ body: encrypted('pending-registration', key, { ...record, rawToken: 'x' }) })],
    ['a body without a password hash', () => seal({ body: encrypted('pending-registration', key, { ...record, passwordHash: '' }) })],
  ])('reads as none when it is %s', async (_name, value) => {
    store.set(key, value());
    expect(await peekPendingRegistration(sha256('old-token'))).toBeNull();
    expect(await consumePendingRegistration(sha256('old-token'))).toBeNull();
  });
});
