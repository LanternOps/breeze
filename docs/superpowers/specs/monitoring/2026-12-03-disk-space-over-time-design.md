# Disk space over time: per-volume history, growth and runway

Date: 2026-12-03
Status: **Approved by the owner 2026-12-03**, including calls 5 (unpartitioned) and 6 (legacy system-drive
estimate feeds the forecast for about three weeks), on which Codex disagreed. Codex (gpt-6.2-astra, xhigh) gave an independent opinion on
the storage design before this draft, and a builder check read the draft; both are recorded in section 15.
Plan: `docs/superpowers/plans/monitoring/2026-12-03-disk-space-over-time.md` (index of eight wave plans; its
contracts C1 to C7 record the refinements made while planning).
Related: #10489 (storage over time metric, the request this answers), #5350 (drive make/model/type in the
hardware view), #7531 (metric_rollups growth incident, the storage lesson applied here).

## 1. Problem

A technician can see how full a drive is now. They cannot see how it got there or where it is heading.

- The device page charts disk percent for the system drive only, for at most 30 days.
- Every other volume (D:, a data mount, a backup target) has no history at all. The agent reports all
  volumes every 15 minutes, and the API overwrites the previous values (`syncDeviceDisks`,
  `services/inventoryChildSync.ts`).
- Analytics has a "Capacity Forecast" chart, but it fits one line to disk percent averaged over every
  device in scope and projects 14 days. It names no device, no drive and no date
  (`routes/analytics.ts`, `GET /analytics/capacity`).
- Disk alerts are static thresholds (`diskPercent` ≥ N for M minutes). Nothing fires on "this will be full
  in three weeks".

So the first signal that a drive is filling is the 90% alert, which is too late to quote, order and
schedule an upgrade. The requester on #10489 put it this way: knowing how quickly a device consumes
storage tells you what size drive to buy.

## 2. What the owner decided

- Build the per-device view first, then the cross-client view.
- Start recording per-drive history before either, because both depend on it.

Everything else in this document is the author's call (section 13) and can be rejected item by item.

## 3. Goals, non-goals, anti-goals

**Goals**

1. Keep a daily history of every fixed local volume, for years, at a storage and write cost that stays
   small.
2. On a device, show each volume's history with its growth pace, a projected full date, and the space it
   will need in one and three years.
3. Across clients, list the volumes projected to fill soonest, alert on a projected date, and put the list
   in a report.
4. Give the system drive a usable trend on day one, from the system-drive data already stored.

**Non-goals**

- Longer or custom ranges for the CPU, memory and network charts; a downtime graph; data export. #10489
  also asks for these. They are separate work (section 12).
- Drive make, model, serial and type (#5350).
- Any agent change. The agent already sends what this needs.
- Folder-level growth ("what is filling it"). Filesystem analysis answers that today.
- Customer portal surfaces.
- Removing the unused `capacity_predictions` and `capacity_thresholds` tables.

**Anti-goals** (the feature has failed if it does these, even if it works)

- **A confident wrong date.** A projection shown as fact after a one-off 200 GB copy, or "stable" shown
  two weeks after a cleanup while the drive refills, is worse than no projection. When the data does not
  support a date, the product says so and says why.
- **Alert noise.** A predictive alert that fires for USB sticks, network shares, or a volume that grew
  once.
- **A new growth problem.** Per-volume history must not repeat #7531.

## 4. Approaches considered

The choice that is hard to reverse is where per-volume history lives.

**A. Put per-volume series into `metric_rollups`.** Reuses its partitions, retention and read helpers.
Rejected. That table is built for one value per device per heartbeat, rolled to 5-minute, hourly and daily
buckets. Volume data arrives every 15 minutes, so two of the three tiers would hold nothing useful. Its
unique key has no volume dimension, so the volume would be encoded into `metric_name` or the key of a
partitioned hot table would change. Each row carries avg/min/max/p95/sum and a jsonb column for one number,
and used, free and total would need three rows per volume per bucket. It is also the table #7531 was about.

**B. A dedicated daily table, one row per volume per day, plus a small volume catalog.** Chosen. The row
is small and holds used, free and total from one observation. Daily is the granularity capacity planning
needs. The cost is two new tenant tables and their registrations.

**C. Send per-volume usage in the heartbeat.** Rejected. It needs an agent release, multiplies the raw
metrics table by the volume count, and gains resolution nobody needs for a question measured in months.

**D. Store only changes (a row when usage moves by more than X).** Rejected. It is compact, but every
reader would have to rebuild a regular series, and a daily row is already cheap.

Within B, three ways to write the row:

- **Keep the first report of each UTC day, insert-only** (chosen): one insert per volume per day and no
  updates, in the transaction that already handles the report. It gives up the intraday peak.
- **Fold every report into the day's row** (last value and lowest free space): keeps the peak, but costs
  25 or more row updates per volume per day on the ingest path. The first draft chose this. The peak is not
  worth 25 times the writes; the static threshold alert already covers "it hit 95% at 2 a.m.".
- **A scheduled job that snapshots `device_disks`**: keeps the ingest path untouched, but can miss a
  briefly mounted volume, re-samples an offline device's stale row, and depends on a healthy worker.

## 5. How it works, end to end

1. The agent reports all volumes every 15 minutes, as today.
2. The API updates `device_disks` as today. In the same transaction, for each fixed local volume that has
   no row yet for the current UTC day, it inserts one (section 6.3). 95 of 96 reports write nothing.
3. The device page asks for a volume's history and gets the series plus a forecast computed from it
   (sections 7 and 8). For the system drive, days before recording began come from the existing
   system-drive metrics, marked as estimated (section 6.5).
4. A nightly job computes the same forecast for every volume and stores it on the volume. The cross-client
   list, the alert, the report and the AI tools all read that stored forecast (section 9).

## 6. Data model

### 6.1 `device_volumes` (the catalog)

> Amended to match what shipped (#13090).

One row per device and volume. It gives a volume an identity that outlives its `device_disks` row, and it
is where the stored forecast lives from wave 3.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid, primary key | |
| `org_id`, `device_id` | uuid, not null | Composite FK `device_volumes_device_org_fk` to `devices(id, org_id)`; `org_id` also references `organizations(id)` `ON DELETE CASCADE` |
| `volume_key` | varchar(255), not null | `normalizeScanPath(osType, mountPoint)`, the key filesystem analysis already uses. Unique with `device_id` (unique index `device_volumes_device_key_uq`) |
| `mount_point` | varchar(255), not null | As last reported, for display |
| `fs_type` | varchar(50), null | As last reported |
| `backing_device` | varchar(255), null | As last reported |
| `is_os_volume` | boolean, null | As last reported |
| `first_recorded_on`, `last_recorded_on` | date, not null | UTC days |
| `created_at`, `updated_at` | timestamptz, not null, default `now()` | Forecast writes do not move `updated_at` |

Other indexes: `device_volumes_org_idx (org_id)`, and the unique index `device_volumes_id_device_uq
(id, device_id)`, the target of the history table's volume key (6.2).

Wave 3 adds nine nullable forecast columns (migration `2027-02-06-100000-device-volume-forecast.sql`):
`forecast_state` varchar(32), `pace_bytes_per_day` double precision, `projected_full_on` date,
`earliest_full_on` date, `forecast_basis_days` integer, `forecast_uses_estimated` boolean,
`forecast_computed_for` date, and the size the forecast used, `forecast_total_bytes` and
`forecast_free_bytes` bigint. The partial index `device_volumes_org_projected_full_idx (org_id,
projected_full_on) WHERE forecast_state = 'growing'` serves "this org's volumes ordered by projected
date".

**Why not `device_disks.id`.** `syncDeviceDisks` deletes the row of any volume missing from a report, and
the Windows enumeration can return a partial list on a non-fatal error
(`agent/internal/collectors/inventory.go`, `CollectDisks`). A history or a forecast hanging off that id
would be destroyed by an unplugged drive or one bad enumeration.

**Why the mount point is the identity, for now.** The agent sends no durable volume id. Keyed on the
normalized mount point, "D: over time" continues through an absence, a resize and a disk replacement,
which is what a person reading the chart expects. A native id (Windows volume GUID, filesystem UUID) would
also survive a drive-letter change, but needs an agent change on three platforms. The catalog is what makes
that addable later: history rows point at `volume_id`, so a better identity rule changes the catalog and
never rewrites history.

### 6.2 `device_volume_usage_daily`

> Amended to match what shipped (#13090).

One row per volume per UTC day. Insert-only.

| Column | Type | Notes |
|---|---|---|
| `org_id`, `device_id` | uuid, not null | Composite FK `device_volume_usage_daily_device_org_fk` to `devices(id, org_id)`; `org_id` also references `organizations(id)` `ON DELETE CASCADE` |
| `volume_id` | uuid, not null | With `device_id`: FK `device_volume_usage_daily_volume_device_fk (volume_id, device_id) → device_volumes(id, device_id)`, `ON UPDATE NO ACTION ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE` |
| `sample_day` | date, not null | UTC day of receipt |
| `observed_at` | timestamptz, not null | When the API received the report |
| `total_bytes`, `used_bytes`, `free_bytes` | bigint, not null | From the same report |

Primary key `(volume_id, sample_day)` as `device_volume_usage_daily_pkey`. No surrogate id
(`metric_rollups` is the precedent). Indexes: `device_volume_usage_daily_sample_day_idx (sample_day)` for
retention; `device_volume_usage_daily_device_idx (device_id)` for the device key's cascades and the
per-device deletes; `device_volume_usage_daily_org_idx (org_id)` for org erasure, org merge and the
`organizations` cascade.

**Why the volume key includes `device_id`.** Foreign-key checks ignore RLS, so a key on `volume_id`
alone would accept another device's or another org's volume. Keyed on `(volume_id, device_id)`, a
history row can only name a volume of its own device, and with the device key on both tables the row and
its volume also agree on the org. `org_id` is left out of this key, so a device org move is restamped by
the device key alone.

**Bytes, not GB.** The agent sends GiB as float64 computed from exact byte counts, so
`round(gb × 2^30)` recovers the bytes. A table kept for years should hold the canonical unit, not the
4-byte float `device_disks` uses.

**Why used, free and total are all stored.** They do not add up on every platform. The agent's disk
library reports `free` as space available to an unprivileged user and `used` as blocks minus free blocks
(gopsutil `disk_unix.go`, read). On Linux the root reserve sits between them. On macOS, volumes in one
APFS container report the container's size and available space but their own used figure (inferred from
those formulas and `df` output; verify on the lab Mac). The space that actually runs out is `free`, so
the forecast is computed from it (section 8).

**Tenancy, both tables.** Direct `org_id`, policy `breeze_has_org_access(org_id)`, RLS enabled and forced
in the creating migration. The composite FK `(device_id, org_id) → devices(id, org_id)` is
`ON UPDATE CASCADE ON DELETE CASCADE`, `DEFERRABLE INITIALLY IMMEDIATE`, so a device org move restamps the
rows in the database (`device_oem_update_status` is a precedent). The history is the device's own state
and follows it. Registrations for each table:

- `CORE_ORG_CASCADE_DELETE_ORDER` (history before catalog, both before `devices`)
- `orgMergeRegistry.ts` (`repoint`)
- `CORE_TENANT_EXPORT_POLICY` (all columns `included`)
- `CORE_DEVICE_CASCADE_DELETE_TABLES`
- `CORE_DEVICE_ORG_DENORMALIZED_TABLES` and `DEVICE_ORG_FK_CASCADE_TABLES`
- `INSTALL_BOUNDARY_CLASSIFICATION` as `history` (`services/deviceInstallBoundary/classification.ts`)

**Size (estimate, not measured).** About 150 to 200 bytes per history row with its primary-key entry. At
10,000 agents with three volumes each: about 2 GB per year, 5 to 7 GB at the three-year steady state
(about 33 million rows). The two extra history indexes as shipped (`device_volume_usage_daily_device_idx`,
`device_volume_usage_daily_org_idx`) add about 2.0 to 2.8 GB more at 33 million rows (estimate, about 60
to 85 bytes a row; B-tree deduplication of repeated ids can make them smaller), so about 7 to 9.5 GB at
the steady state. Per 100 agents: about 23 to 31 MB per year (109,500 rows at 210 to 285 bytes). #7531
was 8 GB per month per 100 agents.

### 6.3 Write path

> Amended to match what shipped (#13090).

As shipped, recording is called from the agent disk route (`PUT /agents/:id/disks`) right after
`syncDeviceDisks`, in the same request context and still under the per-device lock that call took, in
its own savepoint with the catch outside it (`recordDeviceVolumeUsageIsolated`); the steps below are
otherwise as designed. Step 1 also drops
memory and kernel filesystems (`tmpfs`, `devtmpfs`, `proc`, `sysfs`), every `fuse*` type, a mount point
that does not fit the catalog columns, and a volume without usable sizes (total above zero, used and free
between zero and total). A blank filesystem type is kept. The step 3 bound is 64 catalog rows per device
(`MAX_CATALOG_VOLUMES_PER_DEVICE`); a full catalog first drops volumes not recorded for more than 30 days
and not in the current report (their history goes with them), and only then skips new keys.

In `syncDeviceDisks`, after the existing writes, in the same transaction and under the per-device lock it
already takes:

1. **Choose the recordable volumes** from the report:
   - keep those that pass `isScannableVolume` (`services/filesystemVolumes.ts`), which drops network,
     container and read-only media filesystems and UNC paths;
   - merge volumes that normalize to the same `volume_key`;
   - merge volumes that share a non-empty backing device into one, keeping the OS volume, else the
     shortest mount point. A btrfs or bind-mount host can report hundreds of mount points on one device
     (#6483 saw 228);
   - keep at most `MAX_VOLUMES_PER_DEVICE` (24), OS volume first.
2. **Read the device's catalog rows** (one indexed read).
3. **Insert catalog rows** for new keys. A device may hold a bounded number of catalog rows; past the
   bound, new keys are not recorded and a warning is logged. This stops a host that churns mount names
   from growing the tables without limit.
4. **For each volume whose `last_recorded_on` is before today**, insert the history row
   (`ON CONFLICT DO NOTHING`) and update the catalog row's `last_recorded_on` and reported attributes.

On every other report of the day, step 2 is the only added work. At 10,000 agents with three volumes that
is about 30,000 history inserts and 30,000 small catalog updates a day, against 2.9 million volume
observations received.

"Today" is the UTC date the API received the report. The agent sends no collection time.

A failure in steps 1 to 4 must not fail the inventory report. It is isolated so the `device_disks` write
still commits, and it logs at error level. `docs/agents/tenancy-rls.md` describes what isolation needs
here (a caught query failure otherwise still fails the transaction). The proof is a test through the real
agent route on real Postgres.

### 6.4 Retention

> Amended to match what shipped (#13090).

As shipped: `DEVICE_VOLUME_USAGE_RETENTION_DAYS`, default 1095, floor 365, ceiling 3650. A value below 365
is raised to 365 and one above 3650 lowered to 3650, each with a warning; an empty, zero, negative or
non-numeric value uses 1095. The job runs daily at 01:53 UTC (`'device-volume-usage-retention': '53 1 * *
*'` in `jobs/scheduleRegistry.ts`) and always enforces (no report-only flag). It calls
`pruneInCtidBatches` directly, not the report-then-enforce runner in `retentionTarget.ts`.

History is kept 1,095 days by default, the same as daily rollups, configurable by an environment variable
with a floor of 365. A job following the existing retention framework (`jobs/retentionTarget.ts`,
`jobs/retentionBatch.ts`) deletes older rows in batches, then deletes catalog rows that have no history
left and were last recorded before the cutoff.

The table is not partitioned. #7531 happened because rows deleted from an old month's partition freed
space that new writes, going to the current month, never reused. Here there is one table, so the space
freed by deleting the oldest day is reused by the next day's inserts, and the churn is about 30,000
inserts and 30,000 deletes a day at the scale target. The primary key index behaves the same way: within
it, one volume's newest entries sit beside the next volume's oldest. Monthly partitions would add DDL
machinery (`breeze_app` cannot run DDL, so creation needs definer functions, pre-creation and monitoring)
to save a delete that small. Codex recommended partitioning (section 15). Revisit if the row ever becomes
sub-daily.

### 6.5 The system drive before recording began

> Amended to match what shipped (#13090).

As shipped, a legacy day whose estimated free space exceeds the volume's current total is dropped from
the forecast input, not clamped (a clamped value would read as an observation). On macOS with no
`/System/Volumes/Data` volume the system drive falls back to `/`.

`metric_rollups` holds daily `disk_used_gb` and `disk_percent` for the system drive for up to three
years. They are not copied into the history table. They are read when needed:

- **Which volume.** The catalog row with `is_os_volume = true`. Where the flag is unknown (macOS always,
  today): `/System/Volumes/Data` on macOS, else the volume whose key is `osRootScanPath(osType)`
  (`C:\` on Windows, `/` elsewhere). A device with no such volume has no legacy series.
- **What a legacy day provides.** Estimated free space: `used × (100 − percent) / percent`, skipped when
  percent is under 1. The heartbeat computes percent as `used / (used + available)` on the same path, so
  this recovers the available space on every platform. The raw `used` figure is not used on its own: on
  macOS the heartbeat measures `/`, whose own used figure is the sealed system volume and barely moves.
- **Where it is used.** The history endpoint returns legacy days before `first_recorded_on`, marked
  estimated, for the chart. The forecast uses them only while the recorded days cannot produce a forecast
  on their own (about the first three weeks of recording). From then on the forecast is recorded days
  only. A forecast that used any legacy day is flagged `usesEstimatedHistory`, is shown as estimated
  wherever it appears, and never fires an alert (section 9).

A backfill into the history table was the first draft's choice. It was dropped: it would put derived
numbers in a table of measurements, need a one-time job over millions of rows, and need nullable columns
and a source flag for data whose role in the forecast ends after about three weeks.

## 7. API

### 7.1 `GET /devices/:id/disks/history`

Beside the existing `GET /devices/:id/disks` (`routes/devices/hardware.ts`), with the same scope,
permission (`devices.read`) and site-access check.

- Query: `range` of `30d`, `90d`, `1y` or `all` (default `90d`), or `startDate` and `endDate`.
- Response: one entry per catalog volume. Each has the volume's attributes, its current values from
  `device_disks` when a row exists, `series` (one point per day: date, used, free, total, and an
  `estimated` flag on legacy points, which carry free only), `firstRecordedOn`, `lastRecordedOn`, and
  `forecast` (section 8.3).
- The forecast is computed on read by the same function the nightly job uses, over completed UTC days
  only. The device page and the cross-client list therefore agree.

### 7.2 Cross-client list (wave 3)

`GET /analytics/storage-runway`. It applies the analytics org scope and the caller's site and device
restrictions before it ranks or counts anything, as `GET /analytics/capacity` does with its allowed device
ids. Query: `withinDays` (30, 90, 180, or all growing volumes), `orgId`, paging. Reads `device_volumes`
joined to devices, sorted by `projected_full_on`, soonest first.

The Analytics capacity tab stops calling `GET /analytics/capacity` for disk. The endpoint is left in
place.

### 7.3 AI tools (wave 3)

No new tool (the chat tool-index budget is tight). `get_device_details` adds each volume's forecast.
`query_analytics` with `capacity_predictions` answers from the stored forecasts instead of its own
fleet-averaged fit.

## 8. Forecast rules

One pure function, unit-tested, used by the read route and the nightly job.

### 8.1 Method

- **Input.** A volume's daily space in use, `total − free`, over completed UTC days in the last 90 days,
  plus its current total and free. Legacy days (6.5) are added only when the recorded days alone give
  fewer than 14 weekly differences; for a legacy day, space in use is the current total minus the
  estimated free.
- **Pace** is the median week-over-week change: for each day with a value seven days earlier (allowing a
  day or two either side when a device was off), `(inUse[d] − inUse[d−7]) / 7`. Take the median.
- **Projected full date** is today plus current free space divided by the pace, when the pace is positive.
- **Range.** The 25th and 75th percentile of the same weekly changes give a slower and a faster pace, and
  so a latest and an earliest date.

Why this estimator. A one-off event (a cleanup, a large copy) is a step. A step touches only the seven
weekly differences that straddle it, out of about 83 in a 90-day window, so the median ignores it. A
least-squares line, or a median over all pairs of days, is pulled by a step for weeks, and after a cleanup
it is pulled in the optimistic direction. The seven-day lag also absorbs a weekly rhythm (a volume that
grows only on backup night), which a day-over-day median would read as "no change". It is easy to explain
to a customer: "it typically takes another 1.1 GB a week".

Space in use is continuous across a resize, and the date comes from current free space, so a resize needs
no special handling. APFS volumes that share a container are judged on the container's free space.

### 8.2 States

| State | When | What the user sees |
|---|---|---|
| `insufficient_history` | Fewer than 14 usable weekly differences (about three weeks of data) | "Trend available in about N days" |
| `stale` | No observation in the last 7 days | Last known values and the date. No projection |
| `growing` | Pace positive, projected full within 3 years, and the range does not cross zero | Pace, projected date, and the range when it is wide |
| `variable` | The 25th to 75th percentile range crosses zero | "No steady trend", with the earliest date if the fast pace gives one within 3 years |
| `stable` | Pace zero or negative, or projected full more than 3 years out | "Stable" and the pace |

Dates are shown to the month when more than 90 days out, and to the day inside 90 days.

### 8.3 Output

`state`, `paceBytesPerDay` (positive means filling), `projectedFullOn`, `earliestFullOn`, `basisDays`,
`usesEstimatedHistory`, and `needBytes` at one and three years (`total − free + pace × days`, the "what
size drive do I buy" answer).

### 8.4 Which volumes get a stored forecast

Network and container mounts are never recorded (6.3). Of the recorded volumes, the nightly job, and so
the list, the alert and the report, skip:

- volumes recorded on fewer than 14 of the last 30 days, which removes USB sticks and occasionally
  attached drives without needing a drive type;
- on macOS, all but one volume per APFS container. Volumes whose backing device names share a container
  (`disk3s1`, `disk3s5` → `disk3`) share one free-space number. Keep the OS volume by the 6.5 rule.

The device page shows every recorded volume and its history. The APFS rule also applies to the device
page's forecast line, so a Mac does not show the same date five times.

### 8.5 Shape corpus

The function's behavior is pinned by synthetic series, each with an asserted state and, where there is
one, a date within a tolerance: steady growth; flat; flat with daily noise; weekly sawtooth with a rising
envelope; steady growth with a cleanup step 10 days ago; steady growth with a one-day 30% copy; a resize
mid-window; a laptop with weekend gaps; 10 days of data; growth that stopped a month ago; shrinking; no
data for 10 days; 60 legacy days followed by 5 recorded days (forecast flagged estimated); 60 legacy days
followed by 30 recorded days (legacy ignored).

## 9. Nightly job, alert and report (waves 3 to 5)

> Amended to match what shipped (#13090).

**As shipped, forecast job.** Daily at 00:33 UTC (`'volume-forecast': '33 0 * * *'` in
`jobs/scheduleRegistry.ts`). A scan job enqueues one job per org that has catalog rows (two attempts,
exponential backoff); the worker runs one org at a time, 50 devices per chunk. A volume is computed only
when it carries its forecast (8.4), was recorded on at least 14 of the last 30 completed UTC days, and
its device is not parked or Quick Support; a volume that stops qualifying has its stored forecast
cleared. When a volume's legacy read, a value check or its write fails, its stored forecast is left as it
was (so a stored forecast can be older than last night; `forecast_computed_for` says which day it is
from). A catalog row that fails its value check leaves its whole device as it was. A failed chunk write
is retried one volume per transaction. A failed chunk read, or a connection-class database failure at
any step, fails the whole org: the job is retried and the `onVolumeForecastsComputed` hook does not run.

**As shipped, alert.** The title is `{{mountPoint}} on {{deviceName}} is projected to fill within
{{withinDays}} days` and the message `{{ruleName}}: as of {{computedFor}}, {{mountPoint}} on
{{deviceName}} is projected to fill around {{projectedFullOn}} (alert window {{withinDays}} days)`
(`services/monitors/kinds/diskRunway.ts`). The title is written once, so it carries no countdown. The message is dated with the forecast day, and the nightly pass rewrites it in place each night the volume still fires, or holds with a projected date (#13177).
Default severity medium. Evaluated once a day per org by the alert worker after that org's forecasts
(the forecast hook enqueues it), for online and offline devices, only when the org is active, not Quick
Support or a holding org, and has an enabled `disk_runway` monitor of its own or its partner's or an
open `disk_runway` alert. Days are counted from the day the nightly pass runs for (the forecast's own day
when that is later). Per volume: growing, recorded days only, within N → breaching; growing within N + 7
but built on estimated history, or between N + 1 and N + 7, or growing with no date → unknown (holds);
growing beyond N + 7, or any other state → recovered, which closes the alert only when the monitor's
auto-resolve is on (the editor pre-selects On for a new monitor of this kind; the API and the AI tool keep
`null` = inherit, and the built-in default is off). A stored forecast 1 to 7 days old is evaluated as
stored; an open alert whose volume row is gone, whose forecast is cleared, or whose forecast is more than
7 days old is resolved `source_retired` whatever auto-resolve says. The policy Monitors tab edits only a
`value` override, so it cannot change `withinDays` (an API attachment override of `withinDays` is
accepted). Detaching the monitor from a device leaves its open alert as it is.

**Forecast job.** Once a day after UTC midnight, in system scope, per org in chunks: read the last 90
days of history for the org's eligible volumes (and legacy days for system drives whose recorded history
is still too short, section 6.5), run the function, and update the forecast columns on `device_volumes`,
including whether the forecast used estimated history. At the scale
target that is about 2.7 million small rows read per night, spread across orgs.

**Alert.** A new monitor kind, `disk_runway`, with the condition "projected to fill within N days"
(default 30). It is configured through the monitoring configuration policy like the other kinds, so it is
partner-wide by default and needs no new config table. The forecast job evaluates it. It does not run on
the heartbeat path. One alert per volume, titled like "D: on SRV-FILE01 is projected to fill within 30 days" (as shipped; the
first draft's "in 21 days" countdown was dropped because the title is written once).
It fires only in state `growing` on a forecast built from recorded days alone, and resolves when the
projection moves past N plus a margin or the state changes. It is opt-in: not added to the built-in monitors, so an upgrade raises no new alerts.

**Report.** A storage section added to the existing Hardware Lifecycle report
(`services/hardwareLifecycleReport.ts`), which is already the replacement-planning document: the volumes
projected to fill within 90 and 180 days, and the fastest growers, with pace and the one-year and
three-year need. No new report type, so no enum migration.

## 10. Web

### 10.1 Device page: a Storage card on the Performance tab

> Amended to match what shipped (#13090).

As shipped: a volume missing from the device's latest disk report shows its last recorded figures with
"as of <date>" and a muted (grey) usage bar. Chart spans over 120 days put ticks on month starts labelled
with a four-digit year ("Sep 2026"). The deep link is `/devices/<id>#performance/storage`; the Hardware
tab's Disk Drives card and the Disk Cleanup volume picker each carry a "Storage history" link to it (one
link beside the Volumes label, not one per chip). Pace is shown per month as pace × 30.4375 on every surface (As shipped, #13175: the card first used 30, the report 30.4375; one constant, `DAYS_PER_MONTH`, now serves the card, the runway list and the report).

Below the existing charts. One block per volume, system drive first. The existing disk-percent line in
the performance chart stays.

```
Storage                                             [30d] [90d] [1y] [All]
┌────────────────────────────────────────────────────────────────────────┐
│ C:   NTFS · 238 GB              ████████████░░░   187 GB used · 51 free │
│ Filling at 4.2 GB/month · full around Dec 2027 (Sep 2027 – Apr 2028)    │
│ At this pace: 237 GB needed in 1 year, 338 GB in 3 years                │
│                                                                          │
│ 238 ┤          ─ ─ ─ ─ ─ ─ ─ ─ ─ capacity ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─ ─     │
│ 190 ┤                          ___/‾‾‾‾‾‾ · · · · · projection           │
│ 150 ┤ ░░░░░___/‾‾‾‾‾‾\___/‾‾‾‾‾                                          │
│     └─ Sep ───── Oct ───── Nov ───── Dec ┊ Jan ───── Feb                 │
│       ░ estimated from system-drive metrics before 3 Dec 2026            │
├────────────────────────────────────────────────────────────────────────┤
│ D:   NTFS · 1.8 TB              ███░░░░░░░░░░░░   410 GB used · 1.4 TB  │
│ Recording since 3 Dec 2026 · trend available in about 3 weeks            │
└────────────────────────────────────────────────────────────────────────┘
```

- The line is space in use in GB. The capacity line is drawn from the first recorded day, so a resize is
  visible.
- The projection is a dashed continuation, drawn only in state `growing`, and stops at the capacity line
  or one year out.
- Legacy points are drawn differently and labelled as estimated. They assume today's capacity.
- The range is component state. The selected volume, if the card becomes selectable, is in
  `window.location.hash`.
- All new strings go in all eight locales.

The Hardware tab's disk list and the Disk Cleanup volume chips each get a link to this card.

### 10.2 Analytics: Storage runway (wave 3)

> Amended to match what shipped (#13090).

As shipped: the second column is "Organization" (with the site below it), not "Client"; windows are 30, 90
(default) and 180 days and "All growing"; 25 rows per page. Each row carries `computedFor` and shows
"as of <date>" under Used when it is more than one day before today (UTC). The site restriction is
applied in SQL before ranking and counting (accepted, see the W03b plan). Decommissioned, Quick Support
and holding-org devices are left out. The list is empty until the nightly job has run and a volume has
14 recorded days in the last 30.

Replaces the fleet-averaged Capacity Forecast chart on the Analytics capacity tab.

```
Storage runway                           Fills within  [30d] [90d] [180d] [All growing]
Device        Client       Volume   Used          Pace         Projected full
SRV-FILE01    Acme Legal   D:       1.6 / 1.8 TB  +140 GB/mo   14 Jan 2027 (in 42 days)
ACCT-PC-07    Acme Legal   C:       221 / 238 GB  +6 GB/mo     Feb 2027
NAS-BACKUP    Birch Dental /volume1 7.1 / 8.0 TB  +210 GB/mo   Apr 2027
```

Rows link to the device's Storage card. A forecast that used estimated history carries an "estimated"
marker. The org switcher and site scope apply. Empty state: "No volumes
are projected to fill in this window", with the count of volumes still gathering history.

### 10.3 Alert configuration (wave 4)

The `disk_runway` kind appears in the monitoring policy editor with one field, the number of days.

## 11. Waves

| Wave | Contents | Surface |
|---|---|---|
| 1 | Catalog and history tables, ingest write, retention, registrations | API |
| 2 | Forecast function and corpus, legacy system-drive read, history endpoint, Storage card | API, web |
| 3 | Forecast columns, nightly job, storage-runway endpoint and list, AI tools | API, web |
| 4 | `disk_runway` monitor kind and its policy editor field | API, web |
| 5 | Report section, product docs, release notes | API, web, docs |

Wave 1 ships alone and first. Every day it is live before wave 2 is a day of history for the non-system
volumes.

## 12. Behavior changes and known limits

**Changes**

- Two new tables. History grows by one row per fixed local volume per day from the release that carries
  wave 1.
- The Analytics capacity tab changes from a fleet-average chart to a list (wave 3).
- No new alerts fire unless a `disk_runway` monitor is configured.

**Limits**

- Non-system volumes have no history before wave 1 ships. Nothing can recover it.
- Legacy system-drive points are estimates derived from a percent and a used figure, and they assume
  today's capacity. Linux systems that reported 100% on a composefs root before #11888 was fixed carry
  that in their legacy points.
- A changed drive letter or mount point starts a new series. The old one stays visible until retention.
- The agent reports no drive type. Removable drives are kept out of the list and the alert by how often
  they are seen, not by what they are. A network drive mapped to a Windows drive letter in the agent's own
  session reports a local-looking filesystem and cannot be told apart, so it would be recorded and
  forecast once per device that maps it. The agent runs as a service and does not normally see a user's
  mapped drives (inferred, not tested). When #5350 adds a drive type, use it for both.
- A host whose report exceeds the API's 100-volume cap is rejected today, before any of this runs, so it
  has no disk inventory and gets no history. That is an existing agent-side gap (the inventory collector
  does not merge bind mounts; the cleanup collector does).
- A volume that fills in a single burst gives no warning. The static threshold alert still covers that.
- macOS container grouping relies on the backing device name pattern. ZFS datasets in one pool are not
  grouped and may list separately.
- The daily value is the first report of the UTC day, so a volume that spikes and recovers within a day
  shows only where it stood at that report.

**Left on #10489.** Flexible ranges for the CPU, memory and network charts, a downtime graph, and export
are not delivered here.

## 13. Calls made by the author (reject any individually)

1. A dedicated daily table and a volume catalog, not `metric_rollups` (section 4).
2. A volume is identified by its normalized mount point, with the catalog leaving room for a native id
   later (6.1).
3. One row per volume per day, the first report of the day, written at ingest (6.3).
4. Only fixed local volumes are recorded, one per backing device, at most 24 per device (6.3).
5. Kept three years by default, unpartitioned. **Codex disagreed and recommended monthly partitions**
   (6.4).
6. The system drive's earlier history is read from existing metrics as an estimate. It is not copied. It
   feeds the forecast only for about the first three weeks, flagged as estimated, and never an alert.
   **Codex would show it but leave it out of the forecast entirely** (6.5).
7. The forecast is the median week-over-week change in space in use, with a range, against current free
   space (8.1).
8. No date is shown without about three weeks of data, when the volume is stale, or when the trend is not
   steady (8.2).
9. The card shows the space needed in one and three years (8.3).
10. Rarely seen volumes and duplicate APFS volumes get no stored forecast (8.4).
11. The stored forecast lives on the catalog row, and `capacity_predictions` is left alone (6.1).
12. The Storage card sits on the Performance tab (10.1).
13. The runway list replaces the Analytics capacity chart instead of sitting beside it (10.2).
14. The predictive alert is opt-in through the monitoring policy, default 30 days (9).
15. The report content is a section of the Hardware Lifecycle report, not a new report type (9).
16. The other asks on #10489 are out of scope (section 12).

## 14. Left to the builder

- Exact numeric thresholds in section 8, provided the shape corpus passes.
- The per-device catalog bound, and indexes beyond the keys named here, chosen from the read patterns in
  sections 7 and 9.
- Migration names (must sort after the newest committed migration) and the retention variable's name.
- Whether the forecast columns are created with the catalog in wave 1 or added in wave 3.
- How `disk_runway` plugs into alert creation and resolution. Follow the pattern in
  `docs/superpowers/specs/monitoring/2026-11-07-builtin-alert-source-resolvers-design.md` for alerts
  whose evidence is not a heartbeat metric.
- Chart details: colors, tick formatting, how the estimated segment is drawn.
- Whether waves 4 and 5 merge into one.

## 15. Review record

**Codex (gpt-6.2-astra, xhigh), independent opinion on the storage design, before this draft.** It was
given the problem, the constraints and the open questions, not the author's position.

Agreed with the first draft: a dedicated daily table and not `metric_rollups`; `device_disks.id` is
unusable as an identity; write at ingest, not from a snapshot job; the forecast is from available space;
`capacity_predictions` is not reused; history follows the device on an org move.

Adopted from it:

- A durable volume catalog, with history keyed on `volume_id` and the forecast stored on the catalog row.
  The first draft keyed history on the mount point inline and had a separate forecast table.
- First observation of the day, insert-only. The first draft folded every report into the day's row.
- Bytes as `bigint`. The first draft matched `device_disks` (GB as `real`).
- No backfill job. The first draft copied system-drive rollups into the history table.
- Database restamp by composite FK, and the `INSTALL_BOUNDARY_CLASSIFICATION` registration, which the
  first draft missed.
- A `stale` state.
- Merging volumes that share a backing device, from its bind-mount finding (verified:
  `agent/internal/syscleanup/volumes.go`, #6483; `updateDisksSchema` caps a report at 100).
- Applying site and device restrictions before ranking in the cross-client list.

Declined:

- Native volume identity now (volume GUID, filesystem UUID). It needs an agent release on three platforms
  and a provisional-match path for older agents. The catalog leaves room for it.
- Monthly partitions with no default partition (section 6.4 gives the reasoning).
- Leaving legacy system-drive data out of the forecast. Codex's objection was that rollup means establish
  neither identity nor capacity. This draft uses them only as estimated free space, only for the system
  drive, only until recorded days can stand alone (about three weeks), marks every such point and forecast
  as estimated, and keeps them out of alerts.

**Builder check** (fresh Opus subagent, read the draft and the code it cites). It confirmed the
document's claims about existing code except one, and raised three questions.

- Wrong claim, fixed: the system-drive fallback was described as the device list's rule, which has no
  Windows branch (`diskUsage.tsx:57-59`). Section 6.5 now names its own rule.
- "Can a forecast built on estimated history drive the alert and the list?" Settled by the author: legacy
  days are used only until recorded days stand alone, such a forecast is flagged, the list marks it, and
  the alert ignores it (6.5, 9). The earlier draft used legacy days for 90 days.
- "New report type or a section of an existing report?" Settled by the author: a section of Hardware
  Lifecycle (9).
- "Has the owner approved calls 5 and 6?" Yes. The owner approved the document with both recommendations
  as written (2026-12-03).
