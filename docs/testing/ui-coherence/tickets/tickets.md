# `/tickets`: Tickets, the queue

- Component: `apps/web/src/components/tickets/TicketsPage.tsx`. Type: List.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, narrow widths, a read-only role in use. The open ticket has its own file ([tickets-id.md](tickets-id.md)). The ticket tab on the organization record is marked with that record; here only whether it uses this list.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial (F5) | code |
| 7 | A view before a page | n/a, this is the home list of tickets | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Paths below start at `apps/web/src/` unless they name another folder.

What the marks without a finding rest on:

- Rule 8: every link to the full create form opens `/tickets/new` (`components/tickets/TicketsPage.tsx:951`, `components/organizations/record/OrgTicketsTab.tsx:106`, `components/devices/startChat/StartChatDialog.tsx:190`). The shorter forms elsewhere are finding F3 of [tickets-new.md](tickets-new.md).
- Rule 10: the organization is on each row (`components/tickets/TicketQueueList.tsx:127`); under a site the page names the site and hides counts that would not match (`components/tickets/TicketsPage.tsx:389`, `:960-964`).
- Rule 11: Tickets is in the sidebar and in the palette, also by words such as "help desk" (`lib/paletteIndex.ts:71`). Finding a single ticket from the global search is in progress in another pull request and is not marked down here.

## Findings

### F1. The queue stops at 100 tickets without saying so, and has no pages
- Rule: 13. Mark: Fail.
- Evidence: `components/tickets/TicketsPage.tsx:316` asks for 100 rows; the answer carries a total (`apps/api/src/routes/tickets/tickets.ts:490`) that the page does not read (`components/tickets/TicketsPage.tsx:365-370`). The list ends without a count or a next page (`:1097-1110`). A search of `TicketsPage.tsx` for `pagination`, `total` and `page=` finds none for this list. The organization record's tab does say when its list is cut (`components/organizations/record/OrgTicketsTab.tsx:107`, `:170-174`). Verified in code.
- Cost: A. Size: M.
- Fix: numbered pages with a page size and the total, as rule 13 asks; the API already takes `page` and `limit`. A "100 of N" line is the smallest first step. Filed: . Fixed: .

### F2. Header and sorting are the page's own: no `PageHeader`, and sorting is a select instead of column headers
- Rule: 13. Mark: Fail.
- Evidence: heading and buttons at `components/tickets/TicketsPage.tsx:934-958`; sort select at `components/tickets/TicketQueueFilters.tsx:136-149`. A search of `components/tickets` for `PageHeader` and `SortableTh` finds nothing. Verified in code.
- Cost: C. Size: M.
- Fix: `PageHeader` is a swap. The two-line row has no columns, so `SortableTh` needs a decision with the paging work. Filed: . Fixed: .

### F3. A reload loses the search, the priority, the category, the assignee and the queue tab
- Rule: 12. Mark: Partial.
- Evidence: plain state at `components/tickets/TicketsPage.tsx:134`, `:181`, `:187-189`. Type, sort, site and the five toggles are kept in the hash (`components/tickets/ticketsPageHash.ts:47`). Archived and Review queue are tabs too, so no link can open them. Verified in code.
- Cost: B. Size: M.
- Fix: plan wave F3 moves the filters and the search into the hash; whether the tab goes with them is an open owner decision in that plan (OD-P4). Filed: #14889. Fixed: by wave F3 (#14889); the tab is `queue=<tab>`.

### F4. The filter controls are the page's own, not the shared filter bar
- Rule: 6. Mark: Partial.
- Evidence: `components/tickets/TicketQueueFilters.tsx:67-181`. Verified in code.
- Cost: B. Size: M.
- Fix: plan wave F3 replaces them with the shared bar and deletes the file. Filed: #14889. Fixed: by wave F3 (#14889).

### F5. A technician cannot filter by status, requester or device, although rows show them
- Rule: 6. Mark: Partial.
- Evidence: the controls are search, priority, category, type, assignee and five toggles (`components/tickets/TicketQueueFilters.tsx:72-179`); requester and device are on the row (`components/tickets/TicketQueueList.tsx:128-129`). "Pending" and "On hold" can only be found by reading the list. The API already takes `status` and `deviceId` (`packages/shared/src/validators/tickets.ts:300`, `:303`), not a requester. Verified in code. Wave F3 (#14889) moved these controls to `ticketFilterCatalog.ts` without new fields.
- Cost: B. Size: M.
- Fix: add status and device to that catalog; a requester filter needs the API. Filed: . Fixed: .

### F6. "Select all" takes only the loaded rows, at most 100, and does not say so
- Rule: 5. Mark: Partial.
- Evidence: `components/tickets/TicketsPage.tsx:1071` and `:1120` add the loaded rows; the tab beside it can show a higher count (`:975-979`). Verified in code.
- Cost: B. Size: M.
- Fix: say "100 of N selected" and offer the rest, together with the paging. One bulk call takes at most 100 tickets (`packages/shared/src/validators/tickets.ts:224`). Filed: . Fixed: .

### F7. Priority, category and type cannot be changed for several tickets at once
- Rule: 5. Mark: Partial.
- Evidence: the bar has assignee, status and delete (`components/tickets/TicketBulkBar.tsx:49-92`); the API takes the same three (`packages/shared/src/validators/tickets.ts:225`). Verified in code.
- Cost: B. Size: L.
- Fix: extend the bulk action in the API, then the bar. Filed: . Fixed: .

### F8. A row shows no actions: from the list, reply, note and resolve exist only as keys
- Rule: 3. Mark: Partial.
- Evidence: the row is drawn without a menu (`components/tickets/TicketQueueList.tsx:226-321`); the actions are keyboard handlers (`components/tickets/TicketsPage.tsx:893-896`). Assigning by mouse means ticking the row and using the bulk bar (`components/tickets/TicketBulkBar.tsx:49-61`). A "Shortcuts" button opens the list of keys (`components/tickets/TicketsPage.tsx:1079-1089`). Verified in code.
- Cost: B. Size: M.
- Fix: `ActionMenu` on the row, with the same four actions and Move, Merge and Delete from the open ticket. Filed: . Fixed: .

### F9. The organization, requester and device on a row are plain text
- Rule: 2. Mark: Partial.
- Evidence: `components/tickets/TicketQueueList.tsx:297-304`; on purpose, because a link inside the row took clicks meant for the ticket (`:255-260`, #9564). To reach the customer or the device the technician opens the ticket first. Verified in code.
- Cost: B. Size: M.
- Fix: put "Open organization" and "Open device" in the row menu, which keeps the row one click target. Filed: . Fixed: .

### F10. Archived tickets and a device's tickets are drawn by two other lists with fewer facts
- Rule: 1. Mark: Partial.
- Evidence: `components/tickets/TicketArchivedList.tsx:65-101` has no device, SLA or assignee and nothing opens the ticket; `components/tickets/DeviceTicketsTab.tsx:71-92` prints the built-in status and priority words (`:83`, `:86`), so a renamed status reads differently there, and it stops at 50 rows (`:32`). The organization record does use the queue's list (`components/organizations/record/OrgTicketsTab.tsx:162`). Verified in code.
- Cost: B. Size: M.
- Fix: use `TicketQueueList` in both, with a slot for Restore. Filed: . Fixed: .

### F11. Ticket age is formatted by two private copies of `timeAgo`
- Rule: 4. Mark: Partial.
- Evidence: `components/tickets/TicketQueueList.tsx:43-48`, `components/tickets/TicketArchivedList.tsx:24-29`; the shared one is `lib/formatTime.ts:4`. Verified in code.
- Cost: C. Size: S.
- Fix: one shared helper; the queue's narrow column may need a short form in it. Filed: . Fixed: .

### F12. Closing tickets in bulk asks nothing, while closing one ticket with open checklist steps does
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/TicketsPage.tsx:790-813` sends the change; the open ticket asks first (`components/tickets/TicketWorkbench.tsx:570-597`). Verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` when the chosen status is Closed, naming how many of the tickets have open steps. The row data already has the counts (`apps/api/src/routes/tickets/tickets.ts:488-489`). Filed: . Fixed: .

### F13. Dismiss on an inbound email runs on one click and cannot be undone on the page
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/InboundReviewQueue.tsx:282-289`, `:151-162`; the queue lists only quarantined and failed mail, and a dismissed one leaves it (`apps/api/src/routes/ticketConfig.ts:78`, `:124-125`). Verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog`, or an Undo in the toast. Filed: . Fixed: .

### F14. Apply in the bulk bar is grey without saying why
- Rule: 9. Mark: Partial.
- Evidence: `components/tickets/TicketBulkBar.tsx:74-82` has no title. Verified in code.
- Cost: C. Size: S.
- Fix: a title: "Choose an assignee or a status". Filed: . Fixed: .

### F15. The empty result of a search has no Clear button, and Clear filters keeps the search
- Rule: 15. Mark: Partial.
- Evidence: `filtersActive` leaves the search out (`components/tickets/TicketsPage.tsx:231`), so the empty list has no Clear button (`:1104`), and Clear filters keeps the search (`:252-259`). The search field itself can be emptied (`components/tickets/TicketQueueFilters.tsx:72-79`). Verified in code.
- Cost: C. Size: S.
- Fix: `NoMatchState`, and include the search in both places. Filed: #14889. Fixed: by wave F3 (#14889): Clear is offered for a filter or a search and clears both.

### F16. With every ticket closed the queue says "No tickets yet"; Archived says it is empty when a filter hides its rows
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/TicketsPage.tsx:915` tests only the open tab, copy at `:1050`; `components/tickets/TicketArchivedList.tsx:56-62` has one text for both cases while the filters stay on screen (`components/tickets/TicketsPage.tsx:993-994`). Verified in code.
- Cost: C. Size: S.
- Fix: `EmptyState` and `NoMatchState`, chosen by whether a filter is set; "No open tickets" for the open tab. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the open tab says "No open tickets" with a link to the closed ones; Archived says that nothing matches, with Clear filters, while a filter or a search is on.

### F17. Loading, error and no-permission states are hand-written, and a refusal offers Retry
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/TicketsPage.tsx:355-364`, `:1031-1037`, `:1059-1065`; `components/tickets/InboundReviewQueue.tsx:180-217`. Verified in code.
- Cost: C. Size: S.
- Fix: the state parts of plan wave S1 with the error mapper. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the queue, Archived, the open-ticket pane and the review queue draw the shared states; a refusal says that access is missing and offers no Retry.

### F18. When organizations fail to load, an inbound email cannot become a ticket and nothing says why
- Rule: 15. Mark: Partial.
- Evidence: `components/tickets/InboundReviewQueue.tsx:94-102` swallows the failure; the form then has an empty organization select and a disabled button (`:238-259`). Verified in code.
- Cost: A. Size: S.
- Fix: show the failure with Retry beside the select. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: Convert says "The organizations could not be loaded." in place of the choice, with Retry.
