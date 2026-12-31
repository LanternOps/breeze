/**
 * The ONE rule for "may a `script` command run on this requester's authority".
 *
 * Two stages ask it, and they must never disagree:
 *
 * - DELIVERY (`scriptCommandRevalidation.ts`): immediately before a queued
 *   `script` command is handed to the agent, the requester's live authority
 *   over the device is re-derived; a requester without it has the command
 *   cancelled as `scope_changed`.
 * - ADMISSION (#13624): before a script run writes any execution or command
 *   row (scriptExecution.ts, scriptDispatch.ts, dispatchDeviceCommand.ts and
 *   commandQueue.ts's executeCommand precheck). A request the delivery check would refuse is refused up front with
 *   `REQUESTER_NO_SCRIPT_AUTHORITY`, instead of being accepted and then
 *   cancelled. The motivating case is a platform admin with no partner or
 *   organization membership: system scope admits the request, but the
 *   resolvers below find no membership to derive authority from.
 *
 * The requester's membership and role grants are read through two SECURITY
 * DEFINER resolvers, `breeze_command_requester_authority` (migration
 * 2026-12-09-100000) and `breeze_command_requester_memberships` (migration
 * 2027-02-28-150000), not through `users` / `getUserPermissions` — see
 * `scriptCommandRevalidation.ts` for why the claim needs that, and
 * `loadRequesterScriptPermissions` for what each one answers. Each
 * returns NULL unless the CALLER's context has access to the device's org;
 * the claim runs under the agent's org context and admission runs under system
 * scope, so in both that condition holds and the answer depends only on the
 * requester: their binding to the org's tenant (same partner, or platform
 * admin) and their membership and role grants.
 */
import { eq, sql } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { users } from '../db/schema';
import { parseRequesterMemberships, toRequesterPermissions } from './commandAuthorizationSubject';
import type { CommandRevalidationReader } from './commandClaimEligibility';
import {
  canAccessOrg,
  canAccessSite,
  hasPermission,
  PERMISSIONS,
  type UserPermissions,
} from './permissions';

/** Stable machine code for the HTTP refusal (403). */
export const REQUESTER_NO_SCRIPT_AUTHORITY_CODE = 'REQUESTER_NO_SCRIPT_AUTHORITY';
/** Per-device admission / dispatch reason code for the same refusal. */
export const REQUESTER_NO_SCRIPT_AUTHORITY_REASON = 'requester_no_authority';
export const REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE =
  'Your account has no partner or organization membership that lets it run scripts on this device.';

/**
 * The requester's authority for one org: which membership they are judged on,
 * and what that membership grants and reaches.
 *
 * WHICH: the one `breeze_command_requester_authority` names (their role in the
 * org, else the role in their own partner), as `getUserPermissions` picks it.
 *
 * WHAT: `breeze_command_requester_memberships` adds two things to it, as every
 * request does (#14876): the permissions that role inherits, and the access of
 * a technician with selected organizations to a Quick Support org. Nothing else
 * is taken from it. It describes the memberships in the org's own tenant, which
 * for a platform admin need not be the one they are judged on, although a
 * built-in role can be the role of both.
 *
 * One statement, savepointed like `resolveRequesterActive` in
 * commandClaimEligibility.ts, so a failure leaves the claim transaction usable
 * and the caller can hold the row. A fault, or an answer that cannot be read,
 * propagates: it is never read as "no authority".
 */
export async function loadRequesterScriptPermissions(
  reader: CommandRevalidationReader,
  userId: string,
  orgId: string,
): Promise<UserPermissions | null> {
  const row = await reader.transaction(async (sp) => {
    const rows = (await sp.execute(sql`
      SELECT public.breeze_command_requester_authority(${userId}::uuid, ${orgId}::uuid) AS authority,
             public.breeze_command_requester_memberships(ARRAY[${userId}::uuid], ${orgId}::uuid) AS requesters,
             (SELECT o.type::text FROM public.organizations o WHERE o.id = ${orgId}::uuid) AS org_type
    `)) as unknown as Array<{ authority: unknown; requesters: unknown; org_type: string | null }>;
    return rows[0];
  });
  const judgedOn = toRequesterPermissions(row?.authority ?? null, orgId);
  if (!judgedOn) return null;
  const memberships = parseRequesterMemberships(row?.requesters, orgId).get(userId.toLowerCase())?.memberships ?? [];
  const same = memberships.find((m) => m.scope === judgedOn.scope && m.roleId === judgedOn.roleId);
  if (!same) return judgedOn;
  const quickSupport = row?.org_type === 'quick_support' && judgedOn.orgAccess === 'selected' && same.orgAccess === 'selected';
  return { ...judgedOn, permissions: same.permissions, ...(quickSupport ? { allowedOrgIds: same.allowedOrgIds } : {}) };
}

/** The rule itself: scripts:execute in the device's org, access to that org, and to the device's site. */
export function requesterMayRunScriptOn(
  perms: UserPermissions | null,
  device: { orgId: string; siteId: string },
): boolean {
  if (!perms) return false;
  if (!hasPermission(perms, PERMISSIONS.SCRIPTS_EXECUTE.resource, PERMISSIONS.SCRIPTS_EXECUTE.action)) return false;
  if (!canAccessOrg(perms, device.orgId)) return false;
  return canAccessSite(perms, device.siteId);
}

export type ScriptTargetDevice = { id: string; orgId: string; siteId: string };

/**
 * The ids of `targets` the requester may NOT run a script on, on `reader`.
 * One read per distinct org, however many devices share it.
 */
export async function devicesOutsideRequesterScriptAuthority(
  reader: CommandRevalidationReader,
  userId: string,
  targets: ReadonlyArray<ScriptTargetDevice>,
): Promise<Set<string>> {
  const permsByOrg = new Map<string, UserPermissions | null>();
  const outside = new Set<string>();
  for (const target of targets) {
    if (!permsByOrg.has(target.orgId)) {
      permsByOrg.set(target.orgId, await loadRequesterScriptPermissions(reader, userId, target.orgId));
    }
    if (!requesterMayRunScriptOn(permsByOrg.get(target.orgId) ?? null, target)) outside.add(target.id);
  }
  return outside;
}

/**
 * Admission-time entry point: the ids of `targets` a script run requested by
 * `userId` would be cancelled for at delivery.
 *
 * Reads under system scope: there the resolver's caller-access condition
 * holds for every org, exactly as it does on the claim, so the answer is the
 * delivery answer. An ambient SYSTEM context (a worker's transaction, e.g. the
 * fleet remediation chunk) is joined, so no second pooled connection is taken
 * while it is held (#1105). Any other ambient context is escaped first, as
 * `resolveCommandCreatedBy` does: a tenant-scoped `users` read can hide a
 * partner-level requester (#4299). Callers that hold a self-managed context
 * call this between its phases, never inside one.
 *
 * An id that is not a `users` row (an AI agent or other synthetic principal)
 * is stamped as `created_by = NULL` on the command, and delivery does not
 * revalidate a requester-less row — so it is not refused here either.
 */
export async function findDevicesOutsideRequesterScriptAuthority(
  userId: string,
  targets: ReadonlyArray<ScriptTargetDevice>,
): Promise<Set<string>> {
  if (targets.length === 0) return new Set();
  const read = async () => {
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
    if (!user) return new Set<string>();
    return devicesOutsideRequesterScriptAuthority(db, userId, targets);
  };
  if (getCurrentDbAccessContext()?.scope === 'system') return read();
  return runOutsideDbContext(() => withSystemDbAccessContext(read));
}
