# Handoff, round 3: how "Run overdue" behaves when something goes wrong

PR: https://github.com/LanternOps/breeze/pull/15144 (branch `fix/lists-read-everything`, base `main`, `Refs #14905`). Round 2 was reviewed at `77e4ef4961`. Not merged, issue not touched. `main` was merged first, and again before the last checks.

## Points

| # | Point | State |
|---|---|---|
| 1 | The next press reaches the next devices | Done. Order in the server, `online`, `running`, `canStart` in a row, `counts` in the answer. One read of the devices and one of the active jobs for a request. See decisions 1 and 2 |
| 2 | A run has an end | Done. Ten minutes from the yes, checked by the clock before each request |
| 3 | An outage ends the run | Done. A 503 is a refusal only with a `code` that the page knows as a reason |
| 4 | The run belongs to the person | Done. The store follows the user id and compares it before each start |
| 5 | Sign-out sends nothing afterwards | Done |
| 6 | Stop and sign-out count at once | Done. See "Outside the backup page" |
| 7 | The end is seen | Done. The message and the box use the same words |
| 8 | An answer that never ends | Done. 30 s with the body and with the wait for a token. A start that did not leave in that time is "not sent" |
| 9 | `jobIds` in the 502 | Done. The device counts as started and is named under "started only in part" |
| 10 | Health list | Done. A background read reads as many pages as were loaded |
| 11 | Tests for what stayed green | Done, see "Seen red" |

One rule covers points 2, 3, 4, 6 and Stop: `mayGoOn` is asked before anything leaves. A run ends in one place, with one reason.

## Outside the backup page

- `stores/auth.ts`: `fetchWithAuth` takes `beforeSend` (called before each request leaves, also after the wait for a token and before a replay) and `onAnswer` (the status of each answer). Without them nothing changes. `apiLogout`, `apiPrepareCfTerminalLogout` and `mintBearerForSignOut` run the new hooks first.
- `stores/logoutHooks.ts`: `registerSignOutPressedHook`, for work that must stop when the sign-out is pressed.
- `routes/backup/helpers.ts`: `manualRunBlocker`, moved out of the preview of "Run all", which uses it unchanged.

## Requests

| | Before this round | Now |
|---|---|---|
| Before the question | `GET /backup/overdue-devices?limit=500&offset=0` | the same; the answer has `counts` |
| For each device | `POST /backup/jobs/run/:id`, no body, for every overdue device | the same, only for devices that can start now |
| Health list, read again | the first page | as many pages as are on screen |

## Seen red

Written first and red with the code of round 2 (36 tests), for points 1 to 10: the order in the server, the numbers in the question, nothing to start, the state in a row, ten minutes, five starts without an answer (four kinds), the 503, 30 s (three), another person and nobody, the pause of the person before (two), no read after a sign-out, a start that waited for a token, started in part, the messages, the tab text, `jobIds` (two), the health list (two), three ways to sign out.

Point 11, one fault put in at a time and taken out again:

| Fault | Red |
|---|---|
| 429 retried for ever | 1 |
| `Retry-After` not capped | 1 |
| The message is always green | 5 |
| The message is also shown on the page itself | 2 |
| A failed read without a page is silent | 1 |
| "Stopped" although all were asked | 1 |
| "Stopping" not shown / forgotten at the next answer | 1 / 1 |
| An old result stays after leaving / at a new press | 1 / 1 |
| A second mounted page is not counted | 1 |
| A refresh for another organization | 2 |
| No overdue device left at the second read | 1 |
| A read that was never sent shows the error | 1 |

Also with a fault: no ten minutes, the count of missing answers never starts again, the pause of the person before stays, a late 429 of the person before, no check before a request, no check before a replay, no stop at the press of the sign-out.

For the review findings: a start turned away for its token, the notices of the health list, the names in the message, a backup under way in part.

## Review

Review run: in-session reviewer subagent, on the commit of this round, before the fixes. Six findings, all fixed: see the comment on the pull request. It did not see the commit with the fixes.

## Checks

| Check | Result |
|---|---|
| web `src/components/backup` | 1,205 passed |
| web `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `src/stores`, `src/components/auth`, `layout/Header` | 3,243 passed, 1 todo |
| web lint (through `pnpm pre-pr`), `astro check` | passed |
| API unit suites `src/routes/backup` | 1,802 passed |
| API integration, new `backupOverdueDevices.integration.test.ts` (two organizations, a person limited to one site, a person who asks for another organization, the order, 125 overdue devices) | 7 passed |
| `node --test .github/scripts/*.test.mjs` | 1,652 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: `typecheck @breeze/api` ran out of memory. **It did not pass here and is left to CI.** The changed API files and their tests were type-checked on their own: no errors |

These ran after the last code change. Before the last changes, which touch only the backup page and `fetchWithAuth`: `automations` and `pam` 694, `scripts` and `MonitorEditor` 719, `security` 688, API contract tests 9,480 passed and 3 skipped.

The failed step also named one error, a package that `main` had added and that was not installed here (`imapflow`). It was installed afterwards; it has nothing to do with this branch.

## Not verified

- Nothing was looked at in a browser. That includes a sleeping computer and a hidden tab: the tests move the clock instead.
- Browsers slow the timers of hidden tabs down, some to one a minute. A long run in a hidden tab then ends after ten minutes with a rest that is "not sent". The page asks to keep the tab open **and in view** for that reason.
- The contract tests, the whole API unit suite, the whole web suite and the other integration suites were left to CI in this round.

## Decisions for the owner

1. **A backup in several parts.** A device counts as "under way" as soon as one part (for example files) has a job that is pending or running, as the point says. "Run all" is looser: it starts the parts that have no job yet. Such a device is therefore left out of "Run overdue" until its job has ended.
2. **Devices without a usable backup configuration** are a fourth group at the end, with a line of their own in the question. They cannot start and would otherwise stand first for good.
3. **Devices that start and fail each time** stay overdue the longest. Once their failed job has ended they come first again. With 500 of them the rest waits. The job in the background that comes later can remember them.
4. **An offline device that also has a waiting job** stands with the offline ones.
5. **Left over** counts every overdue device that was not in the run, also offline ones and those under way. So a run is green only when no device is left overdue without a start.
6. When the session store has already signed the person out, the result of the run is dropped (point 4). The sentence "sign in again to start the rest" is only seen when the session still stands.

## Release note

- Backup: "Run overdue" starts the devices that are online, the longest overdue first, and says how many are offline or already running a backup.
- Backup: a run of overdue backups ends after ten minutes, when the server stops answering and when you sign out, and says what was not sent.

## Refused calls

None in this round.
