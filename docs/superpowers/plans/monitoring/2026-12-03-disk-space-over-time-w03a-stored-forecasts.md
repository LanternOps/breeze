# Disk Space Over Time W03a — Stored Forecasts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every eligible volume carries last night's forecast on its catalog row, written by a nightly job
that clears the forecast of volumes that stop qualifying. Nothing reads it yet.

**Architecture:** One migration adds nine nullable columns and a partial index to `device_volumes`. A
daily BullMQ scan enqueues one job per org. Each org job walks the org's devices in chunks of 50: one short
system-scope read transaction per chunk, the W02a forecast function in memory, one short write transaction
per chunk. A failed chunk write falls back to one transaction per volume, so one bad volume costs only
itself. After each org a registered hook runs (W04 uses it for the alert).

**Tech Stack:** PostgreSQL + Drizzle (forced RLS), BullMQ, Vitest (unit and integration).

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` §6.1 (forecast
columns), §6.5, §8.4, §9 "Forecast job".
**Index:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md`. C1, C2, C3 are consumed;
C4 is produced exactly. **Read first:** `docs/agents/tenancy-rls.md` ("A catch around a query needs
`withDbTransaction`", and the export-policy row), `apps/api/migrations/README.md`, `docs/agents/testing.md`.

## Global Constraints

- Column names, types and the index are exactly C4. All nine columns are nullable. A null
  `forecast_state` means "not eligible or not computed".
- Eligibility (§8.4): recorded on at least **14 of the last 30** completed UTC days; one volume per APFS
  container, chosen by `pickForecastCarriers` (C3). Network and container mounts never reach the catalog.
- Input window: the last **90** completed UTC days (`FORECAST_LOOKBACK_DAYS`). Legacy system-drive days
  are added only while recorded days cannot produce a forecast; such a forecast stores
  `forecast_uses_estimated = true`.
- Worker name `volumeForecast`, daily at **00:33 UTC** (C4). See Contract note 1 on the minute lane.
- Database load is the main risk on hosted regions. No transaction spans an org; no statement reads more
  than one chunk (50 devices) of history; the worker runs one org at a time (`concurrency: 1`).
- Failure isolation: one volume's failure never aborts its org; one org's failure never aborts the run.
  As shipped (#13090): a volume whose legacy read, value check or write fails keeps its stored forecast
  as it was; a chunk read failure, or a connection-class database failure at any step
  (`isConnectionFailure`), fails the whole org (retried, hook not run). See Task 3 Step 3.
- The migration writes no rows, is idempotent, has no inner `BEGIN`/`COMMIT`, and sorts after the newest
  committed migration.
- No internal hostnames, IPs or customer names in code, tests or the PR.

## Review Focus

Inputs the spec implies that are most likely to bite a user and that no task would test unprompted. Each
has a named test in the task that owns the code.

1. **A volume whose write fails** (a trigger, a lock timeout, a bad value) must not leave its siblings or
   the rest of the org without a forecast. Test: `a failed write on one volume leaves its siblings
   computed` (Task 3).
2. **A volume that stops qualifying** (a USB drive plugged in for two weeks, then removed) must lose its
   stored forecast, or the runway list and the alert keep showing it. Boundary: 14 days qualifies, 13 does
   not. Tests: `selectForecastVolumes` boundary cases (Task 2), `clears a volume that no longer qualifies`
   (Task 3).
3. **A Mac with several volumes in one APFS container** must store one forecast, not five copies of the
   same date. Test: `stores one forecast per APFS container` (Task 3).
4. **The device page and the stored forecast disagree** for the same volume on the same day (different
   inputs, a different current value, legacy days used by one and not the other). The spec promises they
   agree (§7.1). Test: `the stored forecast matches the device page's forecast` (Task 3).
5. **The job runs twice on one day, or for one org while another org is mid-change.** A rerun must be
   idempotent and must never touch another org's rows. Tests: `a second run on the same day changes
   nothing` and `another org's volumes are untouched` (Task 3).

## Decisions this plan makes

1. **Fan-out per org.** A `scan-orgs` job (the scheduled one) reads `SELECT DISTINCT org_id FROM
   device_volumes` in one short system context, then enqueues one `compute-org` job per org with
   `jobId: volume-forecast-<orgId>-<today>`, `attempts: 2`, exponential backoff 60 s. The worker runs
   `concurrency: 1`. This mirrors `jobs/reliabilityWorker.ts:70-115` (scan, then `addBulk` after the
   context closes). An org failure fails only that org's job.
2. **Where the code lives.** `computeOrgVolumeForecasts` and `onVolumeForecastsComputed` are implemented in
   `apps/api/src/services/volumeForecastRun.ts` and re-exported from `apps/api/src/jobs/volumeForecast.ts`,
   so C4's import path works and the job's processor can be unit-tested with the service mocked.
3. **Chunk = 50 devices,** keyset-paged on `device_id`. Bound: the catalog caps a device at 64 volumes
   (C2) and a report records at most 24 a day, so one chunk reads at most 3,200 catalog rows and
   108,000 history rows (typically about 13,500).
4. **Carriers first, then eligibility, exactly as the route picks them.** `pickForecastCarriers` runs over
   the device's whole catalog, as W02a's read does (W02a plan, `loadDeviceVolumeHistory` step 6), so the
   job and the device page always name the same carrier. A carrier is stored only if it is eligible; a
   non-carrier is never stored. Consequence: a Mac whose carrier volume is ineligible stores nothing for
   that container, even if a sibling qualifies (rare: the carrier is the data volume).
5. **Parked and Quick Support devices** get no stored forecast: their volumes are treated as ineligible
   and cleared. The device page read selects `notParkedDeviceCondition()` and `devices.is_ephemeral` as
   flags, so one code path handles them.
6. **Legacy days only when `buildForecastInput` would use them.** It adds legacy rows only when
   `weeklyRates(recordedPoints, today).length < MIN_WEEKLY_DIFFS` (W02a plan, Task 2). The job applies the
   same test first, and only for the device's system volume (`resolveSystemVolume` over the whole
   catalog), calls `loadLegacySystemDrivePoints(orgId, deviceId, addDays(today, −FORECAST_LOOKBACK_DAYS),
   firstRecordedOn)`. Otherwise it passes `legacy: []`. The result equals the route's, which always passes
   legacy for the system volume, and legacy rows load only for young system drives. The parity test pins it.
7. **Current values** (`totalBytes`, `freeBytes` passed to `buildForecastInput` and stored as
   `forecast_total_bytes` / `forecast_free_bytes`) come from the route's source: `device_disks` matched by
   `normalizeScanPath(osType, mountPoint) === volumeKey`, first row wins, via `gbToBytes`; else the
   volume's latest recorded row; else 0 (W02a plan, `loadDeviceVolumeHistory` steps 3 and 6). The matching
   is W02a's exported `matchCurrentDisks(osType, catalog, diskRows): Map<volumeId, { totalBytes; freeBytes }>`
   in `services/deviceVolumeHistoryRead.ts` (C3). The job calls it; it does not match mount points itself.
   Recorded inputs likewise match the route's: rows in `[today − 90, today]`, today excluded by
   `forecastVolume` itself.
8. **What a run writes.** An eligible carrier's nine columns are written every run
   (`forecast_computed_for` moves daily). An ineligible volume is written only when its
   `forecast_state` is not null (set all nine to null). A volume whose forecast computation throws (pure
   code, no database) is logged and left as it was. Forecast writes do not change `updated_at`.
9. **Hook.** Handlers registered with `onVolumeForecastsComputed` run after an org's last chunk, in
   registration order, outside any database context. A handler that throws is logged and captured; it
   neither stops the next handler nor fails the org. The hook does not run when the org fails.

## File structure

| File | Change | Responsibility |
|---|---|---|
| `apps/api/migrations/2027-02-04-100000-device-volume-forecast.sql` | create (re-check name; shipped as `2027-02-06-100000-device-volume-forecast.sql`) | nine columns, partial index |
| `apps/api/src/db/schema/deviceVolumes.ts` | modify | C4 Drizzle columns and index |
| `apps/api/src/services/tenantExportPolicyRegistry.ts` | modify | nine columns in `device_volumes` `included` |
| `apps/api/src/services/tenantExportPolicyRegistry.deviceVolumeForecast.test.ts` | create | column classification, red in Test API |
| `apps/api/src/services/volumeForecastRun.ts` (+ `.test.ts`) | create | selection, mapping, `computeOrgVolumeForecasts`, hook |
| `apps/api/src/__tests__/integration/volumeForecastJob.integration.test.ts` | create | real-Postgres behavior |
| `apps/api/src/jobs/volumeForecast.ts` (+ `.test.ts`) | create | queue, scheduler, worker, C4 re-exports |
| `apps/api/src/jobs/scheduleRegistry.ts:84-86` | modify | `'volume-forecast'` slot |
| `apps/api/src/services/workerRegistry.ts:2263-2275` | modify | registry entry (append after the last entry) |
| `apps/api/src/jobs/workerReadinessManifest.ts:415` | modify | `consumers('volumeForecast')` |
| `apps/api/src/services/workerRegistry.test.ts:165` | modify | `EXPECTED_WORKER_NAMES` |
| `apps/api/src/services/workerEntrypointClosure.contract.test.ts:196` | modify | worker name list |
| `apps/api/src/__tests__/parkedFanoutModules.ts` (`FANOUT_MODULES`) | modify | classify the new service |

The registration points were found with
`rg -n "learnedNetworkMaintenance|learned-network-retention|'reliabilityWorker'" --glob '!docs/**' apps/api`
(2026-12-03). W01b appends `deviceVolumeUsageRetention` to the same lists first; append after it. The
retention-only points (`retentionMetrics.ts`, `internalEnvVars.ts`, compose files) do not apply: this job
has no env variable and is not a retention job.

---

### Task 1: Forecast columns, index and export classification

**Files:**
- Create: `apps/api/migrations/2027-02-04-100000-device-volume-forecast.sql`
- Modify: `apps/api/src/db/schema/deviceVolumes.ts`, `apps/api/src/services/tenantExportPolicyRegistry.ts`
- Test: `apps/api/src/services/tenantExportPolicyRegistry.deviceVolumeForecast.test.ts`

**Interfaces:**
- Consumes: C1 `deviceVolumes` (W01a).
- Produces: C4 Drizzle properties `forecastState`, `paceBytesPerDay`, `projectedFullOn`,
  `earliestFullOn`, `forecastBasisDays`, `forecastUsesEstimated`, `forecastComputedFor`,
  `forecastTotalBytes`, `forecastFreeBytes`; index `device_volumes_org_projected_full_idx`.

- [ ] **Step 1: Confirm the migration name.** The rule: the file must sort after the newest committed
  migration (README rule 3), compared with `localeCompare`, not by date. Run
  `git fetch origin main && git ls-tree --name-only origin/main apps/api/migrations/ | sed 's#.*/##' | grep -E '^[0-9]{4}-.*\.sql$' | node -e 'const n=require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean);console.log(n.sort((a,b)=>a.localeCompare(b)).pop())'`.
  On 2026-12-03 the newest was `2027-02-02-160500-…`, and W01a takes `2027-02-03-100000-…`. If
  `2027-02-04-100000-device-volume-forecast.sql` does not sort after the printed name, take the next
  `YYYY-MM-DD-HHMMSS` that does and use it everywhere below.

- [ ] **Step 2: Write the failing unit test**, modelled on
  `tenantExportPolicyRegistry.controlPlaneBlock.test.ts` (it moves the export-policy failure from
  Integration Tests into Test API).

```ts
const FORECAST_COLUMNS = {
  forecastState: 'forecast_state', paceBytesPerDay: 'pace_bytes_per_day', projectedFullOn: 'projected_full_on',
  earliestFullOn: 'earliest_full_on', forecastBasisDays: 'forecast_basis_days',
  forecastUsesEstimated: 'forecast_uses_estimated', forecastComputedFor: 'forecast_computed_for',
  forecastTotalBytes: 'forecast_total_bytes', forecastFreeBytes: 'forecast_free_bytes',
} as const;
describe('device_volumes forecast columns', () => {
  const columns = getTableColumns(deviceVolumes) as Record<string, { name: string; notNull: boolean }>;
  const policy = () => getTenantExportPolicyRegistry()['device_volumes']?.columns;
  it.each(Object.entries(FORECAST_COLUMNS))('%s maps to %s, is nullable and is included', (prop, column) => {
    expect(columns[prop]?.name).toBe(column);
    expect(columns[prop]?.notNull).toBe(false);
    expect(policy()?.[column]?.decision).toBe('include');
  });
});
```

- [ ] **Step 3: Run it and see it fail.**
  `cd apps/api && npx vitest run src/services/tenantExportPolicyRegistry.deviceVolumeForecast.test.ts`.
  Expected: FAIL, `columns.forecastState` is undefined.

- [ ] **Step 4: Write the migration.** A header comment names the spec section and C4, says the file
  writes no rows (so no system-scope election), that every column is a plain scalar classified `included`,
  and that the table is small (one row per volume), so a plain `CREATE INDEX` holds its lock briefly.
  Then one `ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS …` per C4 column (`varchar(32)`,
  `double precision`, `date`, `date`, `integer`, `boolean`, `date`, `bigint`, `bigint`) and
  `CREATE INDEX IF NOT EXISTS device_volumes_org_projected_full_idx ON device_volumes (org_id, projected_full_on) WHERE forecast_state = 'growing';`.

- [ ] **Step 5: Add the Drizzle columns and index** to `deviceVolumes`: dates as
  `date(…, { mode: 'string' })`, bytes as `bigint(…, { mode: 'number' })`, pace as `doublePrecision`; the
  index as `index('device_volumes_org_projected_full_idx').on(t.orgId, t.projectedFullOn).where(sql\`forecast_state = 'growing'\`)`
  (partial-index precedent: `db/schema/accountDeletion.ts:46`). Append the nine column names to the
  `device_volumes` entry's `included` array in `CORE_TENANT_EXPORT_POLICY`. None matches
  `SUSPICIOUS_NAME_PARTS` (`services/tenantExportPolicy.ts:42`) and none is json, jsonb or bytea.

- [ ] **Step 6: Run the unit test and the migration checks.**
  `cd apps/api && npx vitest run src/services/tenantExportPolicyRegistry.deviceVolumeForecast.test.ts src/db/autoMigrate.test.ts src/db/migrationRlsScope.test.ts`
  → PASS. Then, with `pnpm test-stack up` and `DATABASE_URL` pointing at it:
  `pnpm db:migrate && pnpm db:check-drift` → applied, no drift. Run `pnpm db:migrate` again → no-op.

- [ ] **Step 7: Run the live export suites, one file at a time.**
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenant-export-policy.integration.test.ts`
  and the same for `tenantExportErasureRoundtrip.integration.test.ts` → PASS.

- [ ] **Step 8: Commit.**
  `git commit -m "feat(api): forecast columns on device_volumes"` (migration, schema, registry, test).

---

### Task 2: Choosing volumes and mapping a forecast to columns (pure)

**Files:** Create `apps/api/src/services/volumeForecastRun.ts` (pure part) and `volumeForecastRun.test.ts`.

**Interfaces:**
- Consumes: C3 `pickForecastCarriers`, `VolumeForecast`.
- Produces:

```ts
export const ELIGIBILITY_WINDOW_DAYS = 30;
export const ELIGIBILITY_MIN_DAYS = 14;
export const FORECAST_DEVICE_CHUNK = 50;

export interface CatalogVolume {
  id: string; deviceId: string; volumeKey: string; mountPoint: string;
  backingDevice: string | null; isOsVolume: boolean | null;
  firstRecordedOn: string;          // YYYY-MM-DD
  recordedDays30: number;           // history rows with sample_day in [today-30, today)
  hasStoredForecast: boolean;       // forecast_state IS NOT NULL
}
export interface StoredForecastColumns {
  forecastState: VolumeForecastState | null; paceBytesPerDay: number | null;
  projectedFullOn: string | null; earliestFullOn: string | null; forecastBasisDays: number | null;
  forecastUsesEstimated: boolean | null; forecastComputedFor: string | null;
  forecastTotalBytes: number | null; forecastFreeBytes: number | null;
}
export const CLEARED_FORECAST: StoredForecastColumns;   // all nine null
export function selectForecastVolumes(
  device: { osType: unknown; managed: boolean },        // managed = not parked and not ephemeral
  volumes: readonly CatalogVolume[],
): { compute: CatalogVolume[]; clear: string[] };       // clear = ineligible ids that have a stored forecast
export function toStoredForecast(
  forecast: VolumeForecast, current: { totalBytes: number; freeBytes: number }, today: string,
): StoredForecastColumns;
```

- [ ] **Step 1: Write the failing tests.**

```ts
const vol = (o: Partial<CatalogVolume> = {}): CatalogVolume => ({ id: 'v-c', deviceId: 'd1', volumeKey: 'C:\\',
  mountPoint: 'C:', backingDevice: null, isOsVolume: true, firstRecordedOn: '2026-10-01', recordedDays30: 30,
  hasStoredForecast: false, ...o });
const WIN = { osType: 'windows', managed: true };

it('14 of the last 30 days qualifies; 13 does not', () => {
  expect(selectForecastVolumes(WIN, [vol({ recordedDays30: 14 })]).compute.map((v) => v.id)).toEqual(['v-c']);
  expect(selectForecastVolumes(WIN, [vol({ recordedDays30: 13 })]).compute).toEqual([]);
});
it('clears only ineligible volumes that hold a stored forecast', () => {
  const r = selectForecastVolumes(WIN, [vol({ id: 'a', recordedDays30: 13, hasStoredForecast: true }),
    vol({ id: 'b', recordedDays30: 2, hasStoredForecast: false })]);
  expect(r.clear).toEqual(['a']);
});
it('keeps one volume per APFS container, the OS data volume', () => {
  const mac = { osType: 'macos', managed: true };
  const r = selectForecastVolumes(mac, [
    vol({ id: 'root', volumeKey: '/', mountPoint: '/', backingDevice: 'disk3s1', isOsVolume: null, hasStoredForecast: true }),
    vol({ id: 'data', volumeKey: '/System/Volumes/Data', mountPoint: '/System/Volumes/Data', backingDevice: 'disk3s5', isOsVolume: null }),
    vol({ id: 'ext', volumeKey: '/Volumes/Backup', mountPoint: '/Volumes/Backup', backingDevice: 'disk5s1', isOsVolume: null }),
  ]);
  expect(r.compute.map((v) => v.id).sort()).toEqual(['data', 'ext']);
  expect(r.clear).toEqual(['root']);
});
it('a non-carrier is never stored, even when its carrier does not qualify', () => {
  // data volume recordedDays30 13, root 30 (root has a stored forecast) -> compute [], clear ['root'].
  // Same carrier as the device page (decision 4).
});
it('a parked or Quick Support device gets nothing and has every stored forecast cleared', () => {
  const r = selectForecastVolumes({ osType: 'windows', managed: false }, [vol({ hasStoredForecast: true })]);
  expect(r).toEqual({ compute: [], clear: ['v-c'] });
});
it('toStoredForecast maps every field and stamps the day and the current values', () => {
  const f: VolumeForecast = { state: 'growing', paceBytesPerDay: 1073741824, projectedFullOn: '2027-01-14',
    earliestFullOn: '2027-01-02', latestFullOn: '2027-02-01', basisDays: 83, usesEstimatedHistory: false,
    needBytes1y: 1, needBytes3y: 2, daysUntilTrend: null };
  expect(toStoredForecast(f, { totalBytes: 2e12, freeBytes: 45e9 }, '2026-12-03')).toEqual({
    forecastState: 'growing', paceBytesPerDay: 1073741824, projectedFullOn: '2027-01-14', earliestFullOn: '2027-01-02',
    forecastBasisDays: 83, forecastUsesEstimated: false, forecastComputedFor: '2026-12-03',
    forecastTotalBytes: 2e12, forecastFreeBytes: 45e9 });
});
it('an insufficient_history forecast stores its state with null pace and dates', () => {
  // state 'insufficient_history', pace null, dates null, basisDays 6 -> forecastState set, pace/dates null,
  // forecastComputedFor and the current values still stored (W03b counts these as "gathering").
});
```

- [ ] **Step 2: Run and see them fail.** `cd apps/api && npx vitest run src/services/volumeForecastRun.test.ts`.
  Expected: FAIL, cannot resolve `./volumeForecastRun`.

- [ ] **Step 3: Implement** the constants, types, `CLEARED_FORECAST`, `selectForecastVolumes`
  (`pickForecastCarriers(volumes, osType)` over all volumes; keep a volume when `managed`, it is its own
  carrier, and `recordedDays30 >= ELIGIBILITY_MIN_DAYS`; `clear` = every other volume with
  `hasStoredForecast`) and `toStoredForecast`.

- [ ] **Step 4: Run it.** Same command. Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(api): choose forecast volumes and map forecasts to catalog columns"`.

---

### Task 3: `computeOrgVolumeForecasts` and the hook

**Files:** Modify `apps/api/src/services/volumeForecastRun.ts` and
`apps/api/src/__tests__/parkedFanoutModules.ts`. Create
`apps/api/src/__tests__/integration/volumeForecastJob.integration.test.ts`.

**Interfaces:**
- Consumes: Task 2; C3 `forecastVolume`, `buildForecastInput`, `resolveSystemVolume`,
  `loadLegacySystemDrivePoints`, `FORECAST_LOOKBACK_DAYS`, `MIN_WEEKLY_DIFFS`; W02a's `weeklyRates` and
  `addDays` (`services/volumeForecast.ts`) and `matchCurrentDisks`
  (`services/deviceVolumeHistoryRead.ts`), all C3; `withSystemDbAccessContext`,
  `hasDbAccessContext` (`db/index.ts:1007`, `:1217`); `notParkedDeviceCondition`
  (`services/unassignedPool/selectorPredicate.ts:36`); `captureException` (`services/sentry`).
- Produces (C4):

```ts
export async function computeOrgVolumeForecasts(orgId: string, today: string): Promise<{ computed: number; cleared: number }>;
export function onVolumeForecastsComputed(handler: (orgId: string, today: string) => Promise<void>): void;
export function __resetVolumeForecastHooksForTests(): void;
```

Fixture: `createPartner`, `createOrganization`, `createSite`, `createDevice` from `./db-utils`
(`createDevice` makes a Windows device; set `os_type = 'macos'` through the admin connection for the Mac
case). Seed `device_volumes` and `device_volume_usage_daily` rows through the admin connection
(`getTestDb().execute`) with explicit days relative to `TODAY = utcDay(new Date())` (C2), so the route in
the parity test sees the same day. Helpers: `seedVolume(device, o)`, `seedDays(volumeId, days: Array<{ ago:
number; totalBytes: number; freeBytes: number }>)`, `forecastRow(volumeId)` (all nine columns plus
`xmin::text`). Legacy rows are daily `metric_rollups` rows: `source_table = 'device_metrics'`,
`metric_type = 'disk'` (`services/metricRollups.ts:22-23`), `bucket_seconds = 86400`, metric names
`disk_used_gb` (in use, GiB) and `disk_percent`, `sample_count >= 1`. Run each case through
`computeOrgVolumeForecasts(orgA, TODAY)` with no context held, exactly as the worker does.

- [ ] **Step 1: Write the failing integration tests.**

```ts
it('stores a growing forecast for a volume recorded every day', async () => {
  // C: 31 days (ago 30..0), total 256 GiB, free falling 1 GiB a day from 100 GiB at ago 30.
  // -> forecast_state 'growing'; pace_bytes_per_day within 1% of 2**30; projected_full_on = TODAY + free/pace
  //    within one day; forecast_computed_for = TODAY; forecast_uses_estimated false;
  //    forecast_total_bytes / forecast_free_bytes = the current values (decision 7). Result computed >= 1.
});
it('clears a volume that no longer qualifies, and does not write one that never had a forecast', async () => {
  // E: 13 rows in the last 30 days and a seeded growing forecast -> all nine columns null, result cleared 1.
  // F: 14 rows -> forecast_state not null.  G: 13 rows, no forecast -> xmin unchanged (not written).
});
it('stores one forecast per APFS container', async () => {
  // macOS device: '/' disk3s1 (seeded forecast), '/System/Volumes/Data' disk3s5, both 30 days
  // -> Data has a forecast, '/' is null.
});
it('uses legacy system-drive days only while recorded days cannot stand alone', async () => {
  // C: 5 recorded days + 60 legacy days -> forecast_uses_estimated true, state not 'insufficient_history'.
  // Second device: C: 30 recorded days + 60 legacy days -> forecast_uses_estimated false.
  // A non-system volume (D:) with 5 recorded days -> 'insufficient_history', uses_estimated false.
});
it('the stored forecast matches the device page\'s forecast', async () => {
  // Both legacy cases above and the growing C:. GET /devices/:id/disks/history (deviceRoutes from
  // routes/devices, token from setupTestEnvironment with devices.read). For each volume with a stored
  // forecast: state, paceBytesPerDay, projectedFullOn, earliestFullOn, basisDays and usesEstimatedHistory
  // equal the stored columns.
});
it('another org\'s volumes are untouched', async () => {
  // org B: a volume with 30 days and a seeded forecast; snapshot forecastRow incl. xmin.
  // compute org A -> org B snapshot identical.
});
it('a failed write on one volume leaves its siblings computed', async () => {
  // failWritesOn('device_volumes', { ops: 'UPDATE', when: `NEW.id = '${cId}'::uuid` }) (caughtQueryFaults.ts:19).
  // C: and D: both eligible -> resolves (does not reject); D: computed; C: keeps its previous columns.
  // afterEach: clearStatementFaults().
});
it('a second run on the same day changes nothing', async () => {
  // run twice -> every forecastRow value equal (xmin may differ), second result cleared 0.
});
it('parked and Quick Support devices keep no forecast', async () => {
  // device with is_ephemeral = true and a seeded forecast -> cleared.
  // org with type 'unassigned_pool' (admin UPDATE organizations) and a seeded forecast -> cleared.
});
it('runs the hook once per org after the writes are visible, and survives a throwing handler', async () => {
  // onVolumeForecastsComputed(h1) where h1 throws; onVolumeForecastsComputed(h2) where h2 reads the org's
  // forecast_computed_for in a fresh withSystemDbAccessContext and records it.
  // -> h1 and h2 each called once with (orgA, TODAY); h2 saw TODAY; compute resolved.
  // afterEach: __resetVolumeForecastHooksForTests().
});
it('refuses to run inside a held context', async () => {
  // withSystemDbAccessContext(() => computeOrgVolumeForecasts(orgA, TODAY)) rejects with /no DB context/.
});
```

- [ ] **Step 2: Run and see them fail.** `pnpm test-stack up` (once). A fresh stack can deadlock when
  several integration files start together; run this file alone:
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/volumeForecastJob.integration.test.ts`.
  Expected: FAIL, `computeOrgVolumeForecasts is not a function`.

- [ ] **Step 3: Implement.** No context may be held on entry (`hasDbAccessContext()` → throw
  `'computeOrgVolumeForecasts must run with no DB context held'`): every catch below relies on each
  transaction being top-level (`docs/agents/tenancy-rls.md`). Per chunk, until a page is short:
  1. **Read** in one `withSystemDbAccessContext(fn, 'volume-forecast-read')`, four statements, in
     sequence: (a) the next 50 `device_id`s of the org's catalog after the cursor, with `devices.os_type`,
     `devices.is_ephemeral` and `${notParkedDeviceCondition()}` selected as a boolean; (b) those devices'
     catalog rows with `first_recorded_on`, `forecast_state IS NOT NULL`, and a correlated
     `count(*)` of history rows with `sample_day >= today − 30 AND sample_day < today`; (c) history
     `(volume_id, sample_day, total_bytes, free_bytes)` for the volumes `selectForecastVolumes` keeps,
     `volume_id = ANY(…) AND sample_day BETWEEN today − 90 AND today` (primary-key range), ordered by
     `volume_id, sample_day`; (d) `device_disks` for the chunk's devices. Every statement filters
     `org_id = orgId`.
  2. **Compute** in memory per kept volume, in its own `try/catch` (pure code): recorded rows and current
     values exactly as decision 7; apply decision 6 for legacy, each legacy load in its own
     `withSystemDbAccessContext`, caught outside, falling back to `legacy: []` (logged).
     **As shipped (#13090), this differs:** a failed legacy read does not fall back to `legacy: []`
     (that would differ from the device page and could flip `growing` to `insufficient_history` for a
     night); the volume is logged, captured and left with its stored forecast as it was. A value check
     that throws (a day or byte count that is not what the column promises) also leaves its volume as it
     was, and a catalog row that fails its check leaves its whole device as it was. A connection-class
     failure (`isConnectionFailure`: driver connection codes and SQLSTATE `08*`, `57P01`-`57P03`,
     `53300`) is rethrown and fails the whole org.
  3. **Write** in one `withSystemDbAccessContext(fn, 'volume-forecast-write')`: one
     `UPDATE device_volumes AS v SET … FROM (VALUES …) AS x(…) WHERE v.id = x.id AND v.org_id = orgId`
     for the computed set, and one `UPDATE … SET <nine> = NULL WHERE org_id = orgId AND id = ANY(clear) AND forecast_state IS NOT NULL`.
     Catch outside. On failure, retry each volume in its own `withSystemDbAccessContext`, each caught
     outside, logging `[VolumeForecast] write failed` with `orgId` and `volumeId` and calling
     `captureException` (no error message, which carries parameters). As shipped, a volume whose retried
     write fails keeps its stored forecast as it was, and a connection-class failure in either write
     fails the org (retried, hook not run).
  Then run the hook handlers (decision 9) and return the counts (`cleared` counts rows that went from
  non-null to null).
  Add to `FANOUT_MODULES`: `'services/volumeForecastRun.ts': { guards: 1, reason: 'nightly volume forecast:
  parked and Quick Support devices get no stored forecast (cleared)' }`.

- [ ] **Step 4: Run it.** Step 2's command, plus
  `cd apps/api && npx vitest run src/services/volumeForecastRun.test.ts src/__tests__/parkedFanout.contract.test.ts`.
  Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(api): compute and store per-volume forecasts for an org"`.

---

### Task 4: Queue, schedule and worker registration

**Files:** Create `apps/api/src/jobs/volumeForecast.ts` and `volumeForecast.test.ts`. Modify the five
registration files in the File structure table.

**Interfaces:**
- Consumes: Task 3.
- Produces: queue `volume-forecast`; job names `scan-orgs`, `compute-org` (data `{ orgId, today }`);
  schedule key `'volume-forecast'`; `initializeVolumeForecastWorker()`, `shutdownVolumeForecastWorker()`;
  re-exports `computeOrgVolumeForecasts` and `onVolumeForecastsComputed` (C4 path).

- [ ] **Step 1: Write the failing unit tests**, mocks as in `jobs/learnedNetworkMaintenance.test.ts:1-19`
  (`bullmq`, `../services/redis`, `../services/sentry`, `./workerObservability`), with
  `../services/volumeForecastRun` and `../db` mocked.

```ts
it('registers the daily scan on its registry slot and attaches observability', async () => {
  await initializeVolumeForecastWorker();
  expect(schedule).toHaveBeenCalledWith('volume-forecast', { pattern: jobSchedule('volume-forecast') },
    expect.objectContaining({ name: 'scan-orgs' }));
  expect(attach).toHaveBeenCalledWith(expect.anything(), 'volumeForecast');
});
it('the scan enqueues one compute job per org, keyed by org and day', async () => {
  // db returns [{ orgId: 'o1' }, { orgId: 'o2' }]; system time 2026-12-03T00:33:00Z
  // -> addBulk([{ name: 'compute-org', data: { orgId: 'o1', today: '2026-12-03' },
  //      opts: expect.objectContaining({ jobId: 'volume-forecast-o1-2026-12-03', attempts: 2 }) }, …o2])
});
it('a compute job runs the org with the day it was scanned for, and rejects when the org fails', async () => {
  // processor({ name: 'compute-org', data: { orgId: 'o1', today: '2026-12-02' } }) on 2026-12-03
  //   -> computeOrgVolumeForecasts('o1', '2026-12-02').
  // computeOrgVolumeForecasts rejects -> processor rejects (BullMQ retries that org only).
});
it('re-exports the C4 functions', () => {
  expect(jobModule.computeOrgVolumeForecasts).toBe(serviceModule.computeOrgVolumeForecasts);
  expect(jobModule.onVolumeForecastsComputed).toBe(serviceModule.onVolumeForecastsComputed);
});
```

- [ ] **Step 2: Run and see them fail.** `cd apps/api && npx vitest run src/jobs/volumeForecast.test.ts`.
  Expected: FAIL, cannot resolve `./volumeForecast`.

- [ ] **Step 3: Implement and register.** Copy `jobs/learnedNetworkMaintenance.ts` in shape
  (`upsertJobScheduler` with `jobSchedule(...)`, never `every:`), worker `concurrency: 1`,
  `lockDuration: 300_000`. The scan reads org ids in its own system context and enqueues after it closes
  (decision 1). Registrations:
  - `scheduleRegistry.ts`, daily tier, hour 0 (`:84-86` hold `:03`, `:23`, `:43`):
    `'volume-forecast': '33 0 * * *'` with a comment naming spec §9 and C4.
  - `workerRegistry.ts`: `{ name: 'volumeForecast', placement: 'global', load: … initializeVolumeForecastWorker / shutdownVolumeForecastWorker }`,
    commented `// Disk space over time W03a: nightly per-volume forecasts.`
  - `workerReadinessManifest.ts`: `consumers('volumeForecast')`, commented as a plain Redis-required
    consumer with no flag.
  - `workerRegistry.test.ts` `EXPECTED_WORKER_NAMES` and `workerEntrypointClosure.contract.test.ts`:
    append `'volumeForecast'` in the same position as the registry.

- [ ] **Step 4: Run the job and registry tests.**
  `cd apps/api && npx vitest run src/jobs/volumeForecast.test.ts src/jobs/scheduleRegistry.contract.test.ts src/services/workerRegistry.test.ts src/services/workerEntrypointClosure.contract.test.ts src/jobs/workerReadinessManifest.test.ts src/jobs/workerReadinessCoverage.test.ts`.
  Expected: PASS.

- [ ] **Step 5: Commit.** `git commit -m "feat(api): nightly volume forecast worker"`.

---

### Task 5: Pre-PR checks

- [ ] **Step 1: Whole API unit suite.** `pnpm --filter @breeze/api test --run`. Expected: PASS. Registry
  contract tests (worker lists, parked fan-out, export policy) go red only in the full run.
- [ ] **Step 2: Typecheck.** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit; echo "exit=$?"`.
  Expected: `exit=0`. Never pipe through `tail`; it hides an out-of-memory failure.
- [ ] **Step 3: Integration, one file at a time,** against `pnpm test-stack up`:
  `volumeForecastJob`, `tenant-export-policy`, `tenantExportErasureRoundtrip`, `tenantCascade`,
  `deviceVolumeHistoryTenancy` (W01a), each with
  `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/<name>.integration.test.ts`;
  then `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage` and
  `pnpm --filter @breeze/api test:integration-suite-coverage`. A "No test files found" line means the
  suite did not run. Expected: PASS.
- [ ] **Step 4: Migration.** Repeat Task 1 Step 1; if a newer migration has landed, rename the file (and
  nothing else references it). `scripts/check-migration-naming.sh --against-ref origin/main` and
  `pnpm db:check-drift` → clean.
- [ ] **Step 5: See it run.** On the test stack, call `computeOrgVolumeForecasts` for a seeded org from a
  scratch script (or let the worker fire with the slot temporarily overridden) and paste a
  `SELECT mount_point, forecast_state, projected_full_on, forecast_uses_estimated FROM device_volumes`
  result into the PR. Note the per-chunk statement count from the API log.
- [ ] **Step 6: Tear down.** `pnpm test-stack down`. Say what, if anything, is left running.
- [ ] **Step 7: PR.** Body: `Closes #<W03a sub-issue>`; Merge Danger: a migration adding nine nullable
  columns and a partial index to `device_volumes`, a new nightly worker at the C4 slot, database load
  bounded per chunk (decision 3); the Review Focus test names; Contract notes below. If the branch is
  stacked, `gh workflow run CI --ref <branch>`.

## Contract notes

1. **Why 00:33 and not 00:30.** `jobs/scheduleRegistry.ts` (header, "MINUTE LANES") reserves minutes
   ≡ 0 mod 5 for the unmanaged sub-hourly ticks (the 30-minute ones fire at :00 and :30) and puts daily
   jobs on minutes ≡ 3 mod 5. `30 0 * * *` would pass the contract test, which checks only collisions
   between coarse schedules (`scheduleRegistry.contract.test.ts:540-604`), but lands on top of every 5,
   10, 15 and 30-minute tick. `33 0 * * *` is free (hour 0 holds `:03`, `:23`, `:43`; no hourly job uses
   `:33`). C4 was amended to 00:33 on 2026-12-03; re-check the slot is still free when the wave starts.
2. **`computeOrgVolumeForecasts` lives in a service and is re-exported** from `jobs/volumeForecast.ts`
   (decision 2). Importers use the C4 path either way.
3. **Stored states.** C4 stores every state the function returns, including `insufficient_history` and
   `stale`, for eligible volumes. W03b's `gatheringCount` counts `insufficient_history` rows.
4. **Current-value matching comes from W02a** (decision 7): `matchCurrentDisks` is exported there (C3),
   so the job and the route cannot drift.

## Not verified

- W02a internals are taken from the W02a plan, not code (it has not landed): `weeklyRates`, `addDays`,
  the route's carrier, legacy and current-value steps. If they land differently, the parity test in
  Task 3 is the arbiter; follow the route.
- W01a's fixture helpers for seeding `device_volumes` and history rows; this plan seeds through the admin
  connection instead.
- The per-chunk bound in decision 3 assumes C2's 64-volume cap per device.
