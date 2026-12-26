/**
 * The requester captured on a queued command, re-checked at claim (#5137).
 *
 * A command may wait up to a week for an offline device, and the person who
 * queued it may lose the permission, the organization or the site meanwhile.
 * So `dispatchDeviceCommand` records on the row who asked and which permission
 * the command needs (`device_commands.authorization_subject`), and
 * `partitionClaimable` asks, in one statement for the whole batch, whether that
 * person holds it NOW for the device's organization and site.
 *
 * This module is the subject itself and the claim's half. Which commands get
 * one is commandAuthorizationCapture.ts.
 *
 * WHAT IS STORED. One user id, a permission name and whether it was a partner
 * session. Never a token, a name or an address, and never a copy of what the
 * person held: a snapshot of a grant is what this check exists to stop trusting.
 *
 * Not `recoveryAuthorizationSubject.ts`: that one belongs to backup and
 * recovery work, stores a grant revision, resolves each principal with several
 * reads on a second connection, and denies on rules of its own.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { db } from '../db';
import { canAccessOrg, canAccessSite, hasPermission, type Permission, type UserPermissions } from './permissions';

/** `device_commands.result.reason` of a row cancelled by this check. */
export const AUTHORIZATION_REVOKED_REASON = 'authorization_revoked';

const subjectSchema = z.object({
  v: z.literal(1),
  kind: z.literal('user'),
  userId: z.string().guid(),
  permission: z.object({ resource: z.string().min(1), action: z.string().min(1) }),
  /** The session was a partner one. Absent: an organization or system session, or not known. */
  scope: z.literal('partner').optional(),
});

export type CommandAuthorizationSubject = z.infer<typeof subjectSchema>;

/** What a command's requester is re-checked on (commandAuthorizationCapture.ts). */
export type RequesterToRecheck = { permission: Permission; scope?: 'partner' };

export function authorizationSubjectFor(userId: string, requester: RequesterToRecheck): CommandAuthorizationSubject {
  const { permission, scope } = requester;
  return {
    v: 1, kind: 'user', userId, permission: { resource: permission.resource, action: permission.action }, ...(scope ? { scope } : {}),
  };
}

export type CommandAuthorizationSubjectReading =
  | { kind: 'none' }
  | { kind: 'subject'; subject: CommandAuthorizationSubject }
  /** Written by a later server, or damaged. Never read as "none". */
  | { kind: 'unreadable' };

export function readCommandAuthorizationSubject(raw: unknown): CommandAuthorizationSubjectReading {
  if (raw === null || raw === undefined) return { kind: 'none' };
  const parsed = subjectSchema.safeParse(raw);
  if (!parsed.success) return { kind: 'unreadable' };
  return { kind: 'subject', subject: { ...parsed.data, userId: parsed.data.userId.toLowerCase() } };
}

/**
 * The session scope a command's subject recorded, for a follow-up command
 * queued on the strength of it (`requesterScope` on the dispatch input).
 */
export function capturedSessionScope(raw: unknown): 'partner' | undefined {
  const reading = readCommandAuthorizationSubject(raw);
  return reading.kind === 'subject' ? reading.subject.scope : undefined;
}

/** What the requesters of one claim batch hold now, for the claiming device's organization and site. */
export type SubjectAuthorities = {
  orgId: string;
  siteId: string;
  /**
   * Only users bound to the device's tenant, and platform admins; anyone else
   * is absent. `platformAdmin`: and holds no membership in any tenant.
   */
  requesters: ReadonlyMap<string, { platformAdmin: boolean; memberships: UserPermissions[] }>;
};

type AuthorityJson = {
  scope?: unknown;
  roleId?: unknown;
  orgAccess?: unknown;
  allowedOrgIds?: unknown;
  allowedSiteIds?: unknown;
  permissions?: unknown;
};

function listOrUndefined(value: unknown): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  // A non-array value is passed through untouched so canAccessSite's
  // malformed-allowlist handling fails it closed (#6790) instead of it being
  // read as "unrestricted".
  return value as string[];
}

function isGrant(value: unknown): value is Permission {
  return !!value
    && typeof value === 'object'
    && typeof (value as Permission).resource === 'string'
    && typeof (value as Permission).action === 'string';
}

/**
 * Shapes the resolver's JSON into the `UserPermissions` that
 * `getUserPermissions(userId, { orgId, partnerId: users.partner_id })` builds
 * (same axis precedence, grants, org-access and site allowlists). Anything
 * unrecognised returns null; no caller treats that as authority.
 */
export function toRequesterPermissions(raw: unknown, orgId: string): UserPermissions | null {
  const value = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!value || typeof value !== 'object') return null;
  const authority = value as AuthorityJson;
  if (typeof authority.roleId !== 'string' || !Array.isArray(authority.permissions)) return null;

  const permissions = authority.permissions
    .filter(isGrant)
    .map((p) => ({ resource: p.resource, action: p.action }));

  if (authority.scope === 'organization') {
    return {
      permissions,
      partnerId: null,
      orgId,
      roleId: authority.roleId,
      scope: 'organization',
      allowedSiteIds: listOrUndefined(authority.allowedSiteIds),
    };
  }

  if (authority.scope === 'partner') {
    const { orgAccess } = authority;
    if (orgAccess !== 'all' && orgAccess !== 'selected' && orgAccess !== 'none') return null;
    return {
      permissions,
      partnerId: null,
      orgId,
      roleId: authority.roleId,
      scope: 'partner',
      orgAccess,
      allowedOrgIds: listOrUndefined(authority.allowedOrgIds),
    };
  }

  return null;
}

type SavepointReader = Pick<Parameters<Parameters<typeof db.transaction>[0]>[0], 'transaction'>;

/**
 * One statement, on the claim's own connection, for every requester in the
 * batch: `breeze_command_requester_memberships` (migration 2027-02-28-150000)
 * answers what the agent's organization-scoped context cannot read. Savepointed
 * like the claim's other resolver reads, so a SQL fault leaves the claim
 * transaction usable.
 *
 * An answer that cannot be used (no device row, the resolver declined, a shape
 * this code does not know) THROWS. The caller holds the rows: nothing here may
 * turn a fault into "this person holds nothing".
 */
export async function loadSubjectAuthorities(
  tx: SavepointReader,
  deviceId: string,
  userIds: readonly string[],
): Promise<SubjectAuthorities> {
  const ids = `{${[...new Set(userIds)].join(',')}}`;
  const rows = await tx.transaction(async (sp) => (await sp.execute(sql`
    SELECT d.org_id, d.site_id,
           public.breeze_command_requester_memberships(${ids}::uuid[], d.org_id) AS requesters
      FROM public.devices d
     WHERE d.id = ${deviceId}::uuid
  `)) as unknown as Array<{ org_id: string; site_id: string; requesters: unknown }>);
  const row = rows[0];
  if (!row) throw new Error('requester check: the device is not readable on the claim connection');
  return { orgId: row.org_id, siteId: row.site_id, requesters: parseRequesterMemberships(row.requesters, row.org_id) };
}

/**
 * `breeze_command_requester_memberships`' answer for one org, keyed by lower-case
 * user id. Throws on an answer it cannot use, for the reason above.
 */
export function parseRequesterMemberships(answer: unknown, orgId: string): SubjectAuthorities['requesters'] {
  const raw = typeof answer === 'string' ? (JSON.parse(answer) as unknown) : answer;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('requester check: the resolver declined to answer for the device\'s organization');
  }

  const requesters = new Map<string, { platformAdmin: boolean; memberships: UserPermissions[] }>();
  for (const [userId, value] of Object.entries(raw)) {
    const entry = value as { platformAdmin?: unknown; memberships?: unknown } | null;
    if (!entry || !Array.isArray(entry.memberships)) throw new Error('requester check: unreadable requester entry');
    const memberships = entry.memberships.map((membership) => {
      const permissions = toRequesterPermissions(membership, orgId);
      if (!permissions) throw new Error('requester check: unreadable membership');
      return permissions;
    });
    requesters.set(userId.toLowerCase(), { platformAdmin: entry.platformAdmin === true, memberships });
  }
  return requesters;
}

/**
 * The request-time rule, asked again: a membership of theirs grants the
 * permission, reaches the organization and reaches the site.
 *
 * WHICH membership. Sign-in gives someone with a partner role a partner
 * session, and that session is judged on the partner role alone. So a command
 * from a partner session is judged on it for as long as they have one, whatever
 * a second role in the organization grants; once they have left the partner,
 * their next session is an organization one. For any other session either role
 * may have been the one used, and one that grants it is enough.
 *
 * A platform admin with no membership anywhere is judged on the live flag, as
 * `getUserPermissions` judges their system session; with a membership in any
 * tenant they get no such session (#5071).
 */
export function subjectStillAuthorized(live: SubjectAuthorities, subject: CommandAuthorizationSubject): boolean {
  const requester = live.requesters.get(subject.userId);
  if (!requester) return false;
  if (requester.memberships.length === 0) return requester.platformAdmin;
  const partnerRole = subject.scope === 'partner' ? requester.memberships.filter((m) => m.scope === 'partner') : [];
  return (partnerRole.length > 0 ? partnerRole : requester.memberships).some((membership) =>
    hasPermission(membership, subject.permission.resource, subject.permission.action)
    && canAccessOrg(membership, live.orgId)
    && canAccessSite(membership, live.siteId));
}

/**
 * The same question for a follow-up command the server queues on its own, on
 * the strength of an earlier command's requester: such a caller asks before it
 * queues. True when none was captured.
 * Throws on a fault or a subject it cannot read: the caller must not take that
 * for an answer either way.
 */
export async function capturedRequesterStillAuthorized(
  tx: SavepointReader,
  deviceId: string,
  raw: unknown,
): Promise<boolean> {
  const reading = readCommandAuthorizationSubject(raw);
  if (reading.kind === 'none') return true;
  if (reading.kind === 'unreadable') throw new Error('unreadable device_commands.authorization_subject');
  return subjectStillAuthorized(await loadSubjectAuthorities(tx, deviceId, [reading.subject.userId]), reading.subject);
}
