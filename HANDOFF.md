# Handoff, round 2: seven lists read everything, or say what they show

PR: https://github.com/LanternOps/breeze/pull/15144 (branch `fix/lists-read-everything`, base `main`, `Refs #14905`). Round 1 was reviewed at `23d683bfc6`. Not merged, issue not touched. `main` was merged first, and once more before the checks.

## Points

| # | Point | State |
|---|---|---|
| 1 | Runs of a script with a status chosen | Done |
| 2 | Refresh behind the open tab | Done. The spinner stands only in the overview, only before the first data |
| 3 | Limits, progress and Stop of "Run overdue" | Done; see decision 1 |
| 4 | The question keeps its organization | Done |
| 5 | 500 overdue devices for one request | Done. The dialog keeps 25, 50 and 100 |
| 6 | One refresh every 3 s for events | Done, for the overview tab; the other tabs as before |
| 7 | The job form offers each page | Done |
| 8 | Smaller ones | Done |
| 9 | Tests for what stayed green | Done, see "Seen red" |

### How point 1 knows that runs can still change

`GET /scripts/:id/executions` filters by every status but `cancelling`. The open runs are therefore all runs less the finished ones (completed, failed, timeout, cancelled): five counts with `limit=1`. "All" is counted after the others, so a run that starts or ends in between counts as open. Before each read at the slow pace the page makes these counts, then reads the list, and stops only when no run was open **and** that read succeeded. A count that fails means "go on". It does this for every chosen status that the server filters by, not only the finished ones. A run started somewhere else after the page stopped is not noticed until the page is read again, as with no filter.

## Requests of "Run overdue", before and after

| | Reviewed state | Now |
|---|---|---|
| Before the question | `GET /backup/overdue-devices?limit=100&offset=N`, up to 100 pages, twice when the list changed | `GET /backup/overdue-devices?limit=500&offset=0&orgId=<asked>`, one request |
| After the answer yes | none | the same read once more, only when the question was open for more than 60 s |
| For each device | `POST /backup/jobs/run/:id?orgId=<asked>`, no body | the same |
| How many from one press | up to 10,000 | up to 500 (`OVERDUE_RUN_MAX`) |
| Pace | four at a time | four at a time and at most 5 a second, over all organizations of the page |
| After 429 | that device waits (10 s without `Retry-After`) | every start waits (`Retry-After`, or 60 s); up to six tries for a device |
| After 401 or "MFA required" | the next device is asked | nothing further is sent |
| After the run | `GET /backup/dashboard`, `GET /backup/usage-history?days=14` | the same |

Also new: `Retry-After` is in `CORS_EXPOSE_HEADERS`. A list read in several pages asks for the last row of each full page once more (`limit=1`): 10 pages make 19 requests.

## Seen red

Written first and red before the code: polling with a status chosen (six tests), the 3 s of the overview, exchanged rows with the same total (two), rows of each page and the failure text in the job form, 500 rows and `Retry-After` in the API, 500 rows in the integration test. For the review findings: sign-out, a session that cannot be renewed just now, an older failed read, a failed check of a list, a failed read after the last run, the health list (two).

The new store of "Run overdue" replaced the old code, so its tests could not run against that. They were seen red by putting one fault in at a time and taking it out:

| Fault | Red |
|---|---|
| Overdue devices read without the organization, in the dialog / before the question | 1 / 1 |
| No waiting after 429 / 10 s without the header | 2 / 1 |
| No refresh after the run | 1 |
| A 401 / "MFA required" does not stop the run | 1 / 1 |
| No pace / a pace for each organization | 6 / 1 |
| No limit of 500 | 2 |
| The question survives a change of the organization | 2 |
| An old question is not read again | 2 |
| Stop does nothing | 2 |
| The whole page becomes a spinner at a refresh | 2 |
| Green although a device gave no answer | 1 |
| Job form: a late list of another organization / a cut list called complete | 1 / 1 |
| Jobs: a failed / a changed background read is not said | 1 / 1 |
| Jobs: an automation of a monitor opens by its address | 1 |
| Runs: the old count beside the new filter | 1 |
| A page past the end says "none": runs, threats, incidents, overdue devices | 1 each |
| The route takes an organization that is not the person's | 1 |

The four tests for a page past the end were red with the reviewed code too: "none" was on screen for one drawing between two pages. That is fixed.

**The foreign organization:** the route did not answer with an empty list in the integration test. A person with `organizations:read` gets the same refusal (400) from it as from the overview, and did before this round. There was nothing to change, and the new test holds it.

**Never seen red:** stopping during the wait after 429, leaving the page between a late yes and the read (two tests), and `readAgain` of the job list.

## Review

Review run: in-session reviewer subagent, on the new commits only; it did not see the commit with the fixes. Seven findings:

| Finding | Result |
|---|---|
| The next press takes the same first 500 devices | Not changed, decision 1 |
| A run survives a sign-out | Fixed |
| A failed check of a list lost the list | Fixed |
| Polling could stop after a failed read | Fixed |
| The health list lost its rows at a failed refresh, and took late answers | Fixed. After a refresh it begins at its first page again, as before |
| An older read could end a newer press | Fixed |
| "Sign in again" for a session that is only not renewable just now | Fixed, own text |

## Checks

| Check | Result |
|---|---|
| web `src/components/automations`, `src/components/pam` | 694 passed |
| web `src/components/scripts` and `monitoring/MonitorEditor` | 719 passed |
| web `src/components/security` | 688 passed |
| web `src/components/backup` and `src/lib/readWholeList.test.ts` | 1,171 passed |
| web guards `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 1,802 passed, 1 todo |
| web lint (through `pnpm pre-pr`), `astro check` | passed |
| API unit suites `src/routes/backup` and `src/services/corsPolicy.test.ts` | 1,815 passed |
| API integration, new `backupOverdueDevices.integration.test.ts` (two organizations, a person limited to one site, a person who asks for another organization, 125 overdue devices) | 6 passed |
| API contract tests, `npx vitest run contract` | 9,480 passed, 3 skipped |
| `pnpm pre-pr` | 58 passed, 1 failed: `typecheck @breeze/api` ran out of memory. **It did not pass here and is left to CI.** The three changed API test files were type-checked on their own: no errors |

All of them ran after the last code change. The last merge of `main` came after them and touches no file of this PR.

## Not verified

- Nothing was looked at in a browser. That includes whether the result of a run that ended with the session is seen before the sign-in page replaces the page.
- A full reload of the page, or closing it, ends a run without a message. Two browser tabs each have their own pace.
- The whole API unit suite, the whole web suite and the other integration suites were left to CI.

## Decisions for the owner

1. **More than 500 overdue devices.** A press always takes the first 500 in the order of the list. Devices that are offline stay overdue and stay first, so with 500 of them the button never reaches the rest. The result says how many are left. Possible next steps: go on after the last device of the run before, or list the devices that can start first. Both change the wording of the question, so this was not decided here.
2. When the page is left between a late yes and the second read, and the number is another one, nothing is started and a message says so.
3. When only the devices changed and their number did not, the devices of the newer list are started without another question.

## Release note

- Backup: "Run overdue" starts up to 500 devices at a steady pace, shows how far it is, can be stopped and goes on when you leave the page.
- Backup: a refresh no longer closes the tab you work in.
- Jobs: the job form offers scripts and software while the rest of the list is still being read.
- Scripts: the list of runs keeps itself up to date with a status chosen.
- Privileged Access: many live events at once no longer reload the overview for each of them.

## Refused calls

None in this round.
