/**
 * Password-reset grants: what a reset link proves, and where it is kept.
 *
 * The grant binds the token to the account, the reset generation
 * (`password_reset_epoch`) and the exact normalized address it was issued for.
 * It is kept in `mail_links` (services/mailLinks), under the SHA-256 of the
 * token, encrypted. Writers: the forgot-password mail
 * (services/mailLinks/passwordResetMail.ts) and the account-locked notice.
 * Reader: POST /auth/reset-password.
 *
 * LINKS OF THE PREVIOUS VERSION are in Redis (`reset:sealed:<sha256(token)>`,
 * sealed by the API, one hour) and keep working: a token that is not in
 * `mail_links` is looked up there. See services/mailLinks/redisLinks.ts for when
 * that part can go. An unsealed value (`reset:<sha256>`, written before sealing)
 * is refused.
 */
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { createMailLink, takeMailLink } from './mailLinks/store';
import { openServerSealedGrant, sealedGrantKey, takeStoredGrant, type ServerSealedGrantRefusal } from './serverSealedGrant';

export const PASSWORD_RESET_GRANT_TTL_SECONDS = 3600;

export interface PasswordResetGrant {
  userId: string;
  passwordResetEpoch: number;
  /** Normalized (trimmed, lower-cased) address the link was issued for. */
  email: string;
}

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

/**
 * Make a reset link for a mail the caller sends itself (the account-locked
 * notice) and return its token, the only copy. It ends the account's earlier
 * reset links. `_redis` is unused: the link does not depend on Redis any more.
 */
export async function issuePasswordResetGrant(_redis: unknown, grant: PasswordResetGrant): Promise<string> {
  const token = nanoid(48);
  const email = grant.email.trim().toLowerCase();
  await createMailLink({
    subject: { purpose: 'password_reset', address: email },
    claims: { userId: grant.userId, passwordResetEpoch: grant.passwordResetEpoch, email },
    token,
    delivery: 'caller',
  });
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

const pick = ({ userId, passwordResetEpoch, email }: PasswordResetGrant): PasswordResetGrant => ({ userId, passwordResetEpoch, email });

/**
 * Take the grant for `token` (single use, whatever happens next). `missing` = no
 * such link; `refused` = something is stored for it that the API did not write
 * for this token, or that has expired.
 */
export async function consumePasswordResetGrant(redis: GrantReader, token: string): Promise<ConsumedPasswordResetGrant> {
  const tokenHash = hashPasswordResetToken(token);
  const link = await takeMailLink('password_reset', tokenHash);
  if (link.status === 'ok') {
    return isGrant(link.claims) ? { status: 'ok', grant: pick(link.claims) } : { status: 'refused', reason: 'claims' };
  }
  if (link.status === 'refused') return { status: 'refused', reason: 'signature' };

  const found = await takeStoredGrant((key) => getAndDelete(redis, key), passwordResetGrantKey(tokenHash));
  if (!found) return { status: 'missing' };
  const opened = openServerSealedGrant('password-reset', found.key, found.raw);
  if (!opened.ok) return { status: 'refused', reason: opened.reason };
  return isGrant(opened.claims) ? { status: 'ok', grant: pick(opened.claims) } : { status: 'refused', reason: 'claims' };
}
