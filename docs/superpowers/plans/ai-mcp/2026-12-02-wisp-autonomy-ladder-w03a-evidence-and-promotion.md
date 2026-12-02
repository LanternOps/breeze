---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
wave_issue: LanternOps/breeze#12971
planned_against: 359b255a437b0c27c16186768ab9738aa543adba
revised: 2026-12-02 (second version) — wave 3 split in two after an independent design review and five owner-side rulings; this is W03a (evidence and promotion; nothing acts unattended). W03b (acting) is outlined in 2026-12-02-wisp-autonomy-ladder-w03b-acting-outline.md
---

# Wisp Autonomy Ladder W03a: Evidence and Promotion — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Nothing in this wave acts on a device without a person.** Every device action still needs an approval card. W03a builds the evidence and the promotion record that W03b will rely on. Every requirement **A1–A20** has a named failing test and a mutation control that must turn it red. Do not weaken one to make a test pass.

**Goal:**
- **Proof.** After a person-approved Wisp restart is graded `held` by wave 2, the server sends **one** single-service read (`get_service`) to the device, reserved durably before it is sent. Only a successful agent answer for that exact command, device and service, reporting `Running`, is a **proof**. Anything uncertain is "no proof".
- **Credit.** Wisp's own lane counts a restart only when wave 2's verdict is `held`, it has a proof, and, at the moment it is counted, no stopped reading and no monitor auto-restart sits inside its hold window.
- **Promotion.** Two different people can promote `manage_services:restart` for an org on Wisp's proven record. A promotion is a row in its own org-scoped table. Its validity is derived at the moment of use: any adverse Wisp attempt for that org and operation newer than it, acknowledged or not, ends it. An operator can revoke it; an org merge revokes the survivor's promotions inside the merge transaction.
- **Visibility.** The trust report shows progress toward promotion, the promotion and who made it, and "promoted; unattended action is off".
- The concern card and wave 2's verdict are unchanged.

**Architecture:**
- One new org-scoped table, `wisp_operation_promotions`, written only by the promotion intent's executor (grant) and by two revoke writers (an operator, the merge executor).
- Three nullable columns on `ai_agent_fix_watches` for the proof (reservation time, the device's ownership epoch at reservation, the proving command id), guarded by a write-once trigger.
- The proof read rides the fix-watch worker's existing `recover` sweep, so no job shape changes.
- One flag, `BREEZE_WISP_EVIDENCE_ENABLED` (default off), gates the proof read and the Wisp promotion lane. W03a never needs `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`.

**Tech Stack:** Hono/TypeScript API, Drizzle (queries only), hand-written SQL migrations, Vitest (API, web, shared), Postgres RLS, React islands. Go agent: read only.

**Spec:** §3.4, §4.2 (term 4), §4.5, §4.7, §4.8 (trust report), §5, §6 W3a, §8 decisions 6, 8, 9, 12, §9. Wave map: C6, C7 ("Proof, W03a"), C10, C11, C12, W03a.

## Code facts this plan rests on

Read on `origin/main` at `359b255a43` (no change on `main` since; checked 2026-12-02). **Verified** = read at the cited line in this pass. **Review-cited** = taken from the independent design review's line-by-line verdict and not re-read here; each such fact is used only where a task re-reads it first (its Step 1).

**Promotion today**
- `POST /ai/agents/graduation/promote` (`apps/api/src/routes/aiAgents.ts:884`) raises a four-eyes `manage_ai_agents:authorize_supervised_key` intent and returns 409 `policy_decide_disabled` when the global policy-decide flag is off (`:892-893`). Its comment says the sole-operator WebAuthn self-approval exception applies unchanged (`:851-856`). Verified.
- That exception is keyed by action name only: `SOLE_OPERATOR_SELF_APPROVAL_FORBIDDEN_ACTIONS = ['request_elevation']` (`apps/api/src/services/actionIntents/selfApprovalPolicy.ts:20-26`), consulted at fan-out (`apps/api/src/services/actionIntents/intentService.ts:1494`) and at decision (`apps/api/src/services/approvals/decideApprovalRequest.ts:1304-1308`). Verified.
- The executor `authorizeSupervisedKey` (`apps/api/src/services/aiAgents/supervisedKeyGrant.ts:253`) refuses when the global flag is off (`:261`), checks eligibility under `withGraduationLock` with the ordinary `evaluateGraduation` (`:334-357`), and locks the partner baseline then the org row (`:359-378`). Verified.
- Wisp-lane eligibility (`firstAssessmentBlockedReason`, `apps/api/src/services/aiAgents/graduationService.ts:542-553`) requires the op key in the **partner's ordinary `supervisedActionKeys`** (`needs_partner_baseline`, `:548`; `partnerCeilingKeys` from `:644`), no `failed`/`recurred` evidence in the window (`:549`), `assessmentVerified ≥ max(promoteThreshold, sweepPromoteThreshold)` (`:550`, bar `:504-506`), and a first Wisp success at least `MIN_AGE_MS` old (`:551-552`, `:80`). The window's lower bound is `GREATEST(now() - window, demoted_at)` (`:188-190`). The Wisp counters are `ASSESSMENT_WINDOW_SELECT` (`:351-357`), read in `loadWispAssessmentGraduations` (`:925-940`). Verified.
- The revoke route finds candidates in `ai_agent_graduation` (`routes/aiAgents.ts:1036`, `:1045-1065`) and calls `demoteSupervisedKey` (`apps/api/src/services/aiAgents/supervisedKeyDemote.ts:175`), which returns without writing when the org row lacks the ordinary key (`:225-226`). The release worker and the fix watch call the demoter inside a catch that only reports (`apps/api/src/jobs/intentReleaseWorker.ts:640-646`; `apps/api/src/services/aiAgents/fixWatch.ts:959-965`). Verified.

**Adverse attempts and their times**
- Wave 2's adverse predicate, including the legacy rule (no disposition, `executed_at` set, not `execution_lost`), and the adverse time (`wisp_verified_at` for `did_not_hold`, else `status_changed_at`) live in `apps/api/src/services/wisp/operationSuspension.ts:122-153`. Verified. Both times are `clock_timestamp()` taken by triggers at the write (`apps/api/migrations/2027-01-04-121000-action-intents-status-changed-at.sql:35`; `2027-02-02-130000-action-intents-wisp-lifecycle.sql:315`). Verified. Every adverse transition takes `wisp-operation:<org>:<op>` before its write (`intentReleaseWorker.ts:899-904`; verdict `apps/api/src/services/wisp/serviceVerification.ts:512-513`). Verified.

**Merge and move**
- The org-merge executor for `ai_agents` clears every loser-org agent's `supervisedActionKeys` before repointing the rows (`apps/api/src/services/orgMergeCustomExecutors.ts:1330-1344`). The merge writes `org_merge_events` in its Phase B transaction (`apps/api/src/services/orgMerge.ts:1588-1602`); Phase C enqueues the loser's erasure (`:27-28`). `action_intents`, `ai_agent_fix_watches`, `ai_agent_graduation` and `ai_agent_op_evidence` are left for erasure (`apps/api/src/services/orgMergeRegistry.ts:283`, `:366`, `:374`, `:381`). A `custom` registry entry runs an executor (`:34`). Verified.
- A device org move tombstones `scope_device_id` on **live** intents only (`apps/api/src/services/deviceOrgMove/moveDeviceOrgInTransaction.ts:868-886`). `devices.ownership_epoch` is trigger-managed and advances by exactly one on every `org_id` change (`apps/api/src/db/schema/devices.ts:279-282`). Verified.

**The single-service read**
- The agent has handled `get_service` since `e883a4b507` (2026-01-13; `agent/internal/heartbeat/heartbeat.go:148-149` at that commit). Verified. (The first version of this plan said 2026-02-07; that was wrong.)
- The agent validates the name (no surrounding space, no path characters, `agent/internal/remote/tools/services.go:9-23`). Its restart of the agent's **own** service (`BreezeAgent`, `breeze-agent`, `com.breeze.agent`, compared case-insensitively) returns success with `delayed: true` before anything restarts (`agent/internal/remote/tools/services.go:164-166`; `agent/internal/remote/tools/agent_restart.go:16-47`; `agent_restart_{windows,linux,darwin}.go:12-16`). Verified.
- Per-platform status values (review-cited, re-read in Task 4 Step 1): Windows reports the SCM state (`Running`, `Stopped`, `Paused`, pending states, `Unknown`); Linux maps systemd `active` → `Running`, `inactive`/`dead` → `Stopped`, `failed` → `Failed`, other states pass through, and appends `.service`; macOS tries a system launchd label, then a GUI label, and its restart continues to start after a stop error.
- The route's display mapper turns any unknown state into `stopped` (`apps/api/src/routes/systemTools/services.ts:24-41`). Verified. It is not used for proof.
- A system read with AI provenance goes through `aiExecuteCommandWithSystemPrecheck` (`apps/api/src/services/aiDispatch.ts:144-158`): it requires an AI origin (`requireAiOrigin`, `:102`) and applies the AI remote-tools policy, which lists `GET_SERVICE` (`apps/api/src/services/aiRemoteToolsPolicy.ts:45-55`). Verified.

**Fix-watch processing**
- `checkFixWatchPhase1` opens a system transaction before it loads the watch (`fixWatch.ts:728-737`). Verified. The job schema is strict (`apps/api/src/jobs/queueSchemas.ts:433-436`); the `recover` phase is a 2-minute repeatable (`apps/api/src/jobs/fixWatchWorker.ts:23`, handled at `:425`). Verified.
- Phase two decides only after `due_at + 120 s`, and a heartbeat's check-row transaction has no bound, so a stopped row stamped inside the hold window can commit later (`serviceVerification.ts:101-120`, `:175`). Verified. Retention deletes check rows by age (`apps/api/src/jobs/serviceProcessCheckRetention.ts`, per wave 2's plan).
- The watch table's RLS lets an org session update its rows (`apps/api/migrations/2026-09-18-ai-agents-safety-controls.sql:82-88`). Verified. A column whose name contains `recovery` (and other listed parts) must be classified `reviewedIncluded` (`apps/api/src/services/tenantExportPolicy.ts:42-62`, `:230-237`). Verified. The names below avoid every listed part.

**Trust report**
- The report lists only operations that have rows in the window (`apps/api/src/services/wisp/trustReport.ts:383-394`) and reads Wisp `promoted` from the ordinary key set (`graduationService.ts:539`). Verified.

**Availability**
- Wisp is hosted-only: `wispEnabled()` needs `IS_HOSTED`, `BREEZE_AI_AGENTS_ENABLED` and `BREEZE_WISP_ENABLED` (`apps/api/src/config/env.ts:391-397`), and startup validation refuses `BREEZE_WISP_ENABLED` without `IS_HOSTED=true` (`apps/api/src/config/validate.ts:1834-1839`) or with `ENABLE_2FA` off (`:1843-1851`). Verified. A stock self-hosted install never reaches any of this wave.

## Entry conditions

| # | Condition | State at `359b255a43` | Why |
|---|---|---|---|
| E1 | Wave 2 on `main` (PR #13012) | on `main` | W03a reads its verdicts, dispositions, adverse predicate and locks |
| — | #12950 (budget split) | not needed | W03a starts no agent run and spends no model budget |
| — | #12951 (stop a run) | not needed | nothing in W03a acts without a person; every device action is a card a person approves |
| — | #12952 (outcome eval) | not needed | a promotion in W03a arms nothing; the eval gates acting (W03b) |

All three remain entry conditions of W03b.

## Requirements (A1–A20)

| # | Requirement | Task | Failing test | Mutation that must turn it red |
|---|---|---|---|---|
| A1 | With `BREEZE_WISP_EVIDENCE_ENABLED` off: no proof read is reserved or sent, the Wisp promotion lane is refused (409), and every other behaviour is wave 2's, except the trust row: its count is proven restarts only (wave 2's verified count without a proof is not carried over), and it says that collecting proof is switched off (`requestRefusal: 'evidence_off'`) instead of asking for more fixes | 4, 6 | `wispProof.integration` › "flag off reserves and sends nothing" (counts `device_commands` rows of type `get_service`); `wispPromotion.integration` › "flag off refuses the wisp lane" | read the flag after the candidate query |
| A2 | One proof read per watch, ever: the reservation is committed before the send; a second sweep, a second worker or a recreated job sends nothing; a worker that dies after reserving leaves "no proof" | 4 | `wispProof.integration` › "two sweeps send one read", "a crash after reserving leaves no proof and no second read" | keep the reservation in memory instead of the column |
| A3 | A proof is only a successful agent answer to the exact command the worker sent, for the watch's device, naming exactly the service name that was sent (the agent answers with the name it is sent; case-insensitively on Windows, otherwise exactly, never canonicalised a second time), with raw status `Running` | 4 | `wispProof.integration` › `it.each`: another command id, another device, another name, `Paused`, `Unknown`, `StartPending`, Linux `Failed`, a server outcome, an agent failure, an unknown-command answer → no proof | skip the command-id match; then, separately, compare names case-insensitively on Linux |
| A4 | The database refuses a proof column written at insert, from org scope, twice, or naming a command that is not a `get_service` row for the watch's device created after the reservation | 2 | `fixWatchWispProof.integration` › "org scope cannot reserve", "a command for another device is refused", "a second write is refused" | drop the `device_commands` check from the trigger |
| A5 | The read is sent only while the grant that proposed the fix is active, unexpired by the database clock, reaches the device's org and site and its grantor still holds `devices:execute`, Wisp is on, the verdict is inside the two-hour limit, and the AI remote-tools policy allows `get_service` on the device; consent is read at the reservation, again immediately before the send and again before the proof is written; otherwise nothing is sent, or the answer is not recorded, and there is no proof | 4 | `wispProof.integration` › "revoked grant", "site no longer in reach", "remote tools off" → no `get_service` row | call `executeCommandWithSystemPrecheck` directly (the policy case goes red) |
| A6 | No proof, and so no credit, for the agent's own service names (any case), for macOS devices, and for a restart whose stored result says `delayed` | 4 | `wispProof.integration` › "the agent's own service", "a macOS device", "a delayed result" | drop the name exclusion |
| A7 | A device whose ownership epoch changed between reservation and recording has no proof; the recorded proof carries the epoch at reservation | 4 | `wispProof.integration` › "a real device move between send and record" (through `moveDeviceOrgInTransaction`) | skip the epoch comparison |
| A8 | The concern card and wave 2's verdict are identical with and without a proof | 4, 7 | `wispConcerns.test` › "proof changes no card field"; `wispFixWatch.integration` unchanged | map a proof into `verification` |
| A9 | Credit = wave 2 `held` AND a proof AND, when counted, no `stopped` row and no auto-restart flag in `(recovery_observed_at, due_at]`; a late row removes the credit without touching the verdict | 5 | `wispCredit.integration` › "a stopped row committed after the verdict removes the credit", "an auto-restart row removes it", "the verdict stays held" | drop the count-time recomputation |
| A10 | When retention has deleted the window's rows, credit rests on the hold-window check made when the proof was recorded. The database does not make that check: the proof column has one writer, the proof read's record step, and it makes the check before it writes; a proof recorded without that check gives no credit | 5 | `wispCredit.integration` › "window purged after proof → counts", "proof recorded without a clean window → never counts"; `wispProofWriters.contract.test` (static: one writer, after its hold-window read) | trust the proof without the record-time check |
| A11 | The Wisp count and the earliest Wisp success both use only credited rows; the 14-day minimum age runs from the earliest credited success | 5 | `wispCredit.integration` › "an older uncredited success does not satisfy the age rule" | take the earliest success over all Wisp rows |
| A12 | The Wisp lane's window starts after the newest adverse Wisp attempt for the org and operation, acknowledged or not, legacy rows included | 5 | `wispCredit.integration` › "credit before an acknowledged failure does not count", "a legacy failed row is a cutoff" | use only unacknowledged adverse attempts |
| A13 | A Wisp promotion needs two different people: no requester-owned approval row is created for it, a sole eligible operator cannot promote even with a hardware factor, and the executor and the table refuse requester = approver | 6 | `wispPromotion.integration` › "sole operator with WebAuthn cannot self-approve", "executor refuses same person"; `wispOperationPromotions.integration` › "requester = approver refused by CHECK" | remove the lane from the self-approval exclusion (sole-operator case red); separately drop the executor check (forged-decision case red at the executor, not only at the CHECK) |
| A14 | Only the promotion intent's executor grants: inserts only in system scope, under `wisp-operation:<org>:<op>` taken before the graduation lock, with eligibility recomputed under that lock; one row per promoting intent | 6 | `wispOperationPromotions.integration` › "insert from org scope refused", "same intent twice → one row"; `wispPromotionWriters.contract.test` (static) | take the graduation lock first (the race in A16 deadlocks or goes red) |
| A15 | Validity is derived at use: active, bound to the current partner baseline triage agent, and no adverse Wisp attempt for (org, op) newer than `promoted_at`, acknowledged or not; a failed demotion write changes nothing | 6 | `wispPromotion.integration` › "a failure after promotion invalidates it", "acknowledging that failure does not revive it", "a demoter that throws leaves it invalid", "a replaced baseline invalidates it" | check `revoked_at` only |
| A16 | Promotion and adverse transitions serialise under the operation lock with database time: a failure committed while the executor waits makes it refuse; a failure committed after it invalidates the promotion | 8 | `wispPromotionRaces.integration` › "failure first", "promotion first" (two connections, barriers) | stamp `promoted_at` with `now()` (transaction start) |
| A17 | An operator revoke has its own writer (request scope, the session user recorded, `revoked_via = 'operator'`); it names a promotion id, so a revoke aimed at an older promotion never touches a newer one; re-promotion is a new row with a new id | 6 | `wispPromotion.integration` › "revoke then re-promote", "a stale revoke does not touch the new promotion" | revoke by (org, op) instead of id |
| A18 | An org merge revokes the survivor's active Wisp promotions inside the merge transaction (`revoked_via = 'org_merge'`); the loser's rows are erased with the loser; no merge is blocked | 6 | `orgMergeWispPromotions.integration` › real merge, then erasure, then the survivor's promotion reads invalid; `orgMerge*`, `tenantCascade*`, export suites | remove the custom executor |
| A19 | The ordinary lane is unchanged: a request without `lane` behaves as today; the Wisp lane never writes `supervisedActionKeys` or `ai_agent_graduation`; the ordinary lane never writes the Wisp table | 6 | `wispPromotion.integration` › "wisp lane leaves supervisedActionKeys and graduation rows unchanged"; existing `supervisedKeyGrant*` suites | write a graduation row from the Wisp branch |
| A20 | The trust report always lists the pilot operation for an authorized reader (even with no rows in the window), with credited count, bar, blocked reason, earliest credited success, the promotion (who requested, who approved, when) or why it no longer counts, "unattended action is off", and the request and revoke actions; a site-restricted reader is withheld | 7, 9 | `wispTrustReport.integration` › "a quiet promoted org still shows the row and its revoke"; `WispTrustSection.test` | build rows only from operations in the window |

## Decisions

### D1. The split, and what W03a may not do

- W03a ships evidence and the promotion record. No code path in W03a decides an intent by policy, changes `policy_decision_state` for a Wisp row, widens a level list, or reads a promotion to allow an action. A static test (`wispPromotionReaders.contract.test`) lists the readers of `wisp_operation_promotions` and fails on any reader outside the trust report, the executor and the revoke writers.
- W03b's contracts (wave map C11, the W03b outline) reference the promotion id, the proof columns and the epoch without altering these tables.

### D2. `wisp_operation_promotions`

| Column | Type | Meaning |
|---|---|---|
| `id` | uuid PK | the promotion id W03b records with each decision |
| `org_id` | uuid NOT NULL, FK `organizations(id)` ON DELETE CASCADE | the org that earned it |
| `agent_id` | uuid NOT NULL | the partner baseline triage agent at promotion (no FK: a historical copy) |
| `op_key` | text NOT NULL, 1..200 | `manage_services:restart` in this wave (CHECK) |
| `promoting_intent_id` | uuid NOT NULL UNIQUE | the four-eyes intent whose executor granted it (no FK: `action_intents` is left for erasure on merge, and the cascade deletes it first) |
| `requested_by_user_id`, `approved_by_user_id` | uuid NOT NULL, CHECK distinct | the two people |
| `promoted_at` | timestamptz NOT NULL | `clock_timestamp()` taken after the operation lock |
| `revoked_at`, `revoked_by_user_id`, `revoked_via`, `revoked_reason` | NULL until revoked; `revoked_via` ∈ `operator`, `org_merge`; reason 1..500 | revocation provenance |
| `created_at` | timestamptz NOT NULL DEFAULT now() | — |

- Partial unique index: one unrevoked row per `(org_id, op_key)`.
- **Why `org_id NOT NULL`:** a promotion is earned by one org's own proven record and approved for that org. It is a per-org fact, not a configuration a partner could apply to every org, so the partner-wide-first rule does not apply.
- **Tenancy:** shape 1. RLS enabled, forced and the policy `system OR breeze_has_org_access(org_id)` in the creating migration. `CORE_ORG_CASCADE_DELETE_ORDER` (alphabetical; its one FK points at `organizations`, last), `orgMergeRegistry.ts` (`custom`, D9), `CORE_TENANT_EXPORT_POLICY` (every column a scalar → `included`; none matches a listed name part). No `device_id`, no `ticket_id`.
- **Guard trigger** `wisp_operation_promotions_guard()` BEFORE INSERT OR UPDATE OR DELETE: INSERT only in system scope with every revoke column NULL; UPDATE only of the four revoke columns, once, from NULL; outside system scope only with `revoked_via = 'operator'` and `revoked_by_user_id = public.breeze_current_user_id()`; in system scope only `operator` (with a user) or `org_merge`; DELETE only in system scope (tenant erasure).
- **Alternatives:** a JSON list on the agent policy (loses the promoting intent, baseline identity, export and merge behaviour), a lane on `ai_agent_graduation` (old writers upsert on three columns and old readers join without a lane). Both rejected by ruling.

### D3. Validity is derived at use

`readWispPromotion(orgId, opKey, db)` returns the newest row and `{ valid: boolean; invalidBy: 'revoked' | 'baseline_replaced' | 'adverse_after' | null }`:
- `revoked_at IS NULL`;
- `agent_id` equals the org's current, enabled partner baseline triage agent;
- no adverse Wisp attempt for `(org, op)` (wave 2's predicate, legacy rule included, **acknowledged or not**) whose adverse time is later than `promoted_at`.
- A read fault throws; every caller treats a throw as "not valid".
- The demoter is not changed and not relied on: a demotion write that fails or returns early cannot keep a promotion usable, and acknowledging a failure cannot revive one.
- **Ordering.** The executor takes `wisp-operation:<org>:<op>` before it recomputes eligibility and stamps `promoted_at = clock_timestamp()`. Every adverse transition takes the same lock before its write and stamps its time with `clock_timestamp()`. So whichever commits second sees the first: a failure first → the executor's eligibility sees it and refuses; the promotion first → the failure's time is later and invalidates it. No comparison crosses unlocked transactions.

### D4. The proof read

- **When.** The fix-watch worker's `recover` phase (no new job shape; old workers run `recover` without this step) pages candidates: a Wisp watch in `held_qualified` whose intent is `manage_services:restart` with `wisp_verification = 'held'`, verdict stamped within the last 2 hours (`WISP_PROOF_WINDOW_HOURS = 2`), `wisp_proof_reserved_at IS NULL`, the flag on. A per-tick budget.
- **Excluded** (no reservation, no read, no credit): the agent's own service names on every platform, compared case-insensitively; a `macos` device (two label namespaces, and a restart that continues after a stop error); a restart whose stored result has `delayed: true`.
- **Consent, read in the reservation transaction, again immediately before the send and again in the record step before the proof is written:** Wisp on; the run's grant active and unexpired by the database clock; its live ceiling (`resolveGrantCeiling`) reaches the device's org and site and holds `devices:execute` (the permission a live service read needs); the device row in the watch's org; the verdict within 2 hours. A lapse after the reservation spends the one read and leaves no proof.
- **Step 1, reserve** (short system transaction): `UPDATE … SET wisp_proof_reserved_at = clock_timestamp(), wisp_proof_ownership_epoch = <devices.ownership_epoch> WHERE id = $watch AND wisp_proof_reserved_at IS NULL`; a lost CAS stops.
- **Step 2, send** (no transaction held): `aiExecuteCommandWithSystemPrecheck(<the run's ai_agent auth>, 'manage_services', deviceId, GET_SERVICE, { name: <canonical name> }, { expectedOrgId: <watch org>, timeoutMs: 30_000 })`.
- **Step 3, record** (system transaction): re-read the watch (reserved, no command id); require `provenance = 'agent_result'`, `status = 'completed'`, a `commandId`; parse the agent's JSON; its `name` is exactly the name sent (the agent answers with the name it is sent; case-insensitive on Windows, exact otherwise); its raw `status` is exactly `Running`; the device is still in the watch's org with the reserved epoch; the hold window is clean now (D5). Then `SET wisp_proof_command_id = <commandId>`. Otherwise write nothing: reserved without a command id **is** "no proof".
- **One read, not more.** A restart already graded `held` has been seen running at the end of its hold window; the read only has to show, causally, that it is still running after the restart. A second attempt would add delivery uncertainty without adding order.

### D5. Credit, recomputed when counted

`wispCreditedHeld(watch)` (SQL fragment used by every Wisp-lane count):
- the intent's `wisp_verification = 'held'` and the watch's `wisp_proof_command_id IS NOT NULL`;
- **and** either the window is intact (a check row for the device and name older than the claim still exists, wave 2's proof) and no row for the device and name in `(recovery_observed_at, due_at]` is `stopped` or has `auto_restart_attempted` or `auto_restart_succeeded`;
- **or** the window is no longer intact (retention removed it): the credit rests on the same check made in D4 Step 3, which is why D4 records a proof only after that check passes.
- **Residual:** a heartbeat transaction left open longer than the time from `due_at` to the proof's recording (at least 120 s, usually minutes) can still add a stopped row after both checks and after retention. Retention at its minimum (1 day) shortens how long the count-time recheck can catch it.

### D6. Wisp-lane eligibility

`evaluateWispPromotion(orgId, agentId, opKey)` replaces the ordinary rule for the Wisp lane only:
- `not_pilot` unless `opKey = 'manage_services:restart'` (replaces `needs_partner_baseline`: the partner's consent to **act** is a W03b term, `wispActAllowed`, C6);
- window lower bound `GREATEST(now() - window, <newest Wisp adverse time for (org, op)>)` (A12);
- `has_failures` when any `failed`/`recurred` evidence of any lane is in that window (wave 2's rule kept); a row of a Wisp attempt is placed at that attempt's database time (`status_changed_at`, `wisp_verified_at`), never the API's `occurred_at`, so the attempt that sets the cutoff is never inside its own window (each read first bounds `occurred_at` by the lower bound less 24 hours, which the window index serves; a row written by a worker more than 24 hours behind the database is not read);
- credited count ≥ `max(promoteThreshold, sweepPromoteThreshold)` (A11), counting only verdicts newer than the newest merge into the org (D9); the cutoff, the counts and every hold-window re-read are one statement (one snapshot);
- earliest credited success at least `MIN_AGE_MS` old (336 elapsed hours, not 14 calendar days);
- `already_promoted` when `readWispPromotion` is valid.

### D7. Two different people

- The promotion request gains `lane: 'ordinary' | 'wisp'` (default `ordinary`), carried in the intent's arguments and so in its argument digest. `isSoleOperatorSelfApprovalForbidden` gains the intent's arguments and returns true for `manage_ai_agents` / `authorize_supervised_key` with `lane: 'wisp'`, at fan-out and at decision.
- The executor refuses (`same_person`) unless the intent's `requested_by_user_id` and `decided_by_user_id` are both set and differ; the table's CHECK repeats it.
- An org with one eligible operator cannot promote and stays on Ask.
- Only `POST /ai/agents/graduation/promote` files a Wisp promotion: its Wisp lane needs an interactive session (403 `Interactive user session required` otherwise) and marks its own intent; createActionIntent refuses `lane: 'wisp'` from any tool call with `wisp_promotion_route_only`, and `lane` is validated but not advertised to models or MCP clients. The approval says in words what is approved, that nothing changes today, and what it will mean once unattended action is on (no operation key).

### D8. The flag

`BREEZE_WISP_EVIDENCE_ENABLED` (new, `apps/api/src/config/env.ts`, read at call time, default off) gates the proof read and the Wisp lane of the promote route and executor. The Wisp lane does **not** require `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` (which would arm ordinary policy decisions everywhere, and a Wisp promotion arms nothing in W03a). The ordinary lane keeps its gate.

### D9. Merge and move

- **Merge:** a `custom` merge executor, run in Phase B's transaction, takes the survivor's `wisp-operation:<org>:<op>` lock for the pilot operation (so a grant in flight commits first and is then revoked) and revokes every unrevoked promotion of the **survivor** (`revoked_via = 'org_merge'`, `revoked_at = clock_timestamp()`, a reason that says another organization was merged into this one and names neither org, since it is exported with the survivor's data). The preview counts the loser's rows as dropped and says how many of the survivor's will be revoked. The loser's rows stay with the loser and are erased with it. Re-promotion in the survivor needs new credited evidence after the merge.
- **Move:** a promotion is per org and does not move with a device. The proof carries the device's ownership epoch (D4), so W03b can require a proven, person-approved attempt for a device whose epoch changed (W03b outline, contract 6). W03a reads no other org's rows.

### D10. An agent-reported timeout stays adverse

Wave 2 stores an agent `timeout` as a dispatched failure. In W03a that failure is a promotion's cutoff and invalidates a promotion. Kept: nobody knows what the restart left. Owner question before switch-on.

## Needs the owner

**Before W03a is switched on: decided by the owner on 2026-12-02**, all four at the plan's defaults; the code builds exactly these:
1. **macOS** devices are excluded from proof and credit (D4).
2. A **proof read** is allowed only within 2 hours of a `held` verdict (D4).
3. An **agent-reported timeout** stays a failure: it ends a promotion and the count starts again from it (D10).
4. **Failures in the alert-triage (ordinary) lane** inside the window block a Wisp promotion (D6, wave 2's rule).

**Before W03b starts or is switched on:** see the W03b outline, "Needs the owner".

Settled by the rulings and no longer asked: separate promotion storage; wave 2 verdicts without proof earn nothing; no admission lift; what happens with two-factor off (Wisp refuses to start without it, `config/validate.ts:1843-1851`).

## Global Constraints

- **Nothing acts.** No policy decision, no level change, no new reader of promotions outside D1's list.
- **A fault is "no proof" / "not valid".** Never a silent credit.
- **Database time** for every boundary; no JavaScript `Date` decides an order or a window.
- **Locks:** `wisp-operation:<org>:<op>` before the graduation lock and before any org agent-row lock, everywhere W03a takes both (Task 6 Step 1 checks every existing site).
- **Migrations:** three files after `2027-02-02-130200-action-intents-wisp-idx.sql`: `2027-02-02-140000-wisp-operation-promotions.sql`, `2027-02-02-140100-ai-agent-fix-watches-wisp-proof.sql`, `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`. Idempotent; scope line first in the transactional files and none in the `-- @no-transaction` file; `SET LOCAL lock_timeout = '5s'` before the `ALTER`; triggers `DROP TRIGGER IF EXISTS` then `CREATE`. Re-check the newest migration at session start and in Task 9.
- **Tenancy:** D2's registrations; the three watch columns `included` (`wisp_proof_reserved_at`, `wisp_proof_ownership_epoch`, `wisp_proof_command_id`: no listed name part).
- **Tests:** red first; `cd apps/api && npx vitest run <path>`; integration `pnpm test-stack up`, then `npx vitest run --config vitest.integration.config.ts <path>`; never `pnpm --filter <pkg> test -- --run <path>`; check file counts. Typecheck with `NODE_OPTIONS=--max-old-space-size=12288` and tsc's own exit code.
- **CI registries:** `node --test .github/scripts/related-tests.test.mjs .github/scripts/integration-suites.test.mjs .github/scripts/ci-area-gating.test.mjs`; file-reading tests in `unit-always-tests.txt`; new integration files in `integration-suites.txt`; new services files in `parkedFanout.contract.test.ts`; `rls-coverage` with `DB_CONTEXTLESS_WRITE_STRICT=true`.
- **Web:** `runAction`; parser + parser test per new field; every new `en` key in 8 locales; `data-testid`; no op key, id or code in text.
- **Public repo:** no hostnames, tenant or people's names.

## Review Focus

1. A failure committed while the executor waits on the lock → refusal; after it → invalid (A16).
2. A sole operator with a hardware key → cannot promote (A13).
3. Two sweeps, or a crash after reserving → one read or none (A2).
4. An answer for another command, device or name, or a non-`Running` state → no proof (A3).
5. A stopped row committed late → credit removed, verdict unchanged (A9).
6. Acknowledging the failure that ended a promotion → still invalid (A15).
7. A real merge → the survivor's promotion revoked in the merge transaction (A18).

## Execution split and parallelism

**One PR, two sessions** (wave 2's lesson: a web test iterates shared vocabulary the API part extends). Each session branches from `main`; the web session merges into the API branch at the end (Task 12).

| Part | Branch | Tasks | Owns |
|---|---|---|---|
| **API** | `feature/12956-wisp-autonomy-ladder/wave-12971` | 1–9 | `packages/shared/src/**`; the three migrations; every `apps/api/**` path below; the route-captured fixtures `apps/web/src/lib/__fixtures__/wispTrust/**` |
| **Web** | `feature/12956-wisp-autonomy-ladder/wave-12971-web` | 10–12 | `apps/web/src/components/aiAgents/WispTrustSection.tsx`, `apps/web/src/lib/wispTrustReport.ts` and tests, `apps/web/src/locales/*/settings.json` |

- Shared files are written by the API session in group A and copied verbatim by the web session; `git diff <API head> -- packages/shared` is empty before Task 12. All locale keys belong to the web session.
- The orchestrator decides whether this PR carries the closing line for #12971 or whether W03a and W03b get their own sub-issues; this plan touches no GitHub state. The PR body carries `Part of #12956`.

**Parallel groups** (a migration task never shares a group with a task running integration suites):

| Group | Tasks | Disjoint files |
|---|---|---|
| A | 1 ∥ 2 ∥ 3 | shared types / promotions migration and schema / watch-proof migrations and schema. **Push.** |
| B | 4 ∥ 5 | new `wisp/serviceProof.ts`, `fixWatchWorker.ts` (`recover` step) / `graduationService.ts`, new `wisp/wispCredit.ts` |
| C | 6 | `supervisedKeyGrant.ts`, `selfApprovalPolicy.ts`, `intentService.ts` (fan-out call), `decideApprovalRequest.ts` (decision call), `routes/aiAgents.ts` (promote and revoke), new `wisp/promotions.ts`, `orgMergeCustomExecutors.ts`, `orgMergeRegistry.ts`, `tenantCascade.ts`, `tenantExportPolicyRegistry.ts` |
| D | 7 ∥ 8 | `trustReport.ts`, `wispTrust.ts` route / new race suite only |
| E | 9 | — |

Web: W-A 10 (after API group A); W-B 11; W-C 12.

**Smaller model (Sonnet, Opus reviewer):** 1, 11. Everything else Opus (the migrations carry triggers and tenancy; the executor and proof carry the safety).

---

### Task 1: Shared vocabulary

**Files:** `packages/shared/src/types/wispTrust.ts`, `wispAutonomy.ts`, `index.ts`; `packages/shared/src/validators/aiAgents.ts` (the promote request); tests.

- `WISP_PROMOTION_LANES = ['ordinary', 'wisp']`; `WISP_PROMOTION_REVOKE_VIAS = ['operator', 'org_merge']`; `WISP_PROMOTION_BLOCKED_REASONS = ['not_pilot', 'has_failures', 'below_assessment_threshold', 'too_recent', 'already_promoted']`; `WISP_PROMOTION_INVALID_BY = ['revoked', 'baseline_replaced', 'adverse_after']`.
- `WispTrustOperationRow.promotion: { creditedHeld: number; bar: number; earliestCreditedAt: string | null; blockedReason: WispPromotionBlockedReason | null; current: { id: string; promotedAt: string; requestedBy: string; approvedBy: string; valid: boolean; invalidBy: WispPromotionInvalidBy | null } | null; actingAvailable: false } | null` (non-null for the pilot op only; `actingAvailable` is a literal `false` in W03a).
- The promote request schema gains optional `lane` (default `ordinary`); the revoke request gains optional `promotionId` (required with `lane: 'wisp'`).
- [ ] Tests (defaults; `promotionId` required for the Wisp revoke; `actingAvailable` false) → FAIL → implement → PASS. **Mutation:** default `lane` to `wisp` → the default test red. Commit (group A, **push**).

---

### Task 2: Migration — `wisp_operation_promotions`

**Files:** `2027-02-02-140000-wisp-operation-promotions.sql`; new `apps/api/src/db/schema/wispOperationPromotions.ts` and the schema index; `tenantCascade.ts`; `orgMergeRegistry.ts` (`custom`, executor in Task 6); `tenantExportPolicyRegistry.ts`; `rls-coverage.integration.test.ts` needs no allowlist change (shape 1 is discovered); new `wispOperationPromotions.integration.test.ts`.

- Table, CHECKs, partial unique index, a plain index on `(org_id, op_key, promoted_at DESC)`, RLS and the D2 guard trigger, all in this file (the table is new and empty, so its indexes need no concurrent build).
- [ ] **Step 1: Failing tests** (as `breeze_app`): "insert from org scope refused"; "insert in system scope accepted"; "requester = approver refused by CHECK"; "a second unrevoked row for the op refused"; "the same promoting intent twice refused"; "operator revoke by the session user accepted, by another user refused"; "revoke twice refused"; "any other column change refused"; "delete from org scope refused, in system scope accepted"; cross-tenant read and write refused (42501); the file re-runs as a no-op.
- [ ] **Step 2–3:** FAIL → implement → PASS with `rls-coverage`, `tenantCascade.integration`, `orgMergeRegistry.integration`, `tenant-export-policy.integration`, `tenantExportErasureRoundtrip.integration`, `migrationRlsScope`, `autoMigrate`, `pnpm db:check-drift`.

**Mutations:** drop the scope check on INSERT → "org scope refused" red; drop the user check on revoke → "another user" red. Commit (group A).

---

### Task 3: Migrations — the proof columns on fix watches

**Files:** `2027-02-02-140100-ai-agent-fix-watches-wisp-proof.sql`, `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`; `apps/api/src/db/schema/aiAgentFixWatches.ts`; `tenantExportPolicyRegistry.ts:94`; new `fixWatchWispProof.integration.test.ts`.

- `140100`: `wisp_proof_reserved_at timestamptz`, `wisp_proof_ownership_epoch integer`, `wisp_proof_command_id uuid` (nullable, no default, no FK). `ai_agent_fix_watches_wisp_proof_guard()` BEFORE INSERT OR UPDATE: all three NULL at insert; reservation (`reserved_at` and `ownership_epoch` together) once, from NULL, system scope only, only on a `held_qualified` watch whose intent is a Wisp row with `wisp_verification = 'held'`; `command_id` once, from NULL, system scope only, only after the reservation, and only when `device_commands` has that id with `device_id` = the watch's device, `type = 'get_service'` and `created_at` after the reservation; any other change to the three raises `ai_agent_fix_watches: wisp proof is write-once`.
- `140200` (`-- @no-transaction`): `CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_agent_fix_watches_wisp_proof_due_idx ON ai_agent_fix_watches (evaluated_at) WHERE state = 'held_qualified' AND wisp_proof_reserved_at IS NULL`, followed by the repository's invalid-index check (precedent `2027-02-02-130200-…`).
- [ ] **Step 1: Verify first.** Read every existing trigger on `ai_agent_fix_watches` (search the migrations); extend rather than duplicate if one already restricts these writes. Confirm `device_commands` column names (`device_id`, `type`, `created_at`, `apps/api/src/db/schema/devices.ts`).
- [ ] **Step 2: Failing tests:** "set at insert"; "org scope cannot reserve"; "reserve on a watch that is not held"; "reserve in system scope on a held Wisp watch"; "command id before reservation"; "a command for another device is refused"; "a list_services command is refused"; "a command created before the reservation is refused"; "a second write is refused"; both files re-run as no-ops; the index is valid.
- [ ] **Step 3–4:** FAIL → implement → PASS with the export suites, `migrationRlsScope`, `db:check-drift`.

**Mutations:** drop the `device_commands` check → "another device" red; drop the scope check → "org scope" red. Commit (group A).

---

### Task 4: The proof read (D4)

**Files:** new `apps/api/src/services/wisp/serviceProof.ts`; `apps/api/src/jobs/fixWatchWorker.ts` (`recover`, `:425`: one extra step after the existing page); new `wispProof.integration.test.ts`.

```ts
export type WispProofOutcome =
  | { kind: 'proven'; commandId: string }
  | { kind: 'no_proof'; reason: 'excluded' | 'consent_lapsed' | 'not_sent' | 'not_matching' | 'not_running' | 'moved' | 'window_dirty' | 'lost_reservation' };
export async function proveWispHeld(watchId: string): Promise<WispProofOutcome>;
export async function sweepWispProofs(budget: number): Promise<number>;
```

- [ ] **Step 1: Verify first.** (a) `GetService`'s exact output per platform (`agent/internal/remote/tools/services_{windows,linux}.go`) and the name it returns on Linux; (b) which `AiAuth` and tool name `requireAiOrigin` accepts for a run's ai_agent principal, and how the release worker builds it; (c) where a restart's stored result keeps `delayed`, and whether retention can null it (if it can, the name exclusion alone covers the agent's service, which is the only `delayed` source); (d) that the `recover` job runs outside any held DB context. Record each in the PR.
- [ ] **Step 2: Failing tests** (real worker; the agent simulated by accepting a result frame for the command row the read created):
  - A1 "flag off reserves and sends nothing";
  - A2 "two sweeps send one read"; "a crash after reserving leaves no proof and no second read" (throw between Steps 1 and 2);
  - A3 the `it.each` of non-proofs; "a matching Running answer records the command id";
  - A5 "revoked grant", "expired grant", "site no longer in reach", "Wisp off", "remote tools off" → no `get_service` row;
  - A6 "the agent's own service" (each platform's name, mixed case), "a macOS device", "a delayed result";
  - A7 "a real device move between send and record";
  - "a verdict older than 2 hours is not read";
  - A8 the card is unchanged.
- [ ] **Step 3–4:** FAIL → implement → PASS with `fixWatchWorker.test`, `wispFixWatch.integration`, `wispRelease.integration`.

**Mutations:** A1, A2, A3, A5, A6, A7 as in the requirement table. Commit (group B): `feat(ai): one proof read after a held Wisp restart, bound to its command, device and service (#12956)`.

---

### Task 5: Credit and Wisp-lane eligibility (D5, D6)

**Files:** new `apps/api/src/services/wisp/wispCredit.ts` (`wispCreditedHeldSql`, `newestWispAdverseAtSql`); `graduationService.ts` (`ASSESSMENT_WINDOW_SELECT` `:351-357` counts only credited rows; `loadWispAssessmentGraduations` `:925-940`; new `evaluateWispPromotion`); new `wispCredit.integration.test.ts`.

- [ ] **Step 1: Verify first.** How a Wisp `verified` evidence row reaches its watch (`ai_agent_op_evidence` → watch → intent) and that the join is one row per evidence row.
- [ ] **Step 2: Failing tests:** A9 "a stopped row committed after the verdict removes the credit", "an auto-restart row removes it", "the verdict stays held"; A10 "window purged after proof → counts", "proof recorded without a clean window → never counts"; A11 "an older uncredited success does not satisfy the age rule", "20 W02 held verdicts without proof → below threshold"; A12 "credit before an acknowledged failure does not count", "a legacy failed row is a cutoff", "a `did_not_hold` cuts off at its verdict time"; `not_pilot`; `has_failures` from an ordinary-lane failure; `already_promoted`.
- [ ] **Step 3–4:** FAIL → implement → PASS with `aiAgentGraduation*`, `wispTrustReport.integration`.

**Mutations:** A9, A10, A11, A12 as in the table. Commit (group B).

---

### Task 6: The promotion lifecycle (D2, D3, D7, D8, D9)

**Files:** new `apps/api/src/services/wisp/promotions.ts` (`readWispPromotion`, `grantWispPromotion`, `revokeWispPromotionByOperator`, `revokeSurvivorWispPromotionsForMerge`); `supervisedKeyGrant.ts` (branch on `lane` after the intent read; the Wisp branch skips the global flag, checks D8's flag, takes the operation lock, then `withGraduationLock`, runs `evaluateWispPromotion`, checks distinct people, inserts); `selfApprovalPolicy.ts` and its two call sites; `routes/aiAgents.ts` (promote `:884`: lane; the 409 applies to the ordinary lane only; Wisp lane gated by D8's flag; revoke `:1036`: lane `wisp` with `promotionId` calls the operator writer under `requireAiWrite`, org access and the existing revoke gates); the effect pin of the promotion intent for the Wisp lane (re-read `apps/api/src/services/actionIntents/effectDigest.ts:705-713`, review-cited) binds the promotion history of (org, op): the number of promotions recorded and the number revoked, a pair every grant and every revoke changes and nothing returns to, so an approval that waited across a grant and its revoke fails `content_changed`; the executor recomputes that pin through `computeEffectDigestForRelease` under the operation lock, immediately before its insert, and refuses `content_changed` on a difference (a revoke takes no operation lock, so the release's own check before the lock is not enough); `orgMergeCustomExecutors.ts` + `orgMerge.ts` `CUSTOM_EXECUTORS`; new `wispPromotionWriters.contract.test.ts`, `wispPromotionReaders.contract.test.ts` (static); new `wispPromotion.integration.test.ts`, `orgMergeWispPromotions.integration.test.ts`.

- [ ] **Step 1: Verify first.** (a) Every site that takes the graduation lock or locks an org agent row, and whether any takes `wisp-operation:` after it (none may); (b) the effect digest of the promotion intent; (c) that the merge's Phase B transaction can run a custom executor that writes in system scope before the loser's agent rows are repointed; (d) the decision path stores the approving user in `decided_by_user_id` for a four-eyes intent.
- [ ] **Step 2: Failing tests:**
  - A13 "sole operator with WebAuthn cannot self-approve" (the real fan-out and decision with a sole eligible operator and an L3 factor); "executor refuses same person" (decision row forged in system scope so the CHECK is not reached first); "an org with one eligible operator stays on Ask" (the trust row says why);
  - A14 "insert from org scope refused", "same intent twice → one row", the static writer contract;
  - A15 "a failure after promotion invalidates it", "acknowledging that failure does not revive it", "a demoter that throws leaves it invalid", "a replaced baseline invalidates it";
  - A17 "revoke then re-promote", "a stale revoke does not touch the new promotion";
  - A18 "real merge, then erasure: the survivor's promotion reads invalid and revoked by org_merge; the merge is not blocked";
  - A19 "wisp lane leaves supervisedActionKeys and graduation rows unchanged", "a request without lane is the ordinary lane";
  - A1 "flag off refuses the wisp lane"; "the wisp lane works with the global policy-decide flag off".
- [ ] **Step 3–4:** FAIL → implement → PASS with `supervisedKeyGrant*`, `decideApprovalRequest*`, `orgMerge*` (full Test API run, since `orgMerge.test.ts` reds only there), `redTeam.contract` (the ai_agent principal cannot request either lane).

**Mutations:** as in the table (A13 two separate, A14, A15, A17, A18, A19). Commit (group C): `feat(ai): a Wisp promotion is its own two-person record, valid only while no failure follows it (#12956)`.

---

### Task 7: The trust report

**Files:** `trustReport.ts` (the pilot row always present for an authorized reader; `promotion` from Tasks 5 and 6; `graduation.promoted` for the Wisp lane reads `readWispPromotion`, not `supervisedActionKeys`); `routes/aiAgentWispTrust.ts` (no new route); fixtures regenerated by the integration test.

- [ ] Tests: A20 "a quiet promoted org still shows the row and its revoke"; "an invalidated promotion shows why"; "credited count excludes uncredited holds"; site-restricted → `withheld`; the fixtures drift guard. **Mutation:** build rows only from operations in the window → A20 red. Commit (group D).

---

### Task 8: The races on real Postgres

`wispPromotionRaces.integration.test.ts`, two connections with barriers: (1) failure first: the executor waits on the operation lock while a dispatched failure commits → `has_failures`, no row; (2) promotion first: the executor commits, then the failure → `adverse_after`; (3) a `did_not_hold` verdict on each side; (4) an acknowledgement during the executor → no effect on validity; (5) an operator revoke racing a re-promotion → exactly one unrevoked row; (6) two proof sweeps on one watch → one read. Mutations recorded in the PR: `now()` for `promoted_at` (2 red); executor without the operation lock (1 red); in-memory reservation (6 red). Commit (group D).

---

### Task 9: Verification and PR text

- [ ] Newest migration on `origin/main` vs the three files; rename only your own.
- [ ] Typechecks; lint; the full API unit suite in batches; shared; the `node --test` scripts.
- [ ] Integration: every new suite, every `wisp*`, `aiAgentGraduation*`, `supervisedKeyGrant*`, `orgMerge*`, `tenantCascade*`, export suites, strict `rls-coverage`, `db:check-drift`; `pnpm test-stack down`.
- [ ] The verify-first findings of Tasks 3, 4, 5, 6.
- [ ] Merge Danger and rollout (below).

---

### Task 10: Trust section (web)

**Files:** `WispTrustSection.tsx`, `apps/web/src/lib/wispTrustReport.ts` and tests; `en/settings.json`.

- The pilot row: "Proven restarts: N of M", the earliest proven date, the blocked reason in words; **Request promotion** (`runAction`, lane `wisp`) when eligible; the current promotion ("Promoted by <requester> and <approver> on <date>. Unattended action is off."), or why it no longer counts ("A failure after the promotion ended it."); **Remove promotion** (`runAction`, `promotionId`); "Promotion needs a second person to approve" when the reader is the only eligible operator.
- An older API without `promotion` renders no row.
- [ ] Tests: each state's sentence; request and revoke through `runAction`; no op key, id or code in text; parser drops unknown fields. **Mutation:** `fetchWithAuth` outside `runAction` → `no-silent-mutations` red. Commit (W-A).

### Task 11: Locale fan-out (Sonnet)

Every Task 10 key in the 7 other locales; `localeParity`; mutation: delete one `de-DE` key → red. Commit (W-B).

### Task 12: Combine, verify, browser pass

- [ ] Merge the web branch into the API branch (merge, no rebase); shared paths byte-identical.
- [ ] `astro check`, the web suite, `no-silent-mutations`, `localeParity`; Task 9's API checks on the combined tree.
- [ ] **Browser pass** (per-worktree stack, flag on, agent answers through the ingest paths): a person-approved restart, its `held` card, the proof read in the device's command history, the count rising; two people request and approve a promotion (one person alone cannot); "Unattended action is off"; a failure ends the promotion; acknowledging it does not restore it; revoke and re-promote; a site-restricted reader is withheld; no console errors; 800 px. Tear everything down and say what was left running.
- [ ] Open the one PR from the API branch.

---

## Acceptance (wave map W03a) → the test that proves it

| Item | Proved by |
|---|---|
| A proof is one durably reserved read after `held`, bound to the command, device, ownership and service, under live consent and the remote-tools policy | A2–A7 (Task 4), A4 (Task 3) |
| Credit needs `held` and a proof, recomputed when counted; the card is unchanged | A8–A11 (Tasks 4, 5) |
| A promotion needs two different people; one operator stays on Ask | A13 (Task 6) |
| Validity is derived at use; adverse events after it end it, acknowledged or not; the adverse event is the cutoff for re-earning | A12, A15, A16 (Tasks 5, 6, 8) |
| Revoke with provenance; re-promotion is a new id; merge revokes in its transaction | A17, A18 (Task 6) |
| The trust report shows progress and "promoted; unattended action is off" | A20 (Tasks 7, 10) |
| Nothing acts; the ordinary lane is unchanged | D1 reader contract; A19 |

## Merge Danger and rollout order

**Door:** one-way for the schema (a new table with RLS and triggers; three nullable columns and a trigger; one index), two-way for the code. With the flag off, nothing changes for anyone.

**Blast radius:** the promotion request and executor (ordinary lane unchanged, Wisp lane new), the four-eyes self-approval rule (one new exclusion), the org-merge transaction (one executor), the fix-watch `recover` sweep, the trust report.

| File | Locks |
|---|---|
| `140000-wisp-operation-promotions.sql` | new table; its foreign key takes SHARE ROW EXCLUSIVE on `organizations` (waits for an open org write, and org writes wait behind it), `lock_timeout 5s` |
| `140100-ai-agent-fix-watches-wisp-proof.sql` | brief ACCESS EXCLUSIVE on `ai_agent_fix_watches`, metadata only, `lock_timeout 5s` |
| `140200-ai-agent-fix-watches-wisp-proof-idx.sql` | `CREATE INDEX CONCURRENTLY`; on an interrupted build the API stops at start-up with the index named; drop it concurrently and restart (wave 2's recovery step) |

**During a roll:** an old worker runs `recover` without the proof step (no reads, no proof); the trigger refuses any proof write it could attempt. An old API serves the promote route without `lane` (the ordinary lane only, gated by the global flag) and does not list the Wisp row in the trust report; an old web ignores the new field. An old merge executor does not revoke Wisp promotions, so **no merge may run between the migration and full API parity** (Task 9 states the check). Turn the flag on only after every API and worker instance runs W03a.

**Rollout:** (1) deploy with the flag off; confirm parity; (2) set `BREEZE_WISP_EVIDENCE_ENABLED=true` in one region; (3) on our own tenant, approve restarts as cards and watch proof outcomes (the share of `no_proof` by reason); (4) once the count and the 14-day age are met, two people promote; the trust report shows "Unattended action is off".

**What a self-hoster sees:** nothing. Wisp is hosted-only (`config/env.ts:391-397`, `config/validate.ts:1829-1851`); the migrations apply, and no Wisp route answers.

## Known limits

- A heartbeat transaction left open past the proof's recording can still add an unnoticed stopped row once retention has removed the window (D5).
- macOS and the agent's own service never earn credit (D4).
- An agent too old to answer `get_service` with a matching result never earns credit. Silence cannot be told apart from a disconnected device; both are "no proof".
- One unreachable moment at the proof read loses that restart's credit for good.

**Left to W03b:** everything that acts (the outline). **Left to W04:** the public promise. **Left to W05:** Full auto.

## Document edits in this branch

- **Spec:** the dated note; §3.8 (re-check at the delivery claim, W03b); §4.2 term 4 (the promotion table, valid at use); §4.3 level 3; §4.5 (credit needs a proof); §5 (the new table); §6 (W3a and W3b rows); §9 (canary evidence is proven `held` from W03a).
- **Wave map:** waves table; Product defaults; C2, C3, C6, C7 ("Proof, W03a"), C8, C10, C11 (W03b's contract), new C12 (the promotion table); W03 split into W03a and W03b; W05; Wave plans rows.
