/**
 * `device_oem_update_status.reason` values the release sweep writes
 * (`releaseSweep.ts`). No database access, so readers of a status row import
 * them without the sweep.
 */

/** The vendor tool's own update schedule could not be handed back to the device after the last retry. */
export const OEM_RELEASE_GAVE_UP = 'release_gave_up';
