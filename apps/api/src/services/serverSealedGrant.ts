/**
 * Server-sealed grants: bearer authorization records kept in a shared store
 * (Redis, or the in-memory fallback) that only the API may create.
 *
 * A stored value is `sg1.<base64url(JSON)>.<base64url(HMAC-SHA256)>`. The JSON
 * carries the purpose, the exact storage key the value was written under
 * (which already embeds the sha256 of the bearer token), the issue and expiry
 * times, and the caller's claims. The MAC key is derived per purpose from the
 * app encryption keyring (`getSecretDerivedKeyMaterials`), which the store
 * never holds, so a value written to the store by anything other than the API
 * fails to open — as does an authentic value copied under another token's key
 * or reused for another purpose. Verification tries every retained key, so an
 * encryption-key rotation does not strand grants issued just before it.
 *
 * Consumers treat any refusal exactly like an unknown token.
 *
 * A purpose in `NO_EXPIRY_PURPOSES` may seal a value without an expiry. Such a
 * value opens until the key it was sealed under leaves the keyring.
 *
 * A value that a release before sealing also stored is written under its own key
 * (`sealedGrantKey`): the token
 * key a release before sealing used, with a `sealed:` segment before the token
 * hash. That release never reads it, so during a rolling deploy or after a
 * rollback it finds no such token instead of failing on, or consuming, a value
 * it cannot read. Readers look at the earlier key first (`takeStoredGrant`).
 * `oauth-provider-model` and `sso-device-move-attempt` were sealed from their
 * first release and keep their one key.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSecretDerivedKeyMaterials } from './secretCrypto';

export type ServerSealedGrantPurpose =
  | 'password-reset'
  | 'portal-password-reset'
  | 'staff-invite'
  | 'portal-invite'
  | 'portal-self-register'
  | 'pending-registration'
  | 'orphaned-result-expectation'
  | 'oauth-provider-model'
  | 'sso-device-move-attempt';

export type ServerSealedGrantRefusal = 'unsealed' | 'malformed' | 'signature' | 'expired';

export type ServerSealedGrantOpenResult =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; reason: ServerSealedGrantRefusal };

const PREFIX = 'sg1';
const KEY_DOMAIN = 'server-sealed-grant:v1:';
const MAC_DOMAIN = 'server-sealed-grant:v1\0';
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAC_BYTES = 32;
/** Generous bound on what a stored grant may be; anything longer is refused unread. */
const MAX_SEALED_LENGTH = 8192;
/**
 * Purposes whose claims carry caller-supplied text of their own (a pending
 * sign-up keeps the request's user agent, name and company name) get a larger
 * bound. Sealing refuses to write a value the matching open would refuse.
 */
const MAX_SEALED_LENGTH_BY_PURPOSE: Partial<Record<ServerSealedGrantPurpose, number>> = {
  'pending-registration': 65536,
  // A pushed authorization request keeps the client's whole parameter set.
  'oauth-provider-model': 262144,
};
/** The OAuth provider gives registration access tokens no lifetime. */
const NO_EXPIRY_PURPOSES: ReadonlySet<ServerSealedGrantPurpose> = new Set(['oauth-provider-model']);

function maxSealedLength(purpose: ServerSealedGrantPurpose): number {
  return MAX_SEALED_LENGTH_BY_PURPOSE[purpose] ?? MAX_SEALED_LENGTH;
}

interface SealedBody {
  p: ServerSealedGrantPurpose;
  k: string;
  iat: number;
  /** Null: no expiry (`NO_EXPIRY_PURPOSES` only). */
  exp: number | null;
  c: Record<string, unknown>;
}

function mac(key: Buffer, purpose: ServerSealedGrantPurpose, storageKey: string, body: string): Buffer {
  // Purpose and storage key are bound in the MAC input as well as the body,
  // so a body that names one key cannot verify when read under another.
  return createHmac('sha256', key)
    .update(`${MAC_DOMAIN}${purpose}\0${storageKey}\0${body}`)
    .digest();
}

function keyMaterials(purpose: ServerSealedGrantPurpose) {
  return getSecretDerivedKeyMaterials(`${KEY_DOMAIN}${purpose}`);
}

export function sealServerSealedGrant(
  purpose: ServerSealedGrantPurpose,
  storageKey: string,
  claims: Record<string, unknown>,
  opts: { ttlSeconds: number | null; nowMs?: number },
): string {
  if (!storageKey) throw new Error('A sealed grant needs the storage key it is written under');
  const { ttlSeconds } = opts;
  if (ttlSeconds === null ? !NO_EXPIRY_PURPOSES.has(purpose) : !Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error('A sealed grant needs a positive whole-second lifetime');
  }
  const iat = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const body: SealedBody = { p: purpose, k: storageKey, iat, exp: ttlSeconds === null ? null : iat + ttlSeconds, c: claims };
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
  const signature = mac(keyMaterials(purpose).active.key, purpose, storageKey, encoded);
  const sealed = `${PREFIX}.${encoded}.${signature.toString('base64url')}`;
  if (sealed.length > maxSealedLength(purpose)) {
    throw new Error('A sealed grant is larger than its purpose allows');
  }
  return sealed;
}

export function openServerSealedGrant(
  purpose: ServerSealedGrantPurpose,
  storageKey: string,
  raw: string,
  nowMs: number = Date.now(),
): ServerSealedGrantOpenResult {
  if (typeof raw !== 'string' || !raw.startsWith(`${PREFIX}.`)) return { ok: false, reason: 'unsealed' };
  if (raw.length > maxSealedLength(purpose)) return { ok: false, reason: 'malformed' };
  const parts = raw.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [, encoded, sig] = parts as [string, string, string];
  if (!encoded || !sig || !BASE64URL.test(encoded) || !BASE64URL.test(sig)) return { ok: false, reason: 'malformed' };
  const supplied = Buffer.from(sig, 'base64url');
  if (supplied.length !== MAC_BYTES || supplied.toString('base64url') !== sig) return { ok: false, reason: 'malformed' };

  const verified = keyMaterials(purpose).retained.some(({ key }) => {
    const expected = mac(key, purpose, storageKey, encoded);
    return timingSafeEqual(supplied, expected);
  });
  if (!verified) return { ok: false, reason: 'signature' };

  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'malformed' };
  const b = body as Partial<SealedBody>;
  if (
    b.p !== purpose
    || b.k !== storageKey
    || !Number.isSafeInteger(b.iat)
    || (b.exp === null
      ? !NO_EXPIRY_PURPOSES.has(purpose)
      : !Number.isSafeInteger(b.exp) || (b.exp as number) <= (b.iat as number))
    || !b.c || typeof b.c !== 'object' || Array.isArray(b.c)
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (b.exp !== null && Math.floor(nowMs / 1000) >= (b.exp as number)) return { ok: false, reason: 'expired' };
  return { ok: true, claims: b.c };
}

/**
 * The key a sealed value for `legacyKey` is written under: `invite:<sha256>`
 * becomes `invite:sealed:<sha256>`, `portal:invite:<sha256>` becomes
 * `portal:invite:sealed:<sha256>`.
 */
export function sealedGrantKey(legacyKey: string): string {
  const at = legacyKey.lastIndexOf(':');
  if (at < 0) throw new Error('A grant key names its token after a colon');
  return `${legacyKey.slice(0, at + 1)}sealed:${legacyKey.slice(at + 1)}`;
}

export interface StoredGrantValue {
  raw: string;
  /** The key the value was found under (the key it must be opened with). */
  key: string;
}

/**
 * Find a token's stored value under the key a release before sealing used,
 * then under its sealed key. `take` is a plain GET to read, or an atomic
 * GET+DEL to consume. Looking in that order never misses a value the one-time
 * invite sealing step is moving, because the move from the first key to the
 * second is one atomic step.
 */
export async function takeStoredGrant(
  take: (key: string) => Promise<string | null>,
  legacyKey: string,
): Promise<StoredGrantValue | null> {
  const legacy = await take(legacyKey);
  if (legacy) return { raw: legacy, key: legacyKey };
  const key = sealedGrantKey(legacyKey);
  const raw = await take(key);
  return raw ? { raw, key } : null;
}
