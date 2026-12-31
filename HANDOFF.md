# Handoff: patch jobs: names that open, reasons in words, and the shared list

Branch: `fix/patch-jobs-say-what-happened`. No pull request was opened, as the brief asks. The pull request text is below.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/patches`, an open job | F17, names are plain text | fixed | The device opens its record, and a "Patches" link beside it opens `/devices/<id>#patches`. A patch opens `#patches/<id>`, only where its id and title came. "Created by" stays text: I found no page for a user that every viewer of a job may open. |
| 2 | the same | F22, a skipped device gives no reason | fixed | 44 codes have a sentence in 8 languages; an unknown code gets one general sentence with the code. `patchSkipReasonCoverage.test.ts` reads the codes from 14 API source files and fails for a code without a sentence. |
| 3 | the same | F21, the state is the stored English word | fixed | "Waiting for the device" is not "Installing"; "Completed, restart needed" is its own state and filter. An unknown state shows its word in "Unknown (…)". |
| 4 | the same | F14, results are rows of their own | fixed, in part needs the API | On the shared list: one row for each device and patch, search, state filter with counts, failed ones first, sorting, columns, pages. The held restart stands once for a device on each page drawn. The device's site, status chip and menu need the API (below). |
| 5 | list of jobs, install history | F20, tables by hand | fixed | Both on the shared list, with columns, server filter and pages. The server's order is kept, and each header says that another order is not possible yet. |

None of the five was fixed already.

### One line each

- fixed: 1, 2, 3, 5, and 4 without the parts under "Needs the API"
- was fixed already: none
- needs the API: site, status and menu of a device in the results (4); any order of the jobs and of the install history (5)
- left: nothing else

## Needs the API

- `GET /patches/jobs/:id` sends no site, organization, status or display name of a device. The device cell therefore shows the host name and its link only.
- `rebootedAt` of a result is never written, so the job cannot tell whether a device restarted since. The panel says so in a line above the results when one waits for a restart.
- `GET /patches/jobs` and `GET /devices/:id/patches/history` take no order and no search.
- `GET /patches/jobs/:id` sends every result in one answer. The panel draws one page of them, but still reads them all.
- There is no request for one operation of the install history. A link to one that is not on the page read says so.

## Deviations

- **Size.** About 2,900 changed lines without locale files, over the 2,500 of the brief. About half are deleted lines of the old tables and tests. The last commit is review findings only.
- **`.github/scripts/classify-pr-paths.sh`** has a new entry. The repository's `ci-area-gating.test.mjs` asks for it as soon as a web test reads API files; without it, a change to those files would not run the new coverage test.
- **`components/devices/pageFilterFieldLabels.test.tsx`** lists the three new filter field factories, as that test asks.
- **`backup/valueFilter.ts`** is imported by the patches folder. It would fit `components/shared`, which this brief does not allow to change.
- **An operation of the install history opens in a drawer** instead of unfolding in the table: the shared table has no unfolding rows.
- **Page size.** The list of jobs now has the shared default of 50 instead of 25. An old link such as `#jobs&jobs.page=2` still means pages of 25. The install history went from 15 to 50.
- **The address** names the page size (`jobs.size`, `job.size`, `history.size`), as on every shared list. Existing page tests that compared the whole address were adapted.
- **Rollbacks and scans in the install history.** A rollback now reads "Rolled back" instead of "Installed", and a scan counts the updates it found missing instead of those already installed. This was not in the findings; the review found it in code that moved.
- **The one-value filter of the history** offers what the server takes: completed, failed, pending, timeout. "Sent" and "Cancelled" cannot be filtered.

## Checks

| check | result |
|---|---|
| `vitest run src/components/patches` | 1,077 passed |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/lib/palettePages` | 3,567 passed, 1 todo |
| `vitest run src/components/devices` | 7,051 passed |
| `node --test .github/scripts/ci-area-gating.test.mjs` | 241 passed |
| `pnpm pre-pr`, complete, after the last code change (includes `astro check` and ESLint of the changed web files) | 61 passed, 0 failed, 0 skipped |

The docs were searched for the changed controls: none is named there, and the restart texts quoted in `patch-management.mdx` are still true.

### Seen red

- Against the old panel: the results list tests of `PatchJobDetail.test.tsx`, "has a sentence for each of them" in the coverage test, and the address test for the keys of the results.
- Against the old install history: 23 of 25 tests (no shared table).
- Against the code before the review fixes: 8 tests (a pasted old link, the person's own cancel, closing without a second Back step, the count of a scan, a rollback, a refusal with an open operation, a page that failed, the quick filter's number beside a search).
- **Not seen red:** the page test that a patch link in a job opens the patch and Back returns to the job; the poll test for a sent operation; and the new tests of `PatchJobsList.test.tsx`, which were first run with the new code in place.

## Review

Review run: in-session reviewer subagent. It ran no tests. 11 findings, all real:

- fixed: a person's own cancel showed an internal code; after a refusal the open operation stayed and the poll went on; Refresh after a failed page went to page 1; Refresh could stop working under a false notice; quick filter numbers ignored the search; an old link pasted into the open page used the wrong page size; closing an operation left an extra Back step; times that cannot exist yet were announced as "Not reported"; rollback and scan counts; missing tests for refresh and poll
- fixed in part: a history page of 200 is read in two requests. An operation that starts between them no longer shows twice, but the last row of that page can then be missing until the next read.

## Not verified

- Nothing was looked at in a browser: not the layout at 390, 1024 and 1280 px, not the dark theme, not Back with the real router.
- No Playwright spec was run. I found none that uses these controls.
- The translations were written here and not read by native speakers.
- Whole API and web unit suites and the integration suites: left to CI.

## For the orchestrator to look at in a browser

| page | state | what to see |
|---|---|---|
| `/patches#jobs` | several jobs, more than 50 if possible | columns menu, "Failed" filter, pager, header hint about the order, cards at 390 px |
| `/patches#jobs`, open a job | failed, skipped, waiting and restart results | failed first, reasons in words, search, links to device and patch, Back closes the job |
| the same | a job with a held restart | the line once on its device |
| `/devices/<id>#patches`, bottom | an operation in progress and a finished one | the drawer, "Sent to the device", Back and the close button |

## Decisions for the owner

- Is 50 jobs on a page right, or should this list keep 25?
- Should "Created by" lead somewhere for viewers who may open users?
- Should the API send site and status with each result, and take an order for both lists?

## Release note

> **Patch jobs say what happened.** An open patch job lists its results by device and patch, failed ones first, with search, filters and links to the device and the patch. Skipped devices give their reason in words. The list of patch jobs and a device's patch history have a choice of columns and filters.

## Pull request text

Title: `fix(web): patch jobs say what happened: names that open, reasons in words, the shared list`

````markdown
Refs #14968, #14905

An open patch job now answers the questions a technician has after a run: which device, which patch, what happened, and why.

- **Results of a job** are on the shared list, one row for each device and patch: failed ones first, with search, state filter, sorting, columns and pages. Devices and patches are links.
- **Skipped devices** give their reason in a sentence. A code without a text yet says so and shows the code. A test reads the codes from the API source and fails when a new one has no sentence.
- **States** are translated and say what is true: "Waiting for the device" is not "Installing", and "Completed, restart needed" is its own state.
- **The list of patch jobs and a device's patch history** are shared lists with columns and server filters. They keep the server's order and say that another order is not possible yet.
- The open job or operation, its filter, order and page stand in the address. Old links to a job and to a page of jobs still work.

Web only; no change to the API. `classify-pr-paths.sh` has a new entry because the coverage test reads API files.

**Settings:** adds none.

## Evidence

| check | result |
|---|---|
| `vitest run src/components/patches` | 1,077 passed |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/lib/palettePages` | 3,567 passed, 1 todo |
| `vitest run src/components/devices` | 7,051 passed |
| `node --test .github/scripts/ci-area-gating.test.mjs` | 241 passed |
| `pnpm pre-pr`, complete, after the last code change (includes `astro check` and ESLint of the changed web files) | 61 passed, 0 failed, 0 skipped |

## Not verified

- Not looked at in a browser, and no Playwright spec was run.
- Whole API and web unit suites and the integration suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MiCzeDKwcQJ7noSStH
````
