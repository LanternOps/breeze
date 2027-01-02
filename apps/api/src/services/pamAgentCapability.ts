/**
 * Whether the agent build knows `pam_cleanup_v2`, whatever its elevation check
 * says right now. An agent reports lifetime protocol 0 while that check is
 * unavailable, which is also the state after a cleanup it could not finish; it
 * still runs a cleanup then. Every build that reports the reset capability
 * knows the command.
 */
export function agentRunsPamCleanup(capabilities: {
  pamLifetimeProtocolVersion?: number | null;
  pamReconciliationResetProtocolVersion?: number | null;
} | undefined): boolean {
  return capabilities?.pamLifetimeProtocolVersion === 2
    || capabilities?.pamReconciliationResetProtocolVersion === 1;
}
