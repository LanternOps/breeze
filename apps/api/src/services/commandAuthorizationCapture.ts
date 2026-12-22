/**
 * Which queued commands carry the requester the claim re-checks (#5137), and on
 * which permission. The subject itself, and the check, are
 * commandAuthorizationSubject.ts.
 *
 * Only a person acting in their own session: a request from the console, or a
 * tool call in their own chat. An API key, an OAuth client, an AI agent, a flow
 * and system work are not captured: their authority is not (only) a user's
 * role, so the check could cancel valid work. For example, a service key works
 * on after the person who last rotated it is limited to one site.
 */
import type { AiOriginRef } from '@breeze/shared';
import type { DbAccessScope } from '../db';
import type { RequesterToRecheck } from './commandAuthorizationSubject';
import { TEARDOWN_CLAIM_EXEMPT_TYPES } from './commandClaimEligibility';
import type { OfflinePolicy } from './commandOfflinePolicy';
import { DEVICE_ACTION_REVALIDATED_TYPES } from './deviceActionCommandRevalidation';
import { DRAIN_CLAIM_TYPE_ALLOWLIST } from './drainClaimAllowlist';
import { PERMISSIONS, type Permission } from './permissions';

/**
 * Types whose own delivery check already re-derives the requester's authority.
 * They keep that check, its cost and its `scope_changed` reason; a subject here
 * would only check them twice.
 */
export const REQUESTER_CHECKED_BY_TYPE: ReadonlySet<string> = new Set([
  ...DEVICE_ACTION_REVALIDATED_TYPES,
  'script', // scriptCommandRevalidation.ts
  'install_patches', // installPatchesRevalidation.ts
  'network_diagnostic', // topology/diagnosticDispatch.ts
  'topology_interface_poll', // topology/telemetryPollDelivery.ts
]);

/**
 * Commands a person issues under a permission other than `devices:execute`.
 * The claim re-checks what the route asked for: someone who sends endpoint
 * messages need not hold `devices:execute`, and must not have the message
 * cancelled for that. A new route that queues a command on another permission
 * adds its type here.
 */
const PERMISSION_BY_TYPE: Readonly<Record<string, Permission>> = {
  // routes/auditBaselines.ts, apply
  apply_audit_policy_baseline: PERMISSIONS.DEVICES_WRITE,
  // routes/backup/vault.ts, create and update; the assistant's configure_vault
  vault_configure: PERMISSIONS.ORGS_WRITE,
  // routes/endpointMessages/send.ts; the assistant's send_endpoint_message
  notify_user: PERMISSIONS.ENDPOINT_MESSAGES_SEND,
};

/** The claim never cancels these for their requester, so nothing is captured. */
const NEVER_CAPTURED: ReadonlySet<string> = new Set([
  ...DRAIN_CLAIM_TYPE_ALLOWLIST,
  ...TEARDOWN_CLAIM_EXEMPT_TYPES,
  // Takes a message off a screen. Cancelling it would leave the message of
  // someone who may no longer send messages in front of the user.
  'retract_message',
]);

/**
 * The permission a command's requester must still hold when the device claims
 * it, or null when no requester is captured (module comment).
 *
 * `policy` decides whether the row can wait at all: a `reject` command goes to a
 * device that is online now, on the execution clock, and backup and recovery
 * work is all of that kind and has authorization rules of its own.
 *
 * `contextScope` is the scope of the database context the caller holds. Only
 * `partner` is recorded: a request holds a partner context for a partner
 * session, but services also open organization and system contexts on a partner
 * technician's behalf, so those two say nothing about the session.
 */
export function requesterToRecheck(
  input: {
    type: string;
    userId?: string;
    aiOrigin?: AiOriginRef;
    /** Omitted: true without an AI origin, false with one. */
    requesterSession?: boolean;
  },
  policy: OfflinePolicy,
  contextScope?: DbAccessScope,
): RequesterToRecheck | null {
  if (!input.userId || policy.kind !== 'queue') return null;
  if (!(input.requesterSession ?? !input.aiOrigin)) return null;
  if (NEVER_CAPTURED.has(input.type) || REQUESTER_CHECKED_BY_TYPE.has(input.type)) return null;
  const permission = Object.hasOwn(PERMISSION_BY_TYPE, input.type) ? PERMISSION_BY_TYPE[input.type]! : PERMISSIONS.DEVICES_EXECUTE;
  return {
    permission: { resource: permission.resource, action: permission.action },
    ...(contextScope === 'partner' ? { scope: 'partner' as const } : {}),
  };
}
