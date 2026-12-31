// Single source of truth lives in @breeze/shared so the web readiness views
// filter on the same bands the API counts and alerts on.
export { BACKUP_HIGH_READINESS_THRESHOLD, BACKUP_LOW_READINESS_THRESHOLD } from '@breeze/shared';

// These live here, not in verificationService: that module and
// readinessCalculator import each other, so a value one of them reads from the
// other while loading does not exist yet.
/** A device that alerted as low counts as recovered only at or above this score. */
export const BACKUP_READINESS_RECOVERY_THRESHOLD = 75;
export const BACKUP_RECENT_COVERAGE_DAYS = 30;
export const BACKUP_MAX_RECENT_VERIFICATIONS = 12;
