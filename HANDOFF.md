# Handoff: wave 1b-3, row before command, the paths of a device

PR: none, as the brief asks (no number, no URL). Its title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15451`, on top of `…/wave-15450` (53cd07b63e).

## Changes to the contract

`endWaitingRowsOfDevice` and `lockPendingRowsOfDevice` have the names and types of the plan. Two things had to be added:

1. **The lock function of 1b-1 could not be used as it was.** `lockInstallRowsOfCommands` finds rows by command id, and a waiting row has no command. Its one locking `SELECT` is now `lockInstallRowsWhere(tx, where, { skipLocked })` in `softwareInstallRowLock.ts`, and both the old function and the new file use it. There is still only one statement that locks result rows by id. The row type is exported as `InstallRow`. The behaviour of the 1b-1 functions is unchanged.
2. **The deletion locks all rows of the device, not only the pending ones** (`lockRowsOfDevice`, same file). The plan says `lockPendingRowsOfDevice`. A late answer to an install that has already ended locks that ended row and then its command, while the deletion removes commands before rows. With the pending rows alone, the test for this pair stayed red.

## What the plan asked for

| Task | State |
|---|---|
| 1. Move | Done: one call and its comment, before the device row is written |
| 2. Decommission | Done: device `FOR UPDATE` first, isolation check, rows, commands |
| 3. Deletion | Done, with all rows (see above) |
| 4. New agent install | Done: pending rows before the commands, outcomes as before. A waiting row goes on waiting |
| 5. The three other places that set `decommissioned` | Not touched |
| Each path in the order shape | Done, for a queued and for a waiting row |
| Each path against an answer, a cancel and a claim, both arrivals | Done, answers over websocket and HTTP |
| A heartbeat waits no longer than for the device lock | Done: it waits for the path and for nothing else |

## Other deviations

- The plan gives no text for a decommissioned device. I wrote: "The device was decommissioned. The software was not installed."
- Three files outside the plan's list, each because a repository test asks for it: `deviceInstallBoundary/orgMoveParity.ts` (the new call in the move), `__tests__/parkedFanout.contract.test.ts` (the new device lock in the decommission), `.github/scripts/integration-suites.txt` (two sources of the new test).
- Existing unit tests got a stand-in for the new module, because their fake transactions do not know the locking read: `moveOrg`, `deviceDecommission`, `deviceDeletion` (two files), `lifecycleRefusals`, `core.decommission`, `cascadeDelete`, `devices`. No existing assertion changed.
- `DeviceDeletionTx` now includes `select`.

## Order of locks, first to last

| Path | Order |
|---|---|
| Move | ticket link advisory lock; the acting user (only with step-up); both organizations; PAM checks and elevation requests; custom field values, manual assets, Intune devices, backup provider devices, EDR tables, discovery profiles; **device**; caller verifications, diagnostic grants, endpoint messages and conversations, security scans, alert references, PSA mappings, group admissions, policy assignments; **result rows by id**; device update with its triggers; discovered assets; **commands**; the records that own the commands; link group, AI runs, tickets, alerts, site data |
| Decommission | **device**; isolations (read); **result rows by id**; group admissions; device update; **commands**; the records that own them; the uninstall command, if asked for |
| Deletion | **device** (waits 3 s at most, as before); isolations (read); **all result rows by id**; hardware, alerts, PSA, AI, discovered assets, topology, fix outcomes; the cascade, **commands** before result rows; EDR and policy assignments; the device itself |
| New agent install | **device**; caller verifications; **pending result rows by id**; **commands**; the records that own them; the other handlers of the boundary |

The order was read in the code. The tests prove device, rows, commands; they do not prove the place of the other tables.

## For the next waves

- `endWaitingRowsOfDevice` returns the number of ended rows. No caller uses it yet.
- `lockInstallRowsWhere` takes any condition on `deployment_results` and always orders by id.
- **1b-4:** queueing a command takes a key share of the device row, so it now waits for a decommission from that path's first statement.
- **1b-7 (retry):** a retry that writes the row first and then needs a key share of the device has the opposite order of these four paths. Lock the device first. (Read in the code, not tried.)

## Decisions for the owner

1. **Two devices in one transaction.** The confirm of a re-attach (`services/deviceReattach/confirm.ts`) runs the boundary on the target and then decommissions the source. It takes rows and commands of the target, then rows of the source. A cancel of a deployment that has both devices could meet it in the other order, and Postgres would end one of the two. This was possible before for two queued installs; **this wave widens it to all pending rows, waiting ones included**. Read in the code by me and the reviewer, not reproduced. The file is not in this wave's list, so I left it. **Recommended, before the policy window is switched on:** one statement in `confirmUnderLocks`, before the boundary, that locks the pending rows of both devices by id.
2. **A claim in the middle of a move or a decommission** (existed before, not changed; the brief forbids tidying there). Both read the pending commands without a lock. If the claim commits between the read and the update, the command stays `sent` while its row says "Cancelled before the device received it". **Reproduced** with a test I then removed. The new agent install and the deletion do not have it. **Recommended as a change of its own:** propagate only the commands that the update really changed (`.returning({ id })`), as the new agent install does. The new test for this pair checks only the command for these two paths, and its comment says so.

The clean-up of Quick Support devices deletes several devices in one outer transaction, so it holds the locks of the earlier ones. As before; such devices rarely have deployment rows.

## Review

Review run: in-session reviewer subagent, on the whole diff against the starting commit. No defect in the order of the four paths. Taken:

- Three more unit suites used fake transactions without the new read. Fixed.
- No test for a claim that succeeds. Added for all four paths.
- An answer that loses a lock race tries again, so a deadlock could stay unseen. The pairs now fail on any lost lock race and on a server error of the HTTP answer.
- The heartbeat test now checks that the path holds the device.

Not taken: the two points under "Decisions for the owner". The fixes after the review were not reviewed again.

## Checks

| Check | Result |
|---|---|
| New file `softwareDeploymentDeviceExit.integration`, 60 tests | 60 passed, four complete runs, one of them on the last commit |
| 45 integration files: the ones the brief names, org moves, re-attach, installs, device deletion | 479 passed |
| 27 more: device lifecycle, purges, lock order, PAM, Quick Support, new file included | 581 passed |
| 144 unit files that name a changed module | 6204 passed, 1 failed: `parkedFanout.contract` asked for the entry above. Passed after it, in the contract run |
| All contract tests (`npx vitest run contract`) | 9651 passed, 3 skipped |
| `integration-suites.test.mjs`, `integration-suite-coverage` | 26 and 5 passed |
| 17 more integration files that delete or decommission a device, on the last commit, new file included | 353 passed |
| `pnpm pre-pr` | 60 of 61 checks passed. **`typecheck @breeze/api` did not pass:** its tests half was ended for lack of memory |
| API typecheck, source half alone (`tsc --build tsconfig.src.json`) | passed |
| API typecheck of 110 test files alone: every changed one and every one that names one of the four paths | passed, after it had found errors in two changed files (fixed in the last commit) |
| eslint on the changed files | passed |

All sets but the 17 files ran before the last commit, which changes only types in two test files; the set of 45 also ran before the tests were extended after the review. No source file changed after any of them.

## Seen red

- **On the code before the change:** 31 of the first 56 tests. Order: "the path holds command … while it waits for the result row". Pairs: the first path did not hold the row. Waiting rows stayed pending.
- **With the pending rows alone in the deletion:** the late answer to an ended install.
- **Final version with the lock functions emptied:** 34 of 60, the four new claim tests among them.
- **Never seen red**, they pin what already held: a claim that finds the path first, a claim that refuses the install, `deleting the last device leaves the deployment cancelled`, a cancel that comes first, an answer that comes first for the deletion and the new agent, the heartbeat tests, a queued install that ends as today, `other devices of the same deployment go on waiting`, a new agent that leaves a waiting row alone.
- The unit tests of the new module and of the call order were written with the change and only seen green.

## Not verified

- No load test. The tests bring two paths together one pair at a time.
- The two-device case under "Decisions for the owner" was not reproduced.
- The order tests run in system context. One test runs the decommission in the context of an organization; the move has none.
- An old and a new server side by side during an update.
- No browser check.
- The whole API unit suite and the web suite: left to the CI.
- **The whole API typecheck.** Its tests half did not finish; left to the CI.

## What a person should look at in a browser

Nothing new to see until a deployment can wait for a maintenance window. To see the paths once:

1. Deploy software to an offline device, then decommission the device. Deployment page: the device is cancelled with "Cancelled before the device received it".
2. The same with a move to another organization.
3. Deploy to two offline devices and delete one for good. The deployment still opens and shows the other device as pending.

## Refused calls

None.

## Release note

None.

## Pull request text

**Title:** `fix(api): the paths of a device lock its deployment rows before its commands`

```markdown
Closes #15451
Refs #15447

## Summary

A move to another organization, a decommission, a deletion and a new install of the agent now take their locks in the order of every other path: device, deployment result rows by id, commands.

- **Move and decommission** also end the installs that wait for a maintenance window: cancelled, with the reason on the row.
- **Decommission** locks the device `FOR UPDATE` in its first statement, so no new work is queued for it meanwhile.
- **Deletion** locks all rows of the device, also ended ones, because a late answer locks its row too.
- **A new agent** leaves a waiting row as it is. The outcomes for queued and sent installs are the same.

New file `services/softwareDeploymentDeviceExit.ts`. The locking read of `softwareInstallRowLock.ts` became `lockInstallRowsWhere`, so that a row without a command can be locked by the same statement.

## Merge Danger

**Door:** two-way. No migration.

**Blast radius:** moving, decommissioning, deleting and re-attaching devices.

## Changes outside the plan's files

Each is asked for by a repository test: `deviceInstallBoundary/orgMoveParity.ts`, `parkedFanout.contract.test.ts`, `.github/scripts/integration-suites.txt`. Eight existing unit test files get a stand-in for the new module; no existing assertion changed.

## Testing

- [x] Added new tests

`softwareDeploymentDeviceExit.integration.test.ts`: 60 tests on real Postgres without guessed sleeps. Each path in the order shape, and against an answer (websocket and HTTP), a cancel of the deployment and a claim, in both arrivals. 31 of the first 56 were red on the code before. With the locks taken out, 34 of 60 are red.

~~~
new integration file                                    60 passed, four runs
45 integration files (moves, re-attach, installs)       479 passed
27 integration files (lifecycle, purges, lock order)    581 passed
unit suites that name a changed module (144 files)      6204 passed, 1 failed, fixed since (parkedFanout.contract)
npx vitest run contract                                 9651 passed, 3 skipped
17 more integration files (last commit)                 353 passed
pnpm pre-pr                                             60 of 61 checks passed
tsc: source half, and 110 related test files            passed
~~~

Review run: in-session reviewer subagent.

## Not verified

- No load test and no browser check.
- The one check of `pre-pr` that did not pass is the API typecheck: its tests half ran out of memory. The whole API typecheck, the whole API unit suite and the web suite are left to CI.

Release note: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```
