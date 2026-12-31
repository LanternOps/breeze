# Handoff: wave 1b-2, row before command, the paths that wait

PR: none, as the brief asks. Its title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15450`, on top of `…/wave-15449` (5da17df15a).

## Round 2

Three points of the independent review, all done in one commit on the same branch. Still no pull request. Where a section below differs, this one is newer.

**1. A caller that must end every command.** The suspension of a partner runs `cancelDeviceCommands` a second time after its commit, with the same `where`, in a transaction of its own (three tries after a lost lock race). If that fails, the suspension stands: Sentry, `commandCancelError` in the audit entry, `commandCancelFailed: true` in the response. Status stays 200, as for a failed billing cancel.

Only the suspension needed a change. A `software_install` can be left open only by a caller whose `where` can match one that was queued between the two reads:

| Caller | Can it leave an install open? | Sweeps again? |
|---|---|---|
| `routes/admin/abuse.ts`, suspension | Yes, all types on the partner's devices | Now yes, once after its commit |
| `services/tenantOffboarding.ts`, `queueDrainUninstalls` | No. It holds the devices `FOR UPDATE` before the first read, and queueing a command needs a share of the device row. The first read sees every install and waits for its row. Test | Not needed |
| `services/tenantOffboarding.ts`, the two others (abort, finalize) | No, `self_uninstall` by id | Not needed |
| `routes/devices/commands.ts`, cancel of one command | One known command, read before. If it is not cancelled, the person gets 409 and can ask again | The person |
| `jobs/patchJobExecutor.ts`, `services/updateRingQueuedWork.ts` | No, `install_patches` only | Not needed |
| `services/softwareRemoval/run.ts`, `services/softwareRemoval/stop.ts`, `services/softwarePolicyUninstallCancel.ts` | No, `software_uninstall` only | Not needed |
| `services/securityScanStart.ts`, `services/securityScanSweepStop.ts` | No, the command ids of scans | Not needed |
| `services/drRunStop.ts` | No, the commands of a recovery run | Not needed |
| `services/deviceUninstallDrain.ts` | No, `self_uninstall` by id | Not needed |

Left to 1b-3, not touched: `services/deviceDecommission.ts`, the move (`services/deviceOrgMove/moveDeviceOrgInTransaction.ts`) and the re-attach (`services/deviceInstallBoundary/handlers/commands.ts`). They do not call `cancelDeviceCommands`, only `propagateCancelledDeviceCommands`.

**2. The context of a release.** New helper `claimReleaseContext()` in `services/claimReleaseContext.ts`, used by `scriptCancellation.ts`, `dispatchDeviceCommand.ts` and `commandDelivery.ts`. `scriptDispatch.ts` had the same untrue `later` when it runs inside a request, so it uses the helper too. No effect for these command types. Call the helper outside a context that is opened only for the release. The double release of a deferred backup is unchanged.

**3. Who waits for whom.** The pairs now assert with `pg_blocking_pids` that the first path waits for the test's own session and the second one for the first path. The guards `startUntilItWaits` and `endsWithoutWaiting` still look at the whole database; in the pairs the exact check follows right after.

**Seen red:** the suspension test on the code before (nobody waited for the busy row, the install stayed open). The offboarding test pins what already held. The unit test for `same_transaction` in a script cancel and the one for a second cancel that fails were written with the change and only seen green.

| Check, round 2 | Result |
|---|---|
| `softwareInstallLockOrder` (both files), three runs | 77 passed, each run |
| 15 integration files of the changed callers (suspension, unsuspension, offboarding, uninstall drain, script cancel, pushes, releases) | 272 passed |
| 171 unit files that name a changed module | 7052 passed, 1 skipped |
| All contract tests | 9651 passed, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| eslint on the changed files | passed |
| Typecheck: source half, and the changed test files alone | passed |

Not run in round 2: `pnpm pre-pr`, the second large integration set of round 1, and a new review of these changes.

**The contract holds.** No name, type or text of the plan had to change. One type is added: `ClaimReleaseContext` (`'same_transaction' | 'later'`), exported from `services/commandDispatch.ts`.

## What the plan asked for

| Task | State |
|---|---|
| 1. The two answers | Done, websocket and HTTP. The row is locked by the first statement of the transaction; only `software_install` is retried after a lost lock race |
| 2. An answer that cannot be processed | Done, in `markCommandResultProcessingFailed` |
| 3. Release | Done. `context` is a required argument of both functions |
| 4. `cancelDeviceCommands` | Done, three steps, skip for an install queued meanwhile |
| 5. Mark as failed | Done |
| Seven paths in the order shape | Done |
| Pairs in both arrivals | Done: answer & answer, answer & reaper, answer & mark as failed, answer & tenant cancel, failed push & claim, failed push & answer. The answer pairs run over both transports |

## For the waves above

- `releaseClaimedCommandDelivery(commandId, executedAt, context, deferral?)` and `expireRefusedClaimedCommandDelivery(commandId, executedAt, context, reason)`: `context` is the third argument.
- **1b-4 (`result.sentOnce`):** `later` alone does not mean that a send was tried. `refreshClaimedPayloadForPush` also releases with `later` when the payload could not be prepared, before any send. The tries to send are in `dispatchDeviceCommand.ts` and `commandQueue.ts` (two places).
- **1b-4, 1b-7:** a push that runs inside a held database context gives back with `same_transaction`, see the first deviation. Installs are sent after the commit, so they take `later`.
- **1b-7:** in `later` the lock on the row is the first statement inside the system context of both functions. The answer of `lockInstallRowOfCommand` is not used yet; it holds `cancelRequestedAt`.
- **1b-5:** `cancelDeviceCommands` runs the hooks with all rows locked, so a hook may write the row without waiting.

Order of locks after this wave:

| Path | Order |
|---|---|
| Answers, answer that cannot be processed, `later` release, mark as failed | row, then command. Both wait |
| `cancelDeviceCommands` | all rows by id, then the commands. An install queued meanwhile: command, then its row with skip |
| `same_transaction` release | command only (already held) |

## The two questions of the brief

**The row reaper and a success that is being stored.** The new order alone is enough; the reaper is unchanged. The answer holds the row from its first statement, and the reaper skips a row that is held. Test: `the reaper leaves a row whose success is being stored`, over both transports, 80 minutes after delivery, with the answer stopped between its command and its row and a whole reaper run in between. On the old code the reaper failed the row and the success was lost.

**Two reaper runs that hold automation runs in opposite orders.** Not made easier by this change, so not done. Today a domain settles the automation action of each command while it goes through its list, in the transaction of the domain. So the order of the `automation_runs` rows follows the order of the commands. Effect: Postgres ends the transaction of one domain, nothing is half done, and the next run repeats it. What it takes, one of these:

1. Collect the settlements of a transaction, look up their run ids, and settle at the end, sorted by run id, after all rows and commands. It must be done in every place that settles several in one transaction: the three domains `softwareInstallCommands`, `softwareDeploymentResults` and `deviceCommands`, and the cancels in system scope.
2. Settle each action in a transaction of its own after the commit. Then no two runs are held at once, but a crash between the two leaves an action open, so a sweep has to find those.

The first keeps today's all-or-nothing.

## Deviations

- **A push inside a held context gives back with `same_transaction`.** The plan calls every push `later`. But a claim joins a transaction that is already open, so that transaction still holds the command, and waiting for the row would be the wrong order. `refreshClaimedPayloadForPush` and `dispatchDeviceCommand` therefore look whether a context is held. Two tests.
- **A cancel logs the ids of installs it leaves open** because their row is busy. The plan does not ask for it; the caller sees only what was cancelled.
- **`.github/scripts/integration-suites.txt` gets one source line** (`routes/agents/commands.ts` for the suite `software`), because a repository test asks for it.
- **The lock helpers of the 1b-1 test moved** to `__tests__/integration/helpers/heldLocks.ts`, unchanged, so both files use them. Its tests are unchanged.
- **Changed assertions in existing tests.** All follow from the required argument or from the extra read:
  - The exact arguments of a release or a refusal now include the context: `commandDelivery`, `commandDelivery.restorePoint`, `commandQueue`, `dispatchDeviceCommand`, `scriptDispatch`, `heartbeat`, `workstation`, `diagnosticDelivery`, `pamActuationWorker`.
  - `commandCancelPropagation.bulk`: "bounds the UPDATE to the rows it read" expects two reads instead of one. The second is still the caller's condition.
  - Other changes are calls with the new argument and mocks that know the row lock. No outcome or text changed.

## Review

Review run: in-session reviewer subagent, on the whole diff against the base branch. Nothing blocking. Two points, both taken:

- An install left open by a cancel was not logged, and the comment promised a next sweep that not every caller has. Now logged, comment corrected.
- No test for an answer that loses every try. Added: three tries, then parked.

The log line and that test came after the review and were not reviewed again.

## Checks

| Check | Result |
|---|---|
| `softwareInstallLockOrder` (both files), three runs on the last commit | 75 passed, each run |
| `commandLateResultAcceptance`, `lateCommandResultRecovery`, `agentCommandRelayWithdraw`, `offboardingEntryDeadlock`, `deadlockRetry` and ten more integration files that call the changed functions | 441 passed |
| A second set of 23 integration files (answers, cancels, software deployments, command history, lock order) | 558 passed, 1 skipped |
| `offboardingEntryDeadlock`, `softwareUninstallPathSettlement` on the last commit | 10 passed |
| Unit suites of the changed files and their callers, 100 files, on the last commit | 3512 passed |
| All contract tests (`npx vitest run contract`) | 9651 passed, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| `pnpm pre-pr` | 60 of 61 checks passed. `typecheck @breeze/api` was ended for lack of memory in its tests half |
| API typecheck, source half alone (`tsc --build tsconfig.src.json`) | passed |
| API typecheck, the 26 changed test files alone | passed |

The two large integration sets and the contract tests ran before the last commit, which adds a log line in `cancelDeviceCommands` and one test.

## Seen red

On the code before the change, 37 of the 46 tests that the new file had then:

- Order: "the path holds command … while it waits for the result row" (answers, cancels, mark as failed) or "the path ended without waiting for the result row" (parked answer, releases, refusals).
- Both arrivals: the first path did not hold the row.
- The reaper and a success being stored: the row was `failed`.
- `other types take no row lock` was red because of its fixture (the row was linked to the command), and the fixture was corrected. It is a guard.
- The deadlock test ran into its time limit there, and was then changed to say why at once.

With the change in place and one part taken out:

- Without the retry: `an answer that loses a deadlock is stored`, both transports.
- Without the skip for late installs: `an install queued meanwhile never makes the function wait…`.
- With the row lock also in `same_transaction`: `never asks for the row`, all three cases.

Never seen red, and not expected to be: `a cancel that waits for the claimed command finds it queued after the heartbeat commits`, `an install without a result row is cancelled as before`, `answer and reaper, the reaper first`, `an answer whose storing fails is parked, and a second try stores it`. They pin what already held. The two tests for a push inside a held context and the test for three lost tries were written after the code and only seen green.

## Not verified

- No deadlock was measured under load. The tests bring two paths together one pair at a time.
- An old and a new server side by side during an update. The plan accepts that Postgres can end one of two transactions there.
- No browser check.
- **The whole API typecheck.** Its tests half did not finish; left to the CI.
- The whole API unit suite and the web suite: left to the CI.

## What a person should look at in a browser

Nothing looks different. If you want to see the paths once:

1. Deploy software to an online device and wait for the end: device page, commands tab, the install is completed, and the deployment shows the device as completed.
2. Deploy to an offline device and cancel the install in the commands tab: command and deployment row are both cancelled.
3. Mark an install as failed that has been running for more than 10 minutes: command and deployment row are both failed.

## Refused calls

None.

## Decisions for the owner

- None that block. If automation runs should be settled in one order, that is a change of its own (above, option 1 recommended).
- The private note of round 1 about `routes/admin/abuse.ts` is settled by round 2, point 1.

## Release note

None. Only the order of locks changes, and a partner suspension cancels once more after its commit.

## Pull request text

**Title:** `fix(api): the paths that wait lock an install's row before its command`

```markdown
Closes #15450
Refs #15447

## What

Every path that waits for locks on a `software_install` now takes the deployment result row first and the command second. The paths that never wait came with the wave before.

- **Answers of an agent**, over the websocket and HTTP. An install answer that loses a lock race is stored again (three tries) instead of being parked.
- **An answer that cannot be processed**: row, then command.
- **Giving a claimed command back** (`releaseClaimedCommandDelivery`, `expireRefusedClaimedCommandDelivery`): a new required argument says where it happens. `later`, after the claim was committed, locks the row first. `same_transaction`, the answer to a heartbeat or a poll, touches only the command that it already holds.
- **`cancelDeviceCommands`**: reads the installs, locks their rows by id in one statement, then locks and cancels the commands. An install that is queued meanwhile has its row taken without waiting. If the row is busy, the command stays open, is logged and is not returned.
- **Mark as failed**: row, command, then the propagation.
- **The suspension of a partner** cancels the open commands once more after its commit, so that an install queued during the first run ends as cancelled too. If that second run fails, the suspension stands, and the response (`commandCancelFailed`) and the audit entry (`commandCancelError`) say so.

Apart from the suspension only the order of locks changes. Outcomes and texts are the same.

With this order the reaper leaves a row alone while its success is being stored. Before, it could fail that row, and the success was lost.

## Changed assertions in existing tests

- Exact arguments of a release or a refusal include the new required argument.
- `commandCancelPropagation.bulk.test.ts` expects two reads instead of one: the installs first, then the locked read with the caller's condition.
- `abuse.test.ts` expects two cancels instead of one, the second after the commit.

`.github/scripts/integration-suites.txt` gets one source line, which its own test asks for.

## Evidence

```
npx vitest run -c vitest.integration.config.ts src/__tests__/integration/softwareInstallLockOrder   77 passed, three runs
15 integration files of the changed callers                                                         272 passed
unit suites that name a changed module (171 files)                                                  7052 passed, 1 skipped
npx vitest run contract                                                                             9651 passed, 3 skipped
tsc --build tsconfig.src.json, and the changed test files                                           passed

On the commit before the last one:
15 integration files around results, releases, relay and offboarding                                441 passed
23 integration files around answers, cancels and software deployments                               558 passed, 1 skipped
pnpm pre-pr                                                                                         60 of 61 checks passed
```

The one check of `pre-pr` that did not pass is the API typecheck: its tests half ran out of memory and is left to CI.

New: `softwareInstallLockOrderWaiting.integration.test.ts`, 52 tests with two real connections and no guessed sleeps: each path in the order shape, and each pair in both arrivals. The lock tests were seen red on the code before, the deadlock tests with the retry taken out.

Review run: in-session reviewer subagent.

## Not verified

- No load test.
- The whole API typecheck, the whole API unit suite and the web suite are left to CI.

Release note: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
