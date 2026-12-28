# Handoff: Operator tasks can be found, OneDrive sorts by share, time files name the device

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/operator` | F2: filter by wait reason, search tasks | fixed | `waitReason`, `needsPerson` and `search` on `GET /ai/operator/tasks`; "Waiting for" and a search field on the page |
| 2 | `/onedrive` | F7: Known Folder Move sorts by number, not share | fixed | new sort key `onedrive.kfmShare`; the old key still works |
| 3 | `/devices/time` | CSV files name no display name and mark no removed device | fixed | #15592 reached `main` during the work; `display_name` and `removed` are the last two columns of both files |

None was fixed already, none needs another API file, none is left.

- Pull request: **#15621**, https://github.com/LanternOps/breeze/pull/15621
- Branch: `feat/operator-task-search-and-small-list-reads`, `origin/main` merged before the last push.
- Size: 36 files, about 750 added lines.
- Both PR comments are posted: the review summary, and `@strix-security review` after the last push.

## Decisions for the owner

1. **"Waiting for a person" is not simply approval + information.** A task also carries `information` while its own agent run is at work. The entry therefore asks with a new fixed parameter, `needsPerson=true`: an approval, or information without a `run` dependency. `waitReason=approval,information` works as the brief describes it, and the "Information" choice finds both kinds. The task page still says for both kinds that a question is to be answered; that text comes from `taskReadService.ts`, which this brief did not open.
2. **One more test file in `apps/api`:** `__tests__/parkedFanout.contract.test.ts` got one entry. The guard asks for a classification of every service that joins `devices`, and the share sort now does (as `securityStatus.ts` does).
3. The English label "Waiting on" of a task is now "Waiting for", also on the task page, so that list, filter and page say the same.
4. Search and "Waiting for" stay when the organization is switched, as the state does.
5. OneDrive: equal shares follow the direction of the sort (names Z to A when descending). Devices without a share are ordered by id among themselves.
6. OneDrive: a link or a remembered sort with the old key still orders by the number of folders, but no column header shows an arrow for it.
7. `removed` in the CSV files says whether the device is removed now, also in the rows of past days. `display_name` is empty when the device has none.

## Review summary

Review run: in-session reviewer subagent (it read the diff and ran no tests). The CSV part came after it and was not reviewed.

| # | Finding | Result |
|---|---|---|
| 1 | "Waiting for a person" also listed tasks waiting for their own agent run | fixed, see decision 1 |
| 2 | A click on a row, "Load more" or Clear within the delay of the search field (300 ms) can be lost, because the list starts to load on that click | left: it comes from the shared `SearchBox` together with the loading state |
| 3 | Spanish search text named the target with another word than the page | fixed |
| 4 | No test for a search that changes during an update or a next page | test added, green at once |

## Query plan

Real database, 10,000 tasks and about 6,000 devices.

- **Task list:** always one statement, whatever the filters. With `waitReason`, `search` or both it reads the same index range and the same number of blocks as the list without filters, and joins and sorts fewer rows. A search has no index of its own: it tests the text of the tasks in the caller's scope. With a site limit there is one index lookup of the device for each task that is left.
- `needsPerson` was added after this measurement and was not measured by itself. It is a condition on columns of the same rows.
- **OneDrive share sort:** one lookup of the state row and one of the device by index for each matching device, inside the one statement, then one sort. The values shown are read for the rows of the page only.
- **CSV files:** no new query.

## Checks

| Check | Result |
|---|---|
| shared `aiOperator.test.ts`, `deviceListColumns.test.ts` | 42 passed |
| API `routes/aiOperatorTasks*`, `services/deviceListQuery`, `services/timeSync`, `offsetPaginationOrdering.test.ts`, `parkedFanout.contract.test.ts`, on the final tree | 670 passed |
| API `aiToolsAiReads.test.ts`, `services/aiOperator/taskRead*`, `routes/timeStatus.test.ts` (in a run of 745) | passed |
| API contract tests (`vitest run contract`) | 9684 passed, 3 skipped |
| Integration `aiOperatorTaskRead`, `deviceListOneDrive*`, `services/timeSync` | 78 passed |
| web `aiOperator`, `onedrive`, `components/shared`, `lib/__tests__`, `lib/i18n`, `locales`, `pageFilterFieldLabels.test.tsx` | 3834 passed, 1 todo |
| the same without `components/shared`, on the final tree | 2303 passed, 1 todo |
| `pnpm pre-pr` | **63 passed, 1 failed.** The failure is the API typecheck, stopped for lack of memory without a type error |
| ESLint (API, web) and `astro check` (web, docs), in `pre-pr` | passed |
| API typecheck in parts: source (`tsconfig.src.json`) and the 8 changed test files | both passed |

`pre-pr`, the contract tests and the integration tests ran before the last merge of `main`. That merge changed no file of this PR.

## Seen red first

| Part | Red | Reason |
|---|---|---|
| Task list, shared validator | 9, later 1 for `needsPerson` | parameter unknown |
| Task list, route | 8, later 3 | no condition in the query, no 400 |
| Task list, web | 11, later 2 | no control, wrong request |
| Task list, integration | 2; `needsPerson` by taking its rule out (1) | filter had no effect; a task waiting for its own run was listed |
| OneDrive, shared, API, web, integration | 1, the missing key, 1, 2 | sort key unknown |
| CSV, unit and integration | 1 and 1 | columns missing |

Green from the start: the test for late answers.

## Not verified

- Nothing was looked at in a browser. The layout at 390, 1024 and 1280 px is not confirmed.
- Playwright was not run. No spec uses a changed control, so none was adapted.
- The complete API typecheck, the whole API and web unit suites and the other integration suites are left to CI. The result of CI was not awaited.
- The new strings in seven languages were not read by a native speaker.

## Pages to look at

| Address | State that shows the change |
|---|---|
| `/operator#tab=tasks&waiting=person` | a task that waits for approval, one with a question, one whose agent run is at work: the last one is not listed |
| `/operator#tab=tasks&waiting=person&q=spooler` | search with a match, then with none (the empty state clears all filters); Back; switch of the organization |
| `/operator#tab=tasks` at 390, 1024 and 1280 px | four controls in one wrapping row |
| `/onedrive`, sorted by Known Folder Move | devices with 3 of 3, 4 of 10 and no folders |
| `/devices/time`, both exports with "Show removed devices" on | last two columns |

## Refused calls

None.

## Private notes

- One private note for the orchestrator: `apps/api/src/services/aiOperator/taskReadQueries.ts`.

## Release note

AI tasks can be searched by objective or target and filtered by what they wait for, "Waiting for a person" included. The OneDrive page sorts Known Folder Move by the share of folders moved. The time synchronization CSV files end with the display name and whether the device is removed.
