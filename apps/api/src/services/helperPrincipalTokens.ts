/**
 * Per-person Breeze Assist credentials (#13240 W04, spec §4).
 *
 * The agent asks the API to mint a short-lived credential for each OS account
 * it has verified, and hands it only to that account's Assist session. The API
 * stores the sha256 of the credential with the device, the org, the account's
 * durable key and an expiry, and derives the owner from it on every personal
 * route. The plaintext is returned once and never stored.
 *
 * Every function here runs on the caller's transaction (the ambient `db`), so
 * the caller picks the DB context: the agent routes run under the device's org
 * context, helperAuth's lookup under a system context.
 */
import { createHash, randomBytes } from 'crypto';
import { and, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { devices, helperPrincipalTokens } from '../db/schema';

export const PRINCIPAL_TOKEN_PREFIX = 'brz_p_';
export const PRINCIPAL_TOKEN_TTL_MS = 60 * 60 * 1000;

export const PRINCIPAL_KINDS = ['windows_sid', 'macos_guid', 'linux_uid'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

export const PRINCIPAL_REVOKE_REASONS = ['session_ended', 'device_moved', 'reenrolled', 'assist_disabled', 'rotated'] as const;
export type PrincipalRevokeReason = (typeof PRINCIPAL_REVOKE_REASONS)[number];

const GUID = '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';
const OWNER_KEY_PATTERNS: Record<PrincipalKind, RegExp> = {
  windows_sid: /^win:S-1-[0-9]+(?:-[0-9]+){0,15}$/,
  macos_guid: new RegExp(`^mac:${GUID}$`),
  linux_uid: new RegExp(`^lin:(?:0|[1-9][0-9]*):${GUID}$`),
};

export const PRINCIPAL_KEY_MAX_LENGTH = 200;

export function principalKeyMatchesKind(key: string, kind: PrincipalKind): boolean {
  return key.length <= PRINCIPAL_KEY_MAX_LENGTH && OWNER_KEY_PATTERNS[kind].test(key);
}

export function principalRateLimitSuffix(principalKey: string): string {
  return createHash('sha256').update(principalKey).digest('hex').slice(0, 32);
}

export function isPrincipalToken(token: string): boolean {
  return token.startsWith(PRINCIPAL_TOKEN_PREFIX);
}

/**
 * The credential is 32 random bytes, so a plain sha256 is the right lookup key
 * (the same scheme as the device credentials); there is nothing to brute-force.
 */
export function hashPrincipalToken(token: string): string {
  // lgtm[js/insufficient-password-hash]
  return createHash('sha256').update(token).digest('hex');
}

export interface MintPrincipalTokenInput {
  deviceId: string;
  orgId: string;
  /** The device's current agent id, read under the device row lock. */
  agentId: string;
  /** The device's current ownership epoch, read under the device row lock. */
  ownershipEpoch: number;
  principalKey: string;
  principalKind: PrincipalKind;
  displayUsername: string | null;
  winSessionId: number | null;
}

/**
 * Mint a credential for one account on one device. Revokes the earlier live
 * row for the same key first, in the caller's transaction, so there is at most
 * one live credential per device and owner (the partial unique index enforces
 * it). Callers serialize mints per device by holding the device row lock.
 */
export async function mintPrincipalToken(
  input: MintPrincipalTokenInput,
): Promise<{ id: string; token: string; expiresAt: Date }> {
  if (!principalKeyMatchesKind(input.principalKey, input.principalKind)) {
    throw new Error('principal key does not match its kind');
  }

  const token = `${PRINCIPAL_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + PRINCIPAL_TOKEN_TTL_MS);

  await revokePrincipalTokens(input.deviceId, { principalKey: input.principalKey, reason: 'rotated' });

  const [row] = await db
    .insert(helperPrincipalTokens)
    .values({
      orgId: input.orgId,
      deviceId: input.deviceId,
      agentId: input.agentId,
      ownershipEpoch: input.ownershipEpoch,
      principalKey: input.principalKey,
      principalKind: input.principalKind,
      displayUsername: input.displayUsername,
      winSessionId: input.winSessionId,
      tokenHash: hashPrincipalToken(token),
      issuedAt,
      expiresAt,
    })
    .returning({ id: helperPrincipalTokens.id, expiresAt: helperPrincipalTokens.expiresAt });
  if (!row) throw new Error('principal token insert returned no row');

  return { id: row.id, token, expiresAt: row.expiresAt };
}

/**
 * Revoke live credentials of a device. With `issuanceId` only that row, so a
 * late logoff cannot revoke the credential that replaced it; with
 * `principalKey` only that owner's; with neither, every live credential.
 * Returns the number revoked.
 */
export async function revokePrincipalTokens(
  deviceId: string,
  opts: { issuanceId?: string; principalKey?: string; reason: PrincipalRevokeReason },
  tx: Pick<typeof db, 'update'> = db,
): Promise<number> {
  const conditions: SQL[] = [
    eq(helperPrincipalTokens.deviceId, deviceId),
    isNull(helperPrincipalTokens.revokedAt),
  ];
  if (opts.issuanceId !== undefined) conditions.push(eq(helperPrincipalTokens.id, opts.issuanceId));
  if (opts.principalKey !== undefined) conditions.push(eq(helperPrincipalTokens.principalKey, opts.principalKey));

  const revoked = await tx
    .update(helperPrincipalTokens)
    .set({ revokedAt: sql`now()`, revokeReason: opts.reason })
    .where(and(...conditions))
    .returning({ id: helperPrincipalTokens.id });
  return revoked.length;
}

export interface HelperPrincipalRow {
  agentId: string;
  ownershipEpoch: number;
  id: string;
  deviceId: string;
  orgId: string;
  principalKey: string;
  principalKind: PrincipalKind;
  displayUsername: string | null;
  winSessionId: number | null;
  expiresAt: Date;
}

/**
 * The live credential with this hash, or null. Live means: not revoked, not
 * expired, and still bound to the device's current install, ownership and
 * org (`agent_id`, `ownership_epoch`, `org_id` all equal the device's).
 */
export async function lookupLivePrincipalToken(tokenHash: string): Promise<HelperPrincipalRow | null> {
  const [row] = await db
    .select({
      id: helperPrincipalTokens.id,
      deviceId: helperPrincipalTokens.deviceId,
      agentId: helperPrincipalTokens.agentId,
      ownershipEpoch: helperPrincipalTokens.ownershipEpoch,
      orgId: helperPrincipalTokens.orgId,
      principalKey: helperPrincipalTokens.principalKey,
      principalKind: helperPrincipalTokens.principalKind,
      displayUsername: helperPrincipalTokens.displayUsername,
      winSessionId: helperPrincipalTokens.winSessionId,
      expiresAt: helperPrincipalTokens.expiresAt,
    })
    .from(helperPrincipalTokens)
    .innerJoin(devices, and(
      eq(helperPrincipalTokens.deviceId, devices.id),
      eq(helperPrincipalTokens.orgId, devices.orgId),
      eq(helperPrincipalTokens.agentId, devices.agentId),
      eq(helperPrincipalTokens.ownershipEpoch, devices.ownershipEpoch),
    ))
    .where(and(
      eq(helperPrincipalTokens.tokenHash, tokenHash),
      isNull(helperPrincipalTokens.revokedAt),
      gt(helperPrincipalTokens.expiresAt, sql`now()`),
    ))
    .limit(1);
  return (row as HelperPrincipalRow | undefined) ?? null;
}
