import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { getSecretDerivedKeyMaterials } from './secretCrypto';

/**
 * Sample log lines of an ad-hoc pattern detection are kept out of the job
 * result BullMQ retains in Redis. The worker stores them sealed (AES-256-GCM
 * under a server key derived from the secret encryption key, bound to the
 * requester's authority fingerprint as associated data); the result read path
 * opens them for the requester after its own authorization checks. The
 * summary (counts, affected devices, window) stays readable.
 *
 * Sealed form: `v1.<keyId or "-">.<iv>.<tag>.<ciphertext>`, base64url parts.
 */
const SAMPLE_KEY_DOMAIN = 'log-correlation-samples:v1';
const SEAL_PREFIX = 'v1';
const NO_KEY_ID = '-';

type WithSamples = { sampleLogs?: unknown };

function aad(fingerprint: string): Buffer {
  return Buffer.from(`${SAMPLE_KEY_DOMAIN}\0${fingerprint}`, 'utf8');
}

function seal(plaintext: string, fingerprint: string): string {
  const { keyId, key } = getSecretDerivedKeyMaterials(SAMPLE_KEY_DOMAIN).active;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(fingerprint));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    SEAL_PREFIX,
    keyId ?? NO_KEY_ID,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

function open(sealed: string, fingerprint: string): string | null {
  // A key id may itself contain dots; the last three parts are base64url
  // (never a dot), so the key id is everything between the prefix and them.
  const parts = sealed.split('.');
  if (parts.length < 5 || parts[0] !== SEAL_PREFIX) return null;
  const [ivText, tagText, ciphertextText] = parts.slice(-3) as [string, string, string];
  const keyIdText = parts.slice(1, -3).join('.');
  const keyId = keyIdText === NO_KEY_ID ? null : keyIdText;
  // `retained` already includes the active key.
  const material = getSecretDerivedKeyMaterials(SAMPLE_KEY_DOMAIN).retained
    .find((candidate) => candidate.keyId === keyId);
  if (!material) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', material.key, Buffer.from(ivText, 'base64url'));
    decipher.setAAD(aad(fingerprint));
    decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextText, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * The form of a pattern detection result to retain: `sampleLogs` replaced by
 * `sealedSampleLogs`. `null` (nothing detected) passes through.
 */
export function sealPatternDetectionSamples<T extends WithSamples>(
  detection: T | null,
  fingerprint: string,
): (Omit<T, 'sampleLogs'> & { sealedSampleLogs: string }) | null {
  if (!detection) return null;
  const { sampleLogs, ...rest } = detection;
  return { ...rest, sealedSampleLogs: seal(JSON.stringify(sampleLogs ?? []), fingerprint) };
}

/**
 * The retained form opened back to the detection result. A value that cannot
 * be opened for this fingerprint (another requester's, edited, or sealed under
 * a key no longer held) yields no sample lines rather than an error, so the
 * summary is still returned. A result stored before sealing passes through.
 */
export function openPatternDetectionSamples(retained: unknown, fingerprint: string): unknown {
  if (!retained || typeof retained !== 'object' || Array.isArray(retained)) return retained;
  const { sealedSampleLogs, ...rest } = retained as Record<string, unknown>;
  if (sealedSampleLogs === undefined) return retained;
  const opened = typeof sealedSampleLogs === 'string' ? open(sealedSampleLogs, fingerprint) : null;
  let sampleLogs: unknown = [];
  if (opened !== null) {
    try {
      const parsed: unknown = JSON.parse(opened);
      if (Array.isArray(parsed)) sampleLogs = parsed;
    } catch {
      sampleLogs = [];
    }
  }
  return { ...rest, sampleLogs };
}
