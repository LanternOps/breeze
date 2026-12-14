# One conversation, one place to work

Status: frame approved by the owner with rulings, 2026-12-13 (section 12).
Kind: frame design. It fixes the model and the order of work. Each phase in
section 9 gets its own spec and plan.
Supersedes: the "ad-hoc technician chat is unchanged" decision in section 5.4 of
`../helper/2026-12-04-breeze-assist-first-class-design.md`, and the live-chat
half of `../helper/2026-10-12-endpoint-messaging-and-live-chat-spec.md`.

## 1. Intent

A person asks for help however suits them: Breeze Assist on their computer,
email, the portal, and later SMS, Microsoft Teams or Slack. Today each of those
is a slightly different thing to the technician, and one of them (the device
page's Chat tab) is not a ticket at all. The owner mistook one for another
while testing.

The technician also works across windows: the ticket, the device page, the AI
panel, a script run, and the clipboard between them.

After this work:

- **For the person** there is one conversation about one issue, whichever
  channel carries each message.
- **For the technician** there is one place to work it: the ticket, with the
  person, their history, the device and its actions, and AI in it.
- **AI is part of the work.** It drafts, proposes the next step, and the
  result of a step lands on the ticket. Nothing is retyped or pasted.
- **AI can be the primary technician**, all the way, for those who switch it
  on: it holds the conversation and does the work, and people supervise.

The test for every surface we add: **a technician never has to wonder where to
work.**

## 2. Goals, non-goals, anti-goals

Goals
- One thread and one transcript per issue: the ticket's public conversation.
- A message records the channel it came by; a reply goes to a destination the
  technician can see and change.
- A technician can start a conversation from a device, on console and phone.
- A person's reply reaches the right technician on any channel.
- The ticket is a complete place to work; routine help needs no second window.
- A live conversation survives navigation in the console.
- The ticket-less device chat is retired.

Non-goals
- A conversation object, a Conversations page, or a chat inbox. The ticket is
  the conversation's identity and Tickets is its list.
- Typing indicators, reactions, group chats, technician-to-technician chat.
- Unsolicited contact by SMS, Teams or Slack in the release that adds each
  channel. Receive and reply first.

Anti-goals (failure even if it works)
- Two places to work one ticket.
- Two composers for one thread on screen.
- A person who cannot reach a human, or cannot tell that the AI wrote to them.
- A reply whose destination the technician could not see before sending.
- A message matched to a ticket by guesswork.

## 3. Approaches considered

| | Approach | Outcome |
|---|---|---|
| A | A persistent Conversations panel in the right rail, with its own list | Chosen by the owner at first, then questioned by the owner: "might add confusion about where to be working". Both design passes agree: a list in the rail is a second ticket queue. Kept only as a single carried reply (section 6). |
| B | Chat as a tab inside the AI slide-out | Rejected. Talking to the AI and to a customer would share one composer area. |
| C | Ticket page only, plus notifications | Rejected alone: live ends whenever the technician navigates. Its principle is kept: the ticket is the place to work. |

Chosen: **the ticket is the workspace; the conversation is its centre; the rail
can carry one ticket's reply while the technician is elsewhere; everything else
is how they find out.**

A second, independent design was commissioned in two passes. Where it and this
document differ is marked "Differs".

## 4. The model

Five things, kept apart.

| Thing | Meaning |
|---|---|
| **Ticket** | The issue: owner, status, SLA, resolution. |
| **Conversation** | The ticket's public exchange with the person. Not a separate object. |
| **Person** | The requester: a contact, or an OS account not yet linked to one. |
| **Channel** | A way the person reaches Breeze: Breeze Assist, email, portal; later SMS, Teams, Slack. |
| **Delivery** | One attempt to carry one message to one destination. |

Rules

1. **Ticket source stays the origin.** A ticket opened by an alert is still an
   alert ticket after ten emails. Channel is recorded per message.
2. **One reply, one visible destination.** The composer shows who and by what
   ("Dana Lopez · via Breeze Assist"). The default is the channel of the
   person's last message; the technician can change it for that reply. An
   incoming message never changes the destination under a draft; the composer
   says "Dana just replied by email" and offers the switch.
3. **Public history and delivery are different.** A public reply is part of
   the ticket's public history, which the person can read in Breeze Assist and
   the portal whichever channel delivered it. Choosing a destination does not
   make a reply private. A different audience needs an internal note or a
   related ticket.
4. **Delivery is shown.** Each sent message shows what is known and no more:
   Queued, Sent, Delivered, Failed. A failure offers Retry or Send another way
   on the same message; neither creates a second comment.
5. **A message finds its ticket by evidence.** An explicit reference first (an
   Assist request id, email threading headers, a reply to a bound Teams or
   Slack thread). Without one, and with more than one open ticket for that
   person, Breeze asks the person which request they mean, or sends the
   message to review. It never picks the most recent ticket.
6. **A person is joined across channels by a technician or by proof**, never
   by a matching name. Email addresses, phone numbers and OS accounts can be
   shared.
7. **Live is a technician's claim, and only Breeze Assist has it.** Sending by
   email or SMS never says "Sam is here now". The AI assistant is an author; it
   is never "live".
8. **A phone call is a channel too.** A call is an entry in the conversation
   (who, when, how long, and its summary when there is one), so telephony can
   be added without a second history.

### Adapter contract

Each channel is an adapter with the same jobs: say what it can carry
(length, attachments, receipts, live); turn an inbound event into a message
with sender and thread evidence; deliver a reply and report the result. One
conversation service owns everything else: resolving the person and the
ticket, permissions, idempotency, history, SLA, notification recipients and
audit.

Email and Breeze Assist are moved behind this contract first. They are the two
most different channels Breeze has, so they prove the contract before a new
provider depends on it. The portal follows.

### Storage (direction; each phase's spec settles it)

| Change | Why | Phase |
|---|---|---|
| `ticket_comments`: channel and author role | every message says how it came and who wrote it | 1 |
| `assist_requests.entry_point` gains `technician` | a request a technician opened | 1 |
| Ticket outbox event `ticket.requester_replied` | one notification event for every channel | 1 |
| A technician's read position per ticket | a "first unread" anchor; phase 1 uses unread reply notifications instead | 2 |
| `ticket_push_preferences`: requester replies | the personal switch | 1 |
| Message deliveries | destination, attempts, receipts | 2 |
| A person's channel addresses, with how each was confirmed | more than one address per person | 2 |
| Who is working the ticket: a technician or the AI assistant | AI as the primary technician | 3 |
| Ticket-to-external-thread bindings | Teams, phone, SMS and Slack threads | 4 |
| Inbound event ledger and provider connections | new providers | 4 |

No `conversations` table and no second store of message text. New tables are
organization-scoped with RLS in the creating migration, and registered for
cascade, merge and export, as `docs/agents/tenancy-rls.md` requires. Provider
connections and channel policy are partner-wide first.

## 5. The workspace: the ticket

What the ticket already has (`apps/web/src/components/tickets/`): the thread
and composer with Join live; who asked, with the OS account and the person's
assistant conversation; the device's live state and Remote in; SLA, alerts,
checklist, details; AI triage, reply and resolution drafts, diagnosis runs.
The AI panel already knows which ticket is open.

What it lacks, and gains:

| Gap | Change |
|---|---|
| The person's and the device's other tickets | A History tab: the ticket list component, filtered, in three labelled sets (this person, this device, linked tickets). |
| The device's actions | The device block carries the device's standard action menu. Remote in stays the one inline action. |
| How to reach the person | The requester block lists the person's channels and their state. |
| AI beside the work, in another panel | On a ticket, AI is in the record (below). |
| Results of work live elsewhere | An action started from the ticket reports back to the ticket. |
| No device on the ticket | "Link device", with the person's devices offered. |

Layout direction: the conversation and composer on the left, always in view;
context and AI on the right; record tabs Overview, History, Details. At narrow
widths the context collapses above the thread and expands in place. The
workspace spec (phase 2) settles the layout with mockups.

### AI in the record

- **One AI component, two mounts.** On a ticket the AI conversation is docked
  in the ticket's context column with the ticket, person, device and selected
  evidence as context. Everywhere else it is the rail panel. Never both.
- **Ask from the evidence.** "Ask AI about this" on a message, an attachment,
  an alert, an earlier resolution or a result. The answer shows its sources.
- **Output goes somewhere by a button:** Use in reply, Add to internal note,
  Use in resolution, Apply (for proposed field changes). An existing draft is
  never overwritten without showing the difference.
- **A proposed step runs through the same dialog** a technician would open
  from the device (rule 8), prefilled. Permissions and approvals are
  unchanged. Being reachable on a channel never authorizes a device change.
- **The result lands on the ticket** as activity linked to the run, and AI can
  read it to propose the next step or draft the explanation for the person.
- The AI conversation is the technician's private working material. Sending as
  the AI assistant keeps its existing review and disclosure rules, per channel.

### AI as the primary technician

Owner ruling: "AI can be primary tech - all the way." This joins two things
Breeze already has, the AI-run helpdesk loop on tickets and the autonomy
ladder for device work, on the one workspace.

- **A ticket is worked by one party at a time:** a named technician, or the AI
  assistant (the organization's helpdesk agent). The ticket says which, on the
  record and in the list. It is stored as a kind of assignment, not as a
  pretend user.
- **End to end means:** read the conversation on any channel, ask the person
  questions, gather evidence, run steps on the device, record results, explain
  the outcome, and resolve with a resolution note.
- **No new switch.** How far it goes is decided where it is decided today: the
  autonomy ladder says who accepts a proposed step (record only, ask first,
  act within policy, full auto), AI governance says which tools it may use,
  and the helpdesk reply mode says whether a reply needs review. "All the way"
  is the top of those settings, opted into by the people who can already set
  them. The history of proposed steps is the same at every level.
- **To the person there is one assistant.** The assistant in Breeze Assist and
  the one answering their request are the same assistant, with the ticket as
  its memory. Every AI message is marked as such. The person can ask for a
  person at any time, on any channel, and that puts the ticket in front of
  the technicians.
- **To the technician the workspace becomes supervision.** Every step is
  ticket activity. **Take over** makes the technician the working party and
  stops AI replies; **Hand back** returns it. When the level asks, the
  approval is on the ticket.
- **It stops by itself** when a step is outside policy, when it is not
  confident, after repeated failure, at its existing reply and spend caps, or
  when the person asks for a person. Stopping hands off with a summary.
- **Notifications follow the working party.** A person's reply goes to the AI
  first. Technicians are told when it hands off, is stopped, needs an
  approval, or the person asks for a person.

### Copy and paste this removes

| Today the technician carries | Instead |
|---|---|
| The ticket text, an error line, a screenshot into AI | Context is supplied; "Ask AI about this" on the item |
| The person's details into a search for earlier tickets | History on the ticket |
| An earlier resolution into this ticket | Use as context, Use in resolution |
| The device name into a device search | The linked device and its menu on the ticket |
| AI's suggested command into a script runner | The prefilled standard dialog |
| Script, terminal or diagnosis output into a note | The result is ticket activity; Add to internal note |
| Technical output into a reply | Draft reply from result |
| An AI draft into the composer | Use in reply |
| A message from one channel into another | Send another way |
| An address or number into another app | Choose the destination |
| Notes into the resolution, or into a handoff | Draft resolution; Summarize for handoff |

Several exist in part today (canned responses, AI drafts, proposal notes,
result notes). The change is that they are offered where the evidence is.

## 6. The rail

One dock, three tools, one visible at a time: **AI**, **Help**, and **Ticket
reply**. AI and Help already share their geometry
(`components/layout/rightDockPanel.ts`); they become one shell.

**Ticket reply** has one job: keep replying to one person while working
somewhere else in the console.

It shows the ticket's number and subject as a link, the person, organization
and device, the recent public messages with delivery state, the public
composer, the live control, and Open ticket.

It has no list, no search, no internal notes, no AI drafting, no status or
assignment, and no action that exists only there.

| Situation | Behaviour |
|---|---|
| Technician is live on a ticket, or chose Keep reply open, and navigates away | The reply appears in the dock with the same draft. |
| The same ticket is opened | The ticket takes the composer back; the dock shows nothing for it. |
| Another ticket is opened | The carried reply shrinks to a labelled indicator in the header. Never two public composers. |
| AI or Help is opened | The reply is kept; its header button shows live or unread. |
| A new message arrives | It is appended. It never switches the dock's tool or takes focus. |
| Organization scope changes | Live is released and the carried reply is put away. |

One shared session holds the draft, destination, attachments, scroll position
and live claim, so the ticket and the dock are two views of one thing.

## 7. Start chat

One action, one dialog, on the device's action menu wherever a device is a row
or a card, on the device record's header, and on the phone's device screen.

- **Who:** the OS accounts Breeze Assist knows on this device; the one signed
  in is listed first and marked. One account is preselected. Several require a
  choice. None: an explanation and Create ticket.
- **Open requests** for that account are shown, with Open ticket, so a second
  thread is a decision and not an accident.
- **First message** (required); the subject is suggested from its first line.
- **What will happen**, in a sentence, including "DESK-014 is offline; Dana
  will see this when it is next online."

Sending creates, in one transaction, an ordinary ticket with source `assist`
assigned to the technician, its Assist request for that account, and the first
message as a staff comment. The thread opens with "Sam started this request",
never with the technician's words shown as the person's. The technician is
then joined live.

On the device, Breeze Assist raises a notification ("IT sent you a message")
and badges its icon; opening either lands on that request. It does not take
focus.

Start chat obeys the existing outbound messaging policy (Configuration policy
→ Breeze Assist). No new setting. One-way Send message is unchanged.

**After Send the technician stays on the page** and the reply opens in the
dock (owner ruling: "stay if it works"). A row action should not take the user
off the page they are acting on (rule 5), and carrying a reply while working
elsewhere is the dock's one job. The second opinion preferred opening the new
ticket; if staying proves awkward when built, that is the fallback.

## 8. Live, notifications, phone

### Live

A technician is live on at most one ticket, and a ticket has at most one live
technician. The existing timings stay. What changes:

- The claim belongs to the technician's session, not to the page, so it moves
  between the ticket and the dock without dropping.
- Each claim has its own identity, so an old tab or a phone cannot release a
  newer claim.
- **Take over live** replaces another technician, by name. **Continue live
  here** moves one's own claim between console and phone.
- Live ends on Leave, on 25 seconds hidden, when the phone app goes to the
  background, on ticket close, or on takeover. It never closes the ticket.

### A person replied

One event, `ticket.requester_replied`, raised once per accepted inbound
message on any channel, including a reply to a closed request that continues
as a new linked ticket.

- **Who:** the assignee and the live technician. If neither can receive it,
  the last technician who replied publicly. If nobody, the ticket shows as
  waiting in Unassigned and ticket managers get a bell row; no team-wide phone
  push. Every recipient is re-authorised against the ticket.
- **Where:** a bell row, one toast when the reply is not already on screen, and
  a phone push under the technician's preferences and quiet hours.
- **All of them open the ticket**, at the message.
- A reply already read in the foreground raises nothing more.
- Content rule as for ticket pushes today: who and which ticket, not the text.
- Tickets gains the filters Unread replies and Waiting for technician.
- Preference: one personal switch, "A person replies", default on.

### Phone

The phone has one surface: the ticket screen. Per phase:

| Phase | Phone |
|---|---|
| 1 | Reply push and tap routing; Join live on the ticket screen; Start chat on the device screen; Unread replies filter |
| 2 | Person and device context, History, Ask AI, drafts, results, supported device actions |
| 3 | Who is working the ticket, Take over and Hand back, approvals, AI hand-off pushes |
| 4 to 6 | The new channel as a destination, with its limits and delivery state |

The phone app must understand the new push reason before the server sends it.
A push tap never joins live. Internal note stays the default composer mode on
the phone; Reply and Start chat open public reply mode.

## 9. Phases

Each is a feature with its own spec and plan. Later phases depend on earlier
ones as noted.

**Phase 1: one thread, and the old chat retired.**
Start chat on console and phone. The dock shell and Ticket reply. The session
live claim, takeover and handoff. `ticket.requester_replied` for Breeze
Assist, email and portal, with bell, toast, push, and the two filters. Channel and author role on every message, and the composer's "via"
line (read-only where a ticket has one possible destination). The device
record's Chat tab removed; `#chat` redirects to the Tickets tab; no new
ticket-less chat can open; active ones finish; earlier chats stay readable for
their 90-day retention; the chat window leaves Breeze Assist and the agent in
the same release.

**Phase 2: the complete workspace.** Depends on 1.
History, the device menu on the ticket, the person's channels, AI in the
record with Ask from evidence and the output buttons, actions that report back
to the ticket, and the adapter contract with deliveries, with email and Breeze
Assist moved behind it and a destination the technician can change.

**Phase 3: AI as the primary technician.** Depends on 2, and on the autonomy
ladder feature for device work. Section 5. Independent of phase 4; the two can
run side by side.

**Phase 4: Microsoft Teams, with Teams Phone and SMS prepared.** Depends on 2.
Owner ruling: Teams is the first new channel. A Teams app with a bot,
installed per customer, with tenant and user identity and thread binding. It
brings the provider framework (inbound event ledger, connections, thread
bindings, Ticketing → Channels) that later channels reuse. Its spec also
designs, without building, how a Teams Phone call and an SMS attach to the
same person, connection and thread, so both are additions. Not covered by the
existing Teams notification settings or by a Microsoft 365 mailbox connection.

**Phase 5: phone and SMS.** Depends on 4. Calls as conversation entries and
two-way SMS, through Teams Phone where the customer has it and through the
existing Twilio integration otherwise: receiving numbers, inbound and status
webhooks, opt-out handling, segment count in the composer, and the "which
request?" question for an unreferenced text.

**Phase 6: Slack.** Depends on 4's provider framework. An app with a bot,
workspace and user identity, and thread binding.

**Differs.** The second opinion puts the whole adapter refactor in phase 1. This
document puts only the parts that set the model (channel on each message, the
one event, the "via" line) in phase 1, so the confusion the owner hit is fixed
without first rebuilding working email delivery. The second opinion also
built SMS, then Slack, then Teams, by cost; the owner ruled Teams first.

## 10. Design rules

| Rule | How this meets it |
|---|---|
| 1 One object, one view | One thread and composer component with a compact mode. History is the ticket list. One AI component, two mounts. |
| 2 Everything named is a link | Ticket, organization, device, contact. An unlinked OS account is a label. |
| 3 An object carries its actions | Start chat on the device menu everywhere; the device menu on the ticket. |
| 4 One name per thing | Section 11. |
| 5, 6, 7 Sets, filters, views | Unread replies, Waiting for technician and History are filtered Tickets views. |
| 8 One action, one dialog | One Start chat dialog. An AI-proposed step opens the action's own dialog. |
| 9 Every action answers | Posted, queued, delivered and failed are different and shown. Disabled only when the server refuses, with the reason. |
| 11 One home | Tickets. "chat", "conversations" and "messages" are palette synonyms. |
| 12 State in the URL | Ticket, tab and message anchor in the hash. Drafts and the live claim are session state, as the AI panel's are. |
| 13 A record is the complete home | Section 5. |
| 14 One overlay grammar | The addition below. Context and AI on the ticket are record layout, not overlays. |
| 15 Every state is designed | Including no eligible account, destination unavailable, and live interrupted. |

**Proposed addition to rule 14**

> - The **dock** for a tool that follows the user across pages (AI, Help,
>   Ticket reply). One dock below the header, one tool visible at a time. On
>   wide screens it sits beside the page, which stays usable; on narrow
>   screens it opens over the page behind a backdrop, and Escape or the
>   backdrop closes it. A docked part of a record
>   links to its record and yields to it when that record is open. The dock
>   never owns a work queue, a second editor for something already on screen,
>   or an action available only there.
>
> *Test:* can the user finish the work on the record, leave and return without
> losing a draft, and see only one editor for the same thing?

Settings (`docs/agents/settings.md`): outbound contact stays in Configuration
policy → Breeze Assist (1 home before, 1 after). The reply push switch joins
the personal ticket notification preferences (0 → 1). Ticket conversation
channels get one home, Ticketing → Channels, partner default with organization
override, when phase 4 adds the first new provider (0 → 1). AI as the primary
technician adds no setting: it reads the autonomy ladder, AI governance and
the helpdesk reply mode where they already live.

## 11. Names

| Use | For | Not |
|---|---|---|
| **Ticket** | the technician's record of the issue | conversation, chat, as an object |
| **conversation** | the ticket's public exchange, in a sentence | a page, a list, a record |
| **Request** | the same ticket, as the person sees it in Breeze Assist | ticket, in Assist copy |
| **Start chat** | the device action | Message user, Open chat |
| **Ticket reply** | the dock tool | Conversations, Chat panel, Inbox |
| **Join live**, **Leave live**, **Take over live**, **Continue live here** | the live claim | online, connected |
| **via** *channel* | where a reply is delivered | sent from, channel picker |
| **OS account** | who a Breeze Assist request belongs to | user, contact |
| **Unread replies**, **Waiting for technician** | the Tickets filters | inbox |

## 12. Decisions

Owner rulings, 2026-12-13 (his words in quotes)

| Question | Ruling |
|---|---|
| After Start chat: stay on the page, or open the ticket? | "stay if it works" |
| Which channel next? | "teams with teams phone system/sms prepared" |
| May the person read the whole public thread in Breeze Assist and the portal, whichever channel carried each message? | "yes" |
| How far may AI go alone? | "AI can be primary tech - all the way." |
| Remove the old chat window from Breeze Assist in the phase 1 release? | "yes", meaning the Windows-only chat pop-up. Requests and the assistant stay. |

Decisions made in this document (owner may overturn)

- Every technician-started chat is a ticket.
- No Conversations list; the dock carries one reply.
- All reply notifications open the ticket.
- One live ticket per technician.
- A technician's opening message does not count as an inbound first response
  for SLA reporting.
- A request to an account with nobody at the computer is allowed and reads
  "Waiting for reply".
- New channels start with receive and reply; unsolicited contact comes later.
- "Teams Phone and SMS prepared" is read as: build Teams chat first, and design
  in that spec how calls and SMS attach, to be built in phase 5.
- AI as the primary technician reuses the existing levels and adds no switch.

## 13. Risks

1. **Reaching the wrong person.** Devices and addresses are shared. Start chat
   binds to an OS account the technician chose; channels are linked by a
   technician or by proof.
2. **Two workspaces by accretion.** Every "one more thing in the dock" is
   reasonable alone. The rule 14 wording is the defence.
3. **Trust in live and in notifications.** A stale "Sam is here now" or a
   missed reply costs more than not having the feature.
4. **An AI that keeps going when it should stop.** The stops in section 5 and
   the person's "ask for a person" must hold on every channel before a level
   above review is offered there.
5. **Phase 2 is large.** It may need splitting again when its spec is written.

## 14. Open questions

None block phase 1. For the phase 3 spec: whether the AI assistant may start
a conversation with a person by itself (for example from an alert), and under
which existing policy.

## 15. Left to the phase specs

Component boundaries for the dock shell and the compact thread; the session
store; the workspace layout and its mockups; stream or poll for live refresh;
table shapes; copy; wave splits; lab checks for the agent and Assist changes.
