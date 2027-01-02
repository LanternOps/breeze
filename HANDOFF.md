# A look before version 1.0: small windows, large text and dark mode on the pages for security, money and settings
## State
Finished. Read only: no product code was changed. Base: `fix/shared-parts-joined-39` at `0f1ba53292`.

**In short.** Dark mode is calm and right on nearly every page. The exceptions are the integrations and a few badges. The sign-in pages, the account pages and most of the settings fit at every width. What hurts at a customer's desk is a small number of shared causes:
- dialogs that cannot be scrolled when they are taller than the window (1, 2)
- lists that hide the facts a decision needs behind a fixed column of buttons (3, 5)
- tools that appear only under a mouse (4)
- one long customer name or one long choice that pushes a whole page wide (7 to 12)

All 25 findings need only the client. None needs the API.

## How it was measured
- The production build of the web app, made-up answers of the API and a headless browser. The made-up data has long names, large amounts, many rows and several organizations.
- 471 views: every page below with its tabs, and most of its drawers, dialogs and menus.
- Sizes: 1280x800, 1024x768, 768x1024, 360x740, and 640x400, which is what a window of 1280x800 becomes at a zoom of 200 %.
- English, German and Turkish at all five sizes. Colours in light and dark at 1280 and at 360.
- A script measured a page that is pushed sideways, controls outside the window or under another control, cut text, click areas, contrast, and light patches in dark mode.
- I then looked at one dark picture of every view, and at the pictures of the places the script had found.
- "1257 in 1024" means: the content is 1257 px wide and the space for it is 1024 px.
- One reviewer tried to refute every finding from the code. No finding fell completely. Nine were corrected, and the corrected text is what stands here. Finding 6 came after that review: I proved it with a test in the browser, and the reviewer did not see it.
- Paths are below `apps/web/src/components/` unless they start with `layouts/`.

## 1. What I looked at
"Good" means: opened at all five sizes and in dark mode, nothing found that disturbs. Numbers in brackets are the findings in part 2.

### Sign-in, account, setup
| Page | Good | Not good |
|---|---|---|
| /login, /login/[partner], /auth, second step (code, SMS, passkey, recovery) | Calm in both themes, fits in English | At 360 in German 378 in 360, in Turkish 372 (23) |
| /forgot-password, /reset-password, /auth/verify-email, /auth/connect-sso, /auth/mfa/setup, /accept-invite, /register-partner | Good, also the pages for expired links | – |
| /setup (all steps) | Good | German at 360: "Save and continue" 1 px too wide. Not worth a change. |
| /account/connected-apps, delete, devices, inactive, test-approval | Good | – |

### Security, PAM, DNS
| Page | Good | Not good |
|---|---|---|
| /security | Dark mode, 768 and up | Wider than a phone (22) |
| /security/score, trends, recommendations, user-risk | Good | – |
| /security/antivirus, firewall, encryption, password-policy, admin-audit | Filters, drawers, cards on a phone | Antivirus at 1024: the status columns need sideways scrolling (7). Recovery keys: old rows hard to read (20). |
| /security/edr (SentinelOne, Huntress, other) | Details drawer, cards on a phone | Severity and status out of sight at 1024 (5) |
| /security/scans, sweeps, threats | Threat list, sweeps | Start panel wider than a phone (22), threat detail (12) |
| /security/detection-rules (list, import, test, set) | Good | Rule editor cannot be finished on a phone (1) |
| /pam overview, rules, signer groups | Layout good | Pale badges (18), rule footer on a phone (13) |
| /pam requests, audit | Respond dialog explains itself well | Target out of sight (3), dialog height (1), revoke (13), badges (18) |
| /dns-security (all tabs) | Good | Integrations at 1024: Events needs sideways scrolling (7) |

### Backup, cloud backup
| Page | Good | Not good |
|---|---|---|
| /backup overview, job list | Dark mode, 768 and up | Wider than a phone (22) |
| profiles, snapshots, verification, vault, encryption | Good at every width in English | German and Turkish: tab row too wide (6) |
| restore | The steps themselves | "Latest restore job" is crushed at 1280 (14) |
| SQL Server, Hyper-V, SLA | 768 and up in English | German tab row (6), phone (10, 22) |
| recovery bootstrap | Tablet and up | At 360: 414 in 360 (22) |
| /c2c connections, configs, jobs, items | Good | German at 360: 10 to 31 px too wide (6) |

### Money, contracts, agreements
| Page | Good | Not good |
|---|---|---|
| /billing/invoices | Bulk work, cards on a phone | Long customer name hides the status (7), "Deposit unpaid" pale (19) |
| /billing/invoices/[id] (draft, issued, overdue, paid, void, preview) | Lines scroll inside their own box, as they should | Send dialog at 200 % (1), light badge in dark mode (17), balance in Turkish (8) |
| /billing/quotes | As invoices | (7), (19) |
| /billing/quotes/[id] (draft, sent, accepted, declined, converted, preview) | Preview, detail, totals bar | Send dialog (1), tools only under a mouse (4), one dark text (17) |
| /billing/autopay | Good | – |
| /contracts, /contracts/new | New contract good, bulk good | (7) |
| /contracts/[id] | Summary, edit mode | Lines table too wide from 1024 down in German, from 768 down in English (8) |
| /agreements/templates, /agreements/signed | Lists, editor, drawers good | Version window cannot be closed with its button (1) |

### Reports, analytics, audit, AI
| Page | Good | Not good |
|---|---|---|
| /reports (saved, runs), adhoc, templates | Good | "Combine reports" has no reachable button (1) |
| /reports/new, [id]/edit, series/[id] | Tablet and up | Phone (23) |
| /analytics operations, SLA | Good | Gauge number pale (19) |
| /analytics capacity | 1024 and up | Twice as wide as a tablet (11) |
| /audit | Good, also row details and filters | One light badge in dark mode (24) |
| /ai-risk (all tabs) | Good at tablet width and up | Approvals at 360 in German: 466 in 360 (23) |
| /ai-agents impact, runs, run details, fix-memory, fleet-design | Good | Impact: acknowledge dialog at 200 % (1). Fix memory: pale badges (19). Run steps at 360 are a narrow column, still readable. |

### Integrations
| Page | Good | Not good |
|---|---|---|
| overview, PSA, webhooks, Stripe, TD SYNNEX | Good | Overview on a phone (23) |
| QuickBooks, Xero | Connection steps | Light patches in dark mode (16), items tab too wide (10), customer import has an invisible heading (15) |
| SentinelOne, Huntress, other EDR, backup, UniFi, Microsoft 365, Google, Pax8 | Layout at 1024 and up in English | Light patches in dark mode (16). Huntress 745 in 704 at 768. Pax8 on a phone (23). |

### Settings
| Page | Good | Not good |
|---|---|---|
| /settings, users, roles, SSO, API keys, enrollment keys, variables, custom fields, access reviews, flow limits, connected apps, plan, service principals, office add-in bindings | Good at every width and in both themes | Short dialogs reach their limit at 200 % (1) |
| /settings/profile | 768 and up | Phone (10) |
| /settings/partner (all tabs) | Good | AI provider (10), remote access 399 in 360 (23), domain record headings pale (19) |
| /settings/organizations/[id] (all tabs) | Most tabs good | Notifications and portal (9), AI (10), one badge (24) |
| /settings/ticketing (all tabs) | English good | German and Turkish tab row at 1024 (6), categories on a phone (23), button text in dark mode (24) |
| /settings/billing (all tabs), /settings/catalog | Lists good | Item drawer (21) |
| /settings/deliverable-templates | Good | 409 in 360 (23), applying a set (2) |
| /settings/ai, ai-usage, ai-script-authoring, ai-agents, tool-sources | Good at tablet width and up | AI agents and tool source on a phone (23), add tool source at 200 % (1) |
| /settings/wisp-memory | Good | Two lists of choices on a phone (10), dimmed rows (20) |

### Admin
| Page | Good | Not good |
|---|---|---|
| deletion requests, quarantined, trust queue, trust act, monitor conversion, patch advisories, preview features, sending domains, third-party catalog, user devices, connected apps, Wisp | Good, dialogs too | Long customer name in deletion requests (7) |
| system (connections, health, deprecations) | Good at tablet width and up | 414 in 360, German 530 in 360 (23) |
| AI kill switch, AI models, LLM catalog | Layout | Light patches in dark mode (24) |

Some old addresses only lead on to another page, so I did not count them as pages: for example /settings/filters, /settings/sites, /settings/alert-templates, /security/incidents, /settings/webhooks, /register.

## 2. Findings, the worst for a person's day first

### 1. A dialog taller than the window cannot be finished
- **Where:** the shared dialog, seen on quotes, invoices, reports, agreements, detection rules, PAM, tool sources.
- **The person** opens "Send quote" with the text enlarged, or "Combine reports" on a normal laptop. The dialog is cut at the top and at the bottom, nothing scrolls, and "Send" or "Cancel" is below the edge. They expect to scroll to the button.
- **Proof:** `shared/Dialog.tsx:382-399`: the layer is fixed and centres its content, without a scroll unless the caller asks for it, and the panel has no greatest height. These buttons were outside and could not be reached:

| Dialog | Called from | Sizes |
|---|---|---|
| Combine reports | `reports/series/CombineDialog.tsx:131` | 1280, 1024, 640, 360 |
| Template version | `agreements/TemplateVersionDialog.tsx:37` | 1024, 640, 360 |
| Detection rule editor | `security/detectionRules/RuleEditorDialog.tsx:67` | 640, 360 |
| PAM respond | `pam/PamRespondModal.tsx:349` | 640; German also 360; for a script request also 1280 and 1024 |
| Send quote | `billing/quotes/QuoteActions.tsx:1338` | 640; German also 360 |
| Send invoice again | `billing/InvoiceSendComposer.tsx:277` | 640 |
| Accept for the customer | `billing/quotes/AcceptOnBehalfDialog.tsx:292` | 640 |
| New quote | `billing/quotes/QuotesPage.tsx:511` | 640 |
| Change currency (German) | `billing/ChangeCurrencyDialog.tsx:66` | 640 |
| Add tool source | `toolSources/ToolSourceForm.tsx:54` | 640 |
| Acknowledge failures | `aiAgents/WispTrustAcknowledgeDialog.tsx:183` | 640 |

- A search in the code finds 97 uses of the dialog that set no height and no scroll. Most are short. Long ones outside my pages have the same risk, for example `devices/AddDeviceModal.tsx:1127` and `patches/PatchApprovalModal.tsx:269`.
- **Fixed by:** the shared part itself. Let the layer scroll and centre the panel with an automatic margin, so that every caller is cured at once. `settings/AccessReviewForm.tsx:117` shows the scrolling layer. `pam/PamRuleModal.tsx:536-542` shows a footer that stays in view.
- **Files:** `shared/Dialog.tsx` and its test. **M** (small change, many users). Only the client.

### 2. The drawer with the planned deliverables does not scroll
- **Where:** a contract or a customer, Deliverables, "Occurrences". The same when a set of deliverables is applied.
- **The person** opens the list of planned deliveries to mark one as delivered. Only the first ones are in the window. The rest, with their buttons, is below the edge at every size, also on a large screen.
- **Proof:** `shared/Drawer.tsx:198` gives its content no scroll of its own. `deliverables/OccurrenceDrawer.tsx:351` and `deliverables/ApplyTemplateModal.tsx:156` add none. Measured with nine entries: the later ones cannot be reached at any of the five sizes.
- **Fixed by:** `min-h-0 flex-1 overflow-y-auto` with padding around the content, as `sensitiveData/ScanDrawer.tsx:66`.
- **Files:** the two named. By code the same lack is in `monitoring/MonitorActivityTab.tsx:212`, `peripherals/PeripheralPolicyView.tsx:26` and `remote/EventViewer.tsx:939`, which are not my pages. **S.** Only the client.

### 3. PAM requests: "Respond" is in view, what is asked for is not
- **Where:** /pam, Requests. The Audit tab has the same width problem without the fixed column.
- **The person** sees when, which device and part of the user, and the button "Respond". Which program wants the rights, by which way, and the status are outside. They must scroll the table sideways for every look, or open each request. On a phone it is the same wide table instead of cards.
- **Proof:** the table needs 1488 px and has 974 at 1280, 718 at 1024 and 326 at 360. Before scrolling, Target, Flow and Status are 0 % visible at all of them. With short names it still fails at 1024. Places: `pam/PamRequestsTab.tsx:264-274`, fixed column `pam/ui.tsx:32-33`. Audit: 2133 px, `pam/PamAuditTab.tsx:355-364`.
- **Fixed by:** `shared/ResponsiveTable.tsx` with cards on a phone, as `security/edr/EdrFindingList.tsx:88-155`. Put the target first and the status under it, and the device and user in one column.
- **Files:** `pam/PamRequestsTab.tsx`, `pam/PamAuditTab.tsx`, `pam/ui.tsx`. **M.** Only the client.

### 4. Quote editor: a tablet does not show the section tools
- **Where:** /billing/quotes/[id], draft.
- **The person** edits a quote on a tablet at the customer and wants to move or remove a section, or put a new one between two others. The menu and the button exist but are invisible, because they appear only when a mouse passes over them.
- **Proof:** with a touch screen (`hover: none`) the measured opacity is 0. Places: the section menu `billing/quotes/QuoteEditor.tsx:2882`, "Add section" between two sections `:3488`. I found no other visible way to move or remove a section. Less serious: a section can always be added at the end (`:3040`), and the tick boxes of the lines (`QuoteLineRows.tsx:1254`, `QuoteBlockCard.tsx:533`) appear after a tap into the row, which nobody can guess.
- **Fixed by:** always visible without a mouse: `[@media(hover:none)]:opacity-100`, as `tickets/TicketFeed.tsx:57` and `tickets/TicketQueueList.tsx:154`.
- **Files:** the three named. **S.** Only the client.

### 5. Threat lists: "Kill" and "Roll back" are in view, the severity is not
- **Where:** /security/edr, SentinelOne, Huntress and other EDR.
- **The person** works at 1024, or at 1280 with long names. The buttons at the right stand fixed and cover the rest. The name of the threat is a sliver, severity and status are gone until they scroll sideways. They expect to see how bad it is next to the button that acts.
- **Proof:** SentinelOne at 1024: Threat 2 % visible, Severity, Status and Detected 0 %. At 1280: Threat 58 %, the other three 0 %. Huntress at 1024: Title 39 %. With short names at 1024 the severity is still 0 to 7 %. Place: `security/edr/EdrFindingList.tsx:17,110`. The row opens a drawer with everything, and a phone gets cards, so nothing is lost for good.
- **Fixed by:** severity and status under the name, or the actions in the shared `ActionMenu`.
- **Files:** `security/edr/EdrFindingList.tsx`, `security/S1ThreatList.tsx`. **M.** Only the client.

### 6. The row of tabs is too long in German and Turkish
- **Where:** /settings/ticketing at 1024, /backup at 1280 and 1024, a little on /c2c at 360.
- **The person** reads German. The last tab runs out of the window ("Zeiterfass…") and the whole page moves sideways. They expect it in "More", as it is meant to be.
- **Proof:** ticketing at 1024: German 803 in 768, Turkish 837 in 768. Backup SLA in German at 1280: 1066 in 1024. In Turkish every tab of Backup is at least 1034 in 1024 at 1280. In the browser I then changed the width of the row by 6 px, which makes it measure again. One tab fewer stood in the row, and in German the page fitted exactly. So the widths it works with are old: the row measures again only when the tabs or their counts change, or the fonts arrive (`shared/OverflowTabs.tsx:129-135`, `:172-188`), not when the translated words arrive.
- **Fixed by:** the words of the tabs in the key at `:129`. In Turkish 3 px were still left over after the second measuring, so a few px of reserve belong in the same change.
- **Files:** `shared/OverflowTabs.tsx` and its test. **S.** Only the client.

### 7. One long customer name makes the whole list unreadable
- **Where:** /contracts, /billing/invoices, /billing/quotes, /admin/account-deletion-requests. Antivirus and DNS integrations to a lesser degree.
- **The person** has one customer with a name of 60 letters. From then on every row pays for it: the contract names break into a tower of short lines, and on a laptop the status of the invoices is outside the window.
- **Proof:** contracts at 1280: Organization 462 px, Name 98 px, one row 341 px high. With a short customer name: Name 297 px, row 99 px. Invoices at 1280 need 1210 and have 974, so the status is outside; with a short name they fit. At 1024 the due date, the total, the balance and the status of an invoice are outside. Cause: `shared/EntityLink.tsx:59` cuts long text only inside a limited width, and the cells of `shared/list/ListTable.tsx:265-282` have none.
- **Fixed by:** a greatest width for the customer column, as `aiAgents/FixMemoryPage.tsx:129-131` (`max-w-48`), with the full name as a tooltip. Best once in `ListTable` as a property of a column.
- **Files:** `shared/list/ListTable.tsx`, `contracts/contractColumns.tsx`, `billing/invoiceColumns.tsx`, `billing/quotes/quoteColumns.tsx`, `admin/AccountDeletionRequestsList.tsx`. **M.** Only the client.

### 8. Contract detail is wider than a tablet, and its tables run under the next card
- **Where:** /contracts/[id]. Also the balance on an issued invoice in Turkish.
- **The person** opens a contract on a tablet. The page moves sideways and the tax column is outside. At 1024 the history of the hour blocks runs under the card on the right, and its links to invoices cannot be pressed.
- **Proof:** English 755 in 704 at 768, and 747 in 360. German 831 in 768 at 1024. `contracts/ContractDetail.tsx:435-436` and `contracts/HourBlockPanel.tsx:172`: tables without a box that scrolls. Invoice in Turkish at 1280: 1084 in 1024, because label and amount stand in one row that does not break (`billing/InvoiceDetail.tsx`, `invoice-detail-balance`).
- **Fixed by:** the scrolling box of `billing/InvoiceEditor.tsx:712`. For the balance: let the row break.
- **Files:** `contracts/ContractDetail.tsx`, `contracts/HourBlockPanel.tsx`, `billing/InvoiceDetail.tsx`. **S.** Only the client.

### 9. Settings of a customer: notifications and portal are wider than a laptop
- **Where:** /settings/organizations/[id], tabs Notifications and Customer Portal.
- **The person** sets which alerts go to Slack. At 1280 the ticks for Slack and webhook stand outside the window. In the portal tab the list of people for the preview, with a long name and address in it, pushes the page to the right.
- **Proof:** notifications 1257 in 1024 (window 1280) and 1257 in 768. Portal 1343 in 1024, 1343 in 768, 1071 in 360. Places: `settings/OrgNotificationSettings.tsx:148` with the table at `:362`, `settings/OrgPortalPreviewPanel.tsx:141`.
- **Fixed by:** columns with `minmax(0,…)`, as `endpointMessages/EndpointMessagesPage.tsx:199`; `max-w-full` on the select, as `clientAi/SessionsTab.tsx:388`.
- **Files:** the two named. **S.** Only the client.

### 10. A list of choices is as wide as its longest choice
- **Where:** AI provider (partner) and AI (customer), QuickBooks items, profile, Wisp memory, SQL Server backup.
- **The person** opens the page on a tablet or phone. One select with a long entry pushes the page sideways, and the text beside it leaves the window.
- **Proof:** AI provider 913 in 768 at 1024 and 641 in 360. Customer AI 888 in 768. QuickBooks items 798 in 768. Profile 446 in 360. Wisp memory 497 in 360. SQL Server 464 in 360. Places: `settings/aiModels/FallbackListEditor.tsx:64-72`, `integrations/AccountingMappingWorkbench.tsx:619`, `settings/RemoteToolSettings.tsx:116`, `settings/WispMemoryPage.tsx:264,286`, `backup/MssqlDashboard.tsx:482`.
- **Fixed by:** `max-w-full`, as `integrations/RemoteCandidatePicker.tsx:64`.
- **Files:** the five named. **S.** Only the client.

### 11. Analytics, Capacity: twice as wide as a tablet
- **Where:** /analytics, tab Capacity.
- **The person** shows the storage forecast to a customer on a tablet. The page is twice as wide as the screen, and the charts and numbers are cut.
- **Proof:** 1441 in 704 at 768, 1433 in 640, 714 in 360. `analytics/AnalyticsPage.tsx:1495` is a grid without a column below 1024 px, so it takes the width of its content. The table inside (`analytics/StorageRunway.tsx:322`) already scrolls by itself and needs no change.
- **Fixed by:** `grid-cols-1` on the grid, as `contracts/ContractEditor.tsx:1185`.
- **Files:** `analytics/AnalyticsPage.tsx`. **S.** Only the client.

### 12. Threat detail: the path of the file lies over the next field
- **Where:** /security/scans, Threats, one threat.
- **The person** reads where the infected file is. The path runs across "Provider", so neither can be read, and the page moves sideways.
- **Proof:** 1222 in 1024 at 1280, 1051 in 768 at 1024, 589 in 360. `security/ThreatDetail.tsx:504` has no rule to break the text. The related threats (`:248-262`) use the rule only in one of two cases.
- **Fixed by:** the file's own `NARROW` (`:180`) in both places. `security/threats/FindingDrawer.tsx:190` gives the path a row of its own.
- **Files:** `security/ThreatDetail.tsx`. **S.** Only the client.

### 13. PAM: the path leaves the revoke dialog, the rule cannot be saved comfortably on a phone
- **Where:** /pam, Requests, Revoke; Rules, edit.
- **The person** is asked to confirm the end of a permission and cannot read for which program, because the path runs out of the dialog. On a phone "Save changes" of a rule is half outside.
- **Proof:** revoke: 493 in 446 at every width from 640 up, also in Turkish (490). `pam/PamRevokeModal.tsx:87-93` has no rule to break. Rule: 378 in 326 at 360, German 435. The row at `pam/PamRuleModal.tsx:930` does not wrap.
- **Fixed by:** `[overflow-wrap:anywhere]`, as `pam/RuleCriteria.tsx:18`; `flex-wrap`, as `shared/list/ListPager.tsx:106`.
- **Files:** the two named. **S.** Only the client.

### 14. Restore: the card with the latest restore is crushed on a laptop
- **Where:** /backup, Restore.
- **The person** watches a restore at 1280. The card is a narrow strip: the title takes three lines and the numbers run over the edges of their four boxes. The history beside it has all the room.
- **Proof:** `backup/RestoreWizard.tsx:1187` shares the width by content, `:1223` puts four boxes side by side at the same width. German at 1280: 1216 in 1024. At 360: 654 in 360.
- **Fixed by:** `minmax(0,…)` for both columns, as `endpointMessages/EndpointMessagesPage.tsx:199`; two boxes in a row until the widest step.
- **Files:** `backup/RestoreWizard.tsx`. **S.** Only the client.

### 15. Dark mode: the heading of the customer import is invisible
- **Where:** /integrations, QuickBooks, Customers, import.
- **The person** works in dark mode and sees a panel without a title, with a white button and labels that can hardly be read.
- **Proof:** heading 1.07 to 1, label 2.52. `integrations/AccountingCustomerImport.tsx:178,200,203,211,247,257` use fixed greys and white without a dark form.
- **Fixed by:** `text-foreground`, `text-muted-foreground`, `bg-muted`, and the tones of `shared/chipTones.ts`.
- **Files:** the one named. **S.** Only the client.

### 16. Dark mode: marks and notes on the integrations stay bright
- **Where:** /integrations: QuickBooks, Xero, SentinelOne, Huntress, EDR, backup, UniFi, Microsoft 365, Google, Pax8.
- **The person** sees glaring light patches ("Connected", warnings, errors) on a dark page. "Disconnect" is hard to read (2.79).
- **Proof:** fixed light colours without a dark form:
  - `integrations/HuntressIntegration.tsx:118-121,190-220,857,991,1123,1190,1272,1278`
  - `integrations/SecurityIntegration.tsx:110-143,677,868,943,951,1013`
  - `integrations/AccountingConnectionPanel.tsx:586-628,693,981`
  - `integrations/BackupProviderConnectionCard.tsx:56-90,293`, `integrations/EdrProviderConnectionCard.tsx:65-78,370`
  - `integrations/UnifiIntegration.tsx:150-193`, and below `integrations/unifi/`: `ApiKeysCard.tsx:34-40,320`, `ConnectedSummaryCard.tsx:47,79,136`, `RestrictedKeyNotice.tsx:24`, `SiteMappingCard.tsx:277,296`
  - `integrations/M365Integration.tsx:327,331,557`, `integrations/GoogleWorkspaceIntegration.tsx:278,282`, `integrations/Pax8Integration.tsx:709,717,724`
- **Fixed by:** `CHIP_TONE` in `shared/chipTones.ts`.
- **Files:** those named. **M** (many places, each simple). Only the client.

### 17. Dark mode: the state of the accounting sync and a warning in the quote
- **Where:** an issued invoice, and the lines of a quote.
- **The person** cannot read why an invoice did not reach QuickBooks, and misses that a counted quantity of a quote line has changed.
- **Proof:** error text 2.79, difference 2.53, badge stays light: `billing/AccountingSyncCard.tsx:244-251,320,332`. Banner `billing/InvoiceWorkspace.tsx:185`. Quote: "count changed" 1.25, `billing/quotes/QuoteLineRows.tsx:368,371`.
- **Fixed by:** `text-warning-foreground dark:text-warning`, as `billing/quotes/QuoteLineRows.tsx:169`; `text-warning-ink` and `text-destructive-ink` for text.
- **Files:** the three named. **S.** Only the client.

### 18. Light mode: the status of a PAM request is pale
- **Where:** /pam, all tabs.
- **The person** looks for what is still waiting. "Pending" in yellow on pale yellow is one of the hardest words on the page to read.
- **Proof:** Pending 2.62, Approved 2.76, Revoked 3.77, risk marks 2.79 to 3.77 in 10 px letters: `pam/types.ts:349-365`, `pam/ui.tsx:155-156`, `pam/PamRulesTab.tsx:433,459`. White on green "Approve elevation" 3.22 in both themes: `pam/PamRespondModal.tsx:608-609`.
- **Fixed by:** `CHIP_TONE` in `shared/chipTones.ts`, letters of at least 12 px, a darker green for the button.
- **Files:** the four named. **S.** Only the client.

### 19. Light mode: warning colour used as the colour of words
- **Where:** invoices, quotes, contracts, fix memory, analytics, sending domains.
- **The person** overlooks "Deposit unpaid", or a hint at a contract line that something is missing.
- **Proof:** "Deposit unpaid" 2.07, "paid" 3.34 (`billing/invoiceColumns.tsx:24`, `billing/quotes/quoteColumns.tsx:43`). "Demoted" 2.00 (`aiAgents/FixMemoryPage.tsx:123-124`). Gauge 2.26 (`analytics/GaugeWidget.tsx:74`). Hints in contracts 3.12 (`contracts/AllowanceCell.tsx:65`, `contracts/HourBlockPanel.tsx`, and `contracts/ContractEditor.tsx:1538,1702,1722,1775,2080,2101,2125,2175,2239,2351`). Domain records: headings and "Pending" 2.29, "Verified" 3.50, and too weak in dark mode as well (2.87, 2.58) (`settings/sendingDomains/DnsRecordsTable.tsx`).
- **Fixed by:** `text-warning-ink` and `text-success-ink`, as `apps/web/DESIGN.md` says.
- **Files:** those named, and `settings/sendingDomains/DnsRecordsTable.tsx`. **S.** Only the client.

### 20. Dimmed rows that still hold buttons
- **Where:** recovery keys of a device, Wisp memory.
- **The person** needs an older recovery key, for a disk that still has it, and finds the row and its button "Reveal" in pale grey, as if it did not work.
- **Proof:** keys 2.55 to 2.73, `security/RecoveryKeysPanel.tsx:350`. Withdrawn memory 1.9 to 2.3 with the link "Show content", `settings/WispMemoryPage.tsx:360`.
- **Fixed by:** no dimming. Both rows already carry a badge that says it.
- **Files:** the two named. **S.** Only the client.

### 21. Catalog item: the price for one customer stands outside the drawer
- **Where:** /settings/catalog, one item or bundle.
- **The person** wants to enter a special price for a customer. They see only the list of customers. Currency, price and "Add" are to the right of the edge, and the drawer must be scrolled sideways.
- **Proof:** at 1280: 602 in 447 for an item, 818 in 447 for a bundle, with long names. `settings/CatalogItemEditorDrawer.tsx:1239-1271`: the select does not shrink.
- **Fixed by:** `min-w-0 flex-1`, as `shared/list/ListSortSelect.tsx:37`.
- **Files:** the one named. **S.** Only the client.

### 22. Phone: three overviews are as wide as their content
- **Where:** /security, /security/scans (start panel), /backup overview and job list, backup recovery.
- **The person** checks the state on a phone and must push the page left and right.
- **Proof:** at 360: security 462, scans 696 (also 696 in 640 at 200 %), backup 664 (also in 640), Hyper-V 671, recovery 414. Grids without a column below 1024 px: `security/SecurityDashboard.tsx:902,936`, `security/SecurityScanManager.tsx:258`, `backup/BackupOverviewContent.tsx:368` (the card at `:479`), `:535` (the card at `:536`).
- **Fixed by:** `grid-cols-1`, as `devices/DeviceInfoTab.tsx:1010`. The toolbar of Hyper-V (`backup/HypervDashboard.tsx:413`) and the token details (`backup/RecoveryBootstrapTab.tsx`) need `flex-wrap`.
- **Files:** those named. **S.** Only the client.

### 23. Phone: single rows that push the page
- **Where:** new report, report series, edit report, AI agents, tool source, integrations overview, Pax8, ticket categories, deliverable templates, admin system, sign-in in German and Turkish.
- **The person** sees buttons such as "Accept", "Test" or "Deactivate" cut at the edge of the phone.
- **Proof and fix for each place** (width at 360):

| Place | Width | Fix |
|---|---|---|
| `reports/series/CoversControl.tsx:95`, `SeriesTargetingFields.tsx:53` | 452, 428 | A `fieldset` is never narrower than its content: `min-w-0`, as `monitoring/MonitorEditor.tsx:1157` |
| `reports/ReportBuilder.tsx:1066` | 406, German 426 | The address must break |
| `settings/AiAgentsPage.tsx:872`, `settings/DeliverableTemplatesPage.tsx:480` | 405, 409 | `min-w-0` around the customer's name (`settings/OrgName.tsx:22`) |
| `integrations/ConnectionHealthPanel.tsx:146-153` | 437 | The same |
| `integrations/matching/SuggestionChip.tsx:15` (Pax8) | 431, German 511 | `flex-wrap` |
| `settings/TicketCategoriesPage.tsx:421` | 444, German 557 | A box that scrolls |
| `admin/system/ConnectionHealthJobsCard.tsx:209` | 414, German 530 | `flex-wrap` |
| `toolSources/DiscoveredToolsTable.tsx:202`, button "Test" | 447, German 615 | `flex-wrap` |
| `ai-risk/ApprovalHistoryFeed.tsx:98`, filters | 367, German 466, Turkish 438 | `flex-wrap` |
| `layouts/AuthShellBranded.astro:65` and its footer | German 378, Turkish 372 | `min-w-0`, and `flex-wrap` on the footer |

- **Files:** those named, and `settings/PartnerRemoteAccessTab.tsx` (399 in 360). **M** (many small ones). Only the client.

### 24. Dark mode: single light badges and white letters on light blue
- **Where:** LLM catalog, AI kill switch, AI models, remote access of a customer, audit, ticketing settings, TD SYNNEX.
- **The person** sees a few bright patches. The words on the main buttons of these pages are weaker than elsewhere.
- **Proof:**
  - Light badges: `admin/LlmProviderCatalog.tsx:73-74,152,807`, `admin/AiKillSwitch.tsx:173,183`, `admin/AiModels.tsx:380`, `settings/OrgRemoteAccessSettings.tsx:284`, `audit/AuditLogViewer.tsx:511`.
  - White on the main colour, 3.88: `settings/CannedResponsesCard.tsx:147,227`, `TicketPrioritiesTab.tsx:257`, `TicketStatusesTab.tsx:302,367,522`, `TicketCategoriesPage.tsx:413,624`, `TicketFormsCard.tsx:538,980`, `TdSynnexSftpPanel.tsx:503`, `TdSynnexEcExpressPanel.tsx:388,511`, `TdSynnexCatalogPanel.tsx:513,660`, `sendingDomains/AddDomainForm.tsx:60`. Eleven more are below `tickets/`, which are not my pages.
- **Fixed by:** `CHIP_TONE`; `text-primary-foreground`, as `pam/ui.tsx:42`.
- **Files:** those named. **S.** Only the client.

### 25. Click areas of 14 to 20 px beside another control
- **Where:** quote lines, the order of spare AI models, the eye that shows a secret on the integrations.
- **The person** on a tablet hits "Remove" instead of "Move down", or needs several tries for a tick.
- **Proof:** tick boxes 14 px (`billing/quotes/QuoteLineRows.tsx:1253`, `QuoteBlockCard.tsx:532`). Up, down and remove 20 px high, side by side (`settings/aiModels/FallbackListEditor.tsx:34`). Eyes 16 px (`integrations/SecurityIntegration.tsx:766`, `HuntressIntegration.tsx:1550`, `Pax8Integration.tsx:835`, `M365Integration.tsx:540`, `GoogleWorkspaceIntegration.tsx:454`).
- **Fixed by:** the sizes of `devices/DeviceMenu.tsx:23`; a label around the tick box, as `tickets/TicketQueueList.tsx:139`.
- **Files:** those named. **S.** Only the client.

## 3. Packages
No two packages touch the same file. A first: it cures the most with the least.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Shared dialog, drawers, tabs | 1, 2, 6 | `shared/Dialog`, `shared/OverflowTabs`, `deliverables/OccurrenceDrawer`, `deliverables/ApplyTemplateModal`, and the three drawers outside my pages | M |
| B. PAM | 3, 13, 18 | everything below `pam/` | M |
| C. Security | 5, 12, 20 (keys), 22 (security, scans) | everything below `security/` | M |
| D. Money and lists | 4, 7, 8, 17, 19 (money), 25 (quote) | `shared/list/ListTable`, everything below `billing/` and `contracts/`, `admin/AccountDeletionRequestsList` | L |
| E. Settings | 9, 10 (settings), 19 (domains), 20 (memory), 21, 23 (settings, tool source), 24 (settings), 25 (models) | everything below `settings/` and `toolSources/` | M |
| F. Integrations | 10 (QuickBooks), 15, 16, 23 (overview, Pax8), 25 (eyes) | everything below `integrations/` | M |
| G. Backup | 10 (SQL Server), 14, 22 (backup) | everything below `backup/` | S |
| H. Reports, AI, admin, sign-in | 11, 19 (gauge, fix memory), 23 (reports, AI risk, admin, sign-in), 24 (admin, audit) | `analytics/`, `reports/`, `aiAgents/`, `ai-risk/`, `audit/`, `admin/` without the deletion list, `layouts/AuthShellBranded` | M |

If D is too large for one person: 4, 17 and 25 (`billing/quotes/QuoteEditor`, `QuoteLineRows`, `QuoteBlockCard`, `billing/AccountingSyncCard`, `billing/InvoiceWorkspace`) can go alone.

Another report of this round proposes a tooltip for cut names in `shared/EntityLink`. Finding 7 needs the same tooltip. D should wait for it and not change `EntityLink` itself.

## 4. Not proven
- The long dialogs outside my pages named in 1: only the lack of a scroll was read in the code, their height was not measured.
- The three drawers outside my pages named in 2: read in the code only.
- The editor of an AI agent at 360: the script reports several fields outside the window. I did not separate this from the width of the page behind it (405 in 360).
- The bar for bulk work lies over the pager at 360 and 640 when rows are selected. Scrolling further may free it. Not followed up.
- The names of a few connection pages in Turkish may break differently with a real font cache. The numbers are from a fresh start of the browser.

## 5. Decisions for the owner
1. **Fix the height of dialogs once in the shared part, or in each caller?** Recommendation: once. About 50 callers already set their own height and keep working.
2. **Is a phone (360 px) a target for the pages of an administrator?** Recommendation: yes for reading and for approving (findings 1, 3, 13, 22), and "no sideways push, but no special design" for the rest (23).
3. **The grey for secondary text on a grey ground is about 4.2 to 1,** a debt that `apps/web/DESIGN.md` names itself. Recommendation: change the token once after 1.0, do not touch single pages. I did not count it as a finding.
4. **The "Beta" badge has 3.21 to 1 in light mode.** Recommendation: a darker tone in the one shared badge, together with package A.
5. **Small links and sort headings of 16 px height** ("Preview", "Copy", names of columns). Recommendation: leave links in running text, give sort headings a larger area when `ListTable` is open for finding 7.
6. **The fixed column with buttons in wide tables.** Recommendation: keep it only where the facts for the decision are in view at 1024. Otherwise use the shared menu with one button.

## 6. What I did not look at
- The audit baselines pages, the vulnerability pages and the recovery plan editor, which the brief names as known.
- Findings of the ten earlier reports. Where I met one, I left it out.
- Colours at 768, 1024 and 200 %: measured only at 1280 and 360.
- Contrast of text over pictures and inside charts; browsers other than Chromium; real tablets and phones, and the keyboard on their screens.
- Languages other than English, German and Turkish. Pages with real data of the API.
- These states were not reached by the script: the dialog to cancel a scan, the ledger inside an agent run, a customer with extensions (only the empty tab was seen), the tiles in the preview of the portal (empty), the list of items to restore in /c2c (opened, but not filled).
- Printed pages and PDF files, and the e-mails.
