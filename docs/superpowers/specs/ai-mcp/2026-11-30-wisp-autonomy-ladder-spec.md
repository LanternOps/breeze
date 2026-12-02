---
title: Wisp autonomy ladder (record only, ask first, act within policy, full auto)
status: decisions answered by the owner on 2026-11-30 (§8); wave plan approved by the owner on 2026-11-30
date: 2026-11-30
tracking_issue: 12956
builds_on:
  - docs/superpowers/specs/ai-mcp/2026-10-19-wisp-orchestrator-design.md (§3 autonomy line, §4 delegation ceiling, §7.5 specialist requests)
  - docs/superpowers/plans/ai-mcp/2026-10-19-wisp-w00-wave-map-and-contracts.md (A16, the "shadow mode" follow-on at :258)
  - docs/superpowers/specs/ai-mcp/2026-08-22-ai-agents-program-and-wave1-design.md (off / shadow / act)
  - docs/superpowers/specs/ai-mcp/2026-08-28-ai-agents-phase2-intelligence-layer-design.md (D4, P2-5 graduation)
  - docs/superpowers/specs/ai-mcp/2026-09-13-ai-sweeps-act-mode-and-evidence-design.md (scoped act gate, fix watches, sweep graduation bar)
  - docs/superpowers/specs/ai-mcp/2026-11-06-wisp-chat-grant-followups-spec.md (standing instructions, check-in runs)
related: "#12958, #12951, #12952, #12950, #12955, #12945, #12942, #11990 (PR #11992), #4175, #4173, #4151, #10973, #11961"
---

# Wisp autonomy ladder

> **2026-12-02, wave 3 split** (`docs/superpowers/plans/ai-mcp/2026-12-02-wisp-autonomy-ladder-w03a-evidence-and-promotion.md`, `docs/superpowers/plans/ai-mcp/2026-12-02-wisp-autonomy-ladder-w03b-acting-outline.md`): wave 3 is two waves. **W3a** builds the evidence and the promotion and acts on nothing: a fix earns credit only when wave 2's verdict is `held` and a single-service read sent after the restart proves it running; a Wisp promotion is a two-person record in its own table, valid only while no Wisp failure follows it. **W3b** acts: assessments stay forced shadow and a Wisp-specific allowance decides; the last check runs at the delivery claim, and its commit is the cutoff after which a withdrawal cannot stop the send.
>
> **2026-12-01, wave 2 plan:** the effect guard (§4.6) now promises one live proposal per effect, not one per outage, and suspension (§4.5) lasts until a person acknowledges the failures. Identifying an outage meant rebuilding it from monitoring samples that expire; the simpler rule fails closed (`docs/superpowers/plans/ai-mcp/2026-12-01-wisp-autonomy-ladder-w02-verification-effect-guard-suspension.md`, D3).

Wisp proposes a fix. The level decides who may accept it: nobody, a person, or Breeze's policy on the person's behalf. There are four levels, and the top one, Full auto, is for customers who choose to give Wisp complete control.

The owner's direction on 2026-11-30 was that the product must be ready for Wisp to have complete control, for those who want it. That replaces the 2026-10-19 line "Wisp introduces no new tier and no new bypass" with a restated rule (§8, decision 1):

> A person sets how far Wisp may go. Wisp cannot raise its own level.

Claims about code are labelled **verified** (read on `origin/main` at `e167b17a5b`) or **inferred**. Two independent design reviews were run (Codex, `xhigh`, read-only): one on the first three levels and one on Full auto. Their factual claims that this spec relies on were re-read against the code. §3.6 and §3.8 report the ones that change the plan.

## 1. Problem

Wisp watches the fleet, raises concerns and nudges a technician, but it fixes nothing by itself. Every action an assessment proposes is meant to become an approval card. There is no way to let it apply a fix, and no way to see what it would propose without being asked to approve each one.

Owners of MSPs want four things, in order:

1. **Preview.** See the fixes Wisp proposes, with its reasons, without being asked to approve anything.
2. **Ask.** Approve each fix, as today, but with cards that actually arrive and say what they will do.
3. **Act on what has earned trust.** For a named, low-risk fix with a record of working in this org, let Wisp apply it, verify it and report it.
4. **Full auto.** For customers who choose it, let Wisp apply every fix Breeze has made safe to run unattended, without an earn-trust step per operation.

The review on 2026-11-30 also found that level 2 is partly broken for device fixes today (§3.6a). So the ladder starts by repairing the level people already depend on.

## 2. Users and scope

- **Partner-staff technicians** hold Wisp grants. A grant is self-only: it borrows the grantor's own authority (orchestrator §4.2). Each grantor chooses the level for their own grant.
- **Partner administrators** set the ceiling through the existing AI-agent policy. The partner baseline is in `ai_agents` with `partner_id` set, and an org row may only tighten it (`apps/api/src/services/aiAgents/effectivePolicy.ts:74`, `:233`). This spec adds two fields to that policy: whether Wisp may act in an org at all, and whether Full auto may be chosen there (§4.2).
- **Org-scoped users** see the results (concern cards, after-action posts) and never arm autonomy. `manage_ai_agents` stays denied to the `ai_agent` principal (sweeps spec §2).
- **Partner-wide grants** (`wisp_grants.org_id` NULL) resolve the level per org at each run, because the AI-agent policy, graduation state and suspensions are per org.
- Customer-facing doors (Breeze Assist, portal) are out of scope (§7).

## 3. Current state

### 3.1 The line decided on 2026-10-19

- Orchestrator §3, approved verbatim on 2026-10-19 (`docs/superpowers/specs/ai-mcp/2026-10-19-wisp-orchestrator-design.md:59-65`). "Wisp acts alone" covers reads, drafts, nudges, sweeps and sandbox staging. "Wisp asks first" covers client contact, ticket closure, configuration policy, scripts, thresholds, billing and access. "Wisp never acts outside the authority of the human it works for". At `:65`: "Wisp introduces **no new tier and no new bypass**."
- Public docs (`apps/docs/src/content/docs/features/wisp.mdx:16`): "the only way past a card for anything that reads from or changes a device is a switch you turn on yourself". At `:153`: "Approving is a decision by a person; Wisp cannot approve for itself."
- AI-agents D4 (`docs/superpowers/specs/ai-mcp/2026-08-28-ai-agents-phase2-intelligence-layer-design.md:38`): "Stats never raise autonomy on their own; a failure drops an (org, op) back to propose-only automatically."
- The w00 wave map names a "shadow mode" follow-on: "a grant that assesses and records but never delivers, then reports 'what I would have told you'". It was never specified (`docs/superpowers/plans/ai-mcp/2026-10-19-wisp-w00-wave-map-and-contracts.md:258`).

"Never acts outside the authority of the human it works for" stays true at every level in this spec. The "no new tier and no new bypass" sentence and the two public sentences are replaced (§8, decision 1; wave 4).

### 3.2 Modes and the word "shadow"

`AI_AGENT_MODES = ['off', 'shadow', 'act']` (`packages/shared/src/types/aiAgents.ts:13`). In code and in public docs, `shadow` means "every change becomes a real approval card". Approving one executes it (`apps/docs/src/content/docs/features/ai-agents.mdx:13`). So `shadow` already names level 2, and this spec does not reuse the word for level 1.

### 3.3 How an assessment proposes today (verified)

- Wisp assessments are admitted as kind `triage`, `deviceId: null`, `profile: 'assessment'` (`apps/api/src/services/wisp/assessment.ts:294-297`). They use the org's triage agent policy.
- Admission forces `modeAtStart = 'shadow'` for every assessment, with no lift (`apps/api/src/services/aiAgents/runService.ts:1561-1565`; rationale `:1547-1554`). The ticket lift beside it (`:1559`) is the precedent for a narrow lift.
- The model cannot execute: `maxActionsPerRun: 0` (`apps/api/src/services/aiAgents/assessmentProfile.ts:145`). Proposals are captured from the `propose_action` outcome tool. The finalizer turns them into intents (`apps/api/src/services/aiAgents/assessmentFinalizer.ts:267-368`). It caps at `AI_AGENT_LIMIT_DEFAULTS.maxActionsPerRun` (`:272`) and links the intent from the concern as `evidence.approvalIntentId` (`:364`).

### 3.4 Execution authority that already exists (verified)

- **Policy decision.** A supervised Tier-3 intent can be decided by policy without a human:
  - only when the flag is on (`intentService.ts:1230`);
  - only for Tier 3 (`:1238`);
  - only when the run's `modeAtStart` is `act` (`:1279`);
  - only when the key is in the agent's `actAssets.supervisedActionKeys` (`packages/shared/src/types/aiAgents.ts:617-633`).
  - It holds an org advisory lock, checks fleet-percent and day caps, reserves a row in `ai_unattended_exposure` and pins the kill epoch (`apps/api/src/services/actionIntents/policyDecide.ts:279-292`, `:322`, `:387`).
- **Scoped intents** (a target device the run itself is not bound to) are decidable only for `trigger_kind = 'sweep_finding'` with system-assembled act eligibility. This is checked at creation (`intentService.ts:1264-1270`) and again before the attempt (`:3531-3536`).
- **Graduation:**
  - evidence ledger `ai_agent_op_evidence` (`apps/api/src/db/schema/aiAgentOpEvidence.ts:34`);
  - state per `(org_id, agent_id, op_key)` (`apps/api/src/db/schema/aiAgentGraduation.ts:58`);
  - eligibility needs `verified ≥ promoteThreshold` (`apps/api/src/services/aiAgents/graduationService.ts:351`);
  - promotion is a four-eyes human action;
  - demotion is automatic on an attempted failure or a fix-watch `recurred` (`apps/api/src/services/aiAgents/supervisedKeyDemote.ts:1-15`).
- **Grant switches.** Unattended reads are the precedent for a grant-level switch stored twice. It is set in the revision's `ceiling_snapshot.unattendedReads` (`apps/api/src/db/schema/wisp.ts:74`), with the live column `wisp_grants.unattended_reads` (`:104`). It is folded into the ceiling hash (`apps/api/src/services/wisp/grantAuthority.ts:383`).

### 3.5 Candidate pilot operation (verified)

`manage_services:restart` exists in three places, each limited to one named service on one device:

- it is a policy-decidable Tier-3 key with `maxTargetCardinality: 1` and `requiresEffectPin: true` (`apps/api/src/services/actionIntents/policyDecidableKeys.ts:97`);
- it has an act-manifest entry `manage_services.restart` with a `service_running` verify spec (`apps/api/src/services/aiAgents/actManifest.ts:114-127`);
- it is the only key the sweep act gate admits. The gate requires that the arguments match an observed `service_down` subject (`apps/api/src/services/actionIntents/intentTargetScope.ts:265-290`), and `service_down` has a live re-probe (`apps/api/src/services/aiAgents/sweepSubjectProbe.ts:146`).

Note the key spelling: policy keys use a colon, act-manifest keys use a dot.

### 3.6 Three findings that shape the first waves

**(a) Device proposals from an assessment fail before a card exists. Verified by reading the code; not reproduced on a running stack.**

1. The assessment run has no device (`wisp/assessment.ts:296`).
2. The finalizer calls `createActionIntent` with no `scope` and no `trigger` (`assessmentFinalizer.ts:342-348`).
3. `createActionIntent` re-runs the agent guardrails with the target device taken from the scope, or else from the run, which is null here (`intentService.ts:2343-2390`).
4. Those guardrails deny every non-read-only call when the target device is null. The exemptions are a ticket-scoped `manage_tickets`, workspace tools and coordinator carriers (`apps/api/src/services/aiGuardrails.ts:4055-4057`). The carriers cannot be proposed (`assessmentFinalizer.ts:293`).
5. The resulting `agent_policy_denied` error is caught and logged per item (`assessmentFinalizer.ts:496-503`). No card and no record of the proposal survive.

The finalizer tests mock `createActionIntent` (`apps/api/src/services/aiAgents/runFinalizers.assessment.test.ts:49-50`), so no test exercises this path. **Inferred:** this covers every mutating proposal, not only device ones, because no assessment proposal carries a scope. Filed as #12958. Repairing it is wave 1 work.

**(b) Evidence is credited without a watch. Verified.** When a released intent's run has no triggering alert and the intent is not a sweep finding, `watchReleasedIntent` writes a `verified` evidence row at once, with no watch (documented at `apps/api/src/jobs/intentReleaseWorker.ts:609-615`, implemented at `:682-698`). The sweep lane was carved out of this fallback for the same reason (`:617-623`). A Wisp-origin intent would land in this fallback. Graduation counts would then rise with every approval, verified or not. Wisp-origin intents need a real watch, and an unknown result must earn nothing, before any of their evidence counts.

**(c) Duplicate suppression is per run and live-only. Verified.** The unique index `action_intents_org_idem_uniq` covers `(org_id, idempotency_key)` only while status is `pending_approval`, `approved` or `executing` (`apps/api/migrations/2026-07-18-action-intents.sql:84-86`; `intentService.ts:113-116`). An agent's default key is also scoped to the run (`intentService.ts:2496-2506`, `:1073-1074`). So two assessments of the same org, from successive ticks or from two grants, can each propose the same restart. A restart that finished a minute ago does not block a new one. For level 2 this means duplicate cards. For levels 3 and 4 it would mean a repeated effect, so a durable per-effect guard is a prerequisite.

### 3.7 The proposal record already holds the history (verified)

An action intent is the record of a proposal and of what became of it:

- its statuses are `pending_approval`, `approved`, `executing`, `completed`, `failed`, `rejected`, `expired` and `cancelled` (`apps/api/src/db/schema/actionIntents.ts:53-62`);
- it records who decided: `decided_by_user_id`, `decided_via` and `decided_at` (`:432-440`). A policy decision is `decided_via = 'policy'` with no human approver;
- it carries an `error_code` (`:475`), which the existing cancel path writes with `status: 'cancelled'` (`intentService.ts:1467-1472`);
- the concern already links to it (`assessmentFinalizer.ts:364`).

So "proposed and nobody accepted", "proposed and a person accepted" and "proposed and policy accepted" are three states of one record. No second history is needed (§8, decision 3).

### 3.8 Four facts that shape Full auto (verified)

Each of these is correct for a system in which a person approves every card. Full auto has to add to each one.

- **The automatic drop to asking only covers operations that earned trust.** The demoter removes a key from the org's supervised list and returns without writing when the key is not there (`supervisedKeyDemote.ts:222-226`). Full auto skips that list, so it needs its own suspension (§4.5).
- **Target checks and caps count one device.** The scope check knows the argument names `deviceId` and `deviceIds`, and says so (`intentTargetScope.ts:179-196`). A policy decision reserves exposure for one device per intent (`policyDecide.ts:358-366`). Full auto is therefore limited to one device per action until both can count every target (§4.3).
- **A standing-instruction warning is ignored at release**, "because a human has already decided the card" (`apps/api/src/services/wisp/standingInstructionRelease.ts:12-13`). At a level where no person decides, a warning must send the proposal to a person.
- **Release re-checks the triage agent's mode and supervised keys**, from both the snapshot and the current policy (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts:373-376`, `:425-429`). A Wisp-specific opt-in and Full auto must be re-checked too, through the Wisp resolver (§4.2): from W3b at the delivery claim, the last point before a command can be sent (wave map C11). Also, the existing org-only switches never consult the partner (`effectivePolicy.ts:274-286`), so the new fields must not copy that rule.

## 4. Proposed design

### 4.1 One proposal, four levels

Every fix an assessment wants becomes one action intent, at every level. The level decides only who may accept it.

| Level | Name | Code | Who may accept a proposal |
|---|---|---|---|
| 1 | Record only | `record_only` | Nobody. The proposal is stored closed. |
| 2 | Ask first | `ask` | A person, on an approval card. This is the default. |
| 3 | Act within policy | `act_within_policy` | Breeze's policy, for an operation that has earned trust in this org and that two people promoted. Otherwise a person. |
| 4 | Full auto | `full_auto` | Breeze's policy, for every operation on the qualified list (§4.4) that the grantor could do alone. Otherwise a person. |

- The field is `assessmentAutonomy`.
- The ladder governs **actions only**. Concerns, nudges, digests, check-ins and specialist requests behave as today at every level (§8, decision 4).
- `AiAgentMode` keeps its three values. The model's tool surface stays read-only at every level, and only the finalizer submits an effect.
- A level that is not built yet cannot be selected or stored. The API rejects it. A stored choice that was held back would let a later release activate consent given while the screen promised Ask first.
- Full auto is never a default and is never implied by another setting.

### 4.2 Resolution rule

One resolver (proposed `resolveAssessmentAutonomy` in `services/wisp/`) returns the effective level per `(grant, org, op_key)` and the term that limits it. It is the **minimum** of:

1. **The AI-agent policy.** Two proposed fields, each resolved as "the partner allows it **and** the org row opts in":
   - Wisp may act in this org (levels 3 and 4). This is separate from the triage agent's own mode, so allowing Wisp does not arm alert triage (§8, decision 8).
   - Full auto may be chosen in this org (level 4).
2. **The grant revision's authorized maximum**, `ceiling_snapshot.assessmentAutonomy` (proposed key).
3. **The grant's live limit**, `wisp_grants.assessment_autonomy` (proposed column).
4. **The operation.**
   - Level 3 needs a valid Wisp promotion of the operation in this org: a row of `wisp_operation_promotions` (W3a), earned on Wisp's own proven fixes and approved by two different people, valid only while no Wisp failure for that org and operation is newer than it. It is not the triage agent's supervised keys. Promotion is per operation, so a level-3 grant still asks for every other operation.
   - Level 4 needs the operation on the qualified list at a version the grant consented to (§4.4), and not suspended for this org (§4.5).
5. **The rollout flags** (proposed `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` and `BREEZE_WISP_FULL_AUTO_ENABLED`, both default off).

Rules that apply to every term:

- Widening term 2 needs a new revision created with step-up by the grantor, the same as unattended reads.
- Lowering any live term takes effect for the next decision and invalidates policy decisions still waiting.
- A grant or revision with no value resolves to `ask`.
- The resolved level and the reason a proposal qualified are written into the run's `policy_snapshot` and onto the intent.
- Decision and release both call the resolver again. A level lowered before the decision sends the proposal to a person. A level lowered between the decision and release refuses the release, as a revoked authorization does today: nothing runs, and the fix comes back as a card at the next assessment.

This keeps "never acts outside the authority of the human it works for". The delegation ceiling (orchestrator §4.1) still intersects the grantor's live authority at release (`agentReleaseAuthority.ts`).

### 4.3 What changes at each level

**Level 1, Record only.**
- The finalizer creates the proposal closed: a terminal status that exists today, with an `error_code` that says it was not sent for approval (proposed `cancelled` with `wisp_record_only`).
- It creates no approval request, no push and no exposure row. A closed proposal can never be approved or released.
- Standing instructions, ceiling and tier checks run as they do for level 2, so the record shows what would have been refused.

**Level 2, Ask first (repair).**
- The finalizer resolves a device target for each device-tool proposal and passes it as `scope: { deviceId }`. The device must be in the run's org and inside the grant's live site reach. The existing creation check (`intentService.ts:2300-2340`) then proves that the arguments name that device.
- It stamps a new trigger kind, `wisp_assessment` (proposed; `action_intents.trigger_kind` has a DB CHECK from `apps/api/migrations/2026-10-16-182900-remediation-trigger-provenance.sql:19`, so this is a migration).
- A proposal that cannot become a card is stored closed with its refusal reason, never only logged. The stored row holds the tool and its action, a redacted target and the reason. It does not need an executable payload.
- A ticket proposal stays unsupported until it carries a ticket scope. Today it is refused, and the refusal is now visible.

**Level 3, Act within policy.**
- The assessment's forced-shadow arm stays (`runService.ts:1567-1584`). A Wisp-specific allowance decides instead, and it never reads the run's mode, the triage agent's mode or its supervised keys (W3b; wave map C11). The ticket, anomaly and troubleshooting guards are untouched.
- Each scoped gate (`intentService.ts:1264`, `:3531`) gains a second allowance keyed on `trigger_kind = 'wisp_assessment'`, never on "has a scope". The allowance needs:
  - the operation at level 3 or 4 for this org;
  - a trusted subject: an observation assembled by the finalizer from system state, not from the model. Its arguments must match the subject (`subjectMatchesArguments`).
- A fresh, database-timed observation of the service is read at decision and again in the last check before delivery (W3b). Anything unresolved goes to a person.
- An agent-originated Tier-2 intent stays human-required (`intentService.ts:1238`).

**Level 4, Full auto.**
- It uses the level-3 mechanism and changes one term: the operation needs to be on the qualified list, not promoted in this org. The customer's evidence count and promotion vote are skipped. That is the choice the customer makes by selecting Full auto.
- **Upper bound.** Wisp may do alone what the grantor could do alone on that concrete target. Release checks the grantor's live authority, then separately checks that the operation is qualified. Eligibility is never derived by counting cards or approvers, because the tier of a call depends on its arguments (`aiGuardrails.ts:3419-3430`).
- **Requirements that need a person stay.** Four-eyes, a fresh approver factor, Tier 4, anything that grants access, billing, secret-bearing operations and never-delegable operations are not eligible at any level. One person's delegation does not waive a two-person rule.
- **One device per action** until the target check and the exposure caps can count every device in a group, filter or deployment. Until then, a multi-device proposal goes to a person.
- **A standing-instruction warning sends the proposal to a person.**
- **Scripts** run only through the automatic script reviewer, and a reviewer refusal is final.

### 4.4 The qualified list and the pilot

An operation is qualified for unattended use when it has:

- a bounded effect;
- a target the platform itself observed;
- a verifier that can tell whether the fix held;
- an exposure limit;
- an entry in `POLICY_DECIDABLE_TIER3`.

The list is versioned. A Full auto grant consents to a version. When Breeze qualifies a new operation, existing grants do not gain it, unless the grantor turned on "include new operations", which is off by default (§8, decision 13). The list starts with the pilot and grows one reviewed operation at a time.

**The pilot** is `manage_services:restart`: one named service on one device, a service the platform observed as down, re-probed before decision and before release. It runs on our own tenant first, limited to a list of service names the partner administrator sets on the agent policy (proposed field; §8, decision 9).

**Eligibility by operation class:**

| Class | Level 3 | Level 4 |
|---|---|---|
| A qualified device fix (the pilot) | When promoted in this org | Yes |
| Client contact, closing or reassigning a ticket | No | Only once qualified, with a pinned recipient and pinned content |
| Configuration policy or alert threshold changes, setup work | No | Only once qualified |
| Scripts | No | Only through the automatic reviewer |
| Four-eyes, fresh-factor, Tier 4, access, billing, secrets, never-delegable | No | No |

Unattended reads and specialist launch policy stay separate controls.

### 4.5 Verification, evidence, demotion and suspension

- A Wisp-origin intent gets an `ai_agent_fix_watches` row (`apps/api/src/db/schema/aiAgentFixWatches.ts:61`) bound to the subject. The watch needs positive recovery after dispatch and a recurrence check. `unknown` earns nothing.
- `watchReleasedIntent` gains a Wisp arm between the sweep arm and the fallback. If no watch can be created, it credits nothing, as the sweep arm does (`intentReleaseWorker.ts:675-679`). The fallback closes for `wisp_assessment` intents only in this feature. Closing it for every origin is a separate change (§8, decision 7).
- Graduation for level 3 counts only **assessment-origin** verified rows that are **credited** (wave 2's `held` plus a proof read after the restart, re-checked when counted; W3a), at least `max(promoteThreshold, sweepPromoteThreshold)` of them (`packages/shared/src/types/aiAgents.ts:163`, `:281`). Wisp shares the org's triage agent (`wisp/assessment.ts:294`), so triage evidence for the same key must not arm Wisp (§8, decision 6).
- Promotion to level 3 is a two-person action with no self-approval exception, and #4175 stays a suggestion. Losing it is automatic and needs no write: a Wisp promotion stops counting as soon as a Wisp failure or `did_not_hold` for that org and operation is newer than it, acknowledged or not, and that failure is the cutoff for earning it again (W3a).
- **Suspension (new, levels 3 and 4).** A Wisp attempt that failed after its command was sent, or a fix that did not hold, suspends that operation for the org, across every Wisp grant and for policy decisions still waiting, until a person acknowledges that failure. Suspension is derived from the attempts themselves: each adverse attempt stays unacknowledged until a person who has just proved a second factor acknowledges it, among the failures they were shown, and a failure that arrives after the acknowledgement suspends again. An unknown outcome does not suspend; it sends the next decision for that effect to a person until a later attempt is seen to hold. Suspension does not depend on the operation having been promoted (§3.8).

### 4.6 Caps, stop and duplicates

- **Caps.** Reuse `ai_unattended_exposure` (`apps/api/src/db/schema/aiUnattendedExposure.ts:31`) and its org lock for fleet-percent and per-day limits shared across grants. A partner may raise the caps and may not remove them. Overflow becomes a human card, never a silent drop. "Max devices per run" must actually be enforced first (#12955). One profile must not be able to spend the shared daily budget (#12950).
- **Stop.** A durable per-run stop (#12951) must be checked before each tool, before finalization, at decision and at dispatch. Pausing or revoking the grant, lowering a live term and kill-and-clear each invalidate policy decisions still waiting.
- **Duplicates.** Add a durable effect guard for Wisp-origin intents: one live proposal per effect. Its identity is the org, the resolved target device, the operation and the canonical effect, all derived by the server; it reads no monitoring data. A same-effect proposal holds the guard while it is live, while it may have run and has no verification verdict yet (until its fix-watch deadline, or 24 hours when nothing watches it), and, for Record only, against later Record-only proposals for 24 hours. One known to have ended without running never holds. The guard holds across runs and grants, so §3.6c cannot repeat an effect. Levels 1 and 2 also benefit: one live proposal per effect, not one per run.

### 4.7 Audit

A policy decision keeps `decided_via = 'policy'` and a null human approver, as today. The audit and after-action post name:

- the agent, the grantor, the grant revision and the run;
- the level, and the reason the proposal qualified;
- the subject, the policy digest and the exposure reservation;
- the verification outcome.

The audit never presents a policy decision as a human approval.

### 4.8 Product surface

- **Concern card.** Shows the state of its proposal, read from the one record:
  - "Wisp would do X" (closed, not sent);
  - "Wisp proposes X: approve" (pending);
  - "Wisp did X: verified / did not hold / unknown" (accepted by a person or by policy).
  The approval link must reflect the intent's current state (#12945), and the card needs a short headline (#12942).
- **Digest.** "Open" lands on a review of the proposals behind that digest. Until then it lands on the concern list (PR #12957).
- **Thread and morning brief.** An after-action report for every action Wisp took.
- **Trust report.** One view over the proposal history for an org: how many proposals, how many a person accepted or declined, how many policy accepted, and how many held. This is what a partner reads before moving up a level.
- **Grant settings.** One control in the grant settings panel (`apps/web/src/components/ai/WispGrantSettingsPanel.tsx`), next to unattended reads. The effective level per operation and the term (§4.2) that limits it depend on the org, so the trust report shows them per org; the grant panel shows the selected grant's own limiting term and links there (W3b). A level that is not built or not allowed is shown and cannot be chosen. Choosing Full auto needs re-authentication and shows what it covers and what it never covers. The "include new operations" switch sits under it.
- **AI-agent policy.** The two new fields (§4.2) sit with the existing agent policy.

## 5. Tenancy and data model impact

- **`wisp_grants.assessment_autonomy`** (proposed column). Text with a CHECK: `record_only | ask | act_within_policy | full_auto`, NOT NULL DEFAULT `'ask'`. The CHECK names all four so no later migration widens it. The API rejects the levels that are not built.
  - The table is partner-anchored with an optional `org_id`, and its RLS is unchanged.
  - Because it is in the org cascade, the new column needs an export classification: **`included`** (a scalar) in `CORE_TENANT_EXPORT_POLICY` (`apps/api/src/services/tenantExportPolicyRegistry.ts:1206`).
  - No cascade or merge change (adding a column does not change a table's cascade or merge entry).
- **`wisp_grant_revisions.ceiling_snapshot`** (proposed keys): `assessmentAutonomy`, and for Full auto the consented list version and the "include new operations" choice.
  - They are inside existing jsonb on a table with no `org_id` (`tenantExportPolicyRegistry.ts:1204-1205`), so no registration.
  - They must be folded into `ceilingSnapshotHash` the way `unattendedReads` is (`grantAuthority.ts:383`).
- **`action_intents.trigger_kind`**: add `wisp_assessment` to `REMEDIATION_TRIGGER_KINDS` (`packages/shared/src/types/remediationTrigger.ts:6`) and to the DB CHECKs in the same migration.
- **Proposal history: no new table and no new status.** A proposal stored closed uses an existing terminal status and `error_code`. The whole design rests on a closed proposal being inert, so the wave map (contract C1) lists every path that changes an intent's status. **Verified there:** no path can approve, release or execute a closed proposal. One path, the deferred hand-over to human approvers, selects by decision state and not by status, so it can still write to a finished proposal that was waiting for a policy decision. Wave 1 therefore stores a closed proposal in a decision state that path never selects, adds the status condition to that path, makes a finished status final in the database, and tests every listed path against a closed proposal.
- **AI-agent policy fields** (proposed, W3b): the two "partner allows and org opts in" fields of §4.2, and the pilot's service-name list. They live in the existing policy on `ai_agents`, so no new table. They must not be resolved org-only (§3.8).
- **Wisp promotion (W3a):** a new org-scoped table `wisp_operation_promotions`, `org_id NOT NULL` (an earned, per-org record, not configuration), with RLS in its creating migration and registered in the cascade order, the org-merge registry (a merge revokes the survivor's promotions in its transaction) and the export policy. Three nullable proof columns on `ai_agent_fix_watches` (export `included`). Wave map C12.
- **Suspension and the effect guard.** Wave 2 chooses for each between existing columns and a new org-scoped table.
  - If either is a new table: RLS in the same migration, `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts` and the export policy, per `docs/agents/tenancy-rls.md:49-57`.
  - Neither is config, so "partner-wide first" does not apply.
- **Settings, rule 9** (`docs/agents/settings.md:25`):
  - Home: the Wisp grant settings panel for the level, and the AI-agent policy for what a partner and an org allow.
  - Level: per grant (a person's delegation), capped by the partner → org AI-agent policy.
  - Resolver: `resolveAssessmentAutonomy` (§4.2).
  - Places "how much may Wisp do unattended" is configured:
    - **before, 2**: the AI-agent policy (mode and supervised keys), and the grant's unattended-reads switch;
    - **after, 2**: the same two homes. The policy gains the two Wisp fields and the grant gains the level.

## 6. Waves

Each wave ships on its own and leaves the product consistent.

| Wave | Delivers | Needs first |
|---|---|---|
| **W1: One proposal history, Record only and a working Ask (#12958)** | A Wisp-origin fix earns no evidence until W2's watch exists. The resolver. The grant field (revision key and live column) with `record_only` and `ask` selectable and the other two rejected. Device scope and the `wisp_assessment` trigger kind. Proposals stored closed at level 1 and when refused. The contract test that a closed proposal is inert. Concern card states. Digest Open lands on the proposal review. An integration test that turns a real assessment proposal into a card against Postgres. | PR #12957. This wave also fixes #12945. #12942 is separate and does not block it. |
| **W2: Honest verification, one proposal per effect, suspension** | Wisp arm in `watchReleasedIntent` and the fix-watch for the pilot key. Assessment-origin evidence filter in graduation. Durable effect guard. Suspension per org and operation. Concern card "did / did not hold" for human-approved fixes. The trust report. | #12955 |
| **W3a: Evidence and promotion** | The proof read after a `held` restart; credit; the Wisp promotion record, two people, revoke, merge; the trust report's progress and "promoted; unattended action is off". Nothing acts. Behind `BREEZE_WISP_EVIDENCE_ENABLED`. | W2 |
| **W3b: Act within policy, pilot** | The two policy fields. No admission lift: a Wisp-specific allowance in both scoped gates; the last check and delivery in one claim; the durable stop; exposure. After-action report, brief section, audit. Behind `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, first on our own tenant. | W3a on with credited evidence and a promotion; #12951, #12950, #12952 |
| **W4: The public promise** | Replace `wisp.mdx:16,153` and the orchestrator §3 sentence with the restated rule before any customer tenant is armed. | W3 canary results |
| **W5: Full auto** | The versioned qualified list and the consent to a version. "Include new operations". The Full auto selection with re-authentication. One device per action. A standing-instruction warning sends the proposal to a person. Behind `BREEZE_WISP_FULL_AUTO_ENABLED`, first on our own tenant. Each further operation is qualified as its own change. | W3 and W4; suspension proven on an operation that was never promoted |

## 7. Out of scope

- Customer-facing doors (Breeze Assist, portal, Outlook).
- Chat approvals: session allowances and the trust list are #11990 / PR #11992. That work is orthogonal and is not a level.
- Automatic promotion (#4175).
- Multi-device fan-out and canary widening (#4173). Full auto starts at one device per action.
- Rollback and the broader act backlog (#4151).
- Acting levels for specialists (`device_troubleshooting` stays `off | shadow`, `packages/shared/src/types/aiAgents.ts:34`) and for sweeps (already governed by their own schedule act mode).
- Closing the unverified-credit fallback for origins other than Wisp (§8, decision 7).

## 8. Decisions

The owner answered these on 2026-11-30. Decisions 10 to 13 were added after the owner's direction on Full auto.

| # | Question | Decision |
|---|---|---|
| 1 | The principle | Restated: "A person sets how far Wisp may go. Wisp cannot raise its own level." The public docs change once (W4). |
| 2 | Names | Record only / Ask first / Act within policy / Full auto. Field `assessmentAutonomy`. |
| 3 | Where the history lives | In the proposal record that exists. Every proposal is one action intent at every level. No second store. |
| 4 | What Record only silences | Actions only. Concerns, nudges and digests continue. |
| 5 | Default level | Ask first everywhere. Full auto is never a default. |
| 6 | Evidence that arms level 3 | Only assessment-origin verified fixes. |
| 7 | The unverified-credit fallback | Closed for Wisp-origin intents here. Every other origin is a separate change. |
| 8 | Coupling to alert triage | A separate Wisp opt-in. Allowing Wisp to act does not arm alert triage. |
| 9 | Pilot scope | Restart of a service from a named list, on our own tenant first. |
| 10 | What Full auto covers | Every qualified operation that the grantor could do alone. Requirements that need a person stay. |
| 11 | Who can turn Full auto on | The partner allows it for an org, then the grantor chooses it with re-authentication. |
| 12 | Brakes that stay on | Stop and kill; caps a partner can raise and not remove; a platform-observed target; suspension on failure; a report after every action. |
| 13 | New operations on the list | An "include new operations" switch per grant, off by default. |

**On decision 3.** Both design reviews had recommended a dedicated table for proposal records, to keep previews out of the executable state machine and to keep refusals. The owner's point is that a proposal is one thing whoever accepts it, so the history is the same list at every level. This spec follows that. The two needs the table was meant to meet are met differently: a proposal stored closed is terminal from its first write, and refusals are stored the same way. The contract test in §5 is what makes this safe.

**Points where the second review disagreed with the first draft, and how they were settled:**

- Record only silences actions only (decision 4). The review preferred silencing everything outward.
- The default is Ask first (decision 5). The review preferred Record only for new grants.

## 9. Test and rollout notes

- **Flags.** W1 and W2 ship without a flag: level 1 is opt-in, and level 2 is a repair. W3a runs behind `BREEZE_WISP_EVIDENCE_ENABLED`. W3b runs behind `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` and the existing `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`; neither can take effect before every API, release, delivery, fix-watch and web instance runs the code that reads it. Wisp is hosted-only, so a stock self-hosted install sees none of this. W5 runs behind `BREEZE_WISP_FULL_AUTO_ENABLED`. All default off.
- **Canary.** Arm on our own tenant first, one org, one operation.
  - Level 3: W3a has produced the decision-6 count of **credited** Wisp-origin fixes (W2 verdicts without a proof do not count), and two different people have promoted the operation.
  - Level 4: level 3 has run on our tenant, and a suspension has been observed to work for an operation that was never promoted.
  - Watch the exposure ledger, demotions, suspensions and after-action posts for at least 14 days before any customer tenant.
- **A closed proposal is inert.** Tests prove that at level 1 the finalizer creates no approval request, no push and no exposure row, and that every decide and release path refuses a closed proposal. A mutation control (switch the branch to level 2) must turn the first test red.
- **A level that is not built cannot be stored.** The API rejects `act_within_policy` before W3 and `full_auto` before W5.
- **Real-database tests** (Integration Tests):
  - an assessment proposal becomes a card;
  - a refused proposal is stored closed with its reason;
  - a target swapped between proposal and release is refused;
  - a revocation racing a policy decision;
  - a grant lowered while work is queued;
  - two grants racing the same effect;
  - lost telemetry, which earns no credit and blocks a retry;
  - at Full auto: a failure suspends an operation that was never promoted; a multi-device proposal and a standing-instruction warning each go to a person; a newly qualified operation does not reach a grant that did not opt in.
- **Contract suites that must run before PR:**
  - `tenant-export-policy.integration.test.ts` and `tenantExportErasureRoundtrip.integration.test.ts` (new `wisp_grants` column);
  - `tenantCascade.integration.test.ts`, `orgMerge.test.ts` and `orgMergeRegistry.integration.test.ts` if suspension or the effect guard adds a table;
  - `migrationRlsScope.test.ts` for the trigger-kind migration;
  - `pnpm db:check-drift`;
  - the full Test API suite, not a touched-file run;
  - the policy-decide flag-off controls (`policyDecide.sweepFlagOff.test.ts`) and a Wisp mirror of them;
  - the red-team contract tests in `apps/api/src/services/aiAgents/redTeam.contract.test.ts`.
- **Evals.** #12952 must give the assessment proposal prompt an outcome eval before W3, so a prompt or model change cannot lower proposal quality unnoticed once proposals execute.
