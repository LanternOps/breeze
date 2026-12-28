export const TICKETING_LEASE_MS = 60_000;
/** `last_error` of a row that waits because somebody paused its connection. Resume gives it a new retry window. */
export const WAITS_FOR_RESUME = 'connection_inactive:connection_paused';
