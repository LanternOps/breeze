import type { TFunction } from 'i18next';
import { orgMemberFriendly } from '@/components/organizations/record/orgMemberRefusals';
import { useFullPartnerAccess } from '@/lib/fullPartnerAccess';
import { usePermissions } from '@/lib/permissions';

/**
 * Whether this session can move someone off the partner team into an
 * organization (`POST /users/:id/move-to-org`, #12683): access to every
 * organization, `users:invite` and `users:delete`. False while it is not known.
 */
export function useCanMoveToOrg(): boolean {
  const full = useFullPartnerAccess();
  const { can } = usePermissions();
  return full === true && can('users', 'invite') && can('users', 'delete');
}

/** What a `user_move_org` step-up grant is bound to. `siteIds` null: every site. */
export interface MoveToOrgResource {
  userId: string;
  orgId: string;
  roleId: string;
  siteIds: string[] | null;
}

/** The body the route takes, from the object the grant was minted for, so the two cannot differ. */
export function moveToOrgRequestBody(resource: MoveToOrgResource, stepUpGrant?: string) {
  return {
    orgId: resource.orgId,
    roleId: resource.roleId,
    // The route refuses an empty list; every site is no list.
    ...(resource.siteIds ? { siteIds: resource.siteIds } : {}),
    ...(stepUpGrant ? { stepUpGrant } : {}),
  };
}

/** The `settings:moveUserToOrg.refusals.*` key of each code the route answers with. */
export const MOVE_REFUSALS = {
  USER_MOVE_SELF: 'self',
  USER_MOVE_PLATFORM_ADMIN: 'platformAdmin',
  USER_MOVE_OTHER_PARTNER: 'otherPartner',
  USER_MOVE_PARTNER_MISMATCH: 'partnerMismatch',
  USER_MOVE_HAS_ORG_MEMBERSHIP: 'hasOrgMembership',
  USER_MOVE_OWNS_SERVICE_PRINCIPALS: 'ownsServicePrincipals',
  USER_MOVE_NOT_ACTIVE: 'notActive',
  USER_MOVE_NO_SIGN_IN: 'noSignIn',
  USER_MOVE_OUTRANKED: 'outranked',
  NOT_FOUND: 'notFound',
  VALIDATION_FAILED: 'choiceUnavailable',
  ACCESS_DENIED: 'roleAboveYours',
  CONFLICT: 'changed',
} as const;

/**
 * `runAction`'s `friendly` for the move. The gates ahead of the route (MFA, a
 * permission, full access) answer as they do for the organization's members.
 */
export function moveToOrgFriendly(t: TFunction) {
  const memberFriendly = orgMemberFriendly(t as TFunction<'organizations'>);
  return (code: string, message: string, body?: unknown): string | undefined =>
    Object.hasOwn(MOVE_REFUSALS, code)
      ? t(/* i18n-dynamic */ `settings:moveUserToOrg.refusals.${MOVE_REFUSALS[code as keyof typeof MOVE_REFUSALS]}`)
      : memberFriendly(code, message, body);
}
