---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#13021
planned_against: 274d9660503a37f3531ebc5a2ccf6937118f5963
revised: 2026-12-02 (second version) — revised after an independent design review of the first version and the owner-side rulings that followed it (card first; authority read at the last moment; a 120-second authorization; unconfirmed outcomes suspend; one attempt per run and an organization allowlist; one-shot delivery). The outline's contracts C-1 to C-4 and requirements 1 to 11 are carried into B1–B28 (map in "Outline requirements").
---

# Wisp Autonomy Ladder W03b: Acting (Act within Policy) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This is the first code that lets Wisp change a device without a person approving it.** It restarts one named, stopped service on one device, in an organization named in a deployment setting, for an operation two people promoted on Wisp's own proven record. It ships switched off. Every requirement **B1–B28** has a named failing test and a mutation that exercises the property. Do not weaken one to make a test pass. Where something cannot be proven, a person decides.

**Goal:**
- **Card first.** Every Wisp proposal becomes a person's Ask card exactly as today. For a candidate (a pilot restart on a grant at Act within policy, in an allowed organization), the push to approvers is held back for a short time while Wisp's decision runs from the outbox.
- **Decide once.** The decision either wins the card for policy (closing the approval requests as handled by Wisp under policy) or leaves it with the person for good. A person approving and policy deciding race on one compare-and-set; exactly one wins. The attempt is single-use: a redelivered event never decides twice.
- **Last check and delivery.** Within 120 seconds of the decision, one transaction takes a small set of locks, re-reads every authority from scratch, and creates the device command already claimed for sending. Then at most one socket write, bound to a deadline and to the exact live connection. Only positive evidence that nothing was written lets Wisp say the restart was not sent; anything else is "could not confirm", and that suspends the operation until a person looks.
- **Report and measure.** Every unattended attempt is audited, reported in the thread with what is actually known, shown on its card and in the trust report, and counted in a canary report built on an exact cohort.

**Architecture:**
- No new table. Four nullable Wisp-only columns on `action_intents` (the single-use decision reason, the promotion id the decision used, the one bound command, the report progress) and one new thread post kind.
- One eligibility function (`services/wisp/unattendedEligibility.ts`), called by the decision and by the last check. One availability predicate (`wispActingAvailable(orgId)`), called by every surface that offers or uses the level.
- The decision is the Wisp consumer of the creation outbox event. The last check is a Wisp-only branch of the release worker that reuses the existing release checks and replaces only the act-mode admission and supervised-key consent with the Wisp promotion and grant checks.
- One-shot delivery is an opt-in path for these commands only: four shared delivery functions gain an optional mode; every other command keeps today's behaviour ("Shared delivery functions that change").
- Flags: `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` (new), `BREEZE_WISP_ACT_ORG_IDS` (new, empty by default), plus `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` and W03a's `BREEZE_WISP_EVIDENCE_ENABLED`.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, BullMQ, Redis, Vitest (API, web, shared), Postgres RLS, React islands. **Go agent: no change.**

**Spec:** §3.4, §3.5, §3.8, §4.2, §4.3 (level 3), §4.5, §4.6, §4.7, §4.8, §5, §6 W3b, §8 decisions 6, 8, 9, 12, §9. Wave map: C2, C3, C6, C7, C8, C10, C11, C13, W03b.

## Code facts this plan rests on

Read on `origin/main` at `274d966050`. **Verified** = read at the cited line during this plan's research, by the author or a delegated read-only pass over the same checkout, and re-checked where the design review questioned it. **INFERRED** = not read; the task step named beside it reads it first.

**Creation and the human decision**
- `createActionIntent` stamps every Wisp row `human_required` (`apps/api/src/services/actionIntents/intentService.ts:3307`); fans out to approvers when the state is `human_required` (`:3845`); writes the `intent_created` outbox row in the same transaction (`:3876-3882`); after commit it notifies approvers of an agent-origin intent (`:3999-4010`). Two post-commit guards keep Wisp rows out of the policy trigger: `!wispAssessment` and `scopedAttemptAllowed`, which admits only sweep findings (`:3975-3986`). Verified.
- A person's decision locks the intent `FOR UPDATE` before any approval row (`apps/api/src/services/approvals/decideApprovalRequest.ts:1748-1753`), wins on `status = 'pending_approval'` (`:2084-2091`), and in the same system-scope transaction marks the other pending approval requests `expired` (`:2104-2116`). Approval statuses: `pending`, `approved`, `denied`, `expired`, `reported` (`apps/api/src/db/schema/approvals.ts:22-28`). Verified.
- The release lease: `RELEASE_LEASE_MS = 10 min` (`intentService.ts:592`). The claim compares `COALESCE(release_by, expires_at) > now()`, the transaction-start time (`:4622-4633`). Verified.

**Policy decision today**
- `attemptPolicyDecision` returns unless `unattempted` (`apps/api/src/services/actionIntents/policyDecide.ts:516`), then checks the global flag (`:518`), the deadline with the API clock (`:530`), current mode `act` (`:582`), `modeAtStart` `act` (`:597`), supervised keys in current and snapshot policy (`:602`, `:621`), the sweep gate (`:634`), a cached kill read (`:645`), live guardrails (`:657`). `runAuthorizeTransaction` takes `ai-exposure:<org>` (`:322`), checks fleet and day caps (`:333-356`, `floor()`, no minimum), reserves (`:358-370`), CASes with API-clock `decidedAt`/`releaseBy` (`:373-396`) and writes `intent_approved` (`:403`); audit and notification follow the commit (`:686`, `:703`). Verified.
- `computeExposureBudget`: every lane's rows in the org in the trailing 24 h by `reserved_at` (`apps/api/src/services/actionIntents/exposureBudget.ts:93-104`); this agent's `policy_intent` rows for the day cap (`:106-120`); `exposedDeviceIds` (`:71`). Ordinary act mode inserts its ledger row whether or not the global flag is on, and takes the exposure lock and enforces the cap only when it is on (`apps/api/src/services/aiAgents/actRevalidation.ts:325-370`, `:536`). The ledger has `run_id NOT NULL` and a nullable `intent_id` (`apps/api/src/db/schema/aiUnattendedExposure.ts:36`, `:39`). Verified.

**Release today**
- A Wisp restart is claimed and its sample read in one transaction (`claimWispServiceRestart`, `apps/api/src/jobs/intentReleaseWorker.ts:1303-1346`): the claim CAS locks the intent first, and a refusal then reaches `terminalizeIntent`, which takes `wisp-operation:<org>:<op>` after that (`:898-904`). Routing `:1528-1537`; revalidation `:1557`; `kill_switch_engaged`, `grant_inactive` and `grant_ceiling_unavailable` pause back to `approved` (`:279`, `:1566`); a cached kill read before dispatch (`:1782`); `executeTool` with a Wisp report callback (`:1845-1848`, `:1956`). Verified.
- Release recomputes the argument digest, checks the live tool tier (`apps/api/src/services/actionIntents/revalidateRelease.ts:479-531`), re-validates the registry entry of a policy decision and refuses with the global flag off (`:172-215`, `:189`). Agent authority checks the grant ceiling with the tool's permissions against the real target (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts:294-300`), refuses a policy decision whose run was not admitted `act` (`:365`), runs guardrails against snapshot and current policy (`:373-399`), checks supervised keys (`:425-443`) and the kill epoch (`:465`). Verified.
- Assessment admission snapshots the level (`apps/api/src/services/aiAgents/runService.ts:1531-1537`) and forces `shadow` (`:1634-1637`). `maxDevicesPerRun` is documented as not enforced (`:92`). The run loop finishes a run with outstanding proposals as `awaiting_approval` (`apps/api/src/services/aiAgents/runLoop.ts:3901-3905`). Verified.

**Command delivery today**
- The ordinary AI path inserts `pending` (`apps/api/src/services/commandQueue.ts:1686-1714`), claims for the WebSocket (`:1808`), makes up to three attempts on `offline` (`:81-82`, `:1857-1886`) and on `not_delivered` returns the row to `pending` for the heartbeat (`:1887-1888`). `restart_service` is not interactive (`:557-577`). Reconnect claims nothing; the next heartbeat does (`apps/api/src/routes/agentWs.ts:3316-3326`; `apps/api/src/services/commandDispatch.ts:385`, `:511-529`). Verified.
- `aiInsertQueuedCommandInTransaction` applies the AI remote-tools policy and inserts through `insertQueuedCommandInTransaction` on the caller's transaction (`apps/api/src/services/aiDispatch.ts:240-249`; `apps/api/src/services/commandQueueInsert.ts:34-84`, which checks deliverability and inserts `pending`). The public claim `claimPendingCommandForDelivery` joins the ambient system context, runs the heartbeat's eligibility in a savepoint, and can leave the row `pending` on `held`, a lock conflict or `not_claimable` (`commandDispatch.ts:67-110`, `:206-236`). Verified.
- `dispatchCommandToAgent` (`apps/api/src/services/agentCommandRelay.ts:524-540`): local socket first (`:548-555`); refuses inside a held DB context (`:563-569`); else a relay job on the owning instance with `expiresAt = now + 5 s` (`RELAY_DELIVERY_DEADLINE_MS`, `:185`; transport deadline 7 s, `:195`), at most once by a Redis send claim (`:637-660`). Outcomes and their disposition (`:214-249`): `sent` → delivered; `indeterminate` → uncertain; `offline`, `expired`, `owner_mismatch`, `infrastructure_error` → not delivered. Verified.
- The relay consumer (`apps/api/src/jobs/agentCommandRelayWorker.ts:88-150`) checks `expiresAt`, the connection, the presence lease and its connection token, takes the send claim, opens the envelope, re-checks `expiresAt`, then calls `sendCommandToAgent`; on `false` it releases the send claim and acks `offline`. It never reads the command row. Verified.
- `sendCommandToAgent` (`agentWs.ts:5553-5596`) looks the connection up by agent id, refuses a parked or untrusted connection before writing, and catches a throw from `ws.send` together with its bookkeeping, returning `false` either way. Each local connection carries a `connectionToken` (`agentWs.ts:327`, `:3099`). Verified.
- The stale-command reaper fails `sent` rows after the command timeout and expires `pending` rows at `deliver_by` (legacy rows by the undelivered timeout), storing `{status: 'timeout', timedOutBy: 'server'}` (`apps/api/src/jobs/staleCommandReaper.ts:620-711`); a late agent result can overwrite that (`apps/api/src/services/commandResultAcceptance.ts:139-156`). An agent-reported `timeout` is stored as `failed` (`apps/api/src/services/storedCommandResult.ts:40-54`), so it cannot be told reliably from another agent failure. Verified.
- Disposition: agent provenance with `completed` or `failed` → `dispatched`; other statuses and server outcomes → `indeterminate`; `no_row`/`refused_before_send` → `not_dispatched` (`apps/api/src/services/actionIntents/wispDisposition.ts:114-125`). The handler maps `restart` to `restart_service`, waits 30 s (`apps/api/src/services/aiToolsScripts.ts:1138-1164`). Verified.

**Kill switch and partner switch**
- `readAiKillState` caches for 5 s and fails closed (`apps/api/src/services/aiKillState.ts:65`, `:133-160`); `readAiKillStateRow` is uncached (`:207-230`); `bumpAiKillState` updates the `global` row (`:251-290`). Verified.
- The partner's Wisp switch is a row in `wisp_partner_nudge_settings`; a missing row means enabled (`apps/api/src/db/schema/wispNudgePreferences.ts:44-47`; `apps/api/src/services/wisp/partnerSettings.ts:60-68`). Turning it off commits the row, then pauses grants in an after-commit callback (`partnerSettings.ts:78-103`). Verified.

**Wisp services (W02, W03a)**
- Operation lock key (`apps/api/src/services/wisp/effectIdentity.ts:117-119`), taken first by the acknowledgement (`apps/api/src/services/wisp/operationSuspension.ts:347`), the verdict (`apps/api/src/services/wisp/serviceVerification.ts:585`), the promotion executor (`apps/api/src/services/aiAgents/supervisedKeyGrant.ts:650`) and the merge (`apps/api/src/services/orgMergeCustomExecutors.ts:718`); an operator revoke updates the promotion row without it (`apps/api/src/services/wisp/promotions.ts:225-246`). Verified.
- Suspension reader and adverse predicate (`operationSuspension.ts:122-160`, `:199`); W03a promotion validity imports the adverse time (`promotions.ts:145`). The acknowledgement is write-once and the lifecycle guard accepts it only on an adverse attempt (`apps/api/migrations/2027-02-02-130000-action-intents-wisp-lifecycle.sql:319-345`; CHECK `:144-149`). Verified.
- `readWispPromotion` is one statement (`promotions.ts:128-162`); readers pinned by `apps/api/src/__tests__/wispPromotionReaders.contract.test.ts:25-49`. Verified.
- Credit: `readWispLane` reads candidate names, then runs one CTE (`apps/api/src/services/wisp/wispCredit.ts:257`, `:305-316`); its credit predicate is at `:378-390`. No reader selects "the newest attempt of an effect on a device that may have been sent, and whether it is credited". Verified.
- Effect guard: `not_dispatched` frees an effect; a possibly-sent attempt without a verdict holds it (`apps/api/src/services/actionIntents/wispEffectGuard.ts:88-130`). Verified.
- Names: `wispServiceNamesMatch` canonicalises both inputs (`effectIdentity.ts:55`, using `wispCanonicalServiceName`, `:40`); `wispServiceDispatchName` gives the spelling sent to the agent (trimmed; one `.service` removed under the systemd rule; case kept) (`apps/api/src/services/wisp/serviceNames.ts:49-62`). `readNewestServiceSample` returns `{status, fresh, autoRestarted, nameRule}` with a 30-minute window and 60 s of future skew (`apps/api/src/services/wisp/serviceChecks.ts:112-156`, `:255-285`). Verified.
- Device ownership epochs: `device_ownership_epochs (device_id, epoch, org_id, cause, started_at)` (`apps/api/migrations/2026-12-17-130000-device-ownership-epochs.sql:49-60`). Verified.
- Level: the four selectable-list consumers (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:307-308` maps other levels to `record_only`; `intentService.ts:1789`; `apps/api/src/services/actionIntents/closedProposal.ts:282`; `apps/api/src/services/wisp/assessmentAutonomy.ts:53`). The live-level reader uses the API clock for expiry (`assessmentAutonomy.ts:105-120`). Verified.
- Grants: `resolveGrantCeiling` accepts any revision of the grant and compares expiry with the API clock (`apps/api/src/services/wisp/grantAuthority.ts:704`, `:732-743`); the ceiling hash folds the level only when not `ask` (`:393-395`). `refreshGrant` consumes the step-up before its transaction and returns `mfa_disabled` with 2FA off (`apps/api/src/services/wisp/grants.ts:261-283`, `:490`); its UPDATE compares `status` and `unattendedReads` only (`:521`). The grant guard refuses any change of `org_id` (`apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql:44-51`). Verified.
- Standing instructions: `evaluateStandingInstructions` returns `none`, `warn` or `refuse` (`apps/api/src/services/wisp/standingInstructionGate.ts:122-149`); human release acts on `refuse` only (`apps/api/src/services/wisp/standingInstructionRelease.ts:32-41`). Verified.
- Posts: `recordThreadPost` takes an explicit org and dedupes on `(thread_id, dedupe_key)` (`apps/api/src/services/wisp/threadPosts.ts:126-155`); `notifyUser` derives the org from a check-in, specialist or concern input, else null (`apps/api/src/services/wisp/notifyUser.ts:409`); the timeline shows a null-org post to every reader of the thread (`apps/api/src/services/wisp/threadTimeline.ts:227-238`); a brief is stored with no org (`apps/api/src/services/wisp/brief.ts:479-503`). Verified.
- Trust report: promotion block in one repeatable-read transaction, with the second-approver check after it (`apps/api/src/services/wisp/trustReport.ts:494-553`); not-run rows bucketed `service_running` vs everything else (`:223-226`); windows 7, 30 or 90 days by intent creation (`apps/api/src/routes/aiAgentWispTrust.ts:95-103`). Verified.
- Runs: `STOPPABLE_RUN_STATUSES` includes `awaiting_approval` (`apps/api/src/services/aiAgents/runStop.ts:52`); a stop writes `cancelled` (`:141-144`). Verified.
- Policy: `mergeAgentPolicies` rebuilds `actAssets` as `{scriptIds, supervisedActionKeys}` (`apps/api/src/services/aiAgents/effectivePolicy.ts:308-314`); the validator strips unknown keys (`packages/shared/src/validators/aiAgents.ts:267-278`). Verified.

**Shared vocabulary, web, flags, registries**
- `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only', 'ask']` (`packages/shared/src/types/wispAutonomy.ts:34`); `WispNotRunReason` (`:199`); proposal states (`:213-260`). `actingAvailable: false` is a literal type (`packages/shared/src/types/wispTrust.ts:122`). The web timeline throws on a non-empty page with no known post kind (`apps/web/src/components/wisp/wispTimeline.ts:105-109`); the trust parser drops a promotion unless `actingAvailable === false` (`apps/web/src/lib/wispTrustReport.ts:147`). Verified.
- `wispEnabled()`, `wispEvidenceEnabled()`, `policyDecideEnabled()` (`apps/api/src/config/env.ts:112-114`, `:391-409`); Wisp needs `IS_HOSTED` and 2FA in production (`apps/api/src/config/validate.ts:1836-1855`); flags reach `api` and `worker` through the `api-env` anchors (`docker-compose.yml:22`, `:416`, `:434`; `deploy/docker-compose.prod.yml:18`, `:422`, `:454`). System → Connections is `apps/api/src/system/connections/registry.ts:237` and reports the serving API process only. Verified.
- Global policy-decide readers: `routes/aiAgents.ts:753`, `:941`, `:1268`; `routes/config.ts:43`; `intentService.ts:1304`; `policyDecide.ts:518`; `revalidateRelease.ts:189`; `actRevalidation.ts:325`, `:536`; `supervisedKeyGrant.ts:364`. Verified.
- Registries: `apps/api/src/services/mcpCoverage.ts` (classification is per route file) with `apps/api/src/__tests__/mcp-coverage.test.ts`; `apps/api/src/services/auditResourceTypeLabels.test.ts`; `apps/api/src/services/aiToolsActorParity.contract.test.ts`; `apps/api/src/services/aiModels/aiModelRegistry.contract.test.ts`; `apps/api/src/__tests__/parkedFanout.contract.test.ts`, `unassignedPoolVisibility.contract.test.ts`; `.github/scripts/unit-always-tests.txt`, `.github/scripts/integration-suites.txt` (wisp suite `:478-514`); `apps/api/src/services/actionIntents/actionIntentStatusWriters.contract.test.ts` (`:64`); `apps/api/src/services/wisp/threadPostKinds.contract.test.ts`. Verified.
- Newest migration on `origin/main`: `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`. Nested transactions: `withDbTransaction` (`apps/api/src/db/index.ts:1202-1206`; catch outside it). Verified.

## Entry conditions

**To start building** (all true today): W03a merged (#13030, `274d966050`); #12950 done (PR #13019 merged); #12951 done (PR #13039 merged); #12952's Wisp outcome eval merged (PR #13037; the issue stays open for sets this wave does not need); #13033 done (PR #13038 merged); the owner rulings needed before the start were made on 2026-12-02 (D15).

**To switch on for our own tenant** (none true today; "by step" is the rollout step that must not start before it holds):

| # | Condition | By step |
|---|---|---|
| S1 | W03b, including the changed person-approved claim, on every API, worker and web instance; effective configuration verified on each API and each worker separately | 3 |
| S2 | Evidence collection on; on the canary org the proven count at the bar, the earliest proof at least 336 hours old, a valid promotion by two people | 5 |
| S3 | A completed live run of the `wisp-proposal` outcome eval for the deployed model, prompt, tool set and revision, with nonzero scored cases and none unscored, and the owner's number met | 7 |
| S4 | The global policy-decide flag's inventory and the owner's ruling, as its own step | 3 |
| S5 | The "before switch-on" rulings | 5 |
| S6 | The Ask sample period read | 7 |

**To offer it to any customer:** the canary report meeting the owner's numbers over 14 days; W04 deployed; the eval number for customers.

## Requirements (B1–B28)

| # | Requirement | Task | Failing test | Mutation that must turn it red |
|---|---|---|---|---|
| B1 | **Card first.** Creation of every Wisp proposal commits the intent, its approval requests and the `intent_created` outbox row together, with no eligibility and no promotion read. A candidate is marked in that outbox row only; only the Wisp consumer acts on the mark | 5 | `wispCardFirst.integration` › "promotion and eligibility readers throwing: the card is still created"; `wispCardFirstReaders.contract.test` (no eligibility, promotion, observation or exposure reader reachable from `createActionIntent`) | call `readWispPromotion` in the creation transaction (both red) |
| B2 | **One compare-and-set decides.** Policy wins only by a CAS on `status = 'pending_approval' AND wisp_unattended_reason IS NULL` that, in the same transaction, marks the still-pending approval requests `expired` in system scope; a person's approval and the policy decision race on that row and exactly one wins | 5 | `wispCardFirst.integration` › barriers: "person approves while the decision holds the intent", "decision wins while the person's request waits": one winner, the loser's writes absent | drop `status = 'pending_approval'` from the Wisp CAS (both win, red) |
| B3 | **Single-use.** Once `wisp_unattended_reason` is set, by a decision, a refusal, a fault or the hold-back timer, no event authorises the intent; the timer commits the person's ownership before it notifies approvers | 5 | `wispCardFirst.integration` › "event redelivered after a refusal", "after a fault", "after the timer": no authorisation; "timer: the notifier sees the committed reason" | notify before the timer's write (notifier assertion red); separately, CAS without `wisp_unattended_reason IS NULL` (redelivery red) |
| B4 | **Ask is never evaluated for acting.** Only a row created at `act_within_policy` (its recorded `assessment_autonomy`) in an available org is a candidate. An Ask row in an available org gets a read-only sample whose reason starts `sample:`; it takes no lock, reserves nothing and can never be authorised | 5 | `wispCardFirst.integration` › "Ask row with every other term passing: `sample:level`, no reservation, still pending, approvers notified at once" | decide candidacy from the live grant level instead of the recorded one (red) |
| B5 | **The cutoff.** The last-check transaction takes the operation lock, the exposure lock, `FOR SHARE` on the global kill row and on the grant row, then the intent row, and reads every authority after the lock waits, immediately before claiming the command. A kill, or a pause, revoke or lowering of the grant, that commits before the claim commits prevents the restart | 6, 7 | `wispUnattendedRaces.integration` › "kill commits while the last check waits for its lock: withdrawn", "kill issued after the share lock is held: it waits; the command stands; the kill commits after"; the same pair for pause, revoke, lowering | drop `FOR SHARE` on the kill row (the second case shows a kill committed before the claim commit and a command, red) |
| B6 | **Lock order, both paths.** Operation → exposure → kill row → grant row → intent everywhere W03b locks; the person-approved Wisp claim takes the operation lock before its CAS | 6 | `unattendedLockOrder.contract.test`; `wispUnattendedRaces.integration` › "person-approved claim and unattended last check on the same row, opposite starts forced by barriers: no deadlock" | revert the person-approved claim to CAS-then-lock (deadlock test red) |
| B7 | **120-second authorisation, database time after lock waits.** The decision sets `release_by = clock_timestamp() + 120 s` and refuses a proposal whose approval deadline has passed by `clock_timestamp()`; the last check compares `release_by > clock_timestamp()` after its lock waits | 5, 6 | `wispUnattendedRaces.integration` › "lock held across `release_by`: withdrawn `lease_expired`", "approval deadline passed while waiting: not authorised"; "API clock skewed ±10 min: same outcomes" | compare with `now()` (lock-held test red) |
| B8 | **The last check starts from scratch.** Every term is re-read; only the promotion id and the kill epoch are compared with the decision | 6 | `wispUnattendedDelivery.integration` › "revoke then re-promote: withdrawn `promotion:changed`", "kill then clear: `kill:epoch_changed`", "lowered and raised again within 120 s: proceeds" (documented) | compare promotion validity instead of id (red) |
| B9 | **Existing release checks still apply.** The Wisp branch runs the digest recompute, live tier, registry entry, guardrails against snapshot and current policy, and the tool's permissions against the real target; it replaces only `modeAtStart` `act` and supervised-key consent, through a consent value only the eligibility function creates; the command is built from the freshly locked intent | 6 | `wispUnattendedDelivery.integration` › `it.each`: registry entry removed, protected resource added, allowlist narrowed, tier raised, grantor lost the permission, scope tombstoned → withdrawn; `wispNarrowBranch.contract.test` | skip the registry check in the Wisp branch (red); separately, build the command from the intent loaded before the lock (tombstone red) |
| B10 | **A fault belongs to the person.** Fallible reads run in `withDbTransaction`, caught outside it; a fault records the person's ownership (decision) or a withdrawal (last check) in the same outer transaction with the locks still held | 5, 6 | `wispUnattendedRaces.integration` › "worker A faults on a read while worker B waits on the operation lock: B finds the person's reason and does nothing", "the fault-recording write itself fails: nothing authorised; the timer gives it to the person" | roll back the outer transaction on a fault (B authorises, red) |
| B11 | **One eligibility function, one availability predicate.** Availability (`wispActingAvailable(orgId)`: evidence, acting and policy-decide flags, and the org in `BREEZE_WISP_ACT_ORG_IDS`) is read first; each term returns its own reason; the same predicate gates selection, preview, refresh, the decision and the last check, keyed on the target org | 3, 4 | `unattendedEligibility.integration` › `it.each` over each reason with one changed property of an eligible row; "two failing terms: the earlier reason"; "org removed from the setting: decision and last check refuse, preview and refresh refuse"; flags off at the real entry points | check the setting only in the grant routes (decision case red) |
| B12 | **Observation.** One statement returns the newest service-only reading for the device whose name matches under the device rule (`wispServiceNamesMatch`, once), with observed name, status, auto-restart flag and database ingestion time; it admits only `stopped`, age between −60 s and 600 s inclusive by `clock_timestamp()`, no auto-restart, no equally recent conflicting reading; the command carries `wispServiceDispatchName` | 4, 6 | `wispServiceObservation.integration` › exactly 600 s admits, 601 s refuses, 61 s in the future refuses, a tie of `stopped` and `running` refuses, a process row is ignored; `wispUnattendedDelivery.integration` › "the command payload's name is the dispatch name" | canonicalise names before calling the matcher (Linux double-suffix case red); separately, drop the future bound (red) |
| B13 | **Pilot shape and policy fields.** Tier 3 live classification, `supervised`, one device, scope = argument, a literal name valid under the device rule, not the agent's own service, not macOS; `wispActAllowed` partner and org; the service in both lists under the device rule; the partner's Wisp switch read directly (absent row = on); the agent enabled | 3, 4 | `unattendedEligibility.integration` › one case per property on an otherwise eligible real target; "partner switch off, grants not yet paused: refused"; `effectivePolicy.wisp.test` › missing and empty at each level, "Windows and Linux devices give different matches for the same lists" | resolve the opt-in from the org row only (partner-off red); separately, read the partner switch through the grants (switch-off-before-pause red) |
| B14 | **Retries need a proven hold.** For the same effect, device and org, the newest attempt that may have been sent (ordered by `COALESCE(execution_started_at, status_changed_at, created_at) DESC, id DESC`, legacy rows included, the current intent excluded) must be credited `held` by W03a's predicate with `wisp_verified_at` at least 24 h old; none at all passes | 4 | `wispEffectHistory.integration` › verdict 23 h 59 vs 24 h 00 (status time set far older, so only the verdict time decides); unknown; indeterminate; did not hold; held without proof; a legacy unresolved row; "a later not-sent row does not clear it" | measure from `status_changed_at` (red); separately, drop the credit predicate (held-without-proof red) |
| B15 | **Devices whose ownership started after the promotion.** If the current epoch's `started_at` is later than the promotion's `promoted_at`, Wisp needs a credited, person-approved attempt of this effect in this org whose proof epoch is the current epoch; only this org's rows are read | 4 | `wispEffectHistory.integration` › real move out and back (re-promote as needed so only the epoch rule refuses); "a credited policy-approved attempt at the new epoch does not reopen it"; "a credited person-approved one does"; SQL spy for the org filter | accept a policy-approved proof (red) |
| B16 | **Exposure and one attempt per run.** Under the exposure lock: one unattended attempt per assessment run (the run's ledger rows, a withdrawn authorisation counts, a redelivery reuses its own row); fleet and day caps with today's populations; the last check recounts excluding exactly its own reservation (by `intent_id`), keeps rows with null `intent_id`, and applies the current caps | 5, 6, 7 | `wispUnattendedRaces.integration` › "a Wisp decision and an ordinary act reservation race for the last fleet slot", "second proposal of the same run: person `run:slot_used`", "redelivery: one ledger row"; `wispUnattendedDelivery.integration` › "cap lowered: withdrawn", "exactly at the cap", "null-intent rows still count"; "19 devices at 5 %: `cap:fleet_too_small`" | read the budget before the exposure lock (race red); separately, exclude rows by run instead of intent (redelivery red) |
| B17 | **One unattended attempt per device per 24 h**, by claim time, excluding the current intent; a definitely-not-sent withdrawal does not count | 4 | `unattendedEligibility.integration` › "first attempt claims", then "a second service on the same device within 24 h: person"; "after a withdrawal: allowed" | include the current intent (first attempt refuses itself, red) |
| B18 | **Run states.** `running`, `awaiting_approval` and `completed` are admitted; `cancelled` refuses at the decision and withdraws at the last check | 4 | `wispUnattendedDelivery.integration` › from real finalization through the outbox: "parked run admitted", "stopped before the decision", "stopped after it", "agent disabled while the run is parked" (the agent term refuses) | admit only `running`/`completed` (parked case red) |
| B19 | **No pending command survives.** Command insert, command claim and the intent's `approved → executing` transition that binds `wisp_command_id` run in one nested transaction, rolled back on any outcome other than `claimed` and a won transition; the ordinary dispatch helper is never called | 6 | `wispUnattendedDelivery.integration` › claim forced `held`, `not_claimable`, lock conflict, lost transition: after commit no `device_commands` row exists and the next heartbeat claims nothing | insert outside the nested transaction (a pending row survives, red) |
| B20 | **At most one socket write.** The hand-off carries an absolute deadline taken at the last check and the exact connection token; both are checked synchronously at the write; the one-use send claim is kept once a write may have begun; no queue retry and no return to `pending`. Only positive pre-write evidence cancels the command and ends the attempt `wisp_not_delivered`; a write that may have begun is "could not confirm"; an agent result that arrived first is honoured | 6 | `wispOneShotDelivery.integration` › local reconnect after the last check (token mismatch: not delivered); relay: deadline passed before write, owner mismatch, stalled job redelivered after a write (no second write), `ws.send` throws (could not confirm, claim kept), result arrives before the cancel (honoured) | release the send claim after a write exception (redelivery writes twice, red) |
| B21 | **Other commands unaffected.** Without the opt-in, the four changed functions behave exactly as before | 6 | the existing suites of the four functions, unchanged; `oneShotEquivalence.test` (each branch of the producer and the consumer with and without the option); `oneShotDelivery.contract.test` (only `unattendedDelivery.ts` opts in) | make the consumer's `offline` path skip the claim release for every job (equivalence red) |
| B22 | **Unconfirmed outcomes.** The stale-executing reaper reads the bound command's accepted result and classifies from it when there is one. A policy-authorised attempt that remains unconfirmed suspends the operation for the org until a person acknowledges it, and does not end the promotion: "blocks unattended work" = W02's adverse attempts plus these; "ends a promotion" = W03a's, unchanged | 6, 9 | `wispUnconfirmed.integration` › "worker dies after the device replied failed: the reaper records `dispatched`/`failed`, the promotion ends", "dies before the push: unconfirmed, suspended, promotion still valid", "acknowledged: unblocked", "acknowledgement view shows a late device result" | include unconfirmed attempts in the promotion predicate (promotion-still-valid red); separately, reap without reading the command (first case red) |
| B23 | **Each outcome has a durable surface and the right action.** Approve only where a live request exists; a closed history item for Record only, no eligible approver, expiry and withdrawal, also without a concern; an unconfirmed attempt stays visible for review with no second-restart action; "Wisp restarted X" only when a device result says so | 9, 10, 11 | `wispOutcomeSurfaces.integration` › `it.each` over D11's table: inbox item, concern state, history item, notification, offered actions; `WispConcernsPanel.test` | render an unconfirmed attempt with the `done` sentence (red) |
| B24 | **Reports and audit.** Each reporting phase is claimed in one transaction with its post (explicit org) and its audit row (stable identity); identifying detail only where live org and site access is checked; the brief carries a safe summary and a link; posts carry the §4.7 provenance | 9 | `wispActionReports.integration` › "stop between post and audit: both or neither", "two reporters: one post, one audit", "post suppressed (grant lost the org): audit only, phase claimed", "reach narrowed after the brief: the brief shows no device or service", "§4.7 fields on post and audit" | write the audit after the reporter's commit (stop case red) |
| B25 | **Raising and lowering the level.** Offered only when `wispActingAvailable` holds for an org the grant reaches; preview carries the level in the hash; refresh consumes an actual factor (2FA off refused), compares the prior status, `unattended_reads`, `current_revision_id` and level, and sets revision and live level in one UPDATE; an unrelated refresh keeps the pin; lowering is the PATCH | 8, 11 | `wispGrantRaise.integration` › the real route flow, replayed proof, "lowered and restored during the refresh: refused `grant_changed`", "unrelated refresh after a lowering keeps `ask`", each flag and the org setting off; both grant serialisers agree | drop the prior-level comparison (red); separately, accept `mfa_disabled` (red) |
| B26 | **Mixed fleet and switch-off.** Old writers and readers meet the new schema safely; flags and the org setting are read at call time; the switch-off steps leave no authorisation, unsent command or relay job that can act after re-arming | 2, 5, 6, 11 | `wispUnattendedCompat.integration` › generic decision and release on a Wisp row (W03a's code for these rows): no authorisation, nothing sent; "flag turned off in a running process: next decision and last check refuse"; `wispTimeline.test` › "a page of only `action_report` from a new API: the new web renders it" | read the flags once at module load (red) |
| B27 | **Flags off means no new unattended authority.** With any availability input off, nothing is authorised and nothing is sent; reasons, withdrawals, reports and audits are still written | 5, 6 | `wispUnattendedFlags.integration` › `it.each` input × phase, including drain and re-arm | let the last check skip availability (red) |
| B28 | **Measurement.** The Ask sample records "individually eligible when sampled"; the canary report is computed for an exact cohort with an as-of time and counts of missing data; a number that cannot be measured is shown as unavailable, never as zero | 10 | `wispCanaryReport.integration` › cohort boundaries, a grant outside the cohort excluded, missing verdicts counted, `deviceTimeouts: null` with its reason; "Ask plus a second failing term: the second term's reason" | default `deviceTimeouts` to 0 (red) |

### Outline requirements: where each one is

| Outline | Here |
|---|---|
| C-1 last check and delivery | B5, B19, B20, D5, D6 |
| C-2 devices that changed organization | B15, D8 |
| C-3 eligibility terms | B11–B18, D3 |
| C-4 exposure | B16, D9 |
| 1 final authorisation at delivery | B5, B19 |
| 2 two matching reads do not prove authority | B5, B7, B8 (read-time authority, D5) |
| 3 refusals told apart; observation; one name rule; the promise | B11, B12 |
| 4 shadow admission stays; narrow exemption; outbox consumer | B9, B26; the outbox consumer is the only decision path (D2) |
| 5 cap tests; the 24-hour event | B16, B17, B14 |
| 6 durable hand-over | B1–B3 (the card always exists; retired as a separate mechanism, D2) |
| 7 raising carried through preview, mint, refresh, thread payload | B25 |
| 8 authorisation evidence, reporting, org and brief reach | B24 |
| 9 card and trust report | B23, B28 |
| 10 rollout | B26, Merge Danger |
| 11 one outcome per phase | D11's table, B23 |

## Decisions

### D1. Scope

- One operation (`manage_services:restart`), one device per action, one unattended attempt per assessment run, one level (`act_within_policy`), organizations named in `BREEZE_WISP_ACT_ORG_IDS` only. `full_auto` stays rejected.
- No admission lift; assessment runs stay `shadow`. No change to `wisp_operation_promotions` or the proof columns. No Go agent change. No change to how the kill switch treats runs in flight.

### D2. Card first: where the branch lives

- **Creation is unchanged** for every Wisp row: `human_required`, approval requests, the `intent_created` outbox row, one transaction. Added: for a **candidate**, the outbox payload carries `wisp: 'candidate'`, and the post-commit approver notification is skipped (held back). For an Ask row in an available org, the payload carries `wisp: 'sample'` and the notification goes out as today. Candidate = availability for the intent's org, op key `manage_services:restart`, device scope, Tier 3, `supervised`, and the recorded `assessment_autonomy = 'act_within_policy'`. All of these are in memory at creation; nothing is read for them.
- **Decision.** The `intent_created` consumer in the release worker calls `decideWispUnattended(intentId, mark)` when the payload carries a Wisp mark, before its generic `attemptPolicyDecision` (which no-ops on `human_required`). The fast post-commit trigger stays off for Wisp rows; the outbox is the only path.
- **Release.** `releaseApprovedIntent` hands a row with `decided_via = 'policy'` and `trigger_kind = 'wisp_assessment'` to `deliverWispUnattended` before any claim. Generic release and generic decision gain no Wisp exemption and keep refusing such a row; that is what an older worker does.
- **The hold-back timer.** `reapHeldBackWispCandidates()` in the intent expiry reaper's pass: Wisp rows `pending_approval` with `wisp_unattended_reason IS NULL`, created as candidates more than `WISP_DECISION_HOLD_BACK = 120 s` ago by `clock_timestamp()` → CAS `wisp_unattended_reason = 'person:hold_back'`, commit, then notify approvers. The same notify follows every person-owned outcome of the decision (D4).
- **Retired:** the deferred hand-over to a person (`runDeferredHumanFanout` from the Wisp branch), the stranded-decision reconciler, the creation-time promotion read and the "carry the trusted subject" input. The card always exists, so a refusal or fault needs nothing more than the reason and the held-back notification.

### D3. The eligibility function

`evaluateWispUnattended(intent, phase: 'decision' | 'last_check' | 'sample', recorded)` in `services/wisp/unattendedEligibility.ts`. It runs inside the caller's transaction after its locks (none for `sample`). Each fallible read runs in `withDbTransaction` and a throw becomes `WispEligibilityReadError(reason)`. Terms in order; the first failure is the reason:

| # | Term | Reasons (`WISP_UNATTENDED_REASONS`) |
|---|---|---|
| 1 | Availability: `wispActingAvailable(intent.orgId)` | `availability:off`, `availability:org_not_listed` |
| 2 | Pilot shape (B13) and live classification (`validateAuthorizationKeys`) | `shape:*` |
| 3 | Run: assessment profile, admitted `shadow`, status `running`, `awaiting_approval` or `completed`; one unattended attempt per run (decision only; the slot is taken in D4) | `run:not_assessment`, `run:stopped`, `run:slot_used` |
| 4 | Kill: the `global` row read in this transaction; at the last check, epoch equal to the decision's | `kill:engaged`, `kill:unreadable`, `kill:epoch_changed` |
| 5 | Partner Wisp switch (row read directly; absent = on) and agent enabled | `partner:wisp_off`, `agent:disabled`, `agent:changed` |
| 6 | Policy: `wispActAllowed`, the service in the effective list | `policy:not_allowed`, `policy:service_not_listed` |
| 7 | Grant: active, unexpired by `clock_timestamp()`, the run's pinned `grant_revision_id` is the grant's current revision, the live level resolves to `act_within_policy`, the ceiling reaches the device and holds the tool's permissions | `grant:paused`, `grant:ended`, `grant:revision_changed`, `grant:level`, `grant:outside_ceiling`, `grant:unreadable` |
| 8 | Standing instructions: `none` only | `standing:warn`, `standing:refuse`, `standing:unreadable` |
| 9 | Promotion valid; at the last check, the same id | `promotion:*`, `promotion:changed` |
| 10 | Not blocked: no unacknowledged adverse or unconfirmed attempt for `(org, op)` (D7) | `blocked` |
| 11 | History and ownership (D8) | `history:pending`, `history:unresolved`, `history:too_recent`, `history:ownership_new` |
| 12 | One attempt per device per 24 h (B17) | `device:repeat_24h` |
| 13 | Exposure (D9) | `cap:fleet_too_small`, `cap:fleet`, `cap:day` |
| 14 | Device online and in the org | `device:gone`, `device:offline` |
| 15 | Observation (D6) | `observation:*` |
| 16 | The recorded level (`assessment_autonomy`) | `level:recorded` |

- Term 16 is last: in `sample` mode a `level:recorded` result means terms 1–15 passed when sampled. Term 7's live level is checked for candidates only; a sample does not need it.
- **Read-time authority, in plain words.** Each authority is valid when it is read, and the last check reads it after all its lock waits, immediately before claiming the command, in one statement where practical. Four things are serialised with the claim: the operation lock (failures, verdicts, acknowledgements, promotion grants, merges), the exposure lock (other reservations), the kill row and the grant row. So a kill, or a pause, revoke or lowering of the grant, that commits before the claim commits always prevents the restart. Everything else (the partner's switch, the grantor's live permissions, standing instructions including new ones, the policy, an operator's promotion revoke, the device, the run) is honoured if it commits before it is read; one that commits after its read and before the claim's commit does not stop that restart. That window is a few milliseconds and its effect is one restart already allowed a moment earlier.

### D4. The decision

`decideWispUnattended(intentId, mark)`, one system transaction:
1. Short-circuit: `mark = 'sample'` → D4a. Availability off → step 5 without locks.
2. `wisp-operation:<org>:<op>`, then `ai-exposure:<org>`; re-read the intent `FOR UPDATE`; return unless `pending_approval` and `wisp_unattended_reason IS NULL`; check the approval deadline against `clock_timestamp()`.
3. `evaluateWispUnattended(intent, 'decision', null)`.
4. **Pass:** reserve the exposure row (the run's slot); CAS `pending_approval → approved` with `policy_decision_state = 'authorized'`, `decided_via = 'policy'`, no user, `decided_at = clock_timestamp()`, `release_by = clock_timestamp() + 120 s`, the five `policy_*` columns, `wisp_unattended_reason = 'authorized'`, `wisp_decision_promotion_id`; mark every still-pending approval request `expired` in system scope; insert `intent_approved`; insert the decision audit row (`buildAuditLogParams`, stable id `wisp.decision:<intentId>`) carrying the §4.7 provenance and the decision-time values (grant, revision, level, policy, observation, budget) for audit only. Commit.
5. **Refusal or fault:** set `wisp_unattended_reason = 'person:<reason>'` in this transaction (for a fault, after the nested transaction rolled back, with the locks still held); commit; then notify approvers. If that commit fails, nothing is decided and the hold-back timer gives the card to the person (B10).
- **D4a. Sample.** No locks, no reservation: `evaluateWispUnattended(intent, 'sample', null)`, then `UPDATE … SET wisp_unattended_reason = 'sample:<reason>' WHERE wisp_unattended_reason IS NULL`. A sampled row can never be authorised.

### D5. The last check

`deliverWispUnattended(intent)`, transaction L (system scope):
1. Availability off → withdraw with `availability:off` (no evaluation).
2. Locks: operation, exposure, `SELECT … FROM ai_kill_state WHERE id = 'global' FOR SHARE`, the grant row `FOR SHARE`, the intent `FOR UPDATE`. Return unless `approved`, `decided_via = 'policy'`, `wisp_command_id IS NULL`.
3. `release_by > clock_timestamp()`, else withdraw `lease_expired`.
4. The existing release checks (B9) with a `WispUnattendedConsent` value created by step 5, built from the locked intent.
5. `evaluateWispUnattended(intent, 'last_check', { promotionId, killEpoch })`.
6. **Refusal or fault:** `approved → cancelled` with `error_code = 'wisp_withdrawn:<reason>'` and `wisp_unattended_reason` unchanged; commit. Nothing was created for the agent; the effect is free.
7. **Pass:** read the agent's presence lease (the connection token) and set `deadlineAt = now + WISP_DELIVERY_DEADLINE_MS (15 s)`. In `withDbTransaction`: `aiInsertQueuedCommandInTransaction` (AI origin, expected org, submitted org, `payload.name = wispServiceDispatchName(...)`), `claimPendingCommandForDelivery` (must return `claimed`, else throw), then `transitionIntent(approved → executing, { executionStartedAt: clock_timestamp(), wispCommandId })` (must win, else throw). A throw rolls back the nested transaction and step 6 withdraws `delivery:refused`. Commit. **This commit is the cutoff.**

### D6. Delivery and the observation promise

**Delivery** (after L commits, no transaction held): `dispatchCommandToAgent(agentId, command, { oneShot: { deadlineAt, connectionToken } })`.
- **Local socket:** `sendCommandToAgentOnce` checks synchronously, at the write, that the connection is the one with that token, not parked, trusted, and the deadline not passed; any of these failing is **positive pre-write evidence**. A throw from `ws.send` is **could not confirm**.
- **Relay:** the job carries `oneShot`; the consumer re-checks deadline and token synchronously immediately before the write, keeps the send claim once the write may have begun (also on a write exception, and on a stalled job's second processing), and never releases it for a one-shot job. Its acks: `expired`, `owner_mismatch`, `offline` (pre-write only) are positive evidence; `sent` is a write; `indeterminate` or a lost ack is could not confirm.
- **Positive pre-write evidence:** in one transaction under the operation lock, CAS the command `sent → cancelled` (`cancelUnwrittenCommand`) and the intent `executing → failed`, `wisp_dispatch = 'not_dispatched'`, `error_code = 'wisp_not_delivered'`. If the command already has an agent result, the CAS loses and the result is honoured.
- **Otherwise** wait for the result (30 s, `waitForCommandResult`), build the `DeviceCommandReport`, and hand it to the existing terminal tail (extracted from `releaseApprovedIntent` so both paths call it): agent result → `dispatched` (`completed` or `failed`); none → `indeterminate` (unconfirmed, D7).
- **What this does not promise.** A frame already written, or handed to the relay and possibly written, cannot be recalled; a withdrawal after L's commit does not stop it. A dropped connection gives up the fix until the next assessment.

**Observation** ("recently observed down", owner default): `readWispServiceObservation` (one statement, 2 s timeout) returns the newest service-only reading for the device whose name matches the proposal's name under the device rule by `wispServiceNamesMatch`; admits only `stopped`, age between −60 s and 600 s inclusive against `clock_timestamp()` in the column's frame, no `auto_restart_succeeded`, steady zone, and no other reading with the same ingestion time and a different status. The decision and the last check each read it once.

### D7. Unconfirmed outcomes

- **The reaper reads the command first.** `reapStaleExecutingWispIntents` reads the bound command (`wisp_command_id`); an accepted agent result classifies the attempt `dispatched` with `completed` or `failed` from it; otherwise `indeterminate`.
- **Two predicates.** "Blocks unattended work" (`WISP_BLOCKING_SQL`, new): W02's unacknowledged adverse attempts plus unacknowledged policy-authorised attempts with `wisp_dispatch = 'indeterminate'`. "Ends a promotion": W03a's adverse time, unchanged. Eligibility term 10 reads the first; the promotion reader keeps the second.
- **Acknowledgement:** the same columns and step-up; the lifecycle guard also accepts acknowledging an unconfirmed policy-authorised attempt; the acknowledgement view shows the bound command's late device result when there is one.
- **Known limit:** a failure learned after the reaper's pass (a late result overwriting the server timeout) does not end the promotion by itself; the person acknowledging sees it and can revoke the promotion.

### D8. History and ownership

`readWispEffectHistory` (`services/wisp/effectHistory.ts`, one statement, the intent's org only): candidates are Wisp rows of this org, device and effect key (legacy rows keyed from stored arguments) that may have been sent, excluding the current intent, ordered `COALESCE(execution_started_at, status_changed_at, created_at) DESC, id DESC`. The newest decides: live or without a verdict → `history:pending`; not credited by W03a's predicate (`wispCredit.ts:378-390`, reused) → `history:unresolved`; `wisp_verified_at > clock_timestamp() - 24 h` → `history:too_recent`. Ownership: when the device's current `device_ownership_epochs.started_at` is later than the promotion's `promoted_at`, Wisp needs a credited attempt of this effect in this org with `decided_by_user_id IS NOT NULL`, `decided_via` not `policy`, and proof epoch equal to the current epoch, else `history:ownership_new`.

### D9. Exposure

| Limit | Event | Population | Boundary and clock |
|---|---|---|---|
| One unattended attempt per assessment run | the decision's reservation | ledger rows with this `run_id`, `source = 'policy_intent'` | none; a withdrawn authorisation counts; a redelivery finds its own row by `intent_id` |
| Fleet percent | a reservation | every lane's rows in the org | `reserved_at > clock_timestamp() - 24 h`; `floor()`, no minimum |
| Day cap | a reservation | this agent's `policy_intent` rows (shared with the same triage agent's policy decisions) | same |
| One attempt per device per 24 h | the claim (`execution_started_at`) | Wisp policy-authorised attempts in the org, excluding the current intent | same clock |
| Retry of an effect | the previous verdict (`wisp_verified_at`) | Wisp attempts of the effect on the device in the org | 24 h, same clock |

The last check recounts the fleet and day caps without exactly its own reservation, keeping rows whose `intent_id` is null, under the current caps. A withdrawn attempt keeps its reservation.

### D10. Raising and lowering the level

- Shared `ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy']`, read by the four consumers and the resolver's clamp; the selectable list stays `['record_only', 'ask']` (PATCH, no step-up).
- `assessmentAutonomySelectable` on both grant serialisers, from `wispActingAvailable` for the orgs the grant reaches.
- Raise: preview with the level in the snapshot hash → step-up mint for that hash → `POST /wisp/grants/:id/refresh { stepUpGrantId, assessmentAutonomy }`: actual factor consumption (2FA off → 409 `step_up_unavailable`), one UPDATE comparing prior `status`, `unattended_reads`, `current_revision_id` and `assessment_autonomy` (`grant_changed` on mismatch). An unrelated refresh copies the current pin. Lowering: the PATCH, immediate.

### D11. What a person sees, per outcome

| Outcome | Durable surface | Who | Actions | Sentence |
|---|---|---|---|---|
| Card created, candidate | approval request (inbox), concern link | eligible approvers (push held back up to 120 s) | Approve / Decline | the existing card |
| Policy won | requests `expired`, history item; concern card | approvers; concern readers | none | "Handled by Wisp under your policy: restarting X on D." |
| Person owns it (refusal, fault, hold-back, sample) | the existing card; push sent | approvers | Approve / Decline | the existing card |
| No eligible approver | closed history item (`no_eligible_approvers`) | org readers | none | "Nobody here could approve this, so it was not sent." |
| Record only | closed history item | org readers | none | wave 1's "Wisp would do X" |
| Withdrawn at the last check | closed history item; concern card; thread post | org readers; thread | none | "Wisp did not restart X on D: <reason in words>." |
| Not delivered (positive evidence) | same | same | none | "Wisp did not restart X on D: the device could not be reached." |
| Unconfirmed | concern card; suspension list; thread post | org readers; acknowledgers | Acknowledge (no restart action) | "Wisp could not confirm whether this restart ran. Please check D." |
| Device result `completed` | concern card with verification; post | same | none | "Wisp restarted X on D. Checking that it stays running." then the verdict line |
| Device result `failed` | same; suspension | same | Acknowledge | "Wisp's restart of X on D failed." |
| Expired lease | closed history item; post | same | none | "Wisp did not restart X on D: it was not sent in time." |

Wire: `ConcernProposal.attempt: { phase: 'authorized' | 'sent' | 'withdrawn' | 'not_delivered' | 'unconfirmed'; reason: WispWithdrawalReason | null } | null`; `WispNotRunReason` gains `withdrawn`, `not_delivered`; history items from the intent for proposals without a concern.

### D12. Reports, audit, brief

- New post kind `action_report`. `reportWispUnattendedAttempt(intentId, phase)` claims the phase (`wisp_reported`: `NULL → attempt → final` or `NULL → final`) in one transaction with the post (`recordThreadPost`, org = the intent's org; thread = the proposing assessment's thread) and its audit row (stable id `wisp.report:<intentId>:<phase>`). The post is written only while the grant is active and its live ceiling reaches the org and the device's site; otherwise audit only, phase still claimed.
- Posts and audit carry §4.7: agent, grantor, grant, revision, run, level, why it qualified, subject, promotion, reservation, outcome.
- Reconciler `sweepWispActionReports(budget)` on the fix-watch worker's 2-minute `recover` tick; reaper outcomes reach it.
- Brief: "Wisp acted N times without asking; see the thread" with a link, no device or service names.

### D13. Flags and the organization setting

- `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` and `BREEZE_WISP_ACT_ORG_IDS` (comma-separated org ids, empty default), both read at call time; env schema, boolean/list validation, both compose `api-env` anchors, System → Connections, and one start-up log line on every API and worker giving the effective values of the four inputs.
- `wispActingAvailable(orgId) = wispEvidenceEnabled() && actingFlag && policyDecideEnabled() && orgIds.includes(orgId)`.

### D14. Columns and migrations

`action_intents` (nullable, Wisp rows only, system-scope writes, export `included`, enforced by `action_intents_wisp_lifecycle_guard()`):

| Column | Written |
|---|---|
| `wisp_unattended_reason` | once, while `pending_approval`: `authorized` with the policy CAS, else `person:<reason>` or `sample:<reason>`; ≤ 200 |
| `wisp_decision_promotion_id` | once, only with `authorized` |
| `wisp_command_id` | once, in the `approved → executing` transition of a policy row |
| `wisp_reported` | `NULL → attempt → final` or `NULL → final` |

The lifecycle guard also accepts an acknowledgement on a policy-authorised attempt with `wisp_dispatch = 'indeterminate'` (D7). `wisp_thread_posts` kind CHECK gains `action_report`.

| File (after `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`) | Contents |
|---|---|
| `2027-02-02-150000-action-intents-wisp-unattended.sql` | `SET LOCAL lock_timeout = '5s'`; four columns; CHECKs added `NOT VALID` only when absent (a replay never re-adds a validated one); the ack CHECK widened the same way; `action_intents_wisp_lifecycle_guard()` copied from `2027-02-02-130000-…` plus the new rules |
| `2027-02-02-150100-validate-action-intents-wisp-unattended-checks.sql` | one `ALTER TABLE action_intents VALIDATE CONSTRAINT …, VALIDATE CONSTRAINT …` |
| `2027-02-02-150200-wisp-thread-posts-action-report.sql` | when the kind CHECK does not already include `action_report`: drop it and add the widened CHECK `NOT VALID`, in one short transaction |
| `2027-02-02-150300-validate-wisp-thread-posts-kind.sql` | `VALIDATE CONSTRAINT` |

No index file unless Task 9 Step 1 shows the report reconciler or the hold-back timer scanning `action_intents`; then `2027-02-02-150400-…-idx.sql` (`-- @no-transaction`, `CONCURRENTLY`, validity and definition checked on replay).

### D15. Defaults taken (the owner may change them)

- Kill while an authorisation waits: **withdraw**. "Recently observed down", **600 s**, −60 s future skew.
- **120 s** authorisation life; only the promotion id and kill epoch are compared with the decision (cost of comparing more: an authority generation column on `wisp_grants`, `ai_agents` and `wisp_partner_nudge_settings`, maintained by triggers).
- **120 s** hold-back of the approver notification.
- **15 s** delivery deadline.
- One unattended attempt per device per 24 h; per assessment run, one (ruled).
- Unconfirmed attempts suspend; a late failure does not end the promotion by itself.
- A dropped connection gives up the fix; no post for person-approved attempts.
- The Ask sample runs for pilot proposals in available orgs.
- Device-reported timeouts are shown as unavailable.

## Shared delivery functions that change

| Function | Change | Without the opt-in |
|---|---|---|
| `routes/agentWs.ts` `sendCommandToAgentOnce` (new) | the synchronous guarded write: returns `written`, `refused_before_write` or `write_uncertain` | `sendCommandToAgent` untouched |
| `services/agentCommandRelay.ts` `dispatchCommandToAgent` | optional `opts.oneShot`: the local path calls the new function; the relay job carries `oneShot` and `expiresAt = min(existing, deadlineAt)` | identical code path |
| `jobs/agentCommandRelayWorker.ts` `processRelaySendJob` | a branch for `d.oneShot`: synchronous re-check at the write, the claim never released | identical code path |
| `services/commandQueue.ts` `insertAndClaimCommandInTransaction`, `cancelUnwrittenCommand` (new) | the nested insert-and-claim; the `sent → cancelled` CAS on positive evidence | no existing export changes; `dispatchPreparedCommand` and `releaseClaimedCommandDelivery` are not called on this path |

**How other commands are shown unaffected:** the existing suites of all four files run unchanged; `oneShotEquivalence.test` drives every branch of the producer and the consumer with and without the option and asserts identical outcomes and side effects without it; `oneShotDelivery.contract.test` (static) fails if anything outside `services/wisp/unattendedDelivery.ts` passes `oneShot` or calls the two new queue functions.

## Needs the owner

**Before W03b starts:** none.

**Before switch-on for our tenant:**
1. An approval card can appear for up to a few seconds and then read "Handled by Wisp under your policy" (D2, D11).
2. A setting lowered and raised again within two minutes is honoured as the person's current instruction (D15).
3. A failure learned after the attempt was marked unconfirmed does not end the promotion by itself; the acknowledging person sees it and can revoke (D7).
4. The hold-back time for the approver notification (120 s).
5. One unattended attempt per device per 24 hours.
6. The global policy-decide flag inventory and whether anything besides the canary would be armed.
7. Post wording; no posts for person-approved attempts.
8. Keep the Ask sample (it adds one read-only evaluation per pilot card in the canary org).
9. Device-reported timeouts shown as unavailable, or typed timeout provenance stored at ingestion first.
10. The 15 s delivery deadline; a dropped connection gives up the fix.
11. The canary org named in `BREEZE_WISP_ACT_ORG_IDS`; the canary numbers.

**Before any customer:** the customer numbers; the eval threshold; W04's wording.

## Global Constraints

- **The model never accepts.** Only `decideWispUnattended` accepts; only `deliverWispUnattended` sends.
- **A fault belongs to the person.** Refusals and faults leave the card with the person or withdraw; nothing retries into an authorisation.
- **Locks first, then reads; Read Committed;** never Repeatable Read in the decision or the last check.
- **Database time** (`clock_timestamp()` after lock waits) for every boundary.
- **Lock order:** operation → exposure → kill row → grant row → intent, and the person-approved Wisp claim takes the operation lock first.
- **No shared exemption:** only `WispUnattendedConsent`, created by the eligibility function, replaces the act-mode and supervised-key checks.
- **Migrations:** D14; idempotent without un-validating; scope line first in every transactional file.
- **Tenancy:** no new table; the four columns export `included`.
- **Tests:** red first; `cd apps/api && npx vitest run <path>`; integration `pnpm test-stack up`, then `npx vitest run --config vitest.integration.config.ts <path>`; never `pnpm --filter <pkg> test -- --run <path>`; check file counts. Typecheck with `NODE_OPTIONS=--max-old-space-size=12288` and tsc's own exit code.
- **Web:** `runAction`; parser tests; 8 locales; `data-testid`; no op key, id or code in text.
- **Settings rule 9:** homes (AI-agent policy; grant settings), levels, resolvers (`mergeAgentPolicies`, `resolveAssessmentAutonomy`, `wispActingAvailable`); places configured: 2 before, 2 after (the org list is a deployment setting, not a product setting).
- **Public repo:** no hostnames, tenant or people's names.

## Review Focus

1. A person approving while the decision runs: exactly one wins (B2).
2. A redelivered event after a refusal, a fault or the timer: never authorises (B3, B10).
3. A claim that is not `claimed`: no command row survives (B19).
4. A reconnect, a stalled relay job, a write that throws: at most one write, honest outcome (B20).
5. A kill or grant change before the claim commit: no restart (B5).
6. A worker death after the device replied: the reaper uses the reply (B22).
7. Other commands: unchanged (B21).

## Execution split and parallelism

**One PR, three sessions;** at most two test stacks at once.

| Session | Branch | Tasks | Owns |
|---|---|---|---|
| **A** (Opus) | `feature/12956-wisp-autonomy-ladder/wave-13021` | 1, 2, 3, then 4, 5, 6, 7, then 12, 13 | shared types; migrations and schema; flags, policy merge, resolver clamp; eligibility, observation, history; `intentService.ts`, `closedProposal.ts`, `assessmentFinalizer.ts`, `intentReleaseWorker.ts`, `intentExpiryReaper.ts`, `operationSuspension.ts`; the four delivery files; `agentReleaseAuthority.ts`, `revalidateRelease.ts` (factoring only) |
| **B** (Opus) | `…/wave-13021-b` | 8, 9, 10 | `grants.ts`, `grantAuthority.ts`, `routes/wisp.ts`, `routes/wispThreads.ts`; `actionReports.ts`, `threadPosts.ts`, `notifyUser.ts`, `brief.ts`, `fixWatchWorker.ts`; `trustReport.ts`, `routes/aiAgentWispTrust.ts`, `concerns.ts`, `activity.ts`, the approvals history label; route fixtures |
| **W** | `…/wave-13021-web` | 11 | web components, parsers, locales |

Session A runs group A and **pushes**; B and W branch from it and copy `packages/shared` verbatim; they merge into A's branch at the end (merge, not rebase).

| Group | Session | Tasks | Disjoint files |
|---|---|---|---|
| A | A | 1 ∥ 2 ∥ 3 | shared types / migrations / flags, policy, resolver. **Push.** |
| B | A | 4 | eligibility, observation, history |
| C | A | 5 | creation mark, decision, hold-back timer |
| D | A | 6 | last check, delivery, the four delivery files, reaper |
| E | A | 7 | race suite only |
| F | B | 8 ∥ 9 ∥ 10 | grants / reports / trust and surfaces |
| G | W | 11 | web and locales (locales by Sonnet) |
| H | A | 12, then 13 | registries and the whole unit suite; combine and verify |

**Smaller model (Sonnet, Opus reviewer):** 1, 3's compose and validation parts, Task 11's locale fan-out, the mechanical half of 12.

---

### Task 1: Shared vocabulary

**Files:** `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts`, `wispTimeline.ts`, `aiAgents.ts`, `index.ts`; `packages/shared/src/validators/aiAgents.ts`.

- `ASSESSMENT_AUTONOMY_BUILT_LEVELS`; `WISP_UNATTENDED_REASONS` with families `authorized`, `person:*`, `sample:*`; `WISP_WITHDRAWAL_REASONS`; `WispNotRunReason` + `withdrawn`, `not_delivered`; `ConcernProposal.attempt`, `deriveConcernAttempt`; the trust and canary report types (D11, "What the canary measures"), `deviceTimeouts: number | null` with `unavailableReason`; `actingAvailable: boolean`; post kind `action_report`; `wispActAllowed`, `wispRestartServiceNames` with the validator (literal names, 1–20, 1–256 characters, no surrounding space, no path characters, not the agent's own service in any case).
- [ ] Tests → FAIL → implement → PASS. **Mutation:** `deriveConcernAttempt` returns `sent` for `failed`/`indeterminate` → red. Commit (group A, **push**).

### Task 2: Migrations and schema

**Files:** D14's four files; `db/schema/actionIntents.ts`, `wispThreadPosts.ts` (`:85`); `tenantExportPolicyRegistry.ts`; new `actionIntentsWispUnattended.integration.test.ts`; `threadPostKinds.contract.test.ts`.

- [ ] **Step 1: Verify first.** The newest definitions of `action_intents_wisp_lifecycle_guard()` and of the ack CHECK; any `error_code` length CHECK; a replay pattern in the repository for "add `NOT VALID` only when absent".
- [ ] **Step 2: Failing tests:** each column's write rule (once, system scope, the right transition, Wisp rows only); the widened acknowledgement on an unconfirmed policy row, refused on a person-approved indeterminate row; `action_report` accepted and the old kinds still valid; a replay after validation leaves the constraints validated (`pg_constraint.convalidated`).
- [ ] **Step 3–4:** FAIL → implement → PASS with `actionIntentsImmutabilityTrigger.integration`, `actionIntentsTerminalStatusFinal.integration`, `closedProposalInert.integration`, the export suites, `migrationRlsScope`, `autoMigrate`, `db:check-drift`.

**Mutations:** drop the system-scope rule on `wisp_unattended_reason` → red; a plain drop-and-add on replay → the convalidated test red. Commit (group A).

### Task 3: Flags, organization setting, policy fields, resolver

**Files:** `config/env.ts` (`wispActingAvailable`), `config/validate.ts`, both compose files, `src/system/connections/registry.ts`, the start-up log line (API and worker entry points); `effectivePolicy.ts`; `wisp/assessmentAutonomy.ts` (built-list clamp; availability as `rollout_flag`).

- [ ] Tests: each input off; an org not listed; `envComposeParity`, `envReadComposeCoverage`; B13's policy cases; the worker logs its effective values. **Mutations:** org-row-only opt-in → red; clamp to the selectable list → red. Commit (group A, **push**).

### Task 4: Eligibility, observation, history (D3, D6, D8)

**Files:** new `services/wisp/unattendedEligibility.ts`, `serviceObservation.ts`, `effectHistory.ts`; `serviceChecks.ts` (export the matching CTE).

- [ ] **Step 1: Verify first.** (a) `ai_kill_state` readable `FOR SHARE` by `breeze_app` in system scope; (b) the device online field the AI precheck uses; (c) `checkAgentGuardrails` under `shadow` returns `propose` for a restart; (d) the legacy-row key derivation to reuse; (e) the credit predicate of `wispCredit.ts:378-390` can be applied to one selected row.
- [ ] **Step 2: Failing tests:** B11–B18 cases at the function and with real rows.
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispRelease.integration`, `wispCredit.integration`, `wispPromotion.integration`.

Commit (group B).

### Task 5: Card first, decision, hold-back (D2, D4)

**Files:** `intentService.ts` (the outbox mark, the held-back notification, built-list check), `closedProposal.ts`, `assessmentFinalizer.ts` (built list), new `services/wisp/unattendedDecision.ts`, `intentReleaseWorker.ts` (`intent_created` branch), `intentExpiryReaper.ts` (`reapHeldBackWispCandidates`); tests `wispCardFirst.integration`, `wispCardFirstReaders.contract`, `wispUnattendedCompat.integration`, `wispUnattendedFlags.integration`.

- [ ] **Step 1: Verify first.** (a) The `intent_created` outbox payload can carry an extra key that older consumers ignore; (b) inserting an audit row through `buildAuditLogParams` inside a system transaction (precedent and call); (c) the approvals history and inbox can label an `expired` request whose intent was decided by policy; (d) no trigger or CHECK forbids `policy_decision_state` moving from `human_required` to `authorized` on a `pending_approval` row, and the release's policy-evidence check accepts it (if either fails, the plan's CAS keeps `human_required` and the Wisp branch's evidence check keys on `decided_via = 'policy'` with `wisp_unattended_reason = 'authorized'`; correct D4 and C11).
- [ ] **Step 2: Failing tests:** B1–B4, B7 (decision half), B10 (decision half), B26 (generic paths), B27 (decision); "a proposal resolved at `act_within_policy` is stored with that level".
- [ ] **Step 3–4:** FAIL → implement → PASS with `policyDecide*`, `intentService*`, `decideApprovalRequest*`, `actionIntentStatusWriters.contract` (the Wisp authorise CAS, the reason writes), `redTeam.contract`.

Commit (group C).

### Task 6: Last check, delivery, unconfirmed outcomes (D5, D6, D7)

**Files:** new `services/wisp/unattendedDelivery.ts`; `revalidateRelease.ts` and `agentReleaseAuthority.ts` (factor the shared checks; accept `WispUnattendedConsent`); `intentReleaseWorker.ts` (routing, the terminal tail extracted, `claimWispServiceRestart` takes the operation lock first); `commandQueue.ts`, `agentCommandRelay.ts`, `agentCommandRelayWorker.ts`, `routes/agentWs.ts` (the shared delivery table); `intentExpiryReaper.ts` (reaper reads the command); `operationSuspension.ts` (`WISP_BLOCKING_SQL`, acknowledgement kinds).

- [ ] **Step 1: Verify first.** (a) Every writer that locks the grant row or the kill row and an intent in one transaction, and its order; (b) the presence lease's token equals the local connection's `connectionToken`; (c) a BullMQ stalled one-shot job is processed again with the same `relayId`, and the send claim survives it; (d) `transitionIntent` can carry `wispCommandId` in its patch; (e) the result-acceptance path accepts a result for a `cancelled` command or not, for the "result arrived first" case.
- [ ] **Step 2: Failing tests:** B5, B6, B7 (last-check half), B8, B9, B10, B12 (payload), B16 (last-check half), B18, B19, B20, B21, B22, B27.
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispRelease.integration`, `intentReleaseWorker*`, `commandQueue*`, `commandDispatch*`, `agentCommandRelay*`, `agentCommandRelayWorker*`, agent WebSocket send tests, `staleCommandReaper*`, `actionIntentStatusWriters.contract` (the claim with binding, the withdrawal, the not-delivered end).

Commit (group D).

### Task 7: Races on real Postgres

`wispUnattendedRaces.integration.test.ts`, barriers forcing each interleaving (no scheduling loops): person vs policy (B2); faulting worker vs waiting worker (B10); kill, pause, revoke and lowering before and after the share lock (B5); person-approved claim vs last check on one row in both start orders (B6); lock held across `release_by` and across the approval deadline (B7); Wisp decision vs ordinary act reservation for the last slot (B16). Mutations recorded in the PR. Commit (group E).

### Task 8: Raising and lowering the level (D10)

**Files:** `grants.ts`, `grantAuthority.ts` (DTO), `routes/wisp.ts`, `routes/wispThreads.ts`. Tests B25. Step 1 verify: the step-up bind digest covers the ceiling hash. Commit (group F).

### Task 9: Reports, audit, brief, outcome surfaces (D11, D12)

**Files:** new `services/wisp/actionReports.ts`; `threadPosts.ts`; `notifyUser.ts`; `brief.ts`; `fixWatchWorker.ts`; `concerns.ts`, `activity.ts`; the approvals history label. Step 1 verify: (a) the assessment's thread for its nudges; (b) `recordThreadPost` joins a caller's transaction; (c) whether the reconciler and the hold-back timer need an index (EXPLAIN on a seeded table). Tests B22 (acknowledgement view), B23, B24. Commit (group F).

### Task 10: Trust and canary report (D11, "What the canary measures")

**Files:** `trustReport.ts`, `routes/aiAgentWispTrust.ts` (`grantId`, and a canary cohort query `from`, `to`, `grantId`, `promotionId`, max 90 days), fixtures. Not-run reasons bucketed explicitly. Tests B23 (trust), B28. Commit (group F).

### Task 11: Web

Grant level control (availability per org; raise through the step-up; lowering one click); policy editor fields; concern card and history items per D11; approvals history "Handled by Wisp under your policy"; trust section (acting line, outcomes, `COUNTS_ABSENT_FROM_OLDER_APIS` gains the new counts, `parsePromotion` accepts `actingAvailable` `true`); the canary report view; timeline renders `action_report`. Locales by Sonnet. Tests per state; **mutation:** the unconfirmed card with the `done` sentence → red. Commits W-A, W-B.

### Task 12: Registries, then the whole API unit suite

On the combined tree, each by running its test: `mcp-coverage` (new routes, if any, classified); audit resource type labels in 8 locales (if a new `resourceType:` literal appears); `aiToolsActorParity`; `aiModelRegistry`; `parkedFanout` and `unassignedPoolVisibility` (new services files that read `devices`); `wispPromotionReaders` (eligibility, delivery); `actionIntentStatusWriters` (new writers, each in `closedProposalInert.integration`); `threadPostKinds`; `envComposeParity`, `envReadComposeCoverage`; `unit-always-tests.txt` (the three static contracts); `integration-suites.txt` (every new integration file, ownership lines); `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`. Then **the whole API unit suite after the last commit**, with counts in the PR.

### Task 13: Combine, verify, browser pass

Merge B and W; newest migration check; typechecks; integration on a fresh stack (every new suite, every `wisp*`, `policyDecide*`, `intentRelease*`, `commandQueue*`, `commandDispatch*`, `agentCommandRelay*`, `staleCommandReaper*`, `actionIntent*`, `closedProposalInert`, `decideApprovalRequest*`, `orgMerge*`, `tenantCascade*`, export suites, strict `rls-coverage`, `db:check-drift`); `pnpm test-stack down`. Browser pass: a candidate card handled by Wisp; a person approving first; a refusal leaving the card; a withdrawal; not delivered; unconfirmed and its acknowledgement; the canary report. Tear down and say what is left running. Open the PR from A's branch.

---

## What the canary measures

**Cohort.** Every number is computed by `GET /ai/agents/wisp-trust/canary?orgId&from&to&grantId&promotionId` for exactly: the canary org, `manage_services:restart`, the canary grant, the promotion id, intents created in `[from, to)`. The response gives `asOf` and, for each number, how many cohort rows lacked the data it needs. Readers: `ai_agents:read`, not site-restricted. A field an older API does not send is shown as unavailable.

| # | Number | Computed from | What would make it mislead | Proposed default (owner sets) |
|---|---|---|---|---|
| 1 | Proven holds against the bar, earliest age | W03a promotion block | it is promotion evidence, reset by adversity or merge; not an outcome of this canary | the configured bar, 336 h |
| 2 | Authorised; command claimed; socket write accepted; device result; proven hold | decisions, bound commands, delivery outcomes, verdicts, proofs | a claimed command can have zero writes; a write is not an execution; only a proven hold is success | at least 5 proven holds; zero `did_not_hold`, zero failed results |
| 3 | Withdrawn, by reason (incl. lease expiry, faults) | terminal code and phase | a fault bucket missing would hide unreadable inputs | none `*:unreadable` unexplained |
| 4 | Not delivered / could not confirm, over all hand-offs | delivery outcomes | counting only "sends" hides the failures being measured | informational, both shown |
| 5 | Device-reported timeouts | **unavailable**: stored results collapse an agent timeout into `failed` | showing 0 | needs typed timeout provenance at ingestion (a separate change) |
| 6 | Ask sample: individually eligible when sampled, joined to the person's decision (approved, declined, expired, pending, no approver, not sampled) | sample reasons and approval outcomes | several proposals can each pass against the same remaining slot; small numbers | at least 20 person decisions; at most 1 in 20 declined |
| 7 | Handed to a person, by first failing reason | `person:*` reasons | it is the first gate only; candidates never marked are outside it | coverage shown |
| 8 | Suspensions: each adverse or unconfirmed attempt, time to acknowledgement, every breach, items open from before the window | adverse/unconfirmed and ack times | a median hides one long breach | every one acknowledged within 24 h |
| 9 | "Proposed anyway: N of M" | the `outcome-eval` workflow artifact for the deployed model, prompt, tool set and revision (a CI operator reads it) | a skipped job, unscored cases, another model | zero, scored cases > 0, unscored 0 |
| 10 | Exposure used | the exposure-budget route | it counts reservations, including withdrawn ones, not restarts | informational |
| 11 | Audit completeness | every cohort intent joined to its expected decision and final audit ids | starting from audit rows cannot find a missing one | every intent complete |

## Acceptance (wave map W03b) → the test that proves it

| Item | Proved by |
|---|---|
| A promoted, allowed, opted-in restart on a raised grant is decided by policy, delivered once, verified and reported | `wispUnattendedDelivery.integration` › "eligible restart: decided, one write, held, reported"; B25; B24 |
| Any term lowered, a flag off, a stop or a kill before the claim's commit leaves it with a person or withdraws it; nothing is sent after a refusal | B3, B5, B7, B10, B18, B19, B27 |
| The audit and report never show a policy decision as a person's and carry §4.7 | B24; `wispCardFirst.integration` › "decision audit: no user, `initiatedBy: policy`" |
| Canary 14 days, one org, one operation, before W04 | rollout steps 6–8; "What the canary measures" |

## Merge Danger and rollout order

**Door:** one-way for the schema (four columns, a redefined trigger function, a widened post-kind CHECK); two-way for the code. With availability off, nothing is decided or sent without a person.

| File | Locks |
|---|---|
| `150000` | short ACCESS EXCLUSIVE on `action_intents` (metadata columns, `NOT VALID` CHECKs, function replaced), `lock_timeout 5s` |
| `150100` | one validation scan of `action_intents` under SHARE UPDATE EXCLUSIVE; writers continue; counted in API start time |
| `150200` | short ACCESS EXCLUSIVE on `wisp_thread_posts`, no scan (`NOT VALID`) |
| `150300` | validation scan of `wisp_thread_posts`, writers continue |

**Rollout:**
1. **Deploy** schema and code with acting off (both new settings empty or false) to every API, worker and web instance. This includes the person-approved claim that now takes the operation lock first; acting must not be enabled while any worker lacks it. *Mixed fleet:* new columns unused; old code ignores the outbox mark; no post of the new kind exists.
2. **Verify each process separately:** every API and every worker logs its effective values of the four inputs at start (D13); System → Connections shows only the serving API. Versions equal everywhere.
3. **The global policy-decide flag, as its own step,** if not already on: inventory per region the agents in mode `act`, non-empty supervised keys, act-mode sweep schedules, and act-mode runs per day with their orgs (it turns on ordinary policy decisions, act-mode exposure caps and sweep act where its flag is on). The owner rules; enable; observe a day.
4. **Policy fields** on the canary org's partner and org rows, only after step 1 (an older instance saving a policy drops them).
5. **Name the canary org** in `BREEZE_WISP_ACT_ORG_IDS`, set `BREEZE_WISP_ASSESSMENT_ACT_ENABLED=true`, roll API and worker, repeat step 2. Grants are still at Ask; nothing can be raised outside that org.
6. **Ask sample period** (S6).
7. **Raise the canary grant** (the grantor, with a factor).
8. **Canary, 14 days,** reading the canary report.

**Switch-off:**
1. Lower the canary grant to Ask, or engage the kill switch (database-backed, effective on every process at the next read).
2. Wait 120 s (authorisations) plus 15 s (delivery deadline) plus 30 s (result wait).
3. List what remains: rows `approved` by policy, `executing` with a `wisp_command_id`, their commands `sent`, unconfirmed attempts. Nothing is resent; the reapers end them and unconfirmed ones wait for acknowledgement.
4. Then change the environment (acting off or the org removed) and roll.
5. Re-arm only after step 3's list is empty and the cause is read. A command that crossed the cutoff before step 1 can still arrive; it is reported truthfully.

**Self-hosted:** nothing; Wisp is hosted-only (`config/env.ts:391-397`).

## Known limits

- Authority not serialised with the claim (partner switch, permissions, standing instructions, policy, operator promotion revoke, device, run) is honoured only if it commits before it is read (D3).
- A setting lowered and raised again within 120 s is honoured (D15).
- A written or relayed frame cannot be recalled; a dropped connection gives up the fix (D6).
- "Recently observed down" is not "down now" (D6).
- A late failure does not end the promotion by itself (D7).
- An approval card can show Approve for up to the decision's few seconds before reading as handled by Wisp (D2).
- Device-reported timeouts cannot be counted today (canary item 5).
- Old-binary behaviour is tested through the generic paths in this tree (B26).

**Left to W04:** the public promise. **Left to W05:** Full auto (it reuses `evaluateWispUnattended` with term 9 replaced by "qualified at the consented version").

## Where the documents disagree

- **Spec §4.4** "re-probed": read here as re-reading the newest stored reading (D6).
- **Spec §4.6** asks for "Max devices per run" enforced first; the per-run limit here is one unattended attempt per run (D9), which bounds devices per run at one for unattended work; the setting itself stays unenforced for other work.
- **Spec §4.2** "lowering any live term invalidates policy decisions still waiting": honoured by the last check's fresh read within 120 s; a lowering reversed inside that window is not detected (D15).
- **Wave map C11 (first version)** promised validity through commit and equality on four recorded values; corrected to read-time authority (D3, D5).

## Document edits in this branch

- **This plan** (second version).
- **Wave map:** waves table; product defaults; C2; C3; C6; C8; C10; C11 (rewritten); C13 (re-derived); W03b section; wave-plans row.
- **Spec and the W03a plan:** the outline's path only (first version).
