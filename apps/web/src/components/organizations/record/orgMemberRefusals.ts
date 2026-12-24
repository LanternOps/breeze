import type { TFunction } from 'i18next';

/** The `orgRecord.users.refusals.*` keys. */
export type OrgMemberRefusal =
  | 'partnerMember'
  | 'otherOrgMember'
  | 'alreadyMember'
  | 'outsideAccess'
  | 'mfaRequired'
  | 'fullAccessRequired'
  | 'accessChanged'
  | 'memberChanged'
  | 'inviteChanged'
  | 'roleUnavailable'
  | 'roleAboveYours'
  | 'siteUnavailable'
  | 'permissionDenied'
  | 'memberGone'
  | 'orgUnavailable'
  | 'mfaNotEnrolled'
  | 'notInvited';

/** Refusals with a code of their own. */
const BY_CODE: Record<string, OrgMemberRefusal> = {
  PARTNER_MEMBER_USE_MOVE: 'partnerMember',
  MEMBER_OF_ANOTHER_ORG: 'otherOrgMember',
  MFA_REQUIRED: 'mfaRequired',
};

/**
 * Refusals that the API tells apart by their text only: they carry no `code`,
 * or one that several share (`CONFLICT`, `NOT_FOUND`). A text that changes on
 * the server is shown as the server wrote it; `orgMemberRefusals.test.ts` fails
 * first, because it reads these texts in the API source.
 */
export const REFUSAL_TEXTS: ReadonlyArray<readonly [text: string, refusal: OrgMemberRefusal]> = [
  ['User already exists in this scope', 'alreadyMember'],
  ['The account changed while the invite was being processed.', 'inviteChanged'],
  ['This user also has access outside this organization.', 'outsideAccess'],
  ['Full partner organization access required', 'fullAccessRequired'],
  ['Your access changed while this request ran; retry', 'accessChanged'],
  ['User membership changed; retry', 'memberChanged'],
  ['Invalid role for this scope', 'roleUnavailable'],
  ["Cannot resolve the invited user's role for this scope", 'roleUnavailable'],
  ['Custom roles with wildcard permissions cannot be assigned', 'roleUnavailable'],
  ['Cannot assign a role broader than caller permissions', 'roleAboveYours'],
  ['Cannot assign a role with permission not held by caller', 'roleAboveYours'],
  ['Every delegated site must belong to the organization', 'siteUnavailable'],
  ['Permission denied', 'permissionDenied'],
  ['User not found', 'memberGone'],
  ['Organization not found', 'orgUnavailable'],
  ['MFA is not enabled for this user', 'mfaNotEnrolled'],
  ['User is not in invited status', 'notInvited'],
];

export function classifyOrgMemberRefusal(code: string | undefined, text: string | undefined): OrgMemberRefusal | undefined {
  if (code && Object.hasOwn(BY_CODE, code)) return BY_CODE[code];
  return text ? REFUSAL_TEXTS.find(([start]) => text.startsWith(start))?.[1] : undefined;
}

/**
 * `runAction`'s `friendly` for the `/orgs/:orgId/users` writes: what each
 * refusal means for the partner member who acts, and what to do next. Undefined
 * for the rest, which keeps `runAction`'s own message.
 */
export function orgMemberFriendly(t: TFunction<'organizations'>) {
  return (code: string, _message: string, body?: unknown): string | undefined => {
    // `_message` may already be the translation of a shared code; the body has the server's text.
    const text = (body as { error?: unknown } | null | undefined)?.error;
    const refusal = classifyOrgMemberRefusal(code, typeof text === 'string' ? text : undefined);
    return refusal && t(/* i18n-dynamic */ `organizations:orgRecord.users.refusals.${refusal}`);
  };
}
