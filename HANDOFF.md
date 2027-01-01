# Second look before 1.0: tickets, time, billing, reports
## State
Finished

Start commit: `edf514efbf` (`origin/fix/shared-parts-joined-15`). Everything here is **verified in code, not in the app**: no stack was started and no page was opened in a browser. Where "scratch test" is written, a small jsdom test showed it; those files are deleted. One reviewer tried to refute every finding from the code. What fell away, and what had to be narrowed, is noted.

**In short.** The shared lists, records and addresses hold together well: almost every link that was followed opens what it names. What is left is mostly one pattern: a protection that was built for one page is missing on its neighbour. Typed work is lost on three pages whose neighbours ask first; the same action asks in one place and not in another; and the Activities tab of a device breaks on two of its own filter choices.

Short paths: `W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`, `V/` = `packages/shared/src/validators/`. `F1` to `F25` are the findings below; `S` numbers are in the list "Left out by the limit of 25".

## 1. Pages

Rules not named pass in the parts that were read (see section 8).

| Page | Fails | n/a | Good enough to leave |
|---|---|---|---|
| /tickets | 3 (F11), 4 (S1), 5 (F23), 6 (S2), 9 and 13 and 15 in the email review (F8), 11 (F16), 12 (S3) | 7 | Queue tabs with counts, filter bar, bulk bar, paging of the main list |
| /tickets/new | none | 1, 3, 5, 6, 7, 11 | All of it: asks before typed text is lost, opens the new ticket |
| /tickets/[id] | none | 7 | Header, states, links, confirmed deletes |
| /tickets/import | none | 1, 3, 4, 5, 6, 7, 11, 13 | Step in the address, links to the imported tickets |
| /settings/ticketing | 8 (S4), 9 and 14 (F3, F5) | 1, 2, 3, 5, 6, 7, 11, 13 | Statuses, Priorities, Routing, Email, checklist templates |
| /settings/ticket-checklist-templates | none | all but 11 | Redirects to the Templates tab, which reads the address |
| /settings/deliverable-templates | none | 1, 2, 3, 5, 6, 7, 11, 13 | All of it |
| /timesheet | 9, 12 (F1) | 6, 7 | Week, technician, entry and view are in the address |
| /billing/invoices | 4 and 6 (F15), 5 (F15), 8 and 9 (F4) | 7 | Search, sort and paging run on the server over everything |
| /billing/invoices/[id] | 11 (F25) | 5, 6, 7 | Record layout, question before unsaved text is lost, question about corrected hours |
| /billing/quotes | 5 (F15) | 7 | Same list parts as invoices; the bulk question lists every quote |
| /billing/quotes/[id] | none found | 5, 6, 7 | 30 seconds to undo Send, links between revisions |
| /billing/autopay | 8 and 9 (F18), 10 (F7) | 7, 12 | Skipped organizations are named with the reason |
| /settings/billing | none found | 1, 2, 3, 5, 6, 7, 8, 10 | Asks about unsaved edits on a tab change |
| /settings/catalog | 12, small: an open item is not in the address | 2, 7, 10 | Shared list, drawer asks before it drops text |
| /contracts | 6 and 13 (S5) | 7 | Shared list, bulk questions name the contracts, currency report |
| /contracts/[id], with new | 9 and 14 (F2), 13 (S6) | 1, 3, 5, 6, 7, 11 | Record layout; cancel, delete and generate ask; fields of an existing contract save by themselves |
| /agreements/templates (list) | 14, small: Cancel in the create dialog does not ask (F13) | 5, 7 | Shared list; same archive question as in the editor |
| /agreements/templates/[id] | 9 (F14) | 1, 3, 5, 6, 7, 11 | Precise publish question, version in the address |
| /agreements/signed | 12 (F17), 14 (F13) | 5, 7 | One component on three pages; search covers everything |
| /reports (list) | 2, small (S7), 4 (S8) | 7 | View in the address, says when the list is cut, gives reasons for refused actions |
| /reports/templates | 12, small: search and type are not in the address | 1, 3, 5, 7 | Template link, asks before input is lost |
| /reports/series/[id] | 4 (S8), 15: a failed load has no retry | 3, 5, 6, 7 | Shared definition and organizations on one page |
| /analytics | 5 (S9) | 1, 3, 6, 7 | Says which figures follow the dates; each card has its own state |
| /audit, and Activity on an organization | 2 (F10), 15 and keyboard (F21) | 3, 7 | Filters in the address, "load more", export limit is stated |
| Device: Activities | 4 (S10), 6 and 15 (F6), 12 | 3, 7, 14 | Event names match the audit trail |
| Device: IP history | 6, 13, 15 (F22), 12 | 3, 7, 14 | Cards on a phone |
| Device: Change history | 5, small (S11), 12 | 3, 7, 14 | Filters run on the server; a failed "load more" keeps the rows |
| Monitor activity, dashboard activity, organization report history | none found | 3, 5, 6, 7 | Leave |
| /backup: Overview | 3 (S12), 5 (S13), 10 (F9) | 7 | Health bars open exactly the rows they count |
| /backup: Snapshots | 6 and 13 (F20), 10 (F9) | 7 | Folder and search in the address; ticked files go to Restore |
| /backup: Hyper-V | 3 (S14), 10 (F9) | 7 | Asks before stop, apply and delete |
| /backup: Verification, Profiles, Restore, SQL Server, Vault, SLA, Recovery tokens, Encryption | 10 (F9) | 7 | Counts open their rows; limits and refusals are explained |
| Device: Backup tab | 3 and 13 (F12), 9 (F19) | 7 | Each part fails by itself with a retry |
| /c2c (preview, four tabs) | none found | 7 | Keeps its tab across an organization switch; states its limits |
| /approvals | 2 and 12 (F24) | 1, 5, 7, 13 | Says what is loaded and searched; explains stale links |

## 2. Findings, worst first

### F1. Timesheet: the week arrows throw away a correction
- **Page, rule, cost, size:** /timesheet · 9 and 12 · A · S · web only
- **The person** corrects a time entry, clicks the week arrow or picks another technician, and the form is gone without a question. They expect the question that the browser's Back button already brings.
- **Proof:** `W/time/TimesheetPage.tsx:428-457` changes the week or technician directly; `:272-275` then runs `setEditingId(null)`. The guard at `:495` takes only `leaveViewDialog`, and its comment says "asked first". Scratch test: the arrow shows no question, a changed address does.
- **Fix:** `leaveView` of `useUnsavedForms`, as `W/billing/PartnerBillingSettingsPage.tsx:211`.
- **Files:** `TimesheetPage.tsx`.

### F2. New contract: everything typed is lost without a question
- **Page, rule, cost, size:** /contracts/new, and a half-typed line on /contracts/[id] · 9 and 14 · A · M · web only
- **The person** fills in a new contract, clicks a menu item or switches the organization, and starts again from nothing. Invoices, quotes and agreement templates ask first.
- **Proof:** `W/billing/InvoiceWorkspace.tsx:56` and `W/billing/quotes/QuoteWorkspace.tsx:46` use `UnsavedDraft`; `W/agreements/AgreementTemplateEditor.tsx:282` uses `useUnsavedGuard`. `W/contracts/ContractEditor.tsx` and `ContractWorkspace.tsx` use neither. Scratch test on the new form: leaving is not held, with the template editor as control. The half-typed line is read from code only.
- **Narrowed by the review:** an existing contract saves each field when it is left (`ContractEditor.tsx:742-764`).
- **Fix:** `UnsavedDraft` in `W/billing/shared/draftWork.tsx`; example `W/billing/InvoiceEditor.tsx`.
- **Files:** `ContractWorkspace.tsx`, `ContractEditor.tsx`, `DeleteDraftContract.tsx`, `billing.json`.

### F3. Ticket settings: three tabs lose typed text, the others ask
- **Page, rule, cost, size:** /settings/ticketing, tabs Forms and Categories and the canned responses · 9 and 14 · A · S · web only
- **The person** builds an intake form with ten fields, clicks Edit on another form or another tab, and it is gone. Statuses, Priorities, Routing and checklist templates on the same page ask "Discard changes?".
- **Proof:** with a guard: `W/settings/TicketStatusesTab.tsx:89`, `TicketPrioritiesTab.tsx:115`, `TicketRoutingRuleDrawer.tsx:82`, `TicketChecklistTemplatesPage.tsx:105`. Without: `TicketFormsCard.tsx:267-275`, `CannedResponsesCard.tsx:182`, `TicketCategoriesPage.tsx:185`. Scratch test: Statuses asked twice, the three asked never.
- **Fix:** `useUnsavedForm` and `useDiscardGuard`; example `TicketStatusesTab.tsx`.
- **Files:** the three named files.

### F4. Issuing ticked invoices never mentions corrected hours
- **Page, rule, cost, size:** /billing/invoices · 8 and 9 · A · M · web and API
- **The person** opens one invoice, and Issue asks which hours to bill if time was corrected after the draft. Ticked in the list, the same invoice goes out with the old hours, and nothing says so before or after.
- **Proof:** `W/billing/InvoiceActions.tsx:145`, "Both ways to issue ask first about hours corrected since the draft was created". `W/billing/InvoicesPage.tsx:641-653` asks without it; `A/routes/invoices/bulk.ts:34-41` drops the `timeEntryChanges` that `A/services/invoiceService.ts:2072` returns.
- **Fix:** name the ticked drafts with corrected hours in the bulk question; example `W/billing/useTimeChangesQuestion.tsx`.
- **Files:** `InvoicesPage.tsx`, `bulk.ts`, `billing.json`.

### F5. "4h" is four hours for a priority and not for a category
- **Page, rule, cost, size:** /settings/ticketing, tabs Priorities and Categories · 4 and 9 · A · S · web only
- **The person** learns on Priorities to type "4h". Typed in the same kind of field on Categories it stays as "4" and is saved as four minutes, with a success message.
- **Proof:** `W/settings/TicketPrioritiesTab.tsx:68-71` uses `parseSlaMinutes` and its hint offers "4h or 1h 30m" (`L/locales/en/settings.json:7054`). `TicketCategoriesPage.tsx:451-467` uses `type="number"`. Tried in Chromium on a plain number field: "4h" leaves "4".
- **Narrowed by the review:** the category label says "(minutes)", and the list afterwards reads "4m response". A browser that lets letters through would save no target.
- **Fix:** the same text field, parser and hint as `TicketPrioritiesTab.tsx`.
- **Files:** `TicketCategoriesPage.tsx`.

### F6. Device Activities: two filter choices break the tab, others miss rows
- **Page, rule, cost, size:** device record, Activities · 6 and 15 · A · M · web and API
- **The person** picks "Policy" or "Monitoring", and the whole tab with its filters turns into an error without a retry. "Patch" and "Software" leave out installs and uninstalls queued on this device, and "Maintenance" finds nothing.
- **Proof:** `W/devices/DeviceEventLogViewer.tsx:230,237` sends `config_policy` and `monitor`; `A/routes/devices/events.ts:31-47` accepts `policy` and `monitoring`. The error is returned in place of the filters (`DeviceEventLogViewer.tsx:362-371`); scratch test: no filter is left. `A/services/deviceEventFeed.ts:239` matches the start `${category}.`, while the codes are `device.patch.install.queue` (`A/routes/devices/patches.ts:886`) and `maintenance_window.*` (`A/routes/maintenance.ts:508`). The label tests `device.` first (`deviceEventFeed.ts:444`), so these rows are called "Device".
- **Fix:** one table of code starts per category for filter and label; filters stay above the error in `StateRegion`; example `W/devices/DeviceChangeHistoryTab.tsx`.
- **Files:** `DeviceEventLogViewer.tsx`, `events.ts`, `deviceEventFeed.ts`.

### F7. Autopay ignores the organization chosen at the top
- **Page, rule, cost, size:** /billing/autopay · 10 · B · S · web and API
- **The person** has one customer selected and still sees all of them, and "Send now" offers to write to every customer not yet asked. Invoices, quotes and contracts beside it show only the selected one.
- **Proof:** `A/routes/autopay/index.ts:31` passes `undefined` as the organization. `L/lib/routeScope.ts:154` counts `/billing` as one organization or all. Below 640 px the page even names the selected organization (`W/layout/ContextScopeLine.tsx:99-110`).
- **Softened:** each row and the "Send now" question name the customers.
- **Fix:** read `orgId` in the route; `listAutopayEnrollments` already takes it.
- **Files:** `autopay/index.ts`, `AutopayListPage.tsx`.

### F8. Email review: "Nothing to review" while emails wait, and no way to the new ticket
- **Page, rule, cost, size:** /tickets, tab for email review · 9, 13 and 15 · B · S · web only
- **The person** handles the last email on page 2 and reads "Nothing to review", although page 1 is full and its page buttons are gone. After "Create ticket" the message has no number and no link, so the new ticket must be searched for.
- **Proof:** `W/tickets/InboundReviewQueue.tsx:149,153,180` reads the same page again, `:222` shows the empty state by rows only, `:318` hides the pager. Scratch test with 51 emails: empty state at a total of 50. The message: `:137-149` drops the answer, though `A/routes/ticketConfig.ts:121` returns the row with the ticket.
- **Narrowed by the review:** it happens when exactly one page is left; the tab keeps its number, and a reload repairs it.
- **Fix:** `W/shared/list/ListPager.tsx` with a step back to the last page, as `W/organizations/record/OrgTicketsTab.tsx`; an "Open ticket" action in the message.
- **Files:** `InboundReviewQueue.tsx`, `tickets.json`.

### F9. Backup: switching the customer throws you back to Overview
- **Page, rule, cost, size:** /backup, every tab · 10 and 12 · B · S · web only
- **The person** checks SLA or Vault customer by customer and must choose the tab again after every switch. Cloud Backup keeps the tab.
- **Proof:** `W/backup/BackupDashboard.tsx:646-649` keeps the address only for the job list and returns `null` for every other tab. `W/c2c/c2cAddress.ts:34-37` keeps the tab. Scratch test: lost for SLA, Verification, Vault, Snapshots, SQL Server and Profiles.
- **Narrowed by the review:** dropping ids of the first customer is deliberate (`:641-643`), and from "all organizations" the address is kept. The reason does not cover the bare tab name.
- **Fix:** keep the tab, drop ids, search and page; example `c2cAddress.ts`.
- **Files:** `BackupDashboard.tsx`, `backupHealthAddress.ts`, and `BackupDashboard.allOrganizations.test.tsx`, which fixes today's result.

### F10. Audit trail: names are links only after a search
- **Page, rule, cost, size:** /audit and Activity on an organization · 2 · B · S · web and API
- **The person** sees a device, ticket or user as plain text. After typing a search, the same rows become links.
- **Proof:** `W/audit/AuditLogViewer.tsx:206` uses `/audit-logs/search` only with a search text. `A/routes/auditLogs.ts:276-306` (the normal list) sends no id of the object or the user; `:318-329` (search) sends both.
- **Fix:** send both ids in both; example `W/dashboard/RecentActivity.tsx`.
- **Files:** `auditLogs.ts`, `AuditLogViewer.tsx`, `AuditLogDetail.tsx` (comments).

### F11. The same ticket offers different actions in each list
- **Page, rule, cost, size:** /tickets, Tickets on an organization and on a device · 3 and 5 · B · M · web only
- **The person** can assign, resolve and tick tickets in the queue. On the customer's page the same rows offer nothing, and on the device's page there is no reply, resolve or selection.
- **Proof:** `W/tickets/TicketsPage.tsx:976-991` and `:1265-1270` pass row actions and selection. `W/organizations/record/OrgTicketsTab.tsx:266-274` mounts the same list with neither. `W/tickets/DeviceTicketsTab.tsx:127-137` has open, assign and delete.
- **Fix:** one builder of row actions for all three, drawn with `W/shared/ActionMenu.tsx`; example `TicketsPage.tsx`.
- **Files:** the three named files and one new helper.

### F12. A device's restore points cannot be browsed or restored
- **Page, rule, cost, size:** device record, Backup · 3 and 13 · A · M · web only
- **The person** opens a broken server, sees its restore points and its last 20 jobs, and finds only hold and protection buttons. To restore they go to Backup and find the server again; nothing says that the job list stops at 20.
- **Proof:** `W/backup/RestorePointList.tsx:54-128` offers only to choose a row, and `W/backup/DeviceBackupTab.tsx` contains no link. The addresses exist: `W/backup/snapshotAddress.ts`, `W/backup/restoreHash.ts`. Limit: `DeviceBackupTab.tsx:290`, bare heading at `:880`. Scratch test: no link on the tab; 45 jobs give 20 rows and no note.
- **Fix:** "Browse files" and "Restore" per row, as the job drawer in `W/backup/BackupJobList.tsx`; the limit sentence of `W/backup/VerificationHistoryList.tsx`. `/backup` reads the organization from the header, so the link must switch to the device's first (`L/lib/orgLinks.ts` says how).
- **Files:** `RestorePointList.tsx`, `DeviceBackupTab.tsx`, `backup.json`.

### F13. A click beside the agreement dialog discards the whole form
- **Page, rule, cost, size:** /agreements/signed, the contract and the organization · 14 · B · S · web only
- **The person** fills in "Send for signature" or "Record signed agreement", clicks beside it or presses Escape, and recipients, message and values are gone. The smaller dialogs of the same area ask first.
- **Proof:** `W/agreements/SendAgreementDialog.tsx:495-497` and `RecordSignedAgreementDialog.tsx:333-335` close at once; `W/shared/Dialog.tsx:340-342,369` closes on both. With a question: `AgreementRequestsTable.tsx:299`, `TemplatesPage.tsx:292-296`. Cancel in that create dialog skips it (`TemplatesPage.tsx:472`).
- **Fix:** `W/settings/useDiscardGuard.tsx`, whose standard question is enough; example `AgreementRequestsTable.tsx`.
- **Files:** `SendAgreementDialog.tsx`, `RecordSignedAgreementDialog.tsx`, `TemplateDetailsDialog.tsx`, `TemplatesPage.tsx`.

### F14. The template editor offers buttons that the server refuses
- **Page, rule, cost, size:** /agreements/templates/[id] · 9 · B · S · web only
- **The person** with a read-only billing role edits the text, presses Save draft and is refused. The list hides these actions from the same person, so they expect a page to read.
- **Proof:** `W/agreements/TemplatesPage.tsx:61,271,303` checks; `AgreementTemplateEditor.tsx` (buttons at `:464-511`, `:575-588`, `:629-637`) does not. The server needs write (`A/routes/contracts/templates.ts:130-228`). Scratch test: all six buttons are active.
- **Fix:** the same check as the list; example `W/contracts/ContractWorkspace.tsx:280`.
- **Files:** `AgreementTemplateEditor.tsx`, `TemplatesPage.tsx`.

### F15. "Outstanding" and "Awaiting" cannot be opened, and "Issued" cannot be filtered
- **Page, rule, cost, size:** /billing/invoices and /billing/quotes · 4, 5 and 6 · B · M · web and API
- **The person** clicks "Drafts" or "Overdue" and gets those rows; "Outstanding, 12 open" and "5 awaiting" do nothing. Rows that were never emailed say "Issued", but the filter has no such value and "Sent" mixes them with the emailed ones.
- **Proof:** `W/billing/InvoicesPage.tsx:505-511` and `W/billing/quotes/QuotesPage.tsx:373-379` have no action, the cards beside them do (`:513-531`, `:382-389`). The API takes one status (`V/invoices.ts:125`, `V/quotes.ts:487`). "Issued": `W/billing/invoiceListFilter.ts:15-18`, filter values `:26`.
- **Fix:** list values "open", "awaiting" and "issued, not emailed", with the condition of the totals; example: the Overdue card.
- **Files:** `InvoicesPage.tsx`, `QuotesPage.tsx`, `invoiceListFilter.ts`, `shared/statusFilter.ts`, `V/invoices.ts`, `V/quotes.ts`, `A/services/invoiceListQuery.ts`, `A/services/quoteListQuery.ts`, `billing.json`.

### F16. Ticket search does not say what it searches
- **Page, rule, cost, size:** /tickets and Tickets on an organization · 11 · B · S · web only
- **The person** types the requester or device they can read in the row and gets "No tickets match". They expect a hit, or a box that says it looks at number and subject.
- **Proof:** `A/services/ticketSearch.ts:53-59` compares subject and numbers. The rows show organization, requester and device (`W/tickets/TicketRowSummary.tsx:12-17`). The box says "Search tickets" (`L/locales/en/tickets.json:470`); the merge and link pickers say "Search by number or subject" (`:699`, `:1103`).
- **Fix:** the words of the pickers. Searching requester and device too is decision 2.
- **Files:** `tickets.json`.

### F17. The email "customer declined" opens a list without that agreement
- **Page, rule, cost, size:** /agreements/signed · 5 and 12 · B · S · web and API
- **The person** presses "View signed agreements" in the email about a declined agreement and does not find it. They expect the list of declined ones.
- **Proof:** `A/services/agreementOutcomeNotify.ts:109` builds `/agreements/signed` for both results, button text at `:154`. `W/agreements/SignedAgreementsPage.tsx:43,68` opens on "signed"; `:59-68` reads `#status=closed`. The search box of Breeze has the same gap: "awaiting signature" opens the signed ones (`L/lib/palettePages.ts`, entry "Signed agreements").
- **Softened:** the right list is one visible click away.
- **Fix:** `#status=closed` and fitting button text; a palette entry with `#status=pending`, as the one for currency mismatches.
- **Files:** `agreementOutcomeNotify.ts`, `palettePages.ts`.

### F18. The same autopay email asks from one button and not from two others
- **Page, rule, cost, size:** /billing/autopay · 8 and 9 · B · S · web only
- **The person** sees a question with all names at "Send now". "Send request" for ticked customers and "Resend request" write to the customer at once.
- **Proof:** `W/billing/AutopayListPage.tsx:110` opens the question; `:106` and `:83` call `send` directly.
- **Softened:** the rows were ticked by hand, and Resend appears only after a failed delivery.
- **Fix:** the page's own `ConfirmDialog` for the ticked ones at least; say that an earlier link stops working.
- **Files:** `AutopayListPage.tsx`, `billing.json`.

### F19. Stop on a running backup asks in one place only
- **Page, rule, cost, size:** device record, Backup · 9 · B · S · web only
- **The person** is asked before a stop in the job list. On the device's page one click stops the backup, and success says nothing.
- **Proof:** `W/backup/backupJobListActions.tsx:157` (`confirm: 'destructive'`; the file says "Every Stop asks first"). `W/backup/DeviceBackupActiveJobs.tsx:142-147` calls `onStop` directly, which goes to `DeviceBackupTab.tsx:513-522`. Scratch test: one click sent the cancel.
- **Fix:** `ConfirmDialog` with the texts of the job list.
- **Files:** `DeviceBackupTab.tsx`.

### F20. Snapshots opens on any device's newest snapshot
- **Page, rule, cost, size:** /backup, Snapshots · 6 and 13 · B · M · web only
- **The person** lands on the newest snapshot of whichever device ran last and searches one long list of all devices. The Restore tab asks for the device first.
- **Proof:** `W/backup/SnapshotBrowser.tsx:252` reads all, `:289-290` chooses the first, `:839-859` is one flat list. `W/backup/RestoreWizard.tsx:317-321`: "never preselect across devices".
- **Softened:** each entry begins with the device name, and the choice restores nothing by itself.
- **Fix:** the device step of `W/backup/RestoreSnapshotStep.tsx`.
- **Files:** `SnapshotBrowser.tsx`.

### F21. Audit filter: a user can be picked only with the mouse
- **Page, rule, cost, size:** /audit · keyboard and 15 · B · S · web only
- **The person** reaches a name with Tab, presses Enter, and nothing happens. If the user list cannot be read, the field says "No users found" and not that it failed.
- **Proof:** `W/audit/AuditFilters.tsx:255-264` has only `onMouseDown`; `:85-88` ignores a failed read. Scratch test for both.
- **Softened:** the full, exact name or email typed in and applied works.
- **Fix:** `onClick`, arrow keys and an error line; `ReadFailed` from `W/shared/`.
- **Files:** `AuditFilters.tsx`, `admin.json`.

### F22. IP history: the advice to narrow the filters cannot work
- **Page, rule, cost, size:** device record, IP history · 6, 13 and 15 · B · M · web and API
- **The person** reads "most recent 500 … Narrow filters" and filters by an older date, but only the loaded 500 are searched. With "Active only" and no active address the page says that there is no history at all.
- **Proof:** `W/devices/DeviceIpHistoryTab.tsx:169-213` filters in the browser; the note is at `:575-582`; `A/routes/devices/hardware.ts:117` knows only "active only". `:256-263` leaves that one out of `hasFilters`. Scratch tests for both.
- **Narrowed by the review:** the first half needs a device with 500 or more entries; the second happens with any.
- **Fix:** filters on the server and "load more", as `W/devices/DeviceChangeHistoryTab.tsx`. The second half alone is S and web only.
- **Files:** `DeviceIpHistoryTab.tsx`, `hardware.ts`.

### F23. The number at "Tickets" in the menu is not the number of the list it opens
- **Page, rule, cost, size:** menu to /tickets · 5 · B · S · web only
- **The person** sees "Tickets 7", clicks and gets everybody's open tickets, for example 43. They expect their seven.
- **Proof:** `A/routes/navCounts.ts:46-49` counts `assignedTo` = the caller. The link is plain `/tickets` (`W/layout/Sidebar.tsx:277`), which opens the tab "open" (`W/tickets/useTicketQueueHash.ts:73`). `#queue=mine` exists (`W/tickets/ticketsPageHash.ts`).
- **Softened:** the tooltip of the number says "assigned to you", and the tab "mine" is one click away.
- **Fix:** see decision 1.
- **Files:** `Sidebar.tsx`.

### F24. Approvals forgets its filter, and the device to decide on is no link
- **Page, rule, cost, size:** /approvals · 2 and 12 · B · M · web only
- **The person** filters to one customer, opens a ticket, goes back and sees all customers again. The device and customer of a waiting request are plain text; the same names become links only after the decision.
- **Proof:** `W/approvals/ApprovalsInbox.tsx:608,609,612` keeps filter, search and order in memory only. Plain text at `:1669-1674` and `:1736-1746`; links at `W/approvals/RecentApprovals.tsx:96,105`.
- **Fix:** `L/lib/useHashParam.ts`, as `SignedAgreementsPage.tsx`, and `W/shared/EntityLink.tsx`. The readers of `#intent-`, `#approval-` and `#proposal-` match the whole address and must first accept more keys.
- **Files:** `ApprovalsInbox.tsx`, `CrossOrgBatchPanel.tsx`.

### F25. "Set up" for Stripe opens a page without Stripe
- **Page, rule, cost, size:** /billing/invoices/[id] · 11 · B · S · web only
- **The person** follows "Connect Stripe … Set up" and lands on currency and tax. They expect the Stripe connection.
- **Proof:** `W/billing/InvoiceDetail.tsx:947` links `/settings/billing`, which opens its first tab (`PartnerBillingSettingsPage.tsx:78`). The tab Connections names Stripe but links to `#accounting` (`BillingConnectionsTab.tsx:15-22`). Stripe is at `/integrations#stripe` (`W/integrations/IntegrationsPage.tsx:261`).
- **Fix:** link to `/integrations#stripe` from the invoice and from Connections.
- **Files:** `InvoiceDetail.tsx`, `BillingConnectionsTab.tsx`.

### Left out by the limit of 25
Each was checked by the reviewer except those marked *, which one reader saw in the code.

| | What | Where |
|---|---|---|
| S1 | Ticket rows name a device by hostname only; New ticket shows its display name, the ticket itself both | `A/routes/tickets/tickets.ts:404`, `W/tickets/TicketRowSummary.tsx:16` |
| S2 | Sort "Due date" follows a date that no row shows | `W/tickets/TicketRowSummary.tsx` |
| S3* | The page of the ticket queue is not in the address; the organization's Tickets tab has it | `W/tickets/TicketsPage.tsx:177`, `OrgTicketsTab.tsx:94` |
| S4 | An intake form is deleted by a second click on the same button; the neighbours use a dialog | `W/settings/TicketFormsCard.tsx:430-436` |
| S5 | Contracts: no end date column, "Next bill" cannot be sorted, only status can be filtered | `W/contracts/contractColumns.tsx:15-17,72` |
| S6 | Billing history widens the contract page at 390 px when an outcome is open. Measured on copied markup, not on the page | `W/contracts/PeriodOutcomeRow.tsx:125`, `ContractDetail.tsx:481-485` |
| S7 | A report row has no link to its own runs; they are at Edit | `W/reports/ReportsList.tsx:781` |
| S8 | "Run now" and "Generate now" are the same action | `W/reports/series/SeriesDrilldown.tsx:128`, `reportActions.tsx:106` |
| S9 | The number of remote sessions opens a menu page and loses the period | `W/analytics/AnalyticsPage.tsx:1037` |
| S10 | A refused action is "Failed" in the device's Overview, "Denied" in Activities and in the audit trail | `W/devices/DeviceActivityFeed.tsx:438` |
| S11 | The count beside "Change history" is what is loaded, not the total | `W/devices/DeviceChangeHistoryTab.tsx:411-413` |
| S12 | "Recent jobs" do not open the job, though an address exists | `W/backup/BackupOverviewContent.tsx:438-464` |
| S13 | "Showing 20 of N alerts" has no way to the rest; the card above has "See all" | `BackupOverviewContent.tsx:599-605` |
| S14* | Hyper-V: a checkpoint is typed by name although it is listed below | `W/backup/HypervVMActions.tsx:294` |
| S15 | A SaaS backup alert opens the top of /backup, where the workload cannot be found. A test fixes this | `W/alerts/AlertSubjectChip.tsx:21` |
| S16 | Two alert numbers on a device's Overview, "active" and "open"; both open all alerts | `DeviceActivityFeed.tsx:388`, `DeviceOverviewState.tsx:116` |
| S17 | "See related audit events" opens the whole trail, though `#user=` is read | `W/admin/UserDevicesPage.tsx:316` |

## 3. Scenarios of section 4, in code

| | Result for these pages |
|---|---|
| S1 (find from anywhere) | Tickets are found for every customer and open as a record. Invoices, quotes and contracts are not searched at all (decision 3). |
| S2 (from a site) | Tickets: the number and the list ask the same question (open, devices of the site), and the address is read correctly. |
| S11 (which organizations are covered) | Backup profiles name the policies that use them. Autopay lists every customer, but ignores the selected one (F7). |
| S12 (one status view) | Backup: the health bars open the rows they count. Gaps: F9, S12 and S13. A view across backup, patches and reboots still does not exist. |
| S3 to S10 and S13 | They do not touch these pages. |

Links that were followed and work: notices to `/tickets#<number>`, the ticket to the week of a time entry, invoice line to ticket, quote to contract and back, contract to invoice, the import to an organization's imported tickets, AI pages to one approval. The broken or weaker ones are F17, F23, F25, S9, S15, S16 and S17.

## 4. Proposal of packages

No file is in two packages. Text files are given to one package each: `billing.json` to 2, `tickets.json` to 5, `backup.json` to 6, `admin.json` to 8. If another package turns out to need new words in one of them, it waits for that package.

| | Package | Findings | Size | API |
|---|---|---|---|---|
| 1 | Timesheet keeps typed corrections | F1 | S | no |
| 2 | Money pages: corrected hours, open figures, autopay, Stripe link, new contract | F2, F4, F7, F15, F18, F25 | L | yes |
| 3 | Agreements: nothing lost, no refused buttons, right list from the email | F13, F14, F17 | M | email text |
| 4 | Ticket settings keep typed text; one way to enter a target | F3, F5, S4 | M | no |
| 5 | Ticket lists: same actions everywhere, email review, search words, menu number | F8, F11, F16, F23, S3 | M | no |
| 6 | Backup: restore from the device, stop asks, tab survives a switch, device first | F9, F12, F19, F20, S12 | L | no |
| 7 | Device history tabs | F6, F22 | M | yes |
| 8 | Audit trail: links and keyboard | F10, F21 | S | yes |
| 9 | Approvals: links and address | F24 | M | no |

Order by gain for the effort: 1, 4, 3, 7, 5, 8, 6, 2, 9. Package 2 can be split by page if its `billing.json` changes go in one after the other. F16 and S1 both concern ticket rows, but S1 also changes the API and is not included.

## 5. Not proven

- Sideways overflow at 390 px: the Categories table and its create row, the form in the email review, badges in Activities, the lines table of a contract with long German words. Nothing was rendered in the app.
- On a touch screen the tick boxes of the ticket queue may be invisible (`W/tickets/TicketQueueList.tsx:134-155`).
- An organization user who opens `/settings/ticketing#forms`, `#email` or `#timeTracking` may see an empty page; no link that leads there was found.
- On a contract, opening a billing period may switch the agreements section from "Awaiting signature" to "Signed".
- New invoice and New quote use a plain list of all organizations, although `OrgCombobox` exists. The cost with many customers was not measured.
- The user filter on an organization's Activity tab may offer users of other organizations.
- Change history may lose keyboard focus when a filter changes.
- The arrows of the folder tree in Snapshots seem to have no name for screen readers.
- Three backup figures on Overview (48 hours, any restore point, by schedule) differ by design; whether people misread them is a guess.

**Refuted and taken out:** old rows of the currency report after an organization switch (the switch loads the content again); a paused contract that cannot be edited (the server refuses it too); agreement and template lists that search only part of the rows (they load everything); Delete on an approved time entry (documented on purpose, and the refusal is clear: `TimesheetPage.tsx:212-214`).

## 6. Decisions for the owner

1. **What should "Tickets" in the menu open?** Recommendation: clicking the number opens `#queue=mine`, clicking the word stays as it is. If one link must do both, count all open tickets instead.
2. **Should ticket search find requester and device names?** Recommendation: yes, after 1.0. Correct the words of the box now (F16).
3. **Should the search of Breeze find invoices, quotes and contracts by number or name?** Recommendation: yes, after 1.0. It is the one everyday object type it does not know.
4. **Sending ticked quotes has no undo; one quote has 30 seconds.** The question says "This can't be undone" (`QuotesPage.tsx:469-490`). Recommendation: leave it for 1.0, then give both the same undo.
5. **"Restore point" or "snapshot"?** The device page uses both for one object, /backup says "Snapshots". Recommendation: "restore point" for what a person restores; add it to section 2 of `ui-coherence.md`.
6. **Contracts by end date and next bill (S5).** Recommendation: take it into package 2 if renewals matter for 1.0; it is M with API.

## 7. Notes on the method

Five readers took one group of pages each and read the routes beside them; links between pages and the scenarios were followed separately. One reviewer then got the claims without the reasoning. There are two ordinary commits on this branch, the first version and this one, because replacing the first would have needed a forced push.

## 8. What was not looked at

- **Excluded by the task:** /reports/builder, /reports/adhoc, /reports/new, /reports/[id]/edit, /dr.
- **Not opened at all:** report option forms and the combine dialog; `ChartWidget`; `C2CConnectionWizard`, `C2CConfigForm`; `BackupProfileEditor`, `VaultConfigDialog`, `SLAConfigDialog`, `MssqlInstanceList`, `MssqlBackupChains`, `InstantBootStatus`; `ContractPax8Drawer`, `HourBlockPanel`, `ContractDeliverablesSection`, `RelatedContractsNotice`; the approval cards for scripts and operator plans; `TicketComposer`, `TicketChecklistCard`, `TicketBudgetCard`, `TicketApprovalsPanel`, `TicketMoveOrgDialog`; `CustomerDomainsCard`, the business hours form.
- **Read only in part:** the steps of /tickets/import; `QuoteEditor`, `QuoteBlockCard`, `QuoteDetail`, `InvoiceEditor`, `InvoiceDetail`, `ContractEditor`; the tabs Documents and Payments of /settings/billing; the supplier import of the catalog; the restore wizards and Recovery tokens; the API routes for catalog, ticket forms, categories, routing, import, vault, SQL Server and Hyper-V.
- **History views not opened:** playbook, EDR, patch, notification, automation, script, asset, peripheral and webhook history.
- A page with "none found" above is judged only on the parts that were read.
- Nothing was tried in a browser, in another language, with a screen reader or on a phone.
