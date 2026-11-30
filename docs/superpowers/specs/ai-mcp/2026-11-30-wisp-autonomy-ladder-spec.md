---
title: Wisp autonomy ladder (record only, ask first, act within policy)
status: draft, awaiting the owner's decisions (Open Decisions §8)
date: 2026-11-30
tracking_issue: 12956
builds_on:
  - docs/superpowers/specs/ai-mcp/2026-10-19-wisp-orchestrator-design.md (§3 autonomy line, §4 delegation ceiling, §7.5 specialist requests)
  - docs/superpowers/plans/ai-mcp/2026-10-19-wisp-w00-wave-map-and-contracts.md (A16, the "shadow mode" follow-on at :258)
  - docs/superpowers/specs/ai-mcp/2026-08-22-ai-agents-program-and-wave1-design.md (off / shadow / act)
  - docs/superpowers/specs/ai-mcp/2026-08-28-ai-agents-phase2-intelligence-layer-design.md (D4, P2-5 graduation)
  - docs/superpowers/specs/ai-mcp/2026-09-13-ai-sweeps-act-mode-and-evidence-design.md (scoped act gate, fix watches, sweep graduation bar)
  - docs/superpowers/specs/ai-mcp/2026-11-06-wisp-chat-grant-followups-spec.md (standing instructions, check-in runs)
related: "#12958, #11990 (PR #11992), #4175, #4173, #4151, #10973, #11961"
---

# Wisp autonomy ladder

This is a decision document. It lets a technician move Wisp up a ladder one operation at a time: from recording what it would do, to asking first (today), to applying a fix a person authorized in advance. Rung 3 reopens the 2026-10-19 decision that Wisp adds "no new tier and no new bypass". That is Open Decision 1, and everything about rung 3 depends on it.

Claims about code are labelled **verified** (read on `origin/main` at `e167b17a5b`) or **inferred**. An independent design review (Codex, `xhigh`, read-only) was run. Its factual claims were re-checked against the code, and §3.6 reports the three that change the plan.

## 1. Problem

Wisp watches the fleet, raises concerns and nudges a technician, but it fixes nothing by itself. Every action an assessment proposes is meant to become an approval card. There is no way to see what Wisp *would* have done before trusting it with cards. There is also no way to let it apply a fix that has a record of working.

Owners of MSPs want three things in order:

1. **Preview.** See the fixes Wisp would make, with its reasons, before any card reaches a phone.
2. **Ask.** Approve each fix, as today, but with cards that actually arrive and say what they will do.
3. **Act.** For a named, low-risk fix that has a record of working, let Wisp apply it, verify it and report it.

The review on 2026-11-30 also found that rung 2 is partly broken for device fixes today (§3.6a). So the ladder starts by repairing the rung people already depend on.

## 2. Users and scope

- **Partner-staff technicians** hold Wisp grants. A grant is self-only: it borrows the grantor's own authority (orchestrator §4.2). Each grantor chooses the rung for their own grant.
- **Partner administrators** set the ceiling through the existing AI-agent policy. The partner baseline is in `ai_agents` with `partner_id` set, and an org row may only tighten it (`apps/api/src/services/aiAgents/effectivePolicy.ts:74`, `:233`). This spec adds no partner-level control of its own.
- **Org-scoped users** see the results (concern cards, after-action posts) and never arm autonomy. `manage_ai_agents` stays denied to the `ai_agent` principal (sweeps spec §2).
- **Partner-wide grants** (`wisp_grants.org_id` NULL) resolve the rung per org at each run, because the AI-agent policy and graduation state are per org.
- Customer-facing doors (Breeze Assist, portal) are out of scope (§7).

## 3. Current state

### 3.1 The decided line

- Orchestrator §3, approved verbatim on 2026-10-19 (`docs/superpowers/specs/ai-mcp/2026-10-19-wisp-orchestrator-design.md:59-65`). "Wisp acts alone" covers reads, drafts, nudges, sweeps and sandbox staging. "Wisp asks first" covers client contact, ticket closure, configuration policy, scripts, thresholds, billing and access. "Wisp never acts outside the authority of the human it works for". At `:65`: "Wisp introduces **no new tier and no new bypass**."
- Public docs (`apps/docs/src/content/docs/features/wisp.mdx:16`): "the only way past a card for anything that reads from or changes a device is a switch you turn on yourself". At `:153`: "Approving is a decision by a person; Wisp cannot approve for itself."
- AI-agents D4 (`docs/superpowers/specs/ai-mcp/2026-08-28-ai-agents-phase2-intelligence-layer-design.md:38`): "Stats never raise autonomy on their own; a failure drops an (org, op) back to propose-only automatically."
- The w00 wave map names a "shadow mode" follow-on: "a grant that assesses and records but never delivers, then reports 'what I would have told you'". It was never specified (`docs/superpowers/plans/ai-mcp/2026-10-19-wisp-w00-wave-map-and-contracts.md:258`).

### 3.2 Modes and the word "shadow"

`AI_AGENT_MODES = ['off', 'shadow', 'act']` (`packages/shared/src/types/aiAgents.ts:13`). In code and in public docs, `shadow` means "every change becomes a real approval card". Approving one executes it (`apps/docs/src/content/docs/features/ai-agents.mdx:13`). So `shadow` already names rung 2. This spec does not reuse the word for rung 1 (Open Decision 2).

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

### 3.6 Three findings that shape the waves

**(a) Device proposals from an assessment fail before a card exists. Verified by reading the code; not reproduced on a running stack.**

1. The assessment run has no device (`wisp/assessment.ts:296`).
2. The finalizer calls `createActionIntent` with no `scope` and no `trigger` (`assessmentFinalizer.ts:342-348`).
3. `createActionIntent` re-runs the agent guardrails with the target device taken from the scope, or else from the run, which is null here (`intentService.ts:2343-2390`).
4. Those guardrails deny every non-read-only call when the target device is null. The exemptions are a ticket-scoped `manage_tickets`, workspace tools and coordinator carriers (`apps/api/src/services/aiGuardrails.ts:4055-4057`). The carriers cannot be proposed (`assessmentFinalizer.ts:293`).
5. The resulting `agent_policy_denied` error is caught and logged per item (`assessmentFinalizer.ts:496-503`). No card and no record of the proposal survive.

The finalizer tests mock `createActionIntent` (`apps/api/src/services/aiAgents/runFinalizers.assessment.test.ts:49-50`), so no test exercises this path. **Inferred:** this covers every mutating proposal, not only device ones, because no assessment proposal carries a scope. Filed as #12958. Repairing it is wave 1 work.

**(b) Evidence is credited without a watch. Verified.** When a released intent's run has no triggering alert and the intent is not a sweep finding, `watchReleasedIntent` writes a `verified` evidence row at once, with no watch (documented at `apps/api/src/jobs/intentReleaseWorker.ts:609-615`, implemented at `:682-698`). The sweep lane was carved out of this fallback for the same reason (`:617-623`). A Wisp-origin intent would land in this fallback. Graduation counts would then rise with every approval, verified or not. Wisp-origin intents need a real watch, and an unknown result must earn nothing, before any of their evidence counts.

**(c) Duplicate suppression is per run and live-only. Verified.** The unique index `action_intents_org_idem_uniq` covers `(org_id, idempotency_key)` only while status is `pending_approval`, `approved` or `executing` (`apps/api/migrations/2026-07-18-action-intents.sql:84-86`; `intentService.ts:113-116`). An agent's default key is also scoped to the run (`intentService.ts:2496-2506`, `:1073-1074`). So two assessments of the same org, from successive ticks or from two grants, can each propose the same restart. A restart that finished a minute ago does not block a new one. For rung 2 this means duplicate cards. For rung 3 it would mean a repeated effect, so a durable per-effect guard is a prerequisite.

## 4. Proposed design

### 4.1 The ladder

| Rung | Name (Open Decision 2) | Assessment `modeAtStart` | What happens to a proposal |
|---|---|---|---|
| 1 | Record only (`record_only`) | `shadow` | Stored as a review record. No intent, no card. |
| 2 | Ask first (`ask`) | `shadow` | Becomes a pending intent and an approval card (today, once §3.6a is fixed). |
| 3 | Act within policy (`act_within_policy`) | `act`, only when armed (§4.3) | Proposals that qualify are decided by policy, executed, verified and reported. Everything else falls back to rung 2. |

The ladder governs **actions only** (Open Decision 4). Concerns, nudges, digests, check-ins and specialist requests behave as today at every rung. `AiAgentMode` keeps its three values. The model's tool surface stays read-only at every rung, and only the finalizer submits an effect. Rungs 1 and 2 differ only in the finalizer branch.

### 4.2 Resolution rule

The effective rung for a run in an org is the **minimum** of:

1. the partner AI-agent policy and the org override (tighten only). A policy whose effective mode is not `act`, or whose effective `supervisedActionKeys` lacks the key, caps the rung at `ask` for that key;
2. the grant revision's authorized maximum, `ceiling_snapshot.assessmentAutonomy` (proposed key);
3. the grant's live limit, `wisp_grants.assessment_autonomy` (proposed column);
4. the graduation state for `(org, agent, op_key)`. Only `promoted` permits rung 3, and graduation is per key, so a rung-3 grant still asks for every other operation;
5. the rollout flag (proposed `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, default off). With it off, nothing resolves above `ask`.

Widening term 2 needs a new revision created with step-up by the grantor, the same as unattended reads. Lowering term 3 takes effect for the next decision and invalidates any policy decision still waiting. A grant or revision with no value resolves to `ask` (Open Decision 5). The resolved rung is written into the run's `policy_snapshot` next to `mode_at_start`. Release re-reads the live terms, so a rung lowered between proposal and release turns a pending policy decision back into a human card.

This keeps "never acts outside the authority of the human it works for". The delegation ceiling (orchestrator §4.1) still intersects the grantor's live authority at release (`apps/api/src/services/actionIntents/agentReleaseAuthority.ts`). A person armed the key, and another person approved its promotion.

### 4.3 What changes at each rung

**Rung 1, Record only.**
- The finalizer writes one bounded review record per `(run, proposal ordinal)`, server-generated, never model-authored, and calls no intent code. The record holds:
  - a disposition (`recorded`, or `refused:<reason>` using the existing skip reasons);
  - the concern id, when the proposal named an owned one;
  - the canonical `tool:action` key and a redacted target summary;
  - the argument digest and the model's reason, wrapped as untrusted text.
- Standing instructions, ceiling and tier checks run as they do for rung 2, so the record shows what *would* have been refused.
- Storage is Open Decision 3.

**Rung 2, Ask first (repair).**
- The finalizer resolves a device target for each device-tool proposal and passes it as `scope: { deviceId }`. The device must be in the run's org and inside the grant's live site reach. The existing creation check (`intentService.ts:2300-2340`) then proves that the arguments name that device.
- It stamps a new trigger kind, `wisp_assessment` (proposed; `action_intents.trigger_kind` has a DB CHECK from `apps/api/migrations/2026-10-16-182900-remediation-trigger-provenance.sql:19`, so this is a migration).
- A proposal that still cannot be minted is kept as a review record with its refusal reason, never only logged.
- A ticket proposal stays unsupported until it carries a ticket scope. Today it is refused, and the refusal is now visible.

**Rung 3, Act within policy.**
- The assessment's forced-shadow arm at `runService.ts:1561-1565` becomes `profile === 'assessment' && !assessmentActArmed`. The flag is computed from §4.2 terms 1, 2, 3 and 5 at admission. The ticket, anomaly and troubleshooting guards are untouched.
- Each scoped gate (`intentService.ts:1264`, `:3531`) gains a second allowance keyed on `trigger_kind = 'wisp_assessment'`, never on "has a scope". The allowance needs:
  - the key at rung 3 for this org;
  - a trusted subject. For the pilot, a `service_down` observation assembled by the finalizer from system state, not from the model. Its arguments must match the subject (`subjectMatchesArguments`).
- Freshness and a live re-probe run at decide time and again at release. Anything unresolved falls through to `human_required`.
- Nothing about Tier 2 changes. An agent-originated Tier-2 intent stays human-required (`intentService.ts:1238`).

### 4.4 Pilot operation and eligibility

The pilot is `manage_services:restart`: one named service on one device, a service the platform observed as down, re-probed before decision and before release. Each further operation class graduates separately. Every class needs:

- a bounded, rule-equivalent effect;
- a trusted target;
- a verifier;
- an entry in `POLICY_DECIDABLE_TIER3`.

**Never eligible**, whatever the graduation state:

- sending anything to a client contact;
- closing or reassigning a ticket;
- running a script without the reviewer lane;
- configuration policy or alert threshold changes;
- billing;
- anything that grants access;
- setup work;
- anything four-eyes, fresh-factor, Tier 4, secret-bearing or never-delegable.

Unattended reads and specialist launch policy stay separate controls.

### 4.5 Verification, evidence and demotion

- A Wisp-origin intent gets an `ai_agent_fix_watches` row (`apps/api/src/db/schema/aiAgentFixWatches.ts:61`) bound to the subject. The watch needs positive recovery after dispatch and a recurrence check. `unknown` earns nothing.
- `watchReleasedIntent` gains a Wisp arm between the sweep arm and the fallback. If no watch can be created, it credits nothing, as the sweep arm does (`intentReleaseWorker.ts:675-679`). Open Decision 7 asks whether the fallback also closes for other origins.
- Graduation for rung 3 counts only **assessment-origin** verified rows. Wisp shares the org's triage agent (`wisp/assessment.ts:294`), so triage evidence for the same key must not arm Wisp (Open Decision 6).
- Promotion stays a human four-eyes action, and #4175 stays a suggestion. Demotion stays automatic: an attempted failure or a `recurred` verdict removes the org key (`supervisedKeyDemote.ts`), which drops the grant to `ask` for that key at the next decision.

### 4.6 Caps, stop and duplicates

- **Caps.** Reuse `ai_unattended_exposure` (`apps/api/src/db/schema/aiUnattendedExposure.ts:31`) and its org lock for fleet-percent and per-day limits shared across grants. Overflow becomes a human card, never a silent drop. "Max devices per run" must actually be enforced first (#12955). One profile must not be able to spend the shared daily budget (#12950).
- **Stop.** A durable per-run stop (#12951) must be checked before each tool, before finalization, at decision and at dispatch. Pausing or revoking the grant, lowering the live limit and kill-and-clear each invalidate policy decisions still waiting.
- **Duplicates.** Add a durable effect guard for Wisp-origin intents. Its identity is the org, the target, the canonical effect and the observation episode. It holds across runs, grants and recently finished intents, so §3.6c cannot repeat an effect. Rung 2 also benefits: one card per effect, not one per run.

### 4.7 Audit

A policy decision keeps `decided_via = 'policy'` and a null human approver, as today. The audit and after-action post name:

- the agent, the grantor, the grant revision and the run;
- the subject, the policy digest and the exposure reservation;
- the verification outcome.

The audit never presents a policy decision as a human approval.

### 4.8 Product surface

- **Concern card.** Shows one of three states with its source:
  - "Wisp would do X" (rung 1);
  - "Wisp proposes X: approve" (rung 2);
  - "Wisp did X: verified / did not hold / unknown" (rung 3).
  The approval link must reflect the intent's current state (#12945), and the card needs a short headline (#12942).
- **Digest.** "Open" lands on a review of the proposals behind that digest. Until then it lands on the concern list (PR #12957).
- **Thread and morning brief.** For rung 3, an after-action report in the thread and in the morning brief. For rung 1, a periodic "what Wisp would have done" review that the grantor can use to decide whether to move up.
- **Grant settings.** One control in the grant settings panel (`apps/web/src/components/ai/WispGrantSettingsPanel.tsx`), next to unattended reads. It shows the effective rung per key and which term (§4.2) limits it. The rail follows the conversation, as decided under #11961.

## 5. Tenancy and data model impact

- **`wisp_grants.assessment_autonomy`** (proposed column). Text with a CHECK: `record_only | ask | act_within_policy`, NOT NULL DEFAULT `'ask'`.
  - The table is partner-anchored with an optional `org_id`, and its RLS is unchanged.
  - Because it is in the org cascade, the new column needs an export classification: **`included`** (a scalar) in `CORE_TENANT_EXPORT_POLICY` (`apps/api/src/services/tenantExportPolicyRegistry.ts:1206`).
  - No cascade or merge change (adding a column does not change a table's cascade or merge entry).
- **`wisp_grant_revisions.ceiling_snapshot.assessmentAutonomy`** (proposed key).
  - It is inside existing jsonb on a table with no `org_id` (`tenantExportPolicyRegistry.ts:1204-1205`), so no registration.
  - It must be folded into `ceilingSnapshotHash` the way `unattendedReads` is (`grantAuthority.ts:383`).
- **`action_intents.trigger_kind`**: add `wisp_assessment` to `REMEDIATION_TRIGGER_KINDS` (`packages/shared/src/types/remediationTrigger.ts:6`) and to the DB CHECKs in the same migration.
- **Review records:**
  - Option B (recommended) adds no table or column. It uses `ai_agent_runs.outcome`, already `excludedOpen` (`tenantExportPolicyRegistry.ts:116`) and already in the cascade and merge.
  - Option A would widen the `action_intents` status CHECK and every reader of that state machine.
- **Effect guard.** Wave 2 chooses between a partial unique index on existing `action_intents` columns plus a derived key, and a new org-scoped table.
  - If it is a new table: RLS in the same migration, `CORE_ORG_CASCADE_DELETE_ORDER`, `orgMergeRegistry.ts` and the export policy, per `docs/agents/tenancy-rls.md:49-57`.
  - It is not config, so "partner-wide first" does not apply.
- **Settings, rule 9** (`docs/agents/settings.md:25`):
  - Home: the Wisp grant settings panel.
  - Level: per grant (a person's delegation), capped by the partner → org AI-agent policy. Its resolver is the existing `effectivePolicy.ts`.
  - Resolver: one function returning the effective rung per `(grant, org, op_key)` and its limiting term (proposed `resolveAssessmentAutonomy` in `services/wisp/`).
  - Places "how much may Wisp do unattended" is configured:
    - **before, 2**: AI-agent policy (mode and supervised keys), and the grant's unattended-reads switch;
    - **after, 2**: the same two, with the rung added beside unattended reads.
  - No new partner or org setting.

## 6. Waves

Each wave ships on its own and leaves the product consistent.

| Wave | Delivers | Needs first |
|---|---|---|
| **W1: Record only, and a working Ask (#12958)** | Grant field (revision key and live column) with `record_only` and `ask` selectable, `act_within_policy` stored but clamped to `ask`. Finalizer branch for review records. Device scope and `wisp_assessment` trigger kind for rung-2 proposals. Refusals kept as records. Concern card "would do / proposes" states. Digest Open lands on the proposal review. An integration test that mints a real assessment proposal into a card against Postgres. | #12945, #12942 |
| **W2: Honest verification and one card per effect** | Wisp arm in `watchReleasedIntent` and the fix-watch for the pilot key. Assessment-origin evidence filter in graduation. Durable effect guard. Concern card "did / did not hold" for human-approved fixes. | #12955 |
| **W3: Act within policy, pilot** | Admission lift, the `wisp_assessment` allowance in both scoped gates, decide-time and release-time re-probe. Exposure caps, invalidation on lower, pause, revoke and kill. After-action post and brief section. All behind `BREEZE_WISP_ASSESSMENT_ACT_ENABLED`, first on our own tenant. | Open Decision 1 accepted; #12951, #12950, #12952; W2's evidence |
| **W4: Public promise and the next operation** | Amend `wisp.mdx:16,153` and the orchestrator §3 table before any customer tenant is armed. Review one further operation class against §4.4, as its own change. | W3 canary results |

## 7. Out of scope

- Customer-facing doors (Breeze Assist, portal, Outlook).
- Chat approvals: session allowances and the trust list are #11990 / PR #11992. That work is orthogonal and is not a rung.
- Automatic promotion (#4175).
- Multi-device fan-out and canary widening (#4173).
- Rollback and the broader act backlog (#4151).
- Rung 3 for specialists (`device_troubleshooting` stays `off | shadow`, `packages/shared/src/types/aiAgents.ts:34`), for sweeps (already governed by their own schedule act mode) and for ticket replies (#4176).
- A partner-wide cap on the rung beyond the AI-agent policy. The brake is pause, revoke or lowering the policy, as for unattended reads.

## 8. Open Decisions

1. **The principle.** Today: "Wisp introduces **no new tier and no new bypass**" (`2026-10-19-wisp-orchestrator-design.md:65`). Public docs: "Approving is a decision by a person; Wisp cannot approve for itself" (`wisp.mdx:153`) and "the only way past a card … is a switch you turn on yourself" (`wisp.mdx:16`).
   - (A) Restate narrowly: "Only a person can approve a card. For a named fix a person explicitly authorized in advance, Breeze may apply the policy and report the result. Wisp cannot grant itself permission." Rung 3 builds on the existing supervised-key path, adds no new tier, and the public docs change before launch (W4).
   - (B) Keep the principle and build rungs 1 and 2 only.
   - **Recommend A.** It reuses policy decision exactly as the 2026-10-19 text already allows for "runs Wisp launches" (`:65`), and the person stays the source of every authorization.
2. **Names.**
   - (A) "Record only / Ask first / Act within policy", code `record_only | ask | act_within_policy`, field `assessmentAutonomy`.
   - (B) "Observe / Ask / Act".
   - **Recommend A.** "Act" alone collides with agent mode `act`, and "shadow" already means rung 2 (§3.2).
3. **Where rung-1 records live.**
   - (A) An action intent in a new, non-executable status, linked from the concern by a real column.
   - (B) Bounded review records in `ai_agent_runs.outcome` per `(run, ordinal)`, with an optional concern id: no new table, intent state or export entry.
   - **Recommend B** for W1, because it leaves a security-critical state machine unchanged.
   - Either way, the concern card needs a server view that finds the newest record or intent for a concern, filtered by the live ceiling, and the concern's link must not be editable by the model (as `approvalIntentId` is protected at `assessmentFinalizer.ts:190-199`). With B, that view reads the concern's `last_assessed_run_id` and a bounded set of recent runs. Revisit A if the review needs cross-run search.
4. **What rung 1 suppresses.**
   - (A) Actions only: concerns, nudges and digests continue under the existing nudge preferences.
   - (B) Everything outward: cards, nudges, digest and check-in delivery, specialist dispatch (the w00 "records but never delivers" idea).
   - **Recommend A.** The ladder is about trust in fixes, and silencing concerns would hide real problems from a grantor who only wanted to preview fixes. The cost is that rung 1 is not a fully silent trial. A grantor who wants silence has the proactivity dial and pause.
5. **Default rung.**
   - (A) `ask` everywhere, with `record_only` opt-in.
   - (B) `record_only` for new grants and `ask` for existing ones.
   - **Recommend A.** No behaviour changes on upgrade or between new and old grants. B would hide cards from new users who expect them.
6. **Evidence that arms rung 3.**
   - (A) Only assessment-origin `verified` rows count, at least `max(promoteThreshold, sweepPromoteThreshold)` of them (`packages/shared/src/types/aiAgents.ts:163`, `:281`).
   - (B) Any verified evidence for the triage agent's key.
   - **Recommend A.** Triage success on alert-bound runs says nothing about Wisp's judgement.
7. **The unverified-credit fallback (§3.6b).**
   - (A) Close it for `wisp_assessment` intents only in this feature.
   - (B) Close it for every origin.
   - **Recommend A** now, with B filed separately, because B changes existing graduation counts for other agents.
8. **Coupling to the triage agent's mode.** Rung 3 requires the org's triage agent at effective mode `act`, which also lets alert-triggered triage runs act on manifest operations.
   - (A) Accept the coupling: one place says "AI may act here".
   - (B) Add an org-row-only opt-in such as `triggers.wispAssessmentActs`, mirroring `ticketAutonomousWrites` (`runService.ts:1559`).
   - **Recommend B.** An org can then allow Wisp's pilot fix without arming alert triage. It is still a tighten-only org field.
9. **Pilot scope.** Pilot `manage_services:restart` on our own tenant first, limited to a fixed list of service names the partner administrator sets on the agent policy (proposed field). Or allow any service the platform observed as down. **Recommend a named list** for the canary, widened after W3 results.

## 9. Test and rollout notes

- **Flags.** W1 and W2 ship without a flag: rung 1 is opt-in, and rung 2 is a repair. W3 runs behind `BREEZE_WISP_ASSESSMENT_ACT_ENABLED` and the existing `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`. Both default off.
- **Canary.** Arm on our own tenant first, one org, one key. The other gates hold until the owner arms it:
  - W2 has produced the Open Decision 6 count of verified Wisp-origin fixes;
  - a person has approved the promotion with four-eyes.
  Watch the exposure ledger, demotions and after-action posts for at least 14 days before any customer tenant.
- **Rung 1 has no outward effect.** Tests prove that at rung 1 the finalizer creates no intent, no approval request, no push and no exposure row. A mutation control (switch the branch to rung 2) must turn that test red.
- **Real-database tests** (Integration Tests):
  - an assessment proposal becomes a card;
  - a target swapped between proposal and release is refused;
  - a revocation racing a policy decision;
  - duplicate dispatch across two grants;
  - lost telemetry, which earns no credit.
- **Contract suites that must run before PR:**
  - `tenant-export-policy.integration.test.ts` and `tenantExportErasureRoundtrip.integration.test.ts` (new `wisp_grants` column);
  - `tenantCascade.integration.test.ts`, `orgMerge.test.ts` and `orgMergeRegistry.integration.test.ts` if the effect guard adds a table;
  - `migrationRlsScope.test.ts` for the trigger-kind migration;
  - `pnpm db:check-drift`;
  - the full Test API suite, not a touched-file run;
  - the policy-decide flag-off controls (`policyDecide.sweepFlagOff.test.ts`) and a Wisp mirror of them;
  - the red-team contract tests in `apps/api/src/services/aiAgents/redTeam.contract.test.ts`.
- **Evals.** #12952 must give the assessment proposal prompt an outcome eval before W3, so a prompt or model change cannot lower proposal quality unnoticed once proposals execute.
