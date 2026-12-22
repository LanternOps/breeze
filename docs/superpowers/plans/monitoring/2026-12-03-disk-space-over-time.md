---
tracking_issue: LanternOps/breeze#13090
---

# Disk Space Over Time — Plan Index

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement a wave plan task by task. Read the spec, this index, and
> then your wave's plan. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Every fixed local volume gets a daily usage history, and from it a growth pace and a projected
full date, shown per device and ranked across clients.

**Architecture:** The disk report the agent already sends every 15 minutes is folded into a daily,
insert-only history table keyed on a durable volume catalog. One pure forecast function (median
week-over-week change in space in use) serves the device page on read and a nightly job that stores the
result on the catalog row. The cross-client list, the alert, the report and the AI tools read the stored
forecast.

**Tech stack:** PostgreSQL + Drizzle (forced RLS), Hono/TypeScript API, BullMQ, Astro + React web
(recharts). No agent change.

**Spec:** `docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md` (approved
2026-12-03). Section numbers below (§) refer to it.

One plan document per wave. Each wave is one PR on its own branch
`feature/<parent#>-disk-space-over-time/wave-<sub-issue#>` with `Closes #<sub-issue#>` in the PR body.
State lives on GitHub (feature-lifecycle); the wave issue is the source of truth for status, never this
index.

| Wave | GitHub wave | Plan | Depends on | Ships |
|---|---|---|---|---|
| W01a | W01 | [Schema and tenancy: `device_volumes`, `device_volume_usage_daily`, RLS, registrations](2026-12-03-disk-space-over-time-w01a-schema-tenancy.md) | — | schema only, no behavior |
| W01b | W02 | [Recording: volume selection, catalog, daily insert at ingest, retention](2026-12-03-disk-space-over-time-w01b-recording.md) | W01a | history starts accruing |
| W02a tasks 1–2 | W09 | [Shared types, forecast function, forecast input helpers (no database)](2026-12-03-disk-space-over-time-w02a-forecast-history-api.md) | — | pure functions, nothing calls them yet |
| W02a tasks 3–5 | W03 | [Legacy system-drive read, history builder, history endpoint](2026-12-03-disk-space-over-time-w02a-forecast-history-api.md) | W01b, W09 | API only |
| W02b | W04 | [Web: Storage card on the device Performance tab](2026-12-03-disk-space-over-time-w02b-storage-card.md) | W09 to build, W03 to land | first user-visible surface |
| W03a | W05 | [Stored forecasts: catalog columns and the nightly job](2026-12-03-disk-space-over-time-w03a-stored-forecasts.md) | W02a | stored, nothing reads it yet |
| W03b | W06 | [Storage runway: endpoint, Analytics list, AI tools](2026-12-03-disk-space-over-time-w03b-storage-runway.md) | W03a, W02b | cross-client view |
| W04 | W07 | [`disk_runway` monitor kind and its policy editor field](2026-12-03-disk-space-over-time-w04-disk-runway-alert.md) | W03a | opt-in alert |
| W05 | W08 | [Hardware Lifecycle report section, product docs, release notes](2026-12-03-disk-space-over-time-w05-report-docs.md) | all earlier waves | feature closes |

The feature tool accepts wave keys of the form `W01` only, so the tracking issue numbers the PRs W01 to
W09 ("GitHub wave" above, the key to pass to `start_wave` and `complete_wave`). The plan key (W01a …) is
what every plan document uses. W09 was added on 2026-12-03 when W02a was split so that its two
database-free tasks could be built while W01a is in review.

The spec has five waves (§11). Three are split so that each PR has one reviewable risk: tenancy (W01a)
apart from the ingest path (W01b), the API apart from the web surface (W02, W03).

## Sequencing rules

1. **W01a and W01b ship as early as possible and do not wait for the rest.** Every day W01b is live is a
   day of history for the non-system volumes (§11). Nothing later can recover it.
2. W09 (W02a tasks 1–2) has no dependency and runs beside W01a. W02b builds against the shared types
   W09 puts on main, with the history request mocked, and lands only after W03 (the endpoint) has merged:
   a card that calls a route main does not serve shows its error line on every device. W03a starts once
   W03 is merged. W04 needs only W03a. W05 goes last: it
   documents what the other seven shipped.
3. A stacked PR (base ≠ main) runs no CI: `gh workflow run CI --ref <branch>`.
4. The forecast for a system drive leans on legacy data for about three weeks after W01b is live on an
   install (§6.5). Nothing needs to wait for that; such forecasts are flagged and never alert.

## Migration slots

Newest committed migration on 2026-12-03: `2027-02-02-160500-action-intents-wisp-report-owed-idx.sql`.
Proposed names, to be re-checked against `origin/main` when each wave starts and again before its PR is
enqueued (a migration merged in between must not sort after ours; `apps/api/migrations/README.md` rule 3):

- W01a: `2027-02-03-110000-device-volume-history.sql` (creates both tables; writes no rows).
- W03a: one file adding the forecast columns and index to `device_volumes`.
- W04: one file if the `monitor_kind` enum needs a value.

No migration writes rows. If one ever does, it elects system scope first
(`SELECT set_config('breeze.scope', 'system', true);`).

## Contracts between waves

A wave's implementer sees only their own plan. These are the names and shapes every plan uses. A plan
that needs to change one changes it here in the same PR.

### C1. Tables (W01a)

Drizzle schema file `apps/api/src/db/schema/deviceVolumes.ts`, exported from the schema barrel.

`deviceVolumes` → `device_volumes`:

| Property | Column | Type |
|---|---|---|
| `id` | `id` | uuid, primary key, default random |
| `orgId` | `org_id` | uuid, not null, FK `organizations(id)` `ON DELETE CASCADE` |
| `deviceId` | `device_id` | uuid, not null |
| `volumeKey` | `volume_key` | varchar(255), not null |
| `mountPoint` | `mount_point` | varchar(255), not null |
| `fsType` | `fs_type` | varchar(50), null |
| `backingDevice` | `backing_device` | varchar(255), null |
| `isOsVolume` | `is_os_volume` | boolean, null |
| `firstRecordedOn` | `first_recorded_on` | date, not null |
| `lastRecordedOn` | `last_recorded_on` | date, not null |
| `createdAt`, `updatedAt` | `created_at`, `updated_at` | timestamptz, not null, default now |

Unique index `(device_id, volume_key)` as `device_volumes_device_key_uq` (an index, not a table
constraint; it serves `ON CONFLICT (device_id, volume_key)`). Index `(org_id)` as
`device_volumes_org_idx`. Unique index `(id, device_id)` as `device_volumes_id_device_uq`, the target of
the history table's volume key.

`deviceVolumeUsageDaily` → `device_volume_usage_daily`:

| Property | Column | Type |
|---|---|---|
| `orgId` | `org_id` | uuid, not null, FK `organizations(id)` `ON DELETE CASCADE` |
| `deviceId` | `device_id` | uuid, not null |
| `volumeId` | `volume_id` | uuid, not null (volume key below) |
| `sampleDay` | `sample_day` | date, not null |
| `observedAt` | `observed_at` | timestamptz, not null |
| `totalBytes`, `usedBytes`, `freeBytes` | `total_bytes`, `used_bytes`, `free_bytes` | bigint (`mode: 'number'`), not null |

Primary key `(volume_id, sample_day)` as `device_volume_usage_daily_pkey`. Index `(sample_day)` as
`device_volume_usage_daily_sample_day_idx` for retention. Index `(device_id)` as
`device_volume_usage_daily_device_idx` and index `(org_id)` as `device_volume_usage_daily_org_idx`: they
serve the device key's cascades, per-device deletes, org erasure, org merge and the `organizations`
cascade.

Volume key: `(volume_id, device_id) → device_volumes(id, device_id)` as
`device_volume_usage_daily_volume_device_fk`, `ON UPDATE NO ACTION ON DELETE CASCADE DEFERRABLE INITIALLY
IMMEDIATE`. A history row can only name a volume of its own device. Foreign-key checks ignore RLS, so a
key on `volume_id` alone would accept another device's or another org's volume. With the device key
below on both tables, and `devices.id` globally unique, the row and its volume also agree on the org.
`org_id` is left out of this key on purpose, so a device org move involves no second key on history: the
device key's `ON UPDATE CASCADE` is the only key that restamps it.

Both tables: composite FK `(device_id, org_id) → devices(id, org_id)` (`device_volumes_device_org_fk`,
`device_volume_usage_daily_device_org_fk`), `ON UPDATE CASCADE ON DELETE CASCADE`, `DEFERRABLE INITIALLY
IMMEDIATE`, declared in Drizzle and in SQL (Drizzle cannot express `DEFERRABLE`; the SQL carries it)
(`device_oem_update_status` is the precedent: `db/schema/oemUpdates.ts`,
`migrations/2027-01-22-140000-device-oem-update-status.sql`).

Date columns hold UTC days and are read and written as `YYYY-MM-DD` strings.

### C2. Recording (W01b)

`apps/api/src/services/deviceVolumeHistory.ts`:

```ts
export const MAX_CATALOG_VOLUMES_PER_DEVICE = 64;

export interface RecordableVolume {
  volumeKey: string;        // normalizeScanPath(osType, mountPoint)
  mountPoint: string;
  fsType: string | null;
  backingDevice: string | null;
  isOsVolume: boolean | null;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export function gbToBytes(gb: number): number;               // Math.round(gb * 2 ** 30)
export function utcDay(at: Date): string;                    // 'YYYY-MM-DD'
export function selectRecordableVolumes(disks: readonly DiskReport[], osType: unknown): RecordableVolume[];
// Uses the ambient db, so it runs in the caller's transaction or savepoint. Throws on a database error.
export async function recordDeviceVolumeUsage(
  device: { id: string; orgId: string; osType: unknown },
  disks: readonly DiskReport[],
  now: Date,
): Promise<{ recorded: number; catalogFull: boolean }>;
// Never throws: a savepoint around the call above, with the catch outside it. The agent route calls this.
export async function recordDeviceVolumeUsageIsolated(
  device: { id: string; orgId: string; osType: unknown },
  disks: readonly DiskReport[],
  now: Date,
): Promise<void>;
```

When the catalog is full, a volume not recorded for more than 30 days is dropped (with its history) to
make room; otherwise the new volume is skipped and `catalogFull` is true.

Retention: `apps/api/src/jobs/deviceVolumeUsageRetention.ts`, worker name `deviceVolumeUsageRetention`,
queue `device-volume-usage-retention`, variable `DEVICE_VOLUME_USAGE_RETENTION_DAYS` (default 1095, floor
365, ceiling 3650). It always enforces; there is no report-only flag. As shipped: daily at 01:53 UTC
(`'device-volume-usage-retention': '53 1 * * *'`); a value below 365 is raised to 365 and one above 3650
lowered to 3650, each with a warning; an empty, zero, negative or non-numeric value uses 1095.

### C3. Forecast and history (W02a)

Shared types in `packages/shared/src/types/volumeHistory.ts`, exported from the shared types barrel:

```ts
export type VolumeForecastState = 'insufficient_history' | 'stale' | 'growing' | 'variable' | 'stable';

export interface VolumeForecast {
  state: VolumeForecastState;
  paceBytesPerDay: number | null;      // positive means filling; null when insufficient_history or stale
  projectedFullOn: string | null;      // YYYY-MM-DD, median pace
  earliestFullOn: string | null;       // fast pace (75th percentile of weekly change)
  latestFullOn: string | null;         // slow pace (25th percentile); null when it never fills
  basisDays: number;                   // days of history the pace rests on
  usesEstimatedHistory: boolean;
  needBytes1y: number | null;          // total - free + pace * 365
  needBytes3y: number | null;
  daysUntilTrend: number | null;       // set only for insufficient_history
}

export interface VolumeUsagePoint {
  day: string;                         // YYYY-MM-DD, UTC
  totalBytes: number | null;           // null on estimated points
  usedBytes: number | null;            // null on estimated points
  freeBytes: number;
  estimated: boolean;
}

export interface DeviceVolumeHistory {
  volumeId: string;
  volumeKey: string;
  mountPoint: string;
  fsType: string | null;
  isSystemVolume: boolean;
  current: { totalBytes: number; usedBytes: number; freeBytes: number } | null;
  firstRecordedOn: string;
  lastRecordedOn: string;
  series: VolumeUsagePoint[];
  forecast: VolumeForecast | null;     // null when another volume carries the forecast
  sharesCapacityWith: string | null;   // volumeId of that volume (one APFS container)
}

export interface DeviceVolumeHistoryResponse {
  data: DeviceVolumeHistory[];
  startDate: string;
  endDate: string;
}
```

`apps/api/src/services/volumeForecast.ts`:

```ts
export const FORECAST_LOOKBACK_DAYS = 90;
export const WEEK_LAG_DAYS = 7;
export const LAG_TOLERANCE_DAYS = 2;
export const MIN_WEEKLY_DIFFS = 14;
export const STALE_AFTER_DAYS = 7;
export const MAX_HORIZON_DAYS = 1095;
export const RECENT_WINDOW_DAYS = 28;
export const RECENT_MIN_DIFFS = 7;
export const TREND_SIGNAL_RATIO = 0.25;

export interface ForecastPoint { day: string; inUseBytes: number; estimated: boolean }
export interface ForecastInput {
  points: ForecastPoint[];        // completed UTC days only, ascending
  totalBytes: number;             // current
  freeBytes: number;              // current
  today: string;                  // YYYY-MM-DD, UTC
}
export function forecastVolume(input: ForecastInput): VolumeForecast;
export function addDays(day: string, n: number): string;                   // UTC day arithmetic
export function daysBetween(from: string, to: string): number;             // to − from, whole UTC days
export function quantile(sortedAsc: readonly number[], q: number): number; // linear interpolation
export function weeklyRates(points: readonly ForecastPoint[], today: string): Array<{ day: string; rate: number }>;
```

Rules the function follows beyond §8, which every reader of a forecast can rely on (W02a's plan gives the
reasons, as its calls P1 to P5):

- `stale` is checked before `insufficient_history`: a short-lived volume that vanished reads as stale.
- A range that crosses zero is `variable` only when the median stands out from the spread
  (`median > TREND_SIGNAL_RATIO × (p75 − p25)`); otherwise `stable`.
- A would-be `growing` forecast is `variable` when at least `RECENT_MIN_DIFFS` weekly changes fall in the
  last `RECENT_WINDOW_DAYS` days and their median is zero or less (growth that has stopped).
- `projectedFullOn` is set only for `growing`. `variable` carries `earliestFullOn` alone.
- `needBytes1y` / `needBytes3y` use the pace floored at zero. `latestFullOn` is null when the slow pace
  never fills or fills beyond `MAX_HORIZON_DAYS`.

`apps/api/src/services/volumeForecastInputs.ts` (database-facing; used by the route and the nightly job):

```ts
export function resolveSystemVolume<T extends { volumeKey: string; mountPoint: string; isOsVolume: boolean | null }>(
  volumes: readonly T[], osType: unknown): T | null;                       // §6.5 "Which volume"
export function apfsContainerOf(backingDevice: string | null): string | null;   // 'disk3s5' -> 'disk3'
export function pickForecastCarriers<T extends { id: string; backingDevice: string | null; volumeKey: string; mountPoint: string; isOsVolume: boolean | null }>(
  volumes: readonly T[], osType: unknown): Map<string, string>;            // volumeId -> carrier volumeId
export async function loadLegacySystemDrivePoints(
  orgId: string, deviceId: string, startDay: string, endDayExclusive: string,
): Promise<Array<{ day: string; freeBytes: number }>>;                     // §6.5 estimate, from metric_rollups
export function buildForecastInput(args: {
  recorded: ReadonlyArray<{ day: string; totalBytes: number; freeBytes: number }>;
  legacy: ReadonlyArray<{ day: string; freeBytes: number }>;               // empty for non-system volumes
  totalBytes: number; freeBytes: number; today: string;
}): ForecastInput;                                                         // adds legacy only when recorded gives < MIN_WEEKLY_DIFFS
```

`resolveSystemVolume` on macOS with no `/System/Volumes/Data` volume falls back to `/` (a single-volume
Mac).

`apps/api/src/services/deviceVolumeHistoryRead.ts` (the route's builder; `matchCurrentDisks` is also what
the nightly job uses, so the device page and the stored forecast cannot disagree on current size):

```ts
export function matchCurrentDisks(
  osType: unknown,
  catalog: ReadonlyArray<{ id: string; volumeKey: string }>,
  diskRows: ReadonlyArray<{ mountPoint: string; totalGb: number; freeGb: number }>,
): Map<string, { totalBytes: number; freeBytes: number }>;    // volumeId -> current, from device_disks
export async function loadDeviceVolumeHistory(
  device: { id: string; orgId: string; osType: unknown },
  window: { startDay: string; endDay: string; all: boolean }, now: Date,
): Promise<DeviceVolumeHistoryResponse>;
```

A disk row matches the catalog row whose `volumeKey` equals `normalizeScanPath(osType, mountPoint)`; the
first row wins; bytes via `gbToBytes`. A volume with no match is absent from the map: the route then shows
`current: null`, and both callers forecast from the volume's latest recorded row.

Route: `GET /devices/:id/disks/history` in `apps/api/src/routes/devices/hardware.ts`, query `range` of
`30d | 90d | 1y | all` (default `90d`) or `startDate` + `endDate`, returning
`DeviceVolumeHistoryResponse`.

### C4. Stored forecast (W03a)

Columns added to `device_volumes` (Drizzle property → column):
`forecastState` → `forecast_state` varchar(32), `paceBytesPerDay` → `pace_bytes_per_day` double precision,
`projectedFullOn` → `projected_full_on` date, `earliestFullOn` → `earliest_full_on` date,
`forecastBasisDays` → `forecast_basis_days` integer, `forecastUsesEstimated` → `forecast_uses_estimated`
boolean, `forecastComputedFor` → `forecast_computed_for` date, `forecastTotalBytes` →
`forecast_total_bytes` bigint, `forecastFreeBytes` → `forecast_free_bytes` bigint. All nullable. A null
`forecast_state` means the volume is not eligible (§8.4) or has not been computed.

Index `(org_id, projected_full_on)` where `forecast_state = 'growing'`.

What is stored: every state `forecastVolume` returns for an eligible volume, `insufficient_history` and
`stale` included. `pace_bytes_per_day` is set for `growing`, `variable` and `stable`; `projected_full_on`
only for `growing`. The two byte columns read back as numbers (`mode: 'number'`).

Job: `apps/api/src/jobs/volumeForecast.ts`, worker name `volumeForecast`, daily at **00:33 UTC**
(`'volume-forecast': '33 0 * * *'` in `jobs/scheduleRegistry.ts`; daily jobs sit on minutes ≡ 3 mod 5,
and minutes ≡ 0 mod 5 belong to the sub-hourly ticks). A scan job enqueues one job per org.

```ts
export async function computeOrgVolumeForecasts(orgId: string, today: string): Promise<{ computed: number; cleared: number }>;
export function onVolumeForecastsComputed(handler: (orgId: string, today: string) => Promise<void>): void;
```

Both are implemented in `apps/api/src/services/volumeForecastRun.ts` and re-exported from the job file.
The hook is how W04 learns that an org's forecasts are fresh. Its guarantees:

- Handlers run after the org's forecast writes have committed, with no database context held.
- They run for every org processed, including one where `computed` is 0 (an org whose forecasts were all
  cleared still needs its alerts retired). They do not run for an org whose run failed.
- A handler that throws is logged and captured. It neither stops the next handler nor fails the job.

### C5. Storage runway (W03b)

`GET /analytics/storage-runway`, query `withinDays` of `30 | 90 | 180 | all` (default `90`), `orgId`,
`page`, `limit`. Shared type in `packages/shared/src/types/volumeHistory.ts`:

```ts
export interface StorageRunwayRow {
  volumeId: string; deviceId: string; deviceName: string;
  orgId: string; orgName: string; siteId: string | null; siteName: string | null;
  mountPoint: string; totalBytes: number; freeBytes: number;
  paceBytesPerDay: number; projectedFullOn: string; earliestFullOn: string | null;
  usesEstimatedHistory: boolean;
  computedFor: string;                // YYYY-MM-DD, forecast_computed_for (amended in W06, see below)
}
export interface StorageRunwayResponse {
  data: StorageRunwayRow[];
  pagination: { page: number; limit: number; total: number };
  gatheringCount: number;             // eligible-by-type volumes still in insufficient_history
}
```

Rows link to the device's Storage card with the deep link W02b defines (C6).

**Amendment (W06, #13096): `computedFor`.** A stored forecast can be older than today: the nightly job
leaves a volume as it was when its computation fails, and an org's run can fail. Each row therefore
says which UTC day its figures are from (`forecast_computed_for`, non-null like the other stored columns
a row needs). The web list shows "as of <date>" beside Used when `computedFor` is more than one day
before today (UTC); the AI answers carry the field as it comes.

### C6. Storage card deep link (W02b)

`/devices/<deviceId>#performance/storage` selects the Performance tab and scrolls the Storage card into
view. The card's root carries `data-testid="device-storage-card"`; each volume block carries
`data-testid="device-storage-volume"` and `data-volume-key`.

### C7. Alert (W04)

Monitor kind `disk_runway`. Condition `{ withinDays: number }`, integer 1 to 365, default 30. It fires
for a volume only when `forecast_state = 'growing'`, `forecast_uses_estimated = false` and
`projected_full_on` is within `withinDays` of the computed day. It recovers when the projection is more
than `withinDays + 7` days out or the state is no longer `growing`, and closes on recovery when the
monitor's auto-resolve is on (the editor's default for this kind). A volume whose forecast is cleared or
deleted is retired with `source_retired` regardless. One alert per volume.

As shipped (#13090), two precisions: "the computed day" is the UTC day the nightly pass runs for, or the
forecast's own `forecast_computed_for` when that is later; and a stored forecast 1 to 7 days old is
evaluated as stored, while one more than 7 days old counts as cleared (retired `source_retired`). The
API and the AI tool keep `null` = inherit for auto-resolve.

As shipped (#13177): an open `disk_runway` alert's message and its context `computedFor` / `projectedFullOn` are rewritten in place by the nightly pass each night the volume still fires, or holds with a projected date, and its stored forecast day or projected date differs from the alert's context. Text only: same row, no status, title, `triggered_at`, acknowledgement or episode change, nothing outbound; idempotent; not blocked by a maintenance window; a failed refresh fails the device for the org's job.

## What every wave plan assumes

- **Red first.** Write the assertion, watch it fail, then implement. A test written after the code
  confirms instead of discriminating.
- **Scoped test runs:** `cd apps/api && npx vitest run <path>` (never `pnpm --filter <pkg> test -- --run`).
  Read `docs/agents/testing.md` before running a contract or integration suite.
- **Before the PR:** the whole API unit suite (`pnpm --filter @breeze/api test --run`), because registry
  contract tests go red only in the full run. Waves that touch tables or tenancy also run, against
  `pnpm test-stack up`: `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`
  and the integration suites named in the plan. Tear the stack down afterwards.
- **Typecheck:** API `tsc` needs a 12 GB heap and its exit code checked directly; piping to `tail` hides
  an out-of-memory failure as a pass.
- **Web:** new strings in all eight locales (en, de-DE, es-419, fr-CA, fr-FR, it-IT, pt-BR and the
  eighth under `apps/web/src/locales/`); transient UI state in `window.location.hash`; `data-testid` on
  anything a Playwright test will touch.
- **No internal infrastructure details** in code, tests or docs.
- **Hand-written SQL migrations only**, idempotent, no inner `BEGIN`/`COMMIT`; then `pnpm db:check-drift`.

## Follow-up waves (W10 to W16)

- W10 (#13174, PR #13211): partial index `device_volumes_org_gathering_idx` on `device_volumes (org_id) WHERE forecast_state = 'insufficient_history'` for the "still gathering history" count (migration `2027-02-07-100000-device-volumes-gathering-idx.sql`).
- W11 (#13175, PR #13206): one size formatter (`packages/shared/src/utils/storageFormat.ts`) for the Storage card, the runway list and the report; two decimals from 1 TB, a thousands separator from 1,000 GB, one month length (`DAYS_PER_MONTH = 30.4375`) for every pace figure.
- W12 (#13176, PR #13182): the help button opens the Disk Space Over Time page from Analytics → Capacity and from a device's Storage card.
- W13 (#13177, PR #13212): an open `disk_runway` alert's message is rewritten in place each night its volume still fires or holds with a projected date; the title never changes, nothing outbound.
- W14 (#13178, PR #13210): mount points and device, organization and site names in `get_device_details` and `query_analytics` storage runway answers are registered in the AI tool raw-text registry.
- W15 (#13179, PR #13207): a Generate preview panel on the Hardware Lifecycle report's edit page shows the report, Storage section included, for the sites the signed-in user can see.
- W16 (#13180): this docs and release-notes wave.
