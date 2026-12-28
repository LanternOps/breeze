# `/timesheet`: Timesheet

- Component: `apps/web/src/components/time/TimesheetPage.tsx`. Type: List.
- Marked in code at `059e574d53`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser; how the shared timer looks while it runs.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | n/a, this is the home list of time entries | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Paths below start at `apps/web/src/` unless they name another folder.

What the marks without a finding rest on:

- Rule 2: the ticket number is a link (`components/time/TimesheetPage.tsx:688-693`). What a row leaves out is finding F3, under rule 10.
- Rule 11: in the sidebar (`components/layout/Sidebar.tsx:481`) and in the palette by words such as "hours" (`lib/paletteIndex.ts:72`).
- Rule 12: week and technician are in the hash (`components/time/TimesheetPage.tsx:155-159`).
- Rule 14: deleting uses `ConfirmDialog` (`components/time/TimesheetPage.tsx:817-841`); editing is in the row.

## Findings

### F1. When another week or technician fails to load, the old entries stay under the new heading with no error
- Rule: 15. Mark: Partial.
- Evidence: the error is drawn only when there is no sheet yet (`components/time/TimesheetPage.tsx:561-565`), a failure keeps the old one (`:259-283`), and the heading already names the new week (`:461-464`, `:497`). The ticks stay too, since they are cleared only on success (`:277`), so Approve acts on the week the approver thinks they left. Verified in code.
- Cost: A. Size: S.
- Fix: clear the sheet and the ticks when the week or technician changes, then `ErrorState` with Retry. Filed: . Fixed: .

### F2. Time cannot be added from the timesheet
- Rule: 13. Mark: Partial.
- Evidence: the header has a technician, a week and arrows, and no primary action (`components/time/TimesheetPage.tsx:469-516`); a search of `components/time` for a POST to `/time-entries` finds only the bulk approval. A technician who spots a gap has to find the ticket and log it there, where it lands on today (finding F1 of [tickets-id.md](tickets-id.md)). Verified in code.
- Cost: A. Size: M.
- Fix: "Log time" in the header with `TicketQuickTimeEntry`, extended by a ticket and a date. Filed: . Fixed: .

### F3. Entries do not name the organization, or even the ticket's subject
- Rule: 10. Mark: Fail.
- Evidence: a row shows the ticket number and the description (`components/time/TimesheetPage.tsx:685-699`); the subject is loaded and not shown (`:57`), and the row has no organization at all (`:52-58`). An approver opens each ticket to see whose time it is. Verified in code.
- Cost: B. Size: M.
- Fix: show the subject now; add the organization to the API's entry and show it as an `EntityLink`. Filed: . Fixed: .

### F4. There is no filter for what still needs approval, and no view across technicians
- Rule: 6. Mark: Fail.
- Evidence: the only controls are the technician and the week (`components/time/TimesheetPage.tsx:472-515`), while each row shows work type, billable, approved and awaiting approval (`:673-719`). A search of `components/time` for `filter` controls and `components/filters` finds none. Verified in code.
- Cost: B. Size: L.
- Fix: first decide the approver's view (all technicians, one week, not approved), then the shared filter bar. Filed: . Fixed: .

### F5. Approving a week means ticking every entry
- Rule: 5. Mark: Partial.
- Evidence: one checkbox per entry (`components/time/TimesheetPage.tsx:676-684`) and a bar with no Select all (`:529-552`). Verified in code.
- Cost: B. Size: S.
- Fix: Select all for the week and per day. Filed: . Fixed: .

### F6. Edit is offered on an approved entry, but for anyone except an approver it fails on Save
- Rule: 9. Mark: Partial.
- Evidence: `components/time/TimesheetPage.tsx:740-748` always shows Edit; the API answers that only an approver can change it (`apps/api/src/services/timeEntryService.ts:1400-1401`). Verified in code.
- Cost: B. Size: S.
- Fix: disable Edit with that reason in its title when the API would refuse. Filed: . Fixed: .

### F7. Skipped entries are explained with code words, and a running entry's checkbox is grey without a reason
- Rule: 9. Mark: Partial.
- Evidence: `components/time/TimesheetPage.tsx:350-352` prints the API's code in lower case; `:676-684` has no title. Verified in code.
- Cost: C. Size: S.
- Fix: translated reasons, as the ticket queue's bulk result has; a title on the checkbox. Filed: . Fixed: .

### F8. Dates use the browser's language, not the one chosen in Breeze, and screen readers hear an entry's id
- Rule: 4. Mark: Partial.
- Evidence: `toLocaleDateString(undefined, …)` at `components/time/TimesheetPage.tsx:463` and `:581`; labels built from `entry.id` at `:682`, `:744`, `:757`. Verified in code.
- Cost: C. Size: S.
- Fix: `formatDate`; name the ticket and duration in the labels, as the open ticket does (`components/tickets/TicketTimeBilling.tsx:404-413`). Filed: . Fixed: .

### F9. The header is the page's own, and "Work type" stands alone above the days as if it were a table heading
- Rule: 13. Mark: Partial.
- Evidence: `components/time/TimesheetPage.tsx:469-516`, `:570-572`. Verified in code.
- Cost: C. Size: S.
- Fix: `PageHeader`; a label in the row. Filed: . Fixed: .

### F10. When the user list fails to load, the technician picker disappears without a word
- Rule: 15. Mark: Partial.
- Evidence: `components/time/TimesheetPage.tsx:231-239`, `:472`. Verified in code.
- Cost: C. Size: S.
- Fix: a short message with Retry when the failure is not a refusal. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a fault is said with Retry where the choice would be; a refusal still hides the choice.
