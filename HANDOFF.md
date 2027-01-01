# The first two weeks of a new customer: a read-only look
## State
Finished

- **Base:** `99a0e6ac1e` (`origin/fix/shared-parts-joined-22`). No product code was changed, no issue or pull request was opened.
- **Method:** reading the code and the documentation. No browser and no running stack. Where "tested" stands at a finding, a small scratch test showed it; the scratch files are deleted. A second reader tried to refute every finding: one was refuted in its first form and is rewritten in its smaller, proven form (17); eleven were narrowed; the rest held.
- **Short names in the proofs:** `W` = `apps/web/src/components`, `L` = `apps/web/src/locales/en`, `A` = `apps/api/src`, `D` = `apps/docs/src/content/docs`.

## In short
1. **Three quiet failures come first.** A new company can connect its support mailbox and get no ticket from any mail (1). It reads "All clear" while no CPU, disk or similar monitor is attached (2). Its patch windows run in UTC, and nobody asked for its time zone (4).
2. **The manual self-hosted install cannot be finished from its own page** (3).
3. **The server side is mostly honest.** In most findings the server or the documentation already knows the right answer, and only the page does not pass it on. Most are size S, or need only the web app or the documentation.
4. **Good examples are there to copy:** the empty pages of `/flows` and `/devices/unassigned`, and the quote page, which says when a quote was not emailed.

## 1. What I looked at

"Empty" means what the page shows before there is any data.

### Coming in
| Page | Good | Not good |
|---|---|---|
| `/register-partner`, "check your email", `/auth/verify-email` | The link waits for a click, so a mail scanner cannot use it up. A dead link offers a new one | Time zone and currency are never asked (4, 14) |
| `/login` | Returns to the page that was asked for | The quickstart never says which account to use (3) |
| `/setup` 1, account | Can be skipped; an email change is explained well | The example address is one that production refuses (3) |
| `/setup` 2, organization | "Typically your client's company name" prevents a common mistake; no second organization after a failed read | Calls your own company "Default Partner" (14) |
| `/setup` 3, regional | Takes the browser's time zone, and sets it on the first site too | The currency misses the first organization (14) |
| `/setup` 4, install the agent | Two tabs, one clear command | "Expire in 24 hours" (19) |
| `/accept-invite` | Separate panels for a dead and an unusable link | Always lands on `/`, whatever the role (22) |

### First devices
| Page | Good | Not good |
|---|---|---|
| `/`, no devices | One card, one button | The button does nothing for most roles (9); a billing colleague sees no card at all (22) |
| `/devices`, empty | The Add menu respects permissions | The text still orders people to add a device (9) |
| Add Device dialog | The expiry can be chosen and is shown | Says there are no sites when "All organizations" is chosen (10); step 3 only says "wait" (21) |
| `/settings/enrollment-keys` | Lets you choose the organization in place | The same empty text for everybody |
| `/devices/unassigned` | Best empty page for devices: says what belongs here and why it is empty | – |
| `/organizations`, `/sites` | The next step is on the page | A new organization is not selected afterwards, and the message names no organization |
| Organization record, Devices | Offers the button only to those who may use it | – |

### First alert, policy, ring, script
| Page | Good | Not good |
|---|---|---|
| `/alerts`, empty | With no devices it does not claim "all clear" | With devices and no monitors it does (2) |
| `/alerts/monitors` | The Recommended strip attaches all built-in monitors at once | The strip goes after the first customer; nothing watches for offline devices (12) |
| Alert delivery: channels, routing | The page says that a new channel delivers nothing until a routing row names it | Two other texts on the same page say otherwise, and no channel is marked (17) |
| `/configuration-policies`, list and new | Says that a new policy starts inactive | Missing in the attach dialog until activated (13) |
| `/patches`, Patches and Update rings | A ring that no policy uses says that it installs nothing | The documentation describes other steps (25) |
| `/scripts`, empty | – | Does not mention the script library (15) |
| `/flows`, empty | Best empty page of the product: what it is, an example, one step | – |

### First ticket, invoice and emails
| Page | Good | Not good |
|---|---|---|
| `/tickets`, empty | Does not claim that there are no tickets at all | Leaves out email as a way in (1) |
| Settings → Ticketing → Email | Explains each choice for unknown senders | Shows and copies an address whose mail is thrown away (1) |
| Email review queue | Convert and dismiss in place | Hides the reason; does not learn the sender (16) |
| Ticket reply | Names the person who gets it | The email does not hold the answer (5) |
| `/timesheet`, empty | One "Log time" on each day | – |
| `/billing/invoices` and New invoice | Says when work in another currency was left out | Does not say when work without a rate was left out (6) |
| Issue and send | Shows recipients and the text first | "Sent" without an email (8); promises online payment (18) |
| `/contracts`, `/billing/quotes`, `/settings/catalog`, empty | Say what belongs there and offer one step | – |
| Email: staff invitation, portal invitation, verification | Say how long the link works. If the invitation was not sent, the page offers the link | – |
| Email: ticket resolved | Carries the resolution note | "Reply to this email" goes nowhere useful (7) |

### The invited colleague, help and phone
| Page | Good | Not good |
|---|---|---|
| `/settings/users`, Invite | Resend works | Roles are names only, with no explanation (11) |
| `/settings/roles` | Permissions can be viewed; built-in roles can be cloned | The texts elsewhere say "add it to your role" (11) |
| Left menu | Most entries follow the permission | AI governance shows three tabs that refuse (24) |
| Help panel | Falls back after 15 seconds | Wrong page at several first addresses (23) |
| `/account/devices` (Trusted devices) | Clear revoke dialog | "Install the app" with no link (15) |
| What's New | Can be opened again | – |
| `getting-started/quickstart` | The guided script is complete | The manual path (3) |
| `features/setup-wizard` | – | Describes another product state (3) |

## 2. Three people, step by step

### The owner with two technicians, hosted
1. `/register-partner`: company, name, email, password. Then "check your email". Time zone and currency are not asked.
2. `/auth/verify-email`: one button, sometimes the password. Then the plan page or `/`. There is **no wizard**: the account counts as set up, with one organization and the site "Main Office" in UTC (4). A new company must set up a second factor first.
3. `/`: a card "No devices enrolled yet" with **Add Device** → `/devices#add-device`. Installer or command, then "Step 3 — Wait for connection". Nothing says that the device arrived (21).
4. `/alerts`: green "All clear" (2). The only hint is the small button "Set up monitors" → `/alerts/monitors` → Recommended → Attach. The dialog opens on "existing policy"; there is none, or it is inactive and not offered (13).
5. Alert delivery → Add channel. "Create one to start sending alerts." The test arrives, real alerts do not, until the routing row "Everything else" names the channel. One line on the page says so; two others say otherwise (17). The bell in Breeze works without it.
6. A second customer: the switcher stands on "All organizations", and Add Device says "No sites available. Please create a site first." The link leads to `/organizations`, where the site already exists. **That is a circle** (10). The Recommended strip is gone as well (12).
7. `/configuration-policies/new` → Patches tab → ring. The tab says that the site's time zone counts, but not that this is UTC (4).
8. Settings → Ticketing → Email: copies the address or connects the mailbox. No ticket ever appears (1).
9. `/settings/users`: invites two technicians as "Partner Technician". They cannot start a remote session (11).
10. `/billing/invoices` → New invoice from unbilled work. Hours without a rate are missing without a word (6).

**How they learn what comes next:** after step 3, only from the texts on empty pages. No page shows what is still open (monitors, delivery, email, time zone).

### The internal IT team with one organization, self-hosted
1. `getting-started/quickstart`, manual path: the API does not start, because two values are not mentioned (3). The guided script asks for them.
2. `/login` → `/setup`. Step 2 says: "Your own company (Default Partner) is already set up as the partner account." For an internal team, company and organization are the same, and the page does not say what to enter (14).
3. Step 3: time zone is right on the site and the company. The currency reaches only the company (14).
4. Step 4: installer or command, "expire in 24 hours" (19). **Continue to Dashboard**.
5. `/` → `/devices` → `/alerts`: as above from step 4 on. With one organization, the circle of step 6 does not appear.
6. Mail: with no mail provider, replies and invoices look sent (5, 8).

### The invited technician who has never seen Breeze
1. Mail: "You are invited", valid for seven days. `/accept-invite`: password, then second factor if the company asks for it. Then `/`.
2. `/`: with devices, a useful page. With none: **Add Device** → `/devices`, and nothing opens (9).
3. Help on `/` opens the quickstart for running a server, not the page that explains the menu (23).
4. A device → Connect is off: "Ask an administrator to add it to your role." The administrator finds no Edit button on that role (11).
5. `/scripts`: "Create your first script", with no button (15).
6. `/ai-risk` is in the menu; three of its seven tabs refuse (24).
7. `/account/devices`: "Install the Breeze mobile app", with no link (15).
8. A colleague with the role Partner Billing stops at step 2: a greeting and an empty page (22).

## 3. Findings, the worst for a person's day first

### 1. New companies: support mail is thrown away while the page shows the address or "Connected"
- **Where:** Settings → Ticketing → Email; the empty `/tickets`.
- **Person:** The owner copies the address shown, or connects the support mailbox and sees "Connected". Customers write. No ticket, no entry in the review queue, no message. In a Microsoft 365 mailbox the mails are also marked as read, so nobody notices them there. The switch "Enable email-to-ticket" at the top of the card is off, but nothing says what that means for the address below. The owner expects tickets, or a warning.
- **Proof:**
  - Every new company starts with the switch off: `A/services/partnerDefaultSettings.ts:62-64`.
  - With the switch off, mail is logged as "ignored" and dropped. The comment says that mail from a mailbox is "CONSUMED … not queued for replay": `A/services/inboundEmail/inboundEmailService.ts:426-458`.
  - The address with its Copy button does not look at the switch, and with a mailbox the card says "email is still arriving through your connected Microsoft 365 mailbox": `W/settings/InboundEmailCard.tsx:364-407`. **Tested:** switch off and one mailbox connected shows that sentence; switch off with an address offers Copy and no warning.
  - That sentence also appears for companies that connected only Gmail, and always says "Microsoft 365".
  - None of the three mailbox cards mentions the switch.
  - The documentation is right: "New partners start with it off … turn this on before publishing your support address", `D/features/ticketing.mdx:361`.
  - The empty ticket page names portal, alert rules and technicians, not email, and links to the first settings tab: `L/tickets.json` `ticketsPage.empty`, `W/tickets/TicketsPage.tsx:1216`.
- **Fix:** while the switch is off, a warning with the button "Turn on email-to-ticket" at the address and on each connected mailbox. Name email on the empty ticket page and link to `#email`. Leave the IMAP card out: that kind of mailbox is not read yet (`A/services/ticketMailbox/connectionService.ts:304`).
- **Copy:** `W/patches/RingWithoutPolicyNote.tsx`, which tells people that a ring installs nothing yet and links to the next step.
- **Files:** `InboundEmailCard.tsx`, `M365MailboxCard.tsx`, `GmailMailboxCard.tsx`, `TicketsPage.tsx`, `settings.json`, `tickets.json`.
- **Size:** S, client only.

### 2. "All clear, your fleet is healthy" although no monitor is attached
- **Where:** `/alerts` and the alert card on `/`.
- **Person:** They install the first devices and open Alerts. A green tick says "All clear". No monitor for CPU, memory, disk or hardware is attached to any policy, so a full disk would raise nothing. (Backup monitors attach themselves once a policy has a backup.) They expect "Nothing is watched yet".
- **Proof:** `W/alerts/AlertsPage.tsx:1005-1020` and `W/dashboard/AlertsFeed.tsx:222-232` ask only whether there are devices. `A/services/monitors/builtInMonitors.ts:8-12`: "NOT attached to any policy: nothing is evaluated until the MSP attaches them". The comment in `A/services/partnerCreate.ts:208-209` says the opposite and is out of date.
- **Fix:** a fourth state, "No monitor is watching these devices yet", with "Set up monitors". The same page already avoids the false "all clear" when there are no devices. The server must send whether an active policy with a monitor reaches the scope.
- **Files:** `AlertsPage.tsx`, `AlertsFeed.tsx`, the alert summary route, `alerts.json`, `common.json`, the comment.
- **Size:** M, also the API.

### 3. The manual quickstart ends with an API that does not start, and the wizard page describes another account
- **Where:** `getting-started/quickstart`, `features/setup-wizard`.
- **Person:** They follow the manual steps exactly. The API restarts again and again. The page never says which account to sign in with. (Step 3 links to the long list of variables, which does state it.) The wizard page names `admin@breeze.local`.
- **Proof:**
  - `D/getting-started/quickstart.mdx:80-104` lists what to fill in; `BREEZE_BOOTSTRAP_ADMIN_EMAIL` and `_PASSWORD` are nowhere on the page. Line 157 promises a "default admin user".
  - `.env.example:163-164` leaves both empty. `A/db/seed.ts:80-84` then stops with "Production bootstrap requires…". `D/deploy/environment.mdx:120` says it too.
  - `D/features/setup-wizard.mdx:14,17,27,63` ties the wizard to `admin@breeze.local` and to an unchanged password. `A/db/seed.ts:88-90` refuses that address in production, and `A/routes/auth/helpers.ts:2104-2123` does not look at the password. The button is called "Continue to Dashboard", not "Go to Dashboard".
- **Fix:** take the block from `D/deploy/production.mdx:160-171` into step 3, add "Sign in with this address" at the end, and rewrite the three sentences about the wizard. Say that hosted companies do not see it.
- **Files:** the two pages.
- **Size:** S, documentation only.

### 4. Hosted: nobody asks for the time zone, and schedules run in UTC
- **Where:** registration; then every patch window.
- **Person:** An owner in Denver sets the patch window to 02:00. Devices patch and restart at 19:00 or 20:00 local time. Setting the company's time zone later does not help, because the site "Main Office" says UTC.
- **Proof:** `A/services/partnerCreate.ts:213-222` creates the site with `timezone: 'UTC'`, and the lines after it mark the setup as done, so the wizard with the Regional step never opens. `A/jobs/patchSchedulerWorker.ts:545-556` asks the site first. **Tested:** `resolveEffectiveTimezone` with site UTC and company America/Denver gives UTC. The vendor update code names the same problem and treats a site's UTC as "not set": `A/services/oemUpdates/candidates.ts:228-251`. So two kinds of update on one device can use two clocks. The Patches tab explains the order of the zones (`L/policies.json:1045`), but not which zone that gives.
- **Fix:** send the browser's time zone with the registration (`apps/web/src/lib/defaultTimezone.ts` has it) and write it to company and site. Show the zone that will be used beside the patch window. For sites that exist already, see decision D2.
- **Files:** `apps/web/src/stores/auth.ts`, `A/routes/auth/schemas.ts`, `register.ts`, `partnerCreate.ts`, later `packages/shared/src/utils/timezone.ts`.
- **Size:** M, also the API.

### 5. "Reply … via email", but the email does not contain the reply
- **Where:** the reply box of a ticket.
- **Person:** The technician writes an answer above "Reply to Jane · via email". Jane gets "Your ticket has a new reply. Sign in to the portal to view it." Jane has no portal account and never sees the answer. With no mail provider, nothing is sent at all, and the box says the same.
- **Proof:** `W/tickets/TicketComposer.tsx:562-573`, `L/tickets.json:145-148`. Mail text: `packages/shared/src/utils/emailTemplates.ts:246-257`. The documentation says it plainly: "Email-only requesters (no portal login) never see the technician's words", `D/features/ticketing.mdx`, "Public-reply email notice". The switch `fullMessageReply` exists, defaults to off, has no field on any page (`W/settings/inboundEmailConfig.ts:27-30`), and is not used with a connected Microsoft 365 mailbox (`A/jobs/ticketNotifyWorker.ts:580`). No provider: "Skip silently if no transport is configured", same file, line 1230.
- **Fix:** at least say the truth in the box: "Jane gets a notice by email, not this text" and "No mail provider is set up". Better: put the switch on the Email tab and decide its default (D3).
- **Copy:** `apps/web/src/lib/useEmailConfigured.ts`, used elsewhere for the same question.
- **Files:** `TicketComposer.tsx`, `TicketComposerZone.tsx`, `InboundEmailCard.tsx`, `tickets.json`, `settings.json`, for the default also `ticketNotifyWorker.ts`.
- **Size:** S for the words, M with the switch; the words need only the client.

### 6. An invoice from unbilled work leaves out hours without a rate and does not say so
- **Where:** `/billing/invoices` → New invoice.
- **Person:** Ten hours are open, three have no hourly rate. The draft opens with seven hours and the message that it worked. The three hours may never be billed. (Only when every entry lacks a rate does the server say so.)
- **Proof:** the server returns the missing entries, and its comment promises that it "never silently drops a blocked row": `A/services/invoiceService.ts:1605-1652`. The page's type does not know the field: `W/billing/InvoicesPage.tsx:65-67`; the handler warns about other currencies and hour blocks only: `:290-302`.
- **Fix:** do what the ticket does: stay on the page, list the entries, offer "Set rate" and a link to the draft.
- **Copy:** `W/tickets/TicketInvoiceAction.tsx:84-94,163-187`.
- **Files:** `InvoicesPage.tsx`, `billing.json`.
- **Size:** M, client only.

### 7. The "resolved" email asks for a reply that does not reach the ticket's address
- **Where:** the email "Your ticket has been resolved" to somebody without a portal account.
- **Person:** The customer still has the problem and replies, as the mail says. The reply goes to the general reply address of the server or of the company's sending domain, not to the ticket address.
- **Proof:** the text "reply to this email instead", `A/jobs/ticketNotifyWorker.ts:211,313`, is filled into the resolved mail (`emailTemplates.ts:266-276`). The resolved branch sends no `replyTo` (`ticketNotifyWorker.ts:547-560`); the reply branch does (`:631`). The comment at `:516-521` explains only why the *message id* must be left out.
- **Limit:** with a connected Microsoft 365 mailbox the mail is sent from that mailbox, and a reply does arrive. The fix helps only where an inbound address exists; where there is none, the sentence should go.
- **Fix:** pass `replyTo` in the resolved branch too, without the thread headers. The subject carries the ticket number already.
- **Files:** `ticketNotifyWorker.ts` and its test, which fixes today's behaviour (`:484`).
- **Size:** S, API only.

### 8. An invoice says "Sent" although no email went out
- **Where:** Issue and send; the invoice list and record.
- **Person:** No mail provider is set up, or the customer has no billing address for email. A message says so once. From then on the invoice says "Sent". A week later nobody knows that the customer has never seen it.
- **Proof:** `A/services/invoicePdf.ts:960-974` writes `sent_at` "even when no email service / billing contact exists". `W/billing/invoiceTypes.ts:341-348` says that "Sent" appears "only once an email actually went out".
- **Fix:** keep the reason on the invoice and show it as the quote does, or do not write `sent_at` when nothing was sent (D4).
- **Copy:** `QuoteSendOutcomeBanners` in `W/billing/quotes/QuoteActions.tsx:143-175`.
- **Files:** `invoicePdf.ts`, `invoiceTypes.ts`, `InvoiceDetail.tsx`.
- **Size:** M, also the API.

### 9. "Add Device" does nothing for everybody except the Partner Admin
- **Where:** `/`, `/alerts`, `/devices` with no devices.
- **Person:** A technician presses **Add Device** on the dashboard. The Devices page opens, nothing else. The page says "add your first device", and its Add menu has no agent for them (for a Partner Technician, nothing at all).
- **Proof:** the links have no check: `W/dashboard/KpiStrip.tsx:102-106`, `W/alerts/AlertsPage.tsx:977-985`. **Tested:** with only `devices:read` the button is there. The dialog opens only with `organizations:write`: `W/devices/DevicesPage.tsx:349,2308`. No built-in role except Partner Admin holds it: `A/db/seed.ts:355-540`.
- **Fix:** without the permission, no button, and "No devices you can see yet. Ask an administrator to add one." Show the same sentence when the address `#add-device` is opened.
- **Copy:** `W/organizations/record/OrgDevicesTab.tsx`, `W/devices/UnassignedDevicesList.tsx`.
- **Files:** `KpiStrip.tsx`, `AlertsPage.tsx`, `DevicesPage.tsx`, `common.json`, `alerts.json`, `devices.json`.
- **Size:** S, client only. Whether technicians should be allowed is D5.

### 10. With "All organizations" chosen, Add Device says that there are no sites
- **Where:** `/devices` → Add → Install agent.
- **Person:** The switcher stands on "All organizations". The dialog says "No sites available. Please create a site first." They follow the link, see their sites, go back, and read the same again.
- **Proof:** choosing all organizations empties the site list (`apps/web/src/stores/orgStore.ts:221-223`) and no site is read without an organization (`:340-346`). The dialog reads only that list: `W/devices/AddDeviceModal.tsx:213-216,786-798`.
- **Fix:** ask for the organization inside the dialog, then for the site, and name the organization in the title.
- **Copy:** the organization field in `EnrollmentKeyManager.tsx`, or `OrgRequiredState`.
- **Files:** `AddDeviceModal.tsx`, `devices.json`.
- **Size:** M, client only.

### 11. The obvious role for a technician has no remote access, and the advice leads to a dead end
- **Where:** `/settings/users` → Invite; a device → Connect; `/settings/roles`.
- **Person:** The owner invites somebody as "Partner Technician". Connect is off: "Ask an administrator to add it to your role." The owner opens Roles and finds no Edit on a built-in role. The invitation form had shown only role names.
- **Proof:** role without `remote:access`: `A/db/seed.ts:359-391`; Org Technician has it: `:515`. Text: `L/remote.json:110`, `A/routes/remote/remoteAccessDenial.ts`. Roles: `W/settings/RoleManager.tsx:184-186`, `A/routes/roles.ts:654-656` "Cannot modify system roles". `D/features/remote-access.mdx:953` tells the owner to switch it on in the role. The form drops the description that the server sends: `W/settings/UsersPage.tsx:146-150`.
- **Fix:** show the role's description under the field. Change text and documentation to "clone the role, add Remote Access, assign the copy". The role itself is D6.
- **Files:** `UsersPage.tsx`, `UserInviteForm.tsx`, `remote.json`, `remoteAccessDenial.ts`, `remote-access.mdx`.
- **Size:** S; one sentence comes from the API.

### 12. The recommended monitors disappear after the first customer, and none of them notices an offline device
- **Where:** `/alerts/monitors`.
- **Person:** The owner attaches the recommended monitors for the first customer. For the second customer the strip is gone, and nothing says that this customer has none. And a server that goes offline raises no alert, which is the first thing that somebody from another RMM tries.
- **Proof:** the strip shows a monitor only while it is attached nowhere: `W/monitoring/RecommendedMonitors.tsx:40-43`; the number counts all policies of all customers: `A/routes/monitorDefinitions.ts:146-160`. A new policy made in the dialog is assigned to the chosen organization, site or group only (`:369,433-435,475`), so the second customer is not covered. Only a policy that is already assigned to the whole company covers everybody. The built-in list (`A/services/monitors/builtInMonitors.ts:106-320`) has no offline entry, although the kind exists (`L/monitoring.json:304`).
- **Fix:** offer "all organizations" as the level of a new policy in the dialog, or keep the strip with "Not attached for: …". Add an offline monitor to the built-in list (D1).
- **Files:** `RecommendedMonitors.tsx`, `DeployMonitorDialog.tsx`, `monitoring.json`, `monitorDefinitions.ts`, `builtInMonitors.ts`.
- **Size:** M, also the API.

### 13. The policy that was just created is missing in the dialog that attaches monitors
- **Where:** `/alerts/monitors` → Attach to configuration policy.
- **Person:** They create a policy, go to the monitors and choose "existing policy". The list is empty. They expect their policy, perhaps with the word "inactive".
- **Proof:** new policies are inactive (`W/configurationPolicies/page/usePolicyDraft.ts:150`); the dialog asks for active ones only (`W/monitoring/DeployMonitorDialog.tsx:29`). The sentence that explains an empty list needs at least one policy in the list (`:320`), so here it stays away. "Existing" is chosen in advance (`:112`).
- **Fix:** offer inactive policies with their status, and choose "new" in advance when there is none.
- **Files:** `DeployMonitorDialog.tsx`, `monitoring.json`.
- **Size:** S, client only.

### 14. The wizard leaves two traces on every document: the wrong currency and "Default Partner"
- **Where:** `/setup`, steps 2 and 3, self-hosted.
- **Person:** They choose EUR, "Used for quotes, invoices, and contracts." The first invoice for the first organization is in USD. It and every invitation come from "Default Partner", because no step asked for the company's name.
- **Proof:**
  - Currency: the organization exists before step 3, with the default (`A/db/seed.ts:1370-1387`). Step 3 writes only to the company (`W/setup/RegionalSetupStep.tsx:221-224`; `A/services/invoiceService.ts:1322-1385`). An invoice takes the currency of the organization, "never the partner's" (`:236-250`).
  - Name: `A/db/seed.ts:1335`; printed by `A/services/sellerSnapshot.ts:83`; shown as it is in step 2 (`L/auth.json:437`).
- **Fix:** ask for "Your company" in step 2 and write it to the company. In step 3, set the currency of the first organization too, as the step already does for the time zone of the site. That is a request of its own, which names the currency it replaces (`A/services/invoiceService.ts:1443-1461`).
- **Files:** `W/setup/OrganizationSetupStep.tsx`, `RegionalSetupStep.tsx`, `auth.json`.
- **Size:** M, client only if the existing routes are used.

### 15. Two empty pages leave out the one useful step: scripts and the phone
- **Where:** `/scripts`, `/account/devices`.
- **Person:** On `/scripts` a technician reads "Create your first script" with no button, because they may only run scripts. The library of ready scripts is not mentioned. On Trusted devices they read "Install the Breeze mobile app" with no link; with an Android phone they search a shop that does not have it.
- **Proof:** `W/scripts/ScriptsPage.tsx:503-522`; the library button stands above and needs the write permission (`:471`). `L/common.json:804`, `W/account/MobileDevicesPage.tsx:107-112`, no address of a shop anywhere in `apps/web/src`. `D/features/mobile.mdx:14-16` has the link and says that Android is "not published to Google Play yet".
- **Fix:** `/scripts`: "Import from the library" as the first button for those who may; for others, "Ask an administrator". Phone: the link, one sentence about Android, and for self-hosted the address to enter.
- **Copy:** the empty state of `/flows`.
- **Files:** `ScriptsPage.tsx`, `scripts.json`, `MobileDevicesPage.tsx`, `common.json`.
- **Size:** S, client only.

### 16. The review queue does not say why a mail is held, and converting it teaches nothing
- **Where:** `/tickets` → Review.
- **Person:** They see "quarantined" and no reason; it may be an unknown sender or a failed sender check. They convert it for the right customer. The next mail from the same unknown person is held again.
- **Proof:** the reason is drawn only for "failed": `W/tickets/InboundReviewQueue.tsx:251-253`. The server stores one for both: `A/services/inboundEmail/inboundEmailService.ts:535-553`. The documentation says the queue shows it: `D/features/ticketing.mdx`, "How external mail is verified". Converting creates the ticket and nothing else: `A/services/ticketConfigService.ts:895-920`; the form asks only for the organization.
- **Fix:** show the reason for both. For unknown senders, offer "Save this sender as a contact" in the form; the New ticket page has that choice already. For a failed sender check it would not help, because that check comes first.
- **Files:** `InboundReviewQueue.tsx`, `tickets.json`, `ticketConfigService.ts`.
- **Size:** S for the reason (client), M with the contact (API).

### 17. Three texts about a new alert channel, and two of them are wrong
- **Where:** Alert delivery, channels.
- **Person:** They add an email channel. The empty list had said "Create one to start sending alerts". The hover text on its "all organizations" badge says "receives alerts from every organization". The line under the heading says that new channels deliver nothing until a routing row names them. The test arrives, so they believe the first two. No channel in the list shows whether anything uses it.
- **Proof:** wrong texts: `L/alerts.json:986-987`, used in `W/alerts/NotificationChannelList.tsx:295,341`. Right text: `L/alerts.json:1034`, `W/alerts/delivery/ChannelsSection.tsx:361`. Server: with no row the list of channels is empty, `A/services/delivery/resolveDelivery.ts:183-185`. Notifications inside Breeze arrive all the same (`D/features/notifications.mdx:8`).
- **Fix:** correct both texts. Mark a channel that no row names: "Gets no alerts yet", with a link to routing. Better still, offer after saving to add it to the "Everything else" row.
- **Copy:** `W/patches/RingWithoutPolicyNote.tsx`.
- **Files:** `NotificationChannelList.tsx`, `ChannelsSection.tsx`, `alerts.json`.
- **Size:** S, client only; the page already reads both lists.

### 18. The invoice mail promises online payment that is not set up
- **Where:** Issue and send.
- **Person:** They read "a secure link your customer can use to view, download, and pay this invoice". No payment provider is connected. The customer opens the link and reads "Online payment isn't available for this invoice."
- **Proof:** the sentence has no condition: `W/billing/InvoiceSendComposer.tsx:432-436`, `L/billing.json:2199`. Customer side: `apps/portal/src/components/portal/autopay/InvoicePaymentPanel.tsx:245-246`. `D/features/invoices.mdx:102` promises "Pay online" without a condition.
- **Fix:** without a provider: "view and download", with a link to connect one.
- **Copy:** the quote dialog, `QuoteActions.tsx:1552-1560`.
- **Files:** `InvoiceSendComposer.tsx`, `InvoiceActions.tsx`, `billing.json`, `invoices.mdx`.
- **Size:** S, client only.

### 19. The wizard says "24 hours" for a token that lasts 30 days
- **Where:** `/setup`, step 4.
- **Person:** They hurry, or create a new token on the next day, although the old one works.
- **Proof:** `L/auth.json:397`. The token takes 30 days when nothing else is asked: `A/routes/devices/core.ts:827-830`. Installers take 7 days. Only a shared link can really be 24 hours, where the server's variable for it is not set (`docker-compose.yml:650`; `.env.example:775` sets 30 days). The Add Device dialog shows the real date: `W/devices/AddDeviceModal.tsx:93,1686`.
- **Fix:** show the date from the answer, with the function from the dialog.
- **Files:** `EnrollDeviceStep.tsx`, `auth.json` in every language.
- **Size:** S, client only.

### 20. Hosted: "TRUST_PROBATION" instead of a sentence
- **Where:** Add Device → command and "Generate link". Only where the limit for new companies is switched to "enforce" (the default only records).
- **Person:** They want the first install command and read a code in capitals.
- **Proof:** the answer carries the code as `error` (`A/services/partnerTrust.ts:480-487`). The dialog prints that field (`AddDeviceModal.tsx:590-615`). The banner that explains it opens only for calls that go through `runAction` or call `dispatchTrustDenied`.
- **Fix:** the same two lines as in `W/devices/brokenInstallActions.ts:115`.
- **Files:** `AddDeviceModal.tsx`.
- **Size:** S, client only.

### 21. Nobody says that the first device has arrived
- **Where:** Add Device, "Step 3 — Wait for connection".
- **Person:** They run the command and look at the dialog. It never changes. They close it, and the list shows a small note that something changed. If the server refused the device, they learn nothing.
- **Proof:** the step is a fixed text (`L/devices.json:381`). The page gets `device.enrolled` already (`W/devices/DevicesPage.tsx:672`) and uses it only for the note above the list.
- **Fix:** while the dialog is open, show "NAME is connected" with a link to the device. After some minutes: "Nothing yet? Check…" with the documentation.
- **Files:** `AddDeviceModal.tsx`, `DevicesPage.tsx`, `devices.json`.
- **Size:** M, client only. The reason for a refusal would need the API.

### 22. A billing colleague lands on an empty page
- **Where:** `/`, role Partner Billing.
- **Person:** They accept the invitation and see a greeting and nothing else. They think that it is broken.
- **Proof:** `W/auth/AcceptInvitePage.tsx:127` always opens `/`. The role has no permission for devices, alerts, tickets or the audit log (`A/db/seed.ts:407-421`), and every card then draws nothing: `KpiStrip.tsx:87`, `AlertsFeed.tsx:94`, `FleetStatusCard.tsx:72`, `RecentActivity.tsx:53`, `DashboardGroupsCard.tsx:68`, `DashboardPage.tsx:204`.
- **Fix:** when no card can be drawn, an `EmptyState` with links to the pages that the role can open, from the list that the left menu uses.
- **Files:** `DashboardPage.tsx`, `common.json`.
- **Size:** S, client only.

### 23. Help opens the wrong page where newcomers press it
- **Where:** the help panel.
- **Person:** On the dashboard, Help explains how to install a server. On AI governance it explains how risky users are scored. On Automations it shows the front page of the documentation.
- **Proof:** `packages/shared/src/utils/docsMapping.ts`: `/` → quickstart (`:303`), `/ai-risk` → user risk (`:211`), `/operator` → `#ai-operator-preview` (`:280-281`), no entry for `/flows`, `/endpoint-messages`, `/onedrive`, `/ai-for-office`, although each has a page. **Tested:** of 101 targets that heading is the only one that does not exist; a test fixes it as correct (`docsMapping.test.ts:573-583`).
- **Fix:** correct the list (`/` → `getting-started/introduction`, `/ai-risk` → `features/ai`, `/operator` → `features/ai-tasks`, and the four missing ones), and add the check of all targets as a test.
- **Files:** `docsMapping.ts` and its test.
- **Size:** S, shared package only.

### 24. AI governance shows technicians three tabs that refuse them
- **Where:** left menu → AI → AI governance, for technicians and viewers.
- **Person:** They open it out of curiosity in the first week. The first tab opens. Analytics, approvals and denials, the three that sound useful, say that access is denied.
- **Proof:** the menu asks for `devices:read` (`W/layout/Sidebar.tsx:470`). The routes ask for `ai_sessions:read_all` (`A/routes/ai.ts:249-250,1892,1922,2007`), which only two administrator roles have (`A/db/seed.ts:455`, and everything for Partner Admin). `D/features/ai.mdx:197` also sends "the requesting technician" to the Approvals tab.
- **Fix:** hide the three tabs for people who cannot read them.
- **Files:** `AiRiskDashboard.tsx`; for the sentence `ai.mdx`.
- **Size:** S, client only.

### 25. The update rings page describes steps that do not exist
- **Where:** `features/update-rings`.
- **Person:** They look for "Configure device targets" on the ring and for "Ring 0 (Default)". Neither is there. The setup steps also leave out that somebody must approve patches unless the ring does it by itself; only the introduction mentions it.
- **Proof:** `D/features/update-rings.mdx:12,104-106,173`. Rings are written only on request (`A/routes/updateRings.ts:411` and one AI tool), so there is no default ring. Organization users do not see "a read-only view" (line 100): the tab is hidden (`W/patches/PatchesPage.tsx:352`) and the route refuses (`updateRings.ts:318`).
- **Fix:** replace step 4 with "Choose the ring in a configuration policy and assign that policy", drop the default ring, add a step about approval.
- **Files:** `update-rings.mdx`.
- **Size:** S, documentation only.

**Left out because of the limit of 25:** an invitation that has expired still says "Invited" (`A/services/staffInviteGrant.ts:34`, seven days; `W/settings/UserList.tsx:318` shows no date). The documentation says "Devices & Assets → Add Device" in four pages; the product says Add → "Install agent…" (`D/getting-started/quickstart.mdx:328`, `D/agents/installation.mdx:131,187,240`, `D/agents/self-host-migration.mdx:53`). The tour shows "Cmd+K" and "⌘⇧A" on Windows too (`L/common.json`, `longTail.onboarding`).

### Words on the way
| A newcomer meets | Problem | Better |
|---|---|---|
| Partner, company, "your MSP", organization, customer, client | Six words for two things; an internal team is neither partner nor MSP | "your company" and "organization" in every text that a person reads |
| Monitor, recommended, attach, deploy, configuration policy, assign | A monitor is "attached" to a policy, the policy is "assigned", the dialog's code name "deploy" still shows in places | One sentence on `/alerts/monitors`: monitor → policy → devices |
| Channel, routing, "Everything else", escalation | Nothing says in which order to set them up | The line "1 channel, 2 routing" on the delivery page |
| Enrollment key, installation token, installer link | Three names for the way in, with three lifetimes | "Installation token" for the command, "installer link" for the link |
| Quarantine | A device, a file, a mail and a software item can be "quarantined" | For mail: "held for review" |
| Trusted devices, mobile devices, approver devices | Three names for a phone | "Phones" in the page's text |

## 4. Packages

No file stands in two packages. Where a finding is split, the part is named. Each package also takes the same `.json` files in the other languages.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Mail to ticket and back | 1, 5, 7, 16 | `InboundEmailCard`, the Microsoft 365 and Gmail cards, `inboundEmailConfig`, `TicketsPage`, `TicketComposer`, `TicketComposerZone`, `InboundReviewQueue`, `ticketNotifyWorker`, `ticketConfigService`, `tickets.json`, `settings.json` | L |
| B. Alerts, monitors, dashboard | 2, 12, 13, 17, 22; of 9 the buttons on `/` and `/alerts`; of 15 the phone | `AlertsPage`, `AlertsFeed`, `KpiStrip`, `DashboardPage`, `NotificationChannelList`, `ChannelsSection`, `RecommendedMonitors`, `DeployMonitorDialog`, `MobileDevicesPage`, `monitorDefinitions`, `builtInMonitors`, alert summary route, `alerts.json`, `monitoring.json`, `common.json` | L |
| C. Add Device | 10, 20, 21; of 9 `/devices` | `AddDeviceModal`, `DevicesPage`, `devices.json` | M |
| D. Registration and wizard | 4, 14, 19; the comment of 2 | `stores/auth.ts`, `routes/auth/schemas`, `register`, `partnerCreate`, the steps in `W/setup`, `timezone.ts`, `auth.json` | M |
| E. Invoices | 6, 8, 18 | `InvoicesPage`, `InvoiceSendComposer`, `InvoiceActions`, `InvoiceDetail`, `invoiceTypes`, `invoicePdf`, `billing.json`, `invoices.mdx` | M |
| F. Roles, menu, help | 11, 23, 24 | `UsersPage`, `UserInviteForm`, `remote.json`, `remoteAccessDenial`, `remote-access.mdx`, `AiRiskDashboard`, `ai.mdx`, `docsMapping` and its test | M |
| G. Scripts | of 15 `/scripts` | `ScriptsPage`, `scripts.json` | S |
| H. Documentation | 3, 25 | `quickstart.mdx`, `setup-wizard.mdx`, `update-rings.mdx` | S |

**Order:** H and the part of A for (1) first; both are small and stop a real loss. Then B, D, E, C, F, G. F uses the description that the server sends, so that it does not need `settings.json`, which belongs to A.

## 5. Not proven
- **Restart "in the maintenance window" without any window:** the code seems to wait for ever and to warn only after seven days (`A/services/patchRebootHandler.ts:391-409`, `A/services/patchAlerts.ts:78`). I did not check whether another page warns.
- **Email channel with no mail provider:** whether the form warns.
- **Registration with no mail provider:** whether "check your email" is shown all the same.
- **Issue and send when the mail server refuses:** read only in part.
- **Wizard, command tab:** the page sends neither organization nor site; with several organizations the server may choose another one than the wizard created.
- **`/sites` with no organization at all.**
- **Cloud Backup in the menu:** it asks for another permission than its routes. Hidden by default.
- **Help on a self-hosted server without access to the documentation:** the "could not load" text may not appear.
- **Ring priority:** the documentation says that the lowest ring order wins; the resolver sorts by how near the assignment is (`A/services/featureConfigResolver.ts:307-322`). I did not follow two policies with two rings to the end.
- **Attaching a mailbox with Gmail only:** which address replies come from.

## 6. Decisions for the owner
| | Question | Recommendation |
|---|---|---|
| D1 | Monitors are not attached by default (your decision of 2026-09-13). Keep that, and add an offline monitor? | Keep it, because "nothing is watched" (2) then says it. Add the offline monitor to the built-in list, for servers |
| D2 | Should a site's UTC count as "not set" everywhere, as in vendor updates? | Yes, in one shared function. Announce it: windows of existing companies move |
| D3 | Should the customer get the technician's text by email? | Yes for requesters without a portal account; a notice for those with one |
| D4 | What does "Sent" mean on an invoice? | That an email went out. Otherwise "Issued", with the reason |
| D5 | May technicians add devices? | A permission of its own for enrollment keys, given to both technician roles. Until then, the honest text (9) |
| D6 | Should Partner Technician include remote access? | Yes; Org Technician has it. Existing installs need a migration. Until then, the text (11) |
| D7 | Should email-to-ticket go on by itself when a mailbox is connected? | Ask in the connect dialog, already ticked. Connecting a mailbox is a clear wish |
| D8 | Should new hosted companies see a short list "what is still open" on `/`? | Yes: device, monitors, delivery, time zone, mail, colleagues. It would have caught 1, 2, 4 and 17 |

Conservative choices that I made: I worked from the code only, without a stack. I treated the role questions (9, 11, 24) as questions of words and menu, not of protection.

One private note for the orchestrator: `apps/api/src/services/notificationSenders/inAppSender.ts`

## 7. What I did not look at
- No page was opened in a browser. Widths, colours, keyboard and loading times are not judged.
- The phone app itself; only what the web says about it.
- The insides of Tickets, Sites, Patches and Reports with a limited role; only the menu and single permissions.
- Single sign-on, the plan and payment pages after registration, portal pages (except the payment panel).
- Backup, security pages, integrations, AI tasks and Wisp as a newcomer's path.
- Languages other than English, except that the "24 hours" text is in all of them.
- The guided install script was read only for the questions that it asks.
