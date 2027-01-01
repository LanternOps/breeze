import crypto from 'node:crypto';
import { encodeCBOR, type CBORType } from '@levischuck/tiny-cbor';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { redisMock } = vi.hoisted(() => ({ redisMock: { getdel: vi.fn(), setex: vi.fn() } }));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => redisMock) }));

import { verifyApprovalAssertion } from './approverWebAuthn';
import {
  generatePasskeyRegistrationOptions,
  registrationInfoToPasskeyFields,
  resolveWebAuthnConfig,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
  type StoredPasskeyCredential,
} from './passkeys';

// The real library runs here, from registration to sign-in. The other passkey
// suites mock it, so they stay green when an update of the library, or of the
// ASN.1 packages below it, can no longer check a signature.

const CHALLENGE = 'c3RvcmVk';
const EPOCHS = { authEpoch: 1, mfaEpoch: 1 };

const sha256 = (data: Uint8Array | string) => crypto.createHash('sha256').update(data).digest();
const base64url = (data: Uint8Array | string) => Buffer.from(data as string).toString('base64url');
const bytes = (value?: string) => new Uint8Array(Buffer.from(value!, 'base64url'));

type Key = { privateKey: crypto.KeyObject; cose: Map<number, CBORType>; hash: string | null };

function ecKey(namedCurve: string, alg: number, crv: number, hash: string): Key {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, hash, cose: new Map<number, CBORType>([[1, 2], [3, alg], [-1, crv], [-2, bytes(jwk.x)], [-3, bytes(jwk.y)]]) };
}

/** Every algorithm we offer a browser, by its COSE number. */
const KEYS: Record<number, () => Key> = {
  [-7]: () => ecKey('P-256', -7, 1, 'sha256'),
  [-35]: () => ecKey('P-384', -35, 2, 'sha384'),
  [-8]: () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const jwk = publicKey.export({ format: 'jwk' });
    return { privateKey, hash: null, cose: new Map<number, CBORType>([[1, 1], [3, -8], [-1, 6], [-2, bytes(jwk.x)]]) };
  },
  [-257]: () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    return { privateKey, hash: 'sha256', cose: new Map<number, CBORType>([[1, 3], [3, -257], [-1, bytes(jwk.n)], [-2, bytes(jwk.e)]]) };
  },
};

const clientData = (type: string) =>
  JSON.stringify({ type, challenge: CHALLENGE, origin: resolveWebAuthnConfig().origin, crossOrigin: false });

function storedChallenge(purpose: string) {
  return JSON.stringify({ purpose, userId: 'u1', challenge: CHALLENGE, ...EPOCHS, createdAt: new Date().toISOString() });
}

/** Registers `key` the way a browser does for us: without an attestation. */
async function register(key: Key): Promise<StoredPasskeyCredential> {
  const id = crypto.randomBytes(16);
  const authData = new Uint8Array(Buffer.concat([
    sha256(resolveWebAuthnConfig().rpID), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, id.length]), id,
    encodeCBOR(key.cose),
  ]));
  const attestation = encodeCBOR(new Map<string, CBORType>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  redisMock.getdel.mockResolvedValue(storedChallenge('registration'));
  const verification = await verifyPasskeyRegistration({
    userId: 'u1',
    epochs: EPOCHS,
    response: {
      id: base64url(id), rawId: base64url(id), type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: base64url(clientData('webauthn.create')), attestationObject: base64url(attestation) },
    },
  });
  return registrationInfoToPasskeyFields(verification);
}

function assertion(key: Key, credentialId: string, counter: number) {
  const count = Buffer.alloc(4);
  count.writeUInt32BE(counter);
  const authData = Buffer.concat([sha256(resolveWebAuthnConfig().rpID), Buffer.from([0x05]), count]);
  const data = clientData('webauthn.get');
  return {
    id: credentialId, rawId: credentialId, type: 'public-key' as const, clientExtensionResults: {},
    response: {
      clientDataJSON: base64url(data),
      authenticatorData: base64url(authData),
      signature: base64url(crypto.sign(key.hash, Buffer.concat([authData, sha256(data)]), key.privateKey)),
    },
  };
}

function signIn(passkey: StoredPasskeyCredential, response: ReturnType<typeof assertion>) {
  redisMock.getdel.mockResolvedValue(storedChallenge('authentication'));
  return verifyPasskeyAuthentication({ userId: 'u1', passkey, response });
}

function approve(device: StoredPasskeyCredential, response: ReturnType<typeof assertion>) {
  redisMock.getdel.mockResolvedValue(`${Date.now()}:${CHALLENGE}`);
  return verifyApprovalAssertion({ approvalId: 'a1', userId: 'u1', device, response });
}

beforeEach(() => {
  redisMock.getdel.mockReset();
  redisMock.setex.mockReset();
});

it('covers every algorithm we offer a browser', async () => {
  const options = await generatePasskeyRegistrationOptions({ user: { id: 'u1', email: 'u@example.com', name: 'U' }, epochs: EPOCHS });
  // -48 is ML-DSA-44, which the library adds where Node can check it.
  const offered = options.pubKeyCredParams.map((p) => p.alg).filter((alg) => alg !== -48);
  expect(offered.sort()).toEqual(Object.keys(KEYS).map(Number).sort());
});

describe.each(Object.entries(KEYS))('a key of algorithm %s', (_alg, newKey) => {
  it('registers, signs in and approves', async () => {
    const key = newKey();
    const stored = await register(key);
    expect(await signIn(stored, assertion(key, stored.credentialId, 1))).toMatchObject({
      verified: true, authenticationInfo: { newCounter: 1 },
    });
    expect(await approve(stored, assertion(key, stored.credentialId, 2))).toMatchObject({ verified: true, newSignCount: 2 });
  });

  it('does not accept the signature of another key', async () => {
    const stored = await register(newKey());
    const forged = assertion(newKey(), stored.credentialId, 1);
    expect(await signIn(stored, forged)).toMatchObject({ verified: false });
    expect(await approve(stored, forged)).toMatchObject({ verified: false });
  });
});

it('does not accept a counter that went back', async () => {
  const key = KEYS[-7]!();
  const stored = { ...(await register(key)), counter: 5 };
  await expect(signIn(stored, assertion(key, stored.credentialId, 5))).rejects.toThrow('Passkey verification failed');
  await expect(approve(stored, assertion(key, stored.credentialId, 5))).rejects.toThrow(/counter/);
});
