# Handoff: wave 1b-5, back to waiting, and which answer counts

PR number and URL: none, as the brief asks. Title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15455`, tip `4cbf312181`, on top of `…/wave-15452` (`8c991a87c6`).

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

- **1b-3 (`…/wave-15451`) is not in this branch.** A trial merge had no conflict. Merge it before or together with this one: until then a move and a decommission take commands before rows, and the success that closes command 2 takes the row first, so the two can deadlock.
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
- **A cancel after a send was tried.** The command is closed as a server timeout, so a late success still counts. The row reads as cancelled.
- **A new install of the agent.** A waiting device stays. A queued install waits again. One that the old agent had, or may have had, fails with its own text.
- **No automation action is settled** for these rows. No automation creates such a deployment.

Every path locks the row before the command.

## Changed tests and other files

Three integration files used a `policy_window` row to pin the outcome of before:

- `softwareInstallLockOrderWaiting`: a success after a timeout or after "Mark as failed" completes the row.
- `softwareInstallLockOrder`: an install that nobody took waits again.
- `softwareInstallDeadline`: the fixture is a row of another schedule; its assertions are unchanged.

The compiler or a repository test asks for the entry in `fileBrowserHelpers.ts` with its test, the new argument in `softwareDeploymentResult.test.ts`, and one line in `.github/scripts/integration-suites.txt`.

## Evidence

- New integration file, real Postgres, both transports: 101 passed. Each named pair of paths runs in both arrivals
- 103 more integration files about the reaper, the cancel, the claim, the answers and the agent boundary on the final code: 2642 passed, 1 skipped. 24 further neighbours passed before the last commit
- Unit suites of the changed files and their neighbours, 46 files: 1193 passed
- All contract tests, 292 files: 9652 passed, 3 skipped
- `go test ./internal/wire/...`, golangci-lint, eslint on the changed files and `integration-suites.test.mjs` (26): passed
- API typecheck: the source half, and the 7 changed test files as a program of their own, passed
- `pnpm pre-pr`: 60 of 62 passed. The tests half of the API typecheck ran out of memory; golangci-lint missed a system header and passed once it was there
- Red before the change: 52 tests of the new file, and the two for a send that fails after an earlier success

## Not verified

- The tests half of the API typecheck as a whole, the whole API unit suite, the web suite and the remaining integration files (`rls-coverage` among them; no schema change here): left to the CI
- No browser check

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuvBxNJyCJbjfBvkdyw
```
