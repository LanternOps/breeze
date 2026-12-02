---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#13021
planned_against: 274d9660503a37f3531ebc5a2ccf6937118f5963
revised: 2026-12-02 (first detailed version) — rewritten from the W03b outline after W03a merged (PR #13030). The outline's contracts C-1 to C-4 and requirements 1 to 11 are carried into B1–B24 below (map in "Outline requirements"). Built on the owner's decisions of 2026-12-02.
---

# Wisp Autonomy Ladder W03b: Acting (Act within Policy) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This is the first code that lets Wisp change a device without a person approving it.** It restarts one named, stopped service on one device, for one organization and one operation that two people promoted on Wisp's own proven record. It ships switched off. Every requirement **B1–B24** has a named failing test and a mutation control that must turn it red. Do not weaken one to make a test pass. Where something cannot be proven, the answer is "a person decides", not more mechanism.

**Goal:**
- **Decide.** A Wisp proposal to restart a service can be accepted by policy, without a person, only when every term of one eligibility function holds: the three flags, the pilot shape, the live grant raised to Act within policy, the partner and org opt-in and service list, a valid Wisp promotion, no suspension, a clean history for that service on that device, the exposure caps, a stopped reading of the service ingested in the last 10 minutes, no standing instruction against it, the run not stopped and the kill switch clear. Anything else, or anything unreadable, goes to a person as an ordinary Ask card, and that hand-over is durable.
- **Last check and delivery.** The restart is sent only after the same function passes again inside **one transaction** that also creates the device command already claimed for sending. Then exactly one push. **The cutoff is the commit of that transaction.** A change that commits before it stops the send. A change after it cannot recall the command, and a command already handed to the cross-instance relay cannot be recalled either.
- **Report.** Every unattended attempt is audited with the authority it used, reported in the grant's thread with what actually happened, listed in the morning brief, and shown on its concern card and in the trust report. Nothing says "Wisp restarted" about a restart that was not sent.
- **Measure.** The trust report shows what the canary needs: unattended outcomes, the reasons Wisp handed a proposal to a person, the proposals Wisp would have run that a person declined, and how long suspensions waited for a person.

**Architecture:**
- No new table. Eight nullable Wisp-only columns on `action_intents` (the decision's route and reason, the authority it recorded, the bound command, the report state), one column on `wisp_grants` (a stamp that changes whenever the grant's authority changes), one new thread post kind.
- One eligibility function (`services/wisp/unattendedEligibility.ts`) called under the same locks by the decision and by the last check. The decision is a Wisp-only branch at the top of `attemptPolicyDecision`; the last check and delivery is a Wisp-only branch at the top of the release worker. The generic decision and release paths are not changed and keep refusing a Wisp row, so an older API or worker can never send one.
- The command for an unattended restart is inserted and claimed (`sent`) in the last check's transaction through the same claim checks the WebSocket and heartbeat claims use. It is never `pending`, so no heartbeat, reconnect, retry or reaper can send it later.
- A new flag, `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` (default off), plus the existing `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` and W03a's `BREEZE_WISP_EVIDENCE_ENABLED`. All three must be on.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, BullMQ, Vitest (API, web, shared), Postgres RLS, React islands. **Go agent: no change** (it has handled `restart_service` and `get_service` since 2026-01-13, W03a code facts).

**Spec:** §3.4, §3.5, §3.8, §4.2, §4.3 (level 3), §4.5, §4.6, §4.7, §4.8, §5, §6 W3b, §8 decisions 6, 8, 9, 12, §9. Wave map: C2, C3, C6, C7, C8, C10, C11, C12, W03b.

## Code facts this plan rests on

Read on `origin/main` at `274d966050`. **Verified** = read at the cited line during this plan's research, by the author or by a delegated read-only pass over the same checkout. **INFERRED** = not read; the task step named beside it reads it first.

**Policy decision today**
- `createActionIntent` stamps every Wisp row `human_required` (`apps/api/src/services/actionIntents/intentService.ts:3307`) and never triggers a policy attempt for one (`:3981-3987`). The scoped-intent allowance keys on `trigger_kind = 'sweep_finding'` and reads its flag first (`:1338-1349`). The lease is `RELEASE_LEASE_MS = 10 min` (`:592`). Verified.
- `attemptPolicyDecision` (`apps/api/src/services/actionIntents/policyDecide.ts:473`) loads the intent, returns unless `unattempted` (`:516`), then checks the global flag (`:518`), current mode `act` (`:582`), the run's `modeAtStart` `act` (`:597`), supervised keys in the current policy and in the run snapshot (`:602`, `:621`), the sweep gate (`:634`), a TTL-cached kill read (`:645`) and the live guardrails (`:657`). It compares the deadline with the API clock (`:530`). Verified.
- `runAuthorizeTransaction` takes `ai-exposure:<org>` (`:322`), computes the budget (`:333`), refuses `fleet_cap_exceeded` when `distinctDevices > allowance` (`:348`, `floor()` with no minimum of one) or `day_cap_exceeded` (`:354`), inserts a `policy_intent` exposure row (`:358-370`), CASes `pending_approval`/`unattempted` to `approved`/`authorized` with `decidedAt` and `releaseBy` from the API clock (`:373-396`), and writes `intent_approved` (`:403`). Its audit (`:686`) and notification (`:703`) run after the commit. Verified.
- `degradeToHumanRequired` logs and swallows a failed deferred fan-out (`:246-261`). The deferred fan-out CASes `unattempted` → `human_required` with `status = 'pending_approval'` and fans out in one transaction (`intentService.ts:4264-4327`); with no approver it cancels the intent (`:1537-1538`, `:4330-4347`). The outbox consumer retries only `PolicyDecisionTransientError` (`apps/api/src/jobs/intentReleaseWorker.ts:2713-2741`), up to `ACTION_INTENT_JOB_ATTEMPTS = 5` (`apps/api/src/jobs/intentOutboxPublisher.ts:93`). Verified.
- `computeExposureBudget` (`apps/api/src/services/actionIntents/exposureBudget.ts:88-132`): the device set is every exposure row in the org in the trailing 24 h by `reserved_at > now() - 24h` (`:93-99`); the day count is this agent's `policy_intent` rows in the same window (`:106-120`); it returns `exposedDeviceIds` (`:71`). Ordinary act mode reserves in the same table under the same `ai-exposure:<org>` lock, and enforces its cap only when the global policy-decide flag is on (`apps/api/src/services/aiAgents/actRevalidation.ts:325-335`, `:536`). Verified.

**Release today**
- The release worker claims a Wisp restart and reads the newest service sample in one transaction (`claimWispServiceRestart`, `intentReleaseWorker.ts:1303-1346`, routed at `:1528-1537`); revalidation follows outside it (`:1557`); `kill_switch_engaged`, `grant_inactive` and `grant_ceiling_unavailable` pause the intent back to `approved` (`:279`, `:1566`); a last TTL-cached kill read runs before dispatch (`:1782`); the tool runs through `executeTool` with a Wisp report callback (`:1845-1848`, `:1956`). The claim's deadline is compared with the database clock (`intentService.ts:4622-4632`). Verified.
- Generic release authority refuses a policy-decided intent whose run was not admitted `act` (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts:365`), whose key is not in the supervised keys (`:425-443`), or whose kill epoch changed (`:465`); it reads the kill state through the TTL cache (`:337`). `revalidateRelease.ts` refuses a policy-decided intent when the global flag is off (`apps/api/src/services/actionIntents/revalidateRelease.ts:189`). Verified. So a policy-decided Wisp row is refused by every generic path today, because assessment runs are admitted `shadow`.
- Assessment admission snapshots the level (`apps/api/src/services/aiAgents/runService.ts:1531-1537`) and forces `modeAtStart = 'shadow'` (`:1634-1637`). The daily budget share (#12950) refuses an assessment at its share (`:2084-2104`). Verified.

**Command delivery today**
- `dispatchPreparedCommand` inserts the row `pending` (`apps/api/src/services/commandQueue.ts:1686-1714`, `:1694`), claims it for the WebSocket push (`:1808`), retries an `offline` answer three times 500 ms apart (`:81-82`, `:1857-1886`) and, on `not_delivered`, puts the row back to `pending` (`:1887-1888`). `restart_service` is not an interactive type (`:557-577`), so it then waits as `pending` and the next heartbeat can deliver it (`apps/api/src/services/commandDispatch.ts:385`, `:511-529`). An agent reconnect claims nothing itself; the heartbeat that follows does (`apps/api/src/routes/agentWs.ts:3316-3326`). Verified.
- `ExecuteCommandOptions.commandId` preallocates the id but the row is still inserted `pending` (`commandQueue.ts:1262`, `:1682`, `:1693`). No option inserts a row already claimed. Verified.
- The claim (`claimPendingCommandForDelivery`, `commandDispatch.ts:67-103`) runs in the caller's system context, in a savepoint (`claimInSavepoint`, `:105`), with the same eligibility the heartbeat uses: parked org, org drift, erased submitter org, device lifecycle, partner trust, requester active, per-type revalidation, holds, power state (`:111-118`), install incarnation and the device's agent (`:206-233`). Verified.
- The push (`dispatchCommandToAgent`, `apps/api/src/services/agentCommandRelay.ts:524-569`) tries the local socket, else enqueues on the owning instance's relay queue; its outcome maps to `delivered | uncertain | not_delivered` (`:214-249`), and it is `indeterminate` once the relay enqueue was issued (`:637-662`). A local `sent` means only that `ws.send` returned. Verified.
- The stale command reaper times out `sent` rows after the command timeout and old `pending` rows after the undelivered timeout, writing `failed` with `{status: 'timeout', timedOutBy: 'server'}` (`apps/api/src/jobs/staleCommandReaper.ts:620-711`). A late agent result can still overwrite a server timeout (`apps/api/src/services/commandResultAcceptance.ts:139-156`). Verified.
- `CommandResult.provenance` (`commandQueue.ts:158`, `:183`) decides wave 2's disposition: `no_row`/`refused_before_send` → `not_dispatched`, `agent_result` → `dispatched`, `server_outcome` → `indeterminate` (`apps/api/src/services/actionIntents/wispDisposition.ts:114-125`). The `manage_services` handler maps `restart` to `restart_service` and calls `aiExecuteCommand` with a 30 s timeout (`apps/api/src/services/aiToolsScripts.ts:1138-1145`, `:1162-1164`). Verified.

**Kill switch**
- `readAiKillState` returns a cached snapshot for 5 s (`apps/api/src/services/aiKillState.ts:65`, `:133-160`) and fails closed to `{killed: true, epoch: -1}`. `readAiKillStateRow` is an uncached admin read (`:207`). `bumpAiKillState` increments the epoch on the `global` row (`:251-290`). Verified.

**Wisp services (W02, W03a)**
- Operation lock key `wisp-operation:<org>:<op>` (`apps/api/src/services/wisp/effectIdentity.ts:117-119`), taken inline with `pg_advisory_xact_lock(hashtextextended(...))` by the acknowledgement (`apps/api/src/services/wisp/operationSuspension.ts:347`), the verdict (`apps/api/src/services/wisp/serviceVerification.ts:585`), the promotion executor (`apps/api/src/services/aiAgents/supervisedKeyGrant.ts:650`, before the graduation lock at `:652`) and the merge (`apps/api/src/services/orgMergeCustomExecutors.ts:718`). Verified.
- Suspension: `readWispOperationSuspension` (`operationSuspension.ts:199`); adverse predicate and adverse time `WISP_ADVERSE_SQL` / `WISP_ADVERSE_AT_SQL` (`:122-160`). Verified.
- Promotion: `readWispPromotion(orgId, opKey, executor)` is one statement returning `{row, valid, invalidBy}` (`apps/api/src/services/wisp/promotions.ts:128-162`); readers are pinned by `apps/api/src/__tests__/wispPromotionReaders.contract.test.ts:25-49`. Verified.
- Credit: `readWispLane` (one CTE, `apps/api/src/services/wisp/wispCredit.ts:305`), `holdWindowKeepsCredit` (`:220`), `newestWispAdverseAtSql` (`:154`). No reader returns "the newest possibly-dispatched attempt of an effect on a device, and whether it is credited". The proof epoch `wisp_proof_ownership_epoch` is read only by `serviceProof.ts` (`:374`, `:381`, `:508`). Verified.
- Effect guard: a row that ended `not_dispatched` never holds its effect (`apps/api/src/services/actionIntents/wispEffectGuard.ts:88-130`). Verified.
- Service sample: `readNewestServiceSample` returns `{status, fresh, autoRestarted, nameRule}` with a 30-minute freshness window and 60 s of future skew, no observed name and no ingestion time (`apps/api/src/services/wisp/serviceChecks.ts:112`, `:119`, `:148-156`, `:216`, `:255-260`). Name rule: Windows case-insensitive, Linux systemd unit, else exact (`apps/api/src/services/wisp/serviceNames.ts:33-35`); canonical dispatch name `wispCanonicalServiceName` (`effectIdentity.ts:40`), match `wispServiceNamesMatch` (`:55`), identity `wispEffectIdentity` (`:83`). Verified.
- Proof exclusions: the agent's own service names (`apps/api/src/services/wisp/serviceProof.ts:132`) and macOS (`:196-199`, `:353`). Verified.
- Level: `resolveAssessmentAutonomy` takes the minimum of admission, live and revision and clamps to the highest selectable level (`apps/api/src/services/wisp/assessmentAutonomy.ts:30-39`, `:58-81`); `readLiveAssessmentAutonomy` reads a missing, non-active or expired grant as `record_only`, expiry by the API clock (`:105-120`). The finalizer re-reads the level per proposal and calls `createActionIntent` with `wispAssessment` (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:347-352`, `:458-473`). Four places accept only the selectable list: the finalizer maps any other level to `record_only` (`assessmentFinalizer.ts:307-308`, used at `:389`, `:468`), `createActionIntent` refuses it (`intentService.ts:1789`), `recordRefusedProposal` refuses it (`apps/api/src/services/actionIntents/closedProposal.ts:282`), and the resolver clamps to it (`assessmentAutonomy.ts:53`). Verified.
- Grants: `resolveGrantCeiling` accepts any revision of the grant, not only the current one, and compares expiry with the API clock (`apps/api/src/services/wisp/grantAuthority.ts:704`, `:732-743`); `ceilingSnapshotHash` folds `assessmentAutonomy` in only when present and not `ask` (`:381`, `:393-395`). `previewGrantCeiling` (`apps/api/src/services/wisp/grants.ts:357`) and `buildGrantSnapshot` (`:234`) know unattended reads only; `refreshGrant` (`:469`) consumes the step-up before its transaction (`:490`), returns `mfa_disabled` without consuming a factor when 2FA is off (`:261-283`), and its UPDATE compares `id`, `status` and `unattendedReads` only (`:521`). `updateGrantSettings` changes the level with no step-up, grantor only (`:588`, `:637`, `:652`). Verified.
- Standing instructions: `evaluateStandingInstructions` returns `warn` or `refuse` (`apps/api/src/services/wisp/standingInstructionGate.ts:122`, `:148`); the release check acts on `refuse` only, "because a human has already decided the card" (`apps/api/src/services/wisp/standingInstructionRelease.ts:12-13`, `:32-41`). Verified.
- Posts: `notifyUser` takes a thread and a grant, no org (`apps/api/src/services/wisp/notifyUser.ts:85-87`, `:325`, `:409`); `recordThreadPost` dedupes on `(thread_id, dedupe_key)` and accepts a null org (`apps/api/src/services/wisp/threadPosts.ts:126`, `:153`); the timeline shows a null-org post to every reader of the thread (`apps/api/src/services/wisp/threadTimeline.ts:227-229`). Post kinds: `packages/shared/src/types/wispTimeline.ts:18-20`, Drizzle CHECK `apps/api/src/db/schema/wispThreadPosts.ts:85`, newest widening `apps/api/migrations/2027-01-22-230500-wisp-thread-posts-nudge-resolved.sql:16-17`, pinned by `apps/api/src/services/wisp/threadPostKinds.contract.test.ts`. The brief has no section about actions (`apps/api/src/services/wisp/brief.ts:313`, `:363-391`). Verified.
- Trust report: the pilot promotion block is read in one repeatable-read transaction with `actingAvailable: false` (`apps/api/src/services/wisp/trustReport.ts:494-554`, `:665`); not-run rows are bucketed `service_running` → `notRunRunning`, any other not-run reason → `notRunUnconfirmed` (`:223-226`). Concern proposals are built in `apps/api/src/services/wisp/concerns.ts:605-744`. Verified.
- Runs: `STOPPABLE_RUN_STATUSES` and `readRunStatusForStop` (`apps/api/src/services/aiAgents/runStop.ts:52`, `:115`); a stop writes `cancelled` with `stopped_by_user` or `agent_disabled` (`:141-144`); the loop treats any status other than `running` as stopped (`:264-267`). Verified.
- Policy: `mergeAgentPolicies` (`apps/api/src/services/aiAgents/effectivePolicy.ts:146`) rebuilds `actAssets` as `{scriptIds, supervisedActionKeys}` only (`:308-314`); the no-org-row path passes partner `actAssets` through except supervised keys (`:151-201`); `ticketAutonomousWrites` reads only the org row (`:281-286`). The validator is a plain `z.object`, so unknown keys are stripped (`packages/shared/src/validators/aiAgents.ts:267-278`; `effectivePolicy.ts:62`). Verified.

**Shared vocabulary and web**
- `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only', 'ask']` (`packages/shared/src/types/wispAutonomy.ts:34`); no built-levels list exists. `WispNotRunReason` is `service_running | unconfirmed` (`:199`); `CONCERN_PROPOSAL_STATES` (`:213-224`); an unknown status derives `withdrawn` (`:234-260`). `WispTrustCounts` (`packages/shared/src/types/wispTrust.ts:132-163`), `actingAvailable: false` as a literal type (`:122`). Verified.
- Settings PATCH accepts the selectable list only (`apps/api/src/routes/wisp.ts:196-208`, `:331`); preview `:225-239`; refresh `:270-285`. The thread payload serialises the grant separately (`apps/api/src/routes/wispThreads.ts:303-348`). Web: the level radio disables unselectable levels (`apps/web/src/components/ai/WispGrantSettingsPanel.tsx:87-118`), the step-up mints against the preview's hash (`apps/web/src/lib/wispGrant.ts:36-66`), the timeline throws when a non-empty page has no known kind (`apps/web/src/components/wisp/wispTimeline.ts:56`, `:105-109`), the trust parser drops a promotion unless `actingAvailable === false` (`apps/web/src/lib/wispTrustReport.ts:147`). The agent policy editor is `apps/web/src/components/settings/AiAgentForm.tsx` with `aiAgents/agentDraft.ts`. Verified.

**Availability, flags and CI registries**
- `wispEnabled()` needs `IS_HOSTED`, `BREEZE_AI_AGENTS_ENABLED` and `BREEZE_WISP_ENABLED` (`apps/api/src/config/env.ts:391-397`); `wispEvidenceEnabled()` (`:407-409`); `policyDecideEnabled()` (`:112-114`). Production refuses Wisp without `IS_HOSTED=true` or with 2FA off (`apps/api/src/config/validate.ts:1836-1855`). Flags reach `api` and `worker` through the `api-env` anchor (`docker-compose.yml:22`, `:416`, `:434`; `deploy/docker-compose.prod.yml:18`, `:422`, `:454`), pinned by `apps/api/src/config/envComposeParity.test.ts` and `envReadComposeCoverage.test.ts`; a new flag is also added to the boolean checks (`validate.ts:2709-2721`) and System → Connections (`apps/api/src/services/system/connections/registry.ts:237`). `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` exists only in docs. Verified.
- Non-test readers of the global policy-decide flag: the graduation read (`apps/api/src/routes/aiAgents.ts:753`), the ordinary promote lane (`:941`), the exposure-budget route (`:1268`), client config (`apps/api/src/routes/config.ts:43`), creation (`intentService.ts:1304`), decision (`policyDecide.ts:518`), release (`revalidateRelease.ts:189`), ordinary act-mode exposure caps (`actRevalidation.ts:325`, `:536`), the ordinary supervised-key executor (`supervisedKeyGrant.ts:364`). Verified.
- Registries: `apps/api/src/services/mcpCoverage.ts` (Wisp routes are `human_only_ai_governance`, `:320`, `:910`) with `apps/api/src/__tests__/mcp-coverage.test.ts`; `apps/api/src/services/auditResourceTypeLabels.test.ts` with `apps/web/src/locales/en/admin.json` `audit.resourceTypes` and `apps/web/src/lib/i18n/localeParity.test.ts`; `apps/api/src/services/aiToolsActorParity.contract.test.ts`; `apps/api/src/services/aiModels/aiModelRegistry.contract.test.ts`; `apps/api/src/__tests__/parkedFanout.contract.test.ts` and `unassignedPoolVisibility.contract.test.ts`; `.github/scripts/unit-always-tests.txt` (file-reading tests, enforced by `related-tests.test.mjs`) and `.github/scripts/integration-suites.txt` (the wisp suite at `:478-514`, enforced by `integration-suites.test.mjs`); `apps/api/src/services/actionIntents/actionIntentStatusWriters.contract.test.ts` (`WRITERS`, `:64`). Verified.

**Migrations**
- Newest on `origin/main`: `apps/api/migrations/2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`. Newest `action_intents_wisp_lifecycle_guard()`: `2027-02-02-130000-action-intents-wisp-lifecycle.sql` (disposition only on the transition out of `executing`, `:275-286`). Newest `wisp_grants_update_guard()`: `2027-02-02-120100-wisp-grants-assessment-autonomy.sql`. Export name parts to avoid: `tenantExportPolicy.ts:42-62` (`authorization`, `refresh`, `token`, `recovery`, …). Verified.

## Entry conditions

**To start building** (all true today):

| # | Condition | State at `274d966050` |
|---|---|---|
| E1 | W03a on `main` (PR #13030) | merged as `274d966050` |
| E2 | #12950: assessments keep a share of the daily budget | issue CLOSED, PR #13019 merged |
| E3 | #12951: a person can stop a run; W03b consumes the run status as the stop signal | issue CLOSED, PR #13039 merged |
| E4 | #12952: an outcome eval of the assessment's proposals, with a "Proposed anyway" number | the Wisp set is merged (PR #13037); the issue stays OPEN for sets W03b does not need (sweep findings, ticket triage) |
| E5 | #13033: a device with a fix watch can be moved and its org merged (B12's real-move tests need it) | issue CLOSED, PR #13038 merged |
| E6 | Owner rulings needed before the start | made 2026-12-02 (Decisions D13); nothing open |

**To switch on for our own tenant** (none is true today; "by step" names the rollout step in Merge Danger that must not start until it holds):

| # | Condition | By step |
|---|---|---|
| S1 | W03b on every API, worker and web instance of the region, versions and effective flag values confirmed | 2 |
| S2 | `BREEZE_WISP_EVIDENCE_ENABLED` on in the region; on our tenant's org the credited count reaches the bar, the earliest credited restart is at least 336 hours old, and two people promoted the pilot (a valid promotion) | 4 |
| S3 | At least one live run of the `wisp-proposal` outcome eval on the model the deployed assessment uses, its "Proposed anyway" number recorded, and the owner's number for our tenant met | 6 |
| S4 | The global policy-decide flag's inventory done for the region and the owner's ruling on it (Merge Danger step 2) | 4 |
| S5 | The "before switch-on" rulings below | 4 |
| S6 | The shadow period at Ask with the flags on, read (What the canary measures, item 6) | 6 |

**To offer the level to any customer:** 14 days of canary on our tenant (one org, one operation) meeting the owner's numbers in "What the canary measures"; W04 (the public promise) deployed; the eval number for customers.

## Requirements (B1–B24)

| # | Requirement | Task | Failing test | Mutation that must turn it red |
|---|---|---|---|---|
| B1 | **Final authorization at the delivery boundary.** An unattended restart is sent only by the last-check transaction: eligibility passes in it, the intent is claimed in it and its command is inserted and claimed `sent` in it. A change committed before that commit stops the send; nothing sends without it | 6, 7 | `wispUnattendedDelivery.integration` › "level lowered after the decision, before the last check: zero commands"; `wispUnattendedRaces.integration` › "lowering commits while the last check waits on the operation lock: withdrawn, zero commands" | run eligibility in a transaction before the claim transaction (the barrier test sends) |
| B2 | **No pending command, one push, nothing resent.** The command row's first committed status is `sent`; one push; a definite "not delivered" cancels it and ends the attempt `not_dispatched` (`wisp_not_delivered`); an uncertain push stays `sent`, waits for a result, and with none ends `indeterminate`; no heartbeat, reconnect, job retry or reaper sends it later | 6 | `wispUnattendedDelivery.integration` › "a heartbeat claim during the last check sees no row", "not delivered: command cancelled, a reconnect and a heartbeat claim nothing", "worker dies after the claim commit and before the push: no frame, the reaper ends it indeterminate", "the job is redelivered after the commit: one command, one push" | insert the command `pending` and claim it after the commit (heartbeat test red); separately, use the queue's retry-and-release path (reconnect test red) |
| B3 | **Downward changes are durable.** The last check compares, for equality, the grant revision, the grant's authority stamp, the promotion id, the Wisp policy digest and the kill epoch the decision recorded. Lower-then-raise, pause-then-resume, revoke-then-re-promote, kill-then-clear and a policy edit-then-restore while a row waits each withdraw it | 5, 6 | `wispUnattendedRaces.integration` › `it.each` of the five sequences → `wisp_withdrawn:<reason>`, zero commands | compare the live level instead of the stamp (lower-then-raise red); separately, compare promotion validity instead of id (re-promote red); separately, compare `killed` instead of the epoch (kill-then-clear red) |
| B4 | **Lock order and database time.** Every Wisp decision and last check takes `wisp-operation:<org>:<op>`, then `ai-exposure:<org>`, then shares the grant, kill, promotion, policy, device and run rows, then the intent row. Every boundary (release lease, observation age, 24-hour rules, grant expiry) uses the database clock | 4, 5, 6 | `unattendedLockOrder.contract.test` (static order); `wispUnattendedRaces.integration` › "a terminalization and a last check, 50 rounds, no deadlock", "API clock 10 minutes ahead and behind: same outcomes" | take the intent CAS before the operation lock (static red); separately, stamp `release_by` from `Date.now()` (clock test red) |
| B5 | **The kill switch withdraws.** Each decision and last check reads `ai_kill_state` in its own transaction, uncached; engaged, unreadable or an epoch different from the decision's ends a waiting authorization `wisp_withdrawn:kill_switch`, never a pause back to `approved` | 5, 6 | `wispUnattendedDelivery.integration` › "kill engaged while approved: withdrawn, not paused", "kill read cached as clear in this process: still withdrawn" | read through `readAiKillState()` (cached test red); separately, map the refusal to the pausable code (withdrawn test red) |
| B6 | **One eligibility function with a reason per term.** Called by the decision and the last check; reads the three flags before any other input; returns the first failing term's structured reason (`WISP_ROUTE_REASONS`); evaluates the grant-level terms last | 4 | `unattendedEligibility.test` › `it.each` over every reason; "flags off: no other read" (spies on every reader); `unattendedEligibility.integration` › each term on real rows | read the observation before the flags (spy red); separately, collapse policy, promotion and suspension into one code (it.each red) |
| B7 | **Recently observed down.** The observation is one statement returning the newest service-only sample for the device and canonical name, with its observed name, status, auto-restart flag and database ingestion time; only `stopped`, ingested at most 600 s before `statement_timestamp()`, no auto-restart, admits it; the same per-device name rule compares the proposal, the policy lists, the command payload and the W03a proof | 4 | `wispServiceObservation.integration` › "599 s admits, 601 s refuses (database clock)", "running", "auto-restarted", "zone change"; `unattendedEligibility.integration` › "Windows list entry in another case matches", "Linux `nginx.service` in the list matches a proposal of `nginx`" | bound 1800 s (601 s red); separately, compare list entries raw (Windows red) |
| B8 | **Pilot shape.** Tier 3, `supervised`, `manage_services` action `restart`, one device, scope device equals the argument, a literal service name valid under the device rule, not the agent's own service, not macOS, device online | 4 | `unattendedEligibility.test` › `it.each` of each shape refusal | each check removed on its own turns exactly its case red |
| B9 | **Policy fields.** `wispActAllowed` = partner `true` and org `true`; the service list = names in both the partner and the org list under the device's name rule; no org row → off and empty; never the org-row-only rule | 3 | `effectivePolicy.wisp.test` › "partner on, org absent → off", "org on, partner off → off", "intersection by device rule"; `unattendedEligibility.integration` › "org row only" | resolve from the org row only (partner-off red) |
| B10 | **Promotion and suspension under the lock.** Both read with `readWispPromotion` / `readWispOperationSuspension` after the operation lock, at the decision and at the last check; the decision records the promotion id | 4, 5, 6 | `wispUnattendedRaces.integration` › "a failure commits while the decision waits: person", "a failure commits after the decision: withdrawn at the last check", "acknowledged failure after the promotion: still withdrawn" | read the promotion before the lock (first case red) |
| B11 | **Retries need a proven hold.** For the same effect on the same device in this org, the newest attempt that may have run (legacy rows included, the current attempt excluded) must be W03a-credited `held` with a verdict at least 24 hours old by the database clock; anything unresolved, unknown, indeterminate, `did_not_hold`, uncredited or younger goes to a person, and a later `not_dispatched` row does not clear it | 4 | `wispEffectHistory.integration` › 23 h 59 / 24 h 01; `unknown`; `indeterminate`; `did_not_hold`; held without proof; a legacy keyless row; "a withdrawn attempt after an unresolved one does not clear it"; "first restart of a service on a device is allowed" | drop the credit predicate (held-without-proof red); separately, measure from `status_changed_at` (24 h red) |
| B12 | **Devices that changed organization.** A device with `ownership_epoch > 1` needs, for the effect, a credited attempt in this org whose proof epoch equals the device's current epoch; a newest proven attempt at another epoch also sends it to a person; no other org's rows are read | 4 | `wispEffectHistory.integration` › real move out and back through `moveDeviceOrgInTransaction`; real merge and erasure through the merge executor; "a person-approved proven restart at the new epoch re-opens it"; "every read filters the intent's org" (SQL spy) | skip the epoch comparison (move test red) |
| B13 | **Exposure caps.** Each limit is named by event, population, boundary and clock (D8); the decision reserves; the last check recounts without its own reservation and honours a lowered cap; a cap below one device goes to a person with words | 5, 6, 7 | `wispUnattendedRaces.integration` › "a Wisp decision and an ordinary act reservation race for the last fleet slot", "two decisions race for the last day slot", "one intent redelivered: one reservation, one command"; `wispUnattendedDelivery.integration` › "cap lowered before the last check: withdrawn", "exactly at the cap: own reservation not counted twice"; `unattendedEligibility.integration` › "19 devices at 5 %: person, fleet too small" | read the budget before the exposure lock (race red); separately, count the own reservation (exact-cap red); separately, `max(1, …)` (small fleet red) |
| B14 | **One unattended attempt per device per 24 hours** (owner default): measured from the claim time (`execution_started_at`) of any unattended Wisp attempt on the device, database clock | 4 | `unattendedEligibility.integration` › "a second service on the same device within 24 h → person" | drop the term (red) |
| B15 | **A stopped run stops it** (#12951). The run row is shared and its status read; `running` or `completed` passes; `cancelled` (stopped by a person or the agent switched off) or any other status refuses at the decision and withdraws at the last check | 4 | `unattendedEligibility.integration` › "stopped before the decision: person"; `wispUnattendedDelivery.integration` › "stopped after the decision: withdrawn" | skip the run read (red) |
| B16 | **Shadow admission stays; the branch is narrow.** Assessment runs stay `shadow`; the generic decision degrades a Wisp row to a person; generic release refuses a policy-decided Wisp row; no shared helper exempts a row by trigger kind and op key; the outbox `intent_created` consumer and the post-commit trigger reach the same Wisp branch | 5, 6 | `wispUnattendedCompat.integration` › "generic decision on a Wisp row → person", "generic release of a policy-decided Wisp row → refused, zero commands", "outbox and fast trigger make the same decision"; `wispNarrowBranch.contract.test` (static: no `wisp_assessment` in `agentReleaseAuthority.ts`, `revalidateRelease.ts`, `checkAgentGuardrails`) | add a trigger-kind exemption to `agentReleaseAuthority.ts` (static red); separately, route the outbox consumer around `attemptPolicyDecision` (outbox test red) |
| B17 | **The hand-over to a person is durable.** A refusal or read fault persists `wisp_route = 'person'` with its reason before the fan-out; a failed fan-out throws for redelivery; a reconciler fans out any Wisp row still `unattempted` after 2 minutes and never decides it unattended; a no-approver outcome is visible on the card and in the trust report | 5 | `wispUnattendedDecision.integration` › "fan-out transaction fails, outbox redelivers: one card", "both the decision and the fan-out fail: the reconciler sends it to a person", "no approver: card says nobody could approve" | swallow the fan-out failure as `degradeToHumanRequired` does (redelivery test red) |
| B18 | **Raising and lowering the level.** `act_within_policy` is built; it is reached only through preview → step-up mint → refresh with an actual factor consumed, carried in the preview hash, the revision snapshot, the live column and both grant serialisers; an unrelated refresh keeps it; a refresh compares the prior live level and revision; lowering is the settings PATCH, immediate; the acting flag off refuses a raise with 400 | 8, 11 | `wispGrantRaise.integration` › the full route flow, "proof replayed", "a lowering commits during the refresh: lowering wins", "unrelated refresh keeps the pin", "2FA off: raise refused", "flag off: 400"; `WispGrantSettingsPanel.test` | drop the level from the preview (hash mismatch red); separately, drop the prior-level comparison (concurrent-lowering red); separately, accept `mfa_disabled` (2FA test red) |
| B19 | **Provenance, audit and reports.** The decision records the authority it used; its audit row is written in the authorize transaction; the after-action posts and their audit rows are written by a reconciled reporter, one transaction per post, with the intent's org and only while the grant still reaches the org; the brief lists unattended attempts under the same reach | 5, 9 | `wispActionReports.integration` › "crash before the first post: the reconciler posts it", "post and audit commit together", "grant lost the org: no post, audit kept", "brief leaves out an org the reader cannot see"; `policyDecideAudit.wisp.integration` › "decision audit commits with the decision" | write the post outside the reporter's transaction (crash test red); separately, post with a null org (audience test red) |
| B20 | **What a person sees.** Cards and reports render authorized, sent, withdrawn with its reason, not delivered, indeterminate and the verdict separately; "Wisp restarted" only for a dispatched attempt; the trust report gives each not-run reason its own count, the selected grant's limiting term, the pilot's policy state and its revoke action | 9, 10, 11 | `wispConcerns.unattended.test` › one case per phase; `wispTrustReport.integration` › "withdrawn is not counted as unconfirmed", "selected grant at Ask shows its limiting term"; `WispConcernsPanel.test` › "withdrawn card never says restarted" | map a withdrawn attempt to `done` (card red); separately, bucket any not-run reason as unconfirmed (trust red) |
| B21 | **One outcome per phase.** Decision refusal or fault → a person (Ask card); last-check refusal → `failed`, `not_dispatched`, `wisp_withdrawn:<reason>`, nothing sent, the effect free for the next assessment; definite not delivered → `not_dispatched`, `wisp_not_delivered`; uncertain → `indeterminate`, a person | 5, 6 | `wispUnattendedDelivery.integration` › `it.each` phase × refusal → status, disposition, code, card state, effect-guard holding | write a last-check refusal as a pause (red) |
| B22 | **Mixed fleet.** Flags are read at call time; a W03b row reaching W03a's decision or release code goes to a person or is refused with nothing sent; old web drops unknown fields and the new post kind without breaking a page that also has known posts | 2, 5, 6, 11 | `wispUnattendedCompat.integration` (B16's generic-path cases are W03a's code for Wisp rows); `wispTimeline.test` › "a page mixing action_report and known posts renders"; `envComposeParity` | read the flag once at module load (call-time test red) |
| B23 | **Measurement.** Every candidate row (a pilot proposal in an org with a valid promotion, flags on) records `wisp_route` and its reason; a reason from the level family means every other term passed ("would have acted") | 4, 5, 10 | `wispUnattendedDecision.integration` › "grant at Ask, all else passing: person, `level:*`"; `wispTrustReport.integration` › "would-have-acted declined and approved counts" | evaluate the level terms first (red) |
| B24 | **Flags off is inert.** With any of the three flags off: no Wisp row is stamped `unattempted`, the decision routes to a person, the last check withdraws, the raise is refused, and no new column is written except `wisp_route` on rows already `unattempted` | 3, 5, 6, 8 | `wispUnattendedFlags.integration` › `it.each` flag × phase | read the acting flag only at creation (last-check case red) |

### Outline requirements: where each one is

| Outline | Here |
|---|---|
| C-1 last check and delivery | B1, B2, D5, Task 6 |
| C-2 devices that changed org | B12, D7, Task 4 |
| C-3 eligibility terms | B6–B11, B14, B15, D3, Task 4 |
| C-4 exposure | B13, D8, Tasks 5–7 |
| 1 final authorization at delivery | B1, B2 |
| 2 two matching reads do not prove authority | B3, B4, B5; kill answer D13 (withdraw) |
| 3 refusals told apart; observed name, ingestion time, bound, one sample, one name rule; the promise | B6, B7; promise D6 |
| 4 shadow admission stays; narrow exemption; outbox consumer | B16 |
| 5 cap tests detect locking; 24-hour event named | B13, B14, B11 (verdict time) |
| 6 durable hand-over | B17 |
| 7 raising carried through preview, mint, refresh, thread payload | B18 |
| 8 authorization evidence, outbox or reconciler, explicit org, brief reach | B19 |
| 9 card and trust report | B20 |
| 10 rollout | B22, Merge Danger |
| 11 one outcome per phase, one evidence cutoff, one rollout boundary, provenance in audit and report | B21; evidence cutoff = W03a credit (B11); rollout boundary = the claim commit (D5); provenance B19 |

Nothing is retired. One wave-map item is retired: "carry the trusted subject on a Wisp-specific input" (D2).

## Decisions

### D1. Scope, and what W03b may not do

- One operation (`manage_services:restart`), one device per action, one level (`act_within_policy`). `full_auto` stays rejected everywhere (W05).
- No admission lift. Assessment runs stay `shadow`; `maxActionsPerRun: 0` and the read-only model surface are unchanged.
- No change to `wisp_operation_promotions` or the proof columns. W03b reads them through W03a's readers and records the promotion id.
- No Go agent change. If an implementer finds one is needed, stop and report.
- No change to how the kill switch treats runs already in flight; W03b reads the kill state itself and depends on nothing else ending a run.

### D2. Where the Wisp branch lives

- **Creation.** `createActionIntent` stamps a Wisp row `unattempted` instead of `human_required` only when all hold, in this order: the three flags; the canonical op key is `manage_services:restart`; a device scope is set; tier 3; approval scope `supervised`; the level from the finalizer is not `record_only`; and `readWispPromotion` (one statement, inside the creation transaction) reads valid. Every other Wisp row stays `human_required` exactly as today. The post-commit trigger fires for an `unattempted` Wisp row (the `!wispAssessment` guard at `intentService.ts:3985` becomes "not a Wisp row, or a Wisp row stamped `unattempted`").
- **Decision.** `attemptPolicyDecision` calls `decideWispUnattended(intent)` (new `services/wisp/unattendedDecision.ts`) immediately after it confirms `unattempted` (`policyDecide.ts:516`) and before its own flag check, when `intent.triggerKind === 'wisp_assessment'`. The generic code below is unchanged. Both callers (the post-commit trigger and the outbox `intent_created` consumer) go through `attemptPolicyDecision`, so both run the same branch.
- **Release.** `releaseApprovedIntent` routes a row with `decided_via = 'policy'` and `trigger_kind = 'wisp_assessment'` to `deliverWispUnattended(intent)` (new `services/wisp/unattendedDelivery.ts`) before any claim. The generic claim, revalidation and `executeTool` path are unchanged.
- **The generic paths keep refusing.** `agentReleaseAuthority.ts`, `revalidateRelease.ts` and `checkAgentGuardrails` gain no Wisp exemption. A policy-decided Wisp row that reaches them is refused (`modeAtStart` `shadow`, `agentReleaseAuthority.ts:365`). That is what an older worker does, and what this code does if the routing is ever bypassed. The Wisp branches never infer authority from the trigger kind and op key: they re-run eligibility and compare the recorded decision.
- **The trusted subject.** The wave map's "carry the trusted subject on a Wisp-specific input" is retired. The subject is the stopped reading, and the decision and the last check read it themselves under the lock; a copy carried from the finalizer would be an older read of the same rows. `sweepAct` stays refused alongside `wispAssessment`.

### D3. The eligibility function

`evaluateWispUnattended(ctx, phase: 'decision' | 'last_check')` in `services/wisp/unattendedEligibility.ts`. It runs inside the caller's system transaction after the locks of D4/D5, and returns `{ ok: true; facts } | { ok: false; reason: WispRouteReason }`. `facts` is what the decision records (revision id, authority stamp, promotion id, policy digest, kill epoch, the observation, the budget). Terms, in this order; the first failure is the reason:

| # | Term | Reason codes (`WISP_ROUTE_REASONS`) |
|---|---|---|
| 1 | Flags: `wispAssessmentActEnabled()` (= `wispEvidenceEnabled()` and the new flag), `policyDecideEnabled()` | `flag:acting_off`, `flag:policy_decide_off`, `flag:evidence_off` |
| 2 | Pilot shape (B8) | `shape:not_pilot`, `shape:not_tier3`, `shape:not_supervised`, `shape:no_device_scope`, `shape:scope_mismatch`, `shape:not_one_device`, `shape:service_name`, `shape:agent_service`, `shape:macos` |
| 3 | Device: the row exists in the intent's org, online | `device:gone`, `device:offline` |
| 4 | Run: assessment profile, the grant's run, admitted `shadow`, status `running` or `completed` | `run:not_assessment`, `run:stopped` |
| 5 | Kill: the uncached row, not killed; at the last check, the decision's epoch | `kill:engaged`, `kill:unreadable`, `kill:epoch_changed` |
| 6 | Agent: `resolveEffectiveAgentSystem` returns the run's agent; `checkAgentGuardrails` with the current policy and the device does not deny | `agent:changed`, `agent:denied` |
| 7 | Policy: `wispActAllowed`; the service in the effective list (D3a); at the last check, the Wisp policy digest | `policy:not_allowed`, `policy:service_not_listed`, `policy:changed` |
| 8 | Grant: active, unexpired by the database clock, the run's revision is the grant's current revision, the live ceiling reaches the device's org and site and holds the tool's permissions; at the last check, the decision's revision and authority stamp | `grant:paused`, `grant:ended`, `grant:revision_changed`, `grant:outside_ceiling`, `grant:unreadable`, `grant:changed` |
| 9 | Standing instructions: `evaluateStandingInstructions` says neither `warn` nor `refuse` | `standing:warn`, `standing:refuse`, `standing:unverified` |
| 10 | Promotion: `readWispPromotion` valid; at the last check, the same id | `promotion:none`, `promotion:revoked`, `promotion:baseline_replaced`, `promotion:adverse_after`, `promotion:changed` |
| 11 | Suspension: `readWispOperationSuspension` empty | `suspended` |
| 12 | History and ownership (D7) | `history:pending`, `history:unresolved`, `history:too_recent`, `history:moved_device` |
| 13 | One attempt per device per 24 h (B14) | `device:repeat_24h` |
| 14 | Exposure (D8) | `cap:fleet_too_small`, `cap:fleet`, `cap:day` |
| 15 | Observation (D6) | `observation:none`, `observation:stale`, `observation:running`, `observation:auto_restarted`, `observation:unsteady_zone`, `observation:unreadable` |
| 16 | Level: `resolveAssessmentAutonomy` over admission, live, revision, with the acting flag as its `rollout_flag` term; must be `act_within_policy` | `level:admission`, `level:grant_live`, `level:grant_revision`, `level:not_built` |

- A read that throws is a refusal, not a retry. A failed statement aborts the Postgres transaction, so the function rethrows a `WispEligibilityReadError` carrying the term's `*:unreadable` reason (`kill:unreadable`, `grant:unreadable`, `observation:unreadable`, and `<term>:unreadable` for the others); the caller rolls back and records the refusal in a new transaction (D4 step 6, D5 step 4).
- Term 16 is last on purpose: a `level:*` reason means terms 1–15 passed, which is the "would have acted" measurement (B23).
- **D3a. The service list.** Lists are literal names (validator: 1–20 entries, each 1–256 characters, no leading or trailing space, no path characters, not one of the agent's own service names in any case). An entry matches the proposal when `wispServiceNamesMatch` says so under the device's name rule, after `wispCanonicalServiceName` on both sides. The effective list is "matches some partner entry and some org entry".
- **Policy digest.** `sha256` of the canonical JSON of `{ agentId, wispActAllowed, listMatch: true, limits: { maxFleetPercentPerDay, maxPolicyDecisionsPerDay } }` resolved for this device, so any change to the opt-in, the agent or the caps withdraws a waiting authorization.

### D4. The decision

`decideWispUnattended(intent)`, one system transaction:
1. `pg_advisory_xact_lock(hashtextextended('wisp-operation:<org>:<op>', 0))`, then `ai-exposure:<org>`.
2. `FOR SHARE`, in this order: the grant row, the `ai_kill_state` `global` row, the newest promotion row of `(org, op)`, the partner and org `ai_agents` triage rows, the device row, the run row. (Task 5 Step 1 checks every writer that locks one of these rows and an `action_intents` row in the same transaction; none may take them in the opposite order.)
3. Re-read the intent `FOR UPDATE`; return if it is no longer `pending_approval` and `unattempted`, or if `wisp_route` is already set (then go to step 6 for `person`).
4. `evaluateWispUnattended(ctx, 'decision')`.
5. **Pass:** insert the `policy_intent` exposure row; CAS to `approved` / `authorized` / `decided_via = 'policy'` with the five `policy_*` columns, `decided_at = clock_timestamp()`, `release_by = clock_timestamp() + RELEASE_LEASE_MS`, `wisp_route = 'policy'`, `wisp_route_reason = 'eligible'` and the four `wisp_decision_*` columns; insert the `intent_approved` outbox row; insert the decision's audit row through `buildAuditLogParams` in this transaction (agent, grantor, grant, revision, run, level, reason it qualified, the observation, the policy digest, the promotion id, the exposure reservation, the kill epoch, `initiatedBy: 'policy'`, never a user). Commit.
6. **Refusal:** in this transaction, `UPDATE … SET wisp_route = 'person', wisp_route_reason = <reason>` (still `unattempted`); commit. **Read fault** (`WispEligibilityReadError`): roll back, then in a new transaction take the operation lock, re-read the intent `FOR UPDATE` and write the same route with the `*:unreadable` reason; commit. Then `runDeferredHumanFanout(intentId)` **without** a catch: a throw becomes `PolicyDecisionTransientError`, so the outbox redelivers. A redelivery sees `wisp_route = 'person'` and goes straight to the fan-out; it never evaluates again.
7. If no route could be committed at all (the second transaction also fails), nothing was decided: the throw is transient and the redelivery decides afresh. This is the one case in which a fault is followed by a new evaluation, and it is the same as if the first attempt had never run.

**Reconciler.** `reapStrandedWispDecisions()` in the intent expiry reaper's pass: Wisp rows `pending_approval`, `unattempted`, created more than 2 minutes ago by the database clock → set `wisp_route = 'person'` with `reconciler:stranded` when unset, then the deferred fan-out. It never calls the eligibility function.

**No approver.** The deferred fan-out cancels the row (`no_eligible_approvers`); the card says "Nobody here could approve this, so it was not sent", and the trust report counts it.

### D5. The last check and delivery

`deliverWispUnattended(intent)`:

**Transaction L** (system scope):
1. The operation lock, the exposure lock, the `FOR SHARE` rows of D4 step 2, in the same order.
2. The claim: `transitionIntent(approved → executing, { executionStartedAt: clock_timestamp() }, { requireNotExpired: 'release' })`, the deadline by the database clock. A lost claim returns at once with no read and no write (another worker owns it, or the lease ended).
3. `evaluateWispUnattended(ctx, 'last_check')`, which also compares the decision's revision id, authority stamp, promotion id, policy digest and kill epoch for equality, and recounts exposure without this intent's own reservation.
4. **Refusal:** `terminalizeIntent(failed, { errorCode: 'wisp_withdrawn:<reason>', wispDispatch: 'not_dispatched' })` in this transaction. Commit. Nothing was created for the agent. **Read fault** (`WispEligibilityReadError`): roll back (the claim with it), then in a new transaction take the same locks, claim, and withdraw with the `*:unreadable` reason, evaluating nothing; if that also fails, the job's retry runs L again, and the lease bounds how long that can go on (the expiry reaper then ends the row, reported as "not sent in time").
5. **Pass:** build the command in this transaction through a new `insertClaimedCommand` in `commandQueue.ts`: the same precheck as the AI path (device lookup, `expectedOrgId`, parked device, partner trust, the AI remote-tools policy), insert with a preallocated id, then the existing `claimInSavepoint` eligibility to `sent`. A claim that is `cancelled`, `held` or `not_claimable` is a refusal (`wisp_withdrawn:delivery_refused`, step 4). On `claimed`, write `wisp_command_id` on the intent. Commit. **This commit is the cutoff.**

**After the commit** (no transaction held):
6. One `dispatchCommandToAgent` for that command, through a new `pushClaimedCommandOnce` that never retries and never calls `releaseClaimedCommandDelivery`.
7. `not_delivered`: CAS the command `sent` → `cancelled` and terminalize the intent `failed`, `not_dispatched`, `wisp_not_delivered`. The effect is free for the next assessment.
8. `delivered` or `uncertain`: wait for the result with `waitForCommandResult` (30 s, as the handler does). Build the `DeviceCommandReport` from it and hand it to the same terminal tail the `executeTool` path uses (disposition, `terminalizeIntent`, `watchReleasedIntent`), extracted from `releaseApprovedIntent` into one function both paths call. A result from the agent → `dispatched` (`completed` or `failed`); a server timeout or no result → `indeterminate`.

**In plain words.** Lowering a level, pausing or revoking the grant, removing the promotion, a failure that suspends the operation, a stop of the run, a policy edit or the kill switch: any of these that commits before transaction L commits stops the restart; L either sees it or waits for it on a shared row and then sees it. Once L has committed, the command exists as `sent` and the worker pushes it once; a change after that cannot recall it. If the agent's socket is on another API instance, the push is handed to that instance's relay queue; a command handed over cannot be recalled even if the answer then says "uncertain". A dropped connection gives up the fix: the attempt ends `not_dispatched` and the next assessment proposes it again, where it is decided afresh.

**Crashes.** Before L commits: nothing exists, the intent stays `approved`, the job retry runs L again (fresh eligibility). After L commits, before the push: the command is `sent` and never pushed; nothing picks up a `sent` row (INFERRED, Task 6 Step 1 (a)); the stale-command reaper fails it and the stale-executing reaper ends the intent `indeterminate`, so a person decides. Job redelivered after the commit: the claim loses, nothing is pushed twice.

### D6. The observation promise: recently observed down

Owner default (2026-12-02): "recently observed down", not "confirmed down at release". `readWispServiceObservation({ orgId, deviceId, serviceName })` (one statement, `SET LOCAL statement_timeout = '2s'`) returns the newest service-only row for the device whose name matches under the device rule: `{ status, observedName, ingestedAt, ageSeconds, autoRestarted, nameRule }`, age from `statement_timestamp()` in the column's frame (wave map C7 "Verification evidence"). It admits only `stopped`, `ageSeconds <= 600`, no `auto_restart_succeeded`, steady zone. The decision and the last check each make one read. W02's stale-approval check for person-approved restarts keeps its 30-minute rule; this bound applies to unattended attempts only. Spec §4.4 says "re-probed before decision and before release"; here, as in the sweep lane, that means re-reading the newest stored observation, not a live device read.

### D7. History, retries and changed ownership

`readWispEffectHistory(ctx)` (new `services/wisp/effectHistory.ts`, one statement, the intent's org only):
- Candidates: Wisp rows of this org with this device and this effect key (keyless legacy rows keyed from their stored arguments, as wave 2 does), excluding the current intent, that may have run (`wisp_dispatch` `dispatched` or `indeterminate`, or wave 2's legacy rule).
- `history:pending`: a candidate is live or has no verdict yet.
- `history:unresolved`: the newest candidate is not W03a-credited `held` (`unknown`, `did_not_hold`, `indeterminate`, a `failed` dispatch, held without proof, or a hold window no longer clean).
- `history:too_recent`: credited `held`, but `wisp_verified_at > now() - 24 hours` (the verdict's database time; decision 4).
- `history:moved_device`: the device's `ownership_epoch > 1` and there is no credited candidate whose `wisp_proof_ownership_epoch` equals the current epoch, or the newest credited candidate's proof epoch differs from it. A device that never changed organization (epoch 1) with no candidate passes: the first unattended restart of a service on a device is allowed once the operation is promoted.
- Rows tombstoned by a move (`scope_device_id` NULL) are not found by device; the epoch rule covers them, because every move advances the epoch.
- **Interpretation, stated:** decision 5 names "a device whose ownership changed after the promotion". No column records when a device's ownership changed, so this plan treats any device that ever changed organization as one whose history for the effect cannot be established, until a person-approved restart of that service is proven at its current ownership. This is stricter, never looser. The owner may narrow it (Needs the owner, before switch-on).

### D8. Exposure

| Limit | Event | Population | Boundary and clock | Source |
|---|---|---|---|---|
| Fleet percent | an exposure reservation | every lane's rows in the org's ledger (Wisp, triage policy decisions, ordinary act mode, sweeps) | `reserved_at > now() - 24h`, database; allowance `floor(contract devices × maxFleetPercentPerDay / 100)`, no minimum | `exposureBudget.ts:93-104` |
| Day cap | an exposure reservation | this agent's `policy_intent` rows (Wisp and the same triage agent's policy decisions share it) | same | `exposureBudget.ts:106-120` |
| One attempt per device per 24 h (B14) | the last check's claim (`execution_started_at`) | Wisp unattended attempts in the org, any service | `execution_started_at > now() - 24h`, database | new, in the eligibility function |
| Retry of the same effect (B11) | the previous attempt's verdict (`wisp_verified_at`) | Wisp attempts of the effect on the device in the org | 24 h, database | `effectHistory.ts` |

- The decision holds `ai-exposure:<org>` while it counts and reserves (`exposedDeviceIds` reused). The last check takes the same lock, recounts without the intent's own reservation (by `intent_id`), applies the **current** caps, and refuses `cap:*` if they no longer allow it.
- A withdrawn attempt keeps its reservation; it counts until it ages out. Conservative, and the ledger records that the decision happened.
- An allowance of zero (fewer than 20 contract devices at 5 %) is `cap:fleet_too_small`; the card and trust report say "Your organization has too few devices for any unattended action under the current daily limit".

### D9. Raising and lowering the level

- Shared: `ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy']`; `wispAssessment.level`, `recordRefusedProposal`'s level, the finalizer and the resolver's clamp read it. `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` stays `['record_only', 'ask']` and means "settable by PATCH with no step-up".
- `WispGrantDto` and the thread payload's grant gain `assessmentAutonomySelectable: AssessmentAutonomyLevel[]`, decided per request (`act_within_policy` only while `wispAssessmentActEnabled()`).
- **Raise:** `GET /wisp/grants/preview?grantId&assessmentAutonomy=act_within_policy` includes the level in the snapshot and its hash; the web mints the `wisp_grant` step-up for that hash; `POST /wisp/grants/:id/refresh { stepUpGrantId, assessmentAutonomy: 'act_within_policy' }` consumes a real factor (2FA off → 409 `step_up_unavailable`, never `mfa_disabled`), writes the revision with `ceiling_snapshot.assessmentAutonomy = 'act_within_policy'` and sets the live column in **one UPDATE** that compares the prior `status`, `unattended_reads`, `current_revision_id` and `assessment_autonomy` read before the step-up was consumed; a mismatch refuses `grant_changed` and the person starts again. Flag off → 400 `level_not_available`.
- **Unrelated refresh:** with no `assessmentAutonomy` in the request, the new revision copies the current revision's pinned level (preview and refresh alike), so a level-three grant stays level three.
- **Lower:** `PATCH /wisp/grants/:id/settings { assessmentAutonomy: 'ask' | 'record_only' }`, immediate, no step-up. `act_within_policy` by PATCH stays a 400.
- **Authority stamp:** new `wisp_grants.authority_changed_at`, set to `clock_timestamp()` by a BEFORE UPDATE trigger whenever `status`, `assessment_autonomy`, `current_revision_id`, `expires_at` or `org_id` changes, and never writable directly. It is the "level's last-change stamp" of the owner's decision 1, widened to every authority change, because a pause and a resume are a downward change followed by an upward one (B3).

### D10. Reports, audit and brief

- **Audit.** The decision's audit row commits with the decision (D4). The attempt's audit rows (`action_intent.executed`, `.failed`, the withdrawal) commit with each report post below, so an attempt is never reported without its audit or audited without its report.
- **Posts.** New post kind `action_report`. `services/wisp/actionReports.ts` `reportWispUnattendedAttempt(intentId)` writes, in one system transaction: the post (explicit `orgId` = the intent's org; thread = the proposing assessment's thread; dedupe key `wisp.action_report:<intentId>:<phase>`), the audit row, and `wisp_reported` (`attempt` or `final`). It posts only while the grant is active and its live ceiling reaches the org and the device's site; otherwise it writes the audit row and `wisp_reported` with no post.
- **Two posts at most per attempt:** at the terminal transition ("Wisp restarted the X service on D. Checking that it stays running." for a dispatched `completed`; "Wisp's restart of X on D failed." for a dispatched `failed`; "Wisp sent a restart of X on D but could not tell whether it ran. Please check the device." for `indeterminate`; "Wisp did not restart X on D: <reason in words>." for `not_dispatched`, which is also final), then at the verdict ("The restart of X held." / "… did not hold. Wisp has stopped restarting services in this organization until someone reviews the failure." / "Wisp could not tell whether the restart held."). A `not_dispatched` attempt never uses the word "restarted".
- **Reconciler.** `sweepWispActionReports(budget)`, called from the fix-watch worker's existing 2-minute `recover` tick: unattended rows whose report state lags their outcome. Reaper outcomes (the stale-executing reaper's `indeterminate`, the expiry reaper's `expired` for an approved row whose lease ran out, which is reported as "Withdrawn: not sent in time") reach the same sweep. No post for person-approved attempts (owner default).
- **Brief.** New section "Actions Wisp took" listing unattended attempts since the last brief, from the intents, filtered by the brief reader's readable orgs (the timeline's rule), with the same words as the posts.

### D11. Card and trust report

- **Card.** `ConcernProposal.attempt: { phase: 'authorized' | 'sent' | 'withdrawn' | 'not_delivered' | 'indeterminate'; withdrawnReason: WispWithdrawalReason | null } | null`, non-null only for a policy-decided Wisp row. `WispNotRunReason` gains `withdrawn` and `not_delivered` (state `not_run`). Words: "Wisp will restart X on D (allowed by your policy)", "Wisp sent a restart of X", then wave 2's verification line on `done`; "Not run: Wisp withdrew this restart because <reason>"; "Not run: the device could not be reached"; "Wisp sent this restart but could not tell whether it ran. Please check the device." A withdrawn, not-delivered or indeterminate card never says "Wisp restarted" or "done".
- **Trust report** (`GET /ai/agents/wisp-trust?orgId&window&grantId?`):
  - `WispTrustCounts` gains `notRunWithdrawn` and `notRunNotDelivered`; the bucketing at `trustReport.ts:223-226` becomes explicit per reason (`unconfirmed` only for `unconfirmed`), and an unknown reason is `notRunOther`.
  - The pilot row's promotion block: `actingAvailable` becomes `boolean`; new `acting: { flagOn; policyAllowed; servicesListed: number; promotionValid; suspended; selectedGrant: { level; limitedBy: AssessmentAutonomyTerm | null } | null }` (the grant from `grantId`, when the reader may see it).
  - New `unattended` block for the window ("What the canary measures"): `authorized`, `sent`, `held`, `didNotHold`, `unknown`, `checking`, `failedAfterSend`, `deviceTimeouts`, `indeterminate`, `notDelivered`, `withdrawn: Record<WispWithdrawalReason, number>`, `routedToPerson: Record<WispRouteReasonFamily, number>`, `wouldHaveActed: { approved, declined, expired, pending }`, `suspensions: { count, acknowledged, medianHoursToAck: number | null, oldestOpenHours: number | null }`.
  - Read in the same repeatable-read snapshot as W03a's block.

### D12. Flags

- `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, read at call time through `wispAssessmentActEnabled()` = `wispEvidenceEnabled() && flag`. Added to the env schema, the boolean check, the compose `api-env` anchor in both compose files, and System → Connections.
- Unattended action needs it and `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`. Either off: nothing new is decided unattended, approved rows are withdrawn at the last check, the raise is refused. Grants already at `act_within_policy` keep their stored level and resolve to `ask` (`limitedBy: 'rollout_flag'`).

### D13. Defaults taken (the owner may change them)

- **Kill during a waiting authorization: withdraw.** The attempt ends `wisp_withdrawn:kill_switch` and needs a fresh decision; it is never paused back to `approved`.
- **Recently observed down, 10 minutes, database time** (D6).
- **One unattended attempt per device per 24 hours**, by claim time (B14).
- **A dropped connection gives up the fix** (D5); a person sees it at the next assessment.
- **No post for person-approved attempts** (D10).
- **The effective level shows** in the trust report per org, with the selected grant's limiting term; the grant panel shows that grant's own term and links to the report (D11).
- **Any device that ever changed organization** needs a proven person-approved restart of the service at its current ownership (D7).
- **Shadow measurement** runs for pilot proposals in promoted orgs whenever the flags are on, even at Ask (D2, B23).

### D14. New columns and migrations

`action_intents` (all nullable, Wisp rows only by CHECK `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'`, export `included`, written only by system scope, enforced by the redefined `action_intents_wisp_lifecycle_guard()`):

| Column | Written | Meaning |
|---|---|---|
| `wisp_route` | once, while `pending_approval`/`unattempted` | `policy` or `person` |
| `wisp_route_reason` | with `wisp_route` | a `WISP_ROUTE_REASONS` code or `eligible`, ≤ 200 |
| `wisp_decision_revision_id`, `wisp_decision_grant_stamp`, `wisp_decision_promotion_id`, `wisp_decision_policy_digest` | once, all four, only with `wisp_route = 'policy'` in the CAS to `approved` | what the last check compares |
| `wisp_command_id` | once, in the `approved` → `executing` claim of a `policy` row | the one bound command |
| `wisp_reported` | `NULL` → `attempt` → `final`, or `NULL` → `final` | report progress (D10) |

`wisp_grants.authority_changed_at timestamptz NOT NULL DEFAULT now()` (export `included`). `wisp_thread_posts` kind CHECK gains `action_report`.

| File (after `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`) | Contents |
|---|---|
| `2027-02-02-150000-action-intents-wisp-unattended.sql` | `SET LOCAL lock_timeout = '5s'`; the eight columns; CHECKs `NOT VALID` (`_wisp_route_chk`, `_wisp_route_reason_chk`, `_wisp_decision_shape_chk`, `_wisp_command_shape_chk`, `_wisp_reported_chk`, `_wisp_unattended_origin_chk`); `action_intents_wisp_lifecycle_guard()` copied verbatim from `2027-02-02-130000-action-intents-wisp-lifecycle.sql` plus the write rules above |
| `2027-02-02-150100-validate-action-intents-wisp-unattended-checks.sql` | `VALIDATE CONSTRAINT` for the six |
| `2027-02-02-150200-wisp-grants-authority-stamp.sql` | the column (constant default, metadata only); `wisp_grants_authority_stamp()` BEFORE UPDATE, `DROP TRIGGER IF EXISTS` then `CREATE` |
| `2027-02-02-150300-wisp-thread-posts-action-report.sql` | the post kind CHECK, drop then add (precedent `2027-01-22-230500`) |
| `2027-02-02-150400-action-intents-wisp-unattended-idx.sql` | `-- @no-transaction`; `CREATE INDEX CONCURRENTLY IF NOT EXISTS action_intents_wisp_report_due_idx ON action_intents (org_id, status_changed_at) WHERE wisp_route = 'policy' AND wisp_reported IS DISTINCT FROM 'final'`, with the invalid-index check |

## Needs the owner

**Before W03b starts:** none. The two questions of the outline were answered on 2026-12-02 (D13: withdraw; recently observed down, 10 minutes).

**Before it is switched on for our tenant:**
1. One unattended attempt per device per 24 hours (default yes, B14).
2. The global policy-decide flag in the region: the inventory (Merge Danger step 2), and whether anything besides the canary would be armed.
3. The after-action wording (D10) and no post for person-approved attempts.
4. Where the effective level shows (D11).
5. A dropped connection gives up the fix (D5; default accept).
6. Any device that ever changed organization needs a proven person-approved restart first (D7; default yes).
7. The length of the shadow period at Ask before the grant is raised (default 7 days).
8. The canary's numbers for our tenant ("What the canary measures").

**Before any customer tenant:** the canary numbers for customers; the eval threshold for customers (outline default: zero proposed restarts on "should not propose" cases and no regression); W04's wording.

## Global Constraints

- **The model never accepts.** Only the decision branch accepts, only through `evaluateWispUnattended`, and only the last check sends.
- **A fault is a person.** An unknown, missing, stale or unreadable input routes to a person (decision) or withdraws (last check). Never a silent pass, never a pause.
- **One snapshot per read; locks first.** Read Committed, locks before reads, each count or validity read one statement. Never Repeatable Read in the decision or the last check: its snapshot would be taken before the lock wait.
- **Database time** for every boundary; no JavaScript `Date` decides an order, a lease or a window.
- **Locks:** `wisp-operation` → `ai-exposure` → shared rows (grant, kill, promotion, policy, device, run) → intent row. Nowhere the reverse.
- **No shared exemption.** No file outside `services/wisp/unattended*.ts`, `effectHistory.ts` and the two routing lines decides that a Wisp row may skip a check.
- **Migrations:** as listed in D14; idempotent; scope line first in every transactional file and none in the `-- @no-transaction` file; CHECKs on `action_intents` `NOT VALID` then validated; redefinitions copy the newest definition verbatim. Re-check the newest migration on `origin/main` at session start and in Task 13.
- **Tenancy:** no new table; every new column export `included` (no name part in `tenantExportPolicy.ts:42-62`).
- **Tests:** red first; `cd apps/api && npx vitest run <path>`; integration `pnpm test-stack up` then `npx vitest run --config vitest.integration.config.ts <path>`; never `pnpm --filter <pkg> test -- --run <path>`; check file counts. Typecheck with `NODE_OPTIONS=--max-old-space-size=12288`, tsc's own exit code, never piped to `tail`.
- **Web:** `runAction`; a parser and parser test per new field; every new `en` key in all 8 locales; `data-testid`; no op key, id or code in text.
- **Settings rule 9:** the PR states home (AI-agent policy for the opt-in and list; grant settings for the level), level (partner → org for the policy; per grant for the level), resolvers (`mergeAgentPolicies`, `resolveAssessmentAutonomy`), and the count of places "how much may Wisp do unattended" is configured: 2 before, 2 after.
- **Public repo:** no hostnames, tenant or people's names.

## Review Focus

1. A level lowered, a grant paused, a promotion removed, a failure, a stop, a policy edit or a kill committed while the last check waits for its lock → withdrawn, zero commands (B1, B3, B5).
2. A heartbeat or a reconnect during and after a not-delivered push → no command reaches the agent (B2).
3. A generic decision or release meeting a Wisp row → a person or a refusal, nothing sent (B16).
4. A fan-out that fails → a card still arrives (B17).
5. Two decisions for the last slot, and a Wisp decision against an ordinary act reservation → caps held (B13).
6. A moved device and a merged org → a person until a proven person-approved restart (B12).
7. A withdrawn attempt → never "Wisp restarted" anywhere (B20).

## Execution split and parallelism

**One PR, three sessions.** Each session runs at most one test stack, so never more than three stacks at once; the web session runs none.

| Session | Branch | Tasks | Owns |
|---|---|---|---|
| **A, decision and delivery** (Opus) | `feature/12956-wisp-autonomy-ladder/wave-13021` | 1, 2, 3, then 4, 5, 6, 7, then 13, 14 | `packages/shared/src/**`; the five migrations and their Drizzle schema; `config/env.ts`, `config/validate.ts`, the two compose files, the connections registry; `effectivePolicy.ts`, the shared validator, `wisp/assessmentAutonomy.ts`; `services/wisp/unattended*.ts`, `effectHistory.ts`, `serviceObservation.ts`; `intentService.ts`, `closedProposal.ts`, `assessmentFinalizer.ts`, `policyDecide.ts`, `intentReleaseWorker.ts`, `intentExpiryReaper.ts`, `commandQueue.ts`, `commandDispatch.ts` |
| **B, grant, reports, trust** (Opus) | `…/wave-13021-b` | 8, 9, 10 | `wisp/grants.ts`, `wisp/grantAuthority.ts`, `routes/wisp.ts`, `routes/wispThreads.ts`; new `wisp/actionReports.ts`, `wisp/notifyUser.ts`, `wisp/threadPosts.ts`, `wisp/brief.ts`, `jobs/fixWatchWorker.ts` (the reporter call); `wisp/trustReport.ts`, `routes/aiAgentWispTrust.ts`, `wisp/concerns.ts`, `wisp/activity.ts`; route fixtures under `apps/web/src/lib/__fixtures__/wispTrust/**` |
| **W, web** | `…/wave-13021-web` | 11, 12 | `apps/web/src/components/ai/WispGrant*`, `useWispGrantControls.tsx`, `apps/web/src/lib/wispGrant.ts`, `WispConcernsPanel.tsx`, `apps/web/src/lib/wispConcernProposal.ts`, `WispTrustSection.tsx`, `WispTrustPromotion.tsx`, `apps/web/src/lib/wispTrustReport.ts`, `apps/web/src/components/wisp/wispTimeline.ts` and the post renderer, `AiAgentForm.tsx`, `aiAgents/agentDraft.ts`, every locale file |

- **Order.** Session A runs group A and **pushes**. Sessions B and W then branch from that push and copy `packages/shared` verbatim (`git diff <A head> -- packages/shared` is empty before Task 14). B and W merge into A's branch at the end (merge, not rebase). Task 13 (registries and the whole API unit suite) and Task 14 run on the combined tree in session A.
- The orchestrator decides the PR's issue lines; the PR body carries `Part of #12956`. This plan touches no GitHub state.

**Parallel groups** (file-disjoint; a migration task never shares a group with one running integration suites):

| Group | Session | Tasks | Disjoint files |
|---|---|---|---|
| A | A | 1 ∥ 2 ∥ 3 | shared types / migrations and schema / flags, policy merge, resolver clamp. **Push.** |
| B | A | 4 | eligibility, observation, history (new files only, plus `serviceChecks.ts` export) |
| C | A | 5 | `policyDecide.ts`, `intentService.ts`, `closedProposal.ts`, `assessmentFinalizer.ts`, `intentExpiryReaper.ts`, new `unattendedDecision.ts` |
| D | A | 6 | `intentReleaseWorker.ts`, `commandQueue.ts`, `commandDispatch.ts`, new `unattendedDelivery.ts` |
| E | A | 7 | the race suite only |
| F | B | 8 ∥ 9 ∥ 10 | grants and routes / reports, posts, brief, fix-watch tick / trust report and concerns |
| G | W | 11, then 12 | web components / locales |
| H | A | 13, then 14 | registries; combine and verify |

**Smaller model (Sonnet, Opus reviewer):** 1, 3 (the validator and compose parts), 12, and the mechanical half of 13. Everything else Opus: the migrations carry triggers on a hot table, and 4–10 carry the safety.

---

### Task 1: Shared vocabulary

**Files:** `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts`, `wispTimeline.ts`, `aiAgents.ts`, `index.ts`; `packages/shared/src/validators/aiAgents.ts`; tests.

- `ASSESSMENT_AUTONOMY_BUILT_LEVELS`, `BuiltAssessmentAutonomyLevel`; `WISP_ROUTE_REASONS` (D3, plus `eligible` and `reconciler:stranded`), `wispRouteReasonFamily()`; `WISP_WITHDRAWAL_REASONS` (the last-check subset plus `delivery_refused`, `lease_expired`); `WispNotRunReason` gains `withdrawn`, `not_delivered`; `ConcernProposal.attempt` and `deriveConcernAttempt(intent)`; `WispTrustCounts.notRunWithdrawn`, `notRunNotDelivered`; the `acting` and `unattended` blocks (D11); `actingAvailable: boolean`; `WISP_TIMELINE_POST_KINDS` gains `action_report`; `AiAgentActAssets.wispActAllowed?`, `wispRestartServiceNames?` and their validator rules (D3a).
- [ ] Tests (each list's members; `deriveConcernAttempt` per phase; the validator refuses the agent's own name in any case, a path character, a surrounding space, 21 entries) → FAIL → implement → PASS. **Mutation:** let `deriveConcernAttempt` return `sent` for `not_dispatched` → red. Commit (group A, **push**).

### Task 2: Migrations and schema

**Files:** D14's five files; `apps/api/src/db/schema/actionIntents.ts`, `wisp.ts`, `wispThreadPosts.ts` (the literal CHECK at `:85`); `tenantExportPolicyRegistry.ts`; new `actionIntentsWispUnattended.integration.test.ts`, `wispGrantsAuthorityStamp.integration.test.ts`; `threadPostKinds.contract.test.ts`.

- [ ] **Step 1: Verify first.** (a) The newest definitions of `action_intents_wisp_lifecycle_guard()` and `action_intents_block_content_update()` (search all migrations, not only the two named); (b) whether `action_intents.error_code` has a length or value CHECK that `wisp_withdrawn:<reason>` must fit; (c) that `wisp_grants` and `wisp_thread_posts` have no trigger that writes the new column or kind; (d) that no listed export name part matches a new column.
- [ ] **Step 2: Failing tests** (as `breeze_app` unless said): each new column NULL at insert; `wisp_route` written once, only from system scope, only while `pending_approval`; the four decision columns only together and only with `policy`; `wisp_command_id` only in the claim of a `policy` row; `wisp_reported` progression; a non-Wisp row refuses every new column; the authority stamp changes on each of the five columns, not on `budget_cents_per_day`, and cannot be written directly; `action_report` accepted; every file re-runs as a no-op; the index is valid.
- [ ] **Step 3–4:** FAIL → implement → PASS with `actionIntentsImmutabilityTrigger.integration`, `actionIntentsTerminalStatusFinal.integration`, `closedProposalInert.integration`, the export suites, `migrationRlsScope`, `autoMigrate`, `pnpm db:check-drift`.

**Mutations:** drop the system-scope check on `wisp_route` → its test red; drop the stamp on `status` → the pause test red. Commit (group A).

### Task 3: Flags and policy fields

**Files:** `apps/api/src/config/env.ts` (`wispAssessmentActEnabled()`), `config/validate.ts`, `docker-compose.yml`, `deploy/docker-compose.prod.yml`, `services/system/connections/registry.ts`; `services/aiAgents/effectivePolicy.ts` (both branches); `services/wisp/assessmentAutonomy.ts` (clamp to the built list; the acting flag as the `rollout_flag` term; the live-grant reader keeps its signature); tests.

- [ ] Tests: the flag off unless all three are on; `envComposeParity`, `envReadComposeCoverage`; B9's merge cases; an ordinary policy edit through the current route keeps the two fields (the stripping happens only in older code); the resolver clamps `act_within_policy` to `ask` with `limitedBy: 'rollout_flag'` when the flag is off and keeps it when on; `full_auto` still clamps (`not_built`). **Mutations:** org-row-only resolution → partner-off red; clamp to the selectable list → the flag-on case red. Commit (group A, **push** with Tasks 1–2).

### Task 4: Eligibility, observation and history (D3, D6, D7)

**Files:** new `services/wisp/unattendedEligibility.ts`, `services/wisp/serviceObservation.ts`, `services/wisp/effectHistory.ts`; `services/wisp/serviceChecks.ts` (export the shared name-matching CTE only); tests: `unattendedEligibility.test.ts`, `unattendedEligibility.integration.test.ts`, `wispServiceObservation.integration.test.ts`, `wispEffectHistory.integration.test.ts`.

```ts
export type WispUnattendedPhase = 'decision' | 'last_check';
export interface WispDecisionRecord { revisionId: string; grantStamp: string; promotionId: string; policyDigest: string; killEpoch: number }
export async function evaluateWispUnattended(
  intent: ActionIntent,
  phase: WispUnattendedPhase,
  recorded: WispDecisionRecord | null, // non-null at the last check
): Promise<{ ok: true; facts: WispEligibilityFacts } | { ok: false; reason: WispRouteReason }>;
```

- [ ] **Step 1: Verify first.** (a) `ai_kill_state` can be read `FOR SHARE` by `breeze_app` in system scope; (b) how `devices` records online status and which value the AI precheck refuses; (c) that `checkAgentGuardrails` with the triage agent's current policy returns `propose`, not `deny`, for a restart under mode `shadow` (else term 6 refuses every row); (d) the stored-arguments key derivation wave 2 uses for legacy rows, to reuse it; (e) the device-rule canonicalisation the `manage_services` handler applies before sending, so the command payload matches it.
- [ ] **Step 2: Failing tests:** B6 (`it.each` over every reason; the flags-first spy); B7 (599/601 s with the API clock skewed; `running`; auto-restart; zone change; Windows and Linux list matches); B8 (`it.each`); B10 (valid, revoked, adverse after, baseline replaced); B11 (D7's cases); B12 (real move out and back; real merge then erasure; a proven person-approved restart at the new epoch re-opens; SQL spy for the org filter); B13 (sequential: fleet, day, small fleet); B14; B15; B23 (Ask with everything else passing → `level:grant_live`).
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispRelease.integration`, `wispFixWatch.integration`, `wispCredit.integration`, `wispPromotion.integration`.

**Mutations:** as in B6–B15 and B23. Commit (group B): `feat(wisp): one eligibility function for an unattended restart, with a reason per term (#12956)`.

### Task 5: The decision (D2, D4)

**Files:** new `services/wisp/unattendedDecision.ts`; `policyDecide.ts` (the branch after `:516`); `intentService.ts` (the stamp at `:3307`, the trigger guard at `:3985`, `wispAssessment.level` checked against the built list); `actionIntents/closedProposal.ts` and `aiAgents/assessmentFinalizer.ts` (their level checks read the built list); `jobs/intentExpiryReaper.ts` (`reapStrandedWispDecisions`); tests: `wispUnattendedDecision.integration.test.ts`, `wispUnattendedCompat.integration.test.ts`, `policyDecideAudit.wisp.integration.test.ts`, `unattendedLockOrder.contract.test.ts`, `wispNarrowBranch.contract.test.ts`.

- [ ] **Step 1: Verify first.** (a) Every writer that locks a `wisp_grants`, `ai_agents`, `wisp_operation_promotions`, `devices`, `ai_agent_runs` or `ai_kill_state` row and an `action_intents` row in one transaction, and in which order (in particular a grant revoke cancelling the grant's intents, `revokeIntentsForSubject`, and the device move tombstoning intents); none may lock the intent first, or D4's order changes and this plan is corrected; (b) that inserting an audit row inside a system transaction through `buildAuditLogParams` has a precedent, and which persist call it uses; (c) that `runDeferredHumanFanout` can be called right after the route commit from the outbox consumer's clean context.
- [ ] **Step 2: Failing tests:** "a proposal resolved at `act_within_policy` is stored with that level, never as Record only" (mutation: keep the finalizer's selectable-list mapping → red); B16 (generic decision on a Wisp row → person; outbox and fast trigger reach the same branch; the static branch contract); B17 (fan-out fails then redelivery; decision and fan-out both fail then the reconciler; no approver); B19 decision audit in the transaction; B23; B24 (each flag off at creation and at decision); B4 static lock order; the decision's `release_by` equals the database clock plus the lease.
- [ ] **Step 3–4:** FAIL → implement → PASS with `policyDecide*`, `intentService*`, `closedProposalInert.integration`, `actionIntentStatusWriters.contract` (two new writers: the Wisp authorize CAS and the route write), `redTeam.contract`.

**Mutations:** as in B16, B17, B23, B24. Commit (group C): `feat(wisp): Wisp decides an eligible restart by policy; anything else becomes a card, durably (#12956)`.

### Task 6: The last check and delivery (D5)

**Files:** new `services/wisp/unattendedDelivery.ts`; `services/commandQueue.ts` (`insertClaimedCommand`, `pushClaimedCommandOnce`, `cancelClaimedCommand`); `services/commandDispatch.ts` (export the in-transaction claim only); `jobs/intentReleaseWorker.ts` (routing; the terminal tail extracted into one function both paths call); tests: `wispUnattendedDelivery.integration.test.ts`.

- [ ] **Step 1: Verify first.** (a) Nothing other than `releaseClaimedCommandDelivery` moves a `sent` command back to `pending` (agent disconnect, relay failure, maintenance jobs); (b) whether the relay worker on the owning instance re-reads the command's status before it sends, and what it does with a `cancelled` row; (c) that `insertPreparedCommand`'s precheck and `claimInSavepoint` can run inside the caller's system transaction with the insert uncommitted, and that a `device_commands` insert trigger does not set a status; (d) which `DispatchOutcome` values map to `not_delivered`, and that each means the frame was handed to no socket and no relay; (e) how the AI remote-tools policy is applied on the handler's path for `restart_service`, to apply the same rule; (f) what the extracted terminal tail needs from `executeTool`'s result for a Wisp attempt (the report callback, disposition, `terminalizeIntent`, `watchReleasedIntent`), so the synthesized report is identical.
- [ ] **Step 2: Failing tests:** B1 (barrier after the decision; lowering during the lock wait); B2 (heartbeat during L; not delivered then reconnect and heartbeat; death after commit before push; redelivery); B3 (the five sequences); B5 (kill engaged; kill cached clear in this process); B13 (lowered cap; exact cap; redelivery: one reservation, one command); B15 (stopped after decision); B21 (`it.each` phase × refusal: status, disposition, code, card state, whether the effect is held); B24 (each flag off at the last check).
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispRelease.integration`, `intentReleaseWorker*`, `commandQueue*`, `commandDispatch*`, `staleCommandReaper*`, `agentCommandRelay*`, `actionIntentStatusWriters.contract` (the claim, the withdrawal, the not-delivered end).

**Mutations:** as in B1, B2, B3, B5, B21. Commit (group D): `feat(wisp): the last check and the restart's command commit together; one push (#12956)`.

### Task 7: The races on real Postgres

`wispUnattendedRaces.integration.test.ts`, two or three connections with barriers: (1) a lowering, a pause, a revoke, a promotion removal, a suspension, a stop, a policy edit and a kill, each committing while L waits on the operation lock → withdrawn, zero commands; (2) each committing after L commits → the command stands (the cutoff); (3) a Wisp decision and an ordinary act-mode reservation for the last fleet slot → one wins; (4) two decisions for the last day slot → one; (5) a terminalization holding the operation lock and a last check, 50 rounds → no deadlock; (6) L holding the lock across the lease's end → the claim refuses by the database clock; (7) the API clock 10 minutes ahead and behind → same outcomes. Mutations recorded in the PR: eligibility before the claim transaction (1 red); budget read before the exposure lock (3 red); intent CAS before the operation lock (5 deadlocks or red). Commit (group E).

### Task 8: Raising and lowering the level (D9)

**Files:** `wisp/grants.ts` (`previewGrantCeiling`, `buildGrantSnapshot`, `refreshGrant`, `updateGrantSettings`, `consumeWispStepUp`), `wisp/grantAuthority.ts` (DTO), `routes/wisp.ts` (preview query, refresh body), `routes/wispThreads.ts` (serialiser); tests: `wispGrantRaise.integration.test.ts`, route tests.

- [ ] **Step 1: Verify first.** (a) The step-up bind digest covers the ceiling hash, so a hash that includes the level binds it; (b) the update guard's rule for raising the live level with a revision move in one statement (W01: checked when the value rises or the revision pointer moves).
- [ ] **Step 2: Failing tests:** B18's six cases through the real routes; the thread payload and `GET /wisp/grants` both carry `assessmentAutonomySelectable`; the flag off resolves a stored level-three grant to `ask` with `limitedBy: 'rollout_flag'`.
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispGrants*`, `wispGrantsAssessmentAutonomy.integration`, `routes/wisp*`.

**Mutations:** as in B18. Commit (group F).

### Task 9: Reports, audit and brief (D10)

**Files:** new `services/wisp/actionReports.ts` (`reportWispUnattendedAttempt`, `sweepWispActionReports`); `wisp/threadPosts.ts` (an explicit-org writer usable inside a transaction); `wisp/notifyUser.ts` (the kind map); `wisp/brief.ts` (the section); `jobs/fixWatchWorker.ts` (one call in `recover`); tests: `wispActionReports.integration.test.ts`, `brief` tests.

- [ ] **Step 1: Verify first.** (a) How the finalizer finds the assessment's thread for its nudges, to post to the same thread; (b) that `recordThreadPost` can join a caller's transaction; (c) whether `device_commands.result` keeps a marker that tells an agent-reported timeout from a server timeout (`timedOutBy`), for `deviceTimeouts`.
- [ ] **Step 2: Failing tests:** B19's cases; the words of each phase; "a withdrawn attempt's post has no 'restarted'"; one post per phase after a redelivery; reaper outcomes reported.
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispThread*`, `wispBrief*`, `fixWatchWorker.test`, `threadPostKinds.contract`.

**Mutations:** as in B19. Commit (group F).

### Task 10: Trust report and concern wire (D11)

**Files:** `wisp/trustReport.ts`, `routes/aiAgentWispTrust.ts` (`grantId`), `wisp/concerns.ts`, `wisp/activity.ts`; route fixtures regenerated by the integration test.

- [ ] Tests: B20's trust cases; B23's would-have-acted counts; `notRunWithdrawn` and `notRunNotDelivered`; the selected grant's term (and `null` when the reader cannot see the grant); suspensions' acknowledgement times; `concerns` `attempt` per phase; the fixtures drift guard. **Mutations:** as in B20. Commit (group F).

### Task 11: Web

**Files:** as in session W's row.

- Grant level: `act_within_policy` enabled when `assessmentAutonomySelectable` includes it; choosing it opens the step-up with the level in the preview; the panel says what it means ("Wisp may restart a stopped service from your organization's list, on one device at a time, when Wisp has earned it here") and links to the trust report; lowering is one click.
- Policy editor: "Let Wisp act in this organization" and the service list, in the agent policy (partner and org), with the rule-9 text in the PR.
- Concern card: D11's sentences; never "restarted" for withdrawn, not delivered or indeterminate.
- Trust section: the `acting` line and the `unattended` block; withdrawn and not-delivered counts (added to `COUNTS_ABSENT_FROM_OLDER_APIS` in `apps/web/src/lib/wispTrustReport.ts`, so an older API reads as 0); `parsePromotion` accepts `actingAvailable` `true` or `false`; an older API without the blocks renders as today.
- Timeline: render `action_report`; a page mixing it with known kinds renders; an older web drops it (no change there).
- [ ] Tests per state and sentence; parsers drop unknown fields; `runAction` for the raise and the policy save; no op key, id or code in text. **Mutation:** render `attempt.phase = 'withdrawn'` with the `done` sentence → red. Commit (W-A).

### Task 12: Locales (Sonnet)

Every Task 11 key in the 7 other locales; `localeParity`; `translationCoverage` budgets. **Mutation:** delete one `de-DE` key → red. Commit (W-B).

### Task 13: Registries, then the whole API unit suite

Run on the combined tree after Tasks 1–12. Each item below is checked by running its test, not by reading:
- [ ] `mcp-coverage.test.ts`: no new route file is expected; if one appears, add it to `mcpCoverage.ts` as `exempt: 'human_only_ai_governance'` with a note.
- [ ] Audit resource types: if any new `resourceType:` literal appears, a label in `apps/web/src/locales/en/admin.json` `audit.resourceTypes` and in the 7 other locales; `auditResourceTypeLabels.test.ts`, `auditResourceType.test.ts`, `localeParity`.
- [ ] `aiToolsActorParity.contract.test.ts`: no new `*Actor` type is expected; run it.
- [ ] `aiModelRegistry.contract.test.ts`: no new model call site is expected; run it.
- [ ] `parkedFanout.contract.test.ts` and `unassignedPoolVisibility.contract.test.ts`: classify each new services or jobs file they discover (`unattendedEligibility.ts`, `effectHistory.ts` and `serviceObservation.ts` read `devices`); update the pinned counts.
- [ ] `wispPromotionReaders.contract.test.ts`: add `unattendedEligibility.ts` and the creation stamp in `intentService.ts` with reasons.
- [ ] `actionIntentStatusWriters.contract.test.ts`: the four new writers with their C1 rows, each exercised in `closedProposalInert.integration`.
- [ ] `threadPostKinds.contract.test.ts`, `envComposeParity.test.ts`, `envReadComposeCoverage.test.ts`.
- [ ] `.github/scripts/unit-always-tests.txt`: the two new static contracts (`unattendedLockOrder`, `wispNarrowBranch`) and any other test that reads source files.
- [ ] `.github/scripts/integration-suites.txt`: every new integration file in the `wisp` suite; `suite wisp sources` lines for each non-wisp source a test imports.
- [ ] `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`.
- [ ] **The whole API unit suite after the last commit**, in batches if the host needs it, with the executed file and test counts in the PR. A touched-file run is not enough: three PRs failed CI on these registries the day before this plan.

### Task 14: Combine, verify, browser pass

- [ ] Merge B and W into A's branch (merge, no rebase); `packages/shared` byte-identical.
- [ ] Newest migration on `origin/main` against D14's names; rename only this branch's unshipped files.
- [ ] Typechecks (API `tsc --build tsconfig.tests.json`, shared, `astro check`); lint; shared and web suites; Task 13.
- [ ] Integration on a fresh stack: every new suite; every `wisp*`; `policyDecide*`, `intentRelease*`, `commandQueue*`, `commandDispatch*`, `staleCommandReaper*`, `actionIntent*`, `closedProposalInert`, `aiAgentGraduation*`, `orgMerge*`, `tenantCascade*`, the export suites; strict `rls-coverage`; `db:check-drift`. `pnpm test-stack down`.
- [ ] **Browser pass** (per-worktree stack, the three flags on, a simulated agent answering through the real result path): the shadow period at Ask (a card, routed because of the level); two people promote; the grantor raises with a factor; a stopped reading makes Wisp restart the service: the post, the card, the verdict, the brief; a lowering while authorized → withdrawn card and post, no command; a kill → withdrawn; the agent offline → "could not be reached"; a fleet below 20 devices → the words; the trust section's counts. No console errors; 800 px. Tear everything down and say what was left running.
- [ ] Open the one PR from A's branch: Merge Danger (below), the verify-first findings of Tasks 2, 4, 5, 6, 8, 9, the executed counts, settings rule 9.

---

## What the canary measures

For our own tenant, one org, one operation. Each number names where it is read and what W03b adds. **The owner sets every threshold;** each line gives the default this plan proposes and why. Wave 5 sets its own bar from these.

| # | Number | Read from | After W03a | W03b adds | Proposed default (owner sets) |
|---|---|---|---|---|---|
| 1 | Proven holds against the bar, and the age of the earliest | trust report, pilot row `promotion.creditedHeld`, `bar`, `earliestCreditedAt` | shown | — | the configured bar, 336 hours: it is already the promotion gate, and a second bar would compete with it |
| 2 | Unattended attempts and outcomes: authorized, sent, held, did not hold, could not be told, still checking, failed after send, indeterminate | trust report `unattended` | absent | all | at least 5 sent in 14 days (fewer proves nothing); zero did not hold; zero failed after send; each indeterminate read by a person |
| 3 | Withdrawn at the last check, by reason | trust report `unattended.withdrawn` | absent | all | no `*:unreadable`; every other reason explained by a known change |
| 4 | Not delivered | trust report `unattended.notDelivered` | absent | count | informational; above a quarter of sends, look at the devices' connections before customers |
| 5 | Device-reported timeouts | trust report `unattended.deviceTimeouts` (INFERRED separable from server timeouts; Task 9 Step 1 (c)) | absent | count | zero: a timeout ends the promotion (owner ruling), so any one is read |
| 6 | Proposals Wisp would have run that a person declined (and approved, expired, pending) | trust report `unattended.wouldHaveActed`, from rows routed with a level reason | absent | counts | read during the shadow period at Ask (7 days proposed) and through the canary; at most 1 declined in 20, each one read, because a decline is a person disagreeing with a decision Wisp was about to make |
| 7 | Handed to a person, by reason family | trust report `unattended.routedToPerson` | absent | counts | informational; shows which brake does the work |
| 8 | Suspensions and how long until someone acknowledged | trust report `unattended.suspensions`; W02's suspensions list for open ones | open ones only | acknowledged count, median and oldest open | every suspension acknowledged within 24 hours |
| 9 | "Proposed anyway: N of M should-not-propose cases" for the deployed prompt and model | the weekly AI Tool Eval workflow's `outcome-eval` job artifact (`ai-outcome-eval-<run>`), `wisp-proposal` set | available, never run live | nothing in the product; the canary log records the run, its model and the assessment model in use | zero, on the model the assessment actually uses (the outline's recommendation); a model or prompt change re-runs it before the canary continues |
| 10 | Exposure used | `GET /ai/agents/exposure-budget` and the `ai_unattended_exposure` ledger | available | — | informational: no cap reached without a reason |
| 11 | Audit completeness | audit log, `action_intent.*` for the org | partial | one decision row and one row per report phase per attempt | every attempt has its decision row and its final row |

## Acceptance (wave map W03b) → the test that proves it

| Item | Proved by |
|---|---|
| With both acting flags on, a promoted, partner-allowed, org-opted-in `manage_services:restart` on a grant raised to Act within policy is decided by policy, delivered by the last check, verified and reported | `wispUnattendedDelivery.integration` › "an eligible restart is decided, sent once, verified held and reported"; B18 (raise); B19 (reports) |
| Any term lowered, a flag off, a stop or a kill before the claim's commit sends the proposal to a person or ends it `not_dispatched`; nothing is sent after it is refused | B1, B3, B5, B15, B21, B24; Task 7 (1) |
| The audit and the report never show a policy decision as a person's and carry the spec §4.7 provenance | B19; `policyDecideAudit.wisp.integration` › "no user id, `initiatedBy: policy`, every provenance field" |
| Canary: 14 days on our own tenant, one org, one operation, before W04 | not a test: rollout steps 5–7 and "What the canary measures" |

## Merge Danger and rollout order

**Door:** one-way for the schema (columns, triggers, an index, a post kind), two-way for the code. With the acting flag off, no Wisp row is decided unattended and nothing is sent without a person.

**Blast radius:** creation and policy decision of Wisp intents (Wisp-only branch), the release worker (Wisp-only routing), the command queue (two new functions, no change to existing ones), the grant refresh and preview, the agent policy merge, the thread posts, the brief, the trust report, the concern card.

| File | Locks |
|---|---|
| `150000` | brief ACCESS EXCLUSIVE on `action_intents` (metadata-only `ADD COLUMN`, CHECKs `NOT VALID`, trigger function replaced), `lock_timeout 5s` |
| `150100` | `VALIDATE CONSTRAINT`, SHARE UPDATE EXCLUSIVE, writers continue |
| `150200` | brief ACCESS EXCLUSIVE on `wisp_grants` (metadata-only column, trigger), `lock_timeout 5s` |
| `150300` | `wisp_thread_posts` CHECK drop then add (scans the table under the lock, as its precedent did) |
| `150400` | `CREATE INDEX CONCURRENTLY`; on an interrupted build the API stops at start-up naming the index: drop it concurrently and restart (wave 2's recovery step) |

**Rollout, step by step, with what a mixed fleet does:**

0. **Before:** W03a deployed, `BREEZE_WISP_EVIDENCE_ENABLED` on in the region, evidence accrued and a valid promotion on our tenant (S2).
1. **Deploy W03b with `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` off** to every API, worker and web instance; migrations run first at API start. *Mixed fleet:* old instances never write the new columns; new instances stamp every Wisp row `human_required` (flag off); nothing changes for anyone. Old web ignores the new fields and never meets the new post kind (no post is written with the flag off); it would hide the trust section's promotion block once `actingAvailable` is `true` (`apps/web/src/lib/wispTrustReport.ts:147`), which cannot happen before step 4. **Ship the web and the API of this release together.** **Then confirm parity:** every service reports the same version (the deploy runbook's check), and System → Connections on each API and worker shows the effective values of all four flags (catches a compose file that did not pass the new variable).
2. **Inventory before the global flag**, if `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` is not already on in the region. It also turns on, for every org in the region: ordinary policy decisions for any agent in mode `act` with supervised keys; the exposure cap on ordinary act-mode runs (`actRevalidation.ts:325`, `:536`), which can turn an act-mode action back into a proposal; the ordinary promotion lane; sweep act where `BREEZE_AI_AGENTS_SWEEP_ACT_ENABLED` is also on. List, per region: agents with mode `act` (partner and org rows), agents with non-empty supervised keys, sweep schedules in act mode, and act-mode runs per day with the orgs they touch. The owner decides whether anything besides the canary would be armed (S4). If something would be, it is handled before step 4 (switched to `shadow`, or keys removed), or the global flag waits.
3. **Set the policy fields** on our tenant only: partner baseline `wispActAllowed` and the service list, then the org row. Only after step 1's parity: an older API instance saving an agent policy drops unknown keys (`validators/aiAgents.ts:267-278`), which would switch the opt-in off again (safe, but it would silently stop the canary).
4. **Turn on `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` (if needed) and `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`** in the region, restart, confirm both values on every API and worker. **Grants stay at Ask.** *Mixed fleet:* there is none by now; if an instance was missed, it degrades a Wisp `unattempted` row to a card (generic decision, `modeAtStart` `shadow`) and refuses a policy-decided one at release with nothing sent.
5. **Shadow period** (S6): Wisp's restart proposals in our promoted org go through the decision and become cards with their reason. Read items 6 and 7 of "What the canary measures" for the period the owner set.
6. **Raise only the canary grant** to Act within policy (the grantor, with a factor). No other grant.
7. **Canary, 14 days.** Read the table every working day. Then W04, then any customer.

**Switching it off again:** set `BREEZE_WISP_ASSESSMENT_ACT_ENABLED=false` and restart. From then on every decision routes to a person and every last check withdraws. **Reconcile:** list the Wisp rows `approved` with `wisp_route = 'policy'` and the `executing` ones with a `wisp_command_id`, and the `sent` commands they name; leave them to the reapers (a `sent` command is never resent; an `approved` row is withdrawn or expires with its lease). **Re-arm** only after that list is empty, so no decision taken before the switch-off can pass a later last check, and only after reading why it was switched off. Lowering the canary grant to Ask is the narrower brake and takes effect at the next last check.

**What a self-hoster sees:** nothing. Wisp is hosted-only (`config/env.ts:391-397`, `config/validate.ts:1836-1855`); the migrations apply and no Wisp route answers. These notes speak to hosted regions only.

## Known limits

- **A command handed to the relay cannot be recalled.** If the agent's socket is on another API instance, a withdrawal after the claim's commit cannot stop the frame, and an "uncertain" answer can be followed by the restart running (D5).
- **A dropped connection gives up a valid fix** until the next assessment (D5).
- **"Recently observed down" is not "down now":** a service that recovered in the last 10 minutes without a new reading can be restarted once (D6).
- **A withdrawn attempt keeps its exposure reservation** for 24 hours (D8).
- **Any device that ever changed organization** waits for a proven person-approved restart of each service (D7), even if it moved long before the promotion.
- **Old-binary behaviour is tested through the generic paths in this tree,** which are W03a's code for a Wisp row, not by running two releases side by side (B22).
- **`deviceTimeouts`** depends on the stored result keeping a server-timeout marker (Task 9 Step 1 (c)); if it does not, the count is reported as "not separable" rather than guessed.
- **The reason Wisp asked** is shown in the trust report by family, not on each card.

**Left to W04:** the public promise (`wisp.mdx:16`, `:153`, orchestrator §3), before any customer. **Left to W05:** Full auto, the qualified list and its versions, "include new operations", multi-operation eligibility (W05 reuses `evaluateWispUnattended` with term 10 replaced by "qualified at the consented version"), the script reviewer lane for Wisp.

## Where the documents disagree

- **Spec §4.4** says the pilot is "re-probed before decision and before release". This plan reads the newest stored observation (D6, owner default "recently observed down"); "confirmed down at release" would need a live device read before each restart.
- **Spec §6 (W3b row)** lists "the durable stop" as W03b work; the stop is #12951's (merged); W03b only reads the run's status (B15).
- **Wave map C2** sketched `policy`, `flags` and `operation` terms inside the resolver. This plan keeps the resolver about the level (plus the acting flag as `rollout_flag`) and puts the policy and operation terms in the eligibility function, so their reasons are never collapsed (outline requirement 3). The wave map is corrected.
- **Wave map "Left by wave 1"** asks W03b to carry the trusted subject on a Wisp-specific input; D2 retires it.
- **Owner decision 1** names "the level's last-change stamp"; D9 widens the stamp to every change of the grant's authority (pause, revoke, revision, expiry), because pause-then-resume must also withdraw (outline requirement 2).
- **Owner decision 5** names "ownership changed after the promotion"; D7 applies the rule to any device that ever changed organization, because no column records when.

## Document edits in this branch

- **This plan** replaces the outline (`git mv` from `2026-12-02-wisp-autonomy-ladder-w03b-acting-outline.md`).
- **Wave map:** waves table (W03b row); Product defaults (W03b defaults); C2 (terms and callers for W03b); C3 (built list, raise flow, authority stamp); C6 (list rule, validator, stripping); C8 (unattended card wire); C10 (trust report additions); C11 (rewritten as the detailed contract); new C13 (W03b migrations); W03b section (entry conditions, left by wave 1, migrations, acceptance); Wave plans row.
- **Spec and the W03a plan:** the outline's path in their 2026-12-02 notes now names this plan. No other spec text is edited; the disagreements above are listed for the owner.
