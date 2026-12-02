---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12971
planned_against: 359b255a437b0c27c16186768ab9738aa543adba
revised: 2026-12-02 (first version) — the first level at which Wisp may run a fix without a person; piloted on restarting one named service on one device
---

# Wisp Autonomy Ladder W03: Act within Policy, Piloted on Restarting a Named Service — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This is the highest-risk wave of the feature.** Every requirement **R1–R18** below is a property a reviewer of wave 2 would check again here; each has a named failing test and a mutation control. Do not weaken one to make a test pass. Where something cannot be proven, the answer is "a person decides", not more mechanism.

**Goal:**
- A grantor can set a grant to **Act within policy**. Wisp then restarts a named, stopped service on one device **without a person approving it**, but only when every one of these holds at the decision and again at the last moment before the command is sent:
  - the deployment flags are on;
  - the partner allows it and the org opts in, and the service is on the list they set;
  - two people promoted the restart for this org **on Wisp's own verified restarts**;
  - the operation is not suspended, and the device's last attempt at the same effect held, provably, more than 24 hours ago (or there was none);
  - monitoring shows the service stopped now;
  - the exposure caps leave room.
- Anything unknown, missing, stale or unreadable sends the proposal to a person as an Ask card.
- A restart counts as **held** only from evidence whose order after the restart is provable.
- A person sees what Wisp did on its own: the card, an after-action post, the morning brief, the trust report, the audit log. A person stops it by lowering the level.

**Architecture:**
- **One eligibility function** (`checkWispUnattended`, new `apps/api/src/services/wisp/unattendedEligibility.ts`) holds every rule. The decision (`attemptPolicyDecision`) and the final dispatch authorization (the Wisp restart claim) both call it **inside their transaction, under the per-operation lock** wave 2 defined.
- **No admission lift.** Assessment runs stay forced `shadow` (D1). The Wisp allowance never reads the triage agent's mode or `supervisedActionKeys`; a Wisp promotion is stored separately (D2). An old API or worker therefore refuses every policy-decided Wisp row.
- **Causal recovery.** The fix watch proves recovery with an on-demand `get_service` command sent after the attempt ended, not from monitoring rows (D3). No agent change.
- Two migrations: one nullable column (with a write guard) on `ai_agent_fix_watches`, and one widened post-kind CHECK on `wisp_thread_posts`. No new table.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands. Go agent: read only.

**Spec:** §3.4, §3.5, §3.8, §4.2, §4.3 (level 3), §4.5, §4.6, §4.7, §4.8, §5, §6 W3, §8 decisions 1, 5, 6, 8, 9, 12, §9. Wave map: Open rulings, Product defaults, Global constraints, C1, C2, C3, C6, C7, C8, C10, W03 (every item of "Left by wave 1", "Required by W02's derived guard and suspension", "Acceptance").

## Code facts this plan rests on

Read on `origin/main` at `359b255a43`. **Verified** = read at the cited line. **INFERRED** is labelled, with the step that verifies it.

**How a proposal is decided today**
- `createActionIntent` stamps every Wisp row `human_required` instead of calling the gate (`apps/api/src/services/actionIntents/intentService.ts:3275-3293`) and never triggers a policy attempt for one (`:3955-3961`). The gate returns `unattempted` only with the policy-decide flag on, tier ≥ 3, an agent run, `supervised` scope and the run's snapshot mode `act` (`:1286`, `:1294`, `:1333-1336`). A scoped intent is decidable only for `trigger_kind = 'sweep_finding'` with system-assembled `sweepAct` (`:1320-1331`, `:3949-3954`). `wispAssessment` refuses `sweepAct` alongside it (`:1766-1769`). Verified.
- `attemptPolicyDecision` (`apps/api/src/services/actionIntents/policyDecide.ts:473`): flag off degrades (`:518-523`); live mode `act` (`:582-585`); the run's `modeAtStart` `act` (`:597-600`); the key in the current `supervisedActionKeys` (`:602-605`) and in the snapshot (`:621-624`). A deterministic refusal or a cap failure degrades to a person (`:682`); anything else stays `unattempted` and throws (`:728-741`). Verified at `:580-606`; the rest from a read-only exploration pass.
- `runAuthorizeTransaction` takes `ai-exposure:<org>` (`:322`), checks the fleet cap and the day cap (`:345-356`), inserts one `ai_unattended_exposure` row for one device (`:358-370`) and CASes to `approved` with `decidedVia: 'policy'` and the kill epoch. Verified. The day cap counts the **agent's** `policy_intent` rows in the org (`apps/api/src/services/actionIntents/exposureBudget.ts:32-33`, `:110-115`), so Wisp shares it with the triage agent's policy decisions. Defaults 5 % of the fleet and 10 per day (`packages/shared/src/types/aiAgents.ts:336`, `:338`).
- Release: `checkAgentReleaseAuthority` refuses a policy-decided intent whose run was not admitted `act` (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts:365-371`) and one whose kill epoch moved (`:465-475`). Verified. The worker pauses only `kill_switch_engaged`, `grant_inactive`, `grant_ceiling_unavailable` (`apps/api/src/jobs/intentReleaseWorker.ts:279`); everything else is terminal `failed` (`:1566-1571`). Verified.
- The Wisp restart claim runs **before** revalidation: `claimWispServiceRestart` (`intentReleaseWorker.ts:1303-1346`), called at `:1528-1537`, then `revalidateApprovedIntentForRelease` at `:1557`. Verified.
- `manage_services:restart` is policy-decidable, `maxTargetCardinality: 1`, `requiresEffectPin: true` (`apps/api/src/services/actionIntents/policyDecidableKeys.ts:97-104`); no runtime code reads those two fields (exploration pass; INFERRED, Task 8 Step 1 confirms).

**Admission**
- Every assessment is admitted `shadow` with no lift (`apps/api/src/services/aiAgents/runService.ts:1567-1584`); the snapshot records `wispAssessmentAutonomy` (`:1478-1484`). Verified.

**Levels**
- `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS = ['record_only','ask']` decides six things at once: the route enum (`apps/api/src/routes/wisp.ts:203`), the service refusal (`apps/api/src/services/wisp/grants.ts:625-626`), `createActionIntent`'s level check (`intentService.ts:1771-1772`), `recordRefusedProposal`'s (`apps/api/src/services/actionIntents/closedProposal.ts:198`, `:279`), the finalizer fallback (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:307-308`) and the resolver clamp (`apps/api/src/services/wisp/assessmentAutonomy.ts:53-56`, `:74-77`). Resolver verified; the rest from the exploration pass.
- Only `refreshGrant` (`grants.ts:469`) and `createGrant` (`:379`) write a revision; `buildGrantSnapshot` takes only `unattendedReads` (`:234-253`). Raising unattended reads needs a single-use `wisp_grant` step-up grant bound to the ceiling hash (`grants.ts:262-287`; `apps/api/src/services/mfaStepUpGrant.ts:166-172`, `:752-766`). The DB guard lets the live level rise above `ask` only when the current revision's `ceiling_snapshot->>'assessmentAutonomy'` ranks at least as high (`apps/api/migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql:105-117`). Exploration pass.
- Web: the control maps every level to a radio, disabled when not selectable (`apps/web/src/components/ai/WispGrantSettingsPanel.tsx:86-117`); its test hard-codes `act_within_policy` as disabled (`WispGrantSettingsPanel.test.tsx:81-82`). The unattended-reads switch opens the step-up modal and calls `POST /grants/:id/refresh` (`apps/web/src/components/ai/useWispGrantControls.tsx:195-198`; `WispGrantStepUpModal.tsx:190-204`). Exploration pass.

**Promotion is shared with triage today**
- Authority is membership in the org row's `actAssets.supervisedActionKeys`; the trust report's Wisp `promoted` is that same membership (`apps/api/src/services/aiAgents/graduationService.ts:535-540`, verified). The one writer that adds a key is `authorizeSupervisedKey` (`apps/api/src/services/aiAgents/supervisedKeyGrant.ts:253`, verified), which checks the ordinary lane's eligibility, not Wisp's (`:338-353`). An org row can only remove keys (`apps/api/src/services/aiAgents/agentService.ts:130-140`, verified). The demoter removes the key on any agent intent's attempted failure and on `recurred` (`supervisedKeyDemote.ts:225-237`; `intentReleaseWorker.ts:625-636`; `fixWatch.ts:933-944`). Exploration pass.
- Wisp's bar is `max(promoteThreshold, sweepPromoteThreshold)` (`graduationService.ts:504-506`, verified), defaults 20 and 10.

**Suspension, the effect and the lock (wave 2)**
- `readWispOperationSuspension(orgId, opKey)` (`apps/api/src/services/wisp/operationSuspension.ts:192`); the acknowledgement takes `wisp-operation:<org>:<op>` (`:340`); the key builder (`apps/api/src/services/wisp/effectIdentity.ts:117`). A Wisp terminal write takes the same lock before its CAS (`intentReleaseWorker.ts:894-901`). Verified.
- Acknowledging needs an operation-bound step-up grant (`wisp_acknowledge_failures`, `mfaStepUpGrant.ts:193-199`). With two-factor authentication off server-wide nobody can acknowledge (PR #13012, "What a self-hoster sees").

**Verification and the overlap**
- Recovery is the second `running` row ingested after the attempt ended, more than 30 s after the first (`apps/api/src/services/wisp/serviceVerification.ts:61-82`, `:167`). Verified. The comment names the limit: `ApplyConfig` starts a new monitoring pass without waiting for the previous pass's send (`:78-82`).
- `ApplyConfig` calls `Stop` then `Start` and never compares configs (`agent/internal/monitoring/monitor.go:67-107`); `Stop` does not wait for a running pass (`:152-164`); the agent applies config whenever `monitoring_settings` is present (`agent/internal/heartbeat/heartbeat.go:3934-3942`), and the server sends it whenever the resolver returns one (`apps/api/src/routes/agents/heartbeat.ts:3214`, `:3345-3347`). **INFERRED:** passes may overlap on every heartbeat, not only on a real config change. Task 6 Step 1 verifies.
- A check result carries no observation time, sequence or pass id (`agent/internal/monitoring/types.go:47-56`); the server stores ingestion time only (`apps/api/src/db/schema/serviceProcessMonitoring.ts:22`).
- **An on-demand single-service read exists.** The agent handles `get_service` (`agent/internal/remote/tools/types.go:25`; `agent/internal/heartbeat/handlers.go:25`; `GetService`, `agent/internal/remote/tools/services.go:77-93`, since `6a1689e499`, 2026-02-07). The API already sends it (`CommandTypes.GET_SERVICE`, `apps/api/src/services/commandTypes.ts:22`; `apps/api/src/routes/systemTools/services.ts:167-178` with `mapServiceFromAgent`). A system caller dispatches through `executeCommandWithSystemPrecheck` (`apps/api/src/services/commandQueue.ts:2082`). Verified for the API lines; agent lines from the exploration pass.
- The Wisp phase one records recovery from a row (`apps/api/src/services/aiAgents/fixWatch.ts:681-699`). Verified. `FIX_HOLD_MINUTES = 60`, `RECOVERY_TIMEOUT_HOURS = 24` (`:74-75`). The watch row has one Wisp-relevant export classification today (`apps/api/src/services/tenantExportPolicyRegistry.ts:94`).

**Merge and move**
- `action_intents`, `ai_agent_fix_watches`, `ai_agent_graduation` and `ai_agent_op_evidence` are `leave-for-erasure` on an org merge (`apps/api/src/services/orgMergeRegistry.ts:283`, `:366`, `:374`, `:381`); the merge job enqueues the loser's erasure right after (`apps/api/src/services/orgMerge.ts:27-28`). `org_merge_events` keeps `survivor_org_id` and `created_at` (`apps/api/src/db/schema/orgs.ts:431-440`). Verified. `action_intents_scope_device_idx` indexes `scope_device_id` across orgs (`apps/api/migrations/2026-09-23-ai-agents-scheduled-sweeps.sql:96`). Verified.

**Posts, standing instructions, kill**
- Thread post kinds: `WISP_TIMELINE_POST_KINDS` (`packages/shared/src/types/wispTimeline.ts:18`); the CHECK was last widened by `2027-01-22-230500-wisp-thread-posts-nudge-resolved.sql:16-17` (plain drop-then-add). Posts are unique per `(thread_id, dedupe_key)` (`apps/api/src/db/schema/wispThreadPosts.ts:60`, `:78`). No after-action post exists. Verified.
- At release a standing-instruction warning is ignored "because a human has already decided the card" (`apps/api/src/services/wisp/standingInstructionRelease.ts:12-13`); the finalizer refuses on `refuse` and on a throw and keeps a `warn` as text on the card (`assessmentFinalizer.ts:427-444`). Verified.
- The kill state is one global row; a read failure is `{ killed: true, epoch: -1 }` (`apps/api/src/services/aiKillState.ts:133`, `:143-146`). Exploration pass.

## Entry conditions

The wave may not start until each of these is on `main`.

| # | Condition | Issue / PR | State at `359b255a43` |
|---|---|---|---|
| E1 | Wave 2: effect guard, disposition, verification, suspension, trust report | PR #13012 | on `main` |
| E2 | A person can stop a queued or running agent run; disabling an agent and the kill switch end in-flight runs. W03 consumes a stopped-run predicate at decision and dispatch (it names it when #12951 lands; Task 7 Step 1). W03 does not design the stop. | #12951 | open |
| E3 | One busy profile cannot use up the triage agent's daily budget: assessments keep a share under alert bursts | #12950 | open |
| E4 | An outcome eval for the prompt that makes a Wisp assessment propose a fix (`propose_action`), run on the production prompt builder (scope comment on #12952, 2026-12-01) | #12952 | open |
| E5 | "Max devices per run" states the limits that apply | #12955 (PR #12982) | on `main` |
| E6 | Owner rulings that block start: **none** (see "Needs the owner") | — | — |

Not entry conditions: #12966 (other origins), #13017 (`remediate_vulnerability` is not the pilot), #13014 (Linux unit suffix; the API sends the bare name on Linux, which the agent's `.service` append handles).

## Final review requirements (R1–R18)

| # | Requirement | Task | Failing test |
|---|---|---|---|
| R1 | A level that is not built or not switched on is unselectable and never stored: `act_within_policy` is refused (400) while `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` is off; `full_auto` is always refused; a stored value above the built list is clamped by the resolver (`not_built`) | 1, 3, 4 | `wispGrantsAssessmentAutonomy.integration` › "act_within_policy is refused while the flag is off", "full_auto is refused"; `assessmentAutonomy.test` › "a stored full_auto is clamped" |
| R2 | Only the grantor raises the level, from an interactive session, with a `wisp_grant` step-up that proves a factor; the ai_agent principal and the finalizer never write it; lowering is a plain PATCH and immediate | 4 | `wispGrantsAssessmentAutonomy.integration` › "raising without a step-up grant is refused", "a personal API key cannot raise", "a partner admin who is not the grantor cannot raise"; `wispLevelWriters.contract.test` (static) |
| R3 | Triage evidence and a triage promotion never arm Wisp; a Wisp promotion never adds a key to `supervisedActionKeys` | 5 | `wispPromotion.integration` › "a key promoted for triage does not let Wisp act", "a Wisp promotion leaves supervisedActionKeys unchanged" |
| R4 | Wisp promotion is four-eyes, counts only Wisp verdicts with causal proof, and an org row cannot add a Wisp promotion directly | 5 | `wispPromotion.integration` › "W02 held verdicts without a probe do not count", "an org PATCH cannot add a Wisp promotion", "one person cannot promote" |
| R5 | Every unattended decision and the final dispatch authorization run one eligibility function inside their transaction under `wisp-operation:<org>:<op>`, re-reading every term | 7, 8, 9 | `wispUnattendedEligibility.integration` (`it.each` over every refusal in D5, at both phases) |
| R6 | A failure, a verdict or an acknowledgement committed while a decision or dispatch waits on the lock is seen by it | 11 | `wispUnattendedRaces.integration` › "a failure committed during a decision sends it to a person", "a failure committed during a dispatch withdraws it" |
| R7 | Recovery, and so `held`, needs a `get_service` answer requested after the attempt ended; rows alone never record recovery; an agent without `get_service` never reaches `held` | 6 | `wispFixWatch.integration` › "two passes ingested after the command do not record recovery", "a Running probe answer records recovery with its command id", "an agent that cannot answer get_service ends unknown" |
| R8 | An unattended retry only after a causal `held` older than 24 hours; an unresolved newest attempt (indeterminate, no watch, pending, overdue, `unknown`, `held` without probe) keeps it with a person; a later not-dispatched attempt does not clear that | 7 | `wispUnattendedEligibility.integration` › the `effect_*` cases |
| R9 | Exposure: one device per action; one unattended Wisp attempt per device per 24 hours; the org's fleet and day caps; an overflow becomes a card | 8 | `wispUnattendedDecide.integration` › "a second service on the same device within 24 h is a card", "day cap reached is a card" |
| R10 | A fault at decision is never a silent drop: any refusal or read fault in the Wisp branch degrades the proposal to a person | 8 | `wispUnattendedDecide.integration` › "a suspension read that throws degrades to a card" |
| R11 | With `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` off, every Wisp row is `human_required` and the Wisp branch reads nothing else | 8 | `policyDecide.wispFlagOff.test.ts` |
| R12 | Assessment runs stay `shadow` at every level; a policy-decided Wisp row is refused by every non-Wisp decide or release branch (so an old instance fails closed) | 8, 9 | `runService.assessment.test` › "assessment runs stay shadow at act_within_policy"; `agentReleaseAuthority.test` › "a policy-decided Wisp row without the Wisp branch is refused" |
| R13 | Only `manage_services:restart`, Tier 3, `supervised`, one device, scope device = argument, service on the effective list, standing instructions silent; anything else at `act_within_policy` is a card | 7, 8 | `wispUnattendedDecide.integration` › `it.each` other operations and a standing `warn` → card |
| R14 | A term lowered between decision and dispatch ends the attempt `failed`/`not_dispatched` with `wisp_unattended_withdrawn`; nothing is sent; the card says why | 9, 10 | `wispUnattendedRelease.integration` › "a grant lowered while work is queued", "a revocation racing a policy decision", "a target swapped between proposal and release" |
| R15 | The audit never shows a policy decision as a person's; it names agent, grantor, revision, run, level and reason, subject, policy digest, reservation and outcome | 8, 10 | `wispUnattendedAudit.integration` |
| R16 | A device moved in from another org carries its unresolved history; an org that survived a merge after the promotion gets no unattended action until a person re-promotes; no merge or move is blocked | 7 | `wispUnattendedEligibility.integration` › "moved device with an unresolved attempt", "merged since promotion"; the `orgMerge*` suites unchanged |
| R17 | One after-action post per unattended attempt at its final outcome, and a brief section | 10 | `wispActionReport.integration` › "exactly one post per attempt", "a replayed verdict posts nothing" |
| R18 | The causal-proof column is written once, in system scope, only with the move to `watching` | 2 | `fixWatchRecoveryProbe.integration` › "org scope cannot set it", "it cannot change once set" |

## Decisions

### D1. No admission lift: assessments stay `shadow`

The spec (§4.3, level 3) and the wave map (W03 scope) say the forced-shadow arm is lifted when the admission terms allow acting. This plan does not lift it.
- **Why.** `modeAtStart = 'act'` is what three generic checks read (`intentService.ts:1335`, `policyDecide.ts:597`, `agentReleaseAuthority.ts:365`), and it also changes the run's guardrail tool gate (`runService.ts:1535-1539`). A Wisp-specific branch that never reads the mode keeps the model's run exactly as today, keeps alert triage's mode out of Wisp's decision (§8 decision 8), and makes every pre-W03 decide and release path refuse a policy-decided Wisp row.
- **Alternative:** lift the mode at admission as the spec says. Rejected: wider effect, and an old worker would then see `act`.
- Spec §4.3 and the wave map's W03 scope are edited in this branch. Owner: not needed (more conservative, same visible behaviour).

### D2. A Wisp promotion is its own record

- `actAssets.wispPromotedOps: Array<{ opKey: string; promotedAt: string }>` on the **org** row of the org's triage agent (jsonb; no migration). Effective value: the org row's list; a partner row's value is refused by the validator.
- Written only by the four-eyes promotion with `lane: 'wisp'` (`POST /ai/agents/graduation/promote`, `authorizeSupervisedKey`), whose eligibility is the Wisp lane's (`firstAssessmentBlockedReason === null` over causal verdicts only, D3). Removed by the demoter on a Wisp adverse attempt or `did_not_hold`, and by an operator revoke with `lane: 'wisp'`. An org PATCH can remove an entry, never add one (mirror `assertOrgRowSupervisedKeysGrantOnly`, `agentService.ts:130-140`).
- **Why.** Promotion authority is `supervisedActionKeys` membership, shared with triage (`graduationService.ts:539`). Reusing it would let triage evidence arm Wisp (§8 decision 6) and a Wisp promotion arm triage in an org whose triage agent is in `act` mode.
- **Alternative:** a lane column on `ai_agent_graduation` (a migration and a unique-key change on a shared table). Rejected as larger.
- Owner: not needed.

### D3. Causal recovery by an on-demand read; no agent change

- Phase one of a Wisp watch no longer records recovery from monitoring rows. It sends `get_service` for the canonical name (`executeCommandWithSystemPrecheck`, 30 s), **after** the attempt's terminal transition C. The agent runs it after the restart returned, so its answer is observed after the restart by construction.
- `Running` (mapped by `mapServiceFromAgent`) records recovery: `recovery_observed_at = clock_timestamp()` in the phase transaction (after the answer, so later than the observation), `due_at` from it, and the probe's command id in the new column `ai_agent_fix_watches.recovery_probe_command_id`. Anything else (no answer, an error, an unknown command, `Stopped`, another status) records nothing this tick.
- At most `WISP_RECOVERY_PROBE_MAX_ATTEMPTS = 12` probes per watch (one per phase-one tick, about an hour); after that the watch waits for its deadline and ends `unknown`.
- Phase two, self-recovery, the retention proof and the zone check are unchanged (`serviceVerification.ts`). A `stopped` row ingested in `(recovery, due_at]` is still `did_not_hold`; a pre-restart observation ingested that late can only make the verdict more adverse, never `held`.
- **What counts for Wisp.** Wisp-lane graduation counts and the retry rule (D5) accept `held` only when the watch has `recovery_probe_command_id`. A W02 verdict (rows only) stays on the card and in the trust report, and counts for nothing here.
- **Older agents.** An agent built before `get_service` (2026-02-07) never answers: no recovery, `unknown`, no Wisp credit, no unattended retry. Nothing ships on the agent's release cycle; no version gate is needed because the absence fails closed.
- **Alternatives:** (a) the agent stamps a pass sequence and echoes it in the command result: an agent release, two new columns and a version gate; (b) the agent stamps observation time: clock comparisons across a restart. Both rejected as larger.
- Owner: before switch-on only, to accept that the Wisp-lane count starts from zero at W03 (W02 verdicts do not count). Recommended: accept.

### D4. An agent-reported timeout stays a dispatched failure

- Wave 2 stores an agent `timeout` as `failed` at ingest; it reads as `dispatched`, adverse (wave map C7 "Disposition"). For unattended action this **suspends the operation for the org and removes the Wisp promotion** until a person acknowledges and re-promotes.
- **Why keep it:** nobody knows whether the restart happened or what state it left; a person should look before Wisp acts on that operation again. **Cost:** a slow-starting service suspends the pilot. The canary measures it (Task 12 Step 6).
- Owner: before switch-on only.

### D5. The eligibility rule (one function, both phases)

`checkWispUnattended({ intent, phase: 'decide' | 'dispatch', sample }, db)` → `{ ok: true; reason: string } | { ok: false; refusal: WispUnattendedRefusal }`. Called with the operation lock held. Every input is read in the caller's transaction; a throw propagates (D9). Refusals (`WISP_UNATTENDED_REFUSALS`, shared):

| Refusal | Fails when |
|---|---|
| `flag_off` | `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` or `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` is off (read first; nothing else is read) |
| `not_pilot` | op key ≠ `manage_services:restart`, tier ≠ 3, scope ≠ `supervised`, no scope device, or `arguments.deviceId` ≠ scope device |
| `level_below` | `resolveAssessmentAutonomy` with W03's terms (C2) is below `act_within_policy`: live grant level, revision max, the run's admitted level, the effective policy, the flags, the operation |
| `grant_inactive` | the grant is not active or has expired (`readLiveAssessmentAutonomy` already reads both) |
| `policy_not_allowed` | effective `wispActAllowed` is false (partner allows **and** org opts in, C6) |
| `service_not_listed` | the canonical service name is not in the effective `wispRestartServiceNames`, compared by the device's name rule (`wispServiceNamesMatch`) |
| `not_promoted` | no `wispPromotedOps` entry for the op key |
| `merged_since_promotion` | an `org_merge_events` row with `survivor_org_id = org` is newer than the entry's `promotedAt` |
| `suspended` | `readWispOperationSuspension(org, opKey)` returns any attempt |
| `effect_unresolved` | the newest earlier Wisp attempt of the same effect key on the same device **in any org** that may have been dispatched (`wisp_dispatch` `dispatched`/`indeterminate`, or the C7 NULL rule) is anything but `held` with `recovery_probe_command_id`: failed (acknowledged or not), no watch, a pending or overdue watch, `unknown`, `did_not_hold`, or `held` from rows only. A person-approved attempt that holds is what clears it. |
| `effect_repeat_24h` | that attempt is `held` with proof but ended less than 24 hours ago (`status_changed_at`) |
| `service_not_observed_down` | the newest service sample is not `stopped`, was restarted by the agent's monitor, or was ingested more than `WISP_UNATTENDED_FRESHNESS_SECONDS = 600` before the read |
| `standing_instruction` | `evaluateStandingInstructions` returns `warn` or `refuse` for the grant's live ceiling |
| `run_stopped` | the requesting run was stopped (E2's predicate) |
| `killed` | the kill state reads killed (and, at dispatch, its epoch differs from `policy_kill_epoch`) |

- **Device history across orgs** (`effect_*`): read by `scope_device_id` (`action_intents_scope_device_idx`) under system context, so a device moved in from another org carries its unresolved attempts while that org's rows exist (R16).
- **Merge** (`merged_since_promotion`): a merge erases the loser's history soon after (`orgMerge.ts:27-28`), so nothing can be carried; instead every Wisp promotion older than the merge stops counting until two people promote again. Read-only: no merge step changes, and no merge is blocked (wave map R11).
- Owner: before switch-on only, for the two defaults `WISP_UNATTENDED_FRESHNESS_SECONDS = 600` and "one unattended attempt per device per 24 hours" (D6).

### D6. Exposure

- Inside `runAuthorizeTransaction`, after the operation lock and `checkWispUnattended`, the existing `ai-exposure:<org>` lock, fleet cap and day cap apply unchanged (the day cap is shared with the triage agent's policy decisions, `exposureBudget.ts:32-33`).
- **New for Wisp rows:** a device with any `ai_unattended_exposure` row in the last 24 hours → `device_daily_cap` (degrade to a card).
- One device per action is already structural: `deviceArgs` resolve to exactly one device (C5) and the reservation names it.
- A partner may raise the fleet and day caps through the existing limits and may not remove them (validator bounds unchanged). The per-device rule is a constant.
- **Lock order:** `wisp-operation:` before `ai-exposure:`. Task 8 Step 1 checks that no path takes them the other way round.

### D7. Selecting the level

- Selectable levels are decided by the server: the grant DTO gains `assessmentAutonomySelectable: AssessmentAutonomyLevel[]` = `['record_only', 'ask']` plus `'act_within_policy'` when `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` is on. `full_auto` never.
- Raising to `act_within_policy` is one call: `POST /wisp/grants/:id/refresh { stepUpGrantId, assessmentAutonomy: 'act_within_policy' }`. It writes a revision whose `ceiling_snapshot.assessmentAutonomy` is `act_within_policy` (folded into the ceiling hash the step-up grant is bound to) and sets the live column in the same transaction. Grantor only; `requireInteractiveSession()`; a factor-proven `wisp_grant` grant.
- Lowering (`PATCH /settings` to `ask` or `record_only`) needs no step-up and takes effect at the next decision and the next dispatch (R14).
- Whether the org allows it is not checked at selection: a partner-wide grant spans orgs, and the resolver applies the policy per org at each decision.
- Owner: not needed (spec §4.2, product default "only the grantor").

### D8. Where a person sees the effective state

- Spec §4.8 puts "the effective level per operation and which term limits it" in the grant settings panel. The effective state depends on the org (policy, promotion, suspension, merge), and a grant can span orgs. This plan shows it **per org in the trust report row** of the pilot operation (`unattended: { available; blockedBy; promotedAt; serviceNames }`) beside a "Request promotion" four-eyes action, and the grant panel links there with one sentence.
- Owner: before switch-on only (a UX placement). Spec §4.8 is edited in this branch.

### D9. Faults

- At decision, any refusal **or throw** inside the Wisp branch degrades the intent to a person (`degradeToHumanRequired`), unlike the generic branch's transient retry (`policyDecide.ts:728-741`): an `unattempted` Wisp row with no card is a proposal nobody sees. If the degrade write itself fails, the job retries as today.
- At dispatch, a refusal ends the attempt `failed`, `not_dispatched`, `error_code = 'wisp_unattended_withdrawn'`, `details.refusal`; a throw rolls back the claim (wave 2's rule) and the job retries.
- A withdrawn attempt does not hold the effect (it ended without dispatch), so the next assessment proposes it again, as a card or unattended, by the rules at that moment (C2's release row).

### D10. After-action, brief, audit

- **Post:** kind `action_report` (new), one per policy-decided Wisp attempt, `dedupe_key = 'wisp-action-report:<intentId>'`, on the grant's thread for the org, written after the attempt's **final** outcome: the verdict stamp for a watched attempt, else the terminal transition. Text: "Wisp restarted <service> on <device> without asking (Act within policy). <outcome sentence>." Person-approved attempts get no post (their card already speaks).
- **Brief:** a section "Done without you" listing the last 24 hours of policy-decided Wisp attempts with their outcome.
- **Audit:** the policy authorization audit for a Wisp row carries `agentId`, `grantId`, `grantorUserId`, `grantRevisionId`, `runId`, `level`, `levelReason`, `subject`, `policySnapshotDigest`, `reservationId`; a new event `wisp.unattended.outcome` at the final outcome carries the disposition and verdict. Neither has a user actor.
- Owner: before switch-on only (wording).

### D11. Nobody can acknowledge (two-factor off server-wide)

- An operation suspended in such a deployment stays suspended: no unattended action for it; Ask cards continue; the trust report says why (W02 already renders "needs a second factor").
- Selecting `act_within_policy` itself needs a factor-proven `wisp_grant` step-up (D7), so such a deployment cannot raise a grant to it in the first place (Task 4 Step 1 verifies there is no password-only road).
- **Alternative:** allow a password re-authentication to acknowledge when two-factor is off server-wide. Rejected: an unattended action's brake should not be weaker than the switch that armed it.
- Owner: before switch-on only.

### D12. Decision quality gate (#12952)

- The spec requires the eval before W3 (§9) and gives no score. Default gate for the **canary on our own tenant**: the eval exists, runs the production assessment prompt builder at the deployed commit, and its report is attached to the switch-on record.
- Gate for **any customer tenant** (W04 and after): zero proposed restarts on the eval's "should not propose" fixtures, and no drop against the previous model or prompt. The owner sets the threshold.
- Owner: before switch-on for customers.

### D13. The policy-decide flag is global

- `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` also gates the triage agent's policy decisions in every org. If it is off in a region, turning it on for the Wisp canary also lets every triage agent in `act` mode with non-empty `supervisedActionKeys` act unattended.
- Default: keep both flags required (spec §9). Before switch-on, run Task 12 Step 6's query; if any org other than ours would be armed, the owner decides.
- Owner: before switch-on only.

## Needs the owner

None blocks the start of the wave. Each blocks only switching it on:

| # | Question | Default |
|---|---|---|
| D3 | Accept that Wisp's promotion count starts at W03 (wave 2 verdicts without causal proof do not count)? | yes |
| D4 | Keep an agent-reported timeout as a dispatched failure (suspends and demotes)? | yes |
| D5/D6 | Freshness 10 minutes for unattended; one unattended attempt per device per 24 hours? | yes |
| D8 | Effective state per org in the trust report rather than the grant panel? | yes |
| D10 | After-action wording; no post for person-approved attempts? | as written |
| D11 | With two-factor off server-wide, suspensions cannot be acknowledged and the level cannot be raised? | yes |
| D12 | The eval threshold for customer tenants | owner sets |
| D13 | The global policy-decide flag, if off in a region | owner decides per query result |

## Defaults taken (owner may change)

| Default | Alternative | Task it would change |
|---|---|---|
| A standing-instruction `warn` sends a level-3 proposal to a person (spec §3.8; the wave map had it in W05 only) | ignore `warn` at level 3 | 7 |
| Unattended needs a stopped sample ingested within 10 minutes | wave 2's 30 minutes | 7 |
| One unattended Wisp attempt per device per 24 hours | per device per service only | 8 |
| A merge makes older Wisp promotions stop counting | carry per-device restrictions in a new table | 7 |
| 12 probes per watch | probe until the deadline | 6 |

Open rulings 1 and 2 (wave map) do not change this wave: a refused or Record-only row is never decided.

## Global Constraints

- **Flags.** `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` (new, `apps/api/src/config/env.ts`, read at call time like `policyDecideEnabled()` at `:112`, default off) **and** `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`. With either off, every Wisp proposal is decided exactly as today, byte for byte (R11). The one change that ships live with the flags off is D3's causal recovery for every Wisp restart verification.
- **The model never accepts, targets or raises.** The assessment's tool surface and `shadow` start are unchanged (R12). `manage_ai_agents` stays denied to the `ai_agent` principal; the red-team contract gains the Wisp lane promotion.
- **A fault is never a silent drop** (D9). **Database time** for every boundary; no JavaScript `Date` decides freshness, the 24-hour rules or the merge rule.
- **Single-intent transactions**; the decision and the dispatch authorization each hold one intent's operation lock, then (decision) the org exposure lock.
- **Migrations:** two files named after `2027-02-02-130200-action-intents-wisp-idx.sql` (the newest on `origin/main` at plan time): `2027-02-02-140000-ai-agent-fix-watches-recovery-probe.sql`, `2027-02-02-140100-wisp-thread-posts-action-report.sql`. Idempotent; `SELECT set_config('breeze.scope', 'system', true);` first; `SET LOCAL lock_timeout = '5s'`; no inner `BEGIN`/`COMMIT`; triggers `DROP TRIGGER IF EXISTS` then `CREATE`. No CHECK on a hot table is added; no index is needed (`action_intents_scope_device_idx`, `ai_agent_fix_watches_intent_uq` and `ai_unattended_exposure_org_reserved_idx` serve the reads). Re-check the newest migration at session start and in Task 12 Step 1; rename only your own unshipped file.
- **Tenancy:** no new table. `ai_agent_fix_watches.recovery_probe_command_id` (uuid) → export `included`. `wisp_thread_posts` gains a kind value only. `actAssets` keys live in existing jsonb. No cascade, merge, device or ticket list changes.
- **Settings rule 9** (the PR touches `WispGrantSettingsPanel` and the AI-agent policy editor): home: the grant panel for the level, the AI-agent policy for `wispActAllowed` and `wispRestartServiceNames`; level: per grant, capped by partner → org policy; resolver: `resolveAssessmentAutonomy`; places "how much may Wisp do unattended" is configured: before 2, after 2 (spec §5).
- **Tests:** red first; `cd apps/api && npx vitest run <path>`; integration `pnpm test-stack up` then `npx vitest run --config vitest.integration.config.ts <path>`; never `pnpm --filter <pkg> test -- --run <path>`; check the reported file count. Rejections that surface at commit are asserted outside the transaction helper.
- **Typecheck:** `NODE_OPTIONS=--max-old-space-size=12288`; read tsc's exit code; never pipe it to `tail`.
- **CI registries:** every part runs `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`; file-reading tests go in `.github/scripts/unit-always-tests.txt`; new integration files are checked against `.github/scripts/integration-suites.txt`; new `apps/api/src/services` files are classified in `parkedFanout.contract.test.ts`; new `action_intents` writers in `actionIntentStatusWriters.contract.test.ts`.
- **Web:** `runAction` for every mutation; a parser and a parser test per new wire field; every new `en` key in all 8 locales; `data-testid` on every control; text for a person, never an op key, uuid or `_` code.
- **Public repo:** no hostnames, tenant names or people's names in code, tests, docs or PR text.

## Review Focus (each pinned by a failing test and a mutation control)

1. A failure commits while a decision waits on the operation lock → the decision goes to a person (R6).
2. A grant lowered between decision and dispatch → nothing sent, `wisp_unattended_withdrawn` (R14).
3. Two monitoring passes, both observed before the restart, both ingested after it → no recovery (R7).
4. A triage promotion of the restart key → Wisp still asks (R3).
5. The newest prior attempt `held` by rows only (W02) → a person (R8).
6. A device moved in with an unresolved attempt → a person (R16).
7. The flag off → the Wisp branch reads nothing (R11).
8. An old (pre-W03) release path given a policy-decided Wisp row → refuses it (R12).
9. A read fault at decision → a card, never a stuck `unattempted` row (R10).
10. Two decisions for two services on one device within 24 hours → the second is a card (R9).

## Execution split and parallelism

Wave 2's two parts could not pass CI alone (a shared constant extended by the API part was iterated by a web test, and the web part needed the API's shared files). **This wave plans one PR from the start:** two sessions in parallel, each on its own branch from `main`; the web session merges into the API branch at the end (Task 17), and one PR goes up from the API branch. Neither branch opens a PR alone.

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **W03a — API** | `feature/12956-wisp-autonomy-ladder/wave-12971` | 1–12 | `packages/shared/src/**`; both migrations; every `apps/api/**` path in Tasks 2–11; the route-captured fixtures `apps/web/src/lib/__fixtures__/wispTrust/**` (regenerated by Task 10's integration test; W03b reads them and never edits them) |
| **W03b — web** | `feature/12956-wisp-autonomy-ladder/wave-12971-web` | 13–17 | `apps/web/src/components/ai/WispGrantSettingsPanel.tsx`, `useWispGrantControls.tsx`, `WispGrantStepUpModal.tsx`, `WispConcernsPanel.tsx`; `apps/web/src/components/aiAgents/WispTrustSection.tsx`; `apps/web/src/components/settings/aiAgents/steps/SafetyStep.tsx`, `agentDraft.ts`; `apps/web/src/lib/{wispGrant,wispTrustReport,wispConcernProposal}.ts` and tests; `apps/web/src/locales/*/{ai,settings}.json` |

- **Shared files.** W03a writes `packages/shared/src/types/{wispAutonomy,wispTrust,wispTimeline,aiAgents,index}.ts` and `packages/shared/src/validators/aiAgents.ts` in group A and pushes. W03b copies them verbatim after group A, re-copies after any later change, and checks `git diff <W03a head> -- packages/shared` is empty before Task 17.
- **Locale keys:** all owned by W03b (Tasks 15, 16); W03a adds none.
- **No agent (Go) part** (D3).
- **Start:** both after E1–E5 are on `main`. W03b's W-A needs W03a group A. **Merge order:** one PR, one release.

**PARALLEL GROUPS** (a migration task never shares a group with a task running integration suites):

W03a:

| Group | Tasks | Why disjoint |
|---|---|---|
| A | 1 ∥ 2 | shared types and validators / the two migration files and `aiAgentFixWatches.ts`, `wispThreadPosts.ts`, `tenantExportPolicyRegistry.ts`. **Push.** |
| B | 3 ∥ 6 | `assessmentAutonomy.ts`, `effectivePolicy.ts`, `config/env.ts` / `fixWatch.ts`, `serviceVerification.ts`, new `wisp/serviceProbe.ts` |
| C | 4 ∥ 5 | `grants.ts`, `routes/wisp.ts`, `grantAuthority.ts` / `supervisedKeyGrant.ts`, `supervisedKeyDemote.ts`, `graduationService.ts`, `agentService.ts`, `routes/aiAgents.ts` (promote and revoke only) |
| D | 7 alone | new `wisp/unattendedEligibility.ts` (needs B and C) |
| E | 8 ∥ 9 | `assessmentFinalizer.ts`, `intentService.ts`, `closedProposal.ts`, `policyDecide.ts`, `exposureBudget.ts` / `intentReleaseWorker.ts`, `agentReleaseAuthority.ts` |
| F | 10 ∥ 11 | `concerns.ts`, `trustReport.ts`, `brief.ts`, new `wisp/actionReport.ts`, `routes/aiAgentWispTrust.ts` / new race suite only |
| G | 12 alone | — |

W03b: W-A 13 ∥ 14; W-B 15; W-C 16; W-D 17.

**Smaller model (Sonnet, Opus reviewer):** 2 (migration text, after Opus writes the guard's rules), 14 (policy editor fields), 16 (locale fan-out). Everything else Opus.

**PR body:** the closing line for sub-issue 12971, `Part of #12956`, Merge Danger and rollout (Task 12 Step 7), migrations and locks, the settings rule 9 block, the verify-first findings, the switch-on queries. No closing line for 12956.

---

### Task 1: Shared vocabulary

**Serves:** R1, R5, R14, R17. **Files:** `packages/shared/src/types/wispAutonomy.ts`, `wispTrust.ts`, `wispTimeline.ts`, `aiAgents.ts`, `index.ts`; `packages/shared/src/validators/aiAgents.ts`; tests beside each.

- `ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy'] as const`, `BuiltAssessmentAutonomyLevel`, `isBuiltAssessmentAutonomyLevel`. `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` keeps `['record_only', 'ask']` and now means "selectable with no step-up and no flag".
- `WISP_UNATTENDED_REFUSALS` (D5 plus `device_daily_cap`), `WispUnattendedRefusal`; `WISP_UNATTENDED_WITHDRAWN_ERROR_CODE = 'wisp_unattended_withdrawn'`.
- `WispNotRunReason` gains `'withdrawn'`; `deriveConcernProposalState` maps `failed` + `wisp_unattended_withdrawn` to `not_run` (`packages/shared/src/types/wispAutonomy.ts:234`).
- `WISP_TIMELINE_POST_KINDS` gains `'action_report'`.
- `AiAgentActAssets` gains `wispActAllowed?: boolean`, `wispRestartServiceNames?: string[]`, `wispPromotedOps?: Array<{ opKey: string; promotedAt: string }>`; the validator: names trimmed 1..255, at most 50; promoted ops at most 50, op key `TOOL_REF`, `promotedAt` ISO; a partner row with `wispPromotedOps` is refused (`packages/shared/src/validators/aiAgents.ts:267-278`).
- `WispTrustOperationRow.unattended: { available: boolean; blockedBy: WispUnattendedRefusal | null; promotedAt: string | null; serviceNames: string[] } | null` (non-null for the pilot op only); `WispGrantDto.assessmentAutonomySelectable`.

- [ ] Tests (built list; selectable list unchanged; the withdrawn mapping; the validator refusals; a partner row with promoted ops) → FAIL → implement → PASS. **Mutation control:** add `act_within_policy` to the selectable list → "selectable list unchanged" red. Commit (group A, **push**).

---

### Task 2: Migrations — the causal-proof column and the post kind (R18)

**Serves:** R7, R17, R18. **Files:** the two migrations; `apps/api/src/db/schema/aiAgentFixWatches.ts`; `apps/api/src/db/schema/wispThreadPosts.ts` (type only); `tenantExportPolicyRegistry.ts:94` (`recovery_probe_command_id` → `included`); `services/wisp/threadPostKinds.contract.test.ts`; new `fixWatchRecoveryProbe.integration.test.ts`.

- `140000`: `ALTER TABLE ai_agent_fix_watches ADD COLUMN IF NOT EXISTS recovery_probe_command_id uuid` (nullable, no default, no FK: a historical copy, like `wisp_ack_by_user_id`). `ai_agent_fix_watches_recovery_probe_guard()` BEFORE INSERT OR UPDATE: the column is NULL at insert; it may be set once, only when `public.breeze_current_scope() = 'system'`, only in the statement that moves `state` from `pending` to `watching`; any other change raises `ai_agent_fix_watches: recovery probe is write-once`.
- `140100`: `wisp_thread_posts_kind_chk` dropped and re-added with the last committed list plus `'action_report'` (precedent `2027-01-22-230500-…sql:16-17`; the table is not on the hot list).
- [ ] **Step 1: Verify first.** Read `ai_agent_fix_watches`' existing triggers and policies (search `ai_agent_fix_watches` in `apps/api/migrations/`). If a guard already restricts updates to system scope, extend it instead of adding a trigger, and say so in the PR.
- [ ] **Step 2: Failing tests** (`fixWatchRecoveryProbe.integration`, as `breeze_app`): "set at insert" → refused; "org scope cannot set it"; "set without moving to watching" → refused; "set with the move in system scope" → accepted; "it cannot change once set"; "cleared" → refused; each file re-runs as a no-op; `threadPostKinds.contract` lists `action_report`.
- [ ] **Step 3–4:** FAIL → implement → PASS with `tenant-export-policy.integration`, `tenantExportErasureRoundtrip.integration`, `migrationRlsScope`, `autoMigrate`, `pnpm db:check-drift`.

**Mutation controls:** drop the scope check → "org scope" red; drop the state-move condition → "without moving" red. Commit (group A): `feat(api): a write-once causal proof on Wisp fix watches, and the action report post kind (#12956)`.

---

### Task 3: Resolver terms, flags and the policy fields (C2, C6)

**Serves:** R1, R5, R12. **Files:** `apps/api/src/services/wisp/assessmentAutonomy.ts`; `apps/api/src/services/aiAgents/effectivePolicy.ts` (`mergeAgentPolicies`, `:146`; fast path `:151-200`; `actAssets` merge `:308-314`); `apps/api/src/config/env.ts`; tests.

- `AssessmentAutonomyTerms` gains `policy: { wispActAllowed: boolean }` (the effective value, at admission too), `flags: { assessmentAct: boolean; policyDecide: boolean }`, `operation: { eligible: boolean; reason: string | null } | null` (null at admission; `eligible` = pilot op and promoted and not merged-since-promotion and not suspended). Each lowers the level to at most `ask` when false. Tie order: `admission`, `grant_live`, `grant_revision`, `agent_policy`, `rollout_flag`, `operation`, `not_built`.
- `HIGHEST_BUILT` reads `ASSESSMENT_AUTONOMY_BUILT_LEVELS`. With the flag off, `rollout_flag` limits first, so the clamp to `act_within_policy` is reached only with the flag on.
- `wispAssessmentActEnabled()` beside `policyDecideEnabled()`.
- `mergeAgentPolicies`: `wispActAllowed = partner === true && org === true`; `wispRestartServiceNames = intersect(partner, org)` (exact strings after trim), `[]` when either is absent; `wispPromotedOps` = the org row's list. In the no-org-row fast path all three are `false`/`[]`/`[]`. Never the org-row-only rule (`effectivePolicy.ts:280-286`).
- [ ] Tests: "flag off limits at rollout_flag"; "partner allows, org silent → not allowed"; "org opts in, partner silent → not allowed"; "both → allowed"; "names intersect"; "fast path → none"; "a stored full_auto is clamped" (R1); "operation null at admission does not limit". **Mutation controls:** OR instead of AND → "org opts in, partner silent" red; drop the flag term → "flag off" red. Commit (group B).

---

### Task 4: Selecting and lowering the level (D7)

**Serves:** R1, R2. **Files:** `apps/api/src/services/wisp/grants.ts` (`refreshGrant` `:469`, `buildGrantSnapshot` `:234-253`, `updateGrantSettings` `:588`); `apps/api/src/routes/wisp.ts` (`refreshBody` `:193`, `settingsBody` `:196-209`, refresh `:270`, settings `:331`); `grantAuthority.ts` (ceiling hash; `wispCeilingSnapshotSchema`); `closedProposal.ts`, `assessmentFinalizer.ts:307-308` and `intentService.ts:1771-1772` move to the built list; tests; new `apps/api/src/__tests__/wispLevelWriters.contract.test.ts` (static: the only writers of `wisp_grants.assessment_autonomy` are `updateGrantSettings` and `refreshGrant`).

- `refreshBody` gains `assessmentAutonomy?: 'act_within_policy'`, accepted only with the flag on and from the grantor in an interactive session. `buildGrantSnapshot` writes the key; the hash folds it (already, when present and not `'ask'`). The live column is set in the same transaction.
- `settingsBody.assessmentAutonomy` stays the selectable list (lowering only).
- The DTO carries `assessmentAutonomySelectable`.
- [ ] **Step 1: Verify first.** Confirm that minting a `wisp_grant` step-up grant requires a proven factor and that no password-only road exists (`apps/api/src/routes/auth/mfa.ts:984-1176`); confirm the refresh route's behaviour for a personal API key. If either is weaker, add `requireInteractiveSession()` and refuse a grant whose proof is not a factor; record the finding.
- [ ] **Step 2: Failing tests** (`wispGrantsAssessmentAutonomy.integration`): "act_within_policy is refused while the flag is off" (400, nothing written); "raising without a step-up grant is refused"; "a grant bound to another ceiling is refused"; "a personal API key cannot raise"; "a partner admin who is not the grantor cannot raise"; "raise pins the revision and the live level together"; "lowering by PATCH needs no step-up and is read by the next resolution"; "full_auto is refused" by both routes; the DTO lists `act_within_policy` only with the flag on.
- [ ] **Step 3–4:** FAIL → implement → PASS with `wisp.entitlement.contract`, the grant suites.

**Mutation controls:** skip the flag check → "refused while the flag is off" red; set the live column without the revision → the DB guard refuses (assert the 409/500 mapping) and "pins together" red. Commit (group C).

---

### Task 5: The Wisp promotion (D2)

**Serves:** R3, R4. **Files:** `supervisedKeyGrant.ts` (`authorizeSupervisedKey` `:253`, eligibility `:338-353`, writes `:408-416`, `:460-468`); `supervisedKeyDemote.ts` (`:225-237`); `graduationService.ts` (Wisp lane count `:253-256`, `:352-356`; `promoted` `:539`); `agentService.ts` (org-row guard for `wispPromotedOps`); `routes/aiAgents.ts` (promote `:883`, revoke `:1084`: optional `lane: 'ordinary' | 'wisp'`); the `manage_ai_agents` `authorize_supervised_key` argument schema; `redTeam.contract.test.ts`; new `wispPromotion.integration.test.ts`.

- `lane: 'wisp'`: eligibility is the Wisp lane's (`firstAssessmentBlockedReason`, `:543-556`) computed over evidence whose watch has `recovery_probe_command_id` (the count query joins the watch). On authorization it appends `{ opKey, promotedAt: <database now> }` to the org row's `wispPromotedOps` and does not touch `supervisedActionKeys` or `ai_agent_graduation`.
- The demoter, on a Wisp intent's attempted failure or `recurred`, also removes the op key from `wispPromotedOps`. The ordinary lane is unchanged.
- The trust report's Wisp `promoted` reads `wispPromotedOps` (Task 10 renders it).
- [ ] **Step 1: Verify first.** Read the four-eyes promotion intent end to end (route → intent arguments → `authorizeSupervisedKey`) and the red-team contract's `manage_ai_agents` denial; record where `lane` enters the argument digest.
- [ ] **Step 2: Failing tests:** "a key promoted for triage does not let Wisp act" (eligibility → `not_promoted`); "a Wisp promotion leaves supervisedActionKeys unchanged"; "W02 held verdicts without a probe do not count" (20 such → blocked `below_assessment_threshold`); "20 causal held verdicts → promotable"; "one person cannot promote"; "an org PATCH cannot add a Wisp promotion" (and can remove one); "a Wisp failure removes the Wisp promotion"; "the ai_agent principal cannot request a Wisp promotion" (red-team).
- [ ] **Step 3–4:** FAIL → implement → PASS with `supervisedKeyGrant*`, `aiAgentGraduation*`, `redTeam.contract`.

**Mutation controls:** write the key to `supervisedActionKeys` → "leaves supervisedActionKeys unchanged" red; count without the probe join → "W02 held verdicts" red; drop the org-row guard → "org PATCH" red. Commit (group C).

---

### Task 6: Causal recovery (D3)

**Serves:** R7. **Files:** new `apps/api/src/services/wisp/serviceProbe.ts`; `fixWatch.ts` (`checkWispPhase1` `:681-699`); `serviceVerification.ts` (phase-one evidence keeps self-recovery, retention proof and zone check; drops R1/R2 as recovery); `fixWatchWorker.ts` (probe count per watch, held in the job data); new `wispFixWatchProbe.integration.test.ts`; `wispFixWatch.integration.test.ts` updated.

```ts
export type WispServiceProbe =
  | { answered: true; status: 'running' | 'stopped' | 'other'; commandId: string }
  | { answered: false; commandId: string | null };
export async function probeWispService(input: { orgId: string; deviceId: string; serviceName: string }): Promise<WispServiceProbe>;
```

- `executeCommandWithSystemPrecheck(deviceId, CommandTypes.GET_SERVICE, { name: <canonical name> }, { orgId, timeoutMs: 30_000, … })`, then `mapServiceFromAgent` on `stdout`; `Running` → `running`; `Stopped` (and Linux `Failed`) → `stopped`; anything else → `other`.
- Called **outside** any held DB context, before the phase transaction; the transaction takes the operation lock, re-reads the watch `pending`, and records recovery only for `running`.
- [ ] **Step 1: Verify first.** (a) Whether `checkWispPhase1`'s caller holds a DB context (if it does, move the probe before it opens); (b) `GetService`'s status strings per OS and how the Linux handler treats a bare name (`agent/internal/remote/tools/services_linux.go`); (c) whether `ApplyConfig` runs on every heartbeat (the INFERRED fact above): read `heartbeat.ts:3214`, `:3345-3347` and the agent's apply path. Record all three in the PR; (c) belongs in Known limits either way.
- [ ] **Step 2: Failing tests** (real fix-watch worker, the agent simulated by accepting a result frame for the probe's command row):
  - "**two passes ingested after the command do not record recovery**": two `running` rows ingested 40 s apart after C, probe unanswered → still `pending`;
  - "**a Running probe answer records recovery with its command id**": `recovery_observed_at` from the database clock after the answer; `due_at` from it;
  - "a Stopped answer records nothing; a later Running answer does";
  - "**an agent that cannot answer get_service ends unknown**": unknown-command result every tick → `unknown` at the deadline, `held` never;
  - "the 13th tick sends no probe";
  - "self-recovery and a touched window still end unknown before any probe";
  - "a stopped row in (recovery, due_at] is did_not_hold" (unchanged);
  - "a human-approved restart is verified the same way".
- [ ] **Step 3–4:** FAIL → implement → PASS with `fixWatch.test`, `fixWatchWorker.test`, `wispRelease.integration`, `sweepIntentVerification.integration`.

**Mutation controls:** keep R2 as a recovery path → "two passes" red; take recovery time from the probe row's `completed_at` (API clock) → the clock assertion red; probe inside the transaction → a held-context dispatch report (assert none). Commit (group B): `feat(ai): a Wisp restart recovers only on a service read sent after it ended (#12956)`.

---

### Task 7: The eligibility function (D5)

**Serves:** R5, R8, R13, R16. **Files:** new `apps/api/src/services/wisp/unattendedEligibility.ts`; new `wispUnattendedEligibility.integration.test.ts`; `parkedFanout.contract.test.ts`.

```ts
export async function checkWispUnattended(input: {
  intent: ActionIntent;
  phase: 'decide' | 'dispatch';
  sample: WispServiceSample | null; // read by the caller with readNewestServiceSample, in the same transaction
}): Promise<{ ok: true; reason: string } | { ok: false; refusal: WispUnattendedRefusal }>;
```

- Asserts it runs in a transaction that holds `wisp-operation:<org>:<op>` (the caller takes it; a test helper checks `pg_locks`).
- Order: flags; pilot shape; grant and level (resolver with all W03 terms, `readLiveAssessmentAutonomy`, the run's snapshot level, the revision max); policy; service list; promotion and merge; suspension; device history (any org, by `scope_device_id`, newest possibly-dispatched attempt of the same `wisp_effect_key`, joined to its watch); sample; standing instructions (live ceiling); run stopped; kill.
- [ ] **Step 1: Verify first.** Name E2's stopped-run predicate as #12951 built it, and confirm a stopped run's proposals are reachable by it from the intent (`requesting_agent_run_id`).
- [ ] **Step 2: Failing tests**, `it.each` × both phases, each starting from a fully eligible fixture and changing one thing: every refusal in D5; plus "**moved device with an unresolved attempt**" (the attempt in another org); "**merged since promotion**"; "held without a probe" → `effect_unresolved`; "held with a probe 23 h ago" → `effect_repeat_24h`; "held with a probe 25 h ago" → ok; "a not-dispatched attempt after an indeterminate one does not clear it"; "an acknowledged failure lifts the suspension but the same effect on that device still goes to a person" → `effect_unresolved`; "a person-approved attempt that held with a probe 25 h ago clears it" → ok; "Windows name case variant on the list" → ok, "Linux case variant" → `service_not_listed`; "a stopped sample 11 minutes old" → `service_not_observed_down`.
- [ ] **Step 3–4:** FAIL → implement → PASS.

**Mutation controls:** filter device history by org → "moved device" red; drop the probe condition → "held without a probe" red; read the flag last → `policyDecide.wispFlagOff` (Task 8) red. Commit (group D).

---

### Task 8: Creation and the decision

**Serves:** R5, R9, R10, R11, R12, R13, R15. **Files:** `assessmentFinalizer.ts` (per-proposal resolution `:347-348`; standing check `:427-444`; `wispAssessment` at `:467-468`); `intentService.ts` (`wispAssessment` input `:479-487`; `resolvePolicyDecisionState` `:1249-1337`; the stamp `:3281`; the trigger `:3949-3961`); `closedProposal.ts`; `policyDecide.ts` (`attemptPolicyDecision` `:473`, `runAuthorizeTransaction` `:291-411`); `exposureBudget.ts`; new `policyDecide.wispFlagOff.test.ts`, `wispUnattendedDecide.integration.test.ts`, `wispUnattendedAudit.integration.test.ts`.

- **Finalizer.** Resolves each proposal with W03's terms. Only when the level is `act_within_policy` does it read the newest sample for the scope device and canonical name and pass `wispAssessment.unattended = { subject: { kind: 'service_down', key: <canonical name>, observedAt }, argumentsMatchSubject }` (`subjectMatchesArguments`, `apps/api/src/services/actionIntents/intentTargetScope.ts:279-290`). A standing `warn` → no `unattended` (a card). Otherwise as today.
- **Creation.** `wispAssessment.level` takes the built list; `unattended` is allowed only with `act_within_policy` (`wisp_input_invalid` otherwise). The stamp at `:3281` becomes: a Wisp row is `unattempted` only when the flags are on, tier ≥ 3, `supervised`, level `act_within_policy`, `unattended.argumentsMatchSubject`, and the op key is the pilot's; every other Wisp row stays `human_required` (Record-only and refused rows keep `CLOSED_PROPOSAL_LIFECYCLE`). The trigger guard at `:3959` admits a Wisp row on the same conditions (`scopedAttemptAllowed` gains the Wisp allowance keyed on `trigger_kind = 'wisp_assessment'`). The script-reviewer skip stays.
- **Decision.** In `attemptPolicyDecision`, a row with `trigger_kind = 'wisp_assessment'` takes a Wisp branch in place of `:582-637` (live mode, `modeAtStart`, both key checks, the sweep gate). It keeps the registry, agent identity, kill read and guardrail re-run. `runAuthorizeTransaction` for a Wisp row: (1) `pg_advisory_xact_lock(wisp-operation:<org>:<op>)`; (2) `readNewestServiceSample` then `checkWispUnattended({ phase: 'decide' })`; (3) the existing exposure lock, fleet cap, day cap; (4) `device_daily_cap`; (5) the reservation and CAS; the audit details (D10). Any refusal or throw in the Wisp branch → `degradeToHumanRequired(intentId, 'wisp_unattended:<refusal>' | 'wisp_unattended:fault')` (D9).
- [ ] **Step 1: Verify first.** (a) Every `ai-exposure:` and `wisp-operation:` lock site: none takes them exposure-first; (b) the name of the audit event `runAuthorizeTransaction` writes; (c) whether anything reads `maxTargetCardinality`/`requiresEffectPin` at run time.
- [ ] **Step 2: Failing tests:**
  - `policyDecide.wispFlagOff.test.ts` (mirror of `policyDecide.sweepFlagOff.test.ts`): flag off → `human_required` at creation, degrade at decision, and **no other read** (spies on the eligibility module, the sample read and the policy read);
  - "**end to end**": a real assessment finalization → `unattempted` → decided by policy → `approved`, `decided_via = 'policy'`, `decided_by_user_id` NULL, reservation row;
  - "a second service on the same device within 24 h is a card"; "day cap reached is a card"; "fleet cap reached is a card";
  - "a suspension read that throws degrades to a card" (R10);
  - `it.each` other Wisp operations at `act_within_policy` → card; a standing `warn` → card; a Tier-2 agent proposal → card; a refused proposal → closed row, never decided;
  - "assessment runs stay shadow at act_within_policy" (`runService.assessment.test`, R12);
  - `wispUnattendedAudit.integration`: the authorization audit carries every D10 field and no user actor (R15).
- [ ] **Step 3–4:** FAIL → implement → PASS with `policyDecide*`, `intentService.sweepAct`, `closedProposalInert.integration`, `wispAssessmentProposal.integration`, `redTeam.contract`.

**Mutation controls:** drop the operation lock → R6's race (Task 11) red; let the Wisp branch fall through to the generic mode check → "end to end" red (it degrades); transient retry instead of degrade → "suspension read that throws" red; count the device cap per service → "second service" red. Commit (group E): `feat(ai): Wisp may restart a listed service by policy when every term allows it (#12956)`.

---

### Task 9: Final dispatch authorization and release

**Serves:** R5, R12, R14. **Files:** `intentReleaseWorker.ts` (`claimWispServiceRestart` `:1303-1346`); `agentReleaseAuthority.ts` (`:365-371`, `:425-442`, `:465-475`); `standingInstructionRelease.ts` (a `warn` refuses a policy-decided Wisp row); new `wispUnattendedRelease.integration.test.ts`.

- **Claim.** For a Wisp restart with `decided_via = 'policy'`, after the claim CAS and before anything else: take the operation lock; `readNewestServiceSample`; `checkWispUnattended({ phase: 'dispatch', sample })`. A refusal → `terminalizeIntent(failed, { errorCode: 'wisp_unattended_withdrawn', details: { refusal }, wispDispatch: 'not_dispatched' })` in the same transaction, as wave 2's stale refusal does. A pass → wave 2's `decideWispRestartRelease` on the same sample. A person-approved row is unchanged.
- **Release authority.** A policy-decided Wisp row: skip the `modeAtStart` and key/mode candidate checks (the claim ran the Wisp rule moments before, under the lock); keep the ceiling, the guardrail re-run and the kill epoch; refuse it unless its op key is the pilot's (defence in depth); a standing `warn` → `wisp_unattended_withdrawn`. The non-Wisp branch keeps refusing it (R12).
- [ ] **Step 2: Failing tests:**
  - "**a grant lowered while work is queued**": decided, then the grantor lowers to `ask`, then the job runs → `failed`, `not_dispatched`, `wisp_unattended_withdrawn`, tool never called, no hold on the effect, next assessment → a card;
  - "**a revocation racing a policy decision**": the grant is revoked while the decision holds the lock (barrier) → the dispatch withdraws;
  - "**a target swapped between proposal and release**": the content trigger refuses an argument change; a device moved to another org tombstones the live intent's `scope_device_id` (wave map C1, writers list), so the claim reads no sample → withdrawn, nothing runs;
  - "the flag turned off after decision withdraws"; "the kill switch pauses, and a kill-and-clear withdraws";
  - "a policy-decided Wisp row without the Wisp branch is refused" (`agentReleaseAuthority.test`, R12);
  - "a person-approved Wisp restart is unchanged".
- [ ] **Step 3–4:** FAIL → implement → PASS with `wispRelease.integration`, `intentReleaseWorker.test`, `agentReleaseAuthority.test`.

**Mutation controls:** skip the dispatch eligibility → "grant lowered" red; run it after revalidation in a second transaction → the crash-between test (Task 11, case 4) red. Commit (group E).

---

### Task 10: Card, trust report, after-action post, brief

**Serves:** R14, R15, R17; spec §4.8. **Files:** `apps/api/src/services/wisp/concerns.ts` (`notRun: 'withdrawn'`); `trustReport.ts` (`unattended` per pilot row; `promoted` from `wispPromotedOps`); `routes/aiAgentWispTrust.ts` (no new route: promotion uses Task 5's route); new `apps/api/src/services/wisp/actionReport.ts`; `fixWatch.ts` and `intentReleaseWorker.ts` (after-commit calls only); `brief.ts` (`buildBrief` `:313`, a section after "Needs you"); new `wispActionReport.integration.test.ts`; `wispTrustReport.integration` and `wispConcerns` tests extended; web fixtures under `apps/web/src/lib/__fixtures__/wispTrust/` regenerated by the integration test.

- `postWispActionReport(intentId)`: only for `decided_via = 'policy'` Wisp rows at their final outcome; `notifyUser`'s post path with `dedupe_key = 'wisp-action-report:<intentId>'`; best effort (logged), because the brief reads the intents directly. The `wisp.unattended.outcome` audit event is written in the same call, keyed so a replay writes nothing.
- [ ] **Step 1: Verify first.** How a nudge resolves the thread for (grant, org) (`notifyUser`), so the post lands on the same thread.
- [ ] **Step 2: Failing tests:** "exactly one post per attempt" (verdict path, terminal-without-watch path, withdrawn path); "a replayed verdict posts nothing"; "a person-approved attempt posts nothing"; brief section lists the last 24 hours; card `not_run`/`withdrawn`; trust row `unattended.blockedBy` for each D5 refusal reachable without an intent (flag, policy, not promoted, merged, suspended); a site-restricted caller still gets `withheld`.
- [ ] **Step 3–4:** FAIL → implement → PASS. **Mutation control:** post on the terminal transition of a watched attempt → "exactly one post" red. Commit (group F).

---

### Task 11: The races on real Postgres

`wispUnattendedRaces.integration.test.ts`, two connections with barriers: (1) a dispatched failure commits while a decision waits on the operation lock → the decision degrades; (2) the same during a dispatch authorization → withdrawn; (3) an acknowledgement and a decision → the decision sees the state after the acknowledgement; (4) a crash between the dispatch authorization and its refusal write → `approved` again (one transaction); (5) two decisions for two services on one device → one authorized, one card; (6) a level lowered during a decision → the dispatch withdraws. Mutation controls recorded in the PR: drop the lock in the decision (1, 3); drop it in the claim (2); split the claim (4); count the device cap outside the exposure lock (5). Commit (group F).

---

### Task 12: W03a verification, PR text, Merge Danger

- [ ] **Step 1:** newest migration on `origin/main` vs this branch's two files; rename only your own.
- [ ] **Step 2:** typechecks (API `tsc --build apps/api/tsconfig.tests.json`, shared), lint on changed files.
- [ ] **Step 3:** the full API unit suite (in batches), shared suite, the three `node --test` scripts, `parkedFanout`, `actionIntentStatusWriters`, `redTeam.contract`.
- [ ] **Step 4:** integration: every new suite, every `wisp*`, `actionIntents*`, `aiAgentGraduation*`, `policyDecide*`, `sweepAct*`, `closedProposalInert`, `tenant-export-policy`, `tenantExportErasureRoundtrip`, every `tenantCascade*` and `orgMerge*`, `DB_CONTEXTLESS_WRITE_STRICT=true test:rls-coverage`, `pnpm db:check-drift`; `pnpm test-stack down`.
- [ ] **Step 5:** the verify-first findings of Tasks 2, 4, 5, 6, 7, 8, 10 in the PR body.
- [ ] **Step 6: Switch-on queries** (read-only) for the PR body:
  - per region, the value of `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`, and the orgs whose effective triage agent is `act` with non-empty `supervisedActionKeys` (D13);
  - Wisp restart attempts by `wisp_dispatch`, `wisp_verification` and whether the watch has `recovery_probe_command_id`;
  - agent-reported timeouts on Wisp restarts (D4);
  - the share of Wisp restart watches ending `unknown` because the probe never answered (old agents).
- [ ] **Step 7: Merge Danger** (below) in the PR body.

---

### Task 13: The level control (web)

**Serves:** R1, R2, D7. **Files:** `WispGrantSettingsPanel.tsx` (`:86-117`), `useWispGrantControls.tsx` (`:240-257`), `WispGrantStepUpModal.tsx`, `apps/web/src/lib/wispGrant.ts` (parser `:138`; `assessmentAutonomySelectable`), tests.

- A level is enabled only when it is in the DTO's `assessmentAutonomySelectable` (an older API without the field → the shared selectable list).
- Choosing `act_within_policy` opens the step-up modal and calls `refresh { stepUpGrantId, assessmentAutonomy: 'act_within_policy' }`; the modal states what it covers ("Wisp may restart a service from your organization's list without asking, where the restart has earned trust and two people promoted it") and what it never covers. Choosing a lower level is the existing PATCH.
- A line under the control links to the AI agents Impact page for the effective state per organization (D8).
- [ ] Tests: "act_within_policy disabled when the API does not offer it"; "enabled when offered; choosing it asks for a factor and sends refresh with the level"; "lowering sends PATCH without a factor"; "an older API without the field keeps it disabled"; `no-silent-mutations`. **Mutation control:** read the shared constant instead of the DTO → "enabled when offered" red. Commit (group W-A).

---

### Task 14: The policy fields (web, Sonnet)

**Serves:** C6, settings rule 9. **Files:** `apps/web/src/components/settings/aiAgents/steps/SafetyStep.tsx` (`:99-131`), `agentDraft.ts` (`:159`, `:215`, `:349-368`), tests.

- A switch "Wisp may act within policy in this organization" and a list editor "Services Wisp may restart on its own", on the partner row and on the org row; the org row shows the partner's value beside its own ("Both must allow it"). `wispPromotedOps` is never sent by the editor.
- [ ] Tests: partner row and org row round-trip; the editor never sends `wispPromotedOps`; the inherited value and its source are shown (settings rule 4). Commit (group W-A).

---

### Task 15: Trust row, promotion request, card text (web)

**Serves:** R14, R17, D8. **Files:** `WispTrustSection.tsx`, `apps/web/src/lib/wispTrustReport.ts` (parser for `unattended`), `WispConcernsPanel.tsx`, `apps/web/src/lib/wispConcernProposal.ts` (`notRun: 'withdrawn'`), tests; `en/{ai,settings}.json`.

- Trust row for the pilot op: "Restarts without asking: available" or "off: <reason in words>" (one sentence per `blockedBy`), the promotion date, the service names, and **Request promotion** (four-eyes, `runAction`) when Wisp's bar is met and it is not promoted; **Remove promotion** when promoted.
- Card: `decidedBy === 'policy'` adds "Done by Wisp without asking, under Act within policy."; `not_run`/`withdrawn`: "Not run: {{target}}. Wisp's permission to act changed before it ran."
- Parsers drop unknown fields; an older API without `unattended` renders no row.
- [ ] Tests: each `blockedBy` sentence; request and remove promotion through `runAction`; the policy line on done, accepted and not-run cards; the withdrawn sentence; no op key, id or code in any text. **Mutation control:** `fetchWithAuth` outside `runAction` → `no-silent-mutations` red. Commit (group W-B).

---

### Task 16: Locale fan-out (Sonnet)

Every key of Tasks 13–15 in the 7 non-`en` files; `localeParity` passes; mutation control: delete one `de-DE` key → red. Commit (group W-C).

---

### Task 17: Combine, verify, browser pass (W03b's last session)

- [ ] Merge `wave-12971-web` into `wave-12971` (merge, no rebase); the shared paths must be byte-identical; fix only what the merge reveals, red first.
- [ ] Web `astro check`, the web suite, `no-silent-mutations`, `localeParity`; re-run Task 12 Steps 2–4 on the combined tree.
- [ ] **Browser pass** on a per-worktree stack with both flags on, seeded through the product's own functions: raise a grant with a TOTP step-up; the policy fields on partner and org rows; request and approve a Wisp promotion with two people; an unattended restart end to end (agent answers simulated through the ingest paths) → card "done without asking", after-action post, brief section, audit row with no user actor; lower the level with an attempt queued → "not run"; a suspended operation → trust row "off: paused by a failure"; a site-restricted user → withheld; no console errors; 800 px.
- [ ] Open the one PR from `wave-12971`. Tear down every stack and say what was left running.

---

## Acceptance (wave map W03) → the test that proves it

| Acceptance item | Proved by |
|---|---|
| With both flags on, a `manage_services:restart` for a re-probed `service_down` subject is decided by policy, released, verified and reported; it must be promoted, allowed by the partner, opted in by the org and raised by the grant | Task 8 "end to end"; Task 6 "a Running probe answer records recovery"; Task 10 "exactly one post per attempt"; Task 7 refusals `not_promoted`, `policy_not_allowed`, `level_below` |
| Any term lowered, a flag off, a stop or a kill sends the proposal to a person, or ends the intent before dispatch | Task 7 (`it.each` × both phases); Task 9 "a grant lowered while work is queued", "the flag turned off after decision withdraws", "the kill switch pauses, and a kill-and-clear withdraws"; Task 7 `run_stopped` |
| The audit never shows a policy decision as a human approval | Task 8 `wispUnattendedAudit.integration`; Task 10 outcome event |
| Canary: 14 days on our own tenant, one org, one operation, before W04 | Rollout step 6 (below); not a test |
| **Required by W02:** at decision and at final dispatch the newest prior possibly-dispatched attempt of the effect must be `held`; indeterminate, no watch, pending, overdue and `unknown` require a person; a later refusal does not clear it | Task 7 `effect_unresolved` cases, "a not-dispatched attempt after an indeterminate one does not clear it" |
| **Required by W02:** an unattended repeat of the same effect within 24 hours of a dispatched attempt goes to a person | Task 7 "held with a probe 23 h ago" |
| **Required by W02:** decision and final dispatch take the per-operation lock and re-read suspension under it | Task 7 lock assertion; Task 11 cases 1–3 |
| **Required by W02:** observation order provable before unattended action relies on `held` | Task 6 "two passes ingested after the command do not record recovery"; Task 5 "W02 held verdicts without a probe do not count"; Task 7 "held without a probe" |
| **Required by W02 (R11):** a merge preserves outstanding retry restrictions and is never blocked | Task 7 "moved device with an unresolved attempt", "merged since promotion"; `orgMerge*` suites unchanged |
| **Left by W01:** the forced `human_required` stamp and the `!wispAssessment` trigger exclusion lifted for eligible rows only; a Wisp-specific input carries the trusted subject; built and selectable levels separated; step-up for any level above `ask` | Task 8 creation tests; Task 1 "selectable list unchanged"; Task 4 "raising without a step-up grant is refused" |
| Suites: `policyDecide.sweepFlagOff` plus a Wisp mirror; `redTeam.contract`; target swapped, revocation racing, grant lowered while queued; the #12952 assessment eval | Task 8 `policyDecide.wispFlagOff`; Task 5 red-team case; Task 9; E4 |

## Merge Danger and rollout order

**Door:** one-way for the schema (a nullable column with a write guard; a widened CHECK), two-way for the code. Reverting the code leaves the column NULL on new watches, and an `action_report` post kind no code writes. With both flags off, the only behaviour change on merge is D3: every Wisp restart verification (person-approved too) sends `get_service` reads, and recovery needs one.

**Blast radius:** Wisp restart verification for every Wisp restart; graduation counts of the Wisp lane; the four-eyes promotion route; `attemptPolicyDecision` and the release worker for Wisp rows; the AI-agent policy editor; the grant level control.

**Migrations and locks.**

| File | What | Locks |
|---|---|---|
| `2027-02-02-140000-ai-agent-fix-watches-recovery-probe.sql` | nullable `recovery_probe_command_id`; write-once guard trigger | `lock_timeout 5s`; brief ACCESS EXCLUSIVE, metadata only |
| `2027-02-02-140100-wisp-thread-posts-action-report.sql` | the kind CHECK widened | brief ACCESS EXCLUSIVE; one validation scan of `wisp_thread_posts` |

**What an old instance does during the roll.**
- An old (W02) API or worker never decides a Wisp row by policy: its gate stamps every Wisp row `human_required` (`intentService.ts:3281`), its `attemptPolicyDecision` degrades a Wisp row because the run is `shadow` (`policyDecide.ts:597`), and its release authority refuses a policy-decided Wisp row (`agentReleaseAuthority.ts:365`). So a policy decision made by a new instance and released by an old worker ends `failed` and runs nothing (R12).
- An old finalizer sees a live level `act_within_policy` and clamps it to `ask` (its built list ends at `ask`): a card.
- An old fix-watch consumer records recovery from rows without `recovery_probe_command_id`: that verdict counts for nothing in W03 (D3). Still, stop old workers before starting new ones, as in wave 2.
- An old web shows `act_within_policy` as not available even when a grant holds it; lowering still works.

**Rollout order.**
1. Merge with both flags off; deploy; confirm every API and worker instance runs W03 (version parity) before step 4.
2. Run Task 12 Step 6's queries per region.
3. On our own tenant only: set `wispActAllowed` and `wispRestartServiceNames` on our partner baseline and on one org; keep the grant at Ask first; approve restarts as cards until Wisp's bar (20 causal `held`) is met. Watch the share of `unknown` from unanswered probes.
4. Owner rulings of "Needs the owner" answered; E4's eval report attached.
5. Two people promote the restart for that org (`lane: 'wisp'`); the grantor raises the grant with a step-up; set `BREEZE_WISP_ASSESSMENT_ACT_ENABLED=true` (and the policy-decide flag per D13) **in one region**.
6. Canary 14 days, one org, one operation: the exposure ledger, demotions, suspensions, withdrawn attempts, after-action posts, timeouts (D4). Any unexplained adverse attempt → flag off first, then investigate.
7. W04 (public docs) before any customer tenant is armed.

**What a self-hoster sees.** Both flags default off: nothing acts unattended. Two migrations apply at boot. Wisp restart verification now sends a `get_service` read to the device after the restart; an agent built before 2026-02-07 cannot answer, so its restarts read "could not tell". With two-factor authentication off server-wide, a grant cannot be raised to Act within policy (D11). No new required environment variable.

## Known limits

- An agent too old for `get_service` never reaches `held` (by design).
- Twelve probes cover about the first hour after an attempt; a service that comes back later reads `unknown`.
- A pre-restart `stopped` observation ingested after the recovery probe can produce a false `did_not_hold` (adverse, never a false `held`).
- The day cap is shared with the triage agent's policy decisions (`exposureBudget.ts:32-33`).
- After an org merge every older Wisp promotion of the survivor stops counting, including ones unrelated to the moved devices (over-approximation, D5).
- Wave 2's limits stand for person-approved attempts that ran before W03 (rows-only recovery), and the unbounded heartbeat insert transaction before phase two (PR #13012).
- **INFERRED, verified in Task 6:** monitoring passes may overlap on every heartbeat. If confirmed, wave 2's rows-only `held` verdicts are weaker than its plan assumed; W03 does not rely on them.

**Left to W04 (public docs):** replace the public sentences (`apps/docs/src/content/docs/features/wisp.mdx:16`, `:153`) and the orchestrator §3 sentence with the restated rule; describe Act within policy, who can set it, the stop, the caps, suspension, the after-action report, and that older agents cannot be verified.

**Left to W05 (Full auto):** the qualified-list versions and consent; `full_auto` selectable; `wispFullAutoAllowed`; suspension proven on a never-promoted operation; scripts through the reviewer; multi-device targets; the "include new operations" switch. W05 reuses `checkWispUnattended` with the operation term "qualified at the consented version" in place of "promoted".

## Document edits in this branch

- **Spec:** a dated line under the title (D1, D2, D8); §4.2 term 4 (a Wisp promotion, not the shared graduation state); §4.3 level 3, first bullet (no admission lift); §4.8 grant settings (the effective state per org lives in the trust report).
- **Wave map:** Product defaults (a W03 line); C2 (W03 terms and callers; the release row becomes the final dispatch authorization in the claim transaction); C3 (the built list; raising through the refresh route); C6 (`wispPromotedOps`; "every field" in the fast path); C7 (recovery by a probe from W03); C8 (`notRun: 'withdrawn'`, the policy line); C10 (the Wisp lane counts causal verdicts; `unattended` on the trust row); new C11 (eligibility, refusals, creation rule, migrations); W03 scope (no admission lift, causal recovery, standing `warn`), the step-up item, the two "Required by W02" items answered "As designed", migrations, registrations and suites; W05 (standing `warn` already applies at level 3; reuse of C11); Wave plans row.
