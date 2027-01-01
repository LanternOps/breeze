# Handoff: wave 1b-4, the deadline as a time

PR: none, as the brief asks. Its title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15452`, tip `8c991a87c6` (round 2, see the end), on top of `…/wave-15450` (53cd07b63e).

## Read first: the contract, and two points beside it

**Two small differences in the contract.**

1. `OfflinePolicy`: the two `queue` members carry `deliverBy?: never` and `deliverWithinMs?: never`. Without that TypeScript accepts a policy with both. How you write a policy does not change.
2. `result.sentOnce` is written for `software_install` only. The plan speaks of "a command". `result` of an open command is part of what the API returns, and `desktopSessionStop.ts` decides by `result == null`, so other types would have got another answer.

**The API shows the note of an install.** After a failed push, `GET /devices/:id/commands`, `GET /devices/:id/commands/:commandId` and `GET /devices/:id/patches/history` return `result: { sentOnce: true }` for the waiting install instead of `null`. `deliveryDeferred` is already returned like this. Nothing in the web app reads it. This is the one place where an answer of today differs. See "Decisions for the owner", 1.

**The order rule asks the database too, since round 2.** "An older command goes first" (`services/commandOlderInFlight.ts`) compares the deadline of the older command with `clock_timestamp()`, like the claim. The file is not on the plan's list for this wave; the owner decided it.

## What the plan asked for

| Task | State |
|---|---|
| Baseline: the deadline of every type and length of `commandOfflinePolicy` | Done first, green before and after |
| 1. A time goes through unchanged | Done, with `deliverByForDevice` in both fan-outs |
| 2. The handover asks the database | Done in the push, the heartbeat and `takeRedelivery`. The order rule as well, since round 2 |
| 3. `software_install` is never sent again by the reconcile step | Done, a guard, green from the start |
| 4. `sentOnce`, merged notes, an answer replaces them | Done, for installs |
| 5. `endKind` is required | Done, all three callers |
| `markCommandsSent` removed | Done. A search in `apps/api`, `ee/` and `packages/` found only the definition and its tests; documents still name it |

## Deviations

- **A device that `deliverByForDevice` leaves out fails** ("No delivery deadline was given for this device"). It never falls back to the standard length, because that install could start days after its window. Without the map nothing changes.
- **`takeRedelivery` locks the row first**, then updates. Postgres does not read the clock again in an update that waited for a row whose holder changed nothing. It is one more statement for each second delivery, and it holds no other lock while it waits.
- **The heartbeat's update had no deadline at all**, only its read. It has one now.
- **A refusal sets the deadline to `clock_timestamp()`**, the clock that the claim compares with.
- **`sentOnce` is also written when the answer to a push was "offline"** or another failure where perhaps nothing left the server. It means "a send was tried".
- **`services/commandDelivery.ts` is unchanged.** The plan lists it, but its releases after a failed preparation need no change.
- `dispatchDeviceCommand.ts` needed no change for the time itself, only for the note.
- Two pre-checks with the process clock stay. They can only hold a command back, never hand one over: `hasTimeForResend` in `commandReconcile.ts`, and `prepareCommandRevalidations` in `commandClaimEligibility.ts` (this wave may not touch it; its comment "same … deadline predicates" is no longer exact).
- **Changed assertions in existing tests:** the exact arguments of a failed install push include the note; the claim's condition is `clock_timestamp()` instead of a bound time; calls of `propagateTimedOutDeviceCommand` pass `endKind`.

## Who reads and writes `result` of an open command

Found by reading the code.

| Writes, and the command stays open | How |
|---|---|
| `releaseClaimedCommandDelivery` | merges |
| `expireRefusedClaimedCommandDelivery` | merges |
| `rearmIdempotentCommandForDelivery` (`commandQueue.ts`) | sets null, `desktop_stream_stop` only |
| `releaseStrandedPatchRestart` (`patchJobFinalizer.ts`) | back to pending, leaves `result`, `schedule_reboot` only |

A claim leaves `result` alone, so the notes are still there while the command is `sent`. Answers, cancels, "Mark as failed" and the reaper replace `result`. Two cancels in `services/topology/` (`siteConfiguration.ts`, `tenantLifecycle.ts`) keep it.

| Reads it while the command is open | What it does |
|---|---|
| The three GET routes above | return it |
| `desktopSessionStop.ts` | asks if it is null |
| `jobs/staleCommandReaper.ts` | `deliveryRefusal` first, then `deliveryDeferred` |
| `aiOperator/deviceCommandEvidence.ts` | reads it as evidence |

`terminalCommandAgentStatus` and `wispCredit.ts` refuse unknown keys in a final result. So an answer must keep replacing the notes.

## For the next waves

- `releaseClaimedCommandDelivery(commandId, executedAt, context, note?)`: `note` is a text (stored as `deliveryDeferred`) or `{ sentOnce: true }`.
- `withinDeliveryDeadline()` is exported from `commandDispatch.ts`. Use it in every new handover, and lock the row in a statement of its own first if the update could wait.
- `CommandEndKind` and `endKindOf({ status, result })` are exported from `jobs/staleCommandReaper.ts`. A refusal counts before a deferral.
- `never_handed_over` can go together with `sentOnce`: read both before you put a device back to waiting.
- **1b-5:** nothing reads `endKind` yet, so no test sees which value the reaper itself passes. `endKindOf` is tested, and the type makes the argument required. The first reader should add that test.
- `sentOnce` can also stand on a command that is now `sent`.
- **Planner waves:** give `deliverByForDevice` a time for every device of the call.

## Review

Review run: in-session reviewer subagent, on the whole diff against the base commit. Nothing blocking, seven points:

| Point | Result |
|---|---|
| The API shows `sentOnce` | Decided: it stays |
| The order rule uses the process clock | Fixed in round 2 |
| Two pre-checks use the process clock | Listed under deviations |
| No test sees which kind the reaper passes | Listed for 1b-5 |
| The baseline covers `commandOfflinePolicy`, not callers that work out their own length | True. Their code is unchanged |
| Margin of 1.5 s in the timing tests | Now 3 s |
| Row lock stronger than needed in `takeRedelivery` | Now `FOR NO KEY UPDATE` |

The last two changes were not reviewed again.

## Checks

| Check | Result |
|---|---|
| `softwareInstallDeadline`, `commandReconcile`, `commandReconcileResend`, `commandReconcilePlans`, three full runs with the final code | passed each time (172 tests) |
| `commandPushClaimEligibility`, `agentCommandRelayWithdraw` with the final code | passed (29 tests) |
| 16 more integration files: lock order, hand-off, offline queue, late results, backups, removals, fix outcomes | 495 passed, before the last commit |
| `softwareInstallLockOrder` | passed, before the last commit |
| Unit suites of the changed files and their callers, 70 files | 2548 passed, before the last commit |
| `commandReconcile*`, `commandDispatch*` unit suites on the last commit | 90 passed |
| All contract tests | 9652 passed, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| eslint on the changed files | passed |
| `pnpm pre-pr` | 60 of 61 passed. `typecheck @breeze/api` was ended for lack of memory in its tests half |
| API typecheck, source half alone | passed |
| API typecheck, the 16 changed test files alone | passed |

The last commit changes one lock strength and two margins in a test. One more run of the first set is not counted: the test database was stopped while it ran.

## Seen red

On the code before the change:

- **17 of the then 28 tests of `softwareInstallDeadline`:** the push, the heartbeat and the second delivery handed over after the deadline; a wrong server clock changed what was handed over; notes were missing or written over; `deliverBy` was ignored.
- **22 unit tests:** the time policy, the condition of the claim, the refusal, the merged note, `sentOnce` for each failed send, the kinds of the end (the function did not exist).

Only seen green:

- The baseline and the contract test for task 3, which are guards.
- `an answer replaces the notes` (both transports) and the note of a withdrawn relay, written after the code.
- The `endKind` that "Mark as failed" and the reconcile step pass.

## Not verified

- The whole API typecheck: its tests half did not finish. Left to the CI.
- The whole API unit suite and the web suite: left to the CI.
- No browser check.
- Whether this fits today's `main`, which has moved on. Nothing was merged, as the brief asks.

## What a person should look at in a browser

Nothing looks different. To see the paths once:

1. Deploy software to an online device and wait for the end: device page, commands tab, the install is completed, and so is the device in the deployment.
2. Deploy to an offline device: the install waits. Start the device: it is installed.
3. Mark an install as failed that has been running for more than 10 minutes: command and deployment row are failed, with the same text as before.

## Refused calls

None.

## Decisions for the owner

Both of round 1 are decided: `sentOnce` stays visible, and the order rule asks the database clock (round 2). One new question is at the end of round 2.

## Release note

None.

## Pull request text

**Title:** `feat(api): a command's delivery deadline can be a time, and the database decides if it is over`

```markdown
Closes #15452
Refs #15447

## What

A queued command can carry the time until which it may be handed over, and every handover asks the clock of the database.

- **A deadline as a time.** `OfflinePolicy` takes a length or a time, never both. The time is stored unchanged. A software fan-out can give each device its own (`deliverByForDevice`); a device that is left out fails instead of getting the standard length. Nobody passes one yet.
- **The handover asks the database.** The update that hands a command over compares `deliver_by` with `clock_timestamp()`: in the push, in the heartbeat and in the second delivery. A deadline that passes while the claim is running hands over nothing. The rule that lets an older restart, setting or policy go first asks the same clock.
- **The reaper closes only what it read.** A waiting command whose `result` changed since the read, because it was claimed and given back with a note, is left for the next run. So a refusal is reported as a refusal.
- **Notes on a command that is given back.** They are merged into `result` instead of replacing it. A `software_install` whose send was tried gets `sentOnce: true`. The device's answer replaces the notes.
- **How a command ended.** `propagateTimedOutDeviceCommand` gets a required `endKind` (`refused`, `deferred`, `never_handed_over`, `no_answer`). Nothing uses it yet.
- `markCommandsSent` is removed. Nothing called it.

No existing caller gets another deadline or another number of tries. The first commit writes down the deadline of every command type and stays green. Texts are unchanged.

**One visible difference:** the command history in the API shows `result: { "sentOnce": true }` for an install that waits after a failed push, where it was `null`.

## Changed assertions in existing tests

- The arguments of a failed install push include the note.
- The claim's condition is `clock_timestamp()` instead of a bound time.
- Calls of `propagateTimedOutDeviceCommand` pass `endKind`.
- The reaper's guard of a waiting command includes `result`.
- `lockOfflineExpiry` moves the lock's times in the database instead of the clock of the process, which a claim no longer asks.

`.github/scripts/integration-suites.txt` gets one source line, which its own test asks for.

## Evidence

- 83 integration files: `softwareInstallDeadline` (new, 44 tests), every file that imports the reaper or the order rule, and every file about commands that sets a deadline or a clock. All passed (1 test skipped)
- Unit suites of the changed files and their callers, 70 files: 2548 passed, before the last changes. The 18 files of the reaper, the order rule, the claim and the reconcile step again after them: 335 passed
- All contract tests, 292 files: 9652 passed, 3 skipped
- API typecheck: the source half, and the 18 changed test files as a program of their own, passed
- eslint on the changed files and `integration-suites.test.mjs` (26): passed
- `pnpm pre-pr` before the last changes: 60 of 61 passed; the tests half of the API typecheck did not finish
- Red before the change: 21 integration tests of the new file, 2 of the order rule, and 22 unit tests

## Not verified

- The tests half of the API typecheck as a whole, the whole API unit suite and the web suite: left to the CI
- No browser check

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDJ1rmz5Sdz2crhUcH
```

## Round 2

New head: `8c991a87c6`, three commits on `f7498bf97a`. Still no pull request. The pull request text and the top of this file are up to date. Where a section above differs, this one is newer.

**1. A refusal closed as "never handed over": fixed.** The reaper's guard for a `pending` row also asks that `result` is what was read (`IS NOT DISTINCT FROM`, as jsonb). `lockInstallForReap` gets the same guard. A row that changed is left for the next run, which then reports the refusal.

- The read takes `result` also as text, and the guard compares with that text. A value that went through JavaScript is not always equal to what is stored (a JSON `null`, a very long number), and such a row would never have been closed.
- Tests on a real database, for `software_install` and `refresh_inventory`: your sequence with a refusal, the same with a deferral, and five stored values that nobody changed and that are closed at once.
- A release that leaves `result` as it was is still closed in the same run. The kind is the same either way.

**2. The clock in the order rule: done.** `commandsBehindOlder` compares `deliver_by` with `clock_timestamp()`. The two comparisons of `executed_at` are unchanged. Two tests in `commandOlderInFlight.integration.test.ts`, with a server clock two hours ahead and two hours behind.

**An existing test that round 1 had broken.** Two cases of `lockOfflineExpiry` ("a device that reconnects at 16 minutes never receives it") move only the clock of the process, which a claim no longer asks since round 1. I had not run that file then. The behaviour is right. The test now moves the lock's times in the database. I then ran every other integration file about commands that sets a clock or a deadline: no other one is affected.

**Other files touched:** one assertion in `staleCommandReaper.twoClocks.test.ts`, which pins the guard. One source line in `.github/scripts/integration-suites.txt` (`automationActionResults.ts` for the suite `software`), which a repository test asks for. `staleCommandReaper.test.ts` is unchanged.

### Seen red

- The refusal and the deferral, for both types: the run closed both commands instead of only the older one.
- The order rule: with the clock ahead the newer command did not wait, with the clock behind it waited.
- Only seen green: the ten cases with an unchanged value. They guard the new comparison.

### Checks

| Check | Result |
|---|---|
| The named integration files and every file that imports the reaper or the order rule | 40 of 40 files ran: 39 passed, `lockOfflineExpiry` failed in 2 of its tests as above. 1137 tests passed |
| `lockOfflineExpiry` after its correction, `softwareInstallDeadline`, and 43 more files about commands that set a clock or a deadline | 45 of 45 files passed: 1172 tests, 1 skipped |
| `softwareInstallDeadline`, `commandOlderInFlight`, `lockOfflineExpiry` on the new head, two runs | 3 of 3 files passed, 112 tests each run |
| Unit tests of the reaper, the order rule, the claim and the reconcile step | 18 of 18 files passed, 335 tests |
| All contract tests | 292 of 292 files passed: 9652 tests, 3 skipped |
| `integration-suites.test.mjs` | 26 passed |
| eslint on the changed files | passed |
| API typecheck, source half | passed |
| API typecheck, the 18 changed test files as a program of their own | passed |

Together 83 of the 2475 integration files of the repository. The last commit changes only a test helper and the source line. The large sets, the unit tests and the contract tests ran before it, on the same source code.

Review run: in-session reviewer subagent, on the first commit of this round. Nothing blocking. It asked for a safer clean-up in the new test, which is done and was not reviewed again, and it named the two points below.

### Did not run

- `pnpm pre-pr`, and the tests half of the API typecheck as a whole.
- The other 2392 integration files, the rest of the API unit suite, the web suite: left to the CI.
- No browser check.

### Decision for the owner

Two older points in `jobs/staleCommandReaper.ts`, not changed by this wave:

1. The reaper still decides with the clock of the process whether a deadline is over. If that clock runs ahead, it closes a waiting command that the database would still hand over. The kind it reports is right.
2. `reapStaleCancellations` closes a `script_cancel` by id and status only. One that was given back or claimed again since the read can be closed too early. It does not use `endKind`.

Recommended: one small follow-up for both, after the waves that wait for this file.
