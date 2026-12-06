---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12970
planned_against: fb0bdb268f9b07ec9a4f71e74db0490b699f8651
revised: 2026-12-01 (fourth and final version) — derived guard and derived suspension; final review's eleven findings folded in as requirements ("Final review requirements")
---

# Wisp Autonomy Ladder W02: Honest Verification, One Live Proposal per Effect, Suspension — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **No further plan review follows.** The implementation PR gets an independent code review. Every requirement marked **R1–R11** below came from the final plan review; each has a named failing test. Do not weaken one to make a test pass.

**Goal:**
- **One live proposal per effect.** While a same-effect Wisp proposal is live, or may have run and has no verdict yet, a new assessment proposal for that effect creates no row; the concern links to the one in flight.
- **Every attempt says whether it was sent,** from typed evidence carried out of the tool handler, never from the model-facing text.
- **Honest verification.** A released restart earns evidence only from its fix-watch verdict, read from service checks, from observations that are provably after the command, over a window retention has provably not touched.
- **Stale approvals are refused** in the claim transaction when monitoring does not show the service stopped now, with an outcome of their own.
- **Suspension, derived and fail-closed,** until a person who proved a second factor acknowledges the failures they were shown.
- Concern cards say whether a fix held; a trust report shows, per org, what Wisp proposed and what became of it.

**Architecture:**
- No new table. Eight columns on `action_intents`, Wisp rows only: two immutable identity columns and six write-once lifecycle columns. A lifecycle trigger covers INSERT, UPDATE and DELETE.
- The guard reads `action_intents` and `ai_agent_fix_watches`, never telemetry, under a transaction advisory lock on `(org, device, effect key)`.
- Suspension is a query over unacknowledged adverse attempts, serialized on a per-`(org, operation)` advisory lock.
- `CommandResult` gains a typed `provenance` set inside the command queue; `manage_services` hands it to the release worker through the handler context before artifact capture or truncation.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands, Go agent (read only).

**Spec:** §3.6b, §3.6c, §4.5, §4.6 (edited by this branch), §4.8, §5, §6 W2, §8 decisions 3, 6, 7, 12, §9. Wave map: Open rulings, Product defaults, Global constraints, C1 (C1b, C1c), C2, C7, C8, C9, C10, W02, W03.

## Code facts this plan rests on

Read on `origin/main` at `fb0bdb268f`, and on `origin/fix/12978-wisp-card-proposal-label` at `22366a0a8e` where marked. **Verified** = read at the cited line. **Inferred** is labelled. A fact the system does not record is read the fail-closed way, and the plan says so.

**Release and terminal writes**
- The release worker loads the row while `approved` (`apps/api/src/jobs/intentReleaseWorker.ts:1165-1170`), claims it `approved → executing` (`:1279-1285`) and **returns on a lost claim only after** that call (`:1288-1290`). It passes the original object to `watchReleasedIntent` (`:1864-1868`). Verified.
- `transitionIntent` joins an already open system context (`:768-773`). Verified.
- `terminalizeIntent` (`:754-815`) is the CAS out of `executing`; attempted-ness is `executedAt != null` (`:410-412`). Verified.
- **Terminal classification reads the model-facing string.** `isReturnedToolError` is true only for a JSON object with an `error` property and none of `success`/`data`/`configured` (`:303-316`), and is skipped when the result exceeded 64 KiB (`:1772-1798`). A failed `CommandResult` carrying only `stderr`, or an oversized one, is terminalized `completed`. Verified.
- **Artifact capture** replaces a large raw result before the worker sees it (`apps/api/src/services/aiTools.ts:933-954`), so a `commandId` inside it can be gone. Verified.
- `manage_services` returns `{ error }` before any command row on a device-access refusal or an unknown action (`apps/api/src/services/aiToolsScripts.ts:1128-1143`), else `JSON.stringify(aiExecuteCommand(...))` (`:1145-1149`). `aiExecuteCommand` returns `{ status: 'failed', error }` with no row on a network-isolation or remote-tools-policy refusal (`apps/api/src/services/aiDispatch.ts:116-135`). Verified.
- `dispatchPreparedCommand` (`apps/api/src/services/commandQueue.ts:1616-1790`): no row → `'Failed to create command'` without `commandId` (`:1627-1630`); a claim-time cancellation (`:1640-1645`) or a payload-refresh refusal (`:1656-1662`) fails before any send, with `commandId`; a WS send that did not deliver releases the claim and returns `DEVICE_UNREACHABLE_ERROR` with `commandId` (`:1715-1730`), and the released row can still be delivered later by the heartbeat claim. Verified. `CommandResult.commandId` is absent only before the row exists (`:134-141`). Verified.
- **`device_commands.executed_at` is a server reservation, not delivery.** Delivery sets `status = 'sent', executed_at` (`apps/api/src/services/commandDispatch.ts:206-215`); a failed send resets `status = 'pending', executed_at = NULL` (`:284-295`); an agent result is accepted against `pending` or `sent` rows (`apps/api/src/services/commandResultAcceptance.ts:58`); a server timeout keeps `result.status = 'timeout'` so a late agent result can overwrite it (`apps/api/src/jobs/staleCommandReaper.ts:650-666`). Verified. So nothing on the row proves non-delivery once a frame may have left.
- The reaper writes `failed`/`execution_lost` with `executed_at` NULL (`apps/api/src/jobs/intentExpiryReaper.ts:221-241`). Kill, inactive grant and unavailable ceiling pause back to `approved` (`intentReleaseWorker.ts:1510-1530`). The inline chat path claims only the intent it created itself (`apps/api/src/services/aiAgentSdk.ts:2771`, `:3123`), never a Wisp intent. Verified.

**Monitoring rows**
- `service_process_check_results."timestamp"` is **`timestamp without time zone DEFAULT now()`** (`apps/api/migrations/0001-baseline.sql:5471`; the later `0059` `CREATE TABLE IF NOT EXISTS` did not apply). It is the **server's ingestion time** for the whole batch: the heartbeat route inserts with no timestamp (`apps/api/src/routes/agents/heartbeat.ts:3504-3522`). Statuses are `running`, `stopped`, `not_found`, `error`; anything else is stored as `error` (`:3509`). Verified.
- `error` is an inspection failure: the service may be running (`agent/internal/monitoring/service_darwin.go:14-20`). Verified.
- The agent runs all checks, then sends the run's results, then waits for the next tick (`agent/internal/monitoring/monitor.go:235-310`). Verified. **Inferred:** the send returns before the next run starts; Task 8 Step 1 verifies.
- Retention deletes rows older than `SERVICE_PROCESS_CHECK_RESULTS_RETENTION_DAYS` (default 14, clamped 1..365) by age across the whole table (`apps/api/src/jobs/serviceProcessCheckRetention.ts:38-96`). Verified. So retention can be one day.
- `devices.os_type` is `windows | macos | linux`, NOT NULL (`apps/api/src/db/schema/devices.ts:9`, `:69`). Linux unit names are case-sensitive (`agent/internal/monitoring/services_linux.go:128`, per the review); Windows service names are not. Verified for the column; the Linux citation is the reviewer's.

**Fix watches**
- `moveToWatching` stamps recovery and `due_at` from worker time (`apps/api/src/services/aiAgents/fixWatch.ts:594-607`); phase 1 re-checks every 5 minutes (`apps/api/src/jobs/fixWatchWorker.ts:85`) and times out after `RECOVERY_TIMEOUT_HOURS` from `created_at` (`fixWatch.ts:615-628`); phase 2 reads the newest sample once (`:988-1023`); a failed phase-2 job leaves `watching` unscanned (`:694-707`, `:482-509`). `subject_key` is `varchar(200)` (`apps/api/src/db/schema/aiAgentFixWatches.ts:109`). Device deletion deletes watches (`apps/api/src/services/deviceCascadeTables.ts:287-293`). Verified.

**Identity and creation**
- `canonicalPolicyKey` resolves sub-operations (`execute_command` on `commandType`, `apps/api/src/services/aiToolActionKey.ts:17-21`). Cards store full arguments (`intentService.ts:3330-3331`); refused rows `{ action }` only (`closedProposal.ts:247-248`). `serviceName` ≤ 255, `action_name` ≤ 255. Verified.
- `createActionIntent` stamps `human_required` on Wisp rows (`intentService.ts:3125`); an advisory lock in the creation transaction is precedented (`:3239-3260`); the Wisp arbiter replays on conflict (`:3419-3497`). Verified.

**Graduation**
- `WINDOW_SELECT` counts every evidence row of the key (`graduationService.ts:245-253`, `:351`, `:363-365`). Verified.

**Auth and tenancy**
- **`requireMfa()` follows the tenant's MFA setting**, so on its own it does not prove a second factor for this action (`apps/api/src/middleware/auth.ts:1120-1142`). A fresh proven factor is the operation-bound step-up grant (`apps/api/src/services/mfaStepUpGrant.ts:37-60`, `POST /auth/mfa/step-up`, client-requestable list `apps/api/src/routes/auth/schemas.ts:167`), consumed by a route-side check such as `checkStepUp` (`apps/api/src/routes/preAssignmentShared.ts:72-78`); the web helper is `apps/web/src/lib/mfaStepUp.ts`. `requireInteractiveSession()` (`auth.ts:114-122`). A personal API key carries its owner's DB user id (`:620-622`). Verified.
- The Impact page's measured band withholds its whole result from a site-restricted caller (`apps/api/src/services/aiAgents/impactMeasured.ts:115-135`). Verified.
- `breeze_app` holds `DELETE` everywhere (`apps/api/src/db/ensureAppRole.ts:87-92`); `action_intents` has an org delete policy (`apps/api/migrations/2026-07-18-action-intents.sql:145-146`); W01's terminal trigger freezes only `status`/`error_code` (`2027-02-02-120200-…sql:59-71`). Org erasure runs in system scope (`tenantCascade.ts:23`, `:99`). Verified.
- Routers mounted separately install `authMiddleware` (`aiAgentSchedules.ts:37-38`); `/ai/agents/schedules` precedes `/ai/agents` (`apps/api/src/index.ts:1162-1163`). Verified.

**Card label (#12978, on its branch)**
- `ConcernProposal.actionLabel: string | null`; the card renders `{ target: actionLabel ?? targetSummary }` (`packages/shared/src/types/wispAutonomy.ts:207-214`, `apps/web/src/components/ai/WispConcernsPanel.tsx:343-347` on the branch). Verified.

## Final review requirements (R1–R11)

| # | Requirement | Task | Failing test |
|---|---|---|---|
| R1 | A worker that loses the claim CAS returns **inside** the claim transaction before any telemetry read or terminal write | 7 | `wispRelease.integration` › "a worker that loses the claim writes nothing" |
| R2 | Disposition comes from `CommandResult.provenance` handed out by the handler **before** artifact capture, truncation and the returned-error heuristic; a failed result with only `stderr`, an oversized failure and a captured result each classify correctly | 6 | `wispDisposition.integration` › "stderr-only failure", "oversized failure", "captured result" |
| R3 | `not_dispatched` only on affirmative pre-send evidence; an authenticated agent result decides `dispatched` whatever `device_commands.executed_at` says; everything ambiguous is `indeterminate` | 6 | `wispDisposition.integration` › "released claim then late agent failure", "undelivered send" |
| R4 | Recovery and `held` need a `running` service observation provably after the command; `error`/`not_found` are neither stopped nor running; the timezone-less column is read as UTC | 7, 8 | `wispFixWatch.integration` › "pre-command running sample ingested late", "inspection error is not evidence"; `wispMonitoringClock.integration` › "check rows are UTC" |
| R5 | No verdict is read from a window retention may have touched; old watch consumers are drained before new producers run | 8, 14 | `wispFixWatch.integration` › "retention reaching into the window yields unknown, never held" |
| R6 | One service-name rule for guard, release check and watch: case-insensitive on Windows, exact elsewhere; a name over 200 characters keeps its verification | 3, 7, 8 | `effectIdentity.test` › "platform rule"; `wispFixWatch.integration` › "a 255-character name is graded" |
| R7 | A pending watch holds through its latest possible deadline | 4 | `wispEffectGuard.integration` › "late phase one cannot revive a replaced holder" |
| R8 | The lifecycle trigger covers INSERT; dispatch and verdict only from system scope and only when consistent with the watch; `executed_at`/`execution_started_at` frozen on terminal Wisp rows; a possibly dispatched attempt deletable only by system scope | 2 | `wispLifecycleColumns.integration` (cases listed in Task 2) |
| R9 | Acknowledgement uses a proven-factor step-up grant bound to the exact attempts shown; GET honours the Impact site ceiling; suspensions paged separately; ≤ 50 ids | 9, 12, 16 | `wispTrustReport.integration` › "password-only session refused", "site-restricted caller sees no device names", "attempt that became adverse after render is not acknowledged" |
| R10 | The claim transaction's telemetry read has a statement timeout and retries on rollback; unconfirmed evidence has its own card sentence | 7, 15 | `wispRelease.integration` › "telemetry read timeout leaves approved"; `WispConcernsPanel.test` › "unconfirmed" |
| R11 | W03's merge rule preserves outstanding retry restrictions across the transfer and never blocks a merge forever | wave map W03 | (W03) |

## Decisions

### D1. Storage: columns on `action_intents`, no new table

| Column | Kind | Written | Meaning |
|---|---|---|---|
| `wisp_op_key text` | immutable | at insert, both writers | `canonicalPolicyKey(tool, full arguments)`, 1..200 |
| `wisp_effect_key text` | immutable | at insert, both writers | `'sha256:' + hex(sha256(JSON [opKey, effect object]))` (D2) |
| `wisp_dispatch text` | write-once | terminal transition out of `executing`, system scope | `not_dispatched` / `dispatched` / `indeterminate` |
| `wisp_verification text`, `wisp_verified_at timestamptz` | write-once | the watch's verdict transaction, system scope | `held` / `did_not_hold` / `unknown`; time = `clock_timestamp()` |
| `wisp_ack_at timestamptz`, `wisp_ack_by_user_id uuid`, `wisp_ack_reason text` | write-once | the acknowledgement, request scope | who, when (`clock_timestamp()`), why |

- No FK on `wisp_ack_by_user_id` (a historical copy; the audit row names the person). No schema change from the final review: every finding is met with these columns, code and triggers.

### D2. Identity and the service-name rule (R6)

- Identity `(org, resolved device, op key, canonical effect object)`, server-derived, from the call's **full** arguments, by one function used by both writers, the legacy path, the report and suspension.
- **Service-name rule**, one function `wispServiceNameMatch(osType)` used by the guard, the release check and the watch: on `windows`, compare `lower(trim(name))`; on `macos` and `linux`, compare the name exactly; a missing device row takes the exact rule. The effect object is `{ serviceName: <the rule's canonical form> }`, so `Spooler`/`spooler` are one effect on Windows and two units on Linux. Probes use the same rule in SQL (`lower(r.name) = lower($name)` on Windows, `r.name = $name` elsewhere).
- **The name a watch grades comes from the intent's immutable `arguments->>'serviceName'`**, never from `ai_agent_fix_watches.subject_key` (which stores `left(name, 200)` for display and the existing CHECK). A 255-character name is graded like any other.

### D3. What the simpler design gives up

1. Two outages of one service within a holder's window produce one proposal.
2. An approval made for an earlier outage can release against a later one when the service is observed stopped at release.
3. An unresolved outcome keeps unattended retries with a person (W03) until a later attempt is seen to hold.

The earlier design rebuilt outages from samples that expire; the simpler rule fails closed.

### D4. The command disposition (R2, R3)

**Provenance is typed at its source.** `CommandResult` gains `provenance?: 'no_row' | 'refused_before_send' | 'agent_result' | 'server_outcome'`, set at every return of `dispatchPreparedCommand` and `waitForCommandResult`:

| Return point (`commandQueue.ts`) | `provenance` |
|---|---|
| row insert failed, no `commandId` (`:1627-1630`) | `no_row` |
| claim-time cancellation (`:1640-1645`) | `refused_before_send` |
| payload-refresh refusal (`:1656-1662`) | `refused_before_send` |
| send did not deliver, claim released (`:1715-1730`) | `server_outcome` |
| a terminal row whose `result` was written by an accepted agent result frame (`commandResultAcceptance`) | `agent_result` |
| server timeout marker, cancelled after send, anything else | `server_outcome` |

Task 6's first step reads every `return` in both functions and adds the missing rows to this table; a static test (`commandQueue.provenanceInventory.test.ts`) fails on a `return` without a `provenance`.

**Handed out before the string is touched.** `manage_services` calls `ctx.reportDeviceCommand?.({ provenance, status, commandId })` from its handler context, before it returns, for every path, including its own pre-send refusals (`refused_before_send`, no `commandId`). The release worker passes the callback through `executeTool`'s handler context, keeps the last report, and classifies from it **before** artifact capture, truncation and `isReturnedToolError`. For a Wisp `manage_services` intent the report also decides the terminal status: `agent_result` + `completed` → `completed`; anything else → `failed` (`tool_returned_error` if the tool returned, else the existing code). The model-facing string is never parsed for this.

| Evidence | Disposition |
|---|---|
| Any stop before the tool ran (revalidation, digest, session, connection, ceiling, release authority) | `not_dispatched` |
| The stale-approval refusal (D6) | `not_dispatched` |
| Report `refused_before_send` or `no_row` | `not_dispatched` |
| Report `agent_result`, status `completed` | `dispatched` (success) |
| Report `agent_result`, status `failed` | `dispatched` (adverse), whatever `device_commands.executed_at` says |
| Report `server_outcome`, or `agent_result` with status `timeout` | `indeterminate` |
| No report from a `manage_services` call that ran | `indeterminate` |
| Any other tool: `completed` → `dispatched`; returned error, `execution_error`, secret-guard failure → `indeterminate` | per rule |
| Reaper `execution_lost` | `indeterminate` |

`device_commands.executed_at` is never read as delivery evidence. A terminal Wisp row with `execution_started_at` and no disposition reads as `indeterminate`.

### D5. The guard (R7)

Both writers, in the creation transaction: identity from full input (op key over 200 → `wisp_effect_unkeyable`); lock `wisp-effect:<org>:<device>:<effect key>`; own `(run, idempotency_key)` row first; then a holder. A candidate (same org, device and effect key; keyless rows keyed from stored arguments) holds while it is:
- (a) live;
- (b) possibly dispatched (`dispatched`, `indeterminate`, or the NULL rule) with no verdict, and either it has a watch and `now() < watch.created_at + RECOVERY_TIMEOUT_HOURS + FIX_HOLD_MINUTES` (**the latest possible deadline**: a phase one that runs late can still record a recovery at hour 23:59 and hold until 24:59, so no replacement is admitted before that), or it has no watch and `now() < status_changed_at + interval '24 hours'`;
- (c) for a new Record-only proposal only: a Record-only row of the effect with `status_changed_at > now() - interval '24 hours'`.

A row known to have ended without dispatch never holds; a row with a verdict stops holding. A hit returns the holder with `effectGuardedBy`.

### D6. Stale approval, in the claim transaction (R1, R4, R10)

For a Wisp `manage_services:restart`, one `withSystemDbAccessContext` transaction:
1. `transitionIntent(approved → executing)`. **Lost CAS → return immediately, inside the transaction, with no read and no write** (R1).
2. `SET LOCAL statement_timeout = '2s'`; read the newest `service_process_check_results` row with `watch_type = 'service'` for `(org, scope device, name by D2)`, the org pinned on both sides of the `devices` join, non-ephemeral. A timeout rolls the whole transaction back (the claim too); the intent stays `approved` and the job's retry claims it again (R10).
3. Fresh = `(r."timestamp" AT TIME ZONE 'UTC') >= now() - SWEEP_PROBE_FRESHNESS_MS`.
   - newest fresh row `stopped` → commit; dispatch proceeds;
   - newest fresh row `running` → `executing → failed`, `error_code = 'wisp_service_running'`, `not_dispatched`;
   - no fresh row, or newest `error`/`not_found` → `executing → failed`, `error_code = 'wisp_service_unconfirmed'`, `not_dispatched` (fail-closed: only positive `stopped` evidence admits a restart, R4).
   Both refusals commit with the claim or not at all. A crash after a passing check leaves `executing` → reaper → `indeterminate`.
4. No new column: the watch reads the claim time from `execution_started_at`, and the stopped row that admitted the release is its retention proof (D7).

Card state `not_run` with `notRun: 'service_running' | 'unconfirmed'` (C8).

### D7. Verification for the pilot (R4, R5, R6)

- **Clock.** Every read of `service_process_check_results."timestamp"` and of `device_commands` timestamps converts with `AT TIME ZONE 'UTC'`, compared in SQL to `now()`/`timestamptz` values; no boundary passes through a JavaScript `Date`. `wispMonitoringClock.integration` inserts a check row through the heartbeat route and asserts `abs(extract(epoch from (r."timestamp" AT TIME ZONE 'UTC') - now())) < 5`, so a non-UTC session time zone fails CI.
- **Evidence values.** Stopped = `stopped`. Running = `running`. `error` and `not_found` are neither (R4).
- **Causally after the command.** Rows carry ingestion time only. The agent sends a run's results before it starts the next run (`monitor.go:235-310`), so the **second** `running` row ingested after the command's completion (`device_commands.completed_at` of the report's `commandId`) was observed after the first was ingested, hence after the completion. Recovery = that second row; `recovery_observed_at` = its timestamp; `due_at = recovery_observed_at + FIX_HOLD_MINUTES`, computed in SQL. If Task 8 Step 1 finds the send is not synchronous, there is no recovery and the verdict is `unknown` until the agent reports observation time (a separate change).
- **Self-recovery.** A `running` row ingested between the claim (`execution_started_at`) and the command's completion → `unknown` (the service may have recovered on its own).
- **Phase 1 deadline:** `watch.created_at + RECOVERY_TIMEOUT_HOURS`; no recovery by then → `unknown`.
- **Phase 2:** `did_not_hold` if any `stopped` row is ingested in `(recovery_observed_at, due_at]`. `held` if none, and the newest `running`/`stopped` row at or before `due_at` is `running` and ingested at or after `due_at - SWEEP_PROBE_FRESHNESS_MS`. Otherwise `unknown`. Rows after `due_at` are never read.
- **Retention (R5).** Retention deletes by age across the table, so the window is intact if and only if a row for the same device and name older than the window start (the stopped row that admitted the release, ingested before `execution_started_at`) still exists. Every phase reads that proof in the same statement; without it the verdict is `unknown`, never `held`. Once stamped, a verdict is write-once, so a later purge cannot reverse `did_not_hold`. A job that runs late evaluates the same bounded window and gives the same answer while the proof stands.
- **Overdue `watching`** watches (`due_at < now() - interval '10 minutes'`) are paged and evaluated by the `recover` phase under explicit system scope, one watch per transaction, budgeted per tick.
- **Stamp:** in the watch's terminal transaction, after the per-operation lock: `wisp_verification`; evidence only for `held` (`verified`) and `did_not_hold` (`recurred`); demote on `did_not_hold` as today.
- Sweep watches are unchanged.

### D8. Suspension, derived; acknowledgement (R9)

- **Adverse:** `status = 'failed'` with `wisp_dispatch = 'dispatched'` (a row with no disposition: `executed_at` set and not `execution_lost`), or `wisp_verification = 'did_not_hold'`. **Suspended:** an `(org, op key)` with an unacknowledged adverse attempt.
- **Lock** `wisp-operation:<org>:<op key>`: a Wisp attempt's terminal transition (before its CAS), the verdict transaction, the acknowledgement, and W03's decision and final dispatch authorization.
- **Acknowledgement:**
  - The page shows each adverse attempt with its id, kind and **adverse time** (`status_changed_at` for a failure, `wisp_verified_at` for `did_not_hold`).
  - The person requests a step-up grant for the new operation `wisp_acknowledge_failures`, bound by `wispAcknowledgeResourceDigest({ orgId, opKey, attempts: [{ intentId, kind, adverseAt }] (canonical order), reason })`.
  - `POST` carries the same `attempts`, the `reason` and the grant id. Under the lock it acknowledges exactly the listed attempts that are still unacknowledged and still adverse **with the same kind and adverse time**; one already acknowledged by someone else is reported and skipped; one whose kind or adverse time differs, or that is not adverse, refuses the whole request with nothing written. An attempt that became adverse after the page rendered therefore cannot be acknowledged unseen.
  - At most 50 attempts per request, stamped in one transaction in id order. **This is the one exception to the single-intent transaction rule**: the acknowledgement must be atomic, and id order prevents lock cycles.
  - Gates: `requireInteractiveSession()`, `requireAiWrite`, the step-up grant (not `requireMfa()` alone, which follows the tenant's MFA setting), `assertAgentWriteAllowed`, org access, audit row in the same transaction.
- **Deletion:** see Task 2 (R8).

### D9. Graduation: positive provenance per lane

Each lane counts successes only with positive provenance for that lane; an orphaned watch's evidence counts for no lane; `failed`/`recurred` block every lane. Wisp's bar `max(promoteThreshold, sweepPromoteThreshold)`.

### D10. The trust report (R9)

- `GET /ai/agents/wisp-trust?orgId&window` (own router with `authMiddleware`): counts by `wisp_op_key`; legacy refused rows of a non-`action` multiplexer → `unclassified`; ≤ 10,000 legacy rows. **A site-restricted caller (`auth.allowedSiteIds !== undefined`) gets `{ withheld: 'site_restricted' }`**, the same rule as the measured band, before any device name is read.
- `GET /ai/agents/wisp-trust/suspensions?orgId&cursor`: the unacknowledged adverse attempts, grouped by operation, paged 50 at a time by `(adverse_at, intent_id)`, independent of the operations list. Same site rule.
- `POST /ai/agents/wisp-trust/acknowledge` (D8).

### D11. Rollout (R5)

- **Drain old watch consumers before any new watch producer runs.** An old phase-one consumer stamps recovery from worker time within 5 minutes of a new watch. Order: stop every old worker process (fix-watch and release workers both run in the worker deployment, `services/workerRegistry.ts:437-445`, `:1589`), start the W02 workers, then roll the API. API processes do not consume watches (inferred from the registry's placements; Task 14 Step 7 confirms).
- An old API instance can still create a duplicate card or write a row without keys until replaced (read fail-closed). Merge Danger in Task 14.

### D12. Open rulings, defaults, dependencies

- Ruling 1 → only Task 12's "not sent" count. Ruling 2 → only Task 5's named test.
- PR #12983 (`actionLabel`) first; #12955 is the orchestrator's call.

### D13. What rests on production rows

After the first release: Wisp rows per device and effect; legacy rows; how often a pilot release is refused (`wisp_service_running`, `wisp_service_unconfirmed`) and how often a verdict is `unknown`; the assessment rate behind the 24-hour windows; index build times; duplicate pairs during the roll; the deployed `SERVICE_PROCESS_CHECK_RESULTS_RETENTION_DAYS` (below ~2 days, most verdicts become `unknown`). Queries in Task 14 Step 6.

## Defaults taken (owner may change)

| Default | Alternative | Task it would change |
|---|---|---|
| A new card for an effect is allowed as soon as the previous attempt has a verdict | 24 hours after any dispatch | Task 4 (rule b) |
| Record-only repeats suppressed for 24 hours | While the concern is open | Task 4 (rule c), Task 12 |
| One person with a proven second factor acknowledges failures | Two people | Task 12, Task 16b |

## Global Constraints

- No flag. No Wisp row is policy-decided in W02. Selectable levels stay `['record_only', 'ask']`.
- **The model never targets**, and the model-facing tool string never classifies an outcome (R2).
- **A fault is not a refusal.** A guard check that throws stores nothing.
- **Only a verdict earns evidence**; only `stopped`/`running` service rows are evidence (R4).
- **Database time**, UTC conversion for timezone-less columns, comparisons in SQL (R4).
- **Single-intent transactions**, except the acknowledgement (D8). `recover` scans: explicit `withSystemDbAccessContext`, one page per transaction, budget per tick, cursor-matched indexes.
- **Migrations:** three files (below), named after `2027-02-02-120300-…`. Idempotent; triggers `DROP TRIGGER IF EXISTS` then `CREATE`; no inner `BEGIN`/`COMMIT`; scope line first in transactional files, none in the `-- @no-transaction` file (precedent); CHECKs `NOT VALID` under `SET LOCAL lock_timeout = '5s'`, validated next; origin CHECKs `IS NOT DISTINCT FROM`; redefined functions copied verbatim.
- **Tenancy:** no new table; eight columns export `included`; no registration list changes.
- **Tests:** red first; each fails on exactly its sequence; rejections that surface at commit asserted outside the transaction helper. Commands as wave 1 (`npx vitest run`, `--config vitest.integration.config.ts`, `pnpm test-stack up/down`; never `pnpm --filter <pkg> test -- --run <path>`).
- **Typecheck:** `NODE_OPTIONS=--max-old-space-size=12288`, read tsc's exit code, never pipe to `tail`.
- **CI registries (wave 1 lesson):** every part runs `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`; file-reading tests (Task 6's two inventories, Task 9's writer scan) in `.github/scripts/unit-always-tests.txt`; new integration files checked against `.github/scripts/integration-suites.txt`.
- **Web (wave 1 lessons):** `runAction`; a parser and parser test per new wire field; every new `en` key in all 8 locales; `data-testid` on every control; card and report text for a person (each web task tests it).
- New services files classified in `parkedFanout.contract.test.ts`; new non-status `action_intents` writers listed in `actionIntentStatusWriters.contract.test.ts`; the new step-up operation added wherever `StepUpOperation` is enumerated (the compiler finds them).
- **Public repo:** no hostnames, tenant or people's names.

## Review Focus (each pinned by a failing test and a mutation control)

1. Two grants race one effect → one row (Task 13).
2. A failure commits during an acknowledgement → still suspended (Task 13).
3. A verdict races a new proposal → guarded until the verdict commits (Task 13).
4. A crash between claim and refusal → impossible; after a passing check → `indeterminate` (Tasks 7, 13).
5. Two workers race one claim → the loser writes nothing (R1, Tasks 7, 13).
6. A failed `CommandResult` with only `stderr`, oversized, or captured → `failed`, `dispatched`, adverse (R2, Task 6).
7. A released claim followed by a late agent failure → `dispatched` (R3, Task 6).
8. A pre-command `running` sample ingested after completion → not recovery (R4, Task 8).
9. Retention reaching into a window → `unknown` (R5, Task 8).
10. A late phase one cannot revive a replaced holder (R7, Task 4).
11. A password-only session cannot acknowledge; an attempt that became adverse after render is not acknowledged (R9, Task 12).

## Execution split and parallelism

Two parts **in parallel**, each from `main` to `main`. W02a is sub-issue #12970; W02b is sub-issue #12984.

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **W02a — API** | `feature/12956-wisp-autonomy-ladder/wave-12970` | 1–14 | `packages/shared/src/types/**`; the three migrations; every `apps/api/**` path in Tasks 2–13 (including `services/commandQueue.ts`, `services/aiToolsScripts.ts`, `services/mfaStepUpGrant.ts`, `routes/auth/schemas.ts`); `apps/web/src/lib/wispConcernProposal.ts` and test (Task 11) |
| **W02b — web** | `feature/12956-wisp-autonomy-ladder/wave-12984` | 15–18 | `WispConcernsPanel.tsx` and test; new `lib/wispTrustReport.ts`; new `components/aiAgents/WispTrustSection.tsx`; `ImpactPage.tsx` (one mount); `locales/*/{ai,settings}.json` |

Copied verbatim by W02b: `packages/shared/src/types/{wispAutonomy,wispTrust,index}.ts`, `apps/web/src/lib/wispConcernProposal{,.test}.ts`. W02a adds no locale key. W02b re-copies after any W02a change to them and checks `git diff origin/main --` is empty before its PR.

**Start:** both wait for PR #12983 on `main`. W02b's W-A needs W02a group A; W-B needs group C. **Merge order:** #12983, W02a, W02b; one release.

**PARALLEL GROUPS** (wave 1's rules; a migration task never shares a group with a task running integration suites):

W02a:

| Group | Tasks | Why |
|---|---|---|
| A | 1 ∥ 3 | Shared types vs `services/wisp/effectIdentity.ts`. **Push.** |
| B | 2 alone | Migration. |
| C | 4 ∥ 10 ∥ 11 | Guard (`intentService.ts`, `closedProposal.ts`, `wispEffectGuard.ts`) / `graduationService.ts` / `concerns.ts` + shared `ConcernProposal` + web parser. **Push.** |
| D | 5 ∥ 6 ∥ 9 | `assessmentFinalizer.ts` / disposition (`intentReleaseWorker.ts` terminal writes, `intentExpiryReaper.ts`, `commandQueue.ts`, `aiToolsScripts.ts`, `aiTools.ts` handler context, new `wispDisposition.ts`) / new `wisp/operationSuspension.ts`, `mfaStepUpGrant.ts`, `routes/auth/schemas.ts`. |
| E | 7 ∥ 8 | `intentReleaseWorker.ts` claim and watch arm, new `wisp/serviceChecks.ts` / `fixWatch.ts`, `fixWatchWorker.ts`, new `wisp/serviceVerification.ts` (it imports the name rule from Task 3, not `serviceChecks.ts`, so the files stay disjoint). 7 needs 6. |
| F | 12 ∥ 13 | Trust routes vs race suite. |
| G | 14 alone | — |

W02b: W-A 16a; W-B 15 ∥ 16b ∥ 17; W-C 18.

**Sonnet (Opus reviewer):** 16a, 17. Everything else Opus.

**Migration slots:** `2027-02-02-130000-action-intents-wisp-lifecycle.sql`, `2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql`, `2027-02-02-130200-action-intents-wisp-idx.sql`. Re-check the newest migration at session start and Task 14 Step 1.

**PR bodies:** W02a: the closing line for its sub-issue (12970), `Part of #12956`, Merge Danger (Task 14 Step 7), migrations and locks, D13 queries. W02b: its own closing line, `Part of #12956`, the browser pass. Neither carries a closing line for 12956. No settings rule 9 block.

---

### Task 1: Shared vocabulary

**Files:** `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts` (new), `index.ts`, tests.

- `WISP_DISPATCH_DISPOSITIONS`, `WISP_VERIFICATION_VERDICTS`, `PROPOSAL_VERIFICATION_STATES`, `WISP_WATCHABLE_OP_KEYS`, `isWispWatchableOpKey`.
- `WISP_SERVICE_RUNNING_ERROR_CODE = 'wisp_service_running'`, `WISP_SERVICE_UNCONFIRMED_ERROR_CODE = 'wisp_service_unconfirmed'`.
- `CONCERN_PROPOSAL_STATES` gains `'not_run'` (both codes); `deriveConcernProposalState` maps them.
- `deriveProposalVerification({ state, verdict, watchState, watchable })` (C8).
- `wispTrust.ts`: C10 shapes.

- [ ] Tests (both codes → `not_run`; verdict wins; `checking`; `not_checked`; `null` unless `done`) → FAIL → implement → PASS. Commit (group A).

---

### Task 2: Migration — the Wisp lifecycle on `action_intents` (R8)

**Files:** three migrations; `actionIntents.ts`; `tenantExportPolicyRegistry.ts`; `migration-action-intents.test.ts`; new `wispLifecycleColumns.integration.test.ts`; `actionIntentsImmutabilityTrigger.integration.test.ts`.

- Columns and seven CHECKs as C10 (origin CHECK `IS NOT DISTINCT FROM`). Deny-list: the two key columns.
- **`action_intents_wisp_lifecycle_guard()`, BEFORE INSERT OR UPDATE**, Wisp rows:
  - INSERT: the six write-once columns must be NULL.
  - `wisp_dispatch`: first write only when `public.breeze_current_scope() = 'system'`, `OLD.status = 'executing'` and `NEW.status IN ('completed','failed')` in the same statement.
  - `wisp_verification`: first write only in system scope, `NEW.status = 'completed'`, and `EXISTS (SELECT 1 FROM ai_agent_fix_watches w WHERE w.intent_id = NEW.id AND w.org_id = NEW.org_id AND <w.state maps to NEW.wisp_verification>)` (`held_qualified`→`held`, `recurred`→`did_not_hold`, `inconclusive`/`cancelled`→`unknown`); sets `wisp_verified_at := clock_timestamp()`.
  - Acknowledgement: first write only outside system scope, on an adverse row, `NEW.wisp_ack_by_user_id = public.breeze_current_user_id()` (non-null); sets `wisp_ack_at := clock_timestamp()`.
  - On a Wisp row whose `OLD.status` is terminal: `executed_at` and `execution_started_at` cannot change.
  - Any other change to the six write-once columns raises `action_intents: wisp lifecycle is write-once`.
- **`action_intents_wisp_attempt_no_delete()`, BEFORE DELETE:** a Wisp row with `execution_started_at IS NOT NULL` or `wisp_dispatch` `dispatched` or `indeterminate` (possibly dispatched, acknowledged or not) or an unacknowledged adverse row is deletable only in system scope (tenant erasure).
- The trigger governs these columns; W01 already freezes status, error code and content, and a blanket terminal-row whitelist would break result retention, secret sealing and FK nulling.
- Indexes as C10.

- [ ] **Step 1: Failing tests** (`wispLifecycleColumns.integration`, as `breeze_app`):
  - "insert with a disposition" → refused; "insert with a verdict" → refused; "insert with an acknowledgement" → refused;
  - "disposition from org scope" → refused; "disposition after the row is terminal" → refused; "disposition with executing → failed in system scope" → accepted;
  - "verdict from org scope" → refused; "verdict without a watch" → refused; "verdict held while the watch is recurred" → refused; "verdict matching the watch" → accepted, time from the database;
  - "acknowledgement in system scope" / "for another user" / "on a non-adverse row" → refused; by the session user → accepted;
  - "clearing executed_at on a terminal Wisp row" → refused; "clearing execution_started_at" → refused;
  - "deleting a completed Wisp attempt as an org user" → refused (its watch survives); "deleting an unacknowledged failure" → refused; system scope → allowed; a never-claimed Wisp row → allowed by policy;
  - origin CHECK with NULL `trigger_kind` → refused; all CHECKs validated; indexes valid; each file re-runs as a no-op.
- [ ] **Step 2–4:** FAIL → implement → PASS with the W01 trigger suites, export suites, `tenantCascadeExecution`, `migrationRlsScope`, `autoMigrate`, `db:check-drift`.

**Mutation controls:** drop the INSERT branch → "insert with a verdict" red; drop the scope check → "verdict from org scope" red; drop the watch `EXISTS` → "verdict without a watch" red; drop the `executed_at` freeze → "clearing executed_at" red; drop `execution_started_at` from the delete trigger → "deleting a completed attempt" red.

- [ ] **Step 5:** commit (group B): `feat(api): the Wisp lifecycle on action intents, write-once and erasure-only (#12956)`.

---

### Task 3: The effect identity, the service-name rule and the lock keys (R6)

**Files:** new `apps/api/src/services/wisp/effectIdentity.ts` and test.

```ts
export type WispNameRule = 'case_insensitive' | 'exact';
export function wispServiceNameRule(osType: 'windows' | 'macos' | 'linux' | null): WispNameRule;
export function wispEffectIdentity(toolName: string, fullArgs: Record<string, unknown>, rule: WispNameRule):
  | { ok: true; opKey: string; effectKey: string } | { ok: false; reason: 'op_key_too_long' };
export function wispEffectLockKey(orgId: string, deviceId: string, effectKey: string): string;
export function wispOperationLockKey(orgId: string, opKey: string): string;
```

- [ ] Tests: "platform rule" (`Spooler`/`spooler` one key on `windows`, two on `linux` and `macos`, exact for `null`); two `execute_command` sub-operations → two keys; a 255-character name → bounded key; op key over 200 → refused; redacted arguments give a different key. FAIL → implement → PASS. **Mutation control:** always case-insensitive → the Linux case red. Commit (group A).

---

### Task 4: The guard in both Wisp writers (R7)

**Files:** new `actionIntents/wispEffectGuard.ts`; `intentService.ts`; `closedProposal.ts`; new `wispEffectGuard.integration.test.ts`. The device's `os_type` is read in the creation transaction for the name rule.

Rules D5. Tests (each names its sequence):
- another grant's run, live effect → guarded;
- reject A, card B, replay A → A;
- `it.each` rejected, expired, cancelled, `not_dispatched`, refused → not holding;
- completed with a `pending` watch → holds; verdict `held` stamped → a new card allowed;
- **"late phase one cannot revive a replaced holder":** watch created at T; at T + 24 h 30 min (moved by a test-only update with triggers off) a new proposal is still guarded; at T + 25 h 01 min it is a card; then phase one runs and records a recovery at T + 23 h 59 min → the new card is unaffected and the old row stays non-holding;
- completed with no watch → holds 24 hours; `execution_lost` → holds 24 hours; NULL disposition with `execution_started_at` → holds;
- Record only vs Record only within 24 hours → guarded; a card after Record only → a card;
- legacy keyless row → holds; legacy refused row → not;
- resolved-target refusal guarded; early refusal not; op key over 200 → `create_refused`;
- Windows `Spooler` then `spooler` → guarded; Linux → two cards.

**Mutation controls:** always free; skip own read; treat `indeterminate` as ended; use `due_at` instead of the latest possible deadline (the late-phase case red); case-insensitive everywhere (the Linux case red). Commit (group C).

---

### Task 5: The finalizer links a guarded proposal to its holder

As before: `effect_guarded` skipped, linked, not counted; the ruling-2 test; two grants → one card. **Mutation control:** count the holder. Commit (group D).

---

### Task 6: Typed command provenance and the disposition (R2, R3)

**Files:** `apps/api/src/services/commandQueue.ts` (`CommandResult.provenance`, every return in `dispatchPreparedCommand` and `waitForCommandResult`); `apps/api/src/services/aiTools.ts` (handler context gains `reportDeviceCommand`, passed through `executeTool` options); `apps/api/src/services/aiToolsScripts.ts` (`manage_services` reports on every path); `intentReleaseWorker.ts` (classification before capture, truncation and `isReturnedToolError`; `terminalizeIntent` takes the operation lock and writes the disposition); `intentExpiryReaper.ts`; new `actionIntents/wispDisposition.ts`; new `commandQueue.provenanceInventory.test.ts` and `intentReleaseWorker.dispositionInventory.test.ts` (static, file-reading); new `wispDisposition.integration.test.ts`.

**Handler return shapes of `manage_services`, each tested:**

| Shape | Report | Disposition |
|---|---|---|
| `{ error }` from device access (`aiToolsScripts.ts:1132-1133`) | `refused_before_send` | `not_dispatched` |
| `{ error: 'Unknown action' }` (`:1141-1143`) | `refused_before_send` | `not_dispatched` |
| `aiExecuteCommand` isolation / policy refusal (`aiDispatch.ts:126-127`) | `refused_before_send` | `not_dispatched` |
| `CommandResult` without `commandId` (row never created) | `no_row` | `not_dispatched` |
| claim-time cancellation / refresh refusal | `refused_before_send` | `not_dispatched` |
| send not delivered, claim released (`DEVICE_UNREACHABLE_ERROR`) | `server_outcome` | `indeterminate` |
| agent result `completed` | `agent_result` | `dispatched`; intent `completed` |
| agent result `failed` with `error` | `agent_result` | `dispatched`, adverse; intent `failed` |
| **agent result `failed` with only `stderr`** | `agent_result` | `dispatched`, adverse; intent `failed` (today: `completed`) |
| **agent result `failed`, output over 64 KiB** | `agent_result` | `dispatched`, adverse; intent `failed` (today: `completed`) |
| **any result replaced by artifact capture** | from the report, not the string | as its report |
| agent result `timeout`, server timeout, cancelled after send | `server_outcome` | `indeterminate` |
| no report although the handler ran | — | `indeterminate` |

- [ ] **Step 1: Failing tests** (`wispDisposition.integration`, real pipeline through `releaseApprovedIntent`, the agent side simulated by writing the command row and accepting a result frame through `commandResultAcceptance`, not by mocking `executeTool`): one case per row above, plus "**released claim then late agent failure**": the send fails, the claim is released (`executed_at` NULL), then an agent `failed` result is accepted → `dispatched`, adverse; and "**undelivered send**" → `indeterminate`; and the reaper case → `indeterminate`.
- [ ] Static inventories: every `return` in the two `commandQueue` functions carries `provenance`; every `terminalizeIntent(`/`failIntent(` in the release worker is listed with its disposition, and the inline chat path is listed as "never a Wisp intent" (`aiAgentSdk.ts:2771`, `:3123`).
- [ ] **Step 2–4:** FAIL → implement → PASS with `intentReleaseWorker.test.ts`, reaper tests, `commandQueue` tests, `…integration… wispIntentRelease aiAgentOpEvidence`.

**Mutation controls:** classify from `isReturnedToolError` → "stderr-only failure" red; read `device_commands.executed_at` as delivery → "released claim then late agent failure" red; take the report after capture → "captured result" red; drop a `provenance` from one return → the inventory red.

- [ ] **Step 5:** commit (group D): `feat(ai): Wisp attempts record whether their command was sent, from typed command provenance (#12956)`.

---

### Task 7: Release — the claim transaction and the watch from the claimed row (R1, R4, R6, R10)

**Files:** `intentReleaseWorker.ts` (non-task claim `:1279-1290`; the Wisp arm `:682-693`); new `apps/api/src/services/wisp/serviceChecks.ts` (`readNewestServiceSample`, D2 rule, UTC); new `wispRelease.integration.test.ts`.

D6, and the watch arm: inside the terminal transaction read `execution_started_at` and `wisp_dispatch` from the row; open `createSweepFixWatchRow` (with `subjectKey = left(name, 200)`) only for `completed`, `dispatched`, watchable op, scope device, string `serviceName`.

- [ ] **Step 1: Failing tests:**
  - "**a worker that loses the claim writes nothing**": two workers load `approved`; A claims and is paused at a barrier before dispatch; B's claim loses; the service is running; B returns with no read and no write; A's row stays `executing` and later completes (R1);
  - stopped and fresh → dispatched, a watch from the claimed row;
  - running → `wisp_service_running`, tool never called, `not_run`, the next proposal is a card;
  - no fresh row, or newest `error`, or newest `not_found` → `wisp_service_unconfirmed` (R4);
  - "**telemetry read timeout leaves approved**": a lock held on the device's check rows makes the read exceed `statement_timeout` → the transaction rolls back, the row is `approved`, a retry later claims and decides (R10);
  - claim/refusal crash before commit → `approved`; crash after a passing check → reaper `indeterminate`;
  - a Windows device whose rows say `SPOOLER` for a proposal of `Spooler` → admitted; a Linux device → `unconfirmed` (R6).
- [ ] **Step 2–4:** FAIL → implement → PASS.

**Mutation controls:** move the lost-claim return after the read → the two-worker case red; drop `statement_timeout` → the timeout case red (hangs past the test timeout); count `error` as stopped → the `error` case red; stale object for `execution_started_at` → the watch case red.

- [ ] **Step 5:** commit (group E): `feat(ai): a Wisp restart runs only if monitoring shows the service stopped at release (#12956)`.

---

### Task 8: Pilot verification (R4, R5, R6)

**Files:** `fixWatch.ts` (Wisp subject branches); `fixWatchWorker.ts` (`recover` adds the overdue-`watching` page); new `apps/api/src/services/wisp/serviceVerification.ts`; new `wispFixWatch.integration.test.ts`, `wispMonitoringClock.integration.test.ts`.

- [ ] **Step 1: Verify the inferred agent fact.** Read `agent/internal/monitoring/monitor.go` and the `sendResults` implementation; record in the PR whether a run's send completes before the next run starts. If not, implement "no recovery" (`unknown`) and say so.
- [ ] **Step 2: Failing tests** (rows inserted through the heartbeat route where the test needs ingestion time, otherwise with explicit timestamps; database time throughout):
  - "**check rows are UTC**" (`wispMonitoringClock`);
  - "**pre-command running sample ingested late**": the command completes at C; a running row ingested at C + 1 s is not recovery; the second running row after C is;
  - "self-recovery": a running row between claim and C → `unknown`;
  - "**inspection error is not evidence**": only `error` rows after C → no recovery → `unknown`; an `error` row inside the hold window is not `did_not_hold`;
  - a process watch named like the service → ignored;
  - a `stopped` row inside `(recovery, due_at]` → `did_not_hold`; a `stopped` row only after `due_at` → `held`;
  - no row within freshness of `due_at` → `unknown`;
  - "**retention reaching into the window yields unknown, never held**": delete rows older than the window start (as retention would with a one-day setting) leaving the running endpoint → `unknown`; with the proof row present → the real verdict; a stamped `did_not_hold` survives a later purge;
  - a phase-2 job three hours late → same verdict; a lost `watching` job → evaluated by `recover`;
  - "**a 255-character name is graded**" from the intent's arguments (R6); a Windows case variant matches, a Linux one does not;
  - each verdict stamped with the watch transition (a forced stamp failure rolls back the watch CAS);
  - a sweep watch over the same rows behaves as today.
- [ ] **Step 3–4:** implement → PASS with `fixWatch.test.ts`, `fixWatchWorker.test.ts`, `sweepSubjectProbe.test.ts`, `…integration… sweepIntentVerification`.

**Mutation controls:** first running row after C counts → "pre-command running" red; treat `error` as stopped → "inspection error" red; drop the intactness proof → "retention" red; grade from `subject_key` → "255-character" red; read rows after `due_at` → the post-deadline case red.

- [ ] **Step 5:** commit (group E): `feat(ai): Wisp restarts are verified from service checks observed after the command, inside an intact window (#12956)`.

---

### Task 9: Suspension, derived; the acknowledgement service and step-up operation (R9)

**Files:** new `apps/api/src/services/wisp/operationSuspension.ts`; `apps/api/src/services/mfaStepUpGrant.ts` (operation `wisp_acknowledge_failures`, `wispAcknowledgeResourceDigest`); `apps/api/src/routes/auth/schemas.ts:167` (client-requestable, with its resource schema); new `wispAckWriters.contract.test.ts` (static); new `wispSuspension.integration.test.ts`.

```ts
export interface AdverseAttempt { intentId: string; kind: 'failed' | 'did_not_hold'; adverseAt: string; deviceId: string | null }
export async function readWispOperationSuspension(orgId: string, opKey: string, db?): Promise<AdverseAttempt[]>;
export async function pageWispSuspensions(orgId: string, cursor: { adverseAt: string; intentId: string } | null, db?): Promise<{ items: Array<AdverseAttempt & { opKey: string }>; next: … | null }>;
export async function acknowledgeWispAttempts(input: { orgId; opKey; attempts: Array<{ intentId; kind; adverseAt }>; userId; reason }, db):
  Promise<{ acknowledged: string[]; alreadyAcknowledged: string[]; stillSuspended: boolean } | { refused: 'not_as_shown' | 'wrong_operation' | 'too_many' }>;
```

- [ ] Tests: dispatched failure suspends for every grant of the org only; `did_not_hold` suspends; `unknown`/`indeterminate`/`not_dispatched` do not; acknowledging the shown attempts clears; "**attempt that became adverse after render is not acknowledged**": an attempt shown as pending is posted with a fabricated adverse time → `not_as_shown`, nothing written; an attempt acknowledged by someone else meanwhile → skipped and reported; 51 attempts → `too_many`; legacy failed row with `executed_at` suspends; direct SQL acknowledgement for another user → refused at commit. FAIL → implement → PASS. **Mutation control:** ignore `adverseAt` → the "after render" case red. Commit (group D).

---

### Task 10: Graduation — positive provenance per lane

As before (25 Wisp successes do not promote triage; 25 alert successes do not meet Wisp's bar; device deletion orphans count for no lane; any failure blocks both). **Mutation control:** `NOT wispProvenance` → the deletion case red. Commit (group C).

---

### Task 11: Concern cards carry verification and the not-run reason (C8)

`ConcernProposal.verification` and `ConcernProposal.notRun: 'service_running' | 'unconfirmed' | null`; the read beside `actionLabel`; the web parser keeps `verification` on `done` only and `notRun` on `not_run` only (parser tests). **Mutation control:** keep either on any state → red. Commit (group C, **push**).

---

### Task 12: The trust report and the acknowledgement route (R9)

**Files:** new `apps/api/src/services/wisp/trustReport.ts`, `apps/api/src/routes/aiAgentWispTrust.ts` (`authMiddleware`; mounted before `/ai/agents`), tests, `wispTrustReport.integration.test.ts`.

- `GET /` and `GET /suspensions` (D10): `requireAiRead`, org access, site rule first.
- `POST /acknowledge`: `requireInteractiveSession()`, `requireAiWrite`, org access, `assertAgentWriteAllowed`, the step-up grant for `wisp_acknowledge_failures` bound to `{ orgId, opKey, attempts, reason }` (checked with the precedent `checkStepUp` pattern, `preAssignmentShared.ts:72`), body ≤ 50 attempts, then one transaction: `acknowledgeWispAttempts({ userId: auth.user.id, … })` and the audit row (`buildAuditLogParams` + `markRequestAuditWritten`).
- [ ] Tests: "**password-only session refused**" (an `mfa: true` session with no step-up grant → 403); a grant for other attempts → 403; a personal API key → 403; "**site-restricted caller sees no device names**" → `withheld`; suspensions page past the top-50 operations; two `execute_command` sub-operations → two rows; two legacy redacted refusals → `unclassified: 2`; audit row exactly once; forced audit failure leaves attempts unacknowledged; `GET` reaches the handler. **Mutation controls:** `requireMfa()` instead of the grant → "password-only" red; drop the site rule → "site-restricted" red; drop `authMiddleware` → reach red. Commit (group F).

---

### Task 13: The races on real Postgres

`wispRaces.integration.test.ts`, two connections with barriers: (1) two grants racing one effect, 20 rounds; (2) a failure committing during an acknowledgement; (3) a verdict racing a new proposal; (4) a crash between claim and refusal; (5) a replay racing a new proposal; (6) **two workers racing one claim** (R1). Mutation controls recorded in the PR: drop the effect lock (1); drop the operation lock and acknowledge all (2); read the verdict outside the holder snapshot (3); split claim and refusal (4); skip the own read (5); return after the read (6). Commit (group F).

---

### Task 14: W02a verification and PR text

- [ ] Steps 1–5 as wave 1 (migration order; typechecks and lint; full unit suites; the three `node --test` scripts; integration and contract suites including the new `wispLifecycleColumns`, `wispEffectGuard`, `wispDisposition`, `wispRelease`, `wispFixWatch`, `wispMonitoringClock`, `wispSuspension`, `wispTrustReport`, `wispRaces`, plus `rls-coverage` strict and `db:check-drift`; `pnpm test-stack down`).
- [ ] **Step 6:** D13 queries in the PR body, plus `SELECT current_setting('TimeZone')` and the deployed retention days per region.
- [ ] **Step 7: Merge Danger:**
  - **Drain old watch consumers first (R5).** Stop every pre-W02 worker process before any W02 worker starts; an old fix-watch consumer would stamp a Wisp watch's recovery from worker time within 5 minutes. Then roll the API (it consumes no watches; confirmed from `services/workerRegistry.ts` placements in this step).
  - An old API instance can create a duplicate card or a keyless row until replaced; both read fail-closed. Run the duplicate-pair query after the roll.
  - `SERVICE_PROCESS_CHECK_RESULTS_RETENTION_DAYS` below 2 makes most verdicts `unknown` (by design, R5).
  - Two concurrent index builds, two new triggers under `lock_timeout`; the integration job runs the new suites.

---

### Task 15: The card (web, R10)

Keys (`{{target}}` = `actionLabel ?? targetSummary`): `wispConcerns.proposal.verification.{checking,held,did_not_hold,unknown,not_checked}` (texts as before) and `wispConcerns.proposal.not_run.service_running` "Not run: {{target}}. The service was running when it was approved." and `wispConcerns.proposal.not_run.unconfirmed` "Not run: {{target}}. Monitoring could not confirm the service was down at release." Tests per state and both not-run reasons ("unconfirmed"); no op key, uuid or `_` code. Commit (group W-B).

---

### Task 16: The trust report section (web, R9)

**16a (Sonnet):** `parseWispTrustReport` and `parseWispSuspensionPage` (C10 shapes; `withheld` variant; ≤ 50 rows; unknown fields dropped). Commit (group W-A).

**16b (Opus):** `WispTrustSection.tsx` + Impact mount; `en/settings.json`.
- Site-restricted (`withheld`) → "Wisp's record is shown only to people who can see the whole organization."
- Suspensions listed from the paged endpoint ("Show more"), each attempt with its device and time in words.
- **Acknowledge:** select up to 50 shown attempts, enter a reason, request the step-up grant through `apps/web/src/lib/mfaStepUp.ts` for `wisp_acknowledge_failures` with exactly those attempts and that reason, then `runAction` POST with the grant id; 403 step-up and 409 `not_as_shown` map to sentences ("Something changed since you opened this list. Reload and review again."); refetch.
- Keys `aiAgentsPage.wispTrust.*` as before plus `withheld`, `ack.stepUp`, `ack.changed`, `suspended.more`.
- Tests: step-up requested with exactly the selected attempts; the POST carries the same attempts and the grant; `not_as_shown` sentence; `withheld` sentence; paging; no op key, id or code in text. **Mutation control:** `fetchWithAuth` outside `runAction` → `no-silent-mutations` red. Commit (group W-B).

---

### Task 17: Locale fan-out (Sonnet)

Every key of Tasks 15 and 16b in the 7 non-`en` files; `localeParity` passes; mutation control (delete a `de-DE` key → red). Commit (group W-B).

---

### Task 18: Whole-wave verification and the browser pass (W02b)

As before, with the step-up flow exercised by a TOTP-enrolled user, and checks: one card per verification state and both not-run reasons; two grants → one card; a running service at release → "Not run"; the trust section for 7/30/90 days; a site-restricted user sees the withheld sentence; acknowledgement asks for a fresh factor and clears; the audit log names the person; no console errors. Tear down and state what was left running.

---

## Acceptance (wave map W02) → the task that proves it

| Acceptance item | Proved by |
|---|---|
| Credited only by the watch's verdict, from post-command service evidence in an intact window | Tasks 7, 8 |
| A dispatched failure (typed agent result) or `did_not_hold` suspends for every grant until a person with a proven factor acknowledges it | Tasks 6, 8, 9, 12; Task 13 (2) |
| One live proposal per effect; a late phase one cannot revive a replaced holder | Tasks 4, 5; Task 13 (1, 3, 5) |
| An attempt known not to have been sent does not block; ambiguity is `indeterminate` | Tasks 4, 6 |
| A release with the service not observed stopped is refused visibly and does not hold; a lost claim writes nothing | Task 7; Task 13 (4, 6) |
| Lanes separated in graduation | Task 10 |
| Verification and not-run on the card | Tasks 11, 15 |
| The trust report, site ceiling, paged suspensions | Tasks 12, 16 |
| Write-once lifecycle, erasure-only deletion of attempts that may have run | Task 2 |

## Known limits

- D3's three costs.
- Non-pilot operations are never verified; their successes hold the guard for 24 hours.
- A command delivered after the tool timed out is `indeterminate`, never `dispatched`.
- With retention below about two days most verdicts are `unknown`.
- Recovery needs two post-command running samples, so a long monitoring interval delays `held`.

## Document edits in this branch

- **Spec:** dated line under the title; §4.5 suspension; §4.6 duplicates.
- **Wave map:** C1 (own replay first), C1b (`wisp_effect_unkeyable`), C7, C8, C10, W02, W03 (required items, merge rule per R11), Product defaults, Wave plans row.
