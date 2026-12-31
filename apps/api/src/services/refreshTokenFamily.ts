/**
 * Refresh-Token Family Mint Helper (Task 7 follow-up)
 *
 * Centralises the family-creation dance so every authenticated token-mint
 * path uses one source of truth. Without this helper, /login, /mfa/verify,
 * /register-partner, /accept-invite, and /sso/callback all had to repeat
 * the same 4-step sequence — and missing it on any path (most importantly
 * /mfa/verify) silently disabled reuse-detection for that cohort of users.
 *
 * Sequence (single-source-of-truth, OAuth 2.1 / RFC 9700 §4.13.2):
 *   1. Generate a fresh familyId UUID.
 *   2. INSERT into refresh_token_families under system scope (audit row).
 *   3. Caller mints the token pair with `{ refreshFam: familyId }`.
 *   4. Caller calls bindRefreshJtiToFamily(refreshJti, familyId) so the
 *      jti → family mapping is hot in Redis for the next /refresh.
 *
 * Steps 1+2 live here; 3+4 stay in the route handler so each path can apply
 * its own surrounding logic (db wrapping, audit trail, etc).
 */
import { createHash, randomUUID } from 'crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { refreshTokenFamilies } from '../db/schema/refreshTokenFamilies';
import { users } from '../db/schema/users';
import type { Tx } from './authLifecycle';
import { verifyToken } from './jwt';
import { getRotationGraceSeconds, rememberJtiFamily } from './tokenRevocation';

function absoluteTtlDays(): number {
  const raw = Number.parseInt(process.env.REFRESH_FAMILY_ABSOLUTE_TTL_DAYS ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 30;
}

/**
 * Mints a fresh refresh-token family for a user and persists the audit row
 * to refresh_token_families under system scope (matches the existing /login
 * pattern — RLS Shape 6, system-scope OR branch).
 *
 * Returns the new familyId, which the caller must pass to createTokenPair
 * via `{ refreshFam: familyId }` and then to bindRefreshJtiToFamily once the
 * pair is minted.
 *
 * If the insert fails this throws — callers should let the error propagate
 * (no token has been minted yet, so failing the request is the right
 * outcome; the alternative is a token without a family, which is exactly
 * the bug this helper exists to prevent).
 */
// W07-A rollout overload for the frozen pre-guard issuer inventory only.
type MintRefreshTokenFamilyOptions = { tx?: Tx; mobileDeviceId?: string };

export async function mintRefreshTokenFamily(
  userId: string,
  options?: Pick<MintRefreshTokenFamilyOptions, 'mobileDeviceId'>,
): Promise<string>;
export async function mintRefreshTokenFamily(
  userId: string,
  currentRefreshJti: string,
  options?: MintRefreshTokenFamilyOptions,
): Promise<string>;
export async function mintRefreshTokenFamily(
  userId: string,
  currentRefreshJtiOrOptions?: string | Pick<MintRefreshTokenFamilyOptions, 'mobileDeviceId'>,
  options: MintRefreshTokenFamilyOptions = {},
): Promise<string> {
  const currentRefreshJti = typeof currentRefreshJtiOrOptions === 'string'
    ? currentRefreshJtiOrOptions
    : undefined;
  const normalizedOptions: MintRefreshTokenFamilyOptions = typeof currentRefreshJtiOrOptions === 'object'
    ? currentRefreshJtiOrOptions
    : options;
  const familyId = randomUUID();
  const absoluteExpiresAt = new Date(Date.now() + absoluteTtlDays() * 24 * 60 * 60 * 1000);
  const insert = async (executor: Pick<Tx, 'insert'>) => {
    await executor.insert(refreshTokenFamilies).values({
      familyId,
      userId,
      absoluteExpiresAt,
      mobileDeviceId: normalizedOptions.mobileDeviceId ?? null,
      currentRefreshJtiDigest: currentRefreshJti === undefined
        ? null
        : digestRefreshTokenJti(currentRefreshJti),
    });
  };
  if (normalizedOptions.tx) {
    await insert(normalizedOptions.tx);
  } else {
    await dbModule.runOutsideDbContext(() =>
      dbModule.withSystemDbAccessContext(() => insert(dbModule.db)),
    );
  }
  return familyId;
}

export function digestRefreshTokenJti(jti: string): string {
  return createHash('sha256')
    .update(`auth-refresh-jti:v1\0${jti}`, 'utf8')
    .digest('hex');
}

export class RefreshTokenCurrentnessError extends Error {
  constructor() {
    super('Refresh token is not the durable current token for its family');
    this.name = 'RefreshTokenCurrentnessError';
  }
}

/** Lock and compare/swap one owner-bound live family using database time. */
export async function rotateRefreshTokenFamilyCurrentJti(
  tx: Tx,
  input: { familyId: string; userId: string; presentedJti: string; successorJti: string },
): Promise<void> {
  const [family] = await tx
    .select({
      userId: refreshTokenFamilies.userId,
      revokedAt: refreshTokenFamilies.revokedAt,
      absoluteExpiresAt: refreshTokenFamilies.absoluteExpiresAt,
      currentRefreshJtiDigest: refreshTokenFamilies.currentRefreshJtiDigest,
      databaseNow: sql<Date>`now()`,
    })
    .from(refreshTokenFamilies)
    .where(and(
      eq(refreshTokenFamilies.familyId, input.familyId),
      eq(refreshTokenFamilies.userId, input.userId),
    ))
    .for('update')
    .limit(1);

  const databaseNow = family?.databaseNow instanceof Date
    ? family.databaseNow
    : new Date(family?.databaseNow ?? Number.NaN);
  if (
    !family
    || family.userId !== input.userId
    || family.revokedAt !== null
    || !(family.absoluteExpiresAt instanceof Date)
    || !Number.isFinite(family.absoluteExpiresAt.getTime())
    || !Number.isFinite(databaseNow.getTime())
    || family.absoluteExpiresAt.getTime() <= databaseNow.getTime()
  ) {
    throw new RefreshTokenCurrentnessError();
  }

  const presentedDigest = digestRefreshTokenJti(input.presentedJti);
  const legacy = family.currentRefreshJtiDigest === null;
  if (!legacy && family.currentRefreshJtiDigest !== presentedDigest) {
    throw new RefreshTokenCurrentnessError();
  }

  const currentPredicate = legacy
    ? isNull(refreshTokenFamilies.currentRefreshJtiDigest)
    : eq(refreshTokenFamilies.currentRefreshJtiDigest, presentedDigest);
  const updated = await tx
    .update(refreshTokenFamilies)
    .set({
      currentRefreshJtiDigest: digestRefreshTokenJti(input.successorJti),
      // The time of this write, not now(): that is the start of the
      // transaction, and this one may have waited for a lock since.
      lastUsedAt: sql`clock_timestamp()`,
    })
    .where(and(
      eq(refreshTokenFamilies.familyId, input.familyId),
      eq(refreshTokenFamilies.userId, input.userId),
      isNull(refreshTokenFamilies.revokedAt),
      currentPredicate,
    ))
    .returning({ familyId: refreshTokenFamilies.familyId });
  if (updated.length !== 1) throw new RefreshTokenCurrentnessError();
}

export type RefreshAuthority =
  | Readonly<{ kind: 'current'; userId: string; familyId: string }>
  | Readonly<{ kind: 'legacy_or_stale_family'; familyId: string }>
  | Readonly<{ kind: 'invalid' }>;

/**
 * Classify refresh authority without allowing legacy/stale tokens to name a
 * global logout subject. Caller already owns the transition lock; this helper
 * then follows the global user-before-family lock order.
 */
export async function classifyRefreshTokenAuthority(tx: Tx, token: string): Promise<RefreshAuthority> {
  const payload = await verifyToken(token);
  if (
    !payload
    || payload.type !== 'refresh'
    || !payload.sub
    || !payload.fam
    || !payload.jti
    || typeof payload.aep !== 'number'
    || typeof payload.mep !== 'number'
  ) {
    return { kind: 'invalid' };
  }

  const [user] = await tx
    .select({
      id: users.id,
      status: users.status,
      authEpoch: users.authEpoch,
      mfaEpoch: users.mfaEpoch,
    })
    .from(users)
    .where(eq(users.id, payload.sub))
    .for('update')
    .limit(1);
  if (
    !user
    || user.id !== payload.sub
    || user.status !== 'active'
    || user.authEpoch !== payload.aep
    || user.mfaEpoch !== payload.mep
  ) {
    return { kind: 'invalid' };
  }

  const [family] = await tx
    .select({
      familyId: refreshTokenFamilies.familyId,
      userId: refreshTokenFamilies.userId,
      revokedAt: refreshTokenFamilies.revokedAt,
      absoluteExpiresAt: refreshTokenFamilies.absoluteExpiresAt,
      currentRefreshJtiDigest: refreshTokenFamilies.currentRefreshJtiDigest,
      databaseNow: sql<Date>`now()`,
    })
    .from(refreshTokenFamilies)
    .where(and(
      eq(refreshTokenFamilies.familyId, payload.fam),
      eq(refreshTokenFamilies.userId, payload.sub),
    ))
    .for('update')
    .limit(1);

  const databaseNow = family?.databaseNow instanceof Date
    ? family.databaseNow
    : new Date(family?.databaseNow ?? Number.NaN);
  if (
    !family
    || family.familyId !== payload.fam
    || family.userId !== payload.sub
    || family.revokedAt !== null
    || !(family.absoluteExpiresAt instanceof Date)
    || !Number.isFinite(databaseNow.getTime())
    || family.absoluteExpiresAt.getTime() <= databaseNow.getTime()
  ) {
    return { kind: 'invalid' };
  }

  if (family.currentRefreshJtiDigest !== digestRefreshTokenJti(payload.jti)) {
    return { kind: 'legacy_or_stale_family', familyId: payload.fam };
  }
  return { kind: 'current', userId: payload.sub, familyId: payload.fam };
}

/**
 * Best-effort bind of the newly-minted refresh jti to its family in Redis.
 * Mirrors the /login post-mint dance. Failure here is non-fatal: the family
 * id is also encoded in the JWT `fam` claim, so the family-revocation check
 * still works from the verified payload.
 */
export async function bindRefreshJtiToFamily(jti: string, familyId: string): Promise<void> {
  await rememberJtiFamily(jti, familyId);
}

/**
 * Whether a refresh token was already exchanged, longer ago than the rotation
 * grace. The family row alone answers this: it holds the digest of the one
 * token that is current and the time of the last rotation, in database time.
 *
 * Three cases that look similar are not reuse:
 *  - the rotation is younger than the grace: tabs refreshing side by side, or a
 *    retry whose first attempt did succeed;
 *  - the family has no digest yet (minted before rotations recorded one);
 *  - the token is newer than the last recorded rotation: the database lost that
 *    rotation (a failover to a standby that was behind), and the token is the
 *    client's latest, not an old one.
 */
function wasExchangedBefore(
  family: { currentRefreshJtiDigest: string | null; lastUsedAt: Date; databaseNow: Date | string },
  presented: { jti: string; iat?: number },
): boolean {
  if (family.currentRefreshJtiDigest === null) return false;
  if (family.currentRefreshJtiDigest === digestRefreshTokenJti(presented.jti)) return false;
  const lastRotation = family.lastUsedAt.getTime();
  if (typeof presented.iat !== 'number' || presented.iat * 1000 > lastRotation) return false;
  return new Date(family.databaseNow).getTime() - lastRotation > getRotationGraceSeconds() * 1000;
}

export interface RefreshFamilyState {
  revokedAt: Date | null;
  absoluteExpiresAt: Date;
  /** Set when `presented` was given and is a token this family exchanged before (outside the grace). */
  presentedAgain?: true;
}

/**
 * Fetch a family's revocation + absolute-expiry state for the /refresh gate,
 * and judge the presented token against it.
 * System-scoped: /refresh runs pre-request-context. Returns null when no row.
 */
export async function getRefreshFamily(
  familyId: string,
  presented?: { jti: string; iat?: number },
): Promise<RefreshFamilyState | null> {
  return dbModule.withSystemDbAccessContext(async () => {
    const [row] = await dbModule.db
      .select({
        revokedAt: refreshTokenFamilies.revokedAt,
        absoluteExpiresAt: refreshTokenFamilies.absoluteExpiresAt,
        currentRefreshJtiDigest: refreshTokenFamilies.currentRefreshJtiDigest,
        lastUsedAt: refreshTokenFamilies.lastUsedAt,
        databaseNow: sql<Date | string>`now()`,
      })
      .from(refreshTokenFamilies)
      .where(eq(refreshTokenFamilies.familyId, familyId))
      .limit(1);
    if (!row) return null;
    return {
      revokedAt: row.revokedAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
      ...(presented && wasExchangedBefore(row, presented) ? { presentedAgain: true as const } : {}),
    };
  });
}
