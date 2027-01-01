# Handoff: wave 1c, the fan-out for a part of the devices

PR: none, as the brief asks. Its title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15453`, tip `41d06f10bc`, on top of `…/wave-15452` (8c991a87c6).

## Read first: what other waves build on

Nothing in "The contract" changed. The plan does not name how the devices come back, so this wave chose it:

```ts
onDeviceError?: 'fail' | 'return_to_caller';   // input, `fail` when absent
deviceFailures?: { deviceId: string; kind: 'refusal' | 'error' }[];   // result, only with `return_to_caller`
```

- `refusal`: the row has ended as failed, with the reason. `error`: nothing was written for the device.
- It lists every device of the call that got no command, in the order of the call; an empty list when all were queued.
- **`return_to_caller` needs a held transaction and `deferDelivery: true`.** Without either it throws before it writes anything: a push cannot be undone.

**One thing is not undone: the audit entry.** `queueCommand` registers the entry `agent.command.software_install` (`dispatched`) to be written after the commit, and a savepoint that rolls back does not drop it. So a device that came back with an error after its command was written has an audit entry for a command that does not exist. I saw this on the real database. The cause is in `services/commandQueue.ts`, which is not a file of this wave. See "Decisions for the owner", 1.

## What was asked for

| Point | State |
|---|---|
| A record of what is sent today, per package and schedule | Done first, on unchanged code: 8 packages, 5 ways to start. Green before and after |
| 1. A deadline per device | Was already there from wave 1b-4, with its tests in `softwareInstallDeadline`. Used here, not changed |
| 2. An error of one device, both builders | Done, real database, three devices, the error at the second |
| 3. Failures before the loop only for the devices of the call | The row part was already right with `scopeToDeviceIds`; now tested. With `return_to_caller` it also holds without that field |
| No caller passes a new field, none of their tests changed | True |
| Every command is made by `dispatchSoftwareInstallToDevice` with the deployment id | True |
| No migration, scripts and who may run them untouched | True |

## Deviations

- **The restore point is written in the caller's transaction** with `return_to_caller` (`resolveRestorePointRequest`, then `recordRestorePointRequest` after the command). Today's way writes it on a second connection: a rollback does not undo it, and it waited without end for the locks of its own caller in the test. Without the field nothing changed.
- **A storage that does not answer is an error, not a refusal.** With `return_to_caller`, when the link for an uploaded file cannot be made and the package has no other link, every device comes back as `error` and nothing is written. A file that is really gone is a refusal. Without the field the rows end as today.
- **A refusal that cannot be written is an error.** Without the field it is only logged, as today.
- **With an error among the devices, `status` is never `failed`**, also when no device was queued.
- A failed read of the download policy is not kept for the next device of the site.
- A device that `deliverByForDevice` leaves out comes back as `error`.
- `.github/scripts/integration-suites.txt` got one source line, which its own test asks for.
- The comment at the top of `restorePointRequest.ts` says that only a script uses the decision in two steps. That is no longer exact; the file is not of this wave.

## For the next waves

**2b:**
- Put the devices with `kind: 'error'` back in the same transaction; a test does exactly this.
- **Hold the organization's row until the end of the start** (a share lock is enough to stop a change of its status). The dispatch reads the status again per device. If a merge begins after your step 2, the answer is `tenant_inactive`, which is a refusal, and the row ends. This race is inferred from the code, not reproduced.
- Call `deliver()` after the commit and outside any context.
- Connections during the start: no write of a successful device uses a second one; a test holds the deployment and the devices locked with `FOR UPDATE` and the fan-out finishes. Reads (tenant, trust, the person) still take a second connection, and a trust denial writes its audit there. Your pool test is still needed.
- An EDR installer that cannot be resolved is a refusal, as today; the resolver does not say if the cause passes by itself.

## What a person should look at in a browser

Nothing looks different and nothing uses the new field. To see today's paths once:

1. Software, deploy a package to two devices, one online and one offline: the first installs, the second shows as waiting.
2. Schedule a deployment for a few minutes ahead: it starts by itself.
3. Retry a failed device: only that device gets an install.

## Review

Review run: in-session reviewer subagent, on the diff against the start commit. Nothing blocking.

| Point | Result |
|---|---|
| A short storage outage ended every device as refused | Fixed, seen red |
| A merge that begins during the fan-out | For 2b, see above |
| A refusal is noted before its savepoint is released | Left: the note comes after the write, so only a lost connection could part them, and then the whole transaction fails |
| Test gaps: variables, policy, script system, inactive tenant | Tests added |
| The refusals that the queue throws are injected, not raised by the queue itself | True, stays so |

The fix and the added tests were not reviewed again.

## Checks

| Check, on the final code | Result |
|---|---|
| `softwareDeploymentPartialFanOut` (new) | 46 passed |
| `softwareDeploymentFanOutBaseline` (new) | 42 passed, also on the code before the change |
| 17 integration files: every `softwareDeployment*` and `softwareInstall*`, `caughtQueryServiceRows`, `aiToolsSoftwareDeployWritesScope`, `restorePointRequest` (the two new files are among them) | 341 passed |
| All contract tests, and the unit suites of the fan-out, the scheduler, the software routes and the agent commands route | 327 files, 10796 passed, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| eslint | passed, in `pre-pr` |
| `pnpm pre-pr` | 60 of 61 passed. `typecheck @breeze/api` was ended for lack of memory in its tests half |
| API typecheck, source half alone | passed |
| API typecheck, the 2 new test files and the 2 unit test files of the fan-out as a program of their own | passed |

## Seen red

On the code before the change, with the new tests:

- 31 of the first 33 tests. Most failed because there was no `deviceFailures`, or because the error of one device ended the whole transaction.
- "Nothing waits for it on a second connection": the restore point waited for the caller's locks until the time limit.
- "When it is rolled back": a restore point was left. This one, `deliver()` and the refusals thrown by the queue were run again alone, because the hanging test had spoiled the first run.
- The storage outage: the devices were reported as refused.

Only seen green: the baseline, the two tests of today's behaviour without the field, the file that is gone, and the four refusals added after the review. In the tests for task 3 the row part was green from the start; only the report was red.

## Refused calls

None.

## Not verified

- The tests half of the API typecheck as a whole, the rest of the API unit suite and of the integration suites, and the web suite: left to the CI
- No browser check.
- Whether this fits today's `main`. Nothing was merged, as the brief asks.

## Decisions for the owner

1. **The audit entry of an undone command.** Recommended: a small change in `services/commandQueue.ts` before 2b, so that the entry is written only if the command exists. Otherwise each error of a start can leave one wrong entry.
2. **`return_to_caller` throws without `deferDelivery`.** I chose this over turning it on silently, so that a caller cannot miss the push.

## Release note

None.

## Pull request text

**Title:** `feat(api): a software fan-out can give back the devices that had an error`

~~~markdown
Closes #15453
Refs #15447

## What

`buildAndDispatchSoftwareInstalls` can run for a part of a deployment's devices inside a transaction that its caller keeps open. Nobody uses it yet.

- **`onDeviceError: 'return_to_caller'`.** Each device runs in its own savepoint, one after the other. An error undoes the command, the restore point and the row change of that device together, and the next device goes on. `fail` is the default and is what happens today.
- **The caller is told.** `deviceFailures` names every device without a command: `refusal` (the row has ended with its reason) or `error` (nothing was written). The text of an error goes to the log, never into a row.
- **A refusal is a row that was ended.** A storage that does not answer, a refusal that cannot be written and a row that is gone are errors.
- **Every device by itself,** also one that is gone or moved, and also when the call ends before the first device: one row that cannot be written holds back no other.
- **`status`** is `failed` when every device of the call was refused, and `pending` when one of them had an error.
- **The restore point** is written in the caller's transaction in this mode, so it is undone with the command and waits for no lock of its own caller.
- **Failures before the devices** are written only for the devices of the call.
- The mode needs a held transaction and `deferDelivery`, and throws before it writes anything if one is missing.

No caller passes the new field, and none of their tests changed. The first commit records the payload, the deadline and the row for 8 kinds of package and 5 ways to start, and stays green. The same tests also record the order of the writes for one device. The deadline per device came with the wave before.

**The audit entry and the count of a queued command** (`auditAfterCommit` in `commandQueue.ts`) are written only when the savepoint of the command was not rolled back. Without a transaction, and after a released savepoint, they are written as before.

`.github/scripts/integration-suites.txt` gets one source line, which its own test asks for.

## Evidence

- Integration, real database: 54 files, 1023 passed. They cover the fan-out, the installs, the command queue and its audit entries. 72 tests are new for the mode, 48 for the baseline, 4 for the audit entry
- All contract tests, and the unit suites of the fan-out, the command queue, the scheduler, the software routes and the agent commands route: 335 files, 11149 passed, 3 skipped
- `integration-suites.test.mjs`: 26 passed; eslint on the changed files passed
- API typecheck: the source half, and the changed test files with the two unit test files of the fan-out as a program of their own, passed
- Red before the change: one device's error ended the whole transaction, a rollback left a restore point, and the restore point waited for the locks of its own caller. In the second round: an undone command left an audit entry, a lock on the row of a missing device ended the call, and a row that was gone was reported as refused

## Not verified

- The tests half of the API typecheck as a whole, the rest of the API unit suite and of the integration suites, and the web suite: left to the CI
- No browser check

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuuvyDwFnjE7cCkeTYa
~~~

## Round 2

Tip of the branch: `f32b1b5ea2`, one commit on top of `41d06f10bc`. Where the sections above say something else (the audit entry, decisions 1 and 2, the comment in `restorePointRequest.ts`, the checks, the refusals that were only injected), this section is right. The pull request text above is corrected.

- **1. Audit entry of an undone command:** `queueCommand` takes `currentFrame()` at the registration and skips the entry and the count when that frame, or one around it, was rolled back. Test: `commandQueueUndoneAudit` (new, 4), and one in the fan-out per builder.
- **2. A missing device:** in both builders each one runs through `runForDevice`, and so does each device when the call ends before the first one. A row that another connection holds makes only its own device an `error`.
- **3. `refusal` only for a row that was ended:** every refusal of this mode is now written by one function, `endDeviceRow`, which reads `returning`. No row means `error`. Tested for 8 ways to refuse one device and 2 ways to end the call before the devices, each with a row that is gone and with a row that is held.
- **4. All refused:** `status` is `failed`, with the message "Every target device was refused (see each device)" when no other common reason applies. With an error among them it is `pending`. Without the field it is as before.
- **Tests asked for:** the real queue refuses a tenant that became inactive after the checks of the dispatch, in both builders. The baseline records the order of the writes of one device, for a package manager and an installer, 3 ways to start each.
- **Decided:** `return_to_caller` still throws without `deferDelivery`. The comment in `restorePointRequest.ts` is corrected, one line.

**For 2b:** a missing device is ended only when its row is still open, as before. If its row has already ended in another way, it comes back as `error`. So put back only rows that are still open, or an ended row would start again.

Seen red first, 18 tests on the code of round 1: audit entry 4, a held row of a missing device 2, a row that is gone 8, the call that ends before the devices 2, all refused 2. Green from the start: a held row for the other six refusals, the refusal of the real queue, an error among the refusals, a released savepoint and no transaction, and the order of the writes. That order is also green on `softwareDeployment.ts` as it was before this wave.

| Check, on `f32b1b5ea2` | Result |
|---|---|
| Integration: 54 of the 2340 files. Both new fan-out files, every `softwareDeployment*` and `softwareInstall*`, and the files that name `commandQueue`, `auditAfterCommit` or an `agent.command.` entry | 54 of 54 files passed, 1023 tests |
| Of these: `softwareDeploymentPartialFanOut` 72, `softwareDeploymentFanOutBaseline` 48, `commandQueueUndoneAudit` 4 | passed |
| All contract tests, and the unit tests of `commandQueue`, `dispatchDeviceCommand`, `softwareDeployment`, the scheduler, the software routes and the agent commands route | 335 of 335 files passed, 11149 tests, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| API typecheck, source half | passed |
| The 3 changed test files and 2 unit test files of the fan-out as a program of their own | passed |
| eslint on the changed files | passed |

Not run in this round: `pnpm pre-pr`, a second review, the rest of the API suites, the web suite. No browser check.
