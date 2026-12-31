# Handoff: wave 1b-1, row before command, the paths that never wait

PR: #16028, https://github.com/LanternOps/breeze/pull/16028
Branch: `feature/15447-deployment-policy-windows/wave-15449`

**The contract holds.** Names, types and texts of "The row of an install, locked first" are as the plan has them. One name is added, `deploymentIdOfInstall` (below). No other wave has to change anything.

## What the plan asked for

| Task | State |
|---|---|
| 1. The shared function | Done. `services/softwareInstallRowLock.ts`, with a unit test |
| 2. Claim | Done, for push, heartbeat and parked device. Hold reason `install_row_busy` |
| 3. Reaper, commands | Done. Domain `softwareInstallCommands`, function `reapStaleSoftwareInstallCommands` |
| 4. Reaper, rows | Done. The skip is in the update statement itself |
| Proven with a real database | Done. `softwareInstallLockOrder.integration.test.ts`, 25 tests |

## For 1b-2

Exports of `services/softwareInstallRowLock.ts`:

- `type InstallRowLock`: `none`, `busy` (only with `skipLocked`) or `locked` with the row.
- `isPolicyWindowRow(row)`.
- `lockInstallRowOfCommand(tx, commandId, { skipLocked? })`. Without `skipLocked` it waits, and gives the row as the other transaction left it (tested).
- `lockInstallRowsOfCommands(tx, commandIds, { skipLocked? })`. One lock statement, by row id. Every given id is in the map. The pairs are one JSON parameter; the ids of the commands are one parameter each, so split a list above about 60,000.
- `deploymentIdOfInstall({ type, payload })`: added. The deployment of an install or null, without a query. Use it to skip the call for other types.

`tx` needs only `select`, so the ambient `db` inside a held context works too.

Order of locks after this wave:

| Path | Order |
|---|---|
| Claim | command (skip), then the row with skip and only before a cancel. Busy: held |
| Reaper, `softwareInstallCommands` | row (skip), command (skip), both writes. A busy one gives both locks back through a savepoint |
| Reaper, `softwareDeploymentResults` | row (skip), no command |
| Reaper, `deviceCommands` | no install any more |
| Answers, both releases, `cancelDeviceCommands`, mark as failed | unchanged: command, then row. These are yours |

- After the row and the command, claim (push only) and reaper still settle automation actions in the same transaction, which can wait for an `automation_runs` row. That is as before. A path that holds an automation run and then asks for a result row or a command can still meet them. Take the run after the row and the command.
- Test helpers to reuse in `softwareInstallLockOrder.integration.test.ts`: `endsWhileHeld`, `startUntilItWaits`, `holdOpen`, `isHeld`. For your waiting paths use `expectRowLockedBeforeCommand` of the 1a fixture.

## How the hold and the re-check of a cancelled deployment follow each other

1. The claim locks the command, then `softwareInstallRevalidation.ts` reads the result row without a lock. Cancelled: the claim wants to cancel the command with `deployment_cancelled`. This is unchanged.
2. Then, before anything is written, the claim takes the row with skip. Free: the command is cancelled as before. Busy: the command stays `pending` and is not delivered.
3. The next claim starts again at 1, so it reads the row as it is by then. Nothing of the first answer is kept.

An install that the re-check lets through does not ask for the row lock.

## Deviations

- `commandReconcile.ts` is unchanged and `commandDispatch.ts` changes in one comment. The plan lists their four calls, but the hold is made inside `partitionClaimable`, so all callers get it.
- The reaper undoes a savepoint for an install it leaves. The plan does not ask for it. Without it the row stayed locked until the run's transaction ended, while that transaction can wait for an automation run. Found in review, seen red.
- The hold is decided before the order rule for older commands, not in the part that cancels, so that this rule knows what really ends.

## Review

Review run: in-session reviewer subagent. One round, on the first commit.

| Finding | Result |
|---|---|
| Medium: the reaper kept the row of an install whose command was busy | Fixed, with a test seen red |
| Low: a sent install refused in a reconcile step would log `install_row_busy` instead of its reason | Not changed. Installs are never sent again by that step, so it cannot happen today; the outcome is the same |
| Low: three weak spots in the tests | Two fixed (the cancel-first test now waits until both paths are blocked; a waiting lock is tested against a changed row). See "Not verified" for the third |
| Low: comments naming the old function | Fixed |

## Checks

Run locally:

| Command (in `apps/api`) | Result |
|---|---|
| `npx vitest run -c vitest.integration.config.ts …/softwareInstallLockOrder` (new) | 25 passed |
| The same config: `commandPushClaimEligibility`, `commandClaimCancelAudit`, `commandClaimHoldFault`, `offboardingEntryDeadlock`, `softwareInstallClaimRecheck`, `deviceCommandOfflineQueue`, `automationTerminalReconciliation`, `commandReconcileResend`, `softwareDeploymentPolicyWindowStatus`, `commandAuthorizationSubject` | 10 files, 175 passed |
| After the last change of the reaper, again: `deviceCommandOfflineQueue`, `automationTerminalReconciliation`, `commandReconcileResend`, `commandAuthorizationSubject` | 4 files, 125 passed |
| After the last commit, again: `softwareInstallLockOrder`, `softwareInstallClaimRecheck`, `commandPushClaimEligibility` | 3 files, 44 passed |
| `npx vitest run src/jobs/staleCommandReaper` | 12 files, 233 passed |
| `npx vitest run src/services/{softwareInstallRowLock,commandClaimEligibility,commandDispatch,commandReconcile,commandTimeouts}` | 11 files, 293 passed |
| `npx vitest run contract` | 292 files, 9651 passed, 3 skipped |
| `pnpm pre-pr` | 60 checks passed, among them ESLint of `@breeze/api`. The API typecheck did not finish: it named one error in the new file, since fixed, and then ran out of memory |
| `npx tsc --build tsconfig.src.json`, after the fix | no error |
| `npx tsc --build tsconfig.tests.json` | did not finish: out of memory. Not a pass |
| `npx tsc -p` with a temporary config of only the two new test files, against the declarations of the src half | no error |

## Seen red

- With the code of `main` (the shared function as an empty stub, the new reaper function as an alias of the old one): 16 of the first 23 tests. The claim and the reaper waited for the row, both kinds of commands were closed in one transaction, and the reaper beside the tenant cancel ended in `40P01`.
- `a busy install of a parked device stays queued` failed there because of its fixture. It was seen red for the right reason afterwards, with the hold taken out.
- Each guard taken out by itself: the hold in the claim (4 tests), the order by row id (1), the skip in the row reaper (1).
- `gives the row back when the command is busy, while the run goes on`: red before the savepoint.
- Green from the start, as guards: `a command of another type locks nothing`, `a command whose payload names a deployment of another device locks nothing`, `an install that may go out does not ask for its row`, `leaves an install whose command is held`, `an install without a result row is closed as before`, `the cancel first`, `claim and reaper, the reaper first`, `a lock that waited has the row as it was left` (written after the function).

## To look at in a browser

Nothing changes on a page. A quick check that installs still run:

1. Software, Deployments: deploy a package to one online device. It completes as before.
2. Deploy to an offline device, cancel the deployment, then bring the device online. The install does not run and the device reads as cancelled.

## Not verified

- Two server versions side by side.
- The timeout tests keep the deployment's start recent, so that only the command's clock ends the install. In use the row's own clock is usually first.
- The whole API unit suite, the web suite and the other integration tests: left to CI.
- The typecheck of all API test files: it ran out of memory. Only the two new test files were checked, and no other test file changed. CI decides.
- The PR body was written while that typecheck still ran, so it says "not finished". It was left alone, because an edit cancels CI.
- `npx vitest run contract` ran on the first commit and was not repeated after the two small fixes.
- The result of CI and of the security review: not waited for.

## Refused calls

None.

## Decisions for the owner

None.

## Release note

None: no visible change.
