/**
 * Purpose-bound portal capability tokens: invite and password reset (portal
 * registration W2, spec §6 invariant 7).
 *
 * Before W2 the invite token stored only the portal user id and was read and
 * deleted in two separate steps, and the reset token stored `{userId}`. A
 * token is now bound to everything that must still hold when it is used —
 * `{ v: 2, purpose, portalUserId, orgId, email, authEpoch }` — and is:
 *   - consumed ATOMICALLY: a Lua GET+DEL on Redis, a get+delete in one
 *     synchronous tick in memory, so a double-click or a second tab gets
 *     nothing (exactly one activation);
 *   - re-validated against the row at consume (`validatePortalCapability`):
 *     the same org, the same address, the same durable `auth_epoch`, the right
 *     lifecycle state, an org whose access policy still allows password
 *     sign-in (W3), and an active org. A disable, a password change, an
 *     accepted invite, or a re-invite that changes the row's state bumps the
 *     epoch and so invalidates every earlier token; resending to an
 *     already-invited row does not (both links stay valid until one is used).
 *
 * Storage keys and TTLs are unchanged (`PORTAL_REDIS_KEYS.inviteToken /
 * resetToken`, 7 d / 1 h), so a token issued by the previous release is still
 * found. Legacy handling (W2 plan decision D3, docs/superpowers/plans/portal/
 * 2026-11-08-portal-registration-options-w02-account-foundations.md): a legacy
 * `{portalUserId}` invite is accepted once for an `invited`, password-eligible,
 * browser-granted row in an active org, because invites live 7 days and
 * rejecting them would break every in-flight invite on deploy; a legacy
 * `{userId}` reset is always refused (1 h TTL, the user just asks again).
 * TODO(W3): remove the legacy-invite branch once every pre-W2 invite has
 * expired (7-day TTL after this deploys).
 *
 * Every stored value is additionally sealed by the API
 * (services/serverSealedGrant.ts, purposes `portal-password-reset` and
 * `portal-invite`) and bound to its own storage key, so a route only honours a
 * token the API issued for that token. An unsealed reset value — including
 * one issued before sealing — is refused like an unknown token; the user
 * requests a new link. Invites live 7 days, so the invites stored before
 * sealing are sealed once at API start (services/cachedInviteSealing.ts); an
 * unsealed invite is honoured only until that step has finished or a fixed
 * time after this version first started, whichever is first
 * (services/cachedInviteSealingState.ts). Every value
 * refused because the API did not seal it is audited
 * (`portal.auth.capability.refused`, no account named).
 *
 * Sealed values are written under their own keys (`portal:invite:sealed:<sha256>`,
 * `portal:reset:sealed:<sha256>`; serverSealedGrant `sealedGrantKey`), which a
 * release before sealing never reads: during a rolling deploy or after a
 * rollback it finds no such token instead of consuming (GET+DEL) a value it
 * cannot parse. The readers here look under the earlier key first, then the
 * sealed one.
 *
 * W4 (Sign in with Microsoft, plan Task 7): an invite can also be accepted
 * through Microsoft. The OIDC start PEEKS the invite (no consume), its state
 * carries only the token's sha256, and the callback consumes by that hash and
 * validates with `{ requirePasswordMethod: false }`.
 *
 * The backend is Redis when `PORTAL_USE_REDIS`, otherwise the in-memory maps
 * in ./helpers — the same mutually exclusive switch as sessions.
 */
import { createHash } from 'crypto';
import { nanoid } from 'nanoid';
import type Redis from 'ioredis';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { organizations, portalUsers } from '../../db/schema';
import { getRedis } from '../../services/redis';
import { openServerSealedGrant, sealedGrantKey, sealServerSealedGrant, takeStoredGrant, type ServerSealedGrantPurpose, type ServerSealedGrantRefusal } from '../../services/serverSealedGrant';
import { unsealedInvitesRefused } from '../../services/cachedInviteSealingState';
import { createAuditLogAsync } from '../../services/auditService';
import { ANONYMOUS_ACTOR_ID } from '../../services/auditEvents';
import { runOutsideAuditRequestTracking } from '../../services/auditRequestTracking';
import { getActiveOrgTenant } from '../../services/tenantStatus';
import { isPasswordEligible } from '../../services/portalAccountState';
import { portalUserHasIdentitySql } from '../../services/portalUserIdentities';
import {
  INVITE_TTL_MS,
  INVITE_TTL_SECONDS,
  PORTAL_INVITE_TOKEN_CAP,
  PORTAL_REDIS_KEYS,
  PORTAL_RESET_TOKEN_CAP,
  PORTAL_USE_REDIS,
  PORTAL_SELF_REGISTER_TOKEN_CAP,
  RESET_TTL_MS,
  RESET_TTL_SECONDS,
  SELF_REGISTER_TTL_MS,
  SELF_REGISTER_TTL_SECONDS,
} from './schemas';
import {
  capMapByOldest,
  luaGetDel,
  normalizeEmail,
  portalInviteTokens,
  portalResetTokens,
  portalSelfRegisterTokens,
  type PortalTokenEntry,
} from './helpers';
import { isPasswordSignInAllowedForOrg } from './browserSession';

export type PortalCapabilityPurpose = 'invite' | 'reset';

export interface PortalCapabilityPayload {
  v: 2;
  purpose: PortalCapabilityPurpose;
  portalUserId: string;
  orgId: string;
  /** Normalized (trimmed, lower-cased) at issue. */
  email: string;
  /** The row's durable generation at issue. */
  authEpoch: number;
}

export type ConsumedCapability =
  | { format: 'v2'; payload: PortalCapabilityPayload }
  /** Issued by the previous release: `{portalUserId}` (invite) or `{userId}` (reset). */
  | { format: 'legacy'; portalUserId: string };

/** The row a valid capability resolves to (everything accept-invite and reset need). */
export interface CapabilityUserRow {
  id: string;
  orgId: string;
  email: string;
  name: string | null;
  passwordHash: string | null;
  authMethod: string;
  receiveNotifications: boolean;
  status: string;
  authEpoch: number;
  browserAccess: string;
  /** Any `portal_user_identities` row (identities release B, W3). */
  hasExternalIdentity: boolean;
  orgName: string | null;
}

export type CapabilityCheck =
  | { ok: true; user: CapabilityUserRow }
  | { ok: false; reason: 'invalid' | 'org_unavailable' };

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

/**
 * The sha256 (hex) a capability token is stored under. The OIDC invite flow
 * (W4) carries only this through its state and consumes by it
 * ({@link consumePortalCapabilityTokenByHash}), so the raw token never leaves
 * the browser's start request.
 */
export function hashPortalCapabilityToken(rawToken: string): string {
  return hashToken(rawToken);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sealPurpose(purpose: PortalCapabilityPurpose): ServerSealedGrantPurpose {
  return purpose === 'reset' ? 'portal-password-reset' : 'portal-invite';
}

/** The storage key of a portal invite token (`portal:invite:<sha256>`). */
export function portalInviteGrantKey(tokenHash: string): string {
  return PORTAL_REDIS_KEYS.inviteToken(tokenHash);
}

const PORTAL_INVITE_KEY = /^portal:invite:[0-9a-f]{64}$/;

/** True for a key of the shape a release before sealing wrote portal invites under. */
export function isPortalInviteGrantKey(key: string): boolean {
  return PORTAL_INVITE_KEY.test(key);
}

/**
 * `key`: where a token is written (and what its seal is bound to); `legacyKey`:
 * where a release before sealing wrote it, still read first.
 */
function storage(purpose: PortalCapabilityPurpose) {
  const legacyKey = purpose === 'invite' ? PORTAL_REDIS_KEYS.inviteToken : PORTAL_REDIS_KEYS.resetToken;
  const key = (tokenHash: string) => sealedGrantKey(legacyKey(tokenHash));
  return purpose === 'invite'
    ? { key, legacyKey, ttlSeconds: INVITE_TTL_SECONDS, ttlMs: INVITE_TTL_MS, map: portalInviteTokens, cap: PORTAL_INVITE_TOKEN_CAP }
    : { key, legacyKey, ttlSeconds: RESET_TTL_SECONDS, ttlMs: RESET_TTL_MS, map: portalResetTokens, cap: PORTAL_RESET_TOKEN_CAP };
}

/** The shared Lua GET+DEL (./helpers `luaGetDel`): exactly one concurrent consumer sees the value. */
async function consumeFromRedis(redis: Redis, key: string): Promise<string | null> {
  return luaGetDel(redis, key);
}

function consumeFromMemory(map: Map<string, PortalTokenEntry>, tokenHash: string): string | null {
  // get + delete in one synchronous tick: no await between them.
  const entry = map.get(tokenHash);
  map.delete(tokenHash);
  if (!entry || entry.expiresAt.getTime() <= Date.now()) return null;
  return entry.payload;
}

/**
 * Mint a token for `p` and store it. Returns the raw token (the only copy;
 * only its sha256 is stored), or null when Redis is required but unavailable,
 * so the caller never emails a link that cannot be redeemed.
 */
export async function issuePortalCapabilityToken(p: Omit<PortalCapabilityPayload, 'v'>): Promise<string | null> {
  const s = storage(p.purpose);
  const rawToken = nanoid(48);
  const tokenHash = hashToken(rawToken);
  const payload: PortalCapabilityPayload = {
    v: 2,
    purpose: p.purpose,
    portalUserId: p.portalUserId,
    orgId: p.orgId,
    email: normalizeEmail(p.email),
    authEpoch: p.authEpoch,
  };
  // The stored value is sealed by the API and bound to its own storage key, so
  // only a token the API issued for this token is honoured.
  const serialized = sealServerSealedGrant(sealPurpose(p.purpose), s.key(tokenHash), { ...payload }, { ttlSeconds: s.ttlSeconds });
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (!redis) return null;
    await redis.setex(s.key(tokenHash), s.ttlSeconds, serialized);
  } else {
    s.map.set(tokenHash, { payload: serialized, expiresAt: new Date(Date.now() + s.ttlMs), createdAt: new Date() });
    capMapByOldest(s.map, s.cap, (t) => t.createdAt.getTime());
  }
  return rawToken;
}

/** A stored payload that was found but refused. Logged (never the token) so a version skew is visible. */
function rejectPayload(purpose: PortalCapabilityPurpose, reason: 'parse' | 'version' | 'purpose' | 'shape', quiet = false): null {
  if (!quiet) console.warn('[portal] capability token payload rejected', { purpose, reason });
  return null;
}

type CapabilityDoor = 'consume' | 'peek';

/** Who presented the token, for the refusal audit row (from the route's request). */
export interface CapabilityRequestMeta {
  ipAddress?: string;
  userAgent?: string;
}

/**
 * A value is stored under the token's key but the API did not seal it for
 * that key (or, for an invite once unsealed invites are no longer honoured,
 * it is not sealed at all). Refused like an unknown token, and audited. The
 * value names no account the row could trust, so the row carries none.
 */
function refuseUnverified(purpose: PortalCapabilityPurpose, refusal: string, door: CapabilityDoor, meta: CapabilityRequestMeta = {}): null {
  console.warn('[portal] capability token value refused: not sealed by the API for this token', { purpose, refusal, door });
  void runOutsideAuditRequestTracking(() => createAuditLogAsync({
    actorType: 'system',
    actorId: ANONYMOUS_ACTOR_ID,
    action: 'portal.auth.capability.refused',
    resourceType: 'portal_auth',
    result: 'denied',
    initiatedBy: 'manual',
    ipAddress: meta.ipAddress,
    userAgent: meta.userAgent,
    details: { purpose, refusal, door },
  }));
  return null;
}

/** Check a parsed (or opened) payload's shape for `purpose`; null when it is not one this module issues. */
function shapeCapability(purpose: PortalCapabilityPurpose, parsed: unknown, quiet = false): ConsumedCapability | null {
  if (!parsed || typeof parsed !== 'object') return rejectPayload(purpose, 'shape', quiet);
  const p = parsed as Record<string, unknown>;
  if ('v' in p) {
    if (p.v !== 2) return rejectPayload(purpose, 'version', quiet);
    if (p.purpose !== purpose) return rejectPayload(purpose, 'purpose', quiet);
    if (
      typeof p.portalUserId !== 'string'
      || typeof p.orgId !== 'string'
      || typeof p.email !== 'string'
      || !Number.isSafeInteger(p.authEpoch)
      || (p.authEpoch as number) <= 0
    ) {
      return rejectPayload(purpose, 'shape', quiet);
    }
    return {
      format: 'v2',
      payload: { v: 2, purpose, portalUserId: p.portalUserId, orgId: p.orgId, email: p.email, authEpoch: p.authEpoch as number },
    };
  }
  const legacyId = purpose === 'invite' ? p.portalUserId : p.userId;
  return typeof legacyId === 'string' && legacyId.length > 0 ? { format: 'legacy', portalUserId: legacyId } : rejectPayload(purpose, 'shape', quiet);
}

/**
 * For the one-time invite sealing step: the claims to seal for an unsealed
 * invite value stored by an earlier release, or null when the value is not an
 * invite this module would honour (v2 invite or legacy `{portalUserId}`).
 */
export function portalInviteClaimsFromUnsealedValue(raw: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const shaped = shapeCapability('invite', parsed, true);
  if (!shaped) return null;
  return shaped.format === 'v2' ? { ...shaped.payload } : { portalUserId: shaped.portalUserId };
}

/** Seal invite claims under `storageKey` (the one-time sealing step uses this). */
export function sealPortalInviteGrant(storageKey: string, claims: Record<string, unknown>, ttlSeconds: number): string {
  return sealServerSealedGrant('portal-invite', storageKey, claims, { ttlSeconds });
}

async function parseCapability(
  purpose: PortalCapabilityPurpose,
  found: { raw: string; key: string } | null,
  door: CapabilityDoor,
  meta: CapabilityRequestMeta = {},
): Promise<ConsumedCapability | null> {
  if (!found) return null;
  const { raw } = found;
  // Only a value the API sealed for the key it was found under opens; a moved
  // or edited value never does.
  const opened = openServerSealedGrant(sealPurpose(purpose), found.key, raw);
  if (opened.ok) return shapeCapability(purpose, opened.claims);
  // A reset issued before sealing is refused (1 h TTL; the user asks again).
  // An unsealed invite is honoured only until the one-time sealing step has
  // finished or its time limit has passed (invites live 7 days).
  if (opened.reason !== 'unsealed' || purpose === 'reset') return refuseUnverified(purpose, opened.reason, door, meta);
  if (await unsealedInvitesRefused()) return refuseUnverified(purpose, 'unsealed', door, meta);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return rejectPayload(purpose, 'parse');
  }
  return shapeCapability(purpose, parsed);
}

/**
 * Consume (burn) the token for `purpose` and parse it. Returns null for an
 * unknown, expired, already-used or malformed token, for a payload whose
 * purpose differs from the one requested (still burned), and when Redis is
 * required but unavailable (nothing is consumed; the routes answer 503 first).
 */
export async function consumePortalCapabilityToken(
  purpose: PortalCapabilityPurpose,
  rawToken: string,
  meta: CapabilityRequestMeta = {},
): Promise<ConsumedCapability | null> {
  return consumePortalCapabilityTokenByHash(purpose, hashToken(rawToken), meta);
}

/**
 * {@link consumePortalCapabilityToken} by the stored sha256 instead of the raw
 * token (W4: the OIDC invite callback holds only the hash its state carries).
 * The same atomic GET+DEL; a value that is not a lowercase sha256 hex digest
 * names no token and touches nothing.
 */
export async function consumePortalCapabilityTokenByHash(
  purpose: PortalCapabilityPurpose,
  tokenHash: string,
  meta: CapabilityRequestMeta = {},
): Promise<ConsumedCapability | null> {
  if (!SHA256_HEX.test(tokenHash)) return null;
  const s = storage(purpose);
  let found: { raw: string; key: string } | null;
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (!redis) return null;
    found = await takeStoredGrant((key) => consumeFromRedis(redis, key), s.legacyKey(tokenHash));
  } else {
    const raw = consumeFromMemory(s.map, tokenHash);
    found = raw ? { raw, key: s.key(tokenHash) } : null;
  }
  return parseCapability(purpose, found, 'consume', meta);
}

/**
 * Read the token for `purpose` WITHOUT consuming it (W4): the Microsoft invite
 * start and the invite-methods lookup must leave the token for the callback
 * (or the password accept) that later consumes it. Null for an unknown,
 * expired or malformed token, and when Redis is required but unavailable.
 * A peek is never authority on its own: whatever it allows is re-checked at
 * consume.
 */
export async function peekPortalCapabilityToken(
  purpose: PortalCapabilityPurpose,
  rawToken: string,
  meta: CapabilityRequestMeta = {},
): Promise<ConsumedCapability | null> {
  return peekPortalCapabilityTokenByHash(purpose, hashToken(rawToken), meta);
}

/**
 * {@link peekPortalCapabilityToken} by the stored sha256 instead of the raw
 * token (W7: the Google invite callback holds only the hash its state carries
 * and must learn the invited account BEFORE it consumes the token). A value
 * that is not a lowercase sha256 hex digest names no token.
 */
export async function peekPortalCapabilityTokenByHash(
  purpose: PortalCapabilityPurpose,
  tokenHash: string,
  meta: CapabilityRequestMeta = {},
): Promise<ConsumedCapability | null> {
  if (!SHA256_HEX.test(tokenHash)) return null;
  const s = storage(purpose);
  let found: { raw: string; key: string } | null;
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (!redis) return null;
    found = await takeStoredGrant((key) => redis.get(key), s.legacyKey(tokenHash));
  } else {
    const entry = s.map.get(tokenHash);
    found = entry && entry.expiresAt.getTime() > Date.now() ? { raw: entry.payload, key: s.key(tokenHash) } : null;
  }
  return parseCapability(purpose, found, 'peek', meta);
}

export interface ValidatePortalCapabilityOptions {
  /**
   * Default true: the token is redeemed with a password (accept-invite, reset),
   * so the row must be password-eligible and the org's effective policy must
   * allow password sign-in. False (W4, an invite accepted through Microsoft):
   * neither is required — the credential is the identity the callback links,
   * and the resolver checks that Microsoft is allowed. Every other check
   * stands, and a legacy (pre-W2) invite or a reset is refused outright.
   */
  requirePasswordMethod?: boolean;
}

/**
 * Re-check a consumed token against the row it names. Runs its own system
 * context: the public portal auth routes hold no DB context. Only a token
 * that is valid in every other respect learns that its org is unavailable.
 */
export async function validatePortalCapability(
  purpose: PortalCapabilityPurpose,
  consumed: ConsumedCapability,
  opts: ValidatePortalCapabilityOptions = {},
): Promise<CapabilityCheck> {
  const requirePasswordMethod = opts.requirePasswordMethod ?? true;
  const invalid: CapabilityCheck = { ok: false, reason: 'invalid' };
  if (consumed.format === 'legacy' && purpose === 'reset') return invalid;
  if (consumed.format === 'v2' && consumed.payload.purpose !== purpose) return invalid;
  if (!requirePasswordMethod) {
    // A reset sets a password. A legacy invite carries no issue-time epoch, so
    // an SSO activation could not be pinned to the generation it was issued at.
    if (purpose !== 'invite' || consumed.format !== 'v2') return invalid;
  }

  const portalUserId = consumed.format === 'v2' ? consumed.payload.portalUserId : consumed.portalUserId;
  const [user] = await withSystemDbAccessContext(() =>
    db
      .select({
        id: portalUsers.id,
        orgId: portalUsers.orgId,
        email: portalUsers.email,
        name: portalUsers.name,
        passwordHash: portalUsers.passwordHash,
        authMethod: portalUsers.authMethod,
        receiveNotifications: portalUsers.receiveNotifications,
        status: portalUsers.status,
        authEpoch: portalUsers.authEpoch,
        browserAccess: portalUsers.browserAccess,
        hasExternalIdentity: portalUserHasIdentitySql(),
        orgName: organizations.name,
      })
      .from(portalUsers)
      // A join, not a correlated subquery: drizzle strips table qualifiers in
      // single-table selections (#9692). (portalUserHasIdentitySql spells its
      // outer column out, so it is correct with or without this join.)
      .leftJoin(organizations, eq(organizations.id, portalUsers.orgId))
      .where(eq(portalUsers.id, portalUserId))
      .limit(1),
  );
  if (!user) return invalid;

  if (consumed.format === 'v2') {
    const p = consumed.payload;
    if (user.orgId !== p.orgId || normalizeEmail(user.email) !== p.email || user.authEpoch !== p.authEpoch) return invalid;
  }
  if (requirePasswordMethod && !isPasswordEligible(user)) return invalid;
  if (purpose === 'invite') {
    if (user.status !== 'invited' || user.browserAccess !== 'granted') return invalid;
  } else if (user.status !== 'active' && user.status !== 'invited') {
    return invalid;
  }

  // Access policy (W3, inv. 7 / 8): a token outstanding when the org's
  // effective policy switched password sign-in off is refused with the generic
  // invalid, before the org gate, so it learns nothing about the org either.
  // No DB context is held (public routes), so the resolver opens its own.
  // (A Microsoft acceptance is not a password sign-in: the OIDC resolver
  // applies the policy's Microsoft gate instead.)
  if (requirePasswordMethod && !(await isPasswordSignInAllowedForOrg(user.orgId))) return invalid;

  if (!(await getActiveOrgTenant(user.orgId))) return { ok: false, reason: 'org_unavailable' };

  if (consumed.format === 'legacy') {
    console.warn('[portal] legacy invite token accepted', { portalUserId: user.id });
  }
  return { ok: true, user };
}

// ============================================
// Self-registration links (portal registration W6, plan D8)
// ============================================

/**
 * The mailbox-proof link of a self-registration (spec §5.9 step 4, inv. 7).
 * No account exists yet, so it carries no `portalUserId` / `authEpoch`; it is
 * bound instead to the org the worker matched, the address, the requester's
 * name, the verified domain, and the org's access-policy fingerprint at issue
 * (the spec's "issued policy version"). Its own key family and parser keep it
 * from ever being accepted as an invite or a reset, and vice versa.
 *
 * Re-validation at consume (active org, domain still verified for that org,
 * fingerprint unchanged, mode not off) lives in
 * services/portalSelfRegistration/complete.ts, not here.
 *
 * The stored value is sealed by the API (serverSealedGrant, purpose
 * `portal-self-register`) and bound to its own storage key, like invites and
 * resets, so only a link the API issued for that token is honoured. Any other
 * value, including an unsealed one, is refused like an unknown token (the link
 * lives 30 minutes; the requester asks again).
 */
export interface PortalSelfRegistrationPayload {
  v: 2;
  purpose: 'self_register';
  orgId: string;
  /** Normalized (trimmed, lower-cased) at issue. */
  email: string;
  name: string;
  /** Lower-cased exact domain of `email`, verified for `orgId` at issue. */
  domain: string;
  /** `resolvePortalAccessPolicy(orgId).fingerprint` at issue. */
  policyFingerprint: string;
}

/**
 * Mint and store a self-registration link token. Returns the raw token (only
 * its sha256 is stored), or null when Redis is required but unavailable, so
 * the worker never emails a link that cannot be redeemed.
 */
export async function issuePortalSelfRegistrationToken(
  p: Omit<PortalSelfRegistrationPayload, 'v' | 'purpose'>,
): Promise<string | null> {
  const rawToken = nanoid(48);
  const tokenHash = hashToken(rawToken);
  const payload: PortalSelfRegistrationPayload = {
    v: 2,
    purpose: 'self_register',
    orgId: p.orgId,
    email: normalizeEmail(p.email),
    name: p.name,
    domain: p.domain.trim().toLowerCase(),
    policyFingerprint: p.policyFingerprint,
  };
  const key = PORTAL_REDIS_KEYS.selfRegisterToken(tokenHash);
  const serialized = sealServerSealedGrant('portal-self-register', key, { ...payload }, { ttlSeconds: SELF_REGISTER_TTL_SECONDS });
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (!redis) return null;
    await redis.setex(key, SELF_REGISTER_TTL_SECONDS, serialized);
  } else {
    portalSelfRegisterTokens.set(tokenHash, {
      payload: serialized,
      expiresAt: new Date(Date.now() + SELF_REGISTER_TTL_MS),
      createdAt: new Date(),
    });
    capMapByOldest(portalSelfRegisterTokens, PORTAL_SELF_REGISTER_TOKEN_CAP, (t) => t.createdAt.getTime());
  }
  return rawToken;
}

function rejectSelfRegistration(reason: ServerSealedGrantRefusal | 'version' | 'purpose' | 'shape'): null {
  console.warn('[portal] capability token payload rejected', { purpose: 'self_register', reason });
  return null;
}

const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function parseSelfRegistration(raw: string | null, storageKey: string): PortalSelfRegistrationPayload | null {
  if (!raw) return null;
  // Only a value the API sealed for this token's key opens.
  const opened = openServerSealedGrant('portal-self-register', storageKey, raw);
  if (!opened.ok) return rejectSelfRegistration(opened.reason);
  const p = opened.claims;
  if (p.v !== 2) return rejectSelfRegistration('version');
  if (p.purpose !== 'self_register') return rejectSelfRegistration('purpose');
  if (
    !nonEmptyString(p.orgId)
    || !nonEmptyString(p.email)
    || !nonEmptyString(p.name)
    || !nonEmptyString(p.domain)
    || !nonEmptyString(p.policyFingerprint)
  ) {
    return rejectSelfRegistration('shape');
  }
  return {
    v: 2,
    purpose: 'self_register',
    orgId: p.orgId,
    email: p.email,
    name: p.name,
    domain: p.domain,
    policyFingerprint: p.policyFingerprint,
  };
}

/**
 * Consume (burn) a self-registration link token atomically: of any number of
 * concurrent callers exactly one gets the payload (Lua GET+DEL on Redis; a
 * get + delete in one synchronous tick in memory). Null for an unknown,
 * expired, already-used or malformed token (a malformed stored payload is
 * still burned), and when Redis is required but unavailable (nothing is
 * consumed; the route answers 503 first).
 */
export async function consumePortalSelfRegistrationToken(rawToken: string): Promise<PortalSelfRegistrationPayload | null> {
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const key = PORTAL_REDIS_KEYS.selfRegisterToken(tokenHash);
  let raw: string | null;
  if (PORTAL_USE_REDIS) {
    const redis = getRedis();
    if (!redis) return null;
    raw = await consumeFromRedis(redis, key);
  } else {
    raw = consumeFromMemory(portalSelfRegisterTokens, tokenHash);
  }
  return parseSelfRegistration(raw, key);
}

export const __testOnly = { consumeFromRedis };
