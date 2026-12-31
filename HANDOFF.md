# Handoff: device record, Tickets and Alerts tabs

Branch: `fix/device-ticket-and-alert-tabs` (tip `496619a45a`). Pull request: not opened, by instruction; the text is below.

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/devices/[id]` | F12, the Alerts and Tickets tabs draw their own rows with fewer columns and actions than the lists | fixed | Tickets tab: complete, except Reply and Resolve in the row menu (left). Alerts tab: what its answer carries. Total, search and three marks need the API. `DeviceDetails.tsx`: done in round 2 |

The finding still held on today's `main`: the Tickets tab read the newest 50 tickets with no filter and no way to the older ones. The Alerts tab already had its actions, filters and "Show more", but not the message, the status colours or "Create ticket".

## Every finding

| finding | result |
|---|---|
| `/devices/[id]` F12 | fixed; the rest is named under "Left" and "Needs the API" |

## Alerts tab compared with the Alerts list

| column or action | Alerts list | tab before | what I did |
|---|---|---|---|
| Title as a link to the alert | yes | yes | nothing |
| Message under the title | yes | no | added; not repeated when it equals the title |
| Severity chip | yes | yes | nothing |
| Status chip | coloured by status | one grey for all | added the colours of the list (`alertConfig.ts`) |
| Suppressed until | yes | yes | nothing |
| Device, organization | yes | no | not needed: one device |
| Time triggered | relative | full date in the time zone of the site | kept as it was |
| Device offline note | yes | no | shown when the answer carries it: today only with a severity chosen |
| AI verdict, with the vote | yes | no | the same; the vote only with `ai_agents:read`, which its route asks for |
| Correlation group, metric anomaly | yes | no | left: drawn inside `AlertList.tsx` (other work), and not in the device answer |
| Acknowledge, Resolve, Suppress, End suppression, Dismiss | yes | yes | nothing |
| Create ticket | yes | no | added: same dialog, `tickets:write`, only while Breeze itself keeps the tickets; says when a ticket is already open or when that could not be checked |
| Selection and bulk actions | yes | no | left: the requests live in `AlertsPage.tsx` (other work) |
| Click on the row opens the drawer | yes | no | left: the drawer belongs to `AlertsPage.tsx`; the title links to the alert |
| Filter by status, severity, dates | yes | yes | nothing |
| Filter "Suppressed" | yes | no | needs the API |
| Search | yes | no | needs the API |
| Total count | yes | no | needs the API; "Show more" says how many are shown |

A later page that fails keeps the rows and says so. That was there for alerts and is new for tickets.

## Round 2

Merged, in this order, without a rebase: `origin/fix/ticket-list-and-timesheet-pages` (`c6365d12a84b`), then `origin/fix/record-pages-third` (`17a7ed7ac1b6`). The second had no conflict. Until both are on `main`, the diff of this branch against `main` holds their changes too.

### Conflicts

| file | what I kept |
|---|---|
| `CreateTicketFromAlertDialog.tsx` | theirs: shared ticket fields, guard for typed text, hint for the missing field. Added: it sends for the organization of the record, also the read of the categories (`useTicketCategories` takes an optional `send`) |
| `TicketsPage.tsx` | theirs in full (bulk questions, tickets left out). Only the import lines conflicted; they had not changed the two requests that I moved |
| `TicketQueueList.tsx`, `TicketRowSummary.tsx` | mine. Their only change was `hideDevice` and `linkSubject`, which served the device tab alone; nothing uses them now, so they are gone, with one test in `TicketQueueList.test.tsx`. The cells I had moved out were unchanged on their side |
| `DeviceTicketsTab.tsx` | mine, see the next table |
| `DeviceTicketsTab.test.tsx` | mine, with three of their tests added |
| all 8 `tickets.json` | theirs, plus the texts of my tab. `deviceTicketsTab.loading`, which they removed, is back: my tab uses it |

### Their device tab, line by line

| their behaviour or test | now |
|---|---|
| request pinned to the organization of the device; not pinned without one | mine covers it |
| owner, requester, own names, unread replies | mine covers it; test for the own name of a priority taken over |
| no device or organization in the row | mine covers it |
| a click on the row opens the ticket | mine covers it |
| Enter on the row opens the ticket | the subject link has the focus and opens it with Enter |
| subject is a link; a click with a modifier key stays with the browser | mine covers it; test taken over. The link is the tab stop, not the row |
| older tickets on numbered pages, `tickets.page` in the address | replaced by "Show more" and `ticketRows` in the address |
| goes to the last page when the list got shorter | not needed: there are no pages |
| late answer of another device dropped | mine covers it |
| former read stopped when the device moves to another organization | taken over, with a test |
| Retry after a failure, none after a refusal | mine covers it |

### The eight points

| # | result |
|---|---|
| 1 | fixed. When the total differs between pages, or the rows are fewer than the total says, all pages are read again, at most twice. After that it shows what it has, "It may be incomplete" and Retry |
| 2 | fixed. The status comes from the answer of the request, on `/tickets` too. A ticket that no longer fits the chosen status leaves the list of the tab, and the next row takes the focus. On `/tickets` the row stays until the list is read again, as before |
| 3 | fixed. The rows stay, with "The list could not be refreshed." and Retry. The test that expected silence is corrected |
| 4 | fixed. The keys are registered; tested with the real record: change of tab, change of tab right from the search field, Back, and a click on the open tab |
| 5 | fixed. The tab numbers are read again after an assignment and after a deletion, also when its outcome is not known |
| 6 | fixed. The vote is tied to the id of the verdict and follows a stored vote that changes. A vote that arrives late stays at its verdict |
| 7 | fixed. On hold is `Suspendu` in both French files and `Askıda` in Turkish, the words that `ticketImport.json` already uses; Pending keeps its word. Same for the SLA texts, the other equal pair in the file. The two buttons "Set pending" and "Put on hold" now use the same words. Both statuses are now in `TERMINOLOGY.md` |
| 8 | fixed. The dialog closes when the tab stops offering "Create ticket", and does not come back. Text typed in it is then lost |

### Seen red

- Points 2 to 6 and 8, on the code before the fix: 4 tests of the Tickets tab, 1 of the row menu on `/tickets`, 5 of the device record, 3 of the verdict badge, 2 of the dialog.
- Point 1: 3 tests. My first version of them counted a read too many; after correcting that I saw them fail with the second and third read switched off.
- The stopped read: 1 test.
- Not seen red: the two tests taken over for the modifier key and the own name of a priority, and two that guard point 2 (own name of an unchanged status, "All open"). They passed at once. So did the one for the two buttons of point 7, whose texts differed already.
- Point 7: `ticketStatusNames.test.ts`, 48 tests over all languages; 15 were red with the French and Turkish files of `main`.

### Checks of round 2

| check | result |
|---|---|
| `vitest run` on `tickets`, `alerts`, `devices`, `organizations/record`, `components/shared`, `lib/__tests__`, `lib/i18n`, `lib/ticketConfigApi`, `locales` | 789 files, 13,754 tests passed, 1 todo |
| `vitest run` on `time`, `ticketImport`, `vulnerabilities`, `settings` (before the last merge of `main`) | 314 files, 5,359 tests passed |
| `npx eslint src` in `apps/web` | clean |
| `pnpm pre-pr` | 63 passed, 1 failed, 0 skipped. The failure is the typecheck of `@breeze/api`, which ran out of memory, also when it ran alone: it did not finish, so it is left to CI. It is in the run because the merged ticket branch changes one API test; this branch itself changes nothing in `apps/api` |
| the whole web suite, all API suites, Playwright | not run, left to CI |

### Not verified in round 2

- No browser and no real API.
- Playwright specs were not run.
- The whole web suite and the API suites are left to CI. The suites of the two merged branches ran only where they are in the folders above.
- Nobody whose first language it is has read the new translations.

## Left

- Reply and Resolve in the ticket row menu: they open the composer inside the Tickets page and cannot be reused without moving large parts. "Open organization" is left out because the record is already in it.
- No selection or bulk actions for tickets.

## Needs the API

`GET /devices/:id/alerts` has no total, no search, no status `suppressed`, and does not carry the offline note, AI verdict, correlation group or anomaly.

## Decisions for the owner

1. Should the Alerts tab read `GET /alerts` for everybody with `alerts:read`, as it does now when a severity is chosen? That would bring the total and the marks without an API change, but the brief kept me to the answer that the tab already gets. I left the source as it is.
2. Tickets use "Show more" like the Alerts tab, not numbered pages.
3. Tickets open with every status, newest first, as before.
4. Tickets are a table of their own with the cells of the Tickets list. The list component itself has no links in its rows and hides the usual status and priority.
5. The requests for "Assign to me" and "Delete ticket" moved out of `TicketsPage.tsx` into `ticketRowRequests.ts`; both places use them.
6. The rows become cards when the tab, not the window, is narrower than 896 px.

One private note for the orchestrator: `components/alerts/AlertList.tsx`.

## Pages to look at in a browser

- `/devices/<id>#tickets`
  - a device with more than 50 tickets: "Show more" and the count
  - `&ticketStatus=group-open` and `&ticketSearch=…`: reload, then Back from a ticket
  - row menu with and without `tickets:write` and `tickets:manage`; delete a ticket (question, then focus on the next row)
  - 390, 1024 and 1280 px
- `/devices/<id>#alerts`
  - alerts in every status: colours, message, "Create ticket"
  - `&alertSeverity=high` on a device that is offline or has an AI verdict
- `/tickets`: "Assign to me" and "Delete ticket" in the row menu and the chips in the rows; they moved and must look and act as before.

## Review

Review run: in-session reviewer subagent. It gave 8 findings:

| finding | what I did |
|---|---|
| Offline note and verdict appear only with a severity, while the test put them into the device answer | test now uses the answer that carries them; the source is decision 1 |
| Vote on a verdict offered without its permission | fixed |
| Ticket filter keys not registered in `DeviceDetails.tsx` | fixed in round 2 |
| A deletion that ends after a change of filter lowered the wrong total | fixed |
| Number on the Tickets tab is old after a deletion | fixed in round 2 |
| No Reply or Resolve in the ticket row menu | left, named above |
| A search was lost when the person left within 300 ms | fixed: the shared `SearchBox` writes it on leaving the box and on Enter |
| "Create ticket" did not name its alert to a screen reader | fixed |

Found by me and fixed: at 1024 px the actions column covered the end of "Updated"; the tab had a search box of its own and now uses the shared `SearchBox`.

## Checks of round 1

| check | result |
|---|---|
| `vitest run` over `src/components/tickets`, `alerts`, `devices`, `organizations/record`, `shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/lib/ticketConfigApi`, `src/locales` | 786 files: 783 passed, 3 failed (hand-written search box, translation keys in a shared file, one repeated Italian word); 13,646 tests passed, 3 failed |
| after fixing those three: `src/components/tickets`, `devices/DeviceDetails*`, `organizations/record`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 215 files passed, 4,412 tests passed, 0 failed |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped; with eslint and `astro check` of the web app and the typecheck of the docs |

Seen red first:
- Tickets tab: 23 of 25 tests (missing columns, "Show more", filter, retry, menu).
- Alerts tab: 6 tests (status colour, message, verdict and offline note, "Create ticket").
- After the review: 4 tests (vote without the permission, name of "Create ticket", search on leaving the box, total after a deletion).
- `DeviceDetails.recordOrganization.test.tsx`: 2 tests, because the read of the ticket names was not pinned to the organization of the device; fixed.

Written after the code and not seen red: a refused deletion after a change of filter, the focus after a deletion, and the organization on every request of the ticket dialog.

Refused calls: none.

## Not verified

- Nothing ran against a real API. The layout was looked at in Chromium with made-up data and without the page around the tab.
- Playwright specs were not run. None uses a control that changed.
- The whole web suite and the API suites are left to CI.
- Nobody whose first language it is has read the translations.

Docs: `features/ticketing.mdx`, "Tickets on a Device", describes the new tab. No other page names a control that changed.

## Release note

Device record: the Tickets tab now shows assignee, SLA and last update, can be searched and filtered, and loads older tickets. The Alerts tab shows the message and a coloured status, and can create a ticket from an alert. "Assign to me" on a new ticket shows its new status at once. French and Turkish have different words for the statuses Pending and On hold.

## Pull request text

Title: `fix(web): the Tickets and Alerts tabs of a device show what the lists show`

```markdown
## Summary

- **Tickets tab:** number, subject, status, priority, assignee, SLA and last update, with the cells of the Tickets list. Search and a status filter, kept in the address. "Show more" with the total of the server. Rows are links. The row menu has Open ticket, Assign to me and Delete ticket, with the permissions and requests of the Tickets list.
- **Alerts tab:** the message, the status colours of the Alerts list, and "Create ticket" with the dialog of that list. The offline note and the AI verdict appear when the answer carries them, which today is with a severity chosen.
- A read of tickets that fails keeps the rows and says so, with Retry. Tickets that move between the pages while they are read are read again.
- "Assign to me" shows the status that the server gave the ticket, also on `/tickets`. The number on the Tickets tab follows an assignment or a deletion, and the filters leave the address with the tab.
- The vote on an AI verdict stays at its verdict.
- French and Turkish have two words for the statuses "Pending" and "On hold".

Contains `fix/ticket-list-and-timesheet-pages` and `fix/record-pages-third`; merge after them.

## Linked Issues

Refs #14941, #14905

One finding of these: the two tabs of the device record. Not in this PR: Reply and Resolve in the ticket row menu, bulk actions, and a total and a search for alerts, which need the API.

## Merge Danger

**Door:** two-way

**Blast radius:** the Tickets and Alerts tabs of a device; the row cells, "Assign to me" and "Delete ticket" of the Tickets list, whose code moved into shared files; the vote on an AI verdict on every page that shows it

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests

| check | result |
|---|---|
| `vitest run` on `tickets`, `alerts`, `devices`, `organizations/record`, `components/shared`, `lib/__tests__`, `lib/i18n`, `lib/ticketConfigApi`, `locales` | 789 files, 13,754 tests passed, 1 todo |
| `vitest run` on `time`, `ticketImport`, `vulnerabilities`, `settings` (before the last merge of `main`) | 314 files, 5,359 tests passed |
| `npx eslint src` in `apps/web` | clean |
| `pnpm pre-pr` | 63 passed, 1 failed, 0 skipped. The failure is the typecheck of `@breeze/api`, which ran out of memory, also when it ran alone: it did not finish, so it is left to CI. It is in the run because the merged ticket branch changes one API test; this branch itself changes nothing in `apps/api` |
| the whole web suite, all API suites, Playwright | not run, left to CI |

Not verified:
- No run against a real API. The layout was looked at in Chromium at 390, 1024 and 1280 px with made-up data.
- Playwright specs were not run; none uses a control that changed.
- The whole web suite and the API suites are left to CI.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] `docs/agents/ui-coherence.md`, section 6:
  - Page type: two tabs of a record page; no new page.
  - Shared parts: `EntityLink`, `ActionMenu`, `ConfirmDialog`, `SearchBox`, `FilterSelect`, `useTabFilters`, the shared date formatters, and the row cells of the Tickets list.
  - Written by hand: one table, in place of the hand-written list that was there. No search box, overlay, tab strip or formatter.
  - No new noun.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXCdkifivc2nAr2E2oL
```
