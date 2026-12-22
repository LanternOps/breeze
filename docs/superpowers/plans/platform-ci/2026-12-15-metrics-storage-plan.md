---
spec_issue: LanternOps/breeze#14168
tracking_issue: LanternOps/breeze#14216  # feature parent issue; replace TBD at register_feature
related: [13031, 14166, 14173, 7531, 2827, 10829, 11559]
baseline_commit: cb92ec51ec
track: plan
status: approved (Gate B, 2026-12-16, with the changes in "Gate B decisions"); not registered; waves not started
---

# Metrics Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **Rigor: HIGH** for W2b-1, W2b-2, W2c-1, W2c-2, W3a, W3b, W4a, W4b (migrations, tenancy registration, data deletion). **Rigor: low** for the reader moves (W2a-2, W2a-3, W2a-4): red first, no ceremony.

**Goal:** Store device metric summaries as one row per device per time bucket, keep five-minute detail 30 days, then partition the raw tables by day through new tables, so that at 10,000 agents metric tables fall from about 5.1 TB to about 0.77 TB and summary row writes from about 2,400 a second to 140–240.

**Architecture:** One module, `apps/api/src/services/metricsStore/`, becomes the only code that names a metric table (step 2a). New wide rollup tables (`device_rollups_5m`, `_1h`, `_1d`) are dual-written, then readers switch by data coverage, not by calendar (step 2b). The narrow `metric_rollups` stops being written and its partitions are dropped (step 2c). New daily-partitioned raw tables take the writers; the module reads old and new until the old table ages out, then `TRUNCATE` (step 3). Every new table is born with forced row security and full tenancy registration.

**Tech Stack:** Postgres 16–18 native partitioning, Drizzle (queries only, parent tables modelled as plain `pgTable`), hand-written SQL migrations, BullMQ jobs, Vitest unit and integration suites, prom-client.

**Spec:** `docs/superpowers/specs/platform-ci/2026-12-15-metrics-storage-review.md` (approved 2026-12-15, all eight decisions as recommended) and `docs/superpowers/specs/platform-ci/2026-12-15-timeseries-partitioning-spec.md` (revision 3, aligned with review section 6.2). Step 1 of the review (paced deletes, #14166) merged as PR #14173 (`df1dd9c5ff`) and is not part of this plan. **This plan was approved at Gate B on 2026-12-16** with the changes recorded in "Gate B decisions" below; where an earlier paragraph and that table disagree, the table wins.

**Evidence labels.** **V** = read in code at `cb92ec51ec` (the plan's code sweep; about fifteen citations re-read by the author); line numbers drift, so every wave re-checks its facts at start. **I** = inferred, not read or not run. Paths are under `apps/api/` unless they start with `apps/`, `docs/` or `.github/`.

## Inputs (verified on `origin/main` @ `cb92ec51ec` unless marked)

**Narrow rollups today**

- Table: `src/db/schema/analytics.ts:35-65`; one row per `(org, source_table, device, metric_type, metric_name, bucket_seconds, bucket_start)`; `avg/min/max/p95/sum`, `sample_count`, `gap_seconds`, `metadata jsonb` (V). FKs: `org_id REFERENCES organizations(id)` with no action, `device_id … ON DELETE CASCADE` (`migrations/2026-06-18-metric-rollups.sql:6,8`, V).
- Writers, all in `src/services/metricRollups.ts`: device pass `:288-404` (aggregates wide, then unpivots with `CROSS JOIN LATERAL VALUES`), process pass `:427-565` (7 `top_process_*` series, `:83-94`), SNMP pass `:567-694` (dynamic names `oid:md5(…)`), derived hourly/daily pass `:696-757` that reads `metric_rollups` itself (`:746`) and writes p95 as NULL (`:737`); orchestration `:778-850`, ML flag gate `:790`, five-minute write floor clamp `:813-817`, hourly/daily rewrite loop `:833-840` over `device_metrics`, `device_process_samples`, `snmp_metrics` (V).
- Job: queue `metric-rollups` (`src/jobs/metricRollups.ts:13`), `DEFAULT_LOOKBACK_MINUTES = 15` (`:14`), `scan-orgs` every five minutes hard-coded (`:220-232`), per-org `rollup-org-range` jobs (`:136-153`), each pass committing separately, daily pass only on the run ending at hh:15 (`:66-102`); the fan-out picks orgs that hold at least one live, non-ephemeral, non-parked device (`findRollupOrgRows`, `:108-119`), so the exclusion is at org selection (V). Manual backfill script `scripts/metric-rollup-backfill.ts:27` and `enqueueMetricRollupBackfill` (`src/jobs/metricRollups.ts:259`) (V).
- Maintenance moves rows, not only partitions: the default drain detaches the default partition and re-inserts retained rows in short batches, so between steps those rows are invisible through `metric_rollups`, and a failed run resumes later (`migrations/2026-11-14-100000-metric-rollups-default-drain.sql:21-36`, `src/services/metricRollupMaintenance.ts:458-460`, `:560-565`); compaction copies into a staged leaf (`migrations/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql:297-314`) (V). `breeze_drop_metric_rollup_partition` refuses any month inside 730 days (`:350-354` of that file) (V).
- `breeze_app` has `SELECT, INSERT, UPDATE, DELETE, REFERENCES` on tables, not `TRUNCATE` (`src/db/ensureAppRole.ts:88-91`, V). The migration parity check logs and continues when the ledger holds core migrations the binary does not ship (`src/db/migrationParity.ts:135-142`, V): an older worker can start against a newer schema.
- Retention: floors 30/365/730 days (`src/services/metricRollupRetention.ts:22-26`), defaults 90/548/1095 (`:28-32`), env `METRIC_ROLLUP_5M_RETENTION_DAYS`, `_HOURLY_`, `_DAILY_` (`:77-83`), month-based write floor `metricRollupRawWriteFloor` (`:118-123`) (V). Maintenance: `src/services/metricRollupMaintenance.ts` (default drain `:444-590`, ensure `:276`, drops `:724-747`, compaction with `NOWAIT` `:784-868`); queue `metric-rollup-maintenance`, cron `13 3 * * *` (`src/jobs/scheduleRegistry.ts:97`) (V).
- SQL functions: `breeze_ensure_metric_rollup_partition`, `breeze_converge_metric_rollup_rls` (latest body `migrations/2027-02-18-130100-policy-predicate-canary-functions.sql:72`, name regex `:72-86`), private schema `metric_rollups_staging` (`migrations/2026-11-10-130000-metric-rollups-bucket-partitions.sql:458`), `breeze_metric_rollup_lock_nowait` (`migrations/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql:50`) (V).

**Readers of `metric_rollups`** (V, file:line of the query)

| Reader | Grain | Series, statistics | Lookback |
|---|---|---|---|
| `src/routes/devices/metrics.ts:63-122` (device chart) | 1h, 1d | 10 device series; weighted avg pivot | request range |
| `src/routes/analytics.ts:219-250`, `:544-575` (`POST /query`); `:1601-1633` (`GET /capacity`) | 1h, 1d / 1d | one metric; avg, min, max, count | request range |
| `src/routes/metrics.ts:1769-1822` (`GET /trends`) | 1d | cpu, ram; weighted avg | 1–30 d, or a custom range (`src/routes/analyticsQueryScope.ts:68-69`) |
| `src/services/aiToolsPerformance.ts:182-215` (`analyze_metrics`) | 1h, 1d | 5 selected series (`:42-48`) | ≤ 168 h |
| `src/services/aiToolsPerformance.ts:433-498` (`analyze_fleet_metrics`) | 5m ≤ 24 h, else 1h (`:438`) | cpu, ram, disk; avg, max, `MAX(p95)` (`:493`) | ≤ 168 h |
| `src/services/aiToolsAnalytics.ts:375-419` | 1d | capacity metric | range |
| `src/services/alertCorrelationRca.ts:813-826`, `:905-914` | 5m | cpu, ram, disk; whole row | alert window |
| `src/services/portal/performanceReadModel.ts:96-121` | 5m for 24 h; 1h for 7/30 d (`:11-14`) | 9 series; avg, max | range |
| `src/services/volumeForecastInputs.ts:157-180` | 1d | disk_used_gb, disk_percent | day range |
| Detectors `src/services/metricAnomalies.ts` (baseline `:537-729`, growth `:737-911`, process runaway `:919-1124`, seasonal shadow `:1221-1300`, flag `:1595`) | 5m | raw SQL; recent CTE self-joined to `metric_rollups` on `(org, device, source_table, metric_type, metric_name, bucket_seconds)`; avg, `max_value` (process), `sample_count` | 24 h, 7 d, 28 d |
| Episodes `src/services/metricAnomalyEpisodes.ts:97-118` (`minCleanBucketsSql`) | 5m | count of buckets with `sample_count > 0`, no age limit | unbounded |

No SNMP rollup reader exists in product code (V, search of `src/`). `services/metricsStore` does not exist (V). One `security_invoker` view exists today, unrelated (`migrations/2026-10-12-100000-config-policy-inheritance.sql:207`, V).

**Raw tables today**

- Writers: heartbeat insert `src/routes/agents/heartbeat.ts:2105-2133` inside the beat's single `withDbAccessContext` opened at `:894`, no catch (V); process sample `src/routes/agents/processSample.ts:47-55`, own context, no catch (V).
- Retention (#14173): queues `device-metrics-retention` (`src/jobs/deviceMetricsRetention.ts:44`, cron `3 0 * * *` at `scheduleRegistry.ts:84`) and `process-sample-retention` (`src/jobs/processSampleRetention.ts:30`, cron `23 0 * * *` at `scheduleRegistry.ts:85`); `pruneInCtidBatches` matches plain `ctid` (`src/jobs/retentionBatch.ts:327-349`) (V).
- "Latest" readers with no lower bound: `src/routes/devices/core.ts:1239-1247`, `src/services/deviceListQuery/rows.ts:105-109`, `src/services/deviceListQuery/sort.ts:83-87`, `src/services/filterEngine.ts:523-529`, `src/routes/devices/diagnose.ts:91-108` (latest three, `:104-107`), `src/services/aiToolsDevice.ts:349-352` (latest five), `src/services/alertConditions/utils.ts:93-101` (consumed at `src/services/alertConditions/index.ts:328`), `src/routes/reports/data.ts:691-706` (newest 100 rows, no bound), `src/routes/devices/processSamples.ts:46-54`, `:62-66`, `src/services/aiToolsDeviceInventory.ts:271-290` (V).
- Bounded readers: `src/routes/devices/metrics.ts:144-178`, `src/routes/devices/core.ts:1510-1521`, `src/routes/analytics.ts:585-610`, `:1636-1663`, `src/routes/metrics.ts:1840-1854`, `src/routes/reports/data.ts:668-690` (optional bounds), `src/services/reportGenerationService.ts:722-746` (optional bounds), `src/services/aiToolsPerformance.ts:345-355`, `src/services/aiToolsExportDatasets/metrics.ts:47-70`, `src/services/alertConditions/utils.ts:72-88` (`getRecentMetrics`, used by `networkErrors.ts:42`, which reads `interface_stats` at `:63`), `src/services/portal/performanceReadModel.ts:124-147`, `:150-185`, `src/services/metricRollups.ts:306-345`, `:478-488`, `src/services/metricAnomalyEpisodes.ts:126-160`, `src/services/outcomeProbes.ts:142-189` (table chosen at run time, `:89-131`; also called from `src/services/fixMemory/outcomeWatcher.ts:415-418`), `src/routes/devices/processSamples.ts:31-40` (V). The episode snapshot picks the sample nearest a midpoint (`metricAnomalyEpisodes.ts:121-155`) while the device snapshot picks the latest at or before a time (`processSamples.ts:46-54`): two different helpers (V).
- `metric_rollups.source_table` and the anomaly tables store the strings `'device_metrics'` and `'device_process_samples'` under CHECK constraints (`migrations/2026-06-18-metric-rollups.sql:24`, `2026-06-18-z-metric-anomalies.sql:32`, `2026-06-19-ml-anomaly-candidates.sql:25`, `2026-10-28-100000-metric-anomaly-episodes.sql:53`; `src/services/metricAnomalyEpisodeKeys.ts:63,75`) (V). **They are logical source names and stay unchanged when the physical tables change.**
- `ee/`, `scripts/` (other than the backfill) and `packages/` do not query these tables (V). `apps/web` only mentions them in comments and one flag name (`apps/web/src/hooks/useMlFeatureFlags.ts:8`, V). **No wave changes `apps/web`; the API/web split does not apply.** Response shapes are kept by every reader move.

**Tenancy and boot**

- Registrations of the existing tables (V): `CORE_ORG_CASCADE_DELETE_ORDER` `src/services/tenantCascade.ts:263` (`device_metrics` `:630`, `device_process_samples` `:655`, `metric_rollups` `:838`, `metric_rollups_default` `:839`); `REPOINT_TABLES` `src/services/orgMergeRegistry.ts:867` (`:1064`, `:1076`, `:1218-1219`); `CORE_TENANT_EXPORT_POLICY` `src/services/tenantExportPolicyRegistry.ts:51` (`:454`, `:471`, `:740-741`); `CORE_DEVICE_CASCADE_DELETE_TABLES` `src/services/deviceCascadeTables.ts:138` (`:192`, `:313`, `:317`); `CORE_DEVICE_ORG_DENORMALIZED_TABLES` `src/routes/devices/core.ts:255` (`:299-300`, `:345`); install-boundary classification `src/services/deviceInstallBoundary/classification.ts:179,191,242` (history).
- Device org move trigger restamps every `relkind = 'r'` table with `device_id` and `org_id`, partitions one by one (`migrations/2027-02-19-100000-backup-seed-series.sql:129-176`; trigger loop `migrations/2026-05-18-device-child-orgid-cascade.sql:62-82`) (V).
- Canary list `breeze_policy_predicate_canary_tables()` names `public.device_metrics` and walks the `metric_rollups` tree (`migrations/2027-02-19-150000-policy-predicate-canary-tables-3.sql:19-51`); `LISTED_ROOTS` pinned in `src/__tests__/integration/policyPredicateCanary.integration.test.ts:18-25` (V).
- rls-coverage: FORCE and four-command policy checks select `relkind = 'r'` with no partition filter, so every leaf must carry them (`src/__tests__/integration/rls-coverage.integration.test.ts:1863`, `:2117`); the one-bucket classification covers parents once (`:1924-1940`); non-tenant tables go in `PLATFORM_INFRASTRUCTURE_TABLES` (`:1536`) (V). Cascade completeness excludes inheriting relations (`src/__tests__/integration/tenantCascade.integration.test.ts:59-75`) (V).
- Boot sweep `assertNoUnaccountedPublicTables` (`src/extensions/tenancyTripwire.ts:380-417`): a `public` parent table must be a Drizzle-exported core table or in `CORE_NON_DRIZZLE_TABLES` (`:76-97`); partitions are exempt (`:138-147`); runs only when a built-in extension is enabled or has tables (`src/extensions/builtinExtensions.ts:845-855`, `:943`) (V). The upgrade guide already tells operators that a release adding a table cannot be rolled back on such installs without a restore (`apps/docs/src/content/docs/deploy/upgrades.mdx:1658`, V). The inventory test is one-directional (`src/__tests__/integration/extensionTenancyRls.integration.test.ts:313-336`), so naming a table before it exists should not fail it (I; W2a-1 confirms).
- Metrics endpoint: `GET /metrics/scrape` (`src/routes/metrics.ts:1873`), worker `/metrics` (`src/worker.ts:364`), shared registry `src/services/metricsRegistry.ts:37`; gauge precedent `src/services/dbStorageMetrics.ts` (sampler started at `src/index.ts:1895`); counter precedent `src/services/retentionMetrics.ts:260-270` (V).
- Newest committed migration: `2027-02-19-160000-device-process-samples-timestamp-idx.sql` (V). Every migration below is a placeholder name; re-check the newest file at wave start (`apps/api/migrations/README.md:237-308`).

## Settled decisions

From the review (approved 2026-12-15): five-minute detail 30 days with `METRIC_ROLLUP_5M_RETENTION_DAYS` kept (9.1); 16 read series at five minutes, 10 device series at hourly and daily, SNMP rollups stopped (9.2); one-minute raw stays 30 days (9.3); averages `double precision`, minimum, maximum and p95 `real` (9.4); order paced deletes → rollups → raw (9.5); no separate store before 1 TB (9.6); full interface detail kept (9.7); 1 TB trigger (9.8). From the partitioning spec revision 3: native partitions with our own lifecycle functions; no default partition; 14 days premade; new table under a new name instead of a legacy partition.

## Gate B decisions (approved 2026-12-16)

The owner approved the plan's recommendations with the changes below. The changes came from an independent read of the Gate B questions (Codex `gpt-6.3-astra`, read-only); every code citation it relied on was re-read at this branch's base before being folded in. D-numbers are used throughout the plan; "Gate B questions as asked" at the end maps the original question numbers.

| # | Decision | Outcome | Where it lands |
|---|---|---|---|
| D1 | Foreign keys on new tables | `ON DELETE CASCADE` on `org_id` and `device_id`, as recommended. Known cost: an org erasure is one large synchronous delete across every partition; batching it stays separate work (partitioning spec §7) | P3; W2b-1, W3a |
| D2 | Raw writer switch | **Automatic**, plus a **self-hosted hold setting** (`METRIC_RAW_WRITER_SWITCH_HOLD`) and a **disk-space preflight**, because the old table keeps its space during the overlap | P7; W3a (requirement published), W3b |
| D3 | Old raw tables until empty | Paced deletes continue, plus an explicit early-truncate setting per table. **Truncation completion is recorded per table** (`device_metrics` keeps 30 days by default, `device_process_samples` 7: `src/jobs/deviceMetricsRetention.ts:86`, `src/jobs/processSampleRetention.ts:43`, V) | P5; W3b, W4a |
| D4 | Tenant export reductions | Accepted. A **field mapping** (old narrow rows and raw files to the new files and columns, including what is lost: SNMP rollups, `sum`, gap, `top_process_count`, p95 on all but three series, process hourly and daily) is published, and the release notes give **advance notice one release before each export format change** | W2a-1, W2b-2, W2c-1, W3a, W3b |
| D5 | "Latest" look-back per reader | As recommended (W2a-3 table). Alert threshold evaluation keeps its own duration windows; the list keeps online-only sorting (`src/services/deviceListQuery/sort.ts:82-87`, V) | W2a-3 |
| D6 | Reports "top consumers" | Bound to the report range (default 30 days) **and** ranked after selecting **each eligible device's latest in-range sample**. Today the query takes the newest 100 rows fleet-wide before deduplicating by device (`src/routes/reports/data.ts:692-714`, V), so frequent reporters crowd out real top consumers | W2a-3 |
| D7 | AI fleet tool p95 past 24 h | Read five-minute rows up to 7 days, keep peak-bucket semantics (per-device `MAX` of bucket p95, fleet `AVG` of peaks, `src/services/aiToolsPerformance.ts:490-522`, V), compute the per-device aggregation once for both the top-N and the fleet summary, and **benchmark it at 10,000-device row counts before release** (lab gate G3, part B) | W2b-3; G3 |
| D8 | Partition drops for self-hosters | `TIMESERIES_PARTITION_DROP_ENABLED` defaults **off** until the release after G2 passes on Postgres 16, 17 and 18 (the default flips in W3a, which needs G2). While drops are disabled, **overdue drops raise an alarm** | W2b-1, W3a; G2 |
| D9 | Narrow rollup history retirement | Automatic, with a **seven-day default grace** after the narrow stop, overridable (`METRIC_ROLLUP_NARROW_RETIRE_DELAY_DAYS`, default 7) | W2c-2 |
| D10 | Alert root-cause evidence older than five-minute retention | Fall back at the configured retention boundary to hourly averages and maxima, **label the actual grain** in the evidence, and **mark hours that only partly overlap the incident window** | W2b-3 |
| D11 | Boot check for skipped upgrade stops | Yes. It checks **actual remaining rows** (old tables, the default partition, drain tables, staged compaction leaves in `metric_rollups_staging`), not only completion markers; refuses **before** applying incompatible migrations; names the recovery release; exempts genuinely empty installs | P8; W4a, W4b |
| D12 | Coverage gate | Full configured coverage of retained history, with explicit rules for new, ML-disabled and inactive orgs so that no org outside the rollup schedule can block the narrow stop or retirement (P12). Covers the earlier question on operators who keep five-minute detail longer than 30 days | P12; W2b-2, W2c-1 |
| O1 | Discarded raw samples (missing partition) | The process-sample POST keeps answering **HTTP 201**; discards are counted in `breeze_metric_samples_discarded_total{table,reason}` and logged at most once a minute per process with the count since the last line. The agent treats every 2xx as success (`agent/internal/heartbeat/heartbeat.go:3393-3398`, V) | W3b |
| O2 | Anomaly backfill without baseline history | Return a **partial result with a stated reason** (buckets skipped because their baseline lies past five-minute retention), never fail the run. Backfill accepts 31 days (`apps/api/scripts/metric-anomaly-backfill.lib.ts:1`) and seasonal detection looks back 28 more (`src/services/metricAnomalies.ts:95`, `:1290`) (V) | W2c-1 |
| O3 | Rollback window | An older release may run for **one release** after the metrics generation advances: the generation fence admits code of generation ≥ `metrics_generation − 1`. The upgrade notes say so from W3b on | P7; W3a, W3b, W4a |

## Plan calls (differences from, or additions to, the specs)

- **P1. Series.** Five-minute: the 10 device series (`cpu_percent`, `ram_percent`, `ram_used_mb`, `disk_percent`, `disk_used_gb`, `disk_read_bps`, `disk_write_bps`, `bandwidth_in_bps`, `bandwidth_out_bps`, `process_count`; `src/services/metricRollups.ts:18-29`, V) and the 6 process series the runaway detector reads (`src/services/metricAnomalies.ts:944-951`, V); `top_process_count` dropped (no reader, review 2.1). Hourly and daily: the 10 device series. Per series `avg` (`double precision`), `min`, `max` (`real`), `count` (`integer`); `p95` (`real`) for `cpu_percent`, `ram_percent`, `disk_percent` at five minutes only. No `sum`, `gap_seconds`, `metadata`, `updated_at`.
- **P2. Names** (proposed; a wave may rename before its migration ships, never after): `device_rollups_5m`, `device_rollups_1h`, `device_rollups_1d`, view `device_rollups_5m_narrow`, raw `device_metrics_v2`, `device_process_samples_v2`, coverage table `metric_rollup_wide_coverage`, state table `metric_storage_state`. Whether five-minute device and process series share one table or two (`device_rollups_5m` + `process_rollups_5m`) is decided by lab gate G1, before W2b-1's migration is written.
- **P3. Foreign keys on every new table:** `org_id REFERENCES organizations(id) ON DELETE CASCADE` and `device_id REFERENCES devices(id) ON DELETE CASCADE`, both simple (not composite), so no deferrable rule applies (`docs/agents/tenancy-rls.md:42-43`). `metric_rollups.org_id` and `device_metrics.device_id` have no action today. The cascade lets a release that does not list a new table (an install rolled back) still delete a device or an org. **Decided (D1): cascade.** An org erasure becomes one synchronous delete that visits every partition; batching it is separate work (partitioning spec §7).
- **P4. Names reserved one release ahead.** W2a-1 adds every new table name from P2 to the boot sweep's known set (a new `CORE_RESERVED_TABLE_NAMES` beside `CORE_NON_DRIZZLE_TABLES`, `src/extensions/tenancyTripwire.ts:76-97`). Every later release then boots beside the new tables, which turns "the prior release must already know the tables" into a property of one small early change, not of every wave. The release with W2a-1 must ship before the first release that creates a table.
- **P5. Switches driven by data, not calendar, and tracked per org.** Releases reach installs at different times and some skip releases, so "wait 28 days" is a runtime check. The rollup job fans out per org and each pass commits on its own (`src/jobs/metricRollups.ts:136-153`), so one global "first write" time cannot prove continuity (Codex review, accepted). Two tables:
  - `metric_rollup_wide_coverage (org_id, source, grain, verified_from, verified_to)`: a tenant table. Each wide pass updates its row **in the same transaction** as its wide write: it extends `verified_to` when the pass's window starts at or before `verified_to`, and otherwise resets `verified_from` to the window start (a hole). A reader or switch for org O over `[from, to)` uses wide only when `verified_from ≤ from` and `verified_to ≥ to` (or the current five-minute bucket for "now" reads). Backfill and replay (W2b-2) repair holes and extend intervals; nothing else does.
  - `metric_storage_state`: a non-tenant single-row table (`PLATFORM_INFRASTRUCTURE_TABLES`) for install-wide latches only: `narrow_stopped_at`, `narrow_retired_at`, `raw_writer`, `device_metrics_legacy_truncated_at` and `device_process_samples_legacy_truncated_at` (one per table, D3: the two tables have different retention windows, so one marker would either hide retained history or invite a second irreversible truncate after a rollback), `device_metrics_early_truncate_done_at` and `device_process_samples_early_truncate_done_at` (the operator's early truncate acts once per table), `metrics_generation` (P7). W2b-1's migration creates every column above and seeds the single row with every timestamp NULL, `raw_writer = 'legacy'` and `metrics_generation = 0`. (I: no existing system state table fits by name; the wave re-checks.)
- **P6. Detectors move through a view first.** `device_rollups_5m_narrow` (`WITH (security_invoker = true)`) presents wide rows as `(org_id, device_id, source_table, metric_type, metric_name, bucket_seconds, bucket_start, avg_value, min_value, max_value, p95_value, sample_count)`. Detector SQL changes one table name. Lab gate G3 measures it before W2c; if it fails, W2b-4 rewrites the detectors on wide columns.
- **P7. Writer-switch fence for raw tables** (spec §5.3). A queue snapshot is not a fence: older workers re-register repeatables, manual backfills bypass the schedule, and prune jobs enqueue their own follow-ups (`src/jobs/metricRollups.ts:211-244`, `:259-290`; `src/jobs/deviceMetricsRetention.ts:115-134`, `:197-214`; `src/jobs/processSampleRetention.ts:108-125`), and an older worker may start against a newer schema (`src/db/migrationParity.ts:135-142`) (Codex review, accepted). So W3a, one release ahead, adds a **generation check** to every metric job at scheduling, enqueue and execution (rollup, prunes, reconcile, lifecycle, backfill script, `enqueueMetricRollupBackfill`). Each release from W3a on carries a code generation (W3a = 1, W3b = 2, W4a = 3; a later wave that changes what a metric job may do raises it again). **Fence rule (O3):** a job runs only when its code generation is at least `metric_storage_state.metrics_generation − 1`; otherwise it exits without work and logs, once per process, that this release is too old for the database and which release to run. So an older release may run for **one release** after the generation advances, and no longer. Each worker heartbeats its generation. W3b raises `metrics_generation` to 2, waits until no live worker heartbeats a generation below its own and the old queues hold no waiting, delayed or active job, then sets `raw_writer = 'v2'`. After the switch, W3a code (generation 1) is still admitted, which is what makes a rollback from W3b to W3a work: it reads both raw tables and writes the old one. W4a raises the generation to 3, which fences W3a code out. The upgrade notes state the one-release rollback window from W3b on. The API reads the flag (cached about a minute) and inserts into the new tables only once it is set; until then it writes the old tables, which the module reads anyway, so a fence that never clears is safe and alarmed. Residual: a worker **older than W3a** has no heartbeat and no check. Running two versions side by side is already unsupported (`apps/docs/src/content/docs/deploy/upgrades.mdx:916-918`); W3b's release notes repeat it.
- **P8. Two-step removal, gated per install.** Old objects are first unreferenced in W4a and dropped one release later in W4b. Hosted completion proves nothing about a self-hosted install that skips releases, because migrations run without the intervening workers (`src/db/autoMigrate.ts:1012-1019`) (Codex review, accepted). So W4a and W4b carry a **boot check (D11)** that runs in `src/db/autoMigrate.ts` **before the pending-migration loop** (step 7, `:1012`), so an incompatible migration is never applied to an install that has not finished. It checks **actual rows**, not only markers: any row in `metric_rollups` (every leaf and `metric_rollups_default`), any drain table or staged leaf in the `metric_rollups_staging` schema, any row in `device_metrics` or `device_process_samples`. Markers set but rows present (for example a rollback to W3a that wrote the old raw table again after its truncation) still refuses. Markers unset and no rows anywhere (a fresh install, or one whose history aged out) passes, and the check records the markers as exempt. A refusal names the **recovery release** (the release carrying W2c-2 for narrow rows, W3b for raw rows; the version string is filled in at release time) and what to wait for there. Registrations stay presence-aware until the drop (W4a).
- **P9. Required upgrade stops.** The releases carrying W2c-2 and W3b are **required stops**: an install must run each until its retirement or truncation has completed before moving past W4a. Every release from W2b-2 to W3b keeps the code needed to finish the work it started (dual write, backfill, replay, reader-by-coverage, old-table reads), so skipping *within* that span is safe; only W4a and later enforce the stop.
- **P10. Wide-only latch.** W2b-3 (release B) ships the rule "once `narrow_stopped_at` is set, never read narrow", so a rollback from C to B cannot select an empty narrow table after a coverage reset or a kill-switch change (Codex review, accepted).
- **P11. Scope in the module.** `TenantScope` carries org ids **and** the caller's optional site and device restrictions, and every module read applies both before aggregating (today's readers do: `src/services/aiToolsPerformance.ts:467-475`, `src/services/aiToolsAnalytics.ts:388-403`, V). The boundary contract covers the new physical names and symbols too.
- **P12. Coverage gate (D12).** The narrow stop (W2c-1) and therefore retirement (W2c-2) wait for **full configured coverage of retained history**, defined by data rather than by the org list: every narrow row of a gated series (the 16 five-minute series; the 10 device series at hourly and daily) whose bucket lies inside that grain's effective retention window lies inside its org's verified interval for that grain and source. Explicit rules:
  - *New org:* needs coverage only from its own first narrow row; it never waits for a full window.
  - *ML-disabled org:* both shapes skip it (`src/services/metricRollups.ts:790-800`, V), so it writes no narrow rows while disabled and adds no requirement; narrow rows from before it was disabled are replayed from raw while raw exists, or age out of the window. An org re-enabled after the latch is set writes wide only.
  - *Inactive org* (no live, non-ephemeral, non-parked device, so outside the fan-out, `src/jobs/metricRollups.ts:108-119`, V): no new rows. The reconciler (W2b-2) walks orgs **from the narrow table**, not from the fan-out list, so these orgs are still repaired from raw; what cannot be replayed ages out.
  - *Bound:* with every org following these rules, the gate opens at most one effective window after dual writing began. An org whose wide pass fails while its narrow pass succeeds does hold the gate, because opening it would lose that org's history; an alarm after 24 h names the org and its oldest uncovered bucket.
  - Hourly and daily coverage is reached by the reconciler copying from narrow, so it depends on backfill pace, not on the calendar.
  - The gate also requires that no default drain or staged compaction is pending (W2b-2).

## Release sequence

| Release | Waves | Must hold |
|---|---|---|
| A | W2a-1 (W2a-2, W2a-3, W2a-4 may ride along) | Ships before any release that creates a table of P2 (P4). Release notes give the advance export notice for B (D4) |
| B (≥ A+1) | W2b-1, W2b-2, W2b-3 (with the wide-only latch, P10) | G1 passed before W2b-1's migration is written; G3 part B (AI fleet aggregation) passed before this release ships (D7); G2 before hosted enables the lifecycle job's drops; drops default off for self-hosters (D8). Export field mapping published and advance notice for C in the release notes (D4). Per org and per read: five-minute reads switch when coverage spans the window; detectors when coverage spans their requested range plus 28 days of baseline; hourly and daily reads when the backfill has covered the range |
| C (≥ B+1) | W2c-1, W2c-2. **Required stop** (P9) | G3 part A passed. At run time: the coverage gate of P12 (full configured coverage of retained history, rules for new, ML-disabled and inactive orgs), at least 29 days of five-minute coverage where an org has that much history, backfill complete, no drain or staged compaction pending, detectors on wide reads. Retirement waits a further seven days by default (D9) |
| C or later | W3a (adds the generation check, P7; flips the self-hosted drop default on, D8) | All W2a waves and W2b-2 merged; W2b-1 has run in production (lifecycle proven on the five-minute table); G2 passed on 16, 17 and 18. Release notes: the disk the next release will need, the hold setting, the raw export notice (D2, D4) |
| D (≥ W3a's release + 1) | W3b. **Required stop** (P9) | G4 passed. At run time: no hold set, disk preflight passed (D2). Release notes: disk need, hold and early-truncate settings, "no side-by-side versions", rollback to the previous release only (O3) |
| E | W4a | W2c-2 and W3b complete on hosted; per install enforced at boot before migrations (P8, D11); raises the metrics generation (O3) |
| F (≥ E+1) | W4b | Same boot check; drop only from the worker after rechecking state |

Self-hosters who skip releases get a safe order up to D: every runtime switch reads the coverage table or `metric_storage_state`, every release after A boots beside every new table, and every release from B to D keeps the code needed to finish the steps it started. From E on, the boot check enforces the required stops. **Rollback** is supported to the immediately previous release only; from W3a on the generation fence enforces it for metric jobs (O3).

## Lab gates (perf lab; nothing has been measured at 10,000 agents)

Each gate runs two profiles: the 2,000-agent single-host simulator profile, and a generated data set at 10,000-agent row counts with the simulator driving inserts, sustained writes, long reads and 30 idle-in-transaction sessions. Postgres 16 always; 18 for lock traces and plan shapes. Results go on #14168 as a comment by the owner or the gate runner, not by a wave worker.

| Gate | Before | Measures | Pass |
|---|---|---|---|
| **G1** wide layout | W2b-1's migration | Five-minute row size with the P1 column set; one table vs device + process tables; three upserts per bucket with "skip unchanged" (`IS DISTINCT FROM`) at fillfactor 100/90/70: share of HOT updates, WAL per bucket, bloat after 24 h; hourly and daily wide row size; reads: 7-day device read, latest bucket for 500 devices, fleet top-10 over 24 h | Row size ≤ the review's 0.178 MB a device a day; HOT share recorded; choice of one or two tables recorded |
| **G2** lifecycle | hosted turning on drops; W3a (which flips the self-hosted drop default, D8) | Lock trace (`pg_locks`) of ensure, attach, drop on **each of** 16, 17 and 18 on the five-minute table, including locks on `devices` and `organizations`; time to complete a `NOWAIT` drop under load | Drops complete within 24 h on all three majors; no lock on `devices`/`organizations` for attached drops |
| **G3** part B, AI fleet tool (D7) | the release carrying W2b-3 | `analyze_fleet_metrics` over 7 days of wide five-minute rows at 10,000 devices (up to 20.16 million input rows per aggregation: 10,000 × 2,016 buckets), with the per-device aggregation computed once for both the top-N and the fleet summary; duration, buffers, plan, under forced RLS | p95 no worse than 2 × today's 168-hour hourly read at the same device count. If it fails, W2b-3 keeps hourly rows past 24 h (p95 NULL, today's behaviour) and the result is recorded |
| **G3** part A, detectors | W2c-1 | Each detector (baseline, growth, process runaway, seasonal 28 d, episode clean-bucket count) through `device_rollups_5m_narrow` under forced RLS in system scope, against today's narrow table: duration, buffers, plan; result parity on the same raw data (`real` minimum and maximum vs `double precision`) | p95 duration no worse than 1.5 × today per detector; identical anomaly sets on the parity run, or differences explained |
| **G4** raw | W3b | Heartbeat p95/p99.9 and pool wait with the savepoint; drop under sustained load; reader plan time at 45 and 380 partitions, generic and custom; "latest" new-first with old fallback vs today; `TRUNCATE` lock trace; peak disk over one window after the switch | Spec §9 success criteria |
| G5 watch | after C on hosted | The two endpoint numbers from W2a-1 | Observational: feeds the 1 TB trigger (9.8) |

## Tenancy registrations (every new table)

| Table | RLS forced in creating migration | Org cascade | Org merge | Export | Device delete | Device move | Install boundary | Canary | rls-coverage |
|---|---|---|---|---|---|---|---|---|---|
| `device_rollups_5m` (+ `process_rollups_5m` if G1 splits) | yes, parent and every leaf via `breeze_converge_timeseries_rls` | `CORE_ORG_CASCADE_DELETE_ORDER` | `REPOINT_TABLES` | all numeric columns `included` | `CORE_DEVICE_CASCADE_DELETE_TABLES` | `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (restamp); trigger lists leaves automatically | `history` | add parent; update `LISTED_ROOTS` | shape 1, automatic; leaves carry FORCE and four policies |
| `device_rollups_1h`, `device_rollups_1d` | same | same | same | same | same | same | `history` | same | same |
| `device_metrics_v2` | same | same | same | `interface_stats`, `custom_metrics` `excludedOpen`; rest `included` | same | same | `history` | same | same |
| `device_process_samples_v2` | same | same | same | `top_processes` `excludedOpen` | same | same | `history` | same | same |
| `metric_rollup_wide_coverage` | yes (ordinary table) | `CORE_ORG_CASCADE_DELETE_ORDER` | a policy that deletes the source org's rows and resets the target's (coverage of merged rows cannot be assumed contiguous); the wave picks the registry's policy kind | all columns `included` | — (no `device_id`) | — | — | optional | shape 1, automatic |
| `metric_storage_state` | not tenant-scoped; seeded with its single row by its migration | — | — | — | — | — | — | — | `PLATFORM_INFRASTRUCTURE_TABLES` |

Rows above apply to `process_rollups_5m` in full if G1 splits the five-minute table. Export classifications list **every** column, identifiers and timestamps included. The canary function walks each new parent's partition tree through `pg_inherits`, as it does for `metric_rollups` (`migrations/2027-02-19-150000-policy-predicate-canary-tables-3.sql:25-48`). rls-coverage's FORCE and four-policy checks (`:1863`, `:2117`) select leaves only; W2b-1 extends them to partitioned parents (`relkind = 'p'`) so a parent without policies cannot pass. Partitions are never registered (the `metric_rollups` precedent). The old tables (`metric_rollups`, `device_metrics`, `device_process_samples`) stay registered until W4a. The org-cascade and export suites fail only under **Integration Tests**; dispatch CI per branch if a PR is not in a native stack (`docs/agents/tenancy-rls.md:89`).

## Global constraints

- Hand-written SQL migrations, idempotent, no inner `BEGIN/COMMIT`, system scope elected before any write (`apps/api/migrations/README.md:60-107`). Never edit or rename a shipped migration.
- No DDL on the request path. Partition DDL only through `SECURITY DEFINER` functions that take a table from a fixed list and a date.
- A catch around a query wraps the query in `withDbTransaction` with the catch outside it; never inside a `Promise.all` (`docs/agents/tenancy-rls.md:21-31`).
- Every module read takes a tenant scope and both time bounds as required arguments.
- No setting page is added. New env vars are operator settings (settings Rule 9: zero places before, zero after).
- Public repo: no deployment names, hosts or provider names in code, comments, PRs or docs.

## Review focus

Tenancy registration completeness (grep, do not judge); RLS on every leaf; the coverage gates in `metric_storage_state`; rollback from each release to the one before; mixed-version workers at W2b-2 and W3b; `ON CONFLICT` column sets in the two five-minute passes (the process pass must not overwrite device columns, and the reverse). From Gate B: the boot check runs before the migration loop and counts rows, not only markers (D11); the generation fence admits exactly one generation back (O3); truncation markers per table (D3); the coverage gate's org rules (P12); the switch hold and disk preflight (D2).

---

## Wave overview

| Key | Title | Needs | Model | Lab gate | Rigor |
|---|---|---|---|---|---|
| W2a-1 | `metricsStore` skeleton, boundary contract test, two endpoint numbers, reserved table names | — | Opus worker; Codex medium for the gauge and counter | — | high (boot sweep) |
| W2a-2 | Rollup readers and writer behind the module | W2a-1 | Codex medium, Opus reads the diff | — | low |
| W2a-3 | "Latest" and process-sample readers behind the module, bounded; report top consumers fixed | W2a-1 | Opus (per-reader lookback) | — | low (behaviour per D5, D6) |
| W2a-4 | Remaining raw readers, raw writers and outcome probes behind the module | W2a-1 | Codex medium, Opus reads the diff | — | low |
| W2b-1 | Lifecycle functions, wide rollup tables, coverage and state tables, registrations, lifecycle job (drops default off, overdue alarm) | W2a-1 released; G1 | Opus worker; Codex medium for registrations | G1 before; G2 before hosted drops | high |
| W2b-2 | Dual write, coverage marker, hourly/daily backfill, export field mapping | W2b-1, W2a-2 | Opus | — | high |
| W2b-3 | Reader switch by coverage, detector view, episode age limit, RCA grain fallback, AI fleet p95 over 7 days | W2b-2 | Opus | G3 part B before its release; G3 part A runs on its build | high |
| W2b-4 | (only if G3 part A fails) Detectors on wide columns | W2b-3, G3 part A failed | Opus | G3 part A re-run | high |
| W2c-1 | Stop narrow fixed-series and SNMP rollup writes behind the coverage gate; 30-day five-minute default; partial anomaly backfill | W2b-3 released; G3 part A | Opus | G3 part A passed | high |
| W2c-2 | Retire narrow partitions after a seven-day grace | W2c-1 | Opus | — | high (data deletion) |
| W3a | Raw `_v2` tables, registrations, module reads both, generation check, self-hosted drop default on, switch disk requirement published | W2b-1 in production; all W2a; W2b-2; G2 on 16/17/18 | Opus worker; Codex medium for registrations | G2 | high |
| W3b | Raw writer switch (hold setting, disk preflight), queue fence, per-table old-table `TRUNCATE`, discard counter | W3a released | Opus | G4 | high |
| W4a | Pre-migration boot check; unreference `metric_rollups` and the old raw tables; generation 3 | W2c-2 and W3b done on hosted | Opus for the boot check; Codex medium for the registrations, Opus reads the diff | — | high (registrations, boot refusal) |
| W4b | Drop them | W4a released | Opus | — | high |

---

## W2a-1 — `metricsStore` skeleton, boundary contract, endpoint numbers, reserved names

**Goal.** The module exists with its write, read and tenant-operation surface declared; a contract test fails when a file outside it names a metric table (frozen allowlist of today's offenders, which only shrinks); the metrics endpoint shows bytes in metric tables and metric rows written; every P2 table name is known to the boot sweep.

**Facts (re-check at wave start).** Boot sweep `src/extensions/tenancyTripwire.ts:76-97`, `:380-417` (V). Gauge precedent `src/services/dbStorageMetrics.ts:127-206`, started at `src/index.ts:1895` (V). Counter precedent `src/services/retentionMetrics.ts:260-270` (V). Writers `src/routes/agents/heartbeat.ts:2105`, `src/routes/agents/processSample.ts:47`, `src/services/metricRollups.ts:288-757` (V).

**Files.**
- Create `src/services/metricsStore/index.ts` (public surface), `src/services/metricsStore/types.ts` (`TenantScope`, `TimeRange` with required `from` and `to`, `Grain`), `src/services/metricsStore/tables.ts` (the only list of metric table names, logical source names kept separate), `src/services/metricsStore/storageMetrics.ts` (gauge sampler, counter).
- Create `src/services/metricsStore/boundary.contract.test.ts`.
- Modify `src/extensions/tenancyTripwire.ts` (add `CORE_RESERVED_TABLE_NAMES` to `coreTableNames()`), `src/index.ts` (start the sampler beside `startDbStorageSampler()`, `:1895`; the gauge runs in the API role only, as `dbStorageMetrics.ts` does; the counter registers on the shared registry at import, per process, `src/services/metricsRuntime.ts:14-22`, so the worker's rollup writes appear on the worker `/metrics` without a change to `src/worker.ts`), the three writers (`src/routes/agents/heartbeat.ts`, `src/routes/agents/processSample.ts`, `src/services/metricRollups.ts`: increment the counter only; no other change).
- Create tests `src/extensions/tenancyTripwire.reservedNames.test.ts`, `src/services/metricsStore/storageMetrics.test.ts`, `src/__tests__/integration/metricsStoreStorageMetrics.integration.test.ts`.

**Produces.**
```ts
// src/services/metricsStore/types.ts
export interface TimeRange { from: Date; to: Date }            // both required
export type Grain = 'raw' | '5m' | '1h' | '1d';
export interface TenantScope {                                  // resolved by the caller (P11)
  orgIds: readonly string[];                                     // never empty
  siteIds?: readonly string[];                                   // caller's site restriction, applied before aggregation
  deviceIds?: readonly string[];
}
// src/services/metricsStore/index.ts (surface; bodies arrive in W2a-2..4)
export { recordSample, recordProcessSample, writeRollups } from './write';
export { latest, series, fleetAggregate, interfaceHistory, processSnapshot, telemetryFreshness } from './read';
```

**Tests (red first).**
- [ ] `boundary.contract.test.ts`: scans `src/**/*.ts` (not tests, not migrations) for `metric_rollups`, `device_metrics`, `device_process_samples`, the Drizzle symbols `metricRollups`, `deviceMetrics`, `deviceProcessSamples`, and `sql.identifier(` with a metric table literal; fails on any file outside `src/services/metricsStore/` that is not in `FROZEN_ALLOWLIST` (each entry carries a reason and the wave that removes it). Logical source-name strings in `metricAnomalyEpisodeKeys.ts` and CHECK-backed `source_table` filters are matched by a separate, permanent allowlist with the reason "logical source name". Red: write the test with an empty allowlist, watch it list today's files, then freeze that list. A second case fails when an entry is added to the frozen list (count can only fall).
- [ ] `tenancyTripwire.reservedNames.test.ts`: `coreTableNames()` contains every reserved name (every P2 name including `metric_rollup_wide_coverage`, `metric_storage_state` and the optional `process_rollups_5m`) and does not contain an arbitrary unknown name, so the sweep still trips on it. Then run `extensionTenancyRls.integration.test.ts` to confirm the one-directional inventory check accepts names with no table yet (self-review item).
- [ ] `storageMetrics.test.ts`: the sampler (injected query, the `createDbStorageSampler(deps)` pattern, `src/services/dbStorageMetrics.ts:78`) publishes one gauge sample per table label; the counter helper increments `breeze_metric_rows_written_total{table}` by the row count; one heartbeat with metrics increments `{table="device_metrics"}` by one (route test with the existing heartbeat mocks).
- [ ] `metricsStoreStorageMetrics.integration.test.ts`: on real Postgres, the gauge for `metric_rollups` equals `pg_total_relation_size` summed over the parent and every leaf found through `pg_inherits` (the table is already partitioned in the test database).

**Migrations.** None. **Tenancy registrations.** None (no table is created; the reserved names only teach the boot sweep). **Needs.** Nothing. **Model.** Opus wave worker; group C delegated to Codex medium, Opus reads the diff. **Lab gates.** None.

**Parallel groups.** A = tripwire change + test (Opus reads closely). B = module skeleton + contract test. C = gauge and counter (Codex medium). A, B, C file-disjoint except `src/index.ts` (C only).

**Rollout / rollback.** No behaviour change except two new series: the gauge on `/metrics/scrape`, the counter there and on the worker `/metrics`. Rollback: nothing to undo. **Must ship one release before W2b-1** (P4).

**Self-hosters.** Nothing to do. Release notes: two new metrics for watching metric storage size; advance notice (D4) that from the next release tenant exports gain new metric files (the wide rollup tables), with the field mapping to follow in that release.

---

## W2a-2 — Rollup readers and writer behind the module

**Goal.** Every reader and the writer of `metric_rollups` call the module; SQL and response shapes unchanged. Files that read rollups and fall back to raw move whole, so later waves never share a file.

**Files** (all V at the lines in Inputs): `src/routes/devices/metrics.ts` (rollup read `:63-122` and raw fallback `:144-178`), `src/routes/analytics.ts` (`:219-250`, `:544-575`, `:585-610`, `:1601-1633`, `:1636-1663`), `src/routes/metrics.ts` (`:1769-1822`, `:1840-1854`), `src/services/aiToolsPerformance.ts` (`:182-215`, `:345-355`, `:433-498`), `src/services/aiToolsAnalytics.ts:375-419`, `src/services/alertCorrelationRca.ts:813-826`, `:905-914`, `src/services/portal/performanceReadModel.ts` (`:96-121`, `:124-147`, `:150-185`), `src/services/volumeForecastInputs.ts:157-180`, writer entry `src/services/metricRollups.ts:766` (module `writeRollups` wraps it; the SQL stays in `metricRollups.ts`, which joins the allowlist as "rollup SQL, moves in W2b-2"). New: `src/services/metricsStore/read/rollups.ts`, `read/raw.ts` (the fallbacks).

**Stays allowlisted** (reason recorded): `src/services/metricRollups.ts`, `src/services/metricRollupMaintenance.ts`, `src/services/metricRollupRetention.ts`, `src/services/metricAnomalies.ts`, `src/services/metricAnomalyEpisodes.ts` (the review's allowlist: detectors' SQL and maintenance).

**Tests (red first).** Remove this wave's files from `FROZEN_ALLOWLIST` first: the contract test goes red. Then move. Existing suites are the behaviour oracle and must pass unchanged: `src/routes/analytics.test.ts`, `src/routes/metrics.test.ts`, `src/services/aiToolsPerformance{,.outputShape}.test.ts`, `src/services/aiToolsAnalytics.siteScope.test.ts`, `src/services/alertCorrelationRca.test.ts`, `src/services/portal/performanceReadModel.integration.test.ts`, `src/__tests__/integration/deviceVolumeHistoryRead.integration.test.ts`, `src/__tests__/integration/volumeForecastJob.integration.test.ts`. Add one module test per read function on real Postgres (integration) that pins the SQL's tenant filter: a second org's rows never appear.

**Parallel groups.** A = routes (`devices/metrics.ts`, `analytics.ts`, `metrics.ts`). B = services (`aiToolsPerformance.ts`, `aiToolsAnalytics.ts`, `alertCorrelationRca.ts`, `portal/performanceReadModel.ts`, `volumeForecastInputs.ts`). A and B file-disjoint; the allowlist edit is made once, before both.

**Needs.** W2a-1. Parallel with W2a-3 and W2a-4 (file-disjoint by construction). **Model.** Codex medium per group, Opus reads every diff. **Migrations / tenancy registrations.** None. **Lab gates.** None.

**Rollout / rollback.** Pure refactor, with one rule: the module applies the caller's site and device restrictions before aggregating (P11). Rollback: nothing to undo. **Self-hosters.** Nothing.

---

## W2a-3 — "Latest" and process-sample readers behind the module, bounded

**Goal.** `latest(scope, deviceIds, metrics, {lookback})` and `processSnapshot(scope, deviceId, at)` replace every unbounded read; every query gets both bounds (spec §5.6), with the per-reader lookback decided at Gate B (D5, D6).

**Files** (V): `src/routes/devices/core.ts:1239-1247`, `:1510-1521`, `src/services/deviceListQuery/rows.ts:105-109`, `src/services/deviceListQuery/sort.ts:83-87`, `src/services/filterEngine.ts:523-529`, `src/routes/devices/diagnose.ts:91-108`, `src/services/aiToolsDevice.ts:349-352`, `src/services/alertConditions/utils.ts:93-101` (and `:72-88` `getRecentMetrics`, same file), `src/routes/reports/data.ts:668-706`, `src/services/reportGenerationService.ts:722-746`, `src/routes/devices/processSamples.ts:31-66`, `src/services/aiToolsDeviceInventory.ts:271-290`. New: `src/services/metricsStore/read/latest.ts`, `read/processSnapshot.ts`.

**Bounds** (approved at Gate B, D5 and D6):

| Reader | Today | Proposed |
|---|---|---|
| Device list, sort, filter engine | newest row of any age | newest row within the raw retention window, upper bound now + 1 day (same answers today; prunes future partitions later). The sort keeps its online-only rule (`sort.ts:82-87`) |
| Diagnose, alert `getLatestMetric` | newest of any age | 24 h lookback. Only the fallback context changes: threshold evaluation keeps its own duration windows (`getRecentMetrics`, handler results preferred at `src/services/alertConditions/index.ts:384-387`, V) |
| AI device tool | newest 5 of any age | 7 days |
| `reports/data.ts:692-714` (top consumers) | newest 100 rows across the device set, no bound, then deduplicated by device | the report's range, default 30 days; **each device's latest sample inside the range is selected first** (one row per device, through `latest`), then ranked per metric (D6) |
| `reports/data.ts:668-690`, `reportGenerationService.ts:722-746` | optional bounds | default range 30 days when absent |
| Process snapshot, `hasAnySample` | upper bound only / unbounded existence | lower bound = process-sample retention window |

**Tests (red first).** Allowlist entries removed first (red). `src/__tests__/integration/devicesLatestMetricsLateral.integration.test.ts` and `src/services/filterEngine.test.ts` must pass unchanged for the "same answers" rows. New integration cases: a device whose newest row is 2 days old still matches a CPU filter (list semantics kept); diagnose returns nothing for it (24 h); report endpoint with no range returns the 30-day window. **Top consumers (D6), red against today's code:** in `src/__tests__/integration/reportsDataTopConsumers.integration.test.ts`, device A writes 150 in-range samples at 10% CPU and device B one in-range sample at 95%, older than all of A's; today's query returns only A's rows (newest 100 fleet-wide), so B is missing from `topCpu` and the test fails; after the change B ranks first. A second case: a device whose only sample lies outside the range is not ranked.

**Parallel groups.** A = device list, sort, filter, core (`core.ts`, `rows.ts`, `sort.ts`, `filterEngine.ts`). B = diagnose, AI, alerts. C = reports and process samples.

**Model.** Opus: lookback is a behaviour choice per reader. **Needs.** W2a-1. **Migrations / tenancy registrations.** None. **Lab gates.** None (G4 later measures the latest-row plans on partitions). **Rollout / rollback.** Behaviour change only where the table says so; the release note lists them. Rollback restores today's unbounded reads. **Self-hosters.** Nothing.

---

## W2a-4 — Remaining raw readers, raw writers, outcome probes

**Goal.** The rest of the raw access goes through the module: `recordSample`, `recordProcessSample`, `series(raw)`, `interfaceHistory`, `telemetryFreshness`, and the export dataset.

**Files** (V): `src/routes/agents/heartbeat.ts:2105-2133` (insert moves into `recordSample`; still in the beat's transaction, no catch change yet), `src/routes/agents/processSample.ts:47-55`, `src/services/aiToolsExportDatasets/metrics.ts:47-70`, `src/services/outcomeProbes.ts:89-189` (the allowlist of probe tables moves into `metricsStore/tables.ts`), `src/services/metricAnomalyEpisodes.ts:126-160` (`processSnapshotSql` gets its own module helper, `processSnapshotNearest`, because it picks the sample nearest a midpoint while W2a-3's `processSnapshot` picks the latest at or before; the rest of the file stays allowlisted), `src/services/fixMemory/outcomeWatcher.ts:415-418` (indirect consumer of the probes, no change expected; covered by its tests), `src/jobs/alertWorker.ts:10` (unused import removed). Retention jobs (`src/jobs/deviceMetricsRetention.ts`, `processSampleRetention.ts`, `retentionBatch.ts`) stay allowlisted with reason "old-table prune; W3b".

**Tests (red first).** Allowlist entries removed first (red). Oracles: `routes/agents/heartbeat*.test.ts`, `src/services/outcomeProbes.test.ts`, `src/__tests__/integration/exportDatasetsLegacySetBased.integration.test.ts`, `alertConditions/handlers/networkErrors.test.ts`. New: `interfaceHistory` on real Postgres returns the same series as the portal query it replaces for a fixture with two interfaces.

**Parallel groups.** A = writers. B = export, probes, episode snapshot. **Model.** Codex medium, Opus reads every diff (writers are on the agent hot path). **Needs.** W2a-1. **Migrations / tenancy registrations.** None. **Lab gates.** None. **Rollout / rollback.** Pure refactor; rollback has nothing to undo. **Self-hosters.** Nothing.

---

## W2b-1 — Lifecycle functions, wide rollup tables, state table, registrations

**Goal.** The partition lifecycle functions exist for a fixed table list; the wide rollup tables, `metric_rollup_wide_coverage` and `metric_storage_state` exist, empty (state seeded), with forced row security and every registration; partitions exist for the whole retention window of each grain (the backfill writes history); the lifecycle job keeps 14 days of five-minute partitions ahead and, where drops are enabled, drops past the window (D8: off by default in this release; overdue drops alarm); the API ensures today's partitions at start, before ingest. Nothing writes the wide tables yet.

**Needs.** W2a-1 **released** (reserved names); G1 decided one or two five-minute tables. Rigor high.

**Migrations** (placeholder names, after the newest at wave start):
1. `…-timeseries-partition-lifecycle.sql`: schema `breeze_timeseries_staging` (privileges revoked from `PUBLIC`, the `metric_rollups_staging` precedent); `breeze_converge_timeseries_rls(p_relation text)` (owner-only; name checked against the fixed list's leaf pattern; ENABLE + FORCE, the four `breeze_org_isolation_*` policies in the per-statement predicate form introduced by `migrations/2027-02-18-130100-policy-predicate-canary-functions.sql`, `breeze_app` grants; no-op when already converged); `breeze_ensure_timeseries_partition(p_table text, p_day date)` and `breeze_drop_timeseries_partition(p_table text, p_day date, p_cutoff timestamptz)` (`SECURITY DEFINER`, pinned `search_path`, fixed list with grain per table: `device_rollups_5m` day, `device_rollups_1h` month, `device_rollups_1d` month; drop refuses a partition whose upper bound is after `p_cutoff`, and refuses a `p_cutoff` newer than the table's floor (30 days for five-minute, 365 and 730 for the others); create as standalone in the staging schema, then `ATTACH`; `LOCK TABLE ONLY … NOWAIT`; fillfactor set per leaf from G1). Granted to `breeze_app`.
2. `…-device-rollups-wide.sql`: system scope; the three parents (`PARTITION BY RANGE (bucket_start)`), PK `(device_id, bucket_start)`, index `(org_id, bucket_start)`, FKs per P3, P1 columns; ENABLE + FORCE RLS and the four policies on each parent **in this file**; partitions through the ensure function: five-minute from the effective five-minute cutoff through + 14 days; hourly and daily **every month back to their effective retention cutoffs** (548 and 1,095 days by default) through + 3, because the backfill inserts history (Codex review, accepted); `metric_rollup_wide_coverage` (ordinary table, RLS forced and policies in this file, FK `org_id … ON DELETE CASCADE`); `metric_storage_state` (single row seeded here, no `org_id`; platform infrastructure); add the three parents to `breeze_policy_predicate_canary_tables()` (redefine, following `2027-02-19-150000-…canary-tables-3.sql`).

**Files.**
- Create `src/db/schema/metricRollupsWide.ts` (three `pgTable` parents, `metricRollupWideCoverage`, `metricStorageState`), export from `src/db/schema/index.ts`.
- Modify `src/services/tenantCascade.ts`, `src/services/orgMergeRegistry.ts`, `src/services/tenantExportPolicyRegistry.ts`, `src/services/deviceCascadeTables.ts`, `src/routes/devices/core.ts` (`CORE_DEVICE_ORG_DENORMALIZED_TABLES`), `src/services/deviceInstallBoundary/classification.ts`, `src/__tests__/integration/rls-coverage.integration.test.ts` (`PLATFORM_INFRASTRUCTURE_TABLES` for the state table), `src/__tests__/integration/policyPredicateCanary.integration.test.ts` (`LISTED_ROOTS`).
- Create `src/services/metricsStore/lifecycle.ts` (ensure ahead, contiguity check, drops with `NOWAIT` retried outside a transaction, alarm when fewer than three future days; drops run only when `TIMESERIES_PARTITION_DROP_ENABLED` is true, **default false in this wave** (D8); whether or not drops are enabled it publishes `breeze_timeseries_partitions_overdue_drop{table}`, the count of attached partitions entirely older than the table's cutoff, and logs a warning once a day while it is above zero), `src/jobs/timeseriesPartitionLifecycle.ts` (queue `timeseries-partition-lifecycle`, hourly reconcile, daily drop; ensure at worker start), entry in `src/jobs/scheduleRegistry.ts`, worker registration in `src/services/workerRegistry.ts`; an API-start ensure of today and tomorrow for every table in the fixed list, through the function granted to `breeze_app`, before the API reports ready (it needs Postgres only, so it also runs when Redis is unavailable, `src/index.ts:1357-1375`).
- Modify `monitoring/rules/breeze-rules.yml`: an alert when `breeze_timeseries_partitions_overdue_drop` stays above zero for two days (overdue drops while disabled, D8), and when fewer than three future partitions exist.
- Reserved names from W2a-1 are now real tables; leave them in `CORE_RESERVED_TABLE_NAMES` (harmless) or remove them in favour of the barrel (the barrel now exports them).

**Tests (red first).**
- [ ] rls-coverage extended first (red): FORCE and four-policy checks also select partitioned parents (`relkind = 'p'`).
- [ ] Contract suites go red on the bare migration, then green with registrations: `tenantCascade.integration.test.ts`, `tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`, `orgMergeRegistry.integration.test.ts`, `rls-coverage.integration.test.ts` (leaves carry FORCE and policies), `extensionTenancyRls.integration.test.ts`, `routes/devices/cascadeDelete.test.ts`, `routes/devices/moveOrg.coverage.test.ts`, `policyPredicateCanary.integration.test.ts`; full unit suite once (`orgMerge.test.ts` reds only there).
- [ ] New `src/__tests__/integration/timeseriesPartitionLifecycle.integration.test.ts`: ensure creates a converged leaf; catalog invariant (every leaf of each parent has `relrowsecurity`, `relforcerowsecurity`, grants, policies equal to the parent's by command and expression); as `breeze_app`, a cross-tenant insert and select fail against the parent and against a leaf named directly; drop refuses inside the window; a second ensure is a no-op that takes no `ACCESS EXCLUSIVE` (`pg_locks` probe); org delete, device delete, device org move and org merge over rows in two leaves; hourly and daily partitions exist back to the retention cutoff; the API-start ensure creates a missing current partition; with drops disabled (the default), a partition past the cutoff is kept and counted by the overdue gauge, and with drops enabled it is dropped and the gauge returns to zero.
- [ ] Migration tests: `src/db/autoMigrate.test.ts`, `src/db/migrationRlsScope.test.ts`.

**Tenancy registrations.** Every row of the tenancy table for the three wide parents and `metric_rollup_wide_coverage`; `metric_storage_state` as platform infrastructure.

**Parallel groups.** A = migrations (Opus). B = registrations and schema (Codex medium, after A's table shapes are fixed). C = lifecycle job and alert rule (Opus). B and C file-disjoint.

**Model.** Opus wave worker; group B delegated to Codex medium, Opus reads the diff. **Lab gates.** G1 before the migration is written (row size, fillfactor, one or two five-minute tables); G2 before hosted sets `TIMESERIES_PARTITION_DROP_ENABLED=true`.

**Rollout / rollback.** Tables appear empty; the lifecycle job runs and creates partitions; drops stay off (D8). Rollback to release A: boots (reserved names), its delete paths do not list the new tables but the cascades clear them (P3), it never reads them. Hosted turns drops on after G2; self-hosters get drops by default only from W3a's release, after G2 has passed on 16, 17 and 18.

**Self-hosters.** Release note: new empty tables; no action. `TIMESERIES_PARTITION_DROP_ENABLED` exists and is off by default for now; an alert reports partitions that are past their retention but not yet dropped.

---

## W2b-2 — Dual write, coverage marker, hourly and daily backfill

**Goal.** Each rollup run writes the narrow rows as today **and** the wide rows; each wide pass records its coverage per org in the same transaction (P5); hourly and daily wide rows are derived from the wide five-minute table only for buckets whose five-minute inputs are fully covered; a paced reconciler fills every hourly and daily bucket not so covered from the narrow rows (10 device series), replays five-minute holes from raw where raw still exists, and extends coverage when a hole is repaired.

**Needs.** W2b-1, W2a-2. Rigor high.

**Facts.** Writers and orchestration as in Inputs; ML flag gate `src/services/metricRollups.ts:790` applies to both shapes; parked and ephemeral exclusions `src/jobs/metricRollups.ts:104-119` apply to both (V).

**Files.** Create `src/services/metricsStore/write/rollupsWide.ts`: five-minute device pass and process pass, each an `INSERT … ON CONFLICT (device_id, bucket_start) DO UPDATE SET <only its own columns> WHERE <target>.org_id = EXCLUDED.org_id AND (<its columns, p95 included>) IS DISTINCT FROM (EXCLUDED.<same columns>)`, the `SET` list and the distinctness list identical; the org check makes a pass that raced a device org move update nothing rather than write into a row now owned by another org (the move trigger restamps rows, `migrations/2027-02-17-110000-device-group-admissions.sql:488-493`), and the next pass in the new org writes it; hourly and daily derived passes over complete UTC hours and days only. Create `src/services/metricsStore/write/reconcileWide.ts` and `src/jobs/metricRollupWideReconcile.ts` (queue `metric-rollup-wide-reconcile`, paced with the `retentionPacing` env pattern from #14173, cursor by org, month and device; **walks orgs from the narrow table, not from the rollup fan-out list**, so ML-disabled and inactive orgs are reconciled too (P12); for each hourly or daily bucket not inside a verified interval: `INSERT … ON CONFLICT DO UPDATE` from narrow, then extend coverage; five-minute holes inside raw retention: re-run the wide pass from raw; publishes the P12 gate state (`breeze_metric_rollup_coverage_uncovered_orgs`, and per org the oldest uncovered bucket in a log line) and alarms when an org that is in the fan-out stays uncovered for 24 h; **takes the `metric_rollup_maintenance` advisory lock** (`src/services/metricRollupMaintenance.ts:67-68`) so it never runs beside a default drain or a compaction, and refuses to mark an org complete while a drain table or staged leaf exists, reconciling again after it). Modify `src/services/metricRollups.ts` orchestration (`:778-850`) to call the wide passes after the narrow ones in the same run; `src/services/metricsStore/coverage.ts` (the interval rule of P5). Move the narrow SQL from `metricRollups.ts` into `metricsStore/write/rollupsNarrow.ts` and drop `metricRollups.ts` from the allowlist. **Export field mapping (D4):** add a "Metric data in tenant exports" subsection to the metric history section of `apps/docs/src/content/docs/deploy/environment.mdx` (`:490`): each narrow `metric_rollups` series and statistic mapped to its wide file and column, the raw files and their `_v2` successors (same columns, from W3a), and what is no longer exported after release C (SNMP rollups, `sum_value`, `gap_seconds`, `metadata` (already excluded), `top_process_count`, p95 on all but `cpu_percent`, `ram_percent`, `disk_percent`, process series at hourly and daily).

**Tests (red first).**
- [ ] Integration: one run over fixture raw data writes wide rows whose `avg`, `min`, `max`, `count`, p95 equal the narrow rows' values for the same buckets (the narrow writer is the oracle; `real` compared with a tolerance of one unit in the sixth significant digit for min, max, p95).
- [ ] The process pass leaves device columns untouched, and the reverse (seed a row, run the other pass, compare).
- [ ] Re-running a window with unchanged raw data updates zero wide rows (`IS DISTINCT FROM`).
- [ ] Hourly wide minimum equals the minimum of five-minute minima; hourly average is count-weighted; nullable series weighted by their own count.
- [ ] Coverage per org: extended by consecutive passes; reset by a hole; a failed pass for org A leaves org B's interval intact; two workers on overlapping windows leave a correct interval; a B→A→B rollback simulation (wide writes stop for 20 minutes) produces a hole that the reconciler repairs from raw.
- [ ] Reconciler: copies 10 device series only; repairs a partial hourly bucket written from an incomplete first hour (the first pass started mid-hour); resumes from its cursor; is a no-op when re-run; waits while a default-drain table exists (`metric_rollups_default` drain fixture from `metricRollupDefaultDrain.integration.test.ts`).
- [ ] Org-move race: a pass computed for org A after the device moved to org B updates nothing.
- [ ] P12 rules: an org with ML rollups disabled and no narrow rows in the window adds no requirement; an org outside the fan-out (only parked devices) with narrow rows inside raw retention is repaired by the reconciler; a new org with two days of history is covered once its two days are; an org whose wide pass is made to fail keeps the gate closed and raises the alarm.
- [ ] `src/jobs/metricRollups.test.ts` day-schedule walk (`:357-399`) unchanged.

**Migrations / tenancy registrations.** None (the tables arrived in W2b-1; the reconcile queue is not a table). **Model.** Opus. **Lab gates.** None; G3 later runs on the dual-written data.

**Parallel groups.** A = five-minute passes. B = derived passes. C = backfill job, coverage state and the export mapping page. A before B; C parallel.

**Rollout / rollback.** Disk grows by the wide tables (about 5% of the narrow five-minute table, review section 4) plus the hourly and daily copies (a seventeenth of the narrow rows). Mixed versions: an older worker writes narrow only; the passes it runs leave holes in the coverage interval of the orgs it served, which the reconciler repairs. Rollback to the release before: wide writes stop, narrow is complete; on return the coverage marker resets.

**Self-hosters.** Release notes: the rollup job writes a second, much smaller copy; the backfill runs in the background, paced, settings listed. **Advance export notice (D4):** tenant exports now include the wide rollup files; from the next release the narrow file stops receiving device, process and SNMP series and the statistics listed in the field mapping (link); the release that carries W3a adds empty raw `_v2` files, the release after it stops writing the old raw files, and a later release removes them. Each of those releases repeats the notice for the next one.

---

## W2b-3 — Reader switch by coverage, detector view, episode age limit

**Goal.** Module reads come from the wide tables when the data is there; detectors read through `device_rollups_5m_narrow`; the episode clean-bucket count gets an age limit; root-cause evidence past five-minute retention falls back to labelled hourly evidence (D10); the AI fleet tool reports p95 up to 7 days (D7).

**Needs.** W2b-2. Rigor high. **Lab gates.** G3 part B (AI fleet aggregation at 10,000-device row counts) must pass before the release carrying this wave ships; G3 part A (detectors) runs against this wave's build before W2c-1.

**Rules in the module.**
- **Latch first (P10):** once `metric_storage_state.narrow_stopped_at` is set, every read is wide, whatever coverage says.
- Hourly and daily reads, per org: wide when the org's hourly or daily coverage spans the requested range; narrow otherwise.
- Five-minute reads (portal 24 h, AI fleet, RCA), per org: wide when coverage spans `[from, to)`; narrow otherwise.
- **Root-cause evidence (D10).** When the incident window starts before the configured five-minute retention boundary (`METRIC_ROLLUP_5M_RETENTION_DAYS`, not a hard-coded 30), the evidence query reads hourly averages and maxima (no p95). Each evidence item and the gap message name the grain actually read ("over a 1-hour bucket", "no hourly rollups were available"), replacing the hard-coded five-minute wording (`src/services/alertCorrelationRca.ts:833`, `:914`, V). An hourly bucket that only partly overlaps the incident window is marked as such in its summary, so a peak outside the incident is not presented as inside it.
- **AI fleet tool (D7).** `analyze_fleet_metrics` reads five-minute rows for windows up to 7 days **when the org's wide five-minute coverage spans the window**; otherwise it keeps today's rule (five-minute up to 24 h, hourly beyond, p95 NULL past 24 h, `src/services/aiToolsPerformance.ts:438`, V), so a 7-day read never runs against the narrow table. Peak-bucket semantics stay: per device `MAX` of bucket p95, fleet `AVG` of the per-device peaks. The per-device aggregation is computed once (one CTE) and feeds both the top-N and the fleet summary, instead of grouping twice (`:490-522`, V). If G3 part B fails, the 7-day five-minute read is left out of this wave and the result recorded.
- Detectors, per org and per run: wide when coverage spans the run's requested range plus its baseline (24 h, 7 d, or 28 d for seasonal; `src/services/metricAnomalies.ts:1243`, `:1290`); narrow otherwise. An env kill switch (`METRIC_ANOMALY_READ_WIDE=false`) forces narrow until the latch is set.
- Episodes: `minCleanBucketsSql` (`src/services/metricAnomalyEpisodes.ts:97-118`) counts buckets no older than the five-minute retention window.

**Migration.** `…-device-rollups-5m-narrow-view.sql`: `CREATE OR REPLACE VIEW device_rollups_5m_narrow WITH (security_invoker = true) AS …` unpivoting the 16 series with each series' real `metric_type` (as `src/services/metricRollups.ts:18-29`, `:83-94` write it) and `source_table` set to the logical names (`'device_metrics'`, `'device_process_samples'`), `bucket_seconds = 300`; a series absent from a bucket yields no row, and a zero count yields `sample_count = 0`, matching the narrow writer's gap rows (`:385-401`, `:538-541`); grants to `breeze_app`. If G3 prefers it, W2b-4's direct column reads replace the view; either passes the gate. A view is not a table: no cascade, merge or export entry (the boot sweep scans `r`, `p`, `m`, `f` only, `tenancyTripwire.ts:380-417`, V).

**Files.** `src/services/metricsStore/read/rollups.ts`, `src/services/metricsStore/coverage.ts`, `src/services/metricsStore/state.ts` (latch), `src/services/metricAnomalies.ts` (table name through a module helper that returns `metric_rollups` or the view), `src/services/metricAnomalyEpisodes.ts`, `src/services/alertCorrelationRca.ts` (grain fallback and labels, D10), `src/services/aiToolsPerformance.ts` (`:433-522`, D7).

**Tests (red first).**
- [ ] The #11559 plan guard (`src/__tests__/integration/metricAnomalyDetectorScanBounds.integration.test.ts`) parameterised over both sources. It matches physical `metric_rollups` leaf names and fixed aliases today (`:290-318`): adapt it to the wide leaves, seed matching partitions, and keep an assertion that fails when the bound is removed (prove the mutation goes red once).
- [ ] Latch: with `narrow_stopped_at` set and coverage reset, reads stay wide.
- [ ] Every `metricAnomal*` integration suite parameterised over narrow and view, same fixture, same anomaly set.
- [ ] Module: a five-minute read starting before the org's `verified_from` comes from narrow; one inside the interval from wide; another org's interval does not count; responses identical on a dual-written fixture.
- [ ] Episode count ignores buckets older than the window.
- [ ] As `breeze_app` in an org context, the view returns only that org's rows (security invoker).
- [ ] RCA (D10), in `src/services/alertCorrelationRca.test.ts`: an incident older than the configured five-minute retention reads hourly rows and every evidence summary says "1-hour"; a retention setting of 45 days moves the boundary; an hourly bucket half outside the incident window is marked as partly overlapping; the gap message names the grain. Red first: today's code reads five-minute rows only and always says "5-minute".
- [ ] AI fleet tool (D7), in `src/services/aiToolsPerformance.test.ts` and an integration case: a 7-day window on a covered org returns non-NULL `peak_p95` equal to the maximum bucket p95 per device; an uncovered org keeps hourly rows past 24 h; the top-N and fleet summary come from one aggregation (the grouped query runs once).

**Tenancy registrations.** None (a view; see Migration). **Model.** Opus.

**Parallel groups.** A = module rules and state. B = view migration and detector switch. C = episode limit, RCA fallback, AI fleet tool. B needs A's helper signature only.

**Rollout / rollback.** Reader behaviour identical by construction except D7 and D10, which only add data that was missing; the switch happens per install when coverage allows. Rollback: the previous release reads narrow, which is still written.

**Self-hosters.** Nothing to do. Release note: the AI fleet tool reports p95 over 7 days once the new tables hold 7 days; root-cause evidence for older incidents uses hourly data and says so.

---

## W2b-4 — (conditional) Detectors on wide columns

Only if G3 part A fails. **Goal.** Rewrite the baseline, growth, process-runaway and seasonal queries to read `device_rollups_5m` columns directly (one lateral per series, or one pass per series family), keeping the #11559 constant bounds. **Files.** `src/services/metricAnomalies.ts`, `src/services/metricAnomalyEpisodes.ts`, the module helper from W2b-3. **Migrations / tenancy registrations.** None (the view may stay for the episode count or be dropped by a later migration). **Tests (red first).** The parameterised suites from W2b-3 are the oracle; add the wide-column source to the parameter list first (red until the rewrite). **Needs.** W2b-3, a failed G3 part A. **Model.** Opus. **Parallel groups.** One group. **Lab gates.** G3 part A re-run before W2c-1. **Rollout / rollback.** Same switch rules as W2b-3; rollback returns to the view.

---

## W2c-1 — Stop narrow fixed-series and SNMP writes; 30-day default

**Goal.** The rollup job stops writing device and process series to `metric_rollups` and stops the SNMP pass entirely (review 9.2); the five-minute default becomes 30 days on the wide table (9.1); the month-based write floor is replaced by the day cutoff for the wide five-minute table.

**Needs.** W2b-3 released; G3 part A passed. Runtime gate: the job keeps writing narrow until the **coverage gate of P12** holds (D12: every narrow row of a gated series inside the effective window, `METRIC_ROLLUP_5M_RETENTION_DAYS` with a floor of 30, lies inside its org's verified interval, so an operator who keeps 90 days waits for 90 days of coverage, a new org only for its own history, and ML-disabled or inactive orgs add no requirement once their rows are covered or aged out), at least 29 days of five-minute coverage wherever an org has that much history (the seasonal baseline), and no drain or staged compaction is pending; then records `narrow_stopped_at` (the latch, P10). An older worker left running could keep writing narrow rows (side-by-side versions are unsupported; the generation check only arrives in W3a), so W2c-2's retire step is repeatable and clears any narrow rows, including rows in `metric_rollups_default`, on every run after retirement.

**Files.** `src/services/metricRollups.ts` and `src/services/metricsStore/write/rollupsNarrow.ts` (narrow passes gated, SNMP pass `:567-694` and the `snmp_metrics` derived iteration at `:833` removed), `src/services/metricRollupRetention.ts` (`fiveMinute` default 90 → 30 at `:28-32`; floor unchanged; the env var now governs the wide five-minute table; `metricRollupRawWriteFloor` `:118-123` gives way to a day floor for the wide table), `src/services/metricsStore/lifecycle.ts` (drop cutoff from the env var), `src/jobs/metricRollups.test.ts`, `src/services/metricAnomalies.ts` (`detectMetricAnomaliesRange`, `:1528`) and `scripts/metric-anomaly-backfill.ts` (O2: a bucket whose baseline window reaches past five-minute retention is skipped; the result carries `partial: true`, the count of skipped buckets and a reason naming the retention boundary; the script prints it and exits 0), docs: `apps/docs/src/content/docs/deploy/environment.mdx` (`:490-497`, the five-minute default) and `apps/docs/src/content/docs/deploy/upgrades.mdx`, and the release notes.

**Tests (red first).** Before the gate opens, a run writes both shapes; after, wide only; SNMP rows are never written; the narrow writer resumes if coverage resets before `narrow_stopped_at` is recorded and stays stopped after; retention default reads 30; the gate opens with an ML-disabled org and an inactive org present (P12 fixtures from W2b-2) and stays shut while a fan-out org has an uncovered row. Anomaly backfill (O2), in `scripts/metric-anomaly-backfill.test.ts` and an integration case: a 31-day backfill whose oldest days lack 28 days of baseline returns `partial: true` with the skipped count and reason and still reports the anomalies it could evaluate; red first, because today the run neither skips nor reports.

**Migrations / tenancy registrations.** None. **Model.** Opus. **Lab gates.** G3 part A passed before this wave merges. **Parallel groups.** A = narrow stop, SNMP removal, retention default, docs. B = anomaly backfill partial result. File-disjoint.

**Rollout / rollback.** Rollback to the release before: it writes narrow again (harmless; W2c-2 drops it later) and reads per coverage. Mixed versions: an older worker may keep writing narrow fixed series; W2c-2 removes them with the partitions.

**Self-hosters.** Release note: five-minute detail now kept 30 days by default (was 90), set `METRIC_ROLLUP_5M_RETENTION_DAYS` to keep more; SNMP rollups are no longer written (no screen read them); tenant exports no longer contain the series and statistics listed in the field mapping going forward (D4, announced in release B); narrow history is retired seven days after the narrow stop unless delayed (W2c-2, D9); anomaly backfills older than the five-minute window return a partial result (O2).

---

## W2c-2 — Drop narrow partitions

**Goal.** After a grace period following `narrow_stopped_at` (seven days by default, D9, and never less than one rollup lookback), a dedicated retirement step drops every `metric_rollups` month (attached partitions: no lock on `devices` or `organizations`, `migrations/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql:33-35`, V), the default partition's rows and any compaction leftovers, leaves the parent empty and records `narrow_retired_at`. The existing drop function cannot do it: it refuses months inside 730 days and takes its `NOWAIT` prelock only for staged leaves (`:350-354`, `:385-406`, V; Codex review, accepted). After retirement the ordinary ensure, drain and compaction steps for `metric_rollups` stop (`src/services/metricRollupMaintenance.ts:684-695` would otherwise create months again).

**Needs.** W2c-1. Rigor high (data deletion).

**Migration.** `…-metric-rollups-retire.sql`: `breeze_retire_metric_rollup_partition(p_month date)` (`SECURITY DEFINER`, owner-only grant path as the existing functions; refuses unless `metric_storage_state.narrow_stopped_at` is set and older than the grace passed in by the job, and never less than the rollup lookback; `NOWAIT` locks on parent and leaf, and on `devices` and `organizations` whenever a standalone table with foreign keys is involved; one month per call).

**Files.** `src/services/metricRollupMaintenance.ts` (new "retire" step, gated on state; skips ensure, drain and compaction once `narrow_retired_at` is set), `src/jobs/metricRollupMaintenance.ts`, env `METRIC_ROLLUP_NARROW_RETIRE_DELAY_DAYS` (**default 7**, D9; an operator can lengthen it to export the narrow history first, or set 0 to retire after one lookback; documented in `apps/docs/src/content/docs/deploy/environment.mdx`).

**Tests (red first).** `src/__tests__/integration/metricRollupPartitionMaintenance.integration.test.ts` and `metricRollupBucketRetention.integration.test.ts` extended: retire does nothing before `narrow_stopped_at` + seven days by default (and before + lookback when the delay is 0); a delay of 30 holds it for 30 days; then drops every month and the default's rows; never touches the wide tables; a held lock on a leaf makes it retry, not wait; org delete and export still succeed on the empty parent.

**Tenancy registrations.** None change (`metric_rollups` stays registered until W4a). **Model.** Opus. **Parallel groups.** A = retire function migration. B = maintenance step, env, docs; B after A's signature. **Lab gates.** None (G2 covered attached drops).

**Rollout / rollback.** Irreversible after the grace: the narrow history is gone (hourly and daily device series live on in the wide tables; process hourly/daily and SNMP rollups are not kept, by 9.2). Rollback to the release before: it finds an empty narrow table and reads by coverage from wide.

**Self-hosters.** Release note: disk returned seven days after the narrow stop; how to delay with `METRIC_ROLLUP_NARROW_RETIRE_DELAY_DAYS`. This release is a required stop (P9).

---

## W3a — Raw `_v2` tables, registrations, module reads both

**Goal.** `device_metrics_v2` and `device_process_samples_v2` exist, daily-partitioned, empty, registered; the lifecycle job maintains them; the module reads both old and new for every raw read; the rollup passes read raw through the module.

**Needs.** W2b-1 running in production (lifecycle proven on the five-minute table), all W2a waves and W2b-2 merged (the rollup raw scans at `src/services/metricRollups.ts:309`, `:339`, `:483` must already sit in the module's writer files), G2 passed on 16, 17 and 18 with the results recorded on #14168. Rigor high.

**Migration.** `…-raw-timeseries-v2.sql`: both parents with today's columns (spec §5.2: `"timestamp"` without time zone for metrics, `timestamptz` for process samples), PK `(device_id, "timestamp")`, index `(org_id, "timestamp" DESC)`, no BRIN, FKs per P3; ENABLE + FORCE and policies **in this file**; add both to the lifecycle function's fixed list and extend `breeze_converge_timeseries_rls`'s accepted leaf-name pattern (redefine all three), first partitions today through + 14; add both parents to the canary list.

**Files.** Schema `src/db/schema/devices.ts` (two parents); the registrations as in W2b-1 (export: jsonb columns `excludedOpen`); `src/services/metricsStore/read/raw.ts`, `read/latest.ts` (until the old table is truncated, read the newest row per device from **both** tables and take the newer: after a rollback to this release writes go to the old table again, so "new table first" would return a stale row; Codex review, accepted), range and top-N reads merge both tables **before** ordering, aggregation and `LIMIT` (latest five, newest 100, and the export's keyset pagination on `(device_id, timestamp)` with microsecond timestamps keep today's semantics, `src/services/aiToolsDevice.ts:349-352`, `src/routes/reports/data.ts:692-714`, `src/services/aiToolsExportDatasets/metrics.ts:54-73`), `src/services/metricsStore/tables.ts`; rollup raw reads (`src/services/metricsStore/write/rollupsWide.ts`, `rollupsNarrow.ts` if still present) read both. **Generation check (P7):** `src/services/metricsStore/generation.ts`, called at scheduling, enqueue and execution by `src/jobs/metricRollups.ts` (including `enqueueMetricRollupBackfill`, `:259`), `scripts/metric-rollup-backfill.ts`, `src/jobs/deviceMetricsRetention.ts` (including its follow-up enqueue), `src/jobs/processSampleRetention.ts`, the reconcile and lifecycle jobs; each worker heartbeats its generation. This release's code generation is 1; it does not raise `metrics_generation` (still 0). The fence rule is P7's (code generation ≥ `metrics_generation − 1`), and a refused job logs once per process which release to run.
- **Self-hosted drop default (D8):** `TIMESERIES_PARTITION_DROP_ENABLED` defaults to true from this release (`src/services/metricsStore/lifecycle.ts`), because G2 has passed on all three majors; the overdue-drop alert from W2b-1 stays.
- **Switch requirement published one release ahead (D2):** `src/services/metricsStore/storageMetrics.ts` adds `breeze_metric_raw_switch_required_bytes{table}` (the old table's `pg_total_relation_size`) and `breeze_metric_raw_switch_preflight{result}` computed exactly as W3b's preflight will, and the worker logs at start when the preflight would hold, so an operator sees the need a release before it applies.

**Tests (red first).** Contract suites as in W2b-1. New `src/__tests__/integration/rawTimeseriesOverlap.integration.test.ts`: range reads return every sample once across both tables; latest returns the newer of the two heads, including after a simulated rollback that writes the old table while the new holds older rows; top-N and keyset pagination give the same pages as a single table; rollups computed from a window split across both tables equal those from one table; org delete, merge, device delete, device move, export with rows in both tables; with `metrics_generation = 2` a generation-1 job still runs and with `metrics_generation = 3` it exits without work (O3); the drop default reads true; the preflight gauge reports "would hold" when `DB_STORAGE_LIMIT_GB` leaves less headroom than the old tables' size.

**Tenancy registrations.** Every row of the tenancy table for `device_metrics_v2` and `device_process_samples_v2`; the old raw tables stay registered.

**Parallel groups.** A = migration and schema (Opus). B = registrations (Codex medium). C = module reads (Opus). D = generation check, drop default, preflight gauges (Opus). B, C, D after A's shapes are fixed; C and D file-disjoint.

**Model.** Opus wave worker; group B delegated to Codex medium, Opus reads the diff. **Lab gates.** G2 (passed before this wave starts).

**Rollout / rollback.** Nothing is written to the new tables yet; drops turn on for self-hosters. Rollback to the release before: boots (P4), never reads them, cascades clear them on delete (P3), and its drop default is off again (overdue alarm resumes).

**Self-hosters.** Release notes: new empty tables; partition drops now on by default. **Disk planning for the next release (D2):** it moves new samples to the new tables and needs free disk of about the current size of `device_metrics` and `device_process_samples` with their indexes, for 30 and 7 days; the new gauge shows the number and whether the check would pass; `METRIC_RAW_WRITER_SWITCH_HOLD=true` will hold the switch; the early-truncate settings avoid the overlap. **Export notice (D4):** from the next release the old raw files stop growing and the `_v2` files carry new samples.

---

## W3b — Raw writer switch, queue fence, old-table `TRUNCATE`

**Goal.** New samples go to the `_v2` tables, unless an operator holds the switch or the disk preflight fails (D2); older workers cannot corrupt rollups; each old table empties itself one of its own windows later, recorded per table (D3).

**Needs.** W3a released; G4. Rigor high.

**Files.**
- `src/services/metricsStore/write/raw.ts`: `recordSample` and `recordProcessSample` target the table named by `metric_storage_state.raw_writer` (cached about 60 s). The insert runs in `withDbTransaction` with the catch outside it; a 23514 whose target relation is the `_v2` parent and which carries no constraint name (missing partition) drops the sample, increments `breeze_metric_samples_discarded_total{table,reason="missing_partition"}`, logs at most once a minute per process with the count since its last line, and alarms through the lifecycle's missing-partition alarm (O1); any other error rethrows. Heartbeat (`src/routes/agents/heartbeat.ts`, call site from W2a-4) and process-sample route (`src/routes/agents/processSample.ts`: catch outside the transaction, **answer 201**, O1) adapt.
- Fence (P7, O3): this release's code generation is 2; raise `metrics_generation` to 2; move the rollup and prune jobs to new queue names and remove the old repeatables; set `raw_writer = 'v2'` only when no live worker heartbeats a generation below 2, the old queues hold no waiting, delayed or active job, **no hold is set**, and **the disk preflight passes**; re-check hourly, alarm after 24 h, and re-validate after a rollback (a rollback resets nothing in the database, so the check runs on every start). After the switch, generation-1 (W3a) code stays admitted (one-release rollback).
- **Hold setting (D2):** `METRIC_RAW_WRITER_SWITCH_HOLD=true` keeps the switch pending (writers stay on the old tables, which the module reads; nothing is truncated); the state is logged at start and published on `breeze_metric_raw_switch_preflight{result="held"}`. Setting it after the switch does not switch back (that is a rollback, below).
- **Disk preflight (D2)**, in `src/services/metricsStore/switchPreflight.ts`: required bytes = for each old table without an early-truncate request, its `pg_total_relation_size` times a safety margin (1.2 unless G4 shows otherwise); a table with an early-truncate request needs nothing, because it is emptied right after the switch. When `DB_STORAGE_LIMIT_GB` is a byte value (`src/services/dbStorageMetrics.ts:46`), headroom = limit − `pg_database_size`, and the switch waits, with an alarm naming the bytes short and the three remedies (free or raise the limit, set early truncate, set the hold), until headroom ≥ required. SQL cannot see the volume's free space (`src/services/dbStorageMetrics.ts:21-24`, V), so when the limit is `host` or unset the preflight cannot measure: it logs the requirement and proceeds, and the release notes tell such operators to check disk or set the hold before upgrading (default chosen to keep the switch automatic, D2; see "Gate B follow-ups").
- Old-table retention: paced deletes continue on the old tables (spec OD 4 A). `breeze_app` has no `TRUNCATE` (`src/db/ensureAppRole.ts:88-91`), so a migration adds `breeze_truncate_legacy_raw_table(p_table text)` (`SECURITY DEFINER`, fixed list of the two old tables, `NOWAIT`). New `src/services/metricsStore/legacyTruncate.ts` evaluates **each table on its own** (D3): it calls the function for a table only when `raw_writer = 'v2'` has been set for longer than the API flag cache plus the longest request, the final overlap rollup window has completed for every org, and that table's newest row is older than **that table's** retention cutoff (30 days for `device_metrics`, 7 for `device_process_samples` by default), or the operator asked for an early truncate of that table; the function re-checks all of this under the lock, truncates, and records that table's `<table>_legacy_truncated_at`. Env `DEVICE_METRICS_LEGACY_TRUNCATE_NOW` and `PROCESS_SAMPLES_LEGACY_TRUNCATE_NOW` (operator early truncate, spec OD 4 C) act **once per table**, recorded in `<table>_early_truncate_done_at`: after a rollback that wrote the old table again, the env does not truncate a second time, and the automatic rule applies to the new rows.
- Lifecycle: the `_v2` tables' drop cutoffs from `DEVICE_METRICS_RETENTION_DAYS` and `PROCESS_SAMPLE_RETENTION_DAYS` (existing env, `deviceMetricsRetention.ts:86`, `processSampleRetention.ts:43`, V).

**Tests (red first).**
- [ ] Missing partition on the heartbeat: beat succeeds, sample counted as dropped; on the process-sample POST: 201; an unrelated 23514 still fails (`caughtQueryFaults.ts` to force it, real router on real Postgres).
- [ ] Writer target follows the flag; with the flag unset, writes go to the old table.
- [ ] Fence: with a job left on an old queue, the flag is not set; removing it sets the flag on the next check.
- [ ] `TRUNCATE` runs only when the newest old row is past that table's cutoff; a held lock makes it retry; the early-truncate env runs it at once.
- [ ] Per table (D3): with default retention, `device_process_samples` is truncated and marked at day 7 while `device_metrics` is untouched and unmarked until day 30; after a simulated rollback that writes the old process table again, the early-truncate env set earlier does not truncate again, and the automatic rule truncates once the new rows pass the cutoff.
- [ ] Hold and preflight (D2): with the hold set the flag is never set; with `DB_STORAGE_LIMIT_GB` leaving less headroom than required the flag is not set and the alarm names the shortfall; with early truncate requested for `device_metrics` its requirement is zero and the switch proceeds; with the limit unset the switch proceeds and logs the requirement.
- [ ] Discards (O1): a burst of 1,000 discarded process samples answers 201 each, raises the counter by 1,000 and writes at most one log line per minute.
- [ ] Generation (O3): after the switch a generation-1 job runs; a generation-0 job (simulated) exits without work.
- [ ] Mixed versions (integration): an API process on the previous release writing the old table while this release writes the new; reads see both.

**Migrations.** `…-legacy-raw-truncate.sql`: `breeze_truncate_legacy_raw_table`. **Tenancy registrations.** None change (both old and new raw tables stay registered until W4a). **Model.** Opus. **Lab gates.** G4.

**Parallel groups.** A = writer target, missing-partition handling, discard counter (hot path; Opus reads closely). B = fence, hold, preflight. C = per-table truncate and its migration. A and C file-disjoint; B owns `state.ts` changes and A, C read through its helpers.

**Rollout / rollback.** Rollback to W3a's release (the one release the fence admits, O3): it writes the old table again and reads both, so no gap. Peak disk: old table at full size plus the new one filling, for one window per table, unless the operator truncates early.

**Self-hosters.** Release note, prominent: **free disk of about the current size of `device_metrics` and `device_process_samples` with their indexes is needed for 30 and 7 days after upgrading**; the switch waits when `DB_STORAGE_LIMIT_GB` shows too little headroom and cannot check when it is unset or `host`; `METRIC_RAW_WRITER_SWITCH_HOLD=true` holds it; how to empty each old table early and what that loses (raw history older than the upgrade; summaries remain); **rollback is supported to the previous release only** (also added to `apps/docs/src/content/docs/deploy/upgrades.mdx`); this release is a required stop (P9). Export notice (D4): a later release removes the old raw files from exports.

---

## W4a — Unreference the retired tables

**Goal.** An install that has not finished the required stops refuses to start before any migration is applied (D11); no code, registration or job names `metric_rollups`, `device_metrics` or `device_process_samples` as physical tables; the tables remain, empty. Logical source names stay. The metrics generation advances to 3 (O3).

**Needs.** W2c-2 and W3b complete on hosted. Per install, the boot check of P8 (D11): it runs in `src/db/autoMigrate.ts` before the pending-migration loop; it refuses while any row remains in `metric_rollups` (leaves and default), any drain table or staged leaf remains in `metric_rollups_staging`, or any row remains in either old raw table, whatever the markers say; it passes, recording an exemption, when markers are unset and nothing remains; a refusal names the recovery release (W2c-2's for narrow, W3b's for raw) (P9).

**Files.** New `src/db/metricStorageStopCheck.ts` (the boot check, called from `src/db/autoMigrate.ts` before step 7), its unit test `src/db/metricStorageStopCheck.test.ts` and `src/__tests__/integration/metricStorageStopCheck.integration.test.ts`; `src/services/metricsStore/generation.ts` (code generation 3; the worker raises `metrics_generation` to 3 at start, after the boot check has passed). Registrations (`tenantCascade.ts`, `orgMergeRegistry.ts`, `tenantExportPolicyRegistry.ts`, `deviceCascadeTables.ts`, `routes/devices/core.ts`, `deviceInstallBoundary/classification.ts`); old Drizzle declarations move to `CORE_NON_DRIZZLE_TABLES` until W4b (so the boot sweep still knows them); the old maintenance, retention and compaction jobs; the module's old-table paths; the boundary contract's allowlist entries. Registrations stay **presence-aware** until W4b (a registry entry that is skipped when the table does not exist, including `metric_rollups_default`), because `NOT_CASCADE_SCOPED` alone does not satisfy the FK and install-boundary discovery tests (`src/__tests__/integration/installBoundaryContract.integration.test.ts:35-45`, `src/__tests__/integration/orgCascadeFkOnDelete.integration.test.ts:248-263`; Codex review, accepted). The reserved names stay in the boot sweep's known set until after W4b's drop has run everywhere, so an extension-enabled install does not stop booting between the release and the asynchronous drop (`src/extensions/tenancyTripwire.ts:394-414`).

**Tests (red first).** Boot check first (red, no check exists): refuses with narrow rows and markers unset; refuses with both markers set but rows in `device_metrics` (rollback after truncate); refuses with only a staged leaf in `metric_rollups_staging`; passes on an empty install and records the exemption; when it refuses, a pending fixture migration is not applied; the message names the recovery release. Then: contract suites green in two states, tables present and empty and tables dropped; after start `metrics_generation` is 3 and a generation-1 job exits without work; boundary contract allowlist shrinks.

**Migrations.** None (the boot check is code; it must not be a migration, because it has to run before the migrations). **Tenancy registrations.** Old-table entries become presence-aware (above); no new table.

**Model.** Opus for the boot check and generation; Codex medium for the registration edits, Opus reads the diff. **Parallel groups.** A = boot check and generation (Opus). B = registrations, jobs, module paths, allowlist (Codex medium). File-disjoint. **Lab gates.** None.

**Rollout / rollback.** Rollback to W3b's release is supported (generation 2 ≥ 3 − 1): it finds empty old tables and registrations that still list them. Rollback to W3a's release is fenced.

**Self-hosters.** Release note: this release refuses to start on an install that skipped the required stops, before changing its database, and names the release to run first; rollback to the previous release only.

---

## W4b — Drop the retired tables

**Goal.** Drop `metric_rollups` (parent and leaves; the attached leaves first), its functions and staging schema, and the two old raw tables. The raw tables are standalone with foreign keys, so the drop takes `ACCESS EXCLUSIVE` on `devices` and `organizations` (`migrations/2027-01-19-100000-…:33-35`, V): run it from the worker with `NOWAIT` retries through a `SECURITY DEFINER` function, not as a boot migration; the migration only installs the function.

The function rechecks `narrow_retired_at`, both `<table>_legacy_truncated_at` markers (or their exemptions) and emptiness before each drop. The boot check of W4a stays.

**Needs.** W4a released. **Migrations.** `…-retired-metric-tables-drop.sql`: installs the drop function only (owner-only, fixed list, `NOWAIT`). **Files.** `src/services/metricsStore/retiredTableDrop.ts` and a worker job beside the lifecycle job (`src/jobs/timeseriesPartitionLifecycle.ts`); the presence-aware registrations are removed (the tables are empty, the boot check guarantees it); the `CORE_NON_DRIZZLE_TABLES` entries and reserved names stay until a later release, so an extension-enabled install still boots between this release and its asynchronous drop (W4a). **Tenancy registrations.** Removed for the dropped tables only. **Model.** Opus. **Parallel groups.** One group. **Lab gates.** None (the standalone-table drop lock is the one G2/G4 traced; integration tests cover the retry).

**Tests (red first).** Integration: the drop retries under a held lock on `devices`; refuses while state is incomplete; boot after the drop; contract suites in the dropped state; `src/db/autoMigrate.test.ts`.

**Rollout / rollback.** Irreversible. Rollback to W4a's release boots: its registrations are presence-aware and its boot sweep knows the reserved names. **Self-hosters.** Release note: disk returned; nothing to do.

---

## Wave order and dependencies

| Wave | Needs | Can start |
|---|---|---|
| W2a-1 | — | now |
| W2a-2, W2a-3, W2a-4 | W2a-1 merged | together, in parallel |
| W2b-1 | W2a-1 released; G1 | when both hold |
| W2b-2 | W2b-1, W2a-2 merged | after W2b-1 |
| W2b-3 | W2b-2 merged; G3 part B before its release ships | after W2b-2 |
| W2b-4 | G3 part A failed | only then |
| W2c-1 | W2b-3 released; G3 part A passed | the release after W2b-3 at the earliest |
| W2c-2 | W2c-1 merged | with or after W2c-1 |
| W3a | W2b-1 in production; all W2a waves and W2b-2 merged; G2 on 16, 17 and 18 | can be built in parallel with W2b-3..W2c-2; review 9.5 puts it after step 2. Carries the self-hosted drop default flip (D8) |
| W3b | W3a released; G4 | the release after W3a at the earliest |
| W4a | W2c-2 and W3b done on hosted | later |
| W4b | W4a released | the release after W4a |

**Release rule.** A wave that creates or drops a table never shares a release with the wave that must precede it by a release (A before B; W2b-3 before W2c-1; W3a before W3b; W4a before W4b). If field data after #14166 still shows raw deletes as the main pressure, W3a/W3b may move ahead of W2b-3..W2c-2 (review 6.3); they share the module, the lifecycle functions and W2b-2's writer files.

## Execution split and parallelism

- **Batches.** 1: W2a-1. 2: W2a-2, W2a-3, W2a-4 (file-disjoint by construction: files that read rollups and raw fallbacks sit in W2a-2 only). 3: W2b-1 (after release A and G1). 4: W2b-2, then W2b-3; W3a once W2b-2 has merged and G2 has passed. 5: W2c-1, W2c-2. 6: W3b. 7: W4a. 8: W4b. Each wave is one sub-issue and one PR based on `main`, never stacked.
- **In-wave fan-out.** Each wave lists its parallel groups. The worker runs a group's tasks as concurrent subagents in one worktree; concurrent subagents never `git commit`; the worker commits once per group.
- **Who writes the code.** Each wave has one Claude wave worker (Opus) that delegates implementation to Codex (`gpt-6.3-astra`, effort `medium`; `docs/agents/model-routing.md`), one group per `codex exec` run, tests first. The worker keeps with Claude what the routing keeps: the tenancy decisions (made in this plan), reading every diff before commit, the one independent review round, and the commit, push and PR. "Codex medium" in the overview means the group is mechanical enough for Codex with a diff read; "Opus" means the worker writes or rewrites it.
- **Integration suites.** Every wave from W2b-1 on touches tenancy or cascade code: run the integration contract suites before the PR (`docs/agents/testing.md`), and dispatch `gh workflow run CI --ref <branch>` if the PR is outside a native stack.
- **Lab gates are not wave work.** G1–G4 need the perf lab; a wave worker does not run them. The plan's owner schedules them and records results on #14168.

## Gate B questions as asked (record)

Kept as the record of what was asked; the outcomes are in "Gate B decisions" near the top. Mapping: question 1 → D1, 2 → D2, 3 → D3, 4 → D4, 5 → D5, 6 → D6, 7 (first half) → D7, 7 (second half, drop default) → D8, 8 → D9, 9 → D10, 10 → D11, 11 → D12. O1–O3 were raised by the Gate B review and decided by the owner.

1. **New tables' foreign keys cascade on delete (P3)?** Today `metric_rollups.org_id` and `device_metrics.device_id` have no action. Cascade: a rolled-back release can still delete orgs and devices; delete paths keep explicit deletes. No action: copies today, but an org or device delete fails on a rolled-back install. **Recommend cascade.**
2. **Raw writer switch with no operator switch (spec OD 7 A)?** A: switch in the release after W3a, fenced, automatic. B: operator setting, default off. **Recommend A** (the review's 6.3); hosted can hold the release until its disk check passes.
3. **Old raw table until empty (spec OD 4)?** **Recommend paced deletes continue (A), plus the early-truncate setting (C).**
4. **Tenant export after W2c:** SNMP rollups, process hourly and daily rollups and the `sum` and gap fields leave the export because they are no longer stored (`metadata` is already excluded, `src/services/tenantExportPolicyRegistry.ts:740`). **Recommend accept** (follows 9.2 and 9.4); one release-note line.
5. **"Latest" lookback per reader (W2a-3 table).** **Recommend** list, sort and filters keep "newest of any age" bounded to the retention window; diagnose and alert reads take 24 hours; the AI device tool 7 days.
6. **`GET /reports/data/metrics` top consumers** reads the newest 100 rows across the device set with no time bound (`src/routes/reports/data.ts:691-706`, V). **Recommend** bound to the report range, default 30 days.
7. **AI fleet tool p95 past 24 hours** is always NULL today: it reads hourly rows, which carry no p95 (`src/services/aiToolsPerformance.ts:438`, `:493`; `src/services/metricRollups.ts:737`; V, effect I). **Recommend** fix in W2b-3 by reading five-minute rows up to 7 days (30-day retention allows it). Separately, `TIMESERIES_PARTITION_DROP_ENABLED` default for self-hosters before G2 has passed: **recommend** default on only in the release after G2.
8. **Narrow history retirement (W2c-2) automatic?** **Recommend automatic**, with `METRIC_ROLLUP_NARROW_RETIRE_DELAY_DAYS` for an operator who wants to export first.
9. **Alert root-cause evidence for incidents older than 30 days** (`src/services/alertCorrelationRca.ts:813-826` reads five-minute rows): **Recommend** fall back to hourly averages and maxima (no p95) when the window is past the five-minute retention.
10. **Required upgrade stops enforced at boot (P8, P9)?** From W4a on, a release refuses to start on an install whose narrow history was never retired or whose old raw tables were never emptied, and names the release to run first. A: enforce at boot. B: no check; such an install silently loses access to the history still in the old tables, then W4b drops it. **Recommend A.** It is the first boot refusal of its kind for metrics; the upgrade guide already tells operators to pass through releases with data moves.
11. **Operators who keep five-minute detail longer (`METRIC_ROLLUP_5M_RETENTION_DAYS` above 30):** the narrow stop waits until wide coverage spans their whole window (up to their setting, e.g. 90 days of dual writing). **Recommend** accept: shortening their history without asking would break the setting's promise.

## Independent review

One pass, Codex `gpt-6.3-astra` at `xhigh`, read-only, over this plan, both specs, the tenancy and migration rules and the code at `cb92ec51ec`. It returned 11 blockers, 6 should-fix findings and corrections. Its code claims were checked before use: the drop function's 730-day refusal, the missing `TRUNCATE` grant, the parity check that lets an older binary start, the default drain's hidden rows, the per-org fan-out, the second probe caller, the API start without Redis and the migration loop all read as it said.

**Taken** (each now in the plan): per-org coverage intervals written in the wide pass's transaction instead of one global marker (P5); hourly and daily partitions back to the retention cutoff before the backfill, complete UTC grains, and a reconciler that overwrites partial buckets (W2b-1, W2b-2); the reconciler serialised with the default drain and compaction (W2b-2); a dedicated retirement function, and ordinary maintenance stopped after retirement (W2c-2); the wide-only latch shipped in release B, effective-window coverage, detector coverage relative to the requested range, the root-cause fallback assigned (P10, W2b-3, W2c-1); a generation check one release ahead of the writer switch, at scheduling, enqueue and execution (P7, W3a); both heads compared for "latest" and merges before limits (W3a); a `SECURITY DEFINER` truncate with drain and recheck, early truncate acting once (W3b); the API-start ensure and missing-partition detection by relation (W2b-1, W3b); W3a's dependency on all of W2a and on W2b-2; the conflict guard on `org_id` with identical `SET` and distinctness lists (W2b-2); view semantics and an adapted, non-vacuous scan guard (W2b-3); `process_rollups_5m` registered everywhere, full export column lists, canary recursion, parent checks in rls-coverage, a seeded state row, a cutoff argument on the drop function (tenancy table, W2b-1); presence-aware registrations and reserved names kept until the drop (W4a); site and device restrictions in the module scope (P11); separate snapshot helpers and the indirect consumers (W2a-4); five factual corrections in Inputs and Gate B question 4.

**Disagreements, both positions:**
- *Fencing workers older than W3a* (Codex blocker 7). Codex: drain every incompatible worker before the writer switch. Plan: workers from W3a on are detected by their generation heartbeat and checked at execution; a worker older than W3a cannot be detected by any code shipped now, so the plan relies on the documented rule that two versions are not run side by side (`apps/docs/src/content/docs/deploy/upgrades.mdx:916-918`) and repeats it in W3b's release notes. Residual risk stated in P7.
- *Remedy for installs that skip releases* (Codex blocker 1). Codex: an enforced bridge release **or** compatibility code kept until each install proves completion. Plan: both, split by range: releases B to D keep the code to finish what they started, so skipping inside that span is safe; from W4a on a boot check enforces the required stops (P8, P9). Gate B accepted the boot refusal, with the row-based check of D11.
- *Severity of the conflict-key finding* (Codex should-fix 12). Codex: a pass racing a device org move could write across ownership. Plan: takes the guard (`WHERE <target>.org_id = EXCLUDED.org_id`), but treats it as a correctness requirement of new code, not as a weakness of shipped code: the narrow table keys on `org_id` today, and a device's history moves with the device by design (restamp).

## Gate B follow-ups

- **Disk preflight without a known limit (D2).** SQL cannot see the database volume's free space, so the preflight enforces only when `DB_STORAGE_LIMIT_GB` is a byte value. With `host` or unset it logs the requirement and lets the switch proceed (keeping the switch automatic, as D2 asks); the release before (W3a) publishes the requirement and the hold setting. The alternative, holding until the operator acknowledges, would make the switch manual on every install that has not set the limit. W3b ships the proceed-and-log default unless the owner prefers the hold.
- **A failing org holds the coverage gate (P12).** An org whose wide pass keeps failing while its narrow pass succeeds blocks the narrow stop, with an alarm, rather than losing that org's history. The rules for new, ML-disabled and inactive orgs mean only a real defect can hold it.
- **Rollback fence semantics (O3).** The plan's earlier W3b text said a rollback to W3a works while also fencing every job below the current generation, which would have stopped W3a's rollups after a rollback. The fence now admits generation `current − 1`, and W4a's raise to 3 is what ends W3a support.

## Self-review record

**Resolved at Gate B:** `METRIC_ROLLUP_5M_RETENTION_DAYS` is documented in `apps/docs/src/content/docs/deploy/environment.mdx:490-497` (and in `upgrades.mdx`).


**Not verified by the research (re-check in the wave):**
- That a reserved name for a table that does not exist yet passes `extensionTenancyRls.integration.test.ts` (I: the inventory check is one-directional).
- Whether an older worker that stays up re-registers a repeatable job removed by a newer release (spec §11).
- The lock `TRUNCATE` takes on referenced tables (I: none for outbound keys), and the locks the new tables' foreign keys take at creation (I: `SHARE ROW EXCLUSIVE` for the migration's transaction).
- Whether an existing system state table could hold `metric_storage_state` (I: none found by name), and which policy kind in `orgMergeRegistry.ts` fits the coverage table (delete-and-reset is the intent).
- The re-registration and follow-up enqueue paths behind P7 were read in code, not run.
- Gate B additions, not run: the disk preflight's margin (1.2) and whether `pg_total_relation_size` of the old tables is a fair estimate of the new tables' size for one window (G4 records it); where the worker generation heartbeat lives (a Redis key with a time-to-live or a row; W3a decides); whether the boot check reads `metric_rollups_staging` with the migration connection's privileges (W4a confirms); the AI fleet aggregation at 10,000 devices (G3 part B).
- Detector cost through the view (G3) and the HOT share of wide-row updates (G1): not measured.
- Nothing has been measured at 10,000 agents.
