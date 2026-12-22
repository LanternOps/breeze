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
 *   resolver below finds no membership to derive authority from.
 *
 * The requester's membership and role grants are read through the
 * `breeze_command_requester_authority` SECURITY DEFINER resolver (migration
 * 2026-12-09-100000), not through `users` / `getUserPermissions` — see
 * `scriptCommandRevalidation.ts` for why the claim needs that. The resolver
 * returns NULL unless the CALLER's context has access to the device's org;
 * the claim runs under the agent's org context and admission runs under system
 * scope, so in both that condition holds and the answer depends only on the
 * requester: their binding to the org's tenant (same partner, or platform
 * admin) and their membership and role grants.
 */
import { eq, sql } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { users } from '../db/schema';
import type { CommandRevalidationReader } from './commandClaimEligibility';
import {
  canAccessOrg,
  canAccessSite,
  hasPermission,
  PERMISSIONS,
  type Permission,
  type UserPermissions,
} from './permissions';

/** Stable machine code for the HTTP refusal (403). */
export const REQUESTER_NO_SCRIPT_AUTHORITY_CODE = 'REQUESTER_NO_SCRIPT_AUTHORITY';
/** Per-device admission / dispatch reason code for the same refusal. */
export const REQUESTER_NO_SCRIPT_AUTHORITY_REASON = 'requester_no_authority';
export const REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE =
  'Your account has no partner or organization membership that lets it run scripts on this device.';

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
 * unrecognised returns null, which every caller refuses on.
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

/**
 * The requester's authority for one org, read through the resolver.
 *
 * Savepointed like `resolveRequesterActive` in commandClaimEligibility.ts, so
 * a failure leaves the claim transaction usable and the caller can hold the
 * row. A fault propagates — it is never read as "no authority".
 */
export async function loadRequesterScriptPermissions(
  reader: CommandRevalidationReader,
  userId: string,
  orgId: string,
): Promise<UserPermissions | null> {
  const raw = await reader.transaction(async (sp) => {
    const rows = (await sp.execute(
      sql`SELECT public.breeze_command_requester_authority(${userId}::uuid, ${orgId}::uuid) AS authority`,
    )) as unknown as Array<{ authority: unknown }>;
    return rows[0]?.authority ?? null;
  });
  return toRequesterPermissions(raw, orgId);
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
 * One resolver call per distinct org, however many devices share it.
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
