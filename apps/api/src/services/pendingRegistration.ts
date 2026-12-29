import { createHash, randomBytes } from 'crypto';
import { getRedis } from './redis';
import { normalizeSignupIntent, type LaunchPurchaseSelection, type SignupIntent } from '@breeze/shared';
import { openServerSealedGrant, sealServerSealedGrant } from './serverSealedGrant';
import { decryptSecret, encryptSecret, isEncryptedSecret } from './secretCrypto';

/**
 * SR2-21 — email-first partner registration.
 *
 * `/auth/register-partner` must not reveal whether the submitted address already
 * has an account. It therefore does NO existence lookup and creates NO tenant in
 * the request: it parks the attacker-supplied signup data (email, company name,
 * name, and — critically — the ALREADY-HASHED password) in Redis under the
 * sha256 of a fresh high-entropy token, then enqueues an opaque worker job. The
 * account is created only after the verification link (which carries the RAW
 * token) is clicked, in `routes/auth/verifyEmail.ts`.
 *
 * The plaintext password is NEVER parked — the route hashes it (argon2) before
 * calling here. The key is the token HASH, which is all verification needs; the
 * worker also needs the token itself to write the verification link, so the
 * record carries it, and never the queue payload (BullMQ retains
 * completed/failed job data — see authEmailQueue.ts).
 *
 * The whole record (address, name, company, password hash, sign-up IP and user
 * agent, and the token) is encrypted with the app key (`encryptSecret`), so a
 * reader of the store learns nothing from it. The encrypted record names the
 * purpose and storage key it was written for, and is refused when opened under
 * any other, whatever ciphertext format the key configuration gives. The
 * ciphertext is then sealed by the API (`serverSealedGrant`, bound to the
 * token's own key and lifetime), so verification only ever acts on a record the
 * API wrote for that token. Anything else reads as no record at all.
 */

const PENDING_REG_PREFIX = 'pending-reg:';
const PENDING_REG_TTL_SECONDS = 3600; // 1 hour — matches the reset-token envelope.

export interface PendingRegistration {
  email: string;
  companyName: string;
  name: string;
  passwordHash: string;
  acceptTerms: boolean;
  termsVersion: string;
  hostedExpectation: boolean;
  signupIntent?: SignupIntent;
  /** Legacy: read-only, present on records parked by an older deploy. Never written. */
  purchaseSelection?: LaunchPurchaseSelection;
  createdAt: number;
  // Step-1 abuse attribution (#2343): captured from the LIVE step-1 request and
  // threaded into createPartner at step 2 — never the verification click's
  // IP/UA (routinely a mail scanner in another country, which would poison the
  // signup-abuse corpus).
  signupIp?: string;
  signupUserAgent?: string;
}

/** Peek/consume return the stored value, which additionally carries the raw token. */
export type StoredPendingRegistration = PendingRegistration & { rawToken: string };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function pendingKey(tokenHash: string): string {
  return `${PENDING_REG_PREFIX}${tokenHash}`;
}

const PENDING_REG_EMAIL_INDEX_PREFIX = 'pending-reg-email:';

// Hashed (not the raw address) so a normalized email never appears in a Redis
// key name — mirrors the token-hash-as-key pattern above.
function pendingEmailIndexKey(normalizedEmail: string): string {
  return `${PENDING_REG_EMAIL_INDEX_PREFIX}${sha256Hex(normalizedEmail)}`;
}

const PENDING_REG_PURPOSE = 'pending-registration' as const;

/**
 * Associated data for the encrypted record. The helper binds it only when a key
 * identifier is configured; without one it writes a format that ignores it. The
 * purpose and storage key are therefore also inside what is encrypted and
 * compared after opening (`openRecordBody`), which holds in every configuration.
 */
function recordEncryptionContext(purpose: string, storageKey: string): string {
  return `server-sealed-grant:${purpose}\0${storageKey}`;
}

/** Encrypt a record together with the purpose and storage key it is written for. */
function encryptRecordBody(purpose: string, storageKey: string, record: Record<string, unknown>): string {
  const plaintext = JSON.stringify({ p: purpose, k: storageKey, r: record });
  const ciphertext = encryptSecret(plaintext, { aad: recordEncryptionContext(purpose, storageKey) });
  if (!ciphertext || !isEncryptedSecret(ciphertext)) {
    throw new Error('[pending-registration] could not encrypt the pending record');
  }
  return ciphertext;
}

/** The record, or null unless it decrypts and names exactly this purpose and storage key. */
function openRecordBody(purpose: string, storageKey: string, ciphertext: string): Record<string, unknown> | null {
  let plaintext: string | null;
  try {
    plaintext = decryptSecret(ciphertext, { aad: recordEncryptionContext(purpose, storageKey), strict: true });
  } catch {
    return null;
  }
  if (!plaintext) return null;
  let body: unknown;
  try {
    body = JSON.parse(plaintext);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { p, k, r } = body as { p?: unknown; k?: unknown; r?: unknown };
  if (p !== purpose || k !== storageKey) return null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  return r as Record<string, unknown>;
}

function sealPendingRecord(tokenHash: string, record: StoredPendingRegistration, ttlSeconds: number): string {
  const storageKey = pendingKey(tokenHash);
  const body = encryptRecordBody(PENDING_REG_PURPOSE, storageKey, record as unknown as Record<string, unknown>);
  return sealServerSealedGrant(PENDING_REG_PURPOSE, storageKey, { body }, { ttlSeconds });
}

function isStoredRecord(record: Record<string, unknown>): boolean {
  return typeof record.email === 'string'
    && record.email.length > 0
    && typeof record.passwordHash === 'string'
    && record.passwordHash.length > 0
    && typeof record.rawToken === 'string'
    && record.rawToken.length > 0
    && typeof record.createdAt === 'number';
}

/**
 * Open a stored value; null for anything the API did not seal and encrypt for
 * this token, including a record in an earlier stored format.
 */
function openPendingRecord(tokenHash: string, raw: string): StoredPendingRegistration | null {
  const storageKey = pendingKey(tokenHash);
  const opened = openServerSealedGrant(PENDING_REG_PURPOSE, storageKey, raw);
  if (!opened.ok) {
    console.warn(`[pending-registration] ignoring a stored record that did not open (${opened.reason})`);
    return null;
  }
  const { body } = opened.claims;
  if (Object.keys(opened.claims).length !== 1 || typeof body !== 'string' || !isEncryptedSecret(body)) {
    console.warn('[pending-registration] ignoring a stored record with an unexpected shape');
    return null;
  }
  const record = openRecordBody(PENDING_REG_PURPOSE, storageKey, body);
  if (!record) {
    console.warn('[pending-registration] ignoring a stored record that did not decrypt for this key');
    return null;
  }
  if (!isStoredRecord(record) || sha256Hex(record.rawToken as string) !== tokenHash) {
    console.warn('[pending-registration] ignoring a stored record with an unexpected shape');
    return null;
  }
  return record as unknown as StoredPendingRegistration;
}

type RedisWithGetDel = NonNullable<ReturnType<typeof getRedis>> & {
  getdel?: (key: string) => Promise<string | null>;
  eval?: (script: string, keyCount: number, ...keys: string[]) => Promise<unknown>;
};

/**
 * Supersede any prior pending registration for the same email and park the
 * new one. A non-atomic GET → DEL → SETEX → SETEX sequence lets two concurrent
 * calls for the same email each read "no previous token", leaving two
 * confirmable records — exactly what supersession exists to prevent.
 *
 * The caller reads the index first, then this script checks the index still
 * holds that value before it deletes the old token and writes the new one
 * (compare-and-set). Every key the script touches comes from KEYS, as Redis
 * requires; the old token's key is passed in rather than built inside the
 * script. (The keys still hash to different Cluster slots.)
 *
 * KEYS[1] = email index key, KEYS[2] = new token's pending key,
 * KEYS[3] = the old token's pending key (absent when the index was empty).
 * ARGV[1] = TTL seconds, ARGV[2] = new sealed record, ARGV[3] = new token hash,
 * ARGV[4] = the index value the caller read ('' when absent).
 * Returns 1 when stored, 0 when the index moved and the caller must retry.
 */
export const SUPERSEDE_AND_STORE_SCRIPT = `
local current = redis.call('GET', KEYS[1]) or ''
if current ~= ARGV[4] then return 0 end
if KEYS[3] then redis.call('DEL', KEYS[3]) end
redis.call('SETEX', KEYS[2], ARGV[1], ARGV[2])
redis.call('SETEX', KEYS[1], ARGV[1], ARGV[3])
return 1
`;

// Each conflicting round lets at least one caller through, so up to this many
// concurrent step-1 calls for one email all finish. A caller beyond that fails
// closed (the route answers 503) rather than leaving two records.
const SUPERSEDE_MAX_ATTEMPTS = 5;

/**
 * Atomic GET+DEL — copies the same capability dance `routes/auth/password.ts`
 * uses for the reset-token envelope so exactly one concurrent caller wins.
 */
async function getDelAtomic(redis: RedisWithGetDel, key: string): Promise<string | null> {
  if (typeof redis.getdel === 'function') {
    return redis.getdel(key);
  }
  if (typeof redis.eval === 'function') {
    const raw = await redis.eval(
      `
      local value = redis.call('GET', KEYS[1])
      if value then
        redis.call('DEL', KEYS[1])
      end
      return value
    `,
      1,
      key,
    );
    return typeof raw === 'string' ? raw : null;
  }
  throw new Error('Redis client does not support atomic pending-registration consumption');
}

/**
 * Park a pending registration. Returns the raw token (goes into the verification
 * email only) and its hash (goes into the queue job + is the Redis key stem).
 *
 * Fails CLOSED: no Redis ⇒ throw. The route maps that to the generic 503 and
 * creates nothing — there is no in-memory fallback that could silently drop a
 * signup or, worse, hold a plaintext-adjacent secret outside its TTL envelope.
 */
export async function createPendingRegistration(
  record: Omit<PendingRegistration, 'createdAt' | 'purchaseSelection'>,
): Promise<{ rawToken: string; tokenHash: string }> {
  const redis = getRedis();
  if (!redis) {
    throw new Error('[pending-registration] Redis unavailable; cannot park pending registration');
  }

  // >=256 bits of entropy (32 random bytes) per the design.
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawToken);
  const normalizedEmail = record.email.toLowerCase().trim();

  // Parse before building the record, and drop any legacy purchaseSelection key a
  // caller smuggles in: an older deploy reading this record must not see a launch tuple.
  const { purchaseSelection: _legacy, ...rest } = record as typeof record & { purchaseSelection?: unknown };
  const stored: StoredPendingRegistration = {
    ...rest,
    email: normalizedEmail,
    signupIntent: normalizeSignupIntent(record.signupIntent),
    createdAt: Date.now(),
    rawToken,
  };

  // Supersede any older pending registration for this SAME normalized email.
  // Each new step-1 call invalidates every prior one: only the LATEST requester's password
  // hash can ever be confirmed by a click — an earlier record can no longer
  // be confirmed by a different, later clicker. The script compares and sets the
  // email index (see SUPERSEDE_AND_STORE_SCRIPT), so two concurrent calls for
  // the same email can never both observe "no previous token" and leave two
  // live records; the loser retries against the winner's token.
  const emailIndexKey = pendingEmailIndexKey(normalizedEmail);
  const redisWithEval = redis as RedisWithGetDel;
  if (typeof redisWithEval.eval !== 'function') {
    throw new Error(
      '[pending-registration] Redis client does not support atomic pending-registration supersession',
    );
  }
  const sealed = sealPendingRecord(tokenHash, stored, PENDING_REG_TTL_SECONDS);
  for (let attempt = 0; attempt < SUPERSEDE_MAX_ATTEMPTS; attempt++) {
    const prevHash = (await redis.get(emailIndexKey)) ?? '';
    const keys = prevHash
      ? [emailIndexKey, pendingKey(tokenHash), pendingKey(prevHash)]
      : [emailIndexKey, pendingKey(tokenHash)];
    const result = await redisWithEval.eval(
      SUPERSEDE_AND_STORE_SCRIPT,
      keys.length,
      ...keys,
      String(PENDING_REG_TTL_SECONDS),
      sealed,
      tokenHash,
      prevHash,
    );
    if (Number(result) === 1) return { rawToken, tokenHash };
  }
  throw new Error('[pending-registration] could not supersede the pending registration; the email index kept changing');
}

/**
 * Atomically consume (GET+DEL) the pending record. Exactly one winner under
 * concurrency; a second click on the same token gets null. Called by the
 * verification handler (the click consumes it).
 */
export async function consumePendingRegistration(
  tokenHash: string,
): Promise<PendingRegistration | null> {
  const redis = getRedis();
  if (!redis) return null;

  const raw = await getDelAtomic(redis as RedisWithGetDel, pendingKey(tokenHash));
  if (!raw) return null;
  const parsed = openPendingRecord(tokenHash, raw);
  if (!parsed) return null;
  // Hygiene only — the token record is already gone (GET+DEL above), so a
  // stale email-index entry can only ever point at a dead key. Best-effort;
  // never fails the confirmation.
  await redis.del(pendingEmailIndexKey(parsed.email.toLowerCase().trim())).catch(() => undefined);
  return parsed;
}

/**
 * Non-consuming GET. Used by the auth-email WORKER, which must read the record
 * to decide which email to send but MUST NOT consume it — only the user's click
 * consumes it.
 */
export async function peekPendingRegistration(
  tokenHash: string,
): Promise<StoredPendingRegistration | null> {
  const redis = getRedis();
  if (!redis) return null;

  const raw = await redis.get(pendingKey(tokenHash));
  if (!raw) return null;
  return openPendingRecord(tokenHash, raw);
}

export const __testOnly = { encryptRecordBody };
