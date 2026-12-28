| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/organizations/[id]` | F20: documents are a handwritten table | fixed | Shared `ObjectList`: sorting, column choice, paging, Retry. Contacts were not part of this work. |
| 2 | `/settings/sites/[id]` | F7: links without a number on the Overview | fixed | Six numbers: open tickets, monitored assets, printers, baselines, unacknowledged changes, software. |
| 3 | `/settings/sites/[id]` | F6: custom fields cannot be reached | fixed | New tile "Custom Fields" to `/settings/custom-fields`; it switches to the site's organization first. |
| 4 | `/organizations/[id]` | F14: Tickets tab has no filter | fixed | Filter bar, order and merged tickets. Status, search and tickets beyond the newest 100 were fixed already: `OrgTicketsTab.tsx` on `main` (#15507). |
| 5 | `/organizations/[id]` | F19: choices lost on reload | fixed, one part left | Fixed: contracts, invoices and quotes. Fixed already on `main` (#15507): Tickets status (`OrgTicketsTab.tsx`), Contacts filters and page (`ContactsCard.tsx`), Documents category (`OrgDocumentsTab.tsx`), Activity filters and page (`AuditLogViewer.tsx`, which offers no choice of order). Left: the status choice of the Agreements section (`SignedAgreementsPage.tsx`, outside the allowed files). |

**PR:** #15590, https://github.com/LanternOps/breeze/pull/15590 (open, `Refs #15039, #14905`, not merged)

## Round 2

| Point | Result | Note |
|---|---|---|
| 1. Documents: the answer to the former choice | fixed | The answer is kept with its category and version choice; another choice counts as loading, and no portal settings are asked for. Also: a change that ends after another category was chosen reads the category of then. |
| 2. Tickets: devices of the header's organization | fixed | `TicketFilterBar` and `TicketDeviceFilter` take an optional `orgId`; the record passes its own. The `devicesAreOurs` rule is gone. The Tickets page passes none, and a test holds that. |
| 3. Site numbers: a failed read | fixed | "Could not load" with Retry for a network fault, a 5xx or an unreadable answer. 403 and 404 stay a tile without a number, as does any other 4xx, a cut-off printer list or an answer without a total. |
| Test: wrong order in the address | fixed | Address set before `render`; also an empty direction and one with more behind it. |
| Test: a date that is none | fixed, with a product change | `2026-13-45` was refused already. The test showed that `2026-02-30` was not; it is now. |
| Test: the cut of a long search | added | In the box and in the request. |
| Test: numbers of the former site, late permissions | added | Every render of the next site is looked at. Also: a late answer to a Retry of the former site. |
| Test: `/users` without `users:read`; triage under Closed | added | |
| Test: portal box and Delete while saving; sorting by category and portal | added | |

**Seen red:** 17 tests before the product changes (5 documents, 6 tickets, 2 filter bar, 3 site numbers, 1 date). The tests of lines that were right already passed at once, so 16 lines were taken out or changed one at a time: each time at least one test failed.

**Checks on the last commit**

| Check | Result |
|---|---|
| `vitest run` on `components/{organizations,sites,tickets,billing,contracts,shared}`, `hooks/useDeviceOptions`, `lib/__tests__`, `lib/i18n`, `lib/siteLinks`, `locales` | 8463 passed, 1 todo |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped |
| `astro check` | 0 errors, 0 warnings |

`main` had not moved, so there was nothing to merge. No new string. No second reviewer. Not run: a browser, the Playwright specs, and the suites left to CI (below).

**Look at in a browser:** Documents, an empty category, then "Clear filters" (nothing, then a skeleton, then the rows; never "no documents"); Tickets with another organization and with every organization at the top, adding a device filter; a site's Overview with one list failing.

The sections below are of round 1. Where they differ, this one holds.

## Needs the API

Nothing.

## Review summary

Review run: in-session reviewer subagent. Six findings.

- Fixed: the custom fields tile named the organization although the page lists every field in reach; a long document title without a space could widen the page on a phone; a search or Clear on the tickets could ask the server twice.
- Kept in round 1, changed in round 2: a number that could not be read is left out without a message.
- Left in round 1, fixed in round 2: changing a device filter that came with a link offers the devices of the organization chosen at the top. `TicketFilterBar` has an organization property now.
- Left: French uses two words for "acknowledged" on the network pages, older than this change.

## Checks

| Check | Result |
|---|---|
| `vitest run` on `components/{organizations,sites,billing,contracts,shared}`, `lib/__tests__`, `lib/i18n`, `lib/siteLinks`, `locales` | 6673 passed, 1 todo, 2 failed (count of French words equal to English, by "documents") |
| `vitest run src/lib/i18n` after raising that reviewed count by one for each French locale | 374 passed |
| `vitest run` on the changed tabs, `billing/shared`, `sites/record`, `unsavedForms`, `samePageHistory`, `useHashParam`, after merging `main` | 435 passed |
| `astro check` | 0 errors, 0 warnings, 496 hints; run before the review fixes and the merge |
| `pnpm pre-pr` after merging `main` (last code state) | 60 passed, 0 failed, 0 skipped |
| Docs search for renamed controls | no text was wrong; nothing changed |

## Seen red before the change

- Site Overview numbers and tile: 13 of 14 tests; later 1 for the tile's label.
- Documents list: 22 of 43 tests; later 1 for long titles.
- Tickets filters: 9 new tests and 3 adapted search tests; later 1 for one request per search and Clear.
- Billing addresses: 7 of 13 tests. The other 6 guard what already held.

## Refused calls

None.

## Not verified

- No page was opened in a browser. Layout at 390, 1024 and 1280 px was not looked at.
- Nothing ran against a real API or database.
- Playwright specs were not run. None uses a changed control.
- Left to CI: the whole web suite, the API unit suites, the contract and the integration suites. No file under `apps/api` or `packages/` changed.
- CI results of the PR were not waited for.

## Decisions for the owner

1. (Settled in round 2: the device filter is always offered, with the devices of the record.)
2. (Settled in round 2: a failed number says "Could not load" with Retry.)
3. The site's ticket link now opens the open tickets of the site's devices, so that number and list agree. Before, it opened the queue last used.
4. The Agreements section should keep its status on reload like the three lists above it.
5. The order of a tickets or billing list stays when filters are cleared.

## Look at in a browser

- `/settings/sites/<id>`, a site with devices, open tickets, printers and an unacknowledged network change: numbers on the tiles; compare each with the list its link opens. Then a site without any of them: "No open tickets" and the like. The Custom Fields tile, with another organization chosen at the top.
- `/organizations/<id>#documents`, several documents, one with a long title without spaces, one replaced by a newer version: sorting, column choice, row menu, 390 px.
- `/organizations/<id>#tickets`, more than 50 tickets: filter bar at 390 px, a filter plus reload, Closed and All, a status filter that the chosen tab does not list (message with a way to remove it).
- `/organizations/<id>#billing`: set a status, dates, a search and an order in the invoices and a status in the quotes, reload: both lists keep their own.

## Release note

An organization's tickets can be filtered and sorted, its documents are a sortable list, and its contracts, invoices and quotes keep their filters on reload. A site's Overview shows how many open tickets, monitored assets, printers, network baselines, network changes and software titles it has, and links to the custom fields.
