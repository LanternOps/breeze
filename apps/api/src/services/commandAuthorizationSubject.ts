/**
 * The requester captured on a queued command, re-checked at claim (#5137).
 *
 * A command may wait up to a week for an offline device. The route that queued
 * it checked the person's permission, organization and site once. The claim
 * already refuses a requester who is disabled or has left the tenant
 * (`requester_inactive`); it did not refuse one who stayed but lost the
 * permission, the organization or the site, except for the types that carry
 * their own re-check (`REQUESTER_CHECKED_BY_TYPE`).
 *
 * So `dispatchDeviceCommand` records on the row who asked and which permission
 * the command needs (`device_commands.authorization_subject`), and
 * `partitionClaimable` asks, in one statement for the whole batch, whether that
 * person holds it NOW for the device's organization and site.
 *
 * This module is the subject itself and the claim's half. Which commands get
 * one is commandAuthorizationCapture.ts. A row with none (NULL) keeps the claim
 * checks it had.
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
import { toRequesterPermissions } from './scriptRequesterAuthority';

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
  const raw = typeof row.requesters === 'string' ? (JSON.parse(row.requesters) as unknown) : row.requesters;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('requester check: the resolver declined to answer for the device\'s organization');
  }

  const requesters = new Map<string, { platformAdmin: boolean; memberships: UserPermissions[] }>();
  for (const [userId, value] of Object.entries(raw)) {
    const entry = value as { platformAdmin?: unknown; memberships?: unknown } | null;
    if (!entry || !Array.isArray(entry.memberships)) throw new Error('requester check: unreadable requester entry');
    const memberships = entry.memberships.map((membership) => {
      const permissions = toRequesterPermissions(membership, row.org_id);
      if (!permissions) throw new Error('requester check: unreadable membership');
      return permissions;
    });
    requesters.set(userId.toLowerCase(), { platformAdmin: entry.platformAdmin === true, memberships });
  }
  return { orgId: row.org_id, siteId: row.site_id, requesters };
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
 * The same question for a follow-up command the server pushes on its own, on
 * the strength of an earlier command's requester. The push claim does not read
 * the subject, so such a caller asks first. True when none was captured.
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
