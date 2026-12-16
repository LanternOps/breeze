---
title: Partition the raw time-series tables by time
tracking_issue: LanternOps/breeze#14168
status: approved direction (revision 3, aligned with the metrics storage review, section 6.2); OD 4 and OD 7 settled at plan Gate B, 2026-12-16
date: 2026-12-15
base: main @ 09c55789de (code references in §3–§6 were read there unless marked otherwise)
revised: main @ cb92ec51ec
related: [13031, 14166, 14168, 7531, 10829, 11733, 2827, 4342, 10977]
---

# Partition the raw time-series tables by time

Evidence labels: **VERIFIED** = read in code at `09c55789de`, reported field data on a linked issue, or (where a postgresql.org page is named) read in the upstream documentation; **INFERRED** = reasoned from code or arithmetic, not run; **UNVERIFIED** = a vendor or upstream claim not confirmed from a primary source. Paths are under `apps/api/` unless they start with `apps/`, `docs/` or `.github/`. `M/` is `apps/api/migrations/`.

## Gate B note (2026-12-16)

The wave plan (`docs/superpowers/plans/platform-ci/2026-12-15-metrics-storage-plan.md`) was approved at Gate B with changes that touch this spec: the automatic writer switch gains a self-hosted hold setting and a disk-space preflight (OD 7); the old tables keep paced deletes plus an early-truncate setting, with truncation completion recorded per table because the two tables keep different windows (OD 4); partition drops default off for self-hosters until the release after the lifecycle lab gate passes on Postgres 16, 17 and 18, with an alarm on overdue drops meanwhile (§5.5); rollback is supported to the immediately previous release only (§5.3). Where this spec and the plan's "Gate B decisions" table differ, the table wins.

## Change note (revision 3)

The metrics storage review (`2026-12-15-metrics-storage-review.md`, beside this file) was approved on 2026-12-15. Its section 6.2 keeps this spec, puts it second, and changes how it converts. This revision applies that:

- **Order.** This spec is step 3 of the review. It comes **after** the rollup layout (review steps 2a–2c). The new five-minute wide rollup table of step 2b is the **first table to use** the partition lifecycle functions in §5.5: it is new and empty, so it proves creating and dropping partitions with no conversion risk. The raw tables follow.
- **Conversion replaced.** "Attach the live table as a legacy partition" (old §5.3, old OD 3) is gone. Each raw table gets a **new daily-partitioned table under a new name**; the writer switches to it; the `metricsStore` module (review section 8, plan wave 2a) reads both until the old table ages out; the old table is then emptied with `TRUNCATE`, and dropped in a later release. §5.3 is rewritten.
- **Removed as obsolete:** the write deadline while a `NOT VALID` CHECK was being validated; the restart-recovery state machine (states S0–S5, recovery before readiness, the API-side timer); the swap and its `ACCESS EXCLUSIVE` locks on `devices` and `organizations`; the conversion operator switch and its free-disk confirmation setting (old OD 7); the conversion crash tests; the mixed-version `ctid` delete hazard against a converted parent (the old table keeps its name and stays an ordinary table, so an older worker's delete stays correct).
- **Carried over from review 6.2** (§5.3, §6): both tables registered for tenant delete, merge, move and export while both exist; "latest" checks the new table first; workers from an older release fenced off the old table's retention and off the rollup pass; a two-release rollout so that the release an install rolls back to already knows the new tables.
- **Companion levers decided.** The review's decisions settle what §3.2 left open: five-minute rollups kept 30 days (9.1), one-minute raw stays 30 days (9.3), full interface detail kept (9.7), no separate store before the 1 TB trigger (9.6).
- Unchanged: engine (OD 1), v1 tables (OD 2), key and grain (§5.2), RLS convergence (§5.4), no default partition and the missing-partition handling (OD 5), foreign keys kept (OD 6), bounded readers (§5.6, now built inside the module).

The wave plan is `docs/superpowers/plans/platform-ci/2026-12-15-metrics-storage-plan.md`.

## 1. Problem

Retention on the raw time-series tables deletes rows. Each batch is `DELETE … WHERE ctid IN (SELECT ctid … WHERE "timestamp" < cutoff LIMIT 10000)`, one transaction per batch (`src/jobs/retentionBatch.ts`, `processSampleRetention.ts`, `deviceMetricsRetention.ts`). Every expired row is read from disk, written to WAL, and vacuumed later, and the freed space stays inside the table. On a large single-host deployment this is the worker's largest source of database pressure (#13031). #14166 (PR #14173, merged) paces the deletes and makes them tunable. That lowers the peak and keeps the cost.

Dropping a partition removes a day of rows with a catalog change and returns the disk at once. `metric_rollups` and `topology_interface_samples` are already partitioned; the raw tables are not.

The design target is the product target of **10,000 agents**, not the 2,200-device report. The report is evidence.

## 2. Users & scope

| Who | What changes for them |
|---|---|
| Self-hosters | Retention on the raw tables becomes a partition drop. Nothing to turn on: the new tables are created empty by migration and the writer switches in a later release. For one retention window after the switch, the old table keeps its file while the new one fills, so free disk of about the old table's size is needed (§5.3). No tenant setting. |
| Hosted operations | Same, on the managed database. |
| Tenants (partners, orgs) | Nothing visible. Same data, same windows, same charts. |

In scope for v1: `device_metrics` and `device_process_samples`, and the partition lifecycle functions, whose first user is the five-minute wide rollup table built by the review's step 2b. A second wave covers `service_process_check_results`, `agent_logs`, `agent_health_observations` and `snmp_metrics` once their keys and readers are ready (§5.1). No tenant setting and no settings page is added (settings Rule 9: zero places before, zero after; the retention windows stay operator env vars).

## 3. Evidence

### 3.1 Field data and code

- **VERIFIED (field, #13031, 2026-12-15).** About 2,200 devices; api, worker and postgres on one 8-vCPU machine. In 10 minutes the worker logged held-connection warnings led by `processSampleRetention.prune` (25) and `deviceMetricsRetention.prune` (15). Postgres showed the metrics delete and a rollup waiting on `DataFileRead` while about 20 API sessions sat `idle in transaction`.
- **VERIFIED (code).** The prune shape as in §1. `deviceMetricsRetention.ts:16-21` (at `09c55789de`) states that a fleet past about 7,000 devices adds more rows a day than one capped run removes, so the job chains follow-up runs.
- **VERIFIED (code).** `device_process_samples` had no index led by `timestamp` at `09c55789de`; #14173 adds one (`M/2027-02-19-160000-device-process-samples-timestamp-idx.sql`). `device_metrics` has a BRIN (`M/2026-07-29-timeseries-retention-brin.sql`).
- **VERIFIED (field, #2827, #7531).** `device_metrics` rows cost about 1.2 KB of heap and 0.12 KB of index each (5,190 MB + 514 MB for 98 agents at 30 days; 23 GB for 15.8M rows on another install). `service_process_check_results` reached 24 GB and about 6,000 rows per device per day on a 165-agent install before its dedup window existed.
- **VERIFIED (#11733).** In one hosted region `device_metrics` was 9.5 GB and `agent_health_observations` 3.7 GB.
- **VERIFIED (code).** Both v1 tables have primary key `(device_id, "timestamp")`, plain `INSERT` writers stamped with server time (`src/routes/agents/heartbeat.ts:2104-2132`, `src/routes/agents/processSample.ts:48`), one global retention cutoff, and no table referencing them (`src/db/schema/devices.ts:711-755`).
- **VERIFIED (code).** Foreign-key actions, from the migrations (Drizzle does not show them): `device_metrics.device_id` is `NO ACTION` (`M/0001-baseline.sql:12237`), `device_metrics.org_id` is `ON DELETE CASCADE` (`M/2026-04-11-device-metrics-org-id.sql:41-43`), and both keys on `device_process_samples` are `ON DELETE CASCADE` (`M/2026-06-13-device-process-samples.sql:8-9`). The new tables use `ON DELETE CASCADE` on both keys (plan decision P3): a release that does not list a new table in its delete paths, such as the one an install rolls back to, can then still delete a device or an org instead of failing on the key. The delete paths keep deleting these tables explicitly; the cascade only catches what they miss.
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
- **Planning time.** A query with a constant time bound plans against the surviving partitions only. A query with no bound plans and probes all 45. That is why §5.6 bounds every reader inside the module. To measure: plan time of the device-list latest-metric subquery at 45 and 380 partitions.
- **Insert path.** Tuple routing is a per-row bound lookup. The gain is index locality: today one PK index and one `(org_id, timestamp)` index span 432M rows (about 52 GB); with daily partitions the day being written has about 1.7 GB of index.
- **Drop cost.** A catalog change plus file unlinks for an 18–21 GB day. No row WAL, no vacuum. Getting the lock is the hard part (§5.5).
- **Autovacuum.** Partitions are insert-only, so they see insert-triggered vacuum and one freeze pass, not delete cleanup. Autovacuum does not analyze a partitioned parent, and on Postgres 16 a manual `ANALYZE` of the parent also re-analyzes every partition (**VERIFIED**, postgresql.org `sql-analyze`), so it is scheduled and budgeted on its own (weekly, off-peak). For fresh statistics on the day being written, each partition gets its own autovacuum-analyze settings, because partitions do not inherit them: the `M/2026-12-23-120000-metric-rollups-analyze-freshness.sql` precedent tunes leaves and skips parents.

**The rollups were larger than the raw tables.** The review measured today's five-minute rollup at 3.24 MB a device a day and the wide layout at 0.178 MB (review section 4). After its step 2, summaries are about 0.14 TB at 10,000 agents and the raw tables, about 0.6 TB, are the largest metric data. That is why this spec still matters after step 2, and why it goes second.

**Where it stops scaling.** Partitioning fixes the retention cost of the raw tables. It shrinks nothing. The companion levers are decided by the review: one-minute raw stays 30 days (9.3; seven days is a later follow-up once the portal and report readers read summaries), full interface detail is kept until a slimmer version is measured (9.7), and a separate metrics store is evaluated only past 1 TB of metric tables on one database (9.6, 9.8). Nothing references the v1 tables, so a later move stays open.

## 4. Engine options

### 4.1 Earlier decisions in this repo

- **VERIFIED.** `M/optional/timescaledb-setup.sql` (never auto-applied; `M/README.md:4`) converts the legacy `time_series_metrics` table to a hypertable with compression, a retention policy and continuous aggregates. It dates from the migration consolidation (#249) and targets a table no hot path writes.
- **VERIFIED.** `docs/superpowers/specs/monitoring/2026-06-07-process-level-resource-drilldown-design.md:30-31, 262, 284` set the constraint "stay affordable at 10,000+ agent scale on managed PostgreSQL (no TimescaleDB in production)" and rejected a normalized design for that reason.
- **VERIFIED.** `docs/superpowers/specs/monitoring/2026-09-16-network-device-page-truth-design.md:77` deferred a hypertable for `snmp_metrics` "if volume demands it". `docs/superpowers/plans/platform-ci/2026-11-06-postgres-17-18-support.md:25` records that hosted production uses managed Postgres and that `timescaledb` is not applied anywhere.
- No issue or pull request discusses pg_partman (searched `gh issue list --state all` for `timescale`, `pg_partman`, `hypertable`).

### 4.2 Comparison

Vendor facts were gathered from vendor documentation and source on 2026-12-15; sources are listed in §11. The review (section 3) repeats and extends this comparison; it reached the same answer.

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

**Against the 10,000-agent numbers.** The size argument for an add-on is compression: 0.5–0.6 TB could become 50–60 GB. With forced RLS on every tenant table that feature is closed to us in TimescaleDB, and so are continuous aggregates. What remains of option 3 is chunking and `drop_chunks`, which native partitioning already gives. Option 2 saves a small amount of code we have already written and tested, and costs a non-stock image for every self-hoster.

**Two storage shapes.** Using an add-on on hosted only (or self-host only) means two schemas for the same tables: every migration touching them written twice, two retention paths, two backup procedures, CI running both, and bug reports that depend on which shape the reporter has. This spec does not recommend it.

Recommendation: option 1 (OD 1).

## 5. Proposed design

### 5.1 Tables

Ranked by rows per day at the target (§3.2) and by how cleanly retention maps to a drop.

| Table | Wave | Why |
|---|---|---|
| Five-minute wide rollup table (review step 2b) | first user | New and empty: proves the lifecycle functions with no conversion. Daily partitions, 30-day window (review 9.1). Built by the rollup plan, not by this spec; the hourly and daily wide tables use the same functions at monthly grain |
| `device_metrics` | v1 | Largest raw bytes. PK already holds the key, insert-only, global cutoff, no inbound FK |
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
| new raw metrics table | `"timestamp"` (`timestamp` without time zone, UTC wall time, as today) | UTC midnight literals | Daily | 45 / 380 |
| new raw process-sample table | `"timestamp"` (`timestamptz`, as today) | `…+00` literals | Daily | 22 / 29 |
| five-minute wide rollups | `bucket_start` | UTC midnight | Daily | 45 at 30 days |
| hourly and daily wide rollups | `bucket_start` | first of month | Monthly | as `metric_rollups` today |

Daily because the retention window is counted in days: a drop can lag the window by at most one day, where weekly would hold up to six extra days (20% more disk at 30 days, 86% at 7). A day of raw metrics at 10,000 agents is 18–21 GB, a workable unit for drop, restore and vacuum; at 2,000 agents it is about 4 GB. Monthly cannot express a 7-day window at all.

Shape (illustrative; final names are set by the plan):

```sql
CREATE TABLE device_metrics_v2 (… same columns as device_metrics …, PRIMARY KEY (device_id, "timestamp"))
  PARTITION BY RANGE ("timestamp");
-- device_metrics_v2_p20261216  FOR VALUES FROM ('2026-12-16') TO ('2026-12-17')
```

The new tables keep today's columns, including `interface_stats` and `custom_metrics` (review 9.7). Slimming is a later decision that a new table makes possible; it is not part of v1.

### 5.3 Moving from the old table to the new one

A plain table cannot be turned into a partitioned one in place. Revision 2 attached the live table as a legacy partition behind a validated CHECK. The approved review replaces that with a new table, because the `metricsStore` module (plan wave 2a) already routes every reader through one place, so readers move once, and because a new table can later take a narrower row, which attaching the old one cannot give.

**Names.** The new tables take **new names**; the old tables keep theirs and stay ordinary tables until dropped. This matters for mixed versions: a worker from an older release only knows the old name, and its `ctid`-batched delete is correct on an ordinary table. No older code ever sees a partitioned parent under a name it knows.

**Sequence**, one step per release where it says so:

| Step | Release | What happens | Old table | New table |
|---|---|---|---|---|
| 1 | R | Migration creates the new partitioned table empty, with RLS forced, policies and grants (§5.4) and today through +14 days of partitions. Drizzle schema, tenancy registrations (§6) and the lifecycle job ship. The module **reads both** tables (empty new table costs one partition probe per bounded read). Writers unchanged | written, pruned by paced deletes | empty, partitions maintained |
| 2 | R+1 or later | **Writer switch**: the heartbeat and the process-sample POST insert into the new table only. The rollup pass reads raw rows through the module, so it sees both | no new rows; paced deletes continue (OD 4) | written; drops by partition |
| 3 | automatic, one window after step 2 | When the old table's newest row is past the retention cutoff, the writer flag has been set for longer than the API's cache of it, and the last overlapping rollup window has completed, the job empties it through a `SECURITY DEFINER` function (the app role has no `TRUNCATE`), which rechecks those conditions under a `NOWAIT` lock in its own short transaction. Disk is returned. The module stops reading it once it is empty | empty | normal |
| 4 | a later release, after a release in which step 3 has run on hosted | The old table is dropped, its registrations and Drizzle declaration removed. Dropping a standalone table with foreign keys takes `ACCESS EXCLUSIVE` on `devices` and `organizations` (§3.1), so it uses the `NOWAIT` retry pattern in a worker job, never a boot migration | gone | normal |

Why two releases for steps 1 and 2: an install that rolls back from R+1 to R still has a release that knows the new table, reads it, maintains its partitions and registers it for tenant operations. Rolling back from R+1 to R shows **no gap** (R reads both); R writes to the old table again until it is upgraded. Rolling back further, to a release that predates the new table, is not supported in general: on installs where the boot tenancy sweep runs, a release refuses to start when `public` holds a parent table its Drizzle schema does not declare (`src/extensions/tenancyTripwire.ts:380-417`, details in §11). The plan narrows this: the first wave (2a-1) adds every new table name to the sweep's known list, so every release from then on boots beside the new tables, and the new tables' `ON DELETE CASCADE` keys (§3.1) let such a release still delete devices and orgs. What an older release cannot do is read, merge or export rows in a table it does not know. The release notes say so.

**Disk.** The old heap keeps its size until `TRUNCATE`: rows deleted by the paced job free space inside the file, and with no new inserts that space is not reused. So for one retention window an install holds the old table at full size plus the new table filling to full size: free disk of about the old table's current size, with its indexes, is needed for one window (30 days for metrics, 7 for process samples). An operator short of disk can empty the old table early (OD 4, option C). Before the switch, a preflight compares that need with the headroom under the operator's stated storage limit and waits when it is short; an operator can also hold the switch (OD 7, as decided at Gate B). SQL cannot see the volume's free space, so with no stated limit the preflight can only report the need.

**Readers during the overlap** (module rules, plan wave 3):

- Range reads (`series`, interface history, reports, exports through the module) read both tables with the same bounds and concatenate. The two tables never hold the same `(device_id, "timestamp")`: one writer inserts each sample once, into one table. A mixed fleet of API processes during a rolling deploy can put neighbouring samples in different tables, which a union read handles.
- **"Latest" checks the new table first** in the sense the review asked for: the new table is always read. Until the old table is emptied, the old table is read too and the newer row wins, because a rollback to the release before the switch writes to the old table again while the new one still holds older rows (plan review). Range and top-N reads merge both tables before ordering, aggregation and `LIMIT`. Once the old table is empty the second probe is skipped.
- Generic tenant operations (org delete, org merge, device delete, device org move, export) run over both tables because both are registered (§6).

**Older workers must be fenced.** Two jobs change meaning when the writer switches. (1) The old table's retention: an older worker keeps pruning the old table with its own cutoff, which is harmless while the old table exists, but must not run against the new name (it cannot: it does not know it) and must not race the `TRUNCATE` in a way that matters (it does not: a delete on an empty table is a no-op). (2) The rollup pass: an older worker reads raw rows from the old table only, and after the switch would recompute the last 15 minutes of buckets from partial or no rows and overwrite good rollups. A queue snapshot alone is not a fence: an older worker can re-register its schedule, manual backfills bypass it, and prune jobs enqueue follow-ups. So the release **before** the switch adds a generation check to every metric job at scheduling, enqueue and execution, and a generation heartbeat per worker; the switching release raises the generation, moves the rollup pass and the raw prunes to new queue names, removes the old repeatable jobs, and switches writers only when no live worker reports an older generation and the old queues are empty. A worker older than the generation check cannot be detected; running two versions side by side is already unsupported, and the release notes repeat it (plan P7).

**What this removes from revision 2.** No CHECK constraint and so no write deadline; no committed conversion states and no recovery before readiness; no swap and so no `ACCESS EXCLUSIVE` on `devices` and `organizations` at cutover; no conversion switch (Gate B adds back a narrower hold setting and a disk preflight for the writer switch, OD 7); no private staging schema for a prebuilt parent (partition creation still builds each new partition in a private schema, §5.5).

#### Where it runs

- **Auto-migrate** creates the new parents and their first partitions on every install, populated or not. Creating an empty table is cheap; its foreign keys take `SHARE ROW EXCLUSIVE` on `devices` and `organizations` for the length of the migration's transaction (**INFERRED** from the lock table in §5.5; traced in the lab before release). It never scans or rewrites (`src/db/autoMigrate.ts`).
- **The worker** runs the lifecycle (§5.5), the old table's paced deletes, the `TRUNCATE` and, in a later release, the drop.

### 5.4 Keys, constraints, RLS

- **Primary keys.** Unchanged for v1: both already include `"timestamp"`. Wave 2 tables with `id` keys move to `(id, <time>)`, and anything that looks a row up by `id` alone must carry the time too; that is why they are wave 2.
- **Indexes.** Declared on the parent, so each partition gets its own. The BRIN `device_metrics_timestamp_brin_idx` is not carried: it existed to serve the delete. `device_process_samples` needs no timestamp-led index on the new table (its partitions are dropped, not pruned), and its `(device_id, "timestamp" DESC)` index duplicates a backward scan of the primary key; the plan decides whether to carry it.
- **Inbound foreign keys.** None for v1.
- **Outbound foreign keys** to `devices` and `organizations`: OD 6.
- **RLS.** Policies on the parent apply to queries through the parent. A partition named directly is governed by its own settings (**VERIFIED**, postgresql.org `ddl-inherit`), and new partitions do not inherit them. So one owner-only function, `breeze_converge_timeseries_rls(relation)`, sets `ENABLE` + `FORCE ROW LEVEL SECURITY`, the four `breeze_org_isolation_*` policies and the `breeze_app` grant on the parent and on every partition, and every create path calls it (the `breeze_converge_metric_rollup_rls` model). The migration that creates each parent enables and forces RLS on it in the same file.
- **Contract tests.** (1) `src/__tests__/integration/rls-coverage.integration.test.ts`: its FORCE and per-command policy checks must cover a partitioned parent (`relkind = 'p'`) as well as the partitions that exist at test time (`relkind = 'r'`). (2) A catalog invariant: every partition of a tenant parent has `relrowsecurity`, `relforcerowsecurity`, the `breeze_app` grants, and policies equal to the parent's by command and by expression, not only by name. (3) A behavioural test: create a partition through the ensure function, then as `breeze_app` forge a cross-tenant insert and select against both the parent and the partition by name.

### 5.5 Partition lifecycle

These functions are written once, for a fixed list of tables with a grain per table. The five-minute wide rollup table is the first entry (plan wave 2b); the hourly and daily wide tables use them at monthly grain; the two new raw tables are added in plan wave 3.

- **Who creates.** `breeze_ensure_timeseries_partition(table, day)`: `SECURITY DEFINER`, owned by the migration role, takes a table from a fixed list and a date (never a relation name), pins `search_path`, converges RLS, and is granted to `breeze_app`. Callers: the migration (today through +14), the worker at start, and an hourly reconcile in `src/jobs/scheduleRegistry.ts` that also checks the days are contiguous.
- **How far ahead.** Fourteen days, so a worker that is down for two weeks costs nothing. The job raises an alarm (Sentry and the system health page) when fewer than three future days exist.
- **If the creator did not run.** There is **no DEFAULT partition** (§3.1). An insert with no partition fails with 23514, the code a CHECK violation also uses. The two are told apart by the constraint name: the missing-partition error carries a table name and no constraint name (`execPartition.c`, 16–18). Any other 23514 is rethrown.
  - *Heartbeat* (raw metrics): today the insert runs inside the beat's single transaction with no catch (`src/routes/agents/heartbeat.ts:894`, `:2105-2133` at `cb92ec51ec`), so a failed insert fails the whole beat. The design moves it into `withDbTransaction` with the catch outside it (tenancy-rls rule). The heartbeat succeeds, the sample is dropped and counted, the alarm fires. Cost: one savepoint per heartbeat, to measure.
  - *Process-sample POST* (`src/routes/agents/processSample.ts`): a separate request with its own transaction and no catch, so today this would be a 500 that the agent logs after its retries. Same rule: catch outside the transaction, count, alarm, answer 201 so the fleet does not retry a sample that cannot be stored.
  - *Rollup pass* (five-minute wide table): the pass is a worker job; a missing partition fails the run, which is retried and alarmed. No savepoint needed.
  - None of these paths runs DDL (OD 5).
- **How a partition is created.** As a standalone table (`CREATE TABLE … (LIKE parent INCLUDING ALL)`) built in a private schema with privileges revoked from `PUBLIC` (the `metric_rollups_staging` precedent), then `ATTACH PARTITION`, which takes `SHARE UPDATE EXCLUSIVE` on the parent, moved and attached in one transaction. `CREATE TABLE … PARTITION OF` takes `ACCESS EXCLUSIVE` on the parent (**VERIFIED**, postgresql.org `sql-createtable`), which queues every insert behind it. The private schema also keeps a half-built partition out of `public`, where the boot tenancy check exempts only attached partitions (`src/extensions/tenancyTripwire.ts:138-147`, `:383-425` at `09c55789de`).
- **How drops are scheduled.** A daily job calls `breeze_drop_timeseries_partition(table, day)`, which refuses a partition whose upper bound is after the cutoff (floor enforced in the function, as the rollup and topology functions do). Drops are behind a setting that defaults off for self-hosters until the release after the lifecycle lab gate passes on 16, 17 and 18 (Gate B); while they are off, partitions past the cutoff are counted and alarmed as overdue.
- **Three different operations, three lock sets.** They must not be treated as one:

| Operation | When | Parent | `devices`, `organizations` |
|---|---|---|---|
| Drop an **attached** partition | daily retention | AX (and AX on the partition) | none |
| Drop a **standalone** table that has foreign keys | dropping the old raw table (§5.3 step 4) | not involved | AX |
| **Create** foreign keys by attaching a new day | daily | SUE | SRX |
| `TRUNCATE` the old table | once, §5.3 step 3 | AX on the old table | none expected (outbound keys only; **INFERRED**, traced in the lab) |

AX = `ACCESS EXCLUSIVE`, SRX = `SHARE ROW EXCLUSIVE`, SUE = `SHARE UPDATE EXCLUSIVE`.

- **How locks are taken.** One short transaction per attempt: `LOCK TABLE ONLY <parent> … NOWAIT`, then the partition `NOWAIT`, then the drop. On failure the transaction ends and the **job** waits and retries, outside any transaction. `ONLY` matters: `LOCK TABLE` on a parent otherwise locks every partition (**VERIFIED**, postgresql.org `sql-lock`). The existing `breeze_metric_rollup_lock_nowait` is not reused as is: it sleeps and retries inside its caller's transaction and does not use `ONLY`. `lock_timeout` is not the tool either: it applies to each acquisition separately (`src/db/lockTimeout.ts:69-78`) and it queues, which stalls the inserts behind it.
- **Will a drop ever get the lock?** A `NOWAIT` AX succeeds only at an instant when no open transaction has touched the table. If writers held their transaction for a time *t* after the insert and arrived independently, the chance per attempt would be e^(−rate × *t*). At 167 inserts a second and one attempt a second for a day, *t* = 10 ms gives thousands of chances, 50 ms about 20, 100 ms effectively none (**INFERRED**; real arrivals are not independent, and night load is lower). So this is measured before it is trusted. The five-minute rollup table is written by one worker statement every five minutes, so its drops are easy; that is another reason it goes first. **The trigger: if attached drops on a raw table do not complete within 24 hours under sustained representative load, OD 5 reopens** with a prototype of `DETACH PARTITION CONCURRENTLY`. That needs a privileged connection outside a transaction, takes SRX on the referenced tables, leaves a standalone table whose drop needs AX on them, and needs recovery for an interrupted detach.
- **Creating a day has the same question** with SRX on `devices`, which every in-flight heartbeat blocks from its device update onward. Fourteen days of premake give it fourteen days of attempts. Overdue creates and drops are both reported.

### 5.6 Readers

With partitions, a query with no time bound plans against every partition. In the approved order, every reader moves into the `metricsStore` module in plan wave 2a, where every read takes both time bounds and a tenant scope as required arguments. The list below, from a full sweep of `src/` at `09c55789de` (nothing under `ee/` reads these tables), is what that wave must cover; the plan carries current line numbers.

`device_metrics`: 13 bounded, 8 latest-N with no lower bound, 2 bounded only when an optional date is passed.

- Latest-N: `src/routes/devices/core.ts:1240`, `src/services/deviceListQuery/rows.ts:107`, `src/services/deviceListQuery/sort.ts:85`, `src/services/filterEngine.ts:529` (correlated per device: the expensive ones), `src/routes/devices/diagnose.ts:104`, `src/services/aiToolsDevice.ts:349`, `src/services/alertConditions/utils.ts:96`, `src/routes/reports/data.ts:702`.
- Optional bound: `src/routes/reports/data.ts:689`, `src/services/reportGenerationService.ts:742`.

`device_process_samples`: 3 bounded; 2 with an upper bound only (`src/routes/devices/processSamples.ts:48`, `src/services/aiToolsDeviceInventory.ts:278`); 2 existence checks by device (`processSamples.ts:64`, `aiToolsDeviceInventory.ts:286`).

One more reader covers both tables: `src/services/outcomeProbes.ts:174-186` picks the table at run time and is bounded on both sides. A source scan by table name misses it, so the module's contract test must handle it.

**The fix needs both bounds.** A lower bound alone keeps today and the 14 premade days. Readers add `"timestamp" < now + 1 day` or equivalent.

**A lookback changes answers, and that is a product choice per reader.** Today "latest" means the newest row of any age. `filterEngine.ts:527-530` filters devices on it, so with a one-day lookback a device offline for two days stops matching a CPU or disk filter it matches today. Proposed: filters, sort and the device list keep today's meaning, bounded to the retention window (that prunes only the future days); diagnose and alert readers take a short lookback where their use is "now". For the first group an ordered scan from the newest partition can stop at the first row, so online devices stay cheap and long-offline devices probe every day (**INFERRED**). If the lab shows those readers regressing, the answer is a maintained latest-value table, a separate decision.

Prepared statements matter too: a generic plan prunes at run time, not at plan time, which is why the rollup reader is already excluded from automatic preparation (`src/routes/devices/metrics.ts:79-80`). The same exclusion is evaluated for these readers.

The module's contract test holds the line: it fails when a file outside the module names a metric table, and on a module query against a partitioned table with no predicate on its key, with an allowlist that carries a reason per entry.

## 6. Tenancy & data model impact

- **Two new tables, each registered in full,** in the same release that creates them (§5.3 step 1): forced RLS and policies in the creating migration; `CORE_ORG_CASCADE_DELETE_ORDER` (`src/services/tenantCascade.ts`); a merge policy in `src/services/orgMergeRegistry.ts`; `CORE_TENANT_EXPORT_POLICY` (`src/services/tenantExportPolicyRegistry.ts`; `interface_stats` and `custom_metrics` are `jsonb` and go in `excludedOpen`, as on the old table); `CORE_DEVICE_CASCADE_DELETE_TABLES` (`src/services/deviceCascadeTables.ts`) and `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (`src/routes/devices/core.ts`). **The old tables stay registered** until the release that drops them. Partitions are runtime relations and are not registered (the `topology_interface_samples` model); the completeness test excludes every relation that inherits (`tenantCascade.integration.test.ts:63-80` at `09c55789de`).
- **Org cascade delete** (`DELETE … WHERE org_id = $1`), **org merge** (`UPDATE … SET org_id`), **device delete** (`WHERE device_id = $1`) and **tenant export** (`SELECT … WHERE org_id = $1`) run through each parent and visit every partition. Each is a per-partition index scan: 45 probes where there was one. The org delete on raw metrics at target size is a large unbatched delete today and stays one; batching it is separate work.
- **Device org move.** `breeze_device_child_orgid_tables()` (`M/2027-02-19-100000-backup-seed-series.sql:129-176`, revised at `cb92ec51ec`) lists `relkind = 'r'` relations with `device_id` and `org_id`, and the `breeze_cascade_device_org_id()` trigger on `devices` runs one `UPDATE` per listed relation (`M/2026-05-18-device-child-orgid-cascade.sql:62-82`) (**VERIFIED**). A partitioned parent (`relkind = 'p'`) is skipped and each partition is listed instead, as the `metric_rollups` leaves already are today. That is correct, but one device move becomes about 45 statements per new daily table. Returning a partitioned parent once and skipping its partitions is an optimisation the plan measures, not a correctness fix. `breeze_policy_predicate_canary_tables()` names `public.device_metrics` and needs the `pg_inherits` walk it already does for `metric_rollups`, for each new parent.
- **Logical source names stay.** `metric_rollups.source_table`, the anomaly tables and the episode keys store the strings `'device_metrics'` and `'device_process_samples'`, guarded by CHECK constraints (`M/2026-06-18-metric-rollups.sql:24`, `M/2026-06-18-z-metric-anomalies.sql:32`, `M/2026-06-19-ml-anomaly-candidates.sql:25`, `M/2026-10-28-100000-metric-anomaly-episodes.sql:53`; `src/services/metricAnomalyEpisodeKeys.ts:63,75`) (**VERIFIED**). These are names of a data source, not of a physical table. The new physical tables keep writing and reading under the old logical names; nothing stored changes.
- **Retention helper.** `pruneInCtidBatches` matches on `ctid` alone, and a `ctid` is unique only within one relation. It is used only on the old, ordinary tables, which is correct. The new tables are never pruned by rows. If a batched delete ever runs against a partitioned table it must match on `(tableoid, ctid)`, as `src/services/topology/interfaceRetention.ts:109-111` does.
- **Drizzle.** Each new parent is a plain `pgTable` declaration (as `metric_rollups` is). `pnpm db:check-drift` compares migration file names with the ledger only (`scripts/check-drift.ts:162-172`), so it neither blocks nor verifies the new shape; the integration tests must.
- **Row movement.** v1 tables are never updated on the key. Wave 2's `service_process_check_results` update that sets `timestamp = now` would move a row between partitions; it should carry the old timestamp in its predicate.

## 7. Out of scope

- A separate metrics database, multi-host Postgres, read replicas (review 9.6).
- Compression of any kind; changing the raw retention window (9.3) or the width of `interface_stats` (9.7).
- The rollup tables themselves: their layout, series and windows are the review's step 2 and the plan's waves 2a–2c. This spec supplies the lifecycle functions they use.
- Batching the org-cascade delete or the tenant export read.
- Per-org retention for raw metrics.
- Removing `M/optional/timescaledb-setup.sql` and the legacy `time_series_metrics` table (worth a separate cleanup issue).

## 8. Open Decisions

1. **Which engine.** *Decided (review option 1).*
   - A. Native partitioning with our own lifecycle functions and job. No new dependency, stock image, works on managed Postgres, two precedents in the repo. We own the lifecycle code.
   - B. pg_partman. Less code; non-stock image for every self-hoster; RLS on children still ours.
   - C. TimescaleDB. Compression is refused on RLS tables; policies and aggregates sit under the Timescale Licence and are missing on most managed services; image and restore procedure change.
   - **A.**

2. **Tables in v1.**
   - A. `device_metrics` and `device_process_samples`; wave 2 for the four in §5.1. The five-minute wide rollup table uses the functions first.
   - B. Add `service_process_check_results` to v1. It may be the largest by rows, but needs a PK change, an update-path change and 16 reader fixes first.
   - **Recommend A,** with the functions written for a list of tables from the start.

3. **Conversion strategy.** *Decided by the approved review (section 6.2).* New table under a new name, writer switch, module reads both until the old table ages out, then `TRUNCATE` (§5.3). Revision 2's options (legacy-partition attach with a validated CHECK, rename-first, a `UNION ALL` view) are withdrawn.

4. **The old table until it is emptied.**
   - A. Keep paced deletes (#14166) on it. The window is honoured; the delete cost continues for one window and then stops; the disk peak is unchanged because the file does not shrink.
   - B. Stop deleting, and `TRUNCATE` when its newest row passes the cutoff. No delete cost; a row may live up to twice the window, once.
   - C. An operator setting to `TRUNCATE` the old table early. Returns the disk at once and avoids the peak; raw history older than the switch is gone (rollups remain).
   - **Recommend A as the default, with C as an operator setting.** A retention window is a stated promise; an operator short of disk needs C.
   - **Decided at Gate B (2026-12-16): A with C,** and completion of the truncate is recorded **per table**: `device_metrics` keeps 30 days and `device_process_samples` 7 by default, so one shared marker would either hide retained history or invite a second irreversible truncate after a rollback. The early-truncate setting acts once per table.

5. **Missing-partition behaviour and the drop mechanism. NEEDS MEASUREMENT.**
   - A. No default partition; 14 days premade; hourly reconcile; alarm at three; a missing partition drops the sample, not the request; no DDL on the request path; attached `DROP` with single `NOWAIT` attempts in short transactions, retried outside them.
   - B. As A, and the request path calls the ensure function once on a missing partition.
   - C. A default partition as the safety net, accepting the drain procedure.
   - D. As A, but drops by `DETACH PARTITION CONCURRENTLY` (§5.5 lists what that needs).
   - **Recommend A, provisionally.** B, C: rejected (a lock request from every heartbeat at once; the drain history). Trigger for D: attached drops on a raw table not completing within 24 hours under sustained representative load.

6. **Foreign keys from the partitioned tables to `devices` and `organizations`.**
   - A. Keep, with `ON DELETE CASCADE` on both keys of the new tables (§3.1). The daily drop is not affected (§5.5). Creating a day needs SRX on `devices` and `organizations`, dropping the old table once needs AX on them (§5.3 step 4), and every insert pays two lookups.
   - B. Drop on the partitioned parents. Removes the create coupling and the lookups; it does not make drops easier. An insert racing a device or org deletion could leave rows that live until retention removes them; deletion paths already delete these tables explicitly by `device_id` and `org_id`.
   - **Recommend A for v1.** Reopen if the lab shows day creation cannot get its locks. It changes a tenancy guarantee and should not ride in on a performance feature unmeasured.

7. **Rollout.**
   - A. No switch: tables created empty by migration in release R; writer switch in release R+1 or later; `TRUNCATE` automatic one window after the switch. The release notes state the disk need and the early-truncate setting.
   - B. As A, but the writer switch is an operator setting, default off, turned on by hosted first.
   - **Recommend A,** as the review states (section 6.3: "no long conversion and no operator switch"). There is no long conversion to supervise; the only cost is the disk overlap, and option C of OD 4 covers an install short of disk. Hosted can still hold the writer-switch release until its own disk check passes. This revision changes the recommendation of revision 2 (switch, default off), which existed to protect a conversion that no longer happens.
   - **Decided at Gate B (2026-12-16): A, automatic, plus a self-hosted hold setting and a disk-space preflight,** because the old heap keeps its space during the overlap and an ordinary upgrade could otherwise fill the database volume. The writer switch waits while the hold is set or the preflight fails.

## 9. Test & rollout notes

**Measure before building (perf lab).** Two profiles: 2,000 agents on a single host (the simulator profile from the scaling program), and a simulated 10,000-agent data set (rows generated to the §3.2 sizes; the simulator drives insert load), with sustained writes, long reads and idle transactions running together. Nothing has been measured at 10,000 agents yet.

- Today, on both: size of each v1 table; time, WAL bytes and buffer reads per 10,000-row delete batch with #14173's pacing; insert p95; device-list p95; actual WAL per day.
- Prototype, on both: a lock trace (`pg_locks`) of attach, create, drop and `TRUNCATE` on Postgres 16, 17 and 18, including locks on `devices` and `organizations`; hours to complete an attached drop and a day creation under sustained load with 30 idle-in-transaction sessions; how long a heartbeat transaction stays open after the insert; p99.9 and maximum heartbeat and login latency, and pool wait, at the writer switch and during drops; the per-heartbeat savepoint cost; plan time of the readers in §5.6 at 45 and 380 partitions, generic and custom plans; "latest" through the module during the overlap (new table first, old table fallback) against today; peak disk across one window after the switch.

**Success criteria.**

- Retention of a v1 table takes under one second of database time a day, writes no row WAL, and completes within 24 hours of the day falling due.
- Disk for a dropped day is returned to the filesystem within the day.
- No held-connection warning from a v1 retention job in a 10-minute busy window at either profile.
- Insert p95 and device-list p95 no worse than baseline at either profile (within run-to-run noise), during the overlap and after it.
- Zero `40P01` and zero failed heartbeats attributable to partition maintenance over a 24-hour soak.

**Tests.** The three RLS contract tests in §5.4, plus, against real Postgres:

- *Overlap reads.* Range reads across the switch return every sample once; "latest" returns the new table's row when both have one and the old table's row for a device with none in the new; reads after `TRUNCATE` skip the old table.
- *Ingest.* Missing partition on the heartbeat and on the process-sample POST; an unrelated 23514 still fails.
- *Mixed versions.* An API from release R writing the old table while one from R+1 writes the new; a worker from the previous release running across the switch: its prune touches only the old table, and the writer switch refuses while an old-queue rollup or prune job exists.
- *Rollback.* Boot release R on a database migrated by R+1 (both tables present, new one populated): starts, reads both, maintains partitions.
- *Tenant lifecycle.* Device org move, org delete, org merge, device delete and export round trip with rows in both tables, after `TRUNCATE`, and after the old table is dropped.
- *Restore.* `scripts/backup.sh` and `restore.sh` on a database with both tables. The script's own check counts devices only (`scripts/restore.sh:247-257`), so the test compares partitions, row counts, RLS, policies and grants. A backup older than 14 days has no current partition: the API-start ensure must create them before ingest is accepted.
- *Replication.* Logical replication does not carry DDL, so a subscriber needs partitions created and dropped on its side; on a physical standby, replaying the AX of a drop can cancel long reads. Documented for operators; a standby is checked once by hand.

All on 16; migration smoke on 18; the scheduled 17 and 18 suites pick up the rest. The cascade and export suites run only under Integration Tests.

**Version floor.** Postgres 16 (`apps/docs/src/content/docs/deploy/production.mdx`, `.github/scripts/postgres-versions.json`: 16 default, 17 and 18 supported). Everything used exists since 12: declarative partitioning, unique indexes and foreign keys on partitioned tables, `ATTACH` with `SHARE UPDATE EXCLUSIVE`, constraint-based scan skipping. Nothing is version-gated. `DETACH … CONCURRENTLY` (14+) appears only in OD 5 option D. The `security_invoker` view the rollup plan uses for the detectors needs 15+, which the floor covers. `SPLIT`/`MERGE PARTITION` are not used and are not in any supported release (**UNVERIFIED** for 19).

**Rollout.** (1) The module with bounded readers (plan wave 2a). (2) The lifecycle functions, first on the five-minute wide rollup table (plan wave 2b). (3) Release R: new raw tables, registrations, module reads both (plan wave 3a). (4) Release R+1: writer switch with the queue fence (plan wave 3b). (5) Automatic `TRUNCATE` one window later. (6) A later release drops the old tables. Release notes tell self-hosters: nothing to turn on; **have free disk of about the current size of each raw table and its indexes, held for one retention window after the writer-switch release**; how to empty the old table early; and that rolling back is supported to the immediately previous release only.

## 10. Advisor quorum

Two independent passes (Codex, read-only, `xhigh`) reviewed revision 2. Pass 1 saw the brief before the spec was finished. Pass 2 reviewed the finished spec. Both read code and Postgres source; neither ran a lock or load test. The metrics storage review had its own independent pass, which agreed on "new tables instead of attaching the old one, given the conditions now listed in 6.2" (review section 10). Revision 3 applies that outcome; it was not re-reviewed on its own, and the wave plan's independent review covers it.

| | Pass 1 | Pass 2 | Revision 3 |
|---|---|---|---|
| OD 1 engine | Native | Native; continuous aggregates are refused under RLS too | Native (decided) |
| OD 2 tables | Two, daily | Same | Same; the five-minute rollup table uses the functions first |
| OD 3 conversion | A, or rename-first where recovery cannot be guaranteed | A, hardened; adds option E | New table under a new name (review 6.2) |
| OD 4 old rows | Keep paced deletes | Same | Same, on the old table |
| OD 5 lifecycle | Direct drop, `NOWAIT` with occasional short queued attempts; no request-path DDL | `NOWAIT` only, one short transaction per attempt; needs measurement | As pass 2 |
| OD 6 foreign keys | Keep | Keep: attached drops do not touch the referenced tables | Keep |
| OD 7 rollout | Not asked | Switch, default off, disk check first | No switch (review 6.3); the switch protected a conversion that is gone |
| Next size limit | Raw payload width | Measure rollups first | Rollups first (review), then raw |

## 11. What was not checked

- No measurement was run. Every size and rate in §3.2 and the lock-chance estimate in §5.5 is arithmetic. Peak insert rate, process-sample row size and WAL volume are assumptions to replace with lab numbers. The review measured rollup row sizes at 1,000 devices, not 10,000.
- Lock modes in §5.5 were read in documentation and source on 16, 17 and 18, not traced. The `TRUNCATE` row and the lock the new tables' foreign keys take at creation are inferred.
- Whether an old worker that stays up can re-create its repeatable job after the new release removes it, and whether the agent's retry settings cover a 500 on the process-sample POST.
- Checked at `cb92ec51ec`: the boot tenancy sweep (`assertNoUnaccountedPublicTables`, `src/extensions/tenancyTripwire.ts:380-417`) refuses a `public` table that is not a Drizzle-exported core table, not in `CORE_NON_DRIZZLE_TABLES` and not declared by an extension; partitions are exempt (`:138-147`). It runs when a built-in extension is enabled, or when a disabled one still has tables (`src/extensions/builtinExtensions.ts:845-855`, `:943`); a stock install skips it. So a rollback to a release whose Drizzle schema does not name a new parent stops boot on installs where the sweep runs, and is silent elsewhere. Not checked: what such an older release does at run time with the extra table on a stock install (nothing reads it, so nothing is expected).
- Whether the migration role may create the private schema on every supported managed service (the rollup migration only warns when it cannot).
- Row size and volume of `agent_health_observations`, `agent_logs`, `snmp_metrics`; average watches per device for `service_process_check_results` since its dedup window.
- Wave 2 readers were counted, not designed.
- Vendor facts in §4 were read from vendor documentation and source by a research pass on 2026-12-15 and not re-read line by line: TimescaleDB editions (tigerdata.com `timescaledb-editions`), the Timescale Licence text (`tsl/LICENSE-TIMESCALE` in the TimescaleDB repository), the row-security refusal (`tsl/src/compression/create.c`), dump and restore (`logical-backup`), managed-service extension lists (each provider's extensions page), pg_partman (`doc/pg_partman.md`, `doc/pg_partman_howto.md`). **UNVERIFIED:** the edition offered by the managed service hosted uses; behaviour of RLS when a role queries a TimescaleDB chunk directly; whether `create_hypertable` may run inside a transaction; the vendor's insert-rate and query claims.
- The licence reading in §4.2 is not legal advice.
