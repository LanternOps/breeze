# Handoff: wave 1b-4, the deadline as a time

PR: none, as the brief asks. Its title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15452`, tip `f7498bf97a`, on top of `…/wave-15450` (53cd07b63e).

## Read first: the contract, and two points that are not as clean as the plan

**Two small differences in the contract.**

1. `OfflinePolicy`: the two `queue` members carry `deliverBy?: never` and `deliverWithinMs?: never`. Without that TypeScript accepts a policy with both. How you write a policy does not change.
2. `result.sentOnce` is written for `software_install` only. The plan speaks of "a command". `result` of an open command is part of what the API returns, and `desktopSessionStop.ts` decides by `result == null`, so other types would have got another answer.

**The API shows the note of an install.** After a failed push, `GET /devices/:id/commands`, `GET /devices/:id/commands/:commandId` and `GET /devices/:id/patches/history` return `result: { sentOnce: true }` for the waiting install instead of `null`. `deliveryDeferred` is already returned like this. Nothing in the web app reads it. This is the one place where an answer of today differs. See "Decisions for the owner", 1.

**One comparison with the clock of the process is left in the claim.** The rule "an older command goes first" (`services/commandOlderInFlight.ts`) still asks with the process clock whether the older command is over; the claim now asks the database. The file is not on the list of this wave, so it is unchanged. It matters only when the server clock is wrong and an older ordered command (a restart, a setting, a policy; never an install) ends within that difference: with a clock that runs ahead, the newer one can go out first and the older one after it. See "Decisions for the owner", 2.

## What the plan asked for

| Task | State |
|---|---|
| Baseline: the deadline of every type and length of `commandOfflinePolicy` | Done first, green before and after |
| 1. A time goes through unchanged | Done, with `deliverByForDevice` in both fan-outs |
| 2. The handover asks the database | Done in the push, the heartbeat and `takeRedelivery`. One comparison beside it is left, see above |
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
| The API shows `sentOnce` | Reported above, owner decides |
| The order rule uses the process clock | Reported above, owner decides |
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

1. **Hide `sentOnce` in the API?** Recommended: leave it, as with `deliveryDeferred`. To hide it, drop the field in `sanitizeCommandForHistory` (`services/commandAudit.ts`) and check the patch history route.
2. **The clock in the order rule.** Recommended: a small follow-up that compares `deliver_by` with `clock_timestamp()` in `commandsBehindOlder` (`services/commandOlderInFlight.ts`). One line and a test with a wrong server clock.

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
- **The handover asks the database.** The update that hands a command over compares `deliver_by` with `clock_timestamp()`: in the push, in the heartbeat and in the second delivery. A deadline that passes while the claim is running hands over nothing.
- **Notes on a command that is given back.** They are merged into `result` instead of replacing it. A `software_install` whose send was tried gets `sentOnce: true`. The device's answer replaces the notes.
- **How a command ended.** `propagateTimedOutDeviceCommand` gets a required `endKind` (`refused`, `deferred`, `never_handed_over`, `no_answer`). Nothing uses it yet.
- `markCommandsSent` is removed. Nothing called it.

No existing caller gets another deadline or another number of tries. The first commit writes down the deadline of every command type and stays green. Texts are unchanged.

**One visible difference:** the command history in the API shows `result: { "sentOnce": true }` for an install that waits after a failed push, where it was `null`.

## Known limit

The rule that lets an older restart, setting or policy go first still compares its deadline with the server's own clock (`commandOlderInFlight.ts`). It matters only when that clock is wrong. Software installs are not ordered.

## Changed assertions in existing tests

- The arguments of a failed install push include the note.
- The claim's condition is `clock_timestamp()` instead of a bound time.
- Calls of `propagateTimedOutDeviceCommand` pass `endKind`.

## Evidence

- `softwareInstallDeadline` (new, 30 tests), `commandReconcile`, `commandReconcileResend`, `commandReconcilePlans`: 172 passed, three runs
- `commandPushClaimEligibility`, `agentCommandRelayWithdraw`: 29 passed
- 16 more integration files that use the changed functions: 495 passed
- Unit suites of the changed files and their callers, 70 files: 2548 passed
- All contract tests: 9652 passed, 3 skipped
- `pnpm pre-pr`: 60 of 61 passed; the tests half of the API typecheck did not finish. The source half and the changed test files alone passed
- Red before the change: 17 tests of the new integration file and 22 unit tests

## Not verified

- The tests half of the API typecheck as a whole, the whole API unit suite and the web suite: left to the CI
- No browser check

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01JTrnXDJ1rmz5Sdz2crhUcH
```
