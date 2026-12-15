---
title: Partition the raw time-series tables by time
tracking_issue: LanternOps/breeze#14168
status: draft (revision 2, after a second advisor pass)
date: 2026-12-15
base: main @ 09c55789de
related: [13031, 14166, 7531, 10829, 11733, 2827, 4342, 10977]
---

# Partition the raw time-series tables by time

Evidence labels: **VERIFIED** = read in code at `09c55789de`, reported field data on a linked issue, or (where a postgresql.org page is named) read in the upstream documentation; **INFERRED** = reasoned from code or arithmetic, not run; **UNVERIFIED** = a vendor or upstream claim not confirmed from a primary source. Paths are under `apps/api/` unless they start with `apps/`, `docs/` or `.github/`. `M/` is `apps/api/migrations/`.

## 1. Problem

Retention on the raw time-series tables deletes rows. Each batch is `DELETE … WHERE ctid IN (SELECT ctid … WHERE "timestamp" < cutoff LIMIT 10000)`, one transaction per batch, up to 1,000 batches a run, no pause (`src/jobs/retentionBatch.ts:259-279`, `processSampleRetention.ts`, `deviceMetricsRetention.ts`). Every expired row is read from disk, written to WAL, and vacuumed later, and the freed space stays inside the table. On a large single-host deployment this is the worker's largest source of database pressure (#13031). #14166 paces the deletes. That lowers the peak and keeps the cost.

Dropping a partition removes a day of rows with a catalog change and returns the disk at once. `metric_rollups` and `topology_interface_samples` are already partitioned; the raw tables are not.

The design target is the product target of **10,000 agents**, not the 2,200-device report. The report is evidence.

## 2. Users & scope

| Who | What changes for them |
|---|---|
| Self-hosters | Retention stops competing with the API for disk. Disk used by raw metrics tracks the retention window. Existing tables convert only when the operator turns it on, after confirming free disk (§5.3, OD 7). No tenant setting. |
| Hosted operations | Same, converted first, on the managed database. |
| Tenants (partners, orgs) | Nothing visible. Same data, same windows, same charts. |

In scope for v1: `device_metrics` and `device_process_samples`. A second wave covers `service_process_check_results`, `agent_logs`, `agent_health_observations` and `snmp_metrics` once their keys and readers are ready (§5.1). No tenant setting and no settings page is added (settings Rule 9: zero places before, zero after; the retention windows stay operator env vars).

## 3. Evidence

### 3.1 Field data and code

- **VERIFIED (field, #13031, 2026-12-15).** About 2,200 devices; api, worker and postgres on one 8-vCPU machine. In 10 minutes the worker logged held-connection warnings led by `processSampleRetention.prune` (25) and `deviceMetricsRetention.prune` (15). Postgres showed the metrics delete and a rollup waiting on `DataFileRead` while about 20 API sessions sat `idle in transaction`.
- **VERIFIED (code).** The prune shape and the absence of a pause, as in §1. `deviceMetricsRetention.ts:16-21` states that a fleet past about 7,000 devices adds more rows a day than one capped run removes, so the job chains up to 23 follow-up runs.
- **VERIFIED (code).** `device_process_samples` has no index led by `timestamp` (`M/2026-06-13-device-process-samples.sql`, `M/2026-10-11-000100-…`). `device_metrics` has a BRIN (`M/2026-07-29-timeseries-retention-brin.sql`). Whether the process-sample batch scans past live rows: **not measured**.
- **VERIFIED (field, #2827, #7531).** `device_metrics` rows cost about 1.2 KB of heap and 0.12 KB of index each (5,190 MB + 514 MB for 98 agents at 30 days; 23 GB for 15.8M rows on another install). `service_process_check_results` reached 24 GB and about 6,000 rows per device per day on a 165-agent install before its dedup window existed.
- **VERIFIED (#11733).** In one hosted region `device_metrics` was 9.5 GB and `agent_health_observations` 3.7 GB.
- **VERIFIED (code).** Both v1 tables have primary key `(device_id, "timestamp")`, plain `INSERT` writers stamped with server time (`src/routes/agents/heartbeat.ts:2104-2132`, `src/routes/agents/processSample.ts:48`), one global retention cutoff, and no table referencing them (`src/db/schema/devices.ts:711-755`).
- **VERIFIED (code).** Foreign-key actions, from the migrations (Drizzle does not show them): `device_metrics.device_id` is `NO ACTION` (`M/0001-baseline.sql:12237`), `device_metrics.org_id` is `ON DELETE CASCADE` (`M/2026-04-11-device-metrics-org-id.sql:41-43`), and both keys on `device_process_samples` are `ON DELETE CASCADE` (`M/2026-06-13-device-process-samples.sql:8-9`). The new parents must copy these exactly.
- **VERIFIED (#10829, `M/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql`).** Partition maintenance on `metric_rollups` deadlocked live agent requests because dropping a **standalone** table that holds foreign keys, and the compaction cutover, take `ACCESS EXCLUSIVE` on `devices` and `organizations` in turn. The fix was all-or-nothing `NOWAIT` locking with retries. The same migration records that dropping an **attached** partition takes no lock on them (`:33-35`).
- **VERIFIED (`M/2026-11-14-100000-metric-rollups-default-drain.sql`).** Rows in a DEFAULT partition block creation of their range, and every partition creation scans the default under `ACCESS EXCLUSIVE`. Draining it took a three-step procedure.

### 3.2 Scale target: 10,000 agents

All figures **INFERRED** from writer cadence (heartbeat 60 s, process sample 180 s: `agent/` config defaults) and the field row sizes above. Peak insert rate assumes a mass reconnect at three times the mean.

| Table | Rows/device/day | Rows/day | Mean / peak inserts | Bytes/day | Steady state at default retention | Row deletes/day today |
|---|---|---|---|---|---|---|
| `device_metrics` | 1,440 | 14.4M | 167 / ~500 per s | 18–21 GB | 30 d: 432M rows, 0.5–0.6 TB | 14.4M (1,440 batches) |
| `device_process_samples` | 480 | 4.8M | 56 / ~170 per s | 5–7 GB | 7 d: 34M rows, 35–50 GB | 4.8M (480 batches) |
| `service_process_check_results` (wave 2) | up to 1,440 per watch | up to 60M | up to 700 per s | up to 20 GB | 14 d: up to 0.3 TB | up to 60M |
| `agent_health_observations` (wave 2) | 1,440 | 14.4M | 167 per s | not measured | 30 d: 432M rows | 14.4M |

How the design holds at that size (§5 has the mechanics):

- **Partition count.** Daily grain: 30 + 1 current + 14 premade = 45 for `device_metrics`, 22 for `device_process_samples`; 380 at the 365-day clamp. Postgres documents "up to a few thousand partitions" as workable when queries prune (**VERIFIED**, postgresql.org `ddl-partitioning`).
- **Planning time.** A query with a constant time bound plans against the surviving partitions only. A query with no bound plans and probes all 45. That is why §5.6 fixes the unbounded readers first. To measure: plan time of the device-list latest-metric subquery at 45 and 380 partitions.
- **Insert path.** Tuple routing is a per-row bound lookup. The gain is index locality: today one PK index and one `(org_id, timestamp)` index span 432M rows (about 52 GB); with daily partitions the day being written has about 1.7 GB of index.
- **Drop cost.** A catalog change plus file unlinks for an 18–21 GB day. No row WAL, no vacuum. Getting the lock is the hard part (§5.5).
- **Autovacuum.** Partitions are insert-only, so they see insert-triggered vacuum and one freeze pass, not delete cleanup. Autovacuum does not analyze a partitioned parent, and on Postgres 16 a manual `ANALYZE` of the parent also re-analyzes every partition (**VERIFIED**, postgresql.org `sql-analyze`), so it is scheduled and budgeted on its own (weekly, off-peak). For fresh statistics on the day being written, each partition gets its own autovacuum-analyze settings, because partitions do not inherit them: that part is the `M/2026-12-23-120000-metric-rollups-analyze-freshness.sql` precedent, which tunes leaves and skips parents.

**The rollups are larger than the raw tables.** `metric_rollups` writes 10 device series and 7 process series per device per five-minute bucket (`src/services/metricRollups.ts:19-30`, `:83-94`). At full coverage (**INFERRED**; about 0.8 KB a row including indexes, from 8,074 MB for 10.6M rows in #7531, which includes update bloat):

| Bucket | Rows/day at 10,000 agents | Window | Steady-state rows | Size |
|---|---|---|---|---|
| 5 minutes | 17 × 288 × 10,000 = 48.96M | 90 d | 4.41 billion | about 3.5 TB |
| 1 hour | 4.08M | 548 d | 2.24 billion | about 1.8 TB |
| 1 day | 0.17M | 1,095 d | 0.19 billion | about 0.15 TB |

The #7531 install wrote about 70% of the full-coverage row count, so 2.5 TB of five-minute rows is the lower estimate. The raw tables are 0.55–0.65 TB together.

**Where it stops scaling.** Partitioning fixes the retention cost of the raw tables. It shrinks nothing. At 10,000 agents the first storage limit is the five-minute rollup, not raw `device_metrics`; both bear on backup, restore and WAL. Raw ingest adds at least 23–28 GB of row data a day; its WAL volume is not measured. Companion levers, each its own decision (§7):

1. A shorter five-minute rollup window (floor is 30 days: about a third of the size), or fewer series.
2. A shorter raw window. Not free: the portal's interface history and network volume read raw rows for up to 30 days (`src/services/portal/performanceReadModel.ts:10-14`, `:124-175`), and device charts of 24 hours or less read raw (`src/routes/devices/metrics.ts:63-67`, `:351-358`, `:386-389`). Seven- and 30-day device charts read the hourly and daily rollups and fall back to raw when those are empty.
3. Narrower payloads: `interface_stats` (store stable interface metadata once, sample detailed counters less often) and `custom_metrics`.
4. A separate metrics database. Nothing references the v1 tables, so that move stays open. It and multi-host are out of scope here and not blocked by this design.

## 4. Engine options

### 4.1 Earlier decisions in this repo

- **VERIFIED.** `M/optional/timescaledb-setup.sql` (never auto-applied; `M/README.md:4`) converts the legacy `time_series_metrics` table to a hypertable with compression, a retention policy and continuous aggregates. It dates from the migration consolidation (#249) and targets a table no hot path writes.
- **VERIFIED.** `docs/superpowers/specs/monitoring/2026-06-07-process-level-resource-drilldown-design.md:30-31, 262, 284` set the constraint "stay affordable at 10,000+ agent scale on managed PostgreSQL (no TimescaleDB in production)" and rejected a normalized design for that reason.
- **VERIFIED.** `docs/superpowers/specs/monitoring/2026-09-16-network-device-page-truth-design.md:77` deferred a hypertable for `snmp_metrics` "if volume demands it". `docs/superpowers/plans/platform-ci/2026-11-06-postgres-17-18-support.md:25` records that hosted production uses managed Postgres and that `timescaledb` is not applied anywhere.
- No issue or pull request discusses pg_partman (searched `gh issue list --state all` for `timescale`, `pg_partman`, `hypertable`).

### 4.2 Comparison

Vendor facts were gathered from vendor documentation and source on 2026-12-15; sources are listed in §11.

| | (1) Native + our lifecycle job | (2) Native + pg_partman | (3) TimescaleDB hypertables |
|---|---|---|---|
| Licence | PostgreSQL | PostgreSQL licence | Split. Apache-2: hypertables, `drop_chunks`. Timescale Licence (community edition): compression (columnstore), `add_retention_policy`, continuous aggregates, the job scheduler |
| For a product self-hosters run and we host | No terms | No terms | Community edition may be shipped inside and hosted under a "value added product" only if users cannot change the database schema, by contract or technically. Self-hosters are superusers of their own database, so that would be a contract term. **Needs legal review; not a call this spec makes** |
| Packaging | Stock `pgvector/pgvector` image | Not in the stock image. Needs a custom image or an apt install. The background worker is optional (it needs `shared_preload_libraries` and a restart); our worker could call its maintenance instead | Different image, `shared_preload_libraries`, restart. The vendor's light image is Alpine; our data directories are Debian/glibc, and a libc change under an existing data directory risks text-index corruption without a reindex |
| Managed Postgres | Everywhere | Widely offered | Absent on several large services. Several that offer it ship the Apache-2 edition only: no compression, no policies |
| Postgres 16–18 | Yes | Yes | Yes (current release) |
| Forced RLS | Works through the parent. A partition queried directly needs its own RLS, which our convergence function applies (§5.4) | Children do not get privileges by default and its docs do not cover RLS on children. We would still run our own convergence | Row-store hypertables work. **Compression is refused on a table with row security**, and RLS is not supported on columnstore chunks |
| Foreign keys | Supported; lock coupling is the known hazard (§5.5) | Same as native | Hypertable to regular table supported; its `migrate_data` conversion "can run into deadlock if foreign key constraints exist" |
| `pg_dump` / restore | Unchanged | Unchanged for data; config tables restore with the extension | Requires `timescaledb_pre_restore()` / `post_restore()`, the same extension version on both sides, no parallel restore |
| Auto-migrate | Plain SQL in our files | `CREATE EXTENSION` must succeed on every install | Same, plus the preload |
| What it replaces | Nothing; adds to two existing precedents | The ensure/drop functions we already wrote twice | Nothing. Continuous aggregates would be the candidate to replace `metric_rollups`, but creating one is **refused on a hypertable with row security** (`tsl/src/continuous_aggs/common.c`, read 2026-12-15) |
| Claimed benefit | — | Less lifecycle code | "More than 90%" compression (vendor claim). **Not available to us under RLS**, so not measurable in the perf lab without removing RLS from the table |
| Exit cost | None | Drop the extension; partitions are plain Postgres | Hypertables must be copied back to plain tables; "converting back requires recreating the table" (our own `optional/README.md`) |

**Against the 10,000-agent numbers.** The size argument for an add-on is compression: 0.5–0.6 TB could become 50–60 GB. With forced RLS on every tenant table that feature is closed to us in TimescaleDB, and so are continuous aggregates, the feature that could have addressed the larger rollup footprint. What remains of option 3 is chunking and `drop_chunks`, which native partitioning already gives. Option 2 saves a small amount of code we have already written and tested, and costs a non-stock image for every self-hoster. Compression changes the answer only if raw metrics move to a store outside the tenant-RLS contract, which is the separate-metrics-database question in §3.2, not this feature.

**Two storage shapes.** Using an add-on on hosted only (or self-host only) means two schemas for the same tables: every migration touching them written twice, two retention paths, two backup procedures, CI running both, and bug reports that depend on which shape the reporter has. This spec does not recommend it.

Recommendation: option 1 (OD 1).

## 5. Proposed design

### 5.1 Tables

Ranked by rows per day at the target (§3.2) and by how cleanly retention maps to a drop.

| Table | Wave | Why |
|---|---|---|
| `device_metrics` | v1 | Largest bytes. PK already holds the key, insert-only, global cutoff, no inbound FK |
| `device_process_samples` | v1 | Leads the field warnings. Same clean shape |
| `service_process_check_results` | 2 | High volume, but PK is `id`, an `UPDATE` by `id` sometimes moves `timestamp` (`heartbeat.ts:3755-3761`), and 16 readers have no lower time bound |
| `agent_health_observations` | 2 | Same row count as `device_metrics`. Unique `(device_id, observed_at)` but retention is on `received_at`; `(id, org_id, device_id)` is an FK target of `device_agent_health_latest` |
| `agent_logs` | 2 | Retention on `created_at`, readers filter on `timestamp`; PK is `id` |
| `snmp_metrics` | 2 | Not inventoried in depth here |
| `device_event_logs` | stays on deletes | Retention is per org from config policy (`eventLogRetention.ts:118`); the dedup unique index `(device_id, source, event_id)` has no time column; the timestamp is agent-supplied |
| `audit_logs`, `audit_log_chain` | stays | Per-org policy, hash chain, append-only triggers |
| `software_inventory_observations` | stays | 96 rows a day per device; five inbound FKs; pointer-conditional retention |
| `network_monitor_results`, `device_filesystem_snapshots` | stays | Keep-newest guards make retention row-conditional |

### 5.2 Key and grain

| Table | Key | Bounds | Grain | Partitions at default / max window |
|---|---|---|---|---|
| `device_metrics` | `"timestamp"` (`timestamp` without time zone, UTC wall time) | UTC midnight literals | Daily | 45 / 380 |
| `device_process_samples` | `"timestamp"` (`timestamptz`) | `…+00` literals | Daily | 22 / 29 |

Daily because the retention window is counted in days: a drop can lag the window by at most one day, where weekly would hold up to six extra days (20% more disk at 30 days, 86% at 7). A day of `device_metrics` at 10,000 agents is 18–21 GB, a workable unit for drop, restore and vacuum; at 2,000 agents it is about 4 GB. Monthly cannot express a 7-day window at all.

Shape (illustrative):

```sql
CREATE TABLE device_metrics (… same columns …, PRIMARY KEY (device_id, "timestamp"))
  PARTITION BY RANGE ("timestamp");
-- device_metrics_p20261216  FOR VALUES FROM ('2026-12-16') TO ('2026-12-17')
```

### 5.3 Converting an existing table

A plain table cannot be turned into a partitioned one in place. Three ways to get there (OD 3 adds two variants of (b)):

| | (a) New table, dual-write, backfill, swap | (b) Attach the existing table as one legacy partition | (c) Rename, start empty, read through a view |
|---|---|---|---|
| Lock | Short `ACCESS EXCLUSIVE` at swap | Per phase, below | Short `ACCESS EXCLUSIVE` at rename |
| Extra disk at swap | None yet | None | None |
| Peak disk | About 2× the table, until the old table is dropped | About 2×, just before the legacy partition is dropped: its file does not shrink as rows are deleted, while new partitions grow to a full window | About 2×, same reason |
| Extra IO | Backfill rewrites every row and its WAL: the same pressure this feature removes | One sequential read of the table | None |
| Interrupted | Two tables, a backfill cursor to resume | Each step is one transaction: either the old shape with a leftover CHECK constraint, or the new shape | Old or new |
| Rollback | Drop the new table before swap; after swap, reverse-sync or a copy | Before swap: drop the CHECK. After swap: detach the legacy table and rename it back (new-day partitions would need copying in) | Rename back; rows written since would need copying |
| Readers | Unchanged | Unchanged: same name, same columns | Every reader moves to the view, then back |
| History | In daily partitions at once | In one legacy partition until it ages out | Behind the view until it ages out |

**Proposed: (b).** It is the only one with no rewrite and no reader churn. No strategy avoids the disk peak: the old heap keeps its size until it is dropped whole, so an install needs free disk about equal to the table's current size for one retention window (7 days for process samples, 30 for metrics), unless the operator drops the legacy partition early (OD 4).

#### Phases and locks (option A)

Read from documentation and from `tablecmds.c`, `trigger.c` and `heap.c` on the 16, 17 and 18 branches; the modes are the same on all three. Not traced on a running server (§9). AX = `ACCESS EXCLUSIVE`, SRX = `SHARE ROW EXCLUSIVE`, SUE = `SHARE UPDATE EXCLUSIVE`.

| Phase | On the table | On `devices`, `organizations` |
|---|---|---|
| 1. Prebuild parent and daily partitions in a private schema | none | SRX, for the parent's foreign keys and for each partition attached |
| 2. Add `CHECK ("timestamp" < C) NOT VALID` | AX, until commit | none |
| 3. `VALIDATE CONSTRAINT`, own transaction | SUE for a full read; inserts continue | none |
| 4. Swap: rename, move parent into `public`, attach legacy | AX on both relations | SRX, then AX: Postgres removes the legacy table's now redundant foreign-key triggers from the referenced tables |
| 5. Drop the legacy partition, attached | AX on parent and partition | none |

Two consequences. SRX conflicts with the `UPDATE devices` every heartbeat makes before its metrics insert (`heartbeat.ts:1864`, `:2107`), and AX in phase 4 also blocks every read of `devices`, agent authentication included. So each phase takes its strongest locks first, in one fixed order, `NOWAIT`. A sub-second swap is the goal, **not measured**.

**The deadline starts at phase 2, not phase 3.** A `NOT VALID` CHECK skips existing rows but is enforced on every new row at once (**VERIFIED**, postgresql.org `sql-altertable`). From that commit until the swap or the removal of the constraint, inserts fail once the clock passes `C`. Phase 1 therefore comes first, so the deadline covers only the validation read and the swap. `C` is a UTC midnight at least 48 hours ahead.

#### Committed states and what a restart does

The job holds one advisory lock per table; recovery takes the same lock, so recovery and swap never overlap. State is read from the catalog, never from a job record.

| Committed state | Live effect | On restart, conversion enabled | On restart, conversion disabled |
|---|---|---|---|
| S0 plain table | none | start at phase 1 | nothing |
| S1 prebuilt, staged | none; staging is empty and private | verify it against the live table's columns, indexes, constraints and foreign-key actions; top up days; reuse | leave it. Dropping a staged table takes AX on `devices` and `organizations`, so cleanup is a `NOWAIT` maintenance step, never a boot step |
| S2 CHECK added, not validated | **deadline `C`** | if `C` is more than 12 hours away, validate; otherwise remove the CHECK (S1) | **remove the CHECK** |
| S3 CHECK validated | **deadline `C`** | if `C` is more than 12 hours away, swap; otherwise remove the CHECK (S1) | **remove the CHECK** |
| S4 swapped, legacy attached | partitioned; history complete | nothing; lifecycle job owns it | same; conversion is not reversed |
| S5 legacy dropped | partitioned | nothing | nothing |

Phases 2, 3 and 4 are each one transaction, so a crash inside one leaves the previous state.

**Recovery runs before the API reports ready, on every start, whether or not conversion is enabled.** It only looks for S2 or S3 and applies the table. Removing the CHECK needs AX on the live table: `NOWAIT` attempts first, then, inside the last hour or past `C`, a short queued attempt, because by then inserts are failing anyway. The same check runs on a timer in the API, outside the converting worker.

Remaining exposure: an operator who rolls back to an image older than this feature while a table is in S2 or S3 has no recovery code running. The release notes carry the one-line `DROP CONSTRAINT`, and the missing-partition handling in §5.5 covers a CHECK failure too, so the cost would be lost samples, not failed heartbeats.

**Staging is private.** The boot tenancy check refuses to start when `public` holds a table that no schema or extension declares, and it exempts only attached partitions (`src/extensions/tenancyTripwire.ts:138-147`, `:383-425`; it runs when a built-in extension is enabled or has tables). A staged parent, a detached legacy table or a half-built partition in `public` would stop API and worker boot. So staging lives in its own schema with privileges revoked from `PUBLIC` (the `metric_rollups_staging` precedent), and rename, move and attach commit together.

#### Where it runs

- **Auto-migrate** installs the functions and converts in place only when the table is empty (judged by `pg_relation_size`, the `metric_rollups` precedent), so fresh installs are partitioned from first boot. It never scans or rewrites: the runner sets no timeout and a failure exits (`src/db/autoMigrate.ts`).
- **A worker job** runs the phases for populated tables through `SECURITY DEFINER` functions, only when the operator switch is on and the disk check has passed (OD 7). It reports a conversion not finished after seven days.

**Old workers must be fenced.** A worker from an earlier release runs `DELETE … WHERE ctid IN (…)` against the table name. Against a partitioned parent that also matches unrelated rows at the same `ctid` in other partitions (§6). Shipping the safe delete one release earlier does not help an install that skips releases. So the converted tables' prune moves to new queue names, the release that brings conversion removes the old repeatable jobs, and the swap refuses to run while an old-queue job is waiting, delayed or active, checked again under the advisory lock. Whether an old worker that stays up can re-register its schedule is a plan check (§11).

Until the legacy partition is dropped, rows in it past the window are removed by the paced deletes of #14166 aimed at that partition, or kept (OD 4).

### 5.4 Keys, constraints, RLS

- **Primary keys.** Unchanged for v1: both already include `"timestamp"`. Wave 2 tables with `id` keys move to `(id, <time>)`, and anything that looks a row up by `id` alone must carry the time too; that is why they are wave 2.
- **Indexes.** Declared on the parent, so each partition gets its own. `device_metrics_timestamp_brin_idx` is not carried to new partitions: it existed to serve the delete. `device_process_samples` needs no timestamp-led index, and its `(device_id, "timestamp" DESC)` index duplicates a backward scan of the primary key; the plan decides whether to carry it. Every index kept on the parent must match one on the legacy table, or the attach builds it under AX.
- **Inbound foreign keys.** None for v1.
- **Outbound foreign keys** to `devices` and `organizations`: OD 6.
- **RLS.** Policies on the parent apply to queries through the parent. A partition named directly is governed by its own settings (**VERIFIED**, postgresql.org `ddl-inherit`), and new partitions do not inherit them. So one owner-only function, `breeze_converge_timeseries_rls(relation)`, sets `ENABLE` + `FORCE ROW LEVEL SECURITY`, the four `breeze_org_isolation_*` policies and the `breeze_app` grant on the parent and on every partition, and every create path calls it (the `breeze_converge_metric_rollup_rls` model).
- **Contract tests.** (1) `src/__tests__/integration/rls-coverage.integration.test.ts`: its FORCE and per-command policy checks must cover a partitioned parent (`relkind = 'p'`) as well as the partitions that exist at test time (`relkind = 'r'`). (2) A catalog invariant: every partition of a tenant parent has `relrowsecurity`, `relforcerowsecurity`, the `breeze_app` grants, and policies equal to the parent's by command and by expression, not only by name. (3) A behavioural test: create a partition through the ensure function, then as `breeze_app` forge a cross-tenant insert and select against both the parent and the partition by name.

### 5.5 Partition lifecycle

- **Who creates.** `breeze_ensure_timeseries_partition(table, day)`: `SECURITY DEFINER`, owned by the migration role, takes a table from a fixed list and a date (never a relation name), pins `search_path`, converges RLS, and is granted to `breeze_app`. Callers: the migration (today through +14), the worker at start, and an hourly reconcile in `src/jobs/scheduleRegistry.ts` that also checks the days are contiguous.
- **How far ahead.** Fourteen days, so a worker that is down for two weeks costs nothing. The job raises an alarm (Sentry and the system health page) when fewer than three future days exist.
- **If the creator did not run.** There is **no DEFAULT partition** (§3.1). An insert with no partition fails with 23514, the code a CHECK violation also uses. The two are told apart by the constraint name: the missing-partition error carries a table name and no constraint name (`execPartition.c`, 16–18). Any other 23514 is rethrown, except the conversion CHECK by its known name.
  - *Heartbeat* (`device_metrics`): the insert runs in `withDbTransaction` with the catch outside it (tenancy-rls rule). The heartbeat succeeds, the sample is dropped and counted, the alarm fires. Cost: one savepoint per heartbeat, to measure.
  - *Process-sample POST* (`src/routes/agents/processSample.ts:57-65`): a separate request with its own transaction and no catch, so today this would be a 500 that the agent logs after its retries. Same rule: catch outside `withDbAccessContext`, count, alarm, answer 201 so the fleet does not retry a sample that cannot be stored.
  - Neither path runs DDL (OD 5).
- **How a partition is created.** As a standalone table (`CREATE TABLE … (LIKE parent INCLUDING ALL)`) and then `ATTACH PARTITION`, which takes SUE on the parent. `CREATE TABLE … PARTITION OF` takes AX on the parent (**VERIFIED**, postgresql.org `sql-createtable`), which queues every heartbeat insert behind it. The standalone table is built in the private schema and moved in the same transaction as the attach.
- **How drops are scheduled.** A daily job calls `breeze_drop_timeseries_partition(table, day)`, which refuses a partition whose upper bound is after the cutoff (floor enforced in the function, as the rollup and topology functions do). The row-delete job for a converted table stops, except on the legacy partition (OD 4).
- **Three different operations, three lock sets.** They must not be treated as one:

| Operation | When | Parent | `devices`, `organizations` |
|---|---|---|---|
| Drop an **attached** partition | daily retention; the legacy partition | AX (and AX on the partition) | none |
| Drop a **standalone** table that has foreign keys | staging cleanup; after a detach | not involved | AX |
| **Adopt or create** foreign keys by attaching | new day (SRX); legacy table (SRX, then AX) | SUE | SRX or AX |

- **How locks are taken.** One short transaction per attempt: `LOCK TABLE ONLY <parent> … NOWAIT`, then the partition `NOWAIT`, then the drop. On failure the transaction ends and the **job** waits and retries, outside any transaction. `ONLY` matters: `LOCK TABLE` on a parent otherwise locks every partition (**VERIFIED**, postgresql.org `sql-lock`). The existing `breeze_metric_rollup_lock_nowait` is not reused as is: it sleeps and retries inside its caller's transaction and does not use `ONLY`. `lock_timeout` is not the tool either: it applies to each acquisition separately (`src/db/lockTimeout.ts:69-78`) and it queues, which stalls the inserts behind it.
- **Will a drop ever get the lock?** A `NOWAIT` AX succeeds only at an instant when no open transaction has touched the table. If heartbeats held their transaction for a time *t* after the insert and arrived independently, the chance per attempt would be e^(−rate × *t*). At 167 inserts a second and one attempt a second for a day, *t* = 10 ms gives thousands of chances, 50 ms about 20, 100 ms effectively none (**INFERRED**; real arrivals are not independent, and night load is lower). So this is measured before it is trusted. **The trigger: if attached drops do not complete within 24 hours under sustained representative load, OD 5 reopens** with a prototype of `DETACH PARTITION CONCURRENTLY`. That needs a privileged connection outside a transaction, takes SRX on the referenced tables, leaves a standalone table whose drop needs AX on them, and needs recovery for an interrupted detach.
- **Creating a day has the same question** with SRX on `devices`, which every in-flight heartbeat blocks from its device update onward. Fourteen days of premake give it fourteen days of attempts. Overdue creates and drops are both reported.

### 5.6 Readers

After conversion a query with no time bound plans against every partition. Counts from a full sweep of `src/` (nothing under `ee/` reads these tables).

`device_metrics`: 13 bounded, 8 latest-N with no lower bound, 2 bounded only when an optional date is passed. To fix before conversion:

- Latest-N: `src/routes/devices/core.ts:1240`, `src/services/deviceListQuery/rows.ts:107`, `src/services/deviceListQuery/sort.ts:85`, `src/services/filterEngine.ts:529` (correlated per device: the expensive ones), `src/routes/devices/diagnose.ts:104`, `src/services/aiToolsDevice.ts:349`, `src/services/alertConditions/utils.ts:96`, `src/routes/reports/data.ts:702`.
- Optional bound: `src/routes/reports/data.ts:689`, `src/services/reportGenerationService.ts:742`.

`device_process_samples`: 3 bounded; 2 with an upper bound only (`src/routes/devices/processSamples.ts:48`, `src/services/aiToolsDeviceInventory.ts:278`); 2 existence checks by device (`processSamples.ts:64`, `aiToolsDeviceInventory.ts:286`).

One more reader covers both tables: `src/services/outcomeProbes.ts:174-186` picks the table at run time and is bounded on both sides. A source scan by table name misses it, so the guard below must handle it.

**The fix needs both bounds.** A lower bound alone keeps today and the 14 premade days. Readers add `"timestamp" < now + 1 day` or equivalent.

**A lookback changes answers, and that is a product choice per reader.** Today "latest" means the newest row of any age. `filterEngine.ts:527-530` filters devices on it, so with a one-day lookback a device offline for two days stops matching a CPU or disk filter it matches today. Proposed: filters, sort and the device list keep today's meaning, bounded to the retention window (that prunes only the future days); diagnose and alert readers take a short lookback where their use is "now". For the first group an ordered scan from the newest partition can stop at the first row, so online devices stay cheap and long-offline devices probe every day (**INFERRED**). If the lab shows those readers regressing, the answer is a maintained latest-value table, a separate decision.

Prepared statements matter too: a generic plan prunes at run time, not at plan time, which is why the rollup reader is already excluded from automatic preparation (`src/routes/devices/metrics.ts:79-80`). The same exclusion is evaluated for these readers.

A contract test holds the line: it fails on a new query against a partitioned table with no predicate on its key, with an allowlist that carries a reason per entry.

Rollup readers (`src/services/metricRollups.ts:309`, `:339`, `:483`) are already bounded by `[from, to)`.

## 6. Tenancy & data model impact

- **No new table and no new column.** The parents keep their names, so their entries in `CORE_ORG_CASCADE_DELETE_ORDER` (`src/services/tenantCascade.ts`), `REPOINT_TABLES` (`src/services/orgMergeRegistry.ts`), `CORE_TENANT_EXPORT_POLICY` (`src/services/tenantExportPolicyRegistry.ts`), `CORE_DEVICE_CASCADE_DELETE_TABLES` and `CORE_DEVICE_ORG_DENORMALIZED_TABLES` stay as they are. Partitions are runtime relations and are not registered (the `topology_interface_samples` model, `tenantCascade.ts:1201`). The attached legacy partition needs no entry either: the completeness test excludes every relation that inherits (`tenantCascade.integration.test.ts:63-80`).
- **Org cascade delete** (`DELETE … WHERE org_id = $1`), **org merge** (`UPDATE … SET org_id`), **device delete** (`WHERE device_id = $1`) and **tenant export** (`SELECT … WHERE org_id = $1`) run through the parent and visit every partition. They are correct unchanged while the legacy table is attached. Each is a per-partition index scan: 45 probes where there was one. The org-delete on `device_metrics` at target size is a large unbatched delete today and stays one; batching it is separate work.
- **Device org move.** `breeze_device_child_orgid_tables()` (`M/2027-02-19-100000-backup-seed-series.sql:129`) lists `relkind = 'r'` relations with `device_id` and `org_id`. After conversion it would skip the parent and list every partition, turning two updates into about fifty. It must return a partitioned parent once and skip its partitions, in the same migration that installs the conversion functions. `breeze_policy_predicate_canary_tables()` (`M/2027-02-19-120000-…`) names `public.device_metrics` and needs the `pg_inherits` walk it already does for `metric_rollups`.
- **Retention helper.** `pruneInCtidBatches` matches on `ctid` alone, and a `ctid` is unique only within one partition. Any batched delete that keeps running against a partitioned table (the legacy partition under OD 4) must name that partition, or match on `(tableoid, ctid)` as `src/services/topology/interfaceRetention.ts:109-111` does.
- **Drizzle.** The schema stays a plain `pgTable` (as `metric_rollups` does). `pnpm db:check-drift` compares migration file names with the ledger only (`scripts/check-drift.ts:162-172`), so it neither blocks nor verifies the new shape; the integration tests must.
- **Row movement.** v1 tables are never updated on the key. Wave 2's `service_process_check_results` update that sets `timestamp = now` would move a row between partitions; it should carry the old timestamp in its predicate.

## 7. Out of scope

- A separate metrics database, multi-host Postgres, read replicas.
- Compression of any kind, and changing the raw or rollup retention windows, the rollup series, or the width of `interface_stats`. These are the companion levers of §3.2 and should be decided alongside this work, not inside it.
- Replacing `metric_rollups`, its jobs, or any retention job other than the two v1 prunes.
- Batching the org-cascade delete or the tenant export read.
- Per-org retention for raw metrics.
- Removing `M/optional/timescaledb-setup.sql` and the legacy `time_series_metrics` table (worth a separate cleanup issue).

## 8. Open Decisions

1. **Which engine.**
   - A. Native partitioning with our own lifecycle functions and job. No new dependency, stock image, works on managed Postgres, two precedents in the repo. We own the lifecycle code.
   - B. pg_partman. Less code; non-stock image for every self-hoster; RLS on children still ours.
   - C. TimescaleDB. Compression is refused on RLS tables; policies and aggregates sit under the Timescale Licence and are missing on most managed services; image and restore procedure change.
   - **Recommend A.** The one feature that would justify an add-on at 0.5 TB is unavailable under our RLS contract.

2. **Tables in v1.**
   - A. `device_metrics` and `device_process_samples`; wave 2 for the four in §5.1.
   - B. Add `service_process_check_results` to v1. It may be the largest by rows, but needs a PK change, an update-path change and 16 reader fixes first.
   - **Recommend A,** with wave 2 planned in the same feature so the functions are written for a list of tables from the start.

3. **Conversion strategy and where it runs.**
   - A. Legacy-partition attach with the CHECK validated on the live table, hardened as in §5.3: prebuild first, private staging, a defined restart action for every committed state, recovery before readiness. History stays complete throughout. Cost: a write deadline while in S2 or S3.
   - B. Dual-write and swap without backfill: no CHECK and no validation read, but 7 to 30 days of dual writes.
   - C. Rename and read through a view until the old table ages out.
   - D. Rename first, validate the retired table, then attach it. No deadline on writes. But history is invisible until the attach, for as long as an interruption lasts, and the rollup job re-reads only the last 15 minutes (`src/jobs/metricRollups.ts:14`), overwriting good buckets with partial ones.
   - E. D plus a temporary `security_invoker` `UNION ALL` view over both tables. No deadline and no hidden history; the invoker's RLS applies to both tables (**VERIFIED**, postgresql.org `sql-createview`). But such a view is read-only without `INSTEAD OF` triggers, so writes, org delete, org merge, device move and export all need routing to two tables while it exists.
   - **Recommend A, hardened.** E is the fallback if crash testing shows that recovery or CHECK removal cannot be relied on under contention.

4. **The legacy partition until it is dropped.**
   - A. Keep paced deletes (#14166) on it, naming the partition. The window is honoured; today's delete cost continues for up to one window; the disk peak is unchanged because the file does not shrink.
   - B. Stop deleting. Immediate relief; a row may live up to twice the window, once.
   - C. An operator switch to drop the legacy partition early. Returns the disk at once and avoids the 2× peak; raw history older than the cutover is gone (rollups remain).
   - **Recommend A as the default, with B and C as operator switches.** A retention window is a stated promise; an operator short of disk needs C. The advisor agrees on A.

5. **Missing-partition behaviour and the drop mechanism. NEEDS MEASUREMENT.**
   - A. No default partition; 14 days premade; hourly reconcile; alarm at three; a missing partition drops the sample, not the request; no DDL on the request path; attached `DROP` with single `NOWAIT` attempts in short transactions, retried outside them.
   - B. As A, and the request path calls the ensure function once on a missing partition.
   - C. A default partition as the safety net, accepting the drain procedure.
   - D. As A, but drops by `DETACH PARTITION CONCURRENTLY` (§5.5 lists what that needs).
   - **Recommend A, provisionally.** B, C: rejected (a lock request from every heartbeat at once; the drain history). Trigger for D: attached drops not completing within 24 hours under sustained representative load.

6. **Foreign keys from the partitioned tables to `devices` and `organizations`.**
   - A. Keep, with today's actions. The daily drop is not affected (§5.5). Creating a day needs SRX and the one-time swap needs AX on `devices` and `organizations`, and every insert pays two lookups.
   - B. Drop on the partitioned parents. Removes the create and swap coupling and the lookups; it does not make drops easier. An insert racing a device or org deletion could leave rows that live until retention removes them; deletion paths already delete these tables explicitly by `device_id` and `org_id`.
   - **Recommend A for v1.** Reopen if the lab shows the swap or day creation cannot get its locks. It changes a tenancy guarantee and should not ride in on a performance feature unmeasured.

7. **Rollout.**
   - A. No switch: the worker converts automatically.
   - B. An operator switch that only controls conversion, default **off** at first. The code works with either shape.
   - C. As B, default on.
   - **Recommend B.** Conversion starts only with the switch on and a passed disk-headroom check. The job computes the need (current size of the table and its indexes, plus 20%). Postgres does not report free disk to an ordinary role and the worker may not share a host with it, so the operator confirms the free space in a second setting, and the job refuses when it is short. Moving the default to on is a later decision, after hosted and volunteer self-hosters have converted cleanly. Fresh installs are partitioned from the start either way.

## 9. Test & rollout notes

**Measure before building (perf lab).** Two profiles: 2,000 agents on a single host (the simulator profile from the scaling program), and a simulated 10,000-agent data set (rows generated to the §3.2 sizes; the simulator drives insert load), with sustained writes, long reads and idle transactions running together.

- Today, on both: size of each v1 table; time, WAL bytes and buffer reads per 10,000-row delete batch; `EXPLAIN (ANALYZE, BUFFERS)` of the process-sample batch; insert p95; device-list p95; actual WAL per day; `metric_rollups` size and rows per bucket.
- Prototype, on both: peak disk across one retention window; `VALIDATE CONSTRAINT` duration and its effect on insert p95; swap duration; a lock trace (`pg_locks`) of attach, create and drop on Postgres 16, 17 and 18, including locks on `devices` and `organizations`; hours to complete an attached drop and a day creation under sustained load with 30 idle-in-transaction sessions; how long a heartbeat transaction stays open after the insert; p99.9 and maximum heartbeat and login latency, and pool wait, during every phase; the per-heartbeat savepoint cost; plan time of the readers in §5.6 at 45 and 380 partitions, generic and custom plans.

**Success criteria.**

- Retention of a v1 table takes under one second of database time a day, writes no row WAL, and completes within 24 hours of the day falling due.
- Disk for a dropped day is returned to the filesystem within the day.
- No held-connection warning from a v1 retention job in a 10-minute busy window at either profile.
- Insert p95 and device-list p95 no worse than baseline at either profile (within run-to-run noise).
- Zero `40P01` and zero failed heartbeats attributable to partition maintenance over a 24-hour soak.

**Tests.** The three RLS contract tests in §5.4, plus, against real Postgres:

- *Conversion.* A crash after every committed state in §5.3 and inside each phase, then a restart with conversion on and with it off; API and worker boot in every state with a built-in extension enabled; clock past `C`; CHECK removal under contention; recovery racing the swap; fresh-install shape; re-run is a no-op.
- *Ingest.* Missing partition on the heartbeat and on the process-sample POST; an unrelated 23514 still fails.
- *Mixed versions.* A worker from the previous release, and one from before the safe delete, running across the conversion: no row outside the expired range is deleted, and the swap refuses while an old-queue job exists.
- *Tenant lifecycle.* Device org move, org delete, org merge, device delete and export round trip on a converted table with the legacy partition attached and after it is dropped.
- *Restore.* `scripts/backup.sh` and `restore.sh` on a converted database, and on one in S1 to S3. The script's own check counts devices only (`scripts/restore.sh:247-257`), so the test compares partitions, row counts, RLS, policies and grants. A backup older than 14 days has no current partition: the API-start ensure must create them before ingest is accepted.
- *Replication.* Logical replication does not carry DDL, so a subscriber needs partitions created and dropped on its side; on a physical standby, replaying the AX of a drop can cancel long reads. Documented for operators; a standby is checked once by hand.

All on 16; migration smoke on 18; the scheduled 17 and 18 suites pick up the rest. The cascade and export suites run only under Integration Tests.

**Version floor.** Postgres 16 (`apps/docs/src/content/docs/deploy/production.mdx`, `.github/scripts/postgres-versions.json`: 16 default, 17 and 18 supported). Everything used exists since 12: declarative partitioning, unique indexes and foreign keys on partitioned tables, `ATTACH` with `SHARE UPDATE EXCLUSIVE`, constraint-based scan skipping. Nothing is version-gated. `DETACH … CONCURRENTLY` (14+) appears only in OD 5 option D. `security_invoker` views (15+) appear only in OD 3 option E. `SPLIT`/`MERGE PARTITION` are not used and are not in any supported release (**UNVERIFIED** for 19).

**Rollout.** (1) Reader bounds (§5.6) and the partition-safe delete: both correct on unpartitioned tables. (2) Functions, lifecycle job, recovery and the conversion job, with the switch off; hosted turns it on first. (3) Self-hosters opt in. (4) A later decision on the default. Release notes tell self-hosters: nothing changes until you turn it on; **have free disk of at least the current size of each table plus 20%, held until its legacy partition is dropped, one retention window later**; expect one sequential read of each table (minutes per 10 GB on ordinary disks, **INFERRED**) and a short swap; where to see progress; how to drop the legacy partition early; and what to run before rolling back to an older image (§5.3).

## 10. Advisor quorum

Two independent passes (Codex, read-only, `xhigh`). Pass 1 saw the brief before the spec was finished. Pass 2 reviewed the finished spec. Both read code and Postgres source; neither ran a lock or load test. Pass 2's claims were checked against the code, the Postgres 16–18 source and the documentation before being used.

| | Pass 1 | Pass 2 | This spec |
|---|---|---|---|
| OD 1 engine | Native | Native; continuous aggregates are refused under RLS too | Native |
| OD 2 tables | Two, daily | Same | Same |
| OD 3 conversion | A, or rename-first where recovery cannot be guaranteed | A, hardened; rename-first hides history and can damage rollups; adds option E | A, hardened; E as fallback |
| OD 4 legacy rows | Keep paced deletes | Same | Same |
| OD 5 lifecycle | Direct drop, `NOWAIT` with occasional short queued attempts; no request-path DDL | `NOWAIT` only, one short transaction per attempt; needs measurement | As pass 2 |
| OD 6 foreign keys | Keep: deletes alone leave insert races | Keep: attached drops do not touch the referenced tables | Keep |
| OD 7 rollout | Not asked | Switch, default off, disk check first | As pass 2 |
| Next size limit | Raw payload width | Measure rollups first | Rollups (§3.2) |

Where the passes differ, pass 2 is followed, with one exception: recovery of a CHECK in its last hour may queue briefly for its lock (§5.3).

This spec adds two points neither pass made: the estimate in §5.5 of how often a `NOWAIT` lock can succeed, and that creating a day faces the same contention on `devices`.

## 11. What was not checked

- No measurement was run. Every size and rate in §3.2 and the lock-chance estimate in §5.5 is arithmetic. Peak insert rate, process-sample row size, WAL volume and current rollup row size are assumptions to replace with lab numbers.
- Lock modes in §5.3 and §5.5 were read in documentation and source on 16, 17 and 18, not traced.
- That `ATTACH` adopts the legacy table's indexes and foreign keys without a build or a scan: the source links a matching, validated foreign key with the same actions; the whole path was not run.
- Whether an old worker that stays up can re-create its repeatable job after the new release removes it, and whether the agent's retry settings cover a 500 on the process-sample POST.
- Whether the migration role may create the staging schema on every supported managed service (the rollup migration only warns when it cannot).
- Row size and volume of `agent_health_observations`, `agent_logs`, `snmp_metrics`; average watches per device for `service_process_check_results` since its dedup window.
- Wave 2 readers were counted, not designed.
- Vendor facts in §4 were read from vendor documentation and source by a research pass on 2026-12-15 and not re-read line by line: TimescaleDB editions (tigerdata.com `timescaledb-editions`), the Timescale Licence text (`tsl/LICENSE-TIMESCALE` in the TimescaleDB repository), the row-security refusal (`tsl/src/compression/create.c`), dump and restore (`logical-backup`), managed-service extension lists (each provider's extensions page), pg_partman (`doc/pg_partman.md`, `doc/pg_partman_howto.md`). **UNVERIFIED:** the edition offered by the managed service hosted uses; behaviour of RLS when a role queries a TimescaleDB chunk directly; whether `create_hypertable` may run inside a transaction; the vendor's insert-rate and query claims.
- The licence reading in §4.2 is not legal advice.
