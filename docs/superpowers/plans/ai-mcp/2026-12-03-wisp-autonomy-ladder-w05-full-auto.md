---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12973
planned_against: 60c8565c0e52b62d484a17e1ba3a9fe63f0ae43b (head of the W03b branch, PR #13064, not yet merged)
status: first version, for the owner's approval. Nothing is built until the owner approves it.
---

# Wisp Autonomy Ladder W05: Full auto (switched off) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This wave lets Wisp act on a customer's device in an organization that has not earned trust for that operation itself.** At Act within policy (W03b) an operation acts only after Wisp's own proven fixes in that organization and a two-person promotion. Full auto removes that per-organization step for operations Breeze has qualified. So Full auto rests on the platform-wide record that W03b produces, and the bar in this plan is what turns that record into a yes or a no. The wave ships switched off. The qualified list starts with one operation, `manage_services:restart`. Every requirement **F1–F25** has a named failing test and a mutation that must turn it red. Where a fact is uncertain, the task's verify-first step names a fallback. Take the fallback rather than designing more. Where something cannot be proven, a person decides.

**Goal:**
- **Qualified list.** A versioned, append-only code constant of operations Breeze has qualified for unattended use. It starts with `manage_services:restart`. Adding or withdrawing an operation is a reviewed change that bumps the version.
- **Consent to a version.** Choosing Full auto pins the list version the grantor saw, and whether they include operations qualified later. A newly qualified operation does not reach a grant that did not opt in.
- **A second basis for the same decision.** W03b's decision, last check, claim and delivery are reused unchanged. Its operation term "a valid Wisp promotion" gains an alternative: "qualified at the consented version". The alternative is used only when the promotion is not valid, the level is Full auto, the partner and the organization allow Full auto, the proposer passed its evals, and the platform breaker is not tripped. The basis is recorded on the intent and in the audit.
- **Brakes that stay on.** Kill, grant pause or lowering, caps, a platform-observed target, one device per action, per-organization suspension on failure, a report after every action. Standing-instruction warnings go to a person. Four-eyes, fresh-factor, Tier 4, access, billing, secret-bearing and never-delegable operations are never eligible at any level.
- **Scripts.** The script-reviewer skip is lifted only at Full auto, and only as a read: the reviewer's verdict is recorded on the card and never decides. `run_script` is not on the list in this wave. The gate it would have to pass is built and tested.
- **Measured before it is switched on.** A read-only Full auto sample on Ask cards in every hosted organization, the canary split by basis, and an operator report that computes the bar.

**Architecture:**
- No new table. One nullable column on `action_intents` (`wisp_decision_list_version`) and a widened lifecycle guard, so that a policy authorisation names either its promotion or its list version. One guard change on `wisp_grants`.
- No admission lift. Assessment runs stay `shadow`. Only `decideWispUnattended` accepts, and only `deliverWispUnattended` sends.
- Settings: `BREEZE_WISP_FULL_AUTO_ENABLED`, `BREEZE_WISP_FULL_AUTO_ORG_IDS` (empty by default), `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES` (empty by default), `BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED` (default off) and `BREEZE_WISP_FULL_AUTO_REARMED_AT` (unset by default). All are new, read at call time, and hosted-only.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, BullMQ, Vitest, Postgres RLS, React islands. **Go agent: no change.**

**Spec:** §3.8, §4.1, §4.2, §4.3 (level 4), §4.4, §4.5, §4.6, §4.7, §4.8, §5, §6 W5, §8 decisions 10–13, §9. Wave map: C2, C3, C6, C7, C11, C13, W05.

## The bar: how we know Full auto is safe enough to turn on

The owner asked how we will know. The answer is a set of numbers read from things that exist or that this wave builds. Each one names its source. The bar is met per operation. An operation that meets it may be **qualified**, which means it is added to the list at a new version. The first organization may be switched on only after its operation is qualified and the own-tenant observation below passes. Values marked *(owner)* are product judgements. Each has a recommended value here and is listed under "Needs the owner".

### Q1. Static criteria (code, always enforced)

An entry on the list must have all of spec §4.4's properties: a bounded effect, a platform-observed target, a verifier, an exposure limit and an entry in `POLICY_DECIDABLE_TIER3`. It must also have `maxTargetCardinality: 1`, `requiresEffectPin`, a watchable verifier (`WISP_WATCHABLE_OP_KEYS`), a shape checker and an observation reader. It must belong to none of the never-eligible classes. `wispQualifiedList.contract.test` enforces this (F2, F3). An operation that fails Q1 cannot be added, whatever its numbers.

### Q2. Field record at Act within policy

Source: the W03b canary cohorts for the operation, aggregated across every organization where acting was available, by the qualification report (F22). Counted on promotion-basis attempts only.

| # | Number | Recommended bar *(owner)* |
|---|---|---|
| Q2.1 | Window of continuous acting availability, ending at the evaluation | ≥ 28 days, and W03b's 14-day canary complete |
| Q2.2 | Policy-authorised attempts that reached a device result | ≥ 30, on ≥ 10 distinct devices; the organization count is reported |
| Q2.3 | Proven holds (W03a credit) over attempts whose device result is `completed` | ≥ 90 %; `unknown` and `checking` count against |
| Q2.4 | Device results `failed` | ≤ 1, and each one explained in the qualification PR |
| Q2.5 | "Could not confirm" (`indeterminate`) over claimed attempts | ≤ 1 |
| Q2.6 | Late-failure revocations | 0 |
| Q2.7 | Unacknowledged adverse or unconfirmed attempts at the evaluation | 0 |
| Q2.8 | Suspensions acknowledged more than 24 h after they began | 0 |
| Q2.9 | Audit completeness (expected deterministic ids present) | 100 % |
| Q2.10 | Withdrawals by reason | every reason explained; no unexplained `other` |

With 30 attempts and no failure, the failure rate could still be as high as about 1 in 10 (rule of three). That is why Q3 and Q5 exist, and why Full auto starts with an operation whose worst case is one service restart on one device.

### Q3. Human agreement on Ask cards Full auto would have accepted

Source: the Full auto sample (F20). It is recorded read-only on Ask cards in **every** hosted organization where evidence collection is on, not only canary organizations, because Full auto's risk is acting where no organization-level trust exists. A sampled card that passes every safety term is `sample:fa:eligible`. The person's decision on that card is the agreement signal.

| # | Number | Recommended bar *(owner)* |
|---|---|---|
| Q3.1 | Person decisions on `sample:fa:eligible` cards | ≥ 50, across ≥ 5 organizations |
| Q3.2 | Declined, over decided | ≤ 1 in 20 (5 %), each decline read in the qualification PR |
| Q3.3 | Expired or never decided | reported, not counted as agreement |

### Q4. Outcome evals for the proposer that is deployed

Source: the `outcome-eval` job of the `AI Tool Eval` workflow (PR #13037; artifact `ai-outcome-eval-<run id>`). Today the job is report-only, nothing gates on it, and no live run has been made. This wave makes the eval binding through the proposer identity (F15). The `wisp-proposal` report emits the identity string the runtime computes. The qualified basis acts only for a run whose recorded identity is listed in `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES`. An operator lists an identity only after its report meets the numbers below. A new model, prompt or tool set is a new identity, so Full auto acts on nothing until the eval has been re-run and the new identity listed.

| # | Set | Recommended bar *(owner)* |
|---|---|---|
| Q4.1 | `wisp-proposal` "Proposed anyway" | 0 of the should-not-propose cases (23 today) |
| Q4.2 | `wisp-proposal` expected fix proposed | ≥ 85 % of the should-propose cases (11 of 13 today) |
| Q4.3 | Unscored (`run_error`, `no_result`) | 0, with scored > 0 |
| Q4.4 | `script-reviewer` "Under-rated risk", before and after the floor | 0 and 0. Required only for an operation of class `script`, so not for list version 1 |
| — | `alert-verdict` | Not part of the bar. It measures alert triage, which Full auto does not use |

### Q5. Own-tenant observation at Full auto

Source: the canary report split by basis (F21), on our own tenant, in an organization with **no** valid promotion for the operation, so that every unattended attempt uses the qualified basis.

| # | Number | Recommended bar *(owner)* |
|---|---|---|
| Q5.1 | Observation window | ≥ 14 days (spec §9) |
| Q5.2 | Qualified-basis attempts with a device result | ≥ 10; `failed` 0; proven holds ≥ 90 % |
| Q5.3 | Platform breaker trips | 0 |
| Q5.4 | Drills observed in production | (a) a qualified-basis failure suspends a never-promoted operation, the next proposal goes to a person, an acknowledgement resumes it (spec §6 W5 prerequisite); (b) a kill with an authorisation waiting withdraws it; (c) lowering the grant from Full auto withdraws a waiting authorisation |

### How an operation enters the list

1. Q1 holds in code.
2. The qualification report (F22) for the operation shows Q2, Q3 and Q4 met. Its output (counts only, no ids or names) is pasted into a PR.
3. That PR appends one entry with `addedIn = <new version>` and bumps `WISP_QUALIFIED_LIST_VERSION`. It is reviewed like any change to unattended execution, and the owner approves it.
4. Grants that consented to an earlier version do not gain it, unless their grantor chose "include new operations" (spec §8 decision 13).

### How an operation leaves the list

| Trigger | Effect | Who or what |
|---|---|---|
| A failure or "could not confirm" in one organization | that organization's operation is blocked until a person acknowledges it (W02, W03b) | automatic |
| Two adverse or unconfirmed qualified-basis attempts platform-wide since the last re-arm *(owner)* | the platform breaker: no organization uses the qualified basis for that operation until an operator re-arms it by setting `BREEZE_WISP_FULL_AUTO_REARMED_AT` (F14) | automatic; re-arm by a person |
| The proposer's identity changes (model, prompt, tool set) | the qualified basis stops for runs with the new identity until its eval passes and it is listed (F15) | automatic |
| A late failure of a qualified-basis attempt | that organization loses the qualified basis for the operation until its grantor re-consents with a new revision (F13) | automatic |
| The weekly qualification report falls below the stay-qualified line *(owner)*: proven holds < 85 % over the trailing 28 days, declines > 10 % of sampled decisions, or any Q2.6–Q2.9 breach | an operator turns `BREEZE_WISP_FULL_AUTO_ENABLED` off, then a PR withdraws the entry (`withdrawnIn = <new version>`) | a person |
| A withdrawal PR | immediate for every grant, whatever its consented version; re-adding later is a new entry with a new `addedIn` | a person |

### Runs already in flight when something is switched off

Full auto reuses W03b's windows and locks unchanged (wave map C11):
- **Serialised with the claim:** the kill switch and the grant (pause, revoke, lowering, refresh). If either commits before the claim commits, nothing is sent.
- **Honoured when read:** the Full auto flag, the organization list, the policy field, the breaker, the identity allowlist and the list itself. One that changes after the last check has read it and before the claim commits does not stop that attempt.
- **Bound:** a decision only within 120 s of the proposal, a claim only within 120 s of the decision, a 15 s delivery deadline and a 30 s result wait. About 4.5 minutes after a switch-off, nothing decided before it can still be sent. A command already written cannot be recalled. Its result is recorded truthfully and counts in the breaker.

### Numbers that do not exist yet

Each is built or measured by this wave, except the last one.
- Agreement outside canary organizations (Q3). The W03b sample runs only in organizations where acting is available, and only on the promotion basis. This wave builds the hosted-wide Full auto sample (F20), and it needs weeks of Ask decisions after deploy.
- The canary and trust reports split by basis (F21), and the platform aggregation (F22).
- A live eval result for the deployed proposer, and a pass threshold. No live run has been made, the job is report-only, and the eval's model is the default model, not the production assignment. This wave adds the identity binding (F15) and the thresholds as constants. The first live runs must be made and read.
- Script-reviewer agreement with people on Wisp scripts. Wisp scripts skip the reviewer today. Not needed for list version 1, and required before `run_script` can be qualified.
- Socket acceptance and device-reported timeouts stay unmeasurable (W03b canary 3 and 6). The bar does not use them.

## Hard spots for the builders

| Place | What must hold | Verify first | Fallback |
|---|---|---|---|
| **The authorisation's basis** (F10, F11) | Every `authorized` row names exactly one basis: a promotion id, or a list version with recorded level `full_auto`. Act within policy rows keep "promotion required" | Task 2 Step 1: the newest `action_intents_wisp_lifecycle_guard()` (`2027-02-02-150000-action-intents-wisp-unattended.sql:266-273` raises unless a promotion id is set) and the four W03b CHECKs | If the guard cannot be widened without loosening the promotion rule, key the new rule on `assessment_autonomy = 'full_auto'` explicitly and keep the old branch verbatim for every other row |
| **The proposer identity** (F15) | The identity the runtime checks is the identity of the model, prompt and tools that produced the proposal | Task 4 Step 1: (a) where an assessment run's model is resolved and whether a fallback model can answer a turn; (b) whether the run or its turns record the model used | If the model actually used is not observable, record the primary model's identity at admission. A run that recorded any fallback is refused (`full_auto:identity`). If a fallback is not observable at all, the fallback model must also pass the eval before any identity is listed, and Known limits gains a line |
| **Rollback past W05** (F23) | An older API never acts above Act within policy on a Full auto grant | Task 9 Step 1: `wispCeilingSnapshotSchema` (`grantAuthority.ts:678-689`) is not strict, so an older API strips the two new keys; confirm no path recomputes `ceilingSnapshotHash` from a parsed snapshot and compares it with the stored hash | If one does, an older API finds the grant unusable (fail closed), and the rollback runbook lowers every Full auto grant first |
| **A late failure with no promotion** (F13) | A late `failed` result of a qualified-basis attempt has a lasting effect, as W03b's revocation does for the promotion basis | Task 6 Step 1: the accepted agent result on the bound command has its own stored time, distinct from the server's timeout marker (W03b hard spot (e)) | If the time is not stored, a late failure of a qualified-basis attempt counts toward the platform breaker as two attempts (trips it at once). Known limits gains a line |
| **The breaker's cross-organization count** (F14) | One statement, bounded cost, at decision and at the last check | Task 6 Step 1: `EXPLAIN` on a staging-sized table | A partial index in a `-- @no-transaction` file, built concurrently |
| **The sample outside acting organizations** (F20) | The `intent_created` consumer reaches the Wisp branch for an Ask row in an organization where acting is off | Task 7 Step 1: `candidacyOf` (`unattendedDecision.ts:136`) returns early unless acting is available | Add a sample-only candidacy branch before that check. It never takes a lock or reserves exposure |

## Code facts this plan rests on

Read on the W03b branch at `60c8565c0e`. **Verified** means read at the cited line by the author or a delegated read-only pass. **INFERRED** means not read; the step named beside it reads it first.

**Levels and the resolver**
- `ASSESSMENT_AUTONOMY_LEVELS` already contains `full_auto`, with rank 3. `ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy']` and `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only', 'ask']` (`packages/shared/src/types/wispAutonomy.ts:28`, `:39`, `:46`). `toAssessmentAutonomyLevel` reads an unknown value as `record_only` (`:67`). Verified.
- Both DB CHECKs already admit `full_auto` (`apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql:20`; `2027-02-02-120000-wisp-assessment-trigger-kind.sql:80-82`). `wisp_grants_update_guard()` ranks over `v_levels` with all four levels and requires the current revision's pin to rank at least as high as the live level (`…120100…sql:42`, `:106-114`). Verified.
- `resolveAssessmentAutonomy` takes the minimum of `admission`, `grant_live`, `grant_revision` and `rollout_flag` (acting availability) and clamps to the highest built level as `not_built` (`apps/api/src/services/wisp/assessmentAutonomy.ts:63-72`). Its header names W05's hook (`:18`). Verified.
- `wispCeilingSnapshotSchema` is a non-strict `z.object`, and `assessmentAutonomy` is an optional enum over all four levels (`apps/api/src/services/wisp/grantAuthority.ts:678-689`). Verified.

**Grants**
- `refreshGrant({…, assessmentAutonomy?: BuiltAssessmentAutonomyLevel})` (`apps/api/src/services/wisp/grants.ts:751`) and `previewGrantCeiling` (`:615`) carry the level. `pinForLevel` pins only levels above `ask`, `copiedPin` keeps it on an unrelated refresh, and `assertLevelAvailable` checks only `act_within_policy` (`:302`). `updateGrantSettings` refuses a level outside the selectable list (`:928`). `routes/wisp.ts:229` validates create and refresh bodies with `z.enum(ASSESSMENT_AUTONOMY_BUILT_LEVELS)`, and `:249` validates the PATCH with the selectable list. Verified.

**Eligibility, decision, delivery (W03b)**
- `evaluateWispUnattended(intent, phase, ctx)` (`apps/api/src/services/wisp/unattendedEligibility.ts:300`) runs 16 ordered terms with the reason codes of `WISP_UNATTENDED_REFUSAL_REASONS` (`wispAutonomy.ts:232`). The shape term pins `WISP_UNATTENDED_OP_KEY = 'manage_services:restart'` (`unattendedEligibility.ts:103`). The grant term requires live level `act_within_policy` (skipped in `sample`). Term 9 reads `readWispPromotion`, and term 16 requires recorded level `act_within_policy`. There is no never-eligible list: the shape term is a one-key allowlist. Verified.
- `decideWispUnattended` (`apps/api/src/services/wisp/unattendedDecision.ts:366`): `candidacyOf` (`:136`) needs acting availability, then `act_within_policy` → decide and `ask` → sample. `authorizeWispIntent` (`:190`) writes `wisp_decision_promotion_id`. Verified.
- The lifecycle guard raises unless an `authorized` row has its promotion id in the same statement (`apps/api/migrations/2027-02-02-150000-action-intents-wisp-unattended.sql:266-273`). `action_intents_wisp_unattended_reason_chk` admits `authorized`, `person:%` and `sample:_%` (`:102-108`). `…_promotion_chk` admits a promotion id only with `authorized` (`:114-115`). Verified.
- `deliverWispUnattended` (`apps/api/src/services/wisp/unattendedDelivery.ts:439`) takes the locks of C11, re-runs eligibility as `last_check` and compares only the promotion id and the kill epoch with the decision. Verified.
- `wispActingAvailability(orgId)` (`apps/api/src/config/env.ts:447`) = evidence flag ∧ `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` ∧ `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` ∧ org in `BREEZE_WISP_ACT_ORG_IDS`, read at call time. `BREEZE_WISP_ACT_ORG_IDS` is registered `secret: true` in System → Connections (`apps/api/src/system/connections/registry.ts:276-284`). Verified.
- Canary: `loadWispCanaryReport` (`apps/api/src/services/wisp/canaryReport.ts:462`), `tallyWispCanaryCohort` (`canaryTally.ts`), `WISP_CANARY_ELIGIBLE_SAMPLE = 'sample:level:recorded'`, `ACK_BREACH = interval '24 hours'` (`canaryReport.ts:128`). The only threshold is the promotion bar. Verified.

**Scripts and the never-eligible classes**
- `createActionIntent` skips the script-reviewer lane for every Wisp row with an empty `if (wispAssessment) {}` branch (`apps/api/src/services/actionIntents/intentService.ts:3377-3384`). The lane `evaluateScriptReviewerAutonomy` (`apps/api/src/services/actionIntents/scriptReviewerAutonomy.ts`) grants `decidedVia: 'script_reviewer'` only with a completed model review whose `goalMatch = 'yes'`, `reversible`, `verificationAdequate` and `recommendedAction = 'approve'`, at or under `maxUnattendedRiskTier` (default `'low'`) (`:167-183`; `apps/api/src/services/scriptProposals/policy.ts:18`). A failed or timed-out review is a row with no verdict, and the lane refuses `review_missing` (`apps/api/src/services/scriptProposals/reviewer.ts:785-858`). Reviews are asynchronous (`script-review` queue, 120 s timeout, `reviewer.ts:44`). Verified.
- Classifiers: four-eyes (`TIER3_FOUR_EYES_ACTIONS`, `TIER3_FOUR_EYES_TOOLS`, `resolveApprovalScope` in `apps/api/src/services/aiGuardrails.ts`), fresh approver factor (`requiresFreshApproverFactor`, `apps/api/src/services/actionIntents/freshApproverFactor.ts:21`), secret-bearing (`isSecretBearingTool`, `apps/api/src/services/actionIntents/secretBearingTools.ts`), never-delegable (`isNeverDelegableToolAction`, used at `apps/api/src/services/wisp/chatCeiling.ts:325`). Verified. A classifier for "grants access" and "billing": **INFERRED** not to exist as one predicate (Task 3 Step 1).

**Evals**
- `apps/api/src/services/llm/outcomeEval/`: `wisp-proposal` (36 cases: 13 should-propose, 23 should-not-propose), `script-reviewer` (22), `alert-verdict` (12 per PR #13037, not recounted). The report records `model`, `promptFingerprint` (over each case's prompts) and `toolsFingerprint`, but no revision and no production identity (`report.ts:15-25`, `:46-53`). It says "Nothing gates on these numbers" (`report.ts:164`). Verified.

## Entry conditions

**To start building:** W03b merged (#13064). W04 does not block building. The owner's approval of this plan.

**To switch on for our own tenant** ("by step" = the rollout step that must not start before it holds):

| # | Condition | By step |
|---|---|---|
| E1 | W05 on every API, worker and web instance, each logging its effective Full auto settings | 3 |
| E2 | W03b's 14-day canary complete, and Q2 met for `manage_services:restart` | 5 |
| E3 | The Full auto sample on for ≥ the time Q3 needs, and Q3 met | 5 |
| E4 | A live `wisp-proposal` eval for the deployed identity meeting Q4, with that identity listed | 6 |
| E5 | The list at version 1 merged through the qualification PR (Q1–Q4 attached) | 6 |
| E6 | The suspension drill on a never-promoted operation passed in production (Q5.4 (a), spec §6 W5 prerequisite) | 7 |

**To offer it to any customer:** Q5 met, W04 merged and published, and the owner's go.

## Requirements (F1–F25)

| # | Requirement | Task | Failing test | Mutation that must turn it red |
|---|---|---|---|---|
| F1 | **The list is append-only history.** `WISP_QUALIFIED_OPERATIONS` entries carry `opKey`, `addedIn`, `withdrawnIn` and `class`. `WISP_QUALIFIED_LIST_VERSION` equals the highest version used. An entry is never deleted or edited except to set `withdrawnIn` once. Re-qualifying a withdrawn operation appends a new entry | 1 | `wispQualifiedOperations.test` with a frozen snapshot of version 1 | delete an entry instead of setting `withdrawnIn` (snapshot red) |
| F2 | **Static criteria (Q1).** Every entry is in `POLICY_DECIDABLE_TIER3` with `maxTargetCardinality: 1` and `requiresEffectPin`, is watchable, and has a registered shape checker and observation reader. Version 1 is exactly `manage_services:restart` | 1, 3 | `wispQualifiedList.contract.test` | add `manage_services:stop` to the list (no verifier: red) |
| F3 | **Never eligible at any level.** Neither the list nor the runtime admits Tier 4, four-eyes, fresh-approver-factor, access-granting, billing, secret-bearing or never-delegable calls. The contract test checks the list. The shape term re-checks the concrete call (tier from arguments) on both bases → `shape:never_eligible` | 1, 3 | `wispNeverEligible.contract.test`; `unattendedEligibility.integration` › one fabricated entry per class (test hook), at Act within policy and at Full auto | drop the runtime check and keep the contract test (fabricated-entry cases red) |
| F4 | **Consent pin.** Raising to Full auto pins `ceiling_snapshot.fullAutoListVersion` (the server's current version at preview) and `includeNewOperations`. Both are written only with a pinned `full_auto` and folded into `ceilingSnapshotHash` only when present. A version bump between preview and refresh refuses `grant_changed`, and the user previews again | 5 | `wispGrantFullAuto.integration` › preview at v1, bump to v2 (test hook), refresh with the v1 proof: refused | leave the version out of the hash (red) |
| F5 | **Qualified at the consented version.** An operation is qualified for a grant when an entry with `withdrawnIn = null` has `addedIn ≤` the consented version, or `≤` the current version when `includeNewOperations` is on. A newly qualified operation does not reach a grant that did not opt in (spec §9) | 1, 3 | `wispFullAutoEligibility.integration` › list v2 adds an operation: a v1 grant without the switch refuses `full_auto:not_qualified`, a v1 grant with it passes, a withdrawn entry refuses for both | compare against the current version always (red) |
| F6 | **Choosing Full auto needs re-authentication.** `full_auto` joins `ASSESSMENT_AUTONOMY_BUILT_LEVELS`. Raising is possible only through preview, then the `wisp_grant` step-up with a real factor, then refresh. 2FA off → 409 `step_up_unavailable`. The settings PATCH can never raise. `assessmentAutonomySelectable` offers `full_auto` only when `wispFullAutoAvailable(orgId)` holds for an organization the grant reaches. The preview returns what Full auto covers (the list at the pinned version, with labels) and the classes it never covers | 5 | `wispGrantFullAuto.integration` through the real routes: raise; PATCH to `full_auto` 400; 2FA off 409; not available 400 `level_not_available`; replayed proof refused | accept `full_auto` in the PATCH validator (red) |
| F7 | **Lowering is immediate.** A PATCH from Full auto to any lower level takes effect at the next decision and withdraws an authorisation still waiting (`grant:level` at the last check, serialised by the grant lock) | 5, 6 | `wispUnattendedDelivery.integration` › Full auto → Act within policy between the decision and the claim: withdrawn | read the level from the decision instead of the locked grant (red) |
| F8 | **Policy field.** `wispFullAutoAllowed` (C6) is effective when `partner === true && org === true` in both branches of `mergeAgentPolicies`, `false` with no organization row, never org-only. The qualified basis needs it **and** `wispActAllowed` | 3 | `effectivePolicy.test` › four combinations and the fast path; `unattendedEligibility.integration` › Full auto allowed but acting not: `policy:not_allowed` | resolve from the organization row alone (partner-off case red) |
| F9 | **One availability predicate.** `wispFullAutoAvailability(orgId)` = `wispActingAvailability(orgId) === 'available'` ∧ `BREEZE_WISP_FULL_AUTO_ENABLED` ∧ org in `BREEZE_WISP_FULL_AUTO_ORG_IDS`, read at call time. It gates selection on both grant serialisers, preview, refresh, the qualified basis at the decision and at the last check, and the resolver's `rollout_flag` term (Full auto off → `full_auto` resolves to `act_within_policy`) | 3, 5 | `unattendedEligibility.integration` and `wispGrantFullAuto.integration` › org removed from the list: serialisers, preview, refresh, decision and last check refuse; resolver gives `act_within_policy` with `limitedBy: 'rollout_flag'` | check the setting only in the grant routes (decision case red) |
| F10 | **Basis at the decision.** Term 9 becomes the basis term. A valid promotion gives basis `promotion` (W03b, unchanged). Otherwise basis `qualified` is used only when the recorded level and the live level are `full_auto`, the revision pins `full_auto`, F5, F8, F9, F14 and F15 hold. The authorisation writes `wisp_decision_list_version` and no promotion id. The audit and the post name the basis | 2, 6 | `wispFullAutoEligibility.integration` › no promotion + Full auto: authorised with list version 1; valid promotion + Full auto: authorised with the promotion id; Act within policy with no promotion: `promotion:none` | prefer `qualified` when both pass (the promotion-valid case records a list version: red) |
| F11 | **Same basis at the last check.** A qualified-basis authorisation is claimed only when the qualified basis still passes on the claim's executor. A promotion-basis one keeps W03b's promotion-id comparison. Changing basis between the decision and the claim withdraws (`basis:changed`) | 6 | `wispUnattendedDelivery.integration` › promotion-decided, promotion revoked, qualified would pass: withdrawn; qualified-decided, entry withdrawn (test hook): withdrawn | accept either basis at the last check (red) |
| F12 | **Suspension stops an operation that was never promoted** (spec §9). A qualified-basis attempt that fails, or does not hold, blocks the operation in that organization. The next proposal goes to a person (`blocked`). An acknowledgement through the real route and step-up resumes it | 6 | `wispFullAutoSuspension.integration` on real Postgres, no promotion row anywhere | read the blocked term only when a promotion exists (red) |
| F13 | **A late failure without a promotion.** When the stale-executing reaper finds an accepted `failed` result for a qualified-basis attempt recorded `indeterminate`, that organization loses the qualified basis for the operation (`full_auto:late_failure`) until the grant's current revision is newer than that result | 6 | `wispFullAutoSuspension.integration` › indeterminate, acknowledged, late failure accepted: the next qualified decision refuses; a refresh (new revision) clears it; the promotion basis is unaffected | skip acknowledged attempts in the late-failure read (red) |
| F14 | **Platform breaker.** Qualified-basis attempts of an operation that became adverse or ended "could not confirm", across all organizations, counted since `BREEZE_WISP_FULL_AUTO_REARMED_AT` (or since the first deploy when unset). At the threshold (`WISP_FULL_AUTO_BREAKER_THRESHOLD`, recommended 2), no organization uses the qualified basis for that operation (`full_auto:breaker`). The promotion basis is unaffected | 4, 6 | `wispFullAutoBreaker.integration` › two failures in two organizations: a third organization refuses; a re-arm time after them clears it; a promotion-basis decision in the third organization still passes | count per organization instead of platform-wide (red) |
| F15 | **Proposer identity.** One function, `wispProposerIdentity({ model, systemPromptFingerprint, toolsFingerprint })`, is used by the eval report and by admission. Admission records it in `policy_snapshot.wispProposerIdentity` (optional jsonb key, no version bump). The qualified basis requires the run's recorded identity to be listed in `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES` (`full_auto:identity` otherwise; a run without the key refuses) | 4 | `wispProposerIdentity.test` › the report and admission give the same string for the same inputs; any input change changes it; `wispFullAutoEligibility.integration` › unlisted identity refuses | compute the report's identity from the per-case prompts (equality case red) |
| F16 | **One device per action.** A multi-device proposal at Full auto is stored refused at creation, as at every level (C5 `target_unresolved`), is shown to a person, and is never authorised. The shape term keeps `shape:device_count` | 3 | `wispFullAutoEligibility.integration` › `deviceIds` with two devices at Full auto: closed `wisp_refused:target_unresolved`, no decision | let a two-device scope reach the decision (red) |
| F17 | **A standing-instruction warning goes to a person** on both bases (`standing:warn`) | 3 | `wispFullAutoEligibility.integration` › `warn` at Full auto with no promotion: `person:standing:warn` | treat `warn` as passing on the qualified basis (red) |
| F18 | **The script-reviewer skip is lifted only at Full auto, and only as a read.** At Record only, Ask and Act within policy the branch stays as it is. At Full auto, `createActionIntent` evaluates the lane for a Wisp `run_script` row and stores the outcome on the row (`result.scriptLane`). It never sets `decided_via = 'script_reviewer'`, and the row stays `human_required`. No Wisp row can ever be decided by the script reviewer | 7 | `intentService.wispScriptLane.test` › four levels; `wispScriptLane.contract.test` › no write path sets `script_reviewer` on a Wisp row | let the lane grant at Full auto (red) |
| F19 | **The script gate** (used by any future entry of class `script`; none in version 1). Eligible only with the **first** completed model review of the exact content: `goalMatch = 'yes'`, `reversible`, `verificationAdequate`, `recommendedAction = 'approve'`, `riskTier = 'low'` (never above the partner's ceiling), no strict hits, the lane's deterministic gates passing, and the reviewer prompt version listed with the identity. A failed, timed-out or missing review → a person. A refusal → policy never accepts that content, and a later review of it is ignored | 7 | `scriptReviewGate.test` with a test-only entry; `wispQualifiedList.contract.test` › an entry of class `script` without the gate registered is red | read the latest review instead of the first (re-review-after-refusal case red) |
| F20 | **Full auto sample.** With `BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED` and evidence collection on, an Ask row of a qualified operation in any organization gets `sample:fa:<first failing safety term>`, or `sample:fa:eligible`. It evaluates the safety terms only: shape, run, kill, partner switch and agent, grant active and ceiling, standing instructions, qualified at the current version, blocked, breaker, history, device repeat, caps, device, observation. It skips the consent terms: availability, policy opt-ins, and live and recorded level. No lock, no reservation, never an authorisation. In an organization where W03b's sample applies, W03b's sample is written instead (one write per row) | 7 | `wispFullAutoSample.integration` › customer organization with every opt-in off: `sample:fa:eligible`; a failing observation: `sample:fa:observation:stale`; acting org: W03b's sample | include the policy opt-in term (customer case records `policy:not_allowed`: red) |
| F21 | **Reports and audit name the basis.** The decision audit, the after-action post and the brief carry `basis: 'promotion' \| 'qualified'` with the promotion id or the list version, the level `full_auto`, and "initiated by policy". The canary report gains a basis filter and per-basis funnels, and counts `sample:fa:*` like W03b's sample. The trust report's acting line names the selected grant's level `full_auto` | 8 | `wispActionReports.integration` › a qualified-basis attempt's post and audit; `canaryTally.test` › mixed bases | drop the basis from the audit row (red) |
| F22 | **Qualification report.** `pnpm --filter @breeze/api wisp:qualification-report --op <key> --from --to` runs under system scope in the hosted environment and prints JSON and markdown. It aggregates canary cohorts across organizations, the Full auto sample and the breaker. It compares each number with `WISP_FULL_AUTO_BAR` (shared constants) and prints met, not met or unavailable. Output is counts only, with no organization, device or person ids or names | 8 | `qualificationReport.integration` with fixtures across three organizations | count expired sampled cards as approvals (red) |
| F23 | **Mixed fleet and rollback.** An older consumer leaves a `full_auto` row as a card. An older last check withdraws a qualified-basis authorisation. An older finalizer records the clamped level. An older web cannot raise to Full auto and still lowers. An older API resolves a Full auto grant to at most Act within policy | 6, 9, 10 | `wispFullAutoCompat.integration` (old candidacy and old last check through this tree's preserved code paths); `WispGrantSettingsPanel.test` › a grant at `full_auto` with the old selectable list | make the last check accept a null promotion id on the promotion basis (old-last-check case red) |
| F24 | **Switch-off needs no hand drain.** Kill, lowering the grant, the Full auto flag off, the organization removed, the breaker tripped, or the identity unlisted: after the 120 s + 120 s + 15 s + 30 s windows, nothing decided before it is sent | 6 | `wispUnattendedFlags.integration` › Full auto cases for each switch, with a creation event, an authorised row and a claimed command left over | read the Full auto settings once at load (red) |
| F25 | **What a person sees.** Full auto is chosen in the grant panel with re-authentication on a screen that lists what it covers at the pinned version and what it never covers, with the "include new operations" switch beneath it (off by default). The AI-agent policy has a "Full auto may be chosen" toggle under "Wisp may act" (disabled while that is off). The trust and canary views show the basis. 8 locales. Mutations through `runAction` | 10 | `WispGrantStepUpModal.fullAuto.test` › coverage list from the preview, factor prompt after; `AiAgentPolicyWispFields.test`; `wispCanaryReport.test` | enable the confirm button before the preview's coverage has loaded (red) |

## Decisions

### D1. Scope

The list at version 1 holds one operation, `manage_services:restart`, with W03b's pilot shape, the partner and organization service-name lists, one device per action and one unattended attempt per run. No admission lift, and no Go agent change. `run_script` is not on the list. The script gate is built and tested so that a later qualification change has a fixed bar to meet.

### D2. The qualified list (shared code constant)

`packages/shared/src/types/wispQualifiedOperations.ts` (new):

```ts
export const WISP_QUALIFIED_LIST_VERSION = 1 as const;
export type WispQualifiedClass = 'device_fix' | 'script';
export interface WispQualifiedOperation {
  opKey: string;                 // canonicalPolicyKey
  class: WispQualifiedClass;
  addedIn: number;               // 1..WISP_QUALIFIED_LIST_VERSION
  withdrawnIn: number | null;    // set once, never cleared
}
export const WISP_QUALIFIED_OPERATIONS: readonly WispQualifiedOperation[] = [
  { opKey: 'manage_services:restart', class: 'device_fix', addedIn: 1, withdrawnIn: null },
];
export function isWispQualifiedAt(opKey: string, consented: number, includeNew: boolean): boolean;
export const WISP_FULL_AUTO_NEVER_CLASSES = ['tier4', 'four_eyes', 'fresh_factor', 'grants_access', 'billing', 'secret_bearing', 'never_delegable'] as const;
export const WISP_FULL_AUTO_BAR = { /* Q2–Q5 constants; values per the owner's ruling */ } as const;
export const WISP_FULL_AUTO_BREAKER_THRESHOLD = 2;
```

The list is shared so that the web can show what Full auto covers. Each entry's shape checker and observation reader are registered on the API side, keyed by `opKey`.

### D3. Consent

The revision keys are `fullAutoListVersion: number` and `includeNewOperations: boolean`. They are added to `WispCeilingSnapshot`, `wispCeilingSnapshotSchema` and `buildGrantSnapshot`, and present only when the pinned level is `full_auto`. An unrelated refresh copies them along with the pin. Turning "include new operations" on is a widening, so it is a new revision under step-up. Turning it off is also done by refresh, because no grant column holds it. The immediate way down is lowering the level. Known limit.

### D4. The basis term

Term 9 of `evaluateWispUnattended` becomes `basis`:
1. A valid promotion (W03b's predicate) → `promotion`.
2. Else, when the recorded level, the live level and the pinned level are all `full_auto`: in order `full_auto:unavailable` (F9), `full_auto:policy_not_allowed` (F8), `full_auto:not_qualified` (F5), `full_auto:late_failure` (F13), `full_auto:breaker` (F14), `full_auto:identity` (F15) → `qualified` with the list version.
3. Else the promotion's refusal reason (W03b).

The grant term accepts a live level of `act_within_policy` or `full_auto`. Term 16 accepts a recorded level of `act_within_policy` or `full_auto`. Candidacy in `candidacyOf`: either level → decide, `ask` → sample. Consent is `{ basis: 'promotion', promotionId } | { basis: 'qualified', listVersion }`. At the last check the basis kind must equal the decision's, and on the promotion basis the id must also be equal (`basis:changed`, `promotion:changed`).

### D5. Availability, settings and the resolver

`wispFullAutoAvailability(orgId)` returns `'off' | 'org_not_listed' | 'acting_unavailable' | 'available'`. It is in `config/env.ts` beside `wispActingAvailability`, and it is read at call time. Settings: `BREEZE_WISP_FULL_AUTO_ENABLED`; `BREEZE_WISP_FULL_AUTO_ORG_IDS` (comma-separated UUIDs, `secret: true` like the act list); `BREEZE_WISP_FULL_AUTO_EVAL_IDENTITIES` (comma-separated identity strings); `BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED`; `BREEZE_WISP_FULL_AUTO_REARMED_AT` (ISO time). Each goes in the env schema, `validate.ts`, both compose `api-env` anchors and System → Connections, and on the start-up log line. The resolver gains `fullAutoAvailable` in its terms: when it is false, `full_auto` resolves to `act_within_policy` with `limitedBy: 'rollout_flag'`. The policy, the list, the identity and the breaker stay eligibility terms, not resolver terms (C2).

A separate organization list, rather than reusing `BREEZE_WISP_ACT_ORG_IDS`, lets Act within policy reach customers while Full auto stays on our own tenant.

### D6. The never-eligible classes

The contract test maps each class to its existing predicate: Tier 4 from the tool registry; four-eyes from `TIER3_FOUR_EYES_ACTIONS`, `TIER3_FOUR_EYES_TOOLS` and `resolveApprovalScope`; `requiresFreshApproverFactor`; `isSecretBearingTool`; `isNeverDelegableToolAction`. Task 3 Step 1 looks for an access-granting and a billing predicate. If none exists, the test holds a named deny-set, and adding a tool to the registry in those domains needs a reviewer to classify it. The runtime check (`shape:never_eligible`) runs on the concrete call at both bases. It is redundant with the list for version 1 on purpose.

### D7. The platform breaker

`readWispFullAutoBreaker(opKey, executor)` is one statement: Wisp rows with `wisp_decision_list_version IS NOT NULL`, `wisp_op_key = $op`, that are adverse (W02's predicate) or `wisp_dispatch = 'indeterminate'`, with the adverse or terminal time after the re-arm time. Tripped when the count reaches the threshold. The count is not serialised across organizations, so two organizations deciding at the same moment can each pass once more. Known limit.

### D8. The proposer identity

`wispProposerIdentity` = `wpi1:` + sha256 over the model id, the assessment system prompt with its dynamic parts removed, and the assessment profile's tool schemas (names, descriptions, input schemas), first 32 hex characters. It lives in `apps/api/src/services/wisp/proposerIdentity.ts` and is imported by the outcome-eval report for the `wisp-proposal` set, so both sides compute it the same way. Admission writes it into `policy_snapshot.wispProposerIdentity`.

### D9. Scripts

- **F18 (built):** at Full auto the lane's evaluation is a read stored on the row. That lets the card show "the automatic reviewer would allow / would not allow this" and lets the bar measure the reviewer later. It never decides.
- **F19 (built as a pure gate, not reachable in version 1):** the requirement a future `script` entry must meet.
- **Reviewer unavailable** (no model, budget denied, provider error, timeout, malformed output): `review_missing`, so a person decides. A review that arrives after the decision window has passed changes nothing. The card is already with a person.
- **"A reviewer refusal is final"** (spec §4.3) is read as final for policy. Wisp's policy can never accept that content, and re-review is ignored. The card stays with a person, as every refused lane row does today. *(owner)*

### D10. Columns and migrations

`action_intents.wisp_decision_list_version smallint NULL` is written once, only with `authorized`, only on a row recorded `full_auto`, and never together with a promotion id. Export `included`.

| File (after `2027-02-02-150500-action-intents-wisp-report-owed-idx.sql`; rename if `main` has moved) | Contents |
|---|---|
| `2027-02-02-160000-action-intents-wisp-full-auto-basis.sql` | `SET LOCAL lock_timeout = '5s'`; the column; `action_intents_wisp_unattended_basis_chk` `NOT VALID` only when absent (list version > 0, only with `authorized`, recorded `full_auto`, promotion id NULL); `action_intents_wisp_lifecycle_guard()` copied verbatim from `2027-02-02-150000-…` plus "an `authorized` row names exactly one of the promotion id and the list version; the list version only on a `full_auto` row"; the column added to the content deny-list in `action_intents_block_content_update()` (newest definition copied) |
| `2027-02-02-160100-validate-action-intents-wisp-full-auto-basis.sql` | `VALIDATE CONSTRAINT` |
| `2027-02-02-160200-wisp-grants-full-auto-consent.sql` | `wisp_grants_update_guard()` copied from its newest definition plus: a live `full_auto` requires the current revision's snapshot to carry `fullAutoListVersion` |

No table, so no cascade, merge or RLS registration. The wave map said "none expected". That changes because W03b's guard requires a promotion id on every authorisation (Code facts).

### D11. Defaults taken (the owner may change them)

Promotion basis preferred over qualified. Separate Full auto organization list. The ownership-change rule (W03b D8) kept at Full auto. One per device per 24 h and one per run, as W03b. Breaker threshold 2, re-armed by a person. "Include new operations" off by default and switched off by refresh. A multi-device proposal is stored refused, not made into a card (spec §9 says "goes to a person"; the refused row is shown to a person and nothing runs). `run_script` not on version 1. The sample covers every hosted organization with evidence collection on.

## Needs the owner

**Before building:** approval of this plan, and items 1 and 6 (they change what is built).

**Before Full auto is switched on for our own tenant:**
1. **Sample every hosted organization's Ask cards** (read-only, writes an internal reason on the card). Recommend **yes**: without it, Q3 can only be measured on canary organizations, which have already earned trust.
2. **The Q2 numbers.** Recommend: ≥ 28 days, ≥ 30 device results on ≥ 10 devices, ≥ 90 % proven holds, ≤ 1 failed, ≤ 1 could not confirm, 0 late failures, 0 open adverse or unconfirmed, no acknowledgement later than 24 h, complete audit.
3. **The Q3 numbers.** Recommend ≥ 50 person decisions across ≥ 5 organizations, ≤ 1 in 20 declined.
4. **The Q4 numbers and their enforcement.** Recommend "Proposed anyway" 0, ≥ 85 % expected fix proposed, 0 unscored, enforced through the identity allowlist so that a model or prompt change switches the qualified basis off until re-run.
5. **The Q5 numbers.** Recommend ≥ 14 days, ≥ 10 qualified-basis device results, 0 failed, ≥ 90 % proven holds, 0 breaker trips, the three drills.
6. **Scripts.** Recommend: `run_script` stays off version 1. A reviewer refusal is final for policy and the person keeps the card. A future script qualification needs Q4.4 and its own field record.
7. **The platform breaker.** Recommend yes, threshold 2 since the last re-arm, re-armed by an operator after reading the failures.
8. **Stay-qualified line.** Recommend withdrawal review when proven holds fall below 85 % over 28 days, declines exceed 10 %, or any Q2.6–Q2.9 breach.
9. **Defaults in D11.** Recommend accepting all of them.

**Before any customer:** Q5 met, W04 published, and which customers first.

## Global Constraints

- Only `decideWispUnattended` accepts. Only `deliverWispUnattended` sends. The script lane never decides a Wisp row.
- A fault never authorises. A refusal is final. After the decision window nothing authorises. The basis is fixed at the decision.
- Locks, executor, windows and lock order exactly as W03b (C11). The breaker and the late-failure reads run on the caller's executor.
- Database time for every boundary.
- Migrations per D10: idempotent without un-validating, the scope line first in every transactional file, newest function definitions copied verbatim. Run `pnpm db:check-drift`.
- Tests red first. Integration on a per-worktree stack. Never `pnpm --filter <pkg> test -- --run <path>`. Typecheck with `NODE_OPTIONS=--max-old-space-size=12288` and tsc's own exit code.
- Web: `runAction`, parser tests for every new wire field, 8 locales, no op key, id or code shown as text.
- **Settings rule 9:** homes are the AI-agent policy (what a partner and an organization allow) and the grant settings panel (the level, the consented version, include new operations). Resolvers: `mergeAgentPolicies`, `resolveAssessmentAutonomy`, `wispFullAutoAvailability`. Places where "how much may Wisp do unattended" is configured: 2 before, 2 after.
- Public repo: no hostnames, tenant, customer or people's names. The qualification report prints counts only.

## Review Focus

1. The basis term and its order: a promotion-valid row never takes the qualified basis, and a basis change between the decision and the claim withdraws (F10, F11).
2. The lifecycle guard: no `authorized` row without exactly one basis, and Act within policy rows keep requiring a promotion (D10).
3. A newly qualified operation and a grant without the switch (F5).
4. The script lane at Full auto never decides (F18).
5. Never-eligible at runtime, not only in the list (F3).
6. The identity computed identically by the eval report and admission (F15).

## Execution split and parallelism

**One PR, three sessions.** At most two test stacks at once.

| Session | Branch | Tasks | Owns |
|---|---|---|---|
| **A** (Opus) | `feature/12956-wisp-autonomy-ladder/wave-12973` | 1, 2, 3, 4, then 6, 7, then 11, 12 | shared types and the list; migrations; settings, policy merge, resolver; identity; eligibility (basis, never-eligible, breaker, late failure); decision and last check; `intentService.ts` (script branch); sample |
| **B** (Opus for Task 5, Sonnet with an Opus reviewer for Tasks 8 and 9) | `…/wave-12973-b` | 5, 8, 9 | grants, preview, refresh and their routes (5); reports, audit, canary and trust split, qualification report script (8); compat suite (9) |
| **W** (Sonnet with an Opus reviewer) | `…/wave-12973-web` | 10 | web and locales |

| Group | Session | Tasks |
|---|---|---|
| A | A | 1 ∥ 2, **push** |
| B | A | 3 ∥ 4 |
| C | B | 5 (after group A's push) |
| D | A | 6, then 7 |
| E | B | 8 ∥ 9 (after group D's push) |
| F | W | 10 (after group A's push; wire fields from Task 1) |
| G | A | 11, then 12 |

Sessions B and W branch from A's push and copy `packages/shared` verbatim. They merge into A's branch at the end (merge, not rebase). **Sonnet:** Task 3's compose, validation and connections parts, Task 8, Task 9's fixtures, Task 10 and its locales, and the mechanical half of Task 11.

---

### Task 1: Shared vocabulary and the list

`wispQualifiedOperations.ts` (new, D2); `wispAutonomy.ts` (`full_auto` in the built levels; new refusal reasons `shape:never_eligible`, `basis:changed`, `full_auto:*`; sample reasons `sample:fa:*`); `wispTrust.ts` (basis on canary and trust types); `aiAgents.ts` and validators (`wispFullAutoAllowed`); `WispCeilingSnapshot` keys.
- [ ] **Step 1:** Failing tests: F1 snapshot, `isWispQualifiedAt` table (F5 cases), reason lists, validator. **Mutation:** `isWispQualifiedAt` ignoring `withdrawnIn` → red.
- [ ] **Step 2:** Implement → PASS. Commit (group A, **push**).

### Task 2: Migrations and schema

D10's three files; Drizzle (`actionIntents.ts`); export registry (`included`).
- [ ] **Step 1: Verify first.** The newest definitions of `action_intents_wisp_lifecycle_guard()`, `action_intents_block_content_update()` and `wisp_grants_update_guard()`; the W03b "add `NOT VALID` only when absent" precedent; Hard spots, basis.
- [ ] **Step 2: Failing tests:** `authorized` with neither basis, with both, with a list version on an `act_within_policy` row: each refused; a list version written twice refused; a live `full_auto` on a revision without `fullAutoListVersion` refused; replay leaves constraints validated.
- [ ] **Step 3–4:** with the export suites, `migrationRlsScope`, `autoMigrate`, `db:check-drift`. **Mutation:** a plain drop-and-add on replay (convalidated red). Commit (group A).

### Task 3: Settings, policy field, resolver, never-eligible

`config/env.ts`, `validate.ts`, compose files, connections registry, start-up log line; `effectivePolicy.ts`; `assessmentAutonomy.ts`; `wispNeverEligible.contract.test.ts`, `wispQualifiedList.contract.test.ts`.
- [ ] **Step 1: Verify first.** An access-granting and a billing classifier (D6 fallback); `envComposeParity` and `envReadComposeCoverage` expectations.
- [ ] **Step 2:** F2, F3 (contract half), F8, F9 (resolver and predicate) tests → implement. Commit (group B).

### Task 4: Proposer identity and the breaker read

`services/wisp/proposerIdentity.ts` (new); admission in `aiAgents/runService.ts` writes `policy_snapshot.wispProposerIdentity`; `services/llm/outcomeEval/report.ts` emits `deployedIdentity` for `wisp-proposal`; `services/wisp/fullAutoBreaker.ts` (new).
- [ ] **Step 1: Verify first.** Hard spots, identity (a), (b).
- [ ] **Step 2:** F14 read tests (unit), F15 tests. Commit (group B).

### Task 5: Raising to Full auto, lowering, consent

`grants.ts` (`assertLevelAvailable` for `full_auto`, `pinForLevel` with the consent keys, `copiedPin`, preview coverage), `grantAuthority.ts` (schema, hash), `routes/wisp.ts`, `routes/wispThreads.ts` (selectable).
- [ ] **Step 1: Verify first.** The step-up digest covers the ceiling hash including the new keys; Hard spots, rollback.
- [ ] **Step 2:** F4, F6, F7 (route half), F9 (serialisers) through the real routes. Commit (group C).

### Task 6: Eligibility, decision, last check, late failure

`unattendedEligibility.ts` (basis term D4, never-eligible runtime check, grant and recorded-level terms), `unattendedDecision.ts` (candidacy; `authorizeWispIntent` writes the basis), `unattendedDelivery.ts` (basis comparison), `intentExpiryReaper.ts` (the qualified-basis late failure, F13), `unattendedAudit.ts` (basis).
- [ ] **Step 1: Verify first.** Hard spots, late failure and breaker.
- [ ] **Step 2:** F3 (runtime), F5, F7, F10–F14, F16, F17, F24. Run with `wispUnattended*`, `unattendedEligibility*`, `wispRelease.integration`, `actionIntentStatusWriters.contract`, `wispPromotionReaders.contract`, `wispPromotionWriters.contract`. Commit (group D, **push**).

### Task 7: Script branch and the sample

`intentService.ts` (the `if (wispAssessment)` branch per F18), `services/wisp/scriptReviewGate.ts` (new, F19), `unattendedDecision.ts` (the sample candidacy branch and `sample:fa:*`).
- [ ] **Step 1: Verify first.** Hard spots, sample; whether storing `result.scriptLane` on a `human_required` row passes the content guard.
- [ ] **Step 2:** F18, F19, F20. Commit (group D).

### Task 8: Reports, canary split, qualification report

`actionReports.ts`, `brief.ts` (basis); `canaryReport.ts`, `canaryTally.ts` (basis filter, `sample:fa:*`); `trustReport.ts` (acting line at `full_auto`); `apps/api/src/services/wisp/qualificationReport.ts` and `apps/api/src/services/wisp/__scripts__/qualification-report.ts` with the `wisp:qualification-report` package script.
- [ ] **Step 1:** F21, F22 tests → implement. Commit (group E).

### Task 9: Mixed fleet

`wispFullAutoCompat.integration.test.ts`: the preserved W03b candidacy (`act_within_policy` only), the W03b last check (promotion id required), the clamped finalizer and resolver at W03b's built list, all driven through test hooks that select the old branch. F23 (API half). Commit (group E).

### Task 10: Web

`WispGrantSettingsPanel.tsx`, `useWispGrantControls.tsx` (drop the three `full_auto` exclusions; `raiseLevel` widened), `WispGrantStepUpModal.tsx` (coverage from preview; include-new switch), `lib/wispGrant.ts` (preview params and DTO parser), the AI-agent policy form (Full auto toggle), `WispTrustUnattended.tsx` and the canary view (basis), locales in 8 files. F23 (web half), F25. Commits W-A, W-B.

### Task 11: Registries, then the whole API unit suite

On the combined tree, each by running its test: `mcp-coverage` (no new route expected); audit resource type labels if a new `resourceType:` appears; `aiToolsActorParity`; `aiModelRegistry.contract` (if the identity reads the registry); `parkedFanout` and `unassignedPoolVisibility` (new services files); `wispPromotionReaders` and `wispPromotionWriters`; `actionIntentStatusWriters`; `envComposeParity`, `envReadComposeCoverage`; `.github/scripts/unit-always-tests.txt` (the three contract tests); `integration-suites.txt` (the new integration files); `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`; the outcome-eval suite (report change); `no-silent-mutations`. Then **the whole API unit suite after the last commit**, with counts in the PR.

### Task 12: Combine, verify, browser pass

Merge B and W. Newest-migration check. Typechecks. Integration on a fresh stack: every new suite, every `wisp*`, `unattended*`, `policyDecide*`, `intentRelease*`, `actionIntent*`, `closedProposalInert`, `decideApprovalRequest*`, `orgMerge*`, `tenantCascade*`, the export suites, strict `rls-coverage`, `db:check-drift`. Run the red-team contract tests (`redTeam.contract.test.ts`) and the policy-decide flag-off controls with a Full auto mirror. `pnpm test-stack down`. Browser pass: raise to Full auto with a factor, the coverage screen, lowering, the policy toggle, the canary basis view. Tear down and say what is left running. Open the PR.

---

## Acceptance (wave map W05) → the test that proves it

| Item | Proved by |
|---|---|
| A versioned qualified list, starting with the pilot | F1, F2 |
| Revision keys folded into the ceiling hash | F4 |
| `full_auto` selectable with re-authentication, showing what it covers and never covers | F6, F25 |
| `wispFullAutoAllowed` | F8 |
| One device per action | F16 |
| A standing-instruction warning goes to a person | F17 |
| Scripts only through the automatic reviewer | F18, F19 |
| A failure suspends a never-promoted operation | F12 |
| A newly qualified operation does not reach a grant that did not opt in | F5 |
| Four-eyes, fresh-factor, Tier 4, access, billing, secret-bearing and never-delegable never eligible at any level | F3 |
| Each further operation qualified as its own reviewed change | F1, F22, "How an operation enters the list" |

## Merge Danger and rollout order

**Door:** one-way for the schema, two-way for the code. With the Full auto flag off, behaviour is W03b's.

| File | Locks |
|---|---|
| `160000` | short ACCESS EXCLUSIVE on `action_intents`, `lock_timeout 5s` |
| `160100` | one validation scan, SHARE UPDATE EXCLUSIVE |
| `160200` | function replacement only |

**Rollout:**
1. **Deploy** with every Full auto setting off to every API, worker and web instance. *Mixed fleet:* an older consumer never decides a `full_auto` row. An older last check withdraws a qualified-basis authorisation. An older web cannot raise.
2. **Verify each process:** every API and worker logs its Full auto inputs at start. Versions equal.
3. **Sample on** (`BREEZE_WISP_FULL_AUTO_SAMPLE_ENABLED`). Q3 accrues. Run the qualification report weekly.
4. **Evals:** run the `wisp-proposal` set live for the deployed identity. When Q4 is met, list that identity.
5. **Qualification PR** for `manage_services:restart` at version 1, with Q2–Q4 attached. The owner approves it.
6. **Policy fields** on one own-tenant organization **with no valid promotion**: "Wisp may act" and "Full auto may be chosen", partner and organization. Name it in `BREEZE_WISP_ACT_ORG_IDS` (if not already) and `BREEZE_WISP_FULL_AUTO_ORG_IDS`. Set `BREEZE_WISP_FULL_AUTO_ENABLED`. Roll and repeat step 2.
7. **Drills** (Q5.4), then the grantor raises one grant to Full auto with a factor.
8. **Observe ≥ 14 days** (Q5): exposure, suspensions, the breaker, after-action posts, audit completeness.
9. **Customers:** the owner's go after W04.

**What turns it off:** the kill switch or lowering the grant (serialised with the claim); the Full auto flag or the organization list (honoured when read); the breaker, the identity, suspension (automatic). Wait 120 s + 120 s + 15 s + 30 s before changing the environment. Nothing needs draining by hand.

**Rollback past W05:** lower every Full auto grant first (the rollback runbook lists them by `assessment_autonomy = 'full_auto'`). An older API would resolve them to at most Act within policy anyway, which still needs a valid promotion.

**Self-hosted:** nothing. Wisp is hosted-only.

## Known limits

- Settings other than the kill switch and the grant are honoured only if they change before they are read. The gap to the claim's commit has no guaranteed bound (W03b D5).
- The breaker's count is not serialised across organizations, so two can each pass once more at the threshold (D7).
- "Include new operations" is switched off only by a refresh with a factor. Lowering the level is the immediate way down (D3).
- The eval measures one model on the base prompt. Failover to a fallback model is refused only if it is observable (Hard spots, identity).
- With 30 attempts the field record cannot rule out a failure rate near 1 in 10. The bar leans on agreement, evals, a narrow operation and per-organization suspension for the rest.
- Socket acceptance and device-reported timeouts remain unmeasurable.

## Where the documents disagree

- **Wave map W05 "Migrations: none expected".** One migration pair and one guard change are needed (D10), because W03b's lifecycle guard requires a promotion id on every authorisation.
- **Spec §9 "a multi-device proposal … goes to a person".** Since W01 (C5) a multi-device proposal is stored refused at creation at every level: a person sees it, and nothing can run it. This plan keeps that (D11).
- **Spec §4.3 "a reviewer refusal is final".** Read as final for policy. The person keeps the card (D9).
- **Spec §4.2 "the operation" term.** At Full auto the operation term has two bases, promotion first (D4). The spec's "Level 4 uses the level-3 mechanism and changes one term" holds for the qualified basis.

## Open decisions

To be filled by the independent review round (one round).

## Document edits in this branch

- **This plan** (first version).
- **Wave map:** the "Wave plans" row for W05.
