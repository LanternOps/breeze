# Handoff: #15467, automatic disk scans

- **PR:** #16003, https://github.com/LanternOps/breeze/pull/16003 (ready, targets `main`, `Closes #15467`)
- **Branch:** `fix/15467-automatic-scan-restraint`
- **State:** finished, not merged. CI had not been read when this was written.

## Release note

Automatic scans of a nearly full disk now continue an unfinished scan instead of starting again, run early only when the disk changed by 3 points or more, and use fewer resources on the device. The `FILESYSTEM_ANALYSIS_*` settings in `.env` now take effect.

## Answers the brief asked for

- **Empty value of a setting:** `parseEnvBoundedNumber` already read it as the default. No code change; a test pins it.
- **Run limit with 2 workers:** the first run plus 200 continuations (default). Then the chain stops, the partial snapshot and the checkpoint stay, and after the interval the next automatic scan continues from the checkpoint with a new allowance. A checkpoint older than seven days starts new.
- **Cost:** inside the interval two reads, as before, then none for five minutes per process. No number in `agentHotPathQueryBudget` was raised; one case was added.
- **Scan that always fails:** one early retry, then once per interval. Runs that complete without a usable result count as failed.
- **Refusals:** same place and order.

## Review summary

Review run: in-session reviewer subagent. Six findings: four fixed (runs counted per volume; disk figure only from a complete scan; a documentation sentence; a misplaced test comment), two accepted (the lock orders heartbeats only; the decision read opens stored JSON). It reported nothing for a private note.

## Checks

| Check | Result |
| --- | --- |
| Integration: `agentHotPathQueryBudget`, `filesystem*`, `commandResultFollowUps`, `commandResultReplay`, `commandAuthorizationSubject` | 8 files, 202 passed, 1 skipped |
| `vitest run contract` | 292 files, 9651 passed, 3 skipped |
| Unit: `filesystem envComposeParity envReadComposeCoverage envScan envInventory heartbeat staleCommandReaper processLocalState` | 65 files, 1962 passed, 4 skipped |
| `pnpm pre-pr` | 61 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory |
| API typecheck, source half | finished without errors before the kill |
| API typecheck, the 8 changed or new test files | no errors |

The suites ran before the last merge of `main`; `pre-pr` ran after it. That merge touches none of the changed files.

## Seen red

- Integration test on the old code, 4 of 4: 6 workers instead of 2; no continuation; 110 files counted instead of 100 after a dropped checkpoint; three scans from three simultaneous heartbeats.
- Settings test with the old compose, example and documentation files, 3 of 3.
- 16 broken versions of the decision: 15 caught, a test for the 16th (early scan without any complete scan) was added but not run against that broken version.
- Not seen red on their own: the helper unit tests, the tests added after the review, the empty-value test (it passes on the old code too) and the corrected budget case (its old-code run failed on a counting mistake in the test).
- Two contract tests failed during the work (`processLocalState`, `parkedFanout`) because a map was renamed and a service file is new. Their lists were updated.

## Refused calls

None.

## Not verified

- No real agent ran a scan.
- The typecheck of the other API test files, the whole API unit suite, the web suite and the other integration suites: left to CI.
- The decision read with a very large stored checkpoint was not measured.

## Decisions for the owner

1. **Second try after a failure.** The brief says a failing scan must not be tried every two hours for ever. I allow one early retry after a single failed run, because an interrupted run is the usual reason a chain stops. Two in a row wait for the interval.
2. **`last_disk_used_percent` only from complete full scans.** Needed for "since that scan". It also affects the `auto` choice when a person starts a scan: it compares with the last complete scan, as the documentation says, so it can choose a full scan more often.
3. **Age of a checkpoint** is the time of the last run that stored it, not the start of the chain.
4. **The two hours** count from the end of the last scan of the device, of any volume. The interval counts any volume too, as before.
5. **A scan pending or sent on the device** blocks automatic ones also after the interval. The existing cleanup of stuck commands ends such rows.
6. **A person's scan at the exact moment of the insert** is not excluded, because the scan route does not take the new lock. Adding it there would close this.
