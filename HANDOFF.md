# Handoff: wave 1b-7, cancel and retry

PR number and URL: none, as the brief asks. Title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15457`, tip `0eb6a152a7`, on top of `…/waves-1b-and-1c`: begun at `d1c192b2c1`, with `d9fd023ddd` merged in ("Base moved", at the end).

## Read first

1. **Two existing tests can fail now and then**, in `softwareInstallLockOrder`: "the reaper beside the cancel of all commands of a tenant", both arrivals. They failed in 1 of 5 runs here. `cancelDeviceCommands` (`services/commandCancelPropagation.ts`) locks its commands without an order, and the tests expect the order of the ids. That this is the cause is **inferred** from the code; I did not run them on the base alone. This wave does not touch that function. An `ORDER BY id` there would also fit the rule "several commands by id".
2. **Cancel and retry can answer 409**, which the contract does not name: `{"error":"A device of this deployment is being changed. Try again in a moment."}`. It comes when another path holds one of the devices for more than 3 seconds. Nothing is changed then. The web (4b) shows the text and can offer the action again.
3. **Merge 1b-6 before anything can make such a deployment (3b).** Until then the reaper for rows does not know rows that wait. A retried row still names its old command, so that reaper can end it as failed ("no response from agent") before its window.

### The answers, as JSON

From the real functions against a real database. Ids are random. In the answers of a cancel, `data` is the deployment as today, with `status` and `counts`; only these two are shown.

```json
{
  "cancel, two devices wait (and one has finished)":
    {"status": 200, "body": {"data": {"status": "completed_with_errors", "counts": {"pending": 0, "inProgress": 0, "completed": 1, "failed": 0, "cancelled": 2, "total": 3, "waiting": 0}}, "cancelledQueuedCommands": 0, "cancelledWaiting": 2, "cancelledQueued": 0, "alreadyHandedOver": 0}},
  "cancel, two installs are queued":
    {"status": 200, "body": {"data": {"status": "cancelled", "counts": {"pending": 0, "inProgress": 0, "completed": 0, "failed": 0, "cancelled": 2, "total": 2, "waiting": 0}}, "cancelledQueuedCommands": 2, "cancelledWaiting": 0, "cancelledQueued": 2, "alreadyHandedOver": 0}},
  "cancel, one install is with the device (and one has finished)":
    {"status": 200, "body": {"data": {"status": "in_progress", "counts": {"pending": 1, "inProgress": 0, "completed": 1, "failed": 0, "cancelled": 0, "total": 2, "waiting": 0}}, "cancelledQueuedCommands": 0, "cancelledWaiting": 0, "cancelledQueued": 0, "alreadyHandedOver": 1}},
  "cancel, all three kinds":
    {"status": 200, "body": {"data": {"status": "in_progress", "counts": {"pending": 1, "inProgress": 0, "completed": 1, "failed": 0, "cancelled": 3, "total": 5, "waiting": 0}}, "cancelledQueuedCommands": 1, "cancelledWaiting": 2, "cancelledQueued": 1, "alreadyHandedOver": 1}},
  "the same deployment, second cancel":
    {"status": 200, "body": {"data": {"status": "in_progress", "counts": {"pending": 1, "inProgress": 0, "completed": 1, "failed": 0, "cancelled": 3, "total": 5, "waiting": 0}}, "cancelledQueuedCommands": 0, "cancelledWaiting": 0, "cancelledQueued": 0, "alreadyHandedOver": 0}},
  "retry of three named devices: one had failed, one waits, one has finished":
    {"status": 200, "body": {"retriedDeviceIds": ["e7d2c326-331e-4e51-ba40-502453b270e7"], "skippedDeviceIds": ["6425414e-5377-44f8-a25f-8f78a7a41a11", "b56bdbed-03ce-40db-bf23-a184d1b712be"]}}
}
```

- `cancelledWaiting`, `cancelledQueued` and `alreadyHandedOver` count **devices whose row this call changed**. A second cancel gives three zeros, also while an install is still with a device: `alreadyHandedOver` says "noted now", not "still running". Take the state of the deployment from `data`.
- `cancelledQueuedCommands` is the field of today and counts commands. It can be greater than `cancelledQueued`, because a waiting device can have an old command that is still open.
- `skippedDeviceIds` holds only devices that the request named. Without `deviceIds` it is empty.
- A deployment of another schedule answers as before, without the three numbers.

## For wave 2b: what it calls

```ts
// services/softwareDeploymentLifecycle.ts
export function earliestSafeStart(
  row: Pick<InstallRow, 'deviceCommandId' | 'windowWaitUntil'>,
  command: { status: string; executedAt: Date | null; deliverBy: Date | null; result: unknown } | null,
): Date | null
export const POLICY_WINDOW_WAIT_MS: number // 35 days
```

`command` is the one that `row.deviceCommandId` names, `null` when it does not exist any more. Read both under the lock of the row. The answer is the earliest time for the next install, or **`null` for "at once"**.

| Case | Answer |
|---|---|
| The row names no command | `null` |
| The command ended and was never handed over, or was given back (`executed_at` is empty) | `null` |
| The agent answered it: `completed`, or `failed` with the agent's own status | `null` |
| It is with the device, timed out at the server, was marked as failed by a person, or was closed after sending | `executed_at` + 2 × 75 minutes |
| It is still queued | `deliver_by` + 2 × 75 minutes: it can be handed over until then |
| The command is missing, or has no time | begin of the wait (`window_wait_until` − 35 days) + 2 × 75 minutes |

- **Clock:** compare the answer with `clock_timestamp()`, not with a JavaScript date. `executed_at` itself is written by the API process that claims.
- A time in the past means "at once" too: test `at === null || at <= now`.
- The start must replace `device_command_id` in its own transaction. A retry keeps the old link, because this function needs it.
- `POLICY_WINDOW_WAIT_MS` is also what 3b needs for the first `window_wait_until`.

**What a retry leaves on the row:** `pending`, attempt plus one, next check now, end of the wait 35 days from now (both `clock_timestamp()`); `dispatched_at`, `cancel_requested_at`, start, end, exit code, output and message empty; `device_command_id`, `window_opens_at` and `window_closes_at` as they were. The next check of the scheduler writes the last two again.

**Locks.** The start takes deployment, device with `SKIP LOCKED`, row. This fits: cancel and retry hold the deployment first, so the three run one after the other. Pairs with the start are in 2b.

## What was asked for

| Task | State |
|---|---|
| The other schedules keep every outcome, text, count and order | Done. 8 tests, green on the old code and after |
| 1. Cancel by the table of §2.6, three numbers, no settling of automation actions | Done |
| 2. A failed push after a cancel: row cancelled, command closed as a server timeout with `cancelled_after_sending` | Done |
| 3. Retry back to waiting, queues nothing | Done |
| 4. `earliestSafeStart` | Done, 17 unit tests. 2b calls it |
| A release with `later` looks at the row again | Done |
| A refused delivery with a cancel request ends as failed with the refusal | Done by 1b-5, tested here |
| Numbers counted under the locks from the rows that this call changed | Done |
| A person limited to some sites | Done, both actions tested |
| A 4xx undoes everything | Done, proven with a real database inside a request context |
| Each pair in both arrivals: claim, failed push, answer, retry, cancel, reaper, move, decommission, clean-up of Quick Support | Done |
| Late-cancel text of §2.6 for a row that ends after its cancel | Not here: the plan gives it to 1b-6 |

## Deviations

1. **Cancel and retry lock the devices of their rows** (key share, which does not hold up a heartbeat). The table in §2.8 gives them no device lock. The brief asks for devices first in a retry. A cancel needs it for the clean-up of Quick Support: that one takes device 1 and its rows, then device 2 and its rows, in one transaction and in no fixed order, so no order of row locks fits it. Cancel and retry therefore **never wait for a device while they hold anything**: a busy device means that everything is given back, that device alone is waited for (3 seconds), and all starts again, ten times at most. Then the 409. Please add this to §2.8.
2. **A release also closes an install whose attempt is over**, without any cancel: the row has ended or has a newer attempt. Reason in the command: `attempt_ended`. Otherwise an old command could be handed over beside the new one.
3. **A command that was never sent is closed as `cancelled`** with reason `deployment_cancelled`, not as a server timeout: no late answer can come.
4. **Whether an install is still wanted goes by the attempt alone**, not by the link or the next check of the row. Each retry and each return to waiting raises the attempt. A row at the command's attempt gets its install back into the queue, also when the start has not written the link yet or has not emptied `window_next_check_at`.
5. **A retry leaves out devices that are decommissioned or in another organization.** They are in `skippedDeviceIds` when they were named.
6. **A row whose command is missing is counted as `alreadyHandedOver`**: nobody knows what became of it. The sweep of 1b-6 must end it.
7. **A cancel also closes an old command of a waiting device** that is still open.
8. **An id in capitals or named twice counts once** in a `policy_window` retry. The other schedules answer as before.
9. **A file outside the plan's list:** `.github/scripts/integration-suites.txt` (one source line), because the new test runs the clean-up of Quick Support.

## Clocks

| Comparison or value | Clock |
|---|---|
| `cancel_requested_at`, `window_next_check_at` and `window_wait_until` as written here | database, `clock_timestamp()` |
| Was a command handed over? | none: the state of the row and the command under their locks |
| Which claim a release belongs to | none: equality with the time that the claim wrote |
| `completed_at` of rows and commands | the API process, as today; nothing here compares it |
| `earliestSafeStart` | returns an instant; 2b compares it with `clock_timestamp()` |

## Checks

| Check | Result |
|---|---|
| `softwareDeploymentCancelRetry` (new, real database) | 75 passed. Afterwards only a type annotation changed in this file |
| `softwareDeploymentDeviceExit`, `softwareDeploymentSiteScope`, `softwareInstallDeadline` | 136 passed |
| `softwareInstallLockOrder*`, `softwareDeploymentPartialFanOut` | 150 passed |
| `softwareDeploymentWaiting`, `softwareInstallClaimRecheck`, `softwareDeploymentSchedulerSelection`, `commandDelivery*` | 284 passed |
| The other integration files around the claim, the delivery and the reaper | 1,090 passed in 4 parts; in part, before the last small change of the release. 16 more files (420 tests) passed before the base moved and were not run again |
| Unit: claim, delivery, heartbeat, `src/routes/software`, `aiToolsSoftware`, `softwareDeploymentLifecycle`, `commandDispatch` | 3,161 passed in 61 files |
| All API contract tests | 9,652 passed, 3 skipped, 292 files |
| `integration-suites.test.mjs` | 26 passed |
| `pnpm pre-pr` | 60 passed, 2 failed: the API type check ran out of memory, and the Go linter needs a header file that is not installed (no Go file changed) |
| API type check | The source project passes, and so do the 4 test files of this change. All other test files are left to the CI |

**Seen red.** On the old code: 55 of the new integration tests for the right reason, and all 17 of `earliestSafeStart` (the function was not there). One of the 8 tests for the other schedules was red too, through a mistake in its own fixture; repaired, it was green on the old code. 7 tests were added later, after the review and the findings of existing tests; they were written on the new code and not run on the old one.
**Broken on purpose.** With the device lock replaced by a plain read, both "between two devices" tests fail with a real `deadlock detected`.
**Found by existing tests.** The first version of the release asked for the link of the row and closed a wanted install in 4 existing tests (3 in `softwareInstallDeadline`, 1 in `softwareInstallLockOrderWaiting`), the second version in 2 (`softwareDeploymentPartialFanOut`). Fixed in the code; no existing assertion was changed.

## Review

Review run: in-session reviewer subagent. No blocking finding and no circle of locks.

| Finding | What was done |
|---|---|
| Until 1b-6 is merged, the reaper for rows can end a retried row | Not this wave's file. "Read first", 3 |
| One held device refuses the whole cancel | On purpose. "Decisions for the owner", 1 |
| A refused delivery after a cancel ends as failed, or as cancelled when the person cancels again before the reaper comes | The first part is asked for by the brief. Nothing installs in either case |
| Ids in capitals or named twice in `skippedDeviceIds` | Fixed, tested |
| A comment about decommission claimed too much | Fixed |
| Cancel beside a move and a decommission was not tested | Added, both arrivals |
| The site check after the device lock has no test of its own | Left: the deployment is read again first and answers 404 in the case that can be made |
| Ten busy devices one after the other | Not tested; the 3-second limit is |

## For the next waves

- **1b-6:** rows with `cancel_requested_at` that are pending and not waiting, with a command that is missing or closed, are left for the sweep. They must end as cancelled or failed, never wait again.
- **2b:** see above. A release finds the row by the deployment in the payload and the device, and the attempt by `payload.retryCount`. The start must write the attempt of the row into the payload.
- **3b:** use `POLICY_WINDOW_WAIT_MS`.
- **4b:** the JSON above, the 409, and the three zeros of a second cancel.

## In a browser

Nothing to see yet: no route makes such a deployment. After 3b and 4b:

1. Deploy to three devices in the devices' own windows: one without an open window, one offline inside its window, one that installs now. Cancel. The answer names one of each, and the third device goes on and ends by what it reports.
2. Cancel again: three zeros, nothing changes.
3. Let an install fail, then retry. The device shows that it waits for its window, and no install starts at once outside it.
4. As a person limited to one site: a deployment in that site can be cancelled and retried, one that reaches other sites is not found.
5. For another schedule, cancel and retry look and answer as before.

## Not verified

- No agent and no browser was used.
- Pairs with the start and with the sweep (2b, 1b-6).
- A cancel or retry beside a merge of two organizations was reasoned through, not run. The same holds for a cancel beside the path that closes the commands of several devices at once (`cancelDeviceCommands`); it takes its commands in no stated order.
- Load with thousands of devices in one deployment.
- The whole API unit suite and the rest of the integration suites are left to the CI.

## Refused calls

None to GitHub. The first push was refused by the repository's own hook because the clone was shallow; it went through after fetching the history.

## Decisions for the owner

1. **A cancel while a device is being changed.** I chose: nothing is cancelled and the person gets a 409 after about 3 seconds. The other way is to cancel all other devices and name the one that is left, which needs a fourth number in the contract.
2. **`alreadyHandedOver` in a second cancel is 0.** I took "the rows that this call changed" literally. If the page should say "still installing on 1 device" each time, take it from `counts`.

## Release note

None (the plan gives none to this wave).

## Pull request text

Title: `feat(api): cancel and retry software deployments that use each device's own window`

````markdown
Closes #15457
Refs #15447

## What changes

For deployments with the schedule `policy_window` only. No route makes one yet, so nobody sees a change with this pull request.

**Cancel** decides for each device under the locks, and the answer says what happened:

| The device | Becomes | Counted in |
|---|---|---|
| waits for its window | cancelled | `cancelledWaiting` |
| has an install in the queue | cancelled, with its command | `cancelledQueued` |
| has the install already | stays open and notes the request; what the device reports ends it | `alreadyHandedOver` |

The numbers count the rows that this call changed. A second cancel changes nothing.

**A push that fails** looks at the row again. When a person cancelled meanwhile, or the attempt is over, the command is closed and no claim finds it again. If the device had received it all the same, a late success still counts.

**Retry** lets the failed devices wait for a window again, with the next attempt number and a new wait of 35 days. It queues nothing.

**`earliestSafeStart`** says when the next install may start without running beside the last one. The scheduler will ask it. Where it cannot know, it waits.

Cancel and retry of the other schedules run the same code as before.

## Locks

Order: deployment, devices, result rows by id, commands by id. Neither action waits for a device while it holds anything. The clean-up of Quick Support and a merge of organizations take devices in an order of their own, so a busy device means: give everything back, wait for that device alone, start again. After 3 seconds the answer is a 409 and nothing was changed.

## Files outside the plan's list

`.github/scripts/integration-suites.txt`: one source line, because the new test runs the clean-up of Quick Support.

## Evidence

| Check | Result |
|---|---|
| `softwareDeploymentCancelRetry` (new, real database) | 75 passed. Afterwards only a type annotation changed in this file |
| `softwareDeploymentDeviceExit`, `softwareDeploymentSiteScope`, `softwareInstallDeadline` | 136 passed |
| `softwareInstallLockOrder*`, `softwareDeploymentPartialFanOut` | 150 passed |
| `softwareDeploymentWaiting`, `softwareInstallClaimRecheck`, `softwareDeploymentSchedulerSelection`, `commandDelivery*` | 284 passed |
| The other integration files around the claim, the delivery and the reaper | 1,090 passed in 4 parts; in part, before the last small change of the release. 16 more files (420 tests) passed before the base moved and were not run again |
| Unit: claim, delivery, heartbeat, `src/routes/software`, `aiToolsSoftware`, `softwareDeploymentLifecycle`, `commandDispatch` | 3,161 passed in 61 files |
| All API contract tests | 9,652 passed, 3 skipped, 292 files |
| `integration-suites.test.mjs` | 26 passed |
| `pnpm pre-pr` | 60 passed, 2 failed: the API type check ran out of memory, and the Go linter needs a header file that is not installed (no Go file changed) |
| API type check | The source project passes, and so do the 4 test files of this change. All other test files are left to the CI |

The new tests were seen red on the old code, except for 7 added later after the review. With the device lock replaced by a plain read, the tests beside the clean-up of Quick Support fail with `deadlock detected`.

Two existing tests in `softwareInstallLockOrder` ("the reaper beside the cancel of all commands of a tenant") failed in one of five runs. They expect an order of locks that `cancelDeviceCommands` does not ask for; this change does not touch that function.

Review run: in-session reviewer subagent.

## Not verified

- No agent and no browser was used.
- Cancel and retry beside the scheduler's start and beside the sweep of rows: those come with their own waves.
- Beside a merge of two organizations: reasoned through, not run.
- The whole API unit suite and the other integration suites are left to the CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXENRHqmodHDS3TroMW
````

## Base moved

- `waves-1b-and-1c` moved from `d1c192b2c1` to `d9fd023ddd`. Merged without a conflict, before the handoff. The results under "Checks" are from after the merge, except for the 16 files named there.
- The 11 failures of `softwareDeploymentDeviceExit` were there on the old tip without this wave too (compared with its two service files), and are gone with the new one.
- **The clock of `now`:** a release reads it after the row lock is held, as `returnRowToWaiting` asks now. A cancelled row ends as cancelled whatever the time is.
- **A release looks at a row that has ended:** it closes the command, with `closedAfterSending` when it was sent. The command's text then says "Cancelled after it was sent to the device once…", with the reason `attempt_ended`.
- **The cancel of a deployment** does not go through `cancelledMessage`: a cancelled row gets no message, and a command that was sent once gets the text of `closedAfterSending`. So neither says "before the device received it" of an install that was sent.

## Round 2

Work branch `feature/15447-deployment-policy-windows/wave-15457`, tip `d197cfd857`. Nothing was merged in. This section replaces "Read first", 1 and the old pull request text.

| Point | What changed | Seen red first |
|---|---|---|
| 1. A device that changes its site while the action waits | After the devices are locked, the whole scope is asked for again with a new statement. Out of reach: the same 404, and nothing is changed. The site filter in `lockDevicesOfRows`, which left devices out silently, is gone. It also holds when the device that left is one the action would not change (it has finished). The lock on a device also holds off a change of its site: `site_id` is part of a unique key | 4 tests, two for each action: 200 instead of 404 |
| 2. A retry closes an old command that is still queued | The commands are locked after the rows, by id, and the pending ones are closed: `cancelled` with reason `attempt_ended`; sent once: as after sending, with the same reason, and a late success still completes the row. One that is with the device stays. Cancel and retry share both functions | 4 tests: the command stayed `pending`; the retry did not wait for a claim that held it; a claim handed it over after the retry |
| 3. The organization in retry | Compared with `deployment.orgId` | 1 test, with the id in capitals: the device was left out |
| 4. Many devices | `isOneOf(column, ids)` in `softwareInstallRowLock.ts` passes the ids as one parameter. Every statement of a `policy_window` cancel and retry uses it | 3 tests: the number of parameters grew with the devices (70 to 84 in a cancel, 12 to 40 in a retry), and a retry that names 66,001 devices failed |
| 5. The two tests that failed now and then | `cancelDeviceCommands` locks its commands by id | See below |
| 6. Specification | §2.8: both rows of the table and a paragraph. §2.6: the 409 | – |

**Point 5, the numbers.** `softwareInstallLockOrder.integration.test.ts`, ten runs each:

| | Result |
|---|---|
| `d9fd023ddd` alone | 10 of 10 green, 26 tests each |
| `d9fd023ddd` alone, with the script's command stored before the install's | the same two tests fail with the same message, 3 of 3 runs (only these two tests were run) |
| This branch, with the order by id and the changed test | 10 of 10 green, 26 tests each |

So the ten plain runs did not show it, but the cause is in the base, and this wave adds nothing to it. The query had no order, so the order in which the table gives the two commands decided, and that depends on what earlier tests left behind. The test now writes the install's command last, so it fails every time without the order in the query.

**For wave 2b, please read.** A queued command that was sent once has an empty `executed_at`. Before this round `earliestSafeStart` found it `pending` after a retry and waited until its deadline plus twice the timeout. Now the retry closes it, and by the plan's rule "was given back: now" the answer is "at once". In rare cases the device has that install all the same. I kept the rule, because it is the plan's and the same as after every other return. If the owner wants to wait here too, the place is `earliestSafeStart`: a server timeout without a handover time would count from the retry.

**Files outside the plan's list, new in this round:** `services/softwareInstallRowLock.ts` (the helper), `services/commandCancelPropagation.ts` with the mock in its unit test `commandCancelPropagation.bulk.test.ts` (no assertion changed), `softwareInstallLockOrder.integration.test.ts` (the order in which the test writes, no assertion changed), and the specification.

### Checks of round 2

| Check | Result |
|---|---|
| `softwareDeploymentCancelRetry` (real database) | 85 passed, 1 file |
| `softwareDeploymentSiteScope` and `softwareInstallLockOrder` | 35 passed, 2 files |
| The other `softwareDeployment*` integration files | 378 passed, 9 files |
| `softwareInstallLockOrderWaiting`, `softwareInstallDeadline`, `softwareInstallClaimRecheck`, and two files that use `cancelDeviceCommands` | 211 passed, 5 files |
| The other integration files that use `cancelDeviceCommands` | 78 passed, 4 files |
| Unit: the changed files, everything that imports them, `src/routes/software`, `aiToolsSoftware` | 3,375 passed, 102 files |
| All API contract tests | 9,652 passed, 3 skipped, 292 files |
| `integration-suites.test.mjs` | 26 passed |
| API type check | The source half passes, and so do the 4 test files changed in the second round. All other test files are left to the CI |

No second reviewer was used in this round. `pnpm pre-pr` was not run again: the lint of the changed files and the type checks above were run one by one.

### Pull request text, round 2

Title, unchanged: `feat(api): cancel and retry software deployments that use each device's own window`

````markdown
Closes #15457
Refs #15447

## What changes

For deployments with the schedule `policy_window` only. No route makes one yet, so nobody sees a change with this pull request.

**Cancel** decides for each device under the locks, and the answer says what happened:

| The device | Becomes | Counted in |
|---|---|---|
| waits for its window | cancelled | `cancelledWaiting` |
| has an install in the queue | cancelled, with its command | `cancelledQueued` |
| has the install already | stays open and notes the request; what the device reports ends it | `alreadyHandedOver` |

The numbers count the rows that this call changed. A second cancel changes nothing.

**A push that fails** looks at the row again. When a person cancelled meanwhile, or the attempt is over, the command is closed and no claim finds it again. If the device had received it all the same, a late success still counts.

**Retry** lets the failed devices wait for a window again, with the next attempt number and a new wait of 35 days. It queues nothing. An old command that is still queued is closed, so it cannot start while the device waits.

**`earliestSafeStart`** says when the next install may start without running beside the last one. The scheduler will ask it. Where it cannot know, it waits.

Cancel and retry of the other schedules run the same code as before.

## Locks

Order: deployment, devices, result rows by id, commands by id. Neither action waits for a device while it holds anything. The clean-up of Quick Support and a merge of organizations take devices in an order of their own, so a busy device means: give everything back, wait for that device alone, start again. After 3 seconds the answer is a 409 and nothing was changed.

For a person who is limited to some sites, the sites are read once more when the devices are locked. If the deployment is out of reach by then, the answer is a 404 and nothing was changed.

`cancelDeviceCommands` now locks its commands by id, the order that every other path uses. All ids of a cancel or a retry go into one parameter of their statement, so the number of devices is not bound by the limit on parameters.

## Files outside the plan's list

- `.github/scripts/integration-suites.txt`: one source line, because the new test runs the clean-up of Quick Support.
- `services/softwareInstallRowLock.ts`: the helper for ids in one parameter.
- `services/commandCancelPropagation.ts` and the mock in its unit test: the order of the locks.
- `softwareInstallLockOrder.integration.test.ts`: two tests passed or failed by the order in which the table stored two commands. They now write them in the other order, so they fail every time without the order in the query. No assertion changed.
- The specification, sections 2.6 and 2.8: the device lock of cancel and retry, and the 409.

## Evidence

| Check | Result |
|---|---|
| `softwareDeploymentCancelRetry` (real database) | 85 passed, 1 file |
| `softwareDeploymentSiteScope` and `softwareInstallLockOrder` | 35 passed, 2 files |
| The other `softwareDeployment*` integration files | 378 passed, 9 files |
| `softwareInstallLockOrderWaiting`, `softwareInstallDeadline`, `softwareInstallClaimRecheck`, and two files that use `cancelDeviceCommands` | 211 passed, 5 files |
| The other integration files that use `cancelDeviceCommands` | 78 passed, 4 files |
| Unit: the changed files, everything that imports them, `src/routes/software`, `aiToolsSoftware` | 3,375 passed, 102 files |
| All API contract tests | 9,652 passed, 3 skipped, 292 files |
| `integration-suites.test.mjs` | 26 passed |
| API type check | The source half passes, and so do the 4 test files changed in the second round. All other test files are left to the CI |

The new tests were seen red on the old code, except for 7 added after the review. With the device lock replaced by a plain read, the tests beside the clean-up of Quick Support fail with `deadlock detected`.

Review run: in-session reviewer subagent, on the first round.

## Not verified

- No agent and no browser was used.
- Cancel and retry beside the scheduler's start and beside the sweep of rows: those come with their own waves.
- Beside a merge of two organizations: reasoned through, not run.
- The whole API unit suite and the other integration suites are left to the CI.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXENRHqmodHDS3TroMW
````
