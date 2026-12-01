---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12970
planned_against: fb0bdb268f9b07ec9a4f71e74db0490b699f8651
revised: 2026-12-01 (third version) — derived guard and derived suspension, after two independent reviews and an advisor quorum
---

# Wisp Autonomy Ladder W02: Honest Verification, One Live Proposal per Effect, Suspension — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- **One live proposal per effect.** While a same-effect Wisp proposal is live, or may have run and has no verdict yet, a new assessment proposal for that effect creates no row. The concern links to the one already in flight.
- **Every attempt says whether it was sent.** A Wisp intent that reached execution records, once, whether its command was known not to be sent, was sent, or cannot be told.
- **Honest verification.** A released restart earns evidence only from its fix-watch verdict, read from service checks only. The verdict is recorded on the intent, once.
- **Stale approvals are refused.** Before a restart is dispatched, the release checks that monitoring shows the service down now. If it does not, the restart is refused with its own visible outcome.
- **Suspension, derived and fail-closed.** An operation is suspended in an org while any Wisp attempt of it failed after being sent, or did not hold, and no person has acknowledged that attempt.
- Concern cards say whether a fix held, did not hold, or could not be told. A trust report shows, per org, what Wisp proposed and what became of it, and is where a person acknowledges failures.

**Architecture:**
- No new table. Eight columns on `action_intents`, Wisp rows only: two immutable identity columns, and six write-once lifecycle columns (disposition, verdict and its time, acknowledgement by whom, when and why).
- The guard reads `action_intents` and `ai_agent_fix_watches` only, never telemetry. Both Wisp writers take a transaction advisory lock on `(org, device, effect key)`, return their own replay first, then look for a holder.
- Suspension is a query over the adverse, unacknowledged Wisp attempts of an `(org, operation)`. Failure writers, verdict writers and the acknowledgement take a per-`(org, operation)` advisory lock. W03's decision will take it too.
- A trigger lets each lifecycle column be written once, only at the moment that defines it, with database time. A second trigger refuses to delete an unacknowledged adverse attempt outside system scope.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands.

**Spec:** §3.6b, §3.6c, §4.5, §4.6 (both edited by this branch, see "Document edits"), §4.8, §5, §6 W2, §8 decisions 3, 6, 7, 12, §9. Wave map: Open rulings, Product defaults, Global constraints, C1 (C1b, C1c), C2, C7, C8, C9, C10, W02, W03.

## Code facts this plan rests on

Read on `origin/main` at `fb0bdb268f`, and on `origin/fix/12978-wisp-card-proposal-label` at `22366a0a8e` where marked. **Verified** means read at the cited line. **Inferred** is labelled.

**Release and terminal writes**
- The release worker loads the row while `approved` (`apps/api/src/jobs/intentReleaseWorker.ts:1165-1170`), claims it `approved → executing` stamping `execution_started_at` in a separate call (`:1279-1285`), and passes the **original object** to `watchReleasedIntent` (`:1864-1868`). Verified. The watch arm must read the claimed row.
- `transitionIntent` opens its own system context, which **joins** an already open one (`:768-773`). Verified. So several transitions and reads can share one short transaction.
- `terminalizeIntent(intent, to, patch, onWon)` (`:754-815`) is the CAS for `executing → completed|failed`. `TerminalPatch` is `Pick<…, 'executedAt' | 'errorCode' | 'result'>` (`:394`). Attempted-ness is `executedAt != null` (`:410-412`). Verified.
- **`executed_at` is not "the command was sent".** A returned tool error is terminalized `failed`/`tool_returned_error` **with** `executedAt` (`:1817-1821`). `manage_services` returns an error before any command row exists when device access fails (`apps/api/src/services/aiToolsScripts.ts:1132-1133`), and otherwise returns the command result as JSON (`:1145-1149`). Verified.
- `CommandResult.commandId` is set once a `device_commands` row exists, "success or failure", and is absent only on failures before the row is created (`apps/api/src/services/commandQueue.ts:134-141`). Verified. **Inferred:** a command row whose delivery was never claimed by the agent cannot have acted; `device_commands.executed_at` marks the claim (`:383`, `releaseClaimedCommandDelivery`). Task 6 verifies this before relying on it.
- `reapStaleExecutingIntents` moves `executing` rows with `executed_at IS NULL` to `failed`/`execution_lost` (`apps/api/src/jobs/intentExpiryReaper.ts:221-241`). The device may have acted. Verified.
- A pre-dispatch kill check can pause an `executing` intent back to `approved` (`intentReleaseWorker.ts:1510-1530`); the next delivery claims it again. Verified.

**Fix watches**
- `createSweepFixWatchRow` (`apps/api/src/services/aiAgents/fixWatch.ts:401-446`) opens a `source_kind = 'intent'` subject watch. `moveToWatching` sets `recovery_observed_at` and `due_at` from **worker time** (`:594-607`). Phase 1 times out after `RECOVERY_TIMEOUT_HOURS` from `created_at` (`:615-628`). Phase 2 probes once and reads only the newest sample (`:988-1023`). A failed phase-2 job leaves a `watching` watch that no recovery scan reads (`:694-707`; `listPendingWatchesForRecovery` reads `pending` only, `:482-509`). Verified.
- `probeServiceDown` filters by name, not `watch_type` (`apps/api/src/services/aiAgents/sweepSubjectProbe.ts:113-137`). `SWEEP_PROBE_FRESHNESS_MS` (`:71`) and `SERVICE_DOWN_STATUSES` (`:90`) are exported. Verified.
- The fix-watch worker's 2-minute `recover` phase pages `pending` watches (`apps/api/src/jobs/fixWatchWorker.ts:23`, `:286-300`, `:398-409`) with no ambient DB context. Verified.
- Device deletion deletes `ai_agent_fix_watches` rows (`apps/api/src/services/deviceCascadeTables.ts:287-293`) and nulls `action_intents.scope_device_id` (`apps/api/src/db/schema/actionIntents.ts:270`). Verified.

**Service checks**
- `service_process_check_results (org_id, device_id, watch_type, name, status, timestamp timestamptz)` (`apps/api/migrations/0059-service-process-monitoring.sql:17-35`), indexed `(device_id, name, timestamp)`; deleted after 14 days by default (`apps/api/src/jobs/serviceProcessCheckRetention.ts:64-67`). Verified.

**Keys and arguments**
- `canonicalPolicyKey(tool, args)` resolves the sub-operation through `resolveActionForTool`; `execute_command` keys on `commandType`, `launch_specialist` on `kind` (`apps/api/src/services/aiToolActionKey.ts:17-21`). Verified.
- Cards store the full arguments (`apps/api/src/services/actionIntents/intentService.ts:3330-3331`); refused rows store and digest `{ action }` only (`apps/api/src/services/actionIntents/closedProposal.ts:247-248`). `serviceName` is up to 255 characters (`apps/api/src/services/aiToolSchemas.ts:1635`), `action_name` up to 255 (`closedProposal.ts:198`). Verified.

**Creation**
- `createActionIntent` stamps `human_required` on every Wisp row (`intentService.ts:3125`); an advisory lock inside the creation transaction is precedented (`:3239-3260`); the Wisp insert's arbiter is `action_intents_wisp_proposal_uq` and a conflict replays the existing row (`:3419-3497`). Verified.
- The finalizer links the concern to whatever row came back (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:353-357`, `:473-474`). Verified.

**Graduation**
- `WINDOW_SELECT` counts `executed`, `verified`, `firstVerifiedAt` over every evidence row of the key (`apps/api/src/services/aiAgents/graduationService.ts:245-253`); the ladder promotes on them (`:351`, `:363-365`); sweep arm B counts any subject watch (`:227-232`). Verified.

**Tenancy, auth, deletion**
- `breeze_app` holds `DELETE` on every table (`apps/api/src/db/ensureAppRole.ts:87-92`); `action_intents` has an org delete policy (`apps/api/migrations/2026-07-18-action-intents.sql:145-146`). Verified.
- W01's `action_intents_terminal_status_final` refuses only `status`/`error_code` changes on a terminal row (`apps/api/migrations/2027-02-02-120200-action-intents-terminal-status-final.sql:59-71`). Verified.
- `isAutomationPrincipal` covers AI agents and flows only (`apps/api/src/middleware/principalKind.ts:29-31`). A personal API key's DB context carries its owner's user id (`apps/api/src/middleware/auth.ts:620-622`). `isInteractiveUserSession` is `principal.kind === 'user_session'` (`:100-102`). Verified. So the database cannot tell a personal API key from a session; the route must.
- Org erasure runs in system scope (`apps/api/src/services/tenantCascade.ts:23`, `:99`). `action_intents` is `leave-for-erasure` on org merge (`apps/api/src/services/orgMergeRegistry.ts:283`). Verified.
- A separately mounted router installs `authMiddleware` itself (`apps/api/src/routes/aiAgentSchedules.ts:37-38`); `/ai/agents/schedules` is mounted before `/ai/agents` (`apps/api/src/index.ts:1162-1163`). Verified.

**The card label (#12978, on its branch)**
- `ConcernProposal.actionLabel: string | null` is the action in a person's words (`packages/shared/src/types/wispAutonomy.ts:207-214` on the branch). The card renders `t('wispConcerns.proposal.<state>', { target: proposal.actionLabel ?? proposal.targetSummary })`; a refused card adds `wispConcerns.proposal.notSent` (`apps/web/src/components/ai/WispConcernsPanel.tsx:343-347` on the branch). Verified. W02's new card text uses the same `{{target}}` rule.

**Migrations**
- `action_intents_block_content_update()` newest at `apps/api/migrations/2027-02-02-120000-wisp-assessment-trigger-kind.sql:98-145`. A concurrent index on `action_intents` is declared in SQL only with no scope line (`2027-01-02-190000-action-intents-live-origin-idx.sql:1-24`). Newest migration on `origin/main`: `2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql`. Verified.

## Decisions

### D1. Storage: columns on `action_intents`, no new table

| Column | Kind | Written by | Meaning |
|---|---|---|---|
| `wisp_op_key text` | immutable | both creation writers | `canonicalPolicyKey(tool, full arguments)`, 1..200 |
| `wisp_effect_key text` | immutable | both creation writers | `'sha256:' + hex(sha256(JSON [opKey, effect object]))`; the effect object is `{ serviceName: trimmed, lower-cased }` for `manage_services:restart`, else the canonicalized full arguments |
| `wisp_dispatch text` | write-once | the terminal transition from `executing` | `not_dispatched` / `dispatched` / `indeterminate` |
| `wisp_verification text`, `wisp_verified_at timestamptz` | write-once | the fix-watch verdict transaction | `held` / `did_not_hold` / `unknown`; time from `clock_timestamp()` |
| `wisp_ack_at timestamptz`, `wisp_ack_by_user_id uuid`, `wisp_ack_reason text` | write-once | the acknowledgement | who acknowledged an adverse attempt, when (database time), why |

- The suspension table of the earlier revisions is removed: every fact it held is now a fact about one attempt, and the attempt row already exists. An acknowledgement is per attempt, so columns carry it.
- `wisp_ack_by_user_id` has no FK. A FK to `users` would add `SET NULL` writes to a write-once column on a hot table. The id is a historical copy (precedent: `ai_agent_fix_watches.rule_id`), and the audit row names the person.
- Wisp rows written before W02 (no op key) are read through the same key function over their stored arguments.

### D2. The effect identity has no observation episode

Identity is `(org, resolved device, op key, canonical effect object)`, all server-derived. The guard never reads telemetry, so nothing it decides can change when samples expire. The pilot's service name is compared case-insensitively for identity (Windows service names are case-insensitive); the watch and the release check use the name as proposed.

### D3. What the simpler design gives up

Stated so nobody rediscovers it as a bug:
1. **Two outages of the same service within a holder's window produce one proposal.** If the service goes down, a card is proposed, the service recovers and goes down again while that card is still pending (or its fix is still unverified), the second outage gets no card of its own; its concern links to the first.
2. **An approval made for an earlier outage can release against a later one** when the service is down at release. The release checks only "down now" (D6), not "the same outage the card was made for".
3. **An unresolved outcome keeps unattended retries with a person** (a W03 rule, D8) until a later attempt of that effect is seen to hold, even if months pass and the next outage is unrelated.

The earlier design had to reconstruct an outage from samples that expire after 14 days, and every patch to that reconstruction opened new failure sequences. The simpler rule fails closed: when in doubt it holds the guard, keeps the brake on, or hands the decision to a person.

### D4. The command disposition

Written once, in the same `UPDATE` as the terminal transition out of `executing`. Readers treat a terminal Wisp row with `execution_started_at` set and no disposition as `indeterminate` (fail-closed: old instances, any writer this plan missed).

| Terminal write (release worker, reaper) | Disposition |
|---|---|
| Revalidation, digest, session, connection, ceiling, release-authority stops (`failIntent` without `executed`) | `not_dispatched` |
| The stale-approval refusal (D6) | `not_dispatched` |
| `completed` | `dispatched` |
| `tool_returned_error` on `manage_services`: classified by the returned `CommandResult` — no `commandId` → `not_dispatched`; a command row never claimed by the agent and no longer pending → `not_dispatched`; a claimed row with result status `failed` → `dispatched` (an adverse failure); anything else (pending, timeout, unreadable) → `indeterminate` | per rule |
| `tool_returned_error` on any other tool | `indeterminate` |
| `execution_error`, secret-guard failures after the tool ran (`failIntent` with `executed`) | `indeterminate` |
| Reaper `execution_lost` | `indeterminate` |

Task 6 holds a static inventory of every `terminalizeIntent(` and `failIntent(` call in `intentReleaseWorker.ts` with its disposition, and fails when a call is added unclassified. The inline chat release (`aiAgentSdk.ts:951`) never carries a Wisp intent (assessment runs cannot execute, `maxActionsPerRun: 0`; inferred from the wave map's global constraint) and is listed in the inventory as such.

### D5. The guard

Both writers (`createActionIntent` with `wispAssessment`, and `recordRefusedProposal` when the C5 target resolved), inside the creation transaction:
1. Compute the identity from the **full** input. An op key over 200 characters: `createActionIntent` refuses with `wisp_effect_unkeyable` (C1b → `create_refused`); the refusal writer stores its refusal without keys.
2. `pg_advisory_xact_lock(hashtextextended('wisp-effect:<org>:<device>:<effect key>', 0))`.
3. **Own replay first:** a row with this `(org, run, idempotency key)` is returned as the W01 replay.
4. **Holder search,** with database `now()` and row timestamps only. Candidates are Wisp rows in the org on the same `scope_device_id` with this effect key, plus rows on that device with no effect key whose key computed from stored arguments matches. A candidate holds when it is:
   - (a) **live**: `pending_approval`, `approved`, `executing`;
   - (b) **possibly dispatched with no verdict**: terminal, disposition `dispatched` or `indeterminate` (or the fail-closed NULL rule of D4), `wisp_verification IS NULL`, and either its watch's deadline has not passed (`pending`: `created_at + RECOVERY_TIMEOUT_HOURS`; `watching`: `due_at`), or it has no watch (or a finished watch with no verdict on the intent) and `status_changed_at > now() - interval '24 hours'`;
   - (c) **Record only, against Record only**: the new proposal is Record only, the candidate is `cancelled`/`wisp_record_only`, and `status_changed_at > now() - interval '24 hours'`.
   - Never: a row known to have ended without dispatch (rejected, expired, other cancellations, refused, `not_dispatched`), or a row with a verdict.
5. A holder: nothing is inserted; the holder's snapshot is returned with `effectGuardedBy`. Otherwise insert, stamping both keys.

### D6. Stale approval: "down now", in the claim transaction

For `manage_services:restart` only, the release claims the intent and checks monitoring **in one short system transaction**: `approved → executing`; read the newest `service_process_check_results` row with `watch_type = 'service'` for `(org, scope device, serviceName)`; it must be down and no older than `SWEEP_PROBE_FRESHNESS_MS` by database `now()`. Otherwise, in the same transaction, `executing → failed` with `error_code = 'wisp_not_observed_down'` and disposition `not_dispatched`. Either all of it commits or none does, so no crash can leave a claimed row that was meant to be refused. A crash after the transaction commits (check passed) leaves `executing`, which the reaper turns into `indeterminate`, correctly, because dispatch may have followed. The card shows its own state, `not_run` ("Not run: the service was not down when it was approved"), not "withdrawn". It does not hold the guard.

### D7. Verification for the pilot

- Opened by the watch arm only for a `completed` `manage_services:restart` with a scope device, reading the claimed row (`execution_started_at`) inside the terminal transaction.
- **Phase 1:** recovery is the first non-down **service** sample with `timestamp > execution_started_at` and `timestamp <= created_at + RECOVERY_TIMEOUT_HOURS`. `recovery_observed_at` is that sample's timestamp and `due_at = recovery_observed_at + FIX_HOLD_MINUTES`, both computed in SQL. No such sample by the deadline → `unknown`.
- **Phase 2:** `did_not_hold` if any down service sample has `timestamp` in `(recovery_observed_at, due_at]`. `held` only if none, and the newest service sample at or before `due_at` is non-down with `timestamp >= due_at - SWEEP_PROBE_FRESHNESS_MS`. Otherwise `unknown`.
- **Scheduled evaluation vs expiry.** Every read is bounded by the watch's own window, so a job that runs late returns the same answer. A watch not evaluated by `due_at + 7 days` (half the default retention) concludes `unknown`, because its samples may be gone.
- **Overdue `watching` jobs are recovered:** the `recover` phase also pages `watching` watches with `due_at < now() - interval '10 minutes'` and evaluates them.
- **The verdict is stamped on the intent** (`wisp_verification`, `wisp_verified_at`) in the same transaction as the watch's terminal transition, after the per-`(org, operation)` lock. Only `held` writes `verified` evidence and only `did_not_hold` writes `recurred` evidence; `unknown` writes none.
- Sweep watches keep today's behaviour; aligning them is a separate change.
- All boundaries are compared in SQL as `timestamptz`. No boundary is round-tripped through a JavaScript `Date` (milliseconds would merge two samples in one millisecond).

### D8. Suspension, derived

- **Adverse attempt:** a Wisp intent with `status = 'failed'` and disposition `dispatched` (or, for a row with no disposition, `executed_at` set and `error_code <> 'execution_lost'`: fail-closed for old rows), or `wisp_verification = 'did_not_hold'`.
- **Suspended:** an `(org, op key)` with at least one adverse attempt whose `wisp_ack_at IS NULL`.
- **The lock:** `pg_advisory_xact_lock(hashtextextended('wisp-operation:<org>:<op key>', 0))`, taken by the terminal transition of a Wisp intent from `executing` (before its CAS), by the verdict transaction (before stamping), by the acknowledgement, and (W03) by the decision and the final dispatch authorization.
- **Acknowledgement:** a person sees the adverse attempts and acknowledges them **by id**. Under the lock, every named id must still be an unacknowledged adverse attempt of that `(org, op)`, or nothing is written (409). An adverse attempt that commits after the acknowledgement was not named, so the operation stays suspended. The trigger sets `wisp_ack_at = clock_timestamp()` and requires `wisp_ack_by_user_id = public.breeze_current_user_id()`, outside system scope. The route requires an interactive user session (a personal API key carries its owner's user id into the database, so only the route can tell), `requireAiWrite`, `requireMfa()`, `assertAgentWriteAllowed`, a reason, and writes the audit row in the same transaction.
- **Deletion:** a `BEFORE DELETE` trigger refuses to delete an unacknowledged adverse attempt outside system scope (org erasure runs in system scope).
- `unknown` and `indeterminate` do not suspend. They show on the card and the report, and W03 sends the next decision for that effect to a person.

### D9. Graduation: positive provenance

- Ordinary `executed`, `verified`, `firstVerifiedAt` count only rows with **positive** non-Wisp provenance: the intent row exists and is not Wisp, or the watch row exists and its intent is null (act run) or not Wisp. Wisp counts need positive Wisp provenance. Sweep counts need positive sweep provenance. A row whose watch was deleted with its device counts toward no lane's successes.
- `failed` and `recurred` count every lane and block both ladders.
- Wisp's bar is `max(promoteThreshold, sweepPromoteThreshold)` over the 30-day window.

### D10. The trust report extends the AI agents Impact page

A report, not a setting (`docs/agents/settings.md` rule 2). A section under `ImpactMeasuredBand` on `/ai-agents/impact`, for the page's org and window, from `GET /ai/agents/wisp-trust` (own router with `authMiddleware`, mounted before `/ai/agents`). Counts by `wisp_op_key`. Legacy rows are keyed from stored arguments; legacy **refused** rows of a tool whose sub-operation is not `action` lost it to redaction and are counted under "unclassified". At most 10,000 legacy rows are read; the remainder is reported. The adverse, unacknowledged attempts of each operation are listed with "Acknowledge".

### D11. Rollout

- An old (W01) instance can, until replaced: insert a Wisp row without keys or lock after a W02 instance checked (a duplicate card; nothing runs unattended in W02); terminalize without a disposition (read as `indeterminate`, or as adverse when attempted: fail-closed); grade a W02 Wisp watch with the old probe and without stamping a verdict (the intent then holds through the 24-hour fallback, and the card reads the watch state). The last needs an old fix-watch worker to process a phase-2 job, which runs at least 60 minutes after recovery.
- **Closed by** replacing every worker first, then every API instance, and finishing within 60 minutes. Merge Danger text in Task 14.

### D12. Open rulings, defaults, dependencies

- **Ruling 1** (standing-instruction check that throws): option B changes only Task 12's "not sent" count. **Ruling 2** (a newer row takes over a pending card's link): Task 5 adds the guard hit as a link writer; option B changes only Task 5's test named for it.
- **#12978** (PR #12983) lands `ConcernProposal.actionLabel`. Both parts wait for it on `main`.
- **#12955** is listed by the wave map as needed first; no W02 task reads it, so the orchestrator decides.

### D13. What rests on production rows

Wave 1 is merged, not released. After the first release (Task 14 Step 6 has the queries):
1. Wisp rows per device and effect (the holder search reads them all).
2. Legacy rows without keys; if none remain, the legacy path can go.
3. How often a pilot release is refused `wisp_not_observed_down`, and how often a verdict is `unknown`. If either is common, the pilot cannot earn level 3.
4. The assessment rate behind the 24-hour windows.
5. Index build times.
6. Duplicate live pairs created during the roll.

## Defaults taken (owner may change)

| Default | Alternative | Task it would change |
|---|---|---|
| A new card for an effect is allowed as soon as the previous attempt has a verdict | A fixed 24 hours after any dispatch | Task 4 (holding rule b) |
| Record-only repeats of an effect are suppressed for 24 hours | Suppressed while the concern stays open | Task 4 (rule c), Task 12 (counts) |
| One person (interactive session, AI-agent write, MFA, a reason) acknowledges failures | Two people | Task 12 (route), Task 16b (dialog) |

## Global Constraints

- No flag. No Wisp row can be decided by policy in W02. Selectable levels stay `['record_only', 'ask']`.
- **The model never targets.** Identity is server-derived from the C5 device and the call's full arguments.
- **A fault is not a refusal.** A guard check that throws stores nothing and fails the finalizer item.
- **Only a verdict earns evidence.** Nothing credits without a watch. No Wisp watch reads a sample that is not `watch_type = 'service'`.
- **Database time.** Every window, deadline and boundary is computed with database `now()`/`clock_timestamp()` and row timestamps, compared in SQL.
- **Single-intent transactions.** No transaction updates two intent rows. Scans in the `recover` phase run under explicit `withSystemDbAccessContext`, one page per transaction, with a per-tick budget and cursor-matched indexes.
- **Migrations:** the three files in "Migration slots", named after `2027-02-02-120300-…`. Idempotent: CHECKs drop-then-add, indexes `IF NOT EXISTS`, functions `CREATE OR REPLACE`, triggers `DROP TRIGGER IF EXISTS` then `CREATE`. No inner `BEGIN`/`COMMIT`. `SELECT set_config('breeze.scope', 'system', true);` first in each transactional file; the `-- @no-transaction` file has none (precedent). CHECKs on `action_intents` are added `NOT VALID` under `SET LOCAL lock_timeout = '5s'` and validated in the next file. Every origin CHECK uses `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'`. Redefined functions copy their newest definition verbatim.
- **Tenancy:** no new table. The eight columns are export `included`. No registration list changes.
- **Tests:** red first; each test fails on exactly the sequence it names. API `cd apps/api && npx vitest run <path>`; integration `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`; shared `cd packages/shared && npx vitest run <path>`; web `cd apps/web && npx vitest run <path>`. Never `pnpm --filter <pkg> test -- --run <path>`; check the reported file count. `pnpm test-stack down` when finished. Rejections that surface at transaction end are asserted outside the transaction helper.
- **Typecheck:** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p .; echo "exit $?"`; `cd apps/web && npx tsc --noEmit -p .; echo "exit $?"`. Never pipe tsc to `tail`.
- **CI registries (wave 1 lesson):** every part runs `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`. File-reading tests (Task 6's inventory, Task 9's writer scan) go in `.github/scripts/unit-always-tests.txt`. New integration files are checked against `.github/scripts/integration-suites.txt`.
- **Web (wave 1 lessons):** `runAction` for mutations; a parser and parser test for every new wire field; every new `en` key in all 8 locales; `data-testid` on every new control.
- **Text for a person:** no audit signature, op key, raw code or id on a card or the report; each web task tests it.
- New `apps/api/src/services` files are classified in `parkedFanout.contract.test.ts` when discovered. New non-status `action_intents` writers are listed in `actionIntentStatusWriters.contract.test.ts` as such.
- **Public repo:** no hostnames, tenant or people's names; requirements, never lists of gaps.

## Review Focus (each pinned by a failing test and a mutation control)

1. **Two grants race one effect** → one row. Task 13.
2. **A failure commits during an acknowledgement** → the operation stays suspended. Task 13.
3. **A verdict races a new proposal** → the proposal is guarded until the verdict commits, never a second card while the first has no verdict and its deadline has not passed. Task 13.
4. **A crash between claim and refusal** → impossible (one transaction); a crash after the passing check → `indeterminate`, holding. Tasks 7, 13.
5. **Reject A, card B, replay A** → A. Task 4.
6. **`execution_lost`** holds for 24 hours and never suspends. Task 4.
7. **`tool_returned_error` before any command row** → `not_dispatched`, not adverse, not holding. Task 6.
8. **A process watch named like the service**, or a down sample inside the hold window → never `held`. Task 8.
9. **Orphaned Wisp evidence after device deletion** promotes nothing. Task 10.
10. **A personal API key** cannot acknowledge; a forged user id cannot either. Tasks 9, 12.

## Execution split and parallelism

Two parts **in parallel**, each from `main` to `main`, never stacked. W02a is #12970. W02b is a second sub-issue the orchestrator files; this plan touches no GitHub state. The wave map (C1b, C7, C8, C10) is the oracle; W02b builds against it with `fetchWithAuth` mocked.

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **W02a — API** | `feature/12956-wisp-autonomy-ladder/wave-12970` | 1–14 | `packages/shared/src/types/**` (`wispAutonomy.ts`, new `wispTrust.ts`, `index.ts`, tests); the three migrations; every `apps/api/**` path in Tasks 2–13; `apps/web/src/lib/wispConcernProposal.ts` and its test (Task 11) |
| **W02b — web** | `feature/12956-wisp-autonomy-ladder/wave-<W02b issue>` | 15–18 | `WispConcernsPanel.tsx` and test; new `lib/wispTrustReport.ts` and test; new `components/aiAgents/WispTrustSection.tsx` and test; `ImpactPage.tsx` (one mount) and test; `locales/*/{ai,settings}.json` |

**Files both parts would otherwise touch.**

| File | Owner | How the other part gets it |
|---|---|---|
| `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts`, `index.ts` | W02a | Copied verbatim: `git show origin/<W02a branch>:<path> > <path>` |
| `apps/web/src/lib/wispConcernProposal.ts`, `wispConcernProposal.test.ts` | W02a (Task 11) | Copied verbatim, unchanged |
| `apps/web/src/locales/*/*.json` | W02b | W02a adds no locale key |
| `tenantExportPolicyRegistry.ts`, `parkedFanout.contract.test.ts`, `actionIntentStatusWriters.contract.test.ts` | W02a | W02b never touches them |

W02b re-copies after any W02a review change to those five shared files and, before its PR, checks `git diff origin/main --` over them is empty.

**When each part can start.** Both wait for PR #12983 (`actionLabel`) on `main`. W02b's W-A needs W02a group A pushed; W-B needs group C pushed.

**Merge order.** PR #12983, then W02a, then W02b; one release.

**PARALLEL GROUPS** (wave 1's rules: file-disjoint, no consumed output, subagents never commit, one commit per group, groups in order; a migration task never shares a group with a task that runs integration suites):

W02a:

| Group | Tasks | Why the tasks are disjoint and independent |
|---|---|---|
| A | 1 ∥ 3 | Shared types vs `services/wisp/effectIdentity.ts` (pure). **Push after commit.** |
| B | 2 alone | Migration (three files). |
| C | 4 ∥ 10 ∥ 11 | `intentService.ts`, `closedProposal.ts`, `wispEffectGuard.ts` / `graduationService.ts` / `concerns.ts`, shared `wispAutonomy.ts` (`ConcernProposal`), web parser. All need 2; 4 needs 3. **Push after commit.** |
| D | 5 ∥ 6 ∥ 9 | `assessmentFinalizer.ts` / `intentReleaseWorker.ts` (terminal writes), `intentExpiryReaper.ts`, new `actionIntents/wispDisposition.ts` / new `wisp/operationSuspension.ts`. 5 needs 4; 6 needs 2, 3; 9 needs 2, 3. |
| E | 7 ∥ 8 | `intentReleaseWorker.ts` (claim and watch arm) / `fixWatch.ts`, `fixWatchWorker.ts`, new `wisp/serviceChecks.ts`. 7 needs 6; 8 needs 2, 3. |
| F | 12 ∥ 13 | Trust service and route vs the race suite. 12 needs 9, 10, 11; 13 needs 4–9. |
| G | 14 alone | — |

W02b:

| Group | Tasks | Why |
|---|---|---|
| W-A | 16a | The trust parser. Needs W02a group A. |
| W-B | 15 ∥ 16b ∥ 17 | Panel + `en/ai.json`; section + Impact mount + `en/settings.json`; the 7 non-`en` files. 15 needs W02a group C; 16b needs 16a; 17 needs only key names. |
| W-C | 18 alone | Whole-wave verification and the browser pass. |

**Sonnet (Opus reviewer):** Task 16a (pure parser) and Task 17 (locale fan-out). Everything else on Opus: migrations, triggers, the creation transaction, terminal writes, verification, evidence, privileged routes, and card and report text.

**Migration slots (W02a).**

| File | Contents |
|---|---|
| `2027-02-02-130000-action-intents-wisp-lifecycle.sql` | `SET LOCAL lock_timeout = '5s'`. Eight nullable columns; seven CHECKs `NOT VALID`; deny-list redefinition (two immutable columns); `action_intents_wisp_lifecycle_guard()` BEFORE UPDATE and `action_intents_wisp_adverse_no_delete()` BEFORE DELETE |
| `2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql` | `VALIDATE CONSTRAINT` for the seven |
| `2027-02-02-130200-action-intents-wisp-idx.sql` | `-- @no-transaction`; two `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, each followed by its invalid-index check |

Names are in commit order. Re-check the newest migration on `main` at session start and at Task 14 Step 1; rename only these three forward, in order.

**Verification split.** W02a runs Task 14 on its branch, including the web typecheck. W02b (lands last) owns whole-wave verification (Task 18).

**PR bodies.** W02a: the closing line for its sub-issue (12970), `Part of #12956`, the Merge Danger text (Task 14 Step 7), the migrations and their locks, the D13 queries. W02b: the closing line for its own sub-issue, `Part of #12956`, the browser pass. Neither carries a closing line for the feature issue (12956). No settings rule 9 block.

---

### Task 1: Shared vocabulary

**Files:** `packages/shared/src/types/wispAutonomy.ts` and test, `packages/shared/src/types/index.ts`; new `packages/shared/src/types/wispTrust.ts` and test.

**Interfaces** (`wispAutonomy.ts`):
- `WISP_DISPATCH_DISPOSITIONS = ['not_dispatched', 'dispatched', 'indeterminate'] as const`.
- `WISP_VERIFICATION_VERDICTS = ['held', 'did_not_hold', 'unknown'] as const`.
- `PROPOSAL_VERIFICATION_STATES = ['checking', 'held', 'did_not_hold', 'unknown', 'not_checked'] as const`.
- `WISP_WATCHABLE_OP_KEYS = ['manage_services:restart'] as const`, `isWispWatchableOpKey`.
- `WISP_NOT_OBSERVED_DOWN_ERROR_CODE = 'wisp_not_observed_down'`.
- `CONCERN_PROPOSAL_STATES` gains `'not_run'`; `deriveConcernProposalState` maps `failed` with that code to `not_run`.
- `deriveProposalVerification(i: { state; verdict: string | null; watchState: string | null; watchable: boolean }): ProposalVerification | null` (C8).

**Interfaces** (`wispTrust.ts`): C10.

- [ ] **Step 1: Failing tests.** `not_run` derivation; verdict wins over watch state; `checking` for `pending`/`watching` with no verdict; `not_checked` for a done non-watchable proposal; `null` unless `done`.
- [ ] **Step 2:** `cd packages/shared && npx vitest run src/types/wispAutonomy.test.ts src/types/wispTrust.test.ts` → FAIL.
- [ ] **Step 3–4:** implement → PASS.
- [ ] **Step 5:** commit (group A): `feat(shared): dispositions, verdicts, the not_run card state and the Wisp trust report types (#12956)`.

---

### Task 2: Migration — the Wisp lifecycle on `action_intents`

**Files:** the three migration files; `apps/api/src/db/schema/actionIntents.ts` (eight columns after `:244-245`); `tenantExportPolicyRegistry.ts` (eight `included`); tests `migration-action-intents.test.ts`, new `apps/api/src/__tests__/integration/wispLifecycleColumns.integration.test.ts`, `actionIntentsImmutabilityTrigger.integration.test.ts`.

**CHECKs** (all `NOT VALID`, then validated):
- `action_intents_wisp_columns_origin_chk`: all eight NULL, or `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'`;
- `action_intents_wisp_op_key_chk`: 1..200;
- `action_intents_wisp_effect_key_chk`: `^sha256:[0-9a-f]{64}$`, and only with an op key;
- `action_intents_wisp_dispatch_chk`: in the three values;
- `action_intents_wisp_verification_chk`: in the three verdicts, and `(wisp_verification IS NULL) = (wisp_verified_at IS NULL)`;
- `action_intents_wisp_ack_shape_chk`: `(wisp_ack_at IS NULL) = (wisp_ack_by_user_id IS NULL) AND (wisp_ack_at IS NULL) = (wisp_ack_reason IS NULL)`, reason 3..1000;
- `action_intents_wisp_ack_adverse_chk`: `wisp_ack_at IS NULL OR status = 'failed' OR wisp_verification = 'did_not_hold'`.

**Deny-list:** `wisp_op_key`, `wisp_effect_key` (copied function, `RAISE` text byte-identical).

**`action_intents_wisp_lifecycle_guard()`** BEFORE UPDATE, Wisp rows only:
- `wisp_dispatch`: NULL → value only when `OLD.status = 'executing'` and `NEW.status IN ('completed','failed')` in the same statement; never changes after.
- `wisp_verification`: NULL → value only when `NEW.status = 'completed'`; the trigger sets `NEW.wisp_verified_at := clock_timestamp()`; never changes after.
- Acknowledgement: NULL → value only on an adverse row, outside system scope, with `NEW.wisp_ack_by_user_id = public.breeze_current_user_id()` (non-null); the trigger sets `NEW.wisp_ack_at := clock_timestamp()`; never changes after.
- Anything else on these six columns raises `action_intents: wisp lifecycle is write-once`.
- Departure from "allows nothing else new on a terminal row": the trigger governs the eight W02 columns. The rest of a terminal row is already frozen by W01 (status and error code) and the content deny-list; a blanket whitelist would also block result retention, secret sealing and FK nulling, which legitimately touch terminal rows.

**`action_intents_wisp_adverse_no_delete()`** BEFORE DELETE: refuses an unacknowledged adverse Wisp row unless `public.breeze_current_scope() = 'system'`.

**Indexes** (`130200`): `action_intents_wisp_effect_idx (org_id, scope_device_id, wisp_effect_key) WHERE wisp_effect_key IS NOT NULL`; `action_intents_wisp_adverse_idx (org_id, wisp_op_key) WHERE trigger_kind = 'wisp_assessment' AND wisp_ack_at IS NULL AND (status = 'failed' OR wisp_verification = 'did_not_hold')`.

Lock: each `ALTER` and trigger creation is catalog-only or `SHARE ROW EXCLUSIVE`, bounded by `lock_timeout`; the index builds do not block writes.

- [ ] **Step 1: Failing tests** (`wispLifecycleColumns.integration.test.ts`, as `breeze_app`):
  - Wisp columns on a NULL or other `trigger_kind` row → `action_intents_wisp_columns_origin_chk`;
  - an unbounded effect key → `…effect_key_chk`;
  - disposition written on a row already `failed` (separate statement) → refused; written with `executing → failed` → accepted; rewritten → refused;
  - verdict on a `failed` row → refused; on `completed` → accepted with `wisp_verified_at` set by the database even when the app passes another time; rewritten → refused;
  - acknowledgement on a non-adverse row → refused; in system scope → refused; with another user's id → refused; by the session user → accepted, `wisp_ack_at` database time; rewritten → refused;
  - deleting an unacknowledged adverse row as an org user → refused; after acknowledgement → allowed by policy; in system scope (erasure) → allowed;
  - all seven CHECKs validated, both indexes valid; re-running each file is a no-op;
  - a device can still be deleted under a Wisp row (`scope_device_id` nulls).
- [ ] **Step 2:** `cd apps/api && npx vitest run src/db/migration-action-intents.test.ts` and the integration file → FAIL.
- [ ] **Step 3–4:** implement; PASS with `actionIntentsImmutabilityTrigger`, `actionIntentsTerminalStatusFinal`, `tenant-export-policy`, `tenantExportErasureRoundtrip`, `tenantCascadeExecution`, `migrationRlsScope.test.ts`, `autoMigrate.test.ts`, `pnpm db:check-drift`.

**Mutation controls.** Origin CHECK with `=`: the NULL case goes red. Drop the `OLD.status = 'executing'` condition: the late-disposition case goes red. Drop the user-id equality: the other-user case goes red. Drop the delete trigger: the delete case goes red.

- [ ] **Step 5:** commit (group B): `feat(api): the Wisp lifecycle on action intents — keys, disposition, verdict, acknowledgement (#12956)`.

---

### Task 3: The effect identity and the lock keys

**Files:** new `apps/api/src/services/wisp/effectIdentity.ts` and test.

```ts
export function wispEffectIdentity(toolName: string, fullArgs: Record<string, unknown>):
  | { ok: true; opKey: string; effectKey: string }
  | { ok: false; reason: 'op_key_too_long' };
export function wispEffectLockKey(orgId: string, deviceId: string, effectKey: string): string;  // 'wisp-effect:…'
export function wispOperationLockKey(orgId: string, opKey: string): string;                    // 'wisp-operation:…'
```

The only key function: both writers, the legacy path, the trust report and suspension use it, always over full arguments.

- [ ] **Step 1: Failing tests:** `execute_command` with two `commandType`s → two op keys and two effect keys; `Spooler` and `spooler` → one effect key; a 255-character service name → a 71-character key; an op key over 200 → `{ ok: false }`; a `manage_services` call and its redacted form (`{ action }`) give different keys (so no caller may pass redacted arguments).
- [ ] **Step 2–4:** `cd apps/api && npx vitest run src/services/wisp/effectIdentity.test.ts` FAIL → implement → PASS.

**Mutation control.** Use `action_name` as the op key: the `execute_command` case goes red.

- [ ] **Step 5:** commit (group A): `feat(api): one Wisp effect identity over the full arguments (#12956)`.

---

### Task 4: The guard in both Wisp writers

**Files:** new `apps/api/src/services/actionIntents/wispEffectGuard.ts` and test; `intentService.ts` (Wisp branch before the insert, `ActionIntentSnapshot` `:486`, W01's `classifyCreateError` for `wisp_effect_unkeyable`); `closedProposal.ts`; new `apps/api/src/__tests__/integration/wispEffectGuard.integration.test.ts`; `actionIntentStatusWriters.contract.test.ts` if it flags the new reads.

**Interfaces:** `resolveWispEffect(check, db): Promise<{ kind: 'own' | 'held' | 'free'; intentId?: string; why?: 'live' | 'unverified' | 'recorded' }>`; `ActionIntentSnapshot.effectGuardedBy?: string`. The order and rules are D5.

- [ ] **Step 1: Failing tests** (integration, real `createActionIntent`, the `wispAssessmentProposal` fixture; each names its sequence):
  - another grant's run proposes a live effect → no row, `effectGuardedBy` = the card;
  - reject A, card B, replay A → returns A;
  - `it.each` rejected, expired, cancelled, `not_dispatched` (`failed`), refused → does not hold;
  - completed with a `pending` watch → holds; the same after its verdict `held` is stamped → a new card is allowed (default 1);
  - completed with no watch (non-pilot) → holds until `status_changed_at + 24h` (moved by a test-only update with triggers disabled), then not;
  - `execution_lost` (`indeterminate`) → holds for 24 hours, then not;
  - a NULL-disposition terminal row with `execution_started_at` (old instance) → holds as `indeterminate`;
  - Record only after Record only within 24 hours → no row; a card after a Record-only row → a card (default 2);
  - a legacy row (no keys) with full arguments on the same device and canonical op → holds; a legacy refused row → does not;
  - a create-time refusal with a resolved target is guarded; an early refusal is not; an op key over 200 → `wisp_refused:create_refused`;
  - the inserted row carries both keys.
- [ ] **Step 2:** `…integration… wispEffectGuard` → FAIL (a second row).
- [ ] **Step 3–4:** implement; PASS with `intentService.test.ts`, `closedProposal.test.ts`, `actionIntentStatusWriters.contract.test.ts`, `…integration… wispAssessmentProposal closedProposalInert agentIntentLifecycle`. A W01 case that proposes one effect twice on one device gets a different service name; the guard is never weakened.

**Mutation controls.** Always `free` → the live case goes red. Skip the own read → the replay case goes red. Treat `indeterminate` as ended → the `execution_lost` case goes red. Let a Record-only row hold against a card → that case goes red. Ignore the verdict → the "new card after held" case goes red.

- [ ] **Step 5:** commit (group C): `feat(api): one live Wisp proposal per effect, across runs and grants (#12956)`.

---

### Task 5: The finalizer links a guarded proposal to its holder

**Files:** `assessmentFinalizer.ts` (`:327-475`), `runFinalizers.assessment.test.ts`, `wispAssessmentProposal.integration.test.ts`.

On `effectGuardedBy`: `effect_guarded` in `outcome.assessmentSkipped`, the concern linked to the holder, the holder not pushed to `intentIds`. **Open ruling 2 (A today):** the hit replaces the link; the test named for the ruling is the one to change under B.

- [ ] Tests (guarded → skipped and linked, not counted; ruling-2 case; a guarded refusal is not stored; two grants' runs → both concerns linked to one card) → FAIL → implement → PASS. **Mutation control:** count the holder in `intentIds` → red. Commit (group D): `feat(ai): a guarded Wisp proposal links its concern to the fix already in flight (#12956)`.

---

### Task 6: The command disposition on every terminal write

**Files:** new `apps/api/src/services/actionIntents/wispDisposition.ts` and test; `intentReleaseWorker.ts` (`TerminalPatch` `:394`, `terminalizeIntent` `:754-815`, `failIntent` `:987`, every terminal call site); `intentExpiryReaper.ts` (`:221-241`); new `apps/api/src/jobs/intentReleaseWorker.dispositionInventory.test.ts` (static, file-reading → `unit-always-tests.txt`); new `apps/api/src/__tests__/integration/wispDisposition.integration.test.ts`.

**Interfaces:**
- `classifyWispDisposition(input: { toolName; terminal: 'completed' | 'failed'; executed: boolean; errorCode: string | null; toolResult: unknown }, db): Promise<WispDispatchDisposition>` — the D4 table. For `manage_services` it parses the stored `CommandResult`, and when `commandId` is present reads that `device_commands` row by id and `device_id = scope_device_id` under system scope.
- **First step of the task: verify the inferred claim** that `device_commands.executed_at` is set when the agent claims delivery. If it is not, classify every `manage_services` row that has a `commandId` as `dispatched` when the result status is `failed` and `indeterminate` otherwise (still fail-closed), and record which rule was built.
- `terminalizeIntent` for a Wisp intent: takes the per-`(org, op)` lock (`wispOperationLockKey`) **before** the CAS, then writes `wisp_dispatch` in the CAS `UPDATE`. Non-Wisp intents are unchanged.
- The reaper's `UPDATE` sets `wisp_dispatch = CASE WHEN a.trigger_kind = 'wisp_assessment' THEN 'indeterminate' END`.
- The static inventory lists every `terminalizeIntent(`/`failIntent(` call in `intentReleaseWorker.ts`, and the inline chat path in `aiAgentSdk.ts`, each with its disposition or "never a Wisp intent", and fails on an unlisted call.

- [ ] **Step 1: Failing tests** (integration through `releaseApprovedIntent`, `executeTool` stubbed with `vi.mock` of `services/aiTools` to return each shape; inferred that nothing else needs stubbing for a `manage_services` call — check while writing):
  - device access refused (no `commandId`) → `failed`, `not_dispatched`, not adverse;
  - a claimed command reporting failure → `dispatched`, adverse;
  - a command still pending at timeout → `indeterminate`;
  - success → `completed`, `dispatched`;
  - a revalidation stop → `not_dispatched`;
  - the reaper on a stuck Wisp row → `indeterminate`; on a non-Wisp row → NULL.
- [ ] **Step 2:** → FAIL (disposition NULL).
- [ ] **Step 3–4:** implement; PASS with `intentReleaseWorker.test.ts`, `intentExpiryReaper` tests, `…integration… wispIntentRelease aiAgentOpEvidence`.

**Mutation controls.** Classify `tool_returned_error` as `dispatched` regardless → the access-refused case goes red. Add an unlisted `failIntent(` call → the inventory goes red. Drop the reaper `CASE` → the reaper case goes red.

- [ ] **Step 5:** commit (group D): `feat(ai): every Wisp attempt records whether its command was sent (#12956)`.

---

### Task 7: Release — "down now" in the claim transaction; the watch from the claimed row

**Files:** `intentReleaseWorker.ts` (the non-task claim `:1279-1285`; the Wisp arm `:682-693`); new `apps/api/src/services/wisp/serviceChecks.ts` (shared with Task 8; Task 7 creates `readNewestServiceSample`); `intentReleaseWorker.test.ts`; new `apps/api/src/__tests__/integration/wispRelease.integration.test.ts`.

**Interfaces:**
- For `manage_services:restart` Wisp intents, the claim becomes one `withSystemDbAccessContext` transaction: `transitionIntent(approved → executing)`; `readNewestServiceSample({ orgId, deviceId, serviceName })` (`watch_type = 'service'`, exact name, org pinned on both sides of the `devices` join, non-ephemeral); if it is not down or is older than `SWEEP_PROBE_FRESHNESS_MS` by database `now()`, `terminalizeIntent(…, 'failed', { errorCode: 'wisp_not_observed_down' })` with `wisp_dispatch = 'not_dispatched'` in the same transaction, then return. Other intents claim as today.
- Watch arm: inside the terminal transaction, read `execution_started_at` and `wisp_dispatch` from the row (`id`, `org_id`); open `createSweepFixWatchRow` only for `completed`, `dispatched`, watchable op, scope device and a string `serviceName`. Otherwise return `null` with no evidence; never fall through to the unconditional credit.

- [ ] **Step 1: Failing tests** (`wispRelease.integration.test.ts`, real pipeline: `createActionIntent` → approve route → `releaseApprovedIntent`):
  - service fresh-down at release → dispatched, a `pending` watch exists (reads the claimed row; the stale object would have a null start);
  - service running at release → `failed`/`wisp_not_observed_down`, `not_dispatched`, the tool never called, the card state `not_run`, the next proposal for the effect is a card;
  - no sample in 30 minutes → refused the same way;
  - **crash between claim and refusal:** a fault injected after the refusal's `transitionIntent` and before commit (`caughtQueryFaults.ts`) → the row is still `approved`, nothing half-written; the next delivery refuses it;
  - **crash after a passing check:** the worker stops after the transaction commits → the reaper later sets `indeterminate`, which holds.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3–4:** implement; PASS with `intentReleaseWorker.test.ts`, `…integration… wispIntentRelease aiAgentOpEvidence sweepIntentVerification`.

**Mutation controls.** Run the check in a second transaction after the claim → the claim-crash case goes red (an `executing` row left). Read `intent.executionStartedAt` from the stale object → the first case goes red. Remove the check → the running-service case goes red.

- [ ] **Step 5:** commit (group E): `feat(ai): a Wisp restart runs only if monitoring shows the service down at release (#12956)`.

---

### Task 8: Pilot verification and the verdict on the intent

**Files:** `fixWatch.ts` (subject branches `:554-628`, `:988-1023`); `fixWatchWorker.ts` (`recover`, `:286-300`); `wisp/serviceChecks.ts` (Task 8 adds `firstRecoveryAfter`, `downSamplesIn`, `newestAtOrBefore`); tests; new `apps/api/src/__tests__/integration/wispFixWatch.integration.test.ts`.

**Interfaces:** D7. For a subject watch whose intent is `wisp_assessment` (read with `org_id` in the phase's own system context), phases use the Wisp rules; sweep watches are unchanged. Each Wisp verdict transaction: lock `(org, op)`; CAS the watch; stamp `wisp_verification`; write evidence (`held` → `verified`, `did_not_hold` → `recurred`, `unknown` → none); demote as today on `did_not_hold`. The `recover` phase adds a page of overdue `watching` watches (`ai_agent_fix_watches_state_due_idx`), evaluated under explicit system scope, one watch per transaction, budgeted per tick.

- [ ] **Step 1: Failing tests** (seeded service rows, phases called directly, database time):
  - a **process** watch named `Spooler` running while the service stays stopped → no recovery; `unknown` at the deadline; no evidence;
  - a running sample **older than dispatch** → not recovery;
  - recovery, a down sample inside `(recovery, due_at]`, running at `due_at` → `did_not_hold`, a `recurred` row;
  - a down sample **after** `due_at` only → `held` (bounded window);
  - no sample within freshness of `due_at` → `unknown`;
  - a phase-2 job run three hours late → the same verdict as on time; run eight days late → `unknown`;
  - a `watching` watch whose job was lost → evaluated by the `recover` phase;
  - two samples in the same millisecond of a database second (running `.123100`, stopped `.123900`) → ordered correctly;
  - each verdict stamped on the intent in the same transaction (a forced failure on the stamp rolls back the watch CAS);
  - a sweep watch over the same rows behaves as today (control).
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3–4:** implement; PASS with `fixWatch.test.ts`, `fixWatchWorker.test.ts`, `sweepSubjectProbe.test.ts`, `…integration… sweepIntentVerification`.

**Mutation controls.** Drop `watch_type = 'service'` → the process case goes red. Read only the newest sample → the in-window case goes red. Use worker time for `recovery_observed_at` → the same-millisecond case goes red. Remove the overdue page → the lost-job case goes red.

- [ ] **Step 5:** commit (group E): `feat(ai): Wisp restarts are verified from service checks and the verdict is recorded on the attempt (#12956)`.

---

### Task 9: Suspension, derived; acknowledgement

**Files:** new `apps/api/src/services/wisp/operationSuspension.ts` and test; new `apps/api/src/services/wisp/wispAckWriters.contract.test.ts` (static scan → `unit-always-tests.txt`); new `apps/api/src/__tests__/integration/wispSuspension.integration.test.ts`.

```ts
export interface AdverseAttempt { intentId: string; kind: 'failed' | 'did_not_hold'; at: string; deviceId: string | null }
/** The unacknowledged adverse attempts of (org, op), keyed and legacy (D8). Non-empty = suspended. */
export async function readWispOperationSuspension(orgId: string, opKey: string, db?): Promise<AdverseAttempt[]>;
export async function listWispSuspensions(orgId: string, db?): Promise<Array<{ opKey: string; attempts: AdverseAttempt[] }>>;
/** Request context. Lock, re-read, all-or-nothing stamp of exactly the named ids. Caller writes the audit row in the same transaction. */
export async function acknowledgeWispAttempts(input: { orgId: string; opKey: string; intentIds: string[]; userId: string; reason: string }, db):
  Promise<{ acknowledged: number; stillSuspended: boolean } | { refused: 'not_adverse' | 'already_acknowledged' | 'wrong_operation' }>;
```

The static scan fails on any write of `wisp_ack_*` outside `operationSuspension.ts`.

- [ ] **Step 1: Failing tests:**
  - a dispatched failure suspends the op for every grant of the org, and not another org;
  - `did_not_hold` suspends; `unknown`, `indeterminate` and `not_dispatched` do not;
  - acknowledging the shown ids clears it; a later adverse attempt suspends again;
  - acknowledging an id that is not adverse, already acknowledged, or of another op → nothing written;
  - a legacy failed row with `executed_at` and no disposition suspends (fail-closed);
  - a direct SQL acknowledgement by an org user with another user's id → refused at commit (asserted outside the transaction helper).
- [ ] **Step 2–4:** FAIL → implement → PASS.

**Mutation control.** Acknowledge every adverse attempt of the op instead of the named ids → the "later adverse attempt" case goes red.

- [ ] **Step 5:** commit (group D): `feat(ai): a Wisp operation is suspended while a failed attempt is unacknowledged (#12956)`.

---

### Task 10: Graduation — positive provenance per lane

**Files:** `graduationService.ts` (`:220-253`, `:340-367`, new exports), `graduationService.test.ts`, `aiAgentOpEvidence.integration.test.ts`.

D9. Exports `assessmentPromoteBar`, `evaluateAssessmentEligibility`, `loadAssessmentGraduation` (as before, over Wisp-positive counts).

- [ ] **Step 1: Failing tests:** 25 Wisp `verified` rows → triage not eligible, ordinary `verified = 0` and `firstVerifiedAt` null; 25 alert-lane rows → Wisp bar unmet; delete the Wisp watches' device (watches deleted, evidence kept) → ordinary `verified = 0`, Wisp `verified = 0`; one failure in either lane blocks both; Wisp watch rows are not sweep rows.
- [ ] **Step 2–4:** FAIL → implement → PASS with `…integration… sweepIntentVerification`.

**Mutation control.** Replace positive non-Wisp provenance with `NOT wispProvenance` → the device-deletion case goes red.

- [ ] **Step 5:** commit (group C): `fix(ai): evidence counts only toward the lane it provably came from; failures block every lane (#12956)`.

---

### Task 11: Concern cards carry verification (C8)

**Files:** shared `wispAutonomy.ts` (`ConcernProposal.verification`), `apps/api/src/services/wisp/concerns.ts` (the read beside `actionLabel`), `apps/web/src/lib/wispConcernProposal.ts`, tests, `wispConcerns.integration.test.ts`.

`ConcernProposal.verification: ProposalVerification | null`, from `deriveProposalVerification` over `wisp_verification`, the watch state (left join on `intent_id`, `org_id`) and `isWispWatchableOpKey(wisp_op_key ?? computed)`. The parser keeps a known value on a `done` proposal only. `not_run` reaches the wire through `state`.

- [ ] Tests (each verdict and watch state; `null` unless `done`; `not_run`; parser cases) → FAIL → implement → PASS with `WispConcernsPanel.test.tsx`, `wispConcernsApi.test.ts`, web typecheck. **Mutation control:** keep `verification` on any state in the parser → red. Commit (group C, **push after**): `feat(wisp): a concern's proposal says whether the fix held (#12956)`.

---

### Task 12: The trust report and the acknowledgement route

**Files:** new `apps/api/src/services/wisp/trustReport.ts`, `apps/api/src/routes/aiAgentWispTrust.ts`, tests, `apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts`; `apps/api/src/index.ts` (mount before `:1163`).

- `buildWispTrustReport(orgId, windowDays)` in the request context: keyed rows grouped by `wisp_op_key` in SQL (`action_intents_org_created_idx`); legacy rows keyed in the service (≤ 10,000; `legacyRowsOmitted`), legacy refused rows of a non-`action` multiplexer → `unclassified`; verdicts, dispositions and `not_run` counted; `listWispSuspensions`; `loadAssessmentGraduation` for the org's effective triage agent. **Open ruling 1:** `standing_instruction_unverified` counts in `notSent` today.
- Router with `authMiddleware`, mounted `api.route('/ai/agents/wisp-trust', …)` before `/ai/agents`.
  - `GET /` — `requireAiRead`, `{ orgId, window: 7|30|90 }`, org access.
  - `POST /acknowledge` — `requireAiWrite`, `requireMfa()`; 403 unless `isInteractiveUserSession(auth)`, org access and `assertAgentWriteAllowed`; body `{ orgId, opKey (1..200), intentIds (1..50 uuids), reason (3..1000 trimmed) }`; one transaction: `acknowledgeWispAttempts({ userId: auth.user.id, … })` and the audit row `wisp.operation.failures_acknowledged` (`buildAuditLogParams` + `markRequestAuditWritten`). 200 `{ acknowledged, stillSuspended }`; 409 with the refusal.
- [ ] **Step 1: Failing tests:** no MFA → 403; a personal API key → 403; another org → 403; blank reason → 400; `GET` reaches the handler (not the `/:id` route); two `execute_command` sub-operations → two rows; two legacy redacted `execute_command` refusals → `unclassified: 2`; acknowledgement writes the columns and one audit row; a forced audit failure leaves the attempts unacknowledged.
- [ ] **Step 2–4:** FAIL → implement → PASS with `parkedFanout.contract.test.ts`, `src/routes/aiAgents.test.ts`.

**Mutation controls.** Remove `authMiddleware` → the reach-the-handler case red. Drop the interactive check → the API-key case red. Group by `arguments->>'action'` → the `execute_command` case red.

- [ ] **Step 5:** commit (group F): `feat(ai): the Wisp trust report, and acknowledging failures as the signed-in person (#12956)`.

---

### Task 13: The races on real Postgres

**Files:** new `apps/api/src/__tests__/integration/wispRaces.integration.test.ts`. Two real connections per case, with a barrier.

- [ ] **Step 1: Tests:**
  1. two grants racing one effect, 20 rounds → one row each round;
  2. **a failure committing during an acknowledgement:** A holds the acknowledgement transaction (lock taken, ids stamped, not committed); B terminalizes a dispatched failure of the same op and waits on the lock; A commits; B commits → the op is still suspended by B;
  3. **a verdict racing a new proposal:** A holds the verdict transaction open after stamping; B proposes the effect → guarded (sees no verdict); A commits; C proposes → a card;
  4. **a crash between claim and refusal:** the claim-and-refuse transaction fails before commit → `approved`; a retry refuses and commits once;
  5. a replay of A racing a new proposal B → A gets its own row.
- [ ] **Step 2:** PASS. **Mutation controls** (record each red in the PR): drop the effect lock (1); drop the operation lock in `terminalizeIntent` and have the acknowledgement stamp all adverse attempts (2); read the verdict outside the holder query's snapshot (3); split the claim and the refusal (4); skip the own read (5).
- [ ] **Step 3:** commit (group F): `test(ai): the guard, verdict, acknowledgement and claim races on real Postgres (#12956)`.

---

### Task 14: W02a verification and PR text

- [ ] **Step 1:** migration order against the base (wave 1's Task 19 Step 1 script).
- [ ] **Step 2:** API and web typechecks; `pnpm lint`.
- [ ] **Step 3:** full unit suites for api, web, shared.
- [ ] **Step 4:** the three `node --test` CI scripts.
- [ ] **Step 5:** with `pnpm test-stack up`: `tenant-export-policy`, `tenantExportErasureRoundtrip`, `tenantCascade`, `tenantCascadeExecution`, `orgMergeRegistry`, `rls-coverage`, `remediationTriggerCheck`, `actionIntentsImmutabilityTrigger`, `actionIntentsTerminalStatusFinal`, `aiAgentOpEvidence`, `sweepIntentVerification`, `wispAssessmentProposal`, `closedProposalInert`, `wispConcerns`, `wispIntentRelease`, `agentIntentLifecycle`, and the new `wispLifecycleColumns`, `wispEffectGuard`, `wispDisposition`, `wispRelease`, `wispFixWatch`, `wispSuspension`, `wispTrustReport`, `wispRaces`; `moveOrg.coverage.test.ts`, `cascadeDelete.test.ts`, `migrationRlsScope.test.ts`; `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; `pnpm db:check-drift`. Then `pnpm test-stack down`.
- [ ] **Step 6:** D13 queries in the PR body (read-only, run by the orchestrator per region after the first release carrying W01):

```sql
SELECT scope_device_id, count(*) FROM action_intents WHERE trigger_kind = 'wisp_assessment' GROUP BY 1 ORDER BY 2 DESC LIMIT 10;
SELECT count(*) FROM action_intents WHERE trigger_kind = 'wisp_assessment' AND wisp_op_key IS NULL;
SELECT error_code, wisp_verification, count(*) FROM action_intents
 WHERE trigger_kind = 'wisp_assessment' AND wisp_op_key = 'manage_services:restart' AND status IN ('completed','failed') GROUP BY 1, 2;
SELECT org_id, scope_device_id, wisp_effect_key, count(*) FROM action_intents
 WHERE trigger_kind = 'wisp_assessment' AND status IN ('pending_approval','approved','executing') AND wisp_effect_key IS NOT NULL
 GROUP BY 1, 2, 3 HAVING count(*) > 1;
```

- [ ] **Step 7: Merge Danger text** (W02a PR body):
  - **Rolling deploy (D11).** Replace every worker first, then every API instance, within 60 minutes. Until then an old instance can create a second card for an effect (both go to a person), terminalize a Wisp attempt without a disposition (read fail-closed), or grade a Wisp watch with the old probe without recording a verdict (needs a phase-2 job 60 minutes after a recovery). Run the duplicate-pair query after the roll.
  - Two concurrent index builds on `action_intents`; neither blocks writes. An interrupted build fails the next deploy; recover with `DROP INDEX CONCURRENTLY` and re-run.
  - Two new triggers on `action_intents`; their creation takes a brief `SHARE ROW EXCLUSIVE` lock under `lock_timeout = '5s'`.
  - The integration job, not the unit job, runs the lifecycle, guard, disposition, verification, suspension and race suites.

---

### Task 15: The card says whether the fix held (web)

**Files:** `WispConcernsPanel.tsx`, `en/ai.json`, panel test.

`data-testid="wisp-concern-verification-<concernId>"` with `data-verification`. Keys, with `{{target}}` = `proposal.actionLabel ?? proposal.targetSummary` (the #12978 rule):
- `wispConcerns.proposal.verification.checking`: "Wisp did this: {{target}}. Checking whether it held."
- `…held`: "Wisp did this: {{target}}. It held."
- `…did_not_hold`: "Wisp did this: {{target}}. It did not hold: the problem came back."
- `…unknown`: "Wisp did this: {{target}}. Breeze could not tell whether it held."
- `…not_checked`: "Wisp did this: {{target}}. Breeze cannot check this kind of fix."
- `wispConcerns.proposal.not_run`: "Not run: {{target}}. The service was not down when it was approved."

- [ ] Tests (each state; `not_run`; no op key, uuid or `_` code in the text; no verification line before the fix ran) → FAIL → implement → PASS. **Mutation control:** render the raw value → red. Commit (group W-B): `feat(web): concern cards say whether Wisp's fix held (#12956)`.

---

### Task 16: The trust report section (web)

**16a (Sonnet, Opus review):** `apps/web/src/lib/wispTrustReport.ts` + test. `parseWispTrustReport(raw)`: non-negative integer counts (else the row is dropped), `opKey` ≤ 200, `blockedReason` in the list or null, each adverse attempt with a canonical uuid, kind and ISO time, `legacyRowsOmitted` and `unclassified` non-negative integers, at most 50 rows, unknown fields dropped. Commit (group W-A): `feat(web): parse the Wisp trust report (#12956)`.

**16b (Opus):** `WispTrustSection.tsx` + test; mount in `ImpactPage.tsx` under `:672` + test; `en/settings.json`.
- Fetch for `useOrgStore`'s org and the page window; no org → "Choose an organization to see what Wisp proposed there."
- Test ids `wisp-trust-section`, `wisp-trust-row-<index>`, `wisp-trust-suspended-<index>`, `wisp-trust-ack-<index>`, `wisp-trust-ack-reason`, `wisp-trust-ack-confirm`.
- Operation names are human labels (a local label for the pilot, else "Other fix"); never the key.
- Acknowledge: lists the failed attempts (device and time, in words), asks for a reason, `runAction` with an inline `fetchWithAuth` POST of exactly the listed ids, `friendly` maps `MFA_REQUIRED` and the 409 refusals to sentences (precedent `AgentCircuitNotice.tsx:90-110`), refetches. When `stillSuspended`, says another failure arrived and shows it.
- Keys `aiAgentsPage.wispTrust.*`: `title`, `intro`, `noOrg`, `empty`, `error`, `legacyOmitted`, `unclassified`, `columns.{operation,proposed,notSent,notRun,acceptedByPerson,acceptedByPolicy,declined,expiredOrWithdrawn,indeterminate,held,didNotHold,unknown,checking,notChecked,bar}`, `bar.{progress,blocked.<reason>}`, `suspended.{label,failed,didNotHold}`, `ack.{button,title,body,reasonLabel,confirm,cancel,success,failed,mfaRequired,refused,anotherFailure}`, `operation.{restartService,other}`.
- English: `intro` "What Wisp proposed in this organization, who accepted it, and whether the fixes held. Read this before letting Wisp do more on its own."; `suspended.label` "Paused: a fix Wisp ran here failed or did not hold. Wisp will not apply it on its own until someone reviews the failures."; `ack.body` "Acknowledging these failures lets Wisp's policy consider this fix again. It does not apply anything now. Say what you checked."
- Tests: org and window in the URL; no op key, id or code in visible text; acknowledge posts exactly the listed ids and needs a reason; `MFA_REQUIRED` sentence; `stillSuspended` message; no-org prompt. **Mutation control:** `fetchWithAuth` outside `runAction` → `no-silent-mutations` red. Commit (group W-B): `feat(web): the Wisp trust report on the AI agents impact page (#12956)`.

---

### Task 17: Locale fan-out (Sonnet, Opus review)

The 7 non-`en` `ai.json` and `settings.json` files get every key of Tasks 15 and 16b; "Wisp" untranslated; each locale's existing words for concern, organization and policy. `cd apps/web && npx vitest run src/locales` → PASS. **Mutation control:** delete one `de-DE` key → `localeParity` red. Commit (group W-B): `feat(web): translate the Wisp verification and trust report text (#12956)`.

---

### Task 18: Whole-wave verification and the browser pass (W02b)

- [ ] **Step 1:** rebased on `main` with PR #12983 and W02a merged; `git diff origin/main --` over the five copied paths is empty.
- [ ] **Step 2:** web typecheck, `pnpm lint`, web and shared suites, the three `node --test` scripts; W02a's Task 14 Step 5 only if the rebase touched `apps/api` or `packages/shared`; CI green on the head, integration included.
- [ ] **Step 3: Browser pass** on a per-worktree stack (`pnpm wt-stack up`). Seed through product functions: the real finalizer (only `ai_agent_runs` inserted directly, as wave 1 did); the real approval routes; `releaseApprovedIntent` with the stack's own tool execution (it refuses or fails as the stack allows; say which in the PR) or `terminalizeIntent` for a completed restart; `checkFixWatchPhase1/2` and the `recover` phase over seeded `service_process_check_results` rows (the one table seeded by SQL; say so); the real acknowledgement route with a TOTP-enrolled user. At 1440 px and 820 px:
  1. one card per verification state and `not_run`, readable, no op key, id or code;
  2. two grants proposing one restart → one card, both concerns linked;
  3. a card approved while the service runs → "Not run", and the next assessment's card appears;
  4. the trust section matches the seeded rows for 7, 30 and 90 days;
  5. a failed restart suspends; acknowledging without MFA shows the MFA sentence; with MFA and a reason it clears; the audit log names the person;
  6. no console errors.
  Tear down (`pnpm wt-stack down`) and state what was left running.
- [ ] **Step 4:** map each Acceptance item to its merged test in the PR.

---

## Acceptance (wave map W02) → the task that proves it

| Acceptance item | Proved by |
|---|---|
| A Wisp-origin release with a watch is credited only by the watch's verdict | Task 7 (watch from the claimed row), Task 8 (rules, stamp), mutation controls |
| An `unknown` verdict earns nothing; an unresolved attempt holds the guard until its deadline | Task 8; Task 4 |
| A dispatched failure or `did_not_hold` suspends `(org, op)` for every grant until a person acknowledges it | Tasks 6, 8, 9; Task 13 case 2 |
| One live proposal per effect | Task 4; Task 5; Task 13 cases 1, 3, 5 |
| An intent known to have ended without dispatch does not block a new proposal | Task 4 `it.each`; Task 6; Task 7 (`not_run`) |
| Triage evidence and Wisp evidence each count only toward their own bar | Task 10 |
| Did / did not hold / unknown on the card | Tasks 11, 15; Task 18 check 1 |
| The trust report | Tasks 12, 16; Task 18 checks 4–5 |
| Only the signed-in person acknowledges, audited; an unacknowledged failure cannot be deleted outside erasure | Tasks 2, 9, 12 |

## Known limits

- The three costs of D3.
- Non-pilot operations are never verified (`not_checked`); their dispatched successes hold the guard for 24 hours.
- The sweep lane keeps its current probe.
- A `manage_services` command delivered after the tool timed out is `indeterminate`, never `dispatched`, even if it later succeeds.

## Document edits in this branch

- **Spec:** one dated line under the title; §4.5's suspension bullet; §4.6's "Duplicates" bullet. Nothing else.
- **Wave map:** C1 (own identity first, retained), C1b (`wisp_effect_unkeyable`, retained), C7 (rewritten), C8 (verification, `not_run`, `actionLabel`), C10 (rewritten), W02 (scope, migrations, registrations, suites, acceptance), W03 (four new requirements), Product defaults (three W02 defaults), Wave plans row.
