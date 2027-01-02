/**
 * Shared per-run env-knob resolver for backup GC/retention timing constants.
 *
 * D18 (#5429): backupRetention.ts's existing BACKUP_GC_GRACE_MS is resolved
 * once at module load (`export const BACKUP_GC_GRACE_MS = resolve...()`),
 * so an env var change requires a process restart to take effect — a defect
 * called out in the design doc's ground truth. Every knob added here (and
 * every existing one W02 migrates here) is resolved FRESH on each call —
 * never captured into a module-level `const`.
 */
function resolveMsKnob(envVarName: string, defaultMs: number, floorMs: number): number {
  const raw = process.env[envVarName];
  if (raw === undefined || raw.trim() === '') return defaultMs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    console.warn(
      `[BackupGcKnobs] Ignoring ${envVarName}=${JSON.stringify(raw)} (not a positive number); using default ${defaultMs} ms`,
    );
    return defaultMs;
  }
  if (process.env.NODE_ENV === 'production' && n < floorMs) {
    console.warn(
      `[BackupGcKnobs] ${envVarName}=${n} is below the production floor; using ${floorMs} ms instead`,
    );
    return floorMs;
  }
  if (n !== defaultMs) {
    console.warn(`[BackupGcKnobs] ${envVarName} override active: ${n} ms (default ${defaultMs} ms)`);
  }
  return n;
}

export { resolveMsKnob };

/**
 * How long a base-snapshot pin (backup_jobs.base_snapshot_id) stays valid
 * after dispatch. Matches the agent's journal max-age (7 days) — a run
 * longer than this cannot resume anyway, so "must publish within the lease"
 * is the existing envelope made explicit (spec §3.1, §8 decision 2).
 */
export const BACKUP_BASE_LEASE_MS_DEFAULT = 7 * 24 * 60 * 60 * 1000;
/**
 * The helper's own publish margin — a Go constant (agent/internal/backup/
 * snapshot.go `publishMargin`), NOT driven by BACKUP_PUBLISH_MARGIN_MS. The
 * helper refuses to publish once now + this margin passes the lease, so a
 * lease at or below it fails every backup at the manifest upload (found in
 * the D18 W04 lab run, #5453). The floor therefore sits an hour above it.
 */
export const HELPER_PUBLISH_MARGIN_MS = 60 * 60 * 1000;
const BACKUP_BASE_LEASE_MS_PRODUCTION_FLOOR = 2 * HELPER_PUBLISH_MARGIN_MS;
export function resolveBackupBaseLeaseMs(): number {
  const ms = resolveMsKnob('BACKUP_BASE_LEASE_MS', BACKUP_BASE_LEASE_MS_DEFAULT, BACKUP_BASE_LEASE_MS_PRODUCTION_FLOOR);
  if (ms <= HELPER_PUBLISH_MARGIN_MS) {
    console.warn(
      `[BackupGcKnobs] BACKUP_BASE_LEASE_MS=${ms} is not above the helper's fixed ${HELPER_PUBLISH_MARGIN_MS} ms publish margin; every backup will fail to publish`,
    );
  }
  return ms;
}

/**
 * The publish lease of a backup dispatched at `dispatchedAt`: until then its
 * result may still be recorded, also after the job was given up as stalled.
 * A fixed deadline; nothing renews it while the backup runs.
 */
export function backupPublishLeaseExpiresAt(dispatchedAt: Date): Date {
  return new Date(dispatchedAt.getTime() + resolveBackupBaseLeaseMs());
}

/**
 * How long a restore_jobs row keeps pinning its snapshot AFTER creation,
 * covering commandless/crashed restores (never reach a terminal status until
 * staleCommandReaper's own 1h rule fires) and helpers that keep reading past
 * the server's restore timeout.
 */
export const BACKUP_RESTORE_PIN_LINGER_MS_DEFAULT = 7 * 24 * 60 * 60 * 1000;
const BACKUP_RESTORE_PIN_LINGER_MS_PRODUCTION_FLOOR = 60 * 60 * 1000;
export function resolveBackupRestorePinLingerMs(): number {
  return resolveMsKnob(
    'BACKUP_RESTORE_PIN_LINGER_MS',
    BACKUP_RESTORE_PIN_LINGER_MS_DEFAULT,
    BACKUP_RESTORE_PIN_LINGER_MS_PRODUCTION_FLOOR,
  );
}

/**
 * D18 W02 (#5451): how old an orphan manifest-bearing prefix (no
 * backup_snapshots row, no retirement row) must be before GC reclaims it,
 * once a record says that it is over (see "Ended" in backupRetention.ts). One
 * that no record names is never reclaimed. Default matches
 * the agent's 7-day journalMaxAge + 48h resume headroom (9 days) — same
 * physical constant as backupRetention.ts's
 * BACKUP_GC_AGENT_JOURNAL_MAX_AGE_MS, duplicated here because this module is
 * imported BY backupRetention.ts (not the reverse), so it can't be shared by
 * import; keep both literals in sync if the agent's journalMaxAge ever
 * changes. The floor mirrors the manifest-less-prefix floor for the same
 * reason: an override at or below journalMaxAge could reclaim a prefix the
 * agent might still legitimately resume into.
 */
const BACKUP_ORPHAN_MANIFEST_AGENT_JOURNAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const BACKUP_ORPHAN_MANIFEST_MAX_AGE_MS_DEFAULT =
  BACKUP_ORPHAN_MANIFEST_AGENT_JOURNAL_MAX_AGE_MS + 48 * 60 * 60 * 1000; // 9 days
const BACKUP_ORPHAN_MANIFEST_MAX_AGE_MS_PRODUCTION_FLOOR = BACKUP_ORPHAN_MANIFEST_AGENT_JOURNAL_MAX_AGE_MS + 1;
export function resolveBackupOrphanManifestMaxAgeMs(): number {
  return resolveMsKnob(
    'BACKUP_GC_ORPHAN_MANIFEST_MAX_AGE_MS',
    BACKUP_ORPHAN_MANIFEST_MAX_AGE_MS_DEFAULT,
    BACKUP_ORPHAN_MANIFEST_MAX_AGE_MS_PRODUCTION_FLOOR,
  );
}

/**
 * Grace window added on top of publish_lease_expires_at before retention
 * treats a base pin as released (spec §3.1: "the margin is what turns the
 * pre-PUT check into a fence — the server keeps the pin for lease + margin,
 * so a PUT that starts inside the margin completes before the pin lapses").
 */
export const BACKUP_PUBLISH_MARGIN_MS_DEFAULT = 60 * 60 * 1000;
const BACKUP_PUBLISH_MARGIN_MS_PRODUCTION_FLOOR = 5 * 60 * 1000;
export function resolveBackupPublishMarginMs(): number {
  return resolveMsKnob(
    'BACKUP_PUBLISH_MARGIN_MS',
    BACKUP_PUBLISH_MARGIN_MS_DEFAULT,
    BACKUP_PUBLISH_MARGIN_MS_PRODUCTION_FLOOR,
  );
}

export function resolveBackupGcDrainRetired(): 'off' | 'report' | 'on' {
  const mode = process.env.BACKUP_GC_DRAIN_RETIRED?.trim();
  if (!mode) return 'report';
  if (mode === 'off' || mode === 'report' || mode === 'on') return mode;
  console.warn('[BackupGC] Unknown BACKUP_GC_DRAIN_RETIRED setting. Using report for this run. Choose off, report or on.');
  return 'report';
}

// Only an absent ceiling or explicit decimal zero permits extra deletions.
// The ordinary sweep keeps its existing fallback for unrecognized values.
export function backupGcDrainHasCeiling(): boolean {
  const limit = process.env.BACKUP_GC_MAX_DELETES_PER_RUN?.trim();
  if (!limit || /^0+$/.test(limit)) return false;
  if (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit))) {
    console.warn(
      '[BackupGC] BACKUP_GC_MAX_DELETES_PER_RUN is invalid. Extra cleanup will only report files. ' +
      'Set a whole number of files, use 0 for no overall cap or leave it blank for the default.',
    );
  }
  return true;
}
