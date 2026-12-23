/**
 * Invite and resend-invite, shared by `POST /users/invite` /
 * `POST /users/resend-invite` and the partner-side
 * `POST /orgs/:orgId/users/invite` / `.../:userId/resend-invite` (#12683
 * spec D4, D5). Moved out of `routes/users.ts`; the behaviour of the `/users`
 * routes is unchanged.
 */
import { randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { ERROR_CODES } from '@breeze/shared';
import { jsonError } from '../../lib/jsonError';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import { db, runOutsideDbContext, withSystemDbAccessContext, withDbTransaction } from '../../db';
import { users, partnerUsers, organizationUsers, organizations, partners } from '../../db/schema';
import { clearPermissionCache } from '../../services/permissions';
import { validateAssignableRole, assertCanManageTarget, type ScopeContext } from '../../services/roleAssignment';
import { getEmailService } from '../../services/email';
import { partnerEmailCustomFromSettings, type PartnerEmailCustom } from '../../services/emailTemplates/renderPartnerEmail';
import { getRedis } from '../../services';
import { INVITE_TOKEN_TTL_SECONDS } from '../auth/schemas';
import { issueStaffInviteGrant } from '../../services/staffInviteGrant';
import { resetAllFactorsAndInvalidate } from '../../services/mfaFactorReset';
import { assertNoMembershipOutsideScope, listAccountMemberships, MembershipOutsideScopeError } from '../../services/membershipOutsideScope';
import { getScopedUser } from '../../services/userDirectory';
import { resolveDelegatedSiteIds } from '../../services/organizationMembershipDelegation';
import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from '../../services/deviceGroupOwnership';
import { FullPartnerCallerChangedError } from '../../middleware/fullPartnerMembership';
import {
  lockAndVerifyScopedMembership,
  ScopedMembershipChangedError,
  writeUserAudit,
  type MemberManagementOptions,
} from './shared';

export type PartnerOrgAccess = 'all' | 'selected' | 'none';

/**
 * Restriction fields POST /users/invite accepts but cannot honour in the
 * caller's scope (#10315). Returns the 400 message, or null when none apply.
 *
 * - Partner scope: `partner_users` has no site or device-group axis — partner
 *   staff reach is `orgAccess`/`orgIds` only.
 * - Organization scope: `orgIds` is partner-only. `deviceGroupIds` would be
 *   stored on `organization_users` but nothing reads it for authorization, so
 *   the invitee would see every device group — reject until it is enforced.
 *   `siteIds` is enforced and stays allowed.
 */
function inviteRestrictionError(
  scope: ScopeContext['scope'],
  data: { orgIds?: string[]; siteIds?: string[]; deviceGroupIds?: string[] },
): string | null {
  if (scope === 'partner') {
    if (data.siteIds !== undefined) {
      return 'siteIds is only valid for organization scope; partner users are scoped with orgAccess/orgIds';
    }
    if (data.deviceGroupIds !== undefined) {
      return 'deviceGroupIds is only valid for organization scope; partner users are scoped with orgAccess/orgIds';
    }
  }
  if (scope === 'organization') {
    if (data.orgIds !== undefined) {
      return 'orgIds is only valid for partner scope';
    }
    if (data.deviceGroupIds !== undefined) {
      return 'deviceGroupIds restrictions are not supported yet; restrict the user with siteIds instead';
    }
  }
  return null;
}

/**
 * Shape rules for a partner membership's organization reach, shared by
 * POST /users/invite and POST /users/:id/org-access. Returns the value to
 * persist (org_ids deduplicated for 'selected', NULL otherwise) or the 400
 * message.
 */
export function normalizePartnerOrgAccess(
  orgAccess: PartnerOrgAccess,
  orgIds: string[] | undefined
): { ok: true; orgAccess: PartnerOrgAccess; orgIds: string[] | null } | { ok: false; error: string } {
  const ids = orgIds ?? [];
  if (orgAccess === 'selected' && ids.length === 0) {
    return { ok: false, error: 'orgIds required when orgAccess is selected' };
  }
  if (orgAccess !== 'selected' && ids.length > 0) {
    return { ok: false, error: 'orgIds can only be provided when orgAccess is selected' };
  }
  return { ok: true, orgAccess, orgIds: orgAccess === 'selected' ? [...new Set(ids)] : null };
}

/**
 * Write-time ownership check on a 'selected' org list. The ids are persisted
 * verbatim into partner_users.org_ids and become the member's organization
 * allowlist, so every one of them must be an organization of the CALLER's
 * partner. Downstream access resolution re-scopes by partner, but a foreign id
 * must never be stored in the first place (defense in depth + data integrity).
 * Absent and foreign ids get the same answer so the probe is not a
 * cross-partner existence oracle.
 *
 * Reach: this SELECT runs under the caller's own request DB context, so RLS
 * (`breeze_has_org_access(id)`) bounds it to the orgs the caller can see — for
 * the full-access partner member the `/users` router gate requires, that is every
 * active/trial, non-deleted org of the partner. A suspended or soft-deleted
 * in-partner org is therefore refused too. Deliberate: a caller cannot grant a
 * member an org the caller cannot see, and the failure mode is fail-closed. Do
 * NOT lift this probe into a system context to "fix" that.
 */
export async function allOrgsOwnedByPartner(partnerId: string, orgIds: string[]): Promise<boolean> {
  const ownedOrgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.partnerId, partnerId), inArray(organizations.id, orgIds)));
  const owned = new Set(ownedOrgs.map((o) => o.id));
  return orgIds.every((id) => owned.has(id));
}

/**
 * Thrown inside the invite transaction when a partner invite names a live
 * account that already belongs to a customer organization. Partner staff and
 * customer-organization members are kept as separate accounts: an account
 * holding both would be managed from the organization by admins who hold no
 * authority over its partner membership.
 */
class InviteeIsOrganizationMemberError extends Error {
  constructor() {
    super('This email belongs to a member of a customer organization and cannot also join the partner team. Invite a different address.');
  }
}

/** Thrown inside the invite transaction when the account is a member only of
 * tenants the caller cannot see. Answered like an email another tenant holds. */
class InviteeHeldElsewhereError extends Error {}

/** Thrown inside the invite transaction when the locked account row is a
 * removed account but the read before the factor sweep was not: the sweep was
 * skipped, so the row must not be reset now. The caller can retry. */
class InviteeAccountChangedError extends Error {
  constructor() {
    super('The account changed while the invite was being processed. Try again.');
  }
}

function buildInviteUrl(inviteToken: string): string {
  const appBaseUrl = (process.env.DASHBOARD_URL || process.env.PUBLIC_APP_URL || 'http://localhost:4321').replace(/\/$/, '');
  return `${appBaseUrl}/accept-invite?token=${encodeURIComponent(inviteToken)}`;
}

export async function generateInviteToken(userId: string): Promise<string | null> {
  const redis = getRedis();
  if (!redis) {
    console.warn('[UsersRoute] Redis unavailable; cannot generate invite token');
    return null;
  }

  try {
    // Revokes the user's previous invite, then stores the new one sealed by
    // the API (services/staffInviteGrant.ts).
    return await issueStaffInviteGrant(redis, userId);
  } catch (err) {
    console.error('[UsersRoute] Failed to store invite token in Redis:', err);
    return null;
  }
}

async function resolveInviteOrgName(scopeContext: ScopeContext): Promise<string | undefined> {
  if (scopeContext.scope !== 'organization') {
    return undefined;
  }

  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, scopeContext.orgId))
    .limit(1);

  return org?.name || undefined;
}

/**
 * The partner that owns the invite's scope: its name brands the email footer and
 * its saved `staff_invite` override (if any) replaces the default copy (#7468).
 * Best-effort: a lookup failure sends the default Breeze-branded email rather
 * than blocking the invite.
 */
async function resolveInvitePartnerBranding(
  scopeContext: ScopeContext,
): Promise<{ partnerName?: string; custom: PartnerEmailCustom | null }> {
  try {
    let partnerId: string | null = null;
    if (scopeContext.scope === 'partner') {
      partnerId = scopeContext.partnerId;
    } else {
      // Savepoint so a failed lookup rolls back and the request transaction survives (#11203).
      const [org] = await withDbTransaction(async () => db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, scopeContext.orgId))
        .limit(1));
      partnerId = org?.partnerId ?? null;
    }
    if (!partnerId) return { custom: null };
    // `partners` is forced-RLS and an org-scoped session has no accessible
    // partners, so read it in system context. Safe: the id is derived from the
    // verified auth scope above, never from request input.
    const [partner] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ name: partners.name, settings: partners.settings })
          .from(partners)
          .where(eq(partners.id, partnerId))
          .limit(1),
      ),
    );
    return {
      partnerName: partner?.name || undefined,
      custom: partnerEmailCustomFromSettings(partner?.settings, 'staff_invite'),
    };
  } catch (error) {
    console.error(
      `[UsersRoute] Failed to resolve partner branding for the staff invite email (scope=${scopeContext.scope}); sending the default Breeze template:`,
      error,
    );
    return { custom: null };
  }
}

async function sendInviteEmail(
  scopeContext: ScopeContext,
  invitee: { email: string; name: string },
  inviter: { name?: string; email?: string },
  inviteToken: string
): Promise<boolean> {
  const emailService = getEmailService();
  if (!emailService) {
    console.warn('[UsersRoute] Email service not configured; invite email was not sent');
    return false;
  }

  const orgName = await resolveInviteOrgName(scopeContext);
  const { partnerName, custom } = await resolveInvitePartnerBranding(scopeContext);
  const inviterName = inviter.name || inviter.email;

  try {
    await emailService.sendInvite({
      to: invitee.email,
      name: invitee.name,
      inviterName,
      orgName,
      inviteUrl: buildInviteUrl(inviteToken),
      partnerName,
      expiresDays: Math.round(INVITE_TOKEN_TTL_SECONDS / 86400),
      custom,
    });
    return true;
  } catch (error) {
    console.error(`[UsersRoute] Failed to send invite email to ${invitee.email}:`, error);
    return false;
  }
}

async function generateAndDeliverInvite(
  userId: string,
  scopeContext: ScopeContext,
  invitee: { email: string; name: string },
  inviter: { name?: string; email?: string }
): Promise<{ inviteEmailSent: boolean; inviteUrl?: string; warning?: string }> {
  return deliverInvite(scopeContext, invitee, inviter, await generateInviteToken(userId));
}

export async function deliverInvite(
  scopeContext: ScopeContext,
  invitee: { email: string; name: string },
  inviter: { name?: string; email?: string },
  inviteToken: string | null
): Promise<InviteDelivery> {
  if (!inviteToken) {
    return {
      inviteEmailSent: false,
      warning: 'Invite token could not be generated. Please resend the invite later.',
    };
  }

  const inviteEmailSent = await sendInviteEmail(scopeContext, invitee, inviter, inviteToken);

  return {
    inviteEmailSent,
    inviteUrl: inviteEmailSent ? undefined : buildInviteUrl(inviteToken),
  };
}

type InviteDelivery = { inviteEmailSent: boolean; inviteUrl?: string; warning?: string };

/**
 * The delivery fields a real invite would report in this deployment, for an
 * invite that sends nothing (an address another tenant holds). Same branches
 * as `deliverInvite`: no Redis gives the token warning, no email service gives
 * a link (built from a token of the real shape that nothing stores), and
 * otherwise the email counts as sent.
 */
function deliveryWithoutSending(): InviteDelivery {
  if (!getRedis()) {
    return { inviteEmailSent: false, warning: 'Invite token could not be generated. Please resend the invite later.' };
  }
  if (!getEmailService()) return { inviteEmailSent: false, inviteUrl: buildInviteUrl(nanoid(48)) };
  return { inviteEmailSent: true };
}

/** The 201 body of an invite. Every success answer, real or not, is built here. */
function inviteCreatedBody(
  invitee: { id: string; email: string; name: string; status: string },
  roleId: string,
  delivery: InviteDelivery,
) {
  return {
    id: invitee.id,
    email: invitee.email,
    name: invitee.name,
    status: invitee.status,
    roleId,
    inviteEmailSent: delivery.inviteEmailSent,
    inviteUrl: delivery.inviteUrl,
    warning: delivery.warning,
  };
}

/** Body of an invite, after the route's own schema. */
export interface InviteInput {
  email: string;
  name: string;
  roleId: string;
  orgAccess?: PartnerOrgAccess;
  orgIds?: string[];
  siteIds?: string[];
  deviceGroupIds?: string[];
}

export interface InviteOptions extends MemberManagementOptions {
  /**
   * Set by the partner-side org invite (D4): the full-partner member who
   * invites. Turns on the partner-inviter site branch and the two refusals
   * below.
   */
  partnerInviter?: { userId: string; partnerId: string };
}

type PartnerInviteRefusalCode = 'PARTNER_MEMBER_USE_MOVE' | 'MEMBER_OF_ANOTHER_ORG';

const PARTNER_INVITE_REFUSAL_MESSAGES: Record<PartnerInviteRefusalCode, string> = {
  PARTNER_MEMBER_USE_MOVE: 'This person is already on your team. Use Move to organization.',
  MEMBER_OF_ANOTHER_ORG: 'This person is already a member of another organization of your partner.',
};

/** Thrown inside the invite transaction for the D4 membership refusals. */
class PartnerInviteRefusedError extends Error {
  constructor(readonly code: PartnerInviteRefusalCode) {
    super(PARTNER_INVITE_REFUSAL_MESSAGES[code]);
  }
}

/**
 * D4 refusals for a partner-side org invite of an account that already
 * exists: a membership on the caller's partner team, or in another org of the
 * caller's partner (suspended orgs included). System context, pinned to the
 * account and the caller's partner, because the caller's RLS context hides
 * memberships in suspended orgs. Login prefers the partner membership and
 * picks one org membership arbitrarily, so a second membership would not
 * take effect.
 */
async function partnerInviteRefusal(
  userId: string,
  partnerId: string,
  orgId: string,
): Promise<PartnerInviteRefusalCode | null> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [partnerMembership] = await db
        .select({ id: partnerUsers.id })
        .from(partnerUsers)
        .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, partnerId)))
        .limit(1);
      if (partnerMembership) return 'PARTNER_MEMBER_USE_MOVE';
      const [otherOrgMembership] = await db
        .select({ id: organizationUsers.id })
        .from(organizationUsers)
        .innerJoin(organizations, eq(organizationUsers.orgId, organizations.id))
        .where(and(
          eq(organizationUsers.userId, userId),
          eq(organizations.partnerId, partnerId),
          ne(organizationUsers.orgId, orgId),
        ))
        .limit(1);
      return otherOrgMembership ? 'MEMBER_OF_ANOTHER_ORG' : null;
    })
  );
}

type InviteAuth = {
  user: { id: string; email?: string; name?: string };
  scope: string;
  partnerId: string | null;
  orgId: string | null;
};

export async function handleInvite(
  c: Context,
  auth: InviteAuth,
  scopeContext: ScopeContext,
  data: InviteInput,
  opts: InviteOptions,
) {
  const { partnerInviter } = opts;
  const partnerGroupIds = await findPartnerOwnedGroupIds(data.deviceGroupIds ?? []);
  if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);
  const partnerOrgAccess = scopeContext.scope === 'partner'
    ? normalizePartnerOrgAccess(data.orgAccess ?? 'none', data.orgIds)
    : null;
  if (partnerOrgAccess && !partnerOrgAccess.ok) {
    return c.json({ error: partnerOrgAccess.error }, 400);
  }

  if (scopeContext.scope === 'organization' && data.orgAccess) {
    return c.json({ error: 'orgAccess is only valid for partner scope' }, 400);
  }

  // #10315: a restriction the invite cannot store or enforce must be a 400,
  // never silently dropped — dropping it creates a user broader than the
  // caller asked for. Presence (even []) is rejected: an empty list is a
  // restriction to nothing, which is just as unenforceable.
  const restrictionError = inviteRestrictionError(scopeContext.scope, data);
  if (restrictionError) {
    return c.json({ error: restrictionError }, 400);
  }

  const role = await opts.resolveRole(data.roleId);
  if (!role) {
    return c.json({ error: 'Invalid role for this scope' }, 400);
  }
  const rolePermissionError = await validateAssignableRole(c, auth, role);
  if (rolePermissionError) {
    return c.json({ error: rolePermissionError }, 403);
  }

  // Every 'selected' org must belong to the caller's partner — see
  // allOrgsOwnedByPartner for the reach and fail-closed rationale.
  if (
    scopeContext.scope === 'partner' &&
    partnerOrgAccess?.ok &&
    partnerOrgAccess.orgIds &&
    !(await allOrgsOwnedByPartner(scopeContext.partnerId, partnerOrgAccess.orgIds))
  ) {
    return c.json({ error: 'One or more organizations are not part of your partner' }, 403);
  }

  const normalizedEmail = data.email.toLowerCase();

  // RMM-QA-166 (D9): a neutralized tombstone (disabled + no password) may still
  // carry factor rows — user_passkeys left by pre-fix neutralization or by the
  // 2026-06-18 backfill, a verified phone, a stale secret. The invite
  // transaction below runs in the caller's AMBIENT context, where a
  // user_passkeys DELETE silently matches zero rows under RLS (and the reset
  // service refuses to run). So sweep every factor through the system-context
  // composite BEFORE opening the invite transaction. Same visibility as the
  // in-tx lookup: both read `users` by email under the caller's context. A
  // concurrent invite can resurrect the account after this read, so the
  // composite rechecks the tombstone predicate under its user-row lock.
  const [tombstone] = await db
    .select({ id: users.id, status: users.status, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);
  // A disabled, passwordless account is a removed one only when it holds no
  // membership anywhere: a disabled SSO member looks the same and must stay
  // as it is. Read under a system context, so a membership the caller cannot
  // see still counts. An account with any membership keeps its factors, which
  // also covers every refusal of a partner-side org invite (D4).
  const membershipsOf = (userId: string) => runOutsideDbContext(() =>
    withSystemDbAccessContext(() => listAccountMemberships(db, userId))
  );
  const tombstoneMemberships = tombstone && tombstone.status === 'disabled' && tombstone.passwordHash === null
    ? await membershipsOf(tombstone.id)
    : null;
  const factorsSwept = Boolean(
    tombstone && tombstoneMemberships?.orgIds.length === 0 && tombstoneMemberships.partnerIds.length === 0
  );
  if (tombstone && factorsSwept) {
    await resetAllFactorsAndInvalidate(tombstone.id, 'invite-resurrect', { onlyIfTombstone: true });
  }

  // An invite for an email another tenant already holds answers exactly like
  // an invite for an unused email.
  //
  // `tombstone` above already told us whether this email is visible to the
  // CALLER's own tenant (the ambient RLS context hides a foreign row). If it
  // is not visible there, resolve — under a narrowly scoped SYSTEM probe —
  // whether the address is nonetheless claimed by a DIFFERENT tenant. Do
  // this BEFORE the insert: `users.email` is globally UNIQUE, so attempting
  // the insert for a foreign hit would 23505. Never insert for that case (no
  // cross-tenant "invited" row is created), and answer with the exact same
  // 201 success envelope a new invite returns, so the caller sees two
  // outcomes: 201 unused-or-foreign / 409 in-tenant (which the caller can
  // already see via their own tenant). The body comes from the same builder
  // as a real invite's, with a UUID id and the delivery fields this
  // deployment would report; no email is sent.
  const heldElsewhereResponse = () => c.json(
    inviteCreatedBody(
      { id: randomUUID(), email: normalizedEmail, name: data.name, status: 'invited' },
      data.roleId,
      deliveryWithoutSending(),
    ),
    201
  );
  const emailClaimedElsewhere = !tombstone && await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .limit(1);
      return !!row;
    })
  );

  if (emailClaimedElsewhere) {
    return heldElsewhereResponse();
  }

  const runInviteTransaction = () => db.transaction(async (tx) => {
    // D1: the partner-side caller's own membership, locked FOR SHARE and
    // re-read, before anything else in this transaction (spec §5).
    if (opts.lockCaller) await opts.lockCaller(tx);

    // The membership row is the authoritative live site ceiling. Lock and
    // re-read it inside the SAME transaction that creates the invitee link:
    // a request snapshot alone would let a concurrent scope reduction race
    // an unrestricted invitation. Partner invitations use their independent
    // full-partner gate above and do not carry an organization site axis.
    // A partner-side org invite has no inviter membership row in the org; its
    // sites are resolved below, after the invitee's row is locked (spec §5).
    const delegatedSiteIdsInput = scopeContext.scope === 'organization'
      ? {
          inviterUserId: auth.user.id,
          orgId: scopeContext.orgId,
          requestedSiteIds: data.siteIds,
          inviter: partnerInviter
            ? { kind: 'partner' as const, userId: partnerInviter.userId, partnerId: partnerInviter.partnerId }
            : undefined,
        }
      : null;
    let delegatedSiteIds = delegatedSiteIdsInput && !partnerInviter
      ? await resolveDelegatedSiteIds(tx, delegatedSiteIdsInput)
      : undefined;

    const [emailMatch] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);
    // Lock the account row and use the locked copy from here on: a removal
    // or another invite can change the row while this one waits. A membership
    // insert takes FOR KEY SHARE on it, so no membership can commit between
    // the checks below and this invite's own membership insert.
    const [existingUser] = emailMatch
      ? await tx.select().from(users).where(eq(users.id, emailMatch.id)).limit(1).for('update')
      : [];

    if (partnerInviter && scopeContext.scope === 'organization') {
      if (existingUser) {
        // Read its memberships under a system context pinned to this user and
        // the caller's partner: the caller's RLS hides memberships in
        // suspended orgs. Two invites of the same person into two orgs
        // serialize on the lock above, and the second sees the first's
        // membership (D4).
        const refusal = await partnerInviteRefusal(existingUser.id, partnerInviter.partnerId, scopeContext.orgId);
        if (refusal) throw new PartnerInviteRefusedError(refusal);
      }
      delegatedSiteIds = await resolveDelegatedSiteIds(tx, delegatedSiteIdsInput!);
    }

    let user = existingUser;

    // Resolve the invited user's primary tenancy from the caller's scope.
    // Partner admins inviting → partner-level staff (partner_id set, org_id
    // NULL). Org admins inviting → member of that org (partner_id inherited
    // from the org's owning partner, org_id set to the caller's org).
    const resolveInviteTenancy = async (): Promise<{ partnerId: string; orgId: string | null }> => {
      if (scopeContext.scope === 'partner') {
        return { partnerId: scopeContext.partnerId, orgId: null };
      }
      const [scopeOrg] = await tx
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, scopeContext.orgId))
        .limit(1);
      if (!scopeOrg) {
        throw new HTTPException(500, { message: 'Scope org not found' });
      }
      return { partnerId: scopeOrg.partnerId, orgId: scopeContext.orgId };
    };

    if (!user) {
      const tenancy = await resolveInviteTenancy();
      const [created] = await tx
        .insert(users)
        .values({
          partnerId: tenancy.partnerId,
          orgId: tenancy.orgId,
          email: normalizedEmail,
          name: data.name,
          status: 'invited'
        })
        .returning();

      user = created;
    } else if (user.status === 'disabled' && user.passwordHash === null) {
      // Resurrect a neutralized tombstone (#1367): a prior delete (or the
      // backfill migration) left this email as a disabled, password-less,
      // membership-less row. Reset it to a clean invited state so the new
      // invitee can set a password via the magic link (accept-invite requires
      // status='invited'), and re-home it under the inviting scope. We touch
      // ONLY tombstones (disabled + no password + no membership) — an active
      // multi-membership user being added to another scope keeps their
      // credentials untouched, and an existing member is left as it is.
      // Factor rows (incl. passkeys) were already swept by the pre-flight
      // above (RMM-QA-166). The row is locked above.
      const { orgIds, partnerIds } = await membershipsOf(user.id);
      if (scopeContext.scope === 'partner' && orgIds.length > 0) {
        throw new InviteeIsOrganizationMemberError();
      }
      if (scopeContext.scope === 'partner'
        ? partnerIds.includes(scopeContext.partnerId)
        : orgIds.includes(scopeContext.orgId)) {
        return { user, linkCreated: false, delegatedSiteIds };
      }
      if (orgIds.length > 0 || partnerIds.length > 0) {
        throw new InviteeHeldElsewhereError();
      }
      // Removed while this invite waited on the lock: the factor sweep was
      // skipped for it, so the row is not reset with factors still on it.
      if (!factorsSwept) throw new InviteeAccountChangedError();
      const tenancy = await resolveInviteTenancy();
      const [reset] = await tx
        .update(users)
        .set({
          name: data.name,
          status: 'invited',
          passwordHash: null,
          partnerId: tenancy.partnerId,
          orgId: tenancy.orgId,
          disabledReason: null,
          mfaEnabled: false,
          mfaSecret: null,
          mfaMethod: null,
          mfaRecoveryCodes: null,
          phoneNumber: null,
          phoneVerified: false,
          // The invitee is a new holder of this row: nothing the previous
          // holder proved or was granted carries over. Platform-admin is
          // granted only by the startup bootstrap, to an eligible account.
          isPlatformAdmin: false,
          emailVerifiedAt: null,
          updatedAt: new Date()
        })
        .where(eq(users.id, user.id))
        .returning();

      user = reset;
    }

    if (!user) {
      throw new HTTPException(500, { message: 'Failed to create user' });
    }

    if (scopeContext.scope === 'partner') {
      const [existingLink] = await tx
        .select({ id: partnerUsers.id })
        .from(partnerUsers)
        .where(and(eq(partnerUsers.partnerId, scopeContext.partnerId), eq(partnerUsers.userId, user.id)))
        .limit(1);

      if (existingLink) {
        return { user, linkCreated: false, delegatedSiteIds };
      }

      // An existing live account (neither newly created nor a resurrected
      // tombstone, both of which are homed at the partner with no
      // membership) must not be a customer-organization member. `users.org_id`
      // marks an organization-homed account even where RLS would hide the
      // membership row.
      if (user === existingUser) {
        // The account row is locked above, so no organization membership can
        // commit between this check and the partner membership insert.
        const [orgMembership] = await tx
          .select({ id: organizationUsers.id })
          .from(organizationUsers)
          .where(eq(organizationUsers.userId, user.id))
          .limit(1);
        if (user.orgId !== null || orgMembership) {
          throw new InviteeIsOrganizationMemberError();
        }
      }

      const [link] = await tx
        .insert(partnerUsers)
        .values({
          partnerId: scopeContext.partnerId,
          userId: user.id,
          roleId: data.roleId,
          orgAccess: partnerOrgAccess?.ok ? partnerOrgAccess.orgAccess : 'none',
          orgIds: partnerOrgAccess?.ok ? partnerOrgAccess.orgIds : null
        })
        .returning();

      return { user, linkCreated: true, link, delegatedSiteIds };
    }

    const [existingLink] = await tx
      .select({ id: organizationUsers.id })
      .from(organizationUsers)
      .where(and(eq(organizationUsers.orgId, scopeContext.orgId), eq(organizationUsers.userId, user.id)))
      .limit(1);

    if (existingLink) {
      return { user, linkCreated: false, delegatedSiteIds };
    }

    const [link] = await tx
      .insert(organizationUsers)
      .values({
        orgId: scopeContext.orgId,
        userId: user.id,
        roleId: data.roleId,
        siteIds: delegatedSiteIds,
        // Always unrestricted: deviceGroupIds is rejected up front (#10315)
        // because no authorization path reads this column yet.
        deviceGroupIds: null
      })
      .returning();

    return { user, linkCreated: true, link, delegatedSiteIds };
  });

  let result: Awaited<ReturnType<typeof runInviteTransaction>>;
  try {
    result = await runInviteTransaction();
  } catch (err) {
    if (err instanceof InviteeIsOrganizationMemberError) {
      return jsonError(c, 409, ERROR_CODES.CONFLICT, err.message);
    }
    if (err instanceof InviteeHeldElsewhereError) return heldElsewhereResponse();
    if (err instanceof InviteeAccountChangedError) {
      return jsonError(c, 409, ERROR_CODES.CONFLICT, err.message);
    }
    if (err instanceof PartnerInviteRefusedError) {
      return jsonError(c, 409, err.code, err.message);
    }
    if (err instanceof FullPartnerCallerChangedError) {
      return c.json({ error: err.message }, 409);
    }
    // Belt to the pre-check above: a concurrent invite from a foreign
    // tenant for the SAME email can still win the race between the probe
    // and this INSERT. Map that 23505 to the identical no-signal 201
    // envelope instead of letting it fall through to a distinguishing 500.
    if (isPgUniqueViolation(err, 'users_email_unique')) {
      return heldElsewhereResponse();
    }
    throw err;
  }

  if (!result.linkCreated) {
    return jsonError(c, 409, ERROR_CODES.CONFLICT, 'User already exists in this scope');
  }
  await clearPermissionCache(result.user.id);

  const invite = await generateAndDeliverInvite(
    result.user.id,
    scopeContext,
    { email: result.user.email, name: result.user.name },
    auth.user
  );

  writeUserAudit(c, auth, scopeContext, {
    action: 'user.invite',
    resourceId: result.user.id,
    resourceName: result.user.name,
    details: {
      invitedEmail: result.user.email,
      roleId: data.roleId,
      scope: scopeContext.scope,
      orgAccess: scopeContext.scope === 'partner' ? data.orgAccess ?? 'none' : undefined,
      orgIds: scopeContext.scope === 'partner' ? data.orgIds ?? [] : undefined,
      siteIds: scopeContext.scope === 'organization' ? result.delegatedSiteIds : undefined,
      deviceGroupIds: scopeContext.scope === 'organization' ? null : undefined,
      inviteEmailSent: invite.inviteEmailSent,
      ...opts.auditDetails,
    }
  });

  return c.json(inviteCreatedBody(result.user, data.roleId, invite), 201);
}

export async function handleResendInvite(
  c: Context,
  auth: InviteAuth,
  scopeContext: ScopeContext,
  userId: string,
  opts: MemberManagementOptions,
) {

  const record = await getScopedUser(userId, scopeContext);

  if (!record) {
    return jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found');
  }

  if (record.status !== 'invited') {
    return c.json({ error: 'User is not in invited status' }, 400);
  }

  // A resent link grants the pending membership's role and site access, so
  // the caller gets the same rank + scope check as other member management:
  // it must be able to assign that role and, when site-restricted, reach
  // every site the membership carries. A role that does not resolve in the
  // caller's scope is refused.
  const inviteRole = await opts.resolveRole(record.roleId);
  const inviteManageError = inviteRole
    ? await assertCanManageTarget(c, auth, scopeContext, {
        roleId: record.roleId,
        isSystem: record.roleIsSystem,
        siteIds: 'siteIds' in record ? record.siteIds : undefined,
      })
    : 'Cannot resolve the invited user\'s role for this scope';
  if (inviteManageError) {
    return c.json({ error: inviteManageError }, 403);
  }

  // Issue the new token while the membership row is locked and still
  // carries the role and site allowlist checked above. A concurrent change
  // takes the same row lock, so the check and the token issue are atomic.
  // System context for the FOR UPDATE, as in the MFA reset; the WHERE pins
  // the caller's own partner/org.
  let inviteToken: string | null;
  try {
    inviteToken = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db.transaction(async (tx) => {
          if (opts.lockCaller) await opts.lockCaller(tx);
          await lockAndVerifyScopedMembership(tx, record.id, scopeContext, record);
          // Accepting the link activates the whole account, including any
          // membership outside the caller's tenant.
          await assertNoMembershipOutsideScope(tx, record.id, scopeContext);
          return generateInviteToken(record.id);
        })
      )
    );
  } catch (err) {
    if (err instanceof ScopedMembershipChangedError) {
      return err.removed
        ? jsonError(c, 404, ERROR_CODES.NOT_FOUND, 'User not found')
        : c.json({ error: 'User membership changed; retry the resend' }, 409);
    }
    if (err instanceof MembershipOutsideScopeError) {
      return c.json({ error: err.message }, 403);
    }
    if (err instanceof FullPartnerCallerChangedError) {
      return c.json({ error: err.message }, 409);
    }
    throw err;
  }

  const invite = await deliverInvite(
    scopeContext,
    { email: record.email, name: record.name },
    auth.user,
    inviteToken
  );

  writeUserAudit(c, auth, scopeContext, {
    action: 'user.invite.resend',
    resourceId: record.id,
    resourceName: record.name,
    details: {
      invitedEmail: record.email,
      scope: scopeContext.scope,
      inviteEmailSent: invite.inviteEmailSent,
      ...opts.auditDetails,
    }
  });

  return c.json({
    success: true,
    inviteEmailSent: invite.inviteEmailSent,
    inviteUrl: invite.inviteUrl,
    warning: invite.warning,
  });
}
