# A look before version 1.0: one piece of work from the first mail to the paid invoice
## State
Finished: both ways are read, 25 findings, the billing findings and some others are proven against a real database. One reviewer tried to refute each finding from the code: none fell, 14 were narrowed or got another fix, and that is worked in. No product code is changed.

Read on `fix/shared-parts-joined-38` (`fa0df1b5fd`). All line numbers are from there.

Paths: `W` = `apps/web/src/components`, `L` = `apps/web/src/lib`, `A` = `apps/api/src`.
"**Run**" means that a scratch test showed it on a real Postgres; those files are deleted. "**Read**" means that the quoted places show it and nothing was run.

## In short

1. **Money is the weakest handover.** An invoice draft is a copy, and neither side knows the other. The ticket does not know that it is on a draft (1), the draft does not know that work was written off, priced anew or deleted (3), and work that is left out is not named (4).
2. **Two things are never billed or billed wrongly without a word:** the period of a contract whose draft was deleted (5), and the other site's work on an invoice "for" one site (2).
3. **The planned change loses its window** when failed devices are tried again (6), and it says "Retry started" when nothing started (7).
4. **The ticket is left behind** by remote tools, scripts and deployments: none comes back to it or leaves a line there (17, decision 1).

What works well: the way back to lists, links between invoice, quote and contract, the question about corrected hours before issuing, the list of hours without a rate, the merge of tickets, and the timer window in the header.

## Way 1: from the mail or the alert to accounting

| Step | Address | The person brings | What the next page does with it |
|---|---|---|---|
| Held mail → ticket | `/tickets`, Review → `/tickets/:id` | Customer, subject, text, sender | Message with "Open". Conversation, files and default assignee are lost (8, 15) |
| Alert row → ticket | `/alerts`, row menu, dialog | Title, device, priority | Says the number, no link (18) |
| Alert drawer or page → ticket | `/alerts#:id`, `/alerts/:id` | The same | "View ticket" appears without a reload |
| Customer → new ticket | `/tickets/new#orgId=` | Customer | Filled in |
| Ticket → alert | `/alerts#:id` | Alert | Drawer opens. Resolving the ticket does not mention the alert (18) |
| Ticket → device | `/devices/:id` | Device | Its Tickets tab lists the ticket |
| Ticket → connect | Dialog on the ticket | Device, type | The ticket stays open |
| Ticket → remote tools, files | `/remote/tools?deviceId=`, `/remote/files/:id` | Device, not the ticket | Close leads to the device (17) |
| Ticket → script | Dialog on the ticket | Device, customer | "Queued", no way to the run (17) |
| Ticket → timer | Header and ticket | Ticket, work type | The header can stop it, the ticket cannot (11) |
| Ticket → log time | Form on the ticket | Ticket, rate, work type | Row and totals are read again |
| Ticket → timesheet | `/timesheet#week&tech&entry` | Nothing, no link (14) | Would open the entry |
| Ticket → parts | Form on the ticket, catalog picker | Price, currency | Row and totals are read again |
| Ticket → quote | None | Nothing | Customer and parts are typed again (decision 2) |
| Quote → approval | Portal, public link, "Accept on behalf" | Tax, deposit, terms | Makes invoice, draft contract and order. The PO number stays behind (24) |
| Ticket → invoice | `/billing/invoices/:id` | Time and parts | A new draft every time (1) |
| Work of a month → invoice | `/billing/invoices`, New invoice | Customer, site, period | Site is not used for the work (2), gaps are not named (4) |
| Contract → invoice | `/billing/invoices/:id` | Lines, period | Opens the draft. Deleting it loses the period (5) |
| Invoice → payment | Payment link, Record payment | Deposit, balance | Status follows by itself |
| Invoice → accounting | In the background | Lines, tax, due date at issue | A later due date is not sent (23) |

## Way 2: the planned change

| Step | Address | The person brings | What the next page does with it |
|---|---|---|---|
| New ticket, type change | `/tickets/new` | Customer | Filled in. There is no planned start or end (decision 3) |
| Ticket → deploy | `/software#deploy=…&org=…` | Device and customer, not the ticket | Chooses the customer and the device |
| Window in a policy | `/configuration-policies/…` | Nothing | The wizard does not offer policy windows; an approved plan in the repository covers this, so it is not counted |
| Wizard → deployment | `/software`, deployment page | Deployment | "View deployment" opens it |
| Deployment → list → back | `/software#deployments…` | Filters, page | Restored |
| Result → try again | Same page | Nothing | Starts at once (6, 7) |
| Result → ticket | None | Nothing | By hand (decision 1) |
| Work → report | `/reports` | Customer of the header | No report knows deployments or changes (decision 4) |

## Pages and screens

| Page or screen | Good | Not good |
|---|---|---|
| Ticket list and way back | Tab, filter, page and place are restored | – |
| Review of held mail | Reason shown, "Open" after converting | 8, 15 |
| Create ticket | Customer and device from the address | – |
| Ticket, workbench | A status change that is no longer allowed is refused with words | 10, 18 |
| Ticket, details | Tags, category, type in place | 10 |
| Ticket, time and billing | Names work without a rate | 1, 11, 12, 13, 14 |
| Ticket, parts | Edit in place, currency kept | 13 |
| Ticket, move to another customer | Currency is asked | 19 |
| Ticket, merge | Preview, time and parts move | – |
| Alert list | – | 18 |
| Alert drawer and page | "View ticket", warning about a second ticket | – |
| Dialog "Create ticket" from an alert | Priority from the alert | 18 |
| Organization and device, Tickets tabs | Organization has "New ticket" | Device has none (left out, see below) |
| Device menu on the ticket | Same menu as on the device | 17 |
| Remote tools, files | – | 17 |
| Header timer | Reads again before it stops | 12, 25 |
| Log time form | Rate and work type filled in | 25 |
| Timesheet | Links to the ticket, asks about a lost approval | 14, 25 |
| Invoice list and "New invoice" | Names work without a rate and in another currency | 2, 4, 5 |
| Invoice, draft | Asks about corrected hours, links to the ticket | 3, 5 |
| Invoice, issued | Links to contract and quote, payments guarded | 9, 16, 23 |
| Quote | Links to invoice, order, contracts | 9 |
| Accept on behalf | Evidence is required | 24 |
| Contract | History, quote, overlap warning | 5 |
| Accounting card | Errors and questions are clear | 23 |
| Deployment wizard | Customer, devices, zone of a window | 20, 21 |
| Deployment list | Filters, way back | 21 |
| Deployment page | Reads again every 5 seconds | 6, 7 |
| Patch job results | Reasons for skipped devices | Left out, see below |
| /fleet | – | 22 |
| Deliverables | Report run is picked from a list, note on the ticket | – |

## Findings, the worst for a person's day first

### 1. The ticket does not know that it is on an invoice already
- **Where:** ticket, Time & billing, "Create invoice"; also New invoice from unbilled work.
- **Person:** One technician creates the invoice and leaves the draft. A colleague opens the ticket, sees nothing about it and presses again. Two drafts hold the same work. The second is refused only when it is issued, with "Time entries already billed:" and a raw id. They would expect "This work is on a draft of today. Open it?".
- **Proof:** Run: two calls give two drafts of 100.00 with no hint in the answer; issuing the second gives `SOURCE_ALREADY_BILLED`. `W/tickets/TicketInvoiceAction.tsx:53-83` always posts. `A/services/invoiceAssembly.ts:232-245,287-314` filters on `not_billed` only, and a draft does not change that. `W/billing/InvoiceActions.tsx:161-163` puts only the hour block and approval codes into words.
- **Fix:** return the drafts that hold the rows and ask, as `ConfirmDialog` does for the checklist; name the invoice on the ticket with `EntityLink`.
- **Files:** `invoiceAssembly.ts`, `invoiceService.ts`, `TicketInvoiceAction.tsx`, `InvoicesPage.tsx`, `InvoiceActions.tsx`.
- **Size:** M, also the API. The words for the refusal alone: S, client only.

### 2. "Site" in New invoice does not choose the work
- **Where:** `/billing/invoices`, New invoice, from unbilled work.
- **Person:** The customer has two sites. They choose site B and a period. The invoice says site B and bills the work of site A too. The other choice is called "All sites", so they expect a filter.
- **Proof:** Run: an invoice for site B holds the 100.00 of a ticket at site A. `W/billing/InvoicesPage.tsx:780-792`; `A/services/invoiceService.ts:1651-1692` uses the site only for the header, and the gather functions get only the customer.
- **Fix:** rename the field to "Site on the invoice" and "No site"; a real filter is decision 5.
- **Files:** `InvoicesPage.tsx`, `billing.json`; for the filter also `invoiceAssembly.ts`, `invoiceService.ts`.
- **Size:** S for the words, client only. M for the filter, also the API.

### 3. Work that is written off, priced anew or deleted after the draft is billed as before, or blocks the invoice
- **Where:** ticket and timesheet against an invoice draft.
- **Person:** A draft exists. They set an hour to not billable, lower its rate, or correct the price of a part. They issue, and the customer is billed the old amount. Corrected *hours* do bring a question, so they trust that the rest would too. The draft editor has "Refresh from time entries"; it counts hours that are no longer billable without naming them, and says nothing about a rate or a part. If a part was deleted, issuing fails with "Parts no longer exist for this organization:" and a raw id.
- **Proof:** Run: after "not billable", `getInvoiceTimeChanges` is empty and 100.00 is issued; after a rate from 100 to 50, empty and 100.00; a part changed from 1 × 300 to 2 × 30 is issued at 300.00; a deleted part gives `SOURCE_NOT_FOUND`. `A/services/invoiceTimeLineRefresh.ts:177-192` reports only `quantityDrifted`; parts are never compared.
- **Fix:** add these three verdicts to the question that exists, `W/billing/useTimeChangesQuestion.tsx` and `W/billing/BulkIssueQuestion.tsx`, and compare parts in the same way.
- **Files:** `invoiceTimeLineRefresh.ts`, `invoiceService.ts`, both question files, `InvoiceActions.tsx`, `billing.json`.
- **Size:** M, also the API.

### 4. Work that is left out of an invoice is not named
- **Where:** New invoice from unbilled work, and "Create invoice" on the ticket.
- **Person:** They make the invoice of the month. An hour from seven weeks ago is outside the period that the form suggests; an hour that waits for the customer's approval and a timer that still runs are missing too. The page says nothing. On the ticket, where no period is asked, the same holds for the waiting and the running entry: their rows are marked, the answer to "Create invoice" is not. They expect "3 entries were left out", as for hours without a rate.
- **Proof:** Run: four entries, one billed, and every list of left-out work in the answer is empty. `W/billing/InvoicesPage.tsx:274-277` fills in the last 30 days. `A/services/invoiceAssembly.ts:232-245` drops the others in the filter. No page lists unbilled work or work that waits for the customer; there is only the CSV export. The timesheet's list of unapproved entries (`W/time/UnapprovedEntries.tsx`) is about internal approval.
- **Fix:** count older, waiting and running entries in the answer and show them with `W/billing/shared/MissingRateList.tsx`, which has the links already.
- **Files:** `invoiceAssembly.ts`, `invoiceService.ts`, `InvoicesPage.tsx`, `TicketInvoiceAction.tsx`, `MissingRateList.tsx`.
- **Size:** M, also the API.

### 5. Deleting the draft of a contract means that its period is never billed
- **Where:** invoice, "Delete draft", and the bulk delete in the list.
- **Person:** They see a mistake in the contract's draft, delete it, correct the contract and generate again. Nothing comes, and next month bills only the next month. The question said only "This permanently deletes the draft invoice".
- **Proof:** Run: after deleting July's draft a new run answers `not_due`; in August only August is billed, and July keeps its claim without an invoice. `W/billing/InvoiceActions.tsx:716-725`, `billing.json:2225`; `A/services/invoiceService.ts:797-804`; `A/services/contractService.ts:2486-2515`. The history shows only "—" (`W/contracts/ContractDetail.tsx:507-514`).
- **Fix:** the sentence that voiding has already (`W/billing/InvoiceDetail.tsx:1128-1132`); better, release the period with the draft.
- **Files:** `InvoiceActions.tsx`, `InvoicesPage.tsx`, `billing.json`; to release it `invoiceService.ts`, `contractService.ts`.
- **Size:** S for the sentence, client only. M with the API.

### 6. "Retry failed" installs at once, outside the change window, without a question
- **Where:** `/software`, page of a deployment.
- **Person:** The change ran on Saturday night and five devices failed. On Monday at ten they press "Retry failed" and five people are interrupted. "Cancel" beside it does ask.
- **Proof:** Read: `W/software/DeploymentProgress.tsx:322-335,567` posts directly. `A/services/softwareDeploymentLifecycle.ts:330,401` checks only that it ran once, and never looks at the schedule. The approved plan for policy windows lets a retry wait, but only for its new type.
- **Fix:** `ConfirmDialog` with the number of devices and "starts now".
- **Files:** `DeploymentProgress.tsx`, `policies.json`.
- **Size:** S, client only. A time for the retry: M, also the API.

### 7. "Retry started" appears when nothing was started
- **Where:** the same button.
- **Person:** The package's install method was removed or no longer fits. They read "Retry started", and a moment later the devices are failed again.
- **Proof:** Read: the API fails all targets and still answers 200 with `message` (`softwareDeploymentLifecycle.ts:193-224,404-438`). The page has one fixed success text (`DeploymentProgress.tsx:329-331`).
- **Fix:** when the answer has a `message`, show it as an error. `retriedDeviceIds` does not help, because it is filled before the sending. The wizard's `extractDeployFailure` looks for a status that this answer does not have; either extend it or send the status.
- **Files:** `DeploymentProgress.tsx`, `policies.json`. Together with 6.
- **Size:** S, client only.

### 8. A mail that was converted by hand does not keep its conversation, and a held answer cannot be added to a ticket
- **Where:** `/tickets`, Review.
- **Person:** They convert the mail of an unknown person. Before anybody answers, that person replies to their own mail: "it is urgent". It is held again, and the page offers only "Convert to ticket" and "Dismiss". They make a second ticket and merge it.
- **Proof:** Run: the converted ticket has no thread key and no message id, and the second mail is held. With the message id set by hand the same mail lands on the ticket. `A/services/ticketConfigService.ts:896-914`; the usual way does set both, `A/services/inboundEmail/inboundEmailService.ts:1071-1115`. The two buttons: `W/tickets/InboundReviewQueue.tsx:318-340`. Once a technician has answered and the installation has a mail domain, replies do match (`A/jobs/ticketNotifyWorker.ts:642-645`).
- **Fix:** set both keys on converting; offer "Add to ticket" with `W/tickets/TicketChoice.tsx`.
- **Files:** `ticketConfigService.ts`, `InboundReviewQueue.tsx`, `A/routes/ticketConfig.ts`, `tickets.json`.
- **Size:** S for the keys, API only. M for "Add to ticket", both.

### 9. Voiding and reissuing the invoice of a quote loses what the customer signed
- **Where:** invoice, Void with "Reissue as a new draft"; then the quote.
- **Person:** The quote has a deposit, its own tax rate and terms. They reissue the invoice because of a typing mistake. The new one asks for the full amount, with today's tax rate and without the terms. "View invoice" on the quote still opens the void one.
- **Proof:** Run: before, 1,100.00 with a deposit of 550.00 at 10 % and the signed terms. After reissuing and issuing, 1,200.00 at today's 20 %, no deposit, no terms, and the quote still points to the void invoice. `A/services/invoiceService.ts:2927-2943` copies none of them; `:1921` takes today's rate; `A/services/quoteAcceptService.ts:650-666` had set them. `W/billing/quotes/QuoteDetail.tsx:336-342`.
- **Fix:** copy and keep the three values; follow `replacedByInvoiceId` as `A/services/contractBilledFinalTerm.ts:84-87` does; link the two invoices with `EntityLink`.
- **Files:** `invoiceService.ts`, `invoiceSource.ts`, `quotePay.ts`, `QuoteDetail.tsx`, `InvoiceDetail.tsx`.
- **Size:** M, also the API.

### 10. Two technicians on one ticket: the older page overwrites the newer work
- **Where:** `/tickets/:id` and the pane in the list.
- **Person:** B adds a tag and takes the ticket. A has had it open since the morning, adds another tag or chooses an assignee. B's tag and assignment are gone without a warning; only the feed shows it afterwards.
- **Proof:** Read: the page reads the ticket once and after its own actions, otherwise only during a live session (`W/tickets/TicketWorkbench.tsx:303,350-378`). Tags are sent as a whole list (`W/tickets/TicketDetailsSections.tsx:206-210`). The API writes by id alone (`A/services/ticketService.ts:2666-2670`), and for the assignee it compares with what it has just read itself (`:2768,2790-2795`).
- **Fix:** read again when the window comes back, with `hooks/useOnWindowReturn.ts` and `keepIfUnchanged`, which exists. Then refuse an old page with `expectedUpdatedAt`, as `W/devices/DeviceGroupMenuConfirm.tsx:48-53,165` does. The ticket's status change is no example: it too compares only with what the server has just read.
- **Files:** `TicketWorkbench.tsx`; then `ticketService.ts`, `A/routes/tickets/tickets.ts`, `packages/shared/src/validators/tickets.ts`.
- **Size:** S for reading again, client only. M with the refusal.

### 11. The ticket shows its running timer only as a row, and offers no stop
- **Where:** ticket, Time & billing and the resolve form.
- **Person:** The timer runs on this ticket. Its row says "running", but the ticket offers "Start timer" and no stop. Pressing it splits the work in two entries. Resolving the ticket does not mention the timer, and it runs on for the finished ticket.
- **Proof:** Run: a second start on the same ticket makes a second entry. Read: the button is always there (`W/tickets/TicketTimeBilling.tsx:418-426`); `submitResolve` has nothing about time (`W/tickets/TicketWorkbench.tsx:719-772`).
- **Fix:** share `readRunningTimer` of `W/time/TimerWidget.tsx:21` and show Stop; ask on resolving as the open checklist does.
- **Files:** `TicketTimeBilling.tsx`, `TicketWorkbench.tsx`, `TicketComposerZone.tsx`, `TimerWidget.tsx`, `L/timerActions.ts`.
- **Size:** M, client only.

### 12. Starting a timer silently ends the one on another ticket
- **Where:** "Start timer", everywhere.
- **Person:** The timer of yesterday still runs on ticket A. They start one on B and read "Timer started". A now has fourteen hours. Only a line in A's feed says so, and they are on B. Stopping by hand would show a warning with a link to the entry.
- **Proof:** Run: the answer to the start on B has nothing about A, while A gets its entry. `A/services/timeEntryService.ts:1279-1291,1352`; `L/timerActions.ts:66-80` against `:117-127`, where `saidLongTimer` is used. Ending the old timer is a written decision; the silence is not.
- **Fix:** return the ended entry and say "Saved on A: 14 h" with `saidLongTimer`.
- **Files:** `timeEntryService.ts`, `timerActions.ts`, `tickets.json`.
- **Size:** S to M, also the API.

### 13. The totals of the ticket do not change when the work is billed
- **Where:** ticket, Time & billing and Parts.
- **Person:** The invoice went out. The ticket still shows 100.00 billable, and no row says "invoiced". They ask a colleague or create the invoice again. A billed part still offers Delete, which the server refuses.
- **Proof:** Run: the summary is the same before and after issuing. `A/services/timeEntryService.ts:2192-2256` never looks at the billing status. `W/tickets/TicketTimeBilling.tsx:481-530` and `W/tickets/TicketPartsCard.tsx:375-420` use `billingStatus` only to hide Delete or to lock the price, and never say "invoiced".
- **Fix:** "Invoiced" on the rows, and "Not billed yet" beside the total.
- **Files:** `TicketTimeBilling.tsx`, `TicketPartsCard.tsx`, `tickets.json`; for the total `timeEntryService.ts`.
- **Size:** S for the rows, client only. M with the total.

### 14. Time on the wrong ticket cannot be moved, and the ticket has no way to its entry
- **Where:** `/timesheet`, edit; ticket, Time & billing.
- **Person:** They booked 45 minutes on the wrong ticket. The edit form has no ticket, so they delete the entry and type it again. On the ticket itself an entry shows no date and no link, only Delete (and "Write off" when it waits).
- **Proof:** Read: `W/time/TimesheetPage.tsx:626-637` sends no ticket, although the API takes one (`packages/shared/src/validators/timeEntries.ts:103`). Rows on the ticket: `W/tickets/TicketTimeBilling.tsx:481-530`.
- **Fix:** `W/tickets/TicketChoice.tsx` in the form; the address of `W/billing/shared/MissingRateList.tsx:12-16` on the row; it is private there and should move to `L` first.
- **Files:** `TimesheetPage.tsx`, `TicketTimeBilling.tsx`.
- **Size:** M and S, client only.

### 15. A held mail is judged without its text, and its files and the default assignee are lost
- **Where:** `/tickets`, Review.
- **Person:** They see sender, subject and a reason, and must choose the customer without reading the mail. After converting, the screenshot is missing, and nobody is assigned although a default assignee is set. Nothing says so for mail of an unknown sender; only some failed mails carry a note about their files.
- **Proof:** Read: the list has no text (`A/services/ticketConfigService.ts:746-757`), though it is stored and used on converting (`:862-872`). Converting passes only customer, subject, text and sender (`:898-908`); the usual way adds files and assignee (`inboundEmailService.ts:1117-1142`). Files fetched for a held Microsoft 365 mail are discarded (`A/jobs/inboundEmailWorker.ts:147-151`). The note exists for failed mail only (`inboundEmailService.ts:223-228`).
- **Fix:** show the text in the row; apply the default assignee; remember on intake that the mail had files, and write it into the ticket. "Still in the mailbox" is true only for a connected mailbox; the ticket address keeps no copy.
- **Files:** as 8, and `inboundEmailService.ts`.
- **Size:** M, also the API. The files themselves: L.

### 16. Voiding the invoice of a quote promises that the work can be billed again
- **Where:** invoice, Void.
- **Person:** They read "Voiding releases billed work so it can be re-invoiced" and void without reissuing. Nothing is released: the lines were typed in a quote, and the quote cannot be accepted again. Everything is typed anew.
- **Proof:** Read: `billing.json:2435` with `InvoiceDetail.tsx:1128-1132`, which has an exception for contracts only. Lines of a quote have the source `manual` and no ticket (`A/services/quoteAcceptService.ts:544-551`); `invoiceService.ts:2913-2916` releases time, parts and AI usage.
- **Fix:** a third sentence that points to "Reissue as a new draft".
- **Files:** `InvoiceDetail.tsx`, `InvoicesPage.tsx`, `billing.json`. After 9.
- **Size:** S, client only.

### 17. Remote tools and scripts from a ticket do not come back to it
- **Where:** ticket, menu of the device.
- **Person:** They open Remote tools from the ticket, close it and stand on the device, not on the ticket. Only the browser's Back still leads there. They run a script from the ticket, read "queued", and must open the device, its scripts and search for the run.
- **Proof:** Read: the address carries only the device (`W/devices/useDeviceRecordActions.tsx:326-333`), and close always goes to it, "the only entry point to this page" (`W/remote/RemoteToolsPage.tsx:499-509`, `RemoteFilesPage.tsx:61-68`). The run id exists (`useDeviceRecordActions.tsx:494-502`), but `W/devices/DeviceMenu.tsx:50-63` takes no `onScriptQueued`; the device page does.
- **Fix:** carry the ticket and close to it (the fixed way back was a choice, made when the device was the only entry); "View run" in the message with `L/deviceScriptsLink.ts`.
- **Files:** `useDeviceRecordActions.tsx`, `DeviceMenu.tsx`, `RemoteToolsPage.tsx`, `RemoteFilesPage.tsx`, `pages/remote/tools.astro`, `L/remoteToolsParams.ts`, which drops all other parameters.
- **Size:** S, client only.

### 18. Alert and ticket lose each other
- **Where:** `/alerts`, row menu; ticket, Resolve.
- **Person:** They create a ticket from the alert list and read "Ticket T-1001 created" without a link, so they search for the number. A second alert of the same failure cannot be put on that ticket. When the ticket is resolved, the alerts stay open, and the resolve form does not mention them. The ticket lists them with their state elsewhere on the page.
- **Proof:** Read: `W/alerts/CreateTicketFromAlertDialog.tsx:66-85` reads only the number, though the API returns the ticket (`A/routes/alerts/alerts.ts:1713-1718`). `POST /tickets/:id/alerts` exists (`A/routes/tickets/tickets.ts:1087`) and no page calls it. `TicketWorkbench.tsx:719-734` sends status and note only.
- **Fix:** the "Open" action of `W/tickets/InboundReviewQueue.tsx:163-169`; "Add to existing ticket" with `TicketChoice.tsx`; one line in the resolve form, "1 linked alert is still active", as for the checklist.
- **Files:** `CreateTicketFromAlertDialog.tsx`, `TicketWorkbench.tsx`, `TicketComposerZone.tsx`, `alerts.json`, `tickets.json`.
- **Size:** S for the link and the line, M for adding to a ticket; client only.

### 19. Moving a ticket to another customer drops the device, the contact and the related tickets without saying so
- **Where:** ticket, "Move to another org…".
- **Person:** They move the ticket and find the device, the contact and the related tickets gone. Back in the list, the row still names the old customer.
- **Proof:** Read: `A/services/ticketService.ts:4802,4905`. The dialog speaks only of currency (`W/tickets/TicketMoveOrgDialog.tsx`, `tickets.json:710-721`). `W/tickets/TicketWorkbench.tsx:1095` only reads the ticket again and does not tell the list, as `afterMutation` (`:350-368`) does.
- **Fix:** name the losses in the dialog, as `MergeTicketDialog` does with its preview; call `onChanged`.
- **Files:** `TicketMoveOrgDialog.tsx`, `TicketWorkbench.tsx`, `tickets.json`.
- **Size:** S, client only.

### 20. A device that is off during the window installs days later, in working hours
- **Where:** deployment wizard, step schedule.
- **Person:** The page says that the deployment "runs in the period shown here, not in later repeats". A notebook is off on Saturday and installs on Tuesday morning when it is opened. Only the page of the running deployment says "Queued — device offline".
- **Proof:** Read: `policies.json:2542`; `A/services/softwareDeployment.ts:225` keeps the order for the standard time, 168 hours (`A/services/commandOfflinePolicy.ts:67`). The approved plan for policy windows leaves the older windows as they are, so the sentence stays wrong.
- **Fix:** one more sentence: "Devices that are off then install when they come back, up to 7 days later", for a fixed time too.
- **Files:** `W/software/deploymentWizard/MaintenanceWindowPicker.tsx`, `DeploymentWizard.tsx`, `policies.json`.
- **Size:** S, client only.

### 21. Nobody can see when planned deployments start
- **Where:** `/software`, list of deployments and the wizard.
- **Person:** On Friday a colleague asks what runs tonight. The list shows "Scheduled" and the day of creation, so each row must be opened. In the wizard, "Schedule for later" names no time zone; for a customer with sites in two zones, both start at the same moment.
- **Proof:** Read: `W/software/DeploymentList.tsx:69` has `scheduledAt` and never uses it. `DeploymentWizard.tsx:1882-1895,2026` against the window beside it, which names the zone (`MaintenanceWindowPicker.tsx:96`).
- **Fix:** "Starts …" under the status with the text of the page (`DeploymentProgress.tsx:147-151`); the sentence about the zone for both choices.
- **Files:** `DeploymentList.tsx`, `DeploymentWizard.tsx`, `policies.json`.
- **Size:** S, client only.

### 22. /fleet says "Active deployments 0" while a deployment runs
- **Where:** `/fleet`.
- **Person:** They look at the overview during the change and read 0, without a link.
- **Proof:** Read: `W/fleet/FleetOrchestrationPage.tsx:113` reads `/deployments`, a list whose records are never sent to a device, as the product's own documentation says (`apps/docs/src/content/docs/features/deployments.mdx:110`). Software deployments live under `/software/deployments`. The comment at `:50-52` says that no page lists them, which is no longer true.
- **Fix:** read the totals as `W/software/DeploymentSummaryCards.tsx:44-53` and link to the list.
- **Files:** `FleetOrchestrationPage.tsx`.
- **Size:** S, client only for one customer; over all customers also the API.

### 23. A new due date does not reach the accounting
- **Where:** issued invoice, due date.
- **Person:** They give the customer two more weeks. Breeze shows the new date; the accounting keeps the old one and may call the invoice overdue. The card still says that it is synced, and there is no button to send it again.
- **Proof:** Read: `A/services/invoiceService.ts:933-950` owes no push, unlike issuing. `W/billing/AccountingSyncCard.tsx:72,237` offers the push only for waiting or failed invoices. An update can carry the date (`A/services/accounting/quickbooksProvider.ts:1193-1200`).
- **Fix:** say "Change it in the accounting too" now. Sending it needs an owed update of its own kind: `oweInvoicePush` does nothing for an invoice that has a row, and the worker leaves an invoice that is in the books alone on purpose (`A/services/accounting/accountingInvoiceOutbox.ts:109-127,161-173`).
- **Files:** `invoiceService.ts`, `accountingInvoiceOutbox.ts`, `accountingSyncWorker.ts`, `InvoiceDetail.tsx`.
- **Size:** M to L, API. The sentence: S, client only.

### 24. The PO number from "Accept on behalf" does not reach the invoice
- **Where:** quote, "Accept on behalf".
- **Person:** They choose purchase order and type the number. If the quote has one-time lines, the invoice is issued at once without it, and an issued invoice cannot be changed. If the customer needs the number, they void and reissue.
- **Proof:** Read: the reference is kept on the acceptance and the signed agreement (`A/services/quoteAcceptService.ts:494,514`) and shown on the quote, not on the invoice; the notes of the invoice are fixed (`:536`). The help text asks for "a PO number" (`billing.json:1589`).
- **Fix:** add "PO …" to the notes for this method.
- **Files:** `quoteAcceptService.ts`.
- **Size:** S, API.

### 25. The message after saving time is wrong in two cases
- **Where:** Stop in the header, Log time, timesheet.
- **Person:** The time is over the customer's limit and waits for approval, but the message says only that it was saved. The chip on the row is the one place that says it waits. Or they empty the note before stopping, and the old note is saved.
- **Proof:** Read: the API answers with `approvalHold` (`A/services/timeEntryService.ts:1004,1134`), and nothing in the web code reads it; the chip comes with the next read. `W/time/TimerWidget.tsx:177` sends `description || undefined`, and the API writes only what is sent (`timeEntryService.ts:1125`).
- **Fix:** another text when it is held; send the note as it stands.
- **Files:** `timerActions.ts`, `TicketQuickTimeEntry.tsx`, `TimesheetPage.tsx`, `TimerWidget.tsx`.
- **Size:** S, client only.

### Left out to stay at 25, all read and none run
- **Open ticket misses time from a colleague or the phone** until it is loaded again (`TicketTimeBilling.tsx:270-275`). It reads its own data, so 10 does not solve it; the same hook belongs there. S.
- **Device, Tickets tab has no "New ticket"** (`W/tickets/DeviceTicketsTab.tsx`; example `W/organizations/record/OrgTicketsTab.tsx:283,305`). S.
- **The ticket does not name the site of its device** (`A/routes/devices/core.ts:1703` sends it, `W/tickets/useTicketEndpoint.ts` does not read it). S.
- **A note typed in "Create ticket" replaces the alert's message** (`A/services/ticketService.ts:4093`). S.
- **Failed devices cannot be chosen** on the deployment page or the patch job, to retry some or run a script (the API takes `deviceIds`). M.
- **The device does not show its deployments**: audit entries carry only a count (`A/services/softwareDeploymentOps.ts:436,593`). M, also the API.
- **A deployment keeps "waiting for its window" when the window was cancelled** (`W/software/DeploymentList.tsx:125-131`). Only windows made through the API, because no page creates them. M.

## Packages

No two packages touch the same component, page or service, except where "after" is written. The language files are shared, so packages that run at the same time must join those lines. For 14, move the address helper out of `MissingRateList` (package A) before C starts. C, D and E use `TicketChoice` and do not change it.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. What an invoice takes and leaves | 1, 2, 3, 4, 5, 9, 16, 23 | `invoiceAssembly`, `invoiceService`, `invoiceTimeLineRefresh`, `invoiceSource`, `quotePay`, `contractService`, `accountingInvoiceOutbox`, `accountingSyncWorker`, `TicketInvoiceAction`, `InvoicesPage`, `InvoiceActions`, `InvoiceDetail`, `QuoteDetail`, `MissingRateList`, the two question files | L; start with the sentences of 5, 16 and 23 and the words of 1 and 2, which are S |
| B. PO number | 24 | `quoteAcceptService` | S |
| C. Time and timer | 12, 13, 14, 25 and the first half of 11 | `timeEntryService`, `timerActions`, `TimerWidget`, `TicketTimeBilling`, `TicketPartsCard`, `TicketQuickTimeEntry`, `TimesheetPage` | M |
| D. The ticket page | 10, 19, the second half of 11 (resolve), 18 | `TicketWorkbench`, `TicketComposerZone`, `TicketMoveOrgDialog`, `ticketService`, `tickets` routes and validators, `CreateTicketFromAlertDialog` | M, after C |
| E. Held mail | 8, 15 | `ticketConfigService`, `inboundEmailService`, `ticketConfig` route, `InboundReviewQueue` | M |
| F. Device tools and the way back | 17 | `useDeviceRecordActions`, `DeviceMenu`, `RemoteToolsPage`, `RemoteFilesPage`, `tools.astro`, `remoteToolsParams` | S |
| G. Deployments | 6, 7, 20, 21 | `DeploymentProgress`, `DeploymentWizard`, `MaintenanceWindowPicker`, `DeploymentList` | S |
| H. Overview | 22 | `FleetOrchestrationPage` | S |

Recommended order: G and the small parts of A first (a day of work, no API), then C, E, A, D.

## Not proven

- How often a split timer (11) changes a bill. It depends on the customer's minimum and rounding.
- Whether a provider's reply headers bring a converted ticket (8) back together on a connected Microsoft 365 mailbox.
- Whether the background read after a move (19) can fail because the header stands on the old customer.
- What an automatic payment does after a reissue (9).
- Whether a policy window that holds back scripts or automations also holds back the planned change itself.
- Whether the deployment list shows a colleague's cancellation without a reload.
- Partial card refunds: the payment's sync is marked with an instruction; not followed to the screen.
- Two people editing one quote at the same time.
- Time entries can carry a site, and the web never sends one. No loss was found.

## Decisions for the owner

1. **Should a ticket and the work from it know each other?** Today a deployment, a script run and a remote session started from a ticket leave nothing on it, so the result is retyped. Recommend yes: carry the ticket, store it, one internal line when the work ends. L, also the API. First step, S: fill the ticket number into the deployment's name.
2. **Quote from a ticket.** No way exists, and a part that is on the ticket and on the quote is billed by both. Recommend a "New quote" button with customer and subject first, the stored link later.
3. **Planned start and end on a change ticket.** Only a due day exists. Recommend yes, together with 1, and fill it into the wizard.
4. **Changes in a customer report.** No report type has them. Recommend after 1, as a section "Changes", not a new report.
5. **Site on an invoice (2).** Recommend the new words now. A filter would go through the ticket's device, because tickets have no site, and needs a place for work without one.
6. **Deleting a contract's draft (5).** Recommend to release the period, because the person wants to make it again. To skip a period on purpose should be an action of its own.
7. **Alerts on resolving a ticket (18).** Recommend a question, no automatic closing.
8. **Base and commits of this report.** The base was changed during the work from `-25` to `-38` by a scheduled message, which allowed one forced push. Later pushes were ordinary commits, so this branch has more than one commit; each touches only `HANDOFF.md`.

## Private notes

- One private note for the orchestrator: `apps/web/src/components/tickets/TicketPartsCard.tsx`
- One private note for the orchestrator: `apps/api/src/routes/tickets/parts.ts`
- One private note for the orchestrator: `apps/api/src/services/ticketService.ts`

## Not looked at

- No page was opened in a browser. Everything on the web side was read, not clicked.
- Not read, or only in part: the desktop viewer, session history, run windows of scripts and flows, `QuoteEditor`, `InvoiceEditor`, `ContractEditor`, the catalog picker, quote revisions, the webhooks of payments, orders at distributors, the site pages, the mobile app, the customer portal beyond the quote.
- The technician who may not see prices: only the ticket, its parts and the timesheet were read for it; what concerns access is in the private notes.
- The ten earlier reports were searched for each finding. What they name is not repeated.
