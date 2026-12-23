# Hand-off: held input at the end of a session (#15159)

- Pull request: [#15163](https://github.com/LanternOps/breeze/pull/15163), branch `fix/15159-held-input-at-close`, Closes #15159. Open, not a draft, not merged. CI was still running when this was written.
- Only `agent/` is changed.

## What changed

1. **`SafeInput` releases once more as its worker ends**, in the `done` branch of `loop`, after `failQueued`.
2. **The second releases start before the first one**, so a session that hangs does not delay another session's second release.
3. **Tests for the three rules** in `StartSession`, `lost` and `end`. That code is unchanged.

## Answers

**Can `submit` put in a job that still runs after the last release?** No. A job can slip into the buffered queue past the check for `done`, but only the worker takes jobs, and it returns right after the release. The caller gets `errInputClosed` when the worker has ended.

**The urgent queue.** It is run first while the worker lives. What is left at the end is refused by `failQueued`.

**A handler that hangs.** The last release runs on the worker, and `Close` waits for the worker with its timeout, as before: at most twice the close timeout. The release lands when the handler returns. A caller whose input slipped in at the very end waits as long as the handler hangs.

**Log lines.** `releases()` empties the record, so with nothing held there is no line. If a press did come in the gap, there is a second line with reason `closed`, for that press.

**Order of the two releases of a session.** It does not matter. The second is asked for only when no input of the lost connection can come any more, and each release takes everything held at that moment. If the second overtakes the first, it releases everything. The first is asked for at once, before the shortest reconnect wait (250 ms), so it then finds nothing.

**WebRTC sessions** use the same `SafeInput`, so the first fix holds for them too.

## Lab

| Device | Do | Must be seen |
|---|---|---|
| Windows | Hold Shift in the viewer and close the viewer while holding it; type on the device | Lower-case letters |
| Windows | Press keys quickly while another person ends the session, several times | No key repeats on the device afterwards |
| Windows | Drag a window and end the session during the drag | The window is let go |
| Linux (X11) | The same three | The same |

The gap is very short, so the lab shows mainly that nothing else changed. The proof is in the tests.

## Review

One in-session reviewer subagent; the summary is on the pull request. No bug, nothing blocking. One test got more room on a busy machine. `@strix-security review` is the last comment.

## Checks

| Check | Result |
|---|---|
| `go vet ./...` linux, darwin | clean |
| `go vet ./...` windows | only `possible misuse of unsafe.Pointer`, in untouched files; clean with `-unsafeptr=false` |
| `golangci-lint` (new from `main`) | 0 issues |
| race `internal/websocket` | 710 passed |
| race `internal/remote/desktop` | 1472 passed, 6 skipped |
| race `internal/heartbeat` | 4445 passed, 17 skipped, 2 failed |
| new tests, race, `-count=20` | passed in all three packages |
| `pnpm pre-pr` | 56 passed, 0 failed |

- The two failures, `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`, were seen on plain `main` in this environment in the earlier round. The cause was not looked into.
- After the full race runs, one heartbeat test file changed (time limits only). The new and related heartbeat tests ran 20 times again, and pre-pr ran on the final commit. The last merge of `main` brought no change in `agent/`.

### Seen red before the fixes

`TestCloseReleasesWhatIsPressedAfterTheRelease` and `TestCloseRacesPresses` (key, mouse button, modifier, modifier by code: all four), `TestCloseIsBoundedWhenTheLastReleaseHangs`, `TestSecondReleaseDoesNotWaitForAnotherSession`. The tests of part 3 pass on `main`, as expected; their lines were broken instead.

### Lines broken one at a time: 11 of 11 red

| Broken | Red |
|---|---|
| 1 no last release | `TestCloseReleasesWhatIsPressedAfterTheRelease`, `TestCloseRacesPresses`, `TestCloseIsBoundedWhenTheLastReleaseHangs` |
| 2 a release line also when nothing is held | `TestCloseLogsOneReleaseLine` |
| 3 `Close` waits without a limit | `TestCloseIsBoundedWhenTheLastReleaseHangs` |
| 4 jobs still run after the end | `TestNothingRunsAfterClose`, `TestCloseRacesPresses` |
| 5 second releases started after the first | `TestSecondReleaseDoesNotWaitForAnotherSession` |
| 6 no second release | the same and three `TestConnectionLost…` tests |
| 7 failed replacement not published | `TestHasLiveSessionAfterAFailedReplacement`, `TestWsActivityObserverFiresWhenAFailedReplacementStopsTheOldStream` |
| 8 exactly 30 s is enough; 9 threshold 1 s lower; 10 threshold 1 s higher | `TestWindowOpensAgainAfterTheThreshold` |
| 11 an old lane takes the new one out | `TestAnOldLaneLeavesTheNewOneInPlace` |

Number 5 was not red in the first run: the other session did not hang yet when the connection went. The test now waits until it does.

## Refused calls

None.

## Not verified

- Anything on a real Windows, macOS or Linux device.
- The API contract tests were not repeated (no API change). The whole API and web unit suites and the integration shards are left to CI, as is the final CI result.
- The answer of the security review.

## Decisions for the owner

1. **Same session, input that hangs past the reconnect.** The second release can still let go of a key that this same session pressed anew. This is as in #15157: a lost hold is a nuisance, a key that stays down is worse.
2. **A release that failed is not tried again** by the last release: the record is emptied when a release is tried. That is as before.
