---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#13021
planned_against: 274d9660503a37f3531ebc5a2ccf6937118f5963
revised: 2026-12-02 (third and final plan version) — after two independent design reviews and the owner-side rulings on each. This version settles what counts as "not sent", the claim transaction's locks and reads, who owns the decision across retries, and late results. The outline's contracts C-1 to C-4 and requirements 1 to 11 are carried into B1–B30 (map in "Outline requirements"). The next independent check is the code review.
---

# Wisp Autonomy Ladder W03b: Acting (Act within Policy) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This is the first code that lets Wisp change a device without a person approving it.** It restarts one named, stopped service on one device, in an organization named in a deployment setting, for an operation two people promoted on Wisp's own proven record. It ships switched off. Every requirement **B1–B30** has a named failing test and a mutation that exercises the property. Where a fact is uncertain, the task's verify-first step names a fallback; take the fallback rather than designing more. Where something cannot be proven, a person decides.

**Goal:**
- **Card first.** Every Wisp proposal becomes a person's Ask card exactly as today, and approvers are notified at once.
- **Decide inside a window.** Within 120 seconds of the proposal's creation, the Wisp consumer of the creation event may win the card for policy by one compare-and-set, closing the approval requests as handled by Wisp. A person approving or declining races on the same row; exactly one wins. A completed evaluation that refuses is recorded once and final. After the window nothing can authorise.
- **Last check and claim.** Within 120 seconds of the decision, one transaction takes a fixed set of locks, reads every authority on its own connection, and creates the device command already claimed, binding it to the intent in a statement that also enforces the deadline.
- **Send once, say only what is known.** At most one socket write, bound at claim time to the agent's connection and an absolute deadline. "Not sent" only for a refusal before the hand-off leaves the claiming process; anything else is "could not confirm", which pauses the operation until a person acknowledges it.
- **Late results.** A late success completes normally. A late failure after "could not confirm" ends the promotion durably.
- **Report and measure.** Every attempt is audited and reported with what is actually known; the canary report starts from every proposal and counts missing data.

**Architecture:**
- No new table. Four nullable Wisp-only columns on `action_intents`; one new value for a promotion's revocation kind; one new thread post kind.
- One eligibility function and one availability predicate. The decision is the Wisp branch of the `intent_created` consumer; it decides candidacy from the committed intent row. The last check is a Wisp-only branch of the release worker that runs the existing release checks on its own transaction.
- One-shot delivery uses its own relay job name and two new functions; every other command keeps today's behaviour, proven against a fixed baseline.
- Settings: `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` (new), `BREEZE_WISP_ACT_ORG_IDS` (new, empty by default), with `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` and `BREEZE_WISP_EVIDENCE_ENABLED`.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, BullMQ, Redis, Vitest, Postgres RLS, React islands. **Go agent: no change.**

**Spec:** §3.4, §3.5, §3.8, §4.2, §4.3 (level 3), §4.5, §4.6, §4.7, §4.8, §5, §6 W3b, §8 decisions 6, 8, 9, 12, §9. Wave map: C2, C3, C6, C7, C8, C10, C11, C12, C13, W03b.

## Hard spots for the builders

The two design reviews found these five places hardest. Each has a verify-first step; if it fails, take the fallback and record it in the PR.

| Place | What must hold | Verify first | Fallback |
|---|---|---|---|
| **Delivery** (D6, B20, B21) | "Not sent" only for a refusal before the hand-off leaves the claiming process; the binding taken at claim time is never replaced | Task 6 Step 1 (b) the local connection's token equals the presence lease's token; (c) a stalled `relay-send-once` job is processed again with the same data, and the send claim survives | If the token cannot be compared locally, a local send is "could not confirm" unless refused as parked, untrusted or no connection. A relay hand-off is never "not sent" once the enqueue was issued, whatever the stalled job does |
| **The claim transaction** (D5, B5–B8) | Locks in one order; every authority read on the claim transaction's own connection, uncached; the deadline in the final compare-and-set | Task 6 Step 1 (a) which release helpers can take an executor (grant ceiling, actor rebuild, effective agent policy); (f) whether the AI remote-tools check reads the 30-second remote-access cache | A helper that cannot run on the passed executor is replaced, on this path only, by a single-statement read inside the claim transaction of the same authority; the remote-access policy is resolved with `bypassCache: true` |
| **Retries of the decision** (D4, B2, B3) | Nothing authorises after `created_at + 120 s`; a refusal is final; a read fault never authorises | Task 5 Step 1 (a) `action_intents.created_at` is the database default for a Wisp row (not set by the API); (b) a BullMQ redelivery of `intent_created` reaches the Wisp branch | If `created_at` is set by the API, the window uses the creation-time `intent_outbox.created_at` (database default) of the intent's `intent_created` row |
| **Late results** (D7, B22–B24) | A late success completes normally; a late failure after "could not confirm" revokes the promotion | Task 6 Step 1 (e) how an accepted agent result is distinguished from the server's timeout marker on the command row | If an accepted result cannot be told from the server marker, nothing is reclassified: the attempt stays unconfirmed (it suspends; it does not revoke) and the plan's known limit grows by one line |
| **The canary cohort** ("What the canary measures", B30) | Start from every proposal and count what is missing | Task 10 Step 1 (a) every Wisp intent reaches its grant through `requesting_agent_run_id → ai_agent_runs.grant_id` | If a run has no grant link, the cohort is org, operation and time window only, labelled as such |

## Code facts this plan rests on

Read on `origin/main` at `274d966050`. **Verified** = read at the cited line by the author or a delegated read-only pass over the same checkout, and re-checked where a review questioned it. **INFERRED** = not read; the step named beside it reads it first.

**Creation, publication and the human decision**
- `createActionIntent` stamps every Wisp row `human_required` (`apps/api/src/services/actionIntents/intentService.ts:3307`), fans out to approvers when the state is `human_required` (`:3845`), writes `intent_created` in the same transaction (`:3876-3882`) and notifies approvers after commit (`:3999-4010`). Two post-commit guards keep Wisp rows out of the policy trigger (`:3975-3986`). `created_at` and `status_changed_at` default to `now()` (`apps/api/src/db/schema/actionIntents.ts:466`, `:522`). Verified.
- The outbox publisher enqueues `{ intentId, eventType }` only (`apps/api/src/jobs/intentOutboxPublisher.ts:273-275`), up to 5 attempts (`:93`). Verified.
- A person's decision locks the intent `FOR UPDATE` before any approval row (`apps/api/src/services/approvals/decideApprovalRequest.ts:1748-1753`), wins on `status = 'pending_approval'` (`:2084-2091`) and marks the other pending requests `expired` in system scope (`:2104-2116`). Approval statuses: `pending`, `approved`, `denied`, `expired`, `reported` (`apps/api/src/db/schema/approvals.ts:22-28`). Recent approvals list a request only once its intent is terminal (`apps/api/src/routes/approvals.ts:590-600`, `:655-665`). Verified.
- An `approved` row with `authorized`, `decided_via = 'policy'` and the five policy provenance columns passes the existing policy-evidence check (`apps/api/src/services/actionIntents/revalidateRelease.ts:170-215`, `:397-400`); the lifecycle guard does not forbid `human_required → authorized` on a pending row (`apps/api/migrations/2027-02-02-130000-action-intents-wisp-lifecycle.sql:170`, read by the second review; Task 5 Step 1 re-reads it). The release claim compares `COALESCE(release_by, expires_at) > now()`, the transaction-start time (`intentService.ts:4622-4633`). Verified.

**Policy decision and exposure today**
- `attemptPolicyDecision` returns unless `unattempted` (`apps/api/src/services/actionIntents/policyDecide.ts:516`); its checks and API-clock deadline (`:518-657`); `runAuthorizeTransaction` (`:322-403`); audit and notification after commit (`:686`, `:703`). Verified.
- `computeExposureBudget`: every lane's rows in the org in 24 h by `reserved_at` (`apps/api/src/services/actionIntents/exposureBudget.ts:93-104`); this agent's `policy_intent` rows (`:106-120`). Ordinary act mode inserts its ledger row whatever the global flag, and locks and caps only with it on (`apps/api/src/services/aiAgents/actRevalidation.ts:325-370`, `:536`). Ledger `run_id NOT NULL`, `intent_id` nullable (`apps/api/src/db/schema/aiUnattendedExposure.ts:36`, `:39`). Verified.

**Release today**
- `claimWispServiceRestart` CASes the intent and then, on a refusal, takes `wisp-operation:<org>:<op>` inside `terminalizeIntent` (`apps/api/src/jobs/intentReleaseWorker.ts:1303-1346`, `:898-904`). Revalidation `:1557`; pausable codes `:279`, `:1566`; cached kill read `:1782`; `executeTool` `:1956`; outcome copy for an agent intent `:2393`. Verified.
- Release recomputes the digest and checks the live tier (`revalidateRelease.ts:479-531`); agent authority checks the grant ceiling against the target (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts:294-300`), refuses a policy decision not admitted `act` (`:365`), runs guardrails on snapshot and current policy (`:373-399`), checks keys (`:425-443`) and epoch (`:465`). Its run, grant and agent reads leave the caller's transaction through `runOutsideDbContext` (`:66-72`, `:236-240`), and its kill read is cached (`:337`). Verified.
- Assessment runs are admitted `shadow` (`apps/api/src/services/aiAgents/runService.ts:1634-1637`); `maxDevicesPerRun` is not enforced (`:92`); a run with outstanding proposals finishes `awaiting_approval` (`apps/api/src/services/aiAgents/runLoop.ts:3901-3905`); the stop route stops `queued`, `running` and `awaiting_approval` (`apps/api/src/services/aiAgents/runStop.ts:52`). Verified.

**Command delivery today**
- The ordinary AI path inserts `pending`, claims, makes up to three attempts on `offline`, and returns the row to `pending` on `not_delivered` (`apps/api/src/services/commandQueue.ts:81-82`, `:1686-1714`, `:1808`, `:1857-1888`); heartbeat claims `pending` rows (`apps/api/src/services/commandDispatch.ts:385`, `:511-529`; `apps/api/src/routes/agents/heartbeat.ts:2155`). Verified.
- `aiInsertQueuedCommandInTransaction` (`apps/api/src/services/aiDispatch.ts:240-249`) checks the AI remote-tools policy and inserts on the caller's transaction (`apps/api/src/services/commandQueueInsert.ts:34-84`). The insert's incarnation trigger takes `FOR KEY SHARE` on the device (`apps/api/migrations/2027-01-02-120100-device-commands-incarnation.sql:52-62`). The device remote-access resolution can reuse a cached decision (`apps/api/src/services/remoteAccessPolicy.ts:252-262`; whether the AI insert path reaches it is INFERRED, Task 6 Step 1 (f)). The public claim joins the ambient system transaction and can leave the row `pending` (`commandDispatch.ts:67-110`, `:206-236`). Verified.
- An org move takes the device `FOR UPDATE` and then tombstones its live intents (`apps/api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts:492`, `:883`). Verified (second review).
- `dispatchCommandToAgent` (`apps/api/src/services/agentCommandRelay.ts:524-660`): local socket first; refuses inside a held DB context; reads presence; checks the shard; seals; enqueues `relay-send` (`RELAY_SEND_JOB_NAME`, `:187`) with a fresh lease token; outcomes at `:214-249`. The relay consumer dispatches on the job name and refuses an unknown name without sending (`apps/api/src/jobs/agentCommandRelayWorker.ts:54-67`); for `relay-send` it checks expiry, connection and lease before its send claim, and releases the claim when `sendCommandToAgent` returns `false` (`:88-150`). `sendCommandToAgent` refuses parked or untrusted connections before writing and returns `false` on a throw during the write (`apps/api/src/routes/agentWs.ts:5553-5596`); each connection carries a `connectionToken` (`agentWs.ts:327`, `:3099`). Verified.
- The stale-command reaper marks `sent` rows `failed` with `{status: 'timeout', timedOutBy: 'server'}` (`apps/api/src/jobs/staleCommandReaper.ts:620-711`); a late agent result can overwrite that (`apps/api/src/services/commandResultAcceptance.ts:139-156`). An agent-reported timeout is stored as `failed` (`apps/api/src/services/storedCommandResult.ts:40-54`). Disposition from provenance (`apps/api/src/services/actionIntents/wispDisposition.ts:114-125`). The stale-executing reaper writes `intent_failed` for every row it ends (`apps/api/src/jobs/intentExpiryReaper.ts:470-478`). Verified.

**Kill and partner switch**
- `readAiKillState` caches 5 s (`apps/api/src/services/aiKillState.ts:65`, `:133-160`); `bumpAiKillState` updates the `global` row (`:251-290`). The partner Wisp switch is a row (absent = on) and turning it off pauses grants after commit (`apps/api/src/db/schema/wispNudgePreferences.ts:44-47`; `apps/api/src/services/wisp/partnerSettings.ts:60-103`). Verified.

**Wisp services (W02, W03a)**
- Operation lock key (`apps/api/src/services/wisp/effectIdentity.ts:117-119`), taken first in each of its holders (`apps/api/src/services/wisp/operationSuspension.ts:347`; `apps/api/src/services/wisp/serviceVerification.ts:585`; `apps/api/src/services/aiAgents/supervisedKeyGrant.ts:650`); the merge executor takes it first within its own step, after the merge has taken organization, export and device locks (`apps/api/src/services/orgMergeCustomExecutors.ts:718`; `apps/api/src/services/orgMerge.ts:1438-1446`). An operator revoke takes no operation lock (`apps/api/src/services/wisp/promotions.ts:225-246`). Verified.
- Adverse predicate (`operationSuspension.ts:122-160`); the acknowledgement checks what was shown (`:380-386`) and the route accepts kinds `failed` and `did_not_hold` only (`apps/api/src/routes/aiAgentWispTrust.ts:118-126`); the lifecycle guard accepts an acknowledgement only on an adverse attempt (`2027-02-02-130000-action-intents-wisp-lifecycle.sql:319-345`); the acknowledgement CHECK already admits `status = 'failed'` (`:144-149`). Verified.
- Promotions: `revoked_via IN ('operator', 'org_merge')` and the revoke shape (`apps/api/migrations/2027-02-02-140000-wisp-operation-promotions.sql:76-85`); the guard admits `org_merge` in system scope (`:188`). `readWispPromotion` is one statement (`promotions.ts:128-162`). Verified.
- Credit: `readWispLane` selects candidates (`apps/api/src/services/wisp/wispCredit.ts:257`, `:305-316`, `:378-390`) and judges each in the `judged` CTE: known window, the device still in the org, steady zone, no `stopped` or auto-restart reading inside the hold window (`:430-445`). Verified.
- Names: `wispServiceNamesMatch` canonicalises both sides (`effectIdentity.ts:40`, `:55`); `wispServiceDispatchName` gives the spelling sent (`apps/api/src/services/wisp/serviceNames.ts:49-62`); the agent validates a name's size, whitespace and path characters (`agent/internal/remote/tools/services.go:9-23`). `readNewestServiceSample` (`apps/api/src/services/wisp/serviceChecks.ts:112-156`, `:255-285`). Verified.
- Ownership epochs: `device_ownership_epochs (device_id, epoch, org_id, cause, started_at)` (`apps/api/migrations/2026-12-17-130000-device-ownership-epochs.sql:49-60`). Verified.
- Level consumers of the selectable list (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:307-308`; `intentService.ts:1789`; `apps/api/src/services/actionIntents/closedProposal.ts:282`; `apps/api/src/services/wisp/assessmentAutonomy.ts:53`). Grants: `resolveGrantCeiling` (`apps/api/src/services/wisp/grantAuthority.ts:704`, `:732-743`); refresh creates a new revision and its UPDATE compares `status` and `unattendedReads` (`apps/api/src/services/wisp/grants.ts:490-523`); the settings PATCH (`:588-652`); `org_id` cannot change (`apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql:44-51`). Verified.
- Standing instructions return `none`, `warn` or `refuse` (`apps/api/src/services/wisp/standingInstructionGate.ts:122-149`). Posts: `recordThreadPost` takes an org (`apps/api/src/services/wisp/threadPosts.ts:126-155`); `notifyUser` derives it (`apps/api/src/services/wisp/notifyUser.ts:409`); null-org posts reach every thread reader (`apps/api/src/services/wisp/threadTimeline.ts:227-238`); briefs carry no org (`apps/api/src/services/wisp/brief.ts:479-503`). Audit ids are UUIDs (`apps/api/src/db/schema/audit.ts:17`); `buildAuditLogParams` builds an in-transaction row (`apps/api/src/services/auditEvents.ts:153-160`). Trust report (`apps/api/src/services/wisp/trustReport.ts:223-226`, `:494-553`; windows `routes/aiAgentWispTrust.ts:95-103`). Verified.
- Policy merge and stripping validator (`apps/api/src/services/aiAgents/effectivePolicy.ts:308-314`; `packages/shared/src/validators/aiAgents.ts:267-278`). Verified.

**Shared vocabulary, web, flags, registries**
- `packages/shared/src/types/wispAutonomy.ts:34`, `:199`, `:213-260`; `packages/shared/src/types/wispTrust.ts:122`, `:132-163`; `apps/web/src/components/wisp/wispTimeline.ts:105-109`; `apps/web/src/lib/wispTrustReport.ts:147`. Verified.
- `apps/api/src/config/env.ts:112-114`, `:391-409`; `apps/api/src/config/validate.ts:1836-1855`; both compose `api-env` anchors (`docker-compose.yml:22`, `deploy/docker-compose.prod.yml:18`); System → Connections `apps/api/src/system/connections/registry.ts:237` (the serving API only). Global policy-decide readers: `routes/aiAgents.ts:753`, `:941`, `:1268`; `routes/config.ts:43`; `intentService.ts:1304`; `policyDecide.ts:518`; `revalidateRelease.ts:189`; `actRevalidation.ts:325`, `:536`; `supervisedKeyGrant.ts:364`. Verified.
- Registries: `apps/api/src/services/mcpCoverage.ts` (per route file); `auditResourceTypeLabels.test.ts`; `aiToolsActorParity.contract.test.ts`; `aiModels/aiModelRegistry.contract.test.ts`; `__tests__/parkedFanout.contract.test.ts`, `unassignedPoolVisibility.contract.test.ts`; `.github/scripts/unit-always-tests.txt`, `integration-suites.txt` (wisp suite `:478-514`); `actionIntents/actionIntentStatusWriters.contract.test.ts:64`; `wisp/threadPostKinds.contract.test.ts`; `__tests__/wispPromotionReaders.contract.test.ts:25-49`, `wispPromotionWriters.contract.test.ts`. Newest migration `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`. `withDbTransaction` (`apps/api/src/db/index.ts:1192-1206`). Verified.

## Entry conditions

**To start building** (all true today): W03a merged (#13030); #12950 done (PR #13019); #12951 done (PR #13039); #12952's Wisp outcome eval merged (PR #13037; the issue stays open for sets this wave does not need); #13033 done (PR #13038); the owner rulings needed before the start were made.

**To switch on for our own tenant** ("by step" = the rollout step that must not start before it holds):

| # | Condition | By step |
|---|---|---|
| S1 | W03b on every API, worker and web instance (including the person-approved claim's new lock order); each API and each worker logs its effective settings | 3 |
| S2 | Evidence collection on; on the canary org the proven count at the bar, the earliest proof at least 336 h old, a valid promotion | 5 |
| S3 | A completed live `wisp-proposal` eval for the deployed model, prompt, tool set and revision: scored cases > 0, unscored 0, the owner's number met | 7 |
| S4 | The global policy-decide flag inventoried and enabled as its own step | 4 |
| S5 | The "before switch-on" rulings | 5 |
| S6 | The Ask sample period read | 7 |

**To offer it to any customer:** the canary report meeting the owner's numbers over 14 days; W04; the eval number for customers.

## Requirements (B1–B30)

| # | Requirement | Task | Failing test | Mutation that must turn it red |
|---|---|---|---|---|
| B1 | **Card first, candidacy from the row.** Creation of every Wisp proposal is unchanged: intent, approval requests and `intent_created` in one transaction, approvers notified at once, no eligibility or promotion read. The Wisp consumer decides candidacy from the committed row (Wisp assessment, `wisp_op_key = 'manage_services:restart'`, recorded `assessment_autonomy = 'act_within_policy'`, inside the window, availability for its org). Record only and no eligible approver keep their existing closed outcomes | 5 | `wispCardFirst.integration` through real creation, the outbox publisher and the consumer: "candidate decided", "Ask row sampled", "event published by the W03a publisher shape (`{intentId, eventType}`) decided the same"; `wispCardFirstReaders.contract.test` | read candidacy from anything but the committed row (the old-shape case red) |
| B2 | **One compare-and-set decides.** The authorising statement is `UPDATE … WHERE status = 'pending_approval' AND wisp_unattended_reason IS NULL AND created_at + interval '120 seconds' > clock_timestamp()`, and in the same transaction marks the pending approval requests `expired` in system scope | 5 | `wispCardFirst.integration` › barriers: the person **approves** first; the person **declines** first; policy first then the person; each: one winner, the loser's writes absent | drop any one predicate from the final statement while keeping an earlier `FOR UPDATE` check (each red through a barrier placed after that check) |
| B3 | **Decision window and finality.** A completed evaluation that refuses records its reason once and is final; a read fault records nothing and never authorises; a later evaluation inside the window whose reads all succeed may authorise; after the window nothing can, whatever the event | 5 | `wispCardFirst.integration` › "refusal recorded, event redelivered: no authorisation"; "read fault, retry inside the window with good reads: authorised"; "refusal write fails to commit, retry: evaluates afresh"; "event delivered 121 s after creation: nothing"; "creation event from before a switch-off delivered after re-arm: nothing" | omit the window predicate from the final statement (late-event case red) |
| B4 | **Ask is never evaluated for acting.** An Ask pilot row in an available org gets a read-only sample (`sample:<reason>`) while still pending: no lock, no reservation, never authorised; a row already decided by a person is "not sampled" | 5 | `wispCardFirst.integration` › "Ask row, everything else passing: `sample:level`"; "Ask row with a second failing term: that term's reason"; "fast human decision before the sample: not sampled" | take candidacy from the live grant level (red) |
| B5 | **The claim transaction's locks.** Operation lock, exposure lock, `FOR SHARE` on the `ai_kill_state` `global` row, `FOR SHARE` on the grant row, `FOR KEY SHARE` on the device row, then the intent `FOR UPDATE`; then the locked intent, device, device org, intent org and the command's submitted org must agree | 6, 7 | `wispUnattendedRaces.integration` › a real device move (`moveDeviceOrgInTransaction`) against the claim, both start orders: no deadlock, a coherent outcome; a real reinstall the same; kill and grant writers before and after the share locks | take the device lock after the intent (the move race deadlocks, red) |
| B6 | **Authority read on the claim's own connection, uncached.** Every read that feeds the last check runs on the claim transaction's executor with the locked kill value: no helper that opens its own context, no cached kill snapshot, no cached remote-access decision | 6 | `wispUnattendedDelivery.integration` › for the kill snapshot, the remote-access decision and each release helper: warm the cache or helper, change its input, the last check sees the change | use the cached remote-access path (its case red) |
| B7 | **Consent first, then the existing release checks.** Eligibility produces `WispUnattendedConsent`; the release checks (digest recompute, live tier, registry entry, guardrails on snapshot and current policy, the tool's permissions on the target) run with the locked intent, the executor and the locked kill value; only act-mode admission and supervised-key consent are replaced | 6 | `wispUnattendedDelivery.integration` › a protected resource added (eligibility does not check it): withdrawn by the release check; tier raised; grantor lost the permission; scope tombstoned | skip the guardrail release check in the Wisp branch (protected-resource case red) |
| B8 | **The deadline is in the binding statement.** The `approved → executing` transition that binds the command includes `release_by > clock_timestamp()`; an expiry rolls back the command | 6 | `wispUnattendedDelivery.integration` › delay injected after every earlier check and before the binding statement, past `release_by`: no command row, withdrawn `lease_expired` | check expiry only at the start (red) |
| B9 | **Fresh reads; two comparisons.** Every term is re-read; only the promotion id and the kill epoch are compared with the decision. A real re-raise of the level makes a new revision, so an attempt decided under the old one is withdrawn (`grant:revision_changed`) | 6, 8 | `wispUnattendedDelivery.integration` › through the real PATCH and refresh routes: Act → Ask → Act during a waiting authorisation: withdrawn; revoke and re-promote: `promotion:changed`; kill and clear: `kill:epoch_changed` | compare promotion validity instead of id (red) |
| B10 | **Lock order on both paths.** The person-approved Wisp claim takes the operation lock before its compare-and-set | 6 | `wispUnattendedRaces.integration` › person-approved claim and unattended last check on one row, both start orders forced by barriers: no deadlock | revert the person-approved order (red) |
| B11 | **One availability predicate.** `wispActingAvailable(orgId)` gates selection on both grant serialisers, preview, refresh, the decision and the last check, keyed on the target org | 3, 4, 8 | `unattendedEligibility.integration` and `wispGrantRaise.integration` › org removed from the setting: both serialisers, preview, refresh, decision, last check refuse | check the setting only in the grant routes (decision case red) |
| B12 | **Observation.** The newest service-only reading matched by `wispServiceNamesMatch` (once); `stopped`; age from −60 s to 600 s inclusive by `clock_timestamp()`; no auto-restart; two newest readings that tie are refused if their statuses differ or either records an automatic restart; the command carries `wispServiceDispatchName` | 4, 6 | `wispServiceObservation.integration` › 600 s, 601 s, −60 s, −61 s; a same-status tie with one auto-restart flag; a process row ignored; payload name | drop the auto-restart part of the tie rule (red) |
| B13 | **Pilot shape, literal names, policy.** Tier 3, `supervised`, one device, scope = argument, a literal service name (D3a), not the agent's own, not macOS; `wispActAllowed` partner and org; the name in both lists under the device rule; the partner's switch read directly; the agent enabled | 3, 4 | `unattendedEligibility.integration` › one case per property on an eligible real target; Windows and Linux literal-name cases; "partner switch off before grants are paused: refused" | read the partner switch through the grants (red) |
| B14 | **Retries need W03a's full credit.** The newest attempt of the effect on the device in the org that may have been sent must pass W03a's per-attempt credit judgment (the `judged` rules) with `wisp_verified_at` at least 24 h old | 4 | `wispEffectHistory.integration` › held with proof but a stopped reading inside the hold window: refused; verdict 23 h 59 vs 24 h 00 with the status time far older; unknown; indeterminate; legacy unresolved; a later not-sent row does not clear it | use the candidate filter only (dirty-window case red) |
| B15 | **After a change of owner.** A device whose current ownership epoch is above 1 needs a credited, person-approved attempt of the effect in this org in the current epoch | 4 | `wispEffectHistory.integration` › real move out and back with a re-promotion: refused until a person-approved credited restart at the new epoch; a policy-approved one does not reopen it | accept a policy-approved proof (red) |
| B16 | **Exposure and one attempt per run.** Under the exposure lock: one unattended attempt per assessment run (the run's ledger rows, its own row reused on redelivery); fleet and day caps; the last check recounts without exactly its own reservation and keeps null-intent rows | 5, 6, 7 | `wispUnattendedRaces.integration` › a run with another countable ledger row: `run:slot_used`; two distinct decisions race for the last day slot; a Wisp decision and an ordinary act reservation race for the last fleet slot; redelivery: one row | exclude rows by run instead of intent (the extra-row case red) |
| B17 | **One attempt per device per 24 h** counts prior policy attempts on the device with a claim time inside 24 h whose disposition is not `not_dispatched` | 4 | `unattendedEligibility.integration` › after a **post-claim** definite refusal: a second service is allowed; after a dispatched attempt: refused | count by claim time alone (post-claim refusal case red) |
| B18 | **Run states.** Admitted: `running`, `awaiting_approval`, `completed`; `cancelled` withdraws. A completed run has nothing to stop: the brakes for a waiting attempt are the kill switch and the grant | 4 | `wispUnattendedDelivery.integration` › from real finalization: parked run admitted; stopped before and after the decision; agent disabled (agent term refuses) | admit only `running` (parked case red) |
| B19 | **No pending command survives.** Insert (on the savepoint's executor), claim (`claimed` required) and the binding transition run in one nested transaction rolled back on a held, cancelled, conflicted or lost claim, a lost or expired transition, or any throw | 6 | `wispUnattendedDelivery.integration` › each outcome: no `device_commands` row after commit, heartbeat claims nothing; outer commit failure: nothing; crash after commit before the push: one `sent` command, the intent `executing`, zero writes, a redelivery loses its compare-and-set, the command times out | insert outside the nested transaction (red) |
| B20 | **One-shot delivery.** A distinct job name, `relay-send-once`; the agent, owning instance, connection token and absolute deadline taken at claim time travel unchanged to the guarded write; "not sent" only for a refusal before the hand-off leaves the claiming process; once an enqueue may have been issued or a write may have begun, every answer is "could not confirm" | 6 | `wispOneShotDelivery.integration` › no connection, parked, untrusted, no live shard, seal failure: not sent; a stalled job processed twice after a write: one write, final disposition "could not confirm"; a relay `offline` ack after enqueue: could not confirm; an older consumer refuses the job name and nothing is sent; a lease changed after the claim: the job refuses, never re-binds | treat a relay `offline` ack as not sent (red) |
| B21 | **Other commands unchanged**, against a fixed baseline: a table of today's outcomes for each branch of `dispatchCommandToAgent`, the relay consumer and `sendCommandToAgent`, recorded on `main` before the change | 6 | `commandDeliveryBaseline.test` (written and green on `main` first); `oneShotDelivery.contract.test` (only `unattendedDelivery.ts` uses the new job name and functions) | change the `relay-send` consumer's claim release (baseline red) |
| B22 | **Could not confirm suspends.** A policy-authorised attempt ending `indeterminate` blocks unattended work for `(org, op)` until a person acknowledges it through the real route and step-up (kind `unconfirmed`); "ends a promotion" stays W03a's predicate | 6, 9 | `wispUnconfirmed.integration` › through the acknowledgement route with a real factor: refused before the change, accepted after; blocked until then; promotion still valid | leave the route's kinds unchanged (red) |
| B23 | **A late success completes normally.** When the stale-executing reaper finds an accepted `completed` agent result on the bound command, it ends the attempt through the same terminal path as an ordinary success (disposition `dispatched`, the watch, the proof), idempotently, and emits no `intent_failed` | 6 | `wispUnconfirmed.integration` › worker dies after the device replied `completed`: the reaper completes it, a watch exists; run twice: one watch | let the reaper emit its generic `intent_failed` (red) |
| B24 | **A late failure ends the promotion.** The reaper's pass finds policy-authorised attempts recorded `indeterminate` whose bound command now has an accepted `failed` result and, under the operation lock, revokes the org's promotion for the operation (`revoked_via = 'late_failure'`, a readable reason), also after an acknowledgement; that time is also the cutoff for earning promotion again | 6, 2 | `wispUnconfirmed.integration` › indeterminate, acknowledged, then a late failure accepted: the next pass revokes; earning again counts only later credit; the command deleted after the revocation: the promotion stays revoked | skip acknowledged attempts in the pass (red) |
| B25 | **What a person sees.** D11's table: Approve only while a request is live; while an attempt is authorised or being sent, both approvals views show a read-only history entry; the finalizer's nudge and the release worker's outcome notification follow the wording rules; "Wisp restarted X" only with a device result | 9, 11 | `wispOutcomeSurfaces.integration` › Pending and Recent during `approved` and `executing`; the nudge and the bell text for each outcome; `WispConcernsPanel.test` | show the unconfirmed attempt with the `done` sentence (red) |
| B26 | **Reports and audit.** Each phase is claimed in one transaction with its post (explicit org, live reach) and its audit row, whose id is a deterministic UUID from the intent, phase and action; posts carry §4.7 provenance, the policy snapshot digest, and "initiated by policy"; the brief carries a safe summary | 9 | `wispActionReports.integration` › stop between post and audit: both or neither; two reporters: one post, one audit (same id); audit-only when reach is lost; the inserted audit id and fields | use a random audit id (two-reporter case red) |
| B27 | **Raising and lowering.** Preview carries the level in the hash; refresh consumes a real factor and compares the current values of status, `unattended_reads`, revision and level; current-value equality is the rule (an intervening edit that restores all four is not detected, stated); lowering is the PATCH | 8, 11 | `wispGrantRaise.integration` through the real routes: raise; replayed proof; a lowering during the refresh; 2FA off; Ask → Record only → Ask during a refresh (documented outcome) | drop the level comparison (red) |
| B28 | **Mixed fleet.** An older publisher's event, an older consumer, an older relay consumer and an older web all meet this release without acting; settings read at call time | 5, 6, 11 | `wispUnattendedCompat.integration` › old-shape event; generic decision and release on a Wisp row; `relay-send-once` to an old consumer; a setting changed in a running process; `wispTimeline.test` › a page of only `action_report` | read the settings once at load (red) |
| B29 | **Switch-off needs no hand drain.** Lowering the grant or the kill switch, then waiting out both 120 s windows and the delivery deadline, leaves nothing that can act after re-arming | 6 | `wispUnattendedFlags.integration` › switch-off sequence then re-arm with a creation event, an authorised row and a claimed command left over: none acts | omit the window predicate (red) |
| B30 | **Measurement.** The canary cohort starts from every proposal for the org, operation, grant and time window and left-joins decisions, samples, outcomes and expected audit entries; missing data is counted; socket acceptance is unavailable; measures with another population or clock are labelled | 10 | `wispCanaryReport.integration` › eligible, fast-approved, unsampled and no-approver proposals with no promotion id are all in the cohort; `deviceTimeouts` and `socketAccepted` are `null` with reasons | filter the cohort by promotion id (red) |

### Outline requirements: where each one is

| Outline | Here |
|---|---|
| C-1 last check and delivery | B5–B8, B19, B20 |
| C-2 devices that changed organization | B15 |
| C-3 eligibility terms | B11–B18 |
| C-4 exposure | B16 |
| 1 final authorisation at delivery | B5, B8, B19 |
| 2 two matching reads do not prove authority | B6, B9 (read-time authority, D5) |
| 3 refusals told apart; observation; names | B12, B13 |
| 4 shadow admission; narrow exemption; outbox consumer | B1, B7, B28 |
| 5 caps; the 24-hour event | B14, B16, B17 |
| 6 durable hand-over | B1–B3 (the card always exists; no separate mechanism) |
| 7 raising through preview, mint, refresh, payload | B27 |
| 8 evidence, reporting, org and brief reach | B26 |
| 9 card and trust report | B25, B30 |
| 10 rollout | B28, B29, Merge Danger |
| 11 one outcome per phase | D11, B25 |

## Decisions

### D1. Scope

One operation, one device per action, one unattended attempt per assessment run, one level, organizations in `BREEZE_WISP_ACT_ORG_IDS` only. No admission lift; assessment runs stay `shadow`. No change to the promotion table's shape beyond one revocation kind. No Go agent change.

### D2. Card first: where the branch lives

- **Creation, publication and notification are unchanged** for every Wisp row.
- **Decision.** The `intent_created` consumer loads the committed intent; for a Wisp row it calls `decideWispUnattended(intent)` before its generic `attemptPolicyDecision`, which no-ops on `human_required`. Candidate: a Wisp assessment row, `wisp_op_key = 'manage_services:restart'`, recorded `assessment_autonomy = 'act_within_policy'`, `pending_approval`, `wisp_unattended_reason IS NULL`, `created_at + 120 s > clock_timestamp()`, availability for its org. An Ask row meeting the rest is sampled (D4a). Nothing travels through the publisher.
- **Release.** A row with `decided_via = 'policy'` and `trigger_kind = 'wisp_assessment'` goes to `deliverWispUnattended`; generic release and decision gain no Wisp exemption and keep refusing such a row.
- **Approvals views.** While a policy-decided Wisp row is `approved` or `executing`, Pending no longer lists it and Recent shows a read-only entry "Handled by Wisp under your policy, in progress"; once terminal, the ordinary Recent entry.
- **Wording.** The finalizer's nudge for a candidate says "Wisp proposes restarting X on D. Under your policy Wisp may do it itself; the card will say." The release worker's outcome notification for a policy-decided Wisp row uses D11's sentences.

### D3. The eligibility function

`evaluateWispUnattended(intent, phase: 'decision' | 'last_check' | 'sample', ctx)` (`services/wisp/unattendedEligibility.ts`) runs on the caller's executor (the claim transaction for `last_check`), returns `{ ok: true; consent } | { ok: false; reason }`; it opens no context of its own and reads no cache. Terms in order:

| # | Term | Reasons |
|---|---|---|
| 1 | Availability | `availability:off`, `availability:org_not_listed` |
| 2 | Pilot shape, literal name (D3a), live classification | `shape:*` |
| 3 | Run: assessment, admitted `shadow`, status `running`, `awaiting_approval` or `completed`; one attempt per run (decision) | `run:not_assessment`, `run:stopped`, `run:slot_used` |
| 4 | Kill: the row read on this executor (locked at the last check); at the last check, epoch equal to the decision's | `kill:engaged`, `kill:epoch_changed` |
| 5 | Partner Wisp switch read directly (absent = on); agent enabled and the run's agent | `partner:wisp_off`, `agent:disabled`, `agent:changed` |
| 6 | Policy: `wispActAllowed`; the name in both lists | `policy:not_allowed`, `policy:service_not_listed` |
| 7 | Grant: active, unexpired by `clock_timestamp()`, the run's pinned revision current, live level `act_within_policy` (candidates), ceiling and permissions on the target | `grant:paused`, `grant:ended`, `grant:revision_changed`, `grant:level`, `grant:outside_ceiling` |
| 8 | Standing instructions `none` | `standing:warn`, `standing:refuse` |
| 9 | Promotion valid; at the last check, the same id | `promotion:*`, `promotion:changed` |
| 10 | Not blocked (D7) | `blocked` |
| 11 | History and ownership (D8) | `history:pending`, `history:unresolved`, `history:too_recent`, `history:ownership_changed` |
| 12 | One attempt per device per 24 h (B17) | `device:repeat_24h` |
| 13 | Exposure (D9) | `cap:fleet_too_small`, `cap:fleet`, `cap:day` |
| 14 | Device online, in the org | `device:gone`, `device:offline` |
| 15 | Observation (D6) | `observation:*` |
| 16 | The recorded level | `level:recorded` |

- A read that throws ends the evaluation with a fault, not a reason: nothing is recorded, nothing is authorised (B3).
- **D3a. A literal service name:** 1–256 characters; no leading or trailing whitespace; no `/`, `\`, control characters or wildcard characters (`*`, `?`, `[`, `]`); under the systemd rule, no unit suffix other than `.service`; not one of the agent's own service names in any case. Checked by the policy validator for list entries and by term 2 for the proposal's argument.

### D4. The decision

`decideWispUnattended(intent)`, one system transaction:
1. Not a candidate or a sample → return. Sample → D4a.
2. Operation lock, exposure lock, the intent `FOR UPDATE`.
3. Evaluate. A fault → roll back and rethrow as transient: the outbox retries, and a retry inside the window with all reads succeeding may decide; after the window the final statement cannot match.
4. **Pass:** reserve (the run's slot, reused on redelivery); the authorising statement (B2) to `approved`, `policy_decision_state = 'authorized'`, `decided_via = 'policy'`, no user, `decided_at = clock_timestamp()`, `release_by = clock_timestamp() + 120 s`, the five `policy_*` columns, `wisp_unattended_reason = 'authorized'`, `wisp_decision_promotion_id`; mark the pending approval requests `expired` in system scope; `intent_approved`; the decision audit row (deterministic id, §4.7 provenance, the policy snapshot digest, `initiatedBy: policy`, decision-time values for audit only). Commit. If the statement matches nothing (a person won, or the window closed), roll back.
5. **Refusal:** `UPDATE … SET wisp_unattended_reason = 'person:<reason>' WHERE … wisp_unattended_reason IS NULL`; commit. Final. The card is already with the person.

**D4a. Sample.** No locks, no reservation: evaluate, then write `sample:<reason>` where still `pending_approval` and null. Never authorises.

### D5. The last check and the claim

`deliverWispUnattended(intent)`, transaction L (system scope):
1. Availability off → withdraw `availability:off`.
2. Locks, in this order: operation; exposure; `ai_kill_state` `global` row `FOR SHARE`; the grant row `FOR SHARE`; the device row `FOR KEY SHARE`; the intent `FOR UPDATE`. Return unless `approved`, `decided_via = 'policy'`, `wisp_command_id IS NULL`. Confirm the locked intent's scope device is the locked device, and the device's org, the intent's org and the command's submitted org are one org.
3. `evaluateWispUnattended(intent, 'last_check', { promotionId, killEpoch, killRow, executor })` → consent.
4. The existing release checks with the consent, the locked intent, the executor and the locked kill row (B7); executor-bound variants of the helpers (Hard spots, claim transaction).
5. Read the agent's presence lease with a 500 ms timeout; missing or timed out → withdraw `device:offline`. Binding = `{ agentId, instanceId, connectionToken, deadlineAt: now + 15 s }`.
6. Nested transaction (`withDbTransaction`): `aiInsertQueuedCommandInTransaction` on the savepoint's executor with the remote-access decision resolved uncached, `payload.name = wispServiceDispatchName(...)`, submitted org = the intent's org; `claimPendingCommandForDelivery` (must be `claimed`); the binding statement `UPDATE action_intents SET status = 'executing', execution_started_at = clock_timestamp(), wisp_command_id = $cmd WHERE id = $id AND status = 'approved' AND release_by > clock_timestamp()` (must match). Anything else → throw → the nested transaction rolls back.
7. Refusal or rollback → `approved → cancelled`, `error_code = 'wisp_withdrawn:<reason>'`; commit. Pass → commit with the binding. **This commit is the claim.**

**Read-time authority, in plain words.** Each authority is valid when it is read; the last check reads it on its own connection, after all its lock waits, immediately before the claim. The kill switch and the grant (pause, revoke, lowering, refresh) are serialised with the claim by their shared locks: if one of them commits before the claim commits, there is no restart. Everything else (the partner's switch, the grantor's permissions, standing instructions, the policy, an operator's promotion revoke, the run, the device's other columns) is honoured if it commits before it is read; one that commits after its read and before the claim's commit does not stop that restart. The time between such a read and the commit has no guaranteed bound; it is usually short.

### D6. Delivery and observation

**Delivery** (after L commits): `dispatchClaimedCommandOnce(binding, command)`:
- **Same instance as the binding:** `sendCommandToAgentOnce(binding, command)` checks synchronously, at the write, that the local connection has the bound token, is not parked, is trusted, and that the deadline has not passed. A failed check is **not sent**. A throw from `ws.send` is **could not confirm**.
- **Another instance:** check the bound instance's shard is live and seal the envelope; either failing is **not sent**. Then enqueue `relay-send-once` on the bound instance's queue with the binding. From the moment the enqueue is issued, every answer (a `sent` ack, a negative ack, no ack, a late or contradictory ack) is **could not confirm**, except that a `sent` ack is recorded as "the relay reported a write". The consumer of `relay-send-once` takes the send claim first, never releases it, compares the live connection with the carried token and the deadline synchronously at the write, and may refuse the binding but never replaces it.
- **Not sent:** in one transaction under the operation lock, command `sent → cancelled` (`cancelUnwrittenCommand`) and intent `executing → failed`, `wisp_dispatch = 'not_dispatched'`, `error_code = 'wisp_not_delivered'`. If an agent result is already there, that result is honoured instead.
- **Could not confirm:** wait 30 s for the result; build the `DeviceCommandReport`; the existing terminal tail (extracted so both paths call it) records `dispatched` with the result, or `indeterminate`.
- **In plain words for the owner:** a device that drops its connection during delivery leaves the attempt "could not confirm", which pauses the operation in that organization until a person acknowledges it. A written or relayed frame cannot be recalled.

**Observation** ("recently observed down"): `readWispServiceObservation` (one statement on the executor, 2 s timeout) admits only B12's reading.

### D7. Unconfirmed outcomes and late results

- **Two predicates.** "Blocks unattended work" = W02's unacknowledged adverse attempts plus unacknowledged policy-authorised attempts with `wisp_dispatch = 'indeterminate'`. "Ends a promotion" = W03a's predicate, plus a promotion revoked `late_failure`.
- **Acknowledgement** of an unconfirmed attempt: kind `unconfirmed` in the route's validator, the service and the step-up binding; the lifecycle guard's acknowledgement rule admits a policy-authorised `indeterminate` attempt. Storage unchanged; the acknowledgement CHECK unchanged.
- **Reaper, before concluding** (`reapStaleExecutingWispIntents`, for rows with `wisp_command_id`): an accepted `completed` agent result → the ordinary terminal tail (`dispatched`, watch, proof path), idempotent; an accepted `failed` result → `dispatched` `failed` (adverse, W02); otherwise `indeterminate`.
- **Late failure pass** (same reaper tick): policy-authorised attempts recorded `indeterminate` whose bound command now has an accepted `failed` agent result → under the operation lock, revoke the org's unrevoked promotion for the operation (`revoked_via = 'late_failure'`, `revoked_at = clock_timestamp()`, reason "A restart Wisp could not confirm later turned out to have failed."), whether or not the attempt was acknowledged; the attempt keeps its disposition and acknowledgement. W03a's earning window also starts after the newest `late_failure` revocation for `(org, op)`.

### D8. History and ownership

`readWispEffectHistory` (`services/wisp/effectHistory.ts`, one statement, the intent's org only): the newest attempt of the effect on the device that may have been sent (legacy rows included, the current intent excluded), ordered `COALESCE(execution_started_at, status_changed_at, created_at) DESC, id DESC`, judged by W03a's per-attempt credit judgment (`wispCredit.ts:430-445`, factored to one attempt); live or without a verdict → `history:pending`; not credited → `history:unresolved`; `wisp_verified_at > clock_timestamp() - 24 h` → `history:too_recent`. Ownership: device `ownership_epoch > 1` → require a credited attempt of this effect in this org with `decided_by_user_id IS NOT NULL`, `decided_via` not `policy`, proof epoch = current epoch, else `history:ownership_changed`.

### D9. Exposure

| Limit | Event | Population | Clock |
|---|---|---|---|
| One unattended attempt per run | the decision's reservation | ledger rows with this `run_id` and `policy_intent`; a withdrawn authorisation counts; own row reused | none |
| Fleet percent | a reservation | every lane's rows in the org, 24 h | `clock_timestamp()`; `floor()`, no minimum |
| Day cap | a reservation | this agent's `policy_intent` rows, 24 h | same |
| One per device per 24 h | claim time and disposition | prior policy attempts on the device, not `not_dispatched` | same |
| Retry of an effect | previous verdict | the effect on the device in the org | 24 h |

The last check recounts the caps without exactly its own reservation, keeping null-intent rows, under the current caps.

### D10. Raising and lowering

`ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy']`; `assessmentAutonomySelectable` on both serialisers from availability; preview with the level in the hash; refresh with a real factor (2FA off → 409 `step_up_unavailable`) and one UPDATE comparing the current values of `status`, `unattended_reads`, `current_revision_id`, `assessment_autonomy` (`grant_changed`); an unrelated refresh copies the pin; lowering is the PATCH. A re-raise makes a new revision, so attempts decided under the old one are withdrawn (B9).

### D11. What a person sees

| Outcome | Surface | Actions | Sentence |
|---|---|---|---|
| Card created | approval request; concern; nudge; bell | Approve / Decline | the existing card; candidate nudge per D2 |
| Policy won, not yet terminal | Pending empty; Recent read-only entry; concern | none | "Handled by Wisp under your policy, in progress." |
| Person owns it | the card | Approve / Decline | the existing card |
| No eligible approver | closed history item | none | "Nobody here could approve this, so it was not sent." |
| Record only | closed history item | none | wave 1's "Wisp would do X" |
| Withdrawn | closed history item; concern; post | none | "Wisp did not restart X on D: <reason in words>." |
| Not sent | same | none | "Wisp did not restart X on D: the device could not be reached." |
| Could not confirm | concern; suspension list; post | Acknowledge | "Wisp could not confirm whether this restart ran. Unattended restarts are paused here until someone reviews it." |
| Device result `completed` | concern with verification; post | none | "Wisp restarted X on D. Checking that it stays running." then the verdict |
| Device result `failed` | same; suspension | Acknowledge | "Wisp's restart of X on D failed." |
| Late failure | promotion section; post | Request promotion again | "A restart Wisp could not confirm later turned out to have failed, so its permission to act here has ended." |

Wire: `ConcernProposal.attempt: { phase: 'authorized' | 'sent' | 'withdrawn' | 'not_sent' | 'unconfirmed'; reason: WispWithdrawalReason | null } | null`; `WispNotRunReason` gains `withdrawn`, `not_sent`.

### D12. Reports, audit, brief

- Post kind `action_report`. `reportWispUnattendedAttempt(intentId, phase)` claims the phase (`wisp_reported`) in one transaction with the post (`recordThreadPost`, org = the intent's; the assessment's thread; only while the grant is active and reaches the org and site, else audit only) and the audit row (id = UUID v5 of the intent id, the phase and the action, under a fixed namespace).
- Posts and audit carry §4.7 (agent, grantor, grant, revision, run, level, qualification, subject, promotion, reservation, outcome), the policy snapshot digest and "initiated by policy".
- Reconciler on the fix-watch `recover` tick; the brief says "Wisp acted N times without asking; see the thread".

### D13. Settings

`BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, `BREEZE_WISP_ACT_ORG_IDS`, read at call time; env schema, validation, both compose anchors, System → Connections, a start-up log line of the four inputs on every API and worker. `wispActingAvailable(orgId)` = evidence flag ∧ acting flag ∧ policy-decide flag ∧ org listed.

### D14. Columns and migrations

`action_intents` (nullable, Wisp rows only, system scope, export `included`):

| Column | Written |
|---|---|
| `wisp_unattended_reason` | once, while `pending_approval`: `authorized`, `person:<reason>` or `sample:<reason>` (≤ 200) |
| `wisp_decision_promotion_id` | once, with `authorized` |
| `wisp_command_id` | once, in the binding transition |
| `wisp_reported` | `NULL → attempt → final` or `NULL → final` |

| File (after `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`) | Contents |
|---|---|
| `2027-02-02-160000-action-intents-wisp-unattended.sql` | `lock_timeout 5s`; four columns; CHECKs `NOT VALID` only when absent; `action_intents_wisp_lifecycle_guard()` copied from `2027-02-02-130000-…` plus the column rules and the acknowledgement rule for policy-authorised `indeterminate` attempts |
| `2027-02-02-160100-validate-action-intents-wisp-unattended-checks.sql` | one `ALTER TABLE` with every `VALIDATE CONSTRAINT` |
| `2027-02-02-160200-wisp-thread-posts-action-report.sql` | when absent: the widened kind CHECK `NOT VALID` |
| `2027-02-02-160300-validate-wisp-thread-posts-kind.sql` | `VALIDATE CONSTRAINT` |
| `2027-02-02-160400-wisp-operation-promotions-late-failure.sql` | `lock_timeout 5s`; `revoked_via` CHECK widened with `late_failure` (small table, validated in place); `wisp_operation_promotions_guard()` copied from `2027-02-02-140000-…` plus `late_failure` in system scope only |

An index file only if Task 9 shows a scan.

### D15. Defaults taken (the owner may change them)

Kill while an authorisation waits: withdraw. "Recently observed down": 600 s, −60 s skew. Decision window 120 s from creation; claim window 120 s from the decision; delivery deadline 15 s; presence read 500 ms. Only the promotion id and kill epoch compared (cost of more: an authority generation column on three tables). One per device per 24 h; one per run (ruled). Unconfirmed suspends; a late failure revokes. No post for person-approved attempts. Ask sample on. Device timeouts and socket acceptance shown as unavailable. Refresh compares current values.

## Shared delivery functions that change

| Function | Change | Other commands |
|---|---|---|
| `routes/agentWs.ts` `sendCommandToAgentOnce` (new) | the guarded write with the carried binding | `sendCommandToAgent` untouched |
| `services/agentCommandRelay.ts` `dispatchClaimedCommandOnce` (new), `RELAY_SEND_ONCE_JOB_NAME` (new) | the one-shot producer | `dispatchCommandToAgent` untouched |
| `jobs/agentCommandRelayWorker.ts` | one more job-name branch for `relay-send-once` | `relay-send` and `relay-evict` untouched; an older worker refuses the new name without sending (`:60-67`) |
| `services/commandQueue.ts` `cancelUnwrittenCommand` (new) | `sent → cancelled` when not sent | no existing export changes |

**Proof:** `commandDeliveryBaseline.test`, written first and green on `main`, records today's outcomes for every branch of `dispatchCommandToAgent`, the `relay-send` consumer and `sendCommandToAgent`, and stays green; the existing suites of these files run unchanged; `oneShotDelivery.contract.test` fails if anything outside `services/wisp/unattendedDelivery.ts` uses the new names.

## Needs the owner

**Before W03b starts:** none.

**Before switch-on for our tenant:**
1. An approver can be notified about a card and then find it handled by Wisp.
2. A device that drops its connection during delivery leaves the attempt "could not confirm", which pauses unattended restarts in that organization until someone acknowledges it.
3. A failure learned late ends the promotion; two people must promote again on new evidence.
4. A setting lowered and raised again within two minutes is honoured (a real re-raise makes a new revision and does withdraw).
5. One unattended attempt per device per 24 hours.
6. The global policy-decide flag inventory.
7. Post wording; no posts for person-approved attempts.
8. Keep the Ask sample.
9. Device timeouts and socket acceptance shown as unavailable.
10. The canary org in `BREEZE_WISP_ACT_ORG_IDS`; the canary numbers.

**Before any customer:** the customer numbers; the eval threshold; W04.

## Global Constraints

- Only `decideWispUnattended` accepts; only `deliverWispUnattended` sends.
- A fault never authorises; a refusal is final; after the decision window nothing authorises.
- Locks first; Read Committed; one executor for the last check; no cache on the last check's path.
- Database time (`clock_timestamp()`) for every boundary, and the two deadlines inside the statements that act on them.
- Lock order: operation → exposure → kill row → grant row → device → intent; the person-approved claim takes the operation lock first.
- Migrations per D14; idempotent without un-validating; scope line first in every transactional file.
- No new table; the four columns export `included`.
- Tests red first; integration on a per-worktree stack; never `pnpm --filter <pkg> test -- --run <path>`; typecheck with `NODE_OPTIONS=--max-old-space-size=12288` and tsc's own exit code.
- Web: `runAction`; parser tests; 8 locales; no op key, id or code in text.
- Settings rule 9: homes (AI-agent policy; grant settings), resolvers (`mergeAgentPolicies`, `resolveAssessmentAutonomy`, `wispActingAvailable`); places configured 2 before, 2 after.
- Public repo: no hostnames, tenant or people's names.

## Review Focus

1. A person approving or declining while the decision runs (B2).
2. An event after the window, after a refusal, after a switch-off (B3, B29).
3. A device move against the claim (B5).
4. A cache warmed before the last check (B6).
5. A relay answer after the enqueue: never "not sent" (B20).
6. A late failure after an acknowledgement (B24).
7. Other commands against the baseline (B21).

## Execution split and parallelism

**One PR, three sessions;** at most two test stacks at once.

| Session | Branch | Tasks | Owns |
|---|---|---|---|
| **A** (Opus) | `feature/12956-wisp-autonomy-ladder/wave-13021` | 1, 2, 3, then 4, 5, 6, 7, then 12, 13 | shared types; migrations; settings, policy merge, resolver; eligibility, observation, history; `intentService.ts`, `closedProposal.ts`, `assessmentFinalizer.ts`, `intentReleaseWorker.ts`, `intentExpiryReaper.ts`, `operationSuspension.ts`, `wispCredit.ts` (factoring), `promotions.ts`; the delivery files; executor-bound release helpers |
| **B** (Opus) | `…/wave-13021-b` | 8, 9, 10 | grants and their routes; reports, posts, brief, fix-watch tick; trust and canary report, concerns, activity, the approvals views and labels, `routes/aiAgentWispTrust.ts` |
| **W** | `…/wave-13021-web` | 11 | web and locales |

| Group | Session | Tasks |
|---|---|---|
| A | A | 1 ∥ 2 ∥ 3, **push** |
| B | A | 4 |
| C | A | 5 |
| D | A | 6 |
| E | A | 7 |
| F | B | 8 ∥ 9 ∥ 10 |
| G | W | 11 (locales by Sonnet) |
| H | A | 12, then 13 |

Sessions B and W branch from A's push and copy `packages/shared` verbatim; they merge into A's branch at the end (merge, not rebase). **Sonnet with an Opus reviewer:** 1, 3's compose and validation parts, the locales, the mechanical half of 12.

---

### Task 1: Shared vocabulary

`wispAutonomy.ts`, `wispTrust.ts`, `wispTimeline.ts`, `aiAgents.ts`, validators: built levels; `WISP_UNATTENDED_REASONS`; withdrawal reasons; `WispNotRunReason` + `withdrawn`, `not_sent`; `ConcernProposal.attempt`; acknowledgement kind `unconfirmed`; `WISP_PROMOTION_REVOKE_VIAS` + `late_failure`; trust and canary types with nullable unavailable fields; post kind `action_report`; policy fields and the literal-name validator (D3a). Tests → FAIL → implement → PASS. **Mutation:** accept `*` in a literal name → red. Commit (group A, **push**).

### Task 2: Migrations and schema

D14's five files; Drizzle schema (`actionIntents.ts`, `wispThreadPosts.ts:85`, `wispOperationPromotions.ts`); export registry.
- [ ] **Step 1: Verify first.** The newest definitions of both guard functions; a repository precedent for "add `NOT VALID` only when absent".
- [ ] **Step 2: Failing tests:** each column's write rule; the acknowledgement on a policy `indeterminate` row accepted and on a person-approved one refused; `late_failure` only in system scope; replay leaves constraints validated.
- [ ] **Step 3–4:** with the export suites, `migrationRlsScope`, `autoMigrate`, `db:check-drift`. **Mutation:** a plain drop-and-add on replay (convalidated red). Commit (group A).

### Task 3: Settings, policy fields, resolver

`config/env.ts`, `validate.ts`, compose files, connections registry, the start-up log line; `effectivePolicy.ts`; `assessmentAutonomy.ts` (built-list clamp; availability as `rollout_flag`). Tests per B11, B13. Commit (group A, **push**).

### Task 4: Eligibility, observation, history

New `unattendedEligibility.ts`, `serviceObservation.ts`, `effectHistory.ts`; `wispCredit.ts` (factor the per-attempt judgment for one attempt).
- [ ] **Step 1: Verify first.** (a) `ai_kill_state` readable `FOR SHARE` by `breeze_app` in system scope; (b) the device online field; (c) `checkAgentGuardrails` under `shadow` returns `propose` for a restart; (d) the `judged` predicate can be applied to one attempt without changing `readWispLane`'s results (its suite unchanged). Fallback for (d): copy the judgment into `effectHistory.ts` with a test asserting equal results on the W03a credit fixtures.
- [ ] **Step 2:** B11–B18 tests. Commit (group B).

### Task 5: The decision

`intentService.ts` (built-list check), `closedProposal.ts`, `assessmentFinalizer.ts` (built list; candidate nudge wording), new `unattendedDecision.ts`, `intentReleaseWorker.ts` (`intent_created` branch).
- [ ] **Step 1: Verify first.** (a) and (b) of the Hard spots; (c) `buildAuditLogParams` inside a system transaction (precedent); (d) the lifecycle guard accepts `human_required → authorized` on a pending row.
- [ ] **Step 2:** B1–B4, B16 (decision half), B28 (event shapes). Commit (group C).

### Task 6: The claim, delivery, late results

New `unattendedDelivery.ts`; executor-bound variants in `agentReleaseAuthority.ts` and `revalidateRelease.ts`; `intentReleaseWorker.ts` (routing; the terminal tail extracted; `claimWispServiceRestart` takes the operation lock first); `commandQueue.ts`, `agentCommandRelay.ts`, `agentCommandRelayWorker.ts`, `routes/agentWs.ts`; `intentExpiryReaper.ts` (read the command first; the late-failure pass); `operationSuspension.ts` (blocking predicate, `unconfirmed`); `promotions.ts` (`late_failure` writer); `wispCredit.ts` (earning cutoff).
- [ ] **Step 1: Verify first.** (a) which release helpers accept an executor (fallback: single-statement reads in L); (b) the local connection token equals the lease token (fallback in Hard spots); (c) a stalled `relay-send-once` job's second processing (fallback in Hard spots); (d) every writer that locks the grant, kill or device row and an intent in one transaction, and its order (if one locks the intent first, move that lock in D5 after the intent and record it); (e) the accepted-result marker (fallback in Hard spots); (f) whether `aiInsertQueuedCommandInTransaction` reaches the cached remote-access decision (fallback: resolve with `bypassCache: true` in L before the insert and pass it in).
- [ ] **Step 2:** `commandDeliveryBaseline.test` written and green on `main` first; then B5–B10, B12 (payload), B16 (last-check half), B18–B24, B29.
- [ ] **Step 3–4:** with `wispRelease.integration`, `intentReleaseWorker*`, `commandQueue*`, `commandDispatch*`, `agentCommandRelay*`, the WebSocket send tests, `staleCommandReaper*`, `actionIntentStatusWriters.contract`, `wispPromotionWriters.contract`. Commit (group D).

### Task 7: Races on real Postgres

`wispUnattendedRaces.integration.test.ts`, barriers only: person vs policy (approve and decline); device move and reinstall vs the claim; kill and grant writers before and after the share locks; person-approved claim vs last check; delay past `release_by` before the binding statement; decisions racing for the last day and fleet slots with another lane. Commit (group E).

### Task 8: Raising and lowering

`grants.ts`, `grantAuthority.ts`, `routes/wisp.ts`, `routes/wispThreads.ts`. B27, B9 (re-raise), B11 (serialisers). Step 1 verify: the step-up digest covers the ceiling hash. Commit (group F).

### Task 9: Reports, audit, surfaces

New `actionReports.ts`; `threadPosts.ts`, `notifyUser.ts`, `brief.ts`, `fixWatchWorker.ts`; `concerns.ts`, `activity.ts`; `routes/approvals.ts` (the in-progress entry); `intentReleaseWorker.ts`'s outcome copy is session A's (Task 6) and follows D11. Step 1 verify: the assessment's thread; `recordThreadPost` in a caller's transaction; whether the reconciler scans (index file only if so). B22 (view), B25, B26. Commit (group F).

### Task 10: Trust and canary report

`trustReport.ts`, `routes/aiAgentWispTrust.ts` (acknowledgement kind `unconfirmed`; `grantId`; `GET /canary`). Step 1 verify: Hard spots, cohort. B30. Commit (group F).

### Task 11: Web

Grant level control; policy fields; concern card and history entries per D11; approvals Pending/Recent; acknowledgement of an unconfirmed attempt; trust section and canary view (unavailable shown as such); timeline `action_report`; locales. **Mutation:** the unconfirmed card with the `done` sentence → red. Commits W-A, W-B.

### Task 12: Registries, then the whole API unit suite

On the combined tree, each by running its test: `mcp-coverage` (the canary route classified like its siblings); audit resource type labels in 8 locales if a new `resourceType:` appears; `aiToolsActorParity`; `aiModelRegistry`; `parkedFanout` and `unassignedPoolVisibility`; `wispPromotionReaders` and `wispPromotionWriters`; `actionIntentStatusWriters` (each new writer exercised in `closedProposalInert.integration`); `threadPostKinds`; `envComposeParity`, `envReadComposeCoverage`; `unit-always-tests.txt` (the static contracts and the baseline test if it reads files); `integration-suites.txt`; `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`. Then **the whole API unit suite after the last commit**, counts in the PR.

### Task 13: Combine, verify, browser pass

Merge B and W; newest-migration check; typechecks; integration on a fresh stack (every new suite and every `wisp*`, `policyDecide*`, `intentRelease*`, `commandQueue*`, `commandDispatch*`, `agentCommandRelay*`, `staleCommandReaper*`, `actionIntent*`, `closedProposalInert`, `decideApprovalRequest*`, `orgMerge*`, `tenantCascade*`, export suites, strict `rls-coverage`, `db:check-drift`); `pnpm test-stack down`. Browser pass of D11's rows and the canary report. Tear down and say what is left running. Open the PR.

---

## What the canary measures

**Cohort:** `GET /ai/agents/wisp-trust/canary?orgId&opKey&grantId&from&to` (at most 90 days; `ai_agents:read`; withheld from a site-restricted reader). It starts from **every** Wisp proposal of that org and operation whose run belongs to that grant and was created in `[from, to)`, and left-joins the decision, the sample, the person's decision, the command, the delivery outcome, the verdict, the proof and the expected audit ids. Each number gives its count, its denominator and how many cohort rows lacked the data. `asOf` is the read time. Numbers whose population or clock differs are labelled.

| # | Number | Source | Label / what would mislead | Proposed default (owner sets) |
|---|---|---|---|---|
| 1 | Proven holds against the bar | W03a promotion block | **different population and window** (promotion evidence) | the configured bar, 336 h |
| 2 | Authorised → command claimed → device result → proven hold, over all candidates | the cohort | a claim is not a write; only a proven hold is success | ≥ 5 proven holds; zero `did_not_hold`; zero failed results |
| 3 | Socket accepted | **unavailable** (not persisted) | — | — |
| 4 | Not sent / could not confirm, over all claims | delivery outcomes | both shown with the denominator | informational |
| 5 | Withdrawn, by reason | terminal codes | — | each explained |
| 6 | Device-reported timeouts | **unavailable** (stored as `failed`) | would need typed timeout provenance at ingestion | — |
| 7 | Ask sample joined to the person's decision (approved, declined, expired, pending, no approver, not sampled) | samples and approvals | "individually eligible when sampled"; several can pass against one slot | ≥ 20 person decisions; ≤ 1 in 20 declined |
| 8 | Handed to a person, by first failing reason, over all candidates | `person:*` | first gate only | coverage shown |
| 9 | Suspensions: each blocking attempt, time to acknowledgement, every breach, those open before `from` | adverse and ack times | a median hides a breach | every one acknowledged within 24 h |
| 10 | Late-failure revocations | promotions | — | zero |
| 11 | "Proposed anyway" | the `outcome-eval` workflow artifact for the deployed identity | **external**, read by a CI operator | zero; scored > 0; unscored 0 |
| 12 | Exposure used | the exposure-budget route | **point in time**, all lanes, reservations not restarts | informational |
| 13 | Audit completeness | expected deterministic ids vs `audit_logs` | — | every cohort row complete |

## Acceptance (wave map W03b) → the test that proves it

| Item | Proved by |
|---|---|
| A promoted, allowed, opted-in restart on a raised grant is decided by policy, claimed, sent at most once, verified and reported | `wispUnattendedDelivery.integration` › "eligible restart end to end"; B20; B26 |
| A kill or a grant pause, revoke or lowering that commits before the claim commits stops it; other authorities stop it if they commit before they are read; nothing is sent after a refusal; after the windows nothing can act | B3, B5, B6, B8, B19, B29 |
| The audit and report never show a policy decision as a person's and carry §4.7 | B26 |
| Canary 14 days, one org, one operation, before W04 | rollout 6–8; "What the canary measures" |

## Merge Danger and rollout order

**Door:** one-way for the schema; two-way for the code. With availability off, nothing is decided or sent without a person.

| File | Locks |
|---|---|
| `150000` | short ACCESS EXCLUSIVE on `action_intents`, `lock_timeout 5s` |
| `150100` | one validation scan, SHARE UPDATE EXCLUSIVE |
| `150200` | short ACCESS EXCLUSIVE on `wisp_thread_posts`, no scan |
| `150300` | validation scan of `wisp_thread_posts` |
| `150400` | short lock on the small `wisp_operation_promotions`, `lock_timeout 5s` |

**Rollout:**
1. **Deploy** with acting off to every API, worker and web instance (including the person-approved claim's new lock order). *Mixed fleet:* old consumers ignore everything new; an older relay worker refuses `relay-send-once` without sending; no new post kind exists yet.
2. **Verify each process:** every API and worker logs its four inputs at start; versions equal.
3. **Policy fields** on the canary org only (an older instance saving a policy would drop them; step 1 is complete).
4. **Global policy-decide flag as its own step,** if not already on: inventory agents in mode `act`, supervised keys, act-mode sweeps, act-mode runs per day; the owner rules; enable; observe a day.
5. **Name the canary org** in `BREEZE_WISP_ACT_ORG_IDS`, set the acting flag, roll, repeat step 2. Grants still at Ask.
6. **Ask sample period.**
7. **Raise the canary grant.**
8. **Canary, 14 days.**

**Switch-off:** lower the canary grant to Ask or engage the kill switch; wait 120 s (decision window) + 120 s (claim window) + 15 s (delivery deadline) + 30 s (result wait); then change the environment and roll. Nothing needs draining by hand: no event can authorise after its window, and no authorisation can claim after its lease. Unconfirmed attempts stay visible until acknowledged. A command claimed before the switch-off can still arrive and is reported truthfully.

**Self-hosted:** nothing (`config/env.ts:391-397`).

## Known limits

- Authorities other than the kill switch and the grant are honoured only if they commit before they are read; the gap to the claim's commit has no guaranteed bound (D5).
- A device dropping its connection during delivery pauses unattended restarts until someone acknowledges (D6).
- A setting lowered and raised within two minutes without a new revision is honoured; refresh compares current values, so an intervening edit that restores all four is not detected (D10).
- An approver can be notified and then find the card handled by Wisp (D2).
- A written or relayed frame cannot be recalled (D6).
- Socket acceptance and device-reported timeouts are not measurable today (canary 3, 6).
- A completed run cannot be stopped through the stop route; the brakes for a waiting attempt are the kill switch and the grant (B18).
- Old-binary behaviour is tested through the paths in this tree that W03a's code shares, and the new relay job name against the existing worker's refusal (B28).

**Left to W04:** the public promise. **Left to W05:** Full auto (reuses `evaluateWispUnattended` with term 9 replaced by "qualified at the consented version").

## Where the documents disagree

- **Spec §4.4** "re-probed": read as re-reading the newest stored reading (D6).
- **Spec §4.6** "Max devices per run": the per-run limit here is one unattended attempt per run (D9); the setting stays unenforced for other work.
- **Spec §4.2** "lowering any live term invalidates waiting decisions": honoured by fresh reads within 120 s; a lowering reversed inside that window without a new revision is not detected.

## Document edits in this branch

- **This plan** (third version).
- **Wave map:** product defaults; C2 caller rows; C3; C7 (late-failure revocation in the promotion predicate); C8; C10; C11 (rewritten); C12 (`late_failure`); C13 (re-derived); W03b section.
- **Spec and the W03a plan:** the outline's path only (first version).
