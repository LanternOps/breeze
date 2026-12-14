/**
 * Retry policy for a sandbox destroy that failed, shared by the workspace
 * reaper and tenant erasure. Only the reaper's attempts count toward the
 * ceiling; erasure starts the back-off clock and reads the ceiling.
 *
 * A `destroy_failed` row is retried after 2^attempts minutes (capped at an
 * hour), counted from its last attempt (`destroying_since`), and not at all
 * after MAX_DESTROY_ATTEMPTS: a vendor that refuses every call is not
 * hammered every minute, and a row that will never succeed stops paging. The
 * sandbox's provider-side deadline still stops it.
 */
export const MAX_DESTROY_ATTEMPTS = 20;
export const MAX_DESTROY_BACKOFF_MINUTES = 60;
