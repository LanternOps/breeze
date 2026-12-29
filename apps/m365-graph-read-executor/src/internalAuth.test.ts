import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  createEdDsaInternalRequestAuthenticator,
  createInMemoryJtiReplayGuard,
  DEFAULT_JTI_REPLAY_MAX_ENTRIES,
} from './internalAuth';

const CORRELATION_ID = '11111111-1111-4111-8111-111111111111';

async function fixture(
  overrides: { iat?: number; exp?: number; audience?: string | string[]; operation?: string } = {},
) {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA');
  const publicJwk = { ...await exportJWK(publicKey), kid: 'api-key-1' };
  const body = new TextEncoder().encode(`{"correlationId":"${CORRELATION_ID}"}`);
  const digest = await crypto.subtle.digest('SHA-256', body);
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    operation: overrides.operation ?? 'verify-identity',
    correlationId: CORRELATION_ID,
    bodySha256: Buffer.from(digest).toString('base64url'),
  })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'api-key-1' })
    .setIssuer('breeze-api')
    .setAudience(overrides.audience ?? 'm365-graph-read-executor')
    .setSubject('breeze-control-plane')
    .setIssuedAt(overrides.iat ?? now)
    .setExpirationTime(overrides.exp ?? now + 60)
    .setJti('22222222-2222-4222-8222-222222222222')
    .sign(privateKey);
  return {
    body,
    token,
    authenticator: await createEdDsaInternalRequestAuthenticator({ publicJwk, kid: 'api-key-1' }),
  };
}

describe('executor internal request authentication', () => {
  it('verifies an EdDSA request bound to the exact operation and body bytes', async () => {
    const { authenticator, body, token } = await fixture();

    await expect(authenticator.verify({
      authorization: `Bearer ${token}`,
      operation: 'verify-identity',
      rawBody: body,
    })).resolves.toEqual({ correlationId: CORRELATION_ID });
  });

  it('rejects body substitution and operation substitution with one stable failure', async () => {
    const { authenticator, token } = await fixture();
    const changedBody = new TextEncoder().encode(` {"correlationId":"${CORRELATION_ID}"}`);
    for (const input of [
      { operation: 'verify-identity' as const, rawBody: changedBody },
      { operation: 'retest' as const, rawBody: new TextEncoder().encode(`{"correlationId":"${CORRELATION_ID}"}`) },
    ]) {
      await expect(authenticator.verify({ authorization: `Bearer ${token}`, ...input }))
        .rejects.toMatchObject({ code: 'internal_request_unauthorized', message: 'internal_request_unauthorized' });
    }
  });

  it('rejects a read-action token presented at sync-action', async () => {
    const { authenticator, body, token } = await fixture({ operation: 'read-action' });
    await expect(authenticator.verify({
      authorization: `Bearer ${token}`,
      operation: 'sync-action',
      rawBody: body,
    })).rejects.toMatchObject({ code: 'internal_request_unauthorized', message: 'internal_request_unauthorized' });
  });

  it('rejects a token issued in the future even when its total lifetime is bounded', async () => {
    const now = Math.floor(Date.now() / 1000);
    const { authenticator, body, token } = await fixture({ iat: now + 30, exp: now + 60 });
    await expect(authenticator.verify({
      authorization: `Bearer ${token}`,
      operation: 'verify-identity',
      rawBody: body,
    })).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
  });

  it('rejects an audience array even when it contains the executor audience', async () => {
    const { authenticator, body, token } = await fixture({
      audience: ['m365-graph-read-executor', 'another-service'],
    });
    await expect(authenticator.verify({
      authorization: `Bearer ${token}`,
      operation: 'verify-identity',
      rawBody: body,
    })).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
  });

  it('binds verify-identity tokens to the verify-identity operation only', async () => {
    const { authenticator, body, token } = await fixture({ operation: 'verify-identity' });
    await expect(authenticator.verify({
      authorization: `Bearer ${token}`,
      operation: 'verify-identity',
      rawBody: body,
    })).resolves.toEqual({ correlationId: CORRELATION_ID });
    for (const operation of ['retest', 'read-action', 'sync-action'] as const) {
      await expect(authenticator.verify({ authorization: `Bearer ${token}`, operation, rawBody: body }))
        .rejects.toMatchObject({ code: 'internal_request_unauthorized' });
    }
  });

  it('rejects a token whose operation claim is the removed complete-consent operation at every remaining operation', async () => {
    const { authenticator, body, token } = await fixture({ operation: 'complete-consent' });
    for (const operation of ['verify-identity', 'retest', 'read-action', 'sync-action'] as const) {
      await expect(authenticator.verify({ authorization: `Bearer ${token}`, operation, rawBody: body }))
        .rejects.toMatchObject({ code: 'internal_request_unauthorized' });
    }
  });
});

describe('executor internal request authentication: one use per token', () => {
  const JTI_A = '33333333-3333-4333-8333-333333333333';
  const JTI_B = '44444444-4444-4444-8444-444444444444';

  async function keys() {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA');
    return { privateKey, publicJwk: { ...await exportJWK(publicKey), kid: 'api-key-1' } };
  }

  async function mint(privateKey: CryptoKey, input: { jti: string; body: Uint8Array<ArrayBuffer>; iat: number }) {
    const digest = await crypto.subtle.digest('SHA-256', input.body);
    return new SignJWT({
      operation: 'sync-action',
      correlationId: CORRELATION_ID,
      bodySha256: Buffer.from(digest).toString('base64url'),
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'api-key-1' })
      .setIssuer('breeze-api')
      .setAudience('m365-graph-read-executor')
      .setSubject('breeze-control-plane')
      .setIssuedAt(input.iat)
      .setExpirationTime(input.iat + 60)
      .setJti(input.jti)
      .sign(privateKey);
  }

  const body = new TextEncoder().encode(`{"correlationId":"${CORRELATION_ID}"}`);

  it('refuses a second request that presents the same token', async () => {
    const { privateKey, publicJwk } = await keys();
    const authenticator = await createEdDsaInternalRequestAuthenticator({ publicJwk, kid: 'api-key-1' });
    const token = await mint(privateKey as CryptoKey, { jti: JTI_A, body, iat: Math.floor(Date.now() / 1000) });
    const request = { authorization: `Bearer ${token}`, operation: 'sync-action' as const, rawBody: body };

    await expect(authenticator.verify(request)).resolves.toEqual({ correlationId: CORRELATION_ID });
    await expect(authenticator.verify(request)).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
  });

  it('accepts distinct tokens for the same body', async () => {
    const { privateKey, publicJwk } = await keys();
    const authenticator = await createEdDsaInternalRequestAuthenticator({ publicJwk, kid: 'api-key-1' });
    const now = Math.floor(Date.now() / 1000);
    for (const jti of [JTI_A, JTI_B]) {
      const token = await mint(privateKey as CryptoKey, { jti, body, iat: now });
      await expect(authenticator.verify({
        authorization: `Bearer ${token}`, operation: 'sync-action', rawBody: body,
      })).resolves.toEqual({ correlationId: CORRELATION_ID });
    }
  });

  it('does not spend a token on a request that fails verification', async () => {
    const { privateKey, publicJwk } = await keys();
    const authenticator = await createEdDsaInternalRequestAuthenticator({ publicJwk, kid: 'api-key-1' });
    const token = await mint(privateKey as CryptoKey, { jti: JTI_A, body, iat: Math.floor(Date.now() / 1000) });

    await expect(authenticator.verify({
      authorization: `Bearer ${token}`, operation: 'sync-action', rawBody: new TextEncoder().encode('{}'),
    })).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
    await expect(authenticator.verify({
      authorization: `Bearer ${token}`, operation: 'sync-action', rawBody: body,
    })).resolves.toEqual({ correlationId: CORRELATION_ID });
  });

  it('forgets a recorded token once it has expired', async () => {
    const { privateKey, publicJwk } = await keys();
    const start = new Date('2026-12-01T00:00:00.000Z');
    let current = start;
    const replayGuard = createInMemoryJtiReplayGuard();
    const authenticator = await createEdDsaInternalRequestAuthenticator({
      publicJwk, kid: 'api-key-1', currentDate: () => current, replayGuard,
    });
    const iat = Math.floor(start.getTime() / 1000);
    const first = await mint(privateKey as CryptoKey, { jti: JTI_A, body, iat });
    await authenticator.verify({ authorization: `Bearer ${first}`, operation: 'sync-action', rawBody: body });
    expect(replayGuard.size()).toBe(1);

    current = new Date(start.getTime() + 61_000);
    const second = await mint(privateKey as CryptoKey, { jti: JTI_B, body, iat: iat + 61 });
    await authenticator.verify({ authorization: `Bearer ${second}`, operation: 'sync-action', rawBody: body });
    expect(replayGuard.size()).toBe(1);
  });
});

describe('executor internal request authentication: token id store bounds', () => {
  const JTI = '55555555-5555-4555-8555-555555555555';
  const body = new TextEncoder().encode(`{"correlationId":"${CORRELATION_ID}"}`);

  async function mintAt(iat: number, jti = JTI) {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA');
    const publicJwk = { ...await exportJWK(publicKey), kid: 'api-key-1' };
    const digest = await crypto.subtle.digest('SHA-256', body);
    const token = await new SignJWT({
      operation: 'read-action',
      correlationId: CORRELATION_ID,
      bodySha256: Buffer.from(digest).toString('base64url'),
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'api-key-1' })
      .setIssuer('breeze-api')
      .setAudience('m365-graph-read-executor')
      .setSubject('breeze-control-plane')
      .setIssuedAt(iat)
      .setExpirationTime(iat + 60)
      .setJti(jti)
      .sign(privateKey);
    return { publicJwk, token };
  }

  /** A clock that reads `first` once (before the signature check) and `later` after. */
  function clockAdvancingAfterFirstRead(first: number, later: number) {
    let reads = 0;
    return () => new Date((reads++ === 0 ? first : later) * 1000);
  }

  it('refuses a token that expires while its signature is being checked', async () => {
    const iat = 1_800_000_000;
    const exp = iat + 60;
    const { publicJwk, token } = await mintAt(iat);
    const authenticator = await createEdDsaInternalRequestAuthenticator({
      publicJwk, kid: 'api-key-1', currentDate: clockAdvancingAfterFirstRead(exp - 1, exp),
      replayGuard: createInMemoryJtiReplayGuard(),
    });

    await expect(authenticator.verify({
      authorization: `Bearer ${token}`, operation: 'read-action', rawBody: body,
    })).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
  });

  it('records the token id against the clock read after the signature check', async () => {
    const iat = 1_800_000_000;
    const { publicJwk, token } = await mintAt(iat);
    const claim = vi.fn(() => true);
    const authenticator = await createEdDsaInternalRequestAuthenticator({
      publicJwk, kid: 'api-key-1', currentDate: clockAdvancingAfterFirstRead(iat + 1, iat + 30),
      replayGuard: { claim, size: () => 0 },
    });

    await expect(authenticator.verify({
      authorization: `Bearer ${token}`, operation: 'read-action', rawBody: body,
    })).resolves.toEqual({ correlationId: CORRELATION_ID });
    expect(claim).toHaveBeenCalledWith(JTI, iat + 60, iat + 30);
  });

  it('accepts an expired token id again only from the second its token can no longer verify', async () => {
    const iat = 1_800_000_000;
    const exp = iat + 60;
    const { publicJwk, token } = await mintAt(iat);
    const request = { authorization: `Bearer ${token}`, operation: 'read-action' as const, rawBody: body };
    let nowSeconds = iat;
    const replayGuard = createInMemoryJtiReplayGuard();
    const authenticator = await createEdDsaInternalRequestAuthenticator({
      publicJwk, kid: 'api-key-1', currentDate: () => new Date(nowSeconds * 1000), replayGuard,
    });

    await expect(authenticator.verify(request)).resolves.toEqual({ correlationId: CORRELATION_ID });
    nowSeconds = exp - 1;
    await expect(authenticator.verify(request)).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
    expect(replayGuard.claim(JTI, exp, exp - 1)).toBe(false);

    // At exp the token itself no longer verifies (a fresh store proves it is
    // the expiry, not the recorded id, that refuses it) ...
    nowSeconds = exp;
    const fresh = await createEdDsaInternalRequestAuthenticator({
      publicJwk, kid: 'api-key-1', currentDate: () => new Date(nowSeconds * 1000),
      replayGuard: createInMemoryJtiReplayGuard(),
    });
    await expect(fresh.verify(request)).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
    // ... and only from then does the store let the id go.
    expect(replayGuard.claim(JTI, exp, exp)).toBe(true);
  });

  it('removes expired ids, oldest first, to make room and never drops an unexpired one', () => {
    const report = vi.fn();
    const guard = createInMemoryJtiReplayGuard({ maxEntries: 3, report });
    expect(guard.claim('a', 50, 0)).toBe(true);
    expect(guard.claim('b', 200, 0)).toBe(true);
    expect(guard.claim('c', 45, 0)).toBe(true);

    expect(guard.claim('d', 260, 60)).toBe(true);
    expect(guard.claim('e', 260, 60)).toBe(true);
    expect(guard.size()).toBe(3);
    expect(guard.claim('b', 200, 60)).toBe(false);
    expect(guard.claim('d', 260, 60)).toBe(false);
    expect(guard.claim('e', 260, 60)).toBe(false);
    expect(report).not.toHaveBeenCalled();
  });

  it('when full of unexpired ids refuses new tokens and reports, then accepts once room frees', () => {
    const report = vi.fn();
    const guard = createInMemoryJtiReplayGuard({ maxEntries: 2, report });
    expect(guard.claim('a', 100, 0)).toBe(true);
    expect(guard.claim('b', 100, 0)).toBe(true);

    expect(guard.claim('c', 100, 10)).toBe(false);
    expect(report).toHaveBeenCalledWith({ size: 2, maxEntries: 2 });
    expect(guard.claim('a', 100, 10)).toBe(false);
    expect(guard.claim('b', 100, 10)).toBe(false);
    expect(guard.size()).toBe(2);

    expect(guard.claim('c', 160, 100)).toBe(true);
  });

  it('a store that is full refuses the request rather than accepting it unrecorded', async () => {
    const iat = Math.floor(Date.now() / 1000);
    const { publicJwk, token } = await mintAt(iat);
    const report = vi.fn();
    const replayGuard = createInMemoryJtiReplayGuard({ maxEntries: 1, report });
    replayGuard.claim('66666666-6666-4666-8666-666666666666', iat + 60, iat);
    const authenticator = await createEdDsaInternalRequestAuthenticator({ publicJwk, kid: 'api-key-1', replayGuard });

    await expect(authenticator.verify({
      authorization: `Bearer ${token}`, operation: 'read-action', rawBody: body,
    })).rejects.toMatchObject({ code: 'internal_request_unauthorized' });
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('caps the default store', () => {
    const guard = createInMemoryJtiReplayGuard({ report: () => {} });
    for (let i = 0; i < DEFAULT_JTI_REPLAY_MAX_ENTRIES; i += 1) guard.claim(`id-${i}`, 100, 0);
    expect(guard.claim('one-more', 100, 0)).toBe(false);
    expect(guard.size()).toBe(DEFAULT_JTI_REPLAY_MAX_ENTRIES);
  });
});
