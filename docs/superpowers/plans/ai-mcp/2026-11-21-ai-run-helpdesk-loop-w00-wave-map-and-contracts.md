---
title: AI-run helpdesk loop — wave map and shared contracts
spec: docs/superpowers/specs/ai-mcp/2026-11-21-ai-run-helpdesk-loop-design.md
date: 2026-11-21
tracking_issue: LanternOps/breeze#4176
---

# AI-run helpdesk loop — wave map and contracts (W00)

Read the spec first. This file fixes the names and shapes that more than one wave uses. A wave plan may add detail; it may not rename anything here without updating this file. It is the source of truth, reconciled 2026-11-21; each plan's resolved requests point back here by section (Cn).

## Wave map

| Wave | Plan file suffix | Contents | Depends on |
|---|---|---|---|
| W01 | `w01-draft-outcomes` | Draft outcomes, reply class, proposal v2, approval measurements, roll-up, agent page | — |
| W02 | `w02-portal-reply-event` | A portal customer reply raises the inbound `ticket.commented` event and its outbox row, so webhooks, automations, flows and AI triage see it, and the requester is not emailed their own text. Staff email for customer replies is #12268 W6, not this feature | coordinate with #12268 W6 |
| W03 | `w03-link-provenance-admission` | Device-link source, requester verification, contact origin and the staff requester confirm, `confirmTicketDevice`, `ticketWorkRuns`, `MAX_TICKET_WORK_RUNS_PER_TICKET`, `resolveTicketWorkAdmission` | — |
| W04 | `w04-ticket-work-run` | `ticket_work` profile, trigger, forced shadow, binding run checks, findings and result notes, settings checkbox | W01, W03 |
| W05 | `w05-ticket-cards-continuation` | Cards reached from the ticket, `ticket_comments.sender_contact_id`, continuation, hostile-text evals | W04, W03; W02 for the portal lane of continuation |
| W06 | `w06-reply-authorisation` | Reply intent, narrowed constraint + trigger, sensitive screen, response-clock exclusion | W01, W03 |
| W07 | `w07-review-send` | `review` mode send as the AI, disclosure, limits, loop checks, reply run after work notes | W06, W04, W03, W01; #12268 W1 (soft: C10 recipient seam) |
| W08 | `w08-reply-graduation-auto` | Reply-class graduation, templates, `auto` | W07 + data (provisional start gate, decided 2026-11-24; Todd re-decides it when W07 ships); W06, W04 |

Stages 3 and 4 of the spec are not planned here.

## C1. Migration slots

Newest on main when last checked (2026-11-24, `dc757f346f`): `2027-01-30-140000-ai-tool-search-events.sql`. The slots were moved to `2027-02-05-` that day, because main had passed the earlier date. Check again before writing; rename to sort last if main moved.

| Wave | File |
|---|---|
| W01 | `2027-02-05-100000-ticket-draft-outcomes.sql` |
| W03 | `2027-02-05-110000-ticket-link-provenance.sql` |
| W04 | `2027-02-05-120000-ticket-work-profile.sql` |
| W05 | `2027-02-05-125000-ticket-comment-sender-contact.sql` |
| W06 | `2027-02-05-130000-ticket-reply-intent.sql` |
| W07 | `2027-02-05-135000-ticket-reply-review-send.sql` |
| W08 | `2027-02-05-140000-ticket-reply-graduation.sql` |

All idempotent, no inner transaction, system scope elected before any row write, composite org FKs `DEFERRABLE INITIALLY IMMEDIATE`. Every new column on an org-cascade table gets an export-policy classification in the same wave.

## C2. Reply classes (W01 defines, W06–W08 consume)

```ts
// packages/shared/src/types/ticketTriage.ts
export const TICKET_REPLY_CLASSES =
  ['info_request', 'status_update', 'fix_confirmation', 'resolution_summary', 'other'] as const;
export type TicketReplyClass = (typeof TICKET_REPLY_CLASSES)[number];
export const UNATTENDED_ELIGIBLE_REPLY_CLASSES: readonly TicketReplyClass[] =
  ['info_request', 'status_update', 'fix_confirmation', 'resolution_summary'];
```

## C3. Triage proposal v2 (W01)

```ts
export interface TicketTriageProposalBase { /* today's v1 body, unchanged */ }
export interface TicketTriageProposalV1 extends TicketTriageProposalBase { version: 1 }
export interface TicketTriageProposal extends TicketTriageProposalBase {
  version: 2;
  /** Kept only when draftReply is present; unknown or missing becomes 'other'. */
  draftReplyClass?: TicketReplyClass;
  /** W04 consumes. goal: 5..500 chars, the model's restatement, never raw ticket text; dropped when warranted is false. */
  deviceWork?: { warranted: boolean; goal?: string };
  /** W08 adds (additive, still version 2). Malformed input is coerced to undefined. */
  draftReplyFields?: TicketReplyTemplateFields; // packages/shared/src/types/ticketReplyTemplates.ts
}
/** What ai_agent_runs.outcome.ticketProposal may hold: rows written before W01 are v1. */
export type StoredTicketTriageProposal = TicketTriageProposalV1 | TicketTriageProposal;
```

- Submit side: new submissions are `version: 2`. `ticketTriageProposalSchema` accepts 2 only.
- Read side: every reader of a stored proposal accepts `1 | 2`. `AiAgentRunTicketProposalDto` stops extending `TicketTriageProposal` and carries `version: 1 | 2`.
- A reply class submitted without a draft reply is dropped.
- `deviceWork` is ignored until W04.
- `draftReplyFields` holds ids only, never text. That means question ids, a status id, indexes into the `findings` array of the latest completed `ticket_work` run's stored `ticketWorkFindings`, and ids of completed intents that run requested. The run outcome is immutable once the run ends, so an index is stable.

## C4. Draft outcome columns (W01, plus one W07 column)

- `ticket_drafts` (W01):
  - `reply_class text null`, CHECKed against the C2 list, and only on `kind = 'reply'`.
  - `outcome text null`: `sent_unedited | sent_edited | discarded | superseded`. Null means pending.
  - `outcome_by uuid null → users`.
  - `outcome_at timestamptz null`.
  - `edit_similarity real null`: 0..1, set only for `sent_edited`.
- `ticket_comments.source_draft_id uuid null → ticket_drafts(id) ON DELETE SET NULL`, unique where not null (W01).
- `ticket_drafts.edited_body text null` (W07, slot `2027-02-05-135000`). It holds the technician's edited text for a `review`-mode send.
  - It is needed because the send as the AI is asynchronous. The route returns once the decision is recorded, and the release worker publishes later. The release and the mobile approval detail must both digest-check the exact edited bytes. The original `content` must also survive, so that `classifyDraftSend(content, edited_body)` can measure the edit.
  - Export policy: `included`, plain customer-facing text like `content`.
- Backfill of existing rows:
  - `discarded` becomes outcome `discarded` with `outcome_at` NULL, because the discard time was never recorded.
  - `superseded` becomes outcome `superseded`, with `outcome_at` set to the replacing draft's `created_at` (via `superseded_by`).
  - `consumed` stays NULL, because whether it was edited cannot be derived.
  - `reply_class` stays NULL on every old row, which excludes pre-W01 rows from rates.
  - No wave may assume that `outcome IS NOT NULL` implies `outcome_at IS NOT NULL`.
- An applied AI resolution note (`consumeResolutionDraft`) records `sent_unedited` or `sent_edited` with `reply_class` NULL. It never enters reply-class rates.
- Rule: `sent_edited` never counts as graduation evidence.

## C5. Provenance columns (W03), and the comment sender (W05)

`tickets` columns (W03):
- `device_link_source text null`: `technician | alert | requester_assignment | ai | api | import | merge | unknown`.
- `device_link_confirmed_by uuid null → users` and `device_link_confirmed_at timestamptz null`.
- `requester_verification text null`: `matched_contact | portal_user | created_contact | staff_selected | none`.

Device-link rules:
- A trusted link is source `technician` or `alert`, or any source with `device_link_confirmed_by` set.
- Changing `device_id` clears the confirmation in the same statement. The one exception is a technician's re-attestation, where the same statement re-stamps `device_link_confirmed_by/at`. The W03 trigger `breeze_tickets_link_provenance` enforces this.
- A device set with no explicit source becomes `unknown`. The source is never derived from `actor.kind`.
- **One writer of confirmation.** `confirmTicketDevice(ticketId, { deviceId }, actor)` (W03, `apps/api/src/services/ticketDeviceConfirm.ts`) is the only function that confirms an already-linked device. W04's Diagnose route and W05's "Try again" call it. No later wave writes `device_link_confirmed_by/at` in any other way.
  - Inside W03 there is one more stamp. A staff route that sets or replaces the device writes `deviceLinkStampFor('technician', userId, now)` in that same statement. The trigger needs that stamp to tell a re-attestation from a write that forgot to restamp.
  - W03's writer contract (`ticketLinkTrustWriters.contract.test.ts`) pins both. A direct write of a non-null confirmation is allowed only in `ticketDeviceConfirm.ts`, and a staff device set reaches the column only by spreading `deviceLinkStampFor`.
- Backfill: `alert` only where `source = 'alert'`, `field_provenance` has no `deviceId` key, and no ticket was merged into this one. Every other existing row with a device gets `unknown`.

Requester rules:
- A verified requester is `matched_contact` or `portal_user`. `matched_contact` means an authenticated sender matched to one existing contact that is **requester-trusted** (below).
- `created_contact` means the sender's contact was created by email intake, by this message or an earlier one, or has an AI or unknown origin, and no staff member has confirmed it. It is unverified.
- The verified values are written only at INSERT, by the portal create route and by inbound email.
- A requester change demotes a verified value to `none`. That means a change to `requester_contact_id`, `submitted_by` or `submitter_email`; a name-only edit does not count. `requester_verification` is not backfilled, and NULL reads as unverified.

Contact origin (W03, same migration slot; decided by Todd 2026-11-24, "Decided" (b)):
- `contacts.created_via text NOT NULL DEFAULT 'unknown'`: `staff | import | portal | email | ai | unknown`, CHECK `contacts_created_via_chk`. Every contact writer passes it explicitly (W03 Task 2c). The default exists only so an older API process still running during a deploy cannot fail an insert, and `unknown` is unverified.
- `contacts.requester_confirmed_by uuid null → users ON DELETE SET NULL` and `contacts.requester_confirmed_at timestamptz null`. CHECK `contacts_requester_confirmed_at_chk`: `requester_confirmed_by IS NULL OR requester_confirmed_at IS NOT NULL`.
- **Requester-trusted** contact: `created_via IN ('staff','import','portal')`, or `requester_confirmed_by IS NOT NULL`. One function decides it: `isRequesterTrustedContact` (`packages/shared/src/types/contactOrigin.ts`, W03 Task 2b).
- One writer of the confirmation: `confirmContactsAsRequester` (`apps/api/src/services/contacts/requesterConfirm.ts`, W03 Task 6b), behind the existing contact write gate. Confirming a contact does not re-verify tickets that already exist, because verified values are INSERT-only. The sender's next new ticket is `matched_contact`.
- Export policy: the three columns go in the `contacts` `included` list. `contacts` is already in the cascade and merge registries.

`ticket_comments.sender_contact_id uuid null → contacts(id) ON DELETE SET NULL` (W05, slot `2027-02-05-125000`):
- It is stamped at email intake, and only for a sender whose verdict is `verified`, through a read-only contact match that never creates a contact.
- It is an identity stamp, not a grant of trust. A comment continues a run only when the ticket itself is verified (C6 `isVerifiedRequester`), and the contact-origin rule was applied when that ticket was created.
- `ticket_comments` is a child of `tickets`; it needs no new registration.

## C6. Admission (W03 defines, W04–W07 consume)

```ts
// apps/api/src/services/aiAgents/ticketWorkAdmission.ts
export type TicketWorkGround = 'alert' | 'technician_attestation' | 'requester_single_device';
export type TicketWorkRefusal =
  | 'ticket_closed' | 'stage_disabled' | 'agent_off' | 'no_device' | 'device_link_untrusted'
  | 'device_out_of_scope' | 'device_decommissioned' | 'no_ground' | 'run_active' | 'ticket_run_ceiling';
export function resolveTicketWorkAdmission(input: { orgId: string; ticketId: string; attestedBy?: string; runId?: string }):
  Promise<{ admit: true; ground: TicketWorkGround; deviceId: string } | { admit: false; reason: TicketWorkRefusal }>;
export function isVerifiedRequester(ticket: { requesterVerification: string | null }): boolean;
export const MAX_TICKET_WORK_RUNS_PER_TICKET = 3;
export const TICKET_WORK_PROFILE = 'ticket_work' as const;
export const REQUESTER_CHECKOUT_IS_STAFF_RECORDED = false;
```

When it is called:
- At admission, before each card executes, and before write-back.
- A re-check passes `runId`. That run is then excluded from both run counts, so a run re-checking itself is never refused with `run_active`. The caller compares the returned `deviceId` with the device frozen on the run (W04).

Refusal precedence (`TICKET_WORK_REFUSAL_ORDER`):
- `ticket_closed` is first. It fires for ticket status `resolved` or `closed`.
- The rest follow in W03's order: `agent_off`, `stage_disabled`, `no_device`, `device_out_of_scope`, `device_decommissioned`, `device_link_untrusted`, `no_ground`, `run_active`, `ticket_run_ceiling`.
- A deleted ticket throws 404. A merged tombstone has no device, so it is `no_device`.

An **active run** is a `ticket_work` run with status `queued` or `running` only. A run in `awaiting_approval` is not active.
- VERIFIED: `awaiting_approval` is written only from `running` by `finishRun` (`runLoop.ts:3767,4031`). The single status writer is `transitionRunStatus`, a CAS on the `from` set (`runService.ts:2421-2433`). Its call sites pass only `'queued'`, `'running'` or `['queued','running']` as `from`, and no route writes the status. So nothing moves a run out of that status (#11965; `AiRunCard.tsx:107-110`).
- Counting `awaiting_approval` as active would therefore block a ticket for good after its first card.
- The ceiling counts every `ticket_work` row on the ticket, whatever its status.

Binding checks:
- `run_active` and `ticket_run_ceiling` from `resolveTicketWorkAdmission` are an advisory pre-check, because they run outside the insert transaction.
- The binding active-run and ceiling checks run inside run admission, `createAndEnqueueAgentRun` (W04 Task 5). They run in the insert transaction, under a per-ticket advisory lock (`ticket-work:<ticketId>`) taken after the existing (agent, org) lock.
- Their skip reasons are `ticket_work_run_active` and `ticket_work_ceiling`.

Attestation:
- A re-check passes no `attestedBy`.
- So a Diagnose press, or a "Try again", first persists the attestation through `confirmTicketDevice` (C5) in its own committed transaction, then launches the run.

Ground 3 (`requester_single_device`):
- It is implemented, and the loader finds the requester's checkout chain.
- It is held closed by `REQUESTER_CHECKOUT_IS_STAFF_RECORDED = false`. It stays closed until a staff-recorded assignment source exists.
- Until a staff-asserted assignment source exists (its own wave), automatic diagnosis at launch is alert tickets only (spec §4.1 ground 3, G2). Nothing writes `device_link_source = 'requester_assignment'` until then.

## C7. Run profile, policy fields, notes, continuation, prompt version (W03, W04, W05, W07)

Profile:
- `AI_AGENT_RUN_PROFILES` gains `'ticket_work'` (W04). Kind `helpdesk` only and trigger `ticket` only. It requires `ticketId` and `deviceId`.
- It is always `shadow` with no lift. It joins `device_troubleshooting` in the force list and is excluded from the `ticketAutonomousWrites` lift.
- Per-ticket ceiling `MAX_TICKET_WORK_RUNS_PER_TICKET = 3`, counted separately from triage. One active run per ticket, as defined in C6.
- `ticketWorkRuns` and `MAX_TICKET_WORK_RUNS_PER_TICKET` are defined in W03, because admission needs them. W04 consumes them and adds the settings checkbox.

Agent trigger fields. Both are org-row-only, like `ticketAutonomousWrites`:
- `ticketWorkRuns: boolean`: default false (W03).
- `ticketReplyMode: 'draft' | 'review'`: default `'draft'` (W07).
- `auto` is not a mode value. It is `review` plus a graduated class (W08).

AI note purposes:
- `ticket_comments.ai_note_purpose text null`, constrained by `ticket_comments_ai_note_purpose_chk` to `triage | findings | result | reply`. W04 creates the column with the first three. W07 widens the CHECK to add `reply` in its migration.
- The unique index `ticket_comments_one_ai_note_per_run_purpose_uq` is on `(agent_run_id, COALESCE(ai_note_purpose, 'triage'))`. A missing purpose counts as `triage`.
- A run has at most one `result` note, written when its last card settles.
- An AI reply carries `ai_note_purpose = 'reply'`, so it never takes its run's triage slot.

Continuation (W05):
- `TICKET_WORK_MAX_CONTINUATION_CHAIN = 2` and `TICKET_WORK_CONTINUATION_SEED_MAX_BYTES = 12_288`.
- The seed is stored on `trigger_ref.continuation = { fromRunId, chain, seed }`.
- Only a verified requester's own comment, or a technician, continues a run. The requester's comment is identified from server-stamped identity: `portal_user_id`, or C5's `sender_contact_id`.

The reply run (W07):
- It is the triage run in a reply-drafting role, not a new profile.
- In `review` mode the triage run writes the reply draft row directly (`insertTicketDraft`) and mints no `manage_tickets:draft` intent. A draft is internal, so it needs no approval, and the reply intent (C8) stays the only approval.
- Each W04 findings or result note wakes triage at most once, in `review` mode only. One wake per note purpose means at most two per work run (one `findings`, one `result`). The dedupe key is `ticket-after-work:<workRunId>:<purpose>`, and the existing triage ceiling still applies.

`promptVersion`:
- It is `ai_agent_runs.prompt_version`. Helpdesk triage runs stamp it from `TICKET_TRIAGE_PROMPT_VERSION` (W07, `services/aiAgents/ticketTriagePromptVersion.ts`). A contract test pins the prompt's hash beside it, so a prompt edit fails until the version is bumped.
- W07 and W08 both proposed this, and this file adopts it.
- A run with a null `prompt_version` (admitted before W07) is never offered as a review card.

## C8. Reply intent and backstop (W06 builds; W07, W08 consume)

Names, as W06 chose them:
- Approval type (action name): `ticket_ai_reply` (`TICKET_REPLY_INTENT_ACTION`). It is a human-only approval carrier, Tier 3 `supervised`, with RBAC `tickets:write`.
- Shared module: `packages/shared/src/types/ticketReply.ts`. It holds `TICKET_REPLY_INTENT_ACTION`, `TICKET_REPLY_HOLD_CODES`, `TicketReplyHoldCode`, `TicketReplyIntentArguments`, `TICKET_REPLY_HUMAN_DECIDED_VIA` and `TICKET_REPLY_GRADUATED_AUTHORIZATION_KEY = 'ticket_ai_reply:graduated'`.
- API modules, under `apps/api/src/services/ticketReply/`:
  - `replyContent.ts`: `composeAiReplyContent(body, disclosureLine)` (positional) and `computeReplyContentDigest(content)`, which hashes the exact string and never normalises. `assertCanonicalAiReplyContent`, `AI_REPLY_BODY_MAX_CHARS = 4000` and `AI_REPLY_DISCLOSURE_MAX_CHARS = 300` also live here.
  - `replyIntent.ts`: `createTicketReplyIntent(input: { orgId, ticketId, runId, agentId, replyClass, recipientEmail, content, disclosureVersion, promptVersion, templateVersion?, reason? }) → { intentId, contentDigest }`. The caller composes `content` first and later inserts exactly that string. The idempotency key is `ticket-reply:${runId}:${contentDigest}`. It takes no draft id; W07 links `ticket_drafts.intent_id`. W08 adds `autoCandidate?: boolean`.
  - `sensitiveTopicScreen.ts`: `screenReplyAlwaysHuman(input)` and `screenReplyForSensitiveTopics(input)`.
- `services/aiToolsTicketReply.ts`: `registerTicketReplyTools`. Its release handler is inert in W06, and W07 replaces it with `releaseTicketReply`.

Column and constraints:
- `ticket_comments.reply_intent_id uuid null`. It is a bare uuid with no foreign key, unique where not null (`ticket_comments_reply_intent_uq`). The trigger checks that the intent exists at INSERT.
  - Every FK action fails one lifecycle. `action_intents` stays with the source org on a ticket move, ticket merge or org merge, while the comment follows its ticket. Erasure then deletes the intent: SET NULL breaks the CHECK, RESTRICT breaks erasure, and CASCADE deletes a customer-visible reply.
- `ticket_comments_agent_public_needs_reply_intent_chk` replaces `ticket_comments_agent_note_private_chk`: `origin_principal_kind <> 'ai_agent' OR is_public = false OR reply_intent_id IS NOT NULL`.
- The reverse CHECK `ticket_comments_reply_intent_shape_chk` admits the column only on AI-origin public rows: `reply_intent_id IS NULL OR (origin_principal_kind = 'ai_agent' AND is_public = true)`.

Trigger `ticket_comments_ai_reply_guard` (BEFORE INSERT OR UPDATE; function `ticket_comments_ai_reply_guard_fn()`).

On INSERT of an AI-origin public row, the intent must be:
- a `ticket_ai_reply` intent for this ticket, this org (read through `tickets`) and this run;
- approved by a human decider: `status IN ('approved','executing') AND decided_by_user_id IS NOT NULL AND decided_via IN ('session_tap','webauthn_platform','mobile_hw_key')`;
- unexpired: `COALESCE(release_by, expires_at) > clock_timestamp()`. This is the same deadline the expiry reaper applies to approved rows (`jobs/intentExpiryReaper.ts:164-171`);
- unused;
- carrying a stored digest equal to `encode(sha256(convert_to(content,'UTF8')),'hex')`.

On UPDATE:
- A row with `reply_intent_id` set has `origin_principal_kind`, `content`, `is_public` and `reply_intent_id` frozen.
- `agent_run_id` is not frozen, because three movers null it after a move.
- Publishing is INSERT-only: an UPDATE that makes a row AI-public is refused.
- Editing a sent reply through the service is 409 `AI_REPLY_IMMUTABLE`.

W08 widens the guard function with `CREATE OR REPLACE` to admit one more shape: `decided_via = 'policy'`, `policy_decision_state = 'authorized'` and `policy_authorization_key = 'ticket_ai_reply:graduated'`. It is admitted only for a promoted unit with matching versions, and only once `clock_timestamp() >= created_at + 120 s`.

Reply intent arguments (immutable): `{ ticketId, replyClass, recipientEmail, contentDigest, disclosureVersion, templateVersion?, promptVersion }`.
- `disclosureVersion` and `promptVersion` are strings of 1..64 characters. W07's `resolveAiReplyDisclosure` returns `'1'` for the default wording and `String(1000 + revision)` for a partner's wording.

The send path:
- `addTicketComment(ticketId, { content, isPublic: true, replyIntentId, sourceDraftId, aiNotePurpose: 'reply' }, aiActor)`. W06 adds `replyIntentId`; W07 adds `sourceDraftId` and `aiNotePurpose`, which are accepted only together with `replyIntentId`.
- The comment, the draft's consumption and the outbox row commit in one transaction.
- The `ticket.commented` payload gains `aiReplyIntentId?: string`, so the notify worker recognises an AI reply without reading `ticket_comments`.
- AI-origin public comments never stamp `first_response_at` (`countsAsFirstResponse`).

**Approval ceremony for a `review`-mode send (decision of 2026-11-21, amended by Todd 2026-11-24).**

The rule:
- Where the partner has not chosen to enforce step-up, the review send is a one-click human approval at the same permission as "Send as me", with no second approver.
- Where the partner enforces it, the button asks for the same step-up as the inbox, and the decision is recorded at the proven level (decided by Todd 2026-11-24).
- Every authorisation gate still runs in both cases.
- "Enforces" means both: the stored policy is an explicit partner choice (`resolveEffectivePolicy(...).source === 'explicit'`, `services/authenticatorPolicy.ts:133-155`), and `isEnforcing(stored, now, riskTier)` is true (`:169-177`). A partner on the platform default keeps one click; counting the default would put a step-up on every partner's button. Builder's call, listed under "Decided by Todd 2026-11-24" (d).
- It is recorded as a human decision by that user, distinct from a future graduated system decision.

Why a dedicated path: the reply carrier is Tier 3 (`services/aiGuardrails.ts:1263-1269`), which maps to risk `high` (`services/actionIntents/intentService.ts:2319-2320`), and the generic decide asks for L3 on `high` under the default policy (`packages/shared/src/utils/assuranceLevel.ts:8-13`). Lowering the tier would lower a public AI comment below its global classification, so the tier stays and the ticket route decides it.

Mechanism: a dedicated decide path on the ticket route, for this one approval type. `sendTicketDraft` is likewise a dedicated route.
- **Route.** `POST /tickets/:id/ai-drafts/:draftId/send-as-ai` (W07 Task 9) has the same gates as "Send as me" (`routes/tickets/aiDrafts.ts:48-65`): `requireScope('organization','partner','system')`, `requirePermission(TICKETS_WRITE)` and `getScopedTicketOr404`, plus `requireInteractiveSession()` (`middleware/auth.ts:114`). Body: `{ editedBody?, proof?, stepUpGrantId? }`, with `proof` and `stepUpGrantId` parsed as `/approvals/:id/approve` parses them (`routes/approvals.ts:947-964`). No re-auth field: a `high` row tops out at L3, and only L4 needs re-auth.
- **Floor read first.** `sendDraftAsAi` calls `loadPartnerPolicy(auth.partnerId ?? null)` (`services/authenticatorPolicy.ts:37`) and applies the two checks above at the approval row's `riskTier`.
- **Branch 1, not enforcing** (and no proof or grant in the request): `decideApprovalRequest({ auth, id: <the viewer's approval row>, status: 'approved', preverifiedAssurance })` (`services/approvals/decideApprovalRequest.ts:531`).
  - `preverifiedAssurance` is `resolveApprovalAssurance(riskTier)` (`services/authenticatorAssurance.ts:199`) with `requiredLevel = requiredAssurance(riskTier, stored?.floorOverrides ?? null)` and `graceDowngrade: true` when L1 is below it, so the decision's audit records the level it was taken at.
  - `sendDraftAsAi` also writes `ticket.ai_reply.send_as_ai` with `{ intentId, ceremony: 'one_click' | 'step_up' }` (W07 Task 9), so the audit names the rule that applied. Builder's call.
  - The precedent for a server-side `preverifiedAssurance` is the batch decide (`services/approvals/batchDecide.ts:325`). It is never read from a request.
- **Branch 2, enforcing** (or the request carries a proof or a grant): `decideApprovalRequest({ auth, id, status: 'approved', proof, stepUpGrantId })`, the input `/approvals/:id/approve` builds (`routes/approvals.ts:945-1020`).
  - No proof: 403 `{ error: 'step_up_required', requiredLevel }`, and nothing is decided or sent.
  - A valid proof: approved at the proven level (L3 for `high`).
  - A bad proof: 401 `assertion_failed`.
- **Sole-operator step-up: no change.** It applies only when the requester decides their own intent (`decideApprovalRequest.ts:1386-1391`), and an agent-run intent has no requesting user (`intentService.ts:2884`).
- **Which row the proof signs.** The step-up challenge is bound to the approval row id (`POST /approvals/:id/assertion-challenge`, `routes/approvals.ts:872`). So the 403 body also carries `approvalRequestId`, the row the retry must sign. After an edit, that is the new intent's row (W07 Task 9).
- **Decider pool.** `isAgentIntentDecideAuthorized` (`decideApprovalRequest.ts:808`; `services/actionIntents/intentApprovers.ts:528`) uses the tool RBAC `tickets:write`, the same permission as "Send as me". How it resolves the target of a ticket-scoped, device-less intent is INFERRED, and W07 Task 13's real-router case pins it.
- **Recorded decision.** `decided_by_user_id = <technician>` on both branches (`decideApprovalRequest.ts:1833-1842`). One click records `decided_via = 'session_tap'` at level 1; a step-up records `webauthn_platform` or `mobile_hw_key` at the proven level. All three are human decisions, which W06's trigger accepts. W08's graduated decision is `decided_via = 'policy'` with a null decider, so the two never look alike.
- **No global rule changes.**
  - The tier stays 3, and `HUMAN_ONLY_TOOLS` gains its entry. Todd signed off that entry on 2026-11-24 ("Decided" (a)).
  - The generic approvals inbox and mobile still display the card and still decide it through the unchanged ladder (L3 under the default policy). They use the same decider pool, which is `tickets:write`.
  - Consequence: under an explicit enforcing partner policy the ticket button and the inbox ask for the same step-up. Under every other policy, including the platform default, the ticket button is one click while the inbox asks for L3.
  - A contract test (W07 Task 9) pins `preverifiedAssurance` to exactly two callers, `batchDecide.ts` and `services/ticketReply/sendAsAi.ts`. The latter passes it only for a `ticket_ai_reply` row, and only when the partner floor is not enforcing.
- **No second approver.** The agent Tier-2/3 lane is `supervised`, so one decision releases it.
- **Which row is decided.** The decided row is the viewer's own fan-out row. That pool is computed at offer time from the same `tickets:write` rule (`intentService.ts:1157`). A technician granted the permission after the offer has no row and sees only "Send as me" until the draft is re-offered ("Decided" (d)).

## C9. Refusal and hold codes (W06–W08)

The codes live in `TICKET_REPLY_HOLD_CODES` (`packages/shared/src/types/ticketReply.ts`), in this order:
`reply_requester_unverified`, `reply_sensitive_topic`, `reply_class_not_allowed`, `reply_recipient_mismatch`, `reply_consecutive_limit`, `reply_daily_cap`, `reply_loop_suspected`, `reply_multi_requester_ticket`, `reply_claim_unsupported`, `reply_intent_invalid`, then W07's `reply_mode_inactive`, `reply_channel_unpinned`, `reply_content_disallowed`.

- A hold always leaves an ordinary draft for a technician.
- `reply_claim_unsupported` is enforced only for assembled text (W08). In `review`, a person reads the free text.

## C10. Limits and the recipient seam (W07)

- Limits: `MAX_CONSECUTIVE_AI_REPLIES = 2`, `AI_REPLIES_PER_REQUESTER_PER_DAY = 6`, `AI_REPLIES_PER_ORG_PER_DAY = 200`, and `AUTO_SEND_HOLD_SECONDS = 120` (W08).
- They are reserved atomically. They count committed AI replies under locks taken inside the publishing transaction.
- **One recipient seam, shared with #12268.** The address the outbound lane will use is `customerReplyRecipient(ticket)` (`apps/api/src/services/ticketMailbox/customerReplyRecipient.ts`). The Graph pin flag is `GRAPH_REPLY_RECIPIENTS_PINNED`.
  - Whichever of W07 and #12268 W1 lands first creates and owns the function. The other changes only that function: W1 Task 1 changes it, not `collectRequesterEmail`, and W1 Task 3 sets the flag.
  - The pinned AI recipient is the verified requester's lower-cased `submitter_email`. A mismatch with `customerReplyRecipient` holds as `reply_recipient_mismatch`.

## C11. Graduation unit (W08)

The unit is `(org_id, agent_id, reply_class, template_version, prompt_version)`.

Evidence:
- Evidence is `review`-mode sends of the template-rendered text for that template version and prompt version, approved unedited (outcome `sent_unedited`) by a human decider, so the intent carries `templateVersion`.
- Free-text review sends from W07 never count. Nor do edited, machine-approved, other-version, other-org or deleted sends.
- Consequence: every (org, class) starts from zero when W08 ships. The first promotion is possible no earlier than 14 days after W08 is live.

The bar:
- At least 20 sends (`AI_REPLY_PROMOTE_THRESHOLD`) in a 30-day window, the first at least 14 days old.
- A sampled human check, and zero flagged.

Promotion and demotion:
- Two distinct people promote, through the four-eyes action `manage_ai_agents:authorize_auto_reply_class`.
- A flag or a template or prompt version change demotes immediately. A flag on an unattended reply also trips the agent circuit, which returns the org to `draft`.

W08 names:
- The sibling tables `ai_agent_reply_graduation` and `ai_agent_reply_checks`, not a new subject kind on `ai_agent_graduation`.
- The deployment flag `BREEZE_AI_TICKET_AUTO_REPLY_ENABLED`, default off.
- The decider `decideGraduatedReply`, and `createTicketReplyIntent({ autoCandidate })`.
- The widened guard (C8).
- Template fields reference findings by index and changes by intent id (C3).

W08's start gate (30 days live, at least 200 review-mode replies, at least 3 orgs) is a provisional gate, accepted by Todd on 2026-11-24 ("Decided" (c)). Todd re-decides it when W07 ships, using W01's measured accept and edit rates.

## Decided by Todd 2026-11-24

- **(a) `HUMAN_ONLY_TOOLS` sign-off: given.** W06 Task 5 adds `ticket_ai_reply` to `HUMAN_ONLY_TOOLS` (and `AGENT_COORDINATOR_CARRIER_TOOLS`). The header of `aiToolExposure.ts` requires Todd's sign-off for that file; it was given on 2026-11-24. The W06 PR body cites it.
- **(b) An email-created contact is not a verified requester until staff confirm it once.** Contacts record how they were created (`created_via`) and an optional one-time staff confirmation (C5). Inbound email gives `matched_contact` only for a requester-trusted contact; an unconfirmed `email`, `ai` or `unknown` contact gives `created_contact`. Confirming does not re-verify existing tickets. Builder's calls in W03 for Todd to see:
  - Existing contacts are backfilled from the signals that exist (an import link, the creation-time destination source, the compat-projection roles, `created_by`), else `unknown`. `unknown` and `email` stay unverified until confirmed, which is the conservative default.
  - The backfill counts the compat-projection roles (`site`, billing) and a set `created_by` as `staff`.
  - AI-created contacts (`ai`) are treated like `email`: unverified until confirmed.
  - Trusted origins by writer: PSA ticket import and the Partner API site contact are `import`; portal self-registration, access requests, identity accounts and the Entra exchange are `portal` (W03 Task 2c table).
  - The confirm routes add `requireInteractiveSession()` to the existing contact write gate, so an API key cannot confirm.
  - A directory binding (Entra) does not count as a confirmation in this wave.
  - The inbound portal-login branch is unchanged: a portal login with a contact is `matched_contact` whatever the contact's origin, because the login itself is an account the MSP's portal granted.
  - No "unconfirm" action in this wave. A wrong confirmation is fixed by deleting or re-creating the contact.
- **(c) W08 start gate: accepted as provisional.** 30 days live, at least 200 review-mode replies, at least 3 orgs. Re-decided when W07 ships, using W01's measured accept (`sent_unedited`) and edit (`sent_edited`) rates.
- **(d) The partner's step-up rule wins.** One click stays the default. Where the partner's own approval policy enforces a step-up floor for the row's tier, the ticket button asks for the same step-up the approvals inbox asks for (C8). "Send as me" is unchanged and stays one click. Builder's calls for Todd to see:
  - "Enforces" counts only an explicit partner choice. A partner on the platform default, which enforces `high` today, keeps the one-click button; counting the default would make a step-up the default for every partner. The stricter alternative is to count the platform default too, which makes the button ask for L3 almost everywhere.
  - The sole-operator step-up needs no new rule: it applies when a requester decides their own intent, and an agent-run intent has no requesting user.
  - The web button runs a fresh ceremony on `step_up_required` and does not spend a cached step-up grant. The route accepts a grant, for parity with the inbox.
  - Each send writes `ticket.ai_reply.send_as_ai` with `ceremony: 'one_click' | 'step_up'`, so the audit names the rule that applied.
  - Unchanged from 2026-11-21: a technician granted `tickets:write` after the offer has only "Send as me" until the draft is re-offered.
