# Handoff: tickets, import and timesheet

PR: #15657, https://github.com/LanternOps/breeze/pull/15657 (branch `fix/ticket-list-and-timesheet-pages`, base `main`, `Refs #14942, #14905`). Not merged, no issue closed.

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/tickets` | F2 own header; sort is a select | header: was fixed already; sort: left | `TicketsPage.tsx` draws `PageHeader` (#15509). The queue is a keyboard listbox of two-line rows without columns, so there is no head to put `SortableTh` in. See decision 1. |
| 2 | `/tickets` | F5 no filter for status, requester or device | status, device: was fixed already; requester: needs the API | Both filters are in `ticketFilterCatalog.ts` and sent by `ticketFilterQuery.ts` (#15509). |
| 3 | `/tickets` | F7 no bulk priority, category or type | needs the API; the question and the result: fixed | Every bulk change now asks with the number of tickets and the new value. The result names in words why tickets were not changed. |
| 4 | `/tickets` | F9 organization, requester and device are plain text | organization, device: was fixed already; requester: needs the API | The row menu in `TicketsPage.tsx` (`rowActions`) opens both records. Links inside a row stay out on purpose (#9564). |
| 5 | `/tickets` | F10 Archived and the device record draw their own lists | Archived: was fixed already; device record: fixed | `TicketArchivedList.tsx` uses `TicketRowSummary`. `DeviceTicketsTab.tsx` now draws `TicketQueueList`, with pages in place of "the newest 50". |
| 6 | `/tickets/new` | F3 four different create forms | fixed for three; chat dialog left: other work | `tickets/ticketDraft.tsx` holds the shared fields, category choices and request builder. Used by the page, the alert dialog and the vulnerability dialog. |
| 7 | `/tickets/import` | F1 imported counts do not open the tickets | fixed in part; exact counts: needs the API | "Imported tickets of <organization>" opens them on the organization's Tickets tab, in every status. |
| 8 | `/timesheet` | F4 no filter for unapproved entries, no view across technicians | fixed | New tab **Not approved**. All technicians for people who may approve; everybody else sees their own. |

## Needs the API

- F7: `POST /tickets/bulk` takes `assign`, `status` and `delete` only. It needs priority, category and type.
- F5: `GET /tickets` has no requester filter.
- F9: its rows carry the requester's name but no contact id, so there is nothing to link to.
- F1: `GET /tickets` can ask for imported tickets, but not for those of one migration window or one run. A count of a window therefore has no list with exactly its rows. The new link stands beside the count and does not claim to match it.

## Decisions for the owner

1. **Sort of the queue (F2).** Keep the select, or make the queue a table with sortable columns? Recommendation: keep it. The server offers five orders, two of which (triage, recently updated) are no column of a row.
2. **A question before every bulk change.** Ordinary bulk changes were sent without one until now, except closing tickets with open checklist steps. The brief asks for a question, so all of them ask. It costs one more press for each change. Recommendation: keep it for now, and once Undo exists for bulk changes, ask only for close and delete.
3. **The vulnerability dialog** is outside the folders of this task. It was changed because F3 names four forms. The chat dialog should take the same parts when its other work is done.
4. **"Not approved" covers every organization**, whichever is chosen in the header, because the week does the same. Recommendation: keep both alike.

## Look at these in a browser

- `/tickets`: tick two tickets, choose a status or a person, Apply. The question names both. Try J, K, Enter afterwards.
- A device with tickets, tab **Tickets** (more than 50 for the pager).
- `/tickets/new`, and **Create ticket** on an alert and on a vulnerability: type something, press Escape. Clear the subject for the hint beside Create.
- `/tickets/import` with a migration window: **Per organization**, then **Imported tickets of ...**.
- `/timesheet`, tab **Not approved**: as an admin (technician choice, boxes, Approve selected) and as a technician (own entries, no boxes). Open an entry with **Open in week**. Start an edit in the week, change the tab and come back.
- The toolbar of the week now stands under the tabs, not in the page header. Look at it at 390, 1024 and 1280 px.

## Behaviour to know about

- Rows in the device's Tickets tab were links. They are now rows of the queue, so a middle click no longer opens a ticket in a new tab. `/tickets` and the organization record already work this way.
- One test under `components/devices/` was changed: `DeviceDetails.recordOrganization.test.tsx` lists `/ticket-config` among the reads that belong to the partner and name no organization.

## Review summary

Review run: in-session reviewer subagent. Seven findings, all read in the code.

- Fixed: the unapproved list was narrowed to the organization in the header without saying so; changing the timesheet tab dropped typed text; a late refusal for the week could rewrite the address of the other tab; the technician choice could be set but not shown; the page number outlived a change of organization (no longer possible, the list has no organization); a skeleton that could stay when rows and total disagree.
- Accepted: the rows of the device tab are no longer links (above).

## Checks

Run on the final code, after merging `origin/main`:

- `npx vitest run` in `apps/web` over `components/{tickets,ticketImport,time,alerts,vulnerabilities,shared}`, `components/devices/DeviceDetails*`, `components/devices/pageFilterFieldLabels.test.tsx`, `src/lib/__tests__`, `src/lib/i18n` and `src/locales`: 416 files, 7045 passed, 1 todo
- `npx vitest run contract` in `apps/api`: 291 files, 9684 passed, 3 skipped
- `npx eslint src` in `apps/web`: clean
- `pnpm pre-pr` (includes `astro check` for web and docs): 61 passed, 0 failed, 0 skipped

Seen red first: the bulk question, its cancel and the skip reasons; the device tab (rows, pages, late answer, refusal); the alert and vulnerability dialogs (discard question, missing field, category names); the import link; the whole Not approved view; and after the review the four tests for its first, second, third and fourth finding. Three guard tests also failed on the way and were met: `DeviceDetails.recordOrganization`, `no-bare-hash-anchor` and `humanizedKeyRegression` (one entry for a removed key taken out of its baseline).

## Not verified

- No page was opened in a browser; widths were read in the code only.
- The whole web suite, the rest of the API suite and the integration suites were not run; they are left to CI.
- Playwright was not run. No spec uses a control that changed.
- The translations were written here and not read by a native speaker.

## Refused calls

None. The comment `@strix-security review` was sent with that text only, but GitHub shows it with a generated footer that was added on the way. If the review did not start, post the line again by hand.

This branch has two commits, not one: the second adds this note.

## Release note

Tickets: bulk changes ask first and say why a ticket was not changed; a device's Tickets tab shows the same rows as the queue, with pages; the dialogs that create a ticket no longer drop typed text without asking; the import page opens an organization's imported tickets. Timesheet: a new **Not approved** tab lists the entries that wait for approval, for admins across all technicians.
