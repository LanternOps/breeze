---
spec: docs/superpowers/specs/ai-mcp/2026-11-30-wisp-autonomy-ladder-spec.md
wave_map: docs/superpowers/plans/ai-mcp/2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md
tracking_issue: LanternOps/breeze#12956
planned_against: 359b255a437b0c27c16186768ab9738aa543adba
status: outline
---

# Wisp Autonomy Ladder W03b: Acting (Act within Policy) — Outline

> **Outline. Not reviewed for build. The detailed plan is written when W03b starts.**
>
> It exists so that W03a's tables fit W03b without a migration of what W03a shipped, and so that no finding of the 2026-12-02 design review is lost. Code lines are not re-verified here; the detailed plan re-reads each one.

## Scope

The first level at which Wisp restarts a named, stopped service on one device without a person approving it:
- the AI-agent policy fields `wispActAllowed` and `wispRestartServiceNames` (wave map C6) and their editor;
- `act_within_policy` selectable when the acting flag is on, raised through the grant's preview, step-up and refresh (C3);
- the eligibility function, the decision, the last check and delivery (wave map C11), exposure limits;
- the after-action report, the brief section and the audit of each unattended action;
- the card and trust report for an action taken without a person;
- rollout of the acting flags.

Not in W03b: anything W03a ships (proof, credit, the promotion record), W04's public docs, W05's Full auto.

## Entry conditions

1. W03a on `main`, switched on, and **evidence accrued** on our own tenant: the credited count and the 14-day age met for one org, and two people have promoted the pilot there.
2. #12950: assessments keep a share of the daily budget.
3. #12951: a person can stop a queued or running run; W03b consumes its stopped-run predicate at decision and delivery.
4. #12952: an outcome eval for the assessment's `propose_action` prompt, run on the production prompt builder.
5. The owner rulings listed under "Needs the owner" that block the start.

## Contracts W03b must meet

**C-1. The last check and delivery (owner ruling 5).** An unattended restart is delivered only over a live connection.
- In **one transaction**: take `wisp-operation:<org>:<op>` **before** the intent row lock; re-run eligibility with an **uncached** kill epoch and an **equality** comparison against what the decision recorded (grant revision, the level's last-change stamp, the W03a promotion id, the policy digest); bind one command id to the intent; claim that command before commit, so no `pending` command row is ever visible.
- Then **one** WebSocket push. A definite "not delivered" cancels the command and ends the attempt `not_dispatched`. An uncertain push stays `indeterminate` and goes to a person.
- Nothing is left for heartbeat pickup, a reconnect or a reaper to send later.
- **The cutoff is the commit of that claim.** After it, lowering the level, a failure elsewhere or a kill cannot recall the frame; before it, each of them stops the send.

**C-2. Devices that changed org (owner ruling 6).** A device whose `ownership_epoch` differs from the epoch recorded with the newest proven attempt for the effect in this org, or whose history for the effect cannot be established, needs one person-approved attempt with a W03a proof before W03b may act on it. No read of another org's rows.

**C-3. Eligibility terms** (one function, called under the operation lock at decision and in C-1): both acting flags; the pilot shape (Tier 3, `supervised`, one device, scope device = argument, a literal service name that is not the agent's own, not macOS); the live grant (active, unexpired, its revision and the level's last-change stamp); the level resolved with structured limiting reasons (no collapse of policy, promotion or suspension into one code); `wispActAllowed` and the service list compared by the per-device name rule after normalisation; a valid W03a promotion (C12, derived at use); not suspended; the effect's history (C-2, and the newest possibly-dispatched attempt credited `held` per W03a, ended at least 24 hours before by the event and clock the plan names); one fresh, database-timed service observation with an explicit bound; standing instructions silent; the run not stopped; the kill epoch.

**C-4. Exposure.** Each limit names its event (reservation or send), its population (Wisp only, or the org's whole ledger), its boundary and its database clock. Reuse `exposedDeviceIds`. A recheck at delivery recognises its own reservation and honours a reduced cap. A cap below one device (5 % of fewer than 20 devices) is a card, said in words.

## Requirements carried from the design review

Each becomes a requirement with a failing test and a mutation in the detailed plan.

1. (Design review item 1) Final authorization sits at the delivery boundary (C-1), not at the intent claim. Tests: a barrier after the intent claim with the level lowered, a reconnect, worker death on both sides of command creation; zero sends.
2. (Design review item 2) Two matching reads do not prove authority held between them: a downward change durably invalidates a waiting authorization; delivery compares generations and an uncached kill epoch; the operation lock is taken before the intent row; expiry is decided with database time inside the winning write; one stated answer for an active kill (pause or withdraw). Tests: lower-then-raise, pause-then-resume, revoke-then-re-promote while a row waits.
3. (Design review item 9) The eligibility inputs can tell every refusal apart: an observed name and a database ingestion time per sample, an explicit freshness bound, the flags read before any optional input, one sample per decision, and the same name rule for subject, lists, command and proof. The plan states whether the promise is "recently observed down" or "confirmed down at release".
4. (Design review item 10) Shadow admission stays; the exemption from the generic mode and key checks is local to a validated, policy-authorized assessment restart with its command binding, and the `intent_created` outbox consumer runs the same checks as the fast trigger. A shared helper never infers that eligibility ran from the trigger kind and op key alone.
5. (Design review item 11) The cap tests can detect their locking mutation: race a Wisp decision against an independent exposure writer, race two decisions for the last day slot, redeliver one intent and prove one reservation and one command, and hold a lock across expiry. The 24-hour repeat rule names its event (verdict or terminal time).
6. (Design review item 12) Sending a proposal to a person is durable: the decision to require a person is persisted and its delivery retried idempotently; a no-approver outcome is visible. Test: fail the fallback transaction and redeliver through the outbox.
7. (Design review item 13) Raising the level carries the choice through preview, mint, refresh and the thread payload's grant serializer; an unrelated refresh keeps a level-three pin; a refresh compares the prior live level and revision; a raise consumes an actual factor (no `mfa_disabled` pass-through). Tests: the full browser flow, proof replay, a concurrent lowering, an existing level-three refresh.
8. (Design review item 14) Authorization evidence (promotion id, live authority used) is recorded with the decision; the final report and audit go through the outbox or a reconciler, reaper outcomes included; posts carry an explicit org and the current grant and site audience; the brief applies the same reach. Tests: crash before the first post, between post and audit, access lost before delivery.
9. (Design review item 15) The card renders approved, sent, withdrawn, indeterminate and verified separately and never says "done" for an attempt that did not run; a withdrawn card names the actual reason; the trust report shows the selected grant's limiting term and always the pilot's policy and revoke action; unfamiliar not-run reasons are not counted as "unconfirmed".
10. (Design review item 16) Rollout: additive migrations first; compatible API, release, command-delivery, fix-watch and web versions with unattended writes disabled; drain old consumers and verify effective flag values (including Compose propagation); old policy writers must not strip the new JSON keys; old web must not reject a timeline page of unknown items; inventory every agent and exposure writer the global policy-decide flag affects; enable the flags with grants still at Ask; promote and raise only the canary; on rollback, disable delivery, reconcile outstanding rows and commands, require fresh authorization before rearming. The level cannot be raised and the acting flags cannot take effect before the code that reads them is on every instance. Stock self-hosted installs do not expose Wisp (hosted-only, `apps/api/src/config/env.ts:391-397`); rollout notes speak to hosted regions only.
11. (Design review item 18) Spec, wave map and this plan give one outcome per phase and refusal (decision → a person; delivery → `not_dispatched` and a card at the next assessment; uncertain delivery → `indeterminate` and a person), one evidence cutoff (W03a credit), one rollout boundary (C-1's claim commit), and provenance in both the audit and the report (spec §4.7).

## Needs the owner

Before W03b **starts**:
- **Kill during a waiting authorization:** pause or withdraw? Recommended: withdraw (re-earn a fresh decision).
- **"Recently observed down" or "confirmed down at release"?** Recommended: recently observed, with a 10-minute database-timed bound; "confirmed" needs a live read before each restart.

Before W03b is **switched on**:
- One unattended attempt per device per 24 hours (by send time). Recommended: yes.
- The global `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`: the inventory of every agent and exposure writer it affects, per region; the owner decides if anything besides the canary would be armed.
- The eval threshold for customer tenants (#12952). Recommended: zero proposed restarts on "should not propose" fixtures and no regression.
- After-action wording; no post for person-approved attempts.
- Where the effective level shows: the trust report per org, plus the selected grant's limiting term in the grant panel.
- A dropped socket gives up an otherwise valid fix (C-1). Recommended: accept; a person sees the card at the next assessment.
