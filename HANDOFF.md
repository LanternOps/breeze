# Wave 2b (#15458): the scheduler's step and the start

Branch `feature/15447-deployment-policy-windows/wave-15458`, from `4604404c`. No pull request was opened, as asked.
Nothing was aborted: the design fits the code.

## First: one addition to the contract (please confirm)

The plan wants three answers from two columns: "no window", "opens too late" and "not looked up". The columns of a
row that was never looked up and of one without a window were the same (`window_opens_at` empty). The smallest change
that keeps the names and types: **a check that finds no window writes its own time into `window_closes_at`** and
leaves `window_opens_at` empty. No other code read these columns.

| `window_opens_at` | `window_closes_at` | Means | `windowReason` |
|---|---|---|---|
| empty | empty | not looked up yet | `null` |
| empty | set | no policy gives a window; the time is that of the check, **never a date to show** | `none` |
| after `window_wait_until` | set | the next opening is after the 35 days | `opens_too_late` |
| `window_wait_until` + 24 hours | empty | a policy, but no opening in reach; a mark, **never a date to show** | `opens_too_late` |
| anything else | set | the window found last | `null`, or `earlier_install_may_run` |

So: show an opening only when both columns are set. Nobody should read them by hand: `windowReasonOf` does.

## What the next waves get

`services/policyWindowStart.ts`

```ts
export type WindowReason = 'none' | 'opens_too_late' | 'earlier_install_may_run';
export function windowReasonOf(
  row: Pick<InstallRow, 'status' | 'deviceCommandId' | 'windowNextCheckAt' | 'windowWaitUntil'> & { windowOpensAt: Date | null; windowClosesAt: Date | null },
  command: { status: string; executedAt: Date | null; deliverBy: Date | null; result: unknown } | null, // the one the row names
  now: Date,
): WindowReason | null;                                          // null: a window to show, not looked up, or not waiting
export type WindowFinding =
  | { found: 'open'; opensAt: Date; closesAt: Date } | { found: 'later'; opensAt: Date; closesAt: Date }
  | { found: 'out_of_reach' } | { found: 'none' };
export function findingOf(window: DeviceWindow | null, now: Date): WindowFinding;
export const MIN_TIME_LEFT_MS: number;                           // 15 minutes
export function windowDeadline(closesAt: Date, waitUntil: Date): Date;
export function startDueDevices(deploymentId: string, due: readonly DueRow[]): Promise<StartReport>; // own transaction; throws inside a DB context
export function setNextChecks(checks: readonly NextCheck[]): Promise<void>; // the only writer of the two columns of a waiting row; caller holds the rows
export function lockDueRows(rows: readonly DueRow[]): Promise<LockedRow[]>;
export function postpone(rows: readonly DueRow[]): Promise<void>;
export function databaseNow(): Promise<Date>;
```

`jobs/policyWindowStarts.ts`

```ts
export const NO_WINDOW_REACHED: string;
export const OPENS_AFTER_THE_WAIT: string;
export function runPolicyWindowStep(options?: { limit?: number; between?: () => Promise<void> }): Promise<{ read: number; started: number; ended: number }>;
export function endOfWait(row): { status: 'failed' | 'cancelled'; message: string | null } | null;
export function dueRows(after: { nextCheck: string; id: string } | null, limit: number): SQL;
```

**Texts a row can end with here**

| Case | Status | Text |
|---|---|---|
| 35 days over, an install was queued once (`dispatched_at` set), or a window was there and not used | failed | "The install could not begin on this device in its maintenance windows in 35 days. The device was offline, or not ready in time. The software was not installed." |
| 35 days over, no window at the last check, or never looked up | failed | "No maintenance window reached this device in 35 days. The software was not installed." |
| 35 days over, opens later | failed | "The next maintenance window of this device opens after the 35 days of this deployment. The software was not installed." |
| in another organization | cancelled | "The device moved to another organization. The software was not installed." |
| decommissioned | cancelled | "The device was decommissioned. The software was not installed." |
| the package is not the chosen one any more | failed | the texts of the other schedules: "Software version no longer exists", "Software catalog item no longer exists", "Install method no longer exists", or that of `dependencyFingerprintError` |
| a refusal in the fan-out | failed | the reason of the refusal, as for the other schedules |
| the person who started it lost the permission | cancelled | written at the claim: `cancelledMessage('scope_changed' \| 'requester_inactive')` |

- **3a**: use `findingOf` so that the preview and the step agree on "15 minutes left" and "no opening in reach".
  "Opens too late" is `opensAt` after the end of the wait, or `out_of_reach`.
- **3b**: `windowReason` is `windowReasonOf`. `windowTimezone` is not stored: take it from
  `readDeviceWindows(ids, now).get(id)?.timezone` (no DB write, the caller's own context). It is the zone of the policy
  that applies now, which can differ from the one of the last check for up to 15 minutes. The stored times are instants,
  so they stay right. The create must set `window_next_check_at` (now), `window_wait_until` and the
  `dependency_fingerprint`; the start ends the devices as "changed" without a matching fingerprint.
  Ask `serverFeatureReady('policy_window')` before anything is written.
- **3c, 4a**: a retry empties the two columns (round 2): `windowReason` is `null`, "not looked up yet", until the next
  check, within a minute.
- **5**: nothing new to call; the step and the texts are the same for every caller.
- **Clocks**: due, end of the wait, 15 minutes left, next check, `dispatched_at`, and "may an earlier install still
  run" all use the clock of the database (`clock_timestamp()`). The 40 seconds of a step use the clock of the process,
  compared only with itself.
- **The other branch that fills `SERVER_FEATURES`**: keep both lines, one each. This branch removes the entry of
  `SERVER_FEATURES` in `processLocalState.registry.ts`, because a list that is not empty needs none.

## Asked for, and where it stands

- Task 1, the step: done. 500 rows, four rounds, oldest first, guard in microseconds, gives way between batches.
- Task 2, the ends: done, one test for each text.
- Task 3, the start: done, eight steps in the order of the plan.
- Task 4, errors and refusals: done. The next check in 5 minutes is written in the transaction of the start.
- Task 5, nothing waits for the start: done. Writes on a second connection while a start is open: only the audit of a
  refusal by partner trust (its foreign key takes a key share on the organization, which goes together with the share
  lock). The restore point is in the start's own transaction; the audit of a command comes after the commit. Tested
  with a pool of two, also with that refusal.
- Task 6, the person who started it: done, no new code was needed; proven by a test.
- Task 7, the feature name: done, a commit of its own. After it only entries of the contract tests and texts changed.
- Task 8, measured: see the pull request text.
- Sent once, then retried: starts at once, named in a comment and a test, no wait added.
- The counter of rows past their limit stays zero in the whole run from waiting to finished.

## Deviations from the plan

1. `window_closes_at` as the mark of "no window" (top of this file).
2. **A limit of 40 seconds.** No start and no round begins later than that; the rest is due in the next minute, oldest
   first. The plan says to lower the rows per round when a run takes longer than its minute. Fewer rows would also
   slow the cheap rows, those that only get a new check, below what 10,000 waiting devices need.
3. **A deployment that stays locked for 3 seconds** moves its devices 5 minutes, like any other error of a start; the
   spec says they are due again.
4. **A read error is tried once more for each deployment** before its rows move 5 minutes, so that one bad device does
   not hold up other organizations.
5. **When the package changed and another path holds a waiting row**, one due row stays as it is, so the next minute
   ends the rest (§2.3 asks for that; the plan names no way).
6. Changed outside the files of the wave, because a test or the code needed it: `export` on `ENDED_BECAUSE`
   (`softwareDeploymentDeviceExit.ts`), the index in `db/schema/software.ts` and its migration, the name of that index in
   `softwareDeploymentSweep.integration.test.ts`, one line in `.github/scripts/integration-suites.txt`, two entries in
   `parkedFanout.contract.test.ts`, one removed entry in `processLocalState.registry.ts`, a mock of the step in the two unit
   tests of the scheduler, and the empty list in `agentCommandRelayPermit.integration.test.ts`.

## Decisions for the owner

1. Is the mark for "no window" fine, or should it be a column of its own? I took the mark: no migration, one reader.
2. Is the limit of 40 seconds fine, in place of fewer rows per round?

## To look at in a browser

Nothing. No page and no route changes, and no deployment of this kind can be created before wave 3b.

## Release note

None, as the plan says.

## Known and accepted

- A device whose status alone changes to decommissioned while its start is open can get a queued command. The claim
  refuses it.
- A start pushes to its online devices one after the other after its commit. The limit of 40 seconds is checked
  between starts, not inside one.
- When the package changed and somebody holds a row at that moment, the rest may end only at the next opening of a
  device of the deployment.

## Review

Review run: in-session reviewer subagent, on the diff from the start commit. Nothing that must be fixed. Fixed: a read
error of one deployment held up the whole batch; no test for the push; no test for package managers; rows that were
held when the package changed waited too long; a failing postpone ended the step; a guessed sleep in a test; two
comments. The feature name was missing at that time and came with its own commit.

## Checks

- `softwareDeploymentPolicyWindowStart` and `softwareDeploymentSweep`, after the last commit: 2 files, 138 tests passed (70 and 68)
- `softwareDeploymentPolicyWindowStart` with both `softwareInstallLockOrder*` files, ten times: 3 files, 148 tests passed each time, no deadlock in any log
- every `softwareDeployment*` and `softwareInstall*` integration file, `agentCommandRelayPermit`, `serverFeatures*`, `orgMerge` and the migration ones: 24 files, 844 tests passed
- all contract tests, `src/jobs/software*`, `src/jobs/policyWindow*`, `src/jobs/staleCommandReaper*`, `src/services/softwareDeployment*`, `src/services/policyWindow*`, `src/services/serverFeature*`, `src/services/instanceRegistry*`: 336 files, 10,732 tests passed and 2 failed; the two asked for the entries in `parkedFanout` and `processLocalState`, and both files pass since (23 tests)
- `src/db` migration tests: 26 files, 3,620 tests passed
- `integration-suites.test.mjs`: 26 passed
- `pnpm db:check-drift`: passed
- `pnpm pre-pr`: 60 passed, 2 failed. The API typecheck found two type errors in the new test file; they are fixed, and its command (`tsc --build tsconfig.tests.json`) ends without an error since. `golangci-lint` could not build a package for want of a system header; no Go file changed.

**Seen red:** with a step that does nothing, 61 of 63 tests. Then one change at a time in the code, each with a failing
test: check-time guard, earlier install, earlier success, skip on the organization, lock on the organization, lock on
the devices, organization filter, push, second read after an error, the row that stays due. The locks on the
organization and on the devices were not caught at first; two tests were added for them. `this build names
policy_window` was red before the name.

**Refused calls:** none that a result depends on.

## Not verified

- The whole API unit suite, the web suite and the full integration suite: left to CI.
- `golangci-lint`: left to CI (see above).
- `pnpm pre-pr` was not run again as a whole after the two type errors were fixed; only the typecheck was.
- No real agent took part. The push is a stand-in that records what it gets, and the heartbeat and the answer call the server's own functions.
- The cost with 10,000 devices is measured on the test stack with copied devices of one organization and one window. Many different windows in one batch were not measured.

## Pull request text

Title and body in one block, title first:

````text
feat(api): start devices when their own maintenance window opens (wave 2b)

## Summary

- The software deployment scheduler gets a second step. Once a minute it takes the devices of `policy_window` deployments whose next check is due, oldest first. It ends those whose 35 days are over or that left the deployment, gives every other one a new check time, and starts those whose window is open now.
- A start is one transaction for at most 100 devices of one deployment. It decides under its locks, asks for the windows again, and queues each install with a deadline five minutes before the window ends. The pushes go out after the commit.
- This build names `policy_window` in `SERVER_FEATURES` (last feature commit). No route accepts such a deployment yet, so nothing changes for a person.

The other schedules keep every outcome, text, count and order. A test for that was green before the first change and is green after it. An error of either step does not stop the other one.

**How a device cannot start twice, and cannot wait for ever**

- The start waits only for the deployment, while it holds nothing. Organization, devices and result rows are locked with `SKIP LOCKED`; what somebody else holds is looked at again in a later minute.
- It takes only rows that still are what the scheduler read: pending, same attempt, same check time and same end of the wait, compared in microseconds.
- The organization keeps a share lock until the commit, so no merge can begin between the decision and the queue. A device must be in the deployment's organization under its own lock.
- `device_command_id`, `dispatched_at` and the empty check time are written in the transaction that creates the command.
- After an error the next check is in five minutes, written in the same transaction where only one device failed.
- An install that may still run on the device holds the next one back for twice the install timeout. One that was sent once and given back does not; the plan accepts that rare case, and a comment and a test name it.

**Writes on a second connection while a start is open:** only the audit of a refusal by partner trust. A start finishes with a pool of its own connection plus one; the test covers that refusal too.

**Different from the plan**

- A check that finds no window writes its time into `window_closes_at`. Without it "no window" and "not looked up yet" looked the same. `windowReasonOf` is the one reader.
- No start and no round begins after 40 seconds of the step. What is left is due in the next minute.
- After a read error each deployment is read once more by itself, so that one of them does not hold up the others.
- A deployment that stays locked for 3 seconds moves its devices 5 minutes, like any other error of a start.
- When the package changed while another path holds a waiting row, one due row stays, so that the next minute ends the rest.

**Files outside the wave's list, each because a test or the code needed it:** an `export` on the texts in `softwareDeploymentDeviceExit.ts`, one partial index (schema and migration), the name of that index in the sweep's plan test, one line in `integration-suites.txt`, two entries in `parkedFanout.contract.test.ts`, one entry removed from `processLocalState.registry.ts`, a mock of the step in the two unit tests of the scheduler.

## Measured

On the test stack, 10,000 waiting rows beside 10,000 pending rows of another schedule:

| Read | Before | With the new index |
|---|---|---|
| The step, 2,000 rows due | range of the partial index of the next check | the same |
| The step, nothing due | 11 buffers | 11 buffers |
| The sweep | the whole table: 20,000 rows thrown away in each of its two parts | only the 10,000 open rows of this schedule |

The sweep read `deployment_results` from end to end, so this adds `deployment_results_open_window_rows_idx` on `(id)` for open rows of policy window deployments, built `CONCURRENTLY`. When every waiting row names a command, the sweep reads three more buffers for each.

| One run | Rows read | Statements |
|---|---|---|
| 2,000 windows that open at the same minute, one deployment | 2,000, 20 start transactions | about 36,000, or 18 for each device, nearly all in the existing fan-out |
| 2,000 due rows with a closed window | 2,000, four rounds | 85 |

With the limit of 40 seconds, 1,500 of the 2,000 devices started in the first run, and the others stay due for the next one.

## Linked Issues

Closes #15458
Refs #15447

## Merge Danger

**Door:** two-way. The migration adds one index and changes no data.

**Blast radius:** software deployments. Only `policy_window` ones, which no route can create yet.

## Type of Change

- [x] New feature

## Testing

- [x] Added new tests
- [ ] Manual testing: none, no page changes

- `softwareDeploymentPolicyWindowStart` and `softwareDeploymentSweep`, after the last commit: 2 files, 138 tests passed (70 and 68)
- `softwareDeploymentPolicyWindowStart` with both `softwareInstallLockOrder*` files, ten times: 3 files, 148 tests passed each time, no deadlock in any log
- every `softwareDeployment*` and `softwareInstall*` integration file, `agentCommandRelayPermit`, `serverFeatures*`, `orgMerge` and the migration ones: 24 files, 844 tests passed
- all contract tests, `src/jobs/software*`, `src/jobs/policyWindow*`, `src/jobs/staleCommandReaper*`, `src/services/softwareDeployment*`, `src/services/policyWindow*`, `src/services/serverFeature*`, `src/services/instanceRegistry*`: 336 files, 10,732 tests passed and 2 failed; the two asked for the entries in `parkedFanout` and `processLocalState`, and both files pass since (23 tests)
- `src/db` migration tests: 26 files, 3,620 tests passed
- `integration-suites.test.mjs`: 26 passed
- `pnpm db:check-drift`: passed
- `pnpm pre-pr`: 60 passed, 2 failed. The API typecheck found two type errors in the new test file; they are fixed, and its command (`tsc --build tsconfig.tests.json`) ends without an error since. `golangci-lint` could not build a package for want of a system header; no Go file changed.

Seen red first: with a step that does nothing, 61 of the 63 tests that the integration file had then failed; the other two are the baseline and "a row that is not due is not read". Seven tests came later, after the review. Each of these was also taken out of the code, and a test failed: the check-time guard, the wait for an earlier install, the look at an earlier success, `SKIP LOCKED` on the organization, the organization's lock, the devices' lock, the organization filter, the push, the second read after an error, the row that stays due when the package changed. Not seen red: the package manager test. A stronger lock on the devices made the heartbeat test fail.

Review run: in-session reviewer subagent. Nothing that must be fixed; four points were fixed (a read error of one deployment, tests for the push and for package managers, the feature name).

## Not verified

- The whole API unit suite, the web suite and the full integration suite: left to CI.
- `golangci-lint`: left to CI (see above).
- `pnpm pre-pr` was not run again as a whole after the two type errors were fixed; only the typecheck was.
- No real agent took part. The push is a stand-in that records what it gets, and the heartbeat and the answer call the server's own functions.
- The cost with 10,000 devices is measured on the test stack with copied devices of one organization and one window. Many different windows in one batch were not measured.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] No new table

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuudgQcgodav9u3nQgD
````

## Round 2

Four points of an independent review, one commit each, on the same branch, and a fifth one from the wave that reads the
columns. Point 5 changes the last lines of `windowReasonOf`. No signature and no text changed.

### What changed

1. **The package changed, and an earlier install of a device succeeded** (`f279bc84ab`). `endWaitingDevices` leaves such
   a row out, with the same test of the command as `chooseStartable` (one function, `succeededBefore`). Its next check is
   in 5 minutes, it counts as waiting in the report of the start, and the sweep completes it.
2. **The start does not wait for the person who made the deployment** (`302c5b3b38`). The command does carry that
   person: the start passes the `created_by` of the deployment on, and `queueCommand` writes it. The start now takes the
   row once, after the organization and before the devices, with `FOR KEY SHARE SKIP LOCKED`. When it is held, the due
   devices are checked again in 5 minutes. A deployment without a person takes no such lock. The column of the deployment
   is a foreign key too, so a row that is not found is always one that is held. The comment at the top of the file
   names the person now.
3. **A retry forgets the last check** (`f296e5eb22`). `retryPolicyWindowDeployment` sets `window_opens_at` and
   `window_closes_at` to null. Two comments in `policyWindowStart.ts` say so now: the one of `windowReasonOf` and the one
   of `setNextChecks`, which called itself the only writer of the two columns.
4. **Two tests** (`e65ce48d27`). (a) The person loses only the permission and stays an active member: the later device
   ends as cancelled with `cancelledMessage('scope_changed')`. (b) A push that finds no connection after the commit: the
   command is queued again, the next heartbeat gets it, and the one after that gets nothing.

### Seen red

- Point 1, on the code before: the step ended 2 devices instead of 1.
- Point 2, on the code before: "the path waits for a lock: insert into device_commands".
- Point 3, on the code before: both cases, "no window" and "opens too late", kept their mark.
- Point 4 tests what the code already did, so both passed at once. Each was then seen red with its behaviour taken out
  for one run: the check of the permission at the claim, and the return of a command whose push failed.

### Checks

- `softwareDeploymentPolicyWindowStart` with both `softwareInstallLockOrder*` files, ten times: 3 files, 152 tests passed each time, no deadlock in any log
- every `softwareDeployment*` integration file, `orgMerge` and `agentCommandRelayPermit`: 15 files, 662 tests passed. In it: `softwareDeploymentPolicyWindowStart` 74, `softwareDeploymentCancelRetry` 87, `softwareDeploymentSweep` 68
- all contract tests, `src/jobs/software*`, `src/jobs/policyWindow*`, `src/services/softwareDeployment*`, `src/services/policyWindow*`: 319 files, 10,357 tests passed, 3 skipped
- eslint on the changed files: no finding
- API typecheck with the tests (`tsc --build tsconfig.tests.json`): no error

Not run: the whole API unit suite, the web suite, the other integration suites and `pnpm pre-pr` as a whole. They are
left to CI.

### Corrected paragraphs of the pull request text

Under "How a device cannot start twice, and cannot wait for ever", the first bullet, and one new bullet after the last:

````text
- The start waits only for the deployment, while it holds nothing. The organization, the person who made the deployment, the devices and the result rows are locked with `SKIP LOCKED`; what somebody else holds is looked at again in a later minute, or in 5 minutes when it is the organization or the person.
- When the package changed, every waiting device ends, but not one whose earlier install succeeded: the sweep completes that one.
````

Under "Summary", a new last bullet:

````text
- A retry of a `policy_window` deployment empties what the last check of the windows found, so the device counts as not looked up yet until its next check, within a minute.
````

"Files outside the wave's list", with this added at the end:

````text
Also two lines in the retry of `policy_window` deployments (`softwareDeploymentLifecycle.ts`), with their test in `softwareDeploymentCancelRetry.integration.test.ts`.
````

Under "Testing", above the list of results, which is from before the second review:

````text
After the second review:

- `softwareDeploymentPolicyWindowStart` with both `softwareInstallLockOrder*` files, ten times: 3 files, 152 tests passed each time, no deadlock in any log
- every `softwareDeployment*` integration file, `orgMerge` and `agentCommandRelayPermit`: 15 files, 662 tests passed. In it: `softwareDeploymentPolicyWindowStart` 74, `softwareDeploymentCancelRetry` 87, `softwareDeploymentSweep` 68
- all contract tests, `src/jobs/software*`, `src/jobs/policyWindow*`, `src/services/softwareDeployment*`, `src/services/policyWindow*`: 319 files, 10,357 tests passed, 3 skipped
- eslint on the changed files: no finding
- API typecheck with the tests (`tsc --build tsconfig.tests.json`): no error
````

The last sentences of "Seen red first", added:

````text
Added after a second review, each seen red before its fix: a device whose earlier install succeeded when the package changed, a held row of the person who made the deployment, a retry after "no window" and after "opens too late". Two more tests cover what the code already did, and failed with that behaviour taken out: a person who loses only the permission, and a push that fails after the commit.
````

"Review run", in place of the paragraph:

````text
Review run: in-session reviewer subagent. Nothing that must be fixed; four points were fixed (a read error of one deployment, tests for the push and for package managers, the feature name). An independent review then found three small points and two missing tests; all are done.
````

A new section before "Checklist":

````text
## Known and accepted

When the package changed and somebody holds a row at that moment, the rest may end only at the next opening of a device of the deployment.
````

### Point 5: `earlier_install_may_run` ends with its window

Commits `4235b916c6` and `d9ee171909`. The second one corrects an assertion of the new test and the line breaks of a
comment: a window begins at a whole minute, so the time left in the test is 29 to 30 minutes. At the first commit alone
that test fails; the code is the same in both.

- `windowReasonOf` answers it only while the window is open (`windowOpensAt <= now < windowClosesAt`), then `null`. Only
  the last lines of the function changed: `const isOpen` is new, and the `return` uses it.
- `setNextChecks`: for a row with `notBefore` the next check is the earlier of the safe start and the end of the window.
  `chooseStartable` passes the same as before. The check at the end finds the next opening. Nothing starts before the
  safe start: every start asks `earliestSafeStart` again. The comment of `notBefore` is corrected.
- **Seen red**, on the code before: the reason at the end of the window and after it (2 unit cases), and the next check,
  which was the safe start and not the end of the window. The test goes on: the check at the end writes the next
  opening and starts nothing, and a window that opens before the safe start starts nothing either, with its next check
  at the safe start. The test of a safe start inside the window is unchanged and passes.

Checks of this point:

- unit: `policyWindowStart`, `policyWindowStarts`, `policyWindowRowSweep`, `deviceWindows`: 4 files, 134 tests passed
- database: `softwareDeploymentPolicyWindowStart` (75 tests), `deviceWindows`, `softwareDeploymentSweep`,
  `softwareDeploymentCancelRetry`, both `softwareInstallLockOrder*`, one run: 6 files, 316 tests passed, no deadlock
- API typecheck with the tests: no error at `4235b916c6`; after it only comments and numbers in a test changed
- **The tests of the preview did not run: this branch has no preview.** They need a run on the joined branch.

For the pull request text, a new bullet under "How a device cannot start twice, and cannot wait for ever":

````text
- While an earlier install may still run, the next check is the safe start or the end of the window, whichever comes first. So the next opening is found as soon as the window is over, and the reason is shown only while the window is open.
````

and in "Testing", the two lists of numbers above. `softwareDeploymentPolicyWindowStart` has 75 tests now.
