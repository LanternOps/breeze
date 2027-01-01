/**
 * Purpose-bound portal capability tokens: invite and password reset (portal
 * registration W2, spec §6 invariant 7), and the self-registration link (W6).
 *
 * A token is bound to everything that must still hold when it is used —
 * `{ v: 2, purpose, portalUserId, orgId, email, authEpoch }` — and is:
 *   - kept in `mail_links` (services/mailLinks) under its SHA-256, encrypted, and
 *     used up ATOMICALLY, so a double-click or a second tab gets nothing
 *     (exactly one activation);
 *   - re-validated against the row at consume (`validatePortalCapability`):
 *     the same org, the same address, the same durable `auth_epoch`, the right
 *     lifecycle state, an org whose access policy still allows password
 *     sign-in (W3), and an active org. A disable, a password change, an
 *     accepted invite, or a re-invite that changes the row's state bumps the
 *     epoch and so invalidates every earlier token; resending to an
 *     already-invited row does not (both links stay valid until one is used).
 *
 * TOKENS OF EARLIER VERSIONS are in Redis and keep working: a token that is not
 * in `mail_links` is looked up there. See services/mailLinks/redisLinks.ts for
 * when that part can go. Forms:
 *   - `portal:invite:sealed:<sha256>`, `portal:reset:sealed:<sha256>`,
 *     `portal:self-register:sealed:<sha256>`: sealed by the API
 *     (services/serverSealedGrant.ts) and bound to their storage key;
 *   - `portal:invite:<sha256>`, unsealed. Such invites are sealed once at API
 *     start (services/cachedInviteSealing.ts); one is honoured only until that
 *     step has finished or a fixed time after a sealing version first started,
 *     whichever is first (services/cachedInviteSealingState.ts). An unsealed
 *     reset is refused like an unknown token;
 *   - a pre-W2 `{portalUserId}` invite, accepted once for an `invited`,
 *     password-eligible, browser-granted row in an active org, and a pre-W2
 *     `{userId}` reset, always refused.
 * A process that keeps its portal state in memory (`PORTAL_USE_REDIS` false) never
 * has any of these: they would not have survived its restart.
 *
 * Every value refused because the API did not write it is audited
 * (`portal.auth.capability.refused`, no account named).
 *
 * W4 (Sign in with Microsoft, plan Task 7): an invite can also be accepted
 * through Microsoft. The OIDC start PEEKS the invite (no consume), its state
 * carries only the token's sha256, and the callback consumes by that hash and
 * validates with `{ requirePasswordMethod: false }`.
 */
import { createHash } from 'crypto';
import { nanoid } from 'nanoid';
import type Redis from 'ioredis';
import { eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { organizations, portalUsers } from '../../db/schema';
import { getRedis } from '../../services/redis';
import { createMailLink, peekMailLink, takeMailLink, type MailClaim, type MailLinkRead } from '../../services/mailLinks/store';
import { openServerSealedGrant, sealServerSealedGrant, takeStoredGrant, type ServerSealedGrantPurpose, type ServerSealedGrantRefusal } from '../../services/serverSealedGrant';
import { unsealedInvitesRefused } from '../../services/cachedInviteSealingState';
import { createAuditLogAsync } from '../../services/auditService';
import { ANONYMOUS_ACTOR_ID } from '../../services/auditEvents';
import { runOutsideAuditRequestTracking } from '../../services/auditRequestTracking';
import { getActiveOrgTenant } from '../../services/tenantStatus';
import { isPasswordEligible } from '../../services/portalAccountState';
import { portalUserHasIdentitySql } from '../../services/portalUserIdentities';
import { PORTAL_REDIS_KEYS, PORTAL_USE_REDIS } from './schemas';
import { luaGetDel, normalizeEmail } from './helpers';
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

/** Where an earlier version kept a token: this key first, then its sealed form (`takeStoredGrant`). */
const redisKey = (purpose: PortalCapabilityPurpose, tokenHash: string): string =>
  purpose === 'invite' ? PORTAL_REDIS_KEYS.inviteToken(tokenHash) : PORTAL_REDIS_KEYS.resetToken(tokenHash);

const linkPurpose = (purpose: PortalCapabilityPurpose) =>
  purpose === 'invite' ? 'portal_invite' as const : 'portal_password_reset' as const;

/** Null when the link is not there: only then is an earlier version's store asked. */
function fromLink(
  purpose: PortalCapabilityPurpose,
  link: MailLinkRead,
  door: CapabilityDoor,
  meta: CapabilityRequestMeta,
): { capability: ConsumedCapability | null } | null {
  if (link.status === 'missing') return null;
  return { capability: link.status === 'ok' ? shapeCapability(purpose, link.claims) : refuseUnverified(purpose, 'signature', door, meta) };
}

/** The shared Lua GET+DEL (./helpers `luaGetDel`): exactly one concurrent consumer sees the value. */
async function consumeFromRedis(redis: Redis, key: string): Promise<string | null> {
  return luaGetDel(redis, key);
}

const capabilityClaims = (p: Omit<PortalCapabilityPayload, 'v'>): PortalCapabilityPayload => ({
  v: 2,
  purpose: p.purpose,
  portalUserId: p.portalUserId,
  orgId: p.orgId,
  email: normalizeEmail(p.email),
  authEpoch: p.authEpoch,
});

/** What a portal password-reset link proves. */
export const portalResetClaims = (p: Omit<PortalCapabilityPayload, 'v' | 'purpose'>): PortalCapabilityPayload =>
  capabilityClaims({ ...p, purpose: 'reset' });

const capabilitySubject = (p: Omit<PortalCapabilityPayload, 'v'>) => (p.purpose === 'invite'
  ? { purpose: 'portal_invite' as const, portalUserId: p.portalUserId }
  : { purpose: 'portal_password_reset' as const, address: p.email });

/**
 * Make a token the caller hands over itself, without a mail, and return it (the
 * only copy; its sha256 is stored). Throws when it cannot be stored.
 */
export async function issuePortalCapabilityToken(p: Omit<PortalCapabilityPayload, 'v'>): Promise<string> {
  const token = nanoid(48);
  await createMailLink({ subject: capabilitySubject(p), claims: { ...capabilityClaims(p) }, token, delivery: 'caller' });
  return token;
}

/**
 * Make an invitation the caller mails now. It then settles `claim`
 * (services/mailLinks). Runs in the caller's transaction when there is one: the
 * invited login may not be committed yet. Once that has committed, the mail link
 * pass sends a new one if the caller never settles. `mail`: what the mail says
 * besides the link.
 */
export async function issuePortalInvite(
  p: Omit<PortalCapabilityPayload, 'v' | 'purpose'>,
  mail: Record<string, unknown>,
): Promise<{ token: string; claim: MailClaim }> {
  const token = nanoid(48);
  const invite = { ...p, purpose: 'invite' as const };
  const claim = await createMailLink({ subject: capabilitySubject(invite), claims: { ...capabilityClaims(invite) }, mail, token, delivery: 'mail' });
  return { token, claim };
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
 * Something is stored for the token but the API did not write it for that token
 * (or, for an invite once unsealed invites are no longer honoured, it is not
 * sealed at all). Refused like an unknown token, and audited. The value names no
 * account the audit row could trust, so that row carries none.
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

/** The invite a stored invitation stands for, or null when it holds none. */
export function shapePortalInvite(claims: Record<string, unknown> | null): Extract<ConsumedCapability, { format: 'v2' }> | null {
  const shaped = shapeCapability('invite', claims);
  return shaped?.format === 'v2' ? shaped : null;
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
 * unknown, expired, already-used or malformed token, and for a payload whose
 * purpose differs from the one requested (still burned).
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
 * A value that is not a lowercase sha256 hex digest names no token and touches
 * nothing.
 */
export async function consumePortalCapabilityTokenByHash(
  purpose: PortalCapabilityPurpose,
  tokenHash: string,
  meta: CapabilityRequestMeta = {},
): Promise<ConsumedCapability | null> {
  if (!SHA256_HEX.test(tokenHash)) return null;
  const link = fromLink(purpose, await takeMailLink(linkPurpose(purpose), tokenHash), 'consume', meta);
  if (link) return link.capability;
  const redis = PORTAL_USE_REDIS ? getRedis() : null;
  if (!redis) return null;
  const found = await takeStoredGrant((key) => consumeFromRedis(redis, key), redisKey(purpose, tokenHash));
  return parseCapability(purpose, found, 'consume', meta);
}

/**
 * Read the token for `purpose` WITHOUT consuming it (W4): the Microsoft invite
 * start and the invite-methods lookup must leave the token for the callback
 * (or the password accept) that later consumes it. Null for an unknown,
 * expired or malformed token. A peek is never authority on its own: whatever it
 * allows is re-checked at consume.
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
  const link = fromLink(purpose, await peekMailLink(linkPurpose(purpose), tokenHash), 'peek', meta);
  if (link) return link.capability;
  const redis = PORTAL_USE_REDIS ? getRedis() : null;
  if (!redis) return null;
  const found = await takeStoredGrant((key) => redis.get(key), redisKey(purpose, tokenHash));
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
 * Kept in `mail_links` like invites and resets. A link of an earlier version is in
 * Redis, sealed by the API (serverSealedGrant, purpose `portal-self-register`) and
 * bound to its own storage key, and works for the rest of its 30 minutes.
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

/** What a self-registration link proves. The worker stores it with the token's hash. */
export function portalSelfRegistrationClaims(p: Omit<PortalSelfRegistrationPayload, 'v' | 'purpose'>): PortalSelfRegistrationPayload {
  return {
    v: 2,
    purpose: 'self_register',
    orgId: p.orgId,
    email: normalizeEmail(p.email),
    name: p.name,
    domain: p.domain.trim().toLowerCase(),
    policyFingerprint: p.policyFingerprint,
  };
}

function rejectSelfRegistration(reason: ServerSealedGrantRefusal | 'version' | 'purpose' | 'shape'): null {
  console.warn('[portal] capability token payload rejected', { purpose: 'self_register', reason });
  return null;
}

const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function shapeSelfRegistration(p: Record<string, unknown>): PortalSelfRegistrationPayload | null {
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
 * concurrent callers exactly one gets the payload. Null for an unknown, expired,
 * already-used or malformed token (a malformed stored payload is still burned).
 */
export async function consumePortalSelfRegistrationToken(rawToken: string): Promise<PortalSelfRegistrationPayload | null> {
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const link = await takeMailLink('portal_self_register', tokenHash);
  if (link.status === 'ok') return shapeSelfRegistration(link.claims);
  if (link.status === 'refused') return rejectSelfRegistration('signature');

  const redis = PORTAL_USE_REDIS ? getRedis() : null;
  if (!redis) return null;
  const key = PORTAL_REDIS_KEYS.selfRegisterToken(tokenHash);
  const raw = await consumeFromRedis(redis, key);
  if (!raw) return null;
  const opened = openServerSealedGrant('portal-self-register', key, raw);
  return opened.ok ? shapeSelfRegistration(opened.claims) : rejectSelfRegistration(opened.reason);
}

export const __testOnly = { consumeFromRedis };
