---
title: Where device metrics live, and in what shape
tracking_issue: LanternOps/breeze#14168
status: approved (all eight decisions in section 9, as recommended, 2026-12-15)
date: 2026-12-15
base: main @ e738a5ff63
related: [13031, 14166, 14168, 7531, 4341, 2827, 10977]
---

# Where device metrics live, and in what shape

## Decisions (approved 2026-12-15)

The owner approved all eight decisions in section 9 as recommended. The wave plan is `docs/superpowers/plans/platform-ci/2026-12-15-metrics-storage-plan.md`; the partitioning spec beside this file is revised to match section 6.2.

| # | Decision | Outcome |
|---|---|---|
| 9.1 | Five-minute detail | Kept **30 days** in the new layout. `METRIC_ROLLUP_5M_RETENTION_DAYS` stays, so an operator can keep longer. The shorter default goes in the release notes |
| 9.2 | Series | All **16 read series** at five minutes; hourly and daily for the **10 device series** only; **SNMP rollups stopped** until a screen reads them |
| 9.3 | One-minute raw | Stays **30 days**. Seven days is a later follow-up, not part of this work |
| 9.4 | Precision | **Option B:** averages stay eight-byte (`double precision`); minimum, maximum and p95 are four-byte `real`; counts stay integers |
| 9.5 | Order | Paced deletes (#14166, PR #14173, merged) → rollup layout (steps 2a–2c) → raw partitioning (step 3) |
| 9.6 | Separate store | **No** until the 1 TB trigger in 6.1; ClickHouse evaluated first if it is reached |
| 9.7 | Interface detail | Full per-minute interface detail **kept** until a slimmer version is measured |
| 9.8 | Trigger | **1 TB of metric tables** now; a recovery objective later |

The rest of this document is the review as it was approved; the "decision needed" wording in the summary and section 9 is kept as the record of what was asked.

**Plan Gate B (2026-12-16).** The wave plan's approval refined three points of this review without changing a decision above: the raw writer switch stays automatic but gains a self-hosted hold setting and a disk-space preflight (this contradicts the "no operator switch" wording in 6.3, which is kept as the record); tenant exports lose the fields named in 9.2 and 9.4 only after a published field mapping and one release of advance notice; and the narrow rollup history is retired seven days after the narrow writes stop, by default, so an operator can export it first. Details: the plan's "Gate B decisions" table.

## Summary

**Keep metrics in plain Postgres and change the shape of the data. Do not add a second database now.**

The problem is the layout, not the engine. Every five minutes we write one row per device *per metric*, 17 rows, each repeating the names, the tenant, the device and a JSON label around a few numbers. Almost all of the space is the repetition.

| At 10,000 agents | Today's layout | Recommended layout |
|---|---|---|
| Five-minute, hourly and daily summaries | about 4.5 TB, more with update bloat | about 0.14 TB or less |
| Raw samples | about 0.6 TB | about 0.6 TB; about 0.3 TB if interface detail can be slimmed (decision 9.7, not yet measured) |
| Summary rows written per second | about 2,400 | about 140 to 240 |

**What to do, in order**

1. Finish the paced deletes (#14166). They are the near-term relief for large installs.
2. Store summaries as **one row per device per time bucket**, in new tables, and keep five-minute detail for **30 days** instead of 90. This is the largest saving and was nobody's project until now.
3. Then partition the raw tables by day, writing into new tables instead of converting the old ones. Slimming the bulky network-interface detail in the every-minute row is a separate decision, because an alert reads it minute by minute.

**When to reconsider a separate metrics store:** when metrics in one database pass **1 TB after steps 2 and 3**, which is about **13,000 agents on one database, or about 23,000 if interface detail is slimmed**, or when the product needs samples more often than once a minute.

**What you need to decide:** how long five-minute detail is kept (we recommend 30 days), which metrics and statistics need it, how long one-minute detail is kept, how much interface detail alerts need, what restore time is acceptable, and whether these steps replace the current order of #14168. See section 9.

Why not TimescaleDB, the obvious candidate: its compression is refused on any table that has database-enforced tenant isolation, which all of ours must have. Without compression it offers little we do not already have. Postgres 18 does not change any of this (section 7).

## 1. How to read this

**MEASURED** = lab run of 2026-12-15 (section 4). **VERIFIED** = read in code at the base commit, in upstream source, licence text or vendor documentation (section 12). **INFERRED** = arithmetic or reasoning. **UNVERIFIED** = not confirmed. Paths are under `apps/api/src/` unless noted. Sizes are GB/TB in units of 1,000 and include indexes.

"Five-minute", "hourly" and "daily" are the three grains of `metric_rollups`. "Raw" means `device_metrics` (one row a minute) and `device_process_samples` (one row every three minutes).

## 2. What we store today

| | Rows/day at 10,000 agents | Kept | Steady state | Basis |
|---|---|---|---|---|
| Rollups, 5 min: 17 series × 288 × 10,000 | 48.96M | 90 d (30 d minimum) | 4.41 billion rows, 2.9 TB | MEASURED bytes per row × INFERRED rows |
| Rollups, 1 h | 4.08M | 548 d | 2.24 billion rows, about 1.5 TB | INFERRED from the five-minute row size |
| Rollups, 1 day | 0.17M | 1,095 d | 0.19 billion rows, about 0.12 TB | INFERRED, same |
| `device_metrics` | 14.4M | 30 d | 0.5–0.6 TB with interface detail (field row size, #2827); 0.145 TB without it (MEASURED row) | INFERRED |
| `device_process_samples` | 4.8M | 7 d | about 62 GB | MEASURED bytes per row × INFERRED rows |

Retention drops a five-minute month only when the whole month has expired, so a 90-day setting really holds 90 to about 120 days (**VERIFIED**, `services/metricRollupRetention.ts:108-123`). The sizes above do not include that overhang, or update bloat: in the lab the five-minute table grew at 2.3 times the clean rate with no vacuum and 0.83 times after one; the long-run figure is not measured.

**The write load is worse than the row count suggests.** The job runs every five minutes over a 15-minute window (`jobs/metricRollups.ts:14`, `:228`), so each five-minute row is written three times. Each run also rewrites every hourly row its window touches (`services/metricRollups.ts:834`), about 14 times per hour, and one run an hour rewrites the day (**VERIFIED**). At 10,000 agents that is 147M + 57M + 5M ≈ **209M row writes a day, about 2,400 a second**, against 222 raw inserts a second (**INFERRED** from that cadence). The summaries cost about eleven times the raw ingest in row writes, and every write is an unconditional update that also sets `updated_at`, across three indexes.

### 2.1 What is actually read

A sweep of every reader at the base commit (**VERIFIED**, source read; nothing under `ee/` reads these tables):

| Reader | Grain | Furthest back | Series and statistics |
|---|---|---|---|
| Anomaly detectors, episodes (`services/metricAnomalies.ts`, `metricAnomalyEpisodes.ts`) | 5 min | **28 days** (seasonal, `:95`), 7 days (growth), 24 h (baseline) | 16 series; average and count, plus maximum for process series. Episode resolution counts buckets back to the episode's last sighting, with no age limit (`metricAnomalyEpisodes.ts:97-117`) |
| Portal performance, 24 h view (`services/portal/performanceReadModel.ts:11`) | 5 min | 24 h | 9 device series; average, maximum |
| AI fleet metrics tool (`services/aiToolsPerformance.ts:438`) | 5 min up to 24 h, then hourly | 7 days | CPU, RAM, disk percent; average, maximum, **p95** |
| Alert root-cause evidence (`services/alertCorrelationRca.ts:816`) | 5 min | incident window | CPU, RAM, disk percent |
| Device charts (`routes/devices/metrics.ts`) | hourly, daily | 30 d by range button; any custom range | 10 device series; average. Charts of 24 h or less read **raw**, never the five-minute rollup |
| Analytics, capacity, trends, volume forecast (`routes/analytics.ts`, `routes/metrics.ts`, `services/aiToolsAnalytics.ts`, `services/volumeForecastInputs.ts`) | hourly, daily | up to the full window | device series; average, minimum, maximum, count |
| Raw `device_metrics` | — | 30 days: portal network volume and interface history, reports; 7 days: AI export; otherwise "latest" or 24 h | all columns. The `network_errors` alert compares per-interface counters between consecutive one-minute rows (`services/alertConditions/handlers/networkErrors.ts`) |

What follows from it:

- **No feature needs a five-minute rollup older than 28 days.** The exceptions are a root-cause query on an old incident, an anomaly episode left open for more than a month (its resolution read needs an age limit), a manual backfill and the tenant export. The 90-day default buys no feature.
- **Hourly and daily rows for the seven process series have no reader.** Nor does `top_process_count` at any grain.
- **SNMP rollups are written and have no reader** other than the export.
- `sum_value`, `gap_seconds` and `metadata` have no product reader; the hourly and daily passes read the first two, and the export includes them. `p95_value` has one, for three metrics, and it exists only at five-minute grain: hourly and daily rows are written with no p95 (`services/metricRollups.ts:737`).

## 3. Options

Engine facts are **VERIFIED** from source or vendor documentation unless marked. The licence notes are a reading of the texts, not legal advice.

### Option 1. Plain Postgres, compact layout (recommended)

Five layouts were built and measured (section 4). Letters are the lab's.

| Layout | Verdict |
|---|---|
| **a. Today:** one row per series per bucket | Cheap to add a metric. Pays 661 bytes, half of it index, for five useful numbers |
| **b. Today, trimmed:** four-byte values, one index dropped | 80% of a. No reader changes. Whether every reader stays fast on Postgres 16 without the index is **UNVERIFIED** (section 7). Too little gain |
| **c. Wide:** one row per device per bucket, one column per series and statistic | **Chosen.** 5.5% of a; 27 times less WAL per bucket; reads as fast or faster; ordinary SQL |
| **d. Hour arrays:** one row per device per hour, each series an array of 12 | **Larger than c** (0.191 against 0.178 MB a device a day): the arrays move out of line and do not compress. Rejected |
| **e. Day arrays:** one row per device per day, arrays of 288 | 61% of c. But "latest bucket for 500 devices" is 20 times slower than c, and updating the open day writes up to 237 MB of WAL per 1,000 devices per bucket. Usable only for closed days, behind a separate "today" table. Not now |

Recommended combination:

- **New tables, one per grain,** for the fixed device and process series. Key `(device_id, bucket_start)`, plus `org_id`. Per series: average, minimum, maximum and a sample count at every grain (the hourly minimum is derived from five-minute minima, and nullable series need their own count to be weighted correctly); p95 for CPU, RAM and disk percent at five-minute grain only, as today. Four-byte `real` values where decision 9.4 allows. A missing series is NULL. No names, no JSON, no `sum` (average × count gives it). Separate device and process tables at five-minute grain are an equal candidate to benchmark: the two sources are written by separate statements at different cadences.
- **Retention:** five-minute 30 days, partitioned **by day** so that 30 means 30, not 30 to 60. Hourly 548 and daily 1,095 unchanged, by month.
- **Drop what nobody reads:** process series at hourly and daily grain, `top_process_count`. SNMP series have open-ended names and cannot be columns: they stay in `metric_rollups`, which becomes small, until decision 9.2 settles them.
- **Raw tables partitioned by day.** `interface_stats` is most of the raw row (335 bytes without it in the lab, about 1.3 KB with it in the field). Storing the full detail every five minutes and only the error counters every minute would cut raw storage roughly in half, but the saving and the effect on the `network_errors` alert are **UNVERIFIED** (decision 9.7). `custom_metrics`, sent on every heartbeat, was empty in the lab too.

Other properties. *Isolation:* unchanged, forced row security on ordinary tables. *Licence:* PostgreSQL. *Self-hoster:* nothing new to run, back up, upgrade or secure. *Hosted:* works on any managed Postgres. *Tenant delete, merge, export:* the same registrations as any `org_id` table. *Migration:* section 5. *Exit cost:* none. *Weak point:* adding a metric needs a migration and an export classification, where today it needs neither.

### Option 2. TimescaleDB

**2a, in the main database. 2b, as a separate metrics-only database.**

- **The blocker is the same in both.** The current release source (2.32.3, 2026-12-10) refuses compression on a table with row security ("columnstore cannot be used on table with row security", `tsl/src/compression/create.c:1805`) and refuses a continuous aggregate over one (`tsl/src/continuous_aggs/common.c:1320`). A feature request for the second has been open since 2023 (timescaledb#5787).
- **2a:** our tables must keep row security, so there is no compression and no continuous aggregate. What is left is chunking, which native partitioning gives us.
- **2b:** moving the table to another database does not lift the check. The choice there is compression **or** row security. What would replace row security: a role that cannot read the table, only a filtered view or function that takes the tenant from a setting. That is still enforced by the database, but it is a new mechanism outside every contract test we have, and whether the filter is pushed down into compressed data is **UNVERIFIED**. Tenant delete, merge and export become two-database operations with no shared transaction.
- *Licence.* Hypertables and `drop_chunks` are Apache 2. Compression, retention policies, continuous aggregates and jobs are under the Timescale License. Its section 2.1(b) allows use inside a "value added product" if we notify customers, pass on the licence, and the customer "is prohibited, either contractually or technically, from defining, redefining, or modifying the database schema". A self-hoster administers their own database, so this would need a contract term. **Needs legal review.**
- *Self-hoster.* A different image, a preload library, a restart, and restores that need matching extension versions. 2b adds a whole second Postgres to back up, upgrade and secure.
- *Hosted.* Of four large managed Postgres services checked, two do not list the extension and the other two list it with edition limits or without stating the edition. None can be assumed to offer compression (**UNVERIFIED** per service).
- *Migration and exit.* In: convert in place (a rewrite under lock) or copy into a new hypertable. Out: copy back into plain tables.

**Rejected.**

### Option 3. pg_timeseries

- *Activity.* Not abandoned, but small. It now lives under its maintainer's account (the Tembo address redirects). Last commit and last release (0.2.1): 2026-06-15; three commits in 2026. Two people wrote most of it.
- *Dependencies.* pg_cron and pg_partman are required; pg_ivm (a fork) is optional. Compression **no longer uses Hydra**: it uses `citus` and `citus_columnar`. (Hydra's own columnar repository has had no commit since February 2025.)
- *Versions.* Citus 14.4.1 builds against Postgres 16, 17 and 18. Its development branch accepts 17 to 19 only, so the next line drops 16, our default.
- *Row security.* Citus' regression suite shows a policy filtering reads on a columnar table (`columnar_alter.sql`). So this option passes the test TimescaleDB fails. Forced row security with our policies, and through partitions, is **UNVERIFIED**.
- *Why it still fails.* Columnar tables are append-only: no `UPDATE` or `DELETE`, and **no foreign keys** (Citus columnar README). Org merge updates `org_id`; org and device deletion delete rows; our tables reference `devices` and `organizations`. Each would need the partition converted back to row storage first.
- *Licence.* pg_timeseries: PostgreSQL licence. **Citus and its columnar module: AGPL-3.0. Needs legal review** before we ship an image with it.
- *Self-hoster and hosted.* A custom image with up to five extensions and a preload. None of the four managed services checked lists `timeseries` or `citus_columnar`.
- *Exit.* Convert columnar partitions back to row storage; the partitions are then plain Postgres.

**Rejected.** Its partition management is the pg_partman option the partitioning spec already declined.

### Option 4. A separate metrics store

| | ClickHouse | VictoriaMetrics |
|---|---|---|
| Licence | Apache 2.0 | Apache 2.0 for the community edition. **Downsampling and per-series retention are Enterprise only**, under a commercial agreement |
| Isolation | Row policies exist. The documented shared-user pattern filters on a setting sent with each query. The documentation says to rely on row policies only for users with read-only access; what a user with no matching policy sees depends on configuration. Insert constraints exist, but binding them to a tenant is **UNVERIFIED** | The single-node version has no tenants. The cluster version separates them by account number in the URL, and the documentation expects a separate service in front to decide which number a caller may use |
| What replaces row security | Our API choosing the right setting on every query, plus a policy that fails when it is missing; writes trusted to the app | Our API or its proxy choosing the right URL. **Application-layer isolation**, which the project rule forbids |
| Joins to `devices`, sites, groups | Through its Postgres table engine, or the API fetches ids first | No SQL: the API fetches ids first |
| Tenant delete | Lightweight delete hides rows at once; removal from disk happens at a later merge, at no stated time, unless forced | Delete whole series; space is freed at a later merge, which "may never occur" for older months without a forced merge |
| Org merge, device move | Key columns cannot be updated: copy, then delete | Labels cannot be rewritten: export, re-import, delete |
| Export | A second reader in the export | Same |
| Self-hoster adds | One service. Its documentation recommends 32 GB RAM or more and warns of memory errors under 16 GB on default settings | One light service, or four for the cluster version with tenants |
| Also needed | Backup and restore in step with Postgres, its own upgrades, credentials, network rules, monitoring | Same |
| Managed offering | From the vendor; not from the general managed-database services checked | Same |
| Migration in | Dual-write from the API, backfill from Postgres, then switch readers | Same; history must be re-imported as samples |
| Exit cost | Export to Postgres; every query written for its SQL dialect is rewritten | Export through its API; every query written in its query language is rewritten |
| Size | Very good; no figure for our data (**UNVERIFIED**) | About 0.4 bytes a sample in the vendor's own test (**UNVERIFIED** for our data) |

Both would store our metrics in a few percent of today's space and ingest far more than 50,000 agents send. **Neither is worth its cost at 10,000 agents.** After option 1, metrics are small enough that a second system would save disk we no longer need to save, in exchange for a weaker isolation guarantee, two-system deletion and export, and one more service for every self-hoster. If the trigger in section 6 is reached, **ClickHouse is the one to evaluate first**: SQL, policies in the database, and working deletes.

## 4. Sizes

**MEASURED** on the perf lab, 2026-12-15: the shipped schema at the base commit (every migration, forced row security, all indexes), 1,000 synthetic devices in 20 organizations, five-minute rollups produced by the real statements, Postgres 18.7 with sizes repeated on 16.15. The largest table held 8.6 million rows; nothing was run at 10,000-agent size, so every fleet figure is measured bytes per row multiplied out.

| Five-minute tier | Bytes per device per day | 10,000 agents, 30 d | 90 d | Store one bucket, 1,000 devices | Read 7 d, one device, all series | Latest bucket, 500 devices |
|---|---|---|---|---|---|---|
| a. Today | 3.24 MB | 971 GB | 2,914 GB | 1,348 ms, 233 MB WAL | 50 ms | 9.4 ms |
| b. Trimmed | 2.58 MB | 775 GB | 2,326 GB | 989 ms, 129 MB | 56 ms | 10.6 ms |
| **c. Wide** | **0.178 MB** | **53 GB** | **160 GB** | **59 ms, 8.6 MB** | **25 ms** | **4.4 ms** |
| d. Hour arrays | 0.191 MB | 57 GB | 172 GB | 296 ms, 20.7 MB (open hour) | 28 ms | 38.6 ms |
| e. Day arrays | 0.109 MB | 33 GB | 98 GB | 353–1,413 ms, 14–237 MB (open day) | 17 ms | 86.3 ms |

- The measured c carries six statistics for each of 17 series (102 value columns, 539 bytes of heap a row), more than the recommended table, so 53 GB is an upper figure.
- The job's write counts: 3 per five-minute row (counters), 14 per hourly row and 27 per daily row (schedule walk); 208.6 million row writes a day at 10,000 agents. Only 0.4% of the updates avoided the indexes.
- Raw rows: `device_metrics` 335 bytes a row with `interface_stats` empty, against about 1.3 KB reported from the field with it; `device_process_samples` 1,855 bytes a row. One-device, one-metric 24-hour reads are 0.65 to 0.71 ms in a, b and c alike. All reads were warm-cache, one client.

### 4.1 By fleet size

Steady state on one database, clean (no bloat, no retention overhang). **INFERRED** from the measured row sizes; hourly and daily tiers in layout c use the five-minute row size, which overstates them.

| | 2,000 agents | 10,000 | 50,000 |
|---|---|---|---|
| Today (5 min for 90 d) | 1.0 TB | 5.1 TB | 26 TB |
| Today with 5 min at 30 d | 0.64 TB | 3.2 TB | 16 TB |
| **Option 1 after steps 2 and 3** (rollups 0.14 TB + raw 0.63 TB at 10,000) | 0.15 TB | **0.77 TB** | 3.8 TB |
| Option 1 with interface detail slimmed (rollups 0.14 + raw 0.29; **UNVERIFIED**, decision 9.7) | 0.09 TB | 0.43 TB | 2.2 TB |
| Option 1, slimmed, raw kept 7 days (decision 9.3) | 0.05 TB | 0.26 TB | 1.3 TB |
| TimescaleDB with compression, so without row security | vendor claims over 90% saved; **UNVERIFIED** and not measurable under our rules | same | same |
| ClickHouse or VictoriaMetrics | a few GB | tens of GB | on the order of 0.1 TB; all **UNVERIFIED** for our data |

Reading it: at 2,000 agents option 1 ends the problem. At 10,000 it leaves metrics at about three quarters of a terabyte, nearly all of it raw samples, and under half if the interface detail can be slimmed. At 50,000 on one database it is past the trigger in section 6.1 even with seven-day raw retention, and that is where a separate store, or more than one database, earns an evaluation.

### 4.2 Read and write paths

| | Write path | Device chart | Fleet question ("top 10 by CPU, 24 h") | "Latest" in the device list |
|---|---|---|---|---|
| Today | Insert per heartbeat; one SQL statement per org and source | 9 rows a bucket | Reads only the series asked for | Newest raw row per device |
| **Option 1** | Same; rollup writes one row a device a bucket | 1 row a bucket | Reads whole rows: more bytes per series, far fewer rows | Unchanged, with a time bound |
| TimescaleDB | Same as today | Same as today without compression | Same | Unchanged |
| pg_timeseries | Same until a partition is converted, then read-only | Slower per device in columnar storage | Faster | Unchanged |
| ClickHouse / VictoriaMetrics | API must batch or queue; delivery can fail apart from the heartbeat | One more network call | Fast | Needs a copy in Postgres for filters and sorting |

## 5. Recommendation

**Option 1: layout c, five-minute detail for 30 days, raw tables partitioned by day.** **At 10,000 agents: about 0.77 TB for all metric tables (0.14 TB of summaries, 0.63 TB raw) against about 5.1 TB today, and 140 to 240 summary row writes a second against 2,400. Slimming interface detail would bring it to about 0.43 TB.** Row sizes are measured; the fleet totals are multiplied out from them.

How it gets there, in an order where each step stands alone:

| Step | Change | Data migration |
|---|---|---|
| 1 | Paced deletes, #14166, as planned. Optionally, the rollup upsert skips rows whose values did not change, which removes most of the threefold rewrite with no schema change (INFERRED, not measured) | None |
| 2a | `metricsStore` module (section 8); every reader and writer goes through it | None |
| 2b | New wide rollup tables; the job writes both shapes, then readers switch | Five-minute: none, wait 28 days so the seasonal detector has its baseline. Hourly and daily: copied once in small batches, one seventeenth of the rows |
| 2c | Stop writing fixed series to `metric_rollups`; its old partitions are dropped, which returns the disk. They also hold SNMP rows, so decision 9.2 comes first, and the month-based write floor changes | Partition drops |
| 3 | Raw tables by day; interface detail slimmed only if decision 9.7 allows | None: see section 6.2 |

Operators can shorten the wait today: `METRIC_ROLLUP_5M_RETENTION_DAYS=30` is already supported. It removes whole months, so it keeps 30 to about 60 days.

Each new table carries `org_id` and `device_id` and is registered the usual way: forced row security in the same migration, the org cascade, org merge, tenant export, device delete and device move lists, and the row-security contract test. Partitions are not registered one by one (the `metric_rollups` precedent). Fixed numeric columns are exportable; today's `metadata` JSON is not exported, so nothing is lost there.

**What could go wrong.** A wide row is rewritten when any of its series changes, so the 15-minute rewrite must stay cheap: leave free space in each page and keep indexes off the values, so that updates touch no index. `real` rounds large values (decision 9.4). Updates of the wide row were measured once per bucket, not three times, and the share that avoids index writes with free space left in the page is not measured. Adding a series later is a migration. The detectors join the table to itself by metric name; a view that presents wide rows as narrow ones (`security_invoker`, so the caller's row security applies) lets them move without being rewritten, and their cost through it, under forced row security, must be measured before step 2c: an earlier unpivot in the rollup writer was slow enough to be rewritten.

## 6. When the answer changes

### 6.1 The trigger for a separate store

Start an evaluation, not a migration, when **one database** holds any of these for 30 days, after steps 2 and 3:

| Signal | Value | Why this value |
|---|---|---|
| **Metric tables, with indexes** | **more than 1 TB** | Metrics then dominate backup and restore. At 100–200 MB/s a 1 TB restore takes 1.5–3 hours (INFERRED) |
| Agents on one database | more than about **13,000**, or **23,000** with interface detail slimmed | The same point expressed in agents (INFERRED) |
| Metric row writes | more than 2,000 a second sustained, or more than half of the database's WAL | At 10,000 agents the recommended layout writes about 400 metric rows a second (222 raw, the rest summaries), so this is about 50,000 agents. An early warning with no measured capacity behind it |
| Product need | samples more often than every 60 s for the whole fleet | Multiplies raw volume directly: 10-second samples are six times the rows |

Bytes are the primary signal; the others are early warnings. Hosted fleets split across databases count per database, not in total. Crossing the line is not by itself a reason to move: first check whether slimmer interface detail, shorter raw retention or layout e for closed days buys enough room. The reviewer would tie the trigger to the restore objective instead (decision 9.8).

### 6.2 What this means for the partitioning spec (#14168)

**Keep it, put it second, and change how it converts.**

| Part of the spec | Verdict |
|---|---|
| Native daily partitions, lifecycle job, no default partition, 14 days ahead, alarm at three, keeping foreign keys | Keep. The same functions serve the new five-minute table, which should be **the first table to use them**: it is new and empty, so it proves creating and dropping partitions with no conversion risk |
| Bounded readers (§5.6) | Keep, and do it as part of the module in step 2a |
| v1 tables: `device_metrics`, `device_process_samples` | Keep, after the rollups |
| Attaching the live table as a legacy partition (§5.3, its OD 3) | **Replace.** Create a new daily-partitioned table, switch the writer, and let the module read both until the old table ages out |
| Wave 2 tables | Unchanged. None is a metric table except `snmp_metrics` |

Why the conversion should change. The spec rejected "start empty and read both" because every reader would have to move twice. With the module, readers move once, for a reason we have anyway, and we may want a narrower raw row (decision 9.7), which attaching the old table cannot give. The change removes the spec's write deadline during validation, its restart-recovery table, the swap that locks `devices` and `organizations`, and the mixed-version delete hazard. What remains: both tables must be registered for tenant delete, merge, move and export while both exist; "latest" must check the new table first; workers from an older release must be fenced off the old table's retention; and an install that rolls back to an older image shows a gap for the time it ran the new one, and may refuse to start if it finds tables it does not know, so the release before must already know them. When the old table has aged out it can be emptied with `TRUNCATE`.

### 6.3 What a large self-hosted install will see

| Release | Effect |
|---|---|
| Next | Paced deletes with settings. Lower peaks, same total work. Optionally set five-minute retention to 30 days |
| Then (step 2) | Rollup disk grows slightly while both shapes are written, then falls sharply as old partitions drop. The rollup job writes about a seventeenth of the rows. **At 2,000 agents: summaries fall from about 0.9 TB at steady state to under 0.03 TB (INFERRED from measured row sizes).** |
| After that (step 3) | Retention on raw tables becomes a partition drop. No long conversion and no operator switch for it (Gate B later added a hold setting and a disk preflight; see Decisions). Free disk needed: one window of the new raw table, about the size of the old one |

They never have to change image, add a service or change their backup. The cost of this order is that partitioned raw tables arrive later than under #14168 alone; paced deletes cover that gap. If field data after #14166 still shows raw deletes as the main pressure, step 3 can go before step 2b: the two touch different tables and share only the module and the partition functions.

## 7. Does Postgres 18 change the answer?

No. Today 16 is the default and 17 and 18 are supported (`.github/scripts/postgres-versions.json`), so the design must work on 16.

- **Size:** neither 17 nor 18 adds table compression or columnar storage (**VERIFIED**, 18 release notes). The layout change is the only size lever on any version.
- **What 18 makes cheaper** (**VERIFIED** in the release notes, effect on our workload measured only where stated below): asynchronous I/O for sequential scans and vacuum; cheaper planning and locking for queries over many partitions, which eases the 380-partition case in the spec; `ANALYZE ONLY` on a partitioned parent, which refreshes the parent without re-analysing every partition; skip scans, which may let one index do the work of two; `pg_upgrade` keeps statistics.
- **What stays the same:** partition lock modes (read in source for 16 to 18 by the spec), row security on partitions, and no split or merge of partitions in any supported release.

**MEASURED, 16.15 against 18.7, same rows:** no layout differs in size by more than 0.4%. On unchanged tables a 7-day device read takes 45 ms on 18 and 100 ms on 16, because 18 can skip over an index column the query does not filter. The lab also found one read 30 times slower on 16 once `metric_rollups_device_metric_idx` was dropped (layout b), but its test query lacked a `source_table` filter that the real reader has (`services/alertCorrelationRca.ts:819`), so that penalty is **UNVERIFIED**. Layout c does not depend on the answer: its primary key `(device_id, bucket_start)` serves device reads on every version. Write cost and layout c's reads were measured on 18 only.

None of this justifies raising the version floor. Postgres 17 adds cheaper vacuum and incremental physical backup; neither changes an answer here.

## 8. Build now so a later move is cheap

One module, `services/metricsStore/`, as the only code that names the metric tables. It is needed for steps 2 and 3 in any case; it also marks exactly what a separate store would have to implement.

- **Writes:** `recordSample`, `recordProcessSample`, `writeRollups`.
- **Reads:** `latest(deviceIds)`, `series(device, metrics, from, to, grain)`, `fleetAggregate(scope, metric, window)`, and raw interface history. Every read takes both time bounds and a tenant scope as required arguments.
- **Tenant operations:** `deleteOrg`, `deleteDevice`, `moveDevice`, `mergeOrg`, `exportOrg`. Today these run as generic SQL over registered tables. They stay so; the module only documents that a store outside Postgres must supply them.
- **A contract test** that fails when any other file queries these tables, with a short allowlist (the detectors' SQL, migrations).
- **Two numbers on the metrics endpoint:** bytes in metric tables and metric rows written per second, so that section 6.1 can be watched.

Deliberately not built: a plug-in interface, a second implementation, dual writes to another system, a queue in front of the heartbeat. About ten files read rollups and about twenty read raw metrics today; that sweep is most of the work in step 2a.

## 9. Decisions for the owner

**9.1 How long is five-minute detail kept?**
- A. 30 days. Covers every feature that reads it (the longest looks back 28 days).
- B. 90 days, as now. In the wide layout 90 days costs 160 GB against 53 GB at 10,000 agents (MEASURED row size). No feature uses days 31–90; an engineer could look closer at an older incident.
- C. 14 days. Breaks the seasonal anomaly detector.
- **Recommend A,** with the operator setting kept so that anyone who wants 90 can have it. Hourly detail stays at 18 months either way. This shortens a documented default, so it goes in the release notes.

**9.2 Which metrics need five-minute detail, and which longer history?**
- A. All 16 read series at five minutes; hourly and daily only for the ten device series; SNMP rollups stopped until a screen uses them.
- B. Only CPU, RAM and disk percent at five minutes. Breaks the portal's 24-hour view and most anomaly detection, and saves little once rows are wide.
- C. Keep everything written today.
- **Recommend A.** In a wide row an extra series costs about 14 bytes a bucket. If SNMP history charts are planned within a few releases, keep those rollups.

**9.3 How long is one-minute detail kept?**
- A. 30 days, as now.
- B. 7 days, after the portal's network volume and interface history and the performance reports read summaries instead.
- **Recommend A for now and B as a follow-up** once those readers have moved. B saves up to 0.44 TB at 10,000 agents (INFERRED). *Reviewer: stay at 30 days until the analytics page, which reads raw rows for any date range, and the alert conditions are covered.*

**9.4 Statistics and precision.** Changing either changes what a tenant export contains.
- A. Average, minimum, maximum and count per series; p95 for CPU, RAM and disk percent at five minutes only; no `sum`, gap or JSON label; all values four-byte `real`.
- B. As A, but averages stay eight-byte until the anomaly detectors are shown to give the same results on `real`.
- **Recommend B.** We first proposed A; the reviewer showed `real` guarantees only six digits, which matters for bytes-per-second averages. B costs about 64 bytes a row.

**9.5 Order of work.**
- A. Paced deletes, rollup layout, raw partitioning.
- B. Paced deletes, raw partitioning as drafted, rollup layout later.
- **Recommend A.** The rollups are the larger table and the larger write load; B spends the riskiest migration on the smaller problem.

**9.6 A separate store.**
- **Recommend no** until the trigger in 6.1, with ClickHouse evaluated first (reviewer agrees). The rule that tenant isolation is enforced by the database would need an explicit owner decision at that time.

**9.7 How much interface detail do alerts need?**
- A. Keep full per-interface detail every minute, as now. Raw storage stays about 0.6 TB at 10,000 agents.
- B. Keep error counters every minute and full detail every five minutes. Possibly half the raw storage; needs a field measurement of the payload and a replay of the `network_errors` alert, whose window can be one minute.
- **Recommend A until B is measured.** Our first draft assumed B was free; the reviewer showed it is not.

**9.8 What restore time is acceptable for the main database?**
- A. Use 1 TB of metric tables as the trigger (ours): simple to watch.
- B. Set a recovery objective and trigger at 70% of it, with rollup lag, retention lag and six months of disk headroom as further signals (reviewer's).
- **Recommend A now and B once an objective exists.** Only the owner can set it. Restores here are logical, so index rebuilds add to the 1.5–3 hours of copying.

## 10. Independent review

One independent pass (Codex, read-only, `xhigh`) reviewed this document, the lab file, the partitioning spec and the code. Its code claims were checked before use.

Agreements, one line each:
- Stay on stock Postgres with native daily partitions; no second store now.
- Compact fixed-series storage in wide rows, SNMP series kept narrow.
- Five-minute detail for 30 days, configurable (9.1); the series list in 9.2.
- Paced deletes first, then rollups, then raw partitioning, with raw first if delete pressure persists (9.5).
- One module in front of the metric tables; new tables instead of attaching the old one, given the conditions now listed in 6.2.
- TimescaleDB, pg_timeseries and VictoriaMetrics rejected for the reasons given; the write arithmetic in section 2.

Corrections taken from it: five-minute minima and per-series counts are kept; the interface-detail saving is no longer assumed (9.7); the device-chart series count, the episode read and the SNMP rows in old partitions; the lab's index test did not match the real reader (section 7).

Disagreements, both positions shown: 9.3 (seven-day raw as a follow-up), 9.4 (precision), 9.8 (what the trigger should be).

## 11. Not checked

- Nothing was run at 10,000-agent size. Fleet sizes are measured bytes per row multiplied out; hourly and daily wide rows, the recommended column set, cold-cache reads and concurrent load were not measured.
- Long-run bloat of today's table and of a wide row written three times; the share of wide-row updates that skip index writes.
- Size of `interface_stats` and `custom_metrics` in real rows: the lab left both empty; the field figure is from #2827.
- The detectors' cost and results on the wide layout; the "skip unchanged rows" saving in step 1.
- **UNVERIFIED:** TimescaleDB's edition on each managed service and its compression ratio on our data; filter push-down through a view into compressed chunks; forced row security on Citus columnar partitions; ClickHouse and VictoriaMetrics sizes and ingest for our data, and ClickHouse insert checks per tenant. The ClickHouse and VictoriaMetrics rows were taken from vendor documentation by the first research pass and re-read only in part.
- Licence readings (Timescale License, AGPL-3.0 for Citus, VictoriaMetrics Enterprise) are not legal advice and are flagged for legal review.

## 12. Sources

Read 2026-12-15.
- TimescaleDB: [compression check](https://github.com/timescale/timescaledb/blob/2.32.3/tsl/src/compression/create.c), [continuous aggregate check](https://github.com/timescale/timescaledb/blob/2.32.3/tsl/src/continuous_aggs/common.c), [issue 5787](https://github.com/timescale/timescaledb/issues/5787), [licence text](https://github.com/timescale/timescaledb/blob/main/tsl/LICENSE-TIMESCALE), [editions](https://www.tigerdata.com/docs/get-started/choose-your-path/timescaledb-editions)
- pg_timeseries: [repository](https://github.com/ChuckHend/pg_timeseries), [releases](https://github.com/ChuckHend/pg_timeseries/releases); [Hydra columnar](https://github.com/hydradatabase/columnar)
- Citus: [columnar limitations](https://github.com/citusdata/citus/blob/main/src/backend/columnar/README.md), [row security test](https://github.com/citusdata/citus/blob/main/src/test/regress/sql/columnar_alter.sql), [licence](https://github.com/citusdata/citus/blob/main/LICENSE), [supported versions](https://github.com/citusdata/citus/blob/main/configure.ac)
- ClickHouse: [licence](https://github.com/ClickHouse/ClickHouse/blob/master/LICENSE), [row policies](https://clickhouse.com/docs/sql-reference/statements/create/row-policy), [policy from a setting](https://clickhouse.com/docs/resources/support-center/knowledge-base/security/dynamic-row-policy-with-custom-settings), [delete](https://clickhouse.com/docs/sql-reference/statements/delete), [update limits](https://clickhouse.com/docs/sql-reference/statements/alter/update), [memory advice](https://clickhouse.com/docs/operations/tips)
- VictoriaMetrics: [licence](https://github.com/VictoriaMetrics/VictoriaMetrics/blob/master/LICENSE), [single node: deletion, retention, downsampling](https://docs.victoriametrics.com/victoriametrics/), [cluster tenancy](https://docs.victoriametrics.com/victoriametrics/cluster-victoriametrics/), [enterprise features](https://docs.victoriametrics.com/victoriametrics/enterprise/), [vendor size test](https://gist.github.com/valyala/eb2411ca4575063b8b8653be7d18329e)
- Managed Postgres: the published extension list of each of four large managed services
- PostgreSQL: [18 release notes](https://www.postgresql.org/docs/18/release-18.html), [TRUNCATE](https://www.postgresql.org/docs/16/sql-truncate.html), [CREATE VIEW](https://www.postgresql.org/docs/16/sql-createview.html)
