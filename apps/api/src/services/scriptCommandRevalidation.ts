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
import { loadRequesterScriptPermissions, requesterMayRunScriptOn } from './scriptRequesterAuthority';

// The rule and the resolver mapping live in scriptRequesterAuthority.ts, shared
// with the admission-time check (#13624) so the two cannot drift.
export { toRequesterPermissions } from './scriptRequesterAuthority';

export async function revalidateScriptCommandAuthority(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<ClaimCancelReason | null> {
  if (!row.createdBy) return null;

  const [device] = await reader
    .select({ orgId: devices.orgId, siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, row.deviceId))
    .limit(1);
  if (!device) return 'scope_changed';

  const perms = await loadRequesterScriptPermissions(reader, row.createdBy, device.orgId);
  return requesterMayRunScriptOn(perms, device) ? null : 'scope_changed';
}

registerCommandRevalidation(CommandTypes.SCRIPT, revalidateScriptCommandAuthority);
