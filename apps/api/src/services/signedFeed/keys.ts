import { createPublicKey, verify as verifySignature, type KeyObject } from 'node:crypto';

/**
 * Ed25519 public-key lists and signature checks shared by every signed artifact the API trusts
 * (#14129 W5a, spec §10.3 and §10.4). Moved unchanged out of `releaseArtifactManifest.ts`.
 *
 * This module holds no key and reads no environment variable. Each caller passes its own list:
 * release manifests read `RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS`, the patch advisory feed reads
 * `PATCH_ADVISORY_FEED_PUBLIC_KEYS`, and neither list is ever accepted for the other.
 *
 * Accepted key formats, per entry: a PEM `PUBLIC KEY`, a base64 32-byte raw Ed25519 key, or a
 * base64 SPKI DER key.
 */

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** Length of an Ed25519 signature in bytes. */
export const ED25519_SIGNATURE_BYTES = 64;

/** Comma-separated values (one env var or several) to trimmed, non-empty entries. */
export function splitKeyList(values: ReadonlyArray<string | undefined>): string[] {
  return values
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
}

function publicKeyFromRawEd25519(rawKey: Buffer): KeyObject {
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
    format: 'der',
    type: 'spki',
  });
}

/** One key, or null when the value is not a key in an accepted format. */
export function parseEd25519PublicKey(value: string): KeyObject | null {
  try {
    if (value.includes('BEGIN PUBLIC KEY')) {
      return createPublicKey(value);
    }

    const decoded = Buffer.from(value, 'base64');
    if (decoded.length === 32) {
      return publicKeyFromRawEd25519(decoded);
    }

    return createPublicKey({ key: decoded, format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

/**
 * Every entry parsed. Throws `Error(invalidMessage)` when any entry is not a key, so one bad entry
 * never silently shrinks the trusted set.
 */
export function parseEd25519PublicKeyList(
  raw: readonly string[],
  invalidMessage = 'Ed25519 public key configuration is invalid',
): KeyObject[] {
  const parsed = raw.map(parseEd25519PublicKey);
  if (raw.length > 0 && parsed.some((key) => key === null)) {
    throw new Error(invalidMessage);
  }
  return parsed.filter((key): key is KeyObject => key !== null);
}

/** True when `signature` verifies `bytes` under at least one key. Never throws. */
export function verifyEd25519Signature(bytes: Buffer, signature: Buffer, keys: readonly KeyObject[]): boolean {
  return keys.some((publicKey) => {
    try {
      return verifySignature(null, bytes, publicKey, signature);
    } catch {
      return false;
    }
  });
}

/** A base64 signature (surrounding whitespace allowed) to its 64 bytes, or null. */
export function decodeEd25519Signature(signatureBase64: string): Buffer | null {
  const signature = Buffer.from(signatureBase64.trim(), 'base64');
  return signature.length === ED25519_SIGNATURE_BYTES ? signature : null;
}

/** True when the base64 signature verifies `bytes` (the exact bytes, no re-encoding) under a key. */
export function verifyEd25519(bytes: Buffer, signatureBase64: string, keys: readonly KeyObject[]): boolean {
  const signature = decodeEd25519Signature(signatureBase64);
  if (!signature) return false;
  return verifyEd25519Signature(bytes, signature, keys);
}
