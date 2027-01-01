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

**Both were accepted and are done, see Round 2.**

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

- **A re-attach** locks the pending rows of both its devices in one statement by id, before any command, so that it cannot deadlock with a cancel that reaches both rows by id.
- **A command that a claim took while a move or a decommission was running** is with the agent. It stays `sent`, and its result row stays open instead of reading "cancelled before the device received it". After a move the later answer is stored. After a decommission the agent may only answer its uninstall, so the reaper ends the row.
- **The refresh of an expired restore point at delivery** waits at most 2 s for a lock. Before, a poll and a path of the device could wait for each other without end, and Postgres could not see it.

New file `services/softwareDeploymentDeviceExit.ts`. The locking read of `softwareInstallRowLock.ts` became `lockInstallRowsWhere`, so that a row without a command can be locked by the same statement.

## Merge Danger

**Door:** two-way. No migration.

**Blast radius:** moving, decommissioning, deleting and re-attaching devices.

## Changes outside the plan's files

Each is asked for by a repository test: `deviceInstallBoundary/orgMoveParity.ts`, `parkedFanout.contract.test.ts`, `.github/scripts/integration-suites.txt`. Eight existing unit test files get a stand-in for the new module, and the fake transactions of three return what an update changed; no existing assertion changed.

## Testing

- [x] Added new tests

`softwareDeploymentDeviceExit.integration.test.ts`: 71 tests on real Postgres without guessed sleeps. Each path in the order shape, and against an answer (websocket and HTTP), a cancel of the deployment, a claim and a real poll with an expired restore point; a re-attach against a cancel of a deployment that holds both devices. The lock tests were seen red on the code before.

~~~
new integration file                                   71 passed, two runs of the final version
288 integration files that name restore points,        287 files ran: 5024 passed, 1 failed, 10 skipped
  re-attach, move, decommission or command delivery
  the failed one (deviceListQuery.rls, a time budget)  passed alone, two runs
  the 288th (rls-coverage, own configuration)          117 passed
all contract tests and 143 unit files (435 files)      16204 passed, 3 skipped
tsc: source half, and the 12 changed test files        passed
eslint on the changed files                            passed
~~~

Review run: in-session reviewer subagent.

## Not verified

- No load test and no browser check.
- A poll that has to give a command back while a path holds the device is ended by Postgres (`40P01`) and answers with an error. Its whole claim is undone, and the agent asks again. That needs a change in the delivery itself and is not part of this.
- `pnpm pre-pr` ran on an earlier commit (60 of 61; the tests half of the API typecheck ran out of memory). The whole API typecheck, the whole API unit suite and the web suite are left to CI.

Release note: none.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
```

## Round 2

New head: `baa54cd97d`. Still no pull request; its text above is adapted. Where an older section differs, this one is newer.

**Point 1 is done only in part.** The rest needs a file that was ruled out, so I stopped there.

| Point | Result |
|---|---|
| 1. Poll against a path of the device | **Part.** Neither hangs any more, and no command stays `sent` with a cancelled row. But the siblings are **not** delivered: the poll fails and its whole claim is undone |
| 2. Two devices in one transaction | Done: `lockPendingRowsOfDevices`, called in `confirmUnderLocks` after the last refusal and before the boundary |
| 3. A claim in the middle | Done for the move and the decommission. The later answer arrives only after a move, see below |

### Point 1: what works, what does not, and why

- The bound of 2 s is in every transaction that the refresh opens and writes in: superseding the old request, writing the new one, and discarding it after a failure. The first needs it too: a move rewrites the ledger rows of the device, so the refresh can already wait there.
- The refresh then fails as wanted, and the delivery pass gives the command back with `releaseClaimedCommandDelivery(…, 'same_transaction')`. **That statement needs the device as well.** The claim has already changed the command's row in this transaction. When a transaction changes a row a second time that it wrote itself, Postgres checks the foreign key again, also when the key is the same, and that takes a key share of the device. Shown in the server's log of the test and in a small experiment with two tables.
- So poll and path now wait for each other where Postgres sees it, and it ends the poll with `40P01` (in all four cases that I looked at). The poll answers 500, everything it claimed is `pending` again, and the path goes on and ends it. The agent asks again at its next poll.
- Not touched, as asked: `commandDispatch.ts`, `commandClaimEligibility.ts`, `routes/agents/commands.ts`, `softwareDeploymentLifecycle.ts`.

**Decision for the owner:** is the failed poll good enough?

- **Recommended, in 1b-4, which owns the delivery:** give commands back after the claim has committed, with `later`. Then the release holds nothing that the path waits for, and the siblings are delivered. Storing the renewed request (`persistRestorePointKey`) is such a second change too and would have to move with it.
- Or: the claim takes a key share of the device before its first command. That is the common order, but it is the new lock on poll and heartbeat that you ruled out.
- Or leave it: nothing is lost, one poll fails.

Two more facts about this point:

- The 2 s count for each lock. A pass with several expired requests can wait 2 s for each, with at most ten commands in a poll.
- The heartbeat uses the same delivery code. I tested only the poll.

### Point 3: what "takes the later answer" means

After a move the answer is stored, and the test shows it. After a decommission the command stays `sent` and the row `pending`, but the answer of such a device is refused as before: its agent is let in only to fetch and answer its uninstall. The row then ends by the time limit of the reaper (read in the code, not tested). Before this change it read "Cancelled before the device received it" at once, which was not true. So such a row now stays open longer.

Left as it is, existed before: a command that a failed push gives back between the read and the update is cancelled by the update, but its owning record is not. Installs cannot get there, because the give-back waits for their row. For a script the window is small (read in the code).

### For the next waves (1b-7)

- Cancel and retry lock result rows in the order of their ids before they change them. Until then a cancel takes them in the order of the table, so a re-attach can still meet it the other way round.
- A retry locks its devices first, because a purge holds the device and waits for the row.
- The Quick Support clean-up keeps the locks of the devices before.

### Seen red, on the code before

- Point 1, all four paths: "the paths wait for each other", ended by the test after 10 s. The deletion and the new agent hang there as well.
- Point 2, the re-attach first, with a queued and with a waiting row of the source: `deadlock detected`.
- Point 3, both paths, in the new test and in the pair of round 1: the row was `cancelled`.
- Never red, as expected: the cancel first, and a poll alone. The unit tests for point 1 and for the unchanged command were written with the change and only seen green.

### Checks

| Check | Result |
|---|---|
| New integration file, final version | 71 passed, two runs |
| Integration files that name restore points, re-attach, move, decommission or command delivery: 288 of 2337 files in `__tests__/integration` | 287 ran in two sets: 5024 passed, 1 failed, 10 skipped |
| The failed test: `deviceListQuery.rls`, "the page and the total are read with JIT off" | Ran into its time budget. Passed alone, two runs of 39. This branch does not touch that code |
| The 288th, `rls-coverage`, with its own configuration | 117 passed |
| All contract tests and 143 unit files of the changed modules, 435 files | 16204 passed, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| API typecheck, source half, and the 12 changed test files as a program of their own | passed |
| eslint on the changed files | passed |

The 287 files ran on the commit before the last changes. Since then only a comment in `deviceDecommission.ts` and tests changed.

One more file outside the list: `.github/scripts/integration-suites.txt` gets `deviceReattach/*`, because its test asks for it.

### Review

Review run: in-session reviewer subagent, on the diff of this round. No defect in the changed code that stops it. Taken: the decommission test claimed a later answer that a real agent cannot give; the poll tests accepted any failed poll and now accept only `40P01`; the bound on the discard had no test.

### Did not run

- `pnpm pre-pr`, and the tests half of the API typecheck as a whole.
- The other 2049 integration files, the rest of the unit tests, the web suite: left to the CI.
- A heartbeat in place of the poll. No load test, no browser check.

Release note: none.
