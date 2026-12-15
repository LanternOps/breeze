import { z } from 'zod';

// File/snapshot timestamps come straight from the agent's OS. File mtimes in
// particular carry a local UTC offset (e.g. Windows: ...-07:00), not a `Z`, so
// `.datetime()` (which requires Z) rejects them — and one bad modTime fails the
// whole result parse, so total_size / snapshot id / file_count silently never
// get recorded (F13). Accept an offset.
export const backupSnapshotFileResultSchema = z
  .object({
    sourcePath: z.string().min(1),
    // W02: content-less entries (symlinks/directories) never upload an
    // object, so backupPath is '' for those — see the superRefine below,
    // which still requires a non-empty backupPath for an ordinary file
    // (kind unset).
    backupPath: z.string(),
    size: z.number().int().nonnegative().optional(),
    modTime: z.string().datetime({ offset: true }).optional(),
    // D12: on a Windows VSS-backed run, `sourcePath` is the transient shadow-copy
    // device path the agent actually read from
    // (\\?\GLOBALROOT\Device\HarddiskVolumeShadowCopyN\...) — it stops resolving
    // the moment the shadow copy is released and has no display/selection value.
    // `originalPath` is the stable, user-facing path (e.g. C:\assure\src\x) the
    // agent also matches selective-restore selections against. When present, it
    // is what gets indexed into backup_snapshot_files.source_path (see
    // backupResultPersistence.ts) so the browse tree and selective-restore
    // validation both operate on a path that is still meaningful after the
    // snapshot completes. Omitted by non-Windows / non-VSS runs, where
    // sourcePath already IS the display/selection path.
    originalPath: z.string().min(1).optional(),
    // W02 fidelity: content-less entries (symlinks/directories) carry no
    // object. kind is "" (omitted) for an ordinary file; "symlink"/"dir"
    // marks an entry the agent recreates directly rather than downloads —
    // see agent/internal/backup/snapshot.go's SnapshotFile.Kind.
    kind: z.enum(['symlink', 'dir']).optional(),
    linkTarget: z.string().optional(),
  })
  .superRefine((file, ctx) => {
    if (!file.kind && file.backupPath.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['backupPath'], message: 'backupPath is required for file entries' });
    }
  });

export const backupSnapshotResultSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().datetime({ offset: true }).optional(),
  size: z.number().int().nonnegative().optional(),
  files: z.array(backupSnapshotFileResultSchema).optional(),
  // D18 (#5429/§3.1): server-chosen dedupe base, echoed back by the agent so
  // lineage can be recorded. Absent = full run or a legacy agent.
  baseSnapshotId: z.string().optional(),
  formatVersion: z.number().int().nonnegative().optional(),
  backupIdentity: z.string().optional(),
});

// system_image (Windows/macOS/Linux system-state) backups return a manifest
// describing the collected OS artifacts plus an optional hardware profile. It
// is stored verbatim as JSONB and read back by BMR restore, so we keep the
// shape permissive (.passthrough(), every field optional) — a manifest field
// we don't model must never fail the whole result parse and silently drop the
// snapshot id / size (same F13 lesson as the file mtimes above).
export const backupSystemStateManifestResultSchema = z
  .object({
    platform: z.string().optional(),
    osVersion: z.string().optional(),
    hostname: z.string().optional(),
    collectedAt: z.string().optional(),
    artifacts: z.array(z.record(z.string(), z.unknown())).optional(),
    hardwareProfile: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough();

// Disk layout for bare-metal rebuilds (W01). Open for the same F13 reason as
// the system-state manifest: a newer agent must never fail the whole result.
export const backupLayoutManifestResultSchema = z
  .object({
    schemaVersion: z.number().int().optional(),
    platform: z.string().optional(),
    bootMode: z.string().optional(),
    disks: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .passthrough();

export const backupBareMetalResultSchema = z.object({
  restorable: z.boolean(),
  reasons: z.array(z.string().max(1000)).max(64),
});

// Optional at ingress for legacy jobs and bounded results. Persistence checks
// completeness against the server's dispatch stamp, including a null series id.
const seedCount = z.number().int().nonnegative().optional();
const seedTime = z.string().datetime({ offset: true }).optional();
export const seedResultShape = {
  seedCoverageKind: z.enum(['seed_checkpoint', 'selection_complete']).optional(),
  seedSeriesId: z.string().uuid().nullable().optional(),
  seedOrdinal: z.number().int().positive().optional(),
  seedBaseEpoch: seedCount,
  seedCaptureStartedAt: seedTime,
  seedCaptureEndedAt: seedTime,
  seedCutoffAt: seedTime,
  seedFilesCovered: seedCount,
  seedBytesCovered: seedCount,
  seedFilesInventoried: seedCount,
  seedBytesInventoried: seedCount,
  seedFilesCarried: seedCount,
  seedFilesReplaced: seedCount,
  seedFilesDroppedByFilter: seedCount,
  seedFilesDroppedDeleted: seedCount,
  seedBytesRemaining: seedCount,
  seedInventoryComplete: z.boolean().optional(),
  seedStopReason: z.enum([
    'slice_time', 'hard_stop', 'session_time', 'calls', 'objects', 'inventory_exhausted',
    'stop_requested', 'deferred_for_update', 'deferred_for_reboot', 'disk_full', 'base_unavailable',
  ]).optional(),
  seedUnknownSubtrees: seedCount,
  seedOutstandingFiles: seedCount,
  seedLiveRoots: seedCount,
  seedDeclinedReason: z.literal('unsupported_destination').optional(),
};

export const seedResultSchema = z.object(seedResultShape);
export type SeedResult = z.infer<typeof seedResultSchema>;

// Strip unrelated job fields before writing the flat seed_result JSON.
export function pickSeedResult(result: unknown): SeedResult {
  return seedResultSchema.parse(result);
}

export const backupCommandResultSchema = z.object({
  ...seedResultShape,
  jobId: z.string().optional(),
  snapshotId: z.string().optional(),
  // CAREFUL — this field means two different things depending on what is being
  // parsed, because this schema is dual-use:
  //   * over a RAW AGENT payload (agentWs's provider-backed and orphaned-result
  //     handlers, hyperv.ts, mssql.ts) it is the agent's OWN terminal status
  //     (agent-side BackupJob.Status). That is the sole channel through which a
  //     `partial` run can be distinguished from a clean one (#3000), since the
  //     outer websocket CommandResult.status is only ever completed/failed.
  //   * over the QUEUE payload (backupWorker) it has already been overwritten
  //     with that outer completed/failed value, and the agent's own status
  //     rides the separate `agentStatus` key. See the NB in backupWorker.ts.
  //
  // Deliberately a permissive string rather than an enum: the agent's status
  // vocabulary is wider than the DB enum (it also emits `skipped`/`stopped`),
  // and an enum here would 400 the ENTIRE result — losing the snapshot id and
  // counters — over a status value we do not care about.
  //
  // NOTE: applyBackupCommandResultToJob does NOT read this field. Callers must
  // forward it explicitly as the `agentStatus` argument, which is where the
  // mapping to a DB enum value happens.
  status: z.string().optional(),
  filesBackedUp: z.number().int().nonnegative().optional(),
  bytesBackedUp: z.number().nonnegative().refine(Number.isInteger, 'expected integer').optional(),
  warning: z.string().optional(),
  // Per-file upload failures in a PARTIALLY successful run (agent-side
  // BackupJob.ErrorCount): the job completes, but N files were skipped /
  // stalled / retry-exhausted. Persisted to backup_jobs.error_count so a
  // partial snapshot never shows as a green job with zero errors.
  errorCount: z.number().int().nonnegative().optional(),
  // Incremental-backup dedup stats (agent-side reference decision engine):
  // files/bytes referenced from a prior snapshot instead of re-uploaded this
  // run. Omitted (not zero) by legacy agents and by full backups that
  // referenced nothing — persistence must only write the columns when these
  // are defined (see applyBackupCommandResultToJob).
  referencedBytes: z.number().nonnegative().refine(Number.isInteger, 'expected integer').optional(),
  referencedFiles: z.number().int().nonnegative().optional(),
  backupType: z.enum(['file', 'system_image', 'database', 'application']).optional(),
  systemStateManifest: backupSystemStateManifestResultSchema.optional(),
  layoutManifest: backupLayoutManifestResultSchema.optional(),
  bareMetal: backupBareMetalResultSchema.optional(),
  // Windows VSS diagnostics (#3027), persisted to backup_jobs.vss_metadata.
  // Absent on non-Windows, on a run with VSS disabled, and on any run whose VSS
  // session failed to start outright — so absence is NOT evidence of a clean
  // snapshot. Shape as the agent emits it (vss.VSSMetadata, agent/internal/
  // backup/vss/types.go):
  //   { shadowCopyId, creationTime, writers: [{name,id,state,lastError}],
  //     exposedPaths: {volume: shadowPath}, unprotectedVolumes: [volume],
  //     warnings: [string], durationMs }
  //
  // DELIBERATELY `z.unknown()` rather than a modeled object. This field is pure
  // diagnostics riding the SAME payload as the snapshot id, and this schema's
  // parse outcome decides whether the whole run is recorded completed or failed
  // (`result.status === 'completed' && parsedBackup.success` in routes/agentWs.ts).
  // A typed schema here would let one malformed diagnostics field fail a backup
  // that actually succeeded — a strictly worse F13 than the one the manifest
  // comment above describes, because it flips the job status rather than merely
  // dropping a column. The shape is therefore validated, bounded and redacted
  // one hop later, field by field, where a bad value can only cost the bad
  // value: sanitizeVssMetadata in services/backupResultPersistence.ts.
  vssMetadata: z.unknown().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  snapshot: backupSnapshotResultSchema.optional(),
  // Snapshot attestation envelope `{ statement: string }` from a capable
  // helper (services/backupAttestation.ts). `z.unknown()` for the same reason
  // as vssMetadata: this parse decides whether the whole run is recorded, and
  // a malformed attestation must cost only the attestation (it is recorded
  // as a failed one), never the snapshot.
  attestation: z.unknown().optional(),
});

export type ParsedBackupCommandResult = z.infer<typeof backupCommandResultSchema>;
