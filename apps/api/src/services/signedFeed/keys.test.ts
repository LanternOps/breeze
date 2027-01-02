import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decodeEd25519Signature,
  parseEd25519PublicKey,
  parseEd25519PublicKeyList,
  splitKeyList,
  verifyEd25519,
  verifyEd25519Signature,
} from './keys';

function testKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privateKey,
    pem: publicKey.export({ format: 'pem', type: 'spki' }) as string,
    spkiBase64: spkiDer.toString('base64'),
    rawBase64: spkiDer.subarray(spkiDer.length - 32).toString('base64'),
  };
}

describe('signedFeed/keys', () => {
  it('parses a raw 32-byte base64 key, a base64 SPKI DER key and a PEM key to the same key', () => {
    const k = testKeyPair();
    const fromRaw = parseEd25519PublicKey(k.rawBase64);
    const fromDer = parseEd25519PublicKey(k.spkiBase64);
    const fromPem = parseEd25519PublicKey(k.pem);
    expect(fromRaw).not.toBeNull();
    expect(fromRaw!.equals(fromDer!)).toBe(true);
    expect(fromRaw!.equals(fromPem!)).toBe(true);
  });

  it('returns null for a value that is not a key', () => {
    expect(parseEd25519PublicKey('not-a-key')).toBeNull();
  });

  it('parses a list and throws with the caller message when any entry is invalid', () => {
    const a = testKeyPair();
    const b = testKeyPair();
    expect(parseEd25519PublicKeyList([a.rawBase64, b.pem])).toHaveLength(2);
    expect(parseEd25519PublicKeyList([])).toEqual([]);
    expect(() => parseEd25519PublicKeyList([a.rawBase64, 'garbage'], 'feed keys are invalid'))
      .toThrow('feed keys are invalid');
  });

  it('splits comma-separated values and drops blanks', () => {
    expect(splitKeyList([' a , b,', undefined, '', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('verifies a signature against any key in the list (rotation) and refuses other keys', () => {
    const signer = testKeyPair();
    const other = testKeyPair();
    const bytes = Buffer.from('{"hello":"world"}');
    const signature = sign(null, bytes, signer.privateKey);
    const keys = parseEd25519PublicKeyList([other.rawBase64, signer.rawBase64]);
    expect(verifyEd25519Signature(bytes, signature, keys)).toBe(true);
    expect(verifyEd25519(bytes, `${signature.toString('base64')}\n`, keys)).toBe(true);
    expect(verifyEd25519(bytes, signature.toString('base64'), parseEd25519PublicKeyList([other.rawBase64]))).toBe(false);
    expect(verifyEd25519(Buffer.from('{"hello":"world!"}'), signature.toString('base64'), keys)).toBe(false);
    expect(verifyEd25519(bytes, signature.toString('base64'), [])).toBe(false);
  });

  it('refuses a signature that is not 64 bytes of base64', () => {
    expect(decodeEd25519Signature('AAAA')).toBeNull();
    expect(decodeEd25519Signature(Buffer.alloc(64).toString('base64'))).toHaveLength(64);
    expect(verifyEd25519(Buffer.from('x'), 'AAAA', parseEd25519PublicKeyList([testKeyPair().rawBase64]))).toBe(false);
  });
});
