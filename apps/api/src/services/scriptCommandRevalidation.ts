/**
 * Delivery-time authority re-derivation for queued `script` commands.
 *
 * A `script` command may sit `pending` for up to a week waiting for an
 * offline device to reconnect (`commandOfflinePolicy.ts`). The requester's
 * role, org access and site reach were checked once, at queue time — this
 * rehydrates them from LIVE rows immediately before delivery, so a requester
 * who was demoted (role downgrade, narrowed partner org access, an added
 * site restriction, or removal from one of several orgs) after queueing the
 * command cannot have it delivered on their now-stale authority. Full
 * offboarding already cancels via `requester_inactive` in
 * `commandClaimEligibility.ts`; this covers what that check does not.
 *
 * A row with no requester identity (`createdBy === null`, e.g. an automation-
 * or AI-issued run) has no user authority to rehydrate and is left alone —
 * same scope as the existing `requester_inactive` check just above this one.
 *
 * The requester's membership and role grants are read through
 * `breeze_command_requester_authority` (migration 2026-12-09-100000), NOT
 * through `users` / `getUserPermissions`. On the heartbeat claim this runs on
 * the claim transaction under the AGENT's org-scoped context, which cannot see
 * a partner-level technician's `users` or `partner_users` row: a plain read
 * found no requester and cancelled every technician's queued script, and
 * `getUserPermissions` escalates to a second pooled connection while the claim
 * still holds this one (#1105). The resolver answers on this connection and
 * returns only the facts; the grant / org / site evaluation below is the same
 * app-layer code every request uses.
 *
 * The same rule is applied at ADMISSION (#13624, scriptRequesterAuthority.ts),
 * so a run this check would cancel is refused before any row is written.
 */
import { eq } from 'drizzle-orm';
import { devices } from '../db/schema';
import {
  registerCommandRevalidation,
  type ClaimCancelReason,
  type CommandRevalidationReader,
  type CommandRevalidationRow,
} from './commandClaimEligibility';
import { CommandTypes } from './commandTypes';
import { loadRequesterScriptPermissions } from './scriptRequesterAuthority';
import { canAccessOrg, canAccessSite, hasPermission, PERMISSIONS, type Permission } from './permissions';

// The rule and the resolver mapping live in scriptRequesterAuthority.ts, shared
// with the admission-time check (#13624) so the two cannot drift.
export { toRequesterPermissions } from './scriptRequesterAuthority';

/**
 * Re-derives, from live rows, whether the command's requester still holds
 * `permission` for the device's org and site. Shared by every command type
 * whose delivery re-checks its requester (scripts here; device actions and
 * software installs in deviceActionCommandRevalidation.ts). A row with no
 * requester is left alone.
 */
export async function revalidateRequesterPermission(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  permission: Permission,
): Promise<ClaimCancelReason | null> {
  if (!row.createdBy) return null;

  const [device] = await reader
    .select({ orgId: devices.orgId, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, row.deviceId))
    .limit(1);
  if (!device) return 'scope_changed';

  // The same reader as the admission check (scriptRequesterAuthority.ts); the
  // permission is the one this command type needs.
  const perms = await loadRequesterScriptPermissions(reader, row.createdBy, device.orgId);
  if (!perms) return 'scope_changed';
  if (!hasPermission(perms, permission.resource, permission.action)) return 'scope_changed';
  if (!canAccessOrg(perms, device.orgId)) return 'scope_changed';
  if (!canAccessSite(perms, device.siteId)) return 'scope_changed';

  return null;
}

export async function revalidateScriptCommandAuthority(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<ClaimCancelReason | null> {
  return revalidateRequesterPermission(reader, row, PERMISSIONS.SCRIPTS_EXECUTE);
}

registerCommandRevalidation(CommandTypes.SCRIPT, revalidateScriptCommandAuthority);
