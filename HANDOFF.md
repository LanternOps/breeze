# Handoff: tickets, new ticket, ticket import, timesheet

PR: #15509, https://github.com/LanternOps/breeze/pull/15509 (branch `fix/ticket-pages-say-more`, to `main`, `Refs #14942, #14905`). Not merged, no issue closed.

## Findings

| # | Page | Finding | Result | Note |
|---|---|---|---|---|
| 1 | `/tickets/new` | F2: changing the organization clears three fields silently | fixed | asks first and names device, requester and form |
| 2 | `/tickets/import` | F4: organization mapping has no search | fixed | finds by source name or by mapped organization; hidden rows are still saved |
| 3 | `/tickets` | F5: no filter for status, requester, device | fixed in part | status and device: fixed. Requester: needs the API |
| 4 | `/tickets` | F8: rows have no action menu | fixed | by permission and by the state of the ticket |
| 5 | `/tickets` | F9: organization, requester, device are plain text | fixed in part | organization and device open from the row menu. Requester: needs the API |
| 6 | `/tickets` | F10: Archived and the device record draw their own lists | fixed in part | the archive uses the queue's row. Device record: left (`DeviceTicketsTab*` is outside this task) |
| 7 | `/tickets/new` | F1: typed ticket lost on leaving | fixed | asks through `useUnsavedForms` |
| 8 | `/tickets/import` | F1: imported counts do not open the tickets | needs the API | the ticket list takes no import run or migration window |
| 9 | `/tickets/import` | F5: Mappings is lost on reload | fixed | the catalog loads again by itself; leaving with unsaved mappings asks |
| 10 | `/tickets` | F11: two private `timeAgo` helpers | fixed | both removed, `formatLastSeen` |
| 11 | `/tickets/[id]` | F16: canned responses are a hand-made menu | fixed | `ActionMenu` |
| 12 | `/tickets/[id]` | F18: approval dates bypass `formatDateTime` | fixed | |
| 13 | `/tickets/new` | F5: submit disabled without a reason | fixed | `MissingFieldsHint` and the device's own reasons |
| 14 | `/tickets/new` | F6: own device picker | fixed | `DeviceOptionPicker` |
| 15 | `/tickets/new` | F7: hard-coded English | fixed | also inside `DeviceOptionPicker` |
| 16 | `/tickets/import` | F7: Connect disabled without a reason | fixed | |
| 17 | `/tickets/import` | F8: organization names are not links | fixed | `EntityLink` |
| 18 | `/tickets/import` | F9: own number and size formatters | fixed | |
| 19 | `/timesheet` | F9: the label "Work type" stands alone | fixed | each entry says "Work type: …" |
| 20 | `/tickets` | F2: own header; sort is a select | fixed in part | header: `PageHeader`. Sort select: left (the queue is no table, and triage order has no column) |
| 21 | `/tickets/[id]` | F17: requester is plain text; raw links | fixed | link to the organization's contacts; `EntityLink` for device and tickets |

None of the 21 was fixed already.

## Needs the API

- A requester filter on the ticket list, and the requester's contact id on a row of the list.
- A filter for one import run or migration window, so that the counts of a run can open its tickets.

## Left

- The device record's own ticket list (6), and the queue's sort select (20).
- Found by the review, in no finding: text typed in the Connect and Window steps of the import is lost on leaving without a question.

## Look at in a browser

- `/tickets`: a row's menu at 390 px; "Add filter" with Status and Device; status Pending, then the Closed tab (nothing loads, one button removes the status); delete a ticket from its row (focus goes to the next row).
- `/tickets#queue=archived` at 390 px.
- `/tickets/new`: choose a device and a requester, then change the organization; type a subject and click Cancel; press Enter in the device search; use the arrow keys in the device list; a link with a device that is not in the organization.
- `/tickets/import`: Mappings after a reload; search among many organizations; change a mapping and leave; Connect with an empty field; a run report with organization links.
- `/tickets/[id]`: the canned response menu with the keyboard, an approval, "Contacts of …" under the requester.
- `/timesheet`: a day with several work types.
- One other page with the shared device chooser, in another language.

## Review

One in-session reviewer subagent, 12 points: 10 fixed, 1 fixed in part (keyboard in the device list, tested in jsdom only), 1 left (above). Details are in the PR comment.

## Checks

On the final code, after merging `main`:

| Check | Result |
|---|---|
| Vitest: tickets, ticketImport, time, filters, shared, organizations/record, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 326 files, 6,357 passed, 1 todo, 0 failed |
| `npx eslint src` in `apps/web` | clean |
| `pnpm pre-pr` (complete, `astro check` of the web app included) | 59 passed, 0 failed, 0 skipped |
| Docs search for renamed controls | 2 pages changed (`ticketing.mdx`, `ticket-import.mdx`) |
| Migrations | none |

Seen red first, for the missing behaviour:

- `/tickets/new`: 24 failed, 40 passed. Its two language tests were not seen red for that reason.
- `/tickets/import`: 15 failed, 134 passed.
- `/tickets`: 23 failed, 134 passed.
- `/tickets/[id]` and `/timesheet`: 8 failed, 219 passed.
- Fixes after the review: 22 failed, 681 passed against the code before them. Two of the 22 (device target chooser) only had new expected texts and were wrong in the test, not in the product; one failed as a follow-on of the test before it.
- The archive at 390 px was found by eye and has no test of its own (jsdom has no layout).

Browser, with a fake API and the dev server: `/tickets`, the archive and `/tickets/new` at 390, 1024 and 1280 px. No page scrolled sideways and the row menu stayed inside the window.

Refused calls: none.

## Not verified

- Nothing against a real API or a seeded stack.
- `/tickets/import`, `/tickets/[id]` and `/timesheet` were not looked at in a browser.
- The Playwright specs of these pages were not run. None uses a control that was renamed or removed, so none was changed.
- The whole web and API unit suites and the integration suites were left to CI. The contract suites were not run: nothing they read has changed.

## Decisions for the owner

1. The shared device chooser (`filters/DeviceOptionPicker`) now takes its texts from the locale files, with the same English, and its search stays enabled while devices load. Other pages use it too.
2. The status filter offers only the statuses of the open tab, because the list takes a status in place of the tab's own.
3. Organization and device open from the row menu, not from the row's text: an existing test forbids links inside a row.
4. The requester link opens the contacts of the organization, because a contact has no address of its own.
5. A merged ticket's row offers only "Open" and the links.
6. The archive no longer shows a chip for normal priority and open status, as the queue does.
7. Ages over 7 days show as a date.
8. Opening Mappings after a reload starts one preflight by itself when the source has credentials.
9. The target of a mapping stays a plain select; the search narrows the rows.
10. The docs pages for ticketing and ticket import name the new filters, the row menu and the search.

## Release note

Tickets: filter the queue by status and device, act on a ticket from its row, and be asked before a new ticket or unsaved import mappings are lost. The import's organization mapping can be searched.
