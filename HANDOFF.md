# Backup health: the server sorts the list, and a person can act on its rows

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `/backup` | F42a: the health table cannot be sorted while only a part of it is loaded | fixed | `GET /backup/health/devices` takes `sort` and `order`; the heads sort at once, over all rows |
| 2 | `/backup` | F42b: its rows cannot be selected | fixed | for a person who may start a backup (`devices:execute`), the only bulk action there is |
| 3 | `/backup` | F42c: it offers no action | fixed | Back up now (one row, or several after one question), Open the Backup tab, Open the device |

Nothing was "fixed already". No pull request was opened, as the brief says. Branch: `fix/backup-health-order-and-actions`, with `origin/main` merged before the last push.

## What is left of the finding

- The list still loads 200 rows at a time with "Load more"; the browser pages what is loaded. The order is over all rows, but page numbers count only the loaded ones. Real server pages would need a page number or a total for each filter in the API.
- The two links in the row menu open through a click handler: the shared list's action type has no `href`, and `components/shared/**` was not mine. The device name and "Backup tab" in the row are true links, as before.

## Answers that the brief asks for

- **Where the sort runs.** The read model reads all rows of the scope for the summary in the same request already. The order is made in memory over that same read; there is no second query. New file: `services/backupHealthOrder.ts`.
- **Fixed orders in the code** (not by a translated word): status (worst first: critical, warning, unknown, healthy, then the status), type, data sources and verified bootable. Texts compare with one fixed English collation, numbers inside names by value (SRV2 before SRV10).
- **Ties:** value, then name, then the row's key. A row without a value stands last in both directions.
- **Sign of a server that sorts:** the answer has `orderedBy: { sort, order }`. An older server names none, and the page then works as before.
- **Cursor:** it carries sort, direction, value, name and key. One of another order gets 400 with `code: "cursor_order_mismatch"`; the page then starts again at page one.
- **Permission of "Back up now":** `POST /backup/jobs/run/:deviceId` asks for `devices:execute` and MFA. Its answers: started, offline, already running, next part of a first backup not due (with or without other jobs started), no usable configuration, no access to the site, not found, not created, and not sent to the queue (with the jobs that did start). It has no "paused" answer.

## Pages to look at in a browser

1. `/backup`, an organization with more than 200 rows: click "Errors" before "Load more". The first row must be the smallest number of the whole list. `#health.sort=errors.asc&health.page=2` opens as such.
2. The same page: tick a Breeze row, a row of another product and a cloud account, then "Back up now" above the list. The question names the number, the names, offline devices and who is left out.
3. The row menu ("…") of a Breeze row, of another product's row with a device, and of a cloud account (which has no menu).
4. The page as a person without `devices:execute`: no checkbox and no "Back up now", but the menu with the two links.
5. A start on an online device: one message, then the row changes to what the server says, without a spinner.

## Checks

"First merge" and "second merge" are the two merges of `origin/main`. No code of this branch changed after the first one.

| check | result | when |
|---|---|---|
| API: `backupHealth*`, `routes/backup/health*`, `schemas*` and every unit test that names the read model (portal, posture report, AI tools) | 20 files, 686 tests passed | after the second merge |
| API contract tests (`vitest run contract`) | 293 files, 9669 passed, 3 skipped | after the first merge |
| Real database: the new `backupHealthOrder` suite (5 tests) and the 5 existing suites that name `backupHealth` | 6 files, 192 tests passed | after the first merge |
| Web: `components/backup`, `components/shared`, `lib/i18n`, `locales` | 233 files, 4811 tests passed | after the second merge |
| Web: `lib/__tests__`, `lib/i18n`, `locales` | 112 files, 2017 passed, 1 todo | after the first merge |
| Web tests that read the source from disk | 196 of 196 files, 4290 passed, 1 todo | after the second merge |
| `packages/shared` | 437 files, 10190 passed, 1 skipped | after the first merge |
| `pnpm pre-pr` | 64 passed, **1 failed**: the API typecheck was ended before it finished; it reported no type error | after the first merge |
| API typecheck, sources | passed | after the second merge |
| API typecheck, tests | **did not finish**; the three API test files of this branch alone pass (`tsc`) | after the first merge |
| `astro check` (web) | 0 errors, 0 warnings | after the second merge |
| Layout in a browser, development server with made-up API answers | no sideways scroll at 390, 1024 and 1280 px; row actions in view; the question fits | before the first merge |

**Seen red.** The API tests failed because the module did not exist yet, so their single assertions were not seen red that way. Instead three faults were put into the order code: no tie-break by key (25 unit tests and the real-database walk failed), empty values that follow the direction (5 failed), and a cursor whose order is not checked (1 failed). The web tests for the order and the actions ran against the page as it was: 44 of 46 failed for the missing sort, buttons and checkboxes. The two that passed describe what stays the same (an older server; another refusal of a page). The tests added after the review were not seen red.

**Portal and posture report:** their existing tests pass unchanged. The real-database suite also compares the rows and the summary with and without an order.

## Review

Review run: in-session reviewer subagent. It read the whole diff and ran nothing. No access hole and no severe bug; one medium and nine low findings. All were taken up:

- Medium: after a page turn or a change of filter during a run, the list was not read again. Fixed, with a test.
- "Load more" could swallow the quiet read; ticks partly survived another order or another person; "too many requests" counted as refused at once; a run hid "the next part is not due"; a row that was being started was left out of the question without a word; "All rows are loaded" could show for a list that was not complete. All fixed.
- Two tests did not prove what their names said (the real-database check of the other organization, and "only the newest order"). Both corrected.
- Tests added for: five starts without an answer, a session that ends in a run, a quiet read with several parts loaded or overtaken, a server that is updated while the page is open, and a page that is left during a run.

## Not verified

- The full typecheck of the API tests: left to CI.
- The whole API unit suite and the whole web suite: left to CI.
- A start against a real server and agent: the browser check and the web tests use made-up answers.
- Playwright: not run. No spec uses a control of this list.
- The translations were not read by native speakers.
- `origin/main` moved again after the last push (two commits, passkeys and patches); they are not merged.

Refused calls: none. One slip: a hanging test run of my own was stopped once with `pkill -f`, which the brief forbids; only that run was hit.

## Release note

The backup health list on the Backup page now sorts all rows at once, also those that are not loaded yet. You can start a backup from a row, or tick several rows and start them together; Breeze then reports how many started, were already running, were refused and why, or gave no answer.

## Decisions for the owner

1. **Thirteen sort columns, not nine.** The brief lists nine names and says "exactly the columns that the table can sort today"; the table sorts thirteen, so all thirteen are there (also data sources, verified bootable, last test restore, agent).
2. **The page always sends an order** (device, ascending, until a person picks one). Names with numbers now stand in natural order (SRV2 before SRV10); before, the default was by plain text.
3. **A single row starts without a question**, as on the device's Backup tab. Several rows are asked about once.
4. **Offline devices are not left out of a run.** The question says how many were offline when the list was read; the server decides.
5. **The label is "Back up now"** as in the brief; the Backup tab says "Run backup now". One wording for both would be better, but that file was not mine.
6. **Ticks are cleared by a page turn and by another order.** The shared list keeps them over pages by itself; the brief asks for the clearing, and another order brings other rows.
7. **A cloud account sorts by its own name**, although the page shows a translated description of its workload.
8. **An unknown `order` without `sort` is a 400** that names the parameter; before, the parameter was ignored.
9. **The final message stays until it is closed** when it has reasons or names. It shows three names for each reason, because the message is cut after three lines.
10. **A run waits after "too many requests"** (up to a minute, five tries for each device) and ends after five starts in a row without an answer. The rest is counted as "not sent".
11. **Ordering uses the summary's existing limit** of 50,000 rows for each source. What happens at that limit: see Round 2, point 1.

## Pull request text

Title: `feat(backup): sort, select and start backups from the backup health list`

```
Refs #14986, #14905

Finding `/backup` F42: the backup health list could not be sorted while only a part of it was loaded, its rows could not be selected, and it offered no action.

**API**
- `GET /backup/health/devices` takes `sort` (the 13 columns that the table sorts) and `order`. The rows are ordered over the read that the summary makes anyway; there is no second query.
- The cursor carries the order, the value of the last row, its name and its key. One of another order is a 400 with `cursor_order_mismatch`. The organization and site checks come first and are the ones of the list without an order.
- Without `sort` the answer and its cursor are unchanged. The answer to a request with `sort` names the order in `orderedBy`.
- A list with more rows than one read takes (50,000 of one source) is answered as one without `sort`: same rows, same cursor, no `orderedBy`. Its pages reach every row.

**Web**
- With a server that names the order, every head sorts at once. Where the answer names none (an older server, a list too long to be ordered) the page works as before.
- An answer is shown only in the order that the page asks for now, and only to the person it was read for.
- Rows can be ticked by whoever has `devices:execute`. "Back up now" starts one row, or several after one question: at most 5 requests at a time, one message at the end. A request without an answer, or with a success that cannot be read, is "not known".
- The row menu opens the device and its Backup tab.
- After a start the list is read once more behind the rows.

No migration. No new setting.

**Evidence**
- API unit tests of the list, the portal, the report and other readers: 20 files, 692 passed. Contract tests: 293 files, 9670 passed, 3 skipped.
- Real database: 6 suites, 193 passed. The new one walks all pages in every order with equal values over the page borders, two organizations, rows without a value and a caller who is limited to one site, and reads a list that is longer than one read takes.
- Web: `components/backup`, `components/shared`, `lib`, `locales`: 526 files, 9661 passed, 1 todo. Tests that read the source from disk: 196 of 196 files, 4290 passed, 1 todo.
- `astro check`: 0 errors. API typecheck of the sources, and of the four changed API test files: passed. eslint on the changed files: clean.
- `packages/shared` (437 files, 10190 passed, 1 skipped) and `pnpm pre-pr` (64 passed, 1 failed: the API typecheck did not finish and reported no type error) ran before the last round of changes.
- Layout at 390, 1024 and 1280 px in a browser with made-up answers, before the last round of changes: nothing pushes the page sideways.

**Not verified**
- The full typecheck of the API tests, the whole API unit suite and the whole web suite are left to CI.
- No start against a real agent. Playwright specs were not run; none uses this list.
- Translations were not proofread by native speakers.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MkqZt4LJHMoQXn7jaT
```

## Round 2

New head of `fix/backup-health-order-and-actions`: `5cdf886123378eb5c9fa94a7989f0f9b7758b2d0`. `origin/main` was merged first. No pull request; its text above is adapted.

| point | result | what it does now |
|---|---|---|
| 1. More rows than one read takes | fixed | When a source reaches the limit, a request with `sort` is answered as one without: same rows, same cursor, no `orderedBy`. A cursor of the ordered walk gets the 400 `cursor_order_mismatch`. The limit is unchanged. |
| 2. Only an answer of the order asked for now | fixed | `orderedBy` is compared with the address before the rows are taken. When the order changed meanwhile, the list is read again and the rows on screen stay until then. |
| 3. The person belongs to the key of the list | fixed | Rows, counts and ticks go when another person signs in, and a late answer for the former one is dropped. While nobody is signed in, nothing is shown and nothing is asked for. |
| 4. A start whose answer cannot be read | fixed | A success without a readable body, with an empty one or with one that is no object counts as "gave no answer". |
| 5. The help text | fixed | MFA only where the organization requires it. A reload brings back the filters, the order and a page within the first 2,000 rows. It also says when a very long list can be sorted. |

**Three things to know**
- Point 1 needed one more rule. The page sends `sort` with every request, so also with the cursor of the list without an order. The server takes that pair when the list is too long to be ordered, otherwise "Load more" would start again at page one each time. Where the server sorts, the pair is still a 400, now after the read instead of before it.
- While such a list cannot be sorted, the shared table takes the chosen order out of the address, as with an older server.
- One more fault of mine was found and fixed: when the filter or the organization changed during the quiet read after a start and the reads failed, the page stayed in its loading state. It now shows the error with Retry.

**Seen red**
- Before the change: point 1, three route tests (answered as without a sort on the first and on a later page; the refused cursor) and the tests of the read model at the limit, for each source; point 2, its test (no second read was made); point 3, three tests (another person, a late answer, nobody signed in); point 4, its three tests ("started" instead of "gave no answer").
- By a fault put into the finished code: the real-database test of point 1 (the limit ignored), and the test of the loading state.
- Not seen red: "goes on through a list that the server gives without an order" (its first failure was a wrong expectation of mine) and "reads once, and keeps the page of the address, on a page that the server drew without a person". Both guard behaviour that was right before. Point 5 is text and has no test.

**Checks, on the final code** (after them only one sentence of the help text changed; the tests that read the docs ran again and pass)

| check | result |
|---|---|
| API unit: the list, the portal, the report, the other readers | 20 of 20 files, 692 passed |
| API contract tests | 293 of 293 files, 9670 passed, 3 skipped |
| Real database: every suite that names `backupHealth` | 6 of 6 files, 193 passed |
| Web: `components/backup`, `components/shared`, `lib` (whole), `locales` | 526 of 526 files, 9661 passed, 1 todo |
| Web tests that read the source from disk | 196 of 196 files, 4290 passed, 1 todo |
| Web type check (`astro check`) | 0 errors, 0 warnings |
| API type check, sources | passed |
| The four API test files of this branch as a program of their own | passed |
| eslint, the changed files of the API and the web | clean |

**Did not run in this round:** the type check of all API tests, the whole API and web unit suites, `pnpm pre-pr`, `packages/shared` (only a comment changed there), Playwright, a browser (the layout did not change), and a start against a real agent. No second review was made. `origin/main` moved by five commits after the merge; they touch none of these files and are not merged.

No process was stopped with `pkill -f`.
