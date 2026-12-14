---
title: Breeze Assist as a first-class end-user app
status: approved by Todd 2026-12-04; amended the same day from plan recon (§17)
date: 2026-12-04
builds_on:
  - helper/2026-10-26-on-device-dialogs-design.md (prompt host, promptIdentity, branding delivery — epic #10190)
  - helper/2026-10-12-endpoint-messaging-and-live-chat-spec.md (message cards, technician live chat — #8740)
  - ai-mcp/2026-10-29-wisp-on-device-design.md (Wisp in Assist — #11314; this spec delivers part of its identity foundation early)
absorbs: "#13120 (device info tab), #9849 (tray links and icon), #4104 (one-touch ticket), #3871 (chat to ticket), #11718 (naming)"
mockups: helper/2026-12-04-breeze-assist-first-class-mockups.html
plan: docs/superpowers/plans/helper/2026-12-04-breeze-assist-first-class.md
tracking_issue: LanternOps/breeze#13240
---

# Breeze Assist as a first-class end-user app — design

## 1. Intent

Breeze Assist is the app an MSP's customer sees on their own computer. Today it opens into a chat box. A person who finds it in the tray cannot tell whose it is, what it is for, how to reach a human, or which computer they are on.

Todd, 2026-12-03: *"it's just like a plain thing right now and we need to make it a first class app."* The people it must work for are "end users of customers who might wonder what the heck the thing is."

After this work, a person who opens Assist sees their IT company's name and colour, three plain things they can do, and the name of their computer. They can ask the assistant, send a request to a person, follow that request, and hear back in the same window.

## 2. Goals, non-goals, anti-goals

**Goals**

1. A home screen that answers "what is this and whose is it" without a tour.
2. A welcome screen for first use, reachable again at any time.
3. "This computer": what a help desk asks for on the phone, readable when the network is down.
4. Requests: create one from a form or from the assistant chat, see your own, read the technician's public replies, reply.
5. A way to ask for a person, and a technician joining live in the same thread.
6. The MSP's identity throughout: name, logo, colour, tray icon, support contact.
7. One visual standard across Assist's main window, following the OS light or dark setting.
8. Windows, macOS and Linux.

**Non-goals** (each has a home elsewhere)

- Sign-in, a contact-linked requester, "my tickets on every device", AI-drafted care check-ins: Wisp on device (#11314).
- Self-service fixes from the tray (#13121): needs its own security design.
- A live chat queue with hours, routing and presence for a whole team.
- Known-outage banner (#11314 W05), software catalog (#10276), Assist in Remote Desktop sessions (#11721, #12316).
- Changes to the Files tab (Workspace extension), to plan-event rendering in the assistant, or to the security windows (consent, caller verification, session banner, elevation).
- More tabs. Todd, 2026-12-04: "we might want other tabs but we can do that later." The shell must make a new tab cheap to add.
- Typeface alignment across Breeze surfaces. No issue tracks it yet. Assist keeps Inter.

**Anti-goals** (failures even if everything works)

- Assist opening itself.
- A person seeing another person's request, or any internal note.
- A request lost without the person knowing: a send either confirms or keeps the draft.
- The assistant filing a ticket that the person did not send.
- Ticket content on a lock screen through a desktop notification.
- An MSP colour that makes text unreadable.
- Welcome copy that claims something the app does not do.

## 3. Screens

Approved by Todd from mockups on 2026-12-04. The mockup file named in the header shows all of them; the sketches below are the contract, the mockups are the look.

**Structure: home first.** Tabs: Home · Assistant · Requests · This computer, plus Files when the Workspace extension provides it. The existing Notifications list keeps its current behaviour. The tab that opens first is a setting (§8); the default is Home.

**Style: branded header.** On Home and Welcome the MSP's colour fills a band at the top with their logo, name and the greeting. Every other screen has a slim neutral header with the logo, the name and the tabs. The MSP colour passes the existing contrast rule (`helperBrandingContrast.ts`) or the default palette is used.

**Which name goes where.** Two sources exist today and both stay; this feature adds no new home for a name or a colour.

| Slot | Source |
|---|---|
| The app's own name: window title, header ("Northwind IT Support"), tray tooltip and tray labels | Assist branding in the configuration policy (`displayName`), as today |
| Who the person is dealing with: "Send to {MSP}", "Provided by {MSP}", "{MSP} looks after this computer", "{MSP} replied to your request", the technician line, the contact card | The partner name from `resolvePromptIdentity`. An org-level editor cannot change it (the #9396 rule for sender slots). |
| Logo | `resolvePromptIdentity` (the only source with one) |
| Colour | Assist branding colour when set, else the identity colour, else the default |
| Welcome title and message | Assist branding (`welcomeTitle`, `welcomeMessage`), as today |

### 3.1 Home

```
┌──────────────────────────────────────────────────────────────┐
│ [N] Northwind IT Support                        (MSP colour)  │
│ Hi Dana. How can we help?                                     │
│ This is how you reach Northwind IT, the team that looks       │
│ after this computer.                                          │
├──────────────────────────────────────────────────────────────┤
│ Home   Assistant   Requests (1)   This computer               │
│                                                               │
│ [✦] Ask the assistant               │ THIS COMPUTER           │
│     Answers and quick fixes         │ DANA-LT-042   [Copy]    │
│ [✉] Send a request to Northwind IT  │ Signed in  Dana Lopez   │
│     A person will reply here        │ IP         10.0.4.23    │
│ [☰] My requests (1)                 │ System     Windows 11   │
│     "Printer…" · Sam replied 2 h ago│ Serial     5CG1234XYZ   │
├──────────────────────────────────────────────────────────────┤
│ Provided by Northwind IT                    What is this app? │
└──────────────────────────────────────────────────────────────┘
```

- Tiles appear only for what is available. No assistant tile or tab when the MSP has switched the assistant off (a new switch, §8) or AI is not set up for the partner. Requests unavailable (§5.6): no request tiles, and the MSP's contact card takes their place.
- When the assistant is on but cannot answer right now (the org's AI allowance is used up), the tab stays, says so plainly, and offers "Send a request".
- With no connection, Home still shows the computer card and the MSP's phone number from the last-known identity.

### 3.2 Welcome

Shown the first time each OS account opens the window, and from "What is this app?". It has the branded band ("Welcome, Dana. Northwind IT looks after this computer. This app is how you reach them."), three rows (Ask the assistant · Reach a person · Messages from Northwind IT), a small picture of where the tray icon lives on this OS, and one button, "Get started".

- The MSP's existing `welcomeTitle` and `welcomeMessage` branding fields render here. The old name prompt (`UsernamePrompt`) is removed; the name comes from the OS account.
- Assist never opens itself to show Welcome. When the MSP turns on the first-run notice (§8), Assist raises one local desktop notification the first time it runs for an account ("{MSP} Support is on this computer"); clicking it opens Welcome. The notification text is local, catalogued copy.
- The privacy line under the button needs Todd's sign-off on wording, and must be true at every assistant permission level.

### 3.3 Send a request

One text box ("What do you need help with?"), a yes/no "Is this stopping you from working?", an optional screenshot, an optional "Best way to reach you", and a strip that says what is sent with it ("DANA-LT-042 · Dana Lopez · Windows 11 23H2"). Buttons: "Send to {MSP}" and Cancel.

- No subject or category field. The subject is the first line of the text, cut at a word near 80 characters. No model call is made for the form.
- "Stopping you from working: yes" sets the ticket priority to high; "no" leaves it normal. The answer is stored so routing rules can use it later.
- "Best way to reach you" is free text a technician reads. Nothing is sent to an address typed there.
- Reached from Home, the Requests tab and the tray's "Send a request". The remote-session indicator's "Report a problem" opens this form, pre-filled, instead of the assistant chat; when requests are unavailable it keeps today's behaviour.

### 3.4 From the assistant to a person

- The empty assistant chat shows a greeting and four suggested prompts from a fixed, translated set.
- "Talk to a person" sits in the chat header whenever requests are available.
- When the assistant cannot resolve something it may propose a request. A card appears in the chat with a drafted subject and summary, a line saying what is included, and Send · Edit · Not now. Nothing is filed until the person presses Send.
- "Talk to a person" produces the same card with the request marked as wanting a conversation.
- After Send, the person lands in that request's thread.

### 3.5 A request thread

Left: the person's requests with one of three states (Open · Waiting on you · Done). Right: the thread.

```
            You sent this request · today 10:02 · T-2026-1042
 Sam Rivera · Northwind IT · 10:09
 Hi Dana, I can see the printer dropped off the network…
 ● Sam is here now. Replies are live.
                              Yes. It has a blinking orange light.
 [ Reply to Northwind IT…                               Send ]
```

- State mapping: `new`, `open`, `on_hold` → Open; `pending` → Waiting on you; `resolved`, `closed` → Done.
- Asynchronous replies and a live technician are the same thread. When the technician leaves: "Sam has left. This request is still open."
- A reply on a Done request does what an email reply does today: on a resolved ticket it adds the comment and reopens it; on a closed ticket it creates a new, linked ticket. That new ticket gets its own request row with the same owner, and the thread shows the two as one conversation.

### 3.6 This computer

The computer name large, with "Copy name" and "Copy all details". Then: signed-in account, IP addresses, serial number, model, system version, last restart, storage, memory. Beside it, "Your IT team": name, phone, email, hours. Footer: connection state, last check-in, Assist version.

- Values are read on the computer so the screen works offline. Where the OS does not let a normal account read a value (serial number on Linux), Assist uses the server's record and keeps the last-known value.
- "Copy all details" copies a plain-text block a person can paste to a technician.

## 4. Identity: who the person is

**Requirement.** Everything personal in Assist — requests, and the assistant's conversations — belongs to one OS account on one enrolled device, and the server enforces that. A name reported by the app is display text only.

**Mechanism** (the per-person credential designed in the Wisp-on-device plan, Tasks 3–5, built here):

1. The agent already learns from the operating system which account owns an Assist connection. For that account's session it asks the API to mint a short-lived Assist credential.
2. The API stores the credential's hash with the device, the org, the account's durable key and display name, and an expiry. It returns the credential to the agent, which hands it to that session only.
3. Assist sends it on its HTTPS calls. The API derives the owner from the credential, never from the request body.
4. The credential is refreshed before expiry and revoked on logoff, re-enrolment, a device or org move, and when Assist is turned off by policy.

**Rules**

- Ownership is recorded against a durable account key (Windows: the account SID; macOS and Linux: the uid plus evidence that it is the same account, never the uid alone). The Windows session id binds a credential, not ownership.
- Requests and the assistant's routes (session list, messages, stream, tool results, flag, delete, screenshots) all require the per-person credential once a device can mint one. On such a device the per-device credential no longer reaches any of them.
- Assistant conversations created before a device gains per-person credentials have no owner and stop appearing. They are not migrated.
- Devices whose agent cannot mint yet keep today's assistant behaviour and do not get Requests.
- The switch is rolled out per partner (our own tenant first), then becomes the default; the flag is a rollout tool, not a setting. Once a device has minted a credential for an account, the change is not undone for that device.
- When a credential cannot be minted or refreshed (the agent has lost its connection), the personal screens say they are reconnecting. Assist does not fall back to the per-device credential. Home, This computer and the contact card keep working.
- The release notes say that earlier assistant conversations no longer appear.
- People who share one OS account are one person to Breeze.
- Sessions Assist does not run in today (Remote Desktop and terminal-server sessions) are out of scope and get no credential.
- The Workspace extension's Assist routes keep their current authentication in this feature; moving them to the per-person credential is that extension's follow-up.

The Wisp-on-device plan is amended so its Tasks 3–5 point here. The table keeps the name planned there (`helper_principal_tokens`) so that feature builds on it unchanged.

## 5. Requests

### 5.1 Data

- `ticket_source` gains `assist` for both entry points.
- A new table, one row per request, keeps what must not change after creation: ticket, org, device and its enrolment, owner key, owner display name, entry point (`form` or `chat`), the assistant session if any, "wants a person", "stopping work", the contact hint, and the person's read cursor. Working name `assist_requests`.
- On the ticket: `deviceId` set; `submitterName` is the agent-resolved account name; `requesterContactId`, `submittedBy` and `submitterEmail` stay empty. A technician sets the contact by hand in the existing ticket UI.
- Creation goes through `createTicket`, so a partner with service management off creates nothing.

### 5.2 What a person can read

- Only requests whose owner key is theirs, created on this device's current install (the agent id it has now), in the device's current org.
- Only public, undeleted comments, and only attachments on those comments. Attachment downloads repeat the same check.
- The technician's display name and the MSP's name. Nothing else about the ticket.

### 5.3 Writing

- Create and reply are idempotent (a client nonce) and rate-limited per person and per device. Upload bytes are limited the same way.
- A person's reply is a public comment written by a requester-side writer: it raises the same inbound signals an email reply does, and it never counts as the technician's first response for SLA.
- A screenshot is taken only when the person asks, with Assist hidden, and shown for approval before it is attached. Pasting or dropping an image works too, which covers a Mac where screen recording has not been granted. Limits and types follow `ticket_attachments` (10 MB; JPEG, PNG, WebP).
- A chat hand-off sends the summary the person previewed as the ticket description. The full assistant conversation is not copied onto the ticket; the ticket links to it and the technician opens it in the console.

### 5.4 Talk to a person, and joining live

- "Wants a person" is a flag on the request. Technicians see a badge on the ticket and can filter the list by it.
- "Join live" in the technician's ticket view marks them present on that thread. Presence expires on its own when they stop.
- While a technician is present and the person has the thread open, both sides refresh fast (a stream or a short poll). Messages are ordinary public comments, so nothing is lost if either side drops.
- The existing ad-hoc technician chat (started from a device page, Windows console session, no ticket) is unchanged and keeps its own window. Folding it in would create a second transcript with different delivery rules.

### 5.5 Hearing back when Assist is closed

- The API keeps a small revision number per (device, owner) and advances it when a technician posts a public comment or a request changes state.
- The agent's existing check-in response carries the revisions for that device, only for owners who have requests. The agent forwards a change to the matching Assist session over the existing local connection. No ticket text passes through the agent.
- Assist then asks the API for its unread count with its own credential, shows a badge on the tray icon, and raises a local desktop notification: "{MSP} replied to your request." No subject, no message text.
- Read cursors live on the server and are reconciled when Assist starts, reconnects or opens.
- Latency is at most one check-in (60 s by default). An open thread does not wait for it.

### 5.6 When requests are unavailable

Requests are hidden, not shown disabled, when any of these is true: the MSP turned them off (§8), service management is off for the partner, the agent cannot mint a per-person credential, or the rollout flag is off. Home then shows the MSP's contact card.

### 5.7 Technician side

- Tickets show the source "Breeze Assist", the device, and the account line: "OS account dlopez on DANA-LT-042, confirmed by the Breeze agent. Not linked to a contact."
- A link to the assistant conversation when the request came from chat.
- The "wants a person" badge and list filter, and Join live in the ticket conversation.
- A merge that involves an Assist request is refused unless both tickets belong to the same person on the same device.
- The Partner API and MCP ticket tools report the new source. It is an additive enum value and is called out in the API changelog.

## 6. Looks, language and names

- One restyle of Assist's main window on the existing `--ws-*` tokens. Light or dark follows the OS; the stored theme switch goes away.
- Keyboard reachable, visible focus, screen-reader labels, and the forced-colours support the prompt cards already have. The layout holds from 360×520 to 920×640.
- Every string, old and new, is in the eight shared locales. Today the main window has two. Each wave lands its strings in all eight.
- "Breeze Helper" becomes "Breeze Assist" wherever a person can read it (#11718). Identifiers the agent matches on (install directory, MSI display name) do not change.
- The assistant's approval popup posts to a route the API no longer has (inferred from a read of the code; not reproduced). The first wave confirms and either repairs or removes it.
- The assistant's instructions learn the MSP's name and that it can propose a request.

## 7. Tray

- **Icon.** An optional square icon the MSP uploads (PNG, at least 64 px, at most 64 KB). It travels to the device as bytes through the agent's branding channel, pinned by hash, exactly as the logo does; the device never fetches a URL. Any failure falls back to the Breeze icon. A wide logo is not shrunk into an icon automatically.
- **Tooltip.** "{MSP display name} Support", or "Breeze Assist" when no identity is set.
- **Menu.** Open · Send a request · My requests (when any are open) · This computer · Open portal · the MSP's custom links · the existing notification and chat entries. No Exit item, as today.
- **Custom links** (#9849). Up to eight, `https://` only, label up to 40 characters, opened in the default browser. No local programs.

## 8. Settings (Rule 9)

| Setting | Home | Level | Resolver | Places before → after |
|---|---|---|---|---|
| Support phone and email | Settings → Partner → Company, beside the company contact that is already there. Blank falls back to the company phone and email. | Partner default. The portal keeps its org override; Assist shows the partner value only, and the field says so. | `resolvePromptIdentity`, extended | 1 (org portal branding) → 1 concept with a partner default and the existing org override |
| Support hours | The partner's default business calendar (existing) | Partner | existing | unchanged |
| Assistant in Assist | Breeze Assist tab of the configuration policy, new switch, default on | Partner default → org override through the policy | `helperSettings.ts` | 0 → 1 |
| App name, welcome text, colours | Breeze Assist tab (existing) | unchanged | `helperBranding.ts` | unchanged |
| Partner name, logo, colour | Settings → Partner → Branding (existing) | unchanged | `resolvePromptIdentity` | unchanged |
| Tray icon | Settings → Partner → Branding, beside the logo | Partner | `resolvePromptIdentity` | 0 → 1 |
| Requests in Assist | Breeze Assist tab of the configuration policy; the existing "Request support" switch, relabelled | Partner default → org override through the policy | `helperSettings.ts` | 1 → 1 |
| This computer tab | Same tab; the existing "Device info" switch | same | same | 1 → 1 |
| Tab that opens first | Same tab, new | same | same | 0 → 1 |
| Custom tray links | Same tab, new | same | same | 0 → 1 |
| First-run notice | Same tab, new, default off | same | same | 0 → 1 |

- The portal falls back to the partner's support contact when an org has none. *(The builder may split this out if it grows.)*
- The device shows the partner's phone and email only. An org-level editor must not be able to change who a person is told to call. This is a stated exception to "the org always wins" and the settings screen says so beside the field.
- #13016 (Assist settings in configuration policies not taking effect) is confirmed or fixed before any new setting is added to that tab.

## 9. Tenancy and data model

- `helper_principal_tokens`: device-scoped with a denormalized `org_id`. RLS enabled and forced in the creating migration.
- `assist_requests`: `org_id`, `ticket_id`, and the device it was sent from (`origin_device_id`, which never changes). It is a ticket-linked child with a denormalized org, so it registers in the ticket org-move lists as well as the org cascade, merge and export lists. When the device is deleted the row detaches from the device and stays with its ticket. The row always follows its ticket's org. A device org move already moves the tickets bound to that device (`moveDeviceOrgInTransaction.ts`), so the request row moves in the same transaction, in the lock order the two movers share.
- The per-(device, owner) revision is derived from the request rows; there is no separate store.
- `ticket_source` gains a value: check every exhaustive switch, filter list and locale label.
- Every table above is registered in each list `docs/agents/tenancy-rls.md` names for its shape, and every new column on an org-cascade table gets an export-policy class (any jsonb is `excludedOpen`).
- The tray icon lives in `partners.settings.branding`, and the support contact in `partners.settings.contact`; no new table.

## 10. Security and safety

- Credentials are minted only for sessions the agent has verified, delivered only to the owning session, short-lived and revocable. Minting, binding and the "another account sees nothing" check are the review focus of the identity wave and get an independent security review.
- No server-authored free text reaches a notification or a security window. Thread content is fetched by Assist with the person's credential and rendered with the existing safe-markdown path.
- The device never fetches remote images. Icons and logos arrive as verified bytes.
- The assistant proposes; the person sends. The create route does not accept a request from the model's side of the conversation.
- Custom links are `https://` only and are set by the MSP, never by a device.
- Everything in `agent/` and `apps/helper/` ships to customer machines: each capability is advertised by version and refused closed by an older peer.

## 11. Platforms

| | Windows | macOS | Linux |
|---|---|---|---|
| Home, Welcome, This computer, tray | yes | yes | yes |
| Requests, per-person assistant history | console session | desktop session | desktop session |
| Screenshot | capture | capture when screen recording is granted; paste or drop always | capture; paste or drop always |
| Remote Desktop / terminal-server sessions | no | n/a | no |

#12318 (Assist not starting on some Linux desktops) is closed; the Linux lab leg confirms it.

## 12. Approaches considered

**Where Assist opens.** Home first (chosen), assistant first with a side rail, or a small tray panel with a full window on demand. Home first answers "what is this" at a glance and gives requests equal standing with the assistant. The tray panel means two window modes on three OSes.

**Visual direction.** Quiet, branded header (chosen), or friendly. The branded header makes the MSP recognisable; the tinted "friendly" look is the hardest to keep readable across arbitrary MSP colours.

**Tickets now or later.** A plain ticket path now (chosen), leave tickets in Wisp on device, or reorder that feature. Tickets are the most-requested piece and do not need sign-in to be useful.

**Reaching a person.** Tidy the existing chat only, ticket-first hand-off (chosen), or a live queue. Ticket-first gives a way to reach a human without an MSP staffing a queue; a queue can be built on it.

**Who vouches for the person.**

| Approach | Trade-off |
|---|---|
| Per-device credential plus a reported name | Ships on today's agents; a reported name is not proof of who is asking. Rejected. |
| Relay every action through the agent | Verified, but every list, reply and upload passes through the privileged agent and each new action needs an agent release. |
| Per-person credential issued through the agent (chosen) | Verified, direct HTTPS, and it is the foundation Wisp on device already planned. Needs one agent release. |
| Create on the per-device credential first, read later | Ships sooner, but leaves tickets that can never be safely given an owner. Rejected. |

**Where the conversation lives.** Public ticket comments as the single thread (chosen), or the existing device chat bound to a ticket. One store works on all three OSes and survives disconnects; binding the device chat makes two transcripts.

**Hearing back.** A revision on the agent's check-in (chosen), Assist polling while it has open requests, or a new prompt-host card. The revision needs no extra polling and no server text in a card; polling depends on state the client may have wrong.

## 13. Waves (proposed; the plan refines them)

| Wave | Content | Needs |
|---|---|---|
| W01 Shell and looks | Home, tabs, Welcome, restyle, OS light/dark, suggested prompts, accessibility pass, eight locales for the main window, approval popup confirmed and repaired, name prompt removed | Assist only |
| W02 This computer and contact | Local system details, extended device-info, partner support contact and its delivery, offline Home, first-tab setting | API, agent (identity payload), Assist, web |
| W03 Tray | MSP icon and delivery, tooltip, menu, custom links, user-visible naming | API, agent, Assist, web |
| W04 Identity | Per-person credential end to end; assistant routes behind it; per-partner rollout flag; the Wisp-on-device plan's Tasks 3–5 and their tests amended for the durable owner key | API, agent, Assist |
| W05 Requests | `assist` source, request table and registrations, create from the form, list, thread, reply, technician display | API, Assist, web |
| W06 Screenshots | Capture, preview, upload, download checks, paste and drop | API, Assist |
| W07 Hand-off | Proposal card, drafted summary, "talk to a person", badge and filter | API, Assist, web |
| W08 Live and hearing back | Presence, live thread, check-in revision, unread, tray badge, desktop notification | API, agent, Assist, web |
| W09 Docs and rollout | End-user and MSP docs, lab legs per OS, rollout flag | docs |

W01–W03 need no identity work and show the improvement first. W04 gates W05–W08. Requests roll out behind a per-partner flag, off by default, tried first on our own tenant.

**Sequencing.** Registered features with open waves go first (Todd's 2026-10-25 rule); this one queues behind them when registered. It does not depend on #10223.

**Other features.** #11314 keeps Entra sign-in, AI-drafted tickets, contact mapping, cross-device tickets and the care loop; its Tickets tab becomes an upgrade of the Requests tab built here. #13120, #9849, #4104, #3871 and #11718 are delivered by this feature.

## 14. Calls I made (check these while reading)

1. Support phone and email are partner-level on devices; an org override does not apply there.
2. The ad-hoc technician chat keeps its own window.
3. Assistant conversations from before the identity wave disappear rather than migrate.
4. The form makes no model call; the subject is the first line.
5. "Stopping you from working" maps to high priority.
6. Desktop notifications carry no ticket content.
7. The first-run notice is a local notification, default off, not a prompt-host card.
8. The tray icon is its own upload, never derived from the logo.
9. Contact linking stays in Wisp on device; a technician sets the contact by hand until then.
10. Assist keeps Inter.
11. Names follow the #9396 rule: the app's own name comes from the policy's Assist branding; every "who you are dealing with" slot uses the partner name.
12. A new "Assistant" switch, default on, lets an MSP run Assist with requests and no AI.
13. Per-person credentials roll out per partner and are not undone per device; there is no fallback to the per-device credential when minting fails.
14. "Report a problem" on the remote-session indicator opens the request form.

## 15. Review record

- **Advisor quorum (Codex, gpt-6.2-astra, xhigh, read-only, 2026-12-04).** Agreed: per-person credential over direct HTTPS; public ticket comments as the single thread; ad-hoc chat left independent; a new `assist` source. Adopted from Codex against my first position: no early create-only stage on the per-device credential; hearing back through the check-in revision instead of client polling; contact mapping deferred; requester replies get their own inbound writer so they do not count toward first-response SLA; merges involving an Assist request are restricted; ownership binds to a durable account key, not a session.
- **Builder check (fresh reader, 2026-12-04).** Four gaps closed in this revision: a request row follows its ticket on a device org move (§9); which branding source fills which slot (§3); the identity change gets its own rollout and a no-fallback rule (§4); what "assistant off" means (§3.1, §8). Also folded in: replies on resolved and closed requests (§3.5), the enrolment marker (§5.2), the business calendar (§8), and "Report a problem" (§3.3). Confirmed prerequisite: #13016 is still open.

## 16. Left to the builder

- How a screenshot is captured (in Assist, or by asking the agent's user helper), as long as §5.3 holds.
- Stream or short poll for a live thread, on both sides.
- Where presence lives.
- The evidence of account continuity on macOS and Linux.
- Column names beyond those inherited from the Wisp-on-device plan.
- The default window size, within §6.
- Whether "stopping you from working" and the `assist` source are exposed to routing rules in this feature.
- The shape of the tab registry.

## 17. Amendments after approval (2026-12-04, from plan recon)

These follow from reading the code for the plan. None changes what a person sees in the approved screens.

1. **Support contact home (§8).** The partner already has a contact on the Company tab. The support phone and email go there, not under Branding.
2. **Revision store (§5.5, §9).** The revision is derived from the request rows and advanced in the same transaction as the technician's reply. No separate table.
3. **Request row and devices (§9).** The row records the device it was sent from and is registered as a ticket child, so its org follows its ticket.
4. **Typeface (§2).** The issue cited for typeface alignment was wrong; none exists.
5. **#12318 (§11)** is closed.
6. **Install marker (§5.2).** The current install is identified by the agent id, which changes on re-enrolment and on reattachment. The enrolment timestamp named earlier can be empty and does not change on reattachment.
7. **Assistant conversation viewer (§5.7).** The console cannot open an Assist conversation today, so the link in §5.7 needs a small read-only viewer. It is in the plan (Task 32).
8. **Approval popup (§6).** Confirmed: the API removed that route on purpose. The popup is removed, not repaired.

A second advisor quorum (Codex, 2026-12-04) reviewed the plan's data and protocol contracts. Its record is in the plan.
