| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/organizations/[id]` | F20: contacts and documents are tables written by hand | left | Contacts excluded by the brief. Documents not started: size limit reached, see "What is left". |
| 2 | `/organizations` | F13: list drawn by hand instead of `ObjectList` | fixed | Every column sorts both ways, paging, column choice. |
| 3 | `/settings/sites/[id]` | F7: six links on the Overview without a number | left | Not started: size limit reached. Existing endpoints are enough. |
| 4 | `/settings/sites/[id]` | F6: custom fields cannot be reached from the record | left | Not started: size limit reached. See also "Needs the API". |
| 5 | `/organizations` | F14: search, filters and sorting are of this page alone, two filters cannot be combined | fixed | Shared filter bar, filters combine, all in the address. |
| 6 | `/organizations/[id]` | F14: Tickets tab without a filter | left | Search and pages were there already (#15507, `OrgTicketsTab.tsx`). The filter is not started: size limit reached. |
| 7 | `/organizations/[id]` | F19: choices lost on reload | left | Tickets, Contacts, Documents and Activity were fixed already (#15507: `useHashParam` in `OrgTicketsTab.tsx`, `OrgDocumentsTab.tsx`, `activity.*`, contacts). Open: the filters of Billing. |

**Result: 2 fixed, 0 fixed already as a whole, 5 left. One page of three.** The brief says to stop at about 2,500
changed lines without locale files. The organizations list alone is +2,273 / -1,940 lines after round 2 (about half of it is removed code), so
no other finding was added.

## Round 2

| point | about | result | test |
|---|---|---|---|
| 1 | system session: page of a link lost | fixed: the list is drawn once the partner is known | `OrganizationsBoardPage.place.test.tsx`: "a system session opens the page the link names" |
| 2 | `draggable` not covered | test added; the code was right | `OrganizationsBoardPage.place.test.tsx`: "those of the table in the partner's own order, and no phone card", "none while an order is being saved", "none for a person who may not change the order" |
| 3 | phone cards were draggable | fixed: only table rows carry the attribute | `OrganizationsBoardPage.place.test.tsx`: "those of the table … and no phone card" |
| 4 | a restored organization came back with an older answer | fixed: a removal makes a running read void and reads again | `useArchivedOrganizations.test.tsx`: "remove() makes a read that is running void, and reads again"; `OrganizationsBoardPage.place.test.tsx`: "a restored one does not come back …" |
| 5 | "no match" during the wait of a new search | fixed: loading from the first key on | `OrganizationsBoardPage.place.test.tsx`: "a new search does not say 'no match' before the archive was asked" |
| 6 | refused move over a page end | fixed: back to the page and the handle; not for a person who has gone on to something else | `OrganizationsBoardPage.place.test.tsx`: "over the end of a page, goes back …", "does not take a person back who has gone on …" |
| 7 | announcement of a refused move | fixed: "… was not moved: the new order was not saved." When the server has the new order after all (only its answer was lost), "moved" stays | `OrganizationsBoardPage.place.test.tsx`: "says so, and no longer that the organization was moved", "keeps saying that it was moved …" |
| 8 | archived ones passed for complete | fixed: neither Yes nor No, for all four checks | `boardFilterQuery.test.ts`: "a check that never ran …"; `OrganizationsBoardPage.place.test.tsx`: "is not listed as complete: nobody checked it" |
| 9 | "Status is not active" without archived ones | fixed: they are included (and read) for every "is not" that does not name "archived" | `boardFilterQuery.test.ts`: "asks for the archive when a condition takes archived organizations in"; `OrganizationsBoardPage.place.test.tsx`: "is among those whose status is not 'active'" |
| 10 | `#sort=foo.asc` | fixed: only keys of real columns count | `OrganizationsBoardPage.place.test.tsx`: "a sorting by a column that does not exist gives way …" |
| 11 | remembered sorting by a lost column | fixed in the shared list: the default stands in; the remembered one stays saved and applies again once it can be used | `ObjectList.test.tsx`: "a saved sort the host cannot use gives way to the default one, and applies again once usable", "a chosen sort stays when the saved one can be used again" |
| 12 | mark for the drop stayed | fixed: it goes when the pointer leaves the rows | `OrganizationsBoardPage.place.test.tsx`: "the mark for the drop goes when the pointer leaves the rows" |
| 13 | page, filter and search lost on a switch | fixed with `keepHashAcrossOrgSwitch`, for "Work here" and for the header | `OrganizationsBoardPage.place.test.tsx`: "'Work here' and the switch in the header keep page, filter and search" |
| 14 | dragging only within a page not said | fixed: footer, hint for screen readers (8 locales) and `organizations-and-sites.mdx` | `OrganizationsBoardPage.place.test.tsx`: "the page says how to move an organization over the end of a page" |
| 15 | e2e looked for new organizations without a search | fixed: the integrations step searches for them. The first step did already | spec changed, **not run**, not seen red |
| 16 | behaviour without a test | tests added for all nine. Equal ticket numbers are ordered by name again, both ways; so are equal values of every other column. That one was a code change, the others were right | `OrganizationsBoardPage.place.test.tsx`: groups "rows", "the address" and "archived organizations" |

All points hold; none was left.

**Seen red.** Points 1, 3 to 14 and the ticket order of 16: red on the code before the fix. Points 2 and the rest of 16 describe
behaviour that was right already, so all of it was broken on purpose in the code, in two runs: the 11 tests that name it went red, and no other.
The tests "keeps saying that it was moved", "does not take a person back", "none for a person who may not change the order" and "a chosen sort stays" guard the limits of a fix and
were green before it.

**Browser** (Chromium, made-up data, 62 organizations): `#sort=foo.asc` gives the partner's order with 50 rows that can be dragged; a refused
move of the last row of page 1 comes back to page 1 with the focus on its handle and the new announcement; "Work here" keeps page and
search; no phone card can be dragged, and a click on one opens the record. Not tried in a browser: the system session, the
archive points (4, 5, 8, 9), the mark for the drop, and the switch in the header (same function as "Work here").

**Checks on the last code:**

| check | result |
|---|---|
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped |
| `src/components/organizations/record` + `src/components/sites` | 667 passed (35 files) |
| `src/components/organizations/*.test.tsx` + `src/components/shared/filter` + `states` | 322 passed (25 files) |
| `src/components/organizations/board` | 236 passed (21 files) |
| `src/components/shared/list` + `src/components/devices/list` | 1,249 passed (51 files) |
| tests of the other pages that use the shared list | 1,184 passed (44 files) |
| `src/lib/__tests__` | 866 passed, 1 todo (54 files) |
| `src/lib/i18n`, `src/locales`, `orgReadiness`, `orgSwitch` | 1,079 passed (56 files) |

`origin/main` had not moved, so there was nothing to merge. The review of round 1 was not repeated for this round.

**Decisions for the owner, new:**

1. "Status is not …" now reads and shows archived organizations too, unless the filter names "archived" among those left out. The alternative was a note.
2. Point 11 changes the shared list, so the device list has it too: when its remembered sorting cannot be used, its default sorting applies.

## Pull request

#15578, https://github.com/LanternOps/breeze/pull/15578

Branch `fix/organization-and-site-lists-keep-their-place`.

## Look at this in a browser

Only `/organizations`:

1. Plain, with more than 50 organizations: drag handles in the first column, pager below.
2. Click "Open tickets" twice: most first, no handles. Click "Order": the partner's order and the handles are back.
3. Chips "Setup incomplete" and "Trial" together, then reload: both still on.
4. Columns: hide "Setup", show "Status", reload.
5. `/organizations#lens=both&filter=archived` (former link): the archived organizations, muted, with the purge countdown.
6. `/organizations#<id of an organization on page 2>`: page 2 opens, the row is marked for a moment.
7. A user without full partner access: no handles.
8. 390 px: cards, "Filters" and "Columns" buttons, row menu on each card.

## What the organizations list could do before, checked at the end

"T" = a test covers it, "B" = also seen in a browser with made-up data.

| feature | now |
|---|---|
| name opens the record; whole row opens it; controls in the row do not | T |
| Arrow keys, Home and End move between rows | T |
| status pill only when not active; "Workspace" marker | T, B |
| device and site counts as links; plain text without the permission; no number when it is not known | T, B |
| Setup and Account chips with repair links | T, B |
| Integration badges, only for a person who may see them | T, B |
| open, awaiting and SLA tickets with a link | T, B |
| placeholder while the check runs, "Unavailable" when it failed, Retry | T |
| columns and filters that a person has no figures for are not offered | T |
| lens Setup / Account / Both | replaced by the column choice |
| figures above the list, "12+" while some are not checked, connector repair lines | T, B (plain figures) |
| filter chips with counts | T, B; the counts are now of what the chip would leave beside the other choices |
| search over name, contact and email | T |
| sort by name and by tickets | T; now every column, both ways |
| partner order by dragging and by arrow keys, announced, busy while saving, rolled back when refused | T, B (dragging) |
| archived organizations: badge, countdown, search on the server, note when there are more, restore | T, B (list) |
| "could not be checked" notice with Retry; loading instead of "nothing matches" while the check runs | T |
| empty state with Add; error with retry; access denied | T |
| partner choice in a system session | T |
| row menu: record, contact, new ticket, work here, settings, archive, merge, restore | T; entries are commands now, see decisions |
| merge notice, add dialog with the new row marked, bulk import | T |
| footer with totals and the hint about the order | T |
| phone cards | T, B; the cards show the chosen columns instead of one "Still needed" list |

## What is left, with what was found out

- **Documents (1):** put the table of `OrgDocumentsTab.tsx` on a static `ObjectList` with `hashPrefix="documents"` and `rowSelection={false}`; the form and `useDocumentQuestion` stay.
- **Site numbers (3):** `pagination.total` of `/tickets?statusGroup=open&siteId=…&limit=1`, `/network/baselines`, `/network/changes?acknowledged=false`, `/software-inventory`; the length of `/monitoring/assets` and of `/monitoring/printers` (which also says when it is cut off). The ticket link should name the open queue, so that number and list agree.
- **Custom fields (4):** a link as on the Overview of the organization record (`orgCustomFields`, `switchToOrgFirst`), with `devices:read`.
- **Tickets filter (6):** `ticketFilterSupports`, `ticketListQuery` and `TicketFilterBar` of the tickets page can be reused.
- **Billing (7):** `ContractsList`, `InvoicesPage` and `QuotesPage` with `lockedOrgId` need prefixed keys in the address.

## Review

Review run: in-session reviewer subagent. It reported seven faults, all by reading. Six were fixed, each with a test seen red first: the handles went away after "Reset to defaults" (fault in the shared list: the address lost the sorting); a restored organization was listed twice in a system session; a named organization could be on another page than the one shown; an archived organization was in neither set of a combined filter; a named organization was forgotten when the first read failed; rows still on their way made the list look complete and took the page out of the address. The seventh was accepted as decisions 1 and 3 below: menu entries are commands instead of links, and a remembered lens or sorting is not taken over. It found no missing permission or tenant check.

## Checks (round 1)

| check | result |
|---|---|
| `pnpm pre-pr` (contracts, lint, type check of web and docs with `astro check`) | 61 passed, 0 failed, 0 skipped |
| `src/components/organizations` + `src/lib/orgReadiness` | 911 passed (48 files) |
| `src/components/sites` | 145 passed (15 files) |
| `src/components/shared/list` | 409 passed (19 files) |
| the rest of `src/components/shared` | 1,120 passed (85 files) |
| `src/lib/__tests__` | 866 passed, 1 todo (54 files) |
| `src/lib/i18n` + `src/locales` | 990 passed (53 files) |
| tests of the other pages that use the shared list | 1,184 passed (44 files) |

## Seen red first

- `OrganizationsBoardPage.list.test.tsx`: all 20 first tests failed on the old page. Some of them failed on the new row ids first, which also only says that the shared list was not there.
- `useRovingRows.test.tsx`: "a row removed behind an open dialog does not take focus out of the dialog".
- `OrganizationsBoardPage.permissions.test.tsx`: two of the three cases about changing the order.
- After the review, 8 tests, each red before its fix: order after a column reset (page and shared list), named organization with another page size, after a failed first read, and in a system session sorted by name; live rows shown as the whole answer while the archive is read; an archived organization moving to the archived rows; a restored one listed once. The test for a later page in the address was red as well, first with a wrong page number caused by the same fault.
- Written after the code, so not seen red: `boardFilterQuery.test.ts` and the three tests under "what a row says".

## Refused calls

None.

## Not verified

- No run against the real API. The browser check used a local stand-in for the API with made-up data, in Chromium only.
- The Playwright specs `organizations-board.spec.ts` and `organization-record.spec.ts` were adapted and not run.
- The whole web suite and the API suites were left to CI. Nothing in `apps/api` or `packages/` changed.
- Dark mode and languages other than English were not looked at in a browser.

## Decisions for the owner

1. The lens is gone; the column choice does its work and is remembered per user. A lens or sorting that a browser had remembered is not taken over.
2. Dragging works within a page. With up to 200 rows per page that is seldom in the way; the arrow keys on the handle go over the end of a page.
3. The entries of the row menu are commands, not links: no "open in a new tab" from the menu. The name in the row is still a link. The shared list has no link entries.
4. `#<id>` leaves the address once the row was shown, because the list keeps its own state there.
5. "Archived" is a status in the filter, so it can stand beside others.
6. A filter chip says no number while some organizations could not be checked; the figures above the list still say "12+".
7. Two small changes in `components/shared/list`, each for a fault shown by a test: a row that goes away behind an open dialog no longer takes the focus out of the dialog (`useRovingRows.ts`), and the address names the sorting and page size again after a reset (`ObjectList.tsx`). The second one reaches every page with this list; their tests pass.

## Needs the API

- A site has no custom field values of its own. A link from its record can only lead to the custom fields of its organization.

## Release note

The organizations page now sorts by every column, pages long lists, lets you choose the columns and combine filters, and keeps all of it in the link.
