# Conversation phase 1: Start chat, Ticket reply, and reply notifications

Status: approved by the owner, 2026-12-13.
Frame: `2026-12-13-one-conversation-one-workspace-design.md` (phase 1 of 6).
The frame's model, names and rule 14 addition apply here and are not repeated.

Rigor: high. This phase lets staff open a request on a person's behalf (auth),
adds columns and an event to tenant tables, and changes code that ships to
customer machines (the agent and Breeze Assist).

## 1. Intent

Make the confusion the owner hit impossible: after this phase there is one way
for a technician and a person to talk, it is always a ticket, either side can
start it, the technician can keep it going while moving around the console,
and the technician is told when the person answers.

## 2. Scope

In
1. **Start chat** on a device: console (row menus, record header) and phone.
2. **The dock**: Breeze AI and Help move into one shell; **Ticket reply** is
   its third tool.
3. **Live** belongs to the technician's session, with takeover and handoff.
4. **A person replied**: one event for Breeze Assist, email and portal; bell,
   toast, phone push; two Tickets filters; one personal preference.
5. **Channel and author role** recorded on each message, and a read-only
   "via" line on the composer.
6. **The ticket-less chat is retired**: the device record's Chat tab, the
   Windows-only chat pop-up in Breeze Assist, and the agent's chat commands.

Out (later phases of the frame)
- History, the device menu and AI in the ticket record; deliveries and a
  destination the technician can change (phase 2).
- AI as the primary technician (phase 3). New channels (phases 4 to 6).
- Carrying the reply of a ticket that has no Breeze Assist request (phase 2,
  with destinations).

## 3. Goals, non-goals, anti-goals

Goals
- A technician-started conversation is an ordinary ticket with a Breeze
  Assist request, on Windows, macOS and Linux.
- After Start chat the technician is still on the page they were on.
- One public composer per thread on screen, with one shared draft.
- A person's reply on any existing channel reaches a technician.
- Nothing in this phase needs a large-table rewrite or blocks an upgrade.

Non-goals
- Changing how email replies are sent.
- A technician read receipt, typing indicator, or a list of conversations.
- Converting earlier ticket-less chats into tickets.

Anti-goals
- A request opened for the wrong OS account.
- A technician's first message shown as if the person wrote it.
- "Sam is here now" shown when Sam is not.
- A reply that notifies nobody, or notifies a whole team's phones.

## 4. Approaches (for the parts with a real choice)

| Choice | Options | Picked |
|---|---|---|
| After Send | (a) stay on the page, reply in the dock; (b) open the new ticket | (a). Owner: "stay if it works". (b) is the fallback if (a) is awkward in the build. |
| Where the carried reply is remembered | (a) session state; (b) the URL hash of every page | (a). It is the technician's working state, not a view to share; the AI panel does the same. A stated exception to rule 12. |
| Unread replies | (a) the technician's unread reply notifications; (b) a new per-ticket read-position table | (a) now. No new tenant table in this phase; (b) arrives in phase 2 if the workspace needs an "first unread" anchor. |
| Channel on old messages | (a) nullable columns, old rows read as today; (b) backfill | (a). No rewrite of `ticket_comments` in a migration. |
| Notification event | (a) a new `ticket.requester_replied`; (b) more recipients on `ticket.commented` | (a). `ticket.commented` keeps its consumers, and a reply to a closed request has no comment to hang (b) on. |

## 5. Start chat

One action and one dialog (`StartChatDialog`), wired once and offered on every
device action host: the Devices list row menu, the device record's actions,
any other place a device row carries its menu, and the phone's device screen.
Single device only; it is not a bulk action.

### The dialog

1. Header: the organization, site and device, as links.
2. **Who**: the eligible OS accounts.
   - Eligible means an OS account that has used Breeze Assist on this device,
     under the device's current ownership, in the last 30 days. An account
     whose access ended because the device moved or was re-enrolled is not
     eligible. Being signed in right now is not required: Breeze Assist
     credentials last an hour and end at sign-out, so requiring one would
     leave an offline device, or a person who went home, with nobody to write
     to.
   - An account with a live Breeze Assist session is listed first and marked
     "signed in now". One eligible account is preselected; several require a
     choice; a recent session never chooses by itself.
   - A shared OS account is one recipient. The dialog says the request belongs
     to that account.
3. **Open requests** for the chosen account, each with Open ticket. Starting
   a new one is still allowed; it is a choice, not an accident.
4. **First message** (required, the request text limit applies). **Subject**
   is prefilled from the first line and editable.
5. One sentence on what happens: "Dana gets a notification on DESK-014 and
   this opens as a request in Breeze Assist. A ticket is created and assigned
   to you." When the device is offline: "DESK-014 is offline. Dana will see
   this when it is next online."
6. **Send and join**.

States (rule 15): loading accounts; no eligible account (says why, offers
Create ticket and, where permitted, Send message); the account changed while
the dialog was open (accounts reload, the typed message is kept); error with
retry; no permission.

The action is disabled only when the server would refuse, with the reason as
its title: requests are off for the organization, outbound messaging is off in
the device's Configuration policy, the agent is too old for requests, or the
caller lacks the permission.

### What Send does

In one transaction the server creates:
- a ticket with source `assist`, in the device's organization, linked to the
  device, assigned to the technician, with the subject;
- its Breeze Assist request for the chosen account, entry point `technician`;
- the first message as a public staff comment by the technician.

Then it tells the device, and the console joins the technician live. A join
that fails leaves a good ticket and offers Retry join.

The thread opens with a neutral line, "Sam started this request", followed by
Sam's message as Sam's. This holds on the ticket, in the dock, on the phone
and in Breeze Assist, and after a merge or a continued request.

A technician-started ticket has no response target: nobody is waiting for a
first response, so the response clock neither runs (it would breach while the
technician waits for Dana) nor is stamped at zero seconds (it would flatter
the response figures). Its resolution target applies as on any ticket (owner
ruling, section 18). The ticket is not marked "Wants a person".

### After Send

The dialog closes, a toast names the ticket as a link, and the dock opens on
Ticket reply for it. The page underneath has not changed.

### On the person's computer

The request appears in Breeze Assist → Requests like any other. Breeze Assist
raises an operating-system notification ("IT sent you a message") and badges
its icon; opening either lands on that request. It never takes focus by
itself. With an agent that predates this phase, the request still arrives and
badges the icon; only the direct jump from the notification is missing.

### Policy and permission

- Start chat obeys `endpointMessaging.enabled` in Configuration policy →
  Breeze Assist, as the retired chat and Send message do. No new setting.
- `endpointMessaging.allowUserReply` loses its meaning: a person can always
  answer a request. It is removed from the policy editor and ignored by the
  server; stored values are left alone.
- The caller needs the permission that gates the retired chat today, plus
  ticket write and access to the device.

## 6. The dock and Ticket reply

### The shell

`AiChatSidebar` and `HelpPanel` are mounted separately today and share only
their geometry (`layout/rightDockPanel.ts`). They become tools of one dock
shell that owns position, width, the narrow-screen overlay, focus and
dismissal. One tool is visible at a time; each keeps its state while hidden.
Breeze AI and Help must behave exactly as before; this is a move, not a
redesign.

### Ticket reply

Shows, top to bottom:
- the ticket number and subject as one link to the ticket; the organization,
  the device (link) and the OS account;
- the live line: "● Live" with Leave live, or "Sam is live" with Take over
  live, or Join live;
- the public messages, oldest of the recent window first, with a way to load
  earlier ones, and the neutral opening line;
- the public composer with attachments and the read-only "via Breeze Assist"
  line;
- Open ticket.

It is the same thread and composer component as the ticket's, in a compact
mode that hides internal notes, AI drafts, templates and the checklist nudge.

### When it appears

| Trigger | Result |
|---|---|
| Send and join in Start chat | Dock opens on Ticket reply |
| Technician is live on a ticket and leaves its page | The reply is carried; the dock's Ticket reply button appears with a live dot. The dock opens if it was closed and no other tool is in use; otherwise only the button changes |
| **Keep reply open** on a Breeze Assist ticket's composer | Carried without joining live |
| The carried ticket's page is opened | The page takes the composer; Ticket reply shows nothing for it |
| Another ticket's page is opened | Ticket reply collapses to its header button; it does not show a second composer beside that ticket's |
| Close (×) on Ticket reply | Stops carrying. If live, it asks: leave live, or cancel |
| The ticket is closed, merged or continued elsewhere | Live ends; Ticket reply says what happened with a link to the surviving ticket |
| The organization scope changes to one that excludes the ticket | Live is released; the carried reply is put away |

Only one reply is carried at a time. Starting or joining another offers to
leave the current one; its draft is kept with its ticket.

A new message never switches the dock's visible tool and never takes focus.

### The shared session

One store, living with the dock, holds for the carried ticket: its id, the
public draft, pending attachments, pending sends, the scroll anchor and the
live claim. The ticket page reads and writes the same store, so page and dock
are two views of one thread. The draft survives a reload; an attachment that
had not finished uploading must be attached again, and the composer says so.

## 7. Live

Unchanged: the 20-second renewal, the 45-second expiry, the 25-second hidden
limit, the 3-second thread refresh while live, and the lines the person sees.

Changed:
- **Session, not page.** The dock's session owns the claim and the heartbeat.
  Moving between the ticket and the dock does not release and rejoin.
- **One claim per client.** A join returns a claim id. Renew and leave must
  present it, so a stale tab or a phone cannot renew or release a newer claim.
- **Take over live is explicit.** Today a join by a second technician
  silently replaces the first. Now, when someone else is live, a plain join is
  refused with their name, and the control reads Take over live with a
  one-line confirmation. The previous holder sees "Alex joined live" and keeps
  their draft.
- **Continue live here.** The same technician joining from another client is
  offered this; the old client is told it moved.
- **One live ticket per technician.** Joining a second ticket while live on
  another is refused with the first ticket named; the console offers to leave
  it.
- Live ends on Leave live, hidden for 25 seconds, sign-out, ticket close,
  scope change, or takeover. It never closes the ticket and never blocks an
  ordinary public reply.

## 8. A person replied

### The event

`ticket.requester_replied`, committed with the message, once per accepted
public message from the customer's side of an existing ticket:

- a Breeze Assist reply, including an attachment-only reply;
- an inbound email on an existing ticket, from the requester or from another
  person on the thread (a copied colleague counts: someone answered);
- a portal comment by the requester or another portal user of that
  organization;
- a reply to a closed request that continues as a new linked ticket (the
  event names the new ticket; there may be no comment).

The event is durable (it cannot be lost between the message committing and
the notification being queued) and internal: it drives technician
notifications only. It is not published to webhooks, automations or the
Partner API in this phase; `ticket.commented` stays the public signal.

It carries ids only: event, organization, ticket, optional comment, optional
previous ticket, the channel, and who was live at that moment.

Not raised for: a new ticket's first message (that is `ticket.created`), a
staff or AI message, an internal note, or a message held for review.

### Recipients

1. The assignee and the technician who is live, deduplicated.
2. If neither exists or is eligible: the technician who last replied publicly.
3. For a continued request, whose new ticket has no assignee and no replies
   yet: steps 1 and 2 are applied to the ticket it continues. Assignment of
   the new ticket is not changed by this.
4. If nobody: no personal push. The ticket shows under Unassigned as waiting,
   and the users who hold ticket management for that organization (partner
   users with access to it included) get a bell row, capped at 25 users per
   event.

Every recipient is re-authorised at delivery exactly as ticket pushes are
today (same partner, active, ticket read, organization access, and the
device's site for a device-bound ticket). A technician who is live on that
ticket in a visible client gets nothing: the message is already in front of
them.

### Channels

| Where | Behaviour |
|---|---|
| Bell | One row of type ticket per event and recipient, deduplicated; the row links to the ticket at the message |
| Console toast | When the bell stream announces the row and that thread is not on screen: "Dana replied on T-10482", linking to the ticket. One toast per ticket per burst |
| Dock | If that ticket is the carried reply, the message appears there and the dock's button shows unread; no toast |
| Phone push | To recipients from steps 1 to 3 only, under the existing throttle and quiet hours. Reason `requester_reply`. Text: who and which ticket, never the message |

Opening the thread (page, dock or phone, in the foreground) marks that
ticket's reply notifications read for that technician.

### Filters and preference

- Tickets gains **Unread replies** (tickets with an unread reply notification
  for me) and **Waiting for technician** (open tickets whose last public
  message is the requester's). Both are filters on the Tickets list in the
  shared filter language, on console and phone.
- Personal ticket notification preferences gain **A person replies**, default
  on, beside "assigned to me" and SLA. It governs the phone push; the bell
  row is always written.

## 9. Channel and author role

`ticket_comments` gains two nullable columns:
- `channel`: how the message came or went: `assist`, `email`, `portal`, or
  `console` (written by staff in Breeze and not tied to one delivery yet).
- `author_role`: `requester`, `participant` (another person on the customer's
  side), `technician`, `ai_assistant` or `system`.

Every writer sets both from this phase on. Rows written before are left null
and read through today's derivation, behind one shared projection used by the
console, the portal, Breeze Assist and the phone, so the four agree on who
wrote what. The thread shows the channel as quiet metadata beside the time
("Dana · Email · 10:38"), never as a coloured bubble.

The composer shows "Reply to Dana · via Breeze Assist" (or "via email").
In this phase it is information; phase 2 makes it a choice.

## 10. Retiring the ticket-less chat

| Step | When |
|---|---|
| The device record's Chat tab is removed; `#chat` and `#chat/<id>` open the Tickets tab | this release |
| Opening a new ticket-less chat is refused by the server with a code the console maps to "Use Start chat" | this release |
| A chat that is open at upgrade can finish: sending and closing keep working until it closes or expires (30 minutes idle) | this release |
| "Earlier chats" on the device's Tickets tab: a read-only list for users who could read them before, shown while the device has a chat whose messages still have their text (message text is cleared at 90 days; the chat records themselves are kept for 13 months) | this release |
| The Windows-only chat pop-up is removed from Breeze Assist, and the chat commands from the agent | this release's agent and Assist |
| The chat routes, tables and shared validators are deleted | a later release, once the 13-month record retention has emptied the tables; recorded in the release to-do |

An older agent keeps its chat code and never receives a chat command again.
One-way Send message and its history are not touched.

## 11. Phone

- **Push**: the app learns the reason `requester_reply` and routes it to the
  ticket screen at the message. Installed builds drop a push whose reason
  they do not know, so the server sends this reason only to a phone whose
  recorded app version knows it. A technician on an older build gets the bell
  row and no push for replies. A tap never joins live.
- **Ticket screen**: for a Breeze Assist ticket, the live line with Join
  live, Take over live, Continue live here and Leave live; the 3-second
  refresh while live; live released when the app leaves the foreground; the
  neutral opening line; channel beside each message.
- **Device screen**: Start chat in Actions, as a sheet with the same Who,
  open requests, message and explanation. Send and join opens the ticket
  screen in public reply mode.
- **Tickets**: the two filters. Settings: the preference switch.
- Internal note stays the default composer mode; Reply and Start chat open
  public reply mode.

## 12. Server contract

| Endpoint | Contract |
|---|---|
| `GET /devices/:id/assist-recipients` | `{ available, reason?, recipients: [{ ref, displayName, signedInNow?, openRequests: [{ ticketId, number, subject }] }] }`. `ref` is opaque. `reason` is one of the refusal codes below |
| `POST /devices/:id/assist-requests` | `{ recipientRef, subject, message, clientNonce }` → `{ ticketId, ticketNumber, requestId, commentId, created }`. A retry with the same nonce returns the first result |
| `PUT /tickets/:id/assist-presence` | Join. Returns `{ claimId, live, expiresInMs }`. With `?takeover=1` replaces another technician. Refusals: `presence_held` (someone else, with name), `live_elsewhere` (this technician, with the other ticket) |
| `PUT /tickets/:id/assist-presence?renew=1&claim=<id>` | Renew. `presence_moved` when the technician's own claim moved to another client; `presence_taken` as today |
| `DELETE /tickets/:id/assist-presence?claim=<id>` | Leave; ignored when the claim is not the current one |
| `GET /tickets` | Accepts the two new filters and returns `unreadReplies` per row in the shared summary shape |
| `PATCH` personal ticket notification preferences | Accepts the new switch |

Start refusal codes: `requests_off`, `messaging_off`, `agent_unsupported`,
`no_recipient`, `recipient_changed`, `no_permission`, `rate_limited`.

Start rules
- Interactive staff session, the permissions in section 5, and a per-caller
  rate budget.
- The server re-reads the recipient at submit: same device, same
  organization, same ownership, credential still valid. Otherwise
  `recipient_changed` and nothing is created.
- The device's organization is the ticket's organization. The caller's
  organization access is checked through the device.
- Runs on the request path under the caller's database context; no system
  context.

Data changes

| Change | Tenancy and registration |
|---|---|
| `ticket_comments.channel`, `.author_role` (nullable, with checks) | Existing ticket-child table. Export-policy classification for both columns |
| `assist_requests.entry_point` check gains `technician` | Existing organization table; the person's own create validator is unchanged |
| Ticket outbox event check gains `ticket.requester_replied` | Existing table |
| `ticket_push_preferences.replies_enabled` (default true) | Existing user-scoped table; export classification |

No new table. Migrations are idempotent, sort after the newest shipped one,
and must run as a role that is not a superuser.

Presence stays in Redis. The stored value gains the claim id and the client
kind; a second key per technician records the ticket they are live on.

## 13. Versions

- Start chat needs an agent and Breeze Assist that carry Requests (the
  release that introduced them). Older agents answer `agent_unsupported`.
- The direct jump from the notification to the request needs this release's
  Breeze Assist; the version constant is set to this release's number.
- The server sends `requester_reply` only to phone builds at or above the
  app version that introduces it.

## 14. Design rules, and the statements the PRs must carry

- Rule 3: Start chat is defined once and offered by every device action host;
  a test fails if a host omits it.
- Rule 8: one dialog on console; the phone sheet has the same fields.
- Rule 9: created, joined, waiting and failed are different answers; every
  web mutation goes through `runAction`.
- Rule 12: stated exception for the carried reply (section 4).
- Rule 14: the dock addition from the frame lands in
  `docs/agents/ui-coherence.md` with the dock shell.
- Rule 15: the states in sections 5 and 6.
- Settings rule 9 statement: outbound contact, home Configuration policy →
  Breeze Assist, policy level, existing resolver, 1 place before and after;
  `allowUserReply` removed (1 → 0); reply push preference, personal, existing
  resolver, 0 → 1.

## 15. Acceptance

1. From the Devices list, Sam starts a chat with Dana on DESK-014. Sam is
   still on the list; the dock shows the thread; a ticket exists, assigned to
   Sam, opening with "Sam started this request".
2. Dana gets a notification, opens it, lands on the request, sees "Sam is
   here now", and answers. The answer appears in the dock within seconds.
3. Sam opens the device record, runs a script, answers Dana from the dock,
   then opens the ticket: the composer is on the ticket with the same draft,
   and the dock shows nothing for it.
4. Sam leaves live and closes the console. Dana replies. Sam's phone gets one
   push; tapping it opens the ticket at the message without joining live.
5. Alex opens the ticket while Sam is live: sees "Sam is live", can only take
   over by confirming; Sam is told.
6. On a device with two eligible accounts nothing is preselected; on a device
   with none, Start chat explains and offers Create ticket.
7. A requester's email reply on an ordinary email ticket reaches the assignee
   by bell and push; an unassigned one reaches no phone.
8. The same on Windows, macOS and Linux for steps 1 and 2.
9. A device's `#chat` link opens its Tickets tab; no new ticket-less chat can
   be opened from any client.

Before release: the agent and Breeze Assist changes get the upgrade-in-place
lab legs on Windows and macOS, and the Linux Assist check.

## 16. Risks

1. **Wrong recipient.** Mitigated by explicit choice, the opaque reference
   re-read at submit, and saying when an account is shared.
2. **Presence regressions.** Live already works; moving it to the session and
   adding claims touches every path. Keep the timings, and test two tabs, two
   technicians, and console plus phone.
3. **The dock move breaks Breeze AI or Help.** It is a move with no behaviour
   change, landed and verified before Ticket reply is added.
4. **Notification volume.** Email replies notify for the first time. The
   unassigned rule and the burst rule are the limits; watch the first week.
5. **Old phone builds** drop an unknown push reason. The server's app-version
   check is what keeps a technician from getting a push that does nothing.
6. **Two events for one message.** `ticket.commented` and
   `ticket.requester_replied` both exist for a reply. Only the notify worker
   consumes the new one; no existing consumer may start reading it.

## 17. Calls made in this document (owner may overturn)

- Eligible accounts: used Breeze Assist on the device in the last 30 days.
- A reply from anyone on the customer's side notifies, not only the requester.
- A continued request notifies the people from the ticket it continues.
- The unassigned fallback is a bell row for at most 25 ticket managers, never
  a phone push.
- The new event stays internal in this phase.
- Older phone builds get no reply push.
- "Earlier chats" follows the 90-day text retention; the tables go after 13
  months.

## 18. Owner ruling

A technician-started ticket has no response target; its resolution target
applies. Asked with the alternatives (answered at zero seconds, or the normal
clock) on 2026-12-13; the owner's answer: "agree".

## 19. Left to the builder

Component and store boundaries; the dock shell's API; stream or poll for the
carried thread; how the new event reaches the notify worker durably (today
only two outbox event types are bridged to it); where the 30-day account
history is read from; exact copy and locale keys; how "signed in now" is read per
platform; the retired chat's permission name; the burst window for toasts;
the wave split (a natural seam: API contracts; the dock shell move; Ticket
reply and Start chat on the console; notifications; phone; agent and Breeze
Assist; retirement and docs).

## 20. Corrections found while planning (2026-12-13)

The plan (`docs/superpowers/plans/ticketing/2026-12-13-conversation-phase-1-start-chat-and-ticket-reply.md`,
"Plan calls") records where reading the code changed a detail of this
document. The ones that alter a statement above:

- Section 6: on narrow screens the dock keeps today's overlay with a backdrop
  and gains Escape and focus return. It does not use the shared `Drawer`,
  which unmounts its contents.
- Section 8: "who was live at that moment" is captured for Breeze Assist
  replies only; for email and portal replies the worker reads who is live at
  delivery. Mail from the partner's own users does not raise the event.
- Section 8: the "A person replies" switch exists on the phone only; the
  console has no editor for ticket push preferences.
- Section 12: joining also takes `client` and `switch`, and the ticket carries
  who is live. Clients built before this phase keep today's behaviour for one
  release. The export classifications do not apply (neither table is in the
  export registries' scope).
- Section 13: no Breeze Assist version constant is needed for the direct jump;
  an older build ignores the new field. The phone push gate starts closed and
  opens in the same change that sets the phone's store version.
- Section 5: ended Breeze Assist sign-in records are kept 31 days (they were
  kept 7) so the 30-day eligibility window can be read from them.
