---
title: Progressive seeding, implementation plan (waves W00 to W08)
date: 2026-12-08
spec: docs/superpowers/specs/backup/2026-12-08-progressive-seeding-design.md
status: DRAFT for maintainer review
tracking_issue: TBD
---

# Progressive Seeding: Implementation Plan

**Goal:** a first file backup of any size converges as a series of bounded slices, each ending in an immutable, restorable checkpoint, and ends in an ordinary snapshot consistent as of a declared cutoff. Read the spec first; section 9 decisions are binding here.

Code read on `025ad665e9`. `main` has since gained #13539 (`3eb71aa958`, skip a scheduled run while the selection runs, and `brokered_multisession_test.go`); W03b and W04b build on it.

## Waves

No part mixes `apps/api` with `apps/web` or `agent`, or exceeds eight tasks. Parallel parts are file-disjoint; a dependent part is cut from `main` after its dependency merges. Every part is inert until W04c advertises the capability and the flag allows the org.

| Id | Scope | Surface | Tier | Depends on | Ships |
|---|---|---|---|---|---|
| W00a | Scale harness, helper side: synthetic 2 M / 5 M selections on fake storage | agent tests | Opus | main | before W04 |
| W00b | Scale harness, API side: GC live set, manifest stream, file-index hydration at 2 M / 5 M | API tests | Opus | main | before W02b |
| W01a | #13541: throttle budget per unbroken stretch (already dispatched) | agent | Opus | main | **before the QA pause** |
| W01b | A running first backup grades `warning` with a "First backup running" label, not `critical` | shared, web (API tests only) | Opus (T1–T2), Sonnet (T3) | main | **before the QA pause** |
| W02a | Schema: `checkpointed`, `backup_seed_series`, seed columns, capability and grace columns; every registry | API | Opus | main | after release |
| W02b | Storage readers: base selection, retention, GC, reconcile, GFS skip | API | Opus | W02a | after release |
| W02c | Status readers: health, SLA suppression, restore, verification, dashboard, AI, portal | shared, API | Opus | W02a | after release |
| W03a | Flag, capability ingestion and gate, envelope limits, seed block, progress ingestion, promotion | API | Opus | W02b, W02c | after release |
| W03b | Continuation, window enforcement, selection join, pause/resume routes, seed monitor and alerts | API | Opus | W03a | after release |
| W04a | Disk-backed inventory and ordering (dark) | agent | Opus | main | after release |
| W04b | Bounded slices, checkpoint publish, progress and result fields, bandwidth limit (dark) | agent | Opus | W04a | after release |
| W04c | Reconciliation slice; advertises `backupSeedProtocolVersion` 1 | agent | Opus | W04b | after release |
| W05a | Web: device seeding row, coverage, ETA, pause/resume, `checkpointed` label | web | Opus (T1–T3), Sonnet (T4) | W03b | with W04c |
| W05b | Web: restore what's ready, health and SLA labels, grace field | web | Opus (T1–T2), Sonnet (T3) | W03b | with W04c |
| W06a | API: checksum-bound PUT and a `head` operation | API | Opus | main | independent |
| W06b | Agent: send checksum, verify by metadata, read-back fallback | agent | Opus | main (uses W06a only when offered) | independent |
| W07a | API: pending-chunk rooting, per-series cap, restore gate for chunked entries | API | Opus | W02b, W03a | after W04c |
| W07b | Agent: large files as chunk objects across slices; advertises protocol 2 | agent | Opus | W04c | after W07a merges |
| W08a–c | Only if W00 fails: paged manifest (API, agent), disk-backed GC marking (API) | API, agent | Opus | W00 verdict | before the pilot |

**Parallelism across waves.** W00a, W00b, W04a, W06a and W06b can start together after the release. W02b ∥ W02c. W03a/W03b (API) run in parallel with W04a–W04c (agent) against the Contracts section. W05a ∥ W05b. W07a ∥ W07b once their dependencies merge.

## Contracts (fixed before any wave starts)

Each part copies what it uses. A change here goes first, in its own docs PR.

### `backup_seed_series` (W02a)

Shape 1 (direct `org_id`), `org_id NOT NULL`. This is a device's operational state, not a config or policy table, so partner-wide does not apply (spec §3).

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `UNIQUE (id, org_id)` |
| `org_id` | uuid NOT NULL → `organizations` | |
| `device_id` | uuid NOT NULL | `(device_id, org_id) → devices(id, org_id)` ON DELETE CASCADE, **DEFERRABLE INITIALLY DEFERRED** (device-move trigger precedent) |
| `config_id` | uuid NOT NULL | `(config_id, org_id) → backup_configs(id, org_id)` ON DELETE CASCADE, DEFERRABLE INITIALLY IMMEDIATE (`backup_configs_id_org_uq` exists) |
| `feature_link_id` | uuid NULL → `config_policy_feature_links` ON DELETE CASCADE | NULL for legacy selections |
| `backup_mode` | `backup_mode` enum NULL | as `backup_jobs.backup_mode` |
| `storage_identity` | text NOT NULL | |
| `selection_fingerprint` | text NOT NULL | SHA-256 of normalised paths and excludes; diagnostics only |
| `phase` | text NOT NULL, CHECK in (`inventorying`,`seeding`,`reconciling`,`protected`) | |
| `hold` | text NULL, CHECK in (`paused`,`waiting_for_window`,`stalled`,`helper_downgraded`) | |
| `hold_reason` | text NULL | operator text or system reason code |
| `epoch` | integer NOT NULL DEFAULT 1 | incremented by every promotion; CAS key |
| `latest_snapshot_db_id` | uuid NULL → `backup_snapshots(id)` ON DELETE SET NULL | |
| `next_ordinal` | integer NOT NULL DEFAULT 2 | |
| `files_inventoried`, `bytes_inventoried`, `files_covered`, `bytes_covered` | bigint NULL | from the latest promoted checkpoint |
| `inventory_complete` | boolean NOT NULL DEFAULT false | |
| `last_advance_at`, `next_eligible_at`, `stalled_since`, `opened_at`, `protected_at`, `closed_at`, `created_at`, `updated_at` | timestamptz | |

Partial unique index on `(org_id, device_id, config_id, coalesce(feature_link_id, '00000000-0000-0000-0000-000000000000'), coalesce(backup_mode::text, 'legacy'), storage_identity) WHERE closed_at IS NULL`: one open series per selection.

**Plan decision: single-column SET NULL foreign keys into and out of the series** (`backup_jobs.seed_series_id`, `backup_snapshots.seed_series_id`, `latest_snapshot_db_id`). Reason: deleting `backup_jobs` cascades to `backup_snapshots`, and `backup_jobs` sorts before `backup_seed_series`, so a RESTRICT edge would abort org erasure. Retention protects the latest checkpoint by query (W02b), proven by an integration test. Not verified: that `tenantCascade.integration.test.ts` treats SET NULL edges as unordered (W02a Task 5 checks first).

**Plan decision: the series opens lazily**, at the promotion of the first `seed_checkpoint` result. A run that finishes inside one slice never creates a row. Reason: this applies decision 5 by measurement; the API cannot predict the inventory before it exists.

### Existing tables (W02a)

| Table | Columns | Export policy |
|---|---|---|
| `backup_jobs` | `seed_series_id` uuid NULL, `seed_ordinal` integer NULL, `seed_slice_kind` text NULL CHECK in (`seed`,`reconcile`) | all `included` |
| `backup_snapshots` | `seed_series_id` uuid NULL, `seed_ordinal` integer NULL, `coverage_kind` text NULL CHECK in (`seed_checkpoint`,`selection_complete`), `capture_started_at`, `capture_ended_at` timestamptz NULL | all `included` |
| `devices` | `backup_seed_protocol_version` integer NULL | `included` |
| `backup_sla_configs` | `seed_overdue_grace_days` integer NOT NULL DEFAULT 30 CHECK 1–365 | `included` |

NULL `coverage_kind` keeps today's meaning. No new json, jsonb or bytea column, so nothing is `excludedOpen`.

**Plan decision: the grace lives on the SLA config** (home: SLA config dialog; level: org; resolver: smallest grace among active SLA configs targeting the device, else 30). Places configured: 0 before, 1 after (Settings rule 9).

### Status `checkpointed`

Terminal. Not in `IN_FLIGHT_BACKUP_JOB_STATUSES`, `RESTORABLE_BACKUP_JOB_STATUSES` or `DEGRADED_BACKUP_JOB_STATUSES`. New constant `SEED_CHECKPOINT_JOB_STATUSES = ['checkpointed']` in `db/schema/backup.ts`. Its snapshot is an incremental base only for the next slice of the same series. The helper never names a database status: the API derives `checkpointed` from `result.seed.coverageKind`.

### Capability `backupSeedProtocolVersion`

- `--protocol-info` gains `backupSeedProtocolVersion` (`backupipc.ProtocolInfo`). 1 = understands the seed block, bounded slices, checkpoint publish and the reconciliation slice. 2 = also chunked large files (W07b). The write protocol stays 2 (`BACKUP_WRITE_PROTOCOL` unchanged).
- The heartbeat forwards it as the Hyper-V capability does (`agent/internal/heartbeat/backup_version.go`): a number when the helper answered (absent = 0), `null` when the probe got none. The column write follows `hypervCheckpointProtocolColumnWrite`: number → normalised value (0, 1 or 2), `null` → NULL. A positive value never survives a `null` beat.
- Gate: a seed block is sent only when `BACKUP_PROGRESSIVE_SEEDING` allows the org (`off` default, `canary` with `BACKUP_PROGRESSIVE_SEEDING_ORG_IDS`, `on`), the effective capability is ≥ 1, the job is file mode, and the selection's series has no hold. Precedent: `services/backupHypervCheckpointFlag.ts`, `system/connections/internalEnvVars.ts`.

### Command payload `seed` block (W03a writes, W04b reads)

| Field | Type | Meaning |
|---|---|---|
| `protocolVersion` | int | 1 |
| `seriesId` | uuid or null | null for a run with no open series |
| `epoch` | int | series epoch the slice builds on (0 when no series) |
| `ordinal` | int | 1 for the first slice |
| `sliceKind` | `seed` or `reconcile` | |
| `sliceMaxSeconds` | int | 28,800 (decision 2) |
| `reserveSeconds` | int | 7,200: time kept back from the session deadline for drain and publish |
| `lowWaterFraction` | number | 0.10 of calls and of resolved objects |
| `priorityPaths` | string[] | default: the user profile folders under the selection |
| `bandwidthLimitMbps` | int or null | from the effective policy |

`base` stays as today; for a slice it is the series' latest checkpoint.

**Plan decision: low-water 10 percent and 2 h reserve.** Reason: an 8 h slice inside a 24 h session leaves the deadline slack, so the reserve only binds for a slice that waited in a queue; 10 percent keeps the publish's own calls inside the ceilings.

### Session envelope and renew (W03a, W04b)

- Envelope gains `limits: { maxCalls: int, maxResolvedObjects: int }` (today 200,000 and 2,000,000).
- The renew response gains `usage: { calls: int, resolvedObjects: int }`. The helper counts locally between renewals and uses the larger of the two.
- Both are additive. Not verified: that every Go decoder of the envelope ignores unknown fields (no `DisallowUnknownFields` found in `agent/internal/backup`, `agent/cmd/breeze-backup`, `agent/internal/backupipc`).

### Progress frame (`backupipc.BackupProgress`, `backup_run` only, `omitempty`)

`seedPhase` string; `seedFilesInventoried`, `seedBytesInventoried` int64; `seedInventoryComplete` bool; `seedFilesCovered`, `seedBytesCovered` int64 (would be listed if the slice published now); `sliceSecondsLeft`, `sliceCallsLeft`, `sliceObjectsLeft` int64; `sliceStopReason` string (`slice_time`, `session_time`, `calls`, `objects`, `inventory_exhausted`, `stop_requested`). Units are files, bytes and seconds. Verified-progress fields count as progress for the reaper; these do not.

### Result and manifest

- Result `seed` object: `seriesId`, `epoch`, `ordinal`, `coverageKind`, `captureStartedAt`, `captureEndedAt`, `cutoffAt` (reconcile only), `filesCovered`, `bytesCovered`, `filesInventoried`, `bytesInventoried`, `inventoryComplete`, `stopReason`, `unknownSubtrees` (count).
- Manifest (`Snapshot` JSON) gains `coverage`: `kind`, `seriesId`, `ordinal`, `captureStartedAt`, `captureEndedAt`, `cutoffAt`, `inventoryComplete`, `pendingRoots` (at most 2,000 directory paths two levels below each selection root that still hold uncovered files), `pendingRootsTruncated` bool, `unknownSubtrees` (at most 2,000 paths). It is inside the attested bytes. W07b adds `pendingObjects`.
- **Plan decision: `pendingRoots` capped at 2,000.** Reason: the restore view needs "not yet covered" folders without listing every file outside the manifest.

### Compatibility

| Helper | API | Behaviour |
|---|---|---|
| old | new | No capability, so no seed block and no series; today's runs. Envelope and renew additions ignored. |
| new | old | No seed block arrives, so the helper runs today's path and never publishes a checkpoint. The capability field is stripped by the old heartbeat schema. |
| new, then downgraded | new | The next beat stores 0. Delivery of a seed job refuses it as a reason-coded cancel; the series takes `hold = helper_downgraded`; scheduled ticks then create ordinary jobs whose base selection ignores checkpoints. Recovery: capability returns, the hold clears, the series continues from its latest checkpoint. |
| any | new, flag turned off | Open series take `hold = paused`, reason `seeding_disabled`; no continuation; checkpoints stay retained and restorable. |

Readers (W02b, W02c) merge before any writer (W03a promotion, W04c capability).

## W00: measurement (tests only)

**Fixture distribution (both parts):** path length mean 110, p99 260 characters, 2 percent non-ASCII; file sizes 70 percent under 64 KiB, 25 percent 64 KiB–16 MiB, 5 percent larger; tree depth up to 12. Gated by `BREEZE_BACKUP_ACCEPTANCE=1` (existing precedent).

### W00a (agent)

Files: create `agent/internal/backup/seed_scale_acceptance_test.go`, `agent/internal/backup/seedscale_fixture_test.go`.

1. Generate a synthetic tree description and drive `createSnapshotWithProgress` over a fake filesystem and the fake write backend (`storagesession/write_testsupport_test.go`) without real bytes.
2. Record peak `runtime.MemStats.HeapInuse`, manifest bytes, journal bytes and journal load time at 2 M and 5 M files, with a 2 M base manifest decoded (`incremental.go` loads it whole).
3. Write the numbers to `BREEZE_BACKUP_ACCEPTANCE_OUT`.

Command: `cd agent && BREEZE_BACKUP_ACCEPTANCE=1 go test -run TestSeedScale -timeout 3h ./internal/backup/`.

### W00b (API)

Files: extend `apps/api/src/__tests__/integration/backupFileIndexMillionEntries.acceptance.integration.test.ts` and `backupIndexDeltaPerf.acceptance.integration.test.ts`; create `apps/api/src/jobs/backupRetention.liveSetScale.acceptance.test.ts`.

1. Live-set bytes of the GC mark pass for one identity holding a series hand-off (latest plus predecessor checkpoint, mostly shared keys) at 2 M and 5 M keys.
2. Streamed manifest size and parse time at 5 M entries against `MANIFEST_STREAM_MAX_BYTES` (2 GiB).
3. Out-of-band hydration of a 2 M-entry checkpoint, then a delta checkpoint adding 100,000 entries.

### Thresholds that decide W08

| Measure | Pass | If it fails |
|---|---|---|
| Helper peak heap, 2 M files plus a 2 M base | ≤ 1 GiB | W08b (paged manifest, agent), if the base manifest accounts for over half the peak; else file a helper memory issue |
| Helper peak heap, 5 M | ≤ 2 GiB | same |
| Manifest size at 5 M | ≤ 1.5 GiB (75 percent of the stream cap) | W08a and W08b |
| GC live set at 5 M keys | ≤ 307 MiB (80 percent of the 384 MiB default) | W08c |
| Delta checkpoint hydration, +100,000 entries | ≤ 5 min | file an index issue; checkpoint restore waits on indexing |
| Full hydration, 2 M | ≤ 30 min | same |

Arithmetic from the code comment (`backupRetention.ts`: 170–180 bytes per 132-character key) predicts about 360 MB at 2 M and about 900 MB at 5 M, so W08c is likely required. Not measured.

## W01: before the QA pause

### W01a: #13541 (agent, dispatched)

Throttle budget charged per unbroken throttled stretch, reset by a successful control-plane call, instead of summed across the session (`storagesession/control.go`, `throttleSessionBudget`, `throttleWait`). Tests extend `storagesession/control_throttle_test.go` with the fake clock. Lab: a throttled destination for several hours.

### W01b: a running first backup is not critical

`deriveBackupHealth` grades `in_progress` with `recency = never` as `critical` through its recency branch (`packages/shared/src/utils/backupHealth.ts`). The read model only calls it (`backupHealthRows.ts`, `toBreezeHealthRow`), so no API source changes; if one is needed, split W01b into API and web parts.

**Plan decision: health `warning`, `covered` false, label "First backup running".** Reason: a fifth health value touches every `byHealth` record, alert path, portal and report. Provider rows in progress with no success get the same rule.

Files: modify `packages/shared/src/utils/backupHealth.ts`, `packages/shared/src/utils/backupHealth.test.ts`, `apps/web/src/components/backup/BackupHealthDeviceTable.tsx`, its test, `apps/web/src/locales/*/backup.json` (8 locales); extend `apps/api/src/services/backupHealthRows.test.ts`.

1. (Opus) Red first: `in_progress` + never + 0 errors → `warning`; with errors → `warning`; `completed` + never → `critical` unchanged. Implement one branch before the recency branch.
2. (Opus) API test: `toBreezeHealthRow` for a device whose only job is `running` gives `warning`, `covered: false`; `backupHealthReadModel.integration.test.ts` gets one real-Postgres row.
3. (Sonnet) `BackupStatusLabel` shows `backupHealth.status.firstBackupRunning` for that row; key in all 8 locales.

Parallel groups: {1, 3} then 2. Commands: `cd packages/shared && npx vitest run src/utils/backupHealth.test.ts`; `cd apps/web && npx vitest run src/components/backup/BackupHealthDeviceTable.test.tsx`; `cd apps/api && npx vitest run src/services/backupHealthRows.test.ts`. SLA is unchanged: a device with no success still breaches RPO.

## W02: schema and readers (feature off)

### W02a: schema and registries

Migrations (newest committed on `main` today is `2027-02-11-130000-wisp-nudge-digest-fingerprint.sql`; re-check at dispatch, these build after the release):

- `2027-02-12-100000-backup-status-checkpointed.sql`: `ALTER TYPE public.backup_status ADD VALUE IF NOT EXISTS 'checkpointed';` alone (precedent `2027-02-10-100500-invoice-status-refunded.sql`).
- `2027-02-12-100100-backup-seed-series.sql`: table, RLS enabled and forced with the four `breeze_org_isolation_*` policies, FKs, indexes, the new columns, and the device-move handling: redefine `breeze_device_child_orgid_tables()` copied verbatim from its newest definition (today `2027-02-05-110000-ai-unattended-exposure-device-move.sql`) with `backup_seed_series` added to the exclusion list, plus an AFTER UPDATE OF `org_id` trigger on `devices` that deletes the device's series (precedent `2027-01-31-120000-backup-tree-checkpoints.sql`). Writes no rows.

Device move: **delete** (the series names a source-org config). Moved checkpoints keep their rows; `seed_series_id` becomes NULL (orphan rule in W02b).

Registries:

| Registry | Entry |
|---|---|
| `CORE_ORG_CASCADE_DELETE_ORDER` (`services/tenantCascade.ts`) | `backup_seed_series`, alphabetical |
| `services/orgMergeRegistry.ts` | `repoint` |
| `CORE_TENANT_EXPORT_POLICY` (`services/tenantExportPolicyRegistry.ts`) | new table, all columns `included`; new columns on `backup_jobs`, `backup_snapshots`, `devices`, `backup_sla_configs` |
| `CORE_DEVICE_CASCADE_DELETE_TABLES` (`services/deviceCascadeTables.ts`) | `backup_seed_series` |
| `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (`routes/devices/core.ts`) | `backup_seed_series` (coverage list) |
| `CORE_DEVICE_ORG_MOVE_DELETE_TABLES` (same file) | `backup_seed_series` |
| `rls-coverage.integration.test.ts` | none (shape 1 is auto-discovered) |
| `deviceOwnershipEpochs.integration.test.ts` | exclusion set gains `backup_seed_series` |

Tasks (all Opus):

1. Enum migration; Drizzle `backupStatusEnum` and `SEED_CHECKPOINT_JOB_STATUSES`.
2. Series migration and Drizzle schema (`db/schema/backup.ts`; composite FKs declared in Drizzle for `moveOrg.coverage.test.ts`).
3. Column additions on the four existing tables, Drizzle and `devices.ts`.
4. Registry entries above.
5. Integration suite `backupSeedSeries.integration.test.ts`: cross-org forge refused (42501), one open series per selection, org merge repoints, device move deletes the series and nulls snapshot pointers, device delete and org erasure succeed with series, jobs and snapshots present.
6. `pnpm db:check-drift`; full API unit suite (`cd apps/api && npx vitest run`; `orgMerge.test.ts` reds only in the full run); `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; the cascade, export and merge integration suites.

Parallel groups: {1}, then {2, 3}, then {4, 5}, then 6.

### W02b: storage readers

Files: `jobs/backupWorker.ts` (base selection), `jobs/backupRetention.ts`, `services/backupSnapshotReconcile.ts`, `services/backupResultPersistence.ts` (GFS only), new `services/backupSeedRetention.ts`.

1. Base selection: `INCREMENTAL_BASE_JOB_STATUSES` unchanged; a job with `seed_series_id` may take only its series' `latest_snapshot_db_id`; any other job ignores snapshots with `coverage_kind = 'seed_checkpoint'`.
2. Retention: exclude checkpoints from `maxVersions` grouping and GFS. Keep the series' latest, anything under a restore pin or legal hold, and a predecessor until the latest is attested `verified` with `file_index_status = 'complete'`. Orphans (series NULL) are kept until the device has a newer complete snapshot.
3. GC: marks retained checkpoints like any retained snapshot; the hand-off pair never loses a shared key.
4. Reconcile: an adopted manifest with `coverage.kind = seed_checkpoint` goes through promotion (W03a) with its epoch; on a CAS miss it stays unadopted and ages out under the orphan window. Never submitted as `completed`.
5. Result persistence: no GFS tags and no `expiresAt` on a checkpoint.
6. Integration: retention with checkpoints present, GC during a hand-off, a retention run racing a promotion, legal hold on a predecessor, reconcile of a lost checkpoint result.

Parallel groups: {1, 4, 5} ∥ {2, 3}; then 6. Extend `backupRetentionPins.integration.test.ts`, `backupGcReclamation.integration.test.ts`, `backupAttestedBase.integration.test.ts`.

### W02c: status readers

Files: shared `utils/backupHealth.ts`, `types/backupHealth.ts`; API `services/backupHealthReadModel.ts`, `backupHealthRows.ts`, `aiToolsBackup.ts`, `portal/backupReadModel.ts`, `portal/deviceReadModel.ts`, `jobs/backupSlaWorker.ts`, `routes/backup/{restore,dashboard,readinessCalculator,verificationScheduled}.ts`.

1. Shared: `mapBackupJobStatus('checkpointed')` → `in_progress`; `BackupHealthRow.seed` (`phase`, `hold`, coverage counters, `lastCheckpointAt`, `stalled`, `overdue`) or null; health `warning` while seeding, `critical` when stalled or overdue.
2. Read model joins the open series.
3. SLA worker: no `rpo_breach` event for a device with an open series; RPO stays unmet in compliance. Not verified: how compliance percent derives from events; read it first.
4. Restore: a checkpoint allows file restore of listed files once its index is complete; bare-metal and "whole selection" are refused with a reason.
5. Scheduled verification skips checkpoints (plan decision: they are short-lived); manual verification is allowed and reports "listed files only".
6. Dashboard, readiness, AI tool and portal: checkpoints labelled, never counted as complete restore points.
7. Tests: unit per reader; real-Postgres health row for a seeding device.

Parallel groups: {1}, then {2, 3, 4, 5, 6}, then 7.

## W03: API behaviour (inert until W04c)

### W03a: gate, envelope, promotion

Files: new `services/backupProgressiveSeedingFlag.ts`, `backupSeedPromotion.ts`, `backupSeedBlock.ts`; modify `system/connections/internalEnvVars.ts`, `routes/agents/{schemas,heartbeat,enrollmentDeviceWrite}.ts`, `services/{backupHelperProtocols,commandDelivery,backupStorageWriteSessions,backupStorageSessions,backupProgress,backupResultPersistence}.ts`, `jobs/backupWorker.ts` (attach the seed block).

1. Flag module and env var docs.
2. Capability: schema field, column write, delivery refusal on a downgrade beat (copy the Hyper-V tests: `heartbeat.test.ts`, `hypervCheckpointDelivery.test.ts`).
3. Seed block builder and dispatch attachment.
4. Envelope `limits`, renew `usage`.
5. Progress ingestion: seed fields update the series counters and `last_advance_at`; ignored when no series.
6. Promotion: one statement under the selection advisory lock: insert the series on first checkpoint, else `UPDATE … WHERE id = $1 AND epoch = $2` setting latest, counters, `epoch + 1`, `next_ordinal + 1`; job status `checkpointed`; `selection_complete` from a `reconcile` slice sets `protected`, `protected_at`, `closed_at`. Duplicate delivery returns the committed result. Triggers out-of-band index hydration of the checkpoint.
7. Integration: two promotions racing, lost acknowledgement then reconcile, old helper and new helper.

Parallel groups: {1, 4}, {2}, {3, 5} then 6, then 7.

### W03b: continuation and operator control

Files: new `services/backupWindow.ts`, `services/backupSeedContinuation.ts`, `jobs/backupSeedMonitor.ts`, `routes/backup/seedSeries.ts`; modify `services/backupJobCreation.ts`, `jobs/backupWorker.ts` (enqueue only), `services/eventBus.ts`, `routes/backup/index.ts` (mount).

1. Window evaluator (pure): effective `schedule.windowStart`/`windowEnd` (config-policy settings) or `backup_policies.backup_window_*`; neither has a reader today (verified by grep); default always.
2. Continuation: after promotion commits, enqueue the next slice at `max(now, next window opening)`; set `waiting_for_window` when outside.
3. Selection join: scheduled and manual creation stamp the open series (not held) on the new job; a tick while a slice runs keeps #13539's skip.
4. `bandwidthLimitMbps` carried into the seed block.
5. Routes: list series for a device; pause and resume (permission `DEVICES_EXECUTE` plus MFA, as job cancel); pause sends the job-targeted `backup_stop` to a running slice.
6. Seed monitor (repeatable): `stalled` after 72 h of eligible window time with no advance; `overdue` past the grace; events `backup.seed_stalled` and `backup.seed_overdue`, one each per series.
7. Integration: back-to-back slices, window boundary, pause while running, manual request during a gap.

Parallel groups: {1, 5, 6} ∥ {2, 3, 4}; then 7. **Plan decision: stalled after 72 h of eligible time.** Reason: three days of windows without one checkpoint is longer than any healthy slice cycle, and short enough to beat the grace.

## W04: helper (dark until W04c)

### W04a: inventory and ordering

Files: new package `agent/internal/backup/seedinventory/` (store, sort, cursor, tests); modify `agent/internal/backup/backup.go` (`collectBackupFiles` gains an inventory path).

**Plan decision: no new dependency.** The inventory is sorted fixed-record segment files in the helper's backup state directory with a done bitmap, written through the trusted state directory rules. Reason: the agent has no embedded store today, and a new one needs a supply-chain review.

1. Record format and writer (path, size, mtime, file id, priority class).
2. External sort: priority paths, then size ascending.
3. Cursor with done bitmap that survives a crash.
4. Coverage counters.
5. Scale test at 5 M records against the W00a memory budget.

Parallel groups: {1}, {2, 3, 4}, 5.

### W04b: bounded slices and checkpoint publish

Files: `agent/cmd/breeze-backup/exec_backup.go` (seed block parse), `agent/internal/backup/snapshot.go`, new `agent/internal/backup/seed_slice.go`, `agent/internal/backup/seed_bandwidth.go`, `agent/internal/backupipc/types.go` (progress fields), `agent/internal/backup/storagesession/write_provider.go` (limits, usage).

1. Parse and validate the seed block; ignore it without capability.
2. Admission stop at the first of: `sliceMaxSeconds`, session time minus `reserveSeconds`, calls or objects under low-water, inventory exhausted.
3. Drain, write the manifest with `coverage`, publish under the slice's own id; result `seed`.
4. Progress fields.
5. Bandwidth limiter on uploads.
6. Fake-clock tests across 24 h, 108 h and 7-day boundaries with a crash after a PUT, the manifest upload, the promotion and a lost acknowledgement: extend `brokered_write_test.go` (`fakeIssuer`), `brokered_multisession_test.go`, `storagesession/write_provider_clock_test.go`.

Parallel groups: {1, 4, 5}, then 2, then 3, then 6.

### W04c: reconciliation slice and capability

Files: new `agent/internal/backup/seed_reconcile.go`; modify `agent/internal/backup/backup.go` (VSS per slice), `agent/cmd/breeze-backup/main.go` (`printProtocolInfo`), `agent/internal/heartbeat/backup_version.go`.

1. Fresh shadow copy, cutoff time, full enumeration against the inventory.
2. Changed and new files captured; deleted files dropped only under a successful listing; failed listings recorded in `unknownSubtrees`.
3. A delta that does not fit one slice stays `reconciling` and reports the gap.
4. Advertise `backupSeedProtocolVersion` 1 (last commit of the part).
5. Tests: a tree that changes during the seed; a failed directory listing keeps its files.

## W05: web (8 locales each)

### W05a

Files: `apps/web/src/components/backup/DeviceBackupTab.tsx`, `DeviceBackupActiveJobs.tsx`, `BackupJobList.tsx`, `backupJobProgress.ts`, new `SeedSeriesRow.tsx`, their tests, `apps/web/src/locales/*/backup.json`.

1. Seeding row: phase, "N% of X restorable", files, last checkpoint, ETA as a range from measured throughput.
2. Pause and resume through `runAction`.
3. `checkpointed` label; drop the window forecast line for seed jobs.
4. (Sonnet) Locale strings.

### W05b

Files: `RestoreWizard.tsx`, `RestoreSnapshotStep.tsx`, `SnapshotBrowser.tsx`, `BackupHealthDeviceTable.tsx`, `SLADashboard.tsx`, `SLAConfigDialog.tsx`, their tests, `apps/web/src/locales/*/backup.json` (W05a and W05b both edit the locale files: run them in sequence, or W05b adds its keys after W05a merges).

1. "Restore what's ready": checkpoint snapshots selectable; `pendingRoots` shown as "not yet backed up".
2. Health table "Seeding" label; SLA dashboard "seeding (RPO not met)"; grace field in the SLA dialog.
3. (Sonnet) Locale strings.

## W06: checksum-bound uploads (independent)

**W06a (API):** `services/backupStoragePresign.ts`, `services/backupStorageWriteSessions.ts`. 1. PUT entries accept `sha256` (base64), signed as `x-amz-checksum-sha256`. 2. Operation `head` with checksum mode, counted against resolved objects. 3. Capabilities `checksum_put` and `head` in the envelope. 4. Unit tests on the presign. Integration: extend `backupStorageWriteSessions.integration.test.ts`.

**W06b (agent):** `storagesession/write_provider.go`, `journal_verification.go`, new `agent/internal/backup/checksum_probe.go`. 1. Probe once per storage identity (agent-local, recorded in the state directory). 2. Send the checksum on single-part PUTs. 3. Verify journaled objects by `head` when the probe passed; multipart and failed probes fall back to `readBackStoredObject`. 4. Tests with a fake backend that lies about checksums.

**Plan decision: the probe result is agent-local.** Reason: it describes what this helper sees at this destination and needs no schema.

## W07: large files across slices

**Spec correction.** §2.7 continues one multipart upload across slices. Against the code that cannot work: a write key must sit under the slice's reserved snapshot id (`authorizeWriteKey`), the janitor aborts every open upload under a finished prefix (`backupWriteSessionJanitor.ts`, rule 2), and completing an upload later would write into a published, immutable prefix.

**Plan decision (needs maintainer sign-off and an advisor quorum before W07 starts): chunk objects.** A large file is cut into chunks (size `min(4 GiB, one hour at the measured rate)`, floor 256 MiB). Each chunk is an ordinary object uploaded under the slice that sends it. The checkpoint manifest lists finished chunks in `pendingObjects`, which GC marks. The file entry appears only when every chunk is present and verified, with `chunks[]` in order. Restore reassembles. Pending bytes per series are capped at 256 GiB.

**W07a (API):** `jobs/backupRetention.ts` (mark `pendingObjects`), `services/backupSeedPromotion.ts` (cap), `services/commandDelivery.ts` (restore of a snapshot with chunked entries needs capability 2). **W07b (agent):** chunk writer, journal of chunks, restore reassembly, advertise 2.

## W08: only if W00 fails

W08a (API): paged manifest reader for GC, reconcile and hydration. W08b (agent): paged manifest writer and streaming base manifest. W08c (API): disk-backed GC marking. Readers (W08a, W08c) ship before W08b. Each gets its own plan once W00 reports.

## Risks and rollback

- **Kill switch:** `BACKUP_PROGRESSIVE_SEEDING=off`. Open series take `hold = paused` (`seeding_disabled`), no seed block is sent, jobs run as today, checkpoints stay retained and restorable. Turning it back on resumes from each latest checkpoint.
- **Helper downgrade:** see Compatibility; the latest checkpoint is kept and not used as a base by ordinary runs.
- **Promotion bug:** cannot overwrite a published snapshot; promotion only moves the series pointer under CAS.
- **Retention bug:** worst case loses a series' latest checkpoint; the series restarts from an earlier one or from scratch. Ordinary snapshots are untouched.
- **Cost:** one ordinary session at a time per selection (spec §6); tenant-wide metering deferred (decision 6).
- **Code rollback:** schema is additive; reverting readers while series exist is safe only with the flag off.

## Lab checks owed

| Wave | Lab check |
|---|---|
| W00a | Real 2 M-file Windows tree: memory and walk time vs the fake-filesystem numbers |
| W01a | Hours of intermittent 429s; sustained 429s still end the run |
| W01b | Health table during a real first backup |
| W02 | None beyond CI (migration replay on Postgres 16 and 18) |
| W03b | A window across midnight; pause during a running slice |
| W04b | VSS per slice; sleep and reboot mid-slice; memory at 2 M real files |
| W04c | Final restore compared by bytes and metadata against the cutoff; checkpoint attestation end to end |
| W05 | Restore of an early folder after its predecessor was released |
| W06 | Checksum behaviour on every supported destination, encrypted buckets included |
| W07 | A file larger than one slice on a slow uplink; restore of a chunked file |

## Not verified in code

SET NULL edges in the cascade order test; unknown-field tolerance of every decoder; how SLA compliance derives from events; whether restore gates on job status or the snapshot row; provider checksum support; two of the five #13538 failure causes (spec §10).
