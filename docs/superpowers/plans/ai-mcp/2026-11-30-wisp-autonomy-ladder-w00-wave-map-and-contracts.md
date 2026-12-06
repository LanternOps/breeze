---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
tracking_issue: LanternOps/breeze#12956
---

# Wisp Autonomy Ladder: Wave Map and Cross-Wave Contracts

Corrected on 2026-12-01 to match wave 1's API part as built (PR #12975).

> **For agentic workers:** this is the orchestrator document. Each wave has its own plan (`2026-11-30-wisp-autonomy-ladder-wNN-*.md`) in the `superpowers:writing-plans` format. Where a wave plan and this document disagree on a **name, signature, column, value or error code**, this document wins and the wave plan is corrected. Where they disagree on behaviour, the spec wins. The spec's §8 decisions are final and are not reopened here.

**Goal:** One proposal record per fix Wisp wants, at every level. The level decides who may accept it: nobody (Record only), a person (Ask first), Breeze's policy for an operation that earned trust (Act within policy), or Breeze's policy for every qualified operation (Full auto).

**Spec:** `docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md` (decisions answered 2026-11-30).

Code facts below were read on this branch after merging `origin/main` at `fc40d200e5`. Each cites `path:line`. Anything not read is labelled **inferred**.

## Open rulings (owner)

Wave 1 does what the contracts below say on these two points. Each needs the owner's ruling; until then the rule stays as written.

1. **A standing-instruction check that fails.** Should a proposal whose standing-instruction check throws be stored, or retried?
   - Today: it is stored closed as `wisp_refused:standing_instruction_unverified` (C1a). This conflicts with the global constraint "A fault is not a refusal".
   - Option A: keep storing a refusal (today).
   - Option B: treat it as a fault that stores nothing, so the next assessment proposes again.
2. **A newer closed row for a concern that has a pending card.** Should a newer Record-only or refused row for the same concern take over the concern's link?
   - Today: yes. The newer row replaces `evidence.approvalIntentId` (C8), so the still-pending card leaves the concern's "needs you". It stays in the approvals inbox.
   - Option A: the newer closed row replaces the link (today).
   - Option B: the link stays on the pending card until that card is decided.

## Waves

Each wave ships on its own and leaves the product consistent. W02 to W05 get their detailed plan when they start: W02's storage choices depend on what W01's rows look like in production, and the W03b and W05 canary gates depend on evidence that earlier waves produce. W03 is split: W03a (evidence and promotion; nothing acts) and W03b (acting).

| Wave | Title | Flag | Needs first | Rigor |
|---|---|---|---|---|
| **W01** | One proposal history: Record only and a working Ask | none (Record only is opt-in; Ask is a repair) | PR #12957 merged. #12958 and #12945 are folded in. #12942 is separate and does not block | high (action_intents, migrations, tenancy) |
| **W02** | Honest verification, one proposal per effect, suspension | none (changes only Wisp-origin evidence and dedupe) | W01; #12955 | high (evidence ledger, possible new org tables) |
| **W03a** | Evidence and promotion: the proof read, credit, the Wisp promotion record. Nothing acts unattended | `BREEZE_WISP_EVIDENCE_ENABLED` | W02 | high (new org table, merge executor, four-eyes rule) |
| **W03b** | Act within policy, pilot `manage_services:restart` | `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, the existing `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` and W03a's `BREEZE_WISP_EVIDENCE_ENABLED` | To build: W03a (#13030), #12950 (#13019), #12951 (#13039), #12952's Wisp set (#13037), all merged. To switch on: evidence accrued and a promotion on our tenant, a live eval run, the global-flag inventory (W03b plan, entry conditions) | high (unattended execution) |
| **W04** | The public promise | none (docs) | W03b canary results | low |
| **W05** | Full auto | `BREEZE_WISP_FULL_AUTO_ENABLED` | W03b, W04; a suspension observed on a never-promoted operation | high (unattended execution) |

W01 and W02 cannot run in parallel: W02's effect guard and evidence filter key on W01's `wisp_assessment` trigger kind and `assessment_autonomy` column.

W01 already closes the unverified-credit fallback for Wisp-origin intents (C1c). Without that, the first approved card W01 makes possible would write an immutable `verified` evidence row. W02 adds the fix-watch that actually verifies.

## Prerequisite issues

Read with `gh issue view` on 2026-11-30.

| Issue | Recommendation | Reason |
|---|---|---|
| #12958 (assessment proposals are refused at creation and only logged) | **Folded into W01** | It is W01's Ask repair: the same finalizer code passes the scope and trigger and stores refusals. |
| #12945 (concern keeps showing "approval waiting" after the decision) | **Folded into W01** | The fix (expose the approval link only while the intent is pending) is the same intent-status read that produces W01's concern card states. Doing it separately builds that read twice. |
| #12942 (digest and nudge titles cut before the problem) | **Fixed separately, not a blocker** | It needs a product call on a concern headline field and edits prompts and digest text. W01's card states read the intent, not the summary, so W01 does not depend on its design. Both edit `apps/api/src/services/wisp/nudgeDigest.ts`, so whichever lands second rebases. |
| #12955 ("Max devices per run" is never read) | **Fixed separately first** (before W02) | Small UI and comment change with its own product call. W02 and W03b need the limits a partner reads to be the limits that apply. |
| #12951 (no way to stop a queued or running agent run) | **Fixed separately first** (before W03b) | It is a feature of every agent run, not of Wisp. W03b consumes its stop check at decision and dispatch. |
| #12950 (one profile can spend the triage agent's daily budget) | **Fixed separately first** (before W03b) | A per-profile budget split for every `triage` profile, with a product call on how to split. W03b needs assessments to keep their budget under alert bursts. |
| #12952 (no outcome evals for unattended prompts) | **Fixed separately first** (before W03b) | Eval infrastructure shared by several processes. **The issue as filed does not list Wisp assessment `propose_action` outcomes**; spec §9 requires one. Extend the issue before W03b starts. |

PR #12957 (digest "Open" goes to the waiting concerns) is open. W01's digest task builds on its `claimSamePageHashClick` change and its `WispPost` handling, so it must merge first.

## Product defaults (owner, 2026-11-30)

- A Tier 1 (read-only) proposal is stored as refused (`wisp_refused:tier_not_proposable`), like every other refusal.
- The digest review is capped at the 10 concerns behind that digest.
- Only the grantor changes a grant's level. A partner admin's brakes are pause and revoke.
- Ticket proposals stay refused, visibly (`wisp_refused:agent_policy_denied`), until a ticket scope exists.
- W02 defaults (the owner may change; the W02 plan names the task each changes): a new card for an effect is allowed as soon as the previous attempt has a verdict; Record-only repeats of an effect are suppressed for 24 hours; one person (interactive session, MFA, a reason) acknowledges failures.
- W03a defaults (the owner may change before W03a is switched on; the W03a plan's "Needs the owner" names each): macOS and the agent's own service earn no proof; one proof read within 2 hours of a `held` verdict; an agent-reported timeout stays adverse; ordinary-lane failures in the window block Wisp promotion. All four were confirmed by the owner on 2026-12-02.
- W03b defaults (the owner may change; W03b plan D15): a kill while an authorization waits withdraws it; "recently observed down" (a `stopped` reading at most 600 s old and at most 60 s in the future, database time); a decision only within 120 s of the proposal's creation and a claim only within 120 s of the decision, both enforced in the statements that act; a 15 s delivery deadline; approvers notified at once; one unattended attempt per device per 24 hours (and, ruled, one per assessment run); "could not confirm" suspends the operation until acknowledged; a failure learned late ends the promotion; a dropped connection during delivery is "could not confirm"; no thread post for person-approved attempts; an Ask sample for pilot cards in available orgs; socket acceptance and device-reported timeouts shown as unavailable.

## Global constraints (every wave)

- **One record.** Every assessment proposal is exactly one `action_intents` row at every level. No new table, no new status and no second store for proposal history (§8 decision 3). One identity per proposal: `(run, proposal ordinal)` (C1).
- **The model never accepts and never targets.** The model's tool surface stays read-only (`maxActionsPerRun: 0`, `apps/api/src/services/aiAgents/assessmentProfile.ts:145`). Only the finalizer submits a proposal. The target device, the org, the trigger and the level are server-resolved; model-supplied ids are inputs to be checked, never authority.
- **A level that is not built cannot be stored.** The API validator accepts only `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` (C3). W01 ships `['record_only', 'ask']`; W03b adds `act_within_policy` (W03a changes no level list); W05 adds `full_auto`.
- **Lowering is immediate; raising needs a pin.** Lowering any term takes effect at the next decision. Raising the revision maximum needs a new revision under the grantor's step-up, like unattended reads (`apps/api/src/services/wisp/grants.ts:457-536`).
- **Never acts outside the grantor's authority.** Release keeps intersecting the grantor's live authority (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts`).
- **Ladder governs actions only.** Concerns, nudges, digests, check-ins and specialist requests behave the same at every level (§8 decision 4).
- **A fault is not a refusal.** A transient infrastructure failure stores nothing and fails the finalizer item as today. Only a deterministic refusal becomes a closed row (C1b).
- **Migrations:** hand-written SQL, idempotent (every CHECK and index drop-then-add or guarded), no inner `BEGIN`/`COMMIT`, `SELECT set_config('breeze.scope', 'system', true);` first in every file (even one that writes no rows, per the precedent `apps/api/migrations/2027-01-22-120000-wisp-grants-unattended-reads.sql:11`). Names sort after the newest top-level `.sql` on the base branch; at plan time that is `2027-02-02-110100-device-mtls-renewal-request.sql`. Before committing, compare this branch's added files (`git diff --name-only --diff-filter=A origin/main...HEAD -- 'apps/api/migrations/*.sql'`) against `git ls-tree --name-only origin/main apps/api/migrations/ | grep -E '/[0-9]{4}-[^/]*\.sql$' | sort | tail -1`, and rename only your own unshipped file. Run `pnpm db:check-drift`.
- **A CHECK on a hot table is added `NOT VALID`.** A CHECK added to `action_intents`, `script_executions` or `automation_action_results` is added `NOT VALID` after `SET LOCAL lock_timeout`, and is validated (`VALIDATE CONSTRAINT`) in a following migration file. Precedent: C9.
- **Redefining a shared function copies its newest definition verbatim** and adds lines. Newest `action_intents_block_content_update()`: `apps/api/migrations/2027-01-19-110200-action-intents-origin-auth-epoch.sql:33-75`. Newest `wisp_grants_update_guard()` and `wisp_grants_insert_guard()`: `apps/api/migrations/2027-01-22-120000-wisp-grants-unattended-reads.sql:27-100`.
- **Status and kind columns are `text` + CHECK**, never `pgEnum`.
- **Every new column on an org-cascade table gets an export classification** in `CORE_TENANT_EXPORT_POLICY` (`apps/api/src/services/tenantExportPolicyRegistry.ts`). A new `org_id` table also goes in `CORE_ORG_CASCADE_DELETE_ORDER` and `orgMergeRegistry.ts`, plus the device lists when it has `device_id` (`docs/agents/tenancy-rls.md:45-57`).
- **New `apps/api/src/services` files** are classified in `apps/api/src/__tests__/parkedFanout.contract.test.ts` when it discovers them (a `devices` read or a Quick Support exclusion).
- **Tests:** Vitest beside source, red first. One API file: `cd apps/api && npx vitest run <path>`. One integration file: `pnpm test-stack up`, then `cd apps/api && npx vitest run --config vitest.integration.config.ts <path>`. Never `pnpm --filter <pkg> test -- --run <path>`. Vitest path filters are substring matches; check the reported file count.
- **CI traps:** `pnpm test` does not run the integration or RLS contract suites. The org-cascade and export-policy suites fail only under Integration Tests, never Test API. A stacked PR (base ≠ `main`) runs no CI: `gh workflow run CI --ref <branch>`. `orgMerge.test.ts` reds only in the full Test API run.
- **Typecheck:** `NODE_OPTIONS=--max-old-space-size=12288`; check tsc's own exit code; never pipe it to `tail`.
- **Web:** mutations through `runAction`; a new `en` locale key goes into all 8 locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`); web parsers that pick fields drop unknown ones (`apps/web/src/components/wisp/wispActivity.ts:17-39`, `apps/web/src/lib/wispGrant.ts:100-140`), so every new wire field is added to its parser and its parser test.
- **Settings rule 9** (`docs/agents/settings.md:25-28`): any PR that touches a `*Settings*` component states home, level, resolver and the before/after count in its description.
- **Public repo:** no hostnames, IPs, tenant names or people's names in code, tests, docs or PR text. Write requirements, not lists of gaps.

## Cross-wave contracts

### C1. Closed proposal (W01)

**Identity.** Every assessment proposal is identified by `(run, proposal ordinal)`, where the ordinal is its zero-based index in `outcome.assessment.proposedActions`. All three outcomes (card, Record only, refused) use one key:

```ts
// packages/shared/src/types/wispAutonomy.ts
export const WISP_PROPOSAL_IDEMPOTENCY_PREFIX = 'wisp-proposal:';
export function wispProposalIdempotencyKey(runId: string, ordinal: number): string; // `wisp-proposal:${runId}:${ordinal}`
```

Migration A adds `CREATE UNIQUE INDEX action_intents_wisp_proposal_uq ON action_intents (org_id, requesting_agent_run_id, idempotency_key) WHERE trigger_kind = 'wisp_assessment'`. It covers **every status**, unlike `action_intents_org_idem_uniq`, which covers live statuses only (`apps/api/migrations/2026-07-18-action-intents.sql:83-86`). Every writer of a Wisp row inserts with `ON CONFLICT (org_id, requesting_agent_run_id, idempotency_key) WHERE trigger_kind = 'wisp_assessment' DO NOTHING`, then selects and returns the existing row. There is no lookup before the insert, except under W02's effect lock (C7), where a writer reads its own identity first. The first stored outcome for an identity is final: a retry after a refusal returns the refused row.

`createActionIntent` already takes a caller-supplied key from any principal: `explicitKey` wins over the derived key unless there is task context (`intentService.ts:1057-1076`, `:2496-2514`). What must change:
- The key is derived **inside** `createActionIntent` from `wispAssessment` (below), not passed as `idempotencyKey`. An explicit `idempotencyKey` together with `wispAssessment` is rejected (`wisp_input_invalid`).
- Without `wispAssessment`, any caller-supplied `idempotencyKey` that starts with `wisp-proposal:` is rejected (`idempotency_key_reserved`). Otherwise an MCP caller could put the same key in the same org and take the live index first.
- The Wisp insert names the new index as its `ON CONFLICT` arbiter instead of the live one (`intentService.ts`). Postgres absorbs a conflict only on the named arbiter. The reserved prefix limits a live-index collision to the same proposal. Sequentially, the arbiter absorbs it. Two concurrent Ask inserts of the same proposal can still meet on the live index: the loser raises a unique violation, which `createActionIntent` maps to `idempotency_race`. That is a fault (C1b): the loser stores nothing, its finalizer item fails, and the winner's row is the one row for that identity.
- On a Wisp conflict, `createActionIntent` reads the existing row back and returns it (`isNew: false`) with no side effect and no audit. The existing replay branch stays as it is for every other caller.
- Consequence (accepted): two identical proposals at different ordinals of one run are two rows. W02's effect guard removes that duplication.

**Representation.** A proposal that nobody may accept is inserted **already terminal**:

| Column | Value |
|---|---|
| `status` | `'cancelled'` |
| `error_code` | `'wisp_record_only'` (Record only) or `'wisp_refused:<code>'`, `<code>` ∈ `WISP_PROPOSAL_REFUSAL_CODES` (C1a) |
| `policy_decision_state` | `'human_required'` (**load-bearing**, see the enumeration, row 5) |
| `policy_authorization_key`, `policy_snapshot_digest`, `policy_classification_version`, `policy_reservation_id`, `policy_kill_epoch` | `NULL` |
| `decided_at` | insert time |
| `decided_by_user_id`, `decided_via`, `decided_assurance_level`, `release_by` | `NULL` |
| `expires_at`, `approval_expires_at` | insert time (`expires_at` is NOT NULL; the reaper reads both; neither matters for a terminal row) |
| `idempotency_key` | `wispProposalIdempotencyKey(runId, ordinal)` |
| `correlation_id` | a fresh `randomUUID()`, as `createActionIntent` does for every non-MCP intent (`intentService.ts:3164`). NOT NULL with no default (`2026-07-18-action-intents.sql:54`). |
| `trigger_kind` / `trigger_ref_id` / `trigger_key` | `'wisp_assessment'` / the assessment run id / `wispAssessmentTriggerKey(concernId)` or `NULL` (C4). The finalizer checks `propose_cap` before it reads the concern, so a `propose_cap` row has `trigger_key NULL` and is linked from no concern, even when the model named one. |
| `assessment_autonomy` / `assessment_autonomy_reason` | the resolved level and its `reason` (C2) |
| `source`, `origin_principal_kind`, `origin_principal_id`, `requesting_agent_run_id` | `'ai_agent'`, `'ai_agent'`, the agent id, the run id (the actor CHECKs `action_intents_one_actor_chk`, `_agent_origin_chk`, `_agent_source_chk` require all four) |
| `scope_kind` / `scope_device_id` | `'device'` / the device, only when C5 resolved and validated it; else `NULL` |
| `result` | `NULL`. **Never** put the refusal reason in `result`: `nullIntentResultsBatch` nulls `result` on every terminal intent past the retention window (`apps/api/src/jobs/aiToolOutputRetention.ts:264-285`). |

Side effects of a closed insert: **none**. No `approval_requests` row, no `intent_outbox` row, no `ai_unattended_exposure` row, no push or in-app notification, no `triggerPolicyDecisionAttempt`. One `action_intent` audit event with outcome `cancelled` and `details.errorCode` (the existing shape at `apps/api/src/services/actionIntents/intentService.ts:3622-3650`).

Why `cancelled`: it is the only terminal status that means "withdrawn before any decision". `rejected` claims a person decided; `expired` claims a deadline passed; `completed`/`failed` claim execution. A row cancelled in its own creation transaction already exists: the no-approver branch of `runHumanFanout` (`intentService.ts:1454-1468`).

**Content columns.** A Record-only row carries the full content `createActionIntent` computes (arguments, `argument_digest`, `effect_digest`, summaries, tier, approval scope), so the record shows exactly what would have been sent. A refused row carries no executable payload:
- `arguments = { action }` when the proposal had a string `action` matching `^[a-z][a-z0-9_]{0,63}$`, else `{}`;
- `argument_digest = computeArgumentDigest(canonicalizeArguments(...))` over those redacted arguments (`apps/api/src/services/actionIntents/canonicalize.ts`);
- `effect_digest NULL`;
- `risk_tier` = the effective tier the finalizer computed, clamped to 1..4;
- `target_summary` server-built (device display name, else hostname, else `'Target not resolved'`);
- `impact_summary = 'Not sent for approval: <refusal code>'`;
- `reason` = the proposal's reason, as on a card;
- `approval_scope = 'four_eyes'` (never decided, so the strictest scope); `classification_version` keeps its column default;
- `requesting_client_label` = the agent's name, and the AI-origin columns from the run's principal.

The operation key cannot use `action_intents.operation_key`, which `action_intents_task_link_chk` ties to a task (`apps/api/migrations/2026-10-14-100000-ai-operator-thin-slice.sql:477-480`). It is derived from `action_name` + `arguments.action` with the shared `canonicalPolicyKey`.

Content is immutable from the first write. Every content column above is in `action_intents_block_content_update()` (newest definition `2027-01-19-110200-action-intents-origin-auth-epoch.sql:33-75`); W01 adds `assessment_autonomy` and `assessment_autonomy_reason`. The content hash (`argument_digest`) is computed once at insert and never recomputed.

**Where the branch lives.**
- `createActionIntent` gains **one** input, required together and internal-only:

  ```ts
  wispAssessment?: {
    level: SelectableAssessmentAutonomyLevel; // = ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS[number]
    reason: string;            // the resolver's reason, 1..200 chars
    ordinal: number;           // proposal ordinal in the run, a non-negative safe integer
    concernId: string | null;  // for the trigger key; a canonical lowercase UUID or null
  };
  ```

  From it, `createActionIntent` derives everything else: the trigger (`{ kind: 'wisp_assessment', refId: run.id, key: wispAssessmentTriggerKey(concernId) }`), the idempotency key, the two level columns, and "closed at insert" (`level === 'record_only'`). It is validated first, before any other check. These are refused (`wisp_input_invalid`), so no inconsistent combination can be expressed:
  - a caller-supplied `trigger` with kind `wisp_assessment` (without `wispAssessment`);
  - `wispAssessment` from any principal other than `ai_agent`;
  - a `trigger` or an explicit `idempotencyKey` alongside `wispAssessment`;
  - `task`, `planApproval`, `autonomy`, `sweepAct` or `coordinatorCarrier` alongside `wispAssessment`;
  - a level outside the selectable list, a missing or over-long reason, a bad ordinal, or a `concernId` that is not a canonical lowercase UUID.
- **Every Wisp row is `human_required` in W01.** `createActionIntent` stamps `policy_decision_state = 'human_required'` on every row with `wispAssessment`, Ask cards included, instead of calling `resolvePolicyDecisionState`. It never calls `triggerPolicyDecisionAttempt` for a Wisp row. It skips the script-reviewer lane for every Wisp row. No Wisp row can be decided by policy or by the script reviewer in W01, W02 or W03a. W03b and W05 change this (see their sections).
- At `record_only` it runs the creation checks a card runs (tier, scope, argument match, agent guardrails), then inserts the row closed. It skips the ticket autonomy evaluator, the script-proposal claim, the operation reservation, the human fan-out and both outbox inserts (`intentService.ts`).
- Refusals: `recordRefusedProposal(input: RecordRefusedProposalInput)` in a new `apps/api/src/services/actionIntents/closedProposal.ts`. The finalizer calls it when its own checks refuse, or when `createActionIntent` throws an `ActionIntentError` classified as a refusal (C1b). The input carries the agent's auth, the run, the partner, the ordinal, the tool, its input, the reason, the tier, the refusal code, the level (`SelectableAssessmentAutonomyLevel`) and its reason, the concern id and the C5 target (or `null`). It re-reads the run under system context and refuses (`wisp_input_invalid`) a flow principal, any principal that is not the run's own `ai_agent`, and a run that is not a granted assessment run or does not match the input. It writes the same identity and the same lifecycle columns, which both writers take from the leaf module `apps/api/src/services/actionIntents/closedProposalLifecycle.ts`: the constant `CLOSED_PROPOSAL_LIFECYCLE` and the function `closedProposalLifecycle(now)` that adds the insert-time columns. `closedProposal.ts` re-exports both.
- The finalizer (`apps/api/src/services/aiAgents/assessmentFinalizer.ts`, `applyProposals`) chooses between the three outcomes.

**C1a. Refusal codes** (`WISP_PROPOSAL_REFUSAL_CODES`, `packages/shared/src/types/wispAutonomy.ts`):

| Code | Raised by | From |
|---|---|---|
| `propose_cap` | finalizer | ordinal ≥ `AI_AGENT_LIMIT_DEFAULTS.maxActionsPerRun` (`assessmentFinalizer.ts:272`) and < the row ceiling |
| `concern_not_in_org` | finalizer | model-named concern not visible in the run's org (`assessmentFinalizer.ts:277-282`) |
| `tier_not_proposable` | finalizer | effective tier ≤ 1 (`:286-290`) |
| `tool_blocked` | finalizer / create | tier ≥ 4, human-only tool, coordinator carrier (`:293-296`); `tool_blocked`, `coordinator_carrier_only` |
| `not_tier3` | create | `tool_not_tier3` |
| `unknown_arguments` | finalizer | `findUnknownInputKeys` (`:301-305`) |
| `outside_ceiling` | finalizer / create | `CeilingViolationError` (`:309-317`); `site_ceiling` |
| `standing_instruction` | finalizer | standing-instruction `refuse` (`:329-331`) |
| `standing_instruction_unverified` | finalizer | the standing check threw (`:334-338`) |
| `target_unresolved` | C5 / create | a device tool whose target is not exactly one device in its `deviceArgs`, or a malformed device argument; the `run_script` group-target codes `group_target_invalid`, `group_target_not_found`, `group_target_no_targets`, `group_target_partner_unsupported`, `group_target_too_large`, `group_target_out_of_scope` |
| `target_indirect` | C5 | a call that names a device on a tool outside `DEVICE_COMPLETE_TARGET_TOOLS` |
| `target_not_in_org` | C5 / create | device id not a UUID, device missing, or device in another org; `scope_device_invalid`, `org_argument_mismatch`, `topology_site_mismatch` |
| `target_outside_reach` | C5 | device site outside the grant's live site terms for the org (see C5 for when this can occur) |
| `scope_argument_mismatch` | create | `scope_argument_mismatch` |
| `agent_policy_denied` | create | `agent_policy_denied` (every non-device mutating proposal, including tickets, until a ticket scope exists) |
| `effect_unpinnable` | create | `effect_digest_unresolvable` (`intentService.ts:3501-3502`) |
| `script_not_runnable` | create | `proposal_not_runnable` (`:3345`) |
| `create_refused` | create | a refusal-class code not named above. W01 maps the `diagnose_connectivity` proposal codes to it: `topology_session_required`, `topology_site_unavailable`, `topology_ai_disabled`, `ai_not_configured`, `topology_permission_denied`, `diagnostics_disabled`, `graph_revision_changed`, `diagnostic_not_plannable`, `invalid_input`. A reader that meets a refusal code it does not know also reads it as `create_refused` (`parseWispClosedErrorCode`). |

**Row ceiling.** `ASSESSMENT_MAX_PROPOSAL_ROWS_PER_RUN = 10`. Ordinals below `maxActionsPerRun` (default 3, `packages/shared/src/types/aiAgents.ts:335`) get a real outcome. Ordinals from there up to 9 are stored as `wisp_refused:propose_cap`. Ordinals ≥ 10 write no row and add one `propose_overflow` entry each to `outcome.assessmentSkipped`, which is the run's count. Why 10: it is the validator's maximum for `maxActionsPerRun` (`packages/shared/src/validators/aiAgents.ts:46`), so no configurable per-run cap can exceed it. It also matches the per-run raise cap `ASSESSMENT_MAX_RAISES_PER_RUN = 10` (`assessmentFinalizer.ts:84`). With `ASSESSMENT_MAX_RUNS_PER_HOUR = 6` (`assessmentProfile.ts:30`), the worst case is 60 proposal rows per org per hour.

**C1b. Refusal or fault.** Every `ActionIntentError` code `createActionIntent` can throw (`intentService.ts:1649-3507`, enumerated by reading every `new ActionIntent*Error`):

| Class | Codes | Finalizer does |
|---|---|---|
| **Refusal** (deterministic for this proposal) | `agent_policy_denied`, `tool_blocked`, `tool_not_tier3`, `coordinator_carrier_only`, `site_ceiling`, `scope_device_invalid`, `scope_argument_mismatch`, `org_argument_mismatch`, `topology_site_mismatch`, `effect_digest_unresolvable`, `proposal_not_runnable`; the six `run_script` group-target codes (→ `target_unresolved`); the nine `diagnose_connectivity` proposal codes, `invalid_input` among them (→ `create_refused`); W02's `wisp_effect_unkeyable` (→ `create_refused`, C7). The C1a table gives each mapping. | store a `wisp_refused:<C1a code>` row |
| **Fault** (transient, or a caller bug that must surface) | `fanout_failed` (wraps every non-`ActionIntentError` DB/RLS failure), `idempotency_race` (also a concurrent same-proposal insert that met the live index, C1 "Identity"), `idempotency_conflict`, `agent_run_invalid`, `agent_target_invalid` (wraps any throw from target resolution), `org_resolution_failed`, `connection_unavailable`, `operation_replay`, `too_many_pending_actions`; and the codes no assessment can reach because the finalizer never passes their inputs: `agent_source_mismatch`, `builtin_intent_invalid`, `external_tool_not_allowed_for_agent`, `flow_*`, `invalid_*` (except `invalid_input`, a refusal above), `invoked_flow_not_allowed`, `mcp_proposal_autonomy_not_allowed`, `plan_approval_invalid`, `principal_not_supported`, `scope_not_allowed`, `scope_ticket_invalid`, `task_context_*`, `tool_not_in_agent_allowlist`; the new `wisp_input_invalid` and `idempotency_key_reserved` | store nothing; rethrow so `item()` fails and the run returns `assessment_partially_applied` (`assessmentFinalizer.ts`). The next assessment proposes again. |
| Unknown code | anything not listed | **fault** (fail closed to "not stored", visible in error tracking) |

`classifyCreateError(err: ActionIntentError): { kind: 'refusal'; code: WispProposalRefusalCode } | { kind: 'fault' }` holds this table. A test pins its keys to the codes found in the source, so a new code fails the test until it is classified.

**C1c. Evidence (W01).** `watchReleasedIntent` (`apps/api/src/jobs/intentReleaseWorker.ts:625-710`) gains a Wisp arm after the sweep arm (`:648-681`) and before the unconditional `verified` credit (`:682-698`): `anchor.triggerKind === 'wisp_assessment'` returns `null` and credits nothing. W02 replaces the body of that arm with the fix-watch.

**The proof: every path that changes an intent's status.** I searched every `update(actionIntents)`, `UPDATE ${actionIntents}` and `UPDATE action_intents` in `apps/api/src` (non-test), and every `transitionIntent(` caller.

| # | Path | Predicate on the current status | Can it move a terminal row? |
|---|---|---|---|
| 1 | Human decide: `decideApprovalRequest` CAS (`apps/api/src/services/approvals/decideApprovalRequest.ts:2062-2076`) | `status = 'pending_approval'`; it also needs an `approval_requests` row, which a closed row never gets | No |
| 2 | Report-suspicious reject (`apps/api/src/routes/approvals.ts:1452-1460`) | `status = 'pending_approval'` | No |
| 3 | Script-proposal deny: `denyIntentForProposal` (`apps/api/src/services/scriptProposals/intentLink.ts:30-33`) | `status = 'pending_approval'` | No |
| 4 | Policy authorize CAS in `runAuthorizeTransaction` (`apps/api/src/services/actionIntents/policyDecide.ts:373-395`) | `status = 'pending_approval' AND policy_decision_state = 'unattempted'` | No |
| 5 | Policy degrade: `attemptPolicyDecision` → `degradeToHumanRequired` → `runDeferredHumanFanout` (`policyDecide.ts:516-523`, `:246-261`; `intentService.ts:3731`, CAS `:3820-3824`) | **`policy_decision_state = 'unattempted'` only, no status predicate.** With the policy-decide flag off, `attemptPolicyDecision` degrades *before* its status check (`policyDecide.ts:518-523` vs `:526`). | **Yes, for a terminal row still marked `unattempted`** (for example an intent cancelled or expired before its policy attempt ran). The winning fan-out gives every eligible approver an approval card for that terminal intent. With zero eligible approvers it runs row 6, which turns an `expired` row into `cancelled` and emits an `intent_cancelled` outbox event. |
| 6 | No-approver cancel inside `runHumanFanout` (`intentService.ts:1465-1468`, outbox `:1490-1494`) | `WHERE id = $1` only | At creation it acts on the row's own insert. Reached through row 5, it rewrites any status (including `expired` → `cancelled`) plus `error_code` and `decided_at`, and publishes `intent_cancelled`. |
| 7 | `cancelActionIntent` (`intentService.ts:4014-4018`; also called from `apps/api/src/services/mcpIntentCreation.ts:329`) | `status IN ('pending_approval','approved')` | No |
| 8 | `transitionIntent` (`intentService.ts:4175-4181`). Callers: `intentReleaseWorker.ts:282` executing→approved, `:753` executing→terminal (`terminalizeIntent`), `:1267` approved→executing (`releaseApprovedIntent`); `aiAgentSdk.ts:951` executing→terminal, `:3123` approved→executing | `status IN (<from>)`; every caller passes a live from-status | No |
| 9 | Task dispatch: `claimTaskLinkedIntentForDispatch` (`apps/api/src/services/aiOperator/dispatchClaim.ts:217-224`), `revertTaskLinkedDispatchClaim` (`:283-286`) | `approved` / `executing` | No |
| 10 | Flow claims: `casIntentApprovedToExecuting` (`apps/api/src/services/flows/intentClaimStore.ts:183-190`), `casIntentApprovedToCancelled` (`:200-205`) | `approved` | No |
| 11 | `revokeIntentsForSubject` (`apps/api/src/services/actionIntents/revokeIntentsForSubject.ts:72-86`) | `pending_approval`, `approved` | No |
| 12 | `bumpPlanRevisionInTx` (`apps/api/src/services/aiOperator/planApproval.ts:918-925`) | `pending_approval`, `approved` | No |
| 13 | `cancelOpenFlowRunIntents` (`apps/api/src/services/flows/versions.ts:557-565`) | `pending_approval`, `approved` | No |
| 14 | Reaper `reapExpiredIntents` (`apps/api/src/jobs/intentExpiryReaper.ts:158-181`) | `pending_approval`, `approved` | No |
| 15 | Reaper `reapStaleExecutingIntents` (`intentExpiryReaper.ts:222-240`) | `executing` | No |
| 16 | `closeOutUndecidedIntent` (`apps/api/src/services/actionIntents/intentExpiry.ts:173-180`) | `pending_approval` | No |
| 17 | Kill-and-clear | Writes no intent. Bumps the kill epoch; release refuses a policy-decided intent whose stamped epoch differs (`agentReleaseAuthority.ts:465`) | n/a |

Writers that touch a terminal row, or its child records, without changing its status:
- `result`: `aiToolOutputRetention.ts:275-285`; `intentExpiryReaper.ts:387-393` (completed only); `resultSecrets.ts:107-119`.
- `decided_by_user_id` falls to `NULL` when the deciding user is deleted (FK `ON DELETE SET NULL`, `apps/api/src/db/schema/actionIntents.ts:433-435`).
- Scope tombstones:
  - ticket deletion (`scope_ticket_id`, FK `ON DELETE SET NULL (scope_ticket_id)`, `apps/api/migrations/2026-10-13-100100-action-intents-ticket-delete-tombstone.sql:9-12`);
  - `ticketService.ts:4236-4239` and `ticketMerge/movers.ts:59` in every status;
  - device-org moves (`moveDeviceOrgInTransaction.ts:883` live only, `:935` every status for tickets of the moved device);
  - `deviceInstallBoundary/handlers/workInFlight.ts:70-72` live only;
  - device deletion (`scope_device_id` FK `ON DELETE SET NULL`, `actionIntents.ts:257`).
- `dispatch_started_at` (`callerVerification/dispatch.ts:165`).
- Child records: the approval reaper expires pending `approval_requests` (`apps/api/src/jobs/approvalExpiryReaper.ts:76-91`); the outbox publisher stamps `intent_outbox.published_at` (`apps/api/src/jobs/intentOutboxPublisher.ts:303-309`); the exposure retention job deletes old `ai_unattended_exposure` rows (`apps/api/src/jobs/aiUnattendedExposureRetention.ts:54-57`). A closed proposal has none of these child records.

Database: `action_intents` has no status guard today. Its triggers are the content deny-list and the `status_changed_at` stamp (`2027-01-04-121000-action-intents-status-changed-at.sql:31-46`). `flow_runs` has the guard this design wants (`2027-01-07-140000-flow-webhooks-tools-budgets.sql:170-172`).

**Result.**
- No path approves, releases or executes a terminal row.
- One path, rows 5 and 6 together, can move a terminal row today. On a terminal row still marked `unattempted`, it gives eligible approvers approval cards. With zero approvers, it turns an `expired` row into `cancelled` and emits a cancellation outbox event. So "no path moves a terminal row to another status" is false for that one case.
- A closed proposal is inserted `human_required`, so row 5's CAS loses and the closed proposal is inert. This needs no weakened check.
- W01 makes this structural three ways:
  - the closed insert stamps `human_required`;
  - row 5's CAS gains `status = 'pending_approval'`;
  - a new trigger, `action_intents_terminal_status_final`, refuses any change to `status` or `error_code` once the status is terminal.
- W01 adds two tests: an integration test that calls every path in this table against a closed row, and a static test that fails when a new status writer appears.

### C2. `resolveAssessmentAutonomy` (W01 creates; W03b and W05 extend)

`apps/api/src/services/wisp/assessmentAutonomy.ts` (new). The resolver is pure; the file also holds one reader:

```ts
export type AssessmentAutonomyTerm =
  | 'agent_policy' | 'grant_revision' | 'grant_live' | 'admission'
  | 'operation' | 'rollout_flag' | 'not_built';

export interface AssessmentAutonomyTerms {
  /** ceiling_snapshot.assessmentAutonomy of the run's pinned revision; null = absent = 'ask'. */
  revisionMax: AssessmentAutonomyLevel | null;
  /** wisp_grants.assessment_autonomy, read live. */
  live: AssessmentAutonomyLevel;
  /** the run's policy_snapshot.wispAssessmentAutonomy.level; null at admission itself. */
  admitted: AssessmentAutonomyLevel | null;
  /** canonicalPolicyKey of the proposal; null at admission. */
  opKey: string | null;
  // W03b (plan D3, D13): the resolver stays about the LEVEL. Its `rollout_flag` term is
  //   wispActingAvailable(orgId) (off → act_within_policy resolves to ask), and the clamp reads
  //   ASSESSMENT_AUTONOMY_BUILT_LEVELS (C3). The policy, promotion, suspension, history, exposure
  //   and observation terms are NOT resolver terms: they are terms of the eligibility function
  //   (C11), each with its own reason, so none is collapsed into a level code. W03a adds no term.
  // W05 adds: flags.fullAuto here; policy.fullAutoAllowed and "qualified at the consented
  //   version" as eligibility terms (C11).
}

export interface AssessmentAutonomyResolution {
  level: AssessmentAutonomyLevel;
  /** the term that set `level` below the grantor's live choice; null when nothing did. */
  limitedBy: AssessmentAutonomyTerm | null;
  /** stable machine code, ≤ 200 chars, e.g. 'grant_live:record_only', 'not_built:act_within_policy'. */
  reason: string;
}

export function resolveAssessmentAutonomy(terms: AssessmentAutonomyTerms): AssessmentAutonomyResolution;

/** One-row read of the grant's live level under system context. A missing, non-active or expired grant, or a value outside the four levels, reads as 'record_only'. */
export async function readLiveAssessmentAutonomy(grantId: string): Promise<AssessmentAutonomyLevel>;

/** The terms from a resolved grant ceiling; `live` overrides the ceiling's live level with a fresher read. */
export function termsFromCeiling(
  ceiling: Pick<GrantCeiling, 'assessmentAutonomy'>,
  opts: { admitted: AssessmentAutonomyLevel | null; live?: AssessmentAutonomyLevel; opKey: string | null },
): AssessmentAutonomyTerms;
```

`AssessmentAutonomyTerm` is derived from the shared `ASSESSMENT_AUTONOMY_TERMS` (exported from `wispAutonomy.ts` with `AssessmentAutonomyTermName`), so the shared snapshot type `AiAgentSnapshotAssessmentAutonomy` (`packages/shared/src/types/aiAgents.ts`) names the same terms. The highest built level is the highest level in `ASSESSMENT_AUTONOMY_BUILT_LEVELS` from W03b (until then, `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS`, which is the same list).

Rule: take the minimum by `ASSESSMENT_AUTONOMY_RANK` of every term, then clamp to the highest built level (`ASSESSMENT_AUTONOMY_BUILT_LEVELS` from W03b) (`not_built`). Ties name the first term in this order: `admission`, `grant_live`, `grant_revision`, `agent_policy`, `rollout_flag`, `operation`, `not_built`. A `null` revision max reads as `'ask'`.

`GrantCeiling.assessmentAutonomy: { pinned: AssessmentAutonomyLevel | null; live: AssessmentAutonomyLevel }` is filled by `resolveGrantCeiling` (`apps/api/src/services/wisp/grantAuthority.ts:691-766`) from the revision snapshot and the grant row it already reads.

Callers:

| Caller | Wave | `admitted` | `live` | `opKey` | Writes / effect |
|---|---|---|---|---|---|
| Admission, `createAndEnqueueAgentRun`, assessment profile only (`apps/api/src/services/aiAgents/runService.ts`, after the grant ceiling at `:1407-1439`) | W01 | `null` | from the ceiling | `null` | `policy_snapshot.wispAssessmentAutonomy = { level, limitedBy, reason }`. This is an optional key on `AiAgentPolicySnapshot`; absent reads as `'ask'`; no version bump (precedent: `supervisedActionKeys`, `packages/shared/src/types/aiAgents.ts:625-631`) |
| Finalizer, **per proposal** (`assessmentFinalizer.ts` `applyProposals`) | W01 | snapshot value | `readLiveAssessmentAutonomy(grantId)` re-read immediately before each proposal; the finalizer's single ceiling read (`:519`) is not reused for the level | proposal key | `action_intents.assessment_autonomy` and `assessment_autonomy_reason`; `record_only` → closed row |
| The Wisp branch of the `intent_created` consumer, `decideWispUnattended`, deciding candidacy from the committed row (C11) | W03b | snapshot value | live | intent key | pass inside the 120 s window: `approved` by policy (`wisp_unattended_reason = 'authorized'`, `wisp_decision_promotion_id`), the pending approval requests closed as handled by policy. A completed refusal: `person:<reason>`, final; the card already exists and its approvers were notified at creation. A read fault records nothing. An Ask sample records `sample:<reason>` and never authorizes |
| The claim and delivery (`deliverWispUnattended`): one transaction with C11's locks; every term read on that transaction's executor, comparing only the promotion id and kill epoch with the decision; then a nested transaction that inserts the command, claims it and binds it in a statement that also requires `release_by > clock_timestamp()` | W03b | snapshot value | live | intent key | a refusal ends the attempt `cancelled`, `wisp_withdrawn:<reason>`, nothing created for the agent. Not sent (a refusal before the hand-off leaves the claiming process) → command `cancelled`, intent `failed`, `not_dispatched`, `wisp_not_delivered`. Otherwise wait for the device result; none → `indeterminate` ("could not confirm": suspends, C11). |

### C3. Grant field (W01)

- Shared (`packages/shared/src/types/wispAutonomy.ts`): `ASSESSMENT_AUTONOMY_LEVELS = ['record_only', 'ask', 'act_within_policy', 'full_auto'] as const`; `AssessmentAutonomyLevel`; `ASSESSMENT_AUTONOMY_RANK: Record<AssessmentAutonomyLevel, 0 | 1 | 2 | 3>`; `ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS` (W01: `['record_only', 'ask']`) and its type `SelectableAssessmentAutonomyLevel`. W03b adds `ASSESSMENT_AUTONOMY_BUILT_LEVELS = ['record_only', 'ask', 'act_within_policy']` (`BuiltAssessmentAutonomyLevel`): the type and check of `wispAssessment.level`, `recordRefusedProposal`'s level, the finalizer fallback and the resolver clamp read the built list; the selectable list keeps `['record_only', 'ask']` and means "selectable with no step-up and no flag". Whether `act_within_policy` is offered is decided by the server per request (`WispGrantDto.assessmentAutonomySelectable`, on the grants route and the thread payload's grant alike, `act_within_policy` only while `wispActingAvailable(orgId)` holds for an org the grant reaches), and raising to it carries the choice through `GET /wisp/grants/preview?assessmentAutonomy=act_within_policy` (the level is in the snapshot and its hash), the `wisp_grant` step-up mint for that hash, and `POST /wisp/grants/:id/refresh { stepUpGrantId, assessmentAutonomy }`, which consumes an actual factor (2FA off → 409 `step_up_unavailable`, never the `mfa_disabled` pass-through), pins the revision and sets the live level in one UPDATE that compares the prior `status`, `unattended_reads`, `current_revision_id` and `assessment_autonomy` (a mismatch refuses `grant_changed`). A refresh that does not name a level copies the current revision's pinned level, so an unrelated refresh keeps a level-three grant at level three. With availability off a raise is 400 `level_not_available`, and a stored `act_within_policy` resolves to `ask` (`limitedBy: 'rollout_flag'`). Lowering stays the settings PATCH (immediate, no step-up). No grant column is added: the claim reads the grant afresh within the authorization's 120 s life. A re-raise makes a new revision, so an attempt decided under the old revision is withdrawn. Refresh compares the current values of the four fields; an intervening edit that restores all four is not detected (W03b plan D10, D15). W03a changes no level list.
- Shared helpers in the same file:
  - `isSelectableAssessmentAutonomyLevel(value)`;
  - `toAssessmentAutonomyLevel(value)`: a value outside the four levels reads as `'record_only'`, never higher;
  - `minAutonomyLevel(a, b)`;
  - `ASSESSMENT_AUTONOMY_TERMS`, `AssessmentAutonomyTermName` (C2);
  - `ASSESSMENT_AUTONOMY_REASON_MAX = 200`;
  - `WISP_RECORD_ONLY_ERROR_CODE = 'wisp_record_only'`, `WISP_REFUSED_ERROR_PREFIX = 'wisp_refused:'`, `wispRefusedErrorCode(code)`, `parseWispClosedErrorCode(errorCode)`;
  - `CONCERN_PROPOSAL_STATES`, `ConcernProposal` (C8).
- Live column `wisp_grants.assessment_autonomy text NOT NULL DEFAULT 'ask'`, CHECK `wisp_grants_assessment_autonomy_chk` naming all four values (drop-then-add, so the migration re-runs). Drizzle `assessmentAutonomy`. Export classification `included` (`tenantExportPolicyRegistry.ts:1206`).
- `wisp_grants_update_guard()` gains, in the unattended-reads pattern:
  - only the grantor (or system scope) may change the value;
  - a value ranked above `'ask'` requires the current revision's `ceiling_snapshot->>'assessmentAutonomy'` to rank at least as high, checked when the value rises or the revision pointer moves;
  - when `current_revision_id` falls to NULL, a value above `'ask'` falls to `'ask'`.
- `wisp_grants_insert_guard()`: outside system scope, a new grant starts at `'ask'` or `'record_only'`.
- Revision key `ceiling_snapshot.assessmentAutonomy?: AssessmentAutonomyLevel` (`WispCeilingSnapshot`, `apps/api/src/db/schema/wisp.ts:51-74`; `wispCeilingSnapshotSchema`, `grantAuthority.ts:667-676`). It is folded into `ceilingSnapshotHash` (`grantAuthority.ts:373-386`) **only when present and not `'ask'`**, so every existing revision keeps its hash.
- **W01 has no writer for the revision key.** The only two revision writers are `createGrant` and `refreshGrant` (`apps/api/src/services/wisp/grants.ts:413`, `:489`). W01 changes neither to write the key, and W01 adds no `buildGrantSnapshot` option for it. Every revision therefore pins at most `'ask'`, and the DB guard keeps every grant's live value at or below `'ask'`. A W01 test asserts that both writers produce snapshots without the key and that no other revision insert exists. W03b adds the writer through `refreshGrant` under step-up (C3).
- API: `PATCH /wisp/grants/:id/settings` accepts `assessmentAutonomy: z.enum(ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS)`. Grantor only (`WispGrantError('forbidden')` otherwise). A level outside the selectable list is a 400 at the route; `updateGrantSettings` called directly refuses it with `WispGrantError('settings_out_of_bounds')`. No step-up: both selectable levels are at or below the default pin `'ask'`. Audited in `wisp.grant.settings_changed` `from`/`to`. `WispGrantDto` and the thread payload carry `assessmentAutonomy: AssessmentAutonomyLevel` (the live value).

### C4. Trigger kind `wisp_assessment` (W01)

- `REMEDIATION_TRIGGER_KINDS` (`packages/shared/src/types/remediationTrigger.ts:6-9`) gains `'wisp_assessment'`.
- One migration widens all three CHECKs from `2026-10-16-182900-remediation-trigger-provenance.sql`: `action_intents_trigger_kind_chk`, `script_executions_trigger_kind_chk`, `automation_action_results_trigger_kind_chk`. Each is re-added `NOT VALID` and validated by a following file (C9). The other two take the kind when a released intent's trigger is propagated (inferred from `scriptExecution.ts` copying `input.trigger.kind`; not traced through the release worker).
- `wispAssessmentTriggerKey(concernId: string | null): string | null` → `buildTriggerKey(['wisp_assessment', 'concern', concernId])`, `null` without a concern.
- `wispAssessmentTriggerKey` also returns `null` for an empty or blank concern id.
- Only `createActionIntent` (from `wispAssessment`) and `recordRefusedProposal` stamp this kind. Both require the `ai_agent` principal of a run with `profile = 'assessment'` and a `grant_id` (`wisp_input_invalid` otherwise). `createActionIntent` also refuses a run with a `device_id`: an assessment run is device-less, and the guardrails refuse an unscoped mutating call only when the run has no device. W03b's scoped-gate allowance keys on this kind, so no other path may stamp it.
- `action_intents.assessment_autonomy text NULL` and `action_intents.assessment_autonomy_reason text NULL`, with these CHECKs:
  - `action_intents_assessment_autonomy_chk`: `NULL` or one of the four values;
  - `action_intents_assessment_autonomy_reason_chk`: `char_length(assessment_autonomy_reason) <= 200`;
  - `action_intents_assessment_autonomy_origin_chk`: `(trigger_kind IS NOT DISTINCT FROM 'wisp_assessment') = (assessment_autonomy IS NOT NULL) AND (assessment_autonomy IS NULL) = (assessment_autonomy_reason IS NULL)`.

  Both columns are immutable (added to the content deny-list) and both are export `included`.

### C5. Device target resolution (W01)

`resolveProposalDeviceTarget` in `apps/api/src/services/wisp/proposalTarget.ts` (new):

```ts
export type ProposalTarget =
  | { kind: 'device'; deviceId: string; displayName: string }
  | { kind: 'none' }                       // the tool names no device argument
  | { kind: 'refused'; code: Extract<WispProposalRefusalCode, 'target_unresolved' | 'target_indirect' | 'target_not_in_org' | 'target_outside_reach'> };

export async function resolveProposalDeviceTarget(input: {
  toolName: string;
  args: Record<string, unknown>;
  orgId: string;          // the run's org, never the model's
  ceiling: GrantCeiling;  // the finalizer's live ceiling
}): Promise<ProposalTarget>;
```

- Device argument names come from the tool registry's `deviceArgs` (`aiTools.get(toolName)?.deviceArgs`, as `resolveIntentTargetScope` reads them, `apps/api/src/services/actionIntents/intentApprovers.ts:328-341`). No `deviceArgs` → `none`.
- Each device argument must be absent, `null`, a non-empty string or an array of non-empty strings. Anything else → `target_unresolved` (a malformed argument is never read as "no device"). This is checked first.
- A tool with `deviceArgs` that is not in `DEVICE_COMPLETE_TARGET_TOOLS` (`intentApprovers.ts`):
  - a call that names no device → `none`. No scope is passed, and `createActionIntent`'s agent guardrails refuse a mutating call that is not device-bound, stored as `agent_policy_denied`. This is how a ticket proposal (`manage_tickets` declares an optional `deviceId`) is stored refused, as the owner default requires;
  - a call that names one or more devices → `target_indirect`. `assertArgsMatchScope` only knows `deviceId`/`deviceIds` (`apps/api/src/services/actionIntents/intentTargetScope.ts`), so a scope on any other tool would not be proved.
- For a tool in `DEVICE_COMPLETE_TARGET_TOOLS`, the union of string and string-array values in those arguments must be exactly one distinct id, else `target_unresolved`.
- An id that is not a UUID → `target_not_in_org`. Otherwise the device is read under system context. It must exist with `org_id = orgId` (`target_not_in_org`; a missing device and another org's device give the same answer). Its `site_id` must be allowed by `ceilingSiteIdsForOrg(ceiling, orgId)` (`grantAuthority.ts`), where `null` means unrestricted (`target_outside_reach`).
- **When `target_outside_reach` can occur:** not in W01. Assessment admits only orgs in `assessableOrgIds(ceiling)` (`apps/api/src/services/wisp/assessment.ts:266`). That set excludes every org reached through a ceiling-wide or per-org site restriction (`apps/api/src/services/wisp/assessableOrgs.ts:23-26`). The finalizer refuses the whole run on the same rule (`assessmentFinalizer.ts:519-520`). So `ceilingSiteIdsForOrg` is always `null` for an assessed org. The check is defence in depth; it becomes reachable only if a later change admits site-restricted orgs to assessment. It is unit-tested, not integration-tested.
- A resolved target's `displayName` is the device's display name, else its hostname.
- The finalizer passes `scope: { deviceId }`. `createActionIntent` then re-proves the org (`intentService.ts:2303-2308`), proves the arguments name that device (`:2320-2327`), and re-runs the agent guardrails with that device and its site (`:2370-2406`).

### C6. AI-agent policy fields (W03b, W05): names and resolution only

Stored in the existing `ai_agents.act_assets` jsonb (`AiAgentActAssets`, `packages/shared/src/types/aiAgents.ts:614`; validator `packages/shared/src/validators/aiAgents.ts:271-276`). No table, no migration.

| Field | Type | Wave | Effective value |
|---|---|---|---|
| `wispActAllowed` | `boolean` | W03b | `partner.wispActAllowed === true && org.wispActAllowed === true` |
| `wispRestartServiceNames` | `string[]` | W03b | `intersect(partner, org)`; empty when either is absent |
| `wispFullAutoAllowed` | `boolean` | W05 | `partner.wispFullAutoAllowed === true && org.wispFullAutoAllowed === true` |

`wispRestartServiceNames` holds literal names (1–20 entries, each 1–256 characters, no surrounding space, no path characters, never the agent's own service names in any case). A proposal's service is in the effective list when it matches an entry of the partner list **and** an entry of the org list under the device's name rule (`wispServiceNamesMatch` on the names as written, once; it canonicalises both sides itself; the command carries `wispServiceDispatchName`). A literal service name: 1–256 characters, no leading or trailing whitespace, no `/`, `\`, control or wildcard characters (`*`, `?`, `[`, `]`), no systemd unit suffix other than `.service`, not the agent's own service name in any case; checked by the policy validator and again on the proposal; the lists themselves are stored as written. The validator strips unknown keys (`packages/shared/src/validators/aiAgents.ts:267-278`), so an API instance older than W03b that saves an agent policy drops both fields: the fields are set only after every instance runs W03b (W03b plan, rollout step 4).

`mergeAgentPolicies` (`apps/api/src/services/aiAgents/effectivePolicy.ts:146`) applies this in both branches. In the no-org-row fast path (`:151-200`) every field resolves to `false` or `[]`, because no org opted in. This must **not** copy the org-row-only rule of `ticketAutonomousWrites` and `anomalyEnabled` (`effectivePolicy.ts:280-286`), which never consults the partner. The fields are separate from `mode` and `supervisedActionKeys`, so allowing Wisp to act does not arm alert triage (§8 decision 8). A Wisp promotion is **not** a policy field: it is a row of `wisp_operation_promotions` (C12), so a triage promotion never arms Wisp and a Wisp promotion never arms triage. Both policy fields are W03b's.

### C7. Effect guard and suspension (W02)

Decided 2026-12-01 (third revision of the W02 plan, after two independent reviews and an advisor quorum). Plan: `2026-12-01-wisp-autonomy-ladder-w02-verification-effect-guard-suspension.md`. The spec's §4.5 and §4.6 were edited to match. No new table: everything below is columns on `action_intents`, Wisp rows only (CHECK `trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'`), export `included`.

| Column | Kind | Meaning |
|---|---|---|
| `wisp_op_key` | immutable (deny-list) | `canonicalPolicyKey(tool, full arguments)`, 1..200 |
| `wisp_effect_key` | immutable (deny-list) | `'sha256:' + hex(sha256(JSON [opKey, effect object]))`; effect object `{ serviceName: trimmed, lower-cased }` for `manage_services:restart`, else the canonicalized full arguments |
| `wisp_dispatch` | write-once | `not_dispatched` / `dispatched` / `indeterminate`, in the terminal transition out of `executing` |
| `wisp_verification`, `wisp_verified_at` | write-once | `held` / `did_not_hold` / `unknown`, with the watch's verdict; time from `clock_timestamp()` |
| `wisp_ack_at`, `wisp_ack_by_user_id`, `wisp_ack_reason` | write-once | a person's acknowledgement of an adverse attempt; time from `clock_timestamp()`; user = `breeze_current_user_id()` |

`action_intents_wisp_lifecycle_guard()` (BEFORE INSERT OR UPDATE) requires the six write-once columns NULL at insert; lets `wisp_dispatch` and `wisp_verification` be written once, only from system scope, only at the transition that defines them, and the verdict only when it matches the intent's fix-watch state; lets the acknowledgement be written once outside system scope by `breeze_current_user_id()`; and freezes `executed_at` and `execution_started_at` on a terminal Wisp row. `action_intents_wisp_attempt_no_delete()` (BEFORE DELETE) lets only system scope (tenant erasure) delete a Wisp row that may have run (`execution_started_at` set, or `wisp_dispatch` `dispatched` or `indeterminate`, acknowledged or not) or an unacknowledged adverse attempt.

**Identity.** `(org, resolved device, op key, canonical effect object)`, all server-derived, computed from the call's **full** arguments by one function used by both writers, legacy rows and readers. **Service-name rule** (one function for the guard, the release check and the watch): case-insensitive on a `windows` device, exact on `macos`/`linux` or with no device row. The canonical service name (trimmed on every platform; on `linux` one trailing `.service` removed, so `nginx` and `nginx.service` are one effect) is what is hashed, what the release check and the watch read, and what the agent is sent, and a `linux` name with another systemd unit suffix (`.socket`, `.timer`, `.mount`, `.target`, `.path`, `.slice`, `.scope`, `.device`, `.swap`, `.automount`) is refused at creation (`createActionIntent` → `create_refused`) and never released. A watch grades the name from the intent's `arguments`, never from `subject_key` (`varchar(200)`). No observation episode; the guard reads no telemetry. An op key over 200 characters: `createActionIntent` refuses with `wisp_effect_unkeyable` (C1b → `create_refused`).

**Guard.** Both Wisp writers (`createActionIntent` with `wispAssessment`; `recordRefusedProposal` when the C5 target resolved), inside the creation transaction: lock `hashtextextended('wisp-effect:<org>:<device>:<effect key>', 0)`; return the writer's own `(run, idempotency_key)` row first; then look for a holder among same-effect Wisp rows on the device (rows without keys: key computed from stored arguments), using database `now()` and row timestamps only. A candidate holds while it is:
1. live (`pending_approval`, `approved`, `executing`);
2. possibly dispatched (`wisp_dispatch` `dispatched` or `indeterminate`; a terminal row with `execution_started_at` and no disposition reads as `indeterminate`) **with no verdict**, until its watch's latest possible deadline `watch.created_at + RECOVERY_TIMEOUT_HOURS + FIX_HOLD_MINUTES` (a phase one that runs late can still record a recovery at the last moment), or for at most 24 hours after `status_changed_at` when it has no watch;
3. for a new Record-only proposal only: a Record-only row of the same effect within 24 hours.

A row known to have ended without dispatch never holds; a row with a verdict stops holding (a new card may follow). A hit stores nothing, returns the holder (`effectGuardedBy`), and the finalizer records `effect_guarded` and links the concern.

**Disposition.** Decided from `CommandResult.provenance` (`no_row`, `refused_before_send`, `agent_result`, `server_outcome`), set at every return of the command queue and handed to the release worker by the tool handler **before** artifact capture, truncation or the returned-error heuristic; the model-facing string never decides it. `not_dispatched` needs affirmative evidence: a stop before the tool ran, the stale-approval refusal, `no_row` or `refused_before_send`. `dispatched`: an accepted agent result (`completed`, or `failed` = adverse), whatever `device_commands.executed_at` says (that column is a reversible server reservation). `indeterminate`: everything else that may have acted (`server_outcome`, a server timeout, no report, `execution_error`, secret-guard failures, other tools' returned errors, `execution_lost`). An agent-reported `timeout` is stored as `failed` at ingest (the agent's own status does not survive), so it reads as an accepted agent failure: `dispatched`, adverse. For every Wisp intent the report also decides `completed` vs `failed` whenever one was made: the command path (`aiExecuteCommand`, `waitForCommandResult`) reports every command a handler sends, through the scope `executeTool` opens for the release worker's callback; and the complete-target tools (the only tools a Wisp proposal may scope to a device) are of two kinds. A tool that sends a device command and waits for its answer in the call (`execute_command`, `manage_services`, `run_script`) that returned with no report is `failed`/`indeterminate`, never `completed`. A tool that queues work and returns without waiting (`remediate_vulnerability`) that returned without an error is `completed`/`indeterminate` (the work was accepted; nobody has heard what the device did), so its card is `done`, it holds the effect as a possibly sent attempt, and it never suspends; one that returned an error is `failed`/`indeterminate`.

**Stale approval.** For `manage_services:restart`, one short transaction: claim (a lost CAS returns at once, inside the transaction, with no read or write); `SET LOCAL statement_timeout = '2s'` and read the newest service-only row (in the column's frame, see Verification evidence, against `statement_timestamp()`; a timeout rolls everything back and the job retries); only a fresh `stopped` row admits the restart. A row stamped more than 60 s after the read's clock is not fresh. A fresh `running` row → `failed`/`wisp_service_running`; no fresh row, `error`, `not_found`, or a `stopped` row with `auto_restart_succeeded` (the agent's monitor already restarted the service) → `failed`/`wisp_service_unconfirmed`; both `not_dispatched`, card state `not_run`.

**Verification evidence.** Check rows are `timestamp without time zone`, ingestion time from `DEFAULT now()`, so they hold the writing session's wall clock in the database's default `TimeZone` (the API never sets it per session); every read compares in that frame (`CAST(<timestamptz> AS timestamp)` for a bound, `CAST(column AS timestamptz)` for a row's time), never as UTC; a window across which the database zone's UTC offset changes (checked from 3 h before the window to the read) is not graded: `unknown` for a verdict, `wisp_service_unconfirmed` at release. Only `stopped` and `running` are evidence. Recovery is the second `running` row ingested after the command's completion, more than 30 s after the first (the agent sends a run before starting the next; a re-sent batch lands within 15 s); a `running` row between claim and completion, or a `stopped` row there with `auto_restart_succeeded`, → `unknown`. A `stopped` row with `auto_restart_succeeded` inside the hold window is still a recurrence. `did_not_hold` = a `stopped` row in `(recovery, due_at]`; `held` needs a fresh `running` endpoint at `due_at`; rows after `due_at` are never read. A verdict is read only while a row older than the window start still exists (retention deletes by age), else `unknown`.

**Proof (W03a).** Wave 2's verdict, recovery rule and card are unchanged. After a `held` verdict, the fix-watch `recover` sweep reserves (`ai_agent_fix_watches.wisp_proof_reserved_at`, with the device's `ownership_epoch` at reservation) and then sends **one** `get_service` read through `aiExecuteCommandWithSystemPrecheck` (AI remote-tools policy, `expectedOrgId`), only while the proposing grant is active, unexpired by the database clock and reaches the device, its grantor still holds `devices:execute`, and only within 2 hours of the verdict (read at the reservation, before the send and before recording). A successful agent answer to that exact command, for the watch's device and exactly the name sent (case-insensitive on Windows), with raw status `Running`, on a device still in the org at the reserved epoch, with a clean hold window, is recorded as `wisp_proof_command_id`; anything else leaves "no proof". Excluded: the agent's own service names (any case), macOS devices, a `delayed` restart result. **Credit** (C10) = `held` AND a proof AND, when counted, no `stopped` row and no auto-restart flag in `(recovery_observed_at, due_at]`; once retention removes the window, credit rests on the same check made when the proof was recorded. Plan: `2026-12-02-wisp-autonomy-ladder-w03a-evidence-and-promotion.md` (D4, D5).

**Suspension (derived).** Adverse attempt: `status = 'failed'` with `wisp_dispatch = 'dispatched'` (a row with no disposition: `executed_at` set and not `execution_lost`), or `wisp_verification = 'did_not_hold'`. `(org, op key)` is suspended while it has an unacknowledged adverse attempt. The per-operation lock `hashtextextended('wisp-operation:<org>:<op key>', 0)` is taken by a Wisp attempt's terminal transition (before its CAS), the verdict transaction, the acknowledgement, and **W03b's decision and its last check before delivery** (C11); from W03a, the Wisp promotion executor (C12). An acknowledgement carries the attempts the person was shown (id, kind, adverse time), at most 50, and a reason, under an operation-bound step-up grant `wisp_acknowledge_failures` bound to exactly those (not `requireMfa()`, which admits password-only sessions). Under the lock it stamps those still unacknowledged and still adverse with the same kind and time, skips those someone else acknowledged, and refuses everything if any differs; an attempt that became adverse after the page rendered cannot be acknowledged unseen. It needs an interactive session (not a personal API key), AI-agent write, the grant, and the audit row in the same transaction. It is the one transaction allowed to update several intents (in id order). `unknown` and `indeterminate` never suspend, with one exception from W03b: a **policy-authorised** attempt that ends `indeterminate` ("could not confirm") blocks unattended work for `(org, op)` until a person acknowledges it with kind `unconfirmed` through the same route and step-up; it does not end a promotion unless a failure for it is later accepted (C11, C12). W03b's reaper also takes the lock for its late-failure pass.

**What this gives up** (plan D3): two outages of one service inside a holder's window produce one proposal; an approval for an earlier outage can release against a later one while the service is down; an unresolved outcome keeps unattended retries with a person until a later attempt is seen to hold.

### C8. Concern card states and wire fields (W01; W02 adds verification)

`ConcernProposalState` (shared, `wispAutonomy.ts`) is derived from the linked intent by `deriveConcernProposalState(intent: { status; errorCode })`:

| Intent | State | Card |
|---|---|---|
| `cancelled`, `error_code = 'wisp_record_only'` | `would_do` | "Wisp would do X" (not sent) |
| `cancelled`, `error_code` starts `wisp_refused:` | `refused` | "Wisp wanted to do this: X", then "Not sent: <reason>" |
| `pending_approval` | `awaiting_approval` | "Wisp proposes X" + Review link |
| `approved`, `executing` | `accepted` | "Approved, running" (by a person or by policy) |
| `completed` | `done` | "Wisp did X" (W02 adds verified / did not hold / unknown) |
| `failed` | `failed` | "X failed" |
| `rejected` | `declined` | "Declined" |
| `expired` | `expired` | "Not decided in time" |
| `cancelled`, any other `error_code` | `withdrawn` | "Withdrawn" |

Wire, on `Concern` (`packages/shared/src/types/wispConcerns.ts:122-147`):

```ts
proposal: {
  intentId: string;
  state: ConcernProposalState;
  actionName: string;          // intent.action_name
  targetSummary: string;       // intent.target_summary (server-built)
  actionLabel: string | null;  // the action in a person's words (#12978)
  decidedBy: 'person' | 'policy' | null;
  refusal: WispProposalRefusalCode | null;
  at: string;                  // status_changed_at ?? created_at, ISO
} | null;
```

- `decidedBy`: `'policy'` when `decided_via` is `policy`, `ticket_autonomy` or `script_reviewer`; else `'person'` when `decided_via` or `decided_by_user_id` is set (so a decision stays attributed after the deciding user is deleted); else `null`.
- `refusal`: the refusal code when `state` is `refused`, else `null`.
- `actionLabel` (#12978): what the card shows. It is the label of the intent's approval request when it has one, which is exactly what the approvals page shows. Otherwise (Record only, a refusal, an intent that never reached a person) it is `buildActionLabel` over the stored action name and arguments, the call the deferred fan-out makes from a stored intent. A refused row keeps only `{ action }`, so it reads as the action alone. Built at read time; nothing new is stored. The label, and the arguments of an intent with no approval request, are read only for an intent in the concern's own org. `targetSummary` stays on the wire as the audit signature, and the card no longer shows it. The web reads a missing or blank `actionLabel` (an older API) as `null` and falls back to `targetSummary`, so during a rolling deploy a refused card can still read "Target not resolved".
- `proposal` is `null` when the raw link is not a canonical lowercase UUID, when the intent is missing or in another org than the concern, and on a partner-level concern (an intent always has an org). The concern list reads every linked intent in one query.

`approvalIntentId` keeps its name and becomes **non-null only while that intent is `pending_approval`** (and `null` in every case where `proposal` is `null`). That one change repairs the behaviour reported in #12945 for every existing reader at once:
- `apps/api/src/services/wisp/home.ts:40`;
- `brief.ts:213`, `:343`;
- `apps/web/src/components/wisp/WispNeedsYou.tsx:31`;
- `apps/web/src/components/ai/WispConcernsPanel.tsx:280`;
- `apps/mobile/src/screens/wisp/wispThreadState.ts:26`, `:58-60`;
- the nudge fallback at `assessmentFinalizer.ts:243-246`.

The raw `evidence.approvalIntentId` keeps the latest proposal id in any state (see "Open rulings", 2). Only the assessment finalizer writes it: a chat `raise_concern` drops `approvalIntentId` from the evidence it is given, as it drops `pattern`.

Activity feed: approval rows keep their wire shape (no new field, so `parseItem` needs no change). The server builds three fields from the state (`apps/api/src/services/wisp/activity.ts`):
- `title`: "Wisp would do: …", "Not sent: …", "Approval requested: …", or "Wisp proposal <state>: …";
- `detail`: "Waiting for approval", "Not sent for approval (Record only)", "Not sent: <refusal>", or the humanized status;
- `href`: `/approvals#intent-<id>` only while the intent is `pending_approval`. Any other row links to its concern in the thread when its `trigger_key` names a concern and the request has a thread, and is `null` otherwise.

Web: `apps/web/src/lib/wispConcernsApi.ts:15-28` casts the body; the panel validates `proposal` with a local guard and treats a malformed one as `null`.

**Verification (W02).** `proposal.verification: ProposalVerification | null` (`checking`, `held`, `did_not_hold`, `unknown`, `not_checked`), beside `actionLabel` (#12978, PR #12983).
- `null` unless `state` is `done`. The intent's `wisp_verification` wins when set. Otherwise from its fix watch: `pending`/`watching` → `checking`; any other watch state → `unknown`. No watch: `not_checked` for an op not in `WISP_WATCHABLE_OP_KEYS` (`['manage_services:restart']`), else `unknown`.
- New state `not_run`: `failed` with `error_code` `wisp_service_running` or `wisp_service_unconfirmed`. Wire field `proposal.notRun: 'service_running' | 'unconfirmed' | null` (non-null only on `not_run`). Cards: "Not run: <action>. The service was running when it was approved." / "Not run: <action>. Monitoring could not confirm the service was down at release."
- The web parser (`apps/web/src/lib/wispConcernProposal.ts`) keeps a known `verification` on a `done` proposal only. Card text uses `actionLabel ?? targetSummary`, as #12978 does.

**Unattended (W03b).** Each outcome has a durable surface and the right action (W03b plan D11): Approve only while a live approval request exists; while a policy-decided attempt is `approved` or `executing`, Pending no longer lists it and Recent shows a read-only "Handled by Wisp under your policy, in progress" entry; the finalizer's nudge for a candidate says Wisp may do it itself; a closed history item, also for proposals with no concern, for Record only, no eligible approver, expiry and withdrawal; an unconfirmed attempt stays visible for review with Acknowledge and no restart action; "Wisp restarted X" only when a device result says so; a card won by policy reads "Handled by Wisp under your policy". Wire: `proposal.attempt: { phase: 'authorized' | 'sent' | 'withdrawn' | 'not_sent' | 'unconfirmed'; reason: WispWithdrawalReason | null } | null`, non-null only for a policy-decided Wisp row (`deriveConcernAttempt`); `WispNotRunReason` gains `withdrawn` (`cancelled`, `wisp_withdrawn:<reason>`) and `not_sent` (`failed`, `wisp_not_delivered`). An older web reads an unknown `notRun` as its "other" sentence and ignores `attempt`. W03a changes no card field: a proof never shows on the card.

### C9. Migration names (W01)

| File | Contents |
|---|---|
| `2027-02-02-120000-wisp-assessment-trigger-kind.sql` | `SET LOCAL lock_timeout = '5s'`. `action_intents_wisp_proposal_uq` (C1), built first. C4: three trigger-kind CHECKs; `action_intents.assessment_autonomy` and `assessment_autonomy_reason` with three CHECKs. All six CHECKs are added `NOT VALID` (enforced on new and updated rows at once). Content deny-list redefinition |
| `2027-02-02-120100-wisp-grants-assessment-autonomy.sql` | C3: column; CHECK (drop-then-add); both grant guards redefined |
| `2027-02-02-120200-action-intents-terminal-status-final.sql` | `SET LOCAL lock_timeout = '5s'`. C1: `action_intents_terminal_status_final` BEFORE UPDATE trigger |
| `2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql` | `VALIDATE CONSTRAINT` for the six CHECKs `120000` added `NOT VALID`, in its own transaction. No `lock_timeout`: `VALIDATE` takes `SHARE UPDATE EXCLUSIVE`, which does not block writers |

Every CHECK and index is created idempotently. Validating an already valid constraint is a no-op, so `120300` re-runs. Later waves follow the same pattern (global constraint "A CHECK on a hot table is added `NOT VALID`").

### C10. Migration names and trust report wire (W02)

| File | Contents |
|---|---|
| `2027-02-02-130000-action-intents-wisp-lifecycle.sql` | `SET LOCAL lock_timeout = '5s'`. C7's eight columns (nullable, no default); seven CHECKs `NOT VALID`; `action_intents_block_content_update()` copied from `2027-02-02-120000-wisp-assessment-trigger-kind.sql:98-145` plus the two key columns; `action_intents_wisp_lifecycle_guard()` (BEFORE INSERT OR UPDATE) and `action_intents_wisp_attempt_no_delete()` (BEFORE DELETE), `DROP TRIGGER IF EXISTS` then `CREATE` |
| `2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql` | `VALIDATE CONSTRAINT` for the seven (`SHARE UPDATE EXCLUSIVE`, no `lock_timeout`) |
| `2027-02-02-130200-action-intents-wisp-idx.sql` | `-- @no-transaction`. `CREATE INDEX CONCURRENTLY IF NOT EXISTS action_intents_wisp_effect_idx (org_id, scope_device_id, wisp_effect_key) WHERE wisp_effect_key IS NOT NULL` and `action_intents_wisp_adverse_idx (org_id, wisp_op_key) WHERE trigger_kind = 'wisp_assessment' AND wisp_ack_at IS NULL AND (status = 'failed' OR wisp_verification = 'did_not_hold')`, each with the invalid-index check. No scope line (precedent `2027-01-02-190000-action-intents-live-origin-idx.sql`) |

CHECKs: `action_intents_wisp_columns_origin_chk`, `_wisp_op_key_chk`, `_wisp_effect_key_chk`, `_wisp_dispatch_chk`, `_wisp_verification_chk`, `_wisp_ack_shape_chk`, `_wisp_ack_adverse_chk`.

Trust report (`packages/shared/src/types/wispTrust.ts`), `GET /ai/agents/wisp-trust?orgId=&window=7|30|90` (`requireAiRead`, own router with `authMiddleware`); suspensions `GET /ai/agents/wisp-trust/suspensions?orgId&cursor` (paged 50, independent of the operations list); acknowledgement `POST /ai/agents/wisp-trust/acknowledge` (step-up grant `wisp_acknowledge_failures`). A site-restricted caller gets `{ withheld: 'site_restricted' }` from both GETs, as the Impact measured band does. An accepted attempt that ended `failed` is counted once, by its disposition (the written `wisp_dispatch`, else C7's legacy reading): `dispatched` in `failed` (failed after it was sent), `indeterminate` in `indeterminate`, and `not_dispatched` with an error code other than `wisp_service_running` / `wisp_service_unconfirmed` (a command refused before send, no command row, a stop before the tool ran, a legacy row never claimed) in `notRunOther`; a web reader treats a missing `notRunOther` (an older API) as 0. Counts by `wisp_op_key`; legacy rows keyed from stored arguments (≤ 10,000; the rest reported), legacy refused rows of a multiplexer whose sub-operation key is not `action` counted as `unclassified`.

```ts
export const WISP_ASSESSMENT_BLOCKED_REASONS = ['not_policy_decidable', 'needs_partner_baseline', 'has_failures', 'below_assessment_threshold', 'too_recent', 'not_pilot'] as const; // 'not_pilot' from W03a
export const WISP_TRUST_MAX_OPERATIONS = 50;
export interface WispTrustCounts {
  proposed: number; notSent: number; awaitingApproval: number;
  acceptedByPerson: number; acceptedByPolicy: number; declined: number; expiredOrWithdrawn: number; notRunRunning: number; notRunUnconfirmed: number; notRunOther: number;
  done: number; failed: number; indeterminate: number;
  held: number; didNotHold: number; unknown: number; checking: number; notChecked: number;
}
export interface WispAdverseAttemptDto { intentId: string; opKey: string; kind: 'failed' | 'did_not_hold'; adverseAt: string; deviceName: string | null }
export interface WispSuspensionPageDto { items: WispAdverseAttemptDto[]; next: { adverseAt: string; intentId: string } | null }
export interface WispTrustOperationRow {
  opKey: string;
  counts: WispTrustCounts;
  /** Wisp's own verified fixes against max(promoteThreshold, sweepPromoteThreshold), over the 30-day graduation window. */
  graduation: { assessmentVerified: number; bar: number; blockedReason: WispAssessmentBlockedReason | null; promoted: boolean } | null;
  /** Count of unacknowledged adverse attempts; > 0 = suspended. The attempts come from the suspensions endpoint. */
  adverseCount: number;
}
export type WispTrustReportResponse = WispTrustReportDto | { withheld: 'site_restricted' };
export interface WispTrustReportDto {
  orgId: string; windowDays: AiAgentImpactWindow; generatedAt: string;
  totals: WispTrustCounts;
  operations: WispTrustOperationRow[]; // by `proposed` descending, at most WISP_TRUST_MAX_OPERATIONS
  unclassified: number;
  legacyRowsOmitted: number;
}
```

Graduation (W02): each lane's `executed`, `verified` and `firstVerifiedAt` count only evidence with **positive** provenance for that lane (an evidence row whose watch was deleted with its device counts for no lane); `failed` and `recurred` count every lane and block both. **From W03a** the Wisp lane's `verified` count and its earliest success use only **credited** rows (C7 "Proof"); the Wisp window starts at `GREATEST(now() - window, <newest Wisp adverse time for (org, op), acknowledged or not, legacy rows included>)`; `needs_partner_baseline` does not apply to the Wisp lane (it is `not_pilot` for any op but `manage_services:restart`); and the trust row's Wisp `promoted` reads C12, not `supervisedActionKeys`.

Trust row (W03a): `WispTrustOperationRow.promotion: { creditedHeld; bar; earliestCreditedAt; blockedReason: WispPromotionBlockedReason | null; current: { id; promotedAt; requestedBy; approvedBy; valid; invalidBy } | null; pendingRequest: { requestedBy; requestedAt } | null; requestRefusal: WispPromotionRequestRefusal | null; actingAvailable: false } | null`, non-null for `manage_services:restart` only, and the pilot row is always listed for an authorized reader even with no rows in the window. `pendingRequest` is the newest Wisp-lane request still waiting for its second person (the asker's name, never an id), and `requestRefusal` is null when the person reading can request now, else the first of `evidence_off`, `promotion_not_removed`, `request_pending`, `blocked` (see `blockedReason`), `baseline_off` (the partner baseline triage agent is switched off or is not the agent this org's evidence is keyed by, so the executor would refuse), `no_second_person` (nobody but this reader is in the pool the promote route fans out to); the web derives the request action from these on every read and keeps no memory of its own. The promotion's validity, its progress, the pilot's `adverseCount` and `pendingRequest` are read in one snapshot. The promotion block and the row's `graduation` read the same agent (the partner baseline triage agent, switched on or not) and give the same numbers and reason.

Trust report (W03b plan D11, "What the canary measures"): `GET /ai/agents/wisp-trust` takes an optional `grantId`; `WispTrustCounts` gains `notRunWithdrawn` and `notRunNotDelivered`, and not-run rows are bucketed by their own reason (an unknown one is `notRunOther`); the promotion block's `actingAvailable` becomes `boolean` with an `acting` line (availability for the org, policy opt-in, promotion valid, blocked, the selected grant's level and limiting term). New `GET /ai/agents/wisp-trust/canary?orgId&opKey&grantId&from&to` (at most 90 days; `ai_agents:read`; withheld from a site-restricted reader) starts from every Wisp proposal of that org and operation whose run belongs to that grant, created in the window, and left-joins decisions, samples, the person's decisions, commands, outcomes, verdicts, proofs and expected audit ids; each number gives its denominator and missing-data count, with `asOf`; a number that cannot be measured is `null` with a reason (socket acceptance, device-reported timeouts), never 0; measures with another population or clock are labelled. A W03b web reading an older API treats the two new counts as 0 (beside `notRunOther`) and the new blocks as absent; an older web hides the promotion block once `actingAvailable` is `true` (`apps/web/src/lib/wispTrustReport.ts:147`), so the web and the API of this release ship together and acting is enabled only after parity.

### C11. Unattended eligibility, the decision, the claim and delivery (W03b)

Plan: `2026-12-02-wisp-autonomy-ladder-w03b-acting.md` (D2–D9, D11, D15), third version.

- **Card first.** Creation, publication and approver notification are unchanged for every Wisp row: `human_required`, approval requests and `intent_created` in one transaction, with no eligibility and no promotion read. The Wisp branch of the `intent_created` consumer decides candidacy from the committed row: a Wisp assessment row, `wisp_op_key = 'manage_services:restart'`, recorded `assessment_autonomy = 'act_within_policy'`, `pending_approval`, `wisp_unattended_reason IS NULL`, created less than 120 s ago by `clock_timestamp()`, and availability for its org. An Ask row meeting the rest gets a read-only sample (`sample:<reason>`). Nothing travels through the publisher. Record only and no eligible approver keep their existing closed outcomes.
- **Availability.** `wispActingAvailable(orgId)` = evidence flag, `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`, and `orgId` in `BREEZE_WISP_ACT_ORG_IDS` (empty by default), read at call time, keyed on the target org; one predicate for selection, preview, refresh, the decision and the last check.
- **One eligibility function**, `evaluateWispUnattended(intent, phase, ctx)`, on the caller's executor, with no context of its own and no cache. Terms in order with their own reasons: availability; pilot shape and a literal service name; run (assessment, `shadow`, status `running`, `awaiting_approval` or `completed`; one unattended attempt per run); kill row; partner Wisp switch read directly (absent = on) and agent; policy opt-in and the service lists; grant (active, unexpired by database time, the run's pinned revision current, live level, ceiling and permissions on the target); standing instructions `none`; promotion valid (at the last check, the same id); not blocked; history (W03a's per-attempt credit judgment, the verdict at least 24 h old) and ownership (epoch above 1 needs a credited person-approved attempt in the current epoch); one attempt per device per 24 h (claim time, not `not_dispatched`); exposure; device online; observation; the recorded level last. A read fault ends the evaluation with nothing recorded and nothing authorised.
- **The decision** (`decideWispUnattended`): operation lock, exposure lock, the intent `FOR UPDATE`, evaluation. Pass: reserve the run's slot; the authorising statement `UPDATE … WHERE status = 'pending_approval' AND wisp_unattended_reason IS NULL AND created_at + interval '120 seconds' > clock_timestamp()` to `approved` / `authorized` / `decided_via = 'policy'`, no user, `release_by = clock_timestamp() + 120 s`, `wisp_unattended_reason = 'authorized'`, `wisp_decision_promotion_id`; the pending approval requests marked `expired` in system scope; `intent_approved`; the decision audit row (deterministic id); one commit. A person's approval or decline races on that row; exactly one wins. A completed refusal writes `person:<reason>` once and is final. After the window nothing authorises.
- **The claim** (`deliverWispUnattended`, one transaction): locks in this order: operation, exposure, `ai_kill_state` `global` row `FOR SHARE`, the grant row `FOR SHARE`, the device row `FOR KEY SHARE`, the intent `FOR UPDATE`; then the locked intent, device and orgs must agree. Eligibility produces the consent; the existing release checks run on the same executor with the locked intent and kill row; only act-mode admission and supervised-key consent are replaced. The presence lease is read with a 500 ms timeout to bind `{agentId, instanceId, connectionToken, deadlineAt}`. A nested transaction inserts the command on its executor (remote-access decision uncached), claims it (`claimed` required) and binds it with `UPDATE … SET status = 'executing', wisp_command_id = … WHERE status = 'approved' AND release_by > clock_timestamp()`; anything else rolls the nested transaction back and the attempt is withdrawn (`cancelled`, `wisp_withdrawn:<reason>`).
- **Read-time authority.** Each authority is valid when it is read, on the claim transaction's own connection, after its lock waits. The kill switch and the grant are serialised with the claim by their shared locks: if one of them commits before the claim commits, there is no restart. Every other authority is honoured if it commits before it is read; the time between that read and the claim's commit has no guaranteed bound.
- **Delivery.** At most one socket write, with the binding taken at claim time; a later lookup may refuse it and never replaces it. "Not sent" only for a refusal before the hand-off leaves the claiming process (no connection with the bound token, parked or untrusted before any write, the deadline passed, no live relay shard, the envelope not sealed, the enqueue never issued): the command is cancelled and the attempt ends `failed`, `not_dispatched`, `wisp_not_delivered`. Cross-instance sends use the job name `relay-send-once`, which an older worker refuses without sending; once its enqueue may have been issued, or a local write may have begun, every answer is "could not confirm".
- **Outcomes:** decision refusal or fault → the person's card; claim refusal → `cancelled`, `wisp_withdrawn:<reason>`; not sent → `failed`, `not_dispatched`, `wisp_not_delivered`; device result → `dispatched`; none → `indeterminate` ("could not confirm").
- **Unconfirmed and late results.** "Blocks unattended work" = W02's unacknowledged adverse attempts plus unacknowledged policy-authorised `indeterminate` attempts; acknowledged through the real route and step-up with kind `unconfirmed`. Before concluding, the stale-executing reaper reads the bound command: an accepted `completed` result goes through the ordinary terminal path (watch, proof), idempotently. A later accepted `failed` result for an attempt already recorded `indeterminate` makes the reaper revoke the org's promotion for the operation under the operation lock (`revoked_via = 'late_failure'`, C12), acknowledged or not; that time is also the earning cutoff.
- **Exposure:** one attempt per assessment run; fleet percent over every lane's reservations in 24 h (`floor()`, no minimum); day cap over this agent's `policy_intent` rows; one per device per 24 h; all by `clock_timestamp()`; the claim recounts without exactly its own reservation under the current caps.
- **Observation:** the newest service-only reading matched by `wispServiceNamesMatch`, `stopped`, age from −60 s to 600 s inclusive, no auto-restart, and a tie of the two newest refused if their statuses differ or either records an automatic restart.
- **Windows:** a decision only within 120 s of creation; a claim only within 120 s of the decision; a delivery deadline of 15 s. A restart is sent at most about four minutes after it was proposed. Switch-off needs no hand drain: lower the grant or kill, then wait out the windows.
- **Evidence cutoff:** W03a credit only (C7 "Proof", C10); a promotion counts only while valid at use (C12).

### C12. Wisp promotion (W03a)

Plan: `2026-12-02-wisp-autonomy-ladder-w03a-evidence-and-promotion.md` (D2, D3, D7, D9).

- **Table `wisp_operation_promotions`** (org-scoped, shape 1): `id`, `org_id NOT NULL` (FK `organizations` ON DELETE CASCADE), `agent_id` (the partner baseline triage agent at promotion), `op_key` (`manage_services:restart`), `promoting_intent_id` UNIQUE, `requested_by_user_id` and `approved_by_user_id` (CHECK distinct), `promoted_at` (`clock_timestamp()` after the operation lock), `revoked_at`, `revoked_by_user_id`, `revoked_via` (`operator` | `org_merge` | `late_failure` from W03b), `revoked_reason`, `created_at`. One unrevoked row per `(org_id, op_key)`. RLS in the creating migration; registered in `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts` (`custom`) and `CORE_TENANT_EXPORT_POLICY` (all `included`). `org_id NOT NULL` because a promotion is earned on one org's own record.
- **Writers:** grant only in the promotion intent's executor (system scope, operation lock before the graduation lock, eligibility recomputed under it); an operator revoke (request scope, the session user, by promotion id); the merge executor (the survivor's unrevoked rows, in Phase B's transaction). A guard trigger enforces it.
- **Bound to what was approved:** the request's effect pin is the promotion history of `(org, op)` (promotions recorded, promotions revoked). The release compares it, and the executor compares it again under the operation lock before its insert; a difference refuses `content_changed` (in the executor, a `SupervisedKeyGrantError` code).
- **Two people:** the request carries `lane: 'wisp'`; the sole-operator self-approval exception does not apply to it; the executor and the CHECK refuse requester = approver. A Wisp promotion is requested only through the promote route, by a person in an interactive session; a `manage_ai_agents` tool call carrying `lane: 'wisp'` (chat, MCP, OAuth, an agent run) is refused at creation (`wisp_promotion_route_only`), and the tool does not advertise `lane`.
- **Late failure (W03b):** a third revocation kind, `late_failure`, written in system scope by the stale-executing reaper under the operation lock when a policy-authorised attempt already recorded `indeterminate` later has an accepted `failed` device result; the newest `late_failure` revocation for `(org, op)` is also a cutoff for earning promotion again.
- **Valid at use:** unrevoked, bound to the current enabled partner baseline triage agent, and no adverse Wisp attempt for `(org, op)` (wave 2's predicate, legacy rule included, acknowledged or not) whose adverse time is later than `promoted_at`. Adverse transitions take the same operation lock and stamp `clock_timestamp()`, so commit order decides. A read fault = not valid.
- The ordinary lane (`supervisedActionKeys`, `ai_agent_graduation`) is unchanged and never written by the Wisp lane.

| Migration (W03a) | Contents |
|---|---|
| `2027-02-02-140000-wisp-operation-promotions.sql` | the table, CHECKs, indexes, RLS, the guard trigger |
| `2027-02-02-140100-ai-agent-fix-watches-wisp-proof.sql` | `wisp_proof_reserved_at`, `wisp_proof_ownership_epoch`, `wisp_proof_command_id` (nullable, export `included`); a write-once guard that also checks the command is a `get_service` row for the watch's device created after the reservation |
| `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql` | `-- @no-transaction`; the sweep's partial index, built concurrently, with the invalid-index check |

### C13. Unattended columns and migration names (W03b)

Plan: `2026-12-02-wisp-autonomy-ladder-w03b-acting.md` (D14), third version. No new table and no grant column. On `action_intents`, nullable, Wisp rows only, written only by system scope, export `included`, enforced by `action_intents_wisp_lifecycle_guard()`: `wisp_unattended_reason` (once, while `pending_approval`: `authorized`, `person:<reason>` or `sample:<reason>`, ≤ 200), `wisp_decision_promotion_id` (once, with `authorized`), `wisp_command_id` (once, in the binding transition), `wisp_reported` (`NULL → attempt → final` or `NULL → final`). The guard also admits an acknowledgement on a policy-authorised `indeterminate` attempt; the acknowledgement CHECK is unchanged. Error codes `wisp_withdrawn:<reason>` and `wisp_not_delivered`. `wisp_thread_posts` kind `action_report`. `wisp_operation_promotions.revoked_via` gains `late_failure` (system scope only).

| Migration (W03b) | Contents |
|---|---|
| `2027-02-02-160000-action-intents-wisp-unattended.sql` | `SET LOCAL lock_timeout = '5s'`; four columns; CHECKs added `NOT VALID` only when absent, so a replay never un-validates one; the lifecycle guard copied from `2027-02-02-130000-action-intents-wisp-lifecycle.sql` plus the new rules |
| `2027-02-02-160100-validate-action-intents-wisp-unattended-checks.sql` | one `ALTER TABLE` with every `VALIDATE CONSTRAINT` |
| `2027-02-02-160200-wisp-thread-posts-action-report.sql` | when the kind CHECK lacks `action_report`: the widened CHECK `NOT VALID` in one short transaction; the Drizzle CHECK (`apps/api/src/db/schema/wispThreadPosts.ts:85`) changes with it |
| `2027-02-02-160300-validate-wisp-thread-posts-kind.sql` | `VALIDATE CONSTRAINT` |
| `2027-02-02-160400-wisp-operation-promotions-late-failure.sql` | `SET LOCAL lock_timeout = '5s'`; the `revoked_via` CHECK widened with `late_failure`; `wisp_operation_promotions_guard()` copied from `2027-02-02-140000-wisp-operation-promotions.sql` plus `late_failure` in system scope |

An index file follows only if the report reconciler is shown to scan `action_intents` (W03b plan, Task 9 Step 1).

## Per wave

### W01. One proposal history: Record only and a working Ask

**Scope.** Spec §6 W1, plus closing the unverified-credit fallback for Wisp-origin intents (C1c), which spec §6 placed in W2. The detailed plan is `2026-11-30-wisp-autonomy-ladder-w01-proposal-history-record-only-ask.md`.

**Migrations and RLS.** C9's four files. No new table. `action_intents` is shape 1 (`org_id`); `wisp_grants` is partner-anchored with an optional `org_id`; both keep their RLS unchanged. No rows written.

**Registrations.** `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts`, device and ticket lists: none, because no table is added and adding a column or an index does not change a table's cascade or merge entry. `CORE_TENANT_EXPORT_POLICY`: `action_intents.assessment_autonomy`, `action_intents.assessment_autonomy_reason` and `wisp_grants.assessment_autonomy` → `included`.

**Suites.**
- Integration: `tenant-export-policy.integration.test.ts`, `tenantExportErasureRoundtrip.integration.test.ts`, `remediationTriggerCheck.integration.test.ts`, `actionIntentsImmutabilityTrigger.integration.test.ts`, `aiAgentOpEvidence.integration.test.ts`, and the new `wispAssessmentProposal`, `closedProposalInert`, `wispGrantsAssessmentAutonomy` and `actionIntentsTerminalStatusFinal` integration tests.
- Unit and contract: `src/db/migration-action-intents.test.ts`, `src/db/migrationRlsScope.test.ts`, `src/__tests__/parkedFanout.contract.test.ts`.
- `pnpm db:check-drift`; the full Test API and Test Web runs.

**CI traps.** The export-policy suites fail only under Integration Tests. If W01 is split into stacked PRs, dispatch CI per branch, and keep the evidence arm (C1c) in the same PR as the card repair.

**Known limit (follow-up).** The mobile app's digest push still opens the bare thread. The digest's mobile link is `mobileDeepLink(threadId, null)` (`apps/api/src/services/wisp/nudgeDigest.ts:164`), and the mobile parser reads only `?concern=` (`apps/mobile/src/services/notifications.ts:351-367`). W01 changes the web digest link only. A follow-up issue adds a mobile `?review=` link and a mobile review view. The orchestrator files it; this plan touches no GitHub state.

**Acceptance.**
- A device-tool proposal from a real assessment run becomes a pending card with `scope_device_id`, `trigger_kind = 'wisp_assessment'` and approval rows. This is proved on real Postgres with an unmocked `createActionIntent`.
- At Record only, the same proposal is a `cancelled` / `wisp_record_only` row, and no approval, outbox or exposure row exists.
- Every refusal is a `wisp_refused:<code>` row. A fault stores nothing.
- One row per `(run, ordinal)`, even when the run is finalized twice or concurrently.
- Every path in C1's table leaves a closed row unchanged.
- A released Wisp-origin intent writes no `verified` evidence.
- The grant control stores `record_only` and `ask` and rejects the other two with 400.
- Concern cards show the state; the approvals badge counts pending intents only.
- The web digest "Open" lands on a review of the concerns and proposals behind it.

### W02. Honest verification, one live proposal per effect, suspension

**Scope.** Spec §6 W2, less the no-credit arm W01 already ships. Plan: `2026-12-01-wisp-autonomy-ladder-w02-verification-effect-guard-suspension.md`. W02 covers:
- C7's command disposition on every terminal write of a Wisp intent;
- the stale-approval check in the release claim;
- the pilot's fix-watch (service checks only, positive recovery after dispatch, any down sample through `due_at` = did not hold, fresh endpoint evidence for held, overdue watches recovered) and the verdict on the intent;
- the assessment-origin evidence filter in graduation, with the bar `max(promoteThreshold, sweepPromoteThreshold)` and positive provenance per lane;
- C7's guard and derived suspension, and the acknowledgement;
- verification and `not_run` on the concern card (C8);
- the trust report (C10).

**Migrations and RLS.** C10's three files. No new table; RLS unchanged.

**Registrations.** Export classification `included` for C7's eight columns. Nothing else (no table added).

**Suites.** As W01, plus `tenantCascadeExecution.integration.test.ts`, `rls-coverage`, `moveOrg.coverage.test.ts`, `cascadeDelete.test.ts`, and the new lifecycle, guard, disposition, release, fix-watch, suspension, trust report and race integration suites (two grants racing one effect; a failure committing during an acknowledgement; a verdict racing a new proposal; a crash between claim and refusal).

**Acceptance.**
- A Wisp-origin release with a watch is credited only by the watch's verdict; `unknown` earns nothing.
- A dispatched failure or `did_not_hold` suspends `(org, op)` for every grant until a person acknowledges that attempt; a later failure suspends again.
- One live proposal per effect, across runs and grants; an attempt known to have ended without dispatch does not block a new one; an attempt with a verdict stops holding.
- A release whose service is not observed down is refused visibly and does not hold.
- Triage evidence and Wisp evidence each count only toward their own bar.

### W03a. Evidence and promotion (nothing acts unattended)

**Scope.** Plan: `2026-12-02-wisp-autonomy-ladder-w03a-evidence-and-promotion.md`; contracts C7 ("Proof"), C10, C12.
- One durably reserved proof read after a `held` verdict, under live consent and the AI remote-tools policy, bound to the command, the device's ownership and the service;
- credit = `held` AND a proof, recomputed when counted; Wisp-lane counts, earliest success and the adverse cutoff use credit only;
- the Wisp promotion record, its two-person flow, operator revoke, re-promotion and merge revocation; validity derived at use;
- the trust report's progress and "promoted; unattended action is off".

Behind `BREEZE_WISP_EVIDENCE_ENABLED` (default off). Every device action still needs a person. It does not need `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`.

**Entry conditions.** W02 on `main`. Not #12950, #12951 or #12952: nothing in W03a starts a run, acts or spends model budget.

**Migrations and RLS.** C12's three files. One new org table (RLS in its creating migration).

**Registrations.** `wisp_operation_promotions` in `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts` (`custom`) and `CORE_TENANT_EXPORT_POLICY`; the three proof columns `included`.

**Suites.** The plan's A1–A20, plus `tenantCascade*`, `orgMerge*` (full Test API run), `orgMergeRegistry.integration`, export suites, strict `rls-coverage`, `supervisedKeyGrant*`, `decideApprovalRequest*`, `redTeam.contract`.

**Acceptance.**
- A proof is one durably reserved read, bound as above; uncertainty is "no proof".
- Credit needs `held` and a proof and is recomputed when counted; the card is unchanged.
- A promotion needs two different people; an org with one eligible operator stays on Ask.
- An adverse Wisp attempt after a promotion ends it, acknowledged or not; it is also the cutoff for earning promotion again.
- A merge revokes the survivor's promotions in its transaction; revoke and re-promotion work by promotion id.
- The trust report shows progress and "promoted; unattended action is off".

### W03b. Act within policy (pilot)

**Scope and contracts.** Plan: `2026-12-02-wisp-autonomy-ladder-w03b-acting.md` (it replaced the outline; third version after two design reviews); contracts C2 (W03b rows), C3, C6, C8, C10 (W03b additions), C11, C13.

**Entry conditions.** To build: W03a on `main` (#13030), #12950 (#13019), #12951 (#13039) and #12952's Wisp outcome eval (#13037), all merged; the owner rulings needed before the start were made on 2026-12-02. To switch on for our own tenant: W03b (including the person-approved claim's new lock order) on every instance, effective configuration verified on each API and each worker; W03a switched on with evidence accrued and a valid promotion; a completed live eval run for the deployed model; the global policy-decide flag inventoried and enabled as its own step; the canary org named in `BREEZE_WISP_ACT_ORG_IDS`; the plan's "before switch-on" rulings; the Ask sample period read. To offer it to any customer: the 14-day canary meeting the owner's numbers, and W04.

**Left by wave 1 for W03b to change** (done in W03b):
- ~~Lift the forced `human_required` stamp and the `!wispAssessment` trigger exclusion for eligible rows~~ **Changed by the W03b plan (D2):** the stamp and the trigger exclusion stay; the Wisp branch of the `intent_created` consumer decides candidacy from the committed row and wins the card by one compare-and-set inside a 120 s window. Closed rows keep `CLOSED_PROPOSAL_LIFECYCLE`.
- ~~Carry the trusted subject on a Wisp-specific input~~ **Retired by the W03b plan (D2):** the subject is the stopped reading, which the decision and the last check read themselves under the lock. `sweepAct` stays refused alongside `wispAssessment`.
- Separate the built levels from the selectable ones (C3); raising above `ask` goes through C3's step-up flow.

**Required by W02's derived guard and suspension** (C7), answered by C11 and C12:
- At decision and at the last check, the newest prior possibly-dispatched attempt of the same effect must be credited `held` (C7 "Proof"); anything else needs a person, and a later refusal does not clear it.
- An unattended repeat of the same effect within 24 hours of the previous attempt's verdict (`wisp_verified_at`, database clock) goes to a person; separately, one unattended attempt per device per 24 hours by claim time, not counting an attempt that was definitely not sent, and one per assessment run.
- The decision and the last check take the per-operation lock and re-read suspension and promotion validity under it.
- Observation order is provable through W03a's proof; no unattended action relies on rows-only evidence.
- Merge and move (wave 2 R11): no carrier is stored. A merge revokes the survivor's Wisp promotions in its transaction (C12), and a device whose ownership epoch is above 1 needs a credited, person-approved attempt of the effect in its current epoch first (C11). No merge or move is blocked.

**Migrations.** C13's five files, after `2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql`. No new table.

**Registrations.** Export classification `included` for C13's four `action_intents` columns; the promotions table's new `revoked_via` value changes no classification. Nothing else (no table added).

**Acceptance.**
- With availability on for the org, a promoted, partner-allowed, org-opted-in `manage_services:restart` on a grant raised to Act within policy is decided by policy, delivered by C11's last check with at most one socket write, verified and reported.
- A kill, or a pause, revoke or lowering of the grant, that commits before the claim commits stops the restart; every other authority stops it if it commits before it is read; nothing is sent after a refusal; after the decision and claim windows nothing can act.
- The audit and the report never show a policy decision as a person's and carry the spec §4.7 provenance.
- Canary: 14 days on our own tenant, one org, one operation, before W04.

### W04. The public promise

**Scope.** Replace `apps/docs/src/content/docs/features/wisp.mdx:16` and `:153` and the orchestrator §3 sentence (`docs/superpowers/specs/ai-mcp/2026-10-19-wisp-orchestrator-design.md:65`) with the restated rule (§8 decision 1). Lands before any customer tenant is armed.

**Migrations, registrations, suites.** None; docs build only.

**Acceptance.** Public docs describe all four levels, who can set each, and the brakes that stay on (§8 decision 12).

### W05. Full auto

**Scope.** Spec §6 W5 and §4.3 level 4:
- a versioned qualified list (a code constant, starting with the pilot);
- revision keys `fullAutoListVersion` and `includeNewOperations`, folded into the ceiling hash like C3;
- `full_auto` becomes selectable with re-authentication, on a screen that shows what it covers and what it never covers;
- `wispFullAutoAllowed` (C6);
- one device per action;
- a standing-instruction `warn` sends the proposal to a person (already true at level 3 from W03b, C11);
- scripts run only through the automatic reviewer.

W05 reuses C11's eligibility function, with the operation term "qualified at the consented version" in place of "valid Wisp promotion".

All of it sits behind `BREEZE_WISP_FULL_AUTO_ENABLED` (default off), first on our own tenant.

**Left by wave 1 for this wave to change.**
- Lift the script-reviewer skip. `createActionIntent` skips the script-reviewer lane for every row with `wispAssessment` (C1). At Full auto a Wisp script proposal runs only through that lane; at Record only the lane stays skipped.
- Widen the built-levels list from W03b's requirement to include `full_auto`, with the re-authentication step on the settings route.

**Migrations, registrations.** None expected (jsonb keys and code). Re-check if storage is added.

**Suites.** Integration tests:
- a failure suspends a never-promoted operation;
- a multi-device proposal and a standing-instruction warning each go to a person;
- a newly qualified operation does not reach a grant that did not opt in.

**Acceptance.** Four-eyes, fresh-factor, Tier 4, access, billing, secret-bearing and never-delegable operations are never eligible at any level. Each further operation is qualified as its own reviewed change.

## Wave plans

| Wave | Plan |
|---|---|
| W01 | `2026-11-30-wisp-autonomy-ladder-w01-proposal-history-record-only-ask.md` |
| W02 | `2026-12-01-wisp-autonomy-ladder-w02-verification-effect-guard-suspension.md` |
| W03a | `2026-12-02-wisp-autonomy-ladder-w03a-evidence-and-promotion.md` |
| W03b | `2026-12-02-wisp-autonomy-ladder-w03b-acting.md` |
| W04 | written when W04 starts |
| W05 | `2026-12-03-wisp-autonomy-ladder-w05-full-auto.md` |
