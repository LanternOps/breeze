# Disk Space Over Time W02a: Forecast Function, Legacy System-Drive Read, History Endpoint

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `GET /devices/:id/disks/history` returns every recorded volume of a device with its daily series (and, for the system drive, estimated days from before recording began) plus a forecast computed on read by one pure function that the nightly job (W03a) will reuse.

**Architecture:** `services/volumeForecast.ts` is pure: daily space in use in, a `VolumeForecast` out (median week-over-week change, a 25th to 75th percentile range, the §8.2 states). `services/volumeForecastInputs.ts` holds the database-facing helpers the route and the nightly job share: which volume is the system drive, which APFS volume carries a container's forecast, the legacy read from `metric_rollups`, and assembling a `ForecastInput`. `services/deviceVolumeHistoryRead.ts` builds the response from `device_volumes`, `device_volume_usage_daily`, `device_disks` and the legacy read. The route in `routes/devices/hardware.ts` only validates, authorizes and delegates.

**Tech Stack:** Hono, Zod, Drizzle on PostgreSQL (forced RLS), Vitest.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` (§6.5, §7.1, §8; §8.4 only for the APFS rule).

**Index:** `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md`. Contract C3 is used verbatim; C1 and C2 are consumed, never redefined.

## Execution split (two pull requests)

| GitHub wave | Tasks | Needs | Pre-PR checks |
|---|---|---|---|
| W09 | 1 and 2 | nothing (no table, no C2 import) | whole API unit suite, API typecheck, `pnpm --filter @breeze/shared typecheck` and the shared package's tests. No test stack. |
| W03 | 3, 4 and 5 | W01b and W09 merged | Task 5 Step 6 as written. |

W09 owns `packages/shared/src/types/volumeHistory.ts`, its barrel line, `services/volumeForecast.ts` and the four pure exports of `services/volumeForecastInputs.ts`. Its PR body carries the plan calls P1 to P6. W03 adds `loadLegacySystemDrivePoints` to `volumeForecastInputs.ts` and everything in Tasks 4 and 5. Neither part uses `gbToBytes` or `utcDay` before Task 3.

## Global Constraints

- **Tasks 3 to 5 depend on W01b merged.** `apps/api/src/db/schema/deviceVolumes.ts` (C1) and `apps/api/src/services/deviceVolumeHistory.ts` (C2: `gbToBytes`, `utcDay`) did not exist when this plan was written. Open both before Task 3 and use their names as they are.
- **UTC days everywhere.** Days are `YYYY-MM-DD` strings. `today = utcDay(now)`. Day arithmetic goes through `Date.UTC` (a small `addDays(day, n)` / `daysBetween(a, b)` pair in `volumeForecast.ts`, exported for the other two files), never local-time `Date` methods.
- **Bytes.** Rollup and `device_disks` gigabytes are GiB (the agent divides by 1024³, `agent/internal/collectors/metrics.go:128`). Convert with C2 `gbToBytes`.
- **Completed days only in the forecast.** Today's row is in `series` but never in a `ForecastInput` (§7.1).
- **The "recorded on at least 14 of the last 30 days" rule (§8.4) does not apply here.** It belongs to W03a's stored forecasts.
- **No new table, migration, column, AI tool or web change.** The request path reads through `db` in the request's access context (no `withSystemDbAccessContext`).
- **Every numeric output is finite.** `JSON.stringify(Infinity)` is `null`, so an unguarded division silently ships a null date or pace.
- **Exported constants** are C3's (`FORECAST_LOOKBACK_DAYS = 90`, `WEEK_LAG_DAYS = 7`, `LAG_TOLERANCE_DAYS = 2`, `MIN_WEEKLY_DIFFS = 14`, `STALE_AFTER_DAYS = 7`, `MAX_HORIZON_DAYS = 1095`) plus this plan's `RECENT_WINDOW_DAYS = 28`, `RECENT_MIN_DIFFS = 7`, `TREND_SIGNAL_RATIO = 0.25` (plan calls P1, P2).

### Plan calls (beyond the spec's text; §14 leaves thresholds to the builder; each is reversible)

- **P1. A range that crosses zero is `variable` only when the median stands out from the spread** (`median > TREND_SIGNAL_RATIO × (p75 − p25)`); otherwise `stable`. Without it, "flat with daily noise" (§8.5) is always `variable`, because pure noise always has p25 < 0 < p75.
- **P2. Recency guard.** A would-be `growing` forecast becomes `variable` when at least `RECENT_MIN_DIFFS` weekly differences fall in the last `RECENT_WINDOW_DAYS` days and their median is ≤ 0. Without it, "growth that stopped a month ago" (§8.5) keeps a confident date for about six more weeks (anti-goal 1). A cleanup 10 days ago does not trip it (7 of 28 recent differences are negative).
- **P3. `stale` is checked before `insufficient_history`** when the volume has any completed observation; a short-lived volume that vanished reads as stale, not "trend in N days".
- **P4. `needBytes` uses `max(pace, 0)`.** A shrinking volume still needs what it holds now.
- **P5. `latestFullOn` is null when the slow pace never fills or fills beyond `MAX_HORIZON_DAYS`.**
- **P6. macOS system volume fallback.** No `/System/Volumes/Data` volume → `/` (a single-volume Mac). §6.5 reads either way.

## Review Focus

1. **A volume that is already full** (free 0, or free reported below zero by rounding): `growing` with `projectedFullOn = today`, finite need values, no `Infinity`/`NaN` anywhere. Pinned in Task 1 ("full now" and the corpus-wide finite check).
2. **A volume with no `device_disks` row** (unplugged since, or dropped by the partial Windows enumeration §6.1 describes): its history and forecast still come back, `current: null`, and the forecast uses its latest recorded row's total and free. Pinned in Task 4.
3. **A volume last seen more than 90 days ago**: `stale`, not `insufficient_history` with "trend in about 19 days". The 90-day read cannot see it, so the service adds the row at `last_recorded_on`. Pinned in Task 4.
4. **macOS backing devices as gopsutil reports them**: `/dev/disk3s1s1` (the sealed system snapshot) and `/dev/disk3s5` share container `disk3`; an external APFS disk is its own container with its own carrier. Pinned in Task 2.
5. **Malformed history queries** (`startDate` without `endDate`, `2026-02-30`, start after end, a span over 3,650 days, `range` together with dates, `range=7d`): 400, never a 500 or a silently wrong window. Pinned in Task 5.

## File structure

| File | Change | Responsibility |
|---|---|---|
| `packages/shared/src/types/volumeHistory.ts` | Create | C3 types verbatim. |
| `packages/shared/src/types/index.ts` | Modify (append after `:1068`) | `export * from './volumeHistory';` |
| `apps/api/src/services/volumeForecast.ts` (+ `.test.ts`) | Create | Pure estimator, day helpers, corpus. |
| `apps/api/src/services/volumeForecastInputs.ts` (+ `.test.ts`) | Create | C3 helpers: system volume, APFS carriers, legacy read, `buildForecastInput`. |
| `apps/api/src/services/deviceVolumeHistoryRead.ts` (+ `.test.ts`) | Create | Window resolution, `matchCurrentDisks` (C3) and the response builder. |
| `apps/api/src/routes/devices/schemas.ts` | Modify (after `metricsQuerySchema`, `:290-295`) | `diskHistoryQuerySchema`. |
| `apps/api/src/routes/devices/hardware.ts` | Modify (after `GET /:id/disks`, `:145-169`) | `GET /:id/disks/history`. |
| `apps/api/src/routes/devices/hardware.diskHistory.test.ts` | Create | Route unit tests (mock pattern of `hardware.memory.test.ts`). |
| `apps/api/src/__tests__/integration/volumeLegacySystemDrive.integration.test.ts` | Create | Legacy read on real Postgres. |
| `apps/api/src/__tests__/integration/deviceVolumeHistoryRead.integration.test.ts` | Create | Response builder on real Postgres under RLS. |

Files under `src/__tests__/integration/` are picked up by the `src/__tests__/integration/**/*.test.ts` include in `apps/api/vitest.integration.config.ts`; no registration needed.

---

### Task 1: Shared types and the forecast function, with the shape corpus

**Files:**
- Create: `packages/shared/src/types/volumeHistory.ts`, `apps/api/src/services/volumeForecast.ts`
- Modify: `packages/shared/src/types/index.ts`
- Test: `apps/api/src/services/volumeForecast.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: C3 shared types; C3 `volumeForecast.ts` exports verbatim, plus:

```ts
export const RECENT_WINDOW_DAYS = 28;
export const RECENT_MIN_DIFFS = 7;
export const TREND_SIGNAL_RATIO = 0.25;
export function addDays(day: string, n: number): string;
export function daysBetween(from: string, to: string): number;            // to − from, in whole UTC days
export function quantile(sortedAsc: readonly number[], q: number): number; // linear interpolation (type 7)
export function weeklyRates(points: readonly ForecastPoint[], today: string): Array<{ day: string; rate: number }>;
```

**The estimator.** This is the one place the plan fixes the body, because the signature and corpus alone leave room for two different functions.

```ts
// window: completed days in [today − 90, today − 1]; input may contain older, today's or future points.
weeklyRates(points, today):
  W = points with daysBetween(day, today) in [1, FORECAST_LOOKBACK_DAYS], ascending, first occurrence per day
  for each p in W:
    candidates = q in W with g = daysBetween(q.day, p.day) in [WEEK_LAG_DAYS − LAG_TOLERANCE_DAYS, WEEK_LAG_DAYS + LAG_TOLERANCE_DAYS]
    pick q with the smallest |g − 7|; on a tie (6 vs 8) the smaller g
    if found: emit { day: p.day, rate: (p.inUseBytes − q.inUseBytes) / g }      // bytes per day, divisor is the real gap

forecastVolume({ points, totalBytes, freeBytes, today }):
  done = points with day < today, ascending                      // any age
  W    = done within the window; est = W.some(p => p.estimated)
  free = max(0, freeBytes); inUse = max(0, totalBytes − freeBytes)
  if done is empty           -> insufficient_history, basisDays 0, daysUntilTrend = MIN_WEEKLY_DIFFS + WEEK_LAG_DAYS − LAG_TOLERANCE_DAYS (19)
  if daysBetween(last(done).day, today) > STALE_AFTER_DAYS -> stale, basisDays = |W|          (P3)
  rates = weeklyRates(points, today)
  if |rates| < MIN_WEEKLY_DIFFS -> insufficient_history, basisDays = |W|,
       daysUntilTrend = max(1, |rates| > 0 ? MIN_WEEKLY_DIFFS − |rates|
                                          : MIN_WEEKLY_DIFFS − 1 + (WEEK_LAG_DAYS − LAG_TOLERANCE_DAYS) − span)
       where span = daysBetween(first(W).day, last(W).day)
  r = sorted rates; med = quantile(r, .5); p25 = quantile(r, .25); p75 = quantile(r, .75)
  daysAt(pace) = pace > 0 ? free / pace : Infinity;   dateAt(d) = d <= MAX_HORIZON_DAYS ? addDays(today, floor(d)) : null
  common = { paceBytesPerDay: med, basisDays: |W|, usesEstimatedHistory: est,
             needBytes1y: round(inUse + max(med, 0) * 365), needBytes3y: round(inUse + max(med, 0) * 1095) }   (P4)
  crosses = p25 < 0 && p75 > 0
  if !crosses && med > 0 && daysAt(med) <= MAX_HORIZON_DAYS:
     recent = rates with daysBetween(day, today) <= RECENT_WINDOW_DAYS
     if |recent| >= RECENT_MIN_DIFFS && median(recent) <= 0 -> variable, earliestFullOn = dateAt(daysAt(p75))   (P2)
     else -> growing, projectedFullOn = dateAt(daysAt(med)), earliestFullOn = dateAt(daysAt(p75)),
                      latestFullOn = dateAt(daysAt(p25))                                                    (P5)
  else if crosses && med > TREND_SIGNAL_RATIO * (p75 − p25) -> variable, earliestFullOn = dateAt(daysAt(p75))  (P1)
  else -> stable
  every field not set above is null (daysUntilTrend is non-null only for insufficient_history)
```

**Corpus generator** (in the test file, not exported):

```ts
const GiB = 2 ** 30; const TODAY = '2026-12-03';   // a Thursday
// Day i = 0..days−1 is addDays(TODAY, −(endDaysAgo + days − 1 − i)); defaults days 90, endDaysAgo 1.
// inUseGiB(i) = start + slope·min(i, stopIndex ?? i) + noise·Math.sin(2.3·i) + saw·((i % 7) / 6)
//              + Σ step.GiB for days with daysAgo ≤ step.daysAgo + spike.GiB on the day with daysAgo = spike.daysAgo
// inUseBytes = Math.round(inUseGiB·GiB); weekdaysOnly drops Saturday and Sunday (UTC).
// Unless stated: totalBytes = 500 GiB, freeBytes = totalBytes − last inUseBytes.
function series(o: { days?: number; endDaysAgo?: number; start: number; slope?: number; noise?: number; saw?: number;
  steps?: Array<{ daysAgo: number; GiB: number }>; spike?: { daysAgo: number; GiB: number };
  weekdaysOnly?: boolean; stopDaysAgo?: number }): ForecastPoint[];
```

`stopDaysAgo: 30` means growth stops at the day 30 days ago (`stopIndex = days − 1 − (stopDaysAgo − endDaysAgo)`).

Expected outcomes (computed against the estimator above; dates ±1 day):

| # | Case (§8.5) | Generator | State | Pace (GiB/day) | Dates and other |
|---|---|---|---|---|---|
| 1 | Steady growth | `start 200, slope 1` | `growing` | 1 | projected = earliest = latest `2027-07-02`; need1y 654 GiB, need3y 1384 GiB; basisDays 90 |
| 2 | Flat | `start 300` | `stable` | 0 | all dates null; need1y = need3y = 300 GiB |
| 3 | Flat with daily noise | `start 300, noise 1`; and `start 490, noise 1` (10 GiB free) | `stable` both | \|pace\| < 0.05 | no dates (P1) |
| 4 | Weekly sawtooth, rising envelope | `start 300, slope 0.5, saw 6` | `growing` | 0.5 | projected `2027-09-30` |
| 5 | Growth with a cleanup step 10 days ago | `start 200, slope 1, steps [{ daysAgo 10, GiB −40 }]` | `growing` | 1 | projected `2027-08-11` |
| 6 | Growth with a one-day 30% copy | `start 200, slope 1, spike { daysAgo 20, GiB 150 }` | `growing` | 1 | projected `2027-07-02` |
| 7 | Resize mid-window | `start 150, slope 0.5`, current total 500 GiB (was 250 before 45 days ago) | `growing` | 0.5 | projected `2028-08-05`, from current free 305.5 GiB |
| 8 | Laptop with weekend gaps | `start 200, slope 1, weekdaysOnly` | `growing` | 1 | projected `2027-07-02`; basisDays 64 |
| 9 | 10 days of data | `days 10, start 200, slope 1` | `insufficient_history` | null | daysUntilTrend 9; basisDays 10 |
| 10 | Growth that stopped a month ago | `start 200, slope 1, stopDaysAgo 30` | `variable` | 1 | projected null; earliest `2027-07-31` (P2) |
| 11 | Shrinking | `start 300, slope −0.5` | `stable` | −0.5 | need1y = need3y = 255.5 GiB (P4) |
| 12 | No data for 10 days | `days 80, endDaysAgo 11, start 200, slope 1` | `stale` | null | all dates null; basisDays 80 |
| 13, 14 | Legacy cases | — | — | — | Task 2 (they need `buildForecastInput`) |
| + | Full now (review focus 1) | `start 410, slope 1`, freeBytes 0; again with freeBytes −1 GiB | `growing` both | 1 | projected = earliest `2026-12-03` both; need1y 865 GiB (free 0 case) |
| + | Alternating weeks | weeks 0–2 of every 5 gain 35 GiB, weeks 3–4 lose 21 GiB, linear within the week, from 200 GiB; total 600 GiB | `variable` | 5 | earliest `2027-01-06` |
| + | No points | `[]` | `insufficient_history` | null | daysUntilTrend 19; basisDays 0 |

- [ ] **Step 1: Write the failing tests** in `volumeForecast.test.ts`.

```ts
it.each(CORPUS)('$name', ({ input, expected }) => {
  const f = forecastVolume(input);
  expect(f.state).toBe(expected.state);
  if (expected.paceGiB === null) expect(f.paceBytesPerDay).toBeNull();
  else expect(f.paceBytesPerDay! / GiB).toBeCloseTo(expected.paceGiB, 2);
  for (const k of ['projectedFullOn', 'earliestFullOn', 'latestFullOn'] as const) {
    if (expected[k] === null) expect(f[k]).toBeNull();
    else if (expected[k]) expect(Math.abs(daysBetween(expected[k]!, f[k]!))).toBeLessThanOrEqual(1);
  }
});
it('every numeric output in the corpus is finite or null', () => { /* paceBytesPerDay, basisDays, need*, daysUntilTrend */ });
it('pairs on the exact 7-day lag first, then the closer of 6 and 8, never 10', () => {
  // points on days −20, −13 (gap 7 to −20), −11, −5 (no −12; gaps 6 to −11 and 8 to −13): rate from −11
});
it('ignores today, future days and days older than 90 for rates, but an old point still makes the volume stale', () => {
  // a single point 100 days ago -> stale; a point dated today with a 1 TB jump changes nothing
});
it('quantile interpolates linearly', () => { expect(quantile([0, 1, 2, 3], 0.25)).toBe(0.75); });
it('needBytes use the current total and free, not the last point', () => {});
```

Plus one assertion per corpus row from the table, written as `CORPUS` entries.

- [ ] **Step 2: Run to verify it fails.** `cd apps/api && npx vitest run src/services/volumeForecast.test.ts`. Expected: FAIL (cannot resolve `./volumeForecast`).
- [ ] **Step 3: Implement.** Write `volumeHistory.ts` (C3 verbatim) and its barrel line, then `volumeForecast.ts` per the estimator above.
- [ ] **Step 4: Run to verify it passes.** Same command. Expected: PASS. If a corpus date misses by more than a day, fix the implementation to the estimator above; do not retune the table.
- [ ] **Step 5: Typecheck shared.** `pnpm --filter @breeze/shared typecheck`. Expected: exit 0.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): volume forecast function and shape corpus (disk space over time)"`

---

### Task 2: System volume, APFS carriers and forecast input assembly (pure)

**Files:**
- Create: `apps/api/src/services/volumeForecastInputs.ts` (the pure exports; Task 3 adds the legacy read)
- Test: `apps/api/src/services/volumeForecastInputs.test.ts`

**Interfaces:**
- Consumes: `forecastVolume`, `weeklyRates`, `MIN_WEEKLY_DIFFS` (Task 1); `normalizeScanPath`, `osRootScanPath` from `@breeze/shared` (`packages/shared/src/utils/scanPath.ts:64`, `:113`).
- Produces: C3 `resolveSystemVolume`, `apfsContainerOf`, `pickForecastCarriers`, `buildForecastInput`, verbatim.

Rules:
- **`resolveSystemVolume`**: the first volume (input order) with `isOsVolume === true`. Otherwise by key: `osType === 'macos'` → `volumeKey === '/System/Volumes/Data'`, falling back to `'/'` (P6); any other OS → `volumeKey === osRootScanPath(osType)` (`C:\` on Windows, `/` elsewhere). None → `null`.
- **`apfsContainerOf`**: matches `^(?:/dev/)?(disk\d+)s\d+(?:s\d+)*$` and returns group 1; anything else (including null, `''`, `disk3`, `/dev/sda1`) → `null`.
- **`pickForecastCarriers`**: every volume maps to itself unless `osType === 'macos'` and its container is non-null. Within one container the carrier is the system volume if it is in the group, else the shortest `mountPoint`, ties by `volumeKey.localeCompare`.
- **`buildForecastInput`**: recorded rows become `{ day, inUseBytes: totalBytes − freeBytes, estimated: false }`. If `weeklyRates(recordedPoints, today).length < MIN_WEEKLY_DIFFS`, add each legacy row dated strictly before the earliest recorded day (all of them when `recorded` is empty) as `{ day, inUseBytes: totalBytes − freeBytes(legacy), estimated: true }`, where `totalBytes` is the argument (today's capacity, §6.5). Output ascending by day; `totalBytes`, `freeBytes`, `today` passed through. As shipped (#13090): a legacy day whose estimated free space exceeds `totalBytes` (a smaller replacement disk, or an estimate that is off) is dropped, not clamped, because a clamped zero would read as an observation.

- [ ] **Step 1: Write the failing tests.**

```ts
it('picks the flagged OS volume, else the OS root by key', () => {
  expect(resolveSystemVolume([v('D:\\', true), v('C:\\', null)], 'windows')?.volumeKey).toBe('D:\\');
  expect(resolveSystemVolume([v('D:\\', null), v('C:\\', null)], 'windows')?.volumeKey).toBe('C:\\');
  expect(resolveSystemVolume([v('/data', null), v('/', null)], 'linux')?.volumeKey).toBe('/');
  expect(resolveSystemVolume([v('/', null), v('/System/Volumes/Data', null)], 'macos')?.volumeKey).toBe('/System/Volumes/Data');
  expect(resolveSystemVolume([v('/', null)], 'macos')?.volumeKey).toBe('/');
  expect(resolveSystemVolume([v('D:\\', null)], 'windows')).toBeNull();
});
it.each([['disk3s5', 'disk3'], ['/dev/disk3s1s1', 'disk3'], ['/dev/disk10s2', 'disk10'], ['disk3', null],
  ['/dev/sda1', null], ['', null], [null, null]])('apfsContainerOf(%s) = %s', (input, out) => {
  expect(apfsContainerOf(input)).toBe(out);
});
it('one carrier per APFS container: the Data volume internally, the shortest mount point on an external disk', () => {
  // mac: Data /dev/disk3s5, / /dev/disk3s1s1, /System/Volumes/VM disk3s6, /Volumes/Backup /dev/disk5s1,
  //      /Volumes/Backup 2 /dev/disk5s2, /Volumes/USB backing null
  // -> disk3 group -> Data id; disk5 group -> '/Volumes/Backup' id; USB -> itself
});
it('outside macOS every volume carries its own forecast', () => {});
it('60 legacy days + 5 recorded days: legacy fills in and the forecast is flagged estimated (§8.5)', () => {
  // total 238 GiB; 65-day series start 120, slope 0.5 (Task 1 generator, endDaysAgo 1); first 60 as legacy { day, freeBytes },
  // last 5 as recorded { day, totalBytes: 238 GiB, freeBytes }; current free = 238 GiB − last inUse
  const f = forecastVolume(buildForecastInput({ recorded, legacy, totalBytes, freeBytes, today: TODAY }));
  expect(f).toMatchObject({ state: 'growing', usesEstimatedHistory: true, basisDays: 65 });
  // pace 0.5 GiB/day; projectedFullOn 2027-05-24 ±1
});
it('60 legacy days + 30 recorded days: legacy is ignored (§8.5)', () => {
  // same shape, 90-day series; expect growing, usesEstimatedHistory false, basisDays 30, projectedFullOn 2027-04-29 ±1
});
it('a legacy day on or after the first recorded day is dropped, and legacy in-use uses today\'s capacity', () => {});
```

- [ ] **Step 2: Run to verify it fails.** `cd apps/api && npx vitest run src/services/volumeForecastInputs.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement the four pure exports.**
- [ ] **Step 4: Run to verify it passes.** Same command, plus `src/services/volumeForecast.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(api): system volume, APFS carrier and forecast input helpers"`

---

### Task 3: Legacy system-drive read from `metric_rollups`

**Files:**
- Modify: `apps/api/src/services/volumeForecastInputs.ts`
- Test: `apps/api/src/services/volumeForecastInputs.test.ts` (pure part), `apps/api/src/__tests__/integration/volumeLegacySystemDrive.integration.test.ts`

**Interfaces:**
- Consumes: `db`, `metricRollups` (`db/schema/analytics.ts:35`), C2 `gbToBytes`.
- Produces: C3 `loadLegacySystemDrivePoints` verbatim, plus `export function legacyFreeBytes(usedGb: number, percent: number): number | null;`

Reuse the daily-rollup read already used in two places (`routes/devices/metrics.ts:105-117`, `services/aiToolsAnalytics.ts:330-336`): `org_id = orgId`, `device_id = deviceId`, `source_table = 'device_metrics'`, `bucket_seconds = 86400`, `metric_name IN ('disk_used_gb', 'disk_percent')`, `sample_count > 0`, `avg_value IS NOT NULL`. Those helpers are module-private and shaped for multi-metric charts, so this is a new small query, not an import. Bound the days in SQL with `bucket_start >= ${startDay}::date AND bucket_start < ${endDayExclusive}::date` and read the day as `to_char(bucket_start, 'YYYY-MM-DD')` (`bucket_start` is `timestamp` without zone), so no JavaScript `Date` touches a day. The unique key (`metric_rollups_key_uq`) gives one row per day and metric for one org, so `avg_value` is that day's value.

`legacyFreeBytes(usedGb, percent)`: `null` when either is not finite, `usedGb <= 0`, `percent < 1` or `percent > 100`; otherwise `Math.round(gbToBytes(usedGb) * (100 − percent) / percent)`. A day missing either metric is skipped. Output ascending by day.

- [ ] **Step 1: Write the failing unit test.**

```ts
it.each([[100, 50, 100 * GiB], [100, 80, 25 * GiB], [100, 100, 0], [100, 0.5, null], [0, 50, null], [100, 101, null], [NaN, 50, null]])(
  'legacyFreeBytes(%s, %s) = %s', (used, pct, out) => expect(legacyFreeBytes(used, pct)).toBe(out));
```

- [ ] **Step 2: Write the failing integration test.** One org, one device, raw-SQL inserts into `metric_rollups` with `'<day>'::timestamp` (fixtures must not depend on the session time zone). Days relative to a fixed `D1 = '2026-11-01'`:

```ts
it('returns estimated free space per day before first_recorded_on, skipping unusable days', async () => {
  // D1: used 100, percent 50; D2: used 100, percent 80; D3: percent 0.5; D4: only disk_used_gb;
  // D5 = endDayExclusive: used 100, percent 50; D1 also has a 300-second bucket (used 1, percent 99);
  // D2 also has a sample_count = 0 row for another value; a second device has rows on D1 and D2.
  const out = await withDbAccessContext(orgContext(orgA), () =>
    loadLegacySystemDrivePoints(orgA, deviceA, '2026-11-01', '2026-11-05'));
  expect(out).toEqual([{ day: '2026-11-01', freeBytes: 100 * GiB }, { day: '2026-11-02', freeBytes: 25 * GiB }]);
});
it('another org\'s context sees no legacy points', async () => { /* orgContext(orgB) -> [] */ });
```

Use `createPartner`, `createOrganization`, `createSite`, `createDevice` from `__tests__/integration/db-utils.ts` (`createDevice` at `:330`) and a local `orgContext` like `metricRollups.integration.test.ts:28`.

- [ ] **Step 3: Run both and see them fail.** `cd apps/api && npx vitest run src/services/volumeForecastInputs.test.ts` (FAIL: `legacyFreeBytes` not exported). `pnpm test-stack up`, then run this file alone first (a fresh stack plus parallel integration runs can deadlock on migrations): `pnpm --filter @breeze/api test:integration src/__tests__/integration/volumeLegacySystemDrive.integration.test.ts` (FAIL: not exported).
- [ ] **Step 4: Implement `legacyFreeBytes` and `loadLegacySystemDrivePoints`.**
- [ ] **Step 5: Run both and see them pass.** Same commands. Expected: PASS.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): estimated system-drive free space from daily rollups"`

---

### Task 4: The history response builder

**Files:**
- Create: `apps/api/src/services/deviceVolumeHistoryRead.ts`
- Test: `apps/api/src/services/deviceVolumeHistoryRead.test.ts`, `apps/api/src/__tests__/integration/deviceVolumeHistoryRead.integration.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3; C1 `deviceVolumes`, `deviceVolumeUsageDaily`; `deviceDisks` (`db/schema/devices.ts:629`); C2 `gbToBytes`, `utcDay`; `normalizeScanPath`.
- Produces:

```ts
export type DiskHistoryRange = '30d' | '90d' | '1y' | 'all';
export const HISTORY_MAX_SPAN_DAYS = 3650;   // C2's retention ceiling
export interface HistoryWindow { startDay: string; endDay: string; all: boolean }
export function resolveHistoryWindow(
  q: { range?: DiskHistoryRange; startDate?: string; endDate?: string }, today: string): HistoryWindow;
export function matchCurrentDisks(
  osType: unknown,
  catalog: ReadonlyArray<{ id: string; volumeKey: string }>,
  diskRows: ReadonlyArray<{ mountPoint: string; totalGb: number; freeGb: number }>,
): Map<string, { totalBytes: number; freeBytes: number }>;    // C3; W03a's nightly job calls it too
export async function loadDeviceVolumeHistory(
  device: { id: string; orgId: string; osType: unknown }, window: HistoryWindow, now: Date,
): Promise<DeviceVolumeHistoryResponse>;
```

**`matchCurrentDisks`** (pure): a disk row matches the catalog row whose `volumeKey` equals `normalizeScanPath(osType, mountPoint)`; the first row wins (as `filesystemVolumes.ts:125-141`); bytes via `gbToBytes`. A volume with no matching row is absent from the map.

**`resolveHistoryWindow`** (input already validated by Task 5): `startDate` + `endDate` → as given, `all: false`. Else `range` (default `90d`): `endDay = today`, `startDay = addDays(today, −(N − 1))` with N = 30, 90, 365; `all` → `addDays(today, −(HISTORY_MAX_SPAN_DAYS − 1))`, `all: true`.

**`loadDeviceVolumeHistory`**, with `today = utcDay(now)`, `F = addDays(today, −FORECAST_LOOKBACK_DAYS)`:
1. **Catalog**: `device_volumes` where `device_id` (served by `device_volumes_device_key_uq`). None → `{ data: [], startDate, endDate }`.
2. **Recorded rows**: one query, `volume_id = ANY(catalog ids) AND sample_day BETWEEN min(startDay, F) AND max(endDay, today)` (read history through the primary-key range on `volume_id`). Then one batched read of the row at `(volume_id, last_recorded_on)` for each volume whose `last_recorded_on < F`, so a long-gone volume reaches `forecastVolume` as `stale` (review focus 3).
3. **Current**: `device_disks` for the device through `matchCurrentDisks`. Absent from the map → `current: null`.
4. **System volume and legacy**: `system = resolveSystemVolume(catalog, osType)`. If set and `min(startDay, F) < system.firstRecordedOn`, call `loadLegacySystemDrivePoints(orgId, deviceId, min(startDay, F), system.firstRecordedOn)` once; the chart and the forecast each take the days they need from that result.
5. **Series** per volume: recorded rows in `[startDay, endDay]` as `{ day, totalBytes, usedBytes, freeBytes, estimated: false }`; for the system volume also legacy rows in `[startDay, endDay]` as `{ day, totalBytes: null, usedBytes: null, freeBytes, estimated: true }`. Ascending; no day twice.
6. **Forecast**: `carriers = pickForecastCarriers(catalog, osType)`. A non-carrier gets `forecast: null`, `sharesCapacityWith: carrierId`. A carrier gets `forecastVolume(buildForecastInput({ recorded: its rows in [F, today] plus the step-2 row, legacy: system ? legacy rows in [F, firstRecordedOn) : [], totalBytes, freeBytes, today }))`, where total and free are `current` when present, else its latest recorded row (review focus 2), else 0.
7. **Order**: system volume first, then `mountPoint.localeCompare`. `isSystemVolume = id === system?.id`.
8. **Response dates**: `endDate = window.endDay`; `startDate = window.startDay`, except for `all`, where it is the earliest day in any series (`endDay` when every series is empty).

- [ ] **Step 1: Write the failing unit test** for `resolveHistoryWindow` (today `2026-12-03`):

```ts
expect(resolveHistoryWindow({}, T)).toEqual({ startDay: '2026-09-05', endDay: '2026-12-03', all: false });
expect(resolveHistoryWindow({ range: '30d' }, T).startDay).toBe('2026-11-04');
expect(resolveHistoryWindow({ range: '1y' }, T).startDay).toBe('2025-12-04');
expect(resolveHistoryWindow({ range: 'all' }, T)).toEqual({ startDay: '2016-12-06', endDay: '2026-12-03', all: true });
expect(resolveHistoryWindow({ startDate: '2026-11-01', endDate: '2026-11-30' }, T))
  .toEqual({ startDay: '2026-11-01', endDay: '2026-11-30', all: false });
```

  And for `matchCurrentDisks`:

```ts
const catalog = [{ id: 'v-c', volumeKey: 'C:\\' }, { id: 'v-d', volumeKey: 'D:\\' }];
const m = matchCurrentDisks('windows', catalog, [
  { mountPoint: 'c:/', totalGb: 238, freeGb: 100 },      // normalizes onto C:\
  { mountPoint: 'C:\\', totalGb: 999, freeGb: 1 },        // same volume again: the first row wins
  { mountPoint: 'E:\\', totalGb: 10, freeGb: 5 },         // not in the catalog
]);
expect([...m.keys()]).toEqual(['v-c']);                  // D:\ has no disk row, so it is absent
expect(m.get('v-c')).toEqual({ totalBytes: gbToBytes(238), freeBytes: gbToBytes(100) });
```

- [ ] **Step 2: Write the failing integration test.** `now = new Date('2026-12-03T12:00:00Z')`. Windows device in org A; insert catalog and history rows with the admin handle (`getTestDb()`), reading C1 for column names. If W01b added a fixture helper for these tables, use it.

  - `C:\` `isOsVolume true`, recorded daily `2026-11-20`..`2026-12-03`, total 238 GiB, in use `120 + 0.5k` GiB on day k counted from `2026-09-01`; `device_disks` row `C:\` with the same total and today's free.
  - Daily rollups for the device `2026-09-01`..`2026-11-25` giving the same in-use series (`disk_used_gb` = in use, `disk_percent` = in use / 238 × 100), so the rollups overlap recorded days `2026-11-20`..`2026-11-25`.
  - `D:\` `isOsVolume false`, recorded `2026-11-25`..`2026-12-02`, no `device_disks` row.
  - `E:\` recorded once on `2026-08-01` (`last_recorded_on = 2026-08-01`).

```ts
it('orders the system volume first and marks it', () => { /* ['C:\\', 'D:\\', 'E:\\']; isSystemVolume only on C:\\ */ });
it('series: estimated days before first_recorded_on, recorded days after, no day twice', () => {
  // range 90d: C:\\ series days 2026-09-05..2026-12-03; 2026-09-05..2026-11-19 estimated with totalBytes/usedBytes null;
  // 2026-11-20..2026-11-25 appear once, estimated false
});
it('the system-drive forecast uses legacy days while recorded days are too few, and excludes today', () => {
  // C:\\ forecast: state growing, usesEstimatedHistory true, basisDays 90 (77 legacy days from 2026-09-04 + 13 recorded, not today)
});
it('a volume with no device_disks row keeps its history and forecast', () => {
  // D:\\ current null; 8 points; forecast insufficient_history with daysUntilTrend 11
});
it('a volume last seen over 90 days ago is stale, not gathering history', () => {
  // E:\\ series [] for 90d; forecast.state 'stale'
});
it('range all starts at the earliest day present', () => { /* startDate '2026-08-01' (E:\\'s row) */ });
it('APFS: one forecast per container on a Mac', () => {
  // second device, os_type 'macos' (UPDATE devices SET os_type after createDevice, which inserts windows):
  // '/System/Volumes/Data' /dev/disk3s5 and '/' /dev/disk3s1s1, both recorded
  // -> Data isSystemVolume, forecast non-null; '/' forecast null, sharesCapacityWith = Data's volumeId
});
it('runs under the caller\'s org context: another org sees no volumes', () => { /* orgContext(orgB) -> data [] */ });
```

Wrap every call in `withDbAccessContext(orgContext(orgA), …)`.

- [ ] **Step 3: Run both and see them fail.** `cd apps/api && npx vitest run src/services/deviceVolumeHistoryRead.test.ts`, and `pnpm --filter @breeze/api test:integration src/__tests__/integration/deviceVolumeHistoryRead.integration.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 4: Implement `deviceVolumeHistoryRead.ts`.**
- [ ] **Step 5: Run both and see them pass.** Same commands. Expected: PASS.
- [ ] **Step 6: Commit.** `git commit -m "feat(api): device volume history read with legacy days and forecasts"`

---

### Task 5: `GET /devices/:id/disks/history`

**Files:**
- Modify: `apps/api/src/routes/devices/schemas.ts`, `apps/api/src/routes/devices/hardware.ts`
- Test: `apps/api/src/routes/devices/hardware.diskHistory.test.ts`

**Interfaces:**
- Consumes: Task 4; `getDeviceWithOrgAndSiteCheck`, `SITE_ACCESS_DENIED` (`routes/devices/helpers.ts:287`); `zValidator` (`lib/validation.ts:181`, 400 on failure); C2 `utcDay`.
- Produces: the C3 route, returning `DeviceVolumeHistoryResponse`. W02b calls `GET /devices/<id>/disks/history?range=<30d|90d|1y|all>`.

`diskHistoryQuerySchema` (`z.object`, not strict, like `metricsQuerySchema`): `range` optional enum `30d | 90d | 1y | all`; `startDate`, `endDate` optional strings. One `superRefine` holds every cross-field rule, since zod 4.6 skips a refine after an earlier failed check: each date must match `^\d{4}-\d{2}-\d{2}$` and survive a `Date.UTC` round trip (`2026-02-30` fails); both or neither; not together with `range`; `startDate <= endDate`; `daysBetween(startDate, endDate) + 1 <= HISTORY_MAX_SPAN_DAYS`.

Handler, beside `GET /:id/disks` and identical in its first half: `requireScope('organization', 'partner', 'system')`, `requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action)`, `zValidator('query', diskHistoryQuerySchema)`, then the 403/404 device check, then `c.json(await loadDeviceVolumeHistory({ id, orgId, osType }, resolveHistoryWindow(query, utcDay(now)), now))`. The two literal segments do not collide with `/:id/disks` in Hono.

- [ ] **Step 1: Write the failing route tests.** Mock `../../db`, `../../middleware/auth` and `./helpers` exactly as `hardware.memory.test.ts:11-36` does; mock `../../services/deviceVolumeHistoryRead` keeping the real `resolveHistoryWindow` (`vi.mock(path, async (orig) => ({ ...(await orig()), loadDeviceVolumeHistory: m.load }))`). Pin the clock with `vi.useFakeTimers({ toFake: ['Date'] })` and `vi.setSystemTime(new Date('2026-12-03T12:00:00Z'))`.

```ts
it('404 for an unknown device, 403 for a denied site, and no read in either case', async () => {});
it('defaults to 90 days ending today (UTC)', async () => {
  expect(m.load).toHaveBeenCalledWith({ id: DEVICE_ID, orgId: 'org-1', osType: 'windows' },
    { startDay: '2026-09-05', endDay: '2026-12-03', all: false }, expect.any(Date));
});
it('passes range=1y and an explicit date pair through', async () => {});
it.each([
  ['range=7d'], ['startDate=2026-11-01'], ['startDate=2026-02-30&endDate=2026-03-02'],
  ['startDate=2026-11-30&endDate=2026-11-01'], ['startDate=2016-01-01&endDate=2026-11-01'],
  ['range=30d&startDate=2026-11-01&endDate=2026-11-30'], ['startDate=11/01/2026&endDate=11/30/2026'],
])('400 for %s', async (qs) => { expect((await get(`?${qs}`)).status).toBe(400); expect(m.load).not.toHaveBeenCalled(); });
it('returns the service response unchanged', async () => {});
```

- [ ] **Step 2: Run to verify it fails.** `cd apps/api && npx vitest run src/routes/devices/hardware.diskHistory.test.ts`. Expected: FAIL (the path is not routed yet, so every case gets 404 where 200 or 400 is expected).
- [ ] **Step 3: Implement the schema and the handler.**
- [ ] **Step 4: Run to verify it passes.** Same command, plus `src/routes/devices/hardware.memory.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(api): GET /devices/:id/disks/history"`
- [ ] **Step 6: Pre-PR checks** (index, "What every wave plan assumes").
  - Whole API unit suite: `pnpm --filter @breeze/api test --run`. Expected: PASS (registry contract tests only go red in the full run).
  - Typecheck API with the CI command and a 12 GB heap, exit code read directly (no pipe): `NODE_OPTIONS=--max-old-space-size=12288 pnpm exec tsc --build apps/api/tsconfig.tests.json; echo "exit=$?"`. Expected: `exit=0`. Then `pnpm --filter @breeze/shared typecheck`.
  - Contract runners that read routes and integration files: `pnpm --filter @breeze/api test:site-scope-coverage` and `pnpm --filter @breeze/api test:integration-suite-coverage`. Expected: PASS.
  - With `pnpm test-stack up`: both integration files of this wave, one at a time. No table or tenancy changes in this wave, so the RLS coverage run is not required. Then `pnpm test-stack down` and say so in the PR.
  - PR body: `Closes #<W03 sub-issue>`, the plan calls P1 to P6 listed for the reviewer, and no internal hostnames or customer names.
