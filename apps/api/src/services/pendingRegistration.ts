import { createHash } from 'crypto';
import { getRedis } from './redis';
import { normalizeSignupIntent, type LaunchPurchaseSelection, type SignupIntent } from '@breeze/shared';
import { dropRedisLinks, replacedInRedis } from './mailLinks/redisLinks';
import { adoptMailLink, peekMailLink, replacedSince, requestMailLink, takeMailLink, type MailLinkRead } from './mailLinks/store';
import { openServerSealedGrant } from './serverSealedGrant';
import { decryptSecret, isEncryptedSecret } from './secretCrypto';

/**
 * SR2-21 — email-first partner registration.
 *
 * `/auth/register-partner` must not reveal whether the submitted address already
 * has an account. It therefore does NO existence lookup and creates NO tenant in
 * the request: it stores the submitted sign-up (email, company name, name, and —
 * critically — the ALREADY-HASHED password) as a request in `mail_links`
 * (services/mailLinks), then enqueues the request's id. The account is created
 * only after the verification link is clicked, in `routes/auth/verifyEmail.ts`.
 *
 * What is kept, and for how long: address, name, company, password hash, accepted
 * terms version, sign-up intent, IP address, browser and time zone of the sign-up,
 * for one hour from the sign-up. It is encrypted with the application key and
 * bound to its row, and erased when the link is used, when a newer sign-up for the
 * address replaces it, or when the hour is over. The plaintext password is NEVER
 * stored.
 *
 * The link's token does not exist until the worker sends the mail; the row then
 * gets its SHA-256.
 *
 * SIGN-UPS OF THE PREVIOUS VERSION are in Redis (`pending-reg:<sha256(token)>`)
 * and can still be confirmed: a token that is not in `mail_links` is looked up
 * there. See services/mailLinks/redisLinks.ts for when that part can go.
 */

const PENDING_REG_PREFIX = 'pending-reg:';
/** Lifetime the previous version gave a sign-up and its index. */
const PENDING_REG_TTL_SECONDS = 60 * 60;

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
  /** IANA zone of the browser at sign-up, already checked. Goes to the company and its first site. */
  timezone?: string;
}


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

/** Associated data the previous version encrypted a record with. */
function recordEncryptionContext(purpose: string, storageKey: string): string {
  return `server-sealed-grant:${purpose}\0${storageKey}`;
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

function isSignup(record: Record<string, unknown>): boolean {
  return typeof record.email === 'string'
    && record.email.length > 0
    && typeof record.passwordHash === 'string'
    && record.passwordHash.length > 0
    && typeof record.createdAt === 'number';
}

/**
 * Open a stored value; null for anything the API did not seal and encrypt for
 * this token, including a record in an earlier stored format.
 */
function openPendingRecord(tokenHash: string, raw: string): PendingRegistration | null {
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
  // This format has one field more. It is compared with the key and not passed on.
  const { rawToken, ...signup } = record;
  if (!isSignup(signup) || typeof rawToken !== 'string' || sha256Hex(rawToken) !== tokenHash) {
    console.warn('[pending-registration] ignoring a stored record with an unexpected shape');
    return null;
  }
  return signup as unknown as PendingRegistration;
}

type RedisWithGetDel = NonNullable<ReturnType<typeof getRedis>> & {
  getdel?: (key: string) => Promise<string | null>;
  eval?: (script: string, keyCount: number, ...keys: string[]) => Promise<unknown>;
};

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

/** The sign-up held by a stored request, or null when it is not one. */
export function signupOf(fields: Record<string, unknown>): PendingRegistration | null {
  return isSignup(fields) ? (fields as unknown as PendingRegistration) : null;
}

/**
 * Store a sign-up and return the id of the request, which goes into the queue
 * job. A newer sign-up ends the earlier ones for the same address: only the
 * LATEST requester's password hash can ever be confirmed by a click.
 *
 * Fails CLOSED: when it cannot be stored it throws, the route answers 503 and
 * nothing is created.
 */
export async function createPendingRegistration(
  record: Omit<PendingRegistration, 'createdAt' | 'purchaseSelection'>,
): Promise<string> {
  const signup = toStore(record, Date.now());
  const id = await requestMailLink({ purpose: 'signup', address: signup.email, mail: { ...signup } });
  await dropRedisLinks(async (redis) => {
    const indexKey = pendingEmailIndexKey(signup.email);
    const tokenHash = await redis.get(indexKey);
    return tokenHash ? [indexKey, pendingKey(tokenHash)] : [];
  });
  return id;
}

/** Deletes the index only while it still names the sign-up that was moved. */
const DELETE_IF_NAMED_LUA = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

/**
 * Move a sign-up of the previous version, read with `peekPendingRegistration`, into
 * `mail_links`; its hour started when it was made. Null when a newer one for the
 * address was stored meanwhile. Only the moved sign-up is removed from Redis.
 */
export async function adoptPendingRegistration(record: PendingRegistration, tokenHash: string): Promise<string | null> {
  const signup = toStore(record, record.createdAt);
  const id = await adoptMailLink({ purpose: 'signup', address: signup.email, mail: { ...signup }, requestedAt: new Date(record.createdAt) });
  await dropRedisLinks(async (redis) => {
    await redis.eval(DELETE_IF_NAMED_LUA, 1, pendingEmailIndexKey(signup.email), tokenHash);
    return [pendingKey(tokenHash)];
  });
  return id;
}

function toStore(record: Omit<PendingRegistration, 'createdAt' | 'purchaseSelection'>, createdAt: number): PendingRegistration {
  const email = record.email.toLowerCase().trim();
  // Drop any legacy purchaseSelection key a caller smuggles in.
  const { purchaseSelection: _legacy, ...rest } = record as typeof record & { purchaseSelection?: unknown };
  return { ...rest, email, signupIntent: normalizeSignupIntent(record.signupIntent), createdAt };
}

/** The stored sign-up of a link; undefined when `mail_links` has none for this token. */
function fromLink(link: MailLinkRead): PendingRegistration | null | undefined {
  if (link.status === 'missing') return undefined;
  const signup = link.status === 'ok' ? signupOf(link.mail) : null;
  if (!signup) console.warn('[pending-registration] ignoring a stored sign-up that did not open');
  return signup;
}

/** A sign-up from Redis, unless a newer one for the address was stored in `mail_links`. */
async function newestSignup(record: PendingRegistration | null): Promise<PendingRegistration | null> {
  if (!record || await replacedSince({ purpose: 'signup', address: record.email }, new Date(record.createdAt))) return null;
  return record;
}

/**
 * Use up the sign-up behind a link. Exactly one winner under concurrency; a
 * second click on the same token gets null. Called by the verification handler
 * once the account is committed.
 */
export async function consumePendingRegistration(tokenHash: string): Promise<PendingRegistration | null> {
  const stored = fromLink(await takeMailLink('signup', tokenHash));
  if (stored !== undefined) return stored;

  const redis = getRedis();
  if (!redis) return null;
  const raw = await getDelAtomic(redis as RedisWithGetDel, pendingKey(tokenHash));
  const parsed = raw ? await newestSignup(openPendingRecord(tokenHash, raw)) : null;
  if (!parsed) return null;
  // Hygiene only: a stale email-index entry can only point at a dead key.
  await redis.del(pendingEmailIndexKey(parsed.email.toLowerCase().trim())).catch(() => undefined);
  return parsed;
}

/**
 * Whether the previous version stored a newer sign-up for the address. The index
 * may also still name the very sign-up that was moved into `mail_links`, when the
 * process died before it was removed from Redis. That one has the same moment and
 * the same password hash, which every sign-up salts anew.
 */
async function replacedByPreviousVersion(redis: NonNullable<ReturnType<typeof getRedis>>, stored: PendingRegistration, since: Date): Promise<boolean> {
  const indexKey = pendingEmailIndexKey(stored.email);
  if (!await replacedInRedis(redis, indexKey, PENDING_REG_TTL_SECONDS, since)) return false;
  const named = await redis.get(indexKey);
  const raw = named ? await redis.get(pendingKey(named)) : null;
  const parked = raw ? openPendingRecord(named!, raw) : null;
  return parked?.createdAt !== stored.createdAt || parked.passwordHash !== stored.passwordHash;
}

/** Read the sign-up behind a link without using it up. */
export async function peekPendingRegistration(tokenHash: string): Promise<PendingRegistration | null> {
  const link = await peekMailLink('signup', tokenHash);
  const stored = fromLink(link);
  const redis = getRedis();
  if (stored && redis && link.status === 'ok'
    && await replacedByPreviousVersion(redis, stored, link.createdAt)) return null;
  if (stored !== undefined) return stored;

  if (!redis) return null;
  const raw = await redis.get(pendingKey(tokenHash));
  return raw ? newestSignup(openPendingRecord(tokenHash, raw)) : null;
}
