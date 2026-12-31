# Handoff: patch jobs, order, search, the device and its restart come from the server

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Patches, Jobs | rule 13: the jobs could not be searched or sorted | fixed | Search and sort on the server, both in the address (`jobs.q`, `jobs.sort`). Devices, Created by and Started have no server order, so their heads offer none. |
| 2 | Patches, Jobs, one job | rule 1: a device was only a host name | fixed | `DeviceCell` with name, host name, state and link; the site; the organization when all are in view, or when the job is of another one than the selected. |
| 3 | Patches, Jobs, one job | rule 15: no word on whether the device restarted since | fixed | "Completed, waits for a restart" or "Restarted on <time>". Worked out while reading; nothing is written. |
| 4 | Patches, Jobs, one job | all results in one answer | fixed | Pages of at most 200, with filter, search, sort and counts from the server. |

Branch: `fix/patch-jobs-from-the-server`, from `fix/patch-jobs-say-what-happened`. Five commits. About 1,400 added lines without locale files.

**There is no pull request, on purpose.** The brief asked for the branch and this file only. `main` is not merged into the branch; that waits for the base pull request.

## How the results are read

Of the two ways in the brief I took the second: read the small columns of all rows of the job, narrow them to the sites the reader may see, work out what each row says, and only then filter, count, sort and cut the page. The output, error and exit code are read for the rows of the page alone.

The reason: what a row says does not stand in its column. "Installing" comes from a command at work, "waits for a restart" from the last start of the device, "restart held" from another row of the same device. In a query these rules would stand three times (filter, counts, page) and could drift apart. Here one function gives the state, and the filter, the counts and the text all use it.

Without the new parameters the answer has all results as before, plus the new fields.

**The panel's own rows.** The brief speaks of rows that the panel makes for devices that never got a result. The starting branch has none. What the browser worked out itself was the held restart: a summary row of the device, folded into its other rows. That moved to the server. No rows are invented.

**Added beyond the brief:** `sort` and `order` for the results, because the panel already had sortable heads, which would otherwise have stopped working with pages.

**An index worth adding:** `patch_job_results (job_id)`. I found none in the schema or the migrations, and each read of a job selects by it. Not added, as the brief allows no migration.

## Review

Review run: in-session reviewer subagent, one round, on the diff against the starting branch. It read only.

| finding | result |
|---|---|
| An old reported start hid a newer uptime, and a reported start with a wrong clock could claim a restart | fixed, tests seen red |
| A page asked for before the job ended, and answered after, stayed old | fixed, test seen red |
| A held restart was still shown and counted after the device had restarted | fixed, test seen red |
| No test for the error, exit code and output on a page | test added (it passed at once) |
| Without the time of a heartbeat, a contact without a new uptime can claim a restart until the next heartbeat | left: the brief sets this rule, see decision 1 |
| A restart within 5 minutes of the result is never named | left: the brief sets this rule, see decision 2 |

## Checks

| check | result |
|---|---|
| New route tests on a real database (`patchJobReads.integration.test.ts`) | 30 passed |
| Other integration tests named `patchJob…` and `siteRestrictedPatchJobs…` | 46 passed, 6 files |
| `src/services/patch*` | 866 passed, 41 files |
| `src/routes/patches/` and the row rules | 268 passed, 10 files (before the review fixes); the jobs route and the row rules again after them, 35 passed |
| API tests with `contract` in the path | 9,669 passed, 3 skipped, 293 files |
| Web: `components/patches`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, and every web test that reads files from disk (193 of 193 files) | 7,051 passed, 1 todo, 380 files |
| `pageFilterFieldLabels.test.tsx` | passed |
| `pnpm pre-pr` | **63 passed, 1 failed.** The failed one is the API typecheck, which ran out of memory (next line). Lint of the API and the web and the typecheck of the web and the docs passed |
| API typecheck | **Source half passed. The tests half was not completed:** it ran out of memory here, also alone. The four API test files of this branch were checked by themselves with the same settings and passed |

**Seen red first**
- The route tests: 27 of 27 failed on the old routes.
- The web tests: 14 failed on the old list and panel.
- The review fixes: 1 unit test, 2 route tests and 1 panel test failed before the fix. The test for the late page fails when its fix is taken out.
- `parkedFanout.contract.test.ts` failed once, because the new service was not in its list. It is now.

**Browser.** Looked at with the web development server and made-up answers in place of the API, in light mode and English, at 390, 1024 and 1280: the list, the list searched and sorted, the panel failed-first, and the panel with restarted devices. The page has no sideways scroll at any width. At 1024, with all organizations in view, the last column of the jobs table touches the edge of the table.

**Refused calls:** none.

## Not verified

- The typecheck of all other API test files, see above. The CI does it.
- The pages against a real API, with a real agent that restarts.
- A job with thousands of results: no measurement.
- Dark mode, and the other seven languages in a browser.
- The older server in a browser (tests cover it).
- Playwright end-to-end specs: not run. None names a patch job.

## Pages for a look in a browser

| page | state | what to see |
|---|---|---|
| `/patches#jobs` | several jobs, all organizations | search, sort by Job, Status, Scheduled and Completed, and the address |
| `/patches#jobs&job=<id>` | more than 50 results | Next, a state filter, a search; close, and the list keeps its own search and order |
| the same | a completed update that needs a restart, before and after the device restarts | "waits for a restart", then "Restarted on" |
| the same | a held restart (BitLocker) | the reason under the device, gone after a restart |
| the same | a running job, on page 2 with a filter | read again in place |

## Release note

Patch jobs can now be searched by name and sorted. A job shows each device with its name, state and site, says whether a device that needed a restart has restarted since, and reads its results page by page.

## Decisions for the owner

1. **When a device last started.** Where the time of the last heartbeat is known, its uptime decides, even when the device has reported starts. The brief put reported starts first, but one can be missing, or be off with the clock of the device. Without that time the brief's order holds: the reported start, then the uptime at the last contact. In that last case a restart can be claimed until the next heartbeat, when the device came back without a new uptime. Saying nothing there would be safer, but such devices would then wait for a reported start.
2. **A restart within 5 minutes of the result is not named.** So a device that restarts at once reads "waits for a restart" until it starts again. A smaller margin would do where the heartbeat time is known.
3. **A held restart ends with a restart.** The reason goes from the panel, and the filter no longer finds the row. The stored reason stays.
4. **Counts and a search.** The counts are of the whole job, so the state filters show no number while a search is on.
5. **An older server.** Sorting the jobs falls back to the newest first with a message; a search shows an error with Retry, not unfiltered rows. The panel works as before, with its note on restarts.
6. **Several conditions at once.** The panel can ask the server for any of several states, not for two states together. Such a filter from an old link is refused with a reason.
7. **Created** is a new column of the jobs, hidden at first, so that the default order can be seen and chosen.
8. Opening a job makes two requests: the job, and its page of results.

## Pull request text

Title: `feat(patches): search, sort and page patch jobs on the server, and say whether a device restarted`

```markdown
## Summary

- The list of patch jobs has a search box and sortable heads. Both work on the server and stay in the address.
- A patch job shows each device with its name, state, link and site, and its organization when all are in view.
- A result that needed a restart says "waits for a restart" or "Restarted on <time>".
- The results of a job come page by page, with the state filter, search, sort and counts from the server.

`GET /patches/jobs` takes `search`, `sort` and `order`. `GET /patches/jobs/:id` takes `page`, `limit` (at most 200), `status`, `search`, `sort` and `order`. Without them both answer as before, and each result also has the display name, state, last contact and site of its device, and `restartedAt`.

`restartedAt` is worked out while reading, from the uptime of the last heartbeat or the start that the device reported. A start within 5 minutes of the result is not counted. Nothing new is stored.

## Linked Issues

Refs #14968, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** the Jobs tab of the Patches page

## Type of Change

- [x] New feature

## UI coherence

- Page type: a list with a panel, both already there. The results are updates on devices, not a list of devices.
- Shared parts: `ObjectList`, `FilterBar`, `DeviceCell`, `EntityLink`, `Drawer`, the shared states and date formatter.
- Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.
- New nouns: none.

## Testing

- New route tests on a real database: 30 passed. They cover order and pages, search with `%`, a queued row at work, counts, a reader of one site, another organization, and restarts.
- Other patch job integration tests: 46 passed.
- `src/services/patch*`: 866 passed. API contract tests: 9,669 passed, 3 skipped.
- Web tests for patches, shared parts, locales, and all that read files from disk: 7,051 passed in 380 files.
- Lint of the API and web, and typecheck of the web, the docs and the API source: passed. Of the API tests only the four files changed here were typechecked.
- The new tests were seen to fail on the code before the change.
- Looked at in a browser at 390, 1024 and 1280 with made-up answers from the API.

## Not verified

- The pages against a real API and an agent that restarts.
- A job with thousands of results was not measured.
- Dark mode, and the other languages in a browser.
- Playwright end-to-end specs were not run.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuujdbFrAVemMdWDnk9
```

## Round 2

All four points are done, in two commits on `fix/patch-jobs-from-the-server` (tip `9c5aa9c7`). None turned out to be wrong in the code. No pull request.

| point | what changed | which test shows it |
|---|---|---|
| 1. A restart soon after the update | The comparison moved into one function, `restartAfter` in the new `services/patchJobRestart.ts`. By the heartbeat a start counts from one minute after the result (`UPTIME_LAG_MS`, now exported from `bootReading.ts`). Only a reported start without such a heartbeat keeps the five minutes. With both, the heartbeat decides; the reported time of the same start is shown. | `patchJobReads.integration.test.ts`: "two minutes after it counts by the heartbeat, with and without a reported start, and 30 seconds after does not", and "two minutes after it does not count by a reported start alone, and six minutes after does". The same rules in `patchJobRestart.test.ts`. |
| 2. An uptime without its time | It says nothing now: `restartedAt` is `null` and the row waits. An uptime from before a reconnect is still read at its heartbeat. | Same files: "is not known from an uptime without the time of its heartbeat", "is not claimed by an uptime from before the device came back", and "is never made by a later contact without an uptime". |
| 3. A page asked for before the job was read again | The load itself reads that page once more, at once, for each new read of the job. The older counts are not handed on. If the second read fails, the rows of the first stay under the notice, and the next poll tries again. `onBehind` is gone. | `PatchJobDetail.test.tsx`: "a page that comes after the job ended but was asked for before is read again at once, and only once" (replaces the test that accepted the wait), and "when that second read fails, the rows of the first stay under a notice, without their older counts". |
| 4. Search with `%`, `_` and a backslash | Tests only; the search was right already. | `patchJobReads.integration.test.ts`: "finds only the names that contain …", three cases. |

**Three details**
- When the clock of the device is behind, its reported time can lie before the result although the heartbeat shows a restart after it. Then the time of the heartbeat is shown.
- The restart rule has its own file because the route schemas read constants from `patchJobResultRows.ts`, and would otherwise load the database schema with them.
- The sentence on the 5 minutes in `patch-management.mdx` was corrected, with its entry in `docsIndex.json`.

**Seen red**
- Points 1 and 2: the two new route tests failed on the old code, one because the restart after two minutes was not told, one because a restart was told without the time of a heartbeat. The unit tests were written for the new function and did not run against the old one.
- "Two minutes does not count by a reported start alone, six does" and the reconnect tests passed on the old code too: they guard what was to stay.
- Point 3: both tests failed on the old code, one with the old rows still there, one without the notice.
- Point 4: the tests passed at once. With the escaping taken out for a moment, all three failed.

**What ran**

| check | result |
|---|---|
| Integration tests named `patchJob…` and `siteRestrictedPatchJobs…` | 81 passed, 7 files (35 of them in `patchJobReads`) |
| `src/routes/patches/`, `src/services/patchJob*`, `src/services/oemUpdates`, docs route, `parkedFanout.contract` | 1,325 passed, 40 files |
| Web: `components/patches`, `paletteEntries` and the other palette tests, `pageFilterFieldLabels`, and every web test that reads files from disk (193 of 193 files) | 5,477 passed, 1 todo, 256 files |
| ESLint: all of the web source, and the changed API files | passed |
| Web type check (`astro check`) | 0 errors |
| API source type check | passed |
| Type check of the three API test files changed in this round | passed |

**What did not run in this round**
- The type check of all API tests (it does not fit in the memory here), `pnpm pre-pr` as a whole, and the full set of API contract tests. The counts for those above are from round 1.
- No second review and no new look in a browser.

**Sentences that are different now**

"Pull request text":
- Instead of "`restartedAt` is worked out while reading, from the uptime of the last heartbeat or the start that the device reported. A start within 5 minutes of the result is not counted. Nothing new is stored.": "`restartedAt` is worked out while reading. The uptime of the last heartbeat decides, from one minute after the result. Without the time of a heartbeat the start that the device reported counts, from 5 minutes after the result, because the clock of the device can differ. Nothing new is stored."
- Instead of "New route tests on a real database: 30 passed.": "New route tests on a real database: 35 passed."
- Instead of "Of the API tests only the four files changed here were typechecked.": "Of the API tests only the five files changed here were typechecked."
- Instead of "The new tests were seen to fail on the code before the change.": "The tests of new behaviour were seen to fail on the code before the change."

"Release note": no change.

"Decisions for the owner":
- 1 is settled: the heartbeat decides where its time is known, then the reported start. An uptime without its time is not used any more, so a contact alone never claims a restart. A device that sends neither waits.
- 2 is settled: the five minutes stay only for a reported start that nothing else confirms.
- 3 to 8: no change.
