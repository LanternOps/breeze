# Handoff, round 2: #14797 and #14841

Pull request: #14951, https://github.com/LanternOps/breeze/pull/14951
Branch: `fix/14797-14841-approve-and-held-removal`, tip `67d8a5a15b`, merged with `main` (`f42412d04d`). Not merged, no issue closed. No migration.

## The six points

All six held. None was wrong.

1. **Push after commit, and the lock order.** Fixed. Every uninstall of a removal is written with its push deferred, and all pushes run once, after the request's transaction committed. The compliance rows the removal settles or resets are locked in one statement by id, after commands, runs and targets, before the first cancel (`services/softwareComplianceRowLock.ts`). The policy cancel (Approve, Clear, Stop removing) takes its rows the same way.
2. **Windows in batches.** Fixed by batching, not by a limit, so nothing in the preview is unknown. `services/maintenanceWindowBatch.ts` reads hierarchies, assignments and groups per 500 devices. The ranking is still `resolveMaintenanceConfigForDevice`, and each device is still judged on its own group rows. The row and the drawer use it too: their time limits (750 ms and 300 ms) are gone, the limit of 500 devices stays.
3. **Keep removing goes on.** Fixed. A command is the policy's own only when its `complianceStatusId` is this row.
4. **Still covered.** Done. `stillCoveredBy` (row) and `stillCovered` (bulk) name the rules left on the active Default Blocklist that match the title; a warning toast says it, in all 8 locales. The rule stays. The assistant gets the same answer body.
5. **Test gaps.** Closed; see "Seen red".
6. **Glossary.** The line now speaks of **Remove from devices** on a title. The user docs use the same words. The device page is unchanged.

**Added: the source contract that failed in CI** (`parkedFanout.contract.test.ts`):
- `deviceListQuery/projections/softwareRemoval.ts` is in the visibility set: a column a person reads, under the list's own scope.
- `softwareRemoval/refusals.ts` is exempt. It chooses no target: it locks, by id, the candidates that `softwareRemoval/scope.ts` chose (a fan-out entry with the parked-device predicate) and only takes devices out of that set.
- The entry of `deviceHierarchy.ts` now also covers the new read of many devices, and `groupTargetJudging.contract.test.ts` the new batched judgement.

## The plan's lock order (section 3.1)

Followed in the removal and in the policy cancel: policy, device, command, removal run, run target, compliance row. Where it could not be followed here:

- **Stopping a removal** (`softwareRemoval/stop.ts`) locks the run before its commands. Not touched. Its commands name no compliance row, so it settles none.
- **The shared cancel propagation** settles one row per command, and the row before the run. It stays as it is; the callers above lock the rows first.
- **`FOR UPDATE` on `software_policies`** (the default lists, Keep removing) is not yet `FOR NO KEY UPDATE`. That and the swap in the cancel and the reaper are the plan's own first wave.

## Checks, on the final tree

| Check | Result |
|---|---|
| Integration on real Postgres | 40 files, 839 passed |
| API unit suites named in the pull request | 87 files, 1547 passed |
| Tests in `src/__tests__` that scan the source tree | 49 files, 676 passed |
| Web | 99 files, 1547 passed |
| Shared | 2 files, 29 passed |
| `pnpm pre-pr` | 60 passed, 1 failed: `typecheck @breeze/api` ran out of memory |
| API typecheck, source half | Passed |
| API typecheck, test half | **Did not finish**, out of memory. Left to CI. The 23 test files this branch changes were checked on their own and passed |

What went wrong on the way: an earlier integration run had 5 failures. Four were older tests that read a command right after the response, while the after-commit push still held it for a moment; they now wait for the push (`softwareRemovalPushes.fixtures.ts`). The fifth (`deviceListQuery.rls`, the JIT case) hit the statement time budget in the long run. It passed twice alone and in the later full runs; its cause was not looked into.

## Seen red first

- Push after commit and rollback: red before the fix (a push seen before the commit; a push after a rollback), and red again with the deferral removed. `run.test.ts` also pins the deferral.
- Row order: two people, two titles, 12 shared devices: Postgres `40P01` (deadlock detected) before the fix. That test alone is not proof, since the scan order can hide the fault. The one that decides holds the first row from another connection and checks that the removal holds none of the other five: red 3 of 3 with the lock removed.
- Statement count: 78 for 10 held devices and 3508 for 500 before; now equal, and under 25.
- Keep removing: the row stayed `pending` before.
- Still covered: the two integration cases and the toast test were seen red with the new code switched off, after it was written, not before.
- The comparison of the batched windows with the claim path's own answer passes on both versions, as it should: it guards against a second rule.
- The two contract entries: from the CI failure.

## Not verified

- No real Windows agent. To show: with a window open that suppresses automations and an automatic uninstall waiting, a person's removal uninstalls at once, and nothing more is uninstalled when the window ends.
- No browser; the new toast is covered by a component test. `software_inventory_remove.spec.ts` was not run.
- The whole API unit suite, the whole web suite and the other integration suites: left to CI.
- The push over a live agent socket: the tests replace the transport.

## Decisions for the owner

New in this round:

1. **What the first answer can say.** With every push after the commit, a device that is refused at the push (for example no longer eligible) shows as queued in the answer and settles afterwards.
2. **"Still covered" ignores version limits.** A rule that covers only some versions of the title is named too. An inactive Default Blocklist is not named.
3. **A title covered only by such a rule** keeps the 409 where the Default Allowlist would apply to no device.
4. **Statements that still grow with the devices.** Where an allowlist, a managed policy or a Default Blocklist names the title, the preview's older check of which policy decides on a device was not part of this point and was not changed.

From round 1, unchanged: a mixed bulk Approve skips titles that are not on the blocklist (`ALLOWLIST_WOULD_NOT_APPLY`); a wildcard rule is not the title's own rule; an inactive Default Blocklist counts for taking a title off; the check for a list with executable rules runs before every Approve; the toast says "approved and allowed"; a removal that cannot be queued on a device leaves the held uninstall there; displays check at most 500 devices; the Uninstall on a device's Software tab is unchanged.

## Refused calls

No write to GitHub was refused. The pull request body was written twice: the second time corrected the line about tests seen failing. No CI poller was started, and nobody is watching the pull request from this session.
