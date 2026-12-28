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
- "Select all matching" sends one request for each 200 matching patches, one after another, only when it is pressed.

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

The page and API suites ran before the last merge of `main` (two commits, none in these files); `pre-pr` ran after it.

## Review

Review run: in-session reviewer subagent. No tenant or site problem in the new parameters, counts or fields. Five findings, all fixed:

1. "Select all matching" could bring back the status a patch had before a decision made meanwhile, and a bulk approval then reversed a decline.
2. A Deploy choice made under "All rings" was also shown for a ring that can have declined the patch.
3. "Select all matching" could come up short without saying so. It now reads once more, then says that it failed.
4. Addresses with a search over 200 characters or a repeated value were refused by the API; a NUL character gave a 500.
5. A bulk approval without an answer left the old rows on screen (older than this change).

Its test gaps were closed too: system user, unknown operating system last, exact held versions, words the API does not know inside a list.

## Refused calls

None. The comment `@strix-security review` was sent as that text alone; the environment added its footer line to it. The review started all the same ("Strix Security Review" was in progress on the last commit).

CI at the time of writing: 37 checks passed, none failed, the rest (type check, API, web and integration tests) was still running or queued.

## Not verified

- Nothing was looked at in a browser. Layout at 390, 1024 and 1280 px, focus and dimmed rows need a look.
- The full type check of the API, and the type check of the new integration test file.
- The full API unit, web and integration suites: left to CI, whose result was not awaited.

## Please look at in a browser

| Page | State |
|---|---|
| `/patches#patches` | more than 25 patches: next page, last page, rows per page; the rows dim while a page is read. At 390, 1024 and 1280 px |
| `/patches#patches` | a search by vendor and one by KB number; a filter by status and severity; the numbers on the source buttons |
| `/patches#patches` | tick rows on two pages, then Approve: the question lists five titles and "and N more". Then "select all matching" |
| `/patches#patches` | press the number of devices of a patch: display name, host name, site and organization with links, also at 390 px |
| `/patches#patches&ring=<id>` | sort by operating system and by approval; approve one patch under a status filter |
| `/patches#patches&held=<ring id>` | held versions with a second page |
| `/patches#patches/<patch id>` | a patch that is not on the first page opens its details |

## Decisions for the owner

- **Installing for another ring.** After Deploy, the box "Install … on" is shown only for the ring (or "All rings") it was pressed in. It is hidden in another ring and comes back with the first one.
- **Compliance tab.** It no longer reads the patch list. A decline made by someone else while the box is open is therefore not seen until the Patches tab is opened again.
- **Ticks after a refresh.** A ticked patch that is not in the new rows stays ticked, because it can be on another page. It loses its tick when a decision made here takes it out of the filter.
- **Same title twice.** The extra line that tells two patches with the same title apart now compares only the rows on screen.
- **Missing values.** Patches without release date or rating stand last in both directions.
- **Search with an unreadable filter.** Nothing is asked of the server until the filter is cleared.

One private note for the orchestrator: `apps/api/src/routes/patches/list.ts` and `apps/api/src/routes/updateRings.ts`.

## Release note

Fleet → Patches now searches, filters and sorts the whole patch catalog on the server, so every patch can be reached however large the catalog is. The list of devices behind a patch shows each device's name, site and organization.
