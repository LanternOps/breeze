import type { User } from './UserList';

/**
 * One row of `GET /users` or `GET /orgs/:orgId/users` as `UserList` draws it.
 * Both answer the same shape (`listScopedUsers`), with `orgAccess` on partner
 * rows and `siteIds` on organization rows.
 */
export function toUserRow(u: Record<string, unknown>, formatLastLogin: (at: string | null) => string): User {
  return {
    id: u.id as string,
    name: (u.name as string) || '',
    email: (u.email as string) || '',
    role: (u.roleName as string) || '',
    roleId: u.roleId as string | undefined,
    status: (u.status as string) || '',
    lastLogin: formatLastLogin((u.lastLoginAt as string | null | undefined) || null),
    lastLoginAt: (u.lastLoginAt as string | null | undefined) ?? null,
    mfaEnabled: Boolean(u.mfaEnabled),
    mfaProtected: Boolean(u.mfaProtected ?? u.mfaEnabled),
    // #5690 — omitted entirely (undefined) on a legacy payload with no
    // mfaStatus field, so UserList hides the column rather than mislabel it.
    mfaStatus: u.mfaStatus as User['mfaStatus'],
    mfaEnrollmentDeadline: (u.mfaEnrollmentDeadline as string | null | undefined) ?? null,
    // #7034 — present only on partner-scope rows.
    orgAccess: u.orgAccess as User['orgAccess'],
    orgIds: (u.orgIds as string[] | null | undefined) ?? null,
    inviteMail: u.inviteMail as User['inviteMail'],
  };
}
