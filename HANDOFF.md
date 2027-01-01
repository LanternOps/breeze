# Handoff: wave 1b-5, back to waiting, and which answer counts

PR number and URL: none, as the brief asks. Title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15455`, tip `d9fd023ddd` (round 2, see the end), on top of `…/waves-1b-and-1c` (`d1c192b2c1`). Where a section differs from "Round 2", round 2 is newer.

## Read first

**What `returnRowToWaiting` returns.** The caller holds the row locked and passes what it read under that lock.

| Value | What it means | What was written to the row |
|---|---|---|
| `waiting` | The device waits for a window again | Next check is now, attempt number plus one. Everything else stays: `dispatched_at`, `window_wait_until` and **also `device_command_id`**, which keeps naming the old command until the next one is linked |
| `cancelled` | A person had asked to cancel. This goes before the end of the 35 days | `cancelled`, completed now, no message |
| `ended` | `window_wait_until` is over | `failed` with the first text of §4, completed now |
| `not_current` | This command may not change the row | Nothing. The row has ended, waits already, names another command, or belongs to another schedule |

It does not compare the command's attempt with the row; it has no payload. Callers check that first (`attemptOf(payload) === row.retryCount`).

**Who decides that an answer counts: `effectOfAnswer` in `services/softwareDeploymentWaiting.ts`**, and nothing else. It is a pure function of the locked row, the command's id and attempt, and the answer.

- A success of this attempt or an earlier one completes every row that is not completed, also a failed or cancelled one.
- A failure or `window_passed` counts only for the command that the row names, at the row's attempt, while the row is open and does not wait.
- Anything else stays on its command and is logged.

`rowOfCommandCondition` is the same rule in SQL, for the timeout, the refusal and the cancel.

## Deviations

1. **`reconcileSoftwareInstallResult` has a required fourth argument**, the lock result of the row, and its command needs `id`. Required, so that no caller can forget it.
2. **A success also ends the delivery of a command 2 that is already handed over** (`deliver_by` becomes the database's now; its status stays). The plan only says that command 2 stays then. Without this, a send that fails after the success gives command 2 back, and the next heartbeat installs again.
3. **`never_handed_over` with `sentOnce` goes back to waiting** (§2.5 of the spec). The command is closed as a server timeout, so a late success still counts.
4. **A command without a payload attempt is attempt 0.**
5. **Files outside the plan's list**, each asked for by the compiler or a repository test: `routes/systemTools/fileBrowserHelpers.ts` and its error code test (the list of codes must be complete), `softwareDeploymentResult.test.ts` (the new argument; no assertion changed), `.github/scripts/integration-suites.txt` (one source line).
6. **Changed assertions in existing integration tests.** They used a `policy_window` row to pin the outcome of before:
   - `softwareInstallLockOrderWaiting`: a success after the reaper or after "Mark as failed" now completes the row (4 cases).
   - `softwareInstallLockOrder`: an install that nobody took now waits again (1 case).
   - `softwareInstallDeadline`: stops the reaper where it settles an automation action, which a `policy_window` install no longer does. The fixture is now a row of another schedule; its assertions are unchanged (2 cases).

## What the plan asked for

| Task | State |
|---|---|
| Baseline: the other schedules keep every answer, timeout and text | Done, green on the old code and after |
| 1. The return | Done |
| 2. The guard | Done |
| 3. Which answer counts | Done, both transports |
| 4. `window_passed` | Done in both lists. No agent code sends it |
| 5. The return in the reaper in its own savepoint | Done |
| 6. A cancel of an install that was sent once | Done in `cancelDeviceCommands` and in the claim |
| 7. No settling of automation actions | Done |
| 8. A new install of the agent | Done |
| First reader of `endKind`: the value that the reaper sends | Tested through the real reaper |

## For the next waves

- **1b-3 and 1c are in this branch since round 2.**
- **1b-6:**
  - If a return fails, its savepoint undoes the return only. What stays is a closed command and a row that is pending and not waiting. The sweep must take it.
  - `errorCode` is not stored in the command's `result`. The sweep cannot tell a stored `window_passed` from a failure.
- **1b-7:**
  - Use `closedAfterSending` for a cancel after sending.
  - A release with `later` should look at a row that has ended. Today a command 2 whose send fails after the success goes back to `pending` with its delivery over, and the reaper closes it.
  - A refused delivery with a cancel request ends as failed with the refusal.
- **2b:** write `device_command_id` in the transaction of the start, before the push. A failure or `window_passed` counts only for the command that the row names.
- A command that was `sent` without `sentOnce` and that a tenant cancel closes stays `cancelled`, as today, so a late success of it is not accepted.
- "Mark as failed" (`routes/devices/commands.ts`, not in this wave) still settles automation actions after its commit.

## Review

Review run: in-session reviewer subagent

On the whole first commit. Nothing blocking.

| Point | Result |
|---|---|
| A send of command 2 that fails after the success of attempt 1 could install again | Fixed, seen red first. Not reviewed again |
| Lock order of move and decommission until 1b-3 is in | Listed for the next waves |
| "Mark as failed" still settles | Listed for the next waves |
| Missing tests: success against cancel of command 2, both arrivals over REST | Added |
| Missing test: move and decommission of an install that was sent once | Not added. Their code is unchanged |

## Checks

| Check | Result |
|---|---|
| The new file `softwareDeploymentWaiting`, final code | 101 passed |
| `softwareInstallDeadline`, `softwareInstallLockOrder`, `softwareInstallLockOrderWaiting`, `commandReconcileResend`, final code | 184 passed |
| 99 more integration files: every one that imports the reaper, the cancel, the claim, an answer route or an agent boundary, final code | 2458 passed, 1 skipped |
| The other 24 neighbouring integration files, `commandLateResultAcceptance` among them | passed, before the last commit |
| Unit suites of the changed files and their neighbours, 46 files, final code | 1193 passed |
| `agentWs`, `softwareDeployment*`, agent commands and `commandDispatch` unit suites | passed, before the last commit |
| All contract tests, 292 files, final code | 9652 passed, 3 skipped |
| `go test ./internal/wire/...` | passed |
| `integration-suites.test.mjs` | 26 passed |
| eslint on the changed files | passed |
| `pnpm pre-pr` | 60 passed, 2 failed, both because of this machine (next two lines) |
| `typecheck @breeze/api` | Source half passed. Tests half was ended for lack of memory. The 7 changed test files as a program of their own passed |
| `golangci-lint` | Failed first because a system header (`pcap.h`) was missing. With the header installed: 0 issues |

The last commit changes `closeQueuedCommandOfRow` and four test files.

## Seen red

- **Before the code: 55 of 96 tests of the new file failed.** 3 of them because of a mistake in the test's own helper. After that was fixed, the new-agent cases ran again on the old code: 6 failed as they should, 19 passed.
- **The second install:** both transports, command 2 could be claimed again.
- **The 7 cases of existing tests** named under deviation 6, after the change.

Only seen green:

- All baseline tests of the other schedules, on purpose.
- "A row that has command 2" for the timeout, refusal and cancel: the old link already protected it.
- Failures for rows that have ended, "without the note cancelled as today", and "a waiting row stays" for a new agent.
- Several cases of both arrivals, and the new ones with a cancel of command 2.

## Not verified

- The tests half of the API typecheck as a whole, the whole API unit suite, the web suite and the remaining integration files (`rls-coverage` among them; no schema change here): left to the CI
- No browser check
- Whether this fits today's `main`. Nothing was merged, as the brief asks.
- The fix for the second install was not reviewed again.

## What a person should look at in a browser

Nothing looks different: no `policy_window` row is created before 3b. To see that today's paths still work:

1. Deploy software to an online device and wait for the end: the command on the device page and the device in the deployment are both completed.
2. Deploy to an offline device: the install waits. Start the device: it is installed.
3. Mark an install as failed that has been running for more than 10 minutes: command and deployment row are failed, with the same text as before.

## Refused calls

None.

## Private notes

None.

## Decisions for the owner

1. **Is deviation 2 right?** It closes a second install inside this wave's own file. Recommended: keep it.
2. **A cancelled row turns into completed when a late success arrives.** The spec says so, and it is built so. Worth a look when 3b shows it to people.

## Release note

None.

## Pull request text

**Title:** `feat(api): an install that could not begin waits for its next window, and an answer counts for its own attempt`

```markdown
Closes #15455
Refs #15447

## What

For deployments in each device's own maintenance window (`policy_window`). Nothing creates one yet, and the other schedules keep every answer, timeout, text and number of tries.

- **Back to waiting.** An install that nobody took in time, or whose delivery was deferred, waits for the next window with the next attempt number. After 35 days it ends with a reason. If a person asked to cancel, it ends as cancelled. A refusal and a missing answer still fail.
- **An old command cannot reach a newer attempt.** A timeout, a refusal or a cancel changes a row only if the row names that command, is at its attempt and does not wait.
- **Which answer counts.** A success of this attempt or an earlier one completes the row: the software is on the device. A failure counts only for the current attempt. When an earlier attempt succeeds, the next command is closed if it is queued. If it was handed over, its delivery ends, so a failed send is not tried again.
- **`window_passed`.** A new error code of the agent for "the window was over before I began". It sends the device back to waiting. No agent sends it yet.
- **A cancel after a send was tried.** The command is closed as a server timeout, so a late success still counts. The row reads as cancelled, says that the device may have the install all the same, and keeps the reason of a refusal.
- **A new install of the agent.** A waiting device stays. A queued install waits again. One that the old agent had, or may have had, fails with its own text.
- **No automation action is settled** for these rows. No automation creates such a deployment.

Every path locks the row before the command. The lock finds the row whatever the case of the id that an agent sends. The end of the 35 days is decided with a time read after that lock.

## Changed tests and other files

Four integration files used a `policy_window` row to pin the outcome of before:

- `softwareInstallLockOrderWaiting`: a success after a timeout or after "Mark as failed" completes the row.
- `softwareInstallLockOrder`: an install that nobody took waits again.
- `softwareInstallDeadline`: the fixture is a row of another schedule; its assertions are unchanged.
- `softwareDeploymentDeviceExit`: after a new install of the agent a queued install waits again, and one that the old agent had fails.

The compiler or a repository test asks for the entry in `fileBrowserHelpers.ts` with its test, the new argument in `softwareDeploymentResult.test.ts`, and one line in `.github/scripts/integration-suites.txt`.

## Evidence

- On the final code, real Postgres: 20 integration files, 680 tests passed. Among them the new file (115 tests), the lock order, the deadline, the device paths and the partial fan-out
- A late success of an earlier attempt beside a move, a decommission, a deletion and a new install of the agent: both arrivals, both transports, no deadlock
- Before the last changes: 127 more integration files about the reaper, the cancel, the claim, the answers and the agent boundary passed
- Unit suites of the changed files and their neighbours, 84 files: 2307 passed
- All contract tests, 292 files: 9652 passed, 3 skipped
- `go test ./internal/wire/...` and golangci-lint before the last changes, which touch no Go code; eslint on the changed files and `integration-suites.test.mjs` (26): passed
- API typecheck: the source half, and 139 test files with all that import a changed module, passed
- Red before the change: 52 tests of the new file, two for a send that fails after an earlier success, and 14 for the last changes

## Not verified

- The tests half of the API typecheck as a whole, the whole API unit suite, the web suite and the remaining integration files (`rls-coverage` among them; no schema change here): left to the CI
- No browser check

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvBxNJyCJbjfBvkdyw
```

## Round 2

New tip: `d9fd023ddd`, one commit on `d1c192b2c1` (your joined branch, taken by fast-forward). Still no pull request. The pull request text above is up to date.

**Names and signatures.** Every exported name is still there. Three things changed:

- `endInstallsOfOldAgent`: its `commands` also need `payload` (point 2). Its only caller is the handler of a new install.
- `lockPolicyWindowRowsOfDevice`: same signature and same answer, but it now locks **every** pending row of the device, also those of other schedules (point 5).
- `returnRowToWaiting`: same signature. `now` must be read after the row lock is held (point 4).

New and optional: `cancelledAfterSending(why?)`, a second argument of `cancelledMessage`, and `sentOnce` on a cancelled command that is passed on to its records.

**The joined branch was red before this round.** 11 of the 71 tests in 1b-3's `softwareDeploymentDeviceExit` failed: they said that a new install of the agent cancels the install, and task 8 of this wave changed that. The file now states §2.8: a queued install waits again, one that the old agent had fails. A cancel of the deployment that comes after it ends that wait.

### The points

| Point | What I did | Seen red |
|---|---|---|
| 1. The command's own id | The lock functions no longer depend on the case, and answer under the id exactly as it was given. This covers every caller | 5: a success of an earlier attempt and a `window_passed`, each on REST and on the websocket, and the lock function itself |
| 2. The attempt at a new install of the agent | `endInstallsOfOldAgent` compares it. At another attempt the row stays as it is; its command is closed all the same | 3: queued, handed over, sent once |
| 3. What a cancel says | "Cancelled after it was sent to the device once. The device may have it all the same.", in `cancelDeviceCommands` and in the claim. A refusal keeps its reason in the middle of it. Other schedules keep their text. The loose assertion now compares the whole text | 4: the three cancel paths and the refusal with its reason |
| 4. The time of the decision | The handler of a new install and `propagateTimedOutDeviceCommand` read the time after the lock. The answer already did. The comment names the clock: the one of this process | 2: a new install, and an end that the caller timed earlier. `window_passed` on both transports was green from the start |
| 5. Pairs that need 1b-3 | 16 tests: move, decommission, deletion and new install, each in both arrivals and on both transports. The handler locks the rows once | None for a deadlock: no pair had one. See below for the two that failed at first |

**The ends of point 5:**

| First | Row | Command 1 | Command 2 |
|---|---|---|---|
| The success, then any path but the deletion | completed | completed | cancelled, `earlier_attempt_succeeded` |
| The decommission | completed by the success | completed | cancelled by the decommission |
| The new install of the agent | waits for its third attempt | stays failed: the old agent is not listened to any more | cancelled by the new install |
| The move | cancelled by the move | stays failed | cancelled by the move |
| The deletion, in either order | gone | gone | gone |

**The move first is the one to know.** I had expected "completed", so these two tests failed at first. An answer that was on its way while the move committed is not taken. The end is clear and nothing is installed twice, but the row reads as cancelled although the software is on the device. When the device sends the answer after the move, the row is completed; the test checks that too. I changed the expectation, not the code.

### Checks

| Check | Result |
|---|---|
| The files you named: `softwareDeploymentWaiting`, `softwareInstallDeadline`, `softwareInstallLockOrder`, `softwareInstallLockOrderWaiting`, and the four of 1b-3 and 1c (`softwareDeploymentDeviceExit`, `softwareDeploymentFanOutBaseline`, `softwareDeploymentPartialFanOut`, `commandQueueUndoneAudit`) | 8 of 8 files passed, 448 tests |
| 12 more integration files about the boundary, the claim, late answers and the re-attach | 12 of 12 files passed, 232 tests |
| Unit suites beside the files changed in this round | 37 of 37 files passed, 705 tests |
| Unit suites beside the files of 1b-3 and 1c, and the two answer routes | 47 of 47 files passed, 1602 tests |
| All contract tests | 292 of 292 files passed: 9652 tests, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| eslint on the changed files | passed |
| API typecheck, source half | passed |
| API typecheck, tests half | did not finish, ended for lack of memory in two tries |
| API typecheck, 139 test files as a program of their own, with every one that imports a changed module | passed |

### Did not run

- The tests half of the API typecheck as a whole, and `pnpm pre-pr`, which contains it.
- The other integration files: this round ran 20 of 2463. The rest of the API unit suite and the web suite. All left to the CI.
- No browser check, and no new review, as you asked.

### Decisions for the owner

1. **A move, a decommission or a deletion of an install that was sent once** still writes "Cancelled before the device received it" on the row where the row stays. You named the two cancel paths, and the plan says that these paths close as today. Recommended: a small follow-up that passes `sentOnce` there too.
2. **An answer that a move overtakes** is lost unless the device sends it again. Recommended: accept it.
