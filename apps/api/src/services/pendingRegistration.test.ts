import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';

// In-memory Redis stand-in. `getdel` deletes-on-read synchronously inside the
// callback body (no interleaving await before the delete), so two concurrent
// consumes resolve to exactly one winner — the property under test.
const store = new Map<string, string>();
const fakeRedis = {
  setex: vi.fn(async (key: string, _ttl: number, value: string) => {
    store.set(key, value);
    return 'OK';
  }),
  get: vi.fn(async (key: string) => store.get(key) ?? null),
  del: vi.fn(async (key: string) => {
    const existed = store.delete(key);
    return existed ? 1 : 0;
  }),
  getdel: vi.fn(async (key: string) => {
    const value = store.get(key) ?? null;
    if (value !== null) store.delete(key);
    return value;
  }),
  // Models real Redis Lua-script semantics: the whole callback body runs as
  // one uninterrupted step (no internal await), same as the server executing
  // a script atomically — this is what lets the concurrency test below
  // actually exercise interleaving-vs-not, rather than just asserting on
  // call counts.
  eval: vi.fn(async (_script: string, numKeys: number, ...rest: string[]) => {
    const [emailIndexKey, newPendingKey, prevPendingKey] = rest.slice(0, numKeys) as [string, string, string?];
    const [, jsonValue, tokenHash, expectedPrev] = rest.slice(numKeys) as [string, string, string, string];
    if ((store.get(emailIndexKey) ?? '') !== expectedPrev) return 0;
    if (prevPendingKey) store.delete(prevPendingKey);
    store.set(newPendingKey, jsonValue);
    store.set(emailIndexKey, tokenHash);
    return 1;
  }),
};

const getRedisMock = vi.fn(() => fakeRedis as never);
vi.mock('./redis', () => ({
  getRedis: () => getRedisMock(),
}));

import {
  __testOnly,
  SUPERSEDE_AND_STORE_SCRIPT,
  createPendingRegistration,
  consumePendingRegistration,
  peekPendingRegistration,
} from './pendingRegistration';
import { sealServerSealedGrant } from './serverSealedGrant';
import { encryptSecret } from './secretCrypto';

/** The record as the API reads it back (without the token it carries). */
async function storedRecord(tokenHash: string): Promise<Record<string, unknown>> {
  const peeked = await peekPendingRegistration(tokenHash);
  expect(peeked).not.toBeNull();
  const { rawToken: _token, ...record } = peeked!;
  return record;
}

/** The claims of a sealed value, decoded with no key (field 2 is base64url JSON). */
function claimsWithoutKey(raw: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(raw.split('.')[1]!, 'base64url').toString('utf8')).c;
}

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

describe('pendingRegistration service', () => {
  beforeEach(() => {
    store.clear();
    fakeRedis.setex.mockClear();
    fakeRedis.get.mockClear();
    fakeRedis.del.mockClear();
    fakeRedis.getdel.mockClear();
    fakeRedis.eval.mockClear();
    getRedisMock.mockReturnValue(fakeRedis as never);
  });

  it('mints a >=256-bit raw token and a 64-hex sha256 hash', async () => {
    const { rawToken, tokenHash } = await createPendingRegistration(baseRecord);
    // base64url of 32 random bytes decodes back to exactly 32 bytes.
    expect(Buffer.from(rawToken, 'base64url').length).toBe(32);
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stores the record at pending-reg:<sha256> with a 3600s TTL', async () => {
    const { tokenHash } = await createPendingRegistration(baseRecord);
    // The record write + the email→token supersession index write happen
    // inside the single atomic eval call (see SUPERSEDE_AND_STORE_SCRIPT).
    expect(fakeRedis.eval).toHaveBeenCalledTimes(1);
    const [, numKeys, ...rest] = fakeRedis.eval.mock.calls[0]!;
    expect(rest[numKeys as number]).toBe('3600');
    const stored = await peekPendingRegistration(tokenHash);
    expect(stored).toMatchObject({ ...baseRecord });
    expect(typeof stored?.createdAt).toBe('number');
    // The raw token lives INSIDE the value (never in the queue job) so the
    // worker can build the verification URL after a peek.
    expect(typeof stored?.rawToken).toBe('string');
  });

  it('drops a smuggled legacy launch tuple at runtime', async () => {
    const purchaseSelection = { catalogVersion: 'launch-2026-10', capacity: 250, billingPeriod: 'monthly' };
    const { tokenHash } = await createPendingRegistration({ ...baseRecord, purchaseSelection } as never);
    const stored = await storedRecord(tokenHash);
    expect(Object.hasOwn(stored, 'purchaseSelection')).toBe(false);
  });

  it('retains the signup intent through storage and consumption, and never writes a purchaseSelection key', async () => {
    const signupIntent = { intent: 'cloud' as const, offer: 'founding' };
    const { tokenHash } = await createPendingRegistration({ ...baseRecord, signupIntent });
    const stored = await storedRecord(tokenHash);
    expect(stored.signupIntent).toEqual(signupIntent);
    // Rollback safety (plan 3.7): an older deploy reading this record must not see a launch tuple.
    expect(Object.hasOwn(stored, 'purchaseSelection')).toBe(false);
    expect((await peekPendingRegistration(tokenHash))?.signupIntent).toEqual(signupIntent);
    expect((await consumePendingRegistration(tokenHash))?.signupIntent).toEqual(signupIntent);
  });

  it('stores the cloud default when a caller omits intent', async () => {
    const { tokenHash } = await createPendingRegistration(baseRecord);
    const stored = await storedRecord(tokenHash);
    expect(stored.signupIntent).toEqual({ intent: 'cloud' });
    expect(Object.hasOwn(stored, 'purchaseSelection')).toBe(false);
    expect((await consumePendingRegistration(tokenHash))?.signupIntent).toEqual({ intent: 'cloud' });
  });

  it.each([null, {}, { intent: 'hosting' }, { intent: 'cloud', priceId: 'price_untrusted' }])(
    'rejects invalid signup intent without parking or superseding a pending signup: %j', async (signupIntent) => {
      await expect(createPendingRegistration({ ...baseRecord, signupIntent: signupIntent as never })).rejects.toThrow();
      expect(fakeRedis.eval).not.toHaveBeenCalled();
      expect(store.size).toBe(0);
    },
  );

  it('peek is non-consuming and exposes rawToken; a subsequent consume still wins', async () => {
    const { rawToken, tokenHash } = await createPendingRegistration(baseRecord);
    const peeked = await peekPendingRegistration(tokenHash);
    expect(peeked?.email).toBe('new@corp.com');
    expect(peeked?.rawToken).toBe(rawToken);
    // Still present after peek.
    const consumed = await consumePendingRegistration(tokenHash);
    expect(consumed?.email).toBe('new@corp.com');
  });

  it('consume is single-winner under concurrency: one record, one null', async () => {
    const { tokenHash } = await createPendingRegistration(baseRecord);
    const [a, b] = await Promise.all([
      consumePendingRegistration(tokenHash),
      consumePendingRegistration(tokenHash),
    ]);
    const winners = [a, b].filter((r) => r !== null);
    const losers = [a, b].filter((r) => r === null);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
  });

  it('createPendingRegistration throws (fails closed) when Redis is unavailable', async () => {
    getRedisMock.mockReturnValueOnce(null as never);
    await expect(createPendingRegistration(baseRecord)).rejects.toThrow();
  });

  describe('stored records are sealed by the API', () => {
    function onlyPendingKey(): string {
      const key = [...store.keys()].find((k) => k.startsWith('pending-reg:'));
      if (!key) throw new Error('no pending record stored');
      return key;
    }

    it('is not stored as bare JSON', async () => {
      await createPendingRegistration(baseRecord);
      const raw = store.get(onlyPendingKey())!;
      expect(() => JSON.parse(raw)).toThrow();
      expect(raw.startsWith('sg1.')).toBe(true);
    });

    it('refuses a record written to the store as bare JSON (peek and consume)', async () => {
      const { tokenHash, rawToken } = await createPendingRegistration(baseRecord);
      const key = onlyPendingKey();
      store.set(key, JSON.stringify({ ...baseRecord, passwordHash: 'substituted-hash', createdAt: Date.now(), rawToken }));

      expect(await peekPendingRegistration(tokenHash)).toBeNull();
      expect(await consumePendingRegistration(tokenHash)).toBeNull();
    });

    it('refuses a sealed record copied under another token', async () => {
      const first = await createPendingRegistration({ ...baseRecord, email: 'one@corp.com' });
      const second = await createPendingRegistration({ ...baseRecord, email: 'two@corp.com' });
      const firstValue = store.get(`pending-reg:${first.tokenHash}`)!;
      store.set(`pending-reg:${second.tokenHash}`, firstValue);

      expect(await peekPendingRegistration(second.tokenHash)).toBeNull();
      expect(await consumePendingRegistration(second.tokenHash)).toBeNull();
      // The original stays usable under its own token.
      expect((await consumePendingRegistration(first.tokenHash))?.email).toBe('one@corp.com');
    });

    it('refuses a sealed record whose body was edited', async () => {
      const { tokenHash } = await createPendingRegistration(baseRecord);
      const key = onlyPendingKey();
      const [prefix, body, mac] = store.get(key)!.split('.');
      const decoded = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'));
      decoded.c.passwordHash = 'substituted-hash';
      const edited = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
      store.set(key, `${prefix}.${edited}.${mac}`);

      expect(await peekPendingRegistration(tokenHash)).toBeNull();
    });

    it('keeps an honest record with a long user agent and maximal text fields usable', async () => {
      const record = {
        ...baseRecord,
        name: '\u0001'.repeat(255),
        companyName: '\u{1F600}'.repeat(255),
        signupUserAgent: 'Mozilla/5.0 '.repeat(1300),
      };
      const { tokenHash } = await createPendingRegistration(record);
      expect((await peekPendingRegistration(tokenHash))?.signupUserAgent).toBe(record.signupUserAgent);
      expect((await consumePendingRegistration(tokenHash))?.companyName).toBe(record.companyName);
    });
  });

  // The sealed body is authenticated, not encrypted: anyone who can read the
  // store can decode it without a key. The e-mailed token must not be readable
  // there, or reading the store would stand in for reading the mailbox.
  describe('the e-mailed token is not readable from the store', () => {
    /** Every form of the token a reader of the store could use. */
    function tokenForms(rawToken: string): string[] {
      const bytes = Buffer.from(rawToken, 'base64url');
      return [rawToken, bytes.toString('hex'), bytes.toString('base64'), encodeURIComponent(rawToken)];
    }

    /** Decode a sealed value with no key: field 2 is base64url JSON. */
    function decodeWithoutKey(raw: string): string {
      return Buffer.from(raw.split('.')[1]!, 'base64url').toString('utf8');
    }

    it('neither the stored value nor its decoded body carries the token in any form', async () => {
      const { rawToken } = await createPendingRegistration(baseRecord);
      const raw = store.get([...store.keys()].find((k) => k.startsWith('pending-reg:'))!)!;
      const decoded = decodeWithoutKey(raw);
      for (const form of tokenForms(rawToken)) {
        expect(raw).not.toContain(form);
        expect(decoded).not.toContain(form);
      }
      const claims = JSON.parse(decoded).c as Record<string, unknown>;
      expect(Object.values(claims)).not.toContain(rawToken);
      expect(Object.hasOwn(claims, 'rawToken')).toBe(false);
    });

    it('no key or value anywhere in the store carries the token', async () => {
      const { rawToken } = await createPendingRegistration(baseRecord);
      for (const [key, value] of store.entries()) {
        const readable = value.startsWith('sg1.') ? `${value}\n${decodeWithoutKey(value)}` : value;
        for (const form of tokenForms(rawToken)) {
          expect(key).not.toContain(form);
          expect(readable).not.toContain(form);
        }
      }
    });

    it('the worker still reads the token that was mailed, and verification still consumes the record', async () => {
      const { rawToken, tokenHash } = await createPendingRegistration(baseRecord);
      expect((await peekPendingRegistration(tokenHash))?.rawToken).toBe(rawToken);
      expect((await consumePendingRegistration(tokenHash))?.email).toBe('new@corp.com');
    });

    it('a sealed record whose encrypted field does not decrypt reads as no record', async () => {
      const { tokenHash } = await createPendingRegistration(baseRecord);
      const key = `pending-reg:${tokenHash}`;
      const claims = JSON.parse(decodeWithoutKey(store.get(key)!)).c as Record<string, unknown>;
      const tokenField = Object.keys(claims).find((k) => typeof claims[k] === 'string' && (claims[k] as string).startsWith('enc:'));
      expect(tokenField).toBeDefined();
      store.set(key, sealServerSealedGrant('pending-registration', key, { ...claims, [tokenField!]: 'enc:v1:AAAA:BBBB:CCCC' }, { ttlSeconds: 600 }));
      expect(await peekPendingRegistration(tokenHash)).toBeNull();
      store.set(key, sealServerSealedGrant('pending-registration', key, { ...claims, [tokenField!]: 'plain-token-value' }, { ttlSeconds: 600 }));
      expect(await peekPendingRegistration(tokenHash)).toBeNull();
    });
  });

  // Anyone who can read the store can decode a sealed value without a key. The
  // whole record (password hash, address, name, company, sign-up IP and user
  // agent, and the token) must read as nothing there.
  describe('the stored record reads as nothing without the server key', () => {
    const distinctive = {
      email: 'Body.Check-Person@Corp.Example',
      companyName: 'Distinctive Company Holdings Ltd',
      name: 'Distinctive Admin Person',
      passwordHash: '$argon2id$v=19$m=65536,t=3,p=4$ZGlzdGluY3RzYWx0$ZGlzdGluY3RpdmVoYXNodmFsdWU',
      acceptTerms: true,
      termsVersion: 'v1',
      hostedExpectation: true,
      signupIp: '198.51.100.234',
      signupUserAgent: 'DistinctiveAgent/9.9 (body-check)',
    };

    /** Plain, hex, base64 and base64url (at every byte alignment) and URL-encoded forms of a value. */
    function encodedForms(value: string): string[] {
      const forms = [value, Buffer.from(value, 'utf8').toString('hex'), encodeURIComponent(value)];
      for (const pad of ['', 'a', 'aa']) {
        const bytes = Buffer.from(pad + value, 'utf8');
        // Drop the edges a neighbouring byte can change; the core is stable at that alignment.
        forms.push(bytes.toString('base64').slice(4, -4), bytes.toString('base64url').slice(4, -4));
      }
      return forms;
    }

    /** Every readable rendering of a stored value: as stored, its decoded seal, and the decoded parts of any ciphertext in it. */
    function renderings(raw: string): string[] {
      const out = [raw];
      if (!raw.startsWith('sg1.')) return out;
      const decoded = Buffer.from(raw.split('.')[1]!, 'base64url').toString('utf8');
      out.push(decoded);
      for (const match of decoded.matchAll(/enc:[A-Za-z0-9:._-]+/g)) {
        for (const part of match[0].split(/[:.]/)) {
          out.push(Buffer.from(part, 'base64').toString('latin1'), Buffer.from(part, 'base64url').toString('utf8'));
        }
      }
      return out;
    }

    it('no field of the record, nor the token, appears in any form in any key or value of the store', async () => {
      const { rawToken } = await createPendingRegistration(distinctive);
      const tokenBytes = Buffer.from(rawToken, 'base64url');
      const secrets = [
        distinctive.email,
        distinctive.email.toLowerCase(),
        distinctive.companyName,
        distinctive.name,
        distinctive.passwordHash,
        distinctive.signupIp,
        distinctive.signupUserAgent,
        rawToken,
      ];
      const forms = [...secrets.flatMap(encodedForms), tokenBytes.toString('hex'), tokenBytes.toString('base64')];
      expect(store.size).toBeGreaterThan(0);
      for (const [key, value] of store.entries()) {
        const readable = [key, ...renderings(value)].join('\n');
        for (const form of forms) {
          expect(readable).not.toContain(form);
        }
      }
    });

    it('the sealed claims hold nothing but the encrypted record', async () => {
      const { tokenHash } = await createPendingRegistration(distinctive);
      const claims = claimsWithoutKey(store.get(`pending-reg:${tokenHash}`)!);
      expect(Object.keys(claims)).toEqual(['body']);
      expect(String(claims.body)).toMatch(/^enc:v[13]:/);
    });

    it('the honest flow still reads back every field as written, then consumes it once', async () => {
      const { rawToken, tokenHash } = await createPendingRegistration(distinctive);
      const expected = {
        ...distinctive,
        email: distinctive.email.toLowerCase(),
        signupIntent: { intent: 'cloud' },
      };
      expect(await peekPendingRegistration(tokenHash)).toEqual({ ...expected, createdAt: expect.any(Number), rawToken });
      expect(await consumePendingRegistration(tokenHash)).toEqual({ ...expected, createdAt: expect.any(Number), rawToken });
      expect(await consumePendingRegistration(tokenHash)).toBeNull();
    });

    describe('a record in an earlier stored format reads as no record', () => {
      /** Replace the record the API just wrote with the same record in an earlier format. */
      async function withStored(build: (key: string, rawToken: string) => string) {
        const { rawToken, tokenHash } = await createPendingRegistration(distinctive);
        const key = `pending-reg:${tokenHash}`;
        store.set(key, build(key, rawToken));
        return { tokenHash };
      }

      const record = () => ({ ...distinctive, email: distinctive.email.toLowerCase(), signupIntent: { intent: 'cloud' }, createdAt: Date.now() });

      it('the sealed format with only the token encrypted', async () => {
        const { tokenHash } = await withStored((key, rawToken) => sealServerSealedGrant(
          'pending-registration',
          key,
          {
            ...record(),
            tokenCiphertext: encryptSecret(rawToken, { aad: `server-sealed-grant:pending-registration\0${key}` }),
          },
          { ttlSeconds: 600 },
        ));
        expect(await peekPendingRegistration(tokenHash)).toBeNull();
        expect(await consumePendingRegistration(tokenHash)).toBeNull();
      });

      it('the sealed format with the token in the clear', async () => {
        const { tokenHash } = await withStored((key, rawToken) => sealServerSealedGrant(
          'pending-registration', key, { ...record(), rawToken }, { ttlSeconds: 600 },
        ));
        expect(await peekPendingRegistration(tokenHash)).toBeNull();
        expect(await consumePendingRegistration(tokenHash)).toBeNull();
      });

      it('the bare JSON format', async () => {
        const { tokenHash } = await withStored((_key, rawToken) => JSON.stringify({ ...record(), rawToken }));
        expect(await peekPendingRegistration(tokenHash)).toBeNull();
        expect(await consumePendingRegistration(tokenHash)).toBeNull();
      });
    });
  });

  // The encrypted record is bound to its purpose and storage key in what is
  // encrypted, so the binding holds whether or not the secret helper can bind
  // associated data (it can only with a key identifier configured).
  describe.each([
    { config: 'no key identifier (the shipped default)', env: {} as Record<string, string>, prefix: 'enc:v1:' },
    {
      config: 'a key identifier configured',
      env: { APP_ENCRYPTION_KEY_ID: 'k1', APP_ENCRYPTION_KEY: 'unit-test-only-key-material-for-k1-0123456789' },
      prefix: 'enc:v3:k1:',
    },
  ])('the encrypted record only opens for its own purpose and storage key — $config', ({ env, prefix }) => {
    beforeEach(() => {
      vi.stubEnv('APP_ENCRYPTION_KEY_ID', env.APP_ENCRYPTION_KEY_ID ?? '');
      if (env.APP_ENCRYPTION_KEY) vi.stubEnv('APP_ENCRYPTION_KEY', env.APP_ENCRYPTION_KEY);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    const keyOf = (tokenHash: string) => `pending-reg:${tokenHash}`;

    /** The honest record the API would encrypt for this token (as the store reads it back). */
    async function honestBody(tokenHash: string): Promise<Record<string, unknown>> {
      const peeked = await peekPendingRegistration(tokenHash);
      expect(peeked).not.toBeNull();
      return peeked as unknown as Record<string, unknown>;
    }

    it('writes the record in the format this configuration gives', async () => {
      const { tokenHash, rawToken } = await createPendingRegistration(baseRecord);
      expect(String(claimsWithoutKey(store.get(keyOf(tokenHash))!).body).startsWith(prefix)).toBe(true);
      expect((await peekPendingRegistration(tokenHash))?.rawToken).toBe(rawToken);
    });

    it('a real encrypted record moved into another record\'s seal does not open', async () => {
      const a = await createPendingRegistration({ ...baseRecord, email: 'one@corp.com' });
      const b = await createPendingRegistration({ ...baseRecord, email: 'two@corp.com' });
      const claimsA = claimsWithoutKey(store.get(keyOf(a.tokenHash))!);
      // Resealed under B's key, as only the API could: the seal itself is valid.
      store.set(keyOf(b.tokenHash), sealServerSealedGrant('pending-registration', keyOf(b.tokenHash), claimsA, { ttlSeconds: 600 }));

      expect(await peekPendingRegistration(b.tokenHash)).toBeNull();
      expect(await consumePendingRegistration(b.tokenHash)).toBeNull();
      expect((await consumePendingRegistration(a.tokenHash))?.email).toBe('one@corp.com');
    });

    it('a record encrypted for another storage key does not open, even when it carries this record\'s token', async () => {
      const { tokenHash, rawToken } = await createPendingRegistration(baseRecord);
      const body = await honestBody(tokenHash);
      const otherKey = keyOf(createHash('sha256').update('another-token').digest('hex'));
      const ciphertext = __testOnly.encryptRecordBody('pending-registration', otherKey, body);
      store.set(keyOf(tokenHash), sealServerSealedGrant('pending-registration', keyOf(tokenHash), { body: ciphertext }, { ttlSeconds: 600 }));

      expect(body.rawToken).toBe(rawToken);
      expect(await peekPendingRegistration(tokenHash)).toBeNull();
      expect(await consumePendingRegistration(tokenHash)).toBeNull();
    });

    it('a record encrypted for another purpose does not open under this one', async () => {
      const { tokenHash } = await createPendingRegistration(baseRecord);
      const body = await honestBody(tokenHash);
      const ciphertext = __testOnly.encryptRecordBody('orphaned-result-expectation', keyOf(tokenHash), body);
      store.set(keyOf(tokenHash), sealServerSealedGrant('pending-registration', keyOf(tokenHash), { body: ciphertext }, { ttlSeconds: 600 }));

      expect(await peekPendingRegistration(tokenHash)).toBeNull();
      expect(await consumePendingRegistration(tokenHash)).toBeNull();
    });

    it('a record encrypted for this purpose and key opens (the control for the two refusals above)', async () => {
      const { tokenHash, rawToken } = await createPendingRegistration(baseRecord);
      const body = await honestBody(tokenHash);
      const ciphertext = __testOnly.encryptRecordBody('pending-registration', keyOf(tokenHash), body);
      store.set(keyOf(tokenHash), sealServerSealedGrant('pending-registration', keyOf(tokenHash), { body: ciphertext }, { ttlSeconds: 600 }));

      expect((await peekPendingRegistration(tokenHash))?.rawToken).toBe(rawToken);
    });
  });

  // As the recommended default: a second step-1 call for the SAME normalized email must supersede the
  // first — only the latest requester's record (and password hash) may ever
  // be confirmed by a click.
  describe('per-email supersession', () => {
    it('invalidates an OLDER pending registration for the same normalized email', async () => {
      const first = await createPendingRegistration({ ...baseRecord, passwordHash: 'first-requester-hash' });
      const second = await createPendingRegistration({ ...baseRecord, passwordHash: 'real-requester-hash' });

      expect(await consumePendingRegistration(first.tokenHash)).toBeNull();
      const winner = await consumePendingRegistration(second.tokenHash);
      expect(winner?.passwordHash).toBe('real-requester-hash');
    });

    it('is case/whitespace-insensitive on the email (matches the route\'s own normalization)', async () => {
      const first = await createPendingRegistration({ ...baseRecord, email: 'Person@Corp.com ', passwordHash: 'first-hash' });
      const second = await createPendingRegistration({ ...baseRecord, email: ' person@corp.com', passwordHash: 'second-hash' });

      expect(await consumePendingRegistration(first.tokenHash)).toBeNull();
      const winner = await consumePendingRegistration(second.tokenHash);
      expect(winner?.passwordHash).toBe('second-hash');
    });

    it('does not affect a pending registration for a DIFFERENT email', async () => {
      const other = await createPendingRegistration({ ...baseRecord, email: 'someone-else@corp.com', passwordHash: 'other-hash' });
      await createPendingRegistration({ ...baseRecord, email: 'new@corp.com', passwordHash: 'unrelated-hash' });

      const stillGood = await consumePendingRegistration(other.tokenHash);
      expect(stillGood?.passwordHash).toBe('other-hash');
    });

    it('three registrations in a row: only the third (latest) confirms', async () => {
      const a = await createPendingRegistration({ ...baseRecord, passwordHash: 'a' });
      const b = await createPendingRegistration({ ...baseRecord, passwordHash: 'b' });
      const c = await createPendingRegistration({ ...baseRecord, passwordHash: 'c' });

      expect(await consumePendingRegistration(a.tokenHash)).toBeNull();
      expect(await consumePendingRegistration(b.tokenHash)).toBeNull();
      expect((await consumePendingRegistration(c.tokenHash))?.passwordHash).toBe('c');
    });

    // Two step-1 calls for the SAME normalized email, issued close enough
    // together to race: with a non-atomic supersession (separate GET, DEL,
    // SETEX, SETEX round-trips), both calls can read "no previous token"
    // before either writes the email index, so neither ever deletes the
    // other's record and both stay independently live/confirmable — the
    // exact two-live-tokens shape supersession exists to prevent. Concurrent
    // Promise.all with a mock that resolves each redis call in its own
    // microtask reproduces the interleaving deterministically.
    it('a race between two concurrent step-1 calls for the same email never leaves more than one token confirmable', async () => {
      const [a, b] = await Promise.all([
        createPendingRegistration({ ...baseRecord, passwordHash: 'racer-a' }),
        createPendingRegistration({ ...baseRecord, passwordHash: 'racer-b' }),
      ]);

      const [peekA, peekB] = await Promise.all([
        peekPendingRegistration(a.tokenHash),
        peekPendingRegistration(b.tokenHash),
      ]);

      const liveCount = [peekA, peekB].filter((record) => record !== null).length;
      expect(liveCount).toBeLessThanOrEqual(1);
    });

    it('passes the superseded token\'s key to the script as KEYS[3]', async () => {
      const first = await createPendingRegistration({ ...baseRecord, passwordHash: 'first' });
      await createPendingRegistration({ ...baseRecord, passwordHash: 'second' });
      const [, numKeys, , , oldKey] = fakeRedis.eval.mock.calls[1]!;
      expect(numKeys).toBe(3);
      expect(oldKey).toBe(`pending-reg:${first.tokenHash}`);
    });

    it('retries when the email index moves between the read and the script', async () => {
      const first = await createPendingRegistration({ ...baseRecord, passwordHash: 'first' });
      fakeRedis.get.mockResolvedValueOnce(null); // stale read: misses the first token
      const second = await createPendingRegistration({ ...baseRecord, passwordHash: 'second' });
      expect(fakeRedis.eval).toHaveBeenCalledTimes(3);
      expect(await peekPendingRegistration(first.tokenHash)).toBeNull();
      expect((await peekPendingRegistration(second.tokenHash))?.passwordHash).toBe('second');
    });

    it('gives up after repeated conflicts without parking a record', async () => {
      await createPendingRegistration({ ...baseRecord, passwordHash: 'first' });
      fakeRedis.get.mockResolvedValue(null);
      try {
        await expect(createPendingRegistration({ ...baseRecord, passwordHash: 'second' })).rejects.toThrow(/supersede/);
      } finally {
        fakeRedis.get.mockImplementation(async (key: string) => store.get(key) ?? null);
      }
      expect(store.size).toBe(2); // the first record and its index entry only
    });
  });

  // Redis Cluster routes a script by its declared keys and rejects any it did
  // not declare, so every key the script touches must come from KEYS.
  it('the supersede script touches only declared keys', () => {
    const calls = [...SUPERSEDE_AND_STORE_SCRIPT.matchAll(/redis\.call\('\w+',\s*([^,)]+)/g)];
    expect(calls.length).toBeGreaterThan(0);
    for (const [, key] of calls) expect(key!.trim()).toMatch(/^KEYS\[\d\]$/);
  });
});
