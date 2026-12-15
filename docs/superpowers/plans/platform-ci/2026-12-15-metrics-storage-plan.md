---
tracking_issue: LanternOps/breeze#14168
related: [13031, 14166, 14173, 7531, 2827, 10829, 11559]
baseline_commit: cb92ec51ec
track: plan
status: drafted (not registered; waves not started)
---

# Metrics Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **Rigor: HIGH** for W2b-1, W2b-2, W2c-1, W2c-2, W3a, W3b, W4a, W4b (migrations, tenancy registration, data deletion). **Rigor: low** for the reader moves (W2a-2, W2a-3, W2a-4): red first, no ceremony.

**Goal:** Store device metric summaries as one row per device per time bucket, keep five-minute detail 30 days, then partition the raw tables by day through new tables, so that at 10,000 agents metric tables fall from about 5.1 TB to about 0.77 TB and summary row writes from about 2,400 a second to 140–240.

**Architecture:** One module, `apps/api/src/services/metricsStore/`, becomes the only code that names a metric table (step 2a). New wide rollup tables (`device_rollups_5m`, `_1h`, `_1d`) are dual-written, then readers switch by data coverage, not by calendar (step 2b). The narrow `metric_rollups` stops being written and its partitions are dropped (step 2c). New daily-partitioned raw tables take the writers; the module reads old and new until the old table ages out, then `TRUNCATE` (step 3). Every new table is born with forced row security and full tenancy registration.

**Tech Stack:** Postgres 16–18 native partitioning, Drizzle (queries only, parent tables modelled as plain `pgTable`), hand-written SQL migrations, BullMQ jobs, Vitest unit and integration suites, prom-client.

**Spec:** `docs/superpowers/specs/platform-ci/2026-12-15-metrics-storage-review.md` (approved 2026-12-15, all eight decisions as recommended) and `docs/superpowers/specs/platform-ci/2026-12-15-timeseries-partitioning-spec.md` (revision 3, aligned with review section 6.2). Step 1 of the review (paced deletes, #14166) merged as PR #14173 (`df1dd9c5ff`) and is not part of this plan.

**Evidence labels.** **V** = read in code at `cb92ec51ec` (the plan's code sweep; about fifteen citations re-read by the author); line numbers drift, so every wave re-checks its facts at start. **I** = inferred, not read or not run. Paths are under `apps/api/` unless they start with `apps/`, `docs/` or `.github/`.

## Inputs (verified on `origin/main` @ `cb92ec51ec` unless marked)

**Narrow rollups today**

- Table: `src/db/schema/analytics.ts:35-65`; one row per `(org, source_table, device, metric_type, metric_name, bucket_seconds, bucket_start)`; `avg/min/max/p95/sum`, `sample_count`, `gap_seconds`, `metadata jsonb` (V). FKs: `org_id REFERENCES organizations(id)` with no action, `device_id … ON DELETE CASCADE` (`migrations/2026-06-18-metric-rollups.sql:6,8`, V).
- Writers, all in `src/services/metricRollups.ts`: device pass `:288-404` (aggregates wide, then unpivots with `CROSS JOIN LATERAL VALUES`), process pass `:427-565` (7 `top_process_*` series, `:83-94`), SNMP pass `:567-694` (dynamic names `oid:md5(…)`), derived hourly/daily pass `:696-757` that reads `metric_rollups` itself (`:746`) and writes p95 as NULL (`:737`); orchestration `:778-850`, ML flag gate `:790`, five-minute write floor clamp `:813-817`, hourly/daily rewrite loop `:833-840` over `device_metrics`, `device_process_samples`, `snmp_metrics` (V).
- Job: queue `metric-rollups` (`src/jobs/metricRollups.ts:13`), `DEFAULT_LOOKBACK_MINUTES = 15` (`:14`), `scan-orgs` every five minutes hard-coded (`:220-232`), per-org `rollup-org-range` jobs (`:136-153`), daily pass only on the run ending at hh:15 (`:66-102`), parked and ephemeral device exclusions (`:104-119`) (V). Backfill script `scripts/metric-rollup-backfill.ts:27` (V).
- Retention: floors 30/365/730 days (`src/services/metricRollupRetention.ts:22-26`), defaults 90/548/1095 (`:28-32`), env `METRIC_ROLLUP_5M_RETENTION_DAYS`, `_HOURLY_`, `_DAILY_` (`:77-83`), month-based write floor `metricRollupRawWriteFloor` (`:118-123`) (V). Maintenance: `src/services/metricRollupMaintenance.ts` (default drain `:444-590`, ensure `:276`, drops `:724-747`, compaction with `NOWAIT` `:784-868`); queue `metric-rollup-maintenance`, cron `13 3 * * *` (`src/jobs/scheduleRegistry.ts:97`) (V).
- SQL functions: `breeze_ensure_metric_rollup_partition`, `breeze_converge_metric_rollup_rls` (latest body `migrations/2027-02-18-130100-policy-predicate-canary-functions.sql:72`, name regex `:72-86`), private schema `metric_rollups_staging` (`migrations/2026-11-10-130000-metric-rollups-bucket-partitions.sql:458`), `breeze_metric_rollup_lock_nowait` (`migrations/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql:50`) (V).

**Readers of `metric_rollups`** (V, file:line of the query)

| Reader | Grain | Series, statistics | Lookback |
|---|---|---|---|
| `src/routes/devices/metrics.ts:63-122` (device chart) | 1h, 1d | 10 device series; weighted avg pivot | request range |
| `src/routes/analytics.ts:219-250`, `:544-575` (`POST /query`); `:1601-1633` (`GET /capacity`) | 1h, 1d / 1d | one metric; avg, min, max, count | request range |
| `src/routes/metrics.ts:1769-1822` (`GET /trends`) | 1d | cpu, ram; weighted avg | 1–30 d |
| `src/services/aiToolsPerformance.ts:182-215` (`analyze_metrics`) | 1h, 1d | 10 series | ≤ 168 h |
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
- "Latest" readers with no lower bound: `src/routes/devices/core.ts:1239-1247`, `src/services/deviceListQuery/rows.ts:105-109`, `src/services/deviceListQuery/sort.ts:83-87`, `src/services/filterEngine.ts:523-529`, `src/routes/devices/diagnose.ts:91-108`, `src/services/aiToolsDevice.ts:349-352`, `src/services/alertConditions/utils.ts:93-101`, `src/routes/reports/data.ts:691-706` (newest 100 rows, no bound), `src/routes/devices/processSamples.ts:46-54`, `:62-66`, `src/services/aiToolsDeviceInventory.ts:271-290` (V).
- Bounded readers: `src/routes/devices/metrics.ts:144-178`, `src/routes/devices/core.ts:1510-1521`, `src/routes/analytics.ts:585-610`, `:1636-1663`, `src/routes/metrics.ts:1840-1854`, `src/routes/reports/data.ts:668-690` (optional bounds), `src/services/reportGenerationService.ts:722-746` (optional bounds), `src/services/aiToolsPerformance.ts:345-355`, `src/services/aiToolsExportDatasets/metrics.ts:47-70`, `src/services/alertConditions/utils.ts:72-88` (`getRecentMetrics`, used by `networkErrors.ts:42`, which reads `interface_stats` at `:63`), `src/services/portal/performanceReadModel.ts:124-147`, `:150-185`, `src/services/metricRollups.ts:306-345`, `:478-488`, `src/services/metricAnomalyEpisodes.ts:126-160`, `src/services/outcomeProbes.ts:142-189` (table chosen at run time, `:89-131`), `src/routes/devices/processSamples.ts:31-40` (V).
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

## Plan calls (differences from, or additions to, the specs)

- **P1. Series.** Five-minute: the 10 device series (`cpu_percent`, `ram_percent`, `ram_used_mb`, `disk_percent`, `disk_used_gb`, `disk_read_bps`, `disk_write_bps`, `bandwidth_in_bps`, `bandwidth_out_bps`, `process_count`; `src/services/metricRollups.ts:18-29`, V) and the 6 process series the runaway detector reads (`src/services/metricAnomalies.ts:944-951`, V); `top_process_count` dropped (no reader, review 2.1). Hourly and daily: the 10 device series. Per series `avg` (`double precision`), `min`, `max` (`real`), `count` (`integer`); `p95` (`real`) for `cpu_percent`, `ram_percent`, `disk_percent` at five minutes only. No `sum`, `gap_seconds`, `metadata`, `updated_at`.
- **P2. Names** (proposed; a wave may rename before its migration ships, never after): `device_rollups_5m`, `device_rollups_1h`, `device_rollups_1d`, view `device_rollups_5m_narrow`, raw `device_metrics_v2`, `device_process_samples_v2`, state table `metric_storage_state`. Whether five-minute device and process series share one table or two (`device_rollups_5m` + `process_rollups_5m`) is decided by lab gate G1, before W2b-1's migration is written.
- **P3. Foreign keys on every new table:** `org_id REFERENCES organizations(id) ON DELETE CASCADE` and `device_id REFERENCES devices(id) ON DELETE CASCADE`, both simple (not composite), so no deferrable rule applies (`docs/agents/tenancy-rls.md:42-43`). `metric_rollups.org_id` and `device_metrics.device_id` have no action today. The cascade lets a release that does not list a new table (an install rolled back) still delete a device or an org. **Gate B question 1.**
- **P4. Names reserved one release ahead.** W2a-1 adds every new table name from P2 to the boot sweep's known set (a new `CORE_RESERVED_TABLE_NAMES` beside `CORE_NON_DRIZZLE_TABLES`, `src/extensions/tenancyTripwire.ts:76-97`). Every later release then boots beside the new tables, which turns "the prior release must already know the tables" into a property of one small early change, not of every wave. The release with W2a-1 must ship before the first release that creates a table.
- **P5. Switches driven by data, not calendar.** Releases reach installs at different times and some skip releases, so "wait 28 days" is a runtime check: `metric_storage_state` records when continuous wide five-minute writing began (reset when a gap longer than 15 minutes is seen), when the hourly and daily backfill finished, and when narrow writes stopped. Readers and the narrow stop consult it. A non-tenant single-row table (`PLATFORM_INFRASTRUCTURE_TABLES`) unless the wave finds an existing system state table that fits (I: none found by name).
- **P6. Detectors move through a view first.** `device_rollups_5m_narrow` (`WITH (security_invoker = true)`) presents wide rows as `(org_id, device_id, source_table, metric_type, metric_name, bucket_seconds, bucket_start, avg_value, min_value, max_value, p95_value, sample_count)`. Detector SQL changes one table name. Lab gate G3 measures it before W2c; if it fails, W2b-4 rewrites the detectors on wide columns.
- **P7. Writer-switch fence for raw tables** (spec §5.3). The worker of the switching release removes the old repeatable rollup and prune jobs and moves them to new queue names; it then sets `metric_storage_state.raw_writer = 'v2'`. The API reads that flag (cached about a minute) and inserts into the new tables only once it is set. Until then it keeps writing the old tables, which the module reads anyway, so a fence that never clears is safe and alarmed.
- **P8. Two-step removal.** Old objects are first unreferenced (code and registrations removed, tables left empty) in W4a, and dropped one release later in W4b, so a rollback from W4b lands on a release that no longer names them, and a rollback from W4a lands on one whose tables still exist.

## Release sequence

| Release | Waves | Must hold |
|---|---|---|
| A | W2a-1 (W2a-2, W2a-3, W2a-4 may ride along) | Ships before any release that creates a table of P2 (P4) |
| B (≥ A+1) | W2b-1, W2b-2 | G1 passed before W2b-1's migration is written; G2 before hosted enables the lifecycle job's drops |
| B or later | W2b-3 | After W2b-2. Five-minute readers switch per read when coverage covers the window; detectors when coverage ≥ 29 days (the 28-day seasonal baseline plus a day). Hourly and daily readers when the backfill has finished |
| C (≥ the release after W2b-3) | W2c-1, W2c-2 | G3 passed. At run time: coverage ≥ 30 days, backfill finished, detectors on the view |
| C or later | W3a | After W2b-1 has run in production (the lifecycle functions proven on the five-minute table) and G2 passed |
| D (≥ W3a's release + 1) | W3b | G4 passed. Disk note in the release notes |
| E | W4a | W2c-2 drops done on hosted; W3b's `TRUNCATE` done on hosted |
| F (≥ E+1) | W4b | — |

Self-hosters who skip releases still get a safe order: every runtime switch reads `metric_storage_state`, and every release after A boots beside every new table.

## Lab gates (perf lab; nothing has been measured at 10,000 agents)

Each gate runs two profiles: the 2,000-agent single-host simulator profile, and a generated data set at 10,000-agent row counts with the simulator driving inserts, sustained writes, long reads and 30 idle-in-transaction sessions. Postgres 16 always; 18 for lock traces and plan shapes. Results go on #14168 as a comment by the owner or the gate runner, not by a wave worker.

| Gate | Before | Measures | Pass |
|---|---|---|---|
| **G1** wide layout | W2b-1's migration | Five-minute row size with the P1 column set; one table vs device + process tables; three upserts per bucket with "skip unchanged" (`IS DISTINCT FROM`) at fillfactor 100/90/70: share of HOT updates, WAL per bucket, bloat after 24 h; hourly and daily wide row size; reads: 7-day device read, latest bucket for 500 devices, fleet top-10 over 24 h | Row size ≤ the review's 0.178 MB a device a day; HOT share recorded; choice of one or two tables recorded |
| **G2** lifecycle | hosted turning on drops; W3a | Lock trace (`pg_locks`) of ensure, attach, drop on 16/17/18 on the five-minute table, including locks on `devices` and `organizations`; time to complete a `NOWAIT` drop under load | Drops complete within 24 h; no lock on `devices`/`organizations` for attached drops |
| **G3** detectors | W2c-1 | Each detector (baseline, growth, process runaway, seasonal 28 d, episode clean-bucket count) through `device_rollups_5m_narrow` under forced RLS in system scope, against today's narrow table: duration, buffers, plan; result parity on the same raw data (`real` minimum and maximum vs `double precision`) | p95 duration no worse than 1.5 × today per detector; identical anomaly sets on the parity run, or differences explained |
| **G4** raw | W3b | Heartbeat p95/p99.9 and pool wait with the savepoint; drop under sustained load; reader plan time at 45 and 380 partitions, generic and custom; "latest" new-first with old fallback vs today; `TRUNCATE` lock trace; peak disk over one window after the switch | Spec §9 success criteria |
| G5 watch | after C on hosted | The two endpoint numbers from W2a-1 | Observational: feeds the 1 TB trigger (9.8) |

## Tenancy registrations (every new table)

| Table | RLS forced in creating migration | Org cascade | Org merge | Export | Device delete | Device move | Install boundary | Canary | rls-coverage |
|---|---|---|---|---|---|---|---|---|---|
| `device_rollups_5m` (+ `process_rollups_5m` if G1 splits) | yes, parent and every leaf via `breeze_converge_timeseries_rls` | `CORE_ORG_CASCADE_DELETE_ORDER` | `REPOINT_TABLES` | all numeric columns `included` | `CORE_DEVICE_CASCADE_DELETE_TABLES` | `CORE_DEVICE_ORG_DENORMALIZED_TABLES` (restamp); trigger lists leaves automatically | `history` | add parent; update `LISTED_ROOTS` | shape 1, automatic; leaves carry FORCE and four policies |
| `device_rollups_1h`, `device_rollups_1d` | same | same | same | same | same | same | `history` | same | same |
| `device_metrics_v2` | same | same | same | `interface_stats`, `custom_metrics` `excludedOpen`; rest `included` | same | same | `history` | same | same |
| `device_process_samples_v2` | same | same | same | `top_processes` `excludedOpen` | same | same | `history` | same | same |
| `metric_storage_state` | not tenant-scoped | — | — | — | — | — | — | — | `PLATFORM_INFRASTRUCTURE_TABLES` |

Partitions are never registered (the `metric_rollups` precedent). The old tables (`metric_rollups`, `device_metrics`, `device_process_samples`) stay registered until W4a. The org-cascade and export suites fail only under **Integration Tests**; dispatch CI per branch if a PR is not in a native stack (`docs/agents/tenancy-rls.md:89`).

## Global constraints

- Hand-written SQL migrations, idempotent, no inner `BEGIN/COMMIT`, system scope elected before any write (`apps/api/migrations/README.md:60-107`). Never edit or rename a shipped migration.
- No DDL on the request path. Partition DDL only through `SECURITY DEFINER` functions that take a table from a fixed list and a date.
- A catch around a query wraps the query in `withDbTransaction` with the catch outside it; never inside a `Promise.all` (`docs/agents/tenancy-rls.md:21-31`).
- Every module read takes a tenant scope and both time bounds as required arguments.
- No setting page is added. New env vars are operator settings (settings Rule 9: zero places before, zero after).
- Public repo: no deployment names, hosts or provider names in code, comments, PRs or docs.

## Review focus

Tenancy registration completeness (grep, do not judge); RLS on every leaf; the coverage gates in `metric_storage_state`; rollback from each release to the one before; mixed-version workers at W2b-2 and W3b; `ON CONFLICT` column sets in the two five-minute passes (the process pass must not overwrite device columns, and the reverse).

---

## Wave overview

| Key | Title | Needs | Model | Lab gate | Rigor |
|---|---|---|---|---|---|
| W2a-1 | `metricsStore` skeleton, boundary contract test, two endpoint numbers, reserved table names | — | Opus worker; Codex medium for the gauge and counter | — | high (boot sweep) |
| W2a-2 | Rollup readers and writer behind the module | W2a-1 | Codex medium, Opus reads the diff | — | low |
| W2a-3 | "Latest" and process-sample readers behind the module, bounded | W2a-1 | Opus (per-reader lookback) | — | low, plus Gate B Q5 |
| W2a-4 | Remaining raw readers, raw writers and outcome probes behind the module | W2a-1 | Codex medium, Opus reads the diff | — | low |
| W2b-1 | Lifecycle functions, wide rollup tables, `metric_storage_state`, registrations, lifecycle job | W2a-1 released; G1 | Opus worker; Codex medium for registrations | G1 before; G2 before hosted drops | high |
| W2b-2 | Dual write, coverage marker, hourly/daily backfill | W2b-1, W2a-2 | Opus | — | high |
| W2b-3 | Reader switch by coverage, detector view, episode age limit | W2b-2 | Opus | G3 runs on this wave's build | high |
| W2b-4 | (only if G3 fails) Detectors on wide columns | W2b-3, G3 failed | Opus | G3 re-run | high |
| W2c-1 | Stop narrow fixed-series and SNMP rollup writes; 30-day five-minute default | W2b-3 released; G3 | Opus | G3 passed | high |
| W2c-2 | Drop narrow partitions | W2c-1 | Opus | — | high (data deletion) |
| W3a | Raw `_v2` tables, registrations, module reads both | W2b-1 in production; W2a-3, W2a-4; G2 | Opus worker; Codex medium for registrations | G2 | high |
| W3b | Raw writer switch, queue fence, old-table `TRUNCATE` | W3a released | Opus | G4 | high |
| W4a | Unreference `metric_rollups` and the old raw tables | W2c-2 and W3b done on hosted | Codex medium, Opus reads the diff | — | high (registrations) |
| W4b | Drop them | W4a released | Opus | — | high |

---

## W2a-1 — `metricsStore` skeleton, boundary contract, endpoint numbers, reserved names

**Goal.** The module exists with its write, read and tenant-operation surface declared; a contract test fails when a file outside it names a metric table (frozen allowlist of today's offenders, which only shrinks); the metrics endpoint shows bytes in metric tables and metric rows written; every P2 table name is known to the boot sweep.

**Facts (re-check at wave start).** Boot sweep `src/extensions/tenancyTripwire.ts:76-97`, `:380-417` (V). Gauge precedent `src/services/dbStorageMetrics.ts:127-206`, started at `src/index.ts:1895` (V). Counter precedent `src/services/retentionMetrics.ts:260-270` (V). Writers `src/routes/agents/heartbeat.ts:2105`, `src/routes/agents/processSample.ts:47`, `src/services/metricRollups.ts:288-757` (V).

**Files.**
- Create `src/services/metricsStore/index.ts` (public surface), `src/services/metricsStore/types.ts` (`TenantScope`, `TimeRange` with required `from` and `to`, `Grain`), `src/services/metricsStore/tables.ts` (the only list of metric table names, logical source names kept separate), `src/services/metricsStore/storageMetrics.ts` (gauge sampler, counter).
- Create `src/services/metricsStore/boundary.contract.test.ts`.
- Modify `src/extensions/tenancyTripwire.ts` (add `CORE_RESERVED_TABLE_NAMES` to `coreTableNames()`), `src/index.ts` (start the sampler beside `startDbStorageSampler()`), the three writers (increment the counter only; no other change).

**Produces.**
```ts
// src/services/metricsStore/types.ts
export interface TimeRange { from: Date; to: Date }            // both required
export type Grain = 'raw' | '5m' | '1h' | '1d';
export interface TenantScope { orgIds: readonly string[] }      // resolved by the caller, never empty
// src/services/metricsStore/index.ts (surface; bodies arrive in W2a-2..4)
export { recordSample, recordProcessSample, writeRollups } from './write';
export { latest, series, fleetAggregate, interfaceHistory, processSnapshot, telemetryFreshness } from './read';
```

**Tests (red first).**
- [ ] `boundary.contract.test.ts`: scans `src/**/*.ts` (not tests, not migrations) for `metric_rollups`, `device_metrics`, `device_process_samples`, the Drizzle symbols `metricRollups`, `deviceMetrics`, `deviceProcessSamples`, and `sql.identifier(` with a metric table literal; fails on any file outside `src/services/metricsStore/` that is not in `FROZEN_ALLOWLIST` (each entry carries a reason and the wave that removes it). Logical source-name strings in `metricAnomalyEpisodeKeys.ts` and CHECK-backed `source_table` filters are matched by a separate, permanent allowlist with the reason "logical source name". Red: write the test with an empty allowlist, watch it list today's files, then freeze that list. A second case fails when an entry is added to the frozen list (count can only fall).
- [ ] Tripwire unit test: a reserved name in the catalog does not trip the sweep; an unknown name still does.
- [ ] Gauge test: the sampler sums `pg_total_relation_size` over each metric parent and its partitions (`pg_inherits`), per table label; counter test: one heartbeat with metrics increments `breeze_metric_rows_written_total{table="device_metrics"}` by one.

**Migrations.** None.

**Parallel groups.** A = tripwire change + test (Opus reads closely). B = module skeleton + contract test. C = gauge and counter (Codex medium). A, B, C file-disjoint except `src/index.ts` (C only).

**Rollout / rollback.** No behaviour change except two new series on `/metrics/scrape` and the worker `/metrics`. Rollback: nothing to undo. **Must ship one release before W2b-1** (P4).

**Self-hosters.** Nothing to do. Release note: two new metrics for watching metric storage size.

---

## W2a-2 — Rollup readers and writer behind the module

**Goal.** Every reader and the writer of `metric_rollups` call the module; SQL and response shapes unchanged. Files that read rollups and fall back to raw move whole, so later waves never share a file.

**Files** (all V at the lines in Inputs): `src/routes/devices/metrics.ts` (rollup read `:63-122` and raw fallback `:144-178`), `src/routes/analytics.ts` (`:219-250`, `:544-575`, `:585-610`, `:1601-1633`, `:1636-1663`), `src/routes/metrics.ts` (`:1769-1822`, `:1840-1854`), `src/services/aiToolsPerformance.ts` (`:182-215`, `:345-355`, `:433-498`), `src/services/aiToolsAnalytics.ts:375-419`, `src/services/alertCorrelationRca.ts:813-826`, `:905-914`, `src/services/portal/performanceReadModel.ts` (`:96-121`, `:124-147`, `:150-185`), `src/services/volumeForecastInputs.ts:157-180`, writer entry `src/services/metricRollups.ts:766` (module `writeRollups` wraps it; the SQL stays in `metricRollups.ts`, which joins the allowlist as "rollup SQL, moves in W2b-2"). New: `src/services/metricsStore/read/rollups.ts`, `read/raw.ts` (the fallbacks).

**Stays allowlisted** (reason recorded): `src/services/metricRollups.ts`, `src/services/metricRollupMaintenance.ts`, `src/services/metricRollupRetention.ts`, `src/services/metricAnomalies.ts`, `src/services/metricAnomalyEpisodes.ts` (the review's allowlist: detectors' SQL and maintenance).

**Tests (red first).** Remove this wave's files from `FROZEN_ALLOWLIST` first: the contract test goes red. Then move. Existing suites are the behaviour oracle and must pass unchanged: `src/routes/analytics.test.ts`, `src/routes/metrics.test.ts`, `src/services/aiToolsPerformance{,.outputShape}.test.ts`, `src/services/aiToolsAnalytics.siteScope.test.ts`, `src/services/alertCorrelationRca.test.ts`, `src/services/portal/performanceReadModel.integration.test.ts`, `src/__tests__/integration/deviceVolumeHistoryRead.integration.test.ts`, `src/__tests__/integration/volumeForecastJob.integration.test.ts`. Add one module test per read function on real Postgres (integration) that pins the SQL's tenant filter: a second org's rows never appear.

**Parallel groups.** A = routes (`devices/metrics.ts`, `analytics.ts`, `metrics.ts`). B = services (`aiToolsPerformance.ts`, `aiToolsAnalytics.ts`, `alertCorrelationRca.ts`, `portal/performanceReadModel.ts`, `volumeForecastInputs.ts`). A and B file-disjoint; the allowlist edit is made once, before both.

**Needs.** W2a-1. Parallel with W2a-3 and W2a-4 (file-disjoint by construction).

**Rollout / rollback.** Pure refactor. **Self-hosters.** Nothing.

---

## W2a-3 — "Latest" and process-sample readers behind the module, bounded

**Goal.** `latest(scope, deviceIds, metrics, {lookback})` and `processSnapshot(scope, deviceId, at)` replace every unbounded read; every query gets both bounds (spec §5.6), with the per-reader lookback in Gate B question 5.

**Files** (V): `src/routes/devices/core.ts:1239-1247`, `:1510-1521`, `src/services/deviceListQuery/rows.ts:105-109`, `src/services/deviceListQuery/sort.ts:83-87`, `src/services/filterEngine.ts:523-529`, `src/routes/devices/diagnose.ts:91-108`, `src/services/aiToolsDevice.ts:349-352`, `src/services/alertConditions/utils.ts:93-101` (and `:72-88` `getRecentMetrics`, same file), `src/routes/reports/data.ts:668-706`, `src/services/reportGenerationService.ts:722-746`, `src/routes/devices/processSamples.ts:31-66`, `src/services/aiToolsDeviceInventory.ts:271-290`. New: `src/services/metricsStore/read/latest.ts`, `read/processSnapshot.ts`.

**Proposed bounds** (the product call is Gate B question 5):

| Reader | Today | Proposed |
|---|---|---|
| Device list, sort, filter engine | newest row of any age | newest row within the raw retention window, upper bound now + 1 day (same answers today; prunes future partitions later) |
| Diagnose, alert `getLatestMetric` | newest of any age | 24 h lookback |
| AI device tool | newest 5 of any age | 7 days |
| `reports/data.ts:691-706` | newest 100 rows across the device set, no bound | the report's range, default 30 days (Gate B question 6) |
| `reports/data.ts:668-690`, `reportGenerationService.ts:722-746` | optional bounds | default range 30 days when absent |
| Process snapshot, `hasAnySample` | upper bound only / unbounded existence | lower bound = process-sample retention window |

**Tests (red first).** Allowlist entries removed first (red). `src/__tests__/integration/devicesLatestMetricsLateral.integration.test.ts` and `src/services/filterEngine.test.ts` must pass unchanged for the "same answers" rows. New integration cases: a device whose newest row is 2 days old still matches a CPU filter (list semantics kept); diagnose returns nothing for it (24 h); report endpoint with no range returns the 30-day window.

**Parallel groups.** A = device list, sort, filter, core (`core.ts`, `rows.ts`, `sort.ts`, `filterEngine.ts`). B = diagnose, AI, alerts. C = reports and process samples.

**Model.** Opus: lookback is a behaviour choice per reader. **Needs.** W2a-1. **Rollout.** Behaviour change only where the table says so; release note lists them. **Self-hosters.** Nothing.

---

## W2a-4 — Remaining raw readers, raw writers, outcome probes

**Goal.** The rest of the raw access goes through the module: `recordSample`, `recordProcessSample`, `series(raw)`, `interfaceHistory`, `telemetryFreshness`, and the export dataset.

**Files** (V): `src/routes/agents/heartbeat.ts:2105-2133` (insert moves into `recordSample`; still in the beat's transaction, no catch change yet), `src/routes/agents/processSample.ts:47-55`, `src/services/aiToolsExportDatasets/metrics.ts:47-70`, `src/services/outcomeProbes.ts:89-189` (the allowlist of probe tables moves into `metricsStore/tables.ts`), `src/services/metricAnomalyEpisodes.ts:126-160` (`processSnapshotSql` calls `processSnapshot`; the rest of the file stays allowlisted), `src/jobs/alertWorker.ts:10` (unused import removed). Retention jobs (`src/jobs/deviceMetricsRetention.ts`, `processSampleRetention.ts`, `retentionBatch.ts`) stay allowlisted with reason "old-table prune; W3b".

**Tests (red first).** Allowlist entries removed first (red). Oracles: `routes/agents/heartbeat*.test.ts`, `src/services/outcomeProbes.test.ts`, `src/__tests__/integration/exportDatasetsLegacySetBased.integration.test.ts`, `alertConditions/handlers/networkErrors.test.ts`. New: `interfaceHistory` on real Postgres returns the same series as the portal query it replaces for a fixture with two interfaces.

**Parallel groups.** A = writers. B = export, probes, episode snapshot. **Model.** Codex medium, Opus reads every diff (writers are on the agent hot path). **Needs.** W2a-1. **Rollout.** Pure refactor. **Self-hosters.** Nothing.

---

## W2b-1 — Lifecycle functions, wide rollup tables, state table, registrations

**Goal.** The partition lifecycle functions exist for a fixed table list; the wide rollup tables and `metric_storage_state` exist, empty, with forced row security and every registration; the lifecycle job keeps 14 days of five-minute partitions ahead and drops past the window. Nothing writes the wide tables yet.

**Needs.** W2a-1 **released** (reserved names); G1 decided one or two five-minute tables. Rigor high.

**Migrations** (placeholder names, after the newest at wave start):
1. `…-timeseries-partition-lifecycle.sql`: schema `breeze_timeseries_staging` (privileges revoked from `PUBLIC`, the `metric_rollups_staging` precedent); `breeze_converge_timeseries_rls(p_relation text)` (owner-only; name checked against the fixed list's leaf pattern; ENABLE + FORCE, the four `breeze_org_isolation_*` policies in the per-statement predicate form introduced by `migrations/2027-02-18-130100-policy-predicate-canary-functions.sql`, `breeze_app` grants; no-op when already converged); `breeze_ensure_timeseries_partition(p_table text, p_day date)` and `breeze_drop_timeseries_partition(p_table text, p_day date)` (`SECURITY DEFINER`, pinned `search_path`, fixed list with grain per table: `device_rollups_5m` day, `device_rollups_1h` month, `device_rollups_1d` month; drop refuses a partition whose upper bound is after the retention cutoff it is given, floored at the table's minimum; create as standalone in the staging schema, then `ATTACH`; `LOCK TABLE ONLY … NOWAIT`; fillfactor set per leaf from G1). Granted to `breeze_app`.
2. `…-device-rollups-wide.sql`: system scope; the three parents (`PARTITION BY RANGE (bucket_start)`), PK `(device_id, bucket_start)`, index `(org_id, bucket_start)`, FKs per P3, P1 columns; ENABLE + FORCE RLS and the four policies on each parent **in this file**; first partitions (today − 1 through + 14 for five-minute; current month through + 3 for the others) through the ensure function; `metric_storage_state` (single row, no `org_id`, no RLS needed; reviewed as platform infrastructure); add the three parents to `breeze_policy_predicate_canary_tables()` (redefine, following `2027-02-19-150000-…canary-tables-3.sql`).

**Files.**
- Create `src/db/schema/metricRollupsWide.ts` (three `pgTable` parents and `metricStorageState`), export from `src/db/schema/index.ts`.
- Modify `src/services/tenantCascade.ts`, `src/services/orgMergeRegistry.ts`, `src/services/tenantExportPolicyRegistry.ts`, `src/services/deviceCascadeTables.ts`, `src/routes/devices/core.ts` (`CORE_DEVICE_ORG_DENORMALIZED_TABLES`), `src/services/deviceInstallBoundary/classification.ts`, `src/__tests__/integration/rls-coverage.integration.test.ts` (`PLATFORM_INFRASTRUCTURE_TABLES` for the state table), `src/__tests__/integration/policyPredicateCanary.integration.test.ts` (`LISTED_ROOTS`).
- Create `src/services/metricsStore/lifecycle.ts` (ensure ahead, contiguity check, drops with `NOWAIT` retried outside a transaction, alarm when fewer than three future days), `src/jobs/timeseriesPartitionLifecycle.ts` (queue `timeseries-partition-lifecycle`, hourly reconcile, daily drop; ensure at worker start), entry in `src/jobs/scheduleRegistry.ts`, worker registration in `src/services/workerRegistry.ts`.
- Reserved names from W2a-1 are now real tables; leave them in `CORE_RESERVED_TABLE_NAMES` (harmless) or remove them in favour of the barrel (the barrel now exports them).

**Tests (red first).**
- [ ] Contract suites go red on the bare migration, then green with registrations: `tenantCascade.integration.test.ts`, `tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`, `orgMergeRegistry.integration.test.ts`, `rls-coverage.integration.test.ts` (leaves carry FORCE and policies), `extensionTenancyRls.integration.test.ts`, `routes/devices/cascadeDelete.test.ts`, `routes/devices/moveOrg.coverage.test.ts`, `policyPredicateCanary.integration.test.ts`; full unit suite once (`orgMerge.test.ts` reds only there).
- [ ] New `src/__tests__/integration/timeseriesPartitionLifecycle.integration.test.ts`: ensure creates a converged leaf; catalog invariant (every leaf of each parent has `relrowsecurity`, `relforcerowsecurity`, grants, policies equal to the parent's by command and expression); as `breeze_app`, a cross-tenant insert and select fail against the parent and against a leaf named directly; drop refuses inside the window; a second ensure is a no-op that takes no `ACCESS EXCLUSIVE` (`pg_locks` probe); org delete, device delete, device org move and org merge over rows in two leaves.
- [ ] Migration tests: `src/db/autoMigrate.test.ts`, `src/db/migrationRlsScope.test.ts`.

**Parallel groups.** A = migrations (Opus). B = registrations and schema (Codex medium, after A's table shapes are fixed). C = lifecycle job (Opus). B and C file-disjoint.

**Rollout / rollback.** Tables appear empty; the lifecycle job runs. Rollback to release A: boots (reserved names), its delete paths do not list the new tables but the cascades clear them (P3), it never reads them. **Hosted holds the drop step off until G2 passes** (env `TIMESERIES_PARTITION_DROP_ENABLED`, default on for self-hosters only after G2: Gate B question 7).

**Self-hosters.** Release note: new empty tables; no action.

---

## W2b-2 — Dual write, coverage marker, hourly and daily backfill

**Goal.** Each rollup run writes the narrow rows as today **and** the wide rows; hourly and daily wide rows are derived from the wide five-minute table; a paced job copies the 10 device series of existing hourly and daily narrow rows into the wide tables; `metric_storage_state` records coverage.

**Needs.** W2b-1, W2a-2. Rigor high.

**Facts.** Writers and orchestration as in Inputs; ML flag gate `src/services/metricRollups.ts:790` applies to both shapes; parked and ephemeral exclusions `src/jobs/metricRollups.ts:104-119` apply to both (V).

**Files.** Create `src/services/metricsStore/write/rollupsWide.ts` (five-minute device pass and process pass, each an `INSERT … ON CONFLICT (device_id, bucket_start) DO UPDATE SET <only its own columns> WHERE (<its columns>) IS DISTINCT FROM (EXCLUDED.<its columns>)`; hourly and daily derived passes reading `device_rollups_5m` / `_1h`), `src/services/metricsStore/write/backfillWide.ts`, `src/jobs/metricRollupWideBackfill.ts` (queue `metric-rollup-wide-backfill`, paced with the `retentionPacing` env pattern from #14173, cursor by month and device, `ON CONFLICT DO NOTHING`, only buckets before coverage start, marks done in state). Modify `src/services/metricRollups.ts` orchestration (`:778-850`) to call the wide passes after the narrow ones in the same run; `src/services/metricsStore/state.ts` (read and update coverage: set `wide_5m_since` on first write; reset it when the newest wide bucket is more than 15 minutes older than the bucket being written). Move the narrow SQL from `metricRollups.ts` into `metricsStore/write/rollupsNarrow.ts` and drop `metricRollups.ts` from the allowlist.

**Tests (red first).**
- [ ] Integration: one run over fixture raw data writes wide rows whose `avg`, `min`, `max`, `count`, p95 equal the narrow rows' values for the same buckets (the narrow writer is the oracle; `real` compared with a tolerance of one unit in the sixth significant digit for min, max, p95).
- [ ] The process pass leaves device columns untouched, and the reverse (seed a row, run the other pass, compare).
- [ ] Re-running a window with unchanged raw data updates zero wide rows (`IS DISTINCT FROM`).
- [ ] Hourly wide minimum equals the minimum of five-minute minima; hourly average is count-weighted; nullable series weighted by their own count.
- [ ] Coverage marker: set on first run, unchanged on the next, reset after a simulated 20-minute gap.
- [ ] Backfill: copies 10 device series only, skips buckets after coverage start, resumes from its cursor, is a no-op when re-run.
- [ ] `src/jobs/metricRollups.test.ts` day-schedule walk (`:357-399`) unchanged.

**Parallel groups.** A = five-minute passes. B = derived passes. C = backfill job and state. A before B; C parallel.

**Rollout / rollback.** Disk grows by the wide tables (about 5% of the narrow five-minute table, review section 4) plus the hourly and daily copies (a seventeenth of the narrow rows). Mixed versions: an older worker writes narrow only, so some wide buckets may be written by fewer than three passes; the coverage reset catches a whole missed run. Rollback to the release before: wide writes stop, narrow is complete; on return the coverage marker resets.

**Self-hosters.** Release note: the rollup job writes a second, much smaller copy; the backfill runs in the background, paced, settings listed.

---

## W2b-3 — Reader switch by coverage, detector view, episode age limit

**Goal.** Module reads come from the wide tables when the data is there; detectors read through `device_rollups_5m_narrow`; the episode clean-bucket count gets an age limit.

**Needs.** W2b-2. Rigor high. G3 runs against this wave's build before W2c-1.

**Rules in the module.**
- Hourly and daily reads: wide once `metric_storage_state.backfill_done_at` is set; narrow before.
- Five-minute reads (portal 24 h, AI fleet ≤ 24 h, RCA): wide when `from ≥ wide_5m_since`; narrow otherwise.
- Detectors: the view when `now − wide_5m_since ≥ 29 days`; narrow otherwise. An env kill switch (`METRIC_ANOMALY_READ_WIDE=false`) forces narrow until W2c-1.
- Episodes: `minCleanBucketsSql` (`src/services/metricAnomalyEpisodes.ts:97-118`) counts buckets no older than the five-minute retention window.

**Migration.** `…-device-rollups-5m-narrow-view.sql`: `CREATE OR REPLACE VIEW device_rollups_5m_narrow WITH (security_invoker = true) AS …` unpivoting the 16 series with `metric_type` and `source_table` set to the logical names (`'device_metrics'`, `'device_process_samples'`), `bucket_seconds = 300`; grants to `breeze_app`. A view is not a table: no cascade, merge or export entry (the boot sweep scans `r`, `p`, `m`, `f` only, `tenancyTripwire.ts:380-417`, V).

**Files.** `src/services/metricsStore/read/rollups.ts`, `src/services/metricsStore/state.ts`, `src/services/metricAnomalies.ts` (table name through a module helper that returns `metric_rollups` or the view), `src/services/metricAnomalyEpisodes.ts`. If Gate B question 7 is accepted: `src/services/aiToolsPerformance.ts:438` reads five-minute rows up to 7 days so that `peak_p95` is not NULL past 24 hours.

**Tests (red first).**
- [ ] The #11559 plan guard (`src/__tests__/integration/metricAnomalyDetectorScanBounds.integration.test.ts`) parameterised over both sources; red until the view exposes the bound columns the guard needs.
- [ ] Every `metricAnomal*` integration suite parameterised over narrow and view, same fixture, same anomaly set.
- [ ] Module: a five-minute read straddling `wide_5m_since` comes from narrow; one after it from wide; responses identical on a dual-written fixture.
- [ ] Episode count ignores buckets older than the window.
- [ ] As `breeze_app` in an org context, the view returns only that org's rows (security invoker).

**Parallel groups.** A = module rules and state. B = view migration and detector switch. C = episode limit. B needs A's helper signature only.

**Rollout / rollback.** Behaviour identical by construction; the switch happens per install when coverage allows. Rollback: the previous release reads narrow, which is still written.

**Self-hosters.** Nothing to do.

---

## W2b-4 — (conditional) Detectors on wide columns

Only if G3 fails. Rewrite the baseline, growth, process-runaway and seasonal queries to read `device_rollups_5m` columns directly (one lateral per series, or one pass per series family), keeping the #11559 constant bounds. Tests: the parameterised suites from W2b-3 are the oracle. Opus; G3 re-run before W2c-1.

---

## W2c-1 — Stop narrow fixed-series and SNMP writes; 30-day default

**Goal.** The rollup job stops writing device and process series to `metric_rollups` and stops the SNMP pass entirely (review 9.2); the five-minute default becomes 30 days on the wide table (9.1); the month-based write floor is replaced by the day cutoff for the wide five-minute table.

**Needs.** W2b-3 released; G3 passed. Runtime gate: the job keeps writing narrow until `metric_storage_state` shows coverage ≥ 30 days, backfill done, and detectors reading the view; then records `narrow_stopped_at`.

**Files.** `src/services/metricRollups.ts` and `src/services/metricsStore/write/rollupsNarrow.ts` (narrow passes gated, SNMP pass `:567-694` and the `snmp_metrics` derived iteration at `:833` removed), `src/services/metricRollupRetention.ts` (`fiveMinute` default 90 → 30 at `:28-32`; floor unchanged; the env var now governs the wide five-minute table; `metricRollupRawWriteFloor` `:118-123` gives way to a day floor for the wide table), `src/services/metricsStore/lifecycle.ts` (drop cutoff from the env var), `src/jobs/metricRollups.test.ts`, docs: `apps/docs/src/content/docs/` page that lists `METRIC_ROLLUP_5M_RETENTION_DAYS` (find at wave start) and the release notes.

**Tests (red first).** Before the gate opens, a run writes both shapes; after, wide only; SNMP rows are never written; the narrow writer resumes if coverage resets before `narrow_stopped_at` is recorded and stays stopped after; retention default reads 30.

**Rollout / rollback.** Rollback to the release before: it writes narrow again (harmless; W2c-2 drops it later) and reads per coverage. Mixed versions: an older worker may keep writing narrow fixed series; W2c-2 removes them with the partitions.

**Self-hosters.** Release note: five-minute detail now kept 30 days by default (was 90), set `METRIC_ROLLUP_5M_RETENTION_DAYS` to keep more; SNMP rollups are no longer written (no screen read them); tenant exports no longer contain SNMP rollups or the dropped statistics (`sum`, gap, metadata) going forward (Gate B question 4).

---

## W2c-2 — Drop narrow partitions

**Goal.** One rollup lookback after `narrow_stopped_at`, the maintenance job drops every `metric_rollups` month (attached partitions: no lock on `devices` or `organizations`, `migrations/2027-01-19-100000-metric-rollup-compaction-nowait-locks.sql:33-35`, V), handles the default partition and any compaction leftovers through the existing `NOWAIT` path, and leaves the parent empty. This returns most of today's rollup disk.

**Needs.** W2c-1. Rigor high (data deletion).

**Files.** `src/services/metricRollupMaintenance.ts` (new "retire" step after the drain, gated on state; reuses `breeze_drop_metric_rollup_partition` and `breeze_metric_rollup_lock_nowait`), `src/jobs/metricRollupMaintenance.ts`, env `METRIC_ROLLUP_NARROW_RETIRE_DELAY_DAYS` (default 0; an operator who wants to keep the narrow history for an export can delay; Gate B question 8).

**Tests (red first).** `src/__tests__/integration/metricRollupPartitionMaintenance.integration.test.ts` and `metricRollupBucketRetention.integration.test.ts` extended: retire does nothing before `narrow_stopped_at` + lookback; then drops every month and the default's rows; never touches the wide tables; a held lock on a leaf makes it retry, not wait; org delete and export still succeed on the empty parent.

**Rollout / rollback.** Irreversible: the narrow history is gone (hourly and daily device series live on in the wide tables; process hourly/daily and SNMP rollups are not kept, by 9.2). Rollback to the release before: it finds an empty narrow table and reads by coverage from wide.

**Self-hosters.** Release note: disk returned; how to delay.

---

## W3a — Raw `_v2` tables, registrations, module reads both

**Goal.** `device_metrics_v2` and `device_process_samples_v2` exist, daily-partitioned, empty, registered; the lifecycle job maintains them; the module reads both old and new for every raw read; the rollup passes read raw through the module.

**Needs.** W2b-1 running in production (lifecycle proven on the five-minute table), W2a-3, W2a-4, G2. Rigor high.

**Migration.** `…-raw-timeseries-v2.sql`: both parents with today's columns (spec §5.2: `"timestamp"` without time zone for metrics, `timestamptz` for process samples), PK `(device_id, "timestamp")`, index `(org_id, "timestamp" DESC)`, no BRIN, FKs per P3; ENABLE + FORCE and policies **in this file**; add both to the lifecycle function's fixed list (redefine `breeze_ensure_timeseries_partition` and `breeze_drop_timeseries_partition`), first partitions today through + 14; add both parents to the canary list.

**Files.** Schema `src/db/schema/devices.ts` (two parents); the registrations as in W2b-1 (export: jsonb columns `excludedOpen`); `src/services/metricsStore/read/raw.ts`, `read/latest.ts` (new table first; the old table only for devices with no row in the new table; skip the old table once it is empty), `src/services/metricsStore/tables.ts`; rollup raw reads (`src/services/metricsStore/write/rollupsWide.ts`, `rollupsNarrow.ts` if still present) read both.

**Tests (red first).** Contract suites as in W2b-1. New `src/__tests__/integration/rawTimeseriesOverlap.integration.test.ts`: range reads return every sample once across both tables; latest prefers the new table and falls back to the old; rollups computed from a window split across both tables equal those from one table; org delete, merge, device delete, device move, export with rows in both tables.

**Parallel groups.** A = migration and schema (Opus). B = registrations (Codex medium). C = module reads (Opus). B, C after A's shapes are fixed.

**Rollout / rollback.** Nothing is written to the new tables yet. Rollback to the release before: boots (P4), never reads them, cascades clear them on delete (P3).

**Self-hosters.** Release note: new empty tables. Disk planning note for the next release (W3b).

---

## W3b — Raw writer switch, queue fence, old-table `TRUNCATE`

**Goal.** New samples go to the `_v2` tables; older workers cannot corrupt rollups; the old tables empty themselves one window later.

**Needs.** W3a released; G4. Rigor high.

**Files.**
- `src/services/metricsStore/write/raw.ts`: `recordSample` and `recordProcessSample` target the table named by `metric_storage_state.raw_writer` (cached about 60 s). The insert runs in `withDbTransaction` with the catch outside it; a 23514 with no constraint name (missing partition) drops the sample, increments a counter and alarms; any other error rethrows. Heartbeat (`src/routes/agents/heartbeat.ts`, call site from W2a-4) and process-sample route (`src/routes/agents/processSample.ts`: catch outside the transaction, answer 201) adapt.
- Fence (P7): `src/jobs/metricRollups.ts` queue renamed (`metric-rollups-v2`), `src/jobs/deviceMetricsRetention.ts`, `src/jobs/processSampleRetention.ts` queues renamed; the worker at start removes the old repeatable jobs on the old queue names, checks the old queues have no waiting, delayed or active job, then sets `raw_writer = 'v2'`; until then it re-checks hourly and alarms after 24 h.
- Old-table retention: paced deletes continue on the old tables (spec OD 4 A). New `src/services/metricsStore/legacyTruncate.ts`: when the old table's newest row is older than its retention cutoff, `TRUNCATE` with `LOCK TABLE … NOWAIT` in its own short transaction, retried by the job; env `DEVICE_METRICS_LEGACY_TRUNCATE_NOW` and `PROCESS_SAMPLES_LEGACY_TRUNCATE_NOW` (operator early truncate, spec OD 4 C).
- Lifecycle: the `_v2` tables' drop cutoffs from `DEVICE_METRICS_RETENTION_DAYS` and `PROCESS_SAMPLE_RETENTION_DAYS` (existing env, `deviceMetricsRetention.ts:86`, `processSampleRetention.ts:43`, V).

**Tests (red first).**
- [ ] Missing partition on the heartbeat: beat succeeds, sample counted as dropped; on the process-sample POST: 201; an unrelated 23514 still fails (`caughtQueryFaults.ts` to force it, real router on real Postgres).
- [ ] Writer target follows the flag; with the flag unset, writes go to the old table.
- [ ] Fence: with a job left on an old queue, the flag is not set; removing it sets the flag on the next check.
- [ ] `TRUNCATE` runs only when the newest old row is past the cutoff; a held lock makes it retry; the early-truncate env runs it at once.
- [ ] Mixed versions (integration): an API process on the previous release writing the old table while this release writes the new; reads see both.

**Rollout / rollback.** Rollback to W3a's release: it writes the old table again and reads both, so no gap. Peak disk: old table at full size plus the new one filling, for one window.

**Self-hosters.** Release note, prominent: **free disk of about the current size of `device_metrics` and `device_process_samples` with their indexes is needed for 30 and 7 days after upgrading**; how to empty the old tables early and what that loses (raw history older than the upgrade; summaries remain); rollback is supported to the previous release only.

---

## W4a — Unreference the retired tables

**Goal.** No code, registration or job names `metric_rollups`, `device_metrics` or `device_process_samples` as physical tables; the tables remain, empty. Logical source names stay.

**Needs.** W2c-2 drops done and W3b's `TRUNCATE` done on hosted. Self-hosted installs that skipped releases: the code refuses nothing; any rows left are removed by W4b.

**Files.** Registrations (`tenantCascade.ts`, `orgMergeRegistry.ts`, `tenantExportPolicyRegistry.ts`, `deviceCascadeTables.ts`, `routes/devices/core.ts`, `deviceInstallBoundary/classification.ts`); old Drizzle declarations move to `CORE_NON_DRIZZLE_TABLES` until W4b (so the boot sweep still knows them); the old maintenance, retention and compaction jobs; the module's old-table paths; the boundary contract's allowlist entries. The contract suites will now fail because the tables still exist with `org_id`: add them to `NOT_CASCADE_SCOPED` (`tenantCascade.integration.test.ts:27`) with the reason "empty, dropped in W4b" (I: check whether export and merge suites need the same).

**Tests.** Contract suites green with the temporary exemptions; boundary contract allowlist shrinks.

---

## W4b — Drop the retired tables

**Goal.** Drop `metric_rollups` (parent and leaves; the attached leaves first), its functions and staging schema, and the two old raw tables. The raw tables are standalone with foreign keys, so the drop takes `ACCESS EXCLUSIVE` on `devices` and `organizations` (`migrations/2027-01-19-100000-…:33-35`, V): run it from the worker with `NOWAIT` retries through a `SECURITY DEFINER` function, not as a boot migration; the migration only installs the function.

**Tests.** Integration: the drop retries under a held lock on `devices`; boot after the drop; contract suites with exemptions removed; `src/db/autoMigrate.test.ts`.

---

## Wave order and dependencies

| Wave | Needs | Can start |
|---|---|---|
| W2a-1 | — | now |
| W2a-2, W2a-3, W2a-4 | W2a-1 merged | together, in parallel |
| W2b-1 | W2a-1 released; G1 | when both hold |
| W2b-2 | W2b-1, W2a-2 merged | after W2b-1 |
| W2b-3 | W2b-2 merged | after W2b-2 |
| W2b-4 | G3 failed | only then |
| W2c-1 | W2b-3 released; G3 passed | the release after W2b-3 at the earliest |
| W2c-2 | W2c-1 merged | with or after W2c-1 |
| W3a | W2b-1 in production; W2a-3, W2a-4 merged; G2 | can be built in parallel with W2b-2..W2c-2; review 9.5 puts it after step 2 |
| W3b | W3a released; G4 | the release after W3a at the earliest |
| W4a | W2c-2 and W3b done on hosted | later |
| W4b | W4a released | the release after W4a |

**Release rule.** A wave that creates or drops a table never shares a release with the wave that must precede it by a release (A before B; W2b-3 before W2c-1; W3a before W3b; W4a before W4b). If field data after #14166 still shows raw deletes as the main pressure, W3a/W3b may move ahead of W2b-2..W2c-2 (review 6.3); they share only the module and the lifecycle functions.

## Execution split and parallelism

- **Batches.** 1: W2a-1. 2: W2a-2, W2a-3, W2a-4 (file-disjoint by construction: files that read rollups and raw fallbacks sit in W2a-2 only). 3: W2b-1 (after release A and G1). 4: W2b-2, then W2b-3; W3a in parallel once G2 has passed. 5: W2c-1, W2c-2. 6: W3b. 7: W4a. 8: W4b. Each wave is one sub-issue and one PR based on `main`, never stacked.
- **In-wave fan-out.** Each wave lists its parallel groups. The worker runs a group's tasks as concurrent subagents in one worktree; concurrent subagents never `git commit`; the worker commits once per group.
- **Who writes the code.** Each wave has one Claude wave worker (Opus) that delegates implementation to Codex (`gpt-6.3-astra`, effort `medium`; `docs/agents/model-routing.md`), one group per `codex exec` run, tests first. The worker keeps with Claude what the routing keeps: the tenancy decisions (made in this plan), reading every diff before commit, the one independent review round, and the commit, push and PR. "Codex medium" in the overview means the group is mechanical enough for Codex with a diff read; "Opus" means the worker writes or rewrites it.
- **Integration suites.** Every wave from W2b-1 on touches tenancy or cascade code: run the integration contract suites before the PR (`docs/agents/testing.md`), and dispatch `gh workflow run CI --ref <branch>` if the PR is outside a native stack.
- **Lab gates are not wave work.** G1–G4 need the perf lab; a wave worker does not run them. The plan's owner schedules them and records results on #14168.

## Open decisions for Todd (Gate B)

1. **New tables' foreign keys cascade on delete (P3)?** Today `metric_rollups.org_id` and `device_metrics.device_id` have no action. Cascade: a rolled-back release can still delete orgs and devices; delete paths keep explicit deletes. No action: copies today, but an org or device delete fails on a rolled-back install. **Recommend cascade.**
2. **Raw writer switch with no operator switch (spec OD 7 A)?** A: switch in the release after W3a, fenced, automatic. B: operator setting, default off. **Recommend A** (the review's 6.3); hosted can hold the release until its disk check passes.
3. **Old raw table until empty (spec OD 4)?** **Recommend paced deletes continue (A), plus the early-truncate setting (C).**
4. **Tenant export after W2c:** SNMP rollups, process hourly/daily rollups and the `sum`/gap/metadata fields leave the export because they are no longer stored. **Recommend accept** (follows 9.2 and 9.4); one release-note line.
5. **"Latest" lookback per reader (W2a-3 table).** **Recommend** list, sort and filters keep "newest of any age" bounded to the retention window; diagnose and alert reads take 24 hours; the AI device tool 7 days.
6. **`GET /reports/data/metrics` top consumers** reads the newest 100 rows across the device set with no time bound (`src/routes/reports/data.ts:691-706`, V). **Recommend** bound to the report range, default 30 days.
7. **AI fleet tool p95 past 24 hours** is always NULL today: it reads hourly rows, which carry no p95 (`src/services/aiToolsPerformance.ts:438`, `:493`; `src/services/metricRollups.ts:737`; V, effect I). **Recommend** fix in W2b-3 by reading five-minute rows up to 7 days (30-day retention allows it). Separately, `TIMESERIES_PARTITION_DROP_ENABLED` default for self-hosters before G2 has passed: **recommend** default on only in the release after G2.
8. **Narrow history retirement (W2c-2) automatic?** **Recommend automatic**, with `METRIC_ROLLUP_NARROW_RETIRE_DELAY_DAYS` for an operator who wants to export first.
9. **Alert root-cause evidence for incidents older than 30 days** (`src/services/alertCorrelationRca.ts:813-826` reads five-minute rows): **Recommend** fall back to hourly averages and maxima (no p95) when the window is past the five-minute retention.

## Independent review

_Filled in after the Codex pass (task 4 of the planning brief)._

## Self-review record

**Not verified by the research (re-check in the wave):**
- That a reserved name for a table that does not exist yet passes `extensionTenancyRls.integration.test.ts` (I: the inventory check is one-directional).
- Whether an older worker that stays up re-registers a repeatable job removed by a newer release (spec §11).
- The lock `TRUNCATE` takes on referenced tables (I: none for outbound keys), and the locks the new tables' foreign keys take at creation (I: `SHARE ROW EXCLUSIVE` for the migration's transaction).
- Whether an existing system state table could hold `metric_storage_state` (I: none found by name).
- Which `apps/docs` page documents `METRIC_ROLLUP_5M_RETENTION_DAYS`.
- Detector cost through the view (G3) and the HOT share of wide-row updates (G1): not measured.
- Nothing has been measured at 10,000 agents.
