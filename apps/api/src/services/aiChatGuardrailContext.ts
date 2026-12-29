import type { GuardrailContext } from './aiGuardrails';
import type { ActiveSession } from './streamingSessionManager';

/**
 * #7906: the guardrail context for a CHAT tool call. An interactive
 * `user_session` principal (same test as middleware/auth.ts
 * `isInteractiveUserSession`, inlined to keep this module's import surface)
 * that is not a Helper session opts in to the payload-aware read-only
 * `event_logs_query` classification, and (#12453) the System / Setup
 * `browse_device_event_log` read classification. Anything else — a Helper session (PAM
 * governs its tier-2+ calls), or any non-user principal — passes the loaded
 * proposal context through untouched and keeps the base Tier 3. Used by BOTH
 * the gate and postToolUse so the two always resolve the same tier.
 *
 * #10973: `unattendedReads` adds the grant-level switch, for the same kind of
 * principal only; `unattendedEventLogs` adds its second consent, and is nothing
 * without the first.
 */
export function chatGuardrailContext(
  session: Pick<ActiveSession, 'auth'>,
  base: GuardrailContext | undefined,
  opts: { unattendedReads?: boolean; unattendedEventLogs?: boolean } = {},
): GuardrailContext | undefined {
  const interactiveChat = session.auth.principal?.kind === 'user_session' && !session.auth.helperDeviceId;
  if (!interactiveChat) return base;
  return {
    ...base,
    chatSession: true,
    ...(opts.unattendedReads ? { wispUnattendedReads: true } : {}),
    ...(opts.unattendedReads && opts.unattendedEventLogs ? { wispUnattendedEventLogs: true } : {}),
  };
}
