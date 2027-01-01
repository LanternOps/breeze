/**
 * Third-party patch outcomes (#14129): the vocabulary shared by the API, the web console and the
 * database CHECK constraints on `patch_install_outcomes` and `device_broken_installs`, so they
 * cannot drift. Wire shapes live in validators/patchOutcome.ts; the agent version gate in
 * utils/patchOutcomes.ts.
 */

/**
 * Package managers whose installs are verified. Stored in the new tables' `source` column: the
 * provider (`winget`), never `patches.source` (which says `third_party` for every winget patch).
 */
export const PATCH_PROVIDERS = ['winget'] as const;
export type PatchProvider = (typeof PATCH_PROVIDERS)[number];

/**
 * What the machine shows after an install (spec §6.1). Only `missing` is damage: no hold, advisory
 * or broken-install record is ever created from any other outcome.
 */
export const PATCH_OUTCOMES = ['updated', 'unchanged', 'missing', 'other', 'unverified'] as const;
export type PatchOutcome = (typeof PATCH_OUTCOMES)[number];

/**
 * The action an outcome row describes. `outcome` keeps one vocabulary across kinds; for a kind
 * other than `install` it describes the state after that action (plan contract C3).
 */
export const PATCH_OUTCOME_KINDS = ['install', 'restore', 'repair', 'verify'] as const;
export type PatchOutcomeKind = (typeof PATCH_OUTCOME_KINDS)[number];

/** Why a version is held. */
export const HOLD_REASON_CODES = ['removes_app', 'fails_to_install', 'manual'] as const;
export type HoldReasonCode = (typeof HOLD_REASON_CODES)[number];

/** Who holds a version: Breeze from this partner's own outcomes, a technician, or a Breeze advisory. */
export const HOLD_ORIGINS = ['auto', 'manual', 'advisory'] as const;
export type HoldOrigin = (typeof HOLD_ORIGINS)[number];

/** The server's classification of a failed install, derived from structured exit data only. */
export const OUTCOME_FAILURE_CLASSES = [
  'installer_failed',
  'hash_mismatch',
  'download_failed',
  'no_applicable_installer',
  'disk_full',
  'network',
  'app_in_use',
  'pending_reboot',
  'blocked_by_policy',
  'timed_out',
  'unknown',
] as const;
export type OutcomeFailureClass = (typeof OUTCOME_FAILURE_CLASSES)[number];

/** Failure classes that blame the version itself rather than the machine (spec §8.3). */
export const VERSION_FAULT_FAILURE_CLASSES = [
  'installer_failed',
  'hash_mismatch',
  'download_failed',
  'no_applicable_installer',
] as const satisfies readonly OutcomeFailureClass[];
export type VersionFaultFailureClass = (typeof VERSION_FAULT_FAILURE_CLASSES)[number];

/** Result of the agent's one restore attempt after a `missing` install. */
export const PATCH_RESTORE_RESULTS = ['restored', 'failed'] as const;
export type PatchRestoreResult = (typeof PATCH_RESTORE_RESULTS)[number];

/** State of a device's broken-install record (spec §7.4). At most one `open` per device and package. */
export const BROKEN_INSTALL_STATUSES = ['open', 'restored', 'recovered', 'dismissed'] as const;
export type BrokenInstallStatus = (typeof BROKEN_INSTALL_STATUSES)[number];

/** `device_broken_installs.restore_result`: the agent's restore result, or that none was tried. */
export const BROKEN_INSTALL_RESTORE_RESULTS = [...PATCH_RESTORE_RESULTS, 'not_attempted'] as const;
export type BrokenInstallRestoreResult = (typeof BROKEN_INSTALL_RESTORE_RESULTS)[number];
