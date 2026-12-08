# Disk Space Over Time W01b — Recording Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the day this ships, every fixed local volume gets one history row per UTC day, taken from
the disk report the agent already sends, and rows older than the retention window are removed.

**Architecture:** A pure function picks the recordable volumes from a disk report. A service upserts the
device's volume catalog and inserts today's history row for volumes that do not have one yet; on 95 of 96
reports it only reads the catalog. The agent disk route calls it after the existing sync, isolated in a
savepoint so a history failure never fails the inventory report. A daily retention worker prunes old
rows.

**Tech stack:** Hono route, Drizzle on PostgreSQL (forced RLS), BullMQ worker, Vitest unit and
integration suites.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` §6.3, §6.4.
**Index and contracts:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md` (C1, C2).
**Read before starting:** `docs/agents/tenancy-rls.md` (the section "A catch around a query needs
`withDbTransaction`"), `docs/agents/testing.md`.

## Global Constraints

- One history row per volume per UTC day: the first report received that day. Insert-only. A later
  report the same day writes nothing to either table.
- "Today" is the UTC date of the API's receipt time. The agent sends no collection time.
- Recordable volumes: pass `isScannableVolume`; one per `volume_key`; one per non-empty backing device;
  at most `MAX_VOLUMES_PER_DEVICE` (24), OS volume first.
- A device holds at most `MAX_CATALOG_VOLUMES_PER_DEVICE` (64) catalog rows.
- Bytes are `Math.round(gb * 2 ** 30)`.
- A failure in recording never fails `PUT /agents/:id/disks` and never rolls back the `device_disks`
  write. It logs at error level and reports to Sentry.
- Retention: `DEVICE_VOLUME_USAGE_RETENTION_DAYS`, default 1095, floor 365, ceiling 3650. As shipped:
  below 365 is raised to 365 and above 3650 lowered to 3650 (each with a warning); empty, zero,
  negative or non-numeric uses 1095. Daily at 01:53 UTC (`'device-volume-usage-retention': '53 1 * * *'`).
- No agent change. No change to `syncDeviceDisks` behavior or its lock.

## Review Focus

Inputs the spec implies that a happy-path test would not reach. Each has a test in the task named.

1. **A report with nonsense numbers** (NaN, zero or negative total, negative used or free, free larger
   than total, a mount point longer than 255 characters). The volume is skipped; the others in the
   report are recorded; nothing throws. (Task 1)
2. **A host with hundreds of mount points on one device, or mount names that change every day.** One
   series per backing device, and the catalog stops at 64 rows. (Tasks 1 and 2)
3. **The same report delivered twice, or two reports overlapping** (an agent retry). One history row, no
   error. (Task 2)
4. **The history write fails** (a bug, a lock timeout). The route still returns 200 and `device_disks`
   is updated. (Task 3)
5. **A device whose every volume is a network or image mount, or an empty report.** No rows, no error,
   and `device_disks` behaves exactly as before. (Tasks 1 and 3)

## File structure

| File | Responsibility |
|---|---|
| `apps/api/src/services/deviceVolumeHistory.ts` (create) | Volume selection, catalog upkeep, daily insert, the isolated wrapper |
| `apps/api/src/services/deviceVolumeHistory.test.ts` (create) | Unit tests for the pure functions |
| `apps/api/src/__tests__/integration/deviceVolumeRecording.integration.test.ts` (create) | Recording against real Postgres, and through the real agent route |
| `apps/api/src/routes/agents/inventory.ts` (modify, the `PUT /:id/disks` handler) | Call the isolated wrapper after the sync |
| `apps/api/src/jobs/deviceVolumeUsageRetention.ts` and `.test.ts` (create) | Retention worker |
| Worker and schedule registries, env plumbing (modify) | Listed in Task 4 |

---

### Task 1: Choosing the recordable volumes

**Files:**
- Create: `apps/api/src/services/deviceVolumeHistory.ts`
- Test: `apps/api/src/services/deviceVolumeHistory.test.ts`

**Interfaces:**
- Consumes: `DiskReport` from `apps/api/src/services/inventoryChildSync.ts`; `isScannableVolume` and
  `MAX_VOLUMES_PER_DEVICE` from `apps/api/src/services/filesystemVolumes.ts`; `normalizeScanPath` from
  `@breeze/shared`.
- Produces (C2):
  ```ts
  export const MAX_CATALOG_VOLUMES_PER_DEVICE = 64;
  export interface RecordableVolume {
    volumeKey: string; mountPoint: string; fsType: string | null; backingDevice: string | null;
    isOsVolume: boolean | null; totalBytes: number; usedBytes: number; freeBytes: number;
  }
  export function gbToBytes(gb: number): number;
  export function utcDay(at: Date): string;
  export function selectRecordableVolumes(disks: readonly DiskReport[], osType: unknown): RecordableVolume[];
  ```

- [ ] **Step 1: Write the failing tests** (table-driven where the cases share a shape):

  - `gbToBytes(476.9)` equals `Math.round(476.9 * 2 ** 30)`; `gbToBytes(0)` is `0`.
  - `utcDay(new Date('2026-12-03T23:59:59.999Z'))` is `'2026-12-03'`;
    `utcDay(new Date('2026-12-04T00:00:00.000Z'))` is `'2026-12-04'`.
  - `keeps fixed local volumes and drops network, container and image mounts`: for a Linux report with
    `/` (ext4), `/mnt/nas` (nfs), `/mnt/share` (cifs), `/var/lib/docker/overlay2/x` (overlay) and
    `/mnt/gdrive` (fuse.rclone), only `/` is returned. For a Windows report, `\\\\server\\share` is
    dropped and `C:\\` is kept.
  - `merges mount points that normalize to one key`: Windows `C:\\` and `c:/` return one volume whose
    `volumeKey` is `normalizeScanPath('windows', 'C:\\')`.
  - `keeps one volume per backing device`: 228 Linux mount points on `/dev/sda1`, one of them `/` with
    `isOsVolume: true`, plus `/data` on `/dev/sdb1`, return exactly two volumes: `/` and `/data`.
  - `prefers the shortest mount point when no volume is flagged`: `/srv/a/b` and `/srv` on one device
    return `/srv`.
  - `never merges volumes with an empty backing device`: two volumes with `device: ''` and different
    mount points both survive.
  - `caps at 24 with the OS volume first`: 30 distinct devices, the OS volume listed last in the report,
    return 24 volumes and the first is the OS volume.
  - `skips a volume with unusable numbers` (Review Focus 1), one case per bad value: `totalGb` of `NaN`,
    `0`, `-1`, `Infinity`; `usedGb` of `-1` or `NaN`; `freeGb` of `-1` or `NaN`; `freeGb` greater than
    `totalGb`; a mount point of 256 characters. In each, the bad volume is absent and a good volume in
    the same report is present.
  - `returns nothing for an empty report or one with only network mounts` (Review Focus 5).
  - `converts sizes to bytes`: a volume with `totalGb: 238.47`, `usedGb: 187.2`, `freeGb: 51.27` has
    `totalBytes`, `usedBytes`, `freeBytes` equal to `gbToBytes` of each.

- [ ] **Step 2: Run and see them fail.**
  Run: `cd apps/api && npx vitest run src/services/deviceVolumeHistory.test.ts`
  Expected: FAIL, cannot resolve `./deviceVolumeHistory`.

- [ ] **Step 3: Implement the three functions.** Order of operations in `selectRecordableVolumes`:
  drop unusable numbers and over-long mount points; drop what `isScannableVolume` refuses; first wins per
  `volumeKey`; group by trimmed non-empty `device`, keeping the volume with `isOsVolume === true`, else
  the shortest `mountPoint`, ties broken by `localeCompare`; sort OS volume first, then by `volumeKey`;
  slice to `MAX_VOLUMES_PER_DEVICE`. `backingDevice` and `fsType` are trimmed, with empty becoming `null`.

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.**
  ```bash
  git add apps/api/src/services/deviceVolumeHistory.ts apps/api/src/services/deviceVolumeHistory.test.ts
  git commit -m "feat(api): choose recordable volumes from a disk report"
  ```

### Task 2: Catalog upkeep and the daily insert

**Files:**
- Modify: `apps/api/src/services/deviceVolumeHistory.ts`
- Test: `apps/api/src/__tests__/integration/deviceVolumeRecording.integration.test.ts`

This is tested against real Postgres. A mocked Drizzle cannot show what `ON CONFLICT` does or what two
overlapping writers do.

**Interfaces:**
- Consumes: Task 1; `deviceVolumes`, `deviceVolumeUsageDaily` (C1); the ambient `db` from
  `apps/api/src/db`.
- Produces (C2):
  ```ts
  export async function recordDeviceVolumeUsage(
    device: { id: string; orgId: string; osType: unknown },
    disks: readonly DiskReport[],
    now: Date,
  ): Promise<{ recorded: number; catalogFull: boolean }>;
  ```
  It uses the ambient `db`, so it runs in whatever transaction or savepoint the caller holds. It throws
  on a database error; Task 3 adds the wrapper that does not.

- [ ] **Step 1: Write the failing integration tests.** Each test creates an org and a device, opens a
  system or org context the way neighbouring integration tests do, and calls `recordDeviceVolumeUsage`
  directly:

  - `the first report of a day creates the catalog row and one history row`: after one call with `C:\\`
    at 10:00 UTC, `device_volumes` has one row with `first_recorded_on = last_recorded_on = that day`, and
    `device_volume_usage_daily` has one row with that `sample_day`, `observed_at` equal to `now`, and the
    three byte values from the report. Returns `{ recorded: 1, catalogFull: false }`.
  - `a later report the same day writes nothing`: a second call at 10:15 with different sizes returns
    `{ recorded: 0, catalogFull: false }`; the history row still holds the 10:00 values; the catalog
    row's `updated_at` is unchanged.
  - `the next UTC day adds a second row`: a call at 00:05 the next day gives two history rows and
    `last_recorded_on` moved forward; `first_recorded_on` did not move.
  - `a volume that disappears and returns keeps its id`: report `C:\\` and `D:\\`, then only `C:\\` the
    next day, then both the day after. `D:\\` has the same `id` throughout and two history rows.
  - `a volume first seen mid-day is recorded that day`: report `C:\\` at 09:00, then `C:\\` and `E:\\` at
    09:15. `E:\\` has a history row for that day; `C:\\` still has one.
  - `reported attributes follow the volume`: when `fsType` or `device` changes on a later day, the
    catalog row shows the new values after that day's insert.
  - `a clock that goes backwards writes nothing`: after recording for day N, a call with `now` on day
    N − 1 returns `recorded: 0` and adds no row.
  - `the same report twice in parallel leaves one row and does not throw` (Review Focus 3): two calls for
    the same device and instant, each in its own transaction on its own connection, started together;
    both resolve; one history row exists per volume.
  - `the catalog stops at 64 volumes` (Review Focus 2): seed 64 catalog rows last recorded today, then
    report a 65th key. Returns `catalogFull: true`; no 65th catalog row; no history row for it; the
    volumes that already had rows are unaffected.
  - `a full catalog makes room by dropping a volume unseen for more than 30 days`: seed 64 catalog rows,
    one last recorded 31 days ago with two history rows, the rest today; report a new key. The stale
    volume and its history are gone, the new volume is recorded, `catalogFull` is `false`.
  - `a volume unseen for 30 days or less is never dropped`: same as above with the oldest at 30 days:
    nothing is dropped and `catalogFull` is `true`.
  - `rows carry the device's org`: every row written has the device's `org_id`, and a second org's
    context cannot see them.

- [ ] **Step 2: Run and see them fail.** With `pnpm test-stack up` running:
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceVolumeRecording.integration.test.ts`
  Expected: FAIL, `recordDeviceVolumeUsage` is not exported.

- [ ] **Step 3: Implement `recordDeviceVolumeUsage`.** The sequence, all on the ambient `db`:
  1. `selectRecordableVolumes`; return `{ recorded: 0, catalogFull: false }` if empty.
  2. Read the device's catalog rows (`id`, `volumeKey`, `lastRecordedOn`).
  3. For keys with no catalog row: if the catalog is at the bound, delete the row with the oldest
     `lastRecordedOn` when that is more than 30 days before today (repeat while needed); insert what
     fits, OS volume first, with `ON CONFLICT (device_id, volume_key) DO NOTHING`; re-read the catalog if
     anything was inserted or deleted. Keys that did not fit set `catalogFull` and are skipped; log one
     `console.warn` naming the device id and the count.
  4. Volumes due today are those whose catalog `lastRecordedOn` is before `utcDay(now)`, including the
     rows just inserted (insert them with `firstRecordedOn = lastRecordedOn = today` and treat them as
     due).
  5. Insert the due history rows in one statement with `ON CONFLICT (volume_id, sample_day) DO NOTHING`.
  6. Update the due catalog rows in one statement (`last_recorded_on`, `mount_point`, `fs_type`,
     `backing_device`, `is_os_volume`, `updated_at`), guarded by `last_recorded_on < today` so a
     concurrent writer or a backwards clock changes nothing.

  Correctness must not depend on the caller holding the per-device lock; the `ON CONFLICT` clauses and
  the guard are what make it safe.

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.**
  ```bash
  git add apps/api/src/services/deviceVolumeHistory.ts apps/api/src/__tests__/integration/deviceVolumeRecording.integration.test.ts
  git commit -m "feat(api): record one usage row per volume per UTC day"
  ```

### Task 3: Wire into the agent disk route, isolated

**Files:**
- Modify: `apps/api/src/services/deviceVolumeHistory.ts`
- Modify: `apps/api/src/routes/agents/inventory.ts` (the `PUT /:id/disks` handler, after the
  `db.transaction((tx) => syncDeviceDisks(…))` call)
- Test: `apps/api/src/__tests__/integration/deviceVolumeRecording.integration.test.ts`

**Interfaces:**
- Consumes: Task 2; `withDbTransaction` from `apps/api/src/db`; `captureException` from
  `apps/api/src/services/sentry`.
- Produces (C2):
  ```ts
  /** Never throws. Runs recordDeviceVolumeUsage in a savepoint; on failure logs, reports, and returns. */
  export async function recordDeviceVolumeUsageIsolated(
    device: { id: string; orgId: string; osType: unknown },
    disks: readonly DiskReport[],
    now: Date,
  ): Promise<void>;
  ```

- [ ] **Step 1: Write the failing tests**, through the real router on real Postgres. Follow
  `apps/api/src/__tests__/integration/caughtQueryAgentPaths.integration.test.ts` for how an
  authenticated agent request is made in an integration test, and
  `apps/api/src/__tests__/integration/caughtQueryFaults.ts` for forcing a real statement failure.

  - `PUT /agents/:id/disks records history`: a report with `C:\\` and `D:\\` returns 200 with
    `{ success: true, count: 2 }`; `device_disks` has two rows; `device_volumes` has two;
    `device_volume_usage_daily` has two for today.
  - `a second PUT the same day adds no history`: counts unchanged; `device_disks.updated_at` moved.
  - `a report with only network mounts records nothing and still succeeds` (Review Focus 5): 200,
    `device_disks` updated as before, both new tables empty.
  - `a failing history write does not fail the report` (Review Focus 4): force the history insert to
    fail (for example a trigger on `device_volume_usage_daily` that raises, installed by the test and
    removed afterwards, or the fault helper). The PUT returns 200; `device_disks` holds the new values;
    `device_volume_usage_daily` is empty; `console.error` was called with a message containing
    `[DeviceVolumeHistory]`.
  - `the request after a failed history write works normally`: remove the fault, PUT again, and both the
    inventory and the history rows are written. This is what proves the failure did not poison the
    connection's transaction.

- [ ] **Step 2: Run and see them fail.** Same integration command as Task 2.
  Expected: the first test FAILS with `device_volumes` empty.

- [ ] **Step 3: Implement the wrapper and call it.** `recordDeviceVolumeUsageIsolated` awaits
  `withDbTransaction(() => recordDeviceVolumeUsage(device, disks, now))` inside a `try`, with the `catch`
  outside the `withDbTransaction` call (a catch inside it does not isolate). The catch logs
  `[DeviceVolumeHistory] failed to record usage` with the device id and a safe error message (never the
  raw Drizzle message, which contains the query and its parameters; use `safeErrorMessage` from
  `apps/api/src/services/aiModels/safeDbError.ts`) and calls `captureException`. In the route, capture
  one `const now = new Date()` and pass it to both `syncDeviceDisks` and the wrapper, and call the
  wrapper after the sync's transaction resolves. Do not run it beside the sync in a `Promise.all`.

- [ ] **Step 4: Run and see them pass.** Same command. Expected: PASS.

- [ ] **Step 5: Run the existing disk-sync and agent-path suites** to show nothing else moved:
  `cd apps/api && npx vitest run src/services/inventoryChildSync.test.ts src/routes/agents`
  and `npx vitest run --config vitest.integration.config.ts src/__tests__/integration/caughtQueryAgentPaths.integration.test.ts`.
  Expected: PASS. (If `inventoryChildSync.test.ts` is named differently, find it with
  `rg --files apps/api/src | rg inventoryChildSync`.)

- [ ] **Step 6: Commit.**
  ```bash
  git add apps/api/src/services/deviceVolumeHistory.ts apps/api/src/routes/agents/inventory.ts apps/api/src/__tests__/integration/deviceVolumeRecording.integration.test.ts
  git commit -m "feat(api): record volume usage from the agent disk report"
  ```

### Task 4: Retention worker

**Files:**
- Create: `apps/api/src/jobs/deviceVolumeUsageRetention.ts`
- Test: `apps/api/src/jobs/deviceVolumeUsageRetention.test.ts`
- Modify: every place the precedent worker is registered. Find them with
  `rg -n "ipHistoryRetention|ip-history-retention|ip_history_retention|IP_HISTORY_RETENTION" --glob '!node_modules' --glob '!docs/**' .`
  On 2026-12-03 that is: `apps/api/src/services/workerRegistry.ts`,
  `apps/api/src/jobs/workerReadinessManifest.ts`, `apps/api/src/jobs/scheduleRegistry.ts`,
  `apps/api/src/services/retentionMetrics.ts`, `apps/api/src/system/connections/internalEnvVars.ts`,
  `docker-compose.yml`, `deploy/docker-compose.prod.yml`,
  `apps/docs/src/content/docs/deploy/environment.mdx`, and the tests
  `apps/api/src/services/workerRegistry.test.ts` and
  `apps/api/src/services/workerEntrypointClosure.contract.test.ts`.

**Interfaces:**
- Consumes: `pruneInCtidBatches`, `resolveRetentionDays`, `parsePositiveIntEnv`,
  `warnOnRetentionBacklog` from `apps/api/src/jobs/retentionBatch.ts`; `jobSchedule` from
  `apps/api/src/jobs/scheduleRegistry.ts`.
- Produces: worker name `deviceVolumeUsageRetention`, queue `device-volume-usage-retention`, metrics job
  name `device_volume_usage_retention`, and
  `export function resolveVolumeUsageRetentionDays(raw: string | number | undefined): number`.

- [ ] **Step 1: Write the failing unit tests**, modelled on
  `apps/api/src/jobs/ipHistoryRetention.test.ts`:

  - `resolveVolumeUsageRetentionDays(undefined)` is `1095`; `('30')` is `365` (the floor);
    `('5000')` is `3650` (the ceiling); `('abc')` is `1095`; `('730')` is `730`.
  - `prunes history older than the window`: the worker calls `pruneInCtidBatches` with
    `table: 'device_volume_usage_daily'` and a predicate that renders to `sample_day < $1` with the
    cutoff day (today minus the retention days, as `YYYY-MM-DD`).
  - `then removes catalog rows that are past the window and have no history`: a second prune on
    `device_volumes` whose predicate renders `last_recorded_on < $1 AND NOT EXISTS (SELECT 1 FROM
    device_volume_usage_daily …)`.
  - `records the run`: `recordRetentionRun('device_volume_usage_retention', …)` is called with the
    deleted count and whether more remain.

- [ ] **Step 2: Run and see them fail.**
  Run: `cd apps/api && npx vitest run src/jobs/deviceVolumeUsageRetention.test.ts`
  Expected: FAIL, cannot resolve the module.

- [ ] **Step 3: Implement the worker** as a copy of `ipHistoryRetention.ts` in structure (queue getter,
  worker factory, `initialize…`, `shutdown…`, `__testOnly`). It always enforces: this is a new table, so
  no install has rows older than the window when it ships and there is nothing to report first. It
  therefore uses `pruneInCtidBatches` directly, as `ipHistoryRetention.ts` does, and not the
  report-then-enforce runner in `retentionTarget.ts`. Say so in the file header. The floor is applied
  after `resolveRetentionDays`, with a `console.warn` when a configured value is raised to 365.

- [ ] **Step 4: Register it** in every place from the Files list, mirroring the precedent's entry in each
  (worker registry entry and its lazy import, readiness manifest consumer, a schedule slot (shipped:
  `'53 1 * * *'`, 01:53 UTC), the metrics
  job name, the env var in the internal env list and both compose files, one row in the environment
  docs page: name, default 1095, floor 365, what it prunes).

- [ ] **Step 5: Run the worker tests and the registry tests.**
  Run: `cd apps/api && npx vitest run src/jobs/deviceVolumeUsageRetention.test.ts src/services/workerRegistry.test.ts src/services/workerEntrypointClosure.contract.test.ts src/jobs/scheduleRegistry.contract.test.ts`
  Expected: PASS. The registry tests keep their own expected lists; add the new worker to them where
  they fail by naming it.

- [ ] **Step 6: Commit.**
  ```bash
  git add apps/api/src/jobs apps/api/src/services apps/api/src/system docker-compose.yml deploy/docker-compose.prod.yml apps/docs/src/content/docs/deploy/environment.mdx
  git commit -m "feat(api): retention for device volume usage history"
  ```

### Task 5: Pre-PR verification

- [ ] **Step 1: Whole API unit suite.** `pnpm --filter @breeze/api test --run`. Expected: PASS. A new
  services file, a new jobs file and a new env var each have registry tests that fail only here.
- [ ] **Step 2: Typecheck.** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit; echo "exit=$?"`.
  Expected: `exit=0`.
- [ ] **Step 3: Integration.** Against the test stack: the recording suite, the W01a tenancy suite, and
  `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`. Expected: PASS.
- [ ] **Step 4: See it work end to end.** With a local stack and an enrolled agent (or a replayed
  `PUT /agents/:id/disks`), confirm one row per volume appears in `device_volume_usage_daily`, a second
  report adds none, and the API log shows no `[DeviceVolumeHistory]` error. Put the query output in the
  PR.
- [ ] **Step 5: Tear down.** `pnpm test-stack down`, and any local stack brought up for Step 4.
- [ ] **Step 6: Open the PR.** Body: `Closes #<wave sub-issue>`; Merge Danger: a write added to the agent
  disk report path (bounded to one insert per volume per day, isolated from the inventory write), a new
  worker, one optional env var; the evidence from Step 4.
