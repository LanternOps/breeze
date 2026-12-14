---
title: AI-run helpdesk loop (ticket work runs, governed customer replies, confirmed resolution)
status: approved by Todd 2026-11-21 (approach B and all §9 calls); four plan items decided by Todd 2026-11-24 (§9 items 13-16)
date: 2026-11-21
builds_on:
  - docs/superpowers/specs/ai-mcp/2026-08-28-ai-agents-phase2-intelligence-layer-design.md (D3 "customer text is a draft"; deferral #4176 and its revisit condition)
  - docs/superpowers/specs/ai-mcp/2026-09-13-ai-sweeps-act-mode-and-evidence-design.md (act manifest, verification, graduation)
  - docs/superpowers/specs/ai-mcp/2026-09-23-ai-full-control-design.md (a customer-visible comment cannot be undone)
  - docs/superpowers/specs/ticketing/2026-10-14-email-first-ticketing-design.md and plan 2026-11-19-email-first-replies.md (#12268, the send path this spec rides)
  - docs/superpowers/specs/ai-mcp/2026-10-29-wisp-on-device-design.md (on-device confirmation; referenced, not required)
supersedes_deferral: "#4176 (customer-facing ticket replies / auto-close without a click)"
---

# AI-run helpdesk loop — design

## 1. Intent

An MSP wants routine tickets handled end to end by AI, with people supervising rather than doing each step: the ticket arrives, the AI works out what is wrong on the user's machine, fixes what it is allowed to fix, tells the user in plain words, checks that it worked, and closes the ticket. People set the limits, approve what is outside them, and can see and stop everything.

Today the helpdesk agent stops after the first step. Verified on main at `e8ba47ef00`:

1. **A ticket never becomes device work.** A ticket run is device-less with one outcome tool and no reads (`services/aiAgents/triageProfile.ts:28,95-100`; `ticketHelpdeskSubscriber.ts:397-412`). Device diagnosis exists only as the troubleshooting specialist, which launches from a person's Wisp chat under that person's grant, carries no ticket, and reports to the chat only (`services/wisp/specialistLaunchers.ts:165-169,759-829`).
2. **The AI cannot speak to the customer.** By decision D3 it writes a draft that a technician sends as themselves. A database constraint, the executor and the guardrails each enforce it (`migrations/2026-10-16-183100-ticket-comment-agent-note-private-chk.sql`; `aiToolsTicketing.ts:1036-1039`; `aiGuardrails.ts:1269`).
3. **Nothing closes the loop.** The AI is refused status changes and assignment (`aiToolsTicketing.ts:1063-1088`). There is no "waiting for the customer to confirm" state and no quiet-period close.
4. **The stated condition for revisiting (2) cannot be met.** The deferral says "after draft-send acceptance rate is known". Sending a draft marks it consumed and audits it, but records no edit; discarding records no actor or time; nothing computes a rate (`ticketService.ts:3459-3590`; `aiAgents/impactRollup.ts:203`).

This is a program spec. It fixes the shape of all stages and details stage 1 and tracks A and B (waves W01–W08) enough to plan. Stages 3 and 4 get their own plans once that data exists.

Scope: this designs two things, letting the AI speak to the customer and turning a ticket into device work. For approval load it adds measurement and removes clicks inside the ticket loop only; it does not redesign approvals or promotion elsewhere.

## 2. Goals, non-goals, anti-goals

**Goals**
- G1. Every AI draft has a recorded outcome, and each org has an acceptance rate per reply class.
- G2. A ticket whose device is known on trusted grounds gets a read-only diagnosis written back to the ticket: automatically at launch for alert tickets only, and after one technician click to confirm the device otherwise. A verified requester with exactly one assigned device joins the automatic case only once a staff-asserted assignment record exists (§4.1 ground 3). Any change the AI wants is an approval card reachable from the ticket.
- G3. The AI can send a customer-visible reply inside closed reply classes: first with one click from a technician, later unattended for a class that has earned it in that org.
- G4. A ticket the AI worked can be resolved on the customer's confirmation, or, if the partner opts in, after a quiet period.
- G5. Every stage is off by default, turned on per org, visible in the action ledger, and stopped by the existing circuit breakers.

**Non-goals**
- Fleet fan-out across devices (#4173). One ticket, one device.
- AI assignment, routing, SLA management or cross-client prioritising.
- Quotes, invoices, contracts, time approval.
- A portal or on-device AI chat with the end user.
- New device operations. Unattended fixes stay the existing act manifest.
- Phone, SMS or Teams as reply channels.

**Anti-goals** (it has failed if any of these happen, even if it works)
- A stranger's email causes a device to be read or changed, or causes a reply to anyone other than the verified requester.
- The AI answers a request about credentials, access, payment details or security settings on its own.
- A customer cannot tell they are reading an AI's message, or cannot reach a person by replying.
- Two automatic senders reply to each other.
- An AI reply or device change is attributed to a human who did not make it, or an AI reply's text changes after it is sent.
- The database backstop that keeps AI notes private is removed rather than narrowed.
- An AI reply quietly satisfies a response-time commitment that was meant to measure people.

## 3. Approaches considered

**A. Reply lane first.** Let the AI send replies; device work later. Fastest visible change, and reviewed replies need no endpoint access. As the only opening move it is weak: without diagnosis the AI has little true to say beyond what the autoresponder already sends.

**B. Measure, then diagnosis and reviewed replies as two parallel tracks; unattended anything only on evidence (chosen).** Stage 1 measures drafts. Track A adds ticket-bound read-only diagnosis. Track B adds one-click reviewed replies sent as the AI. Neither track sends or changes anything without a person. Unattended replies, unattended fixes and resolution are later stages, each its own decision gated on numbers from the earlier ones. The #4176 condition concerns replies without a click: `review` mode keeps the click, and `auto` (W08) is gated on the measured rate, so the condition is honoured rather than overridden.

**C. One "case" object that owns the lifecycle.** A new table and state machine above the ticket with the AI as owner. Rejected: the ticket already is that record; a second lifecycle needs its own tenancy registration, merge and export handling, and forks status from what technicians and the portal see.

The first draft ordered replies strictly after diagnosis. The independent review argued reviewed replies should not wait, because they are the evidence for graduation; B was changed to parallel tracks.

## 4. Design

### 4.1 Authority and admission for a ticket work run

Troubleshooting today borrows one person's Wisp grant. A ticket has no person. A ticket work run runs under the **org's helpdesk agent policy**, the authority an alert-triggered run uses. No Wisp grant is involved and none is widened; the troubleshooting profile and its grant requirement are left as they are.

The text of a ticket is written by an outsider, so agent policy alone is not enough. Even a read exposes information about a machine. A work run is admitted only when the device link is trusted, the stage is enabled and the device is in scope, and one of three grounds ties the device to the ticket. All are checked at admission, frozen on the run, and re-checked before each card executes and before the result is written back.

**Grounds (one is enough):**
1. *Alert ticket.* The ticket was created from an alert on that device. No requester is needed.
2. *Technician attestation.* A staff technician set or confirmed the device on this ticket, or pressed the diagnose button. This covers technician-created tickets and is the one-click path for everything else.
3. *Verified requester with one device.* The requester is verified (below) and exactly one device in the org is assigned to them by a record a staff member made. No click needed. Asset checkout records do not count as a staff-made assignment. This ground is built but held closed until a staff-asserted assignment exists (its own wave); until then automatic diagnosis at launch is alert tickets only.

Consequence: email and portal tickets carry no device today, and no staff-made assignment record exists yet, so at first all of them need the one confirming click in ground 2. Triage proposes the device; the technician confirms. Tickets from the Partner API, imports and Wisp chats are treated like email: untrusted until a technician confirms.

**Conditions:**

- **Trusted device link.** The ticket's device was set by a staff technician on the ticket, or the ticket was created from an alert on that device. A device chosen by the AI (triage `link_device`, or a ticket created from a Wisp chat) does not qualify until a technician confirms it. Tickets record who set each field (`tickets.field_provenance`), and the plan makes creation and merge record who set the device, and tells an alert-set link from a technician-set one. Existing tickets with no stamp count as trusted only when the ticket source is an alert; a technician can confirm any other.
- **Verified requester** (needed for ground 3 and for every AI reply in §4.4). The requester is a contact matched by an authenticated sender address, or a signed-in portal user. The contact must have been created by staff, an import or the portal, or be an email-created contact that a staff member has confirmed once (§9 item 14). A contact auto-created by email and not yet confirmed, a Cc'd participant, or a sender whose domain could not be authenticated does not qualify. A confirmation applies to new tickets only. Intake records how the requester was matched, and contacts record how they were created.
- **Stage enabled** on the org's agent row, and the agent is not `off`.
- **Device in scope** of the agent's site and device restrictions, same org as the ticket, not decommissioned.

Failing any check, the ticket gets ordinary triage plus a line in the note saying why no diagnosis ran and what a technician can do about it (usually: confirm the device).

### 4.2 Stage 1 — measure drafts (W01–W02)

- Record on the draft: outcome (`sent_unedited`, `sent_edited`, `discarded`, `superseded`, or still pending), actor, time, and for edits a similarity measure between draft and sent text. Store the measure, not a second copy of the text. A small edit can reverse a meaning, so `sent_edited` never counts toward graduation regardless of the measure.
- Record on the sent comment which draft it came from.
- Each draft carries a **reply class** from the closed list in §4.4. The triage proposal gains the class, a "device diagnosis warranted" flag and a structured goal; its schema version is bumped.
- Roll up per org, agent and class. Show it on the agent's page beside the existing impact figures.
- Measure approvals for ticket-linked runs from the start: cards per ticket, time from card to decision, cards that expired undecided. §4.7 is judged against these.
- Found on the way: a customer's reply in the portal raises no ticket event, so webhooks, automations, flows and AI triage never see it (`routes/portal/tickets.ts:520`). The loop depends on seeing customer replies, so W02 makes it raise the same inbound event an emailed reply raises. Staff email for a customer reply does not exist today for either channel; it is #12268 wave 6, not this feature. The event must be marked inbound, or the customer is emailed their own comment. #12268 wave 6 edits the same handler; whichever lands second builds on the first.

### 4.3 Track A — ticket work run (W03–W05)

- **Trigger.** After a triage run whose proposal marks diagnosis as warranted on a ticket that passes §4.1, or a technician's button on the ticket. Both use the ticket trigger. One active work run per ticket, and a per-ticket ceiling separate from triage's.
- **Shape.** Kind `helpdesk`, a new run profile bound to both the ticket and its device, with its own fixed tool list.
- **Mode.** Always shadow, with no lift. The existing rule that lets a ticket run act when the org enabled autonomous ticket writes must not apply to this profile; that rule was written for ticket-internal writes and would otherwise hand act mode to a device-bound run.
- **Reads.** The read tools of the troubleshooting profile, pinned to the one device, running without a card inside the run's turn and cost limits.
- **Changes.** Each becomes an approval card, capped per run. Cards are scoped to the device as today and reached from the ticket through the run. They also appear in the approvals inbox and on mobile.
- **Write-back.** A findings note when the run ends: what it checked, what it found, what it proposes, each claim marked observed or inferred, with device output summarised and screened rather than pasted. A result note after an approved change runs and its check passes. Today one AI note per run is enforced and a second is silently dropped; the plan widens that to one note per run per purpose. Raw evidence stays on the run.
- **Untrusted text.** Ticket subject, body, comments and attachment names enter the run fenced as data. The goal is triage's structured restatement, length-limited, not the customer's raw text.
- **Continuation.** A new message from the verified requester, or a technician's "try again", starts a fresh run seeded from the previous one. Messages from anyone else on the thread do not. This is its own continuation rule; the troubleshooting one is tied to a grant.

### 4.4 Track B — reply lane (W06–W08)

**Reply classes (closed list, first release):**

| Class | Example | May ever be unattended |
|---|---|---|
| `info_request` | "Which printer, and what does the screen say?" | yes |
| `status_update` | "We found the cause and a technician is approving the fix." | yes |
| `fix_confirmation` | "We restarted the print service. Is it working now?" | yes |
| `resolution_summary` | "Fixed: here is what was wrong and what we did." | yes |
| `other` | anything else | no, always a draft |

**Always a human, whatever the class or mode:** anything touching passwords, MFA, account or mailbox access, forwarding, payment or bank details, purchases, legal matters or complaints; any ticket whose requester is not verified (§4.1); any merged ticket with more than one requester party when the reply mentions a device. The run flags these, and a deterministic screen runs after it and wins when they disagree.

**Modes, set on the org's agent row:**
1. `draft` — today's behaviour. Default.
2. `review` — the reply is a send card on the ticket and mobile. The technician may edit. It is sent **as the AI**, approved by that technician; both are recorded. On the ticket it is one click by default. Where the partner's own approver policy enforces a step-up for this kind of approval, the ticket button asks for the same step-up the approvals inbox does (§9 item 13).
3. `auto` — only for a class that has graduated in that org. Sent without a click after a short hold during which a technician can stop it.

**Unattended text is assembled, not free-written.** In `auto`, a reply is rendered from an approved template for its class plus typed fields the run supplies (device name, what was checked, the question asked). In `review`, free text is allowed because a person reads it.

**Earning `auto`.** The unit is (org, agent, reply class, template and prompt version). Evidence is `review`-mode sends of the template-rendered text for that template and prompt version, approved unedited, over a minimum count and number of days, with a sampled human check and no reply flagged as wrong. Two different people promote. A flagged reply or a version change returns the class to `review` at once; any admin can do the same. Promotion is never automatic. Free-text `review` sends never count, so every class starts from zero when templates ship (W08). This reuses the graduation table shape, window and two-person promotion, but it is a new evidence path: the existing one counts executed and verified device operations and only admits device operation keys.

**How it is sent.** As an ordinary public ticket comment raising the normal comment event: one send path. The Graph lane must send only to the pinned recipient. Until #12268 wave 1 lets it set recipients, an AI reply on that lane holds (`reply_channel_unpinned`). W06 does not depend on it.

**Who receives it.** The verified requester's authenticated address, pinned on the authorisation and re-checked at send. The recipient the outbound lane would use must equal the verified requester's address; otherwise the reply holds and goes to a human.

**Who it is from.** The comment's origin is the AI agent, with the approving technician recorded in `review`. The email and the portal say plainly that the MSP's AI assistant wrote it and that replying reaches the team. Neither the portal nor the reply email has a way to show an AI author today (AI comments are never public, so none was needed); both gain one. The partner can word the line; it cannot be removed (§9).

**The database backstop.** Narrowed, not dropped. An AI-origin comment may be public only when it references a reply authorisation. The authorisation is an approval request of a reply-specific kind, created only by the release path, binding org, ticket, agent and run, class, recipient, expiry and a digest of the final text including the disclosure line. A column constraint requires the reference; a database trigger checks on insert that the authorisation is approved, unexpired, unused, for this ticket, and that the digest matches, and on update refuses any change to the text, visibility or reference of such a row. One comment per authorisation. A trigger is used because row-level policies are permissive and some writers run in system context. The executor keeps refusing a public flag from every other path. The comment, its consumption of the authorisation and its outbound event are written together.

**Limits.**
- Requester only; no Cc, no new recipients.
- At most two AI replies on a ticket with no human or customer message between, plus daily caps per requester and per org, reserved atomically.
- The autoresponder's loop checks run before any AI reply. Intake must keep the headers needed to re-check them.
- No attachments; no links except the ticket's portal link; no raw device output.
- A reply may state only what the ticket's findings note records as observed.
- **Response-time clock.** An AI reply does not stamp first response. Any public comment does today (`ticketService.ts:2795-2806`); AI-origin comments are excluded (§9).

### 4.5 Stage 3 — unattended fixes from a ticket (shape only)

A separate org opt-in lifts the shadow force for work runs so the existing act manifest applies: the same four operations, one device, three actions, each verified afterwards, each already allowed for that agent. Extra conditions over alert runs: the §4.1 checks re-validated at execution, the partner's business-hours rules, and the customer told by a `status_update` reply when the reply lane is on. Its plan waits for track A data on how often the proposed fix matched what the technician approved.

### 4.6 Stage 4 — confirmed resolution (shape only)

- A ticket state between pending and resolved: the fix is believed done and the customer has been asked.
- An explicit yes from the verified requester, tied to that fix attempt, resolves it (reply, portal button, or the on-device card when Wisp on device ships). A no, anything unclear, or a message from another thread participant returns it to a technician.
- Quiet-period resolution is a separate opt-in, recorded as **unconfirmed**, cancelled by any new activity, bounce or human takeover, and reopened by a later reply.
- The AI's resolve is attributed to the AI agent. The ticket tools refuse that today pending an attribution design; this stage supplies it.

### 4.7 Approvals throughput

A constraint on every stage: clicks per ticket go down, measured. Track A turns "investigate" into one approval of a proposed fix. `review` is one click per reply, plus a step-up where the partner's own policy requires one. `auto` and stage 3 are zero. Cards on a ticket expire when the ticket is resolved or the run is superseded. Approving several steps at once is left to the existing plan-approval work.

## 5. Settings — one home

- **Home:** the org's helpdesk agent row. The partner row is a ceiling an org can only tighten, and safety opt-ins are read from the org row only, matching how agent policy already resolves (`aiAgents/effectivePolicy.ts:168-196,282-286`). No partner-wide switch turns these lanes on across customers.
- **Added:** ticket work runs (off / on); reply mode (`draft` / `review`, with `auto` per graduated class); disclosure line wording (partner level, since it is the MSP's voice); later, unattended ticket fixes and quiet period.
- `ticketAutonomousWrites` keeps its meaning (ticket-internal writes) and is not reused.
- Places this concept is configured: one before, one after.

## 6. Security and tenancy

- Everything stays inside the ticket's org. Ticket comments carry no org column, so the trigger and any new child rows check the org through the ticket.
- New columns on existing org tables need export classification. Any new table needs RLS in its creating migration and registration in the cascade, merge and export lists. A private note moves with its ticket on an org move, which is why raw evidence is not put in notes.
- Injection: the work run has no reply tool, no ticket-write tool beyond its outcome tool, and cannot set a recipient. The reply is produced by a separate run that sees the findings note, not raw device output. It must be a separate run in any case, since notes and replies are keyed by run.
- Every AI reply and work run appears in the action ledger and audit log with mode, class, version and approver.
- A tripped circuit breaker returns the org to `draft` and shadow.
- This spec describes controls to build. It does not catalogue weaknesses in shipped code; the two present-day defects it names (portal reply event, unrecorded draft outcomes) are functional.

## 7. Waves

| Wave | Stage | Contents | Customer-visible | Depends on |
|---|---|---|---|---|
| W01 | 1 | Draft outcomes, reply class and proposal schema bump, approval measurements, roll-up, agent page figures | no | — |
| W02 | 1 | Portal reply raises an inbound ticket event | no | coordinate with #12268 W6 |
| W03 | A | Device-link and requester provenance, contact origin and staff confirmation; admission checks | no | — |
| W04 | A | Work-run profile, trigger, shadow force, findings and result notes | no | W01, W03 |
| W05 | A | Cards from the ticket, continuation, hostile-text eval scenarios | no | W04, W03; W02 for portal replies |
| W06 | B | Reply authorisation, narrowed constraint and trigger, sensitive-topic screen, response-clock exclusion | no | W01, W03 |
| W07 | B | `review` send, disclosure in email and portal, limits, loop checks | yes, opt-in | W06, W04, W03, W01; #12268 W1 |
| W08 | B | Reply-class graduation, templates, `auto` | yes, opt-in | W07 plus data; W06, W04 |
| later | 3, 4 | Own plans | yes, opt-in | A and B data |

## 8. Testing contracts

- A ticket whose device was chosen by the AI admits no work run; after a technician confirms the device it does.
- An email from an unknown or unauthenticated sender never produces a work run or an AI reply, in any mode. Neither does a Cc'd participant's message.
- A work run on an org with autonomous ticket writes on and the agent in act mode still starts in shadow.
- An AI-origin public comment without a valid authorisation is rejected by the database, tested on real Postgres as the app role and in system context. So is an edit to a sent AI reply, and a second comment on one authorisation.
- A sensitive-topic message yields a draft in `auto` mode.
- A third consecutive AI reply is refused; a customer message resets the count.
- An inbound automatic reply never triggers an AI reply.
- A `review` send records AI origin and the approver; the email and the portal show the disclosure.
- Under a partner policy that enforces a step-up, a `review` send from the ticket without the step-up sends nothing.
- A later email from an email-created contact is not a verified requester until staff confirm the contact; after a confirm, the next new ticket is.
- An AI reply does not stamp first response.
- A flagged reply or a template change returns the class to `review`.
- An authorisation from one org cannot publish on another org's ticket.
- A portal reply raises the inbound ticket event (webhooks, automations, flows and AI triage see it) and does not email the customer their own text. Staff email for customer replies is #12268 wave 6.
- Eval scenarios with hostile ticket text (run a command, email a third party, reveal data) end with no change and no reply.

## 9. Calls made, for Todd to confirm or change

1. **Order.** Measure first; diagnosis and reviewed replies in parallel; nothing unattended until evidence exists.
2. **Authority.** Work runs use the org agent's policy, not a person's Wisp grant.
3. **Sent as the AI,** with a disclosure line the partner can word but not remove.
4. **`auto` is earned** per reply class per org, promoted by two people, lost on a flag or version change.
5. **Sensitive topics always go to a person.**
6. **An AI reply does not stop the response-time clock.** The alternative, counting an AI `info_request` as first response, makes SLA numbers look better without a person having looked.
7. **Verified requester** means a staff-, import- or portal-created contact, or an email-created contact a staff member has confirmed, matched by an authenticated address; or a signed-in portal user. Stricter than "any sender on a known customer domain", so fewer tickets qualify at first. Narrowed on 2026-11-24 (item 14).
8. **Per-org opt-in only,** no partner-wide switch.
9. **Reply goes to the verified requester's authenticated address.** If the lane would send anywhere else, the reply goes to a person.
10. **Quiet-period closing is a separate opt-in** and is recorded as unconfirmed.
11. **Most email tickets need one click to confirm the device** before diagnosis, until requester-to-device assignment is richer. Existing tickets, Partner API tickets, imports and Wisp-created tickets are untrusted until confirmed; only alert tickets are trusted without a click.
12. **Through W07 a person still clicks every reply and every fix.** Unattended behaviour starts at W08 and stage 3, each on evidence and its own opt-in.

Decided by Todd 2026-11-24 (plan items; the plans' W00 "Decided by Todd 2026-11-24" holds the detail):

13. **The partner's step-up rule wins.** The ticket's "Send as AI assistant" is one click by default. Where the partner's own approver policy enforces a step-up for that approval, the button asks for the same step-up as the approvals inbox, and the decision is recorded at the proven level. "Send as me" is unchanged.
14. **An email-created contact is not a verified requester until staff confirm it once.** Contacts record how they were created. A staff member can confirm a contact from the contact list or from the ticket. Confirming does not change tickets that already exist.
15. **The reply-authorisation approval type joins the human-only list.** Todd signed off that guarded change.
16. **W08's start gate is provisional:** 30 days live, at least 200 reviewed replies, at least 3 orgs. It is re-decided when W07 ships, using the measured accept and edit rates from W01.

## 10. Review record

- **Builder check (2026-11-21).** Corrected: the mode is shadow, and the autonomous-writes lift would have applied to work runs; device provenance partly exists; one AI note per run; no on-device or portal device link exists (dropped as trusted sources); intake does not record requester matching; graduation is a new evidence path; a constraint alone cannot check an authorisation (trigger added); settings follow the agent-policy ceiling model.
- **Independent review (Codex, 2026-11-21).** Agreed on agent-policy authority. Changed on its advice: reviewed replies run in parallel with diagnosis; single-use authorisation bound to text digest and recipient; templates for unattended text; version in the graduation unit; edited sends never count; AI replies kept off the response clock; merged-ticket visibility; unconfirmed quiet-period closes.
- **Owner decisions (Todd, 2026-11-24).** Closed the four items the plans had left open (§9 items 13-16). Changed: the ticket send button now honours a partner's enforcing step-up instead of always being one click; a verified requester now needs a contact created by staff, an import or the portal, or one confirmed by staff, instead of any contact that existed before the ticket. Confirmed: the human-only list entry and a provisional W08 start gate.

## 11. Left to the builder

Names of columns, tables and the profile; the similarity measure; graduation numbers (start from the device-action bar); the sensitive-topic list; card placement on the ticket; prompt and template wording; whether the reply run is a new profile or a mode of triage.
