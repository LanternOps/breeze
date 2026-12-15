---
title: Partition the raw time-series tables by time
tracking_issue: LanternOps/breeze#14168
status: draft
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
| Self-hosters | Retention stops competing with the API for disk. Disk used by raw metrics tracks the retention window. One background conversion per table after upgrade, reported in the logs and the system health page, which needs temporary free disk (§5.3). No tenant setting; at most operator env switches (OD 4, OD 7). |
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
- **VERIFIED (code).** Both v1 tables have primary key `(device_id, "timestamp")`, plain `INSERT` writers stamped with server time (`src/routes/agents/heartbeat.ts:2104-2132`, `src/routes/agents/processSample.ts:48`), one global retention cutoff, foreign keys to `devices(id)` and `organizations(id)`, and no table referencing them (`src/db/schema/devices.ts:711-755`).
- **VERIFIED (#10829, `M/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql`).** Partition maintenance on `metric_rollups` deadlocked live agent requests because DDL on tables with foreign keys needed locks on `devices` and `organizations`. The fix was all-or-nothing `NOWAIT` locking with retries.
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
- **Drop cost.** A catalog change plus file unlinks for an 18–21 GB day. No WAL for the rows, no vacuum.
- **Autovacuum.** Partitions are insert-only, so they see insert-triggered vacuum and one freeze pass, not delete cleanup. Autovacuum does not analyze a partitioned parent; the lifecycle job runs `ANALYZE` on the parent (the `M/2026-12-23-120000-metric-rollups-analyze-freshness.sql` precedent).

**Where it stops scaling.** Partitioning fixes retention cost. It does not shrink the data: 0.5–0.6 TB of raw `device_metrics` on one Postgres at 10,000 agents is the next limit, in backup time, restore time and WAL volume (about 20 GB a day). The levers are, in order: a shorter default raw window at scale (charts older than a day are served from the 5-minute rollups, kept 90 days), the width of `interface_stats` and `custom_metrics`, and then a separate metrics database. The design keeps that last move open (no table references the v1 tables; OD 6 asks whether to drop their outbound foreign keys too). Multi-host and a separate metrics database are out of scope here and are not blocked by it.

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
| Packaging | Stock `pgvector/pgvector` image | Not in the stock image. Needs a custom image or an apt install; the background worker needs `shared_preload_libraries` and a restart, or we call its maintenance from our worker | Different image, `shared_preload_libraries`, restart. The vendor's light image is Alpine; our data directories are Debian/glibc, and a libc change under an existing data directory risks text-index corruption without a reindex |
| Managed Postgres | Everywhere | Widely offered | Absent on several large services. Where offered it is mostly the Apache-2 edition: no compression, no policies |
| Postgres 16–18 | Yes | Yes | Yes (current release) |
| Forced RLS | Works through the parent. A partition queried directly needs its own RLS, which our convergence function applies (§5.4) | Children do not get privileges by default and its docs do not cover RLS on children. We would still run our own convergence | Row-store hypertables work. **Compression is refused on a table with row security**, and RLS is not supported on columnstore chunks |
| Foreign keys | Supported; lock coupling is the known hazard (§5.5) | Same as native | Hypertable to regular table supported; its `migrate_data` conversion "can run into deadlock if foreign key constraints exist" |
| `pg_dump` / restore | Unchanged | Unchanged for data; config tables restore with the extension | Requires `timescaledb_pre_restore()` / `post_restore()`, the same extension version on both sides, no parallel restore |
| Auto-migrate | Plain SQL in our files | `CREATE EXTENSION` must succeed on every install | Same, plus the preload |
| What it replaces | Nothing; adds to two existing precedents | The ensure/drop functions we already wrote twice | Could replace `metric_rollups` and its jobs with continuous aggregates, but only with the community edition, so not on most managed services |
| Claimed benefit | — | Less lifecycle code | "More than 90%" compression (vendor claim). **Not available to us under RLS**, so not measurable in the perf lab without removing RLS from the table |
| Exit cost | None | Drop the extension; partitions are plain Postgres | Hypertables must be copied back to plain tables; "converting back requires recreating the table" (our own `optional/README.md`) |

**Against the 10,000-agent numbers.** The size argument for an add-on is compression: 0.5–0.6 TB could become 50–60 GB. With forced RLS on every tenant table that feature is closed to us in TimescaleDB, and on most managed services it is not offered at all. What remains of option 3 is chunking and `drop_chunks`, which native partitioning already gives. Option 2 saves a small amount of code we have already written and tested, and costs a non-stock image for every self-hoster. Compression changes the answer only if raw metrics move to a store outside the tenant-RLS contract, which is the separate-metrics-database question in §3.2, not this feature.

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

A plain table cannot be turned into a partitioned one in place. Three ways to get there:

| | (a) New table, dual-write, backfill, swap | (b) Attach the existing table as one legacy partition | (c) Rename, start empty, read through a view |
|---|---|---|---|
| Lock | Short `ACCESS EXCLUSIVE` at swap | Short `ACCESS EXCLUSIVE` on the old table at swap, and attaching a table that already has matching foreign keys can need `ACCESS EXCLUSIVE` on `devices` and `organizations` for the same moment (read from Postgres source by the advisor, not traced); before it, one `VALIDATE CONSTRAINT` (`SHARE UPDATE EXCLUSIVE`, a full sequential read, inserts continue) | Short `ACCESS EXCLUSIVE` at rename |
| Extra disk at swap | None yet | None | None |
| Peak disk | About 2× the table, until the old table is dropped | About 2×, just before the legacy partition is dropped: its file does not shrink as rows are deleted, while new partitions grow to a full window | About 2×, same reason |
| Extra IO | Backfill rewrites every row and its WAL: the same pressure this feature removes | One sequential read of the table | None |
| Interrupted | Two tables, a backfill cursor to resume | Each step is one transaction: either the old shape with a leftover CHECK constraint, or the new shape | Old or new |
| Rollback | Drop the new table before swap; after swap, reverse-sync or a copy | Before swap: drop the CHECK. After swap: detach the legacy table and rename it back (new-day partitions would need copying in) | Rename back; rows written since would need copying |
| Readers | Unchanged | Unchanged: same name, same columns | Every reader moves to the view, then back |
| History | In daily partitions at once | In one legacy partition until it ages out | Behind the view until it ages out |

**Proposed: (b).** It is the only one with no rewrite and no reader churn. No strategy avoids the disk peak: the old heap keeps its size until it is dropped whole, so an install needs free disk about equal to the table's current size for one retention window (7 days for process samples, 30 for metrics), unless the operator drops the legacy partition early (OD 4). Steps, per table:

1. **Prepare.** Choose a cutover `C` (a UTC midnight two to three days ahead). `ALTER TABLE … ADD CONSTRAINT … CHECK ("timestamp" < C) NOT VALID`, then `VALIDATE CONSTRAINT` in its own transaction.
2. **Prebuild.** Create the partitioned parent under a staging name with the same columns, PK, indexes, policies and grants, and its daily partitions from `C` on. Check against the catalog that the legacy table's PK index and validated foreign keys match the parent's exactly; a mismatch would make the attach rebuild or scan under a strong lock, so the job stops and reports instead.
3. **Swap.** One short transaction, with every lock taken up front, all-or-nothing, `NOWAIT` with retries (`devices`, `organizations`, the table): rename the table to `<table>_legacy`, rename the parent to the original name, `ATTACH PARTITION <table>_legacy FOR VALUES FROM (MINVALUE) TO (C)`. The validated CHECK lets Postgres skip the scan.
4. **Age out.** At `C` + retention the legacy partition is dropped whole.

Where it runs:

- **Auto-migrate** only installs the functions, and converts in place when the table is empty (judged by `pg_relation_size`, the `metric_rollups` precedent), so fresh installs are partitioned from the first boot. It never scans or rewrites. A migration that read 0.5 TB would hold API boot for as long as that took (`src/db/autoMigrate.ts` sets no timeout and a failure exits).
- **A worker maintenance job** runs prepare, prebuild and swap for populated tables through `SECURITY DEFINER` functions, as the rollup compaction does. It is resumable from catalog state (constraint present? validated? parent partitioned?), takes its locks all-or-nothing with a short wait (§5.5), retries, and reports a conversion that has not completed after seven days.

Known hazard of (b): a validated `CHECK ("timestamp" < C)` on the live table makes inserts fail once the clock passes `C` if the swap has not run. Guards: validation has a timeout well short of `C`; the job re-plans (drops the constraint) when the swap has not happened by `C` minus 12 hours; and a watchdog outside the converting worker (the API, at start and on a timer) does the same. OD 3 carries the advisor's alternative that removes the deadline.

A second hazard: an older worker still running the `ctid`-only delete against the parent after the swap (§6). The partition-safe delete therefore ships one release before any conversion can start.

Until the legacy partition is dropped, the retention window for rows in it is either kept by continuing the paced deletes of #14166 on that partition, or relaxed (OD 4).

### 5.4 Keys, constraints, RLS

- **Primary keys.** Unchanged for v1: both already include `"timestamp"`. Wave 2 tables with `id` keys move to `(id, <time>)`, and anything that looks a row up by `id` alone must carry the time too; that is why they are wave 2.
- **Indexes.** Declared on the parent, so each partition gets its own. `device_metrics_timestamp_brin_idx` is not carried to new partitions: it existed to serve the delete. `device_process_samples` needs no timestamp-led index.
- **Inbound foreign keys.** None for v1.
- **Outbound foreign keys** to `devices` and `organizations`: OD 6.
- **RLS.** Policies on the parent apply to queries through the parent. A partition named directly is governed by its own settings (**VERIFIED**, postgresql.org `ddl-inherit`), and new partitions do not inherit them. So one owner-only function, `breeze_converge_timeseries_rls(relation)`, sets `ENABLE` + `FORCE ROW LEVEL SECURITY`, the four `breeze_org_isolation_*` policies and the `breeze_app` grant on the parent and on every partition, and every create path calls it (the `breeze_converge_metric_rollup_rls` model).
- **Contract tests.** (1) `src/__tests__/integration/rls-coverage.integration.test.ts`: its FORCE and per-command policy checks must cover a partitioned parent (`relkind = 'p'`) as well as the partitions that exist at test time (`relkind = 'r'`). (2) A catalog invariant: every partition of a tenant parent has `relrowsecurity`, `relforcerowsecurity` and the parent's policy set. (3) A behavioural test: create a partition through the ensure function, then as `breeze_app` forge a cross-tenant insert and select against both the parent and the partition by name.

### 5.5 Partition lifecycle

- **Who creates.** `breeze_ensure_timeseries_partition(table, day)`: `SECURITY DEFINER`, owned by the migration role, takes a table from a fixed list and a date (never a relation name), pins `search_path`, converges RLS, and is granted to `breeze_app`. Callers: the migration (today through +14), the worker at start, and an hourly reconcile in `src/jobs/scheduleRegistry.ts` that also checks the days are contiguous.
- **How far ahead.** Fourteen days, so a worker that is down for two weeks costs nothing. The job raises an alarm (Sentry and the system health page) when fewer than three future days exist.
- **If the creator did not run.** There is **no DEFAULT partition** (§3.1: it blocks creation of its range and makes every creation scan it). An insert with no partition fails with 23514. Because the metrics insert sits inside the heartbeat transaction, a bare failure would fail heartbeats, so the metrics insert runs in `withDbTransaction` with the catch outside it (tenancy-rls rule): the heartbeat succeeds, the sample is dropped and counted, and the alarm fires. Whether the request path may also call ensure is OD 5.
- **How a partition is created.** As a standalone table (`CREATE TABLE … (LIKE parent INCLUDING ALL)`) and then `ATTACH PARTITION`, which takes `SHARE UPDATE EXCLUSIVE` on the parent. `CREATE TABLE … PARTITION OF` takes `ACCESS EXCLUSIVE` on the parent (**VERIFIED**, postgresql.org `sql-createtable`), which queues every heartbeat insert behind it.
- **How drops are scheduled.** A daily job calls `breeze_drop_timeseries_partition(table, day)`, which refuses a partition whose upper bound is after the cutoff (floor enforced in the function, as the rollup and topology functions do). The row-delete job for a converted table stops, except on the legacy partition (OD 4).
- **What the drop lock means.** `DROP TABLE` of an attached partition takes `ACCESS EXCLUSIVE` on the parent. It conflicts with the `ROW EXCLUSIVE` every in-flight heartbeat transaction holds, and while it waits, every new insert waits behind it. So the function waits at most about 250 ms, gives up and retries later (the `breeze_metric_rollup_lock_nowait` pattern with a bounded wait). On a saturated host a gap may be rare; a drop that has not succeeded for 24 hours is reported. `DETACH PARTITION CONCURRENTLY` avoids the parent lock but cannot run inside a function or a transaction, so `breeze_app` cannot issue it (OD 5).
- **Locks on `devices` and `organizations`.** With foreign keys kept, attach and create need a lock on the referenced tables; the functions take every lock they need up front, all-or-nothing, in one fixed order. Which lock each step takes on Postgres 16, 17 and 18 is a lab measurement (§9), because #10829 was exactly this.

### 5.6 Readers

After conversion a query with no time bound visits every partition. Counts from a full sweep of `src/` (nothing under `ee/` reads these tables).

`device_metrics`: 13 bounded, 8 latest-N with no lower bound, 2 bounded only when an optional date is passed. To fix before conversion:

- Latest-N: `src/routes/devices/core.ts:1240`, `src/services/deviceListQuery/rows.ts:107`, `src/services/deviceListQuery/sort.ts:85`, `src/services/filterEngine.ts:529` (correlated per device: the expensive ones), `src/routes/devices/diagnose.ts:104`, `src/services/aiToolsDevice.ts:349`, `src/services/alertConditions/utils.ts:96`, `src/routes/reports/data.ts:702`.
- Optional bound: `src/routes/reports/data.ts:689`, `src/services/reportGenerationService.ts:742`.

`device_process_samples`: 3 bounded; 2 with an upper bound only (`src/routes/devices/processSamples.ts:48`, `src/services/aiToolsDeviceInventory.ts:278`); 2 existence checks by device (`processSamples.ts:64`, `aiToolsDeviceInventory.ts:286`).

The fix is a lower bound: "latest" means latest within a stated lookback (one day for list and sort, the retention window for existence checks). A device silent for longer than the lookback shows no latest metric, which matches what the list means by "current". A contract test holds the line: a source scan that fails on a new query against a partitioned table with no predicate on its key, with an allowlist that carries a reason per entry.

Rollup readers (`src/services/metricRollups.ts:309`, `:339`, `:483`) are already bounded by `[from, to)`.

## 6. Tenancy & data model impact

- **No new table and no new column.** The parents keep their names, so their entries in `CORE_ORG_CASCADE_DELETE_ORDER` (`src/services/tenantCascade.ts`), `REPOINT_TABLES` (`src/services/orgMergeRegistry.ts`), `CORE_TENANT_EXPORT_POLICY` (`src/services/tenantExportPolicyRegistry.ts`), `CORE_DEVICE_CASCADE_DELETE_TABLES` and `CORE_DEVICE_ORG_DENORMALIZED_TABLES` stay as they are. Partitions are runtime relations and are not registered (the `topology_interface_samples` model, `tenantCascade.ts:1201`). The legacy partition is named by a fixed suffix; whether the cascade-completeness tests need it listed, as `metric_rollups_default` is, is a plan check.
- **Org cascade delete** (`DELETE … WHERE org_id = $1`), **org merge** (`UPDATE … SET org_id`), **device delete** (`WHERE device_id = $1`) and **tenant export** (`SELECT … WHERE org_id = $1`) run through the parent and visit every partition. They are correct unchanged. Each is a per-partition index scan: 45 probes where there was one. The org-delete on `device_metrics` at target size is a large unbatched delete today and stays one; batching it is separate work.
- **Device org move.** `breeze_device_child_orgid_tables()` (`M/2027-02-19-100000-backup-seed-series.sql:129`) lists `relkind = 'r'` relations with `device_id` and `org_id`. After conversion it would skip the parent and list every partition, turning two updates into about fifty. It must return a partitioned parent once and skip its partitions. `breeze_policy_predicate_canary_tables()` (`M/2027-02-19-120000-…`) names `public.device_metrics` and needs the `pg_inherits` walk it already does for `metric_rollups`.
- **Retention helper.** `pruneInCtidBatches` matches on `ctid` alone, and a `ctid` is unique only within one partition. Any batched delete that keeps running against a partitioned table (the legacy partition under OD 4) must name that partition, not the parent.
- **Drizzle.** The schema stays a plain `pgTable` (as `metric_rollups` does); `pnpm db:check-drift` must accept the partitioned shape. Plan check.
- **Row movement.** v1 tables are never updated on the key. Wave 2's `service_process_check_results` update that sets `timestamp = now` would move a row between partitions; it should carry the old timestamp in its predicate.

## 7. Out of scope

- A separate metrics database, multi-host Postgres, read replicas.
- Compression of any kind, and changing the default raw retention window or the width of `interface_stats` (named in §3.2 as the next levers; each needs its own decision).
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
   - A. (b) legacy-partition attach with the CHECK validated on the live table, run by a resumable worker job; the migration converts only empty tables.
   - B. (a) dual-write and swap without backfill: no CHECK and no validation read, but 7 to 30 days of dual writes.
   - C. (c) rename and view.
   - D. Advisor's alternative: rename the old table away first, so new rows go to the partitioned table at once; validate the CHECK on the retired table with no deadline; then attach it. No constraint ever sits on a table taking writes. For the length of the validation read, raw history is not visible through the parent, so charts on raw data, alert conditions that look back over recent minutes and the rollup of the buckets in flight see a short window.
   - **Recommend A,** with the three guards in §5.3. Both advisors choose (b). They differ on the deadline: the advisor rates a stranded CHECK the most likely cause of an ingest outage and would use D where recovery cannot be guaranteed; this spec prefers A because D makes readers wrong for a while on every install. If the lab shows validation at target size taking hours, D becomes the better default.

4. **The legacy partition until it is dropped.**
   - A. Keep paced deletes (#14166) on it, naming the partition. The window is honoured; today's delete cost continues for up to one window; the disk peak is unchanged because the file does not shrink.
   - B. Stop deleting. Immediate relief; a row may live up to twice the window, once.
   - C. An operator switch to drop the legacy partition early. Returns the disk at once and avoids the 2× peak; raw history older than the cutover is gone (rollups remain).
   - **Recommend A as the default, with B and C as operator switches.** A retention window is a stated promise; an operator short of disk needs C. The advisor agrees on A.

5. **Missing-partition behaviour and the drop mechanism.**
   - A. No default partition; 14 days premade; hourly reconcile; alarm at three; a missing partition drops the sample, not the heartbeat; the request path never runs DDL; drops are `DROP TABLE` with a 250 ms lock wait and retries.
   - B. As A, and the request path calls the ensure function once on a missing partition, then retries.
   - C. A default partition as the safety net, accepting the drain procedure.
   - D. Drops by `DETACH PARTITION CONCURRENTLY`, which needs a maintenance connection with owner rights that the worker does not have today, and recovery for an interrupted detach.
   - **Recommend A.** This spec first proposed B; the advisor rejected DDL on the request path (a lock request from every heartbeat at once), and this spec now agrees. Both rate drop starvation on a saturated host as real: bound idle transactions, report overdue partitions, and revisit D only if the lab shows drops starving at the 10,000-agent profile.

6. **Foreign keys from the partitioned tables to `devices` and `organizations`.**
   - A. Keep. Same guarantees as today; partition DDL stays coupled to locks on the two hottest tables, and every insert pays two lookups.
   - B. Drop on the partitioned parents. Removes the #10829 coupling and the lookups, and keeps a later metrics database possible. An insert racing a device or org deletion could leave rows that live until retention removes them; deletion paths already delete these tables explicitly by `device_id` and `org_id`.
   - **Recommend A for v1,** and decide B on the lab lock trace. It changes a tenancy guarantee and should not ride in on a performance feature unmeasured.

7. **Rollout.**
   - A. One-way, no switch: functions ship in a release; the worker converts automatically, hosted first by one release.
   - B. An operator switch (`TIMESERIES_PARTITIONING=off|auto`, default `auto`) that only defers the conversion job; shape-agnostic code either way.
   - **Recommend B.** The code does not branch on it, and an operator with a very large table or little free disk can choose the hour. Not put to the advisor.

## 9. Test & rollout notes

**Measure before building (perf lab).** Two profiles: 2,000 agents on a single host (the simulator profile from the scaling program), and a simulated 10,000-agent data set (rows generated to the §3.2 sizes; the simulator drives insert load).

- Today, on both: size of each v1 table; time, WAL bytes and buffer reads per 10,000-row delete batch; `EXPLAIN (ANALYZE, BUFFERS)` of the process-sample batch; insert p95; device-list p95.
- Prototype, on both: peak disk across one retention window; `VALIDATE CONSTRAINT` duration and its effect on insert p95; swap duration; a lock trace (`pg_locks`) of attach, create and drop on Postgres 16, 17 and 18, including locks on `devices` and `organizations`; drop attempts needed under load with 30 idle-in-transaction sessions; plan time of the readers in §5.6 at 45 and 380 partitions.

**Success criteria.**

- Retention of a v1 table takes under one second of database time a day and writes no row WAL.
- Disk for a dropped day is returned to the filesystem within the day.
- No held-connection warning from a v1 retention job in a 10-minute busy window at either profile.
- Insert p95 and device-list p95 no worse than baseline at either profile (within run-to-run noise).
- Zero `40P01` and zero failed heartbeats attributable to partition maintenance over a 24-hour soak.

**Tests.** The three RLS contract tests in §5.4. Integration: conversion from a populated table (interrupted after prepare; after swap; re-run is a no-op), fresh-install shape, missing-partition self-heal, drop refuses inside the window, device org move, org cascade, org merge, tenant export round trip on a converted table. `pg_dump` and restore of a converted database with the repo's `scripts/backup.sh` and `restore.sh`. All on 16; migration smoke on 18; the scheduled 17 and 18 suites pick up the rest. The cascade and export suites run only under Integration Tests.

**Version floor.** Postgres 16 (`apps/docs/src/content/docs/deploy/production.mdx`, `.github/scripts/postgres-versions.json`: 16 default, 17 and 18 supported). Everything used exists since 12: declarative partitioning, unique indexes and foreign keys on partitioned tables, `ATTACH` with `SHARE UPDATE EXCLUSIVE`, constraint-based scan skipping. Nothing is version-gated. `DETACH … CONCURRENTLY` (14+) appears only in OD 5 option C. `SPLIT`/`MERGE PARTITION` are not used and are not in any supported release (**UNVERIFIED** for 19).

**Rollout.** Three releases. (1) Reader bounds (§5.6) and the partition-safe delete: both are correct on the unpartitioned tables. (2) The functions, the lifecycle job and the conversion job, with conversion on for hosted only. (3) Conversion on by default. Release notes tell self-hosters: nothing to do; the worker converts each table in the background; expect one sequential read of each table (minutes per 10 GB on ordinary disks, **INFERRED**) and a sub-second swap; **the database needs free disk about equal to the current size of each table until its legacy partition is dropped, one retention window later**; how to defer the conversion, and how to drop the legacy partition early; where to see progress. Before it starts, the job logs each table's size, the expected read time and the disk it will need.

## 10. Advisor quorum

An independent review (Codex, read-only, `xhigh`) was given the tables, the three engines, the three conversion strategies, the constraints and the 10,000-agent numbers.

- **Agree:** native partitioning (OD 1); v1 is the two tables, daily UTC grain, `service_process_check_results` deferred (OD 2); strategy (b), empty tables in the migration and populated ones by a resumable job (OD 3); keep paced deletes on the legacy partition (OD 4); no default partition, standalone table plus attach, direct `DROP` over detach (OD 5); keep both foreign keys (OD 6).
- **Disagree, recorded in the decision:** the CHECK deadline (OD 3, option D) and DDL on the request path (OD 5, option B; this spec changed its position).
- **Corrections taken from the review:** every strategy peaks near 2× disk (§5.3); attaching the legacy table can need `ACCESS EXCLUSIVE` on `devices` and `organizations` (§5.3); older workers must be fenced from the `ctid`-only delete (§5.3, §6); premake 14 days and reconcile hourly (§5.5).
- **Advisor's view on bytes at 10,000 agents:** partitioning saves no retained bytes. Measure `interface_stats` on its own, store stable interface metadata once, sample detailed counters less often, and offer a shorter raw window served by the rollups. It also suggests a maintained latest-value table if the latest-per-device readers stay slow, and dropping the process-sample `(device_id, timestamp DESC)` index where a backward PK scan serves. All three are out of scope here and listed for the plan.
- The advisor read repository and Postgres source; it ran no lock or load test.

## 11. What was not checked

- No measurement was run. Every size and rate in §3.2 is arithmetic from cadence and field row sizes.
- Lock levels on `devices` and `organizations` for attach, create and drop of a partition with foreign keys on 16, 17 and 18: read from upstream documentation and migration comments, not traced.
- Whether `ATTACH` adopts the existing PK index and foreign keys of the legacy table without a rebuild or a re-validation: expected from documented behaviour, not run.
- Whether `pnpm db:check-drift` and the cascade-completeness tests accept the partitioned shape and the legacy partition.
- Row size and volume of `agent_health_observations`, `agent_logs`, `snmp_metrics`; average watches per device for `service_process_check_results` since its dedup window.
- Wave 2 readers were counted, not designed.
- Vendor facts in §4 were read from vendor documentation and source by a research pass on 2026-12-15 and not re-read line by line: TimescaleDB editions (tigerdata.com `timescaledb-editions`), the Timescale Licence text (`tsl/LICENSE-TIMESCALE` in the TimescaleDB repository), the row-security refusal (`tsl/src/compression/create.c`), dump and restore (`logical-backup`), managed-service extension lists (each provider's extensions page), pg_partman (`doc/pg_partman.md`, `doc/pg_partman_howto.md`). **UNVERIFIED:** the edition offered by the managed service hosted uses; behaviour of RLS when a role queries a TimescaleDB chunk directly; whether `create_hypertable` may run inside a transaction; the vendor's insert-rate and query claims.
- The licence reading in §4.2 is not legal advice.
