/** Outcomes of an elevation that the server writes itself, as stored on the actuation or the request. */

/** An approved elevation that was not sent in its first minutes and is too old to start now. */
export const PAM_NOT_DISPATCHED_FAILURE_CODE = 'not_dispatched_in_time';

/** The device's platform has no elevation, so there is none to end. The agent uses the same code. */
export const PAM_UNSUPPORTED_PLATFORM_FAILURE_CODE = 'unsupported_platform';

/** An attempt to end the elevation ran out without an answer from the device; set when the next one is written. */
export const PAM_NO_ANSWER_FAILURE_CODE = 'no_answer';

/**
 * The agent's answer when it ended this elevation's own program and disabled
 * the shared account, but a program still runs under that account: another
 * elevation's (agent/internal/pamlifetime, cleanupLocked).
 */
export const PAM_ANOTHER_RUNS_FAILURE_CODE = 'privileged_token_verification_failed';

/** `revoked_reason` of an elevation that ended together with another one (jobs/pamJobs.ts). True after a revoke and after an expiry. */
export const PAM_ENDED_WITH_ANOTHER_REASON =
  'Ended early: another elevation on this device had to end, and all of them use the same account.';
