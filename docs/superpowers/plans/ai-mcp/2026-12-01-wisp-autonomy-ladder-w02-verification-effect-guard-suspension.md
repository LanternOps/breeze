---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12970
planned_against: fb0bdb268f9b07ec9a4f71e74db0490b699f8651
---

# Wisp Autonomy Ladder W02: Honest Verification, One Proposal per Effect, Suspension — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:**
- A released Wisp restart earns evidence only from a fix-watch verdict. Nothing is credited when no watch can be created, and `unknown` earns nothing.
- One proposal per effect: a second assessment of the same effect, from any run or grant, creates no row while the first one holds.
- A failed or non-holding Wisp fix suspends that operation for the org, across every grant, until a person clears it.
- Concern cards say whether a fix held, did not hold, or could not be told.
- A trust report shows, per org, what Wisp proposed and what became of it.

**Architecture:**
- The effect guard is derived from the `action_intents` rows that already exist. Four immutable columns record each Wisp proposal's effect identity at insert. Whether an earlier proposal still holds the guard is computed at check time from its status, `executed_at`, `status_changed_at` and its fix watch. No status path writes to the guard.
- `createActionIntent` takes a transaction advisory lock on `(org, device, effect key)` before the check and the insert, so two grants proposing the same effect serialize.
- Suspension is a new org-scoped table, `wisp_operation_suspensions`, one row per `(org_id, op_key)`, shaped like `ai_agent_circuit_state`. It is set in the same transaction as the evidence that justifies it, and cleared only through an MFA route by a person.
- The release worker's Wisp arm opens a subject fix watch for `manage_services:restart`, reusing the sweep lane's subject watch.
- Graduation gains an assessment-origin evidence count, joined back to provenance as the sweep lane does.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands.

**Spec:** spec §3.6b, §3.6c, §4.5, §4.6 ("Duplicates"), §4.8 (concern card, trust report), §5 ("Suspension and the effect guard"), §6 W2, §8 decisions 3, 6, 7 and 12, §9. Wave map: Open rulings, Product defaults, Global constraints, C1 (with C1c), C2, C7, C8, C9, and the W02 and W03 sections.

## Code facts this plan rests on

Read on `origin/main` at `fb0bdb268f`. **Verified** means read at the cited line. **Inferred** is labelled where it appears.

- **The Wisp arm today.** `watchReleasedIntent` (`apps/api/src/jobs/intentReleaseWorker.ts:625-723`) tries an alert watch (`:633-646`), then a sweep subject watch (`:657-680`), then returns `null` for `wisp_assessment` (`:691-693`), then credits `verified` unconditionally (`:695-712`). Verified.
- **Attempted-ness.** `isAttemptedTerminal(patch)` is `patch.executedAt != null` (`intentReleaseWorker.ts:410-412`). `terminalizeIntent` writes terminal evidence only for an attempted terminal (`:780-782`). `recordIntentTerminalEvidence` writes `executed`/`failed` and, on `failed`, calls `demoteSupervisedKey` in the same savepoint (`:502-592`, demote `:563-577`). Verified.
- **Subject watches.** `createSweepFixWatchRow` (`apps/api/src/services/aiAgents/fixWatch.ts:401-446`) opens a `source_kind = 'intent'` watch anchored on `(subject_kind, subject_key)` with no alert. Phase 1 waits for the probe to read `cleared` and gives up as `inconclusive` after `RECOVERY_TIMEOUT_HOURS` (`:554-560`, `:615-628`). Phase 2 maps `unknown` → `inconclusive` with no evidence, `present` → `recurred` with evidence and `demoteRecurredKeys`, `cleared` → `held_qualified` with `verified` evidence (`:988-1023`). Verified.
- **Watch states** are `pending, watching, recurred, held_qualified, inconclusive, cancelled` (`apps/api/src/db/schema/aiAgentFixWatches.ts:13-15`); one watch per intent (`ai_agent_fix_watches_intent_uq`, `:117`). Verified.
- **The probe.** `probeServiceDown` reads the newest `service_process_check_results` row for one `(org, device, name)` and answers `unknown` when it is missing or older than `SWEEP_PROBE_FRESHNESS_MS` (30 minutes) (`apps/api/src/services/aiAgents/sweepSubjectProbe.ts:71`, `:113-137`). `SERVICE_DOWN_STATUSES = {stopped, not_found, error}` (`:90`). Both are exported. Verified.
- **Where a `service_down` subject lives.** One row per check tick in `service_process_check_results (org_id, device_id, watch_type, name, status, timestamp)` (`apps/api/migrations/0059-service-process-monitoring.sql:17-35`), indexed `(device_id, name, timestamp)` (`:35`). The sweep finds a subject as the latest row per `(device, watch_type, name)` with a down status (`apps/api/src/services/aiAgents/sweepEvidence.ts:474-517`). No table stores an episode's first-observed time. Rows are kept 14 days by default (`apps/api/src/jobs/serviceProcessCheckRetention.ts:64-67`). Verified.
- **The pilot gate.** `subjectMatchesArguments` requires `serviceName === subject.key` exactly, and `deviceId` equal to the scope device (`apps/api/src/services/actionIntents/intentTargetScope.ts:279-289`). Verified.
- **Graduation provenance.** The sweep counters join back to provenance in two arms; arm B counts any watch with `subject_kind IS NOT NULL` (`apps/api/src/services/aiAgents/graduationService.ts:220-233`). The ladder checks `verified < promoteThreshold` at `:351` and the sweep bar at `:360-362`. Defaults: `promoteThreshold` 20, `sweepPromoteThreshold` 10 (`packages/shared/src/types/aiAgents.ts:368`, `:405`). Window 30 days (`packages/shared/src/types/aiAgentGraduation.ts:57`). Verified.
- **Evidence is pruned** by `occurred_at` (`apps/api/src/jobs/aiAgentGraduationWorker.ts:72-79`, `pruneOpEvidence`). Verified.
- **The creation transaction.** `createActionIntent` stamps `human_required` on every Wisp row (`apps/api/src/services/actionIntents/intentService.ts:3125`). A per-origin advisory lock inside the same transaction is the precedent for a lock-then-count (`:3239-3260`). The Wisp insert uses `action_intents_wisp_proposal_uq` as its arbiter (`:3419-3456`) and replays the existing row on conflict (`:3458-3497`). The return type is `ActionIntentSnapshot` (`:486-511`). Verified.
- **The finalizer.** `applyProposal` resolves the device (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:427-434`), calls `createActionIntent` with `wispAssessment` (`:437-453`), counts only pending cards and links the concern to whatever row came back (`:473-474`, `link` at `:353-357`). Refusals before the target is resolved carry `target: null` (`:358-433`). Verified.
- **Concern proposals.** `selectWithRecipient` reads every linked intent in one query (`apps/api/src/services/wisp/concerns.ts:713-750`); `toProposal` builds the wire (`:635-647`). The web parser is `apps/web/src/lib/wispConcernProposal.ts` and is the only web code that constructs a `ConcernProposal` (grep at the planned SHA). Verified.
- **The brake precedent.** `ai_agent_circuit_state` is one row per `(org_id, agent_id)` with `opened_at`, `opened_reason`, `reset_by`, `reset_at` (`apps/api/src/db/schema/aiAgentCircuitState.ts:31-46`), `leave-for-erasure` on merge (`apps/api/src/services/orgMergeRegistry.ts:433`), all columns `included` for export (`apps/api/src/services/tenantExportPolicyRegistry.ts:84`). It is closed only by `POST /ai/agents/:id/circuit/reset` with `requireAiWrite`, `requireMfa()`, `assertAgentWriteAllowed` and a reason (`apps/api/src/routes/aiAgents.ts:2492-2540`). `assertAgentWriteAllowed` refuses every automation principal (`apps/api/src/services/aiAgents/access.ts:31-41`). Verified.
- **Merge.** `action_intents` is `leave-for-erasure` because its `org_id` is trigger-immutable (`orgMergeRegistry.ts:283`). Verified.
- **The report surface.** The AI agents Impact page (`apps/web/src/pages/ai-agents/impact.astro`) renders `ImpactPage`, which reads the selected org from `useOrgStore` and the window from the hash (`apps/web/src/components/aiAgents/ImpactPage.tsx:262-263`), uses the `settings` locale namespace (`:257`) and mounts `ImpactMeasuredBand` as a self-fetching section (`:672`). `GET /ai/agents/impact` is `requireAiRead` (`apps/api/src/routes/aiAgents.ts:1888-1891`). Windows are `[7, 30, 90]` (`packages/shared/src/types/aiAgentImpact.ts:11`). Verified.
- **Route mounting.** `/ai/agents/schedules` is mounted before `/ai/agents` so `/:id` cannot capture it (`apps/api/src/index.ts:1162-1163`). Verified.
- **Newest definitions to copy.** `action_intents_block_content_update()` was last redefined by W01 at `apps/api/migrations/2027-02-02-120000-wisp-assessment-trigger-kind.sql:98-145` (the wave map's Global constraints still point at the older `2027-01-19-110200` file). A concurrent index on `action_intents` is declared in SQL only, with no scope line because it writes no row (`apps/api/migrations/2027-01-02-190000-action-intents-live-origin-idx.sql:1-24`). Verified.
- **Newest migration on `origin/main`:** `2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql`. Verified with `git ls-tree`.

## Decisions

### D1. Storage: guard derived from `action_intents`; suspension in a new table

**Effect guard: existing rows plus four immutable columns on `action_intents`.**
- Columns, Wisp rows only (CHECK ties them to `trigger_kind = 'wisp_assessment'`):
  - `wisp_effect_key text`;
  - `wisp_subject_kind text`, `wisp_subject_key text`, `wisp_episode_started_at timestamptz` (the observed subject, all three or none).
- `createActionIntent` writes them once at insert, from the C5 target, the arguments and `service_process_check_results`. Never from a model-supplied id. They are in the content deny-list.
- "Holds" is computed at check time (C7, as rewritten in the wave map by this branch). No guard row exists to keep in step with the 17 status paths of C1's table, so no status path can leave it stale.
- Why not a guard table: it would have to be written by every status transition, or join back to `action_intents` to know whether its row still holds. Then it is a second index of proposals, which is what decision 3 rules out. It would also need device-cascade and org-move entries, and on merge it would point at intents that stay with the source org.

**Suspension: new org-scoped table `wisp_operation_suspensions`.**
- Deriving it from `failed`/`recurred` evidence fails C7 twice. Evidence is pruned by age, so a suspension would lift itself when its row expired, and only a person may clear it. A clearance also needs durable state, and an audit log is not a state store.
- `ai_agent_graduation` is keyed by agent and shared with alert triage; `ai_agents.act_assets` lives on an org policy row that may not exist, and a policy save could clear it.
- The table copies `ai_agent_circuit_state`: one row per key, opened automatically, closed only by a person through an MFA route with a reason, `leave-for-erasure` on merge.

**Quorum.** My position was written first (above). Codex (`gpt-6.2-astra`, `xhigh`, read-only) was asked the question with both options and the C7 constraints. It **agreed on both components**. It added three points, all adopted:
1. Both Wisp creation paths take the lock. `recordRefusedProposal` checks the guard too when a target was resolved (Task 5).
2. Suspension set, clear and W03's final policy check serialize on a per-`(org, op)` advisory lock (Task 3; C7).
3. Wisp rows written before this wave have no effect key. The guard treats a dispatched or live legacy Wisp row on the same device and key, computed from its arguments, as a holder with an unobserved episode (Task 5). See D6.

### D2. The observation episode for the pilot

- The subject is `service_down` on the C5 target device, named by the proposal's `serviceName` **exactly** (the same rule as `subjectMatchesArguments`).
- It is observed when the newest `service_process_check_results` row for `(org, device, name)` is within `SWEEP_PROBE_FRESHNESS_MS` and has a status in `SERVICE_DOWN_STATUSES`. The org is pinned on both sides of a join to `devices`, and ephemeral devices are excluded, as in the probe.
- The episode's first-observed time is the earliest down row after the newest non-down row for that subject.
- **Same episode.** A holder's episode is still going on while no non-down row for its subject exists after its `wisp_episode_started_at`. This reads only rows after the start, so a long episode whose first rows were pruned by retention still matches, and a missed recovery keeps the guard (the conservative direction).
- A holder with no observed subject (any non-pilot operation, or a pilot proposal made when the service was not seen down) matches every later proposal of the same effect key. It then holds only through the window, because it has no watch.
- The new proposal's own observation is stored, never compared. That keeps a proposal made during lost telemetry from escaping the guard.

### D3. The trust report extends the AI agents Impact page

- It is a report, not a setting (`docs/agents/settings.md`, rule 2), so it does not go in a settings panel and rule 9 does not apply to it.
- It is a new section, `WispTrustSection`, mounted under `ImpactMeasuredBand` on `/ai-agents/impact`. It reads the org the page already has selected and the page's window (7, 30 or 90 days), from a new `GET /ai/agents/wisp-trust`.
- Per operation it shows: how many proposals Wisp made; how many were not sent (Record only or refused); how many a person accepted or declined; how many policy accepted; how many expired or were withdrawn; of the fixes that ran, how many held, did not hold, could not be told, are still being checked, or cannot be checked; Wisp's verified count against the bar (always over the 30-day graduation window); and an active suspension with a "Clear" action.
- Clearing is a person's action on the report (rule 2: actions live with reports, not settings). Same gate as the circuit reset: `requireAiWrite`, `requireMfa()`, `assertAgentWriteAllowed`, a reason, audited in the same transaction.

### D4. Open rulings: plan for today, mark the tasks

- **Ruling 1** (a standing-instruction check that throws). Today it is stored as `wisp_refused:standing_instruction_unverified`. The guard never sees it, because the refusal happens before the target is resolved. Option B would change only Task 11: that code would stop appearing in the trust report's "not sent" count. No other task changes.
- **Ruling 2** (a newer closed row takes over a pending card's concern link). Today it does. Task 6 adds one more writer of the link: a guard hit links the concern to the holder. Under option B, Task 6 would not replace a link that points at a pending card. Task 6 Step 1 carries a test named for this ruling, so flipping it is a one-test change.

### D5. #12978 is a dependency

#12978 (open, separate PR) adds a human description of the action to the concern's proposal and fixes the refused-card sentence. W02 does not duplicate it.
- W02's API part starts after #12978 merges. Both edit `ConcernProposal` (`packages/shared/src/types/wispAutonomy.ts`), `toProposal` (`apps/api/src/services/wisp/concerns.ts`) and the web parser.
- Task 14's verification sentence reads that description. This plan calls the field `description`; use whatever name #12978 lands.
- If #12978 has not merged when W02 starts, stop and ask the orchestrator. Do not add the description here.

### D6. What rests on production rows (wave 1 is merged, not released)

Wave 1 has produced no production Wisp rows yet. These choices rest on assumptions to re-check once real rows exist (Task 13 Step 6 records the check; the queries are in that step):
1. **Few Wisp rows per device and effect.** The guard's holder query and the legacy arm read every Wisp row on one device with the same key. Re-check the per-device count of Wisp rows after the first release.
2. **Legacy rows.** If wave 1 ships in a release before wave 2, Wisp rows with `wisp_effect_key IS NULL` exist. The legacy arm (Task 5) covers them through `action_intents_scope_device_idx`. Re-check how many there are; if none, the arm can be removed in a later change.
3. **Assessment proposals of the pilot usually observe a subject.** If most `manage_services:restart` proposals have no observed subject (the service is not watched, or checks are sparse), most fixes are `not_checked` and earn no evidence, and level 3 can never be reached. Re-check the share of pilot rows with `wisp_subject_kind` set.
4. **The 24-hour window** (owner question 1) assumes assessments of one org run at most a few times an hour (`ASSESSMENT_MAX_RUNS_PER_HOUR = 6`). Re-check the observed rate.
5. **Index build time.** The concurrent index scans all of `action_intents`. Its build time on production is not measured.

## Global Constraints

- No flag. W02 changes only Wisp-origin evidence, Wisp-origin dedupe and Wisp-origin suspension. No Wisp row can be decided by policy in W02 (C1, `intentService.ts:3125`), so suspension has no runtime consumer until W03. It is written, read, shown and cleared.
- **Selectable levels stay `['record_only', 'ask']`.** Nothing in W02 changes `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` or the resolver's terms.
- **The model never targets.** The effect identity is built from the C5 device, the proposal's arguments and system observations. A model-supplied id is an input that must match an observation, never the observation.
- **A fault is not a refusal** (wave map). A guard check that throws is a fault: nothing is stored and the finalizer item fails.
- **`unknown` earns nothing and suspends nothing.** It holds the guard for its episode.
- **Nothing credits without a watch.** The Wisp arm returns `null` and writes no evidence whenever it does not open a watch.
- **Migrations:** the four files in "Migration slots" below, named after `2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql`. Idempotent: every CHECK drop-then-add, every index `IF NOT EXISTS`, the table `IF NOT EXISTS`, policies drop-then-create. No inner `BEGIN`/`COMMIT`. `SELECT set_config('breeze.scope', 'system', true);` first in every transactional file. The `-- @no-transaction` index file has no scope line, following its precedent (`2027-01-02-190000-action-intents-live-origin-idx.sql:19-20`): it writes no row, and in that lane a scope line binds nothing. A CHECK on `action_intents` is added `NOT VALID` under `SET LOCAL lock_timeout = '5s'` and validated in the following file. A redefined function copies its newest definition verbatim (above) and adds lines.
- **Tenancy:** the new table is shape 1, RLS enabled, forced and with four policies in the creating migration. Its composite FK to `action_intents(id, org_id)` is `DEFERRABLE INITIALLY IMMEDIATE`. It has no `device_id`. Registrations in Task 3.
- **Tests:** red first. API `cd apps/api && npx vitest run <path>`. Integration: `pnpm test-stack up` once, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`. Shared `cd packages/shared && npx vitest run <path>`. Web `cd apps/web && npx vitest run <path>`. Never `pnpm --filter <pkg> test -- --run <path>`. Vitest path filters are substrings: check the reported file count. `pnpm test-stack down` when finished.
- **Typecheck:** `cd apps/api && NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit -p .; echo "exit $?"` and `cd apps/web && npx tsc --noEmit -p .; echo "exit $?"`. Read the exit code; never pipe tsc to `tail`.
- **CI registries (a wave 1 lesson).** Every part's verification runs `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`. A new test that reads files (`readFileSync`, `readdirSync`, globs, `import.meta.glob`, a non-literal import) is listed in `.github/scripts/unit-always-tests.txt` in the same commit. A new integration file is checked against `.github/scripts/integration-suites.txt` (add it to the owning suite when its `tests` glob does not match). Wave 1's web part failed CI on the first rule.
- **Web (wave 1 lessons).** Mutations through `runAction`. Every new wire field gets a web **parser** and a parser test, because web parsers drop fields they do not pick. Every new `en` key exists in all 8 locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`); `localeParity` checks it. `data-testid` on every new control.
- **Card and report text is written for a person.** Never an audit signature, an op key, a raw code or an id. Wave 1 shipped the audit signature on cards and had to fix it (#12978). Each web task has a test that the rendered text contains no `:` op key, no uuid and no `_` code.
- **New `apps/api/src/services` files** are classified in `apps/api/src/__tests__/parkedFanout.contract.test.ts` when it discovers them.
- **Public repo:** no hostnames, tenant names or people's names in code, fixtures, docs or PR text. State requirements, never lists of gaps.

## Review Focus

1. **Two grants race one effect.** Both finalizers reach `createActionIntent` for the same `(org, device, effect key)`. Expected: the advisory lock serializes them; the second sees the first's live row and stores nothing; both concerns link to one intent. Pinned in Task 12 (real Postgres, two connections).
2. **A proposal arrives while a suspension is being set.** The holder moves `executing → failed` with `executed_at` and the suspension in one transaction, while a new proposal checks the guard. Expected: the new proposal sees either `executing` (live, holds) or an attempted `failed` inside the window (holds). There is no instant at which it creates a row. Exactly one suspension row. Pinned in Task 12.
3. **Lost telemetry.** The restart ran; no check result arrives afterwards. Expected: phase 1 waits, then `inconclusive` after `RECOVERY_TIMEOUT_HOURS`; no `verified` row; no suspension; card shows "could not tell"; a new proposal for the same device and service creates no row while no non-down row has been seen since the episode started. Pinned in Tasks 7 and 12.
4. **A suspension set while a policy decision is waiting.** No Wisp row can wait for a policy decision in W02 (every Wisp row is `human_required`). The race W03 will face is pinned at the store: a transaction holding the per-`(org, op)` suspension lock (W03's decide stand-in) makes a concurrent `suspendWispOperation` wait, and the decide stand-in's read after the suspension commits sees it. A pending Wisp card in a suspended org stays a card for a person. Pinned in Task 12. W03 must take that lock in `attemptPolicyDecision` and re-read at release (written into C7).
5. **A healthy service restarted.** A proposal made when the service was not seen down has no subject. Expected: no watch, no evidence, verification `not_checked`. Without this rule a restart of a running service would probe `cleared` twice and be credited `verified`. Pinned in Task 7 with a mutation control.
6. **The fix ran after the service came back by itself.** The service recovered between the proposal and the approved restart. Expected: no watch (the subject was not down when execution started), no evidence. Pinned in Task 7.
7. **Wisp watch evidence must not count as sweep evidence.** Sweep arm B counts any subject watch (`graduationService.ts:227-232`). A Wisp subject watch would inflate `sweepVerified`. Pinned in Task 9.
8. **A refused proposal for an effect that is already held.** Expected: a refusal raised before the target is resolved is stored as today; a refusal raised by `createActionIntent` with a resolved target is subject to the guard and stores nothing when a holder exists. Pinned in Task 5.

## Execution split and parallelism

W02 runs as two parts **in parallel**, each branched from `main` and opening one PR to `main` (never stacked). W02a is sub-issue #12970. W02b is a second sub-issue of #12956 that the orchestrator files before dispatch; this plan touches no GitHub state. The wave map contracts (C7, C8, C10) are the oracle; W02b builds against them with `fetchWithAuth` mocked.

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **W02a — API** | `feature/12956-wisp-autonomy-ladder/wave-12970` | 1–13 | `packages/shared/src/types/**` (`wispAutonomy.ts`, new `wispTrust.ts`, `index.ts`, their tests); the four migrations; every `apps/api/**` path in Tasks 2–12; and two web files, `apps/web/src/lib/wispConcernProposal.ts` and its test (Task 10: the new wire field and its parser test, so `ConcernProposal` keeps type-checking on the API branch) |
| **W02b — web** | `feature/12956-wisp-autonomy-ladder/wave-<W02b issue>` | 14–17 | `apps/web/src/components/ai/WispConcernsPanel.tsx` and test; new `apps/web/src/lib/wispTrustReport.ts` and test; new `apps/web/src/components/aiAgents/WispTrustSection.tsx` and test; `apps/web/src/components/aiAgents/ImpactPage.tsx` (one mount line) and its test; `apps/web/src/locales/*/{ai,settings}.json` |

**Files both parts would otherwise touch.**

| File | Owner | How the other part gets it |
|---|---|---|
| `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts`, `index.ts` | W02a | W02b copies each verbatim: `git show origin/<W02a branch>:<path> > <path>` |
| `apps/web/src/lib/wispConcernProposal.ts`, `wispConcernProposal.test.ts` | W02a (Task 10) | W02b copies both verbatim and changes neither |
| `apps/web/src/locales/*/*.json` | W02b | W02a adds no locale key |
| `tenantExportPolicyRegistry.ts`, `tenantCascade.ts`, `orgMergeRegistry.ts`, `parkedFanout.contract.test.ts` | W02a | W02b never touches them |

W02b re-copies after any W02a review change to those five files. Before opening its PR, rebased on `main` with W02a merged, it checks that `git diff origin/main --` over the five paths is empty. A non-empty diff is a stale copy: re-copy from `main`.

**When each part can start.**
- **Both wait for #12978 on `main`** (D5). The wave map also lists #12955 ("Max devices per run" is never read) as needed first; no W02 task reads that limit, so the orchestrator decides whether to wait for it. This plan does not.
- W02a starts then. W02b's group W-A needs W02a's group A pushed. Its group W-B needs W02a's group D pushed.

**Push points (W02a).** After group A (Task 1: `wispAutonomy.ts`, `wispTrust.ts`, `index.ts`). After group D (Task 10: `wispAutonomy.ts` again, and the two web parser files).

**Merge order.** #12978, then W02a, then W02b. Against an API without W02a, the trust section gets a 404 and shows its error state, and cards carry no `verification`. Ship both in one release.

**PARALLEL GROUPS**
- Two tasks share a group only if their file lists are disjoint (tests and registries included) and neither consumes the other's output.
- Concurrent subagents never `git commit`. The session commits once per group, after every member passes, and runs the groups in order.
- A migration task (2, 3) never shares a group with another task that runs integration suites. Integration runs apply the worktree's migration files, so a half-written migration would be applied and recorded.
- `parkedFanout.contract.test.ts` is edited only by the task whose new file it discovers. If a second task's file is also discovered, the session adds that line at the group commit.

W02a:

| Group | Tasks | Why the tasks are disjoint and independent |
|---|---|---|
| A | 1 ∥ 4 | Shared types vs `services/wisp/effectIdentity.ts` and its tests. Task 4 uses nothing from Task 1. No migration. **Push after commit** (unblocks W-A). |
| B | 2 alone | Migration (three files). |
| C | 3 alone | Migration. It shares `tenantExportPolicyRegistry.ts` with Task 2. |
| D | 5 ∥ 9 ∥ 10 | `intentService.ts`, `closedProposal.ts`, `wispEffectGuard.ts`; `graduationService.ts`; `concerns.ts` and the web parser. 5 needs 2 and 4; 9 needs 1; 10 needs 1. **Push after commit** (unblocks W-B). |
| E | 6 ∥ (7 + 8) | `assessmentFinalizer.ts` vs `intentReleaseWorker.ts` and `fixWatch.ts`. 7 and 8 run as one subagent because both edit `intentReleaseWorker.ts`. 6 needs 5; 7 needs 2; 8 needs 3. |
| F | 11 ∥ 12 | The trust service and route vs one new race suite. 11 needs 3, 9, 10; 12 needs 5–8. Neither adds a migration. |
| G | 13 alone | — |

W02b:

| Group | Tasks | Why the tasks are disjoint and independent |
|---|---|---|
| W-A | 15a (parser) | `lib/wispTrustReport.ts` and its test. Needs W02a group A. |
| W-B | 14 ∥ 15b ∥ 16 | Panel and `en/ai.json`; trust section, Impact mount and `en/settings.json`; the 7 non-`en` locale files of both namespaces. 14 needs W02a group D. 15b needs 15a. 16 needs only the key names fixed in the Interfaces of Tasks 14 and 15. |
| W-C | 17 alone | Whole-wave verification and the browser pass. |

**Sonnet (with an Opus reviewer).**
- Task 15a, `parseWispTrustReport` (a pure parser).
- Task 16, the locale fan-out (copy only).
- Everything else stays on Opus. Tasks 2–8 touch migrations, the new table's tenancy, the intent creation transaction, the release worker or the evidence ledger. Task 9 is evidence. Task 10 is the wire contract. Task 11 is a privileged route. Tasks 14 and 15b gate a privileged action and carry the card and report text.

**Migration slots (W02a).**

| File | Task | Contents |
|---|---|---|
| `2027-02-02-130000-action-intents-wisp-effect-identity.sql` | 2 | Four nullable columns, five CHECKs `NOT VALID`, deny-list redefinition, `SET LOCAL lock_timeout = '5s'` |
| `2027-02-02-130100-validate-action-intents-wisp-effect-checks.sql` | 2 | `VALIDATE CONSTRAINT` for the five |
| `2027-02-02-130200-action-intents-wisp-effect-idx.sql` | 2 | `-- @no-transaction`; `CREATE INDEX CONCURRENTLY IF NOT EXISTS action_intents_wisp_effect_idx` |
| `2027-02-02-130300-wisp-operation-suspensions.sql` | 3 | Table, CHECKs, FK, RLS, guard trigger |

Names are in commit order, because the migration-naming hook refuses a file that sorts before one already committed (wave 1 hit this). The newest migration on `main` on 2026-12-01 is `2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql`. Re-check at session start and at Task 13 Step 1. If a newer one has landed, rename only these four unshipped files forward, keep their order, and re-run Tasks 2 and 3.

**Task 13 / Task 17 split.**
- **W02a, before its PR:** Task 13 on its own branch, including the web typecheck (Task 10 changes a shared type and a web parser).
- **W02b (lands last) owns whole-wave verification** (Task 17), on its branch rebased on `main` with #12978 and W02a merged: the shared-copy diff is empty; typecheck, lint and the three unit suites pass on the combined tree; CI on its head is green, the integration job included; the browser pass; and each Acceptance item mapped to the merged test that proves it.

**PR bodies.**
- **W02a:** the closing line for its sub-issue (12970), per the feature-lifecycle skill, and `Part of #12956`. The rolling-deploy note (Task 13). The integration-job note. The four migration names and their locks. The D6 re-check list. No settings rule 9 block: W02 adds no setting.
- **W02b:** the closing line for its own sub-issue and `Part of #12956`. The browser-pass results. A statement that covers both parts.
- Neither PR carries a closing line for the feature issue (12956).

---

### Task 1: Shared vocabulary

**Files:**
- Modify: `packages/shared/src/types/wispAutonomy.ts`, `packages/shared/src/types/wispAutonomy.test.ts`, `packages/shared/src/types/index.ts`
- Create: `packages/shared/src/types/wispTrust.ts`, `packages/shared/src/types/wispTrust.test.ts`

**Interfaces:**
- Produces, in `wispAutonomy.ts`:
  - `PROPOSAL_VERIFICATION_STATES = ['checking', 'held', 'did_not_hold', 'unknown', 'not_checked'] as const`, `type ProposalVerification`;
  - `WISP_WATCHABLE_OP_KEYS = ['manage_services:restart'] as const`, `isWispWatchableOpKey(opKey: string): boolean`;
  - `deriveProposalVerification(i: { state: ConcernProposalState; watchState: string | null; watchable: boolean; hasSubject: boolean }): ProposalVerification | null`;
  - `WISP_OPERATION_SUSPENSION_REASONS = ['attempted_failure', 'recurred'] as const`, `type WispOperationSuspensionReason`.
- Produces, in `wispTrust.ts` (wave map C10):
  - `WISP_ASSESSMENT_BLOCKED_REASONS = ['not_policy_decidable', 'needs_partner_baseline', 'has_failures', 'below_assessment_threshold', 'too_recent'] as const`, `type WispAssessmentBlockedReason`;
  - `interface WispTrustCounts`, `interface WispOperationSuspensionDto`, `interface WispTrustOperationRow`, `interface WispTrustReportDto` (shapes in C10);
  - `WISP_TRUST_MAX_OPERATIONS = 50`.

`deriveProposalVerification` rule (C8):
- `state !== 'done'` → `null`.
- `watchState` `pending` or `watching` → `checking`; `held_qualified` → `held`; `recurred` → `did_not_hold`; `inconclusive` or `cancelled` → `unknown`; any other non-null value → `unknown`.
- No watch: `watchable && hasSubject` → `unknown` (a watch should have existed); otherwise `not_checked`.

- [ ] **Step 1: Write the failing tests**

```ts
// wispAutonomy.test.ts
it.each([
  ['pending', 'checking'], ['watching', 'checking'], ['held_qualified', 'held'],
  ['recurred', 'did_not_hold'], ['inconclusive', 'unknown'], ['cancelled', 'unknown'], ['teleported', 'unknown'],
])('a done proposal whose watch is %s reads %s', (watchState, v) => {
  expect(deriveProposalVerification({ state: 'done', watchState, watchable: true, hasSubject: true })).toBe(v);
});
it('a done proposal with no watch reads unknown only when a watch was due', () => {
  expect(deriveProposalVerification({ state: 'done', watchState: null, watchable: true, hasSubject: true })).toBe('unknown');
  expect(deriveProposalVerification({ state: 'done', watchState: null, watchable: true, hasSubject: false })).toBe('not_checked');
  expect(deriveProposalVerification({ state: 'done', watchState: null, watchable: false, hasSubject: false })).toBe('not_checked');
});
it.each(CONCERN_PROPOSAL_STATES.filter((s) => s !== 'done'))('%s carries no verification', (state) => {
  expect(deriveProposalVerification({ state, watchState: 'held_qualified', watchable: true, hasSubject: true })).toBeNull();
});
it('watches only the pilot', () => {
  expect([...WISP_WATCHABLE_OP_KEYS]).toEqual(['manage_services:restart']);
  expect(isWispWatchableOpKey('manage_services:stop')).toBe(false);
});

// wispTrust.test.ts
it('names the assessment bar reason and caps the operations', () => {
  expect(WISP_ASSESSMENT_BLOCKED_REASONS).toContain('below_assessment_threshold');
  expect(WISP_TRUST_MAX_OPERATIONS).toBe(50);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/shared && npx vitest run src/types/wispAutonomy.test.ts src/types/wispTrust.test.ts`
Expected: FAIL, `deriveProposalVerification` is not exported and `wispTrust` does not exist.

- [ ] **Step 3: Implement.** Export `wispTrust.ts` from `index.ts` beside `./wispAutonomy`.

- [ ] **Step 4: Run tests to verify they pass.** The Step 2 command. Expected: PASS.

- [ ] **Step 5: Commit** (group A, with Task 4)

```bash
git add packages/shared/src/types/wispAutonomy.ts packages/shared/src/types/wispAutonomy.test.ts packages/shared/src/types/wispTrust.ts packages/shared/src/types/wispTrust.test.ts packages/shared/src/types/index.ts
git commit -m "feat(shared): proposal verification states, the watchable pilot and the Wisp trust report types (#12956)"
```

---

### Task 2: Migration — the effect identity on `action_intents`

**Files:**
- Create: the three files `2027-02-02-130000-…`, `130100-…`, `130200-…` (Migration slots)
- Modify: `apps/api/src/db/schema/actionIntents.ts` (four columns after `assessmentAutonomyReason`, `:244-245`), `apps/api/src/services/tenantExportPolicyRegistry.ts` (the `action_intents` entry: four columns → `included`)
- Test: `apps/api/src/db/migration-action-intents.test.ts` (hand-written deny-list), `apps/api/src/__tests__/integration/remediationTriggerCheck.integration.test.ts` (add the effect-identity cases; it already seeds Wisp rows), `apps/api/src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts`

**Interfaces:**
- Produces Drizzle columns `wispEffectKey: text('wisp_effect_key')`, `wispSubjectKind: text('wisp_subject_kind').$type<'service_down'>()`, `wispSubjectKey: text('wisp_subject_key')`, `wispEpisodeStartedAt: timestamp('wisp_episode_started_at', { withTimezone: true })`.
- Constraints:
  - `action_intents_wisp_effect_origin_chk`: `wisp_effect_key IS NULL OR trigger_kind = 'wisp_assessment'`;
  - `action_intents_wisp_effect_key_chk`: `wisp_effect_key IS NULL OR char_length(wisp_effect_key) BETWEEN 1 AND 200`;
  - `action_intents_wisp_subject_shape_chk`: `(wisp_subject_kind IS NULL) = (wisp_subject_key IS NULL) AND (wisp_subject_kind IS NULL) = (wisp_episode_started_at IS NULL) AND (wisp_subject_kind IS NULL OR wisp_effect_key IS NOT NULL)`;
  - `action_intents_wisp_subject_kind_chk`: `wisp_subject_kind IS NULL OR wisp_subject_kind IN ('service_down')`;
  - `action_intents_wisp_subject_key_chk`: `wisp_subject_key IS NULL OR char_length(wisp_subject_key) BETWEEN 1 AND 200`.
- Index `action_intents_wisp_effect_idx ON action_intents (org_id, scope_device_id, wisp_effect_key) WHERE wisp_effect_key IS NOT NULL`, declared in SQL only (precedent `2027-01-02-190000-action-intents-live-origin-idx.sql:14-16`).
- **No CHECK ties the key to `scope_device_id`.** That column is `ON DELETE SET NULL` (`actionIntents.ts:270`); a CHECK on it would make deleting a device fail on the FK's own update.

SQL contents:
- `130000`, in order: system scope; `SET LOCAL lock_timeout = '5s'`; one `ALTER TABLE action_intents` with the four `ADD COLUMN IF NOT EXISTS` (nullable, no default: catalog-only); one `ALTER TABLE` that drops and re-adds the five CHECKs `NOT VALID`; `CREATE OR REPLACE FUNCTION action_intents_block_content_update()` copied verbatim from `2027-02-02-120000-wisp-assessment-trigger-kind.sql:98-145` plus four `OR NEW.<col> IS DISTINCT FROM OLD.<col>` lines, with the `RAISE` text byte-identical (`src/testUtils/actionIntentsTriggerDenyList.ts` anchors on it). Header comment: what each column is for (wave map C7), the lock taken (`ACCESS EXCLUSIVE`, catalog-only, bounded by `lock_timeout`), no rows written.
- `130100`: system scope; `VALIDATE CONSTRAINT` for each of the five. Lock: `SHARE UPDATE EXCLUSIVE`, does not block writers; no `lock_timeout` (precedent `120300`).
- `130200`: first line `-- @no-transaction`. `CREATE INDEX CONCURRENTLY IF NOT EXISTS …`, then the invalid-index `DO` block of `2027-01-30-100500-audit-logs-partner-abuse-suspension-idx.sql`. Header: the build scans the whole table without blocking writes; no row written, so no scope line; recovery is `DROP INDEX CONCURRENTLY` and re-run.

- [ ] **Step 1: Write the failing tests**

Add the four names to the hand-written deny-list in `migration-action-intents.test.ts`. In `remediationTriggerCheck.integration.test.ts`:

```ts
it('stores an effect identity only on a Wisp row', async () => {
  await expect(insertIntent({ ...wispRow(), wispEffectKey: 'manage_services:restart|Spooler' })).resolves.toBeDefined();
  await expect(insertIntent({ triggerKind: 'alert', wispEffectKey: 'x' })).rejects.toThrow(/action_intents_wisp_effect_origin_chk/);
});
it('stores a subject whole or not at all, and only with a key', async () => {
  const at = new Date();
  await expect(insertIntent({ ...wispRow(), wispEffectKey: 'k', wispSubjectKind: 'service_down', wispSubjectKey: 'Spooler', wispEpisodeStartedAt: at })).resolves.toBeDefined();
  await expect(insertIntent({ ...wispRow(), wispEffectKey: 'k', wispSubjectKind: 'service_down', wispSubjectKey: null, wispEpisodeStartedAt: at })).rejects.toThrow(/action_intents_wisp_subject_shape_chk/);
  await expect(insertIntent({ ...wispRow(), wispEffectKey: null, wispSubjectKind: 'service_down', wispSubjectKey: 'S', wispEpisodeStartedAt: at })).rejects.toThrow(/action_intents_wisp_subject_shape_chk/);
  await expect(insertIntent({ ...wispRow(), wispEffectKey: 'k', wispSubjectKind: 'disk_pressure' as never, wispSubjectKey: 'C:', wispEpisodeStartedAt: at })).rejects.toThrow(/action_intents_wisp_subject_kind_chk/);
});
it('validates the five CHECKs and builds the index', async () => {
  const rows = await db.execute(sql`SELECT conname, convalidated FROM pg_constraint WHERE conname LIKE 'action_intents_wisp_%_chk'`);
  expect([...rows].map((r) => r.convalidated)).toEqual([true, true, true, true, true]);
  const idx = await db.execute(sql`SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'action_intents_wisp_effect_idx'`);
  expect([...idx][0]?.indisvalid).toBe(true);
});
it('a device can still be deleted under a Wisp row with an effect key', async () => {
  const { deviceId } = await insertIntent({ ...wispRow(), wispEffectKey: 'k' });
  await expect(deleteDevice(deviceId)).resolves.toBeDefined();
});
```

(`wispRow()` is the file's existing Wisp-row fixture, with `trigger_kind`, `assessment_autonomy` and its reason; add it if the file has none. `deleteDevice` deletes through the existing test helper.) `actionIntentsImmutabilityTrigger.integration.test.ts` derives one rejecting UPDATE per deny-listed column; add fixture values for the four new columns.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/db/migration-action-intents.test.ts`
Expected: FAIL, the deny-list lacks the four columns.
Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/remediationTriggerCheck.integration.test.ts`
Expected: FAIL, column `wisp_effect_key` does not exist.

- [ ] **Step 3: Write the three migrations, the Drizzle columns and the export classification**

- [ ] **Step 4: Run tests to verify they pass**

Run the two Step 2 commands, then:
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts src/__tests__/integration/actionIntentsTerminalStatusFinal.integration.test.ts`
- `cd apps/api && npx vitest run src/db/migrationRlsScope.test.ts src/db/autoMigrate.test.ts`
- `pnpm db:check-drift`

Expected: PASS; drift clean.

**Mutation control.** Remove the `wisp_effect_key` line from the redefined deny-list function and re-run the immutability suite: the `wisp_effect_key` case goes red. Restore.

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-02-130000-action-intents-wisp-effect-identity.sql apps/api/migrations/2027-02-02-130100-validate-action-intents-wisp-effect-checks.sql apps/api/migrations/2027-02-02-130200-action-intents-wisp-effect-idx.sql apps/api/src/db/schema/actionIntents.ts apps/api/src/services/tenantExportPolicyRegistry.ts apps/api/src/db/migration-action-intents.test.ts apps/api/src/__tests__/integration/remediationTriggerCheck.integration.test.ts apps/api/src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts
git commit -m "feat(api): immutable effect identity on Wisp proposals, with its CHECKs and index (#12956)"
```

---

### Task 3: Migration — `wisp_operation_suspensions`, its registrations and its store

**Files:**
- Create: `apps/api/migrations/2027-02-02-130300-wisp-operation-suspensions.sql`, `apps/api/src/db/schema/wispOperationSuspensions.ts`, `apps/api/src/services/wisp/operationSuspension.ts`, `apps/api/src/services/wisp/operationSuspension.test.ts`, `apps/api/src/__tests__/integration/wispOperationSuspensions.integration.test.ts`
- Modify: `apps/api/src/db/schema/index.ts` (export), `apps/api/src/services/tenantCascade.ts` (`CORE_ORG_CASCADE_DELETE_ORDER`, alphabetical among the `wisp_*` entries near `:1235`), `apps/api/src/services/orgMergeRegistry.ts` (`leave-for-erasure`, note below), `apps/api/src/services/tenantExportPolicyRegistry.ts` (every column `included`), `.github/scripts/integration-suites.txt` if the new integration file falls in no suite's `tests` glob

**Interfaces:**
- Table `wisp_operation_suspensions` (wave map C7):

| Column | Type |
|---|---|
| `org_id` | `uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE` |
| `op_key` | `text NOT NULL`, CHECK `char_length BETWEEN 1 AND 200` |
| `state` | `text NOT NULL DEFAULT 'suspended'`, CHECK `IN ('suspended','cleared')` |
| `suspended_reason` | `text NOT NULL`, CHECK `IN ('attempted_failure','recurred')` |
| `suspended_at` | `timestamptz NOT NULL DEFAULT now()` |
| `source_intent_id` | `uuid NULL` |
| `cleared_at` | `timestamptz NULL` |
| `cleared_by_user_id` | `uuid NULL REFERENCES users(id) ON DELETE SET NULL` |
| `clear_reason` | `text NULL`, CHECK `char_length <= 1000` |
| `updated_at` | `timestamptz NOT NULL DEFAULT now()` |

  - `PRIMARY KEY (org_id, op_key)`.
  - `wisp_operation_suspensions_cleared_shape_chk`: `(state = 'cleared') = (cleared_at IS NOT NULL)`.
  - `wisp_operation_suspensions_source_intent_fk`: `FOREIGN KEY (source_intent_id, org_id) REFERENCES action_intents(id, org_id) ON DELETE SET NULL (source_intent_id) DEFERRABLE INITIALLY IMMEDIATE`, added in a `DO` block guarded on `pg_constraint` (target index `action_intents_id_org_uq`). The column list keeps `org_id` (precedent: `ai_agent_op_evidence_run_org_fk`).
  - RLS: `ENABLE` + `FORCE`; `breeze_org_isolation_{select,insert,update,delete}` on `public.breeze_has_org_access(org_id)` (template `2026-10-01-100000-ai-agents-graduation-evidence.sql:48-62`).
  - `wisp_operation_suspensions_guard()` BEFORE INSERT OR UPDATE:
    - INSERT: `state` must be `'suspended'` and the three `cleared_*` columns NULL.
    - UPDATE: `org_id` and `op_key` never change.
    - `suspended → cleared` needs `cleared_by_user_id` and `cleared_at` NOT NULL and leaves `suspended_*` and `source_intent_id` unchanged. This is what makes "only a person clears it" hold in the database.
    - `cleared → suspended` only when `public.breeze_current_scope() = 'system'`, and resets the three `cleared_*` columns to NULL.
    - Same state: only `cleared_by_user_id → NULL` and `source_intent_id → NULL` (the two FK `SET NULL` actions) and `updated_at` may change.
- Registrations:
  - `CORE_ORG_CASCADE_DELETE_ORDER`: added. `topologicalCascadeOrder()` handles the FK direction; the edge is `SET NULL`.
  - `orgMergeRegistry.ts`: `wisp_operation_suspensions: { kind: 'leave-for-erasure', note: 'per-org brake state tied to intents that stay with the source org (action_intents disposition), like ai_agent_circuit_state; the survivor keeps its own brakes and the loser org has no Wisp grant after a merge' }`.
  - `CORE_TENANT_EXPORT_POLICY`: all ten columns `included` (precedent: `ai_agent_circuit_state`, `tenantExportPolicyRegistry.ts:84`, including a person's free-text reason).
  - RLS allowlist: none. Shape 1 is auto-discovered (`docs/agents/tenancy-rls.md`, shape table).
  - Device lists and org-move disposition: none. The table has no `device_id`.
  - `AUDIT_ADMIN_REQUIRED_TABLES`: none. Rows are deletable by the org cascade.
- Store (`apps/api/src/services/wisp/operationSuspension.ts`):

```ts
export type SuspensionExecutor = Pick<typeof db, 'select' | 'insert' | 'update' | 'execute'>;
/** One lock per (org, op): set, clear and W03's decide take it. */
export function wispSuspensionLockKey(orgId: string, opKey: string): string; // `wisp-suspension:${orgId}:${opKey}`
export async function lockWispSuspension(orgId: string, opKey: string, database: SuspensionExecutor): Promise<void>;
/** Inserts, or re-suspends a cleared row. A row already suspended keeps its first cause. Writes an audit row (system actor) only when newly suspended. */
export async function suspendWispOperation(
  input: { orgId: string; opKey: string; reason: WispOperationSuspensionReason; sourceIntentId: string | null },
  database: SuspensionExecutor,
): Promise<{ newlySuspended: boolean }>;
export async function readActiveWispSuspension(orgId: string, opKey: string, database?: SuspensionExecutor): Promise<WispOperationSuspensionRow | null>;
export async function listActiveWispSuspensions(orgId: string, database?: SuspensionExecutor): Promise<WispOperationSuspensionRow[]>;
/** A person's clear. Returns false when nothing was suspended. The caller writes the audit row in the same transaction. */
export async function clearWispOperationSuspension(
  input: { orgId: string; opKey: string; userId: string; reason: string },
  database: SuspensionExecutor,
): Promise<{ cleared: boolean }>;
```

  - Both writers call `pg_advisory_xact_lock(hashtextextended(wispSuspensionLockKey(...), 0))` first.
  - `suspendWispOperation` is `INSERT … ON CONFLICT (org_id, op_key) DO UPDATE SET state = 'suspended', … WHERE wisp_operation_suspensions.state = 'cleared' RETURNING`. A returned row is a new suspension.
  - Its audit row is `wisp.operation.suspended`, through `createAuditLogAsync` with `actorType: 'system'` (precedent `supervisedKeyDemote.ts:250-258`): it never rejects, so an audit outage cannot stop a brake. Identifiers only: `orgId`, `opKey`, `reason`, `sourceIntentId`.
  - The module imports nothing from `routes/**`, so `fixWatch.ts` can import it (`workerEntrypointClosure.contract.test.ts`).

- [ ] **Step 1: Write the failing tests**

```ts
// wispOperationSuspensions.integration.test.ts (real Postgres)
it('suspends once, keeps the first cause, and re-suspends after a clear', async () => {
  const { orgId, userId } = await seedOrgWithUser();
  expect(await system((tx) => suspendWispOperation({ orgId, opKey: K, reason: 'attempted_failure', sourceIntentId: null }, tx))).toEqual({ newlySuspended: true });
  expect(await system((tx) => suspendWispOperation({ orgId, opKey: K, reason: 'recurred', sourceIntentId: null }, tx))).toEqual({ newlySuspended: false });
  expect((await readActiveWispSuspension(orgId, K))?.suspendedReason).toBe('attempted_failure');
  expect(await system((tx) => clearWispOperationSuspension({ orgId, opKey: K, userId, reason: 'fixed the service account' }, tx))).toEqual({ cleared: true });
  expect(await readActiveWispSuspension(orgId, K)).toBeNull();
  expect(await system((tx) => suspendWispOperation({ orgId, opKey: K, reason: 'recurred', sourceIntentId: null }, tx))).toEqual({ newlySuspended: true });
});
it('refuses a clear without a person, and a re-suspend outside system scope', async () => {
  await expect(rawUpdate(`UPDATE wisp_operation_suspensions SET state = 'cleared', cleared_at = now() WHERE org_id = $1`, [orgId])).rejects.toThrow(/wisp_operation_suspensions_guard/);
  await expect(asOrgUser(orgId, `UPDATE wisp_operation_suspensions SET state = 'suspended', cleared_at = NULL, cleared_by_user_id = NULL, clear_reason = NULL WHERE org_id = $1`)).rejects.toThrow(/wisp_operation_suspensions_guard/);
});
it('is invisible and unwritable across orgs (breeze_app)', async () => {
  // insert as org A's context into org B's row → 42501; select as org B sees nothing of org A
});
it('keeps the brake when its source intent is deleted', async () => {
  // delete the intent row under system scope with triggers as the cascade does → source_intent_id NULL, state still 'suspended'
});
```

Unit (`operationSuspension.test.ts`): the lock key shape; the compiled SQL of `suspendWispOperation` takes the advisory lock before the insert and carries `WHERE … state = 'cleared'` on the update arm; the audit call happens only when newly suspended.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispOperationSuspensions.integration.test.ts`
Expected: FAIL, relation `wisp_operation_suspensions` does not exist.

- [ ] **Step 3: Write the migration, the Drizzle schema, the registrations and the store**

- [ ] **Step 4: Run tests to verify they pass**

Run:
- the Step 2 command and `cd apps/api && npx vitest run src/services/wisp/operationSuspension.test.ts`;
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/tenantCascade.integration.test.ts src/__tests__/integration/orgMergeRegistry.integration.test.ts src/__tests__/integration/tenant-export-policy.integration.test.ts src/__tests__/integration/tenantExportErasureRoundtrip.integration.test.ts src/__tests__/integration/rls-coverage.integration.test.ts`;
- `cd apps/api && npx vitest run src/services/orgMerge.test.ts src/db/migrationRlsScope.test.ts src/services/workerEntrypointClosure.contract.test.ts` (`orgMerge.test.ts` goes red only in the full run, so it is re-run in Task 13);
- `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`;
- `pnpm db:check-drift`.

Expected: PASS.

**Mutation controls.**
- Drop the `cleared_by_user_id IS NOT NULL` condition from the guard function: the "clear without a person" case goes red.
- Remove the table from `CORE_ORG_CASCADE_DELETE_ORDER`: `tenantCascade.integration.test.ts` goes red.

- [ ] **Step 5: Commit**

```bash
git add apps/api/migrations/2027-02-02-130300-wisp-operation-suspensions.sql apps/api/src/db/schema/wispOperationSuspensions.ts apps/api/src/db/schema/index.ts apps/api/src/services/wisp/operationSuspension.ts apps/api/src/services/wisp/operationSuspension.test.ts apps/api/src/__tests__/integration/wispOperationSuspensions.integration.test.ts apps/api/src/services/tenantCascade.ts apps/api/src/services/orgMergeRegistry.ts apps/api/src/services/tenantExportPolicyRegistry.ts .github/scripts/integration-suites.txt
git commit -m "feat(api): per-org Wisp operation suspension, cleared only by a person (#12956)"
```

---

### Task 4: The effect identity and the observed episode

**Files:**
- Create: `apps/api/src/services/wisp/effectIdentity.ts`, `apps/api/src/services/wisp/effectIdentity.test.ts`, `apps/api/src/__tests__/integration/wispEffectIdentity.integration.test.ts`
- Modify: `apps/api/src/__tests__/parkedFanout.contract.test.ts` (classify the new file: it joins `devices`)

**Interfaces:**

```ts
export interface WispObservedSubject { kind: 'service_down'; key: string; episodeStartedAt: Date }

/** `${opKey}|${serviceName}` for the pilot (exact name); `${opKey}|args:${argumentDigest}` otherwise; null when longer than 200. */
export function wispEffectKey(opKey: string, args: Record<string, unknown>, argumentDigest: string): string | null;

/** The pilot's subject when it is observed down now (D2); null for any other key, a missing or non-string serviceName, or no fresh down row. */
export async function observeWispSubject(
  input: { orgId: string; deviceId: string; opKey: string; args: Record<string, unknown>; now: Date },
  database: Pick<typeof db, 'execute'>,
): Promise<WispObservedSubject | null>;

/** True while no non-down row for the subject exists after `episodeStartedAt` (D2). */
export async function isWispEpisodeOngoing(
  input: { orgId: string; deviceId: string; subjectKey: string; episodeStartedAt: Date },
  database: Pick<typeof db, 'execute'>,
): Promise<boolean>;

/** True when the subject's newest row at or before `at` is down and within SWEEP_PROBE_FRESHNESS_MS of `at`. Task 7 uses it. */
export async function wasWispSubjectDownAt(
  input: { orgId: string; deviceId: string; subjectKey: string; at: Date },
  database: Pick<typeof db, 'execute'>,
): Promise<boolean>;
```

- Reuses `SERVICE_DOWN_STATUSES` and `SWEEP_PROBE_FRESHNESS_MS` from `sweepSubjectProbe.ts`. Never redeclares them.
- Every statement pins `r.org_id` and `d.org_id` and excludes `d.is_ephemeral`, as `probeServiceDown` does (`sweepSubjectProbe.ts:117-125`). The caller holds the DB context; the module opens none (same precondition as the probe, `:28-35`).
- Exact-name match only, so the index `(device_id, name, timestamp)` serves every statement.

- [ ] **Step 1: Write the failing tests**

```ts
// effectIdentity.test.ts
it('keys the pilot by its exact service name and everything else by its arguments', () => {
  expect(wispEffectKey('manage_services:restart', { action: 'restart', deviceId: D, serviceName: 'Spooler' }, 'd'.repeat(64))).toBe('manage_services:restart|Spooler');
  expect(wispEffectKey('manage_services:restart', { action: 'restart', deviceId: D, serviceName: 'spooler' }, 'd'.repeat(64))).toBe('manage_services:restart|spooler');
  expect(wispEffectKey('manage_patches:install', { action: 'install' }, 'a'.repeat(64))).toBe(`manage_patches:install|args:${'a'.repeat(64)}`);
  expect(wispEffectKey('manage_services:restart', { serviceName: 'x'.repeat(300) }, 'd'.repeat(64))).toBeNull();
});
it('pins the org on both sides and excludes ephemeral devices in every statement', () => {
  // compile each statement through the test's db stub and assert the SQL text, as sweepSubjectProbe.test.ts does
});

// wispEffectIdentity.integration.test.ts (seeded service_process_check_results rows)
it('observes the episode from the first down row after the last running one', async () => {
  await checks(D, 'Spooler', [['running', -50], ['stopped', -40], ['stopped', -20], ['stopped', -5]]); // minutes from now
  expect(await observe(D, 'Spooler')).toEqual({ kind: 'service_down', key: 'Spooler', episodeStartedAt: minutesAgo(40) });
});
it('observes nothing when the newest row is running, stale, another org or a different case', async () => {
  await checks(D, 'Spooler', [['stopped', -40], ['running', -5]]);
  expect(await observe(D, 'Spooler')).toBeNull();
  await checks(D2, 'Spooler', [['stopped', -45]]);                 // older than 30 minutes
  expect(await observe(D2, 'Spooler')).toBeNull();
  expect(await observe(D, 'spooler')).toBeNull();
  expect(await observe(D_OTHER_ORG, 'Spooler', { orgId: ORG_A })).toBeNull();
});
it('an episode stays the same until a non-down row appears after its start', async () => {
  await checks(D, 'Spooler', [['stopped', -40]]);
  expect(await ongoing(D, 'Spooler', minutesAgo(40))).toBe(true);
  await checks(D, 'Spooler', [['running', -1]]);
  expect(await ongoing(D, 'Spooler', minutesAgo(40))).toBe(false);
});
it('tells whether the subject was down when a fix started', async () => {
  await checks(D, 'Spooler', [['stopped', -40], ['running', -10]]);
  expect(await downAt(D, 'Spooler', minutesAgo(20))).toBe(true);
  expect(await downAt(D, 'Spooler', minutesAgo(5))).toBe(false);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/wisp/effectIdentity.test.ts` and `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispEffectIdentity.integration.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass.** The Step 2 commands, then `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/services/aiAgents/sweepSubjectProbe.test.ts`. Expected: PASS.

**Mutation control.** Drop the `d.is_ephemeral = false` predicate: the compiled-SQL case goes red.

- [ ] **Step 5: Commit** (group A, with Task 1)

```bash
git add apps/api/src/services/wisp/effectIdentity.ts apps/api/src/services/wisp/effectIdentity.test.ts apps/api/src/__tests__/integration/wispEffectIdentity.integration.test.ts apps/api/src/__tests__/parkedFanout.contract.test.ts
git commit -m "feat(api): the Wisp effect key and the system-observed service_down episode (#12956)"
```

---

### Task 5: The effect guard in both Wisp creation paths

**Files:**
- Create: `apps/api/src/services/actionIntents/wispEffectGuard.ts`, `apps/api/src/services/actionIntents/wispEffectGuard.test.ts`, `apps/api/src/__tests__/integration/wispEffectGuard.integration.test.ts`
- Modify: `apps/api/src/services/actionIntents/intentService.ts` (the Wisp branch before the insert, near `:3239`; `ActionIntentSnapshot` at `:486`), `apps/api/src/services/actionIntents/closedProposal.ts` (`recordRefusedProposal`, `:227`), `apps/api/src/services/actionIntents/intentService.test.ts`, `apps/api/src/services/actionIntents/closedProposal.test.ts`

**Interfaces:**
- Consumes: Task 2's columns, Task 4's functions, Task 1's `deriveProposalVerification` and `isWispWatchableOpKey`.

```ts
// wispEffectGuard.ts
export const WISP_EFFECT_GUARD_WINDOW_MS = 24 * 60 * 60 * 1000; // owner question 1
export interface WispEffectIdentity { orgId: string; deviceId: string; effectKey: string; subject: WispObservedSubject | null }
export function wispEffectLockKey(id: Pick<WispEffectIdentity, 'orgId' | 'deviceId' | 'effectKey'>): string; // `wisp-effect:${orgId}:${deviceId}:${effectKey}`
export async function lockWispEffect(id: WispEffectIdentity, database: GuardExecutor): Promise<void>;
export type WispEffectHold = { intentId: string; why: 'live' | 'recent' | 'unresolved' };
export async function findWispEffectHolder(
  id: WispEffectIdentity,
  opts: { now: Date; self: { runId: string; idempotencyKey: string } },
  database: GuardExecutor,
): Promise<WispEffectHold | null>;
```

- `ActionIntentSnapshot` gains `effectGuardedBy?: string`: set when the call stored nothing because a holder exists. The snapshot returned is the holder's, read in the same transaction.

**The holding rule** (wave map C7, as rewritten by this branch). Candidates are Wisp rows in the org on the same `scope_device_id` with the same effect key, excluding the caller's own `(run, idempotency_key)`:
1. **Live** (`pending_approval`, `approved`, `executing`): holds, whatever its episode. A pending card already proposes this exact effect, and approving two would repeat it.
2. **Dispatched** (`executed_at IS NOT NULL`, terminal): holds when it is the **same episode** (it has no subject, or `isWispEpisodeOngoing` for its subject) **and** either `status_changed_at` is within `WISP_EFFECT_GUARD_WINDOW_MS` of `now` (`recent`) or `deriveProposalVerification` reads `checking` or `unknown` (`unresolved`).
3. **Ended without dispatch** (closed, rejected, expired, cancelled, `failed` with no `executed_at`, including a release revocation): never holds.
4. **Legacy arm** (D1, D6): rows with `wisp_effect_key IS NULL` on the same device are candidates too. Their key is computed with `wispEffectKey` from `action_name`, `arguments` and `argument_digest`, and their episode is treated as unobserved.

Reads go through `action_intents_wisp_effect_idx` (keyed rows) and `action_intents_scope_device_idx` (legacy rows), left-joined to `ai_agent_fix_watches` on `intent_id` and `org_id`.

**`createActionIntent`** (only with `wispAssessment`, a scope device and a non-null effect key), inside the creation transaction, after the argument and effect digests are computed and before the insert:
1. `effectKey = wispEffectKey(canonicalPolicyKey(...), input.input, argumentDigest)`; `subject = observeWispSubject(...)` (both written to the row).
2. `lockWispEffect`, then `findWispEffectHolder`.
3. A holder → return its snapshot with `effectGuardedBy` set. Nothing is inserted; no fan-out, outbox, reservation or audit.
4. No holder → the W01 insert, with the four columns.

The lock is taken at every level, Record only included: a Record-only proposal also creates no row while a holder exists. A guard step that throws is a fault (`fanout_failed` wrapping, C1b): nothing is stored.

**`recordRefusedProposal`:** when `input.target` is non-null and the effect key is computable, it takes the same lock and runs the same check before its insert. A holder → it inserts nothing and returns `{ id: holder.intentId, replayed: true, effectGuardedBy: holder.intentId }`. A refusal with `target: null` (every refusal raised before C5 runs) is stored as today. Refused rows store no effect key, so they never hold.

- [ ] **Step 1: Write the failing tests**

Integration (`wispEffectGuard.integration.test.ts`), each case through the real `createActionIntent` with a seeded granted assessment run (reuse `wispAssessmentProposal.integration.test.ts`'s fixture):

```ts
it('a second Ask proposal of a live effect stores nothing and returns the holder', async () => {
  const first = await propose(RUN_A, 0, restart('Spooler'));
  const second = await propose(RUN_B, 0, restart('Spooler'));        // another run, another grant
  expect(second.effectGuardedBy).toBe(first.id);
  expect(await wispRowCount(ORG)).toBe(1);
});
it('a Record-only proposal is guarded by a live card, and does not itself hold', async () => {
  const card = await propose(RUN_A, 0, restart('Spooler'));
  expect((await propose(RUN_RO, 0, restart('Spooler'), 'record_only')).effectGuardedBy).toBe(card.id);
  await reject(card.id);
  const closed = await propose(RUN_RO2, 0, restart('Spooler'), 'record_only');
  expect(closed.effectGuardedBy).toBeUndefined();
  expect((await propose(RUN_C, 0, restart('Spooler'))).effectGuardedBy).toBeUndefined();
});
it.each(['rejected', 'expired', 'cancelled', 'failed_before_dispatch'])('an intent that ended %s does not hold', async (end) => {
  const first = await propose(RUN_A, 0, restart('Spooler'));
  await endWithoutDispatch(first.id, end);
  expect((await propose(RUN_B, 0, restart('Spooler'))).effectGuardedBy).toBeUndefined();
});
it('a dispatched fix holds inside the window and releases after it', async () => {
  const first = await completeDispatched(await propose(RUN_A, 0, manageOther()), { statusChangedAt: hoursAgo(2) });
  expect((await propose(RUN_B, 0, manageOther())).effectGuardedBy).toBe(first.id);
  await setStatusChangedAt(first.id, hoursAgo(25));                    // triggers off, test-only
  expect((await propose(RUN_C, 0, manageOther())).effectGuardedBy).toBeUndefined();
});
it('an unknown verdict holds for its episode past the window, and releases when the service is seen up', async () => {
  await checks(D, 'Spooler', [['stopped', -40]]);
  const first = await completeDispatched(await propose(RUN_A, 0, restart('Spooler')), { statusChangedAt: hoursAgo(30) });
  await seedWatch(first.id, 'inconclusive');
  expect((await propose(RUN_B, 0, restart('Spooler'))).effectGuardedBy).toBe(first.id);
  await checks(D, 'Spooler', [['running', -1]]);
  expect((await propose(RUN_C, 0, restart('Spooler'))).effectGuardedBy).toBeUndefined();
});
it('a different device, service or org never matches', async () => { /* three cases */ });
it('the same proposal replayed returns its own row, not a guard hit', async () => {
  const first = await propose(RUN_A, 0, restart('Spooler'));
  const again = await propose(RUN_A, 0, restart('Spooler'));
  expect(again.id).toBe(first.id);
  expect(again.effectGuardedBy).toBeUndefined();
});
it('stamps the identity on the row it inserts', async () => {
  await checks(D, 'Spooler', [['stopped', -10]]);
  const row = await readIntent((await propose(RUN_A, 0, restart('Spooler'))).id);
  expect(row).toMatchObject({ wispEffectKey: 'manage_services:restart|Spooler', wispSubjectKind: 'service_down', wispSubjectKey: 'Spooler' });
});
it('a legacy Wisp row with no effect key still holds', async () => {
  const legacy = await insertLegacyWispCard(D, restart('Spooler'));    // a W01-shaped row: wisp_effect_key NULL
  expect((await propose(RUN_B, 0, restart('Spooler'))).effectGuardedBy).toBe(legacy.id);
});
it('a create-time refusal with a resolved target is guarded; an early refusal is not', async () => {
  const card = await propose(RUN_A, 0, restart('Spooler'));
  expect((await refuseWithTarget(RUN_B, 0, restart('Spooler'), 'effect_unpinnable')).effectGuardedBy).toBe(card.id);
  expect((await refuseWithoutTarget(RUN_B, 1, 'unknown_arguments')).effectGuardedBy).toBeUndefined();
});
```

Unit (`wispEffectGuard.test.ts`): the lock key shape; the lock statement runs before the holder query (call order on a stub); the holding rule as a table over `(status, executedAt, statusChangedAt, watchState, subject, ongoing)`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispEffectGuard.integration.test.ts`
Expected: FAIL, the second proposal inserts a second row (`wispRowCount` is 2).

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass**

Run:
- the Step 2 command and `cd apps/api && npx vitest run src/services/actionIntents/wispEffectGuard.test.ts src/services/actionIntents/intentService.test.ts src/services/actionIntents/closedProposal.test.ts src/services/actionIntents/actionIntentStatusWriters.contract.test.ts`;
- `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispAssessmentProposal.integration.test.ts src/__tests__/integration/closedProposalInert.integration.test.ts src/__tests__/integration/agentIntentLifecycle.integration.test.ts`.

Expected: PASS. W01's suites stay green: no W01 case proposes the same effect twice on one device. If one does, give its second proposal a different service name rather than weakening the guard.

**Mutation controls.**
- Make `findWispEffectHolder` return `null`: "a second Ask proposal…" goes red.
- Drop the `executed_at IS NOT NULL` condition from rule 2: the `failed_before_dispatch` case goes red.
- Drop the `unresolved` branch: the unknown-verdict case goes red.
- Remove the lock call: the concurrent case in Task 12 goes red (recorded there).

- [ ] **Step 5: Commit** (group D)

```bash
git add apps/api/src/services/actionIntents/wispEffectGuard.ts apps/api/src/services/actionIntents/wispEffectGuard.test.ts apps/api/src/__tests__/integration/wispEffectGuard.integration.test.ts apps/api/src/services/actionIntents/intentService.ts apps/api/src/services/actionIntents/intentService.test.ts apps/api/src/services/actionIntents/closedProposal.ts apps/api/src/services/actionIntents/closedProposal.test.ts
git commit -m "feat(api): one Wisp proposal per effect, across runs and grants (#12956)"
```

---

### Task 6: The finalizer links a guarded proposal to its holder

**Files:**
- Modify: `apps/api/src/services/aiAgents/assessmentFinalizer.ts` (`applyProposal`, `:327-475`; the `refuse` helper, `:359-376`)
- Test: `apps/api/src/services/aiAgents/runFinalizers.assessment.test.ts`, `apps/api/src/__tests__/integration/wispAssessmentProposal.integration.test.ts`

**Interfaces:**
- On `effectGuardedBy` from either writer: no row was stored, `ap.skipped.push('effect_guarded')` (beside `propose_overflow` in `outcome.assessmentSkipped`), the concern links to the holder, and the holder is **not** pushed to `intentIds` even when it is pending (it was not created by this run).
- **Open ruling 2 (today, option A):** the guard hit replaces the concern's raw link like any newer proposal. Under option B, `link` would skip replacing a link whose intent is `pending_approval`; only the test named below would change.

- [ ] **Step 1: Write the failing tests**

```ts
it('a guarded proposal counts as skipped and links its concern to the holder', async () => {
  h.createActionIntent.mockResolvedValueOnce(snapshot({ id: HOLDER, status: 'pending_approval', effectGuardedBy: HOLDER }));
  const out = await finalize(runWith([proposal({ concernId: C1 })]));
  expect(out.assessmentSkipped).toContain('effect_guarded');
  expect(h.updateConcern).toHaveBeenCalledWith(C1, { evidence: expect.objectContaining({ approvalIntentId: HOLDER }) });
  expect(out.intentIds).not.toContain(HOLDER);
});
it('open ruling 2 (A): a guard hit replaces a link to another pending card', async () => { /* concern already links to a different pending card → replaced by HOLDER */ });
it('a refusal that the guard absorbed is skipped, not stored', async () => { /* recordRefusedProposal returns effectGuardedBy → skipped, linked */ });
```

Integration: two runs of two grants in one org propose the same restart; both concerns link to the first card; the second run's outcome lists `effect_guarded`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/aiAgents/runFinalizers.assessment.test.ts -t "guard"`
Expected: FAIL, `assessmentSkipped` lacks `effect_guarded`.

- [ ] **Step 3: Implement.** Update the file header (`:19`) to name the guard.

- [ ] **Step 4: Run tests to verify they pass.** The Step 2 command without `-t`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispAssessmentProposal.integration.test.ts`. Expected: PASS.

**Mutation control.** Push the holder into `intentIds`: the first case goes red (a second run would announce a card it did not create).

- [ ] **Step 5: Commit** (group E)

```bash
git add apps/api/src/services/aiAgents/assessmentFinalizer.ts apps/api/src/services/aiAgents/runFinalizers.assessment.test.ts apps/api/src/__tests__/integration/wispAssessmentProposal.integration.test.ts
git commit -m "feat(ai): a guarded Wisp proposal links its concern to the fix already in flight (#12956)"
```

---

### Task 7: The Wisp fix-watch for the pilot

Runs as one subagent with Task 8 (both edit `intentReleaseWorker.ts`).

**Files:**
- Modify: `apps/api/src/jobs/intentReleaseWorker.ts` (the Wisp arm, `:682-693`). The arm reads the subject columns and `execution_started_at` from the `intent` row it is already given (`watchReleasedIntent(intent, anchor)`, `:625-628`); inferred that this row is a full `select()` of `action_intents`, so check the caller at `:1861-1867` and re-read the row if it is not
- Test: `apps/api/src/jobs/intentReleaseWorker.test.ts`, `apps/api/src/__tests__/integration/aiAgentOpEvidence.integration.test.ts`, new `apps/api/src/__tests__/integration/wispFixWatch.integration.test.ts`

**Interfaces:**
- The arm replaces W01's `return null` (C1c). For `anchor.triggerKind === 'wisp_assessment'` it opens a watch only when **all** hold:
  1. `isWispWatchableOpKey(anchor.opKey)`;
  2. the intent has a subject (`wisp_subject_kind`, `wisp_subject_key`) and `anchor.scopeDeviceId`;
  3. `wasWispSubjectDownAt({ …, at: intent.executionStartedAt ?? intent.executedAt })`: the service was still down when the fix started.
- Then `createSweepFixWatchRow({ intentId, orgId, runId, agentId, deviceId: scopeDeviceId, subjectKind, subjectKey, opKey }, tx)` (`fixWatch.ts:401`). It writes `source_kind = 'intent'`, so verdict evidence lands in `policy_key`.
- In every other case, and when creation returns `null`, the arm returns `null` and writes no evidence. **It never falls through to the unconditional credit.**
- The returned watch id is enqueued after commit by the existing code (`:1861-1906`). Task 7 changes neither watch phase; Task 8 adds the suspension to phase 2.

- [ ] **Step 1: Write the failing tests**

```ts
// intentReleaseWorker.test.ts
it('opens a subject watch for a Wisp restart whose service was down when it ran', async () => {
  h.wasWispSubjectDownAt.mockResolvedValue(true);
  const id = await runWatchReleasedIntent(wispIntent({ subject: ['service_down', 'Spooler'] }), anchor({ triggerKind: 'wisp_assessment', opKey: 'manage_services:restart', scopeDeviceId: D }));
  expect(h.createSweepFixWatchRow).toHaveBeenCalledWith(expect.objectContaining({ subjectKind: 'service_down', subjectKey: 'Spooler', deviceId: D }), expect.anything());
  expect(id).toBe(WATCH);
});
it.each([
  ['a key that is not watchable', { opKey: 'manage_services:stop' }],
  ['no observed subject', { subject: null }],
  ['the service already back up when the fix ran', { downAtStart: false }],
  ['watch creation returning null', { createReturns: null }],
])('credits nothing for %s', async (_, v) => {
  expect(await runWispCase(v)).toBeNull();
  expect(h.insertOpEvidence).not.toHaveBeenCalled();
});
```

Integration (`wispFixWatch.integration.test.ts`, real Postgres, seeded check rows, `checkFixWatchPhase1/2` called directly):
- **Held:** down before, running after → `held_qualified`, one `verified` row for the watch.
- **Did not hold:** running at phase 1, stopped at phase 2 → `recurred`, one `recurred` row.
- **Lost telemetry:** no rows after the fix; phase 1 past `RECOVERY_TIMEOUT_HOURS` (clock moved) → `inconclusive`, **zero** evidence rows for the watch.
- **Healthy service restarted:** a proposal with no subject, completed → no watch row, no `verified` row.

`aiAgentOpEvidence.integration.test.ts`: W01's "released Wisp intent writes no verified row" case stays and now also asserts no watch exists for a subject-less Wisp intent.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/jobs/intentReleaseWorker.test.ts -t "Wisp"`
Expected: FAIL, `createSweepFixWatchRow` is never called for a Wisp intent.

- [ ] **Step 3: Implement.** The comment on the arm names spec §4.5, §8 decision 7, and the two refusal conditions (no subject; not down when the fix started) with the false credit each prevents.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd apps/api && npx vitest run src/jobs/intentReleaseWorker.test.ts src/services/aiAgents/fixWatch.test.ts src/jobs/fixWatchWorker.test.ts`; `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispFixWatch.integration.test.ts src/__tests__/integration/aiAgentOpEvidence.integration.test.ts src/__tests__/integration/sweepIntentVerification.integration.test.ts`
Expected: PASS.

**Mutation controls.**
- Remove condition 2 (open a watch keyed on `arguments.serviceName` when there is no subject): the healthy-service case goes red (a `verified` row appears).
- Remove condition 3: add a unit case "service recovered before the fix" that goes red, then restore.
- Make the arm fall through to the unconditional credit: the lost-telemetry and every `credits nothing` case go red.

- [ ] **Step 5:** commit together with Task 8 (below).

---

### Task 8: Suspension on an attempted failure or a `recurred` verdict

**Files:**
- Modify: `apps/api/src/jobs/intentReleaseWorker.ts` (`recordIntentTerminalEvidence`, the `metric === 'failed'` block, `:563-577`), `apps/api/src/services/aiAgents/fixWatch.ts` (`checkFixWatchPhase2`, both `recurred` branches, `:1003-1013` and `:1047-1068`)
- Test: `apps/api/src/jobs/intentReleaseWorker.test.ts`, `apps/api/src/services/aiAgents/fixWatch.test.ts`, `apps/api/src/__tests__/integration/wispFixWatch.integration.test.ts`

**Interfaces:**
- **Attempted failure.** In the same savepoint as the `failed` row and the demote (`tx`), after the demote: when `anchor.triggerKind === 'wisp_assessment'`, `suspendWispOperation({ orgId, opKey: anchor.opKey, reason: 'attempted_failure', sourceIntentId: intent.id }, tx)`. The suspension commits with the `failed` row that justifies it, or neither does. A savepoint failure is captured and keeps the terminal state, as today (`:580-591`).
- **Recurred.** A new `suspendRecurredWispOperation(watch)` runs in **its own** savepoint after `demoteRecurredKeys`, inside the winning CAS transaction, and yields like the demote (`fixWatch.ts:694-777`): a failure is captured and the verdict stands. It reads the watch's intent (`id = watch.intentId AND org_id = watch.orgId`) and suspends only when its `trigger_kind` is `wisp_assessment`, for each colon key in `watch.opKeys`, sorted.
- **Never** on `inconclusive`, `held_qualified`, a timeout or a non-attempted failure.
- Not gated on promotion: the op need not be in any supervised list (§3.8).
- `fixWatch.ts` imports only `services/wisp/operationSuspension.ts`, which imports no route (`workerEntrypointClosure.contract.test.ts`).

- [ ] **Step 1: Write the failing tests**

```ts
// intentReleaseWorker.test.ts
it('an attempted failure of a Wisp intent suspends its operation in the evidence savepoint', async () => {
  await runTerminalize(wispIntent(), 'failed', { executedAt: new Date() });
  expect(h.suspendWispOperation).toHaveBeenCalledWith({ orgId: O, opKey: 'manage_services:restart', reason: 'attempted_failure', sourceIntentId: I }, h.savepointTx);
});
it('a failure before dispatch, or of another origin, suspends nothing', async () => { /* executedAt null; triggerKind 'alert' */ });

// fixWatch.test.ts
it('a recurred verdict on a Wisp watch suspends; on a sweep watch it does not', async () => { /* both subject branches */ });
it('an inconclusive verdict suspends nothing', async () => { /* unknown probe at phase 2 */ });
it('a failing suspension keeps the recurred verdict', async () => { /* suspend throws → CAS committed, captureException called */ });
```

Integration (`wispFixWatch.integration.test.ts`): a `recurred` Wisp watch leaves one `suspended` row with reason `recurred`. A never-promoted key is suspended (no org agent row holds it). Lost telemetry leaves no row.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/jobs/intentReleaseWorker.test.ts src/services/aiAgents/fixWatch.test.ts -t "suspend"`
Expected: FAIL, `suspendWispOperation` is never called.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass**

Run: the Task 7 Step 4 commands, plus `cd apps/api && npx vitest run src/services/workerEntrypointClosure.contract.test.ts src/services/aiAgents/supervisedKeyDemote.test.ts`.
Expected: PASS.

**Mutation controls.**
- Suspend on `inconclusive` too: the lost-telemetry integration case goes red.
- Gate the suspension on `revoked === true` from the demote: the never-promoted case goes red.

- [ ] **Step 5: Commit** (group E, Tasks 7 and 8 together)

```bash
git add apps/api/src/jobs/intentReleaseWorker.ts apps/api/src/jobs/intentReleaseWorker.test.ts apps/api/src/services/aiAgents/fixWatch.ts apps/api/src/services/aiAgents/fixWatch.test.ts apps/api/src/__tests__/integration/wispFixWatch.integration.test.ts apps/api/src/__tests__/integration/aiAgentOpEvidence.integration.test.ts
git commit -m "feat(ai): a fix-watch verifies Wisp restarts, and a failure or recurrence suspends the operation (#12956)"
```

---

### Task 9: Assessment-origin evidence in graduation

**Files:**
- Modify: `apps/api/src/services/aiAgents/graduationService.ts` (`sweepProvenance`, `:220-233`; new `wispProvenance` and assessment window select beside `WINDOW_SELECT`, `:245-253`; new exports)
- Test: `apps/api/src/services/aiAgents/graduationService.test.ts`, `apps/api/src/__tests__/integration/aiAgentOpEvidence.integration.test.ts`

**Interfaces:**
- `sweepProvenance` arm B gains an intent check: the watch's intent must be a `sweep_finding` intent (`EXISTS … action_intents i WHERE i.id = w.intent_id AND i.org_id = w.org_id AND i.trigger_kind = 'sweep_finding'`). Without it, a Wisp subject watch counts as sweep evidence (Review Focus 7). Every existing subject watch is a sweep watch, so today's counts do not change.
- `wispProvenance`, the same two arms keyed on `trigger_kind = 'wisp_assessment'` (arm A on the intent's own row; arm B through `w.intent_id`), with the same regex guards and org pins (`:214-218`).
- `ASSESSMENT_WINDOW_SELECT = { assessmentExecuted, assessmentVerified, assessmentFirstVerifiedAt, failed, recurred }`. A separate select: the shared `AiAgentGraduationWindow` and `WINDOW_SELECT` do not change, so the graduation panel and its DTO do not change.
- Exports:

```ts
export function assessmentPromoteBar(t: { promoteThreshold: number; sweepPromoteThreshold: number }): number; // max of the two
export function evaluateAssessmentEligibility(input: {
  opKey: string; window: AssessmentWindow; partnerCeilingKeys: string[];
  promoteThreshold: number; sweepPromoteThreshold: number; now: Date;
}): { eligible: boolean; blockedReason: WispAssessmentBlockedReason | null; bar: number };
export async function loadAssessmentGraduation(orgId: string, agentId: string): Promise<Array<{ opKey: string; window: AssessmentWindow; bar: number; blockedReason: WispAssessmentBlockedReason | null; promoted: boolean }>>;
```

- `evaluateAssessmentEligibility` runs the checks of `firstBlockedReason` (`:340-367`) in order. It uses `assessmentVerified` against `assessmentPromoteBar` (`below_assessment_threshold`) and `assessmentFirstVerifiedAt` for `too_recent`. `failed`/`recurred` from **every** lane still block (`has_failures`).
- The triage ladder (`evaluateEligibility`) is unchanged. Triage evidence never reaches the assessment counts, so it cannot arm Wisp (decision 6). W03's operation term combines `promoted` with this evaluation.

- [ ] **Step 1: Write the failing tests**

```ts
it('the assessment bar is the larger of the two thresholds', () => {
  expect(assessmentPromoteBar({ promoteThreshold: 20, sweepPromoteThreshold: 10 })).toBe(20);
  expect(assessmentPromoteBar({ promoteThreshold: 5, sweepPromoteThreshold: 12 })).toBe(12);
});
it('counts only assessment-origin verified rows toward the bar', () => {
  const r = evaluateAssessmentEligibility(input({ window: aw({ assessmentVerified: 19 }), promoteThreshold: 20 }));
  expect(r).toMatchObject({ eligible: false, blockedReason: 'below_assessment_threshold', bar: 20 });
});
it('any failure blocks, whatever its lane', () => { /* failed: 1 → has_failures */ });
```

Integration (`aiAgentOpEvidence.integration.test.ts`):
- 25 `verified` rows from alert-anchored intent watches on the same key → `assessmentVerified` is 0.
- 3 `verified` rows from Wisp subject watches → `assessmentVerified` is 3 and `sweepVerified` is unchanged.
- 2 from sweep subject watches → `sweepVerified` counts them and `assessmentVerified` does not.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/aiAgents/graduationService.test.ts -t "assessment"`
Expected: FAIL, `evaluateAssessmentEligibility` is not exported.
Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/aiAgentOpEvidence.integration.test.ts`
Expected: FAIL, Wisp watch rows count toward `sweepVerified`.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass.** Both Step 2 commands, plus `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/sweepIntentVerification.integration.test.ts`. Expected: PASS.

**Mutation controls.**
- Drop arm B's new intent check: the "Wisp rows do not count as sweep" case goes red.
- Use `verified` in place of `assessmentVerified`: the alert-evidence case goes red.

- [ ] **Step 5: Commit** (group D)

```bash
git add apps/api/src/services/aiAgents/graduationService.ts apps/api/src/services/aiAgents/graduationService.test.ts apps/api/src/__tests__/integration/aiAgentOpEvidence.integration.test.ts
git commit -m "feat(ai): Wisp's own verified fixes, against their own bar, in graduation (#12956)"
```

Group D's three tasks all touch integration files; `aiAgentOpEvidence.integration.test.ts` is edited by Task 9 here and by Task 7 in group E, never in the same group.

---

### Task 10: Concern cards carry verification (C8)

**Files:**
- Modify: `packages/shared/src/types/wispAutonomy.ts` (`ConcernProposal`, `:196-214`, plus whatever #12978 added), `apps/api/src/services/wisp/concerns.ts` (`ProposalIntentRow` `:599-610`, `toProposal` `:635-647`, the read `:724-740`), `apps/web/src/lib/wispConcernProposal.ts`
- Test: `packages/shared/src/types/wispAutonomy.test.ts`, `apps/api/src/services/wisp/concerns.test.ts`, `apps/api/src/__tests__/integration/wispConcerns.integration.test.ts`, `apps/web/src/lib/wispConcernProposal.test.ts`

**Interfaces:**
- `ConcernProposal.verification: ProposalVerification | null` (required; `null` unless `state` is `done`).
- The read adds `wispSubjectKind` and the action and arguments' op key to `ProposalIntentRow`, and left-joins `ai_agent_fix_watches` on `intent_id` and `org_id` in the same query. `toProposal` sets `verification = deriveProposalVerification({ state, watchState, watchable: isWispWatchableOpKey(opKey), hasSubject: wispSubjectKind !== null })`.
- Web parser: `verification` survives only when it is one of `PROPOSAL_VERIFICATION_STATES` **and** `state === 'done'`; anything else reads as `null`.

- [ ] **Step 1: Write the failing tests**

```ts
// concerns.test.ts
it.each([
  ['held_qualified', 'held'], ['recurred', 'did_not_hold'], ['inconclusive', 'unknown'], [null, 'not_checked'],
])('a done restart whose watch is %s carries %s', async (watchState, v) => {
  h.rows([concernLinkedTo(I1)]); h.intents([intent({ id: I1, status: 'completed', actionName: 'manage_services', arguments: { action: 'restart' }, wispSubjectKind: watchState ? 'service_down' : null, watchState })]);
  expect((await listConcernsForCeiling(ceiling))[0]?.proposal?.verification).toBe(v);
});
it('a pending proposal carries no verification', async () => { /* status pending_approval → null */ });

// wispConcernProposal.test.ts (the parser test the wave 1 lesson requires)
it('keeps a known verification on a done proposal', () => {
  expect(parseConcernProposal(wire({ state: 'done', verification: 'held' }))?.verification).toBe('held');
});
it('drops verification that is unknown or on a proposal that is not done', () => {
  expect(parseConcernProposal(wire({ state: 'done', verification: 'probably' }))?.verification).toBeNull();
  expect(parseConcernProposal(wire({ state: 'awaiting_approval', verification: 'held' }))?.verification).toBeNull();
});
```

Integration (`wispConcerns.integration.test.ts`): a concern linked to a completed Wisp restart with a `held_qualified` watch lists `verification: 'held'`, through the real list route.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/services/wisp/concerns.test.ts -t "verification"` and `cd apps/web && npx vitest run src/lib/wispConcernProposal.test.ts`
Expected: FAIL, `verification` is `undefined`.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 commands without `-t`; `cd packages/shared && npx vitest run src/types/wispAutonomy.test.ts`; `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispConcerns.integration.test.ts`; `cd apps/web && npx vitest run src/components/ai/WispConcernsPanel.test.tsx src/lib/wispConcernsApi.test.ts`; the web typecheck.
Expected: PASS.

**Mutation control.** Have the parser keep `verification` on any state: the "not done" parser case goes red.

- [ ] **Step 5: Commit** (group D; **push after commit**)

```bash
git add packages/shared/src/types/wispAutonomy.ts packages/shared/src/types/wispAutonomy.test.ts apps/api/src/services/wisp/concerns.ts apps/api/src/services/wisp/concerns.test.ts apps/api/src/__tests__/integration/wispConcerns.integration.test.ts apps/web/src/lib/wispConcernProposal.ts apps/web/src/lib/wispConcernProposal.test.ts
git commit -m "feat(wisp): a concern's proposal says whether the fix held (#12956)"
```

---

### Task 11: The trust report service and routes

**Files:**
- Create: `apps/api/src/services/wisp/trustReport.ts`, `apps/api/src/services/wisp/trustReport.test.ts`, `apps/api/src/routes/aiAgentWispTrust.ts`, `apps/api/src/routes/aiAgentWispTrust.test.ts`, `apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts`
- Modify: `apps/api/src/index.ts` (mount before `/ai/agents`, `:1162-1163`), `apps/api/src/__tests__/parkedFanout.contract.test.ts` only if it discovers `trustReport.ts`

**Interfaces:**
- `buildWispTrustReport(orgId: string, windowDays: AiAgentImpactWindow, now: Date): Promise<WispTrustReportDto>`. It runs in the caller's request context, so RLS is the gate (precedent `aiAgents.ts:1012-1016`). Reads:
  1. Wisp rows in the org created in the window, grouped by `action_name` and `arguments->>'action'`, mapped through `canonicalPolicyKey`, with `status`, `error_code`, `decided_via`, `decided_by_user_id` and the watch state counted by `CASE`. Index: `action_intents_org_created_idx` (`actionIntents.ts:597`).
  2. `listActiveWispSuspensions(orgId)`.
  3. `loadAssessmentGraduation(orgId, agentId)` for the org's effective triage agent (resolved server-side, as `GET /graduation` does).
- Counting rules (shapes in C10): `notSent` = `would_do` + `refused`; `acceptedByPerson` / `acceptedByPolicy` use C8's `decidedBy` rule on every decided, non-rejected row; `declined` = `rejected`; `expiredOrWithdrawn` = `expired` + `withdrawn`; the verification counts use `deriveProposalVerification` on `done` rows. Operations are sorted by `proposed` descending, capped at `WISP_TRUST_MAX_OPERATIONS`. An op with an active suspension and no proposals in the window is still listed.
- **Open ruling 1:** `standing_instruction_unverified` refusals count in `notSent` today. Option B would remove them from the count; no other change.
- Routes, mounted `api.route('/ai/agents/wisp-trust', aiAgentWispTrustRoutes)` before `/ai/agents`:
  - `GET /` — `requireAiRead`; query `{ orgId: uuid, window: 7 | 30 | 90 }` (default 30); 403 when `!auth.canAccessOrg(orgId)`; 200 `WispTrustReportDto`.
  - `POST /suspensions/clear` — `requireAiWrite`, `requireMfa()`; body `{ orgId: uuid, opKey: string 1..200, reason: string trimmed 3..1000 }`. 403 `!auth.canAccessOrg(orgId)`. `assertAgentWriteAllowed(auth, { orgId, partnerId: null })` (automation principals and site-restricted callers refused, precedent `aiAgents.ts:2519-2526`). Then, in one transaction: `clearWispOperationSuspension` and the audit row `wisp.operation.suspension_cleared` inserted with `buildAuditLogParams` (`apps/api/src/services/auditEvents.ts:150-157`) and `markRequestAuditWritten`. The clear and its audit commit together or not at all. 200 `{ cleared: true }`; 404 `{ error: 'not_suspended' }`.

- [ ] **Step 1: Write the failing tests**

```ts
// aiAgentWispTrust.test.ts
it('refuses a caller without MFA, an automation principal and another org', async () => {
  expect((await post('/suspensions/clear', body, { mfa: false })).status).toBe(403);
  expect((await post('/suspensions/clear', body, { principal: 'ai_agent' })).status).toBe(403);
  expect((await post('/suspensions/clear', { ...body, orgId: OTHER }, {})).status).toBe(403);
});
it('needs a reason', async () => { expect((await post('/suspensions/clear', { ...body, reason: ' ' })).status).toBe(400); });
it('is mounted before /ai/agents/:id', async () => { /* GET /ai/agents/wisp-trust is not routed to the agent lookup */ });

// trustReport.test.ts
it('counts each outcome once', () => { /* table: closed, refused, pending, approved by person, decided by policy, rejected, expired, completed×verdicts */ });
```

Integration (`wispTrustReport.integration.test.ts`, through the real router on real Postgres):
- an org user sees their org's report and gets 403 for another org;
- a seeded suspension is cleared by an MFA user: the row is `cleared` with the user's id, and exactly one `wisp.operation.suspension_cleared` audit row exists;
- a second clear answers 404;
- a clear whose audit insert is forced to fail leaves the suspension in place (`caughtQueryFaults.ts`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd apps/api && npx vitest run src/routes/aiAgentWispTrust.test.ts src/services/wisp/trustReport.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass**

Run: the Step 2 command; `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispTrustReport.integration.test.ts`; `cd apps/api && npx vitest run src/__tests__/parkedFanout.contract.test.ts src/routes/aiAgents.test.ts`.
Expected: PASS.

**Mutation controls.**
- Remove `requireMfa()`: the no-MFA case goes red.
- Write the audit row after the transaction: the forced-audit-failure case goes red.

- [ ] **Step 5: Commit** (group F)

```bash
git add apps/api/src/services/wisp/trustReport.ts apps/api/src/services/wisp/trustReport.test.ts apps/api/src/routes/aiAgentWispTrust.ts apps/api/src/routes/aiAgentWispTrust.test.ts apps/api/src/__tests__/integration/wispTrustReport.integration.test.ts apps/api/src/index.ts apps/api/src/__tests__/parkedFanout.contract.test.ts
git commit -m "feat(ai): the Wisp trust report, and clearing a suspension as an audited person (#12956)"
```

---

### Task 12: The races on real Postgres

Test-only. Needs Tasks 5–8.

**Files:**
- Create: `apps/api/src/__tests__/integration/wispEffectGuardRaces.integration.test.ts`
- Modify: `.github/scripts/integration-suites.txt` if no suite's `tests` glob matches it

Each case uses two real connections (two `withSystemDbAccessContext` scopes started together, with a barrier), so the interleaving is real, not mocked.

- [ ] **Step 1: Write the tests**

```ts
it('two grants racing one effect store one row (×20 rounds)', async () => {
  for (const round of rounds(20)) {
    const [a, b] = await Promise.all([propose(round.runGrantA, 0, restart('Spooler')), propose(round.runGrantB, 0, restart('Spooler'))]);
    expect([a.effectGuardedBy, b.effectGuardedBy].filter(Boolean)).toHaveLength(1);
    expect(await wispRowCount(round.org)).toBe(1);
  }
});
it('a proposal racing the holder\'s attempted failure never stores a second row, and suspends once', async () => {
  // A: terminalizeIntent(holder, 'failed', { executedAt }) holding its transaction open at a barrier after the CAS
  // B: propose(...) for the same effect → effectGuardedBy = holder (sees executing, or failed+executed)
  // release A → exactly one suspended row (attempted_failure), one Wisp row
});
it('lost telemetry: no credit, and the retry is blocked', async () => {
  // dispatched restart with a subject; no check rows after; phase 1 forced past RECOVERY_TIMEOUT_HOURS → inconclusive
  // zero verified rows; propose again with no fresh observation → effectGuardedBy = holder; no suspension row
});
it('a suspension set while a decision holds the (org, op) lock waits, and the decide read sees it after', async () => {
  // A: lockWispSuspension(org, op) in an open transaction (W03's decide stand-in); read → null
  // B: suspendWispOperation(...) → blocks (assert not settled after 200 ms)
  // A commits; B resolves newlySuspended: true; a fresh read under the lock → suspended
});
it('a pending Wisp card in a suspended org stays a card for a person', async () => {
  // suspend (org, op); card pending → policy_decision_state human_required, approval rows unchanged, approvable by a person
});
```

- [ ] **Step 2: Run, and record the mutation controls**

Run: `cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/wispEffectGuardRaces.integration.test.ts`
Expected: PASS.

**Mutation controls** (each must turn its case red; record the output in the PR):
- Remove `lockWispEffect` from `createActionIntent`: the first case goes red (two rows in some round).
- Remove the advisory lock from `suspendWispOperation`: the fourth case goes red (B does not wait).
- Credit `verified` on phase-1 timeout: the lost-telemetry case goes red.

- [ ] **Step 3: Commit** (group F)

```bash
git add apps/api/src/__tests__/integration/wispEffectGuardRaces.integration.test.ts .github/scripts/integration-suites.txt
git commit -m "test(ai): the effect guard and suspension races on real Postgres (#12956)"
```

---

### Task 13: W02a verification and PR text

- [ ] **Step 1: Re-check migration order against the base**

```bash
git fetch origin
NEWEST_BASE=$(git ls-tree --name-only origin/main apps/api/migrations/ | grep -E '/[0-9]{4}-[^/]*\.sql$' | sort | tail -1)
git diff --name-only --diff-filter=A origin/main...HEAD -- 'apps/api/migrations/*.sql' | while read f; do
  [ "$(printf '%s\n%s\n' "$NEWEST_BASE" "$f" | sort | tail -1)" = "$f" ] && echo "ok $f" || echo "RENAME $f (base newest: $NEWEST_BASE)"; done
```

Expected: `ok` for the four files. On `RENAME`, rename only these unshipped files forward in order, then re-run Tasks 2 and 3's tests.

- [ ] **Step 2: Typecheck and lint.** API and web typechecks (Global Constraints); `pnpm lint`. Expected: exit 0.

- [ ] **Step 3: Full unit suites.** `pnpm --filter @breeze/api test --run`, `pnpm --filter @breeze/web test --run`, `pnpm --filter @breeze/shared test --run`. Expected: PASS. `orgMerge.test.ts` and `parkedFanout.contract.test.ts` go red only in this full run.

- [ ] **Step 4: CI registries.** `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`. Expected: PASS. A failure names the test that must be listed in `unit-always-tests.txt` or the integration file a suite must own.

- [ ] **Step 5: Contract and integration suites.** With `pnpm test-stack up`:
- `cd apps/api && npx vitest run --config vitest.integration.config.ts` over: `tenant-export-policy`, `tenantExportErasureRoundtrip`, `tenantCascade`, `orgMergeRegistry`, `rls-coverage`, `remediationTriggerCheck`, `actionIntentsImmutabilityTrigger`, `actionIntentsTerminalStatusFinal`, `aiAgentOpEvidence`, `sweepIntentVerification`, `wispAssessmentProposal`, `closedProposalInert`, `wispConcerns`, `agentIntentLifecycle`, and the new `wispOperationSuspensions`, `wispEffectIdentity`, `wispEffectGuard`, `wispFixWatch`, `wispTrustReport`, `wispEffectGuardRaces` (each `src/__tests__/integration/<name>.integration.test.ts`);
- `cd apps/api && npx vitest run src/routes/devices/moveOrg.coverage.test.ts src/routes/devices/cascadeDelete.test.ts src/db/migrationRlsScope.test.ts`;
- `DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage`;
- `pnpm db:check-drift`.

Then `pnpm test-stack down`. Expected: PASS. State in the PR what was left running (nothing).

- [ ] **Step 6: The D6 re-check list.** Put these queries in the PR body as the post-release check (run by the orchestrator, read-only, on each region after the first release that carries W01):

```sql
-- per-device Wisp row counts (D6.1)
SELECT scope_device_id, count(*) FROM action_intents WHERE trigger_kind = 'wisp_assessment' GROUP BY 1 ORDER BY 2 DESC LIMIT 10;
-- legacy rows (D6.2)
SELECT count(*) FROM action_intents WHERE trigger_kind = 'wisp_assessment' AND wisp_effect_key IS NULL;
-- pilot rows with an observed subject (D6.3)
SELECT count(*) FILTER (WHERE wisp_subject_kind IS NOT NULL), count(*) FROM action_intents
 WHERE trigger_kind = 'wisp_assessment' AND action_name = 'manage_services' AND arguments->>'action' = 'restart';
```

- [ ] **Step 7: PR body.** As "PR bodies" above, plus:
- **Rolling deploy.** An old API instance creates Wisp rows without an effect key until replaced. The legacy arm treats them as holders, so the guard stays safe during the roll.
- The integration job, not the unit job, runs the cascade, export, evidence and race suites.
- If the PR is stacked: `gh workflow run CI --ref <branch>`.

---

### Task 14: The card says whether the fix held (web)

**Files:**
- Modify: `apps/web/src/components/ai/WispConcernsPanel.tsx` (the proposal block, `:339-350`), `apps/web/src/locales/en/ai.json`
- Test: `apps/web/src/components/ai/WispConcernsPanel.test.tsx`

**Interfaces:**
- Consumes: `ConcernProposal.verification` (Task 10, copied), #12978's description field.
- Produces: `data-testid="wisp-concern-verification-<concernId>"` with `data-verification="<state>"`, rendered only when `verification` is non-null. Keys `wispConcerns.proposal.verification.{checking,held,did_not_hold,unknown,not_checked}`, each with `{{description}}`.
- English text, for a person:
  - `checking`: "Wisp did this: {{description}}. Checking whether it held."
  - `held`: "Wisp did this: {{description}}. It held."
  - `did_not_hold`: "Wisp did this: {{description}}. It did not hold: the problem came back."
  - `unknown`: "Wisp did this: {{description}}. Breeze could not tell whether it held."
  - `not_checked`: "Wisp did this: {{description}}. Breeze cannot check this kind of fix."
- The `done` line #12978 renders is replaced by the verification line when `verification` is non-null.

- [ ] **Step 1: Write the failing tests**

```tsx
it.each(PROPOSAL_VERIFICATION_STATES)('renders the %s verification', async (v) => {
  renderPanel([concern({ proposal: proposal({ state: 'done', verification: v, description: 'Restart service "Spooler" on KIOSK-01' }) })]);
  expect(await screen.findByTestId(`wisp-concern-verification-${C1}`)).toHaveAttribute('data-verification', v);
});
it('writes the line for a person: no op key, no id, no code', async () => {
  renderPanel([concern({ proposal: proposal({ state: 'done', verification: 'did_not_hold', description: 'Restart service "Spooler" on KIOSK-01' }) })]);
  const text = (await screen.findByTestId(`wisp-concern-verification-${C1}`)).textContent ?? '';
  expect(text).not.toMatch(/[a-z_]+:[a-z_]+|[0-9a-f]{8}-[0-9a-f]{4}|_/);
  expect(text).toMatch(/did not hold/i);
});
it('shows no verification line before the fix ran', async () => { /* state accepted → no testid */ });
```

- [ ] **Step 2: Run tests to verify they fail.** `cd apps/web && npx vitest run src/components/ai/WispConcernsPanel.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass.** The Step 2 command, the web typecheck, `cd apps/web && npx vitest run src/locales`. Expected: PASS (the parity test fails until Task 16 lands in the same group; run it after the group).

**Mutation control.** Render the raw `verification` value instead of the key: the "for a person" case goes red.

- [ ] **Step 5: Commit** (group W-B)

```bash
git add apps/web/src/components/ai/WispConcernsPanel.tsx apps/web/src/components/ai/WispConcernsPanel.test.tsx apps/web/src/locales/en/ai.json
git commit -m "feat(web): concern cards say whether Wisp's fix held (#12956)"
```

---

### Task 15: The trust report section (web)

**15a (Sonnet, Opus review): the parser.**

**Files:** Create `apps/web/src/lib/wispTrustReport.ts`, `apps/web/src/lib/wispTrustReport.test.ts`.

`parseWispTrustReport(raw: unknown): WispTrustReportDto | null`:
- every count a non-negative integer, else the row is dropped;
- `opKey` a string of at most 200 characters;
- `blockedReason` one of `WISP_ASSESSMENT_BLOCKED_REASONS` or `null`;
- `suspension` null or a valid DTO (`reason` one of `WISP_OPERATION_SUSPENSION_REASONS`);
- at most `WISP_TRUST_MAX_OPERATIONS` rows;
- unknown fields dropped.

Tests: a full valid body round-trips; each invalid field drops its row or reads as null; extra fields are dropped; 60 rows are cut to 50; a non-object is `null`.

Commit (group W-A): `feat(web): parse the Wisp trust report (#12956)`.

**15b (Opus): the section.**

**Files:**
- Create: `apps/web/src/components/aiAgents/WispTrustSection.tsx`, `apps/web/src/components/aiAgents/WispTrustSection.test.tsx`
- Modify: `apps/web/src/components/aiAgents/ImpactPage.tsx` (mount under `ImpactMeasuredBand`, `:672`), `apps/web/src/components/aiAgents/ImpactPage.test.tsx`, `apps/web/src/locales/en/settings.json`

**Interfaces:**
- `<WispTrustSection window={windowDays} />` fetches `GET /ai/agents/wisp-trust?orgId=<currentOrgId>&window=<n>` and parses with 15a. With no org selected it shows "Choose an organization to see what Wisp proposed there."
- Test ids:
  - `wisp-trust-section`;
  - `wisp-trust-row-<index>` (never the op key in an id);
  - `wisp-trust-suspended-<index>`;
  - `wisp-trust-clear-<index>`;
  - `wisp-trust-clear-reason`, `wisp-trust-clear-confirm`.
- Each row's operation name is a human label, built from the op key with the same action-label table the approvals page uses. If #12978 exposes it on the web, use that; otherwise one local map for the pilot plus a generic "Other fix" label. Never the raw key.
- Clear: a dialog asks for a reason (3–1000 characters), then `runAction` with an inline `fetchWithAuth` POST, `friendly` mapping `MFA_REQUIRED` and `not_suspended` to sentences (precedent `AgentCircuitNotice.tsx:90-110`), `handleActionError` in the catch, and a refetch on success.
- Keys `aiAgentsPage.wispTrust.*` in the `settings` namespace:
  - `title`, `intro`, `noOrg`, `empty`, `error`;
  - `columns.{operation,proposed,notSent,acceptedByPerson,acceptedByPolicy,declined,expiredOrWithdrawn,held,didNotHold,unknown,checking,notChecked,bar}`;
  - `bar.{progress,blocked.<reason>}` (one per `WISP_ASSESSMENT_BLOCKED_REASONS`);
  - `suspended.{label,attemptedFailure,recurred,since}`;
  - `clear.{button,title,body,reasonLabel,confirm,cancel,success,failed,mfaRequired,notSuspended}`;
  - `operation.{restartService,other}`.
- English text, for a person:
  - `intro`: "What Wisp proposed in this organization, who accepted it, and whether the fixes held. Read this before letting Wisp do more on its own."
  - `bar.progress`: "{{verified}} of {{bar}} verified fixes from Wisp's own assessments, over the last 30 days."
  - `suspended.label`: "Paused: Wisp will not apply this fix on its own until someone clears it."
  - `clear.body`: "Clearing lets Wisp's policy consider this fix again. It does not apply anything now. Say why it is safe."

- [ ] **Step 1: Write the failing tests**

```tsx
it('shows the report for the selected org and window', async () => { /* fetch URL carries orgId and window; rows rendered */ });
it('writes for a person: no op key, id or code anywhere in the section', async () => {
  expect(screen.getByTestId('wisp-trust-section').textContent).not.toMatch(/[a-z_]+:[a-z_]+|[0-9a-f]{8}-[0-9a-f]{4}|_/);
});
it('offers Clear only on a suspended row, needs a reason, and refetches after success', async () => { /* … */ });
it('maps MFA_REQUIRED to a sentence and keeps the row suspended', async () => { /* … */ });
it('asks for an org when none is selected', async () => { /* … */ });
```

`ImpactPage.test.tsx`: the section is mounted and receives the page's window.

- [ ] **Step 2: Run tests to verify they fail.** `cd apps/web && npx vitest run src/components/aiAgents/WispTrustSection.test.tsx src/components/aiAgents/ImpactPage.test.tsx`. Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run tests to verify they pass.** The Step 2 command, `cd apps/web && npx vitest run src/lib/__tests__/no-silent-mutations.test.ts`, the web typecheck. Expected: PASS.

**Mutation control.** Call `fetchWithAuth` outside `runAction`: `no-silent-mutations` goes red.

- [ ] **Step 5: Commit** (group W-B)

```bash
git add apps/web/src/components/aiAgents/WispTrustSection.tsx apps/web/src/components/aiAgents/WispTrustSection.test.tsx apps/web/src/components/aiAgents/ImpactPage.tsx apps/web/src/components/aiAgents/ImpactPage.test.tsx apps/web/src/locales/en/settings.json
git commit -m "feat(web): the Wisp trust report on the AI agents impact page (#12956)"
```

---

### Task 16: Locale fan-out (Sonnet, Opus review)

**Files:** `apps/web/src/locales/{de-DE,es-419,fr-CA,fr-FR,it-IT,pt-BR,tr-TR}/{ai,settings}.json`

- Every key named in the Interfaces of Tasks 14 and 15b, translated. Keep each locale's existing words for "concern", "organization", "Wisp" (never translated) and "policy".
- Run `cd apps/web && npx vitest run src/locales` after the group commit. Expected: PASS, including `localeParity` and `translationCoverage`.
- **Mutation control.** Delete one new `de-DE` key: `localeParity` goes red. Restore.
- Commit (group W-B): `feat(web): translate the Wisp verification and trust report text (#12956)`.

---

### Task 17: Whole-wave verification and the browser pass (W02b)

On W02b's branch, rebased on `main` with #12978 and W02a merged.

- [ ] **Step 1: Combine.** `git merge origin/main` (or rebase). `git diff origin/main -- packages/shared/src/types/wispAutonomy.ts packages/shared/src/types/wispTrust.ts packages/shared/src/types/index.ts apps/web/src/lib/wispConcernProposal.ts apps/web/src/lib/wispConcernProposal.test.ts` prints nothing.

- [ ] **Step 2: Suites on the combined tree.** Web typecheck, `pnpm lint`, `pnpm --filter @breeze/web test --run`, `pnpm --filter @breeze/shared test --run`, and the three `node --test` scripts. Re-run W02a's Task 13 Step 5 only if the rebase touched `apps/api` or `packages/shared`. CI on the head is green, the integration job included.

- [ ] **Step 3: Browser pass** on a per-worktree stack (`pnpm wt-stack up`; the `worktree-stack` skill; a second concurrent stack needs a subnet override). Seed through the product's own functions:
  - proposals from the real `finalizeAssessment` (only the `ai_agent_runs` row inserted directly, as admission leaves it, as wave 1's pass did);
  - decisions through the real approval routes;
  - the terminal step through the exported `terminalizeIntent` with the release worker's Wisp arm. No device runs a restart on a stack;
  - verdicts through `checkFixWatchPhase1`/`checkFixWatchPhase2` over seeded `service_process_check_results` rows. Telemetry rows are the one table seeded by SQL, and the PR says so;
  - the clear through the real route, with a TOTP-enrolled user.

  Check, at 1440 px and at 820 px:
  1. one concern card per verification state, each sentence readable with no op key, id or code;
  2. two grants proposing the same restart: one card, both concerns linked to it;
  3. the trust section on `/ai-agents/impact` with counts matching the seeded rows, for 7, 30 and 90 days;
  4. a suspension shown with its cause; Clear without MFA shows the MFA sentence; Clear with MFA and a reason clears it, and the audit log shows the person;
  5. no console errors.

  Screenshots stay local. Tear the stack down (`pnpm wt-stack down`) and state what was left running.

- [ ] **Step 4: Acceptance map.** Each item below matched to the merged test that proves it, in the PR.

---

## Acceptance (wave map W02) → the task that proves it

| Acceptance item | Proved by |
|---|---|
| A Wisp-origin release with a watch is credited only by the watch's verdict | Task 7: held, did-not-hold and healthy-service integration cases; Task 7 mutation controls |
| An `unknown` verdict earns nothing and blocks a retry | Task 7 lost-telemetry case; Task 5 unknown-verdict case; Task 12 lost-telemetry race |
| A failure suspends `(org, op)` for every grant | Task 8 (attempted failure and recurred, never-promoted key); Task 12 suspension race; Task 3 store semantics |
| A second assessment of the same episode creates no second row | Task 5 (across runs and grants, unknown verdict); Task 6 (finalizer outcome); Task 12 (20-round race) |
| An intent that ended without dispatch does not block a new proposal | Task 5 `it.each` over rejected, expired, cancelled, failed-before-dispatch |
| Triage evidence for the same key does not count toward Wisp's bar | Task 9 integration (alert-watch evidence gives `assessmentVerified` 0) |
| Did / did not hold / unknown on the card (spec §6 W2) | Task 10 (wire, parser), Task 14 (card), Task 17 browser check 1 |
| The trust report (spec §4.8) | Task 11 (service, routes, clear), Task 15, Task 17 browser checks 3–4 |
| Only a person clears a suspension, audited | Task 3 (DB guard), Task 11 (MFA, automation principal refused, audit in the same transaction) |

## Known limits

- **A restart whose service never comes back** within `RECOVERY_TIMEOUT_HOURS` is `inconclusive` (`unknown`), not `did_not_hold`, as for the sweep lane (`fixWatch.ts:609-628`). It earns nothing and holds the guard for its episode, but it does not suspend.
- **A suspension write that fails on a `recurred` verdict** is captured and the verdict stands (Task 8), the same trade the demote makes. W03 should treat a Wisp `recurred` verdict newer than the last clear as suspended at decide time as a backstop. That is W03's decision; this plan only records it.
- **Record only repeats.** A Record-only row ends without dispatch and does not hold the guard (C7), so each assessment run records the same effect again, up to the row ceiling. The trust report counts rows. See owner question 2.
- **Non-pilot operations are never verified.** Their fixes are `not_checked` and earn nothing until an operation gets a watch of its own.

## Questions for the owner

These have no precedent in the spec's §8 or the wave map's defaults. The plan proceeds on the recommendation; each names the task that changes.

1. **How long does a finished fix block the same proposal?** (`WISP_EFFECT_GUARD_WINDOW_MS`, Task 5.)
   - A: 24 hours. Pros: covers a day of assessment runs; matches the longest a fix-watch waits for recovery. Cons: a fix that needs doing twice in a day waits for a person.
   - B: 1 hour (the fix-watch hold time). Pros: a recurring problem is re-proposed quickly. Cons: up to 6 assessment runs an hour can re-propose a non-watchable fix as soon as it ends.
   - **Recommend A.** A recurrence of an observed problem is a new episode and is never blocked by the window, so the window only slows repeats that nothing observes.
2. **Should a Record-only row hold the guard against later Record-only proposals of the same episode?** (Task 5; C7.)
   - A: no (C7 today). Pros: no contract change. Cons: at Record only, each run records the same effect again and the trust report's "proposed" count overstates what Wisp would have done.
   - B: yes, against Record-only proposals only. A card is never blocked by a Record-only row. Pros: one row per would-be fix. Cons: a C7 change and one more holding rule.
   - **Recommend B**, as a follow-up change before Record only is promoted to customers.
3. **Who may clear a suspension?** (Task 11.)
   - A: one person with AI-agent write permission, MFA and a reason. This is the circuit-reset precedent (`aiAgents.ts:2485-2540`). Pros: a stuck brake does not wait for a second person. Cons: one person re-arms what a failure disarmed.
   - B: two people (the promotion precedent). Pros: symmetric with promotion. Cons: slower, and promotion is still needed for level 3 anyway.
   - **Recommend A.** Clearing a suspension does not by itself let Wisp act: level 3 still needs a four-eyes promotion, and level 4 its own consent.

## Wave map edits in this branch

Written into `2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md`, nothing else changed there:
- **C7:** the storage decision, the holding rule, the episode rule, the lock names, and what W03 must take and re-read.
- **C8:** `verification` and its derivation.
- **C10 (new):** W02's migration names and the trust report wire shapes.
- **Wave plans:** this file's name in the W02 row.
