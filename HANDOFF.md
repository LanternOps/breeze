# Handoff: patches, the catalog is read page by page from the server

PR: #15595, https://github.com/LanternOps/breeze/pull/15595 (branch `feat/patch-catalog-reads-pages-from-the-server`, to `main`, `Refs #14968, #14905`). Not merged, no issue closed.

## Findings

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | `/patches` | F20, the list is loaded whole and stops at 5,000 | fixed | Search, filter, sort, count and page on the server, for the plain catalog and for a ring; the page reads one page |
| 2 | `/patches` | F14, the devices behind a patch show host names only | fixed | Display name, site and organization in the answer and in the small list, each a link |
| 3 | `/patches` | the notice about "the first 5,000" | fixed | Notice, its second form ("the catalog changed while loading") and their texts removed |

All three were still open on `main`; none was fixed already. Nothing needs another API file, nothing is left of the three.

## Result in short

- API: `view=catalog`, `search`, `filter`, `sortBy`, `sortDir` on `GET /patches` and `GET /update-rings/:id/patches`; `pagination.catalogTotal` and `counts` in that view. Only `routes/patches/list.ts`, `routes/patches/schemas.ts` and `GET /:id/patches` in `routes/updateRings.ts` changed. No migration, table or permission.
- Page: `usePatchCatalog.ts` (reads), `usePatchSelection.ts` (ticks over pages), `PatchTitles.tsx` (titles in the question). `useBulkActions.ts` does not exist on this `main`; the bulk actions needed no change of a file that was off limits.
- Outside the page: `components/shared/filter/FilterBar.tsx` and `types.ts` pass a maximum length to the search box.
- Docs: `features/patch-management.mdx` names the vendor among what the search finds.
- The diff is about 3,900 changed lines without locale files, over the limit of about 2,500. More than half is tests, mostly existing ones moved to the new requests. The three findings hang together, so none was cut.

## Plan of the new query

Real PostgreSQL, about 8,000 catalog rows and 40,000 device rows of the caller.

- Plain catalog: one grouped pass over the caller's device rows (index scan on `device_patches_device_status_idx`, lookups in `patches_pkey`), then group and sort. The same shape as the list had before. A search adds aggregates, and its sort then spills to disk with the default work memory.
- Ring: a semi-join for what is visible, and lookups for each catalog row through `device_patches_device_patch_unique`. The most expensive case is search, filter and sort together in a ring; it stayed well below the old reading of all pages.
- No query per row: one statement resolves order, total and counts, a second one reads the rows of the page.
- "Select all matching" is one request, only when it is pressed (round 2; before, it was one for each 200 matching patches).
- Since round 2 the ring view reads with one grouped statement as well; see "Round 2".

## Seen red first

- API integration: 9 of the first 12 tests. The unit tests for the API part were written beside the code and were not seen red, except the one for a NUL character in the search (it answered 500).
- Page: 20 of the first 21 tests of the two new files. The one already green: a patch on another page opens by its address.
- After the review: 7 page tests (a decision made while all matching patches are read; a short reading, two cases; an install choice in another ring; an unanswered bulk approval; a search over 200 characters; a value named twice).
- The server rendering test was checked with a planted `window` read: it failed, and passes without it. The system user test and the exact held-versions test passed at once when their fixtures were right.

## Checks

| Check | Result |
|---|---|
| web `src/components/patches` | 52 files, 1,020 tests passed |
| web `src/components/shared` | 103 files, 1,525 passed |
| web `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, dashboard links | 108 files: 1,944 passed, 1 failed (a stale entry in `humanizedKeyBaseline.json` for a removed text). Entry removed; `src/lib/i18n` and `src/locales` again: 53 files, 990 passed |
| API integration: new suite and the neighbouring patch and ring suites | 83 passed |
| API unit: `patches/index.test.ts`, `updateRings_patches_callerScopeParams.test.ts` | 98 passed |
| API contract tests (`npx vitest run contract`) | 291 files, 9,684 passed, 3 skipped |
| eslint, API and web | passed |
| `astro check` | 0 errors |
| `pnpm pre-pr`, complete, after the last code change and the merge of `main` | 62 passed, 1 failed: `typecheck @breeze/api`, out of memory |
| Type check of the changed API routes, their unit tests and everything they import | passed |
| Docs search for renamed controls | one sentence changed; nothing mentions the old limit |
| Playwright specs | none uses a changed control; none was run |

(Round 1.) The page and API suites ran before the last merge of `main` (two commits, none in these files); `pre-pr` ran after it.

## Review

Review run: in-session reviewer subagent. No tenant or site problem in the new parameters, counts or fields. Five findings, all fixed:

1. "Select all matching" could bring back the status a patch had before a decision made meanwhile, and a bulk approval then reversed a decline.
2. A Deploy choice made under "All rings" was also shown for a ring that can have declined the patch.
3. "Select all matching" could come up short without saying so. It now reads once more, then says that it failed.
4. Addresses with a search over 200 characters or a repeated value were refused by the API; a NUL character gave a 500.
5. A bulk approval without an answer left the old rows on screen (older than this change).

Its test gaps were closed too: system user, unknown operating system last, exact held versions, words the API does not know inside a list.

## Round 2

| Point | Result | Note |
|---|---|---|
| 1. A ticked patch decided by someone else | fixed | Approve, Decline and Deploy check the ticks first. Lost ticks are said in the question in one line; nothing left: a message instead of the question; check failed: nothing is sent |
| 2. "Select all matching" adds to the ticks | fixed | Its answer is the new selection |
| 3. `readAllMatching` | fixed | Removed. One read of `view=catalog&rows=selection`, at most 10,000 patches, `truncated` past that; the page then says there are too many and selects nothing |
| 4. Cost of the ring view | fixed, still above 2 s | One grouped read, times below. The longest statement left is in `services/ringApprovedPatches.ts`, which was not among the files to change; the view's own statement comes next |
| 5. Same titles in the question | fixed | Version and catalog ID beside a title that repeats among the ticked patches; also in the install panel after Deploy |
| 6. A filter over 8,000 characters | fixed | Counts as a filter that cannot be read; nothing is asked of the server |
| 7. Open details after a change of the ring | fixed | The kept copy belongs to its ring and organization; otherwise the details are read by address |
| 8. Docs, and 400 for an unknown `sortBy` | fixed | Both routes and a table of the parameters in `features/patch-management.mdx`; the 400 is in the PR body. Without `view=catalog` the ring route ignores the new parameters, as before (tested) |
| Test: ring view on a real database | done | Ring decision against partner-wide decision, a deferral that is over, a held version |
| Test: parked device, `source=`/`severity=`/`os=` with `filter`, search by external id and description | done | The table of the removed `patchListFilterQuery.test.ts` cases is in `patchCatalogView.integration.test.ts`, against the real database |
| Test: limit of redraws | `2 * 25 * 4`, with a comment | Measured 180 draws. It was 3 before this PR and 6 in round 1. The rows before are drawn three times while the search starts; the comment says why |
| Test: `PatchesPage.serverPages.test.tsx:92` | removed | |
| Test: "as before" in the integration test | done | Both routes are compared with a written-out list |

### Times of point 4

`GET /update-rings/:id/patches`, 25 rows. Real PostgreSQL with 8,000 visible patches, 10,000 devices, 400,000 rows in `device_patches`, the unprivileged role with row security. Three requests each, old and new code on the same copy of the data.

| Request | before | after |
|---|---|---|
| `view=catalog` with search, sort by title and a status filter | 38.4 / 33.3 / 34.2 s | 4.6 / 4.8 / 4.8 s |
| `view=catalog`, status filter | 27.9 / 33.3 / 31.3 s | 3.5 / 3.7 / 3.6 s |
| `view=catalog`, search | 28.9 / 27.8 / 27.4 s | 3.4 / 3.4 / 3.5 s |
| `view=catalog`, sort by title | 9.0 / 5.6 / 5.5 s | 3.5 / 3.2 / 4.4 s |
| `view=catalog` alone | 41.1 / 29.7 / 31.9 s | 2.5 / 2.4 / 2.4 s |
| without `view=catalog` | 37.9 / 34.4 / 33.0 s | 3.5 / 3.3 / 3.6 s |
| `view=catalog&rows=selection` | (new) | 3.8 / 3.8 / 3.7 s |

- An earlier run of the old code on another copy of the data gave 37.5 / 38.4 / 34.6 s for the first line (and 31 s for the sort by title), but 3.0 to 3.4 s for the search alone, 2.4 to 2.7 s for `view=catalog` alone and 3.3 to 3.8 s without it. The planner had picked another plan there. So the large gain of these other lines is a gain only where the bad plan is picked.
- The bad plan is a nested loop over the bound list of the ring's devices, in the statement that finds what the ring's own rules approve. The planner takes that list for one row. `routes/updateRings.ts` now turns nested-loop joins and JIT compilation off around the statements over a whole ring, for the request's transaction only, and puts both settings back.
- To get under 2 seconds, `loadRingRows` in `services/ringApprovedPatches.ts` is the place to look at: with a status filter it reads every undecided patch of the ring.
- `GET /patches?view=catalog` with the same three parameters took 2.6 to 3.4 s. It was not changed for speed. That run had JIT compilation turned off for the database role.

### Seen red first

- 20 page tests, all against the page code of round 1; green with the new code.
- API integration: against the route code of round 1 the test for `rows=selection` and the one for a ring caller that sends `sortBy` without `view=catalog` failed. The tests for a ring decision, an ended deferral, a held version, a parked device and the external id describe behaviour that was already right; they were not red because of the code.
- The unit tests for `rows=selection` in `routes/patches/index.test.ts` were written beside the code and were not seen red.

### Checks of round 2

| Check | Result |
|---|---|
| `src/components/patches` (web), after the last merge of `main` | 52 files, 1,034 tests passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` (web), after the last merge | 1,859 passed |
| `src/components/shared` (web) | 103 files, 1,526 passed |
| Integration, real PostgreSQL: `patchCatalogView` | 38 passed |
| Integration: 15 neighbouring patch and ring suites | 106 passed |
| API unit: `routes/patches`, `routes/updateRings*` | 16 files, 370 passed |
| API contract tests (`npx vitest run contract`) | 291 files, 9,684 passed, 3 skipped |
| `pnpm pre-pr`, complete | 61 passed, 2 failed: the type check of the API ran out of memory; the type check of the web app found one missing property in a test, fixed since |
| `astro check` again after that fix and the last merge | 0 errors |
| Type check of only the changed API routes, their unit and integration tests and all they import | passed |

`pre-pr` ran on the merge before the last one; the last merge of `main` brought two web commits (organizations page, command search), and the web checks marked so ran after it.

### Decisions of round 2

- **A list of more than 10,000 patches.** The check without search and filter can then miss a ticked patch. In that case the page reads once more with the search and the filter the patch was ticked in. If that does not tell either, it says that the list is too long to check, and sends nothing.
- **No number of devices for some patches after Deploy.** A patch that was taken by "select all matching" and never stood on the page has no device count in the install panel. The selection answer does not carry it.
- **Another change of the ticks ends a check or a "select all matching" under way.** So does a decision made on this page. Nothing is sent or selected; the button can be pressed again.
- **An open question closes** when the list is read again under it and shows another status for one of its patches. The next press checks anew.
- **Wording.** The page says "no longer selected", as everywhere else on it, not "no longer ticked".

## Refused calls

None. Round 1: the comment `@strix-security review` was sent as that text alone; the environment added its footer line to it. The review started all the same ("Strix Security Review" was in progress on the last commit).

Round 2: none refused; the review comment was posted again after the last push and the review started. CI for the last commit had just begun when this was written: no failure so far, most checks still running.

## Not verified

- Nothing was looked at in a browser in this session, round 2 included: the line about lost ticks, the busy button and the long titles in the question are not checked by eye. Layout at 390, 1024 and 1280 px, focus and dimmed rows need a look.
- The full type check of the API (out of memory). The changed routes, their tests and the integration test file were type checked by themselves in round 2.
- The full API unit, web and integration suites: left to CI, whose result was not awaited.

## Please look at in a browser

| Page | State |
|---|---|
| `/patches#patches` | more than 25 patches: next page, last page, rows per page; the rows dim while a page is read. At 390, 1024 and 1280 px |
| `/patches#patches` | a search by vendor and one by KB number; a filter by status and severity; the numbers on the source buttons |
| `/patches#patches` | tick rows on two pages, then Approve: the question lists five titles and "and N more". Then "select all matching" |
| `/patches#patches&patches.filters=…` (status pending) | tick two patches, decline one of them in another window, then press Approve: the question names one patch and says that one is no longer selected |
| `/patches#patches` | press the number of devices of a patch: display name, host name, site and organization with links, also at 390 px |
| `/patches#patches&ring=<id>` | sort by operating system and by approval; approve one patch under a status filter |
| `/patches#patches&held=<ring id>` | held versions with a second page |
| `/patches#patches/<patch id>` | a patch that is not on the first page opens its details |

## Decisions for the owner

- **Installing for another ring.** After Deploy, the box "Install … on" is shown only for the ring (or "All rings") it was pressed in. It is hidden in another ring and comes back with the first one.
- **Compliance tab.** It no longer reads the patch list. A decline made by someone else while the box is open is therefore not seen until the Patches tab is opened again.
- **Ticks after a refresh.** A ticked patch that is not in the new rows stays ticked, because it can be on another page, with the status it had when it was ticked. A decision made on this page takes its tick away. What others decided is found by the check when Approve, Decline or Deploy is pressed (round 2).
- **Same title twice.** The extra line that tells two patches with the same title apart now compares only the rows on screen.
- **Missing values.** Patches without release date or rating stand last in both directions.
- **Search with an unreadable filter.** Nothing is asked of the server until the filter is cleared.

One private note for the orchestrator: `apps/api/src/routes/patches/list.ts` and `apps/api/src/routes/updateRings.ts`.

## Release note

Fleet → Patches now searches, filters and sorts the whole patch catalog on the server, so every patch can be reached however large the catalog is. The list of devices behind a patch shows each device's name, site and organization.
