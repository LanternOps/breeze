// Per-request caps of the multi-select bulk routes (#7947). Each is read by the
// zod `.max()` of its `POST /<resource>/bulk` route and by the web `maxTargets`.
// `BULK_ID_LIMIT` in constants/index.ts is billing's and unrelated.

/** Software inventory titles per bulk approve/deny/clear request. */
export const SOFTWARE_TITLE_BULK_MAX = 1000;
/** Scripts per bulk request. */
export const SCRIPT_BULK_MAX = 200;
/** Flows per bulk request. */
export const FLOW_BULK_MAX = 200;
/** Monitors per bulk request. */
export const MONITOR_BULK_MAX = 200;
/** Backup jobs per bulk request. */
export const BACKUP_JOB_BULK_MAX = 200;
