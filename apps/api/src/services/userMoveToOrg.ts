/**
 * Move a partner team member into one of the partner's organizations
 * (#12683, spec `docs/superpowers/specs/security-auth/2026-11-28-partner-managed-org-members-design.md`,
 * D6). The route (`routes/userMoveToOrg.ts`) runs the pre-checks and the
 * step-up validation; this module holds the reads both the pre-checks and the
 * locked re-check use, and the transaction.
 *
 * Everything here reads through SYSTEM context: the caller's RLS context would
 * hide memberships in suspended orgs and the target's `users` row when it is
 * homed elsewhere (F13, F19a). Tenant safety comes from pinning every read and
 * write to the target's `user_id` and the caller's own partner.
 */
import { and, asc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { ERROR_CODES } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import {
  apiKeys,
  organizations,
  organizationUsers,
  partnerServicePrincipals,
  partnerUsers,
  ssoProviders,
  tickets,
  users,
} from '../db/schema';
import { advanceUserEpochs, revokeAllRefreshFamilies } from './authLifecycle';
import { consumeStepUpGrant, type StepUpGrantBinding } from './mfaStepUpGrant';
import { resolveDelegatedSiteIds } from './organizationMembershipDelegation';
import { actorAssuranceHolds } from './stepUpActorAssurance';
import { revalidateTicketAssignee } from './ticketService';
import type { AuthContext } from '../middleware/auth';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<typeof db, 'select'>;

/** Where a refusal came from, recorded on the refused row (D7). */
export type MoveRefusalPhase = 'precheck' | 'locked';

/**
 * A refused move. `reason` is the stable value the refused audit row records;
 * `code` is the `ERROR_CODES` value the response carries.
 */
export class UserMoveRefusedError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    readonly reason: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const refuse = {
  self: () => new UserMoveRefusedError(403, ERROR_CODES.USER_MOVE_SELF, 'self', 'You cannot move yourself'),
  targetNotFound: () => new UserMoveRefusedError(404, ERROR_CODES.NOT_FOUND, 'target_not_found', 'User not found'),
  platformAdmin: () => new UserMoveRefusedError(
    403, ERROR_CODES.USER_MOVE_PLATFORM_ADMIN, 'platform_admin', 'A platform administrator cannot be moved into an organization',
  ),
  // Refusal 4: no ids. The same answer covers a membership in another
  // partner's organization, as the outside-scope guard answers it (F13b).
  otherPartner: () => new UserMoveRefusedError(
    409, ERROR_CODES.USER_MOVE_OTHER_PARTNER, 'other_partner', 'This person also belongs to another partner and cannot be moved',
  ),
  partnerMismatch: () => new UserMoveRefusedError(
    409, ERROR_CODES.USER_MOVE_PARTNER_MISMATCH, 'partner_mismatch', 'This account is homed under another partner and cannot be moved',
  ),
  orgMember: (orgIds: string[]) => new UserMoveRefusedError(
    409, ERROR_CODES.USER_MOVE_HAS_ORG_MEMBERSHIP, 'organization_member',
    'This person is already a member of an organization and cannot be moved', { orgIds },
  ),
  ownsPrincipals: (principals: Array<{ id: string; name: string }>) => new UserMoveRefusedError(
    409, ERROR_CODES.USER_MOVE_OWNS_SERVICE_PRINCIPALS, 'owns_service_principals',
    'This person owns active partner service principals; disable them first', { servicePrincipals: principals },
  ),
  notActive: () => new UserMoveRefusedError(
    409, ERROR_CODES.USER_MOVE_NOT_ACTIVE, 'not_active', 'Only an active account can be moved',
  ),
  noSignIn: () => new UserMoveRefusedError(
    409, ERROR_CODES.USER_MOVE_NO_SIGN_IN, 'no_sign_in',
    'This person has no password and the organization has no active SSO provider, so they could not sign in after the move',
  ),
  outranked: (message: string) => new UserMoveRefusedError(403, ERROR_CODES.USER_MOVE_OUTRANKED, 'rank', message),
  orgNotFound: () => new UserMoveRefusedError(404, ERROR_CODES.NOT_FOUND, 'org_not_found', 'Organization not found'),
  roleInvalid: () => new UserMoveRefusedError(400, ERROR_CODES.VALIDATION_FAILED, 'role_invalid', 'Invalid role for this organization'),
  roleAboveCeiling: (message: string) => new UserMoveRefusedError(403, ERROR_CODES.ACCESS_DENIED, 'role_above_ceiling', message),
  sitesEmpty: () => new UserMoveRefusedError(
    400, ERROR_CODES.VALIDATION_FAILED, 'sites_invalid', 'siteIds must not be empty; omit it for access to every site',
  ),
  sitesInvalid: (message: string) => new UserMoveRefusedError(400, ERROR_CODES.VALIDATION_FAILED, 'sites_invalid', message),
  stepUp: () => new UserMoveRefusedError(403, 'STEP_UP_REQUIRED', 'step_up_refused', 'Step-up required'),
  orgUnavailable: () => new UserMoveRefusedError(
    409, ERROR_CODES.CONFLICT, 'org_unavailable', 'The organization is not active; it cannot receive members now',
  ),
  changed: () => new UserMoveRefusedError(
    409, ERROR_CODES.CONFLICT, 'changed', 'This person or your own access changed while the request ran; retry',
  ),
  busy: () => new UserMoveRefusedError(
    409, ERROR_CODES.CONFLICT, 'busy', 'Another change to this person is in progress; retry in a moment',
  ),
};

/** The target's membership in the caller's partner, for refusal 2 and the rank check. */
export async function readTargetPartnerMembership(
  reader: Reader,
  input: { userId: string; partnerId: string },
): Promise<{ roleId: string } | null> {
  const [row] = await reader
    .select({ roleId: partnerUsers.roleId })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, input.userId), eq(partnerUsers.partnerId, input.partnerId)))
    .limit(1);
  return row ?? null;
}

interface TargetAccount {
  status: string;
  partnerId: string;
  isPlatformAdmin: boolean;
  hasPassword: boolean;
}

/**
 * Refusals 3 to 9 against one account, in the spec's order. `account` is the
 * target's `users` row: read plainly by the pre-checks, under `FOR UPDATE` by
 * the transaction. Membership and principal reads are pinned to the target's
 * id; the org list in refusal 6 names only orgs of the caller's partner.
 */
export async function assertMoveTargetEligible(
  reader: Reader,
  account: TargetAccount,
  input: { userId: string; partnerId: string; orgId: string },
): Promise<void> {
  if (account.isPlatformAdmin) throw refuse.platformAdmin();

  const [otherPartner] = await reader
    .select({ id: partnerUsers.id })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, input.userId), ne(partnerUsers.partnerId, input.partnerId)))
    .limit(1);
  if (otherPartner) throw refuse.otherPartner();

  if (account.partnerId !== input.partnerId) throw refuse.partnerMismatch();

  const memberships = await reader
    .select({ orgId: organizationUsers.orgId, orgPartnerId: organizations.partnerId })
    .from(organizationUsers)
    .innerJoin(organizations, eq(organizations.id, organizationUsers.orgId))
    .where(eq(organizationUsers.userId, input.userId));
  if (memberships.some((m) => m.orgPartnerId !== input.partnerId)) throw refuse.otherPartner();
  if (memberships.length > 0) {
    throw refuse.orgMember([...new Set(memberships.map((m) => m.orgId))].sort());
  }

  const principals = await reader
    .select({ id: partnerServicePrincipals.id, name: partnerServicePrincipals.name })
    .from(partnerServicePrincipals)
    .where(and(
      eq(partnerServicePrincipals.createdBy, input.userId),
      eq(partnerServicePrincipals.partnerId, input.partnerId),
      eq(partnerServicePrincipals.status, 'active'),
    ))
    .orderBy(asc(partnerServicePrincipals.name));
  if (principals.length > 0) throw refuse.ownsPrincipals(principals);

  if (account.status !== 'active') throw refuse.notActive();

  if (!account.hasPassword) {
    // Only an org of the caller's partner is read: refusal 9 runs before the
    // org is checked (refusal 11), so an org of another tenant must answer
    // the same whatever its sign-in configuration.
    const [provider] = await reader
      .select({ id: ssoProviders.id })
      .from(ssoProviders)
      .innerJoin(organizations, eq(organizations.id, ssoProviders.orgId))
      .where(and(
        eq(ssoProviders.orgId, input.orgId),
        eq(organizations.partnerId, input.partnerId),
        eq(ssoProviders.status, 'active'),
      ))
      .limit(1);
    if (!provider) throw refuse.noSignIn();
  }
}

/** The target's `users` row as the eligibility check reads it (pre-checks, no lock). */
export async function readTargetAccount(reader: Reader, userId: string): Promise<TargetAccount | null> {
  const [row] = await reader
    .select({
      status: users.status,
      partnerId: users.partnerId,
      isPlatformAdmin: users.isPlatformAdmin,
      hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

export interface MoveToOrgInput {
  caller: { userId: string; partnerId: string; roleId: string };
  /** The caller's auth, for the step-up actor check (token epochs). */
  auth: Pick<AuthContext, 'token'>;
  userId: string;
  orgId: string;
  roleId: string;
  /** Omitted: every site. Never empty (refused before this call). */
  siteIds?: string[];
  /** The target's partner role the rank check used. */
  checkedTargetRoleId: string;
  stepUp: { grantId: string; binding: StepUpGrantBinding; consumption: { consumed: boolean } } | null;
}

export interface MoveToOrgResult {
  siteIds: string[] | null;
  previousPartnerRoleId: string;
  previousOrgAccess: string;
  previousOrgIds: string[] | null;
  previousUsersOrgId: string | null;
  revokedApiKeys: Array<{ id: string; orgId: string; name: string; keyPrefix: string }>;
  liveServicePrincipalKeys: Array<{ id: string; orgId: string; principalId: string | null; keyPrefix: string }>;
}

/**
 * Steps 1 to 10 of D6 in one transaction. The caller wraps it in system
 * context. Lock order (§5): both `partner_users` rows (lower `user_id`
 * first), both `users` rows (ascending id), `organizations` FOR SHARE, sites
 * FOR KEY SHARE, then the writes. Every refusal throws `UserMoveRefusedError`
 * and rolls the transaction back.
 */
export async function moveUserToOrgInTransaction(tx: Tx, input: MoveToOrgInput): Promise<MoveToOrgResult> {
  const { caller, userId, orgId } = input;

  // 1. Memberships first: two statements, one lock strength each.
  const lockTarget = () => tx
    .select({ roleId: partnerUsers.roleId, orgAccess: partnerUsers.orgAccess, orgIds: partnerUsers.orgIds })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, caller.partnerId)))
    .limit(1)
    .for('update');
  const lockCaller = () => tx
    .select({ roleId: partnerUsers.roleId, orgAccess: partnerUsers.orgAccess })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, caller.userId), eq(partnerUsers.partnerId, caller.partnerId)))
    .limit(1)
    .for('share');
  let targetMembership: Awaited<ReturnType<typeof lockTarget>>[number] | undefined;
  let callerMembership: Awaited<ReturnType<typeof lockCaller>>[number] | undefined;
  if (userId < caller.userId) {
    [targetMembership] = await lockTarget();
    [callerMembership] = await lockCaller();
  } else {
    [callerMembership] = await lockCaller();
    [targetMembership] = await lockTarget();
  }
  if (!callerMembership || callerMembership.orgAccess !== 'all' || callerMembership.roleId !== caller.roleId) {
    throw refuse.changed();
  }
  if (!targetMembership || targetMembership.roleId !== input.checkedTargetRoleId) throw refuse.changed();

  // 2. Then both `users` rows, ascending id.
  const accounts = await tx
    .select({
      id: users.id,
      status: users.status,
      partnerId: users.partnerId,
      orgId: users.orgId,
      isPlatformAdmin: users.isPlatformAdmin,
      hasPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
      authEpoch: users.authEpoch,
      mfaEpoch: users.mfaEpoch,
    })
    .from(users)
    .where(inArray(users.id, [caller.userId, userId]))
    .orderBy(asc(users.id))
    .for('update');
  const actor = accounts.find((a) => a.id === caller.userId);
  const target = accounts.find((a) => a.id === userId);
  if (!target) throw refuse.targetNotFound();
  if (input.stepUp) {
    if (!actorAssuranceHolds(actor, input.auth, input.stepUp.binding)) throw refuse.stepUp();
    if (!input.stepUp.consumption.consumed) {
      if (!(await consumeStepUpGrant(input.stepUp.grantId, input.stepUp.binding))) throw refuse.stepUp();
      input.stepUp.consumption.consumed = true;
    }
  } else if (actor?.status !== 'active') {
    throw refuse.changed();
  }

  // 3. Refusals 3 to 9 again, under the locks.
  await assertMoveTargetEligible(tx, target, { userId, partnerId: caller.partnerId, orgId });

  // 4. The target org, still of this partner and able to take members.
  const [org] = await tx
    .select({ partnerId: organizations.partnerId, status: organizations.status })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1)
    .for('share');
  if (!org || org.partnerId !== caller.partnerId) throw refuse.orgNotFound();
  if (org.status !== 'active' && org.status !== 'trial') throw refuse.orgUnavailable();

  // 5. Sites, FOR KEY SHARE, as the D4 invite does.
  let siteIds: string[] | null;
  try {
    siteIds = await resolveDelegatedSiteIds(tx, {
      inviterUserId: caller.userId,
      orgId,
      requestedSiteIds: input.siteIds,
      inviter: { kind: 'partner', userId: caller.userId, partnerId: caller.partnerId },
    });
  } catch (err) {
    if (err instanceof Error && 'status' in err && (err as { status: number }).status === 400) {
      throw refuse.sitesInvalid(err.message);
    }
    throw err;
  }

  // 6–8. The membership swap and the account repoint.
  await tx.insert(organizationUsers).values({
    orgId,
    userId,
    roleId: input.roleId,
    siteIds,
    deviceGroupIds: null,
  });
  await tx
    .delete(partnerUsers)
    .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, caller.partnerId)));
  await tx.update(users).set({ orgId }).where(eq(users.id, userId));
  await advanceUserEpochs(tx, userId, { auth: true });

  // 9. Sessions.
  await revokeAllRefreshFamilies(tx, userId, 'moved-to-org');

  // 10. Human API keys on every org of the caller's partner (the partner bound
  // is explicit: this runs in system context). Service-principal keys are
  // left alone; the org ones are listed for the audit (D6, D7).
  const partnerOrgIds = tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.partnerId, caller.partnerId));
  const revokedApiKeys = await tx
    .update(apiKeys)
    .set({ status: 'revoked', updatedAt: new Date() })
    .where(and(
      eq(apiKeys.createdBy, userId),
      eq(apiKeys.principalType, 'human'),
      ne(apiKeys.status, 'revoked'),
      inArray(apiKeys.orgId, partnerOrgIds),
    ))
    .returning({ id: apiKeys.id, orgId: apiKeys.orgId, name: apiKeys.name, keyPrefix: apiKeys.keyPrefix });
  const liveServicePrincipalKeys = await tx
    .select({ id: apiKeys.id, orgId: apiKeys.orgId, principalId: apiKeys.principalId, keyPrefix: apiKeys.keyPrefix })
    .from(apiKeys)
    .where(and(
      eq(apiKeys.createdBy, userId),
      ne(apiKeys.principalType, 'human'),
      eq(apiKeys.status, 'active'),
      inArray(apiKeys.orgId, partnerOrgIds),
    ))
    .orderBy(asc(apiKeys.id));

  return {
    siteIds,
    previousPartnerRoleId: targetMembership.roleId,
    previousOrgAccess: targetMembership.orgAccess,
    previousOrgIds: targetMembership.orgIds ?? null,
    previousUsersOrgId: target.orgId ?? null,
    revokedApiKeys: [...revokedApiKeys].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    liveServicePrincipalKeys,
  };
}

/**
 * After commit: clear the moved person's assignment on each open ticket of the
 * partner, outside the target org, that they can no longer work (F19c), as org
 * merge and device move-org do. `revalidateTicketAssignee` keeps an assignment
 * that is still eligible. Each ticket gets its own top-level transaction, so
 * one ticket's locks are gone before the next is touched. Best effort: a
 * failure is logged and the move stands. Returns how many tickets were
 * re-checked.
 */
export async function revalidateMovedUserTickets(
  userId: string,
  input: { partnerId: string; orgId: string; actorId: string },
): Promise<number> {
  try {
    const assigned = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .select({ id: tickets.id })
      .from(tickets)
      .where(and(
        eq(tickets.assignedTo, userId),
        ne(tickets.orgId, input.orgId),
        notInArray(tickets.status, ['resolved', 'closed']),
        inArray(
          tickets.orgId,
          db.select({ id: organizations.id }).from(organizations).where(eq(organizations.partnerId, input.partnerId)),
        ),
      ))
      .orderBy(asc(tickets.id))));
    for (const ticket of assigned) {
      try {
        // The system context opens the transaction; `db` inside it is that transaction.
        await runOutsideDbContext(() => withSystemDbAccessContext(() =>
          revalidateTicketAssignee(ticket.id, { kind: 'user', userId: input.actorId })));
      } catch (err) {
        console.error(`[users] Ticket assignee re-check failed after a move, ticket ${ticket.id}:`, err);
      }
    }
    return assigned.length;
  } catch (err) {
    console.error(`[users] Ticket assignee re-check failed after a move, user ${userId}:`, err);
    return 0;
  }
}
