## State
Finished

# Fourth walk: settings, security, administration, AI and the frame

Walked on `fix/shared-parts-joined-60` (`498b778c33`) in Chromium. No product code was changed. "Tried" under a repair means: the change was made to the page in the running browser and measured there, then it was gone with the page. File names are below `apps/web/src/`.

## Result for each list

| List | Steps | Hold | Partly walked | Do not hold | Not possible here |
|---|---|---|---|---|---|
| `settings-and-ai-second-walk` | 10 | 8 | 2 | 0 | 0 |
| `provider-forms-and-administration` | 6 | 3 | 0 | 1 | 2 |
| `security-and-governance-second-walk` | 8 | 6 | 2 | 0 | 0 |
| `settings-and-frame-third-walk` | 7 | 3 | 3 | 1 | 0 |
| `ai-and-settings-after-the-reviews` | 7 | 3 | 4 | 0 | 0 |
| `audit-words-say-what-happened` | 6 | 6 | 0 | 0 | 0 |
| `small-places-after-the-walks` | 10 | 9 | 0 | 1 | 0 |
| `tabs-windows-and-approval-state` | 5 | 1 | 3 | 1 | 0 |
| `repairs-shared-parts` | 9 | 7 | 1 | 1 | 0 |
| `repairs-settings-security-and-ai` | 9 | 8 | 1 | 0 | 0 |
| `privileged-access-in-view` | 6 | 4 | 1 | 1 | 0 |
| **Together** | **83** | **58** | **17** | **6** | **2** |

"Partly walked": what could be done here was as described, but a part of the step needs another browser, a screen reader, a real phone or a state that I could not make. Three counts differ from the brief: `provider-forms-and-administration` lists 6 steps and not 8, `ai-and-settings-after-the-reviews` lists 7 and not 0, `privileged-access-in-view` lists 6 and not 4. I walked what the reports list.

## Findings, the worst for a person's day first

### 1. Phone, devices: the message covers the bar for several selected rows (S)
- **Where:** `/devices` at 360 x 740, two devices ticked, "…", Wake, and the server refuses (made-up 500).
- **What happens:** the message lies over the lower row of the bar ("Move to site", "…", "Clear selection"). It should stand above the bar (step 3 of `small-places-after-the-walks`).
- **Proof:** bar 623 to 728 px, message 670 to 716 px, screen 740. The same with and without phone emulation. Screenshots `l7-3d`, `l7-3x`, `l7-3mob`.
- **Why:** the bar is a child of a `space-y-3` box, which gives it a lower margin of 12 px. It therefore ends at 728. `components/shared/useToastPhonePlace.ts` takes a bar only when it reaches the lower edge (`rect.bottom >= screen - 1`).
- **Repair:** `components/shared/list/BulkBar.tsx:127`, add `max-sm:m-0!` to `DOCKED_BAR`. Tried by setting the margin to 0: bar 635 to 740, message 581 to 627 (`fix-bar`). It also closes the gap under the bar. The class itself was not built.

### 2. Phone, privileged access: "Save changes" of a rule stands outside the window (S)
- **Where:** `/pam#rules` at 360 px, Edit on a card.
- **What happens:** the button is cut at the edge of the window and of the screen. Pressing it moves the window 33 px to the left.
- **Proof:** button 314 to 395 px, window 16 to 344. Seen in two fresh browsers. `l7-2`, `l7-2b`.
- **Repair:** `components/pam/PamRuleModal.tsx:930`: `flex shrink-0 flex-wrap items-center gap-3 border-t px-6 py-4`. Tried: button 126 to 243, whole in the window (`fix-pam`).

### 3. Phone, AI chat: the texts in the head lie on top of each other (S)
- **Where:** `/ai/chat` with a chat about an organization, 360 px.
- **What happens:** "Continue in side panel" and the bell are printed over the name of the organization, "Create Ticket" touches it. None of the three can be read.
- **Proof:** the first group is 119 px wide and holds 282 px. `r-phone-aichat`.
- **Repair:** `components/workspace/WorkspaceChatPanel.tsx`. Line 119: add `flex-wrap`. Line 120: add `max-sm:basis-full`. Tried: name in the first line, the three controls in the second, nothing overlaps (`x-chat`).

### 4. Invoice, editor at 1280 px: "Remove" of a line is out of sight (S)
- **Where:** a draft invoice with one line, 1280 x 800, menu open.
- **What happens:** only the left edge of "Remove" shows, and the description field runs on under the edge of the card. A person has to find out that the table scrolls sideways.
- **Proof:** table 715 px in a place of 650 px. At 1366 px it fits exactly (736 of 736). `x-inv`, `r-de-invoice`.
- **Repair:** `components/billing/InvoiceEditor.tsx:758`: `xl:grid-cols-[1fr_300px]` becomes `min-[1366px]:grid-cols-[1fr_300px]`. At 1280 the summary then stands below. Not tried; the widths above are measured.

### 5. Invoice, "Issue & Send": a refusal throws away what was typed (S)
- **Where:** a draft invoice, "Issue & Send", type an address and a message, the server answers 409 (made up).
- **What happens:** the window closes. Opened again, the address and the message are gone. A second send of an issued invoice keeps its window in the same case (line 391 says so on purpose).
- **Proof:** `l7-1c`, `l7-1d`.
- **Repair:** `components/billing/InvoiceActions.tsx:229`: `if (!askAgain && (done || !alsoSend)) setIssueSendOpen(false);`. If the invoice was issued after all, `refresh()` makes it no draft, and the window follows `resendOpen` then. Not tried.
- This may be part of the work on windows that close over typed text. If so, take it from there.

### 6. Settings, Ticketing, Email: the status of a customer domain is hidden (S)
- **Where:** card "Customer email domains", 1280 px, an organization with a long name.
- **What happens:** the status lies under the fixed column "Manage". Only a letter of it shows.
- **Proof:** the status ends at 1024 px, "Manage" begins at 961. `l4-1c`.
- **Repair:** `components/settings/CustomerDomainsCard.tsx:130`: the name must be allowed to wrap. Add `whitespace-normal break-words` to the cell, and make the link in it wrap too (`EntityLink.tsx` has a class for links that are read whole, line 74). Tried: table 734 of 734 px, status ends where "Manage" begins.

### 7. Approvals: the number in the menu stays wrong after a decision (S)
- **Where:** `/approvals` with three requests, decide one.
- **What happens:** the page shows two, the menu still says 3, for up to 30 seconds.
- **Proof:** `l10-5b`, `l10-5c`. `usePendingApprovalsBadge` in `components/layout/Sidebar.tsx` (from line 769) only reads every 30 seconds, and `ApprovalsInbox.tsx` tells nobody about a decision.
- **Repair:** an event in the manner of `lib/notificationsChanged.ts`. `components/approvals/ApprovalsInbox.tsx` sends it where it calls `loadApprovals({ silent: true, withCount: true })` after a decision. The hook listens and calls `load()`. Not tried.

### 8. Phone: notifications over Help cannot be closed by pressing beside them (S)
- **Where:** 360 px, Help open, then the bell.
- **What happens:** the notifications cover the "Close" of Help. A press beside them does nothing, because Help is a frame with another page in it and its presses do not reach Breeze. Only a second press on the bell helps.
- **Proof:** after the press the panel is still there, and the element at the place of "Close" is the notification panel. `l9-6c`. The documentation page itself cannot be reached from here, so the frame was empty.
- **Repair:** `components/layout/NotificationCenter.tsx:481`, beside `mousedown`, with its removal in the same effect:
  `const onBlur = () => { if (document.activeElement?.tagName === 'IFRAME') setIsOpen(false); };`
  `window.addEventListener('blur', onBlur);`
  Not tried.

### 9. Phone, tickets: Back with the filters open leaves the page (M)
- **Where:** `/tickets` at 360 px, Filters open, Back.
- **What happens:** the person lands on the page before. Step 6 of `settings-and-frame-third-walk` expects that Back closes the filters. Escape does, and the focus returns to "Filters".
- **Proof:** seen twice, also with a changed order and "Show merged". `components/shared/Drawer.tsx` has nothing for the history.
- **Repair:** a history entry on opening and a `popstate` listener that closes, in `Drawer.tsx`. All drawers are concerned, and lists keep their state in the address, so this is a decision and not a line.

### 10. Microsoft 365: the heading does not say which organization (S)
- **Where:** `/integrations#m365` at 1280 px, a long organization name.
- **What happens:** "No Microsoft 365 tenant connected to …": not one letter of the name, which is what the heading is for. In the older card the symbol is pressed together (21 px instead of 40 at 1280, less on a phone).
- **Proof:** `l2-2m365` (connection made up), `r-phone-intm365`, `r-de-intm365`.
- **Repair:** `components/integrations/M365TenantSection.tsx:286`: `truncate` becomes `break-words`. Tried: two lines, the whole name. `components/integrations/M365Integration.tsx:287` and `:321`: add `shrink-0` (not tried).

### 11. Phone: two boxes squeeze their text (S)
- **AI for Office, policy of an organization:** the title stands beside the button "Organizations" and ends at 367 px on a screen of 360, in the middle of a word. `components/clientAi/PolicyEditor.tsx:468`: add `flex-wrap`; line 477: `<div className="min-w-0 flex-1 basis-60">`; line 478: add `break-words`. Tried: 16 to 344 px (`x-pol`, before: `r-phone-aipolicy`).
- **Fleet design, "No Fleet Designer agent exists yet":** the text has 99 px and breaks into eleven lines beside the button. `components/fleetDesign/FleetDesignPage.tsx:594`: add `basis-60`. Tried: 128 px high instead of 220 (`x-fleet` shows it before).

### 12. Phone, a ticket: the name of the organization runs out of the screen (S)
- **What happens:** the grey mark with the organization ends at 467 px on a screen of 360, without "…". `r-phone-ticket`.
- **Repair:** `components/shared/record/RecordHeader.tsx:358`: add `max-w-full`. Tried: ends at 328 px. The part is shared with other records.

### 13. German: wrong words (S)
| Where | It says | It should say | File |
|---|---|---|---|
| Settings of an organization, menu | Ticketverkauf (sale of tickets) | Ticketing | `locales/de-DE/settings.json:1340`, `:7403` |
| Invoice and quote, first tab | Herausgeber (publisher) | Bearbeiten | `locales/de-DE/billing.json:2004`, `:2562` |
| Invoice, address box | Bill zu | Rechnung an | `locales/de-DE/billing.json:2096` |
| Invoice, third tab | Detailliert | Details | `locales/de-DE/billing.json:2564` |

Screenshots `r-de-orgticketing`, `r-de-invoice`, `r-de-quote`.

### 14. German audit log: three English pieces (S)
- "Gerätebefehl › Reboot", "Organisation › Portal preview: angesehen", "Softwarerichtlinie › Inventory: genehmigt". `l6-3`, `r-de-audit`.
- **Repair:** `audit.actionWords.parts` in the `admin.json` of each language needs `reboot` ("Neustart"), `portal_preview` ("Portalvorschau") and `inventory` ("Inventar"). `nameOf` in `lib/auditActionRule.ts` looks there. Not tried.

### 15. A device, Patches: the result of the last scan is always English (S)
- German: "Letzter Scan: 02.01.2027, 09:26 (Completed)". `r-de-devpatch`.
- `components/devices/DevicePatchStatusTab.tsx:1230` only makes the first letter of the server's word a capital. **Repair:** word it through the language file, as the history table on the same page does.

### 16. Moving a ticket: the warning about drafts is not announced (S)
- With `/ai-drafts` blocked the window says "Could not check for AI drafts. The move deletes them if there are any." The sentence comes after the focus is already on the field, and nothing marks it as news (no `role="status"`, no `aria-live`). Judged by the markup, not with a screen reader. `l8-4`.
- **Repair:** `components/tickets/TicketMoveOrgDialog.tsx`, the box with `data-testid="ticket-move-loses"`: add `role="status"`, and keep the box in the page while it is empty.

### 17. Accounting, a connected provider (S)
- "Save fee mapping" has no border and no colour and looks like a sentence. `components/integrations/AccountingFeeSettings.tsx:65`: give it the classes of the button "Refresh".
- The date of the connection has the label "Active". `components/integrations/AccountingConnectionPanel.tsx:776`: a word of its own, "Connected since". `l2-3c` (connection made up).

### 18. German: two names for one thing (S)
| Menu or place | Page |
|---|---|
| Zeiterfassungen | Stundenzettel |
| Audit-Protokoll | Auditprotokoll |
| Analysen | Analytik |
| Admin-Kontoaudit (path) | Prüfung des Administratorkontos (title) |
| Offene Warnungen (tile of a site) | "Keine offenen Alarme" in the same tile, `locales/de-DE/settings.json:8110` |

### 19. Small, for a decision
- The same event is 09:11:43 in the audit log and 10:11:43 in the activities of the device: one uses the zone of the browser, the other that of the site. Neither names its zone.
- A person without the right to something still gets red lines (403) in the console: dashboard as Partner Billing (8), a quote (2), settings of an organization with reading only, an archived organization (2), `/tickets` with reading only (2). Nothing is wrong on the page.
- German at 1280 px: in the list of organizations "30 offen" ends under the fixed column of the "…" (24 px too wide), and in AI for Office the Entra column is half covered. Both lists scroll sideways.
- Phone, dashboard, recent activity: a long action touches the symbol of the next column.
- Dashboard of a person without tickets and alerts at 1280 px: the left two thirds beside "Fleet status" are empty (`l9-8`).

## Packages

No file stands in two packages.

| Package | Findings | Files |
|---|---|---|
| A. Phone and narrow windows | 1, 2, 3, 11, 12 | `BulkBar.tsx`, `PamRuleModal.tsx`, `WorkspaceChatPanel.tsx`, `PolicyEditor.tsx`, `FleetDesignPage.tsx`, `RecordHeader.tsx` |
| B. Invoice | 4, 5 | `InvoiceEditor.tsx`, `InvoiceActions.tsx` |
| C. Settings and integrations | 6, 10, 17 | `CustomerDomainsCard.tsx`, `M365TenantSection.tsx`, `M365Integration.tsx`, `AccountingFeeSettings.tsx`, `AccountingConnectionPanel.tsx`, `locales/*/integrations.json` |
| D. Frame | 7, 8 | `Sidebar.tsx`, `ApprovalsInbox.tsx`, `NotificationCenter.tsx`, one new event file |
| E. Words | 13, 14, 15, 18 | `locales/de-DE/settings.json`, `billing.json`, `common.json`, `reports.json`, `pages.json`, `security.json`, `locales/*/admin.json`, `DevicePatchStatusTab.tsx` and its language file |
| F. Move window | 16 | `TicketMoveOrgDialog.tsx` |
| G. Back closes a drawer, after a decision | 9 | `Drawer.tsx` |

## The single steps

**settings-and-ai-second-walk**
1. Holds.
2. Holds, keyboard only.
3. Holds.
4. Holds.
5. Holds, English and German.
6. Partly: the organization stands there. A chat without an organization was not tried.
7. Holds.
8. Holds.
9. Holds by the names of the buttons in the accessibility tree.
10. Partly: with Wisp off no request goes out. An active permission could not be made here.

**provider-forms-and-administration**
1. Not possible here: needs a real browser profile with a saved password.
2. Holds. Google with a stored connection, Microsoft 365 made up, answer after 4 seconds.
3. Holds, connection made up. Findings 17 beside it.
4. Not possible here: Safari and Firefox.
5. Does not hold as written. Both pages have their title, but "Sign in as a platform admin" was never on the screen (looked at every 0.1 seconds, renewal of the session delayed by 2.5 seconds): the sign-in page opens first. Nobody misses anything, so this is no finding.
6. Holds for a session that has ended. In a browser where nobody had signed in, the title is English for the moment before the sign-in page.

**security-and-governance-second-walk**
1. Partly: arrow keys scroll the table, View, Edit and Delete work. A real finger was not available.
2. Holds.
3. Holds.
4. Holds, 130 recommendations made up, 1.5 seconds delay.
5. Partly: holds by key. Safari is not possible here.
6. Holds, answer made up.
7. Holds, design made up.
8. Holds: the tab stands under "Mehr".

**settings-and-frame-third-walk**
1. Holds. Finding 6 beside it.
2. Partly: the control says `aria-disabled` while it saves. No screen reader.
3. Partly: 0 px too wide on an emulated phone, no real one.
4. Partly: both key names are right with an emulated system name.
5. Holds.
6. Does not hold: Back, finding 9. Everything else in the step was as described, on an emulated phone.
7. Holds.

**ai-and-settings-after-the-reviews**
1. Holds.
2. Partly: holds in Chromium, no Safari.
3. Partly: holds in Chromium, no Safari.
4. Partly: the attributes are right, no screen reader.
5. Partly: the tabs are there. The page asked for no route that was missing.
6. Holds.
7. Holds.

**audit-words-say-what-happened**
1. Holds.
2. Holds.
3. Holds. Finding 14 beside it.
4. Holds.
5. Holds.
6. Holds.

**small-places-after-the-walks**
1. Holds for the message. Finding 5 beside it.
2. Holds for the message. Finding 2 beside it.
3. Does not hold: finding 1.
4. Holds.
5. Holds, English and French.
6. Holds.
7. Holds, also at 360 px.
8. Holds.
9. Holds.
10. Holds.

**tabs-windows-and-approval-state**
1. Holds, approval and answers made up.
2. Partly: the event for a return to the window was sent by the script, "Not approved" and "Write off" came without a reload. No real Alt+Tab.
3. Partly: one request for each of two tickets, with the same kind of event.
4. Does not hold by the markup: finding 16.
5. Partly: at 320 x 200 the window opens at its top, has the focus and a name, and Tab goes to Cancel. No screen reader.

**repairs-shared-parts**
1. Holds.
2. Holds for all three lists.
3. Holds.
4. Partly: 250 made-up organizations, 12 seconds for each page, all 250 arrive after 36 seconds. The sites were not tried.
5. Holds, the chat was opened by the script.
6. Does not hold as written: Help cannot be closed while the notifications are open, finding 8. Once they are closed with the bell, the focus goes to the account menu as expected.
7. Holds, also at 360 px. The card is called "Pick up where you left off".
8. Holds, no error 418.
9. Holds for a dialog and for a drawer.

**repairs-settings-security-and-ai**
1. Holds.
2. Holds.
3. Holds.
4. Holds.
5. Holds. Finding 7 beside it.
6. Holds, answers made up.
7. Holds, answers made up.
8. Holds, a made-up sign-in.
9. Partly: holds on "Portal", answer made up. That person is not offered the tab "Domains".

**privileged-access-in-view**
1. Holds.
2. Does not hold: the switch, Re-approve and Delete work, but Save in the window of Edit is cut, finding 2.
3. Holds.
4. Partly: each row stands once in the accessibility tree. No screen reader.
5. Holds.
6. Holds.

## Dark at 360 x 740 and German at 1280

49 addresses were opened once in each round, with the longest organization name chosen, and each screenshot was looked at: dashboard, devices and a device (activities, patches), tickets and a ticket, timesheet, organizations, an organization and its settings (general, portal, ticketing, security), two sites, users, roles, ticketing settings (statuses, categories, email), AI models, approvals, privileged access (four tabs), audit log, security overview, administrators, recommendations, scans, EDR, detection rules, software inventory, capacity, AI chat, AI for Office and a policy, AI tasks, fleet design, invoices and an invoice, a quote, contracts, integrations (Google, Microsoft 365, accounting), patch advisories (only as "Access denied"). No page was wider than the window.

## Not reached

- Safari, Firefox, screen readers, real phones, and everything that needs an outside account.
- The two extra rounds looked at the upper part of each page. Windows and drawers were not opened again in dark and German.
- Not in the two extra rounds: `/remote`, `/remote/quick-support`, the template pages, the requests for portal access, the approval-security tab and the trust action page.

## The stack, where the documents did not fit

- The Docker service did not run and had to be started by hand.
- The base images had to be built one after the other, and from copies of the Dockerfiles outside the repository that know the certificate of the network here.
- `pnpm wt-stack up --org-users` needs an `.env`. The list in the CI job `portal-dev-e2e` is enough for the start. The pages of these lists also need the switches for AI, Microsoft 365, Google Workspace, AI for Office (`CLIENT_AI_ENTRA_CLIENT_ID`), QuickBooks, tool sources, the domain for incoming tickets, and `PORTAL_ENTRA_*` and `PORTAL_GOOGLE_*` for the sign-in cards (the Google client id must end in `.apps.googleusercontent.com`).
- The first visit of each page can stay white while it is built. Open each page once before you measure.
- A decided approval of a ticket cannot be changed back in the database. A script that runs again needs a new request each time.
- The stack and the `.env` were removed at the end.
