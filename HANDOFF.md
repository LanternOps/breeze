# Handoff: patch jobs: names that open, reasons in words, and the shared list

Branch: `fix/patch-jobs-say-what-happened`. No pull request was opened, as the brief asks. The pull request text is below.

## Round 2: the ten points

| # | point | result |
|---|---|---|
| 1 | page size of the jobs list | fixed: the address always names `jobs.size`; a reload shows the same rows |
| 2 | open operation of the history | fixed: read without the filter when it leaves the list; else "last known state" with Retry; never for another device |
| 3 | open running job | fixed: read again every 30 s while not ended, visible tab only, one read at a time; same for the history |
| 4 | history pages of 200 | fixed: read again once; then "The history changed while it was read", with Refresh |
| 5 | sentences for skip reasons | fixed: 46 codes, each checked against where the API writes it |
| 6 | quick filters of the results | fixed: the number is what a press shows; "Restart held" finds every device with a hold |
| 7 | states of updates in the history | fixed: rolled back, skipped with reason, downloaded, no answer, not delivered, marked as failed |
| 8 | patch links of a job | fixed: "not in your catalog", with "Back to the patch job" |
| 9 | coverage test | fixed: both codes reach the history; the reader has its own tests |
| 10 | "Previous" after a failed page | left: other work (shared list); a test keeps what the page offers |

Details are under "Round 2" at the end.

## Findings (round 1)

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/patches`, an open job | F17, names are plain text | fixed | The device opens its record, and a "Patches" link beside it opens `/devices/<id>#patches`. A patch opens `#patches/<id>`, only where its id and title came. "Created by" stays text: I found no page for a user that every viewer of a job may open. |
| 2 | the same | F22, a skipped device gives no reason | fixed | 46 codes have a sentence in 8 languages; an unknown code gets one general sentence with the code. `patchSkipReasonCoverage.test.ts` reads the codes from 22 API source files and fails for a code without a sentence. |
| 3 | the same | F21, the state is the stored English word | fixed | "Waiting for the device" is not "Installing"; "Completed, restart needed" is its own state and filter. An unknown state shows its word in "Unknown (…)". |
| 4 | the same | F14, results are rows of their own | fixed, in part needs the API | On the shared list: one row for each device and patch, search, state filter with counts, failed ones first, sorting, columns, pages. The held restart stands once for a device on each page drawn. The device's site, status chip and menu need the API (below). |
| 5 | list of jobs, install history | F20, tables by hand | fixed | Both on the shared list, with columns, server filter and pages. The server's order is kept, and each header says that another order is not possible yet. |

None of the five was fixed already.

### One line each

- fixed: 1, 2, 3, 5, and 4 without the parts under "Needs the API"
- was fixed already: none
- needs the API: site, status and menu of a device in the results (4); any order of the jobs and of the install history (5)
- left: after a page of the jobs that could not be read, the shared list hides its pager, so there is no "Previous" (`components/shared/list/ObjectList.tsx`, the condition of `<ListPager`). The page offers Retry and Back of the browser.

## Needs the API

- `GET /patches/jobs/:id` sends no site, organization, status or display name of a device. The device cell therefore shows the host name and its link only.
- `rebootedAt` of a result is never written, so the job cannot tell whether a device restarted since. The panel says so in a line above the results when one waits for a restart.
- `GET /patches/jobs` and `GET /devices/:id/patches/history` take no order and no search.
- `GET /patches/jobs/:id` sends every result in one answer. The panel draws one page of them, but still reads them all.
- There is no request for one operation of the install history. One that is not on the page is looked for among the newest 100 of the device; an older one says so.
- The answer of a job does not say whether a patch is in the person's catalog. The link is drawn for each patch, and the page that opens says it.

## Deviations

- **Size.** About 2,900 changed lines without locale files, over the 2,500 of the brief. About half are deleted lines of the old tables and tests. The last commit is review findings only.
- **`.github/scripts/classify-pr-paths.sh`** has a new entry. The repository's `ci-area-gating.test.mjs` asks for it as soon as a web test reads API files; without it, a change to those files would not run the new coverage test.
- **`components/devices/pageFilterFieldLabels.test.tsx`** lists the three new filter field factories, as that test asks.
- **`backup/valueFilter.ts`** is imported by the patches folder. It would fit `components/shared`, which this brief does not allow to change.
- **An operation of the install history opens in a drawer** instead of unfolding in the table: the shared table has no unfolding rows.
- **Page size.** The list of jobs now has the shared default of 50 instead of 25. An old link such as `#jobs&jobs.page=2` still means pages of 25. The install history went from 15 to 50.
- **The address** names the page size (`jobs.size`, `job.size`, `history.size`), as on every shared list. Existing page tests that compared the whole address were adapted.
- **Rollbacks and scans in the install history.** A rollback now reads "Rolled back" instead of "Installed", and a scan counts the updates it found missing instead of those already installed. This was not in the findings; the review found it in code that moved.
- **The one-value filter of the history** offers what the server takes: completed, failed, pending. "Sent" and "Cancelled" cannot be filtered. `timeout` is no longer offered: no operation is stored with it, "Failed or no answer" finds those.

## Checks

| check | result |
|---|---|
| `vitest run src/components/patches` | 1,120 passed |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/lib/palettePages` | 3,569 passed, 1 todo |
| `vitest run src/components/devices` | 7,054 passed |
| `vitest run` of every web test that reads files (`readdirSync`, `readFileSync`, `import.meta.glob`) | 191 files, 4,163 passed, 1 todo; `TicketWorkbench.test.tsx` is green |
| `node --test .github/scripts/ci-area-gating.test.mjs` | 241 passed |
| `pnpm pre-pr`, complete, after the last merge of `main` (includes `astro check` and ESLint of the changed web files) | 61 passed, 0 failed, 0 skipped |

The docs were searched for the changed controls: none is named there, and the restart texts quoted in `patch-management.mdx` are still true.

### Seen red (round 1)

- Against the old panel: the results list tests of `PatchJobDetail.test.tsx`, "has a sentence for each of them" in the coverage test, and the address test for the keys of the results.
- Against the old install history: 23 of 25 tests (no shared table).
- Against the code before the review fixes: 8 tests (a pasted old link, the person's own cancel, closing without a second Back step, the count of a scan, a rollback, a refusal with an open operation, a page that failed, the quick filter's number beside a search).
- **Not seen red:** the page test that a patch link in a job opens the patch and Back returns to the job; the poll test for a sent operation; and the new tests of `PatchJobsList.test.tsx`, which were first run with the new code in place.

## Review (round 1)

Review run: in-session reviewer subagent. It ran no tests. 11 findings, all real:

- fixed: a person's own cancel showed an internal code; after a refusal the open operation stayed and the poll went on; Refresh after a failed page went to page 1; Refresh could stop working under a false notice; quick filter numbers ignored the search; an old link pasted into the open page used the wrong page size; closing an operation left an extra Back step; times that cannot exist yet were announced as "Not reported"; rollback and scan counts; missing tests for refresh and poll
- fixed in part then, in full in round 2 (point 4): a history page of 200 is read in two requests

## Not verified

- The orchestrator looked at the pages of round 1 at 390, 1024 and 1280 px. The changes of round 2 were not looked at in a browser, nor was the dark theme.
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
| the same, filter "Pending" | an open operation that ends | the drawer shows the new state although the list no longer has it |
| the same | an operation without an answer; an install with a skipped update | "No answer in time" with its line; "Skipped" with the reason |
| `/patches#jobs&job=<id>` | change the address to `#jobs`, then Next, then reload | the same first row before and after |
| a job, a patch that no visible device reported | click the patch | "not in your catalog" and "Back to the patch job" |

## Decisions for the owner

- Is 50 jobs on a page right, or should this list keep 25?
- Should "Created by" lead somewhere for viewers who may open users?
- Should the API send site and status with each result, and take an order for both lists?

## Release note

> **Patch jobs say what happened.** An open patch job lists its results by device and patch, failed ones first, with search, filters and links to the device and the patch. Skipped devices give their reason in words. The list of patch jobs and a device's patch history have a choice of columns and filters.

## Round 2

### Each point

1. **Page size.** `PatchJobsList` starts the list again when an address without `jobs.size` appears (a hash change or a write of the page), so the list names its size before anybody presses Next. An old link with a page and no size still means pages of 25.
2. **Open operation.** `useOpenOperation.ts`. When the list no longer has the operation, the newest 100 of the device are read without the filter, again with each new answer of the list, until it ended. What was seen last is kept with its device.
3. **Polling.** `useQuietPoll.ts`, for the job and the history: the wait starts when the last read has ended, also after a failed one. A read that fell due in a hidden tab is made when the person comes back.
4. **Pages of 200.** `patchHistoryRead.ts` compares the totals of both parts and looks for rows that are in both.
5. **Sentences.** Changed where the API writes a code in more cases than the sentence said; "Skipped:" is gone. For cancels that can also hit a command already sent (`cancelled`, `superseded_by_reattach`, `tenant_offboarding`, `partner_suspended_for_abuse`) the sentence says that what the device did is not known. The history uses the same sentences for scans and rollbacks, so those of queued commands no longer say "install".
6. **Quick filters.** The number runs the same function as the press. The difference shows beside a group of the advanced filter: two plain states replace each other, and there the old number was right.
7. **States.** The agent sends `installed`, `failed`, `skipped` (with one of five reasons) and `rolled_back`; a download has `success` instead. A timeout is stored as `failed` with `timeout` in the result. A scan that did not cover everything ends as completed; its warning is now shown.
8. **Patch links.** The link carries `from-job=<id>`, which the "not in your catalog" page uses for its way back. Without it the button leads to the Patches tab.
9. **Coverage test.** `tenant_offboarding` and `partner_suspended_for_abuse` stand in the device's history, and in a job when it is settled from the command. No code is written through an object map or a direct assignment today; the reader finds both forms, shown with made-up sources. It stops at an unknown name, and at a file in which it finds nothing. The API files it reads are in `classify-pr-paths.sh`.
10. **"Previous".** See "left" above. Tests: Retry reads the failed page again, and Back leads to the page before.

### Deviations of round 2

- `PatchDetailsDrawer.tsx` was changed (point 8). It is not in the list of files of the first brief, but it is the page that opens.
- Codes of the download command stay in the history although nothing queues that command today.

### Seen red in round 2

The code was drafted before its tests. Each new test was then run against the code of before round 2: 33 tests failed, all for the missing behaviour or the changed words. Three new tests passed there too:

- "the number on a quick filter is what a press shows, also when another state is chosen" (see point 6; the test with the advanced filter was red)
- "a page that cannot be read is left with Back in the browser" (keeps what was there, point 10)
- "an operation stored as failed … reads Failed" (keeps what was there)

The tests of the reader (point 9) test functions that are in the test file itself, so they have no old code to fail against.

### Not verified in round 2

- No second review was made: the first round had its reviewer.
- Refused calls: none.

## Pull request text

Title: `fix(web): patch jobs say what happened: names that open, reasons in words, the shared list`

````markdown
Refs #14968, #14905

An open patch job now answers the questions a technician has after a run: which device, which patch, what happened, and why.

- **Results of a job** are on the shared list, one row for each device and patch: failed ones first, with search, state filter, sorting, columns and pages. Devices and patches are links.
- **Skipped devices** give their reason in a sentence, and what to do next where there is something to do. A code without a text yet says so and shows the code. A test reads the codes from the API source and fails when a new one has no sentence.
- **States** are translated and say what is true: "Waiting for the device" is not "Installing", and "Completed, restart needed" is its own state.
- **The list of patch jobs and a device's patch history** are shared lists with columns and server filters. They keep the server's order and say that another order is not possible yet.
- **An operation in the history** names what became of each update: installed, rolled back, skipped with the reason, downloaded. "No answer in time" and "Not delivered" are told apart from a failure on the device.
- **What is still going on** is read again while the tab is visible, and what is on screen stays when such a read fails.
- **A patch that is not in the person's catalog** says so when it is opened, with a way back to the job.
- The open job or operation, its filter, order and page stand in the address. Old links to a job and to a page of jobs still work.

Web only; no change to the API. `classify-pr-paths.sh` has a new entry because the coverage test reads API files.

**Settings:** adds none.

## Evidence

| check | result |
|---|---|
| `vitest run src/components/patches` | 1,120 passed |
| `vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales src/lib/palettePages` | 3,569 passed, 1 todo |
| `vitest run src/components/devices` | 7,054 passed |
| `vitest run` of every web test that reads files (`readdirSync`, `readFileSync`, `import.meta.glob`) | 191 files, 4,163 passed, 1 todo; `TicketWorkbench.test.tsx` is green |
| `node --test .github/scripts/ci-area-gating.test.mjs` | 241 passed |
| `pnpm pre-pr`, complete, after the last merge of `main` (includes `astro check` and ESLint of the changed web files) | 61 passed, 0 failed, 0 skipped |

## Not verified

- The pages were looked at in a browser at 390, 1024 and 1280 px before the last changes; those are covered by component tests only. No Playwright spec was run.
- Whole API and web unit suites and the integration suites are left to CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MiCzeDKwcQJ7noSStH
````
