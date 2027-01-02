import 'reflect-metadata';
import crypto from 'node:crypto';
import { encodeCBOR, type CBORType } from '@levischuck/tiny-cbor';
import * as x509 from '@peculiar/x509';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redisMock } = vi.hoisted(() => ({ redisMock: { getdel: vi.fn(), setex: vi.fn() } }));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => redisMock) }));

import { verifyApproverRegistration } from './approverWebAuthn';
import { MAX_ATTESTATION_CERTIFICATES, PasskeyVerificationError, resolveWebAuthnConfig, verifyPasskeyRegistration } from './passkeys';

// The real library runs here: a mock could not show that a refused response
// never reaches its certificate checks. A response with too few certificates to
// be refused is the control: it does reach them, and fails there.
const REACHED_THE_LIBRARY = /could not be chained/;
const TOO_MANY = /attestation carries more than/;
const FORMAT_REFUSED = /attestation format is not accepted/;
const NOT_A_LIST = /attestation certificates are not a list/;

const CHALLENGE = 'c3RvcmVk';
const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const;
x509.cryptoProvider.set(crypto.webcrypto as unknown as Crypto);

const sha256 = (data: Uint8Array | string) => crypto.createHash('sha256').update(data).digest();
const base64url = (data: Uint8Array | string) => Buffer.from(data as string).toString('base64url');
const newKeys = () =>
  crypto.webcrypto.subtle.generateKey(ALG as never, true, ['sign', 'verify']) as Promise<CryptoKeyPair>;

/** `count` certificates, leaf first, each signed by the next; the last issuer is missing. */
async function certificates(count: number, name = 'CN=a'): Promise<Uint8Array[]> {
  const chain: Uint8Array[] = [];
  let issuer = await newKeys();
  for (let i = 0; i < count; i++) {
    const own = await newKeys();
    const certificate = await x509.X509CertificateGenerator.create({
      serialNumber: (i + 1).toString(16).padStart(2, '0'),
      subject: name,
      issuer: name,
      notBefore: new Date(Date.now() - 1e6),
      notAfter: new Date(Date.now() + 1e9),
      signingAlgorithm: ALG,
      publicKey: own.publicKey,
      signingKey: issuer.privateKey,
    } as never);
    chain.unshift(new Uint8Array(certificate.rawData));
    issuer = own;
  }
  return chain;
}

type Statement = (authData: Uint8Array, clientDataHash: Uint8Array, privateKey: CryptoKey) => Map<string, CBORType>;

/** A registration response that passes every check before the attestation statement. */
async function registration(fmt: string, statement: Statement) {
  const config = resolveWebAuthnConfig();
  const keys = await newKeys();
  const jwk = await crypto.webcrypto.subtle.exportKey('jwk', keys.publicKey);
  const coordinate = (value?: string) => new Uint8Array(Buffer.from(value!, 'base64url'));
  const publicKey = encodeCBOR(new Map<number, CBORType>([
    [1, 2], [3, -7], [-1, 1], [-2, coordinate(jwk.x)], [-3, coordinate(jwk.y)],
  ]));
  const id = crypto.randomBytes(16);
  const authData = new Uint8Array(Buffer.concat([
    sha256(config.rpID), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, id.length]), id, publicKey,
  ]));
  const clientData = JSON.stringify({ type: 'webauthn.create', challenge: CHALLENGE, origin: [config.origin].flat()[0] });
  const attestation = encodeCBOR(new Map<string, CBORType>([
    ['fmt', fmt], ['attStmt', statement(authData, sha256(clientData), keys.privateKey)], ['authData', authData],
  ]));
  return {
    id: base64url(id),
    rawId: base64url(id),
    type: 'public-key' as const,
    clientExtensionResults: {},
    response: { clientDataJSON: base64url(clientData), attestationObject: base64url(attestation) },
  };
}

const withX5c = (x5c: CBORType) => registration('apple', () => new Map([['x5c', x5c]]));

/** Signed by the new key itself, without a certificate: what some clients send although we ask for nothing. */
const selfSigned = () => registration('packed', (authData, clientDataHash, privateKey) => new Map<string, CBORType>([
  ['alg', -7],
  ['sig', new Uint8Array(crypto.sign('sha256', Buffer.concat([authData, clientDataHash]), crypto.KeyObject.from(privateKey)))],
]));

/** SafetyNet keeps its certificates in the header of a signed token, not in `x5c`. */
async function safetyNet(count: number) {
  const x5c = (await certificates(count, 'CN=attest.android.com')).map((c) => Buffer.from(c).toString('base64'));
  return registration('android-safetynet', (authData, clientDataHash) => {
    const nonce = sha256(Buffer.concat([authData, clientDataHash])).toString('base64');
    const header = base64url(JSON.stringify({ alg: 'ES256', x5c }));
    const payload = base64url(JSON.stringify({ nonce, ctsProfileMatch: true, timestampMs: Date.now() }));
    return new Map<string, CBORType>([['ver', '1'], ['response', new Uint8Array(Buffer.from(`${header}.${payload}.AA`))]]);
  });
}

type Response = Awaited<ReturnType<typeof registration>>;

function registerPasskey(response: Response) {
  redisMock.getdel.mockResolvedValue(JSON.stringify({
    purpose: 'registration', userId: 'u1', challenge: CHALLENGE, authEpoch: 1, mfaEpoch: 1, createdAt: new Date().toISOString(),
  }));
  return verifyPasskeyRegistration({ userId: 'u1', epochs: { authEpoch: 1, mfaEpoch: 1 }, response });
}

async function passkeyRejection(response: Response): Promise<string | undefined> {
  const err: unknown = await registerPasskey(response).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(PasskeyVerificationError);
  return (err as PasskeyVerificationError).detail;
}

function registerApprover(response: Response) {
  redisMock.getdel.mockResolvedValue(CHALLENGE);
  return verifyApproverRegistration({ userId: 'u1', response });
}

async function approverRejection(response: Response): Promise<string | undefined> {
  const err: unknown = await registerApprover(response).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  return (err as Error).message;
}

beforeEach(() => {
  redisMock.getdel.mockReset();
});

it('still registers a passkey and an approver key that signed for themselves', async () => {
  expect(await registerPasskey(await selfSigned())).toMatchObject({ verified: true, registrationInfo: { fmt: 'packed' } });
  const response = await selfSigned();
  expect(await registerApprover(response)).toMatchObject({ credentialId: response.id });
});

describe.each([['passkey', passkeyRejection], ['approver', approverRejection]] as const)('%s registration', (_name, rejection) => {
  it('checks a chain of the largest accepted length', async () => {
    expect(await rejection(await withX5c(await certificates(MAX_ATTESTATION_CERTIFICATES)))).toMatch(REACHED_THE_LIBRARY);
  });

  it('refuses one certificate more before any of them is checked', async () => {
    expect(await rejection(await withX5c(await certificates(MAX_ATTESTATION_CERTIFICATES + 1)))).toMatch(TOO_MANY);
  });

  it('refuses a format that carries its certificates elsewhere', async () => {
    expect(await rejection(await safetyNet(2))).toMatch(FORMAT_REFUSED);
  });

  it('refuses certificates that are not a list', async () => {
    expect(await rejection(await withX5c(new Uint8Array(64)))).toMatch(NOT_A_LIST);
  });
});
