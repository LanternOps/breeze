# Handoff: tickets, import and timesheet

PR: #15657, https://github.com/LanternOps/breeze/pull/15657 (branch `fix/ticket-list-and-timesheet-pages`, base `main`, `Refs #14942, #14905`). Not merged, no issue closed.

## Round 2

Each of the seven points held and is fixed. The tests named here failed first.

| # | point | result | where | test |
|---|---|---|---|---|
| 1 | Approve can approve something else than what was read | fixed, as far as the web can | `timesheetShared.tsx` (`stillAsRead`, `useApproveEntries`), for both tabs. The chosen entries are read again just before the request; those that were changed, approved or deleted are left out and named (up to five by name, the rest as a number). If they cannot be read, nothing is approved. A new read also takes a tick away when its entry now says something else. | `TimesheetPage.unapproved.test.tsx`: "approves only what is still as it was read", "sends nothing when every chosen entry changed", "a tick goes when a new read shows another content"; `TimesheetPage.test.tsx`: "leaves out of an approval what changed" |
| 2 | The next page while it loads | fixed | `UnapprovedEntries.tsx`: only the number and the pager stay while a page is read. Ticks end with the page or technician. | same file: "while another page is read, no row of the former one is there", "going back to a page or a technician brings no old tick back" |
| 3 | The two tabs share the technician | fixed | `UnapprovedEntries.tsx` uses `unapproved.tech`; `tech` stays with the week. `TimesheetPage.tsx` keeps the other tab's keys. **Open in week** and Back ask before an open edit goes. | same file: "a technician chosen here leaves the week, its technician and the draft as they were", "Open in week asks before the draft goes" |
| 4 | Delete with "Show merged" | fixed for what the page knows | `TicketsPage.tsx` (`askBulkDelete`): merged tickets are left out; the question and the result give their number and the reason. | `TicketsPage.pages.test.tsx`: "merged tickets are left out of a deletion", "only merged tickets: nothing is deleted" |
| 5 | Tickets of a device | fixed | `DeviceTicketsTab.tsx`: keyed by organization and device, the read is stopped on a change, page in `tickets.page`. `TicketQueueList.tsx` has `linkSubject`, off by default, so `/tickets` is unchanged. | `DeviceTicketsTab.test.tsx`: "the page is in the address", "a device that moved to another organization", "the subject is a link"; `TicketQueueList.test.tsx`: "is text ... unless the host asks for a link" (a guard; its first half held before) |
| 6 | Open to Open counts as updated | fixed | `TicketsPage.tsx` (`applyBulk`): tickets that have the value are neither counted nor sent; the question and the result say how many. A status of the team's own under the same core status counts as different. `ticketing.mdx` corrected. | `TicketsPage.pages.test.tsx`: "those that have the value already are not counted or sent" (status, assign, unassign), "sends nothing when every ticket has the value already" |
| 7 | The link after an import | fixed | `MigrationWindows.tsx`: offered only when the organization record has its Tickets tab in the present service management mode; it includes merged tickets, and a line says what it shows. `ticket-import.mdx` corrected. | `MigrationWindows.test.tsx`: "service management ...: the link is there only when the tab is", "says which tickets the link shows", "open from its row, in every status" |

The whole request of the three create forms is tested in `CreateTicketPage.test.tsx`, `CreateTicketFromAlertDialog.test.tsx` and `CreateVulnTicketModal.test.tsx` ("the whole request: ..."). These passed at once: they fix the present behaviour. Only the page sends an organization, a device and a contact. The alert dialog names its alert in the address, the vulnerability dialog sends the ids of its findings and has no category field. None of the three sends a source; the server sets it. The vulnerability dialog shares the fields, not the builder: its route takes `title` and `note`.

`main` was merged at the end, one commit, without a conflict.

## Findings of round 1

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/tickets` | F2 own header; sort is a select | header: was fixed already; sort: left | `TicketsPage.tsx` draws `PageHeader` (#15509). The queue is a keyboard listbox of two-line rows without columns, so there is no head to put `SortableTh` in. See decision 1. |
| 2 | `/tickets` | F5 no filter for status, requester or device | status, device: was fixed already; requester: needs the API | Both filters are in `ticketFilterCatalog.ts` and sent by `ticketFilterQuery.ts` (#15509). |
| 3 | `/tickets` | F7 no bulk priority, category or type | needs the API; the question and the result: fixed | Every bulk change now asks with the number of tickets and the new value. The result names in words why tickets were not changed. |
| 4 | `/tickets` | F9 organization, requester and device are plain text | organization, device: was fixed already; requester: needs the API | The row menu in `TicketsPage.tsx` (`rowActions`) opens both records. Links inside a row stay out on purpose (#9564). |
| 5 | `/tickets` | F10 Archived and the device record draw their own lists | Archived: was fixed already; device record: fixed | `TicketArchivedList.tsx` uses `TicketRowSummary`. `DeviceTicketsTab.tsx` now draws `TicketQueueList`, with pages in place of "the newest 50". |
| 6 | `/tickets/new` | F3 four different create forms | fixed for three; chat dialog left: other work | `tickets/ticketDraft.tsx` holds the shared fields, category choices and request builder. The page and the alert dialog use all of it, the vulnerability dialog the fields. |
| 7 | `/tickets/import` | F1 imported counts do not open the tickets | fixed in part; exact counts: needs the API | "Imported tickets of <organization>" opens them on the organization's Tickets tab, in every status. |
| 8 | `/timesheet` | F4 no filter for unapproved entries, no view across technicians | fixed | New tab **Not approved**. All technicians for people who may approve; everybody else sees their own. |

## Needs the API

- Round 2, point 1: `POST /time-entries/bulk-approve` takes ids only. Between the read and the request an entry can still change. It needs a condition for each entry (a version or the time of its last change) and a skip reason for one that differs. A read of entries by their ids would also replace the search by start time.
- Round 2, point 4: a ticket that somebody else merged after the list was read is not known as merged here. The bulk deletion needs to skip it with `TICKET_MERGED`, as the other bulk actions do.
- Round 2, point 6: a ticket that somebody else changed after the list was read is judged by its old value here. The server could count a change to the same value as unchanged.

- F7: `POST /tickets/bulk` takes `assign`, `status` and `delete` only. It needs priority, category and type.
- F5: `GET /tickets` has no requester filter.
- F9: its rows carry the requester's name but no contact id, so there is nothing to link to.
- F1: `GET /tickets` can ask for imported tickets, but not for those of one migration window or one run. A count of a window therefore has no list with exactly its rows. The new link stands beside the count and does not claim to match it.

## Decisions for the owner

- Round 2: `apps/api/src/data/docsIndex.json` is built from the docs, and other pull requests build it again when they change a page. This one changes two pages but nothing in `apps/api`, so the index still has their former text. `scripts/build-docs-index.ts` brings it up to date. No check asks for it.
- Round 2: when every chosen ticket has the value already, nothing is sent and the selection stays, so that another value can be chosen.
- Round 2: withdrawing an approval in the week does not read the entries again; only approving does.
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
- Round 2, `/timesheet`: tick an entry in **Not approved**, change it in a second window, then approve: the message names it. Start an edit in the week, open **Not approved**, press **Open in week** on an entry of another week: it asks.
- Round 2, `/tickets`: tick an Open and a Pending ticket and set Open; with **Show merged**, tick a merged and another ticket and press Delete.
- Round 2, a device's **Tickets** tab: height of the rows with the linked subject; page 2, then reload.
- Round 2, `/tickets/import`: the line under **Per organization**, and no links with service management off.
- The toolbar of the week now stands under the tabs, not in the page header. Look at it at 390, 1024 and 1280 px.

## Behaviour to know about

- In the device's Tickets tab the subject is a link (new tab, copy address). It is no tab stop of its own; Enter on the row opens the ticket.
- With an edit open in the week, leaving the timesheet asks first. The arrows and the technician choice of the week itself still close an edit without a question, as on `main`; that was left as it is.
- One test under `components/devices/` was changed: `DeviceDetails.recordOrganization.test.tsx` lists `/ticket-config` among the reads that belong to the partner and name no organization.

## Review summary

Review run: in-session reviewer subagent. Seven findings, all read in the code.

- Fixed: the unapproved list was narrowed to the organization in the header without saying so; changing the timesheet tab dropped typed text; a late refusal for the week could rewrite the address of the other tab; the technician choice could be set but not shown; the page number outlived a change of organization (no longer possible, the list has no organization); a skeleton that could stay when rows and total disagree.
- Accepted then, fixed in round 2: the rows of the device tab were no longer links.

Round 2 had no further reviewer subagent: it answers an independent review.

## Checks

Run on the final code of this branch:

- `npx vitest run` in `apps/web` over `components/{tickets,ticketImport,time,alerts,vulnerabilities,shared}`, `components/devices/DeviceDetails*`, `components/devices/pageFilterFieldLabels.test.tsx`, `components/organizations/record`, `src/lib/__tests__`, `src/lib/i18n` and `src/locales`: 436 files, 7627 passed, 1 todo
- `npx vitest run` in `apps/api` over the 11 contract files that read the web app or the docs: 206 passed
- `npx eslint src` in `apps/web`: clean
- `pnpm pre-pr` (includes `astro check` for web and docs): 61 passed, 0 failed, 0 skipped

After that, one more commit of `main` was merged (no conflict, no file in common). Run again on the result: the timesheet, import, device tab and bulk suites, `pageFilterFieldLabels.test.tsx` and the two dialogs that commit changed (27 files, 755 passed), and `src/lib/__tests__`, `src/lib/i18n` and `src/locales` (107 files, 1859 passed, 1 todo). `pnpm pre-pr` was not run again.

Seen red first in round 2: 18 new or changed tests against the code of round 1, then six more (five for the import link, one for the approval in the week) with their fix taken out.

Seen red first in round 1: the bulk question, its cancel and the skip reasons; the device tab (rows, pages, late answer, refusal); the alert and vulnerability dialogs (discard question, missing field, category names); the import link; the whole Not approved view; and after the review the four tests for its first, second, third and fourth finding. Three guard tests also failed on the way and were met: `DeviceDetails.recordOrganization`, `no-bare-hash-anchor` and `humanizedKeyRegression` (one entry for a removed key taken out of its baseline).

## Not verified

- No page was opened in a browser; widths were read in the code only.
- The whole web suite, the rest of the API suite and the integration suites were not run; they are left to CI.
- Playwright was not run. No spec uses a control that changed.
- The translations were written here and not read by a native speaker.

## Refused calls

None. The comment `@strix-security review` was sent with that text only, but GitHub shows it with a generated footer that was added on the way. If the review did not start, post the line again by hand.

This branch has more than one commit; each changes only this file.

## Release note

Tickets: bulk changes ask first and say why a ticket was not changed; a device's Tickets tab shows the same rows as the queue, with pages; the dialogs that create a ticket no longer drop typed text without asking; the import page opens an organization's imported tickets. Tickets that have the value already, and merged ones in a deletion, are left out. Timesheet: a new **Not approved** tab lists the entries that wait for approval, for admins across all technicians.
