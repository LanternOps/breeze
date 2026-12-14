/**
 * Password-reset grants: the single place that writes and reads
 * `reset:sealed:<sha256(token)>`, and reads `reset:<sha256(token)>`, the key
 * a release before sealing used (an unsealed value there is refused).
 *
 * The grant binds the token to the account, the reset generation
 * (`password_reset_epoch`) and the exact normalized address it was issued for
 * and is sealed by the API (`serverSealedGrant`) so the reset route
 * only honours a grant the API itself created for that token. Writers: the
 * forgot-password worker and the account-locked notice. Reader:
 * POST /auth/reset-password.
 *
 * Sealed grants live under their own key (`serverSealedGrant.sealedGrantKey`),
 * which a release before sealing never reads: a reset link issued by this
 * release and opened on that release (a rolling deploy, a worker and API on
 * different versions, a rollback) is answered "invalid or expired" without
 * being consumed, and still works once this release serves it.
 */
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { openServerSealedGrant, sealedGrantKey, sealServerSealedGrant, takeStoredGrant, type ServerSealedGrantRefusal } from './serverSealedGrant';

export const PASSWORD_RESET_GRANT_TTL_SECONDS = 3600;

export interface PasswordResetGrant {
  userId: string;
  passwordResetEpoch: number;
  /** Normalized (trimmed, lower-cased) address the link was issued for. */
  email: string;
}

type GrantWriter = { setex: (key: string, seconds: number, value: string) => Promise<unknown> };
type GrantReader = {
  getdel?: (key: string) => Promise<string | null>;
  eval?: (script: string, keyCount: number, ...keys: string[]) => Promise<unknown>;
};

export type ConsumedPasswordResetGrant =
  | { status: 'missing' }
  | { status: 'refused'; reason: ServerSealedGrantRefusal | 'claims' }
  | { status: 'ok'; grant: PasswordResetGrant };

export function hashPasswordResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The key a release before sealing stored (and still reads) a reset grant under. */
export function passwordResetGrantKey(tokenHash: string): string {
  return `reset:${tokenHash}`;
}

/** The key a sealed reset grant is stored under (`reset:sealed:<sha256>`). */
export function sealedPasswordResetGrantKey(tokenHash: string): string {
  return sealedGrantKey(passwordResetGrantKey(tokenHash));
}

/** Mint a reset token, store its sealed grant, and return the raw token (the only copy). */
export async function issuePasswordResetGrant(redis: GrantWriter, grant: PasswordResetGrant): Promise<string> {
  const token = nanoid(48);
  const key = sealedPasswordResetGrantKey(hashPasswordResetToken(token));
  const claims: PasswordResetGrant = {
    userId: grant.userId,
    passwordResetEpoch: grant.passwordResetEpoch,
    email: grant.email.trim().toLowerCase(),
  };
  const sealed = sealServerSealedGrant('password-reset', key, { ...claims }, { ttlSeconds: PASSWORD_RESET_GRANT_TTL_SECONDS });
  await redis.setex(key, PASSWORD_RESET_GRANT_TTL_SECONDS, sealed);
  return token;
}

async function getAndDelete(redis: GrantReader, key: string): Promise<string | null> {
  if (typeof redis.getdel === 'function') return redis.getdel(key);
  if (typeof redis.eval === 'function') {
    const raw = await redis.eval(`
      local value = redis.call('GET', KEYS[1])
      if value then
        redis.call('DEL', KEYS[1])
      end
      return value
    `, 1, key);
    return typeof raw === 'string' ? raw : null;
  }
  throw new Error('Redis client does not support atomic password reset token consumption');
}

function isGrant(claims: Record<string, unknown>): claims is Record<string, unknown> & PasswordResetGrant {
  return typeof claims.userId === 'string'
    && claims.userId.length > 0
    && typeof claims.passwordResetEpoch === 'number'
    && Number.isSafeInteger(claims.passwordResetEpoch)
    && typeof claims.email === 'string'
    && claims.email.length > 0;
}

/**
 * Atomically take the grant for `token` out of the store (single use, whatever
 * the outcome) and open it. `missing` = no such token; `refused` = a value was
 * there but the API did not seal it for this token, or it has expired.
 */
export async function consumePasswordResetGrant(redis: GrantReader, token: string): Promise<ConsumedPasswordResetGrant> {
  const found = await takeStoredGrant((key) => getAndDelete(redis, key), passwordResetGrantKey(hashPasswordResetToken(token)));
  if (!found) return { status: 'missing' };
  const opened = openServerSealedGrant('password-reset', found.key, found.raw);
  if (!opened.ok) return { status: 'refused', reason: opened.reason };
  if (!isGrant(opened.claims)) return { status: 'refused', reason: 'claims' };
  return {
    status: 'ok',
    grant: {
      userId: opened.claims.userId,
      passwordResetEpoch: opened.claims.passwordResetEpoch,
      email: opened.claims.email,
    },
  };
}
