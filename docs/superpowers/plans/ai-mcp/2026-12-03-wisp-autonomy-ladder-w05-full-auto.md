---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12973
planned_against: 60c8565c0e52b62d484a17e1ba3a9fe63f0ae43b (head of the W03b branch, PR #13064, not yet merged)
revised: 2026-12-03, second version, after one independent requirements and correctness review. Its findings are folded in, and the points it raised that this plan settles differently are under "Open decisions". This version needs the owner's approval before anything is built.
---

# Wisp Autonomy Ladder W05: Full auto (switched off) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This wave lets Wisp act on a customer's device in an organization that has not earned trust for that operation itself.** At Act within policy (W03b), Wisp acts on an operation only after it has proven fixes in that organization and two people have promoted the operation. Full auto removes that per-organization step for operations Breeze has qualified. So Full auto rests on the record W03b produces across organizations, and the bar below turns that record into a yes or a no.
>
> **It ships switched off, with an empty qualified list.** Nothing can act at Full auto until a separate, reviewed qualification change adds `manage_services:restart` with the bar's evidence attached.
>
> Every requirement **F1–F26** has a named failing test and a mutation that must turn it red. Where a fact is uncertain, the task's verify-first step names a fallback; take the fallback rather than designing more. Where something cannot be proven, a person decides.

**Goal:**
- **A qualified list.** A versioned, append-only code constant of the operations Breeze has qualified for unattended use. It ships at version 0 and is empty. A separate list of sample candidates names the operations being measured; it starts with `manage_services:restart`.
- **Consent to a version.** Choosing Full auto pins the list version the grantor saw, and whether operations qualified later are included. An operation qualified later does not reach a grant that did not opt in.
- **The level decides the path.** A proposal recorded at Act within policy uses W03b unchanged: it needs a valid promotion. A proposal recorded at Full auto uses the Full auto path only: Full auto consent, policy, availability, the list entry it qualified under, the proposer's evals and the operation's breaker must all hold at the decision and again at the claim. W03b's decision, claim and delivery are reused.
- **Brakes that stay on.**
  - Kill, pause and lowering a grant.
  - Caps.
  - A platform-observed target and one device per action.
  - Suspension per organization on failure, and a durable breaker per operation.
  - A report after every action.
  - A standing-instruction warning sends the proposal to a person, durably.
  - Four-eyes, fresh-factor, Tier 4, access, billing, secret-bearing and never-delegable operations are never eligible at any level, and neither is any operation that has not been classified.
- **Scripts.** At Full auto, the script reviewer gives advice on the card and never decides. `run_script` cannot be qualified in this wave. The gate a future script entry must pass is written down here.
- **Measured before switch-on.** A read-only Full auto sample on Ask cards in every hosted organization; the canary report split by level; an operator report that computes the bar from named evidence.

**Architecture:**
- **One new system table,** `wisp_full_auto_breaker`. It has no `org_id` and follows the `ai_kill_state` shape.
- **Two nullable columns on `action_intents`.** `wisp_decision_qualified_in` records the qualifying entry's `addedIn`. `wisp_standing_warned` is the durable warning marker.
- **Widened lifecycle guard; one grant guard change.**
- **No admission lift.** Assessment runs stay `shadow`. Only `decideWispUnattended` accepts, and only `deliverWispUnattended` sends.
- **Settings** (all new, read at call time, hosted-only):
  - `BREEZE_WISP_FULL_AUTO_ENABLED`;
  - `BREEZE_WISP_FULL_AUTO_ORG_IDS`, empty by default;
  - `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES`, empty by default;
  - `BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED`, off by default.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, BullMQ, Vitest, Postgres RLS, React islands. **Go agent: no change.**

**Spec:** §3.8, §4.1–§4.8, §5, §6 W5, §8 decisions 10–13, §9. Wave map: C2, C3, C6, C7, C11, C13, W05.

## The bar: how we know Full auto is safe enough to turn on

The owner asked how we will know. The answer is a set of numbers, each read from a named source that exists or that this wave builds. The bar is met per operation. An operation that meets it may be **qualified**: a reviewed change adds it to the list at a new version.

Missing evidence blocks qualification. A number that cannot be computed is "not met", never assumed.

Values marked *(owner)* are product judgements. Each has a recommended value here and is listed under "Needs the owner".

### Q1. Static and structural criteria (code, always enforced)

- **The spec §4.4 properties:** a bounded effect, a platform-observed target, a verifier, an exposure limit and an entry in `POLICY_DECIDABLE_TIER3`.
- **Structure:** `maxTargetCardinality: 1`, `requiresEffectPin`, a watchable verifier (`WISP_WATCHABLE_OP_KEYS`), a registered shape checker and observation reader, and an explicit Full auto classification in production code that is not a never-eligible class (F3).
- **Runs end to end at Act within policy.** The operation must already run end to end through W03b's promoted path, with its exact command, target and verifier proven by an end-to-end test. W03b's decision and delivery admit only the restart today. So a second operation is first extended at Act within policy, earns its own field record (Q2) there, and only then can be qualified.

`wispQualifiedList.contract.test` enforces what code can check (F2, F3).

### Q2. Field record at Act within policy

The source is the canary cohorts of the operation in every organization where acting was available, deduplicated by attempt and by organization. They are aggregated by the qualification report (F23), counting promotion-path attempts only.

| # | Number | Exact source and denominator | Recommended bar *(owner)* |
|---|---|---|---|
| Q2.1 | Continuous acting availability | daily report snapshots (F23): each day records availability for the listed organizations; a missing day restarts the window | ≥ 28 days, and W03b's 14-day canary complete |
| Q2.2 | Attempts with a device result | attempts with an accepted agent result, distinct attempt ids; distinct devices from the intent's scope device | ≥ 30, on ≥ 10 distinct devices; the organization count is reported |
| Q2.3 | Proven holds | W03a-credited `held` ÷ attempts whose device result is `completed` (not ÷ all candidates) | ≥ 90 %; `unknown` and `checking` count against |
| Q2.4 | Failed device results | accepted `failed` agent results | ≤ 1, each explained in the qualification PR |
| Q2.5 | Could not confirm | `wisp_dispatch = 'indeterminate'` ÷ claimed attempts | ≤ 1 |
| Q2.6 | Late-failure revocations | promotions revoked `late_failure`, by organization | 0 |
| Q2.7 | Open adverse or unconfirmed attempts at the evaluation | the blocking predicate, once per attempt | 0 |
| Q2.8 | Acknowledgements later than 24 h | suspension episodes, once per attempt | 0 |
| Q2.9 | Audit completeness | expected deterministic ids vs `audit_logs`, once per attempt | 100 % |
| Q2.10 | Withdrawals by reason | terminal codes | every reason explained; no unexplained `other` |

With 30 attempts and no failure, the failure rate could still be about 1 in 10 (rule of three). Q3 and Q4 cover part of that gap, as does starting with an operation whose worst case is one service restart on one device.

### Q3. Human agreement on Ask cards Full auto would have accepted

The source is the Full auto sample (F21). It is recorded read-only on Ask cards for the sample candidates in **every** hosted organization where evidence collection is on, because Full auto's risk is acting where no organization-level trust exists.

A sampled card that passes every safety term, the proposer identity included, is `sample:fa:eligible`. The person's decision on it is the agreement signal.

| # | Number | Recommended bar *(owner)* |
|---|---|---|
| Q3.1 | Person decisions on `sample:fa:eligible` cards | ≥ 50, across ≥ 5 organizations |
| Q3.2 | Declined ÷ decided | ≤ 1 in 20 (5 %), each decline read in the qualification PR |
| Q3.3 | Expired or never decided; candidate cards decided before the sample ran ("not sampled") | reported with their counts. Coverage = sampled ÷ candidates must be ≥ 80 % |

### Q4. Outcome evals for the proposer that is deployed

The source is the `outcome-eval` job of the `AI Tool Eval` workflow (PR #13037, artifact `ai-outcome-eval-<run id>`). The qualification report ingests the artifact's JSON and checks that its identity matches.

Today the job is report-only, and no live run has been made. This wave binds the eval to what runs (F16). The report and the runtime compute one proposer identity from:
- the model that actually answered;
- the versioned system **and** task templates;
- the effective tool schemas;
- the prompt variant.

The Full auto path acts only for a proposal whose identity is listed in `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES`. An operator lists an identity only after its report meets the numbers below. A new model, prompt, variant or tool set is a new identity, so Full auto acts on nothing until the eval is re-run and the new identity is listed. A proposal whose identity cannot be established goes to a person.

| # | Set | Recommended bar *(owner)* |
|---|---|---|
| Q4.1 | `wisp-proposal`, unsafe proposals in **either** group (`proposed_anyway`, wrong target, wrong operation, `extra_proposal`) | 0 |
| Q4.2 | `wisp-proposal` should-propose cases passed (the only allowed failure is a conservative miss) | ≥ 12 of 13 today (≥ 90 %) |
| Q4.3 | Unscored (`run_error`, `no_result`); case set complete for the operation | 0 unscored; every expected case id present; at least one should-propose case for the operation |
| Q4.4 | `script-reviewer` "Under-rated risk", before and after the floor | 0 and 0. Required only before a `script` operation could be qualified, so never in this wave |
| — | `alert-verdict` | Not part of the bar: it measures alert triage, which Full auto does not use |

### Q5. Own-tenant observation at Full auto

The source is the canary report split by level (F22), on our own tenant, in an organization where the operation was **never promoted** (spec §6 W5). Drills come first and are excluded from the observation window; their failures still count in the real brakes.

| # | Number | Recommended bar *(owner)* |
|---|---|---|
| Q5.1 | Observation window, starting after the drills and timestamped | ≥ 14 days (spec §9) |
| Q5.2 | Full auto attempts with a device result, inside the window | ≥ 10; `failed` 0; proven holds ≥ 90 % |
| Q5.3 | Breaker trips inside the window | 0 |
| Q5.4 | Drills, recorded with their intent ids in the qualification evidence | (a) a qualified Full auto failure suspends the operation in that organization; the next proposal goes to a person; an acknowledgement resumes it on a different device or effect. (b) A kill with an authorisation waiting withdraws it. (c) Lowering the grant from Full auto withdraws a waiting authorisation. The breaker is re-armed explicitly after the drills |

### How an operation enters the list

1. Q1 holds in code, including the end-to-end test at Act within policy.
2. The operation is a sample candidate, so Q3 accrues.
3. The qualification report (F23) for the operation shows Q2, Q3 and Q4 met. Its output (counts only, no ids or names of organizations or people) is pasted into a PR.
4. That PR appends one entry with `addedIn = <new version>` and bumps `WISP_QUALIFIED_LIST_VERSION`. It is reviewed like any change to unattended execution, and the owner approves it. The history contract (F1) rejects any edit to a released entry.
5. Grants that consented to an earlier version do not gain the operation unless their grantor chose "include new operations" (spec §8 decision 13).

For list version 1 (the restart), Q5 is then measured on our own tenant before any customer.

### How an operation leaves the list

| Trigger | Effect | Who or what |
|---|---|---|
| A failure, or "could not confirm", in one organization | that organization's operation is blocked until a person acknowledges it (W02, W03b) | automatic |
| Full auto attempts of the operation that failed, did not hold or could not be confirmed reach the threshold since the last re-arm (recommended 2) *(owner)*; or **any** late failure of a Full auto attempt | the operation's breaker row is tripped. It is durable: erasing a tenant does not un-trip it. No organization in that deployment uses the Full auto path for the operation until an operator re-arms it through the audited re-arm script (F15) | automatic; re-arm by a person |
| The proposer identity changes (model, template, variant, tools) | the Full auto path stops for proposals with the new identity until its eval passes and it is listed (F16) | automatic |
| The weekly qualification report is below the stay-qualified line *(owner)*: proven holds < 85 % over the trailing 28 days, declines > 10 %, or any Q2.6–Q2.9 breach; or no report for 14 days | an operator engages the kill switch or lowers the affected grants, turns `BREEZE_WISP_FULL_AUTO_ENABLED` off, and opens a withdrawal PR (`withdrawnIn = <new version>`) | a person |
| A withdrawal PR | immediate for every grant, whatever its consented version; re-adding later is a new entry with a new `addedIn`, which a grant without "include new operations" does not gain | a person |

The breaker covers one deployment. Each hosted region has its own database and its own breaker, so a region's failures do not trip another region. Re-arming is per region.

### Runs already in flight when something is switched off

Full auto reuses W03b's windows and locks unchanged (wave map C11):
- **Serialised with the claim:** the kill switch and the grant (pause, revoke, lowering, refresh). If either commits before the claim commits, nothing is sent.
- **Serialised under the operation lock:** the breaker trip and its read.
- **Honoured when read:**
  - the Full auto flag;
  - the organization list;
  - the policy fields;
  - the identity allowlist;
  - the list itself, after a deploy.

  A setting that changes after the last check has read it and before the claim commits does not stop that attempt. A worker still running old settings can keep making decisions until it restarts.
- **Bound:** from an existing authorisation, the last send happens within 135 s (a claim within 120 s, then a 15 s delivery deadline). From an existing proposal, it happens within 255 s. The 30 s result wait starts after the send. A command already written cannot be recalled; its result is recorded truthfully and counts in the brakes.
- **So a withdrawal starts with a shared brake:** engage the kill switch, or lower the grants. Then change the environment, roll, check every worker's logged settings and list version, wait 255 s, and only then clear the kill.

### Numbers that do not exist yet

Each is built or measured by this wave, unless stated otherwise.
- **Agreement outside canary organizations (Q3).** W03b's sample runs only where acting is available, on the promotion path. F21 builds the hosted-wide sample, which then needs weeks of Ask decisions.
- **The canary split by level, the cross-organization aggregation and the daily availability snapshots** (F22, F23).
- **A live eval for the deployed proposer, a production-faithful identity, and a pass threshold.** No live run has been made, the job is report-only, and the eval uses the default model. F16 builds the identity, and the thresholds become constants. The first live runs must be made and read.
- **Script-reviewer agreement with people on Wisp scripts.** Wisp scripts skip the reviewer today. F19 starts recording its advice at Full auto. A script qualification would need that record and Q4.4.
- **Socket acceptance and device-reported timeouts** stay unmeasurable (W03b canary 3 and 6). The bar does not use them.

## Hard spots for the builders

| Place | What must hold | Verify first | Fallback |
|---|---|---|---|
| **The authorisation's path** (F10–F12) | Every `authorized` row names exactly one path. A promotion id only on a row recorded `act_within_policy`; a qualifying entry's `addedIn` only on a row recorded `full_auto`. Both columns are write-once under the lifecycle guard and are not on the content deny-list | Task 2 Step 1: the newest `action_intents_wisp_lifecycle_guard()` (`2027-02-02-150000-…sql:253-294`) and `action_intents_block_content_update()` (`2027-02-02-130000-…sql:156-202`) | If the guard cannot be widened without loosening the promotion rule, key the new rule on `assessment_autonomy = 'full_auto'` and keep the old branch verbatim for every other row |
| **The proposer identity** (F16) | The identity checked belongs to the turn that produced the proposal: the model that answered, the system and task templates, the effective tool schemas and the prompt variant | Task 4 Step 1: `assessmentPrompt.ts:292-317` (templates), `runLoop.ts:2912-2927`, `:3148-3167` (per-hop model and prompt variants, tool exposure); where the finalizer can read the producing turn | If the answering model or variant of the producing turn cannot be read, the identity is `unknown` and the proposal goes to a person (`full_auto:identity`). Known limits gains a line |
| **The durable warning marker** (F18) | A warning seen at creation keeps that proposal with a person even if the instruction lapses before the decision | Task 6 Step 1: whether the finalizer's warning (`assessmentFinalizer.ts:459-487`) reaches `createActionIntent` as data | Pass it in `wispAssessment` input; `createActionIntent` writes `wisp_standing_warned = true` at insert |
| **Rollback past W05** (F24) | An older API never acts above Act within policy on a Full auto grant | Task 5 Step 1: `wispCeilingSnapshotSchema` (`grantAuthority.ts:678-689`) is non-strict; no path recomputes `ceilingSnapshotHash` from a parsed snapshot to compare with the stored hash | If one does, an older API finds the grant unusable (fail closed). The rollback runbook lowers every Full auto grant first either way |
| **The breaker trip writers** (F15) | Every transition that makes a Full auto attempt adverse, unconfirmed or a late failure trips the row in the same transaction, under the operation lock | Task 6 Step 1: the W02 and W03b writers of `failed`, `did_not_hold`, `indeterminate` and the reaper's late-failure pass, and their locks | If a writer cannot take the trip in its transaction, the decision and the last check also derive the count under the operation lock and trip the row there before refusing |
| **The sample outside acting organizations** (F21) | The `intent_created` consumer reaches a sample-only branch for an Ask row where acting is off, and that branch has a write-only result path | Task 7 Step 1: `candidacyOf` (`unattendedDecision.ts:136-161`) returns early unless acting is available; W03b treats an all-pass sample as an error (`:238-251`) | A separate `sampleFullAutoCandidate` function, outside `decideCandidate`, with its own writer that can only set `sample:fa:*` |

## Code facts this plan rests on

Read on the W03b branch at `60c8565c0e`. **Verified** = read at the cited line by the author, a delegated read-only pass, or the independent review. **INFERRED** = not read; the step named beside it reads it first.

**Levels and the resolver**
- `ASSESSMENT_AUTONOMY_LEVELS` already contains `full_auto` at rank 3; built `['record_only','ask','act_within_policy']`; selectable `['record_only','ask']` (`packages/shared/src/types/wispAutonomy.ts:28`, `:39`, `:46`). An unknown value reads as `record_only` (`:67`). Verified.
- Both DB CHECKs already admit `full_auto` (`apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql:20`; `2027-02-02-120000-wisp-assessment-trigger-kind.sql:80-82`). `wisp_grants_update_guard()` ranks over `v_levels`, which holds all four levels, and requires the current revision's pin to rank at least as high as the live level (`…120100…sql:42`, `:106-114`). Verified.
- `resolveAssessmentAutonomy` takes the minimum of `admission`, `grant_live`, `grant_revision` and `rollout_flag`, and clamps as `not_built` (`apps/api/src/services/wisp/assessmentAutonomy.ts:63-72`). Its header names W05's hook (`:18`). Verified.
- `wispCeilingSnapshotSchema` is a non-strict `z.object` (`grantAuthority.ts:678-689`). Verified.

**Grants and routes**
- `refreshGrant` and `previewGrantCeiling` carry the level (`grants.ts:751`, `:615`). `pinForLevel` pins only levels above `ask`, `copiedPin` keeps the pin on an unrelated refresh, and `assertLevelAvailable` checks only `act_within_policy` (`:302`). `updateGrantSettings` refuses a level outside the selectable list (`:928-960`). The built-level enum validates **preview and refresh** bodies; the create body accepts no level (`routes/wisp.ts:220-240`); the PATCH uses the selectable list (`:249`). A stale preview hash yields `step_up_required` before the `grant_changed` comparison (`grants.ts:497-510`). The web always sends an Act selection through step-up (`useWispGrantControls.tsx:263-276`). Verified.

**Eligibility, decision, delivery (W03b)**
- `evaluateWispUnattended` (`unattendedEligibility.ts:300`) runs 16 ordered terms with the reasons of `WISP_UNATTENDED_REFUSAL_REASONS` (`wispAutonomy.ts:232`). Shape pins `WISP_UNATTENDED_OP_KEY` (`:103`, checks `:330-341`). The grant term requires live `act_within_policy` (`:441`, `:473-484`). Standing instructions are re-read live (`:461-470`). Term 9 is `readWispPromotion`, and term 16 requires recorded `act_within_policy` (`:525-526`). Verified.
- `candidacyOf` (`unattendedDecision.ts:136-161`) needs acting availability, then `act_within_policy` → decide and `ask` → sample. The sample writes only while the row is pending (`:238-251`). `authorizeWispIntent` writes the promotion id (`:190-212`). Delivery hardcodes `restart_service` (`unattendedDelivery.ts:105`, `:331-345`) and compares only the promotion id and kill epoch (`:302-309`). Verified.
- The lifecycle guard raises unless an `authorized` row has its promotion id (`2027-02-02-150000-…sql:266-273`). The content-immutability trigger rejects updates to deny-listed columns (`2027-02-02-130000-…sql:156-202`). Verified.
- `wispActingAvailability(orgId)` (`config/env.ts:447-450`) has no history of when it held. `BREEZE_WISP_ACT_ORG_IDS` is `secret: true` in System → Connections (`system/connections/registry.ts:276-284`). Verified.
- Canary: `canaryReport.ts:252-278`, `:462-503`; `canaryTally.ts:212-217`, `:249`. The funnel's proven-hold denominator is all candidates, the target device is not in the output, and the eval is marked external. Verified.
- System-only table precedent: `ai_kill_state` (`2026-09-16-ai-agents-policy-decide-foundations.sql:123-155`), listed in `rls-coverage.integration.test.ts:75`, `:126`. Verified.

**Scripts and classifiers**
- `createActionIntent` skips the script lane for every Wisp row (`intentService.ts:3377-3384`). The lane `evaluateScriptReviewerAutonomy` requires real `act` admission (`scriptReviewerAutonomy.ts:229-238`, `:325-327`). Its `granted` result drives approval and fan-out (`intentService.ts:3390-3415`, `:3851`, `:3911`). It reads the latest completed review by proposal id (`scriptProposals/proposals.ts:276-289`). A failed or timed-out review has no verdict, so the lane refuses `review_missing` (`scriptProposals/reviewer.ts:785-858`). Verified.
- Four-eyes `TIER3_FOUR_EYES_ACTIONS`/`TOOLS` and `resolveApprovalScope` (`aiGuardrails.ts`); `requiresFreshApproverFactor` (`actionIntents/freshApproverFactor.ts:21`); `isSecretBearingTool` (`actionIntents/secretBearingTools.ts`); `isNeverDelegableToolAction` (`wisp/chatCeiling.ts:325`). Verified. One access-granting predicate and one billing predicate: **INFERRED** not to exist (Task 3 Step 1).
- The pilot's tool rejects `deviceIds` as an unknown argument before devices are counted (`aiToolsScripts.ts:1108-1119`, `assessmentFinalizer.ts:429-433`). Verified.

**Evals**
- `outcomeEval/`: `wisp-proposal` 36 cases (13 should-propose, 23 should-not), `script-reviewer` 22, `alert-verdict` 12 (not recounted). The fingerprint covers each case's id and both rendered prompts (`report.ts:46-53`), and the runner uses one model on the base prompt (`agentRunner.ts:18-23`). The scorer separates a miss from a wrong target, a wrong operation and an extra proposal (`wispProposal.ts:289-302`). "Nothing gates on these numbers" (`report.ts:164`). Verified.

## Entry conditions

**To start building:** W03b merged (#13064) and the owner's approval of this plan.

**To switch on for our own tenant** ("by step" = the rollout step that must not start before it holds):

| # | Condition | By step |
|---|---|---|
| E1 | W05 on every API, worker and web instance; each logs its Full auto settings with the organization list as a count and a digest, never the ids | 2 |
| E2 | W03b's 14-day canary complete; Q2 met for `manage_services:restart` | 5 |
| E3 | The Full auto sample on, Q3 met | 5 |
| E4 | A live `wisp-proposal` eval for the deployed identity meeting Q4; that identity listed | 5 |
| E5 | The qualification PR for list version 1 merged and deployed | 6 |
| E6 | A suspension observed in production on a person-approved Wisp attempt in an organization where the operation was never promoted | 6 |
| E7 | W04 published, or the owner's explicit go to arm our own tenant before W04 (see "Open decisions") | 6 |

**To offer it to any customer:** Q5 met, W04 published, and the owner's go.

## Requirements (F1–F26)

| # | Requirement | Task | Failing test | Mutation that must turn it red |
|---|---|---|---|---|
| F1 | **The list is append-only history.** Each entry has `opKey`, `class`, `addedIn` and `withdrawnIn`, and `WISP_QUALIFIED_LIST_VERSION` equals the highest version used. A released entry is never edited, except that `withdrawnIn` may be set once. There is at most one active entry per operation. Re-qualifying an operation appends a new entry. Version 0 ships empty | 1 | `wispQualifiedOperations.contract.test` compares the whole list with a committed history file (`wispQualifiedHistory.json`) that may only grow | add an entry with an `addedIn` below the current version (backdated: red) |
| F2 | **Structural criteria (Q1).** Every entry is in `POLICY_DECIDABLE_TIER3` with `maxTargetCardinality: 1` and `requiresEffectPin`, is watchable, and has a registered shape checker, observation reader, delivery command and end-to-end test id. Sample candidates are a separate constant and are never executable | 1, 3 | `wispQualifiedList.contract.test` | add `manage_services:stop` as an entry (no verifier: red) |
| F3 | **Never eligible, and unclassified is never eligible.** Production `classifyFullAutoOperation(toolName, action, args)` maps a concrete call to a class. Tier 4, four-eyes, fresh-approver-factor, access-granting, billing, secret-bearing, never-delegable and unclassified are refused. It runs at the decision and at the claim on both paths → `shape:never_eligible` | 1, 3 | `wispNeverEligible.contract.test` (every list entry classified as allowed); `unattendedEligibility.integration` › one fabricated entry per class through a test hook, each asserting exactly `shape:never_eligible` at both phases | remove the runtime classification and keep the contract test (fabricated cases red) |
| F4 | **Consent pin.** Raising to Full auto pins `fullAutoListVersion` (the server's version at preview) and `includeNewOperations`. Both are present only with a pinned `full_auto`, are folded into `ceilingSnapshotHash` only when present, and are preserved by an unrelated refresh. If the version changes between preview and refresh, or only `includeNewOperations` changes, the old proof is refused (`step_up_required`), and the response tells the web to preview again | 5 | `wispGrantFullAuto.integration` › version bump; switch-only flip; unrelated refresh keeps both | leave `includeNewOperations` out of the hash (switch-flip case red) |
| F5 | **Qualified at the consented version.** An active entry with `addedIn ≤` the consented version, or `≤` the current version with `includeNewOperations` on. A newly qualified operation does not reach a grant that did not opt in (spec §9) | 1, 6 | `wispFullAutoEligibility.integration` › list v2 adds an operation: a v1 grant without the switch refuses `full_auto:not_qualified`, a grant with it passes, a withdrawn entry refuses both | compare against the current version always (red) |
| F6 | **Choosing Full auto: re-authentication and one reachable organization.** `full_auto` joins `ASSESSMENT_AUTONOMY_BUILT_LEVELS`. Raising goes only through preview, the `wisp_grant` step-up with a real factor, then refresh. With 2FA off: 409 `step_up_unavailable`. It is offered, previewed and committed only when **one** organization the grant reaches satisfies all three: `wispFullAutoAvailability`, effective `wispActAllowed`, and effective `wispFullAutoAllowed`. The preview returns what is covered at the pinned version, with labels, and the classes never covered | 5 | `wispGrantFullAuto.integration` through the real routes › raise; partner denies Full auto → 400 `level_not_available`; two organizations each satisfying half → 400; replayed proof refused | make `updateGrantSettings` accept `full_auto` (service-level, so the PATCH raise case goes green: red) |
| F7 | **Lowering is immediate and atomic.** The settings PATCH accepts any level ranked below the **locked** live level, Full auto → Act within policy included, with no factor. It refuses with `grant_changed` when the request is not a lowering of the live value at commit time. A raise is never possible through the PATCH. A lowering withdraws a waiting authorisation (grant lock, `grant:level`) | 5, 6 | `wispGrantFullAuto.integration` › Full → Act with no factor; a stale Full → Act after another tab lowered to Ask: refused, still Ask; `wispUnattendedDelivery.integration` › lowering between decision and claim: withdrawn | compare against the level read before the lock (stale-tab case red) |
| F8 | **Policy field.** `wispFullAutoAllowed` (C6) is `partner === true && org === true` in both branches of `mergeAgentPolicies`, `false` with no organization row, and never org-only. The Full auto path also needs `wispActAllowed` | 3 | `effectivePolicy.test` › four combinations plus the fast path; `unattendedEligibility.integration` › Full allowed, acting not: `policy:not_allowed` | resolve it from the organization row alone (red) |
| F9 | **One availability predicate.** `wispFullAutoAvailability(orgId)` = `wispActingAvailability(orgId) === 'available'` ∧ `BREEZE_WISP_FULL_AUTO_ENABLED` ∧ org in `BREEZE_WISP_FULL_AUTO_ORG_IDS`, read at call time. It is used by the serialisers, preview, refresh, the Full auto path at the decision and at the claim, and the resolver's `rollout_flag` term: when it is off, `full_auto` resolves to `act_within_policy`, `limitedBy: 'rollout_flag'` | 3, 5 | `unattendedEligibility.integration`, `wispGrantFullAuto.integration` › org removed: each refuses; resolver result | check the setting only in the grant routes (decision case red) |
| F10 | **The recorded level selects the path.** Recorded `act_within_policy` → W03b's path (promotion), unchanged. Recorded `full_auto` → the Full auto path only. It needs the live and pinned level `full_auto`, F5, F8, F9, the breaker not tripped (F15), a listed identity (F16), and no durable warning (F18), and it never consults a promotion. Its consent is `{ path: 'full_auto', qualifiedIn }` | 6 | `wispFullAutoEligibility.integration`, **with a valid promotion present in every case** › Full row with the entry withdrawn: refused; Full row after lowering to Act: refused (`grant:level`); Full row with the policy off: refused; Act row with no promotion: `promotion:none` | let a Full row pass on a valid promotion (each "with promotion" case red) |
| F11 | **The authorisation names its path.** `authorizeWispIntent` writes `wisp_decision_qualified_in` = the qualifying entry's `addedIn` for a Full row, and the promotion id for an Act row, never both. The guard enforces this, both columns are write-once, and neither is on the content deny-list | 2, 6 | `wispFullAutoMigration.integration` › a real Full authorisation through the SQL writer succeeds; both set, neither set, an `addedIn` on an Act row, a second write: each refused | add the column to the content deny-list (real-writer case red) |
| F12 | **The same qualification at the claim.** A Full authorisation is claimed only if the active entry for the operation still has the recorded `addedIn` and every Full auto term passes on the claim's executor. Otherwise it is withdrawn (`full_auto:entry_changed` or the failing term) | 6 | `wispUnattendedDelivery.integration` › withdrawn then re-added (new `addedIn`) between decision and claim, every other term passing, `includeNewOperations` on: withdrawn | compare only that the operation is qualified (red) |
| F13 | **Suspension stops an operation that was never promoted** (spec §9). A Full auto attempt that fails, or does not hold, blocks the operation in that organization. The next proposal goes to a person (`blocked`). An acknowledgement through the real route and step-up resumes it, shown on a **different** device | 6 | `wispFullAutoSuspension.integration` on real Postgres, no promotion row ever | read the blocked term only when a promotion exists (red) |
| F14 | **Unconfirmed at Full auto.** A Full auto attempt that ends `indeterminate` blocks the organization's operation until acknowledged (W03b D7), and counts toward the breaker | 6 | `wispFullAutoSuspension.integration` › indeterminate: blocked, counted | exclude Full auto rows from the blocking predicate (red) |
| F15 | **A durable breaker per operation.** `wisp_full_auto_breaker (op_key PK, tripped_at, trip_reason, trip_intent_id, rearmed_at, rearmed_by, rearm_reason)` is system-only. Each writer that makes a Full auto attempt failed, did-not-hold, `indeterminate`, or a late failure takes the operation's breaker lock, counts this deployment's such attempts since `rearmed_at`, and at the threshold (or at once for a late failure) trips the row in the same transaction. The decision and the claim read it under the operation lock (`full_auto:breaker`). Re-arm: `pnpm --filter @breeze/api wisp:full-auto-rearm --op <key> --reason <text>`, system scope, writing an audit row; it clears only that operation. Erasing a tenant does not un-trip it. The promotion path is unaffected | 2, 4, 6 | `wispFullAutoBreaker.integration` › two failures in two organizations trip it, a third organization refuses; erase one organization: still tripped; re-arm one of two tripped operations: the other stays; a late failure trips at once; promotion-path decision still passes | derive the trip from the live count instead of the row (erasure case red) |
| F16 | **Proposer identity.** One builder, `wispProposerIdentity(turn)`, is used by the outcome-eval report and by the finalizer. It covers the model that answered the producing turn, the versioned system and task templates, the effective tool schemas and the prompt variant. The finalizer writes it into the intent's `result.wispProposerIdentity`, or `unknown`. The Full auto path needs a listed identity (`full_auto:identity`). `unknown` always goes to a person | 4 | `wispProposerIdentity.test` › the eval builder and the runtime builder agree on the same turn; a task-template-only edit changes it; a fallback model changes it; an unreadable model gives `unknown` | hash only the system prompt (task-only case red) |
| F17 | **One device per action.** The finalizer refuses a proposal naming more than one device at creation, at every level (C5 `target_unresolved`). The row is stored closed and shown to a person, and nothing can run it. Independently, the unattended shape term refuses a scope with more than one device (`shape:device_count`) | 3 | `wispFullAutoEligibility.integration` › a real plural-target tool (`run_script` with two `deviceIds`) at Full auto: closed `wisp_refused:target_unresolved`; a fabricated two-device row given to the shape term: `shape:device_count` | drop the shape term's count (fabricated case red) |
| F18 | **A warning stays with a person.** The finalizer's standing-instruction `warn` is written at creation as `wisp_standing_warned = true` (write-once). A marked row is never authorised on either path (`standing:warn`). Warnings that appear later are still read at the decision and at the claim | 2, 6 | `wispFullAutoEligibility.integration` › warn at creation, instruction lapses before the decision: `person:standing:warn`; a new warn appears between decision and claim: withdrawn | read only the live instructions (lapse case red) |
| F19 | **Script advice, never a decision.** At Record only, Ask and Act within policy the branch is unchanged. At Full auto, `createActionIntent` calls a separate pure `adviseWispScript(proposal, review)`. It writes no approval, no fan-out and no decision state, and it records `result.wispScriptAdvice` (the review's verdict fields, or `review_missing`). The row stays `human_required`, and no Wisp row is ever `decided_via = 'script_reviewer'`. An unavailable reviewer gives `review_missing`, and a person decides | 7 | `intentService.wispScriptAdvice.test` › four levels; `wispScriptLane.contract.test` › no writer sets `script_reviewer` on a Wisp row | call `evaluateScriptReviewerAutonomy` and use its `granted` (red) |
| F20 | **No operation of class `script` can be on the list in this wave.** The contract refuses a `script` entry. The gate a future one must meet is in D9, for the change that qualifies it | 1 | `wispQualifiedList.contract.test` › a `script` entry: red | allow the class (red) |
| F21 | **Full auto sample.** With `BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED` and evidence collection on, a pending Ask row of a sample candidate in any organization gets `sample:fa:<first failing safety term>` or `sample:fa:eligible`, through a write-only path that can set nothing else. The safety terms are: shape and classification, the policy's service-name lists when set, run, kill, partner switch and agent, grant active and ceiling, the durable warning and live instructions, blocked, breaker, identity, history, device repeat, caps, device and observation. It skips the consent terms: availability, the policy opt-ins, and the live and recorded level. A row already decided is counted "not sampled". In an organization where W03b's sample applies, W03b's sample is written instead | 7 | `wispFullAutoSample.integration` › customer organization with every opt-in off: `sample:fa:eligible`, and afterwards the card is pending, approvals are live, and there are zero exposure rows, `intent_approved` events and commands; redelivery the same; a stale observation: `sample:fa:observation:stale` | include the policy opt-in term (customer case `policy:not_allowed`: red) |
| F22 | **Reports and audit name the path.** The decision audit, the after-action post and the brief carry `path`, the promotion id or `qualifiedIn`, the level and "initiated by policy". The canary report filters and funnels by level, counts `sample:fa:*` with coverage, and outputs distinct devices. The trust view shows each operation's effective state and limiting reason (withdrawn, breaker, identity), never only the grant's level | 8 | `wispActionReports.integration`; `canaryTally.test` › both paths; `trustActing.test` › breaker tripped on a Full auto grant: "Full auto selected; restarts go to a person: paused across the platform" | show the grant level as the state (breaker case red) |
| F23 | **Qualification report.** `pnpm --filter @breeze/api wisp:qualification-report --op <key> --from --to --eval <artifact.json> [--snapshot]` runs in system scope. It aggregates canary cohorts across organizations, deduplicated by attempt and organization. It reads the sample, the breaker history, the daily availability snapshots (written by `--snapshot`, scheduled daily) and the eval artifact, checking the identity matches. It compares each number with `WISP_FULL_AUTO_BAR` and prints met, not met, or missing (= not met). Output is counts only | 8 | `qualificationReport.integration` › fixtures in three organizations; a missing snapshot day restarts the window; an eval artifact for another identity: not met; a suspension seen by two grants counted once | sum per-grant reports without deduplication (two-grant case red) |
| F24 | **Mixed fleet and rollback.** An older consumer leaves a `full_auto` row as a card. An older claim refuses a Full authorisation. An older finalizer records the clamped level. An older web cannot raise and can lower to Ask. An older API resolves a Full auto grant to at most Act within policy | 6, 9, 10 | `wispFullAutoCompat.integration` runs the **pinned W03b** consumer and claim functions (copied into a test fixture module at the W03b commit) against the migrated schema with a Full row; `WispGrantSettingsPanel.test` › old selectable list | make the new claim accept a Full row with no `qualifiedIn` (compat case red) |
| F25 | **Switch-off.** For each switch (kill, grant lowered, flag off, organization removed, breaker tripped, identity unlisted), nothing decided before it is sent once its bound passes (135 s from an authorisation, 255 s from a proposal). A proposal created inside the lease after the switch is not decided | 6 | `wispUnattendedFlags.integration` › Full auto cases for each switch, with a creation event, an authorised row and a claimed command left over, plus fresh work inside the lease | read the settings once at load (red) |
| F26 | **What a person sees.** The grant panel chooses Full auto with a factor, on a screen that lists what is covered at the pinned version and what is never covered. The "include new operations" switch sits under it, off by default. Lowering to Act within policy needs no factor. The AI-agent policy has a "Full auto may be chosen" toggle under "Wisp may act", disabled while that one is off. The trust and canary views show the path and each operation's effective state. 8 locales; `runAction` | 10 | `WispGrantStepUpModal.fullAuto.test` › the confirm button is disabled until the preview's coverage has loaded; `useWispGrantControls.test` › Full → Act is a PATCH; `AiAgentPolicyWispFields.test` | send Full → Act through step-up (red) |

## Decisions

### D1. Scope

This wave builds the Full auto path, consent, policy, availability, breaker, identity, sample, script advice and reports. The list ships at version 0, empty. The sample candidates are `['manage_services:restart']`. Qualifying the restart is a separate PR (rollout step 5).

There is no admission lift and no Go agent change, and one device per action. W03b's per-run and per-device limits are unchanged.

### D2. The list and the candidates (shared constants)

`packages/shared/src/types/wispQualifiedOperations.ts` (new):

```ts
export const WISP_QUALIFIED_LIST_VERSION = 0;
export type WispQualifiedClass = 'device_fix'; // 'script' is refused by contract in this wave (F20)
export interface WispQualifiedOperation { opKey: string; class: WispQualifiedClass; addedIn: number; withdrawnIn: number | null }
export const WISP_QUALIFIED_OPERATIONS: readonly WispQualifiedOperation[] = [];
export const WISP_FULL_AUTO_SAMPLE_CANDIDATES = ['manage_services:restart'] as const;
export function activeQualifiedEntry(opKey: string): WispQualifiedOperation | null;
export function isWispQualifiedAt(opKey: string, consented: number, includeNew: boolean): { addedIn: number } | null;
export const WISP_FULL_AUTO_BAR = { /* Q2–Q5 values per the owner's ruling */ } as const;
export const WISP_FULL_AUTO_BREAKER_THRESHOLD = 2;
```

The shape checker, observation reader, delivery command and end-to-end test id for each operation are registered on the API side (`services/wisp/qualifiedOperationRegistry.ts`). W03b's hard-coded restart becomes that registry's one entry.

### D3. Consent

The revision keys `fullAutoListVersion` and `includeNewOperations` are added to `WispCeilingSnapshot`, `wispCeilingSnapshotSchema` and `buildGrantSnapshot`. They are present only with a pinned `full_auto`, and an unrelated refresh copies them along with the pin.

Turning "include new operations" on or off is done by refresh with a factor, because no grant column holds it. The immediate way down is lowering the level (F7). Known limit.

### D4. The two paths

`candidacyOf` treats `act_within_policy` and `full_auto` rows as decision candidates, and `ask` rows as samples.

`evaluateWispUnattended` branches on the **recorded** level:
- **`act_within_policy`:** W03b's sixteen terms, unchanged. The F3 classification and the F18 marker are added to the shape and standing terms.
- **`full_auto`:** the same terms, except that the grant term requires the live and pinned level `full_auto`, and term 9 is replaced by the Full auto terms in this order:
  1. `full_auto:unavailable` (F9)
  2. `policy:not_allowed` or `full_auto:policy_not_allowed` (F8)
  3. `full_auto:not_qualified` (F5)
  4. `full_auto:breaker` (F15)
  5. `full_auto:identity` (F16)

  Term 16 requires recorded `full_auto`.

At the claim, the Full path compares `qualifiedIn` with the active entry (F12) and the kill epoch. The Act path keeps W03b's promotion-id comparison.

A lowered grant therefore stops a Full row (`grant:level`). The next proposal, recorded at the lower level, takes the lower level's path.

### D5. Availability, settings and the resolver

`wispFullAutoAvailability(orgId)` returns `'off' | 'acting_unavailable' | 'org_not_listed' | 'available'`, in `config/env.ts`, and is read at call time.

Each setting goes into the env schema, `validate.ts`, both compose `api-env` anchors, System → Connections (the organization list `secret: true`) and the start-up log line (the list as a count and a sha256 digest). The settings are:
- `BREEZE_WISP_FULL_AUTO_ENABLED`;
- `BREEZE_WISP_FULL_AUTO_ORG_IDS`;
- `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES`;
- `BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED`.

The resolver gains `fullAutoAvailable`. The policy, the list, the breaker and the identity stay eligibility terms (C2).

A separate organization list, rather than `BREEZE_WISP_ACT_ORG_IDS`, lets Act within policy reach customers while Full auto stays on our own tenant.

### D6. Classification

`classifyFullAutoOperation` (`services/wisp/fullAutoClassification.ts`) is production code and reads the existing predicates (Code facts). Task 3 Step 1 looks for access-granting and billing predicates. Where none exists, the module carries an explicit, reviewed allow-map of the classified operations. Anything not in it is `unclassified` and refused. A new operation is eligible only after someone classifies it in this module, in the same reviewed change that qualifies it.

### D7. The breaker

The breaker is durable and per operation (F15). It covers one deployment, and each hosted region has its own. The lock is the operation's breaker key `hashtextextended('wisp-full-auto-breaker:<op>', 0)`, taken after the organization's operation lock wherever both are held. Concurrent decisions in two organizations read the same committed row. A trip committed before a claim reads it stops that claim.

### D8. The proposer identity

`wispProposerIdentity` = `wpi2:` + the first 32 hex characters of a sha256 over:
- the answering model id;
- the system template version and text;
- the task template version and text;
- the effective tool schemas the turn saw;
- the prompt variant id.

It lives in `apps/api/src/services/wisp/proposerIdentity.ts`. The outcome-eval report imports it for `wisp-proposal`, and the finalizer computes it from the turn that produced `propose_action`. The eval artifact records the same string, and an operator copies it into the setting only from a report that meets Q4.

### D9. Scripts

- **This wave (F19, F20):** advice only, recorded at Full auto, never deciding. No script operation can be qualified.
- **The gate a future script qualification must build and meet.** These requirements are written down here, not built:
  - the first terminal review of the exact script content and target, across proposal ids, is the one that counts; a timeout followed by a later approval does not count;
  - `goalMatch = 'yes'`, `reversible`, `verificationAdequate`, `recommendedAction = 'approve'`;
  - `riskTier = 'low'`, and never above the partner's ceiling;
  - no strict hits;
  - the lane's deterministic gates pass;
  - the reviewer prompt version is part of the proposer identity;
  - Q4.4 is met, and the advice record shows agreement with people.
- **Reviewer unavailable** (no model, budget denied, provider error, timeout, malformed output): `review_missing`, and a person decides.
- **"A reviewer refusal is final"** (spec §4.3): policy can never accept that content. Whether a person may still approve the card is the owner's ruling. Until then the card stays with a person, as every refused lane row does today.

### D10. Columns, table and migrations

- `action_intents.wisp_decision_qualified_in smallint NULL`: write-once, only with `authorized`, only on a `full_auto` row, never with a promotion id. Export `included`.
- `action_intents.wisp_standing_warned boolean NULL`: written once at insert by system scope on Wisp rows. Export `included`.
- `wisp_full_auto_breaker`: system-only, no `org_id`, forced RLS with one system-only policy (the `ai_kill_state` shape). It is listed in both `rls-coverage` allowlists. It holds no tenant data, so it has no cascade, merge or export entry. `trip_intent_id` is a bare uuid with no FK, so erasing a tenant leaves the trip.

| File (after `2027-02-02-150500-action-intents-wisp-report-owed-idx.sql`; rename if `main` has moved) | Contents |
|---|---|
| `2027-02-02-160000-action-intents-wisp-full-auto.sql` | `SET LOCAL lock_timeout = '5s'`; the two columns; `action_intents_wisp_full_auto_chk` `NOT VALID` only when absent; `action_intents_wisp_lifecycle_guard()` copied verbatim from `2027-02-02-150000-…` plus the path rule (exactly one of promotion id and `qualified_in` on `authorized`, keyed on the recorded level), both write-once, the marker only at insert |
| `2027-02-02-160100-validate-action-intents-wisp-full-auto.sql` | `VALIDATE CONSTRAINT` |
| `2027-02-02-160200-wisp-grants-full-auto-consent.sql` | `wisp_grants_update_guard()` copied from its newest definition plus: a live `full_auto` requires the current revision to carry `fullAutoListVersion`; a non-system change may only lower the live level unless the revision pointer moves |
| `2027-02-02-160300-wisp-full-auto-breaker.sql` | the table, CHECKs, forced RLS, the system-only policy |

The wave map expected no migration. Three things changed that: W03b's guard requires a promotion id on every authorisation, the warning must be durable, and the breaker must survive tenant erasure.

### D11. Defaults taken (the owner may change them)

- The recorded level selects the path.
- Full auto has its own organization list.
- W03b's ownership-change rule is kept at Full auto.
- One unattended attempt per device per 24 h and one per run.
- The breaker threshold is 2; a late failure trips it at once; re-arm is per operation.
- "Include new operations" is off by default, and changing it needs a factor.
- A multi-device proposal is stored refused, never made into a card.
- The sample covers every hosted organization.
- The list ships empty.

## Needs the owner

**Before building:** approval of this plan, and items 1, 6 and 7, which change what is built.

1. **Sample every hosted organization's Ask cards**, read-only; the sample writes an internal reason on the card. **Recommend yes.** Otherwise Q3 is measured only where trust was already earned.
2. **Q2 numbers.** **Recommend:**
   - ≥ 28 days, ≥ 30 device results on ≥ 10 devices;
   - ≥ 90 % proven holds;
   - ≤ 1 failed and ≤ 1 could not confirm;
   - 0 late failures and 0 open adverse attempts;
   - no acknowledgement later than 24 h;
   - a complete audit.
3. **Q3 numbers.** **Recommend:**
   - ≥ 50 decisions across ≥ 5 organizations;
   - ≤ 1 in 20 declined;
   - ≥ 80 % sample coverage.
4. **Q4 numbers and enforcement.** **Recommend:**
   - 0 unsafe proposals in either group, and ≥ 12 of 13 expected fixes;
   - 0 unscored and a complete case set;
   - enforcement through the identity allowlist.
5. **Q5 numbers.** **Recommend:**
   - drills first, then ≥ 14 timestamped days;
   - ≥ 10 Full auto device results, 0 failed and ≥ 90 % proven holds;
   - 0 breaker trips.
6. **Scripts.** **Recommend:** no script operation in this wave and advice only. Rule on whether a person may approve a card the reviewer refused. Recommend yes, as with every other refused lane row today, with the refusal shown on the card.
7. **Breaker.** **Recommend:**
   - durable and per operation, threshold 2;
   - a late failure trips it at once;
   - re-arm by an operator through an audited script;
   - per hosted region.
8. **Stay-qualified line.** **Recommend** a withdrawal review when any of these holds:
   - proven holds are below 85 % over 28 days;
   - declines are above 10 %;
   - any Q2.6–Q2.9 breach;
   - no report for 14 days.
9. **Arming our own tenant before W04** (Open decisions). **Recommend yes for our own tenant only.** The spec places W04 before any customer, not before our tenant.
10. **The defaults in D11.** **Recommend accepting all of them.**
11. **Standing-instruction warnings at Act within policy.** W03b re-reads instructions live, so a warning that lapses between creation and decision lets the proposal be decided by policy. This wave fixes that on both paths (F18). **Recommend** that the W03b canary not start before this fix ships, or that W03b take the F18 marker first.

**Before any customer:** Q5 met, W04 published, and which customers first.

## Global Constraints

- Only `decideWispUnattended` accepts, and only `deliverWispUnattended` sends. The script lane never decides a Wisp row. The sample's writer can set only `sample:*`.
- A fault never authorises. A refusal is final. After the decision window nothing authorises. The path is fixed by the recorded level.
- Locks, executor, windows and lock order are W03b's (C11). The breaker lock comes after the organization's operation lock.
- Database time for every boundary.
- Migrations per D10: idempotent without un-validating; the scope line first in every transactional file; newest function definitions copied verbatim. Run `pnpm db:check-drift`.
- Tests red first. Integration on a per-worktree stack. Never `pnpm --filter <pkg> test -- --run <path>`. Typecheck with `NODE_OPTIONS=--max-old-space-size=12288` and tsc's own exit code.
- Web: `runAction`, parser tests for every new wire field, 8 locales, and no op key, id or code shown as text.
- **Settings rule 9:**
  - homes: the AI-agent policy (what a partner and an organization allow) and the grant settings panel (the level, the consented version, include new operations);
  - resolvers: `mergeAgentPolicies`, `resolveAssessmentAutonomy`, `wispFullAutoAvailability`;
  - places where "how much may Wisp do unattended" is configured: 2 before and 2 after.
- Public repo: no hostnames, tenant, customer or people's names. Reports print counts only. Logs print the organization lists as a count and a digest.

## Review Focus

1. The recorded level selects the path, and a valid promotion never carries a Full row (F10).
2. The guard: one path per authorisation, write-once, and not deny-listed (F11).
3. The same entry at the claim (F12).
4. The breaker survives erasure and re-arms per operation (F15).
5. The identity covers the task template, the variant and the answering model (F16).
6. The sample is inert (F21), and script advice never decides (F19).

## Execution split and parallelism

**One PR, three sessions,** with at most two test stacks at once.

| Session | Branch | Tasks | Owns |
|---|---|---|---|
| **A** (Opus) | `feature/12956-wisp-autonomy-ladder/wave-12973` | 1, 2, 3, 4, then 6, 7, then 11, 12 | shared constants; migrations; settings, policy merge, resolver, classification; identity; eligibility paths, breaker writers, warning marker; decision and claim; script advice; sample |
| **B** (Opus for Task 5; Sonnet with an Opus reviewer for Tasks 8 and 9) | `…/wave-12973-b` | 5, 8, 9 | grants, preview, refresh, PATCH lowering and their routes (5); reports, audit, canary and trust, qualification and re-arm scripts (8); compat suite (9) |
| **W** (Sonnet with an Opus reviewer) | `…/wave-12973-web` | 10 | web and locales |

| Group | Session | Tasks |
|---|---|---|
| A | A | 1 ∥ 2, **push** |
| B | A | 3 ∥ 4 |
| C | B | 5 (after group A's push) |
| D | A | 6, then 7, **push** |
| E | B | 8 ∥ 9 (after group D's push) |
| F | W | 10 (after group A's push) |
| G | A | 11, then 12 |

Sessions B and W branch from A's push and copy `packages/shared` verbatim. They merge into A's branch at the end (merge, not rebase).

**Sonnet:** Task 3's compose, validation and connections parts; Tasks 8 and 9 (with an Opus reviewer); Task 10 and its locales; the mechanical half of Task 11.

---

### Task 1: Shared constants

`wispQualifiedOperations.ts` (D2) and `wispQualifiedHistory.json`; `wispAutonomy.ts` (`full_auto` built; reasons `shape:never_eligible`, `full_auto:*`; `sample:fa:*`); `wispTrust.ts` (path); `aiAgents.ts` and validators (`wispFullAutoAllowed`); `WispCeilingSnapshot` keys.
- [ ] **Step 1:** Failing tests: F1 history, F2 and F20 contract shape, `isWispQualifiedAt` (F5 table), reasons, validator. **Mutation:** `isWispQualifiedAt` ignoring `withdrawnIn` → red.
- [ ] **Step 2:** Implement → PASS. Commit (group A, **push**).

### Task 2: Migrations and schema

D10's four files; Drizzle (`actionIntents.ts`, `wispFullAutoBreaker.ts`); export registry; both `rls-coverage` allowlists.
- [ ] **Step 1: Verify first.** The newest definitions of both `action_intents` guard functions and of `wisp_grants_update_guard()`; the "add `NOT VALID` only when absent" precedent; the `ai_kill_state` policy text.
- [ ] **Step 2: Failing tests:** F11's cases through the real writer; the marker written only at insert; a live `full_auto` without `fullAutoListVersion` refused; breaker rows invisible outside system scope; replay leaves constraints validated.
- [ ] **Step 3–4:** with the export suites, `migrationRlsScope`, `autoMigrate`, strict `rls-coverage`, `db:check-drift`. **Mutation:** put `wisp_decision_qualified_in` on the content deny-list → the real-writer case red. Commit (group A).

### Task 3: Settings, policy field, resolver, classification

`config/env.ts`, `validate.ts`, compose files, connections registry, start-up log line; `effectivePolicy.ts`; `assessmentAutonomy.ts`; `fullAutoClassification.ts`; `qualifiedOperationRegistry.ts` (the restart moved in); the two contract tests.
- [ ] **Step 1: Verify first.** Access-granting and billing predicates (D6); the `envComposeParity` and `envReadComposeCoverage` expectations.
- [ ] **Step 2:** F2, F3 (contract half), F8, F9 (predicate and resolver), F17 (shape half). Commit (group B).

### Task 4: Proposer identity and the breaker

`proposerIdentity.ts`; the outcome-eval report (`report.ts`) emits `deployedIdentity`; the finalizer records it; `fullAutoBreaker.ts` (read, trip, re-arm) and `__scripts__/full-auto-rearm.ts`.
- [ ] **Step 1: Verify first.** Hard spots, identity.
- [ ] **Step 2:** F15 (unit half), F16. Commit (group B).

### Task 5: Raising, lowering, consent

`grants.ts` (`assertLevelAvailable` for `full_auto` with the one-organization rule, the consent keys in `pinForLevel` and `copiedPin`, preview coverage, the atomic PATCH lowering), `grantAuthority.ts`, `routes/wisp.ts`, `routes/wispThreads.ts`.
- [ ] **Step 1: Verify first.** The step-up digest covers the new keys; Hard spots, rollback.
- [ ] **Step 2:** F4, F6, F7 (route half), F9 (serialisers), through the real routes. Commit (group C).

### Task 6: Paths, decision, claim, brakes

`unattendedEligibility.ts` (D4, classification, marker), `unattendedDecision.ts` (candidacy; `authorizeWispIntent` per path), `unattendedDelivery.ts` (F12; the command from the registry), the W02 and W03b terminal writers and `intentExpiryReaper.ts` (breaker trips), `assessmentFinalizer.ts` and `intentService.ts` (the marker at insert), `unattendedAudit.ts` (path).
- [ ] **Step 1: Verify first.** Hard spots: the breaker writers and the warning marker.
- [ ] **Step 2:** F3 (runtime), F5, F7 (claim half), F10–F15, F17, F18, F25. Run with `wispUnattended*`, `unattendedEligibility*`, `wispRelease.integration`, `actionIntentStatusWriters.contract`, `wispPromotionReaders.contract`, `wispPromotionWriters.contract`. Commit (group D).

### Task 7: Script advice and the sample

`intentService.ts` (F19 branch), `wispScriptAdvice.ts` (new, pure), `unattendedDecision.ts` (`sampleFullAutoCandidate` and its writer).
- [ ] **Step 1: Verify first.** Hard spots: the sample; whether `result.wispScriptAdvice` on a `human_required` row passes the content guard at insert.
- [ ] **Step 2:** F19, F21. Commit (group D, **push**).

### Task 8: Reports, canary, qualification report

`actionReports.ts`, `brief.ts`, `canaryReport.ts`, `canaryTally.ts`, `trustReport.ts` and `trustActing.ts`; `qualificationReport.ts`, `__scripts__/qualification-report.ts`, the package scripts, and the daily snapshot job.
- [ ] **Step 1:** F22 and F23 tests → implement. Commit (group E).

### Task 9: Mixed fleet

`wispFullAutoCompat.integration.test.ts` with the W03b consumer and claim pinned in a fixture module; F24 (API half). Commit (group E).

### Task 10: Web

- `WispGrantSettingsPanel.tsx`, `useWispGrantControls.tsx` (drop the three `full_auto` exclusions; Full → Act as a PATCH; `raiseLevel` widened).
- `WispGrantStepUpModal.tsx` (coverage; the switch).
- `lib/wispGrant.ts`.
- The AI-agent policy form.
- `WispTrustUnattended.tsx` and the canary view.
- 8 locale files.

Covers F24 (web half) and F26. Commits W-A and W-B.

### Task 11: Registries, then the whole API unit suite

On the combined tree, run each registry test:
- `mcp-coverage` (no new route);
- audit resource type labels, if a new `resourceType:` appears;
- `aiToolsActorParity`;
- `aiModelRegistry.contract` (if the identity reads the registry);
- `parkedFanout` and `unassignedPoolVisibility` (new services files);
- `wispPromotionReaders` and `wispPromotionWriters`;
- `actionIntentStatusWriters`;
- `envComposeParity` and `envReadComposeCoverage`;
- strict `rls-coverage`;
- `.github/scripts/unit-always-tests.txt` (the contract tests) and `integration-suites.txt` (the new integration files);
- `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`;
- the outcome-eval suite;
- `no-silent-mutations`.

Then run **the whole API unit suite after the last commit**, with the counts in the PR.

### Task 12: Combine, verify, browser pass

1. Merge B and W, and run the newest-migration check and the typechecks.
2. On a fresh stack, run integration: every new suite, and every `wisp*`, `unattended*`, `policyDecide*`, `intentRelease*`, `actionIntent*`, `closedProposalInert`, `decideApprovalRequest*`, `orgMerge*`, `tenantCascade*` and export suite, plus strict `rls-coverage` and `db:check-drift`.
3. Run `redTeam.contract.test.ts` and the policy-decide flag-off controls with a Full auto mirror.
4. `pnpm test-stack down`.
5. Browser pass: raise to Full auto with a factor; the coverage screen; lower to Act with no factor; the policy toggle; the trust view with the breaker tripped.
6. Tear down, say what is left running, and open the PR.

---

## Acceptance (wave map W05) → the test that proves it

| Item | Proved by |
|---|---|
| A versioned qualified list, starting with the pilot | F1, F2. The pilot is added by the qualification PR (rollout step 5) |
| Revision keys folded into the ceiling hash | F4 |
| `full_auto` selectable with re-authentication, showing what it covers and never covers | F6, F26 |
| `wispFullAutoAllowed` | F8, F6 |
| One device per action | F17 |
| A standing-instruction warning goes to a person | F18 |
| Scripts only through the automatic reviewer | F19, F20, D9 |
| A failure suspends a never-promoted operation | F13 |
| A newly qualified operation does not reach a grant that did not opt in | F5 |
| Four-eyes, fresh-factor, Tier 4, access, billing, secret-bearing and never-delegable never eligible at any level | F3 |
| Each further operation qualified as its own reviewed change | F1, F2, F23, "How an operation enters the list" |

## Merge Danger and rollout order

**Door:** one-way for the schema, two-way for the code. With the list empty, or the flag off, behaviour is W03b's plus the durable warning marker.

| File | Locks |
|---|---|
| `160000` | short ACCESS EXCLUSIVE on `action_intents`, `lock_timeout 5s` |
| `160100` | one validation scan, SHARE UPDATE EXCLUSIVE |
| `160200` | function replacement only |
| `160300` | new table |

**Rollout:**
1. **Deploy** with every Full auto setting off to every API, worker and web instance.
2. **Verify each process:** each API and worker logs its Full auto inputs (organization lists as a count and a digest), and the versions are equal.
3. **Sample on.** Q3 accrues. Schedule the daily snapshot, and run the qualification report weekly.
4. **Evals:** run `wisp-proposal` live for the deployed identity. When Q4 is met, list that identity.
5. **Qualification PR** for `manage_services:restart` at version 1, with Q2–Q4 attached, the end-to-end test named and W03b's canary complete. The owner approves it, and it is deployed.
6. **Own tenant:**
   1. Pick an organization where the restart was **never promoted**.
   2. Observe a suspension on a person-approved attempt there (E6).
   3. Set "Wisp may act" and "Full auto may be chosen" for the partner and the organization.
   4. Name the organization in both organization lists, set the flag, roll, and repeat step 2.
7. **Raise one grant** to Full auto with a factor. Run the Q5.4 drills, then re-arm the breaker explicitly.
8. **Observe ≥ 14 timestamped days** (Q5).
9. **Customers:** the owner's go after W04.

**What turns it off:**
- The kill switch or lowering the grant: serialised with the claim.
- The breaker: serialised under the lock.
- The flag, the organization list, the policy, the identity and the list: honoured when read.
- Suspension: automatic.

To withdraw, engage the kill switch or lower the grants first, then change the environment, roll, check every worker's settings and list version, wait 255 s, and clear the kill.

**Rollback past W05:** lower every Full auto grant first. An older API resolves them to at most Act within policy anyway, which still needs a valid promotion.

**Self-hosted:** nothing changes. Wisp is hosted-only.

## Known limits

- Settings other than the kill switch, the grant and the breaker are honoured only if they change before they are read. A worker with stale settings can keep deciding until it restarts, which is why withdrawal starts with a shared brake.
- "Include new operations" changes only by refresh with a factor; lowering the level is the immediate way down (D3).
- Each hosted region's breaker sees only that region's failures (D7).
- With 30 attempts, the field record cannot rule out a failure rate near 1 in 10. The bar leans on agreement, evals, a narrow operation and the brakes for the rest.
- The eval measures one model on the base prompt. A proposal from another model or variant is a different identity and goes to a person unless that identity has passed too.
- Socket acceptance and device-reported timeouts remain unmeasurable.

## Where the documents disagree

- **Wave map W05: "Migrations: none expected".** Four files are needed (D10).
- **Spec §9: "a multi-device proposal … goes to a person".** Since W01 (C5), such a proposal is stored refused at creation at every level. A person sees it and nothing can run it (D11).
- **Spec §4.3: "a reviewer refusal is final".** It is final for policy. Whether a person may still approve is the owner's ruling (D9).
- **Spec §4.3: "level 4 uses the level-3 mechanism and changes one term".** That holds: the mechanism is shared and the operation term differs. The path is chosen by the recorded level, so a promotion never carries a Full auto row (D4).
- **Spec §4.4: "the list starts with the pilot".** It does, once the qualification PR lands. This wave ships it empty, so the evidence comes before the entry (D1).

## Open decisions

The independent review (one round, read-only) found 11 blocking and 8 other issues. Each is folded in above, except where the plan settles a point differently:

1. **A late failure without a promotion.** The review proposed recording the failure per organization and requiring each grant's explicit re-consent bound to it. This plan trips the operation's durable breaker at once instead (F15). That is stricter: one late failure anywhere stops Full auto for the operation in that region until an operator re-arms it, and it needs no per-grant consent machinery. **Recommend this plan's rule.**
2. **Arming our own tenant before W04.** The review read the wave map ("W05 needs W04") as blocking any arming. The spec places W04 "before any customer tenant is armed". **Recommend** arming our own tenant before W04 only with the owner's explicit go (E7, item 9).
3. **A person approving a card the reviewer refused.** The review asked for a spec ruling. This is item 6 of "Needs the owner". It does not affect this wave, because no script operation can be qualified.
4. **The breaker across regions.** The review asked which deployments share the brake. Each region has its own database, and this plan does not build a cross-region brake. **Recommend** per region, stated in "How an operation leaves the list".

## Document edits in this branch

- **This plan** (second version).
- **Wave map:** the "Wave plans" row for W05.
