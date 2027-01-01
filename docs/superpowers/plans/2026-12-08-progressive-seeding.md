---
title: Progressive seeding, implementation plan (waves W00 to W08)
date: 2026-12-08 (v1), 2026-12-12 (v2)
spec: docs/superpowers/specs/backup/2026-12-08-progressive-seeding-design.md
status: v2 approved by the maintainer 2026-12-14 (design decisions 7-13 accepted). W00 measured 2026-12-14 and failed its thresholds: W08a, W08b, W08c and a helper memory fix are required and need their own plans; W04b and W02b are held until those are reviewed. Results are on the tracking issue.
code_facts: v1 read on `025ad665e9`; every v2 code fact was read on `7226600702`
tracking_issue: LanternOps/breeze#13547
---

# Progressive Seeding: Implementation Plan

**Goal:** a first file backup of any size converges as a series of bounded slices. Each slice publishes an immutable seed checkpoint; a checkpoint becomes the next base only once attested, and restorable only once its file index is complete. The series ends with a reconciliation slice whose snapshot gets the status an ordinary run gets. Read design v2 first; its sections 2, 3 and 9 are binding here.

Paths without a prefix are under `apps/api/src/`. "Not verified" marks what this plan could not check in code.

## Waves

No part mixes `apps/api` with `apps/web` or `agent`, or exceeds eight tasks. Parallel parts are file-disjoint; a dependent part is cut from `main` after its dependency merges. Every part is inert until W04c advertises the capability and the flag allows the org. W01a (#13541) and W01b (#13546) are done on main; their sections are removed.

| Id | Scope | Surface | Tier | Depends on | Ships |
|---|---|---|---|---|---|
| W00a | Scale harness, helper: synthetic 2 M / 5 M selections from the start of the walk | agent tests | Opus | main | before W04 |
| W00b | Scale harness, API: GC live set, manifest stream, file-index hydration at 2 M / 5 M | API tests | Opus | main | before W02b |
| W02a | Schema: `checkpointed`, `backup_seed_series`, seed columns, `UNIQUE (id, org_id)` on snapshots, capability, grace and SLA-hold columns; every registry | API | Opus | main | after release |
| W02b | Storage readers: base selection, retention, GC, reconcile refusal, GFS skip | API | Opus | W02a | after release |
| W02c | Status readers: health, SLA notification hold, restore, verification, dashboard, AI, portal | shared, API | Opus | W02a | after release |
| W03a | Flag and capability gate, seed block, dispatch stamp, result and queue schemas, fail closed, two-step promotion, reaper | API | Opus | W02b, W02c | after release |
| W03b | Continuation monitor, window bound, backoff, layout and filter change, stall, pause/resume routes | API | Opus | W03a | after release |
| W06a | API: digest-bound PUT (tiers A and B) and a `head` operation | API | Opus | main | **prerequisite of W04b** |
| W06b | Agent: destination probe, digest on every upload, metadata-only resume check | agent | Opus | main (uses W06a's operations only when the envelope offers them) | **prerequisite of W04b** |
| W04a | Disk-backed inventory and fixed order (dark) | agent | Opus | main | after release |
| W04b | Bounded slices, carry-forward, checkpoint publish, flat result fields (dark) | agent | Opus | W04a, W06b | after release |
| W04c | Reconciliation slice; Windows helpers advertise `backupSeedProtocolVersion` 1 | agent | Opus | W04b | after release |
| W05a | Web: seeding row, coverage, outstanding files, notices, pause/resume, `checkpointed` label | web | Opus (T1–T3), Sonnet (T4) | W03b | with W04c |
| W05b | Web: restore what's ready, health and SLA labels, grace field | web | Opus (T1–T2), Sonnet (T3) | W03b | with W04c |
| W08a–c | Only if W00 fails: paged manifest (API, agent), disk-backed GC marking (API) | API, agent | Opus | W00 verdict | before the pilot |

**Parallelism across waves.** W00a, W00b, W04a, W06a and W06b can start together after the release. W02b ∥ W02c. W03a/W03b (API) run in parallel with W06b/W04a–W04c (agent) against the Contracts section. W05a then W05b (shared locale files).

## Contracts (fixed before any wave starts)

Each part copies what it uses. A change here goes first, in its own docs PR.

### `backup_seed_series` (W02a)

Shape 1 (direct `org_id`), `org_id NOT NULL`. A device's operational backup state, not a config or policy table, so partner-wide does not apply (design §3).

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `UNIQUE (id, org_id)` (target of the composite FKs below) |
| `org_id` | uuid NOT NULL → `organizations` | |
| `device_id` | uuid NOT NULL | `(device_id, org_id) → devices(id, org_id)` ON DELETE CASCADE, **DEFERRABLE INITIALLY DEFERRED** (precedent and reason: `2027-01-31-120000-backup-tree-checkpoints.sql` header) |
| `config_id` | uuid NOT NULL | `(config_id, org_id) → backup_configs(id, org_id)` ON DELETE CASCADE, DEFERRABLE INITIALLY IMMEDIATE (`backup_configs_id_org_uq`, `db/schema/backup.ts:205`) |
| `feature_link_id` | uuid NULL → `config_policy_feature_links` ON DELETE CASCADE | NULL for legacy selections |
| `backup_mode` | `backup_mode` enum NULL | as `backup_jobs.backup_mode` |
| `storage_identity` | text NOT NULL | plain column; also an input of the layout fingerprint |
| `layout_fingerprint` | text NOT NULL | SHA-256 over the ordered root list, storage identity, destination key root, `devices.incarnation_started_at`. **Binding:** a mismatch at dispatch supersedes the series |
| `filter_fingerprint` | text NOT NULL | SHA-256 over the normalised, sorted excludes. **Binding:** a mismatch at dispatch updates it and continues |
| `phase` | text NOT NULL, CHECK in (`inventorying`,`seeding`,`reconciling`,`protected`,`superseded`) | |
| `hold` | text NULL, CHECK in (`paused`,`waiting_for_window`,`stalled`,`helper_downgraded`,`unsupported_destination`) | |
| `hold_reason` | text NULL | operator text or reason code (`seeding_disabled`, `no_promotion_72h`, `not_converging`, …) |
| `epoch` | integer NOT NULL DEFAULT 0 | +1 at every promotion; the CAS key |
| `base_snapshot_db_id` | uuid NULL | promoted base |
| `pending_snapshot_db_id` | uuid NULL | published, awaiting promotion |
| `next_ordinal` | integer NOT NULL DEFAULT 1 | a dispatched job takes this value; only promotion advances it (to the job's ordinal + 1), so a failed slice is retried with the same ordinal |
| `consecutive_failures` | integer NOT NULL DEFAULT 0 | backoff input; reset at promotion |
| `reconcile_attempts` | integer NOT NULL DEFAULT 0 | reconciliation promotions in a row whose remainder did not shrink |
| `reconcile_remaining_bytes` | bigint NULL | remainder reported by the last promoted reconciliation slice |
| `window_seconds_since_advance` | integer NOT NULL DEFAULT 0 | open-window time since the last promotion (stall rule) |
| `files_inventoried`, `bytes_inventoried`, `files_covered`, `bytes_covered`, `outstanding_files`, `unknown_subtrees`, `live_roots` | bigint NULL | written only at promotion |
| `inventory_complete` | boolean NOT NULL DEFAULT false | written only at promotion |
| `restarted_from_bytes` | bigint NULL | bytes the superseded predecessor covered (W05 "will be sent again") |
| `close_reason` | text NULL | `selection_complete`, `layout_changed` |
| `last_advance_at`, `next_eligible_at`, `pending_since`, `stalled_since`, `opened_at`, `protected_at`, `closed_at`, `created_at`, `updated_at` | timestamptz | `last_advance_at` changes only at promotion |

**One open series per selection key:** `CREATE UNIQUE INDEX … ON backup_seed_series (org_id, device_id, config_id, feature_link_id, backup_mode) NULLS NOT DISTINCT WHERE closed_at IS NULL`, on the native columns: no `::text` cast of the enum (not immutable, refused in an index) and no `coalesce`. Precedent: `apps/api/migrations/2027-01-04-110300-wisp-concerns-watches.sql:109-111` (`wisp_concerns_live_subject_uq`, partial and `NULLS NOT DISTINCT`). Storage identity is not in the key: a different identity is a layout change.

**Plan decision: composite, column-list SET NULL foreign keys between jobs, snapshots and the series.** Each is `(<pointer>, org_id) → <table>(id, org_id) ON DELETE SET NULL (<pointer>) DEFERRABLE INITIALLY IMMEDIATE`:

- `backup_seed_series.base_snapshot_db_id` and `.pending_snapshot_db_id` → `backup_snapshots(id, org_id)`;
- `backup_jobs.seed_series_id` and `backup_snapshots.seed_series_id` → `backup_seed_series(id, org_id)`.

Reason: a pointer can never cross organizations, deleting either end never aborts org erasure, and the column-list form nulls only the pointer, never the NOT NULL `org_id` (precedent `apps/api/migrations/2026-10-26-120000-backup-provider-integration.sql:366-377`, `backup_provider_devices_breeze_device_org_fk`). `backup_snapshots` has no `UNIQUE (id, org_id)` at `7226600702` (in the backup schema only `backup_configs` has one; `backup_tree_checkpoints` has `(id, org_id, device_id)`); W02a adds it. `backup_jobs` has none either and none is added: no new FK targets `backup_jobs`. Device match between a job and its series is enforced in the promotion statement (`job.device_id = series.device_id`) and by an integration test. Snapshots and series point at each other, which is a cycle for org erasure: the two series → snapshot pointer constraints are added to `CASCADE_ORDER_SET_NULL_EDGE_BREAKS` (`services/tenantCascade.ts:1618`; the sort skips a listed SET NULL edge at `:1694-1709`).

**Plan decision: when a series opens.** (1) At dispatch of a first backup: when `backupWorker.ts` stamps the job and the gate passes and the selection key has no complete restore point, the series is inserted (`phase = inventorying`, `epoch = 0`, `next_ordinal = 1`) and the job is stamped ordinal 1, so the phase and retry state exist before the first checkpoint. (2) For a later run that carries a seed block with no series: the series is inserted at promotion step (a) of its first checkpoint, holding it as pending. A run that finishes inside one slice closes its series when its snapshot is promoted (`protected`, `close_reason = selection_complete`). Reason: the gate needs the device capability and base selection, both read at dispatch (`backupWorker.ts` ~1254–1400), not at job creation; design 2.1 says "job creation".

### Existing tables (W02a)

| Table | Columns | Export policy |
|---|---|---|
| `backup_jobs` | `seed_series_id` uuid NULL, `seed_ordinal` integer NULL, `seed_slice_kind` text NULL CHECK in (`seed`,`reconcile`), `seed_base_epoch` integer NULL, `seed_result` jsonb NULL | `included`; `seed_result` `excludedOpen` |
| `backup_snapshots` | `seed_series_id` uuid NULL, `seed_ordinal` integer NULL, `coverage_kind` text NULL CHECK in (`seed_checkpoint`,`selection_complete`), `capture_started_at`, `capture_ended_at`, `cutoff_at`, `seed_promoted_at`, `seed_dropped_at` timestamptz NULL | all `included` |
| `devices` | `backup_seed_protocol_version` integer NULL | `included` |
| `backup_sla_configs` | `seed_overdue_grace_days` integer NOT NULL DEFAULT 30 CHECK 1–365 | `included` |
| `backup_sla_events` | `notification_held` boolean NOT NULL DEFAULT false | `included` |

The job row is the authority for promotion and reconcile: series, ordinal, slice kind and base epoch are stamped at dispatch and never taken from a result or manifest. `seed_result` keeps the parsed flat `seed*` scalars for promotion and diagnostics. NULL `coverage_kind` keeps today's meaning.

**Plan decision: the grace lives on the SLA config** (home: SLA config dialog; level: org; resolver: smallest grace among active SLA configs targeting the device, else 30). Places configured: 0 before, 1 after (Settings rule 9).

### Status `checkpointed`

Terminal. Not in `IN_FLIGHT_BACKUP_JOB_STATUSES`, `RESTORABLE_BACKUP_JOB_STATUSES` or `DEGRADED_BACKUP_JOB_STATUSES` (`db/schema/backup.ts:102-131`), nor in `INCREMENTAL_BASE_JOB_STATUSES` (`jobs/backupWorker.ts:1080`). New constant `SEED_CHECKPOINT_JOB_STATUSES = ['checkpointed']`. The helper never names a database status: the API derives `checkpointed` from `seedCoverageKind = seed_checkpoint` on a job stamped with a series or a seed block.

### Capability `backupSeedProtocolVersion`

- `--protocol-info` (`printProtocolInfo`, `agent/cmd/breeze-backup/storage_session.go:54`) gains `backupSeedProtocolVersion` in `backupipc.ProtocolInfo`. **Only value 1 exists:** understands the seed block, bounded slices, carry-forward, metadata resume, checkpoint publish and the reconciliation slice. In v2 only Windows helpers report 1; others report 0. The write protocol stays 2 (`backupHelperProtocols.ts:53-60`).
- The heartbeat forwards it as the Hyper-V capability does (`agent/internal/heartbeat/backup_version.go:401-416`). The column write copies `hypervCheckpointProtocolColumnWrite` (`services/backupHelperProtocols.ts:76`): number → 0 or 1, `null` → NULL. A positive value never survives a `null` beat.
- Gate: a seed block is sent only when `BACKUP_PROGRESSIVE_SEEDING` allows the org (`off` default, `canary` with `BACKUP_PROGRESSIVE_SEEDING_ORG_IDS`, `on`), the effective capability is 1, the job is file mode to a brokered S3-compatible destination, and the selection's series (if any) has no hold. Precedent: `services/backupHypervCheckpointFlag.ts`, `system/connections/internalEnvVars.ts`.

### Command payload `seed` block (W03a writes, W04b reads)

| Field | Type | Meaning |
|---|---|---|
| `protocolVersion` | int | 1 |
| `seriesId` | uuid or null | null: a later run with no open series |
| `baseEpoch` | int | series epoch the slice builds on (0 with no series); echoed in the result, the job row wins |
| `ordinal` | int | 1 for the first slice |
| `sliceKind` | `seed` or `reconcile` | |
| `baseSnapshotId` | string or null | provider snapshot id of the exact base; null only for ordinal 1 of a first backup |
| `baseManifestSha256` | string or null | that base's attested manifest digest |
| `layoutFingerprint`, `filterFingerprint` | string | the inventory is tied to both (W04a) |
| `sliceMaxSeconds` | int | the hard stop: 3,600 for a series' first slice, 28,800 otherwise, counted from the first checked object or admitted file |
| `windowClosesAt` | ISO string or null | a second hard stop as a clock time, so queue and walk time cannot carry a slice past the window |
| `stopPublishSeconds` | int | 900: a stop request publishes within this |
| `reserveSeconds` | int | 7,200: time kept back from the session deadline for publish |
| `lowWaterFraction` | number | 0.10 of calls and of resolved objects |

Order is fixed in the helper (user profile folders, then size ascending); there is no priority or bandwidth field.

**Plan decision: the first slice of a later run names a base.** It is the attested base dispatch already pins (`backup_jobs.base_snapshot_id`). Reason: carry-forward needs one, or that run's first checkpoint would list only walked files. If that base is missing or its layout does not match, the run keeps today's full fallback (it has no checkpoint entries to lose); "never runs full" applies to a slice whose base is a checkpoint.

**Plan decision: low-water 10 percent and 2 h reserve.** Reason: an 8 h hard stop inside a 24 h session leaves slack, so the reserve binds only for a slice that waited in a queue; 10 percent keeps the publish's own calls inside the ceilings.

### Session envelope and renew (W03a, W04b)

- Envelope gains `limits: { maxCalls: int, maxResolvedObjects: int }` (today 200,000 and 2,000,000, `services/backupStorageWriteSessions.ts:107-114`).
- The renew response gains `usage: { calls: int, resolvedObjects: int }`. The helper counts locally between renewals and uses the larger.
- Both additive. Not verified: that every Go decoder of the envelope ignores unknown fields (no `DisallowUnknownFields` found in `agent/internal/backup`, `agent/cmd/breeze-backup`, `agent/internal/backupipc`).

### Progress frame (`backupipc.BackupProgress`, `backup_run` only, `omitempty`)

`seedPhase`; `seedFilesInventoried`, `seedBytesInventoried` int64; `seedInventoryComplete` bool; `seedFilesCovered`, `seedBytesCovered` int64; `sliceSecondsLeft`, `sliceCallsLeft`, `sliceObjectsLeft` int64; `sliceStopReason`. Progress is written to the job row only: it never writes series counters or `last_advance_at`. An advance of `seedFilesInventoried` counts as progress for the stale-job reaper for at most 12 h per job.

### Result (flat scalars) and manifest

Result: top-level scalars only, never a nested object. Result bounding drops top-level containers when over budget (`agent/cmd/breeze-backup/result_bounds.go:676`, `reduceToScalars`), and the ingress schema strips undeclared keys (`routes/backup/resultSchemas.ts:88`, a plain `z.object`).

| Field | Type |
|---|---|
| `seedCoverageKind` | `seed_checkpoint` or `selection_complete` |
| `seedSeriesId`, `seedOrdinal`, `seedBaseEpoch` | echoes; a mismatch with the job row fails the result (`seed_result_mismatch`) |
| `seedCaptureStartedAt`, `seedCaptureEndedAt`, `seedCutoffAt` | ISO strings (`seedCutoffAt` reconcile only) |
| `seedFilesCovered`, `seedBytesCovered`, `seedFilesInventoried`, `seedBytesInventoried` | int64 |
| `seedFilesCarried`, `seedFilesReplaced`, `seedFilesDroppedByFilter`, `seedFilesDroppedDeleted` | int64; the four outcomes of base entries, which must add up to the base's entry count. The unit is manifest entries (directories and symlinks included, duplicates counted), as `FilesBackedUp` counts today; retention's release rule compares in the same unit (#14072) |
| `seedBytesRemaining` | int64; reconcile only: what the slice found and did not capture |
| `seedInventoryComplete` | bool |
| `seedStopReason` | `slice_time`, `hard_stop`, `session_time`, `calls`, `objects`, `inventory_exhausted`, `stop_requested`, `deferred_for_update`, `deferred_for_reboot`, `disk_full`, `base_unavailable` |
| `seedUnknownSubtrees`, `seedOutstandingFiles`, `seedLiveRoots` | int |
| `seedDeclinedReason` | `unsupported_destination`; present when the helper declined the seed block and ran today's path |

The WebSocket result path forwards fields by name (`routes/agentWs.ts:2234-2249`), so each scalar is added there too.

Manifest (`Snapshot` JSON, inside the attested bytes): top-level scalar `coverageKind` (the manifest scanner rejects non-scalars for requested fields, `services/backupManifestScanner.ts:279`), plus nested `coverage` for full-manifest readers: `seriesId`, `ordinal`, `captureStartedAt`, `captureEndedAt`, `cutoffAt`, `inventoryComplete`, `pendingRoots` (at most 2,000 directory paths two levels below each root that still hold uncovered files, with `pendingRootsTruncated`), `unknownSubtrees` (at most 2,000 paths), `rootViews` (per root: `shadow`, or `live` when any current entry under it was captured without a shadow copy; entries carry a `capturedLive` flag), `outstanding` (at most 2,000 files, each with a reason code `too_large_for_session`, `unreadable` or `set_aside_after_crashes`). No `pendingObjects`.

**Plan decision: lists capped at 2,000.** Reason: the restore view and the operator list need examples and counts, not every file outside the manifest; counts travel in the result.

### Compatibility

| Helper | API | Behaviour |
|---|---|---|
| old | new | Capability 0, so no seed block and no series; today's runs. Envelope and renew additions ignored. |
| new | old | No seed block arrives, so today's path; never a checkpoint. The capability field is stripped by the old heartbeat schema. |
| new, then downgraded | new | The next beat stores 0. Delivery of a seed job refuses it as a reason-coded cancel; the series takes `hold = helper_downgraded`; scheduled ticks create ordinary jobs whose base selection ignores checkpoints. Capability returns → hold clears → continues from the promoted base. |
| new, destination without a digest tier | new | The helper declines the block (`seedDeclinedReason`), the run continues on today's path, the series takes `hold = unsupported_destination` until a layout change or an operator resume. |
| any | new, flag off | No seed block is dispatched. Open series take `hold = paused`, `seeding_disabled`; checkpoints stay retained and restorable. |

Readers (W02b, W02c) merge before any writer (W03a promotion, W04c capability).

## W00: measurement (tests only)

**Fixture distribution (both parts):** path length mean 110, p99 260 characters, 2 percent non-ASCII; file sizes 70 percent under 64 KiB, 25 percent 64 KiB–16 MiB, 5 percent larger; tree depth up to 12. Gated by `BREEZE_BACKUP_ACCEPTANCE=1` (precedent: `__tests__/integration/backupFileIndexMillionEntries.acceptance.integration.test.ts`; new for the agent).

### W00a (agent)

Files: create `agent/internal/backup/seed_scale_acceptance_test.go`, `agent/internal/backup/seedscale_fixture_test.go`, `agent/internal/backup/seedscale_rss_{unix,windows}_test.go`.

**Plan decision: a real temporary tree of sparse files, sizes scaled down 1,000×.** Reason: the walk must be measured, and per-file memory does not depend on file size.

1. Generate the tree; drive `collectBackupFiles` (`agent/internal/backup/backup.go:1831`) and then `createSnapshotWithProgress` (`snapshot.go:826`) against the fake write backend (`storagesession/write_testsupport_test.go`). Measurement starts before the walk.
2. Sample `runtime.MemStats.HeapInuse` every second, and read peak process memory as the OS reports it at the end (`getrusage` max RSS; Windows peak working set). Precedent: `agent/cmd/breeze-yarac/rss_unix.go`, `agent/cmd/breeze-yarac/rss_windows.go`.
3. Record both peaks, walk time, manifest bytes, journal bytes and journal load time at 2 M and 5 M files, with a 2 M base manifest decoded (`incremental.go` loads it whole). Write to `BREEZE_BACKUP_ACCEPTANCE_OUT`.

Command: `cd agent && BREEZE_BACKUP_ACCEPTANCE=1 go test -run TestSeedScale -timeout 3h ./internal/backup/`.

### W00b (API)

Files: extend `__tests__/integration/backupFileIndexMillionEntries.acceptance.integration.test.ts` and `backupIndexDeltaPerf.acceptance.integration.test.ts`; create `jobs/backupRetention.liveSetScale.acceptance.test.ts`.

1. Live-set bytes of the GC mark pass for one identity holding a series hand-off (promoted plus predecessor, mostly shared keys) at 2 M and 5 M keys.
2. Streamed manifest size and parse time at 5 M entries against `MANIFEST_STREAM_MAX_BYTES` (2 GiB).
3. Out-of-band hydration of a 2 M-entry checkpoint, then a successor adding 100,000 entries.

### Thresholds that decide W08

| Measure | Pass | If it fails |
|---|---|---|
| Helper peak process memory, 2 M files plus a 2 M base, from the walk | ≤ 1.5 GiB (heap ≤ 1 GiB) | W08b if the base manifest accounts for over half; else file a helper memory issue |
| Same, 5 M | ≤ 3 GiB (heap ≤ 2 GiB) | same |
| Manifest size at 5 M | ≤ 1.5 GiB (75 percent of the stream cap) | W08a and W08b |
| GC live set at 5 M keys | ≤ 307 MiB (80 percent of the 384 MiB default) | W08c |
| Successor hydration, +100,000 entries | ≤ 5 min | file an index issue; restore waits on indexing |
| Full hydration, 2 M | ≤ 30 min | same |

Arithmetic from the code comment (`jobs/backupRetention.ts`: 170–180 bytes per 132-character key) predicts about 360 MB at 2 M and about 900 MB at 5 M, so W08c is likely required. Not measured.

## W02: schema and readers (feature off)

### W02a: schema and registries

Migrations (newest committed at `7226600702` is `2027-02-17-110000-device-group-admissions.sql`; re-check at dispatch and sort after the newest):

- `2027-02-18-100000-backup-status-checkpointed.sql`: `ALTER TYPE public.backup_status ADD VALUE IF NOT EXISTS 'checkpointed';` alone (precedent `2027-02-10-100500-invoice-status-refunded.sql`).
- `2027-02-18-100100-backup-snapshots-id-org-uq.sql`: first line `-- @no-transaction`; `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS backup_snapshots_id_org_uq ON backup_snapshots (id, org_id)` (precedent `2026-05-17-a-devices-scale-indexes.sql`). A non-partial unique index is a valid FK target. It drops an `INVALID` leftover of the same name first.
- `2027-02-18-100200-backup-seed-series.sql`: table, RLS enabled and forced with the four `breeze_org_isolation_*` policies, FKs, indexes, the new columns, and device-move handling: redefine `breeze_device_child_orgid_tables()` verbatim from its newest definition (at `7226600702`: `2027-02-05-110000-ai-unattended-exposure-device-move.sql`) with `backup_seed_series` in the exclusion list, plus an AFTER UPDATE OF `org_id` trigger on `devices` that deletes the device's series (precedent `2027-01-31-120000-backup-tree-checkpoints.sql`, whose LOCKS section this file follows). Writes no rows.

Device move: **delete** (the series names a source-org config). Moved checkpoints keep their rows; `seed_series_id` becomes NULL (orphan rule in W02b).

Registries:

| Registry | Entry |
|---|---|
| `CORE_ORG_CASCADE_DELETE_ORDER` (`services/tenantCascade.ts:263`) | `backup_seed_series` |
| `services/orgMergeRegistry.ts` | `repoint` |
| `CORE_TENANT_EXPORT_POLICY` (`services/tenantExportPolicyRegistry.ts:51`) | new table (`included`); the new columns of the existing-tables contract |
| `CASCADE_ORDER_SET_NULL_EDGE_BREAKS` (`services/tenantCascade.ts:1618`) | the two series → snapshot pointer constraints |
| `CORE_DEVICE_CASCADE_DELETE_TABLES` (`services/deviceCascadeTables.ts:138`) | `backup_seed_series` |
| `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (`routes/devices/core.ts:255`) | `backup_seed_series` |
| `CORE_DEVICE_ORG_MOVE_DELETE_TABLES` (`routes/devices/core.ts:438`) | `backup_seed_series` |
| `__tests__/integration/rls-coverage.integration.test.ts` | none (shape 1 is auto-discovered) |
| `__tests__/integration/deviceOwnershipEpochs.integration.test.ts` | exclusion set gains `backup_seed_series` |

Tasks (all Opus):

1. Enum migration; Drizzle `backupStatusEnum` and `SEED_CHECKPOINT_JOB_STATUSES`.
2. Unique-index migration; Drizzle `uniqueIndex('backup_snapshots_id_org_uq')`.
3. Series migration and Drizzle schema (`db/schema/backup.ts`; composite FKs declared in Drizzle for `routes/devices/moveOrg.coverage.test.ts`).
4. Column additions on the five existing tables, Drizzle and `db/schema/devices.ts`.
5. Registry entries above.
6. Integration suite `__tests__/integration/backupSeedSeries.integration.test.ts`: cross-org forge refused (42501); a series pointer to another org's snapshot refused by the FK; one open series per key with NULL `feature_link_id` and NULL `backup_mode` (proves `NULLS NOT DISTINCT`); org merge repoints; device move deletes the series and nulls snapshot and job pointers; device delete and org erasure succeed with series, jobs and snapshots present.
7. `pnpm db:check-drift`; full API unit suite (`cd apps/api && npx vitest run`; `orgMerge.test.ts` reds only in the full run); `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; the cascade, export and merge integration suites.

Parallel groups: {1, 2}, then {3, 4}, then {5, 6}, then 7.

### W02b: storage readers

Files: `jobs/backupWorker.ts` (base selection), `jobs/backupRetention.ts`, `services/backupSnapshotReconcile.ts`, `services/backupResultPersistence.ts` (GFS only), new `services/backupSeedRetention.ts`.

1. Base selection (`backupWorker.ts` ~1250–1400): `INCREMENTAL_BASE_JOB_STATUSES` unchanged. A job with `seed_series_id` may take only its series' `base_snapshot_db_id`, attested `verified` as today's `requireAttestedBase` rule demands (`backupWorker.ts:1265`, `:1350`). Any other job ignores `coverage_kind = 'seed_checkpoint'`.
2. Retention, kept: per series the latest promoted checkpoint, a pending one, and anything under a restore pin or legal hold. Checkpoints are outside `maxVersions` grouping and GFS. A predecessor is released only when its successor is promoted (`seed_promoted_at` set), its `file_index_status = 'complete'`, **and** the index agrees with the slice's own account: the count of predecessor paths absent from the successor equals `seedFilesDroppedByFilter + seedFilesDroppedDeleted`. A dropped checkpoint (`seed_dropped_at` set) is released at once, pins and holds excepted.
3. Retention, closed series and orphans: the last checkpoint of a series closed without a successor (superseded, or series NULL after a device move) is released by a later complete snapshot of the **same selection key** (device, config, feature link, mode), or by the config's `retentionDays` (`GfsConfig`, `jobs/backupRetention.ts:112`) counted from the checkpoint's own `capture_ended_at` (so it does not depend on a series row a device move deleted), whichever comes first. A snapshot of another selection never releases it.
4. GC: marks retained checkpoints like any retained snapshot; the hand-off pair never loses a shared key.
5. Reconcile: the scanner's requested fields gain `coverageKind`. A manifest with `seed_checkpoint` is never submitted as `completed` and never promoted (a reconcile-found manifest has no attestation: `services/backupResultPersistence.ts:998` binds attestation to `source === 'agent'`). It stays unadopted and ages out under the orphan window. A storage-found `selection_complete` manifest of a job stamped with a series is not adopted either: reconcile would record it `completed` without its skip and error counts (`services/backupSnapshotReconcile.ts:1312`). The series stays open and reconciles again.
6. Result persistence: no GFS tags and no `expiresAt` on a checkpoint.
7. Integration: retention with checkpoints present; a predecessor kept until its successor's index completes; a closed series released by a same-key snapshot and not by another selection's; GC during a hand-off; retention racing a promotion; legal hold on a predecessor; reconcile of a lost checkpoint result stays unadopted.

Parallel groups: {1, 5, 6} ∥ {2, 3, 4}; then 7. Extend `__tests__/integration/backupRetentionPins.integration.test.ts`, `backupGcReclamation.integration.test.ts`, `backupAttestedBase.integration.test.ts`.

### W02c: status readers

Files: shared `packages/shared/src/utils/backupHealth.ts`, `packages/shared/src/types/backupHealth.ts`; API `services/backupHealthReadModel.ts`, `backupHealthRows.ts`, `aiToolsBackup.ts`, `portal/backupReadModel.ts`, `portal/deviceReadModel.ts`, `jobs/backupSlaWorker.ts`, `routes/backup/{restore,dashboard,readinessCalculator,verificationScheduled}.ts`.

1. Read first (no code): how breach events reach notifications, and how an SLA config maps to selections. Known at `7226600702`: `createBreachEvent` (`jobs/backupSlaWorker.ts:332-380`) inserts one event per open (config, device, type) and publishes `backup.sla_breach` once, at insert, when `alertOnBreach`; RPO is evaluated **per device** from its newest restorable job of any config (`:229-262`); targets are devices and groups. Write the findings into the PR body.
2. Shared: `mapBackupJobStatus('checkpointed')` → `in_progress`; `BackupHealthRow.seed` (`phase`, `hold`, `holdReason`, coverage counters, `lastCheckpointAt`, `stalled`, `overdue`) or null; health `warning` with a "seeding" label, `critical` when stalled or overdue.
3. Read model joins the open series.
4. SLA: `rpo_breach` is still recorded; compliance is unchanged because it is "no unresolved breach" (`services/backupSlaSummary.ts:56`). Only the notification is held: when the device has never had a restorable job of any config and has an open, unstalled series within its grace, the event is inserted with `notification_held = true` and not published. W03b publishes held events when the grace runs out or the series stalls; a series that closes `protected` resolves them unpublished.
5. Restore: a checkpoint allows file restore of listed files once `seed_promoted_at` is set and its index is complete; bare-metal and "whole selection" are refused with a reason.
6. Scheduled verification skips checkpoints (plan decision: they are short-lived); manual verification is allowed and reports "listed files only". Dashboard, readiness, AI tool and portal: checkpoints labelled, never counted as complete restore points.
7. Tests: unit per reader; a held breach leaves compliance unmet; a breach on a device with no open series publishes at once; a breach on a seeding device that once had a restorable job publishes at once; real-Postgres health row for a seeding device.

**Plan decision: the hold is per device and only for a device with no restorable job ever** (design 2.9). Reason: RPO and breach events have no selection (task 1), so a per-selection hold cannot be computed. A device that had a restore point and lost it publishes at once, whether or not a series is open.

Parallel groups: {1}, then {2}, then {3, 4, 5, 6}, then 7.

## W03: API behaviour (inert until W04c)

### W03a: gate, dispatch, schemas, promotion

Files: new `services/backupProgressiveSeedingFlag.ts`, `services/backupSeedBlock.ts`, `services/backupSeedPromotion.ts`; modify `system/connections/internalEnvVars.ts`, `routes/agents/{schemas,heartbeat,enrollmentDeviceWrite}.ts`, `services/{backupHelperProtocols,commandDelivery,backupStorageWriteSessions,backupStorageSessions,backupProgress,backupResultPersistence,backupAttestationVerify}.ts`, `routes/backup/resultSchemas.ts`, `routes/agentWs.ts`, `jobs/{queueSchemas,backupWorker,staleCommandReaper}.ts`.

1. Flag module, env var docs, capability: schema field, column write, delivery refusal on a downgrade beat (copy the Hyper-V tests: `routes/agents/heartbeat.test.ts`, `services/hypervCheckpointDelivery.test.ts`).
2. Seed block builder and dispatch stamp (`backupWorker.ts`): fingerprints, exact base and digest, `sliceMaxSeconds` by ordinal; stamp series, ordinal, kind and `seed_base_epoch` on the job; open the series for a first backup (Contracts).
3. Envelope `limits`, renew `usage`.
4. Schemas and fail closed: declare every `seed*` scalar in `backupCommandResultSchema` (`routes/backup/resultSchemas.ts:88`) and `backupProcessResultSchema` (`jobs/queueSchemas.ts:54`), and forward each in the WebSocket result mapping (`routes/agentWs.ts:2234-2249`). A job dispatched with a seed block whose result has neither a valid `seedCoverageKind` nor `seedDeclinedReason` is recorded `failed` with reason `seed_result_missing`, never `completed` (the collapse to `completed` is `services/backupResultPersistence.ts:1092-1105`). Store the parsed scalars in `seed_result`. Tests: a normal result, an over-budget result after tiers 3 and 4, a queued result, an outbox-redelivered result (`agent/internal/heartbeat/backup_result_outbox.go`) and a reconcile-found result.
5. Promotion step (a), on an accepted publish of either coverage kind from a job stamped with a series: one statement under the selection advisory lock (`selectionLockKey`, `services/backupJobCreation.ts:81`): job `checkpointed` for a `seed_checkpoint` (a `selection_complete` keeps the ordinary terminal status); series `pending_snapshot_db_id` set by CAS `WHERE id = job.seed_series_id AND epoch = job.seed_base_epoch AND pending_snapshot_db_id IS NULL AND device_id = job.device_id`; `pending_since = now`; snapshot seed columns. It refuses (job `failed`, `seed_checkpoint_mismatch`) unless `seedFilesCarried + seedFilesReplaced + seedFilesDroppedByFilter + seedFilesDroppedDeleted = base.file_count`. A CAS miss leaves the job `failed` (`seed_epoch_conflict`); its snapshot ages out. Duplicate delivery returns the committed result. Triggers out-of-band index hydration (`hydrateSnapshotFileIndex`, `services/backupSnapshotFileIndex.ts:940`).
6. Promotion step (b) is one idempotent function, `settlePendingSeedSnapshot(seriesId)`, keyed on the exact pending snapshot and epoch. It reads the snapshot's attestation state and is called from two places: the attestation decision in `defaultVerifyDeps.finish` (`services/backupAttestationVerify.ts:426`; the decision is written at `:466-490`), and the seed monitor for every series with a pending snapshot (W03b), because a missing or already-decided attestation skips `finish` (`:225-234`) and parking happens in `defer` (`:526-536`). It requires the attested manifest's `coverageKind` to equal the result's `seedCoverageKind`. `verified` on a pending snapshot: set `base_snapshot_db_id`, `epoch + 1`, `next_ordinal = job ordinal + 1`, counters from the job's `seed_result`, `seed_promoted_at`, `last_advance_at = next_eligible_at = now`, `consecutive_failures = 0`, `window_seconds_since_advance = 0`, clear pending; a reconcile slice stores `seedBytesRemaining` and sets `reconcile_attempts` to 0 when it shrank, else +1. A `selection_complete` closes the series (`protected`, `protected_at`, `closed_at`). `mismatch`, an attempt parked at `MAX_VERIFY_ATTEMPTS` (`:52`, `:536`), or no decision 6 h after `pending_since` clears pending, keeps the base and sets `seed_dropped_at` on the snapshot so retention retires it.
7. Progress and reaper: `services/backupProgress.ts` writes the seed progress fields to the job only, and advances `last_progress_at` on inventory advance. `jobs/staleCommandReaper.ts` (no-transfer window, `:144-160`) reaps a seed job whose only advance for 12 h was inventory, reason `seed_inventory_timeout`. The v1 task that wrote series counters from progress is deleted.
8. Integration: two promotions racing; publish then verify; verification failure keeps the base; a job of another device cannot promote into the series; lost acknowledgement then reconcile does not promote; result without seed fields fails closed; old and new helper.

Parallel groups: {1, 3}, {2, 4}, then 5, then 6, then {7}, then 8. File-index completion is the third, separate condition (restore, W02c; predecessor release, W02b).

### W03b: continuation and operator control

Files: new `services/backupSeedContinuation.ts`, `jobs/backupSeedMonitor.ts`, `routes/backup/seedSeries.ts`; modify `routes/backup/helpers.ts`, `services/backupSeedBlock.ts`, `services/backupJobCreation.ts`, `jobs/backupSlaWorker.ts` (held-event release only), `services/eventBus.ts`, `routes/backup/index.ts` (mount).

1. Window: reuse the evaluator that exists. `isWithinBackupWindow(schedule, now, fallbackTimezone)` (`routes/backup/helpers.ts:254`, exported, no caller at `7226600702`), built on `parseWindowTime` (`:100`); the scheduler already applies the window through `isScheduledTimeWithinWindow` (`:238`) inside `getDueOccurrenceKey` (`:274`, called from `jobs/backupWorker.ts:317`). Add `backupWindowCloseAt(schedule, now, fallbackTimezone)` beside them; the seed block shortens `sliceMaxSeconds` to the close. (v1 said nothing reads the window: wrong.)
2. Seed monitor (repeatable, every 5 min, `withSystemDbAccessContext`): a series is due when it is open, has no hold, has no job in `IN_FLIGHT_BACKUP_JOB_STATUSES` for its key, has no pending snapshot, `next_eligible_at <= now`, and the window is open. Due → create the slice job through `backupJobCreation.ts` under the selection lock. Window closed → `hold = waiting_for_window`, cleared when it opens. This is the only continuation path: no enqueue after promotion. The same due test runs under that lock on every path that can start a job for the key: the monitor, the scheduled tick, a manual request and catch-up (`services/backupJobCreation.ts:145-152`, `:269`; `jobs/backupWorker.ts:1521-1533`); a job waiting for catch-up counts as in flight. Each pass also calls `settlePendingSeedSnapshot` for series with a pending snapshot.
3. Slice outcomes (`backupSeedContinuation.ts`): a failed slice increments `consecutive_failures` and sets `next_eligible_at = now + min(6 h, 15 min × 2^(n−1))`. A slice the agent deferred (`seedStopReason` `deferred_for_update` or `deferred_for_reboot`) is not a failure: `next_eligible_at = now + 15 min`, counter unchanged.
4. Layout and filter at dispatch: a different `layout_fingerprint` closes the series `superseded` (`close_reason = layout_changed`) and opens a new one with `restarted_from_bytes`; a different `filter_fingerprint` is updated in place and the series continues.
5. Selection join: scheduled and manual creation during an open seed stamp the series on the new job; a tick while a slice runs keeps #13539's skip.
6. Stall: the monitor adds its interval to `window_seconds_since_advance` while the window is open. `hold = stalled` with `no_promotion_72h` at 72 h, or `not_converging` at `reconcile_attempts >= 3`. Events `backup.seed_stalled` and `backup.seed_overdue` (grace from `opened_at`), one each per series; both publish the series' held SLA events and clear `notification_held`.
7. Routes: list series for a device; outstanding files (the base checkpoint's `coverage.outstanding`, full-manifest read); pause and resume (permission `DEVICES_EXECUTE` plus MFA, as job cancel). Pause sends the job-targeted `backup_stop` to a running slice. Resume clears `paused`, `stalled` and `unsupported_destination`.
8. Integration: back-to-back slices; a lost enqueue recovered by the monitor; a scheduled tick and the monitor racing start one slice; a failed first slice retried as ordinal 1; a snapshot whose attestation never decides is dropped and retired; backoff doubling and reset; a deferred slice not counted; window close shortens the bound; layout change supersedes; filter change continues; pause while running; manual request during a gap.

Parallel groups: {1, 4, 7} ∥ {2, 3, 5}; then 6; then 8. The v1 bandwidth task is removed (design §4).

**Plan decision: stall counts open-window time, monitor-accumulated.** Reason: a closed window or a powered-off machine must not stall a series; one integer avoids a window-history table.

## W06: digest-bound uploads (prerequisite of W04b)

**W06a (API):** `services/backupStoragePresign.ts`, `services/backupStorageWriteSessions.ts`, `routes/agents/storageSessions.ts` (its request schema drops digests and refuses `head` today, `:161-179`).

1. PUT entries accept `sha256` (tier A, signed as `x-amz-checksum-sha256`) or `md5` (tier B, signed as `Content-MD5`, single-part only); multipart part entries accept a per-part digest of the same tier.
2. Operation `head` (checksum mode requested), counted against resolved objects.
3. `STORAGE_WRITE_CAPABILITIES` (`backupStorageWriteSessions.ts:105`) gains `digest_put` and `head`.
4. Unit tests on the presign; extend `__tests__/integration/backupStorageWriteSessions.integration.test.ts`.

**W06b (agent):** `agent/internal/backup/storagesession/write_provider.go`, `agent/internal/backup/journal_verification.go`, new `agent/internal/backup/digest_probe.go`.

1. Probe once per storage identity, single-part and multipart separately: PUT a probe object under the run's reserved prefix with each tier, HEAD it, and PUT one with a wrong digest, which the provider must reject. Record the tier proved for each upload kind (A preferred). Agent-local in the state directory, refreshed after 7 days.
2. Send the digest on every upload; the journal records digest and tier.
3. Resume check by `head` only, in parallel: tier A accepts the stored SHA-256 checksum; tier B accepts the length together with an ETag equal to the sent MD5; multipart is accepted on the composite of per-part digests. An entry without that evidence is uploaded again. A seed slice never calls `readBackStoredObject` (`journal_verification.go:416`) and never re-hashes the source. A lost upload acknowledgment is settled by `head` too, in place of today's download (`storagesession/write_provider.go:997`, `:1116-1122`).
4. An ordinary (non-seed) resume uses `head` evidence in place of the read-back when present and keeps today's local hash.
5. A destination with neither tier: the helper declines the seed block (`seedDeclinedReason = unsupported_destination`) and runs today's path.
6. Tests: a fake backend that fails the test on any GET, and a source reader that fails it on any read, during the resume check; a backend that lies about checksums; a backend that accepts a wrong digest proves no tier; an ETag that is not the MD5 (encrypted bucket) proves no tier B.

**Plan decision: the probe result is agent-local.** Reason: it describes what this helper sees at this destination and needs no schema. Not verified: whether GC reclaims the probe object under a prefix that is never published.

## W04: helper (dark until W04c)

### W04a: inventory and order

Files: new package `agent/internal/backup/seedinventory/` (store, walk, sort, cursor, tests); modify `agent/internal/backup/backup.go` (`collectBackupFiles` gains an inventory path).

**Plan decision: no new dependency.** The inventory is sorted fixed-record segment files with a done bitmap in the helper's backup state directory, written under the trusted state directory rules. Reason: the agent has no embedded store today, and one would need a supply-chain review.

1. Record: path, size, mtime, volume serial and file id. No priority class.
2. Cache rules: the inventory names both fingerprints. Missing, torn or tied to other fingerprints → rebuilt by a walk joined against the base manifest (what the base lists is done).
3. Resumable walk: a cursor of finished directories survives a crash.
4. Fixed order by external sort: user profile folders under the selection, then size ascending.
5. Free-space check before each segment write; a full disk ends the slice with `disk_full`.
6. The state directory is excluded from the selection in its live and shadow-copy path forms.
7. Inventory advance is reported through the progress frame (counted by the reaper up to 12 h, W03a).
8. Scale test at 5 M records against the W00a memory budget; a torn segment and a fingerprint change rebuild.

Parallel groups: {1}, then {2, 3, 4, 5, 6}, then {7, 8}.

### W04b: bounded slices and checkpoint publish

Files: `agent/cmd/breeze-backup/exec_backup.go` (seed block), `agent/cmd/breeze-backup/main.go` (stop handling), `agent/cmd/breeze-backup/result_bounds.go`, `agent/internal/backup/snapshot.go`, `agent/internal/backup/backup.go`, new `agent/internal/backup/seed_slice.go`, `agent/internal/backupipc/types.go`, `agent/internal/backup/storagesession/write_provider.go` (limits, usage), `agent/internal/heartbeat/backup_delivery.go`.

1. Parse and validate the seed block; ignore it without capability; decline per W06b.
2. Carry-forward: load exactly `baseSnapshotId` and check `baseManifestSha256`; the manifest is the base's entries plus this slice's files. Carried entries keep their object keys, root membership and capture flags. Security-descriptor references are remapped into the new table as journal resume does (`snapshot.go:1567`); `Junctions` are merged; `Size`, `IncompleteFiles`, `IncompleteFilePaths` and `VolatileFiles` are recomputed from the entries (`snapshot.go:249-275`). Entries matching the current excludes are dropped. Every base entry is counted under exactly one of the four outcomes. A missing or mismatched base fails the slice with `base_unavailable` and never runs full (today's full fallback: `backup.go:1267`).
3. Admission and stop: admit a file only if its estimated transfer at the rate measured in this slice ends before the hard stop (`sliceMaxSeconds` from the first checked object or admitted file, or `windowClosesAt`, whichever is sooner), inside session time less `reserveSeconds` and above the call and object low-water. At the hard stop, abandon running uploads and publish. A stop request (pause, update, reboot) publishes within `stopPublishSeconds`, and an update or reboot waits that long for the helper to go idle; today's targeted stop waits only `backupStopDrainTimeout` (`main.go:82`, 20 s, `backupipc/types.go:226`), so the seed path acknowledges at once and publishes asynchronously.
4. Files that do not fit: a file larger than an ordinary slice gets a slice of its own (admitted first, session time less reserve); one larger than a session at the measured rate is recorded outstanding (`too_large_for_session`). A file in flight at two abnormal slice ends in a row is put off until the series has nothing else to upload and then tried once more, alone. Only a third abnormal end sets it aside (`set_aside_after_crashes`). Unreadable files are recorded (`unreadable`) and not retried until reconciliation.
5. Resume of an unpublished slice uses only W06b's metadata check.
6. Manifest `coverageKind` and `coverage`; result flat `seed*` scalars; tier 4 (`lastResortStdout`, `result_bounds.go:762`) keeps the `seed*` scalars, which tier 3 already keeps.
7. Progress fields. The heartbeat does not start a seed slice while a self-update or an agent-initiated reboot is pending, and reports `deferred_for_update` / `deferred_for_reboot`; when one becomes pending during a slice it sends the stop request first. Today's busy-backup deferral is `agent/internal/heartbeat/heartbeat.go:9577-9581` (`backupHelperIdle`, `noteUpgradeDeferredByBackup`); the reboot side is #13812.
8. Fake-clock tests across 24 h, 108 h and 7-day boundaries with a crash after a PUT, the manifest upload, promotion and a lost acknowledgement (extend `brokered_write_test.go`, `brokered_multisession_test.go`, `storagesession/write_provider_clock_test.go`); a three-slice seed whose final manifest holds every file once with the right access-control data; a missing base fails instead of running full; a result over budget keeps its seed fields.

Parallel groups: {1, 7}, then {2, 4, 5}, then 3, then 6, then 8. The v1 bandwidth limiter and `seed_bandwidth.go` are removed.

### W04c: reconciliation slice and capability

Files: new `agent/internal/backup/seed_reconcile.go`; modify `agent/internal/backup/backup.go` (a view per slice), `agent/cmd/breeze-backup/storage_session.go` (`printProtocolInfo`), `agent/internal/heartbeat/backup_version.go`.

1. A fresh view (shadow copy where available) and its time declared as the cutoff; full enumeration of the selection against the base.
2. Capture files that are new or whose size or mtime differs; re-read access control and attributes for every enumerated file, as an ordinary incremental does for a referenced file (`snapshot.go:1572-1575`); drop entries that match the excludes or whose parent listed successfully without them; keep a failed listing's entries and record the subtree as unknown.
3. A reconciliation slice that reaches its bound publishes a checkpoint like any slice and reports `seedBytesRemaining`; the next starts from a fresh view.
4. The slice that finishes enumeration and captures everything publishes `selection_complete` with the status an ordinary run gets today (`completed`, `completed_with_errors`, `partial`) and the same skip and error accounting. No shadow-copy requirement to close; `rootViews` records `shadow` or `live` per root and `seedLiveRoots` counts live ones.
5. Advertise `backupSeedProtocolVersion` 1 on Windows builds only (last commit of the part).
6. Tests: a tree that changes during the seed; a failed listing keeps its files; a reconcile at its bound publishes and the next converges; a root whose shadow copy failed closes with `live`.

## W05: web (8 locales each)

### W05a

Files: `apps/web/src/components/backup/DeviceBackupTab.tsx`, `DeviceBackupActiveJobs.tsx`, `BackupJobList.tsx`, `backupJobProgress.ts`, new `SeedSeriesRow.tsx`, their tests, `apps/web/src/locales/*/backup.json`.

1. Seeding row: phase, "N% of X backed up", files, last checkpoint, "uploading" when a slice runs; no time estimate. Outstanding files with reasons (W03b route). Notices: a root read live; "seed restarted after a policy edit" with `restarted_from_bytes`; stalled with its reason.
2. Pause and resume through `runAction`.
3. `checkpointed` label; drop the window forecast line for seed jobs.
4. (Sonnet) Locale strings.

### W05b

Files: `RestoreWizard.tsx`, `RestoreSnapshotStep.tsx`, `SnapshotBrowser.tsx`, `BackupHealthDeviceTable.tsx`, `SLADashboard.tsx`, `SLAConfigDialog.tsx`, their tests, `apps/web/src/locales/*/backup.json` (after W05a merges).

1. "Restore what's ready": restorable checkpoints selectable; `pendingRoots` shown as "not yet backed up".
2. Health table "Seeding" label; SLA dashboard "seeding (RPO not met)"; grace field in the SLA dialog.
3. (Sonnet) Locale strings.

## Deferred: one file across slices

Not in this plan (design 2.10). An upload cannot be completed under a later slice's reservation (`authorizeWriteKey`, `services/backupStorageWriteSessions.ts:148`); the janitor aborts open uploads under a finished prefix (`jobs/backupWriteSessionJanitor.ts`); chunk objects would need GC, the file index, restore authorisation and verification to follow more than one key per file; and chunks from different shadow copies could assemble a file that never existed. An oversized file is reported outstanding instead (W04b Task 4). It needs its own design.

## W08: only if W00 fails

W08a (API): paged manifest reader for GC, reconcile and hydration. W08b (agent): paged manifest writer and streaming base manifest. W08c (API): disk-backed GC marking. Readers (W08a, W08c) ship before W08b. Each gets its own plan once W00 reports.

## Risks and rollback

- **The flag gates only dispatch of seed slices.** `BACKUP_PROGRESSIVE_SEEDING=off`: no seed block is sent, open series take `hold = paused` (`seeding_disabled`), jobs run as today. Turning it on resumes from each promoted base. `BACKUP_PROGRESSIVE_SEEDING_LATER` (`off` default, `canary` with the same list, `on`) does the same for later backups in parts, and only where the first setting allows the org. While it is off, ordinary backups run beside an open later series, from its protected complete backup.
- **Readers are not behind the flag** (W02b, W02c: retention, GC, reconcile refusal, restore, health, SLA). Once any checkpoint exists they are never reverted: a reverted retention or reconcile would count a checkpoint as a complete restore point or delete a series' base.
- **Helper downgrade:** see Compatibility; the base is kept and not used by ordinary runs.
- **Promotion bug:** cannot overwrite a published snapshot; both steps move pointers under CAS on the job-stamped epoch.
- **Retention bug:** worst case loses a series' base; the series restarts from an earlier checkpoint or from scratch. Ordinary snapshots are untouched.
- **Cost:** one ordinary session at a time per selection (design §6); tenant-wide metering deferred (decision 6).
- **Code rollback:** schema is additive. Writers (W03a promotion, W03b, W04) can be reverted only with the flag off and no seed job in flight and no snapshot pending; readers cannot once a checkpoint exists.

## Lab checks owed

| Wave | Lab check |
|---|---|
| W00a | Real 2 M-file Windows tree: peak process memory from the walk vs the harness numbers |
| W02 | None beyond CI (migration replay on Postgres 16 and 18) |
| W03b | A window across midnight; pause during a running slice |
| W04b | View per slice; sleep and reboot mid-slice; agent self-update at slice time |
| W04c | Final restore compared by bytes and access control against the cutoff; checkpoint attestation end to end |
| W05 | Restore of an early folder after its predecessor was released |
| W06 | Which tier (A, B or none) each supported destination offers, with bucket encryption on; multipart and presigned uploads on the reference machine's provider (single-part passed both tiers on 2026-12-12) |

## Pilot gate (condition for the first canary)

On a real Windows machine with about 2 million files and a brokered destination; the canary flag is not set for any org until all six pass:

1. Start from an interrupted first backup with hundreds of GB already uploaded under the old journal.
2. During the seed, kill the helper, let a session expire, reboot the machine, let the agent update itself, and edit an exclude.
3. After each, the next eligible slice must publish additional restorable data.
4. Measure peak process memory from the start of the walk.
5. After a predecessor is released, restore an early folder and compare bytes and access control with the source.
6. Let the seed close, and compare a full restore against the cutoff.

## Not verified in code

- Nothing here has been built or run.
- Which digest tier each other supported destination offers; that a single-part ETag equals the MD5 with bucket encryption on. The reference machine's provider passed both tiers for signed single-part uploads on 2026-12-12, including rejection of a wrong digest (design §10); multipart, presigned URLs and an encrypted bucket were not probed.
- How long sealing and attestation take between slices; that time is idle.
- Whether the manifest records the root path behind each `path_N` label.
- How breach events reach notifications beyond `createBreachEvent`, and how an SLA config maps to selections (RPO is per device: W02c).
- What `partial` and `completed_with_errors` require today, case by case.
- The section 5 limits are read from code, not measured; the 4–7 GB is one observation.
- Two of the five #13538 failure causes (the first run's session loss and the helper exit).
- Unknown-field tolerance of every envelope decoder.
- Whether an agent-only self-update (no backup helper swap staged) restarts a running helper: the busy-backup deferral covers only a staged helper swap (`agent/internal/heartbeat/heartbeat.go:9577`). The agent's reboot entry points (#13812).
- Whether GC reclaims a probe object under a never-published prefix.
