## State

Finished

# Last look before main: tickets and money

- Read: `origin/fix/shared-parts-joined-56` at b897b9acf5, against `origin/main` at 50655c13d2.
- No product code was changed. The scratch tests were run on both branches and are deleted.
- `W/` is `apps/web/src/components/`, `L/` is `apps/web/src/`, `A/` is `apps/api/src/`, `D/` is `apps/docs/src/content/docs/`.
- Result: 7 findings, 2 of them to repair before `main`. None loses money data on the server.
- New on this branch: 2, 3, part of 5, 6 and part of 7. Finding 1 was there, and this branch makes it longer. Finding 4 is the same on `main`.
- One reviewer tried to refute each finding from the code. What it corrected is worked in below.
- The proofs are component tests in jsdom with mocked answers. No running application was used, and the existing test suites, type check and build were not run.

## Repair before this goes to `main`

### 1. For 20 seconds or longer after a line is removed, the PDF and the Preview still hold it

**Where:** `W/billing/quotes/QuoteEditor.tsx:1945` and `:1993`, `W/billing/quotes/QuoteWorkspace.tsx:159` and `:248`, `W/billing/quotes/QuoteActions.tsx:1223`; the same for invoices: `W/billing/InvoiceEditor.tsx:536`, `W/billing/InvoiceWorkspace.tsx:146` and `:252`.

**Steps:** open a draft quote or a draft invoice. Remove a line. The row and the totals change at once. Within 20 seconds press "Download PDF", or open Preview.

**What happens:** the document still holds the removed line and its price, so it does not agree with the editor. The Undo message is on screen, but nothing says that the document is the one from before. While the pointer or the focus is on that message the time stands still, so it has no upper limit. Preview puts itself right after the deletion is sent; a downloaded PDF stays wrong, and it can be passed on to a customer. The Download button inside each Preview tab reads the same address.

**What should happen:** a PDF made after the removal does not hold the line.

**Cause:** the DELETE waits for the undo clock. Of the actions on the page only Send and Issue end that wait.

**Smallest repair:** before a PDF is fetched, send the waiting deletions, wait for their answers, and fetch only when none was refused. `flushAllPendingDeletes` is handed on as a function that returns nothing; it has to return the promise, otherwise the PDF request overtakes the DELETE. For Preview a sentence ("a removal is still waiting") is enough; sending the deletion there would take Undo away from somebody who only looks.

**Proof:** scratch tests on `QuoteWorkspace` and `InvoiceWorkspace`: remove the line, press Download (or open Preview), look at the order of the requests. Seen for the invoice: `GET /invoices/inv-1`, `GET /catalog…`, `GET /invoices/inv-1/pdf`, and no DELETE. 4 of 4 red here. Also red on `origin/main`, where the time was a fixed 6 seconds.

### 2. A contract shows auto-renew as on, but it is stored as off, and correcting the refused value does not send it

**Where:** `W/contracts/ContractEditor.tsx:1376-1393` (the box), `:929` (`termRefused`), `:957` (`commitRenewalNotice`).

**Steps:** a contract with an end date, auto-renew on, term 12, notice 30.
1. Type 400 as the notice and leave the field. It is refused; the most is 365.
2. Untick auto-renew. That is saved.
3. Tick it again. The 400 is still in the field and goes with it, and the server refuses.
4. Correct the notice to 30 and leave the field.

**What happens:** after step 3 the reason ("… less than or equal to 365") stands under the renewal term, whose 12 is valid, and not under the notice. After step 4 nothing is sent, because 30 is what is stored. The box stays ticked and auto-renew stays off on the server. Another valid notice would be saved alone, also without auto-renew.

**What tells the person:** the message in step 3, the text under the term, and the question on leaving the page. Leaving the term field once more sends it. Somebody who corrected the field that was wrong has no reason to do that, and the contract then ends instead of renewing.

**What should happen:** the corrected notice sends the waiting auto-renew, as the corrected term does.

**Smallest repair:** in `commitRenewalNotice` take a waiting `autoRenew` along, as `commitRenewalTerm` does, before the "unchanged" check. Also set the notice back to the stored value when unticking is saved: the comment there says that what was typed was given up. Do not untick the box again on a refusal; keeping it is intended and has a test.

**Proof:** scratch test on `ContractEditor`. All requests: `{autoRenew:false}`, then `{autoRenew:true, renewalTermMonths:12, renewalNoticeDays:400}` (refused), and none after the correction; the box is ticked. Red here. On `origin/main` the box went back to unticked after the refusal, so the screen told the truth, although the 400 stayed in the hidden field there too.

## Small ones

### 3. A due date that was picked is lost on reload, without a question

**Where:** `W/tickets/TicketDetailsSections.tsx:70-110` (`DueDateField`).

**Steps:** pick a due date in a ticket. Press F5, go back, or close the tab while the field still has the focus.

**What happens:** the date shows as chosen, but it was never sent, and nothing asks. A click anywhere else on the page saves it first.

**What should happen:** it is saved, or the page asks, as with other typed text.

**Smallest repair:** report a typed, unsaved date to the page's unsaved-work question. Do not go back to saving on each change: that would store years such as 0002 again.

**Proof:** scratch test: change the field, send `beforeunload` (not held back), unmount; no save. Red here, green on `origin/main`, which saved at once. In real Chromium a date field sends no `focusout` on reload, on leaving the page or on closing the tab; it does on a normal blur.

### 4. A late "Create invoice" answer takes the person away from the next ticket, or says nothing of the work it left out

**Where:** `W/tickets/TicketInvoiceAction.tsx:97-108`.

**Steps:** press "Create invoice" on ticket A, go to ticket B before the answer comes.

**What happens:** when nothing was left out, the browser goes to A's invoice (with unsaved text on B there is a question first). When work was left out (another currency, no rate, older or running entries), only "Draft invoice created" is shown. The list of what is missing goes into a part of the page that is gone.

**What should happen:** the person stays on B; a message links the draft, as a warning when work is missing from it.

**Smallest repair:** after the answer, when `shown.current` is false, show that message and return. The ref exists and is used only for the error.

**Proof:** scratch test, two cases, both red here and on `origin/main`. Only the left-out list for older and running work is new here.

### 5. The price error stays after a markup has set a valid price

**Where:** `W/billing/quotes/QuoteLineRows.tsx:1262` (`onMarkupCommit`).

**Steps:** a draft line with cost 100 and price 150. Empty the price and leave the field (refused). Type 60 as the markup and leave the field.

**What happens:** the price becomes $160.00 and is saved, but the field stays red and is announced as wrong until it is visited again.

**Smallest repair:** `setFieldError('price', null);` beside `setPrice(nextPrice);`.

**Proof:** scratch test with an empty price and with 150.123, both red here. On `origin/main` the case 150.123 is red too; an empty price was saved as 0 there and gave no error, so that way in is new.

### 6. "Create ticket" can stay blocked with "The device is still being checked"

**Where:** `W/tickets/CreateTicketPage.tsx:208`, with `deviceHolds` at `:256`.

**Steps:** open `/tickets/new#orgId=…&deviceId=…` in a session whose permissions are not known, because `GET /users/me` failed.

**What happens:** the link to the device is never given up, no device field is shown, and Create stays disabled. A reload reads the permissions again, but what was typed is gone. This is rare: permissions are kept in the browser, and such a link is mostly a saved one.

**What should happen:** the link is given up after the failed read, with the sentence that the ticket has no device.

**Smallest repair:** treat permissions that are still unknown when the read has ended as "no device", instead of returning.

**Proof:** scratch test with unknown permissions: the button is disabled after 1.5 seconds, and no ticket is sent. Red here, green on `origin/main`. The unknown permissions are set by the test; that a session gets there was read in `L/stores/auth.ts` (`ensureSessionPermissions`), not seen.

### 7. An auto-fill answer is thrown away when adding the line was refused

**Where:** `W/billing/quotes/QuoteBlockCard.tsx:410` and `:865`, `W/catalog/CatalogEnrichButton.tsx:53`.

**Steps:** in the form for a manual line start "Auto-fill", type a name, press "Add line" before the lookup answers, and the server refuses the line.

**What happens:** the form keeps the line to be corrected, but the answer fills in nothing. Only "AI estimate: …" appears, as if it had. When the line was added, that estimate shows over the emptied form.

**Smallest repair:** hold the answer until the add has ended; then apply it if the line was refused, or drop it with its estimate. Only raising the counter after a successful add is not enough: a test in `QuoteEditor.deviceSet.test.tsx` wants nothing to change while the line is being added.

**Proof:** scratch tests. Refused line: red here, green on `origin/main`. Added line: red on both; on `origin/main` the answer also filled the next line's form.

## Not proven

Read in the code, no test made:

- `W/billing/InvoicesPage.tsx` (`showStatus`): a change of the filter and a refresh in one step may read the list twice.
- `W/billing/AutopayListPage.tsx`: after a read that failed, sending stays blocked until a read succeeds. It may be intended.
- `A/` bulk question about time changes on drafts: it seems to fail as a whole when one organization of the selection has billing switched off.
- `A/services/invoiceService.ts`: "older" left-out work is measured from 00:00 UTC of the first day, while the dialog's dates are the days of the browser. Entries near midnight could be on the other side.
- `W/billing/AccountingSyncCard.tsx`: a push by hand while the automatic one still waits after its 60 seconds.
- `W/contracts/ContractEditor.tsx` (`loadEstimate`): an older estimate that answers late can replace a newer one. The same on `main`.
- `W/contracts/ContractEditor.tsx`: pick catalog item A, clear it, pick B: the description may stay that of A. The same on `main`.
- `W/contracts/ContractEditor.tsx`: when the read after activating, or after removing a line, fails, fields and buttons of the earlier state stay usable.
- `W/settings/CatalogDefaultsCard.tsx`: saving sends currency, prefix and terms back as they were read, and could undo a change made elsewhere. The same on `main`.
- `W/tickets/TicketInvoiceAction.tsx:68-72`: cancelling the "already on a draft" question does not bring back the list of left-out work that was there before.
- `W/tickets/TicketDetailsSections.tsx`: picking the old date again while the first save is under way may not be sent.
- `W/tickets/TicketComposerZone`: with "Log time" open, the focus may go into that form after a ticket is resolved, and not to the offer of the next ticket.
- The reply box in the dock: a reply that failed, and whose text was emptied, may come back when the dock is opened again.
- `W/tickets/TicketTimeBilling`: the Start/Stop button may hold back every key that is kept down, Tab included.
- The inbound review list ("Create ticket"): two quick presses may send two requests. The same on `main`.

## Language files

Keys written out in the 361 changed web files were compared with `locales/en` by a script: none is missing, and no value that a text needs is left out. Keys that are put together while the page runs were only looked at where they stood in code that was read.

## Not read

The whole diff was read for the changed files without tests in `W/tickets`, `W/time`, `W/billing`, `W/contracts`, `W/catalog`, the ticket, billing and catalog settings, the accounting integration, and the routes and services of tickets, time, invoices, quotes, contracts and autopay. These were not:

- All test files of the area, and all language files besides the check above.
- The guides in `D/features/`: accounting-integrations, contracts, invoices, product-catalog, quotes, ticket-customer-approval, ticket-import, ticketing.
- `A/services/aiToolSchemas.ts` and `A/services/aiAgentSdkTools.ts`, which also describe tools of this area.
- Unchanged files that were not opened: `W/tickets/` MergeTicketDialog, TicketAssistConversation, TicketArchivedList, TicketFilterBar, useAssistLive, ticketConfig; `W/billing/quotes/` QuoteContractBlockEditor, QuoteHeaderMeta, QuoteCustomerSwitcher; the list page of contracts.

Read as a diff, but not the whole file around it:

- `W/tickets/`: TicketFeed, TicketFocusHeader, TicketQueueList, TicketReplyTool, TicketRequesterBlock, TicketConversation, TicketBudgetCard, TicketApprovalsPanel, RecordApprovalDialog, TicketAttachments, TicketFocusStrip, ticketRowCells, CreateTicketPage, TicketTimeBilling, TicketLinksCard, TicketPartsCard, TicketChecklistCard, DeviceTicketsTab, ticketsPageHash, ticketBulkChange.
- `W/billing/quotes/`: QuoteEditor, QuoteActions, QuoteBlockCard, QuoteLineRows, QuotesPage, QuoteDetail, QuoteStructuredBlockEditor, quoteColumns, AcceptOnBehalfDialog.
- `W/contracts/`: ContractEditor, ContractDetail, ContractDeliverablesSection, HourBlockPanel, contractColumns.
- `W/settings/`: the ticket settings, CatalogItemEditorDrawer, TdSynnexCatalogPanel, CatalogImportDialog.
- Most of the changed files in `A/`.
