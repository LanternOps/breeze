---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12970
planned_against: fb0bdb268f9b07ec9a4f71e74db0490b699f8651
revised: 2026-12-01, after an independent review (13 findings, all confirmed; see "Review dispositions")
---

# Wisp Autonomy Ladder W02: Honest Verification, One Proposal per Effect, Suspension — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- A released Wisp restart earns evidence only from a fix-watch verdict, read from service checks only, over the whole hold window. Nothing is credited when no watch can be opened, and `unknown` earns nothing.
- A restart runs only against the outage it was proposed for. A card approved after that outage ended is refused before dispatch and can come back as a new card.
- One proposal per effect: a second assessment of the same effect, from any run or grant, creates no row while the first holds. A dispatch whose outcome is unknown keeps holding until its outage is seen to end.
- A failed or non-holding Wisp fix suspends that operation for the org, across every grant, until a person clears it. The suspension cannot be lost: it is an obligation written with the failure and settled until it holds.
- Concern cards say whether a fix held, did not hold, or could not be told. A trust report shows, per org, what Wisp proposed and what became of it.

**Architecture:**
- The effect guard is derived from `action_intents` (D1). Each Wisp row records, once, its canonical op key, a bounded effect key and the observed subject. Three write-once lifecycle columns on the same row record when its outage was seen to end and its suspension obligation. Whether a row holds is computed at check time. `createActionIntent` and `recordRefusedProposal` take a transaction advisory lock on `(org, device, effect key)`, read their own identity first, then look for a holder.
- Suspension is a new org-scoped table, `wisp_operation_suspensions`, one row per `(org_id, op_key)`, shaped like `ai_agent_circuit_state`. It is written by settling obligations, inline after commit and by a 2-minute sweep that also rebuilds any obligation an older writer missed. A clear newer than the failure wins.
- The release worker refuses a Wisp restart whose outage has ended, and opens a subject fix watch for the pilot from the row it re-reads after its own claim. Wisp watches read only `watch_type = 'service'` samples and fail on any down sample in the hold window.
- Graduation separates the lanes: Wisp successes count only toward Wisp's bar, ordinary successes only toward ordinary promotion, and every failure vetoes both.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands.

**Spec:** spec §3.6b, §3.6c, §4.5, §4.6 ("Duplicates"), §4.8, §5, §6 W2, §8 decisions 3, 6, 7, 12, §9. Wave map: Open rulings, Product defaults, Global constraints, C1 (with C1b, C1c), C2, C7, C8, C9, C10, and the W02 and W03 sections.

## Code facts this plan rests on

Read on `origin/main` at `fb0bdb268f`. **Verified** means read at the cited line. **Inferred** is labelled where it appears.

**Release and evidence**
- `watchReleasedIntent` (`apps/api/src/jobs/intentReleaseWorker.ts:625-723`) tries an alert watch (`:633-646`), then a sweep subject watch (`:657-680`), then returns `null` for `wisp_assessment` (`:691-693`), then credits `verified` unconditionally (`:695-712`). Verified.
- **The release worker's `intent` is stale after its claim.** It loads the row with `status = 'approved'` (`:1165-1170`), claims it with `transitionIntent(…, 'approved', 'executing', { executedAt: null, executionStartedAt: new Date() })` (`:1279-1285`), and passes the **original** object to `watchReleasedIntent` (`:1864-1868`). On that object `execution_started_at` and `executed_at` are null. Verified. Task 7 re-reads the row inside the terminal transaction.
- Attempted-ness is `patch.executedAt != null` (`:410-412`). `terminalizeIntent` writes terminal evidence only for an attempted terminal (`:780-782`), and `recordIntentTerminalEvidence` runs its writes in a savepoint whose failure is captured while the terminal state commits (`:509-591`). Verified. `TerminalPatch` is `Pick<ActionIntentTransitionPatch, 'executedAt' | 'errorCode' | 'result'>` (`:394`). Verified.
- **Indeterminate dispatch.** `reapStaleExecutingIntents` moves an `executing` row with `executed_at IS NULL` to `failed`/`execution_lost` without stamping `executed_at` (`apps/api/src/jobs/intentExpiryReaper.ts:221-241`), though the device may have acted. Verified.

**Fix watches and the probe**
- `createSweepFixWatchRow` (`apps/api/src/services/aiAgents/fixWatch.ts:401-446`) opens a `source_kind = 'intent'` subject watch. Phase 1 waits for `cleared` and gives up as `inconclusive` after `RECOVERY_TIMEOUT_HOURS` (`:554-560`, `:615-628`). Phase 2 probes once at `due_at` and maps `unknown` → `inconclusive`, `present` → `recurred` + evidence + demote, `cleared` → `held_qualified` + `verified` (`:988-1023`). Verified. **Phase 2 reads only the newest sample**, so a down sample inside the hold window followed by recovery reads `held_qualified`.
- `probeServiceDown` filters `service_process_check_results` by `org_id`, `device_id`, `name` and ephemerality, **not by `watch_type`** (`apps/api/src/services/aiAgents/sweepSubjectProbe.ts:113-137`). A running process watch with the same name as a stopped service reads `cleared`. Verified. `SWEEP_PROBE_FRESHNESS_MS` (`:71`) and `SERVICE_DOWN_STATUSES` (`:90`) are exported. Verified.
- The fix-watch worker runs a 2-minute repeatable `recover` phase (`apps/api/src/jobs/fixWatchWorker.ts:23`, `recoverStrandedFixWatches` `:286`, repeat `:409`). Verified. Tasks 8 and 9 add their sweeps to it.

**Service checks**
- One row per check tick in `service_process_check_results (org_id, device_id, watch_type, name, status, timestamp)` (`apps/api/migrations/0059-service-process-monitoring.sql:17-35`), indexed `(device_id, name, timestamp)` (`:35`). No table stores an episode. Rows are deleted after 14 days by default (`apps/api/src/jobs/serviceProcessCheckRetention.ts:64-67`, delete `:93-96`). Verified.
- `manage_services.serviceName` is up to 255 characters (`apps/api/src/services/aiToolSchemas.ts:1632-1636`); `action_intents.action_name` is up to 255 (`apps/api/src/services/actionIntents/closedProposal.ts:198`). Verified. So an op key or a name-based key can exceed 200 characters.
- `subjectMatchesArguments` requires `serviceName === subject.key` exactly (`apps/api/src/services/actionIntents/intentTargetScope.ts:279-289`). Verified.

**Keys and digests**
- `canonicalPolicyKey(actionName, args)` returns `tool:action`, where the action comes from `resolveActionForTool` (`apps/api/src/services/actionIntents/canonicalPolicyKey.ts`). `execute_command` discriminates on `commandType` and `launch_specialist` on `kind`, not `action` (`apps/api/src/services/aiToolActionKey.ts:17-21`). Verified. `action_name` alone is the bare tool.
- A card stores the full arguments (`intentService.ts:3330-3331`). A refused row stores and digests redacted arguments (`closedProposal.ts:247-248`). Verified. So no effect key may be computed from a stored digest.

**Creation**
- `createActionIntent` stamps `human_required` on every Wisp row (`intentService.ts:3125`). A per-origin advisory lock in the creation transaction is the lock-then-count precedent (`:3239-3260`). The Wisp insert uses `action_intents_wisp_proposal_uq` as arbiter (`:3419-3456`) and replays the existing row on conflict (`:3458-3497`). Verified.
- The finalizer resolves the device (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:427-434`), calls `createActionIntent` (`:437-453`), counts pending cards and links the concern (`:473-474`, `link` `:353-357`). Refusals before the target is resolved carry `target: null` (`:358-433`). Verified.

**Graduation**
- `WINDOW_SELECT` counts `executed`, `verified` and `firstVerifiedAt` over **every** evidence row of the key (`apps/api/src/services/aiAgents/graduationService.ts:245-253`), and the ladder promotes on `verified >= promoteThreshold` and `firstVerifiedAt` age (`:351`, `:363-365`). Sweep arm B counts any subject watch (`:227-232`). Verified. Defaults: `promoteThreshold` 20, `sweepPromoteThreshold` 10 (`packages/shared/src/types/aiAgents.ts:368`, `:405`). Evidence is pruned by `occurred_at` (`apps/api/src/jobs/aiAgentGraduationWorker.ts:72-79`). Verified.

**Tenancy and auth**
- `breeze_app` holds `SELECT, INSERT, UPDATE, DELETE` on every table (`apps/api/src/db/ensureAppRole.ts:87-92`). An RLS delete policy alone therefore lets a same-org caller delete a row. Verified.
- `isInteractiveUserSession(auth)` is `principal.kind === 'user_session'` (`apps/api/src/middleware/auth.ts:100-102`). The DB context's user id is null for automation and partner service principals (`:620-622`). `public.breeze_current_user_id()` exists (`apps/api/migrations/2026-04-11-a-rls-function-bootstrap.sql:15`). Verified.
- Org erasure runs under `withSystemDbAccessContext` (`apps/api/src/services/tenantCascade.ts:23`, `:99`). Verified.
- A router mounted on its own path installs `authMiddleware` itself (`apps/api/src/routes/aiAgentSchedules.ts:37-38`; `aiAgents.ts:117`). `/ai/agents/schedules` is mounted before `/ai/agents` (`apps/api/src/index.ts:1162-1163`). Verified.
- The brake precedent: `ai_agent_circuit_state` (`apps/api/src/db/schema/aiAgentCircuitState.ts:31-46`), `leave-for-erasure` (`orgMergeRegistry.ts:433`), export `included` (`tenantExportPolicyRegistry.ts:84`), cleared by `POST /ai/agents/:id/circuit/reset` with `requireAiWrite`, `requireMfa()`, `assertAgentWriteAllowed`, a reason (`apps/api/src/routes/aiAgents.ts:2492-2540`). `assertAgentWriteAllowed` refuses automation principals (`apps/api/src/services/aiAgents/access.ts:31-41`). `action_intents` is `leave-for-erasure` (`orgMergeRegistry.ts:283`). Verified.

**Report surface**
- `ImpactPage` reads the selected org from `useOrgStore` and the window from the hash (`apps/web/src/components/aiAgents/ImpactPage.tsx:262-263`), uses the `settings` namespace (`:257`) and mounts `ImpactMeasuredBand` as a self-fetching section (`:672`). `GET /ai/agents/impact` is `requireAiRead` (`aiAgents.ts:1888-1891`). Windows `[7, 30, 90]` (`packages/shared/src/types/aiAgentImpact.ts:11`). Verified.

**Migrations**
- `action_intents_block_content_update()` was last redefined at `apps/api/migrations/2027-02-02-120000-wisp-assessment-trigger-kind.sql:98-145`. W01's origin CHECK uses `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'` (wave map C4), because a plain `=` against a NULL `trigger_kind` is UNKNOWN and passes a CHECK. A concurrent index on `action_intents` is declared in SQL only, with no scope line (`2027-01-02-190000-action-intents-live-origin-idx.sql:1-24`). Newest migration on `origin/main`: `2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql`. Verified.

## Decisions

### D1. Storage: guard derived from `action_intents`; suspension in a new table (unchanged by the review)

- **Effect guard:** columns on the Wisp row, holding computed at check time. A guard table would have to follow the 17 status paths of C1, or join back to `action_intents`, which makes it a second index of proposals (decision 3), and it would need device-cascade and org-move entries.
- **Suspension:** a new table. Derived from evidence it would lift itself when retention deletes the evidence; a clear needs durable state. `ai_agent_graduation` is per agent and shared with triage; `ai_agents.act_assets` lives on a policy row a save could overwrite.
- **Quorum.** My position was written first; Codex (`gpt-6.2-astra`, `xhigh`, read-only) agreed on both. Its three additions are in: both creation paths lock; set, clear and W03's decide share a per-`(org, op)` lock; legacy rows are holders.
- **The review added state, all as columns on the row that already exists** (`action_intents`): the canonical op key, the outage-ended boundary and the suspension obligation. No further table.

### D2. The observation episode

- The subject is `service_down` on the C5 device for a service **watch** (`watch_type = 'service'`) named by `serviceName` exactly.
- Observed when the newest service row for `(org, device, name)` is fresh (`SWEEP_PROBE_FRESHNESS_MS`) and down (`SERVICE_DOWN_STATUSES`). Its start is the first down row after the newest non-down row.
- **The episode ended** when a non-down service row exists after its start. Whoever sees it first writes `wisp_episode_ended_at` on the row (write-once), so the boundary survives retention (D5).
- A row with no observed subject matches every later proposal of its effect key, and then holds only through the window.

### D3. The dispatched episode: refuse at release, never rebind

**Decision: the release re-checks that the card's own outage is still going on, immediately after its claim, and refuses before dispatch when it has ended.**
- The refusal is `failed` with `error_code = 'wisp_episode_ended'`, no `executed_at`: an end without dispatch. It does not hold the guard, earns nothing and suspends nothing, so the next assessment can propose the fix again for the outage that exists now.
- Why not bind the dispatched episode durably: the card was approved for outage A. Running it against outage B would execute a decision nobody made for B, and the trust report would credit a person's approval for a different problem. Refusing keeps "a person approved this fix for this outage" true.
- A card with no observed subject has no outage to re-check and dispatches as today.
- The watch opens only if the outage was still going on and the service still down when execution started (Task 7), so a verdict is never credited against another outage.

### D4. Indeterminate dispatch holds until its outage ends

- A row that is `failed`/`execution_lost` with no `executed_at` (C1 path 15) may have acted. It holds the guard as **dispatched with an unknown outcome**: it earns nothing and suspends nothing.
- It stops holding when its outage is seen to end (`wisp_episode_ended_at`, or a non-down row after its episode start). With no observed subject, it holds through `WISP_EFFECT_GUARD_WINDOW_MS` after `status_changed_at`. Nothing reconciles a Wisp row today (Wisp rows are never task-linked), so the outage boundary is the reconciliation.

### D5. A durable recovery boundary

- `action_intents.wisp_episode_ended_at timestamptz`, write-once. It is written by the first reader that sees a non-down service row after the episode start: the guard check (on the holder), the release check (on its own row), and a sweep in the fix-watch worker's 2-minute `recover` phase over open-outage rows that can hold (dispatched or `execution_lost`, subject set, boundary NULL).
- The sweep runs far inside the 14-day retention, so a recovery is recorded before its sample can be deleted. A holder released by a recorded boundary stays released whatever retention deletes later.

### D6. The suspension obligation

- **Written with the terminal fact, in the same statement or transaction, never in a savepoint that can roll back alone:**
  - attempted failure: the terminal CAS sets `wisp_suspension_due_at` and `wisp_suspension_due_reason = 'attempted_failure'` on the intent in the same `UPDATE` (`TerminalPatch` gains the two fields);
  - `recurred`: the phase-2 CAS transaction updates the watch's intent (`WHERE wisp_suspension_due_at IS NULL`) in the same transaction, not a savepoint. If that fails the verdict rolls back and the job retries.
- **Settled** by `settleWispSuspensionObligation(intentId)`, under the `(org, op)` suspension lock, in one transaction: read the suspension row; if it is `cleared` with `cleared_at >= due_at`, a person cleared it after the failure, so settle without suspending; otherwise insert or re-suspend (`suspended_at = due_at`); then stamp `wisp_suspension_settled_at`. A clear older than the failure does not win.
- **Retried:** inline after the terminal commit, and by a sweep in the `recover` phase over unsettled obligations. The same sweep **rebuilds** obligations from the terminal facts: a Wisp row `failed` with `executed_at` and no obligation, and a Wisp intent whose watch is `recurred` and has no obligation. That covers writers that never wrote one (D9).
- **Read as suspended** by `readActiveWispSuspension` while either a `suspended` row exists or an unsettled obligation for `(org, op)` has no clear after its `due_at`. So the brake holds from the moment the failure commits.

### D7. Unkeyable effects: a bounded encoding

- `wisp_effect_key = 'sha256:' || hex(sha256(canonical JSON of [opKey, effectObject]))`, always 71 characters. The effect object is `{ serviceName }` for the pilot and the full canonicalized arguments otherwise, **computed from the call's full input** in both writers and in the legacy arm, never from a stored digest. The lock is never skipped.
- `wisp_op_key` stores the canonical op key for grouping and suspension. An op key longer than 200 characters cannot be suspended, so such a proposal is refused with a stored reason: create error `wisp_effect_unkeyable` → refusal `create_refused` (C1b, edited in this branch).
- A service name longer than 200 characters cannot be stored as a subject; such a proposal is treated as having no observed subject (conservative for the guard, and no watch).

### D8. Suspension table writes

- A `BEFORE DELETE` trigger refuses any delete outside system scope. Org erasure runs in system scope (`tenantCascade.ts:99`). A static test fails on any other `delete(wispOperationSuspensions)` in app code.
- A clear must carry `cleared_by_user_id = public.breeze_current_user_id()`, non-null and outside system scope, so a clear is bound to the session's own user. The route also requires `isInteractiveUserSession(auth)`.

### D9. Rollout

- **What the rolling-deploy window allows.** An old (W01) API or worker instance can still:
  - insert a Wisp row without taking the effect lock or writing an effect key, after a W02 instance checked → a duplicate card. Nothing runs unattended in W02 (every Wisp row is `human_required`), so the worst case is two cards for one fix, both decided by a person;
  - fail or grade a Wisp intent without writing an obligation. The rebuild sweep (D6) writes it from the terminal fact;
  - grade a W02 Wisp watch with the old probe, which ignores `watch_type` and reads only the newest sample. This needs an old fix-watch worker to process a phase-2 job, which runs `FIX_HOLD_MINUTES` (60) after recovery.
- **What closes it:** every API and worker instance running W02. The W02a PR's Merge Danger text says so, says to complete the roll in under 60 minutes, and lists the D11 queries to confirm no duplicate pair was created during the roll.

### D10. Graduation: lanes separated, failures shared

- Ordinary `executed`, `verified` and `firstVerifiedAt` exclude Wisp provenance. Wisp's `assessmentExecuted`, `assessmentVerified` and `assessmentFirstVerifiedAt` count only Wisp provenance. Sweep counters exclude Wisp watches. `failed` and `recurred` count every lane and block both ladders.
- So Wisp-only successes cannot promote a key for alert triage, triage successes cannot meet Wisp's bar, and any failure vetoes both.

### D11. The trust report extends the AI agents Impact page

- A report, not a setting (`docs/agents/settings.md` rule 2), so rule 9 does not apply. A section `WispTrustSection` under `ImpactMeasuredBand`, for the page's org and window, from `GET /ai/agents/wisp-trust` (its own router, with `authMiddleware`).
- Rows are grouped by `wisp_op_key`. Rows written before W02 (no op key) are grouped by `canonicalPolicyKey` in the service over at most 10,000 rows; the report says how many it left out.
- Clear is an action on the report, gated as the circuit reset plus an interactive-session check.

### D12. Open rulings: plan for today, mark the tasks

- **Ruling 1** (standing-instruction check that throws). Option B changes only Task 12: that code leaves the "not sent" count.
- **Ruling 2** (a newer row takes over a pending card's link). Task 6 adds the guard hit as one more link writer. Option B changes only Task 6's test named for the ruling.

### D13. #12978 is a dependency

#12978 (open) adds a human description of the action to the concern's proposal. W02 starts after it merges, reads its field (called `description` here; use the merged name) and does not duplicate it.

### D14. What rests on production rows

Wave 1 is merged, not released. Re-check after the first release (Task 14 Step 6 has the queries):
1. Few Wisp rows per device and effect (the holder query and the legacy arm read them all).
2. How many legacy rows exist (no op key); if none, the legacy arm can go.
3. The share of pilot rows with an observed subject. If low, most restarts are `not_checked` and level 3 is unreachable.
4. The assessment rate behind the 24-hour window.
5. The concurrent index build times.
6. During the roll: duplicate Wisp pairs (D9).

## Defaults taken (owner may change)

| Default | Task it would change |
|---|---|
| `WISP_EFFECT_GUARD_WINDOW_MS` = 24 hours (alternative: 1 hour). A recurring observed outage is a new episode and is never blocked by the window. | Task 5 (constant and its tests) |
| A Record-only row holds against later Record-only proposals of the same effect and episode, never against a proposal that would become a card (**built in this wave**, per the orchestrator). | Task 5 (holding rule 4), Task 12 (counts) |
| Clearing a suspension takes one person: an interactive session with AI-agent write, MFA and a reason (circuit-reset precedent). Alternative: two people (promotion precedent). | Task 12 (route), Task 16b (dialog) |

## Global Constraints

- No flag. W02 changes only Wisp-origin evidence, dedupe and suspension. No Wisp row can be decided by policy in W02 (`intentService.ts:3125`); suspension is written, read, shown and cleared, and W03 consumes it.
- Selectable levels stay `['record_only', 'ask']`.
- **The model never targets.** Identity comes from the C5 device, the call's full arguments and service checks.
- **A fault is not a refusal.** A guard check that throws stores nothing and fails the finalizer item.
- **`unknown` earns nothing and suspends nothing.** It holds the guard for its episode.
- **Nothing credits without a watch,** and no Wisp watch reads a sample that is not `watch_type = 'service'`.
- **A suspension cannot be lost.** It is an obligation committed with the failure and settled until it holds.
- **Migrations:** the four files in "Migration slots", named after `2027-02-02-120300-…`. Idempotent: CHECKs drop-then-add, indexes `IF NOT EXISTS`, the table `IF NOT EXISTS`, policies and triggers `DROP … IF EXISTS` then `CREATE`. No inner `BEGIN`/`COMMIT`. `SELECT set_config('breeze.scope', 'system', true);` first in each transactional file; the `-- @no-transaction` file has none (precedent, it writes no row). A CHECK on `action_intents` is `NOT VALID` under `SET LOCAL lock_timeout = '5s'` and validated in the next file. Every origin CHECK uses `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'`. Redefined functions copy their newest definition verbatim and add lines.
- **Tenancy:** the new table is shape 1, RLS enabled, forced, four policies, a delete-refusing trigger; composite FK to `action_intents(id, org_id)` `DEFERRABLE INITIALLY IMMEDIATE`; no `device_id`. Registrations in Task 3. The nine new `action_intents` columns are export `included`.
- **Tests:** red first; each test fails on exactly the sequence it names. API `cd apps/api && npx vitest run <path>`; integration `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`; shared `cd packages/shared && npx vitest run <path>`; web `cd apps/web && npx vitest run <path>`. Never `pnpm --filter <pkg> test -- --run <path>`; check the reported file count. `pnpm test-stack down` when finished.
- **Typecheck:** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p .; echo "exit $?"`; `cd apps/web && npx tsc --noEmit -p .; echo "exit $?"`. Never pipe tsc to `tail`.
- **CI registries (wave 1 lesson).** Every part runs `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`. A test that reads files goes in `.github/scripts/unit-always-tests.txt` in the same commit (Task 3's static delete scan and Task 7's static release test are such tests). A new integration file is checked against `.github/scripts/integration-suites.txt`.
- **Web (wave 1 lessons).** Mutations through `runAction`. Every new wire field gets a parser and a parser test. Every new `en` key exists in all 8 locales. `data-testid` on every new control.
- **Text for a person.** No audit signature, op key, raw code or id on a card or the report. Each web task tests the rendered text for that.
- **New `apps/api/src/services` files** are classified in `parkedFanout.contract.test.ts` when it discovers them.
- **New `action_intents` writers** (the boundary stamp in Tasks 5, 7 and 9, the obligation stamps in Task 9) change no status. If `actionIntentStatusWriters.contract.test.ts` flags one, list it as a non-status writer of the Wisp lifecycle columns; never add a status change to it.
- **Public repo:** no hostnames, tenant or people's names. Requirements, never lists of gaps.

## Review Focus

1. **Two grants race one effect.** Lock serializes; the second stores nothing. Task 13.
2. **A proposal races the holder's attempted failure.** The new proposal sees `executing` or attempted `failed`; both hold; the obligation and then one suspension exist. Task 13.
3. **Lost telemetry.** No samples after the fix: phase 1 times out `inconclusive`; no credit; no suspension; the retry is blocked until a non-down sample appears. Tasks 8, 13.
4. **A suspension set while a decision holds the `(org, op)` lock** waits; the read after commit sees it; a pending card stays a card for a person. Task 13; W03 takes the lock in `attemptPolicyDecision` and re-reads at release (C7).
5. **Outage A ends, outage B starts, then the card for A is approved.** Refused `wisp_episode_ended` before dispatch; the next assessment can propose B. Task 7.
6. **A crashed worker** leaves `execution_lost`: the effect is held until its outage ends. Tasks 5, 13.
7. **Retention deletes the recovery sample** after the boundary was recorded: the holder stays released. Tasks 5, 9.
8. **Reject A, card B, then replay A**: the replay returns A's stored row, never B. Task 5.
9. **A process watch named like the service, or a down sample inside the hold window**: never `held`. Task 8.
10. **A suspension write fails**: the obligation stays, the sweep settles it, a later clear wins and an earlier one does not. Task 9.
11. **A Wisp-only success streak** cannot promote the key for triage, and the reverse. Task 10.

## Review dispositions

Each finding of the independent review was confirmed by reading the cited code. None was refuted.

| # | Finding | Disposition | Where |
|---|---|---|---|
| 1 | Watch reads a stale `intent` (null start time) | Confirmed (`intentReleaseWorker.ts:1165-1170`, `:1279-1285`, `:1864-1868`). The Wisp arm re-reads the row in the terminal transaction; tested through `releaseApprovedIntent` | Task 7 |
| 2 | Suspension write can be lost (savepoint, recurred) | Confirmed (`:509-591`; `fixWatch.ts:694-777`). Obligation in the terminal statement / CAS transaction, settled inline and by a sweep that also rebuilds missing obligations | D6, Tasks 2, 9 |
| 3 | Probe ignores `watch_type`; phase 2 reads only the newest sample | Confirmed (`sweepSubjectProbe.ts:113-137`; `fixWatch.ts:988-1023`). Wisp observation and Wisp watches read service samples only, and phase 2 fails on any down sample since recovery | Tasks 4, 8 |
| 4 | Card for outage A runs against outage B | Confirmed (inferred sequence over the cited code). Refused at release | D3, Task 7 |
| 5 | `execution_lost` releases the guard | Confirmed (`intentExpiryReaper.ts:221-241`). Holds as dispatched-unknown until its outage ends | D4, Task 5 |
| 6 | Retention resurrects a released holder | Confirmed (`serviceProcessCheckRetention.ts:64-67`, `:93-96`). Write-once `wisp_episode_ended_at` + sweep | D5, Tasks 2, 5, 9 |
| 7 | Replay of A returns holder B | Confirmed (W01 replays only on conflict, `intentService.ts:3458`). Own identity read first under the lock, in both writers | Task 5 |
| 8 | Legacy key from the bare tool; refusal key from redacted args | Confirmed (`intentService.ts:3330-3331`; `closedProposal.ts:247-248`). One `wispEffectIdentity(toolName, fullArgs)` for both writers and the legacy arm | Tasks 4, 5 |
| 9 | Long names overflow the key and skip the lock; old writers during roll | Confirmed (`aiToolSchemas.ts:1635`; `closedProposal.ts:198`). Hashed key; op key over 200 refused; rollout window stated | D7, D9, Tasks 4, 5, 14 |
| 10 | Origin CHECK passes on NULL `trigger_kind` | Confirmed (SQL three-valued logic; W01 uses `IS NOT DISTINCT FROM`). Fixed, with a NULL-origin test | Task 2 |
| 11 | Same-org DELETE removes the brake; clear accepts any user id | Confirmed (`ensureAppRole.ts:87-92`; `auth.ts:620-622`). Delete trigger; clear bound to `breeze_current_user_id()`; interactive session | D8, Tasks 3, 12 |
| 12 | Wisp successes qualify ordinary promotion | Confirmed (`graduationService.ts:245-253`, `:351`, `:363-365`). Lanes separated, failures shared | D10, Task 10 |
| 13 | Report grouped by `arguments.action`; router lacks `authMiddleware` | Confirmed (`aiToolActionKey.ts:17-21`; `aiAgentSchedules.ts:37-38`). Grouped by `wisp_op_key`; `authMiddleware` installed | D11, Task 12 |

The review's notes were also adopted: trigger installation is `DROP TRIGGER IF EXISTS` then `CREATE` (Task 3), and the lock order it verified (intent row, demote locks, suspension lock; effect lock, holder read and insert in one transaction) is kept.

## Execution split and parallelism

W02 runs as two parts **in parallel**, each from `main` to `main`, never stacked. W02a is #12970. W02b is a second sub-issue the orchestrator files; this plan touches no GitHub state. The wave map (C1b, C7, C8, C10) is the oracle; W02b builds against it with `fetchWithAuth` mocked.

The review grew W02a from 13 to 14 tasks. Two parts still carry it. If the orchestrator wants three, the seam is after group D: W02a-1 takes Tasks 1–6 and 11 (identity, guard, wire, both migrations), W02a-2 takes Tasks 7–10, 12–14 (verification, obligation, graduation, report). W02a-2 then starts from `main` after W02a-1 merges, because it needs the migrations.

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **W02a — API** | `feature/12956-wisp-autonomy-ladder/wave-12970` | 1–14 | `packages/shared/src/types/**` (`wispAutonomy.ts`, new `wispTrust.ts`, `index.ts`, tests); the four migrations; every `apps/api/**` path in Tasks 2–13; and `apps/web/src/lib/wispConcernProposal.ts` and its test (Task 11) |
| **W02b — web** | `feature/12956-wisp-autonomy-ladder/wave-<W02b issue>` | 15–18 | `WispConcernsPanel.tsx` and test; new `lib/wispTrustReport.ts` and test; new `components/aiAgents/WispTrustSection.tsx` and test; `ImpactPage.tsx` (one mount) and test; `locales/*/{ai,settings}.json` |

**Files both parts would otherwise touch.**

| File | Owner | How the other part gets it |
|---|---|---|
| `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts`, `index.ts` | W02a | W02b copies each verbatim: `git show origin/<W02a branch>:<path> > <path>` |
| `apps/web/src/lib/wispConcernProposal.ts`, `wispConcernProposal.test.ts` | W02a (Task 11) | Copied verbatim, unchanged |
| `apps/web/src/locales/*/*.json` | W02b | W02a adds no locale key |
| `tenantExportPolicyRegistry.ts`, `tenantCascade.ts`, `orgMergeRegistry.ts`, `parkedFanout.contract.test.ts` | W02a | W02b never touches them |

W02b re-copies after any W02a review change to those five files, and before its PR checks `git diff origin/main --` over them is empty.

**When each part can start.** Both wait for #12978 on `main` (D13). The wave map lists #12955 as needed first; no W02 task reads that limit, so the orchestrator decides. W02b's W-A needs W02a group A pushed; W-B needs group D pushed.

**Push points (W02a).** After group A (Task 1). After group D (Task 11: `wispAutonomy.ts` and the two web parser files).

**Merge order.** #12978, then W02a, then W02b; one release.

**PARALLEL GROUPS**
- Same rules as wave 1: file-disjoint, no consumed output; subagents never commit; one commit per group; groups in order.
- A migration task (2, 3) never shares a group with a task that runs integration suites.
- `parkedFanout.contract.test.ts` is edited only by the task whose new file it discovers; a second discovery is added at the group commit.

W02a:

| Group | Tasks | Why the tasks are disjoint and independent |
|---|---|---|
| A | 1 ∥ 4 | Shared types vs `services/wisp/effectIdentity.ts`. Task 4 uses nothing from Task 1. **Push after commit.** |
| B | 2 alone | Migration (three files). |
| C | 3 alone | Migration. Shares `tenantExportPolicyRegistry.ts` with Task 2. |
| D | 5 ∥ 10 ∥ 11 | `intentService.ts`, `closedProposal.ts`, `wispEffectGuard.ts` / `graduationService.ts` / `concerns.ts`, shared `wispAutonomy.ts`, web parser. 5 needs 1, 2, 4; 10 needs 1; 11 needs 1, 2. **Push after commit.** |
| E | 6 ∥ 7 ∥ 8 | `assessmentFinalizer.ts` / `intentReleaseWorker.ts` / `sweepSubjectProbe.ts` + `fixWatch.ts` (phase reads). 6 needs 5; 7 needs 2, 4; 8 needs 4. |
| F | 9 alone | `intentReleaseWorker.ts` (terminal patch), `fixWatch.ts` (phase-2 obligation), `fixWatchWorker.ts`, `operationSuspension.ts`. Shares files with 7 and 8. |
| G | 12 ∥ 13 | Trust service and route vs one race suite. 12 needs 3, 9, 10, 11; 13 needs 5–9. |
| H | 14 alone | — |

W02b:

| Group | Tasks | Why |
|---|---|---|
| W-A | 16a | The trust parser. Needs W02a group A. |
| W-B | 15 ∥ 16b ∥ 17 | Panel + `en/ai.json`; section + Impact mount + `en/settings.json`; the 7 non-`en` files. 15 needs W02a group D; 16b needs 16a; 17 needs only the key names. |
| W-C | 18 alone | Whole-wave verification and the browser pass. |

**Sonnet (Opus reviewer):** Task 16a (pure parser) and Task 17 (locale fan-out). Everything else on Opus.

**Migration slots (W02a).**

| File | Task | Contents |
|---|---|---|
| `2027-02-02-130000-action-intents-wisp-effect-identity.sql` | 2 | Nine nullable columns, eight CHECKs `NOT VALID`, deny-list redefinition (five immutable, four write-once), `SET LOCAL lock_timeout = '5s'` |
| `2027-02-02-130100-validate-action-intents-wisp-effect-checks.sql` | 2 | `VALIDATE CONSTRAINT` for the eight |
| `2027-02-02-130200-action-intents-wisp-effect-idx.sql` | 2 | `-- @no-transaction`; four `CREATE INDEX CONCURRENTLY IF NOT EXISTS`, each followed by its invalid-index check |
| `2027-02-02-130300-wisp-operation-suspensions.sql` | 3 | Table, CHECKs, FK, RLS, guard and delete triggers |

Names are in commit order (the naming hook refuses a file sorting before a committed one). Re-check the newest migration on `main` at session start and at Task 14 Step 1; rename only these four forward, in order.

**Verification split.** W02a runs Task 14 on its branch, including the web typecheck. W02b (lands last) owns whole-wave verification (Task 18).

**PR bodies.** W02a: the closing line for its sub-issue (12970), `Part of #12956`, the Merge Danger text (Task 14 Step 7), the integration-job note, the migrations and their locks, the D14 queries. W02b: the closing line for its own sub-issue, `Part of #12956`, the browser-pass results. Neither PR carries a closing line for the feature issue (12956). No settings rule 9 block: W02 adds no setting.

---

### Task 1: Shared vocabulary

**Files:** Modify `packages/shared/src/types/wispAutonomy.ts`, its test, `packages/shared/src/types/index.ts`. Create `packages/shared/src/types/wispTrust.ts` and its test.

**Interfaces** (`wispAutonomy.ts`):
- `PROPOSAL_VERIFICATION_STATES = ['checking', 'held', 'did_not_hold', 'unknown', 'not_checked'] as const`, `type ProposalVerification`.
- `WISP_WATCHABLE_OP_KEYS = ['manage_services:restart'] as const`, `isWispWatchableOpKey(opKey): boolean`.
- `deriveProposalVerification(i: { state: ConcernProposalState; watchState: string | null; watchable: boolean; hasSubject: boolean }): ProposalVerification | null` (rule in C8).
- `WISP_OPERATION_SUSPENSION_REASONS = ['attempted_failure', 'recurred'] as const`, `type WispOperationSuspensionReason`.
- `WISP_EPISODE_ENDED_ERROR_CODE = 'wisp_episode_ended'`.

**Interfaces** (`wispTrust.ts`, wave map C10): `WISP_ASSESSMENT_BLOCKED_REASONS`, `WispTrustCounts`, `WispOperationSuspensionDto`, `WispTrustOperationRow`, `WispTrustReportDto`, `WISP_TRUST_MAX_OPERATIONS = 50`.

- [ ] **Step 1: Failing tests.** `deriveProposalVerification` over every watch state, the no-watch cases (`unknown` only when `watchable && hasSubject`), and `null` for every state but `done`; the watchable list is exactly the pilot; `WISP_ASSESSMENT_BLOCKED_REASONS` contains `below_assessment_threshold`; `WispTrustCounts` has `indeterminate` and `WispTrustReportDto` has `legacyRowsOmitted` (a `satisfies` check on a literal).
- [ ] **Step 2:** `cd packages/shared && npx vitest run src/types/wispAutonomy.test.ts src/types/wispTrust.test.ts` → FAIL, not exported.
- [ ] **Step 3:** implement; export `wispTrust.ts` from `index.ts`.
- [ ] **Step 4:** Step 2 command → PASS.
- [ ] **Step 5:** commit (group A): `feat(shared): proposal verification states, the watchable pilot and the Wisp trust report types (#12956)`.

---

### Task 2: Migration — Wisp identity, outage boundary and suspension obligation on `action_intents`

**Files:**
- Create the three files `2027-02-02-130000-…`, `130100-…`, `130200-…`.
- Modify `apps/api/src/db/schema/actionIntents.ts` (after `assessmentAutonomyReason`, `:244-245`), `apps/api/src/services/tenantExportPolicyRegistry.ts` (nine columns `included`), `apps/api/src/jobs/intentReleaseWorker.ts:394` only to widen `TerminalPatch`'s source type if `ActionIntentTransitionPatch` needs the two obligation fields (Task 9 uses them).
- Test: `apps/api/src/db/migration-action-intents.test.ts`, `apps/api/src/__tests__/integration/remediationTriggerCheck.integration.test.ts`, `apps/api/src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts`.

**Interfaces** (wave map C7, C10):

| Column | Kind | Meaning |
|---|---|---|
| `wisp_op_key text` | immutable | `canonicalPolicyKey(tool, full args)`; 1..200 |
| `wisp_effect_key text` | immutable | D7's hash, `sha256:` + 64 hex |
| `wisp_subject_kind text`, `wisp_subject_key text`, `wisp_episode_started_at timestamptz` | immutable | the observed subject, all or none |
| `wisp_episode_ended_at timestamptz` | write-once | D5 |
| `wisp_suspension_due_at timestamptz`, `wisp_suspension_due_reason text` | write-once | D6 obligation |
| `wisp_suspension_settled_at timestamptz` | write-once | D6 settled |

CHECKs, all added `NOT VALID`:
- `action_intents_wisp_columns_origin_chk`: every one of the nine columns IS NULL, or `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'`.
- `action_intents_wisp_op_key_chk`: `wisp_op_key IS NULL OR char_length(wisp_op_key) BETWEEN 1 AND 200`.
- `action_intents_wisp_effect_key_chk`: `wisp_effect_key IS NULL OR wisp_effect_key ~ '^sha256:[0-9a-f]{64}$'`, and `wisp_effect_key IS NULL OR wisp_op_key IS NOT NULL`.
- `action_intents_wisp_subject_shape_chk`: the subject is all three or none, and only with an effect key.
- `action_intents_wisp_subject_kind_chk`: `IN ('service_down')`.
- `action_intents_wisp_subject_key_chk`: 1..200 characters.
- `action_intents_wisp_episode_ended_chk`: `wisp_episode_ended_at IS NULL OR wisp_subject_kind IS NOT NULL`.
- `action_intents_wisp_suspension_obligation_chk`: `(wisp_suspension_due_at IS NULL) = (wisp_suspension_due_reason IS NULL)`, reason `IN ('attempted_failure','recurred')`, `wisp_suspension_settled_at IS NULL OR wisp_suspension_due_at IS NOT NULL`.

Deny-list (`action_intents_block_content_update()`, copied from `120000:98-145`, `RAISE` text byte-identical): the five immutable columns as `NEW.x IS DISTINCT FROM OLD.x`; the four write-once columns as `OLD.x IS NOT NULL AND NEW.x IS DISTINCT FROM OLD.x`. W01's terminal-status trigger refuses only `status`/`error_code` changes on a terminal row, so the write-once columns can be set on a terminal row.

Indexes (`130200`, each concurrent, each with the invalid-index check of `2027-01-30-100500-…`):
- `action_intents_wisp_effect_idx (org_id, scope_device_id, wisp_effect_key) WHERE wisp_effect_key IS NOT NULL`;
- `action_intents_wisp_obligation_idx (org_id) WHERE wisp_suspension_due_at IS NOT NULL AND wisp_suspension_settled_at IS NULL`;
- `action_intents_wisp_open_episode_idx (org_id) WHERE wisp_subject_kind IS NOT NULL AND wisp_episode_ended_at IS NULL`;
- `action_intents_wisp_unobliged_failure_idx (org_id) WHERE trigger_kind = 'wisp_assessment' AND status = 'failed' AND executed_at IS NOT NULL AND wisp_suspension_due_at IS NULL`.

No CHECK ties a Wisp column to `scope_device_id` (`ON DELETE SET NULL`, `actionIntents.ts:270`).

- [ ] **Step 1: Failing tests** (`remediationTriggerCheck.integration.test.ts`):

```ts
it('refuses Wisp columns on a row with no trigger kind (NULL origin)', async () => {
  await expect(insertIntent({ triggerKind: null, wispOpKey: 'manage_services:restart', wispEffectKey: H })).rejects.toThrow(/action_intents_wisp_columns_origin_chk/);
});
it('refuses Wisp columns on another origin', async () => {
  await expect(insertIntent({ triggerKind: 'alert', wispEffectKey: H, wispOpKey: 'k' })).rejects.toThrow(/action_intents_wisp_columns_origin_chk/);
});
it('accepts only the bounded effect key', async () => {
  await expect(insertIntent({ ...wispRow(), wispOpKey: 'k', wispEffectKey: 'manage_services:restart|Spooler' })).rejects.toThrow(/action_intents_wisp_effect_key_chk/);
});
it('keeps the subject whole, and an ended outage needs a subject', async () => { /* shape and episode_ended cases */ });
it('pairs the obligation and its reason, and settles only a due obligation', async () => { /* three cases */ });
it('writes the boundary and the obligation once', async () => {
  const id = await insertIntent({ ...wispRowWithSubject() });
  await setColumn(id, 'wisp_episode_ended_at', minutesAgo(5));
  await expect(setColumn(id, 'wisp_episode_ended_at', minutesAgo(1))).rejects.toThrow(/action_intents content is immutable/);
  await expect(setColumn(id, 'wisp_episode_ended_at', null)).rejects.toThrow(/action_intents content is immutable/);
});
it('validates the eight CHECKs and builds the four indexes', async () => { /* pg_constraint.convalidated, pg_index.indisvalid */ });
it('a device can still be deleted under a Wisp row with an identity', async () => { /* … */ });
```

Add the nine columns to `migration-action-intents.test.ts`'s hand-written deny-list, and fixture values to the immutability suite.

- [ ] **Step 2:** `cd apps/api && npx vitest run src/db/migration-action-intents.test.ts` → FAIL (deny-list); `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/remediationTriggerCheck.integration.test.ts` → FAIL (column missing).
- [ ] **Step 3:** write the migrations, Drizzle columns, export classification.
- [ ] **Step 4:** Step 2 commands; `…integration… actionIntentsImmutabilityTrigger actionIntentsTerminalStatusFinal tenant-export-policy tenantExportErasureRoundtrip`; `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts src/db/autoMigrate.test.ts`; `pnpm db:check-drift` → PASS.

**Mutation controls.**
- Write the origin CHECK as `trigger_kind = 'wisp_assessment'`: the NULL-origin case goes red (passes the insert).
- Drop the write-once line for `wisp_episode_ended_at`: the "writes once" case goes red.

- [ ] **Step 5:** commit (group B): `feat(api): Wisp proposal identity, outage boundary and suspension obligation on action intents (#12956)`.

---

### Task 3: Migration — `wisp_operation_suspensions` and its store

**Files:** Create `apps/api/migrations/2027-02-02-130300-wisp-operation-suspensions.sql`, `apps/api/src/db/schema/wispOperationSuspensions.ts`, `apps/api/src/services/wisp/operationSuspension.ts` and test, `apps/api/src/services/wisp/operationSuspensionWriters.contract.test.ts` (static), `apps/api/src/__tests__/integration/wispOperationSuspensions.integration.test.ts`. Modify `apps/api/src/db/schema/index.ts`, `apps/api/src/services/tenantCascade.ts` (alphabetical among `wisp_*`, near `:1235`), `apps/api/src/services/orgMergeRegistry.ts`, `apps/api/src/services/tenantExportPolicyRegistry.ts`, `.github/scripts/unit-always-tests.txt` (the static contract reads files), `.github/scripts/integration-suites.txt` if needed.

**Interfaces:**
- Table (wave map C7): `org_id` (FK `organizations` `ON DELETE CASCADE`), `op_key` (1..200), `state` (`suspended`|`cleared`, default `suspended`), `suspended_reason` (`attempted_failure`|`recurred`), `suspended_at`, `source_intent_id` (composite FK `(source_intent_id, org_id) → action_intents(id, org_id) ON DELETE SET NULL (source_intent_id) DEFERRABLE INITIALLY IMMEDIATE`, added in a `DO` block guarded on `pg_constraint`), `cleared_at`, `cleared_by_user_id` (FK `users` `ON DELETE SET NULL`), `clear_reason` (≤ 1000), `updated_at`. `PRIMARY KEY (org_id, op_key)`. `wisp_operation_suspensions_cleared_shape_chk`: `(state = 'cleared') = (cleared_at IS NOT NULL)`.
- RLS: `ENABLE` + `FORCE`; `breeze_org_isolation_{select,insert,update,delete}` on `public.breeze_has_org_access(org_id)` (template `2026-10-01-100000-ai-agents-graduation-evidence.sql:48-62`).
- `wisp_operation_suspensions_guard()` BEFORE INSERT OR UPDATE (installed `DROP TRIGGER IF EXISTS` then `CREATE TRIGGER`):
  - INSERT: `state = 'suspended'`, `cleared_*` NULL, and `public.breeze_current_scope() = 'system'` (only the settler inserts).
  - UPDATE: `org_id`, `op_key` never change.
  - `suspended → cleared`: outside system scope; `NEW.cleared_by_user_id IS NOT NULL AND NEW.cleared_by_user_id = public.breeze_current_user_id()`; `cleared_at` set; `suspended_*` and `source_intent_id` unchanged.
  - `cleared → suspended`: system scope only; `cleared_*` reset to NULL.
  - Same state: only `cleared_by_user_id → NULL`, `source_intent_id → NULL` (the two FK actions) and `updated_at`.
- `wisp_operation_suspensions_no_delete()` BEFORE DELETE: raises unless `public.breeze_current_scope() = 'system'`.
- Registrations: `CORE_ORG_CASCADE_DELETE_ORDER`; `orgMergeRegistry.ts` `leave-for-erasure` (note: per-org brake state tied to intents that stay with the source org, like `ai_agent_circuit_state`); every column `included`; RLS shape 1 auto-discovered; no device or org-move list.
- Store:

```ts
export function wispSuspensionLockKey(orgId: string, opKey: string): string; // `wisp-suspension:${orgId}:${opKey}`
export async function lockWispSuspension(orgId: string, opKey: string, db: SuspensionExecutor): Promise<void>;
/** Active = a `suspended` row, or an unsettled obligation for (org, op) with no clear at or after its due time (D6). */
export async function readActiveWispSuspension(orgId: string, opKey: string, db?: SuspensionExecutor): Promise<ActiveSuspension | null>;
export async function listActiveWispSuspensions(orgId: string, db?: SuspensionExecutor): Promise<ActiveSuspension[]>;
/** The settler's write (Task 9 calls it). System scope. Inserts, or re-suspends a row cleared before `dueAt`. */
export async function applyWispSuspension(input: { orgId: string; opKey: string; reason: WispOperationSuspensionReason; dueAt: Date; sourceIntentId: string | null }, db: SuspensionExecutor): Promise<'suspended' | 'already_suspended' | 'cleared_after_due'>;
/** A person's clear. Request context. The caller inserts the audit row in the same transaction. */
export async function clearWispOperationSuspension(input: { orgId: string; opKey: string; userId: string; reason: string }, db: SuspensionExecutor): Promise<{ cleared: boolean }>;
```

  Both writers take the lock first. `applyWispSuspension` writes an audit row `wisp.operation.suspended` (system actor, `createAuditLogAsync`, identifiers only) only when it suspends. The module imports no route (`apps/api/src/services/workerEntrypointClosure.contract.test.ts`).
- Static contract `operationSuspensionWriters.contract.test.ts`: scans `apps/api/src/**/*.ts` (non-test) and fails on any `delete(wispOperationSuspensions)` or `DELETE FROM wisp_operation_suspensions` outside `tenantCascade.ts`, and on any `insert`/`update` of the table outside `operationSuspension.ts`.

- [ ] **Step 1: Failing tests** (integration, real Postgres as `breeze_app`):

```ts
it('only the settler inserts; a re-suspend needs system scope; a clear before the due time does not win', async () => { /* … */ });
it('a clear must be by the session user', async () => {
  await asUser(ALICE, (tx) => expect(rawClear(tx, ORG, K, { clearedBy: BOB })).rejects.toThrow(/wisp_operation_suspensions_guard/));
  await asUser(ALICE, (tx) => expect(clearWispOperationSuspension({ orgId: ORG, opKey: K, userId: ALICE, reason: 'fixed' }, tx)).resolves.toEqual({ cleared: true }));
});
it('a same-org user cannot delete the brake; erasure can', async () => {
  await asUser(ALICE, (tx) => expect(tx.execute(sql`DELETE FROM wisp_operation_suspensions WHERE org_id = ${ORG}`)).rejects.toThrow(/wisp_operation_suspensions_no_delete/));
  await eraseOrg(ORG);
  expect(await countRows(ORG)).toBe(0);
});
it('another org cannot read or write it', async () => { /* 42501 / empty */ });
it('deleting the source intent keeps the brake', async () => { /* source_intent_id NULL, still suspended */ });
it('re-running the migration is a no-op', async () => { /* replayMigration twice */ });
```

- [ ] **Step 2:** `…integration… wispOperationSuspensions` → FAIL (relation missing); `cd apps/api && npx vitest run src/services/wisp/operationSuspensionWriters.contract.test.ts` → FAIL (file missing).
- [ ] **Step 3:** implement.
- [ ] **Step 4:** Step 2 commands; `…integration… tenantCascade orgMergeRegistry tenant-export-policy tenantExportErasureRoundtrip rls-coverage`; `cd apps/api && npx vitest run src/services/orgMerge.test.ts src/db/migrationRlsScope.test.ts src/services/workerEntrypointClosure.contract.test.ts`; `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; `pnpm db:check-drift` → PASS.

**Mutation controls.** Drop the `= breeze_current_user_id()` condition: "by the session user" goes red. Drop the delete trigger: "cannot delete the brake" goes red. Remove the table from the cascade list: `tenantCascade.integration.test.ts` goes red.

- [ ] **Step 5:** commit (group C): `feat(api): per-org Wisp operation suspension, cleared only by the signed-in person (#12956)`.

---

### Task 4: The Wisp identity and the observed outage

**Files:** Create `apps/api/src/services/wisp/effectIdentity.ts`, its test, `apps/api/src/__tests__/integration/wispEffectIdentity.integration.test.ts`. Modify `parkedFanout.contract.test.ts` (the file joins `devices`).

**Interfaces:**

```ts
export interface WispObservedSubject { kind: 'service_down'; key: string; episodeStartedAt: Date }
/** One computation for both writers and the legacy arm, always from the call's FULL arguments (D7). */
export function wispEffectIdentity(toolName: string, fullArgs: Record<string, unknown>):
  | { ok: true; opKey: string; effectKey: string; serviceName: string | null }
  | { ok: false; reason: 'op_key_too_long' };
export async function observeWispSubject(input: { orgId; deviceId; opKey; serviceName: string | null; now: Date }, db): Promise<WispObservedSubject | null>;
/** The first non-down service row after `episodeStartedAt`, or null while the outage is still going on. */
export async function firstRecoveryAfter(input: { orgId; deviceId; subjectKey; episodeStartedAt: Date; until?: Date }, db): Promise<Date | null>;
/** Down at `at`: the newest service row at or before `at` is down and within the freshness window. */
export async function wasWispSubjectDownAt(input: { orgId; deviceId; subjectKey; at: Date }, db): Promise<boolean>;
```

- `opKey = canonicalPolicyKey(toolName, fullArgs)`; over 200 characters → `{ ok: false }`. Effect object: `{ serviceName }` for `manage_services:restart`, else `canonicalizeArguments(fullArgs)`. `effectKey = 'sha256:' + sha256(JSON of [opKey, object])`.
- Every statement: `r.watch_type = 'service'`, `r.org_id` and `d.org_id` pinned, `d.is_ephemeral = false`, exact name. A `serviceName` over 200 characters is never observed (D7).
- Reuses `SERVICE_DOWN_STATUSES` and `SWEEP_PROBE_FRESHNESS_MS`; opens no DB context.

- [ ] **Step 1: Failing tests.**

```ts
it('uses the canonical op key, not the bare tool, and the full arguments', () => {
  const a = wispEffectIdentity('execute_command', { commandType: 'flush_dns', deviceId: D });
  const b = wispEffectIdentity('execute_command', { commandType: 'restart_spooler', deviceId: D });
  expect(a.ok && a.opKey).toBe('execute_command:flush_dns');
  expect(a.ok && b.ok && a.effectKey !== b.effectKey).toBe(true);
});
it('keys the pilot by service name only, and bounds every key', () => {
  const k = wispEffectIdentity('manage_services', { action: 'restart', deviceId: D, serviceName: 'S'.repeat(255) });
  expect(k.ok && k.effectKey).toMatch(/^sha256:[0-9a-f]{64}$/);
});
it('refuses an op key over 200 characters', () => {
  expect(wispEffectIdentity('t'.repeat(255), {})).toEqual({ ok: false, reason: 'op_key_too_long' });
});
```

Integration (seeded check rows): episode start after the last running row; nothing observed when the newest row is running, stale, another org, another case, or **a process watch of the same name** (`watch_type = 'process'`, status `stopped` → not observed; a running process row does not end a service outage); `firstRecoveryAfter` ignores process rows; `wasWispSubjectDownAt` before and after a recovery.

- [ ] **Step 2:** unit and integration commands → FAIL, module missing.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** PASS, plus `parkedFanout.contract.test.ts` and `sweepSubjectProbe.test.ts`.

**Mutation controls.** Drop `watch_type = 'service'`: the process-row case goes red. Compute the key from `action_name` alone: the `execute_command` case goes red.

- [ ] **Step 5:** commit (group A): `feat(api): the Wisp effect identity and the observed service outage (#12956)`.

---

### Task 5: The effect guard in both Wisp creation paths

**Files:** Create `apps/api/src/services/actionIntents/wispEffectGuard.ts`, its test, `apps/api/src/__tests__/integration/wispEffectGuard.integration.test.ts`. Modify `intentService.ts` (the Wisp branch before the insert, near `:3239`; `ActionIntentSnapshot` `:486`), `closedProposal.ts` (`recordRefusedProposal`, `:227`), `apps/api/src/services/actionIntents/classifyCreateError.ts` or wherever W01's `classifyCreateError` lives (one code), their tests.

**Interfaces:**

```ts
export const WISP_EFFECT_GUARD_WINDOW_MS = 24 * 60 * 60 * 1000; // a default the owner may change
export interface WispEffectCheck {
  orgId: string; deviceId: string; effectKey: string; opKey: string;
  subject: WispObservedSubject | null;
  newRowKind: 'card' | 'record_only' | 'refused';
  self: { runId: string; idempotencyKey: string };
}
export async function lockWispEffect(c: WispEffectCheck, db: GuardExecutor): Promise<void>; // 'wisp-effect:<org>:<device>:<effectKey>'
export type WispEffectOutcome =
  | { kind: 'own'; intentId: string }                       // this proposal's identity already has a row
  | { kind: 'held'; intentId: string; why: 'live' | 'recent' | 'unresolved' | 'indeterminate' | 'recorded' }
  | { kind: 'free' };
export async function resolveWispEffect(c: WispEffectCheck, now: Date, db: GuardExecutor): Promise<WispEffectOutcome>;
```

`ActionIntentSnapshot` gains `effectGuardedBy?: string`.

**Order inside the creation transaction (both writers):**
1. `wispEffectIdentity(toolName, input.input)` (full input). `{ ok: false }` → `createActionIntent` throws `wisp_effect_unkeyable` (C1b: refusal → `create_refused`); `recordRefusedProposal` stores its own refusal with `wisp_op_key` NULL and no lock (nothing can hold against an op that cannot be keyed).
2. `observeWispSubject` (cards and Record only; refused rows store no subject).
3. `lockWispEffect`.
4. **Own identity first:** a row with this `(org, run, idempotency_key)` → return it as the W01 replay (`isNew: false`), never as a guard hit.
5. Holder search → `held` returns the holder's snapshot with `effectGuardedBy`; nothing is inserted, no side effect, no audit.
6. Insert with the identity columns. `recordRefusedProposal` stamps only `wisp_op_key` and `wisp_effect_key`; refused rows never hold.

**The holding rule** (C7). Candidates: Wisp rows in the org on the same `scope_device_id` whose effect key equals this one, plus legacy rows on that device with `wisp_effect_key IS NULL`, whose identity is computed with `wispEffectIdentity(action_name, arguments)` (cards and Record-only rows store full arguments). For each candidate:
1. **live** (`pending_approval`, `approved`, `executing`) → holds, whatever its episode.
2. **dispatched** (`executed_at IS NOT NULL`) or **indeterminate** (`status = 'failed'`, `error_code = 'execution_lost'`, `executed_at IS NULL`) → holds when **same episode** and (`status_changed_at` within the window, **or** verification `checking`/`unknown`, **or** indeterminate).
3. **recorded** (`cancelled`/`wisp_record_only`) → holds **only when `newRowKind` is `record_only`**, and only for the same episode; a recorded row without a subject holds only within the window.
4. anything else (rejected, expired, other cancellations, refused, `failed` without dispatch including `wisp_episode_ended`) → never.

**Same episode:** the candidate has no subject (conservative), or its outage has not ended: `wisp_episode_ended_at IS NULL` and `firstRecoveryAfter(subject, start)` is null. When `firstRecoveryAfter` returns a time, the guard writes it to the candidate's `wisp_episode_ended_at` (write-once; `UPDATE … WHERE wisp_episode_ended_at IS NULL`) before deciding. A candidate with a recorded boundary is never the same episode, whatever retention later deletes.

- [ ] **Step 1: Failing tests** (integration, real `createActionIntent`, the `wispAssessmentProposal` fixture). Each names its sequence:

```ts
it('second Ask proposal of a live effect from another grant: no row, returns the holder', …);
it('reject A, card B, replay A: returns A, not B', async () => {
  const a = await propose(RUN_A, 0, restart('Spooler')); await reject(a.id);
  const b = await propose(RUN_B, 0, restart('Spooler'));
  const replay = await propose(RUN_A, 0, restart('Spooler'));
  expect(replay.id).toBe(a.id); expect(replay.effectGuardedBy).toBeUndefined(); expect(b.effectGuardedBy).toBeUndefined();
});
it.each(['rejected', 'expired', 'cancelled', 'failed_before_dispatch', 'wisp_episode_ended'])('ended %s: does not hold', …);
it('execution_lost holds past the window until its outage is seen to end', async () => {
  await checks(D, 'Spooler', [['stopped', -40]]);
  const a = await reapAsLost(await approveAndClaim(await propose(RUN_A, 0, restart('Spooler'))), { statusChangedAt: hoursAgo(30) });
  expect((await propose(RUN_B, 0, restart('Spooler'))).effectGuardedBy).toBe(a.id);
  await checks(D, 'Spooler', [['running', -1]]);
  expect((await propose(RUN_C, 0, restart('Spooler'))).effectGuardedBy).toBeUndefined();
});
it('unknown verdict holds past the window; a recorded boundary survives retention', async () => {
  await checks(D, 'Spooler', [['stopped', -40]]);
  const a = await completeDispatched(await propose(RUN_A, 0, restart('Spooler')), { statusChangedAt: hoursAgo(30) }); await seedWatch(a.id, 'inconclusive');
  await checks(D, 'Spooler', [['running', -20]]);
  expect((await propose(RUN_B, 0, restart('Spooler'))).effectGuardedBy).toBeUndefined();   // boundary written here
  await deleteChecksBefore(D, minutesAgo(0));                                                // retention
  await checks(D, 'Spooler', [['stopped', -1]]);                                             // outage B
  expect((await propose(RUN_C, 0, restart('Spooler'))).effectGuardedBy).not.toBe(a.id);
});
it('a dispatched fix without a subject holds inside the window and releases after it', …);
it('a Record-only row holds against a Record-only proposal of the same outage, never against a card', async () => {
  await checks(D, 'Spooler', [['stopped', -10]]);
  const r = await propose(RUN_A, 0, restart('Spooler'), 'record_only');
  expect((await propose(RUN_B, 0, restart('Spooler'), 'record_only')).effectGuardedBy).toBe(r.id);
  expect((await propose(RUN_C, 0, restart('Spooler'), 'ask')).effectGuardedBy).toBeUndefined();
});
it('a legacy W01 row (no key) on the same device and canonical op holds', …);
it('a create-time refusal with a resolved target is guarded; an early refusal is not; an unkeyable op is refused as create_refused', …);
it('stamps op key, bounded effect key and subject on the row it inserts', …);
```

Unit: lock key shape; lock before the own-identity read before the holder query (call order); the holding table.

- [ ] **Step 2:** `…integration… wispEffectGuard` → FAIL (the second proposal inserts a row).
- [ ] **Step 3:** implement.
- [ ] **Step 4:** Step 2 command; `cd apps/api && npx vitest run src/services/actionIntents/wispEffectGuard.test.ts src/services/actionIntents/intentService.test.ts src/services/actionIntents/closedProposal.test.ts src/services/actionIntents/actionIntentStatusWriters.contract.test.ts`; `…integration… wispAssessmentProposal closedProposalInert agentIntentLifecycle` → PASS. A W01 case that proposes one effect twice on one device gets a different service name; the guard is never weakened.

**Mutation controls.** `resolveWispEffect` always `free`: the second-proposal case goes red. Skip the own-identity read: the replay case goes red. Treat `execution_lost` as undispatched: the lost case goes red. Do not write the boundary: the retention case goes red. Let a Record-only row hold against a card: the Record-only case goes red.

- [ ] **Step 5:** commit (group D): `feat(api): one Wisp proposal per effect, across runs and grants (#12956)`.

---

### Task 6: The finalizer links a guarded proposal to its holder

**Files:** `assessmentFinalizer.ts` (`applyProposal`, `:327-475`; `refuse`, `:359-376`), `runFinalizers.assessment.test.ts`, `wispAssessmentProposal.integration.test.ts`.

**Interfaces:** on `effectGuardedBy`: `ap.skipped.push('effect_guarded')`, link the concern to the holder, never push the holder to `intentIds`. **Open ruling 2 (A today):** the guard hit replaces the concern's link like any newer proposal; option B changes only the test named for it.

- [ ] **Step 1: Failing tests:** guarded → skipped and linked, holder not counted; "open ruling 2 (A): a guard hit replaces a link to another pending card"; a guarded refusal is skipped, not stored. Integration: two grants' runs propose one restart; both concerns link to the first card.
- [ ] **Step 2:** `cd apps/api && npx vitest run src/services/aiAgents/runFinalizers.assessment.test.ts -t "guard"` → FAIL.
- [ ] **Step 3–4:** implement; PASS with the integration file.

**Mutation control.** Push the holder into `intentIds`: the first case goes red.

- [ ] **Step 5:** commit (group E): `feat(ai): a guarded Wisp proposal links its concern to the fix already in flight (#12956)`.

---

### Task 7: Release: refuse an ended outage; open the pilot's watch from the claimed row

**Files:** `apps/api/src/jobs/intentReleaseWorker.ts` (`releaseApprovedIntent` after the revalidation chain, `:1288-1300`; the Wisp arm, `:682-693`), `intentReleaseWorker.test.ts`, new `apps/api/src/__tests__/integration/wispRelease.integration.test.ts`.

**Interfaces:**
- **Release check (D3).** After the claim and the revalidation chain, for a Wisp intent with a subject: `firstRecoveryAfter({ subject, episodeStartedAt })`. A time → write `wisp_episode_ended_at` on the row, then `failIntent(intent, 'wisp_episode_ended')` with no `executed` flag: no dispatch, no evidence, no obligation. No subject → no check.
- **Watch arm.** Replaces W01's `return null`. Inside the terminal transaction, re-read `execution_started_at`, the subject columns and `wisp_episode_ended_at` from `action_intents` (`id` and `org_id`). Open a watch only when all hold:
  1. `isWispWatchableOpKey(anchor.opKey)`;
  2. the row has a subject and `anchor.scopeDeviceId`;
  3. `execution_started_at` is set, `firstRecoveryAfter({…, until: execution_started_at })` is null (the outage had not ended when the fix started), and `wasWispSubjectDownAt({ at: execution_started_at })`.
  Then `createSweepFixWatchRow(...)`. Otherwise, or when creation returns `null`: return `null`, write no evidence. Never fall through to the unconditional credit.
- A test-only static check in `intentReleaseWorker.test.ts` reads the source and fails if the Wisp arm reads `intent.executionStartedAt` (the stale object); list it in `unit-always-tests.txt`.

- [ ] **Step 1: Failing tests** (`wispRelease.integration.test.ts`, the real pipeline `createActionIntent` → approve route → `releaseApprovedIntent`, with `executeTool` stubbed by `vi.mock` of `services/aiTools` to return success; inferred that no other module needs stubbing for a `manage_services` call, check while writing):

```ts
it('a normal release of a down service opens a watch (the claimed row, not the stale object)', async () => {
  await checks(D, 'Spooler', [['stopped', -10], ['stopped', -1]]);
  const card = await propose(RUN, 0, restart('Spooler')); await approve(card.id);
  await releaseApprovedIntent(card.id);
  expect(await watchFor(card.id)).toMatchObject({ subjectKind: 'service_down', subjectKey: 'Spooler', state: 'pending' });
});
it('outage A ended and B began before approval: refused before dispatch, and B can be proposed', async () => {
  await checks(D, 'Spooler', [['stopped', -60]]);
  const card = await propose(RUN, 0, restart('Spooler'));
  await checks(D, 'Spooler', [['running', -30], ['stopped', -5]]);
  await approve(card.id); await releaseApprovedIntent(card.id);
  expect(await readIntent(card.id)).toMatchObject({ status: 'failed', errorCode: 'wisp_episode_ended', executedAt: null });
  expect(h.executeTool).not.toHaveBeenCalled();
  expect((await propose(RUN_B, 0, restart('Spooler'))).effectGuardedBy).toBeUndefined();
});
it('no subject at proposal: dispatches, opens no watch, credits nothing', …);
```

Unit: `credits nothing` for a non-watchable key, no subject, an outage that ended before the start, a null start, a creation returning `null`.

- [ ] **Step 2:** `…integration… wispRelease` → FAIL (no watch row; then no refusal).
- [ ] **Step 3–4:** implement; PASS with `intentReleaseWorker.test.ts`, `…integration… aiAgentOpEvidence sweepIntentVerification wispIntentRelease`.

**Mutation controls.** Read `intent.executionStartedAt` instead of the re-read row: the first case goes red. Remove the release check: the outage-B case goes red (the tool runs). Fall through to the unconditional credit: every `credits nothing` case goes red.

- [ ] **Step 5:** commit (group E): `feat(ai): a Wisp restart runs only against its own outage and is watched from the claimed row (#12956)`.

---

### Task 8: Wisp watches read service checks only, over the whole hold window

**Files:** `apps/api/src/services/aiAgents/sweepSubjectProbe.ts` (`probeServiceDown`, `probeSweepSubject`), `apps/api/src/services/aiAgents/fixWatch.ts` (the two subject branches, `:554-560`, `:988-1023`), their tests, `wispFixWatch.integration.test.ts` (new).

**Interfaces:**
- `probeSweepSubject(kind, orgId, deviceId, subjectKey, opts?: { serviceOnly?: boolean; downSince?: Date })`. `serviceOnly` adds `r.watch_type = 'service'`. `downSince` makes the answer `present` when **any** down service row exists after it, before reading the newest row.
- For a subject watch whose intent (`watch.intentId`, read with `org_id` in the phase's system context) is `wisp_assessment`: phase 1 calls with `{ serviceOnly: true }`; phase 2 with `{ serviceOnly: true, downSince: watch.recoveryObservedAt }`. Sweep watches call as today; aligning the sweep lane is a separate change.

- [ ] **Step 1: Failing tests** (integration, seeded rows, phases called directly):
  - a running **process** watch named `Spooler` while the service stays stopped → phase 1 stays pending, then `inconclusive`; no `verified`;
  - recovered, then a down sample inside the hold window, then running at `due_at` → `recurred` and a `recurred` row (today: `held_qualified`);
  - held: running throughout the hold window → `held_qualified`, one `verified`;
  - lost telemetry: no rows after the fix → `inconclusive`, zero evidence.
  - a sweep watch with the same rows behaves as today (control).
- [ ] **Step 2:** `…integration… wispFixWatch` → FAIL on the process and in-window cases.
- [ ] **Step 3–4:** implement; PASS with `sweepSubjectProbe.test.ts`, `fixWatch.test.ts`, `fixWatchWorker.test.ts`, `…integration… sweepIntentVerification`.

**Mutation controls.** Drop `serviceOnly` for Wisp: the process case goes red. Drop `downSince`: the in-window case goes red.

- [ ] **Step 5:** commit (group E): `fix(ai): Wisp fix watches read service checks only and see the whole hold window (#12956)`.

---

### Task 9: The suspension obligation and the outage-boundary sweep

**Files:** `intentReleaseWorker.ts` (`terminalizeIntent`/`TerminalPatch`, `:394`, `:754-815`; remove nothing from the demote savepoint), `fixWatch.ts` (phase-2 `recurred` branches), `apps/api/src/jobs/fixWatchWorker.ts` (`recover` phase, `:286`, `:333`), `operationSuspension.ts` (settler), tests, `wispFixWatch.integration.test.ts`, new `apps/api/src/__tests__/integration/wispSuspensionObligation.integration.test.ts`.

**Interfaces:**
- **Write:** `terminalizeIntent` for a Wisp intent with an attempted `failed` patch adds `wispSuspensionDueAt: now`, `wispSuspensionDueReason: 'attempted_failure'` to the CAS patch (one `UPDATE`). Phase 2, on a `recurred` Wisp watch, runs `UPDATE action_intents SET wisp_suspension_due_at = now(), wisp_suspension_due_reason = 'recurred' WHERE id = $intent AND org_id = $org AND wisp_suspension_due_at IS NULL` in the CAS transaction, not in a savepoint.
- **Settle:** `settleWispSuspensionObligation(intentId): Promise<'settled' | 'not_due' | 'already_settled'>` — system scope, one transaction: read the row (`wisp_op_key`, or `canonicalPolicyKey` for a legacy row), `lockWispSuspension`, `applyWispSuspension({ dueAt, reason, sourceIntentId })`, stamp `wisp_suspension_settled_at`. Called inline after the terminal commit and after the phase-2 commit (errors captured, never thrown), and by the sweep.
- **Sweep** (`recover` phase, every 2 minutes, paged by `(org_id, id)`, 200 a page):
  1. settle unsettled obligations (`action_intents_wisp_obligation_idx`);
  2. **rebuild** missing obligations from terminal facts: Wisp rows `failed` with `executed_at` and no obligation (`action_intents_wisp_unobliged_failure_idx`; `due_at = status_changed_at`), and Wisp intents whose watch is `recurred` with no obligation (`due_at = watch.evaluated_at`);
  3. **record outage boundaries** for open-outage rows that can hold (dispatched or `execution_lost`, subject set, boundary NULL; `action_intents_wisp_open_episode_idx`) with `firstRecoveryAfter`.
- Never on `inconclusive`, `held_qualified`, timeouts, or non-attempted failures; not gated on promotion.

- [ ] **Step 1: Failing tests:**

```ts
it('an attempted Wisp failure commits its obligation in the same UPDATE, even when the evidence savepoint fails', async () => {
  forceEvidenceInsertFailure();                      // caughtQueryFaults.ts
  await terminalize(wispIntent, 'failed', { executedAt: new Date() });
  expect(await readIntent(wispIntent.id)).toMatchObject({ status: 'failed', wispSuspensionDueReason: 'attempted_failure' });
  await settleAll();
  expect(await readActiveWispSuspension(ORG, K)).not.toBeNull();
});
it('a recurred verdict and its obligation commit together; a failing obligation write rolls the verdict back', …);
it('the brake reads active before settlement', async () => { /* obligation present, no row → readActive non-null */ });
it('a clear after the failure wins; a clear before it does not', async () => {
  // fail1 → settle → clear (t1) → obligation from failure at t0 < t1 settled later → stays cleared
  // clear at t1 → failure at t2 > t1 → settle → suspended again
});
it('an old writer that wrote no obligation is healed by the sweep', async () => { /* raw terminal failure without due; sweep rebuilds and settles */ });
it('the sweep records an outage boundary before retention deletes it', async () => { /* dispatched holder; running row; sweep; delete rows; still released */ });
it('inconclusive and failures before dispatch create no obligation', …);
it('a never-promoted key is suspended', …);
```

- [ ] **Step 2:** `…integration… wispSuspensionObligation` → FAIL (no obligation column written).
- [ ] **Step 3–4:** implement; PASS with `intentReleaseWorker.test.ts`, `fixWatch.test.ts`, `fixWatchWorker.test.ts`, `workerEntrypointClosure.contract.test.ts`, `supervisedKeyDemote.test.ts`, `…integration… wispFixWatch aiAgentOpEvidence`.

**Mutation controls.** Move the obligation into the evidence savepoint: the first case goes red. Settle without the clear comparison: the clear case goes red. Remove the rebuild step: the old-writer case goes red. Suspend on `inconclusive`: the inconclusive case goes red.

- [ ] **Step 5:** commit (group F): `feat(ai): a Wisp failure or recurrence leaves a suspension obligation that is settled until it holds (#12956)`.

---

### Task 10: Graduation: separate lanes, shared failures

**Files:** `graduationService.ts` (`sweepProvenance` `:220-233`, `WINDOW_SELECT` `:245-253`, new exports), `graduationService.test.ts`, `aiAgentOpEvidence.integration.test.ts`.

**Interfaces:**
- `wispProvenance` (two arms on `trigger_kind = 'wisp_assessment'`: the intent's own row; a watch through `w.intent_id`), with the regex guards and org pins of `:214-218`.
- `WINDOW_SELECT`: `executed`, `verified` and `firstVerifiedAt` add `AND NOT wispProvenance`; `failed`, `recurred` unchanged (every lane). Sweep arm B adds the intent's `trigger_kind = 'sweep_finding'`.
- `ASSESSMENT_WINDOW_SELECT`: `assessmentExecuted`, `assessmentVerified`, `assessmentFirstVerifiedAt` with `wispProvenance`; `failed`, `recurred` every lane.
- `assessmentPromoteBar(t) = max(promoteThreshold, sweepPromoteThreshold)`; `evaluateAssessmentEligibility(...)` runs `firstBlockedReason`'s checks with the Wisp counts and bar (`below_assessment_threshold`), `too_recent` on `assessmentFirstVerifiedAt`, `has_failures` on every lane; `loadAssessmentGraduation(orgId, agentId)`.

- [ ] **Step 1: Failing tests** (integration):

```ts
it('25 Wisp verified rows do not promote the key for triage', async () => {
  await seedWispVerified(25, { ageDays: 10 });
  expect((await evaluateGraduation(ORG, AGENT, K)).state).not.toBe('eligible');
  expect((await loadAssessmentGraduation(ORG, AGENT))[0]).toMatchObject({ window: { assessmentVerified: 25 }, blockedReason: null });
});
it('25 alert-lane verified rows do not meet the Wisp bar', …);
it('one Wisp failure blocks both ladders; one triage failure blocks both', …);
it('Wisp watch rows are not sweep rows; sweep rows are not Wisp rows', …);
it('firstVerifiedAt of a lane ignores the other lane', …);
```

- [ ] **Step 2:** `…integration… aiAgentOpEvidence` → FAIL (triage eligible on Wisp rows).
- [ ] **Step 3–4:** implement; PASS with `graduationService.test.ts`, `…integration… sweepIntentVerification`.

**Mutation controls.** Remove `AND NOT wispProvenance` from `verified`: the first case goes red. Drop the cross-lane `failed` in the assessment select: the failure case goes red.

- [ ] **Step 5:** commit (group D): `fix(ai): Wisp and triage evidence each count only toward their own bar; failures block both (#12956)`.

---

### Task 11: Concern cards carry verification (C8)

**Files:** shared `wispAutonomy.ts` (`ConcernProposal`, `deriveConcernProposalState`), `apps/api/src/services/wisp/concerns.ts` (`:599-647`, read `:724-740`), `apps/web/src/lib/wispConcernProposal.ts`, tests, `wispConcerns.integration.test.ts`.

**Interfaces:** `ConcernProposal.verification: ProposalVerification | null`; the read selects `wisp_op_key` (legacy: `canonicalPolicyKey`), `wisp_subject_kind`, and left-joins the watch on `intent_id` and `org_id`. `deriveConcernProposalState`: `failed` with `error_code = 'wisp_episode_ended'` → `withdrawn` (it never ran). The web parser keeps a known `verification` on a `done` proposal only.

- [ ] **Step 1: Failing tests:** each watch state → verification on a `done` restart; `null` otherwise; `wisp_episode_ended` → `withdrawn`; parser cases (unknown value, non-`done` state) — the wire-field parser test.
- [ ] **Step 2:** `cd apps/api && npx vitest run src/services/wisp/concerns.test.ts -t "verification"`; `cd apps/web && npx vitest run src/lib/wispConcernProposal.test.ts` → FAIL.
- [ ] **Step 3–4:** implement; PASS with shared tests, `…integration… wispConcerns`, `WispConcernsPanel.test.tsx`, `wispConcernsApi.test.ts`, web typecheck.

**Mutation control.** Keep `verification` on any state in the parser: the non-`done` case goes red.

- [ ] **Step 5:** commit (group D, **push after**): `feat(wisp): a concern's proposal says whether the fix held (#12956)`.

---

### Task 12: The trust report service and routes

**Files:** Create `apps/api/src/services/wisp/trustReport.ts`, `apps/api/src/routes/aiAgentWispTrust.ts`, tests, `apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts`. Modify `apps/api/src/index.ts` (mount before `/ai/agents`, `:1162-1163`).

**Interfaces:**
- `buildWispTrustReport(orgId, windowDays, now)` in the caller's request context (RLS is the gate):
  1. keyed rows grouped by `wisp_op_key` in SQL (`action_intents_org_created_idx`, `:597`), counts by `CASE` over status, error code, `decided_via`/`decided_by_user_id` (C8 `decidedBy` rule) and the joined watch state;
  2. legacy rows (no op key) read with `action_name` and `arguments`, at most 10,000, grouped by `canonicalPolicyKey`; `legacyRowsOmitted` is the remainder;
  3. `listActiveWispSuspensions(orgId)` (rows and pending obligations);
  4. `loadAssessmentGraduation` for the org's effective triage agent.
- Counts (C10): `notSent` = Record only + refused (with option B a Record-only row is written once per effect and outage, so the count is not inflated by repeat runs); `acceptedByPerson`, `acceptedByPolicy`, `declined`, `expiredOrWithdrawn` (includes `wisp_episode_ended`), `done`, `failed`, `indeterminate` (`execution_lost`), and the verification counts. **Open ruling 1:** `standing_instruction_unverified` counts in `notSent` today.
- Router: `aiAgentWispTrustRoutes.use('*', authMiddleware)`; `api.route('/ai/agents/wisp-trust', aiAgentWispTrustRoutes)` before `/ai/agents`.
  - `GET /` — `requireAiRead`; `{ orgId, window: 7|30|90 }`; 403 without org access.
  - `POST /suspensions/clear` — `requireAiWrite`, `requireMfa()`; body `{ orgId, opKey (1..200), reason (3..1000, trimmed) }`; 403 unless `isInteractiveUserSession(auth)`, org access, and `assertAgentWriteAllowed(auth, { orgId, partnerId: null })`. One transaction under the request context: `clearWispOperationSuspension({ userId: auth.user.id, … })` (the DB guard checks it against `breeze_current_user_id()`) and the audit row `wisp.operation.suspension_cleared` via `buildAuditLogParams` (`auditEvents.ts:150-157`) + `markRequestAuditWritten`. 200 / 404 `not_suspended`. A pending obligation with no row yet answers 409 `suspension_pending` (the sweep settles it within minutes; clear after that).

- [ ] **Step 1: Failing tests:** route — no MFA 403; an API-key principal 403; another org 403; blank reason 400; `GET /ai/agents/wisp-trust` with a valid session reaches the handler (not 401 from a missing `authMiddleware`, not the `/:id` route). Service — `execute_command` rows with two `commandType`s land in two rows; each outcome counted once; a legacy row grouped by its canonical key. Integration through the real router: clear by an MFA user writes the row and exactly one audit row; a forced audit failure leaves the suspension.
- [ ] **Step 2:** `cd apps/api && npx vitest run src/routes/aiAgentWispTrust.test.ts src/services/wisp/trustReport.test.ts` → FAIL.
- [ ] **Step 3–4:** implement; PASS with `…integration… wispTrustReport`, `parkedFanout.contract.test.ts`, `src/routes/aiAgents.test.ts`.

**Mutation controls.** Remove `authMiddleware`: the reach-the-handler case goes red. Group by `arguments->>'action'`: the `execute_command` case goes red. Write the audit after the transaction: the forced-audit case goes red.

- [ ] **Step 5:** commit (group G): `feat(ai): the Wisp trust report, and clearing a suspension as the signed-in person (#12956)`.

---

### Task 13: The races on real Postgres

**Files:** Create `apps/api/src/__tests__/integration/wispEffectGuardRaces.integration.test.ts`; `.github/scripts/integration-suites.txt` if needed. Two real connections with a barrier per case.

- [ ] **Step 1: Tests:**
  - two grants racing one effect, 20 rounds → one row each round;
  - a proposal racing the holder's attempted failure (A holds its terminal transaction open after the CAS) → the proposal is guarded; after commit one obligation, and after settle one suspension;
  - lost telemetry → `inconclusive`, zero `verified`, the retry guarded, no obligation;
  - a suspension settle while a transaction holds the `(org, op)` lock (W03's decide stand-in) waits; the stand-in's read after commit is active;
  - a pending card in a suspended org stays `human_required` and approvable;
  - a replay of A racing a new proposal B under the lock → A gets its own row.
- [ ] **Step 2:** run → PASS. **Mutation controls**, recorded in the PR: remove `lockWispEffect` (case 1 red); remove the suspension lock (case 4 red); credit `verified` on phase-1 timeout (case 3 red); skip the own-identity read (case 6 red).
- [ ] **Step 3:** commit (group G): `test(ai): the effect guard and suspension races on real Postgres (#12956)`.

---

### Task 14: W02a verification and PR text

- [ ] **Step 1:** migration order against the base (wave 1's Task 19 Step 1 script).
- [ ] **Step 2:** API and web typechecks; `pnpm lint`.
- [ ] **Step 3:** full unit suites for api, web, shared (`orgMerge.test.ts` and `parkedFanout` red only here).
- [ ] **Step 4:** the three `node --test` CI scripts.
- [ ] **Step 5:** with `pnpm test-stack up`, the integration files: `tenant-export-policy`, `tenantExportErasureRoundtrip`, `tenantCascade`, `orgMergeRegistry`, `rls-coverage`, `remediationTriggerCheck`, `actionIntentsImmutabilityTrigger`, `actionIntentsTerminalStatusFinal`, `aiAgentOpEvidence`, `sweepIntentVerification`, `wispAssessmentProposal`, `closedProposalInert`, `wispConcerns`, `wispIntentRelease`, `agentIntentLifecycle`, and the new `wispOperationSuspensions`, `wispEffectIdentity`, `wispEffectGuard`, `wispRelease`, `wispFixWatch`, `wispSuspensionObligation`, `wispTrustReport`, `wispEffectGuardRaces`; `moveOrg.coverage.test.ts`, `cascadeDelete.test.ts`, `migrationRlsScope.test.ts`; `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`; `pnpm db:check-drift`. Then `pnpm test-stack down`.
- [ ] **Step 6:** the D14 queries in the PR body (read-only, run by the orchestrator per region after the first release carrying W01):

```sql
SELECT scope_device_id, count(*) FROM action_intents WHERE trigger_kind = 'wisp_assessment' GROUP BY 1 ORDER BY 2 DESC LIMIT 10;
SELECT count(*) FROM action_intents WHERE trigger_kind = 'wisp_assessment' AND wisp_op_key IS NULL;
SELECT count(*) FILTER (WHERE wisp_subject_kind IS NOT NULL), count(*) FROM action_intents
 WHERE trigger_kind = 'wisp_assessment' AND wisp_op_key = 'manage_services:restart';
-- duplicate live pairs created during the roll (D9)
SELECT org_id, scope_device_id, wisp_effect_key, count(*) FROM action_intents
 WHERE trigger_kind = 'wisp_assessment' AND status IN ('pending_approval','approved','executing') AND wisp_effect_key IS NOT NULL
 GROUP BY 1,2,3 HAVING count(*) > 1;
```

- [ ] **Step 7: Merge Danger text** in the W02a PR body:
  - **Rolling deploy (D9).** Until every API and worker instance runs this version: an old instance can create a second card for an effect that already has one (both still go to a person; nothing runs unattended); an old worker can fail or grade a Wisp intent without writing a suspension obligation (the `recover` sweep rebuilds it within minutes of the new worker starting); an old fix-watch worker can grade a new Wisp watch with the old probe, which needs it to process a phase-2 job, scheduled 60 minutes after recovery. **Finish the roll in under 60 minutes.** Run the duplicate-pair query after the roll.
  - Index builds: four concurrent indexes on `action_intents`; each scans the table without blocking writes. An interrupted build fails the next deploy loudly; recover with `DROP INDEX CONCURRENTLY` and re-run.
  - The integration job, not the unit job, runs the cascade, export, evidence, obligation and race suites.

---

### Task 15: The card says whether the fix held (web)

**Files:** `WispConcernsPanel.tsx` (`:339-350`), `en/ai.json`, panel test.

**Interfaces:** `data-testid="wisp-concern-verification-<concernId>"` with `data-verification`; keys `wispConcerns.proposal.verification.{checking,held,did_not_hold,unknown,not_checked}` with `{{description}}`:
- `checking`: "Wisp did this: {{description}}. Checking whether it held."
- `held`: "Wisp did this: {{description}}. It held."
- `did_not_hold`: "Wisp did this: {{description}}. It did not hold: the problem came back."
- `unknown`: "Wisp did this: {{description}}. Breeze could not tell whether it held."
- `not_checked`: "Wisp did this: {{description}}. Breeze cannot check this kind of fix."

- [ ] Tests (each state; text has no op key, uuid or `_` code; no line before the fix ran) → FAIL → implement → PASS. **Mutation control:** render the raw value; the text case goes red. Commit (group W-B): `feat(web): concern cards say whether Wisp's fix held (#12956)`.

---

### Task 16: The trust report section (web)

**16a (Sonnet, Opus review):** `apps/web/src/lib/wispTrustReport.ts` + test. `parseWispTrustReport(raw)`: non-negative integer counts (else the row is dropped), `opKey` ≤ 200, `blockedReason` in the list or null, `suspension` null or valid (`pending: boolean` included), `legacyRowsOmitted` a non-negative integer, at most 50 rows, unknown fields dropped. Commit (group W-A): `feat(web): parse the Wisp trust report (#12956)`.

**16b (Opus):** `WispTrustSection.tsx` + test; mount in `ImpactPage.tsx` under `:672` + test; `en/settings.json`.
- Fetch `GET /ai/agents/wisp-trust?orgId=<currentOrgId>&window=<n>`. No org → "Choose an organization to see what Wisp proposed there."
- Test ids `wisp-trust-section`, `wisp-trust-row-<index>`, `wisp-trust-suspended-<index>`, `wisp-trust-clear-<index>`, `wisp-trust-clear-reason`, `wisp-trust-clear-confirm`.
- Operation names are human labels (#12978's action label if exposed on the web, else a local label for the pilot and "Other fix"); never the key.
- Clear: reason dialog, `runAction` with an inline `fetchWithAuth` POST, `friendly` mapping `MFA_REQUIRED`, `not_suspended` and `suspension_pending` to sentences (precedent `AgentCircuitNotice.tsx:90-110`), refetch on success. A pending suspension shows no Clear button and says "Being recorded; you can clear it in a few minutes."
- Keys `aiAgentsPage.wispTrust.*`: `title`, `intro`, `noOrg`, `empty`, `error`, `legacyOmitted`, `columns.{operation,proposed,notSent,acceptedByPerson,acceptedByPolicy,declined,expiredOrWithdrawn,indeterminate,held,didNotHold,unknown,checking,notChecked,bar}`, `bar.{progress,blocked.<reason>}`, `suspended.{label,pending,attemptedFailure,recurred,since}`, `clear.{button,title,body,reasonLabel,confirm,cancel,success,failed,mfaRequired,notSuspended,pending}`, `operation.{restartService,other}`.
- English: `intro` "What Wisp proposed in this organization, who accepted it, and whether the fixes held. Read this before letting Wisp do more on its own."; `bar.progress` "{{verified}} of {{bar}} verified fixes from Wisp's own assessments, over the last 30 days."; `suspended.label` "Paused: Wisp will not apply this fix on its own until someone clears it."; `clear.body` "Clearing lets Wisp's policy consider this fix again. It does not apply anything now. Say why it is safe."
- Tests: org and window in the URL; no op key, id or code in the section text; Clear only on a settled suspended row, needs a reason, refetches; `MFA_REQUIRED` sentence keeps the row; no-org prompt. **Mutation control:** call `fetchWithAuth` outside `runAction` → `no-silent-mutations` red. Commit (group W-B): `feat(web): the Wisp trust report on the AI agents impact page (#12956)`.

---

### Task 17: Locale fan-out (Sonnet, Opus review)

The 7 non-`en` `ai.json` and `settings.json` files get every key of Tasks 15 and 16b; "Wisp" untranslated; each locale's existing words for concern, organization and policy. `cd apps/web && npx vitest run src/locales` after the group → PASS. **Mutation control:** delete one `de-DE` key → `localeParity` red. Commit (group W-B): `feat(web): translate the Wisp verification and trust report text (#12956)`.

---

### Task 18: Whole-wave verification and the browser pass (W02b)

- [ ] **Step 1:** rebased on `main` with #12978 and W02a merged; `git diff origin/main --` over the five copied paths is empty.
- [ ] **Step 2:** web typecheck, `pnpm lint`, web and shared suites, the three `node --test` scripts; re-run W02a's Task 14 Step 5 only if the rebase touched `apps/api` or `packages/shared`; CI green on the head, integration job included.
- [ ] **Step 3: Browser pass** on a per-worktree stack (`pnpm wt-stack up`). Seed through product functions: the real finalizer for proposals (only `ai_agent_runs` inserted directly, as admission leaves it); the real approval routes; `releaseApprovedIntent` with the stack's tool execution failing or succeeding as the stack allows, or `terminalizeIntent` for the terminal step where no device can run a restart; `checkFixWatchPhase1/2`, `settleWispSuspensionObligation` and the `recover` sweep for verdicts and suspensions over seeded `service_process_check_results` rows (the one table seeded by SQL; say so in the PR); the real clear route with a TOTP-enrolled user. Check at 1440 px and 820 px:
  1. one card per verification state, readable, no op key, id or code;
  2. two grants proposing one restart → one card, both concerns linked;
  3. a card approved after its outage ended → "Withdrawn", and the next assessment's card appears;
  4. the trust section matches the seeded rows for 7, 30 and 90 days;
  5. a suspension: pending, then settled; Clear without MFA shows the MFA sentence; Clear with MFA and a reason clears it; the audit log names the person;
  6. no console errors.
  Tear down (`pnpm wt-stack down`) and state what was left running.
- [ ] **Step 4:** map each Acceptance item to its merged test in the PR.

---

## Acceptance (wave map W02) → the task that proves it

| Acceptance item | Proved by |
|---|---|
| A Wisp-origin release with a watch is credited only by the watch's verdict | Task 7 (watch from the claimed row), Task 8 (service only, whole window), their mutation controls |
| An `unknown` verdict earns nothing and blocks a retry | Task 8 lost telemetry; Task 5 unknown + retention cases; Task 13 |
| A failure suspends `(org, op)` for every grant | Task 9 (obligation, settle, rebuild, clears); Task 3 (store); Task 13 |
| A second assessment of the same episode creates no second row | Task 5; Task 6; Task 13 (20 rounds) |
| An intent that ended without dispatch does not block a new proposal | Task 5 `it.each`; Task 7 (`wisp_episode_ended`) |
| A dispatch with an unknown outcome blocks until its outage ends | Task 5 `execution_lost` case |
| Triage evidence for the same key does not count toward Wisp's bar, and the reverse | Task 10 |
| Did / did not hold / unknown on the card | Tasks 11, 15; Task 18 check 1 |
| The trust report | Tasks 12, 16; Task 18 checks 4–5 |
| Only the signed-in person clears a suspension, audited; nothing deletes it outside erasure | Task 3 (DB guard, delete trigger, static contract); Task 12 |

## Known limits

- A restart whose service never comes back within `RECOVERY_TIMEOUT_HOURS` is `inconclusive`, as in the sweep lane. It earns nothing, holds the guard for its outage, and does not suspend.
- Non-pilot operations are never verified: `not_checked`, no evidence.
- The sweep lane keeps its current probe; aligning it with Task 8 is a separate change.
