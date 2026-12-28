# Tickets

Marked in code at: `059e574d53`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/tickets/[id]`](tickets-id.md)<br>`pages/tickets/[id].astro` | `TicketsPage` | Record, inside the queue | done | not run | 18 |
| [`/tickets/import`](tickets-import.md)<br>`pages/tickets/import.astro` | `TicketImportPage` | None of the four | done | not run | 10 |
| [`/tickets`](tickets.md)<br>`pages/tickets/index.astro` | `TicketsPage` | List | done | not run | 18 |
| [`/tickets/new`](tickets-new.md)<br>`pages/tickets/new.astro` | `CreateTicketPage` | Editor | done | not run | 8 |
| [`/timesheet`](timesheet.md)<br>`pages/timesheet.astro` | `TimesheetPage` | List | done | not run | 10 |

## Notes for the reviewer

- One component serves the queue and the open ticket. They keep two page files, because one is a list and the other a record inside it.

## Types

Read from each component at `059e574d53`. They match the types the plan inferred, except `/tickets/import`: it is a workflow of
eight steps without one Save, so it is none of the four.

## Findings by order of work

Size S for a missing state assumes that the state parts of plan wave S1 have landed. They do not exist yet at this commit.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/tickets` F18](tickets.md) | 15 | When organizations fail to load, an inbound email cannot become a ticket and nothing says why | A | S | |
| 2 | [`/tickets/[id]` F2](tickets-id.md) | 15 | When parts fail to load, the ticket says it has no parts | A | S | |
| 3 | [`/tickets/[id]` F3](tickets-id.md) | 15 | When time and billing fail to load, the totals and entries are simply missing | A | S | |
| 4 | [`/tickets/import` F2](tickets-import.md) | 15 | When Breeze's ticket categories fail to load, the mapping step shows an empty choice and no message | A | S | |
| 5 | [`/tickets/import` F3](tickets-import.md) | 15 | When the list of source systems fails to load, Connect can never be pressed and nothing says why | A | S | |
| 6 | [`/timesheet` F1](timesheet.md) | 15 | When another week or technician fails to load, the old entries stay under the new heading with no error | A | S | |
| 7 | [`/tickets` F1](tickets.md) | 13 | The queue stops at 100 tickets without saying so, and has no pages | A | M | |
| 8 | [`/tickets/[id]` F1](tickets-id.md) | 13 | Logged time always ends now, so yesterday's work lands on today's timesheet | A | M | |
| 9 | [`/tickets/[id]` F4](tickets-id.md) | 2 | "Set rate" on a refused invoice opens the technician's own current week, not the entry | A | M | |
| 10 | [`/tickets/[id]` F5](tickets-id.md) | 1, 3 | The device on a ticket offers only Remote in, and its alerts offer nothing | A | M | |
| 11 | [`/timesheet` F2](timesheet.md) | 13 | Time cannot be added from the timesheet | A | M | |
| 12 | [`/tickets` F12](tickets.md) | 9 | Closing tickets in bulk asks nothing, while closing one ticket with open checklist steps does | B | S | |
| 13 | [`/tickets` F13](tickets.md) | 9 | Dismiss on an inbound email runs on one click and cannot be undone on the page | B | S | |
| 14 | [`/tickets/[id]` F6](tickets-id.md) | 9 | Add part and Log time do nothing when a required value is missing | B | S | |
| 15 | [`/tickets/[id]` F7](tickets-id.md) | 9, 14 | A checklist step is deleted on one click; a part and a time entry each ask, in two different ways | B | S | |
| 16 | [`/tickets/[id]` F8](tickets-id.md) | 9 | Without a user list, the assignee control is a name that unassigns the ticket when clicked | B | S | |
| 17 | [`/tickets/[id]` F10](tickets-id.md) | 13 | Time & billing lists five entries and does not say there are more | B | S | |
| 18 | [`/tickets/[id]` F14](tickets-id.md) | 15 | A link by ticket number that fails for a moment says the ticket "is not in this view" | B | S | |
| 19 | [`/tickets/new` F2](tickets-new.md) | 9 | Changing the organization silently clears the device, the requester and the answers of an intake form | B | S | |
| 20 | [`/tickets/new` F4](tickets-new.md) | 15 | When categories, requesters or intake forms fail to load, the form just looks shorter | B | S | |
| 21 | [`/tickets/import` F4](tickets-import.md) | 6 | A source organization without an exact name match is chosen in a plain select with every organization in it | B | S | |
| 22 | [`/tickets/import` F6](tickets-import.md) | 15 | Five failures have no Retry, and a failed refresh of the runs is silent | B | S | |
| 23 | [`/timesheet` F5](timesheet.md) | 5 | Approving a week means ticking every entry | B | S | |
| 24 | [`/timesheet` F6](timesheet.md) | 9 | Edit is offered on an approved entry, but for anyone except an approver it fails on Save | B | S | |
| 25 | [`/tickets` F3](tickets.md) | 12 | A reload loses the search, the priority, the category, the assignee and the queue tab | B | M | |
| 26 | [`/tickets` F4](tickets.md) | 6 | The filter controls are the page's own, not the shared filter bar | B | M | |
| 27 | [`/tickets` F5](tickets.md) | 6 | A technician cannot filter by status, requester or device, although rows show them | B | M | |
| 28 | [`/tickets` F6](tickets.md) | 5 | "Select all" takes only the loaded rows, at most 100, and does not say so | B | M | |
| 29 | [`/tickets` F8](tickets.md) | 3 | A row shows no actions: from the list, reply, note and resolve exist only as keys | B | M | |
| 30 | [`/tickets` F9](tickets.md) | 2 | The organization, requester and device on a row are plain text | B | M | |
| 31 | [`/tickets` F10](tickets.md) | 1 | Archived tickets and a device's tickets are drawn by two other lists with fewer facts | B | M | |
| 32 | [`/tickets/new` F1](tickets-new.md) | 14 | Leaving the form throws away what was typed, without asking | B | M | |
| 33 | [`/tickets/import` F1](tickets-import.md) | 5 | After an import nothing on the page opens the imported tickets | B | M | |
| 34 | [`/tickets/import` F5](tickets-import.md) | 12 | A reload on Mappings asks to run the preflight again and drops unsaved choices | B | M | |
| 35 | [`/timesheet` F3](timesheet.md) | 10 | Entries do not name the organization, or even the ticket's subject | B | M | |
| 36 | [`/tickets` F7](tickets.md) | 5 | Priority, category and type cannot be changed for several tickets at once | B | L | |
| 37 | [`/tickets/new` F3](tickets-new.md) | 8 | A ticket started from an alert, a chat or a vulnerability gets a different form | B | L | |
| 38 | [`/timesheet` F4](timesheet.md) | 6 | There is no filter for what still needs approval, and no view across technicians | B | L | |
| 39 | [`/tickets` F11](tickets.md) | 4 | Ticket age is formatted by two private copies of `timeAgo` | C | S | |
| 40 | [`/tickets` F14](tickets.md) | 9 | Apply in the bulk bar is grey without saying why | C | S | |
| 41 | [`/tickets` F15](tickets.md) | 15 | The empty result of a search has no Clear button, and Clear filters keeps the search | C | S | |
| 42 | [`/tickets` F16](tickets.md) | 15 | With every ticket closed the queue says "No tickets yet"; Archived says it is empty when a filter hides its rows | C | S | |
| 43 | [`/tickets` F17](tickets.md) | 15 | Loading, error and no-permission states are hand-written, and a refusal offers Retry | C | S | |
| 44 | [`/tickets/[id]` F9](tickets-id.md) | 9 | Moving a ticket to another organization gives no confirmation that it moved | C | S | |
| 45 | [`/tickets/[id]` F12](tickets-id.md) | 12 | Below 1024 px the Details tab is not in the link | C | S | |
| 46 | [`/tickets/[id]` F13](tickets-id.md) | 15 | A refusal (403) is shown as "Ticket not found" | C | S | |
| 47 | [`/tickets/[id]` F15](tickets-id.md) | 15 | Smaller failures on the ticket have no Retry, and a failed sign-in check can read "Nobody signed in" | C | S | |
| 48 | [`/tickets/[id]` F16](tickets-id.md) | 14 | Canned responses are a hand-made menu that Escape or a click outside does not close | C | S | |
| 49 | [`/tickets/[id]` F18](tickets-id.md) | 4 | Approval dates use the browser's format, not the one the rest of the ticket uses | C | S | |
| 50 | [`/tickets/new` F5](tickets-new.md) | 9 | Create ticket is grey without saying what is missing | C | S | |
| 51 | [`/tickets/new` F6](tickets-new.md) | 6 | The device is chosen with a search box above a plain select, not with the picker the open ticket uses | C | S | |
| 52 | [`/tickets/new` F7](tickets-new.md) | 4 | Some words on the form are always English | C | S | |
| 53 | [`/tickets/new` F8](tickets-new.md) | 11 | The palette has no "New ticket" | C | S | |
| 54 | [`/tickets/import` F7](tickets-import.md) | 9 | Connect is grey without saying which field is missing | C | S | |
| 55 | [`/tickets/import` F8](tickets-import.md) | 2 | Organizations in the window tables and reports are plain text | C | S | |
| 56 | [`/tickets/import` F9](tickets-import.md) | 4 | Numbers and sizes have their own formatters | C | S | |
| 57 | [`/tickets/import` F10](tickets-import.md) | 11 | The palette does not find the page by "import" | C | S | |
| 58 | [`/timesheet` F7](timesheet.md) | 9 | Skipped entries are explained with code words, and a running entry's checkbox is grey without a reason | C | S | |
| 59 | [`/timesheet` F8](timesheet.md) | 4 | Dates use the browser's language, not the one chosen in Breeze, and screen readers hear an entry's id | C | S | |
| 60 | [`/timesheet` F9](timesheet.md) | 13 | The header is the page's own, and "Work type" stands alone above the days as if it were a table heading | C | S | |
| 61 | [`/timesheet` F10](timesheet.md) | 15 | When the user list fails to load, the technician picker disappears without a word | C | S | |
| 62 | [`/tickets` F2](tickets.md) | 13 | Header and sorting are the page's own: no `PageHeader`, and sorting is a select instead of column headers | C | M | |
| 63 | [`/tickets/[id]` F11](tickets-id.md) | 13 | The record header, and below 1024 px the tab strip, are the ticket's own | C | M | |
| 64 | [`/tickets/[id]` F17](tickets-id.md) | 2 | The requester is plain text, and other records are raw links instead of `EntityLink` | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: the ticket
  part passes in code, not run in the app. `/tickets#site=<id>` lists the tickets on the site's devices, names the site
  in a chip that can be removed, and hides the tab counts that would not match (`apps/web/src/components/tickets/TicketsPage.tsx:315`,
  `apps/web/src/components/tickets/TicketsPage.tsx:389` and `:960-964`). The other parts belong to other areas.
