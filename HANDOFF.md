# Handoff: fix round for #12627 and #12625

- #12627, `fix/12624-helper-dxgi-recovery`: https://github.com/LanternOps/breeze/pull/12627, head `bd7ca0031c`
- #12625, `fix/12624-screenshot-capture-thread`: https://github.com/LanternOps/breeze/pull/12625, head `a96044bc93`

Both contain `origin/main` at `93c2282fad`. #15305 (helper leases) was not on `main` by then. Nothing was force-pushed, merged or closed.

## Act on this first

1. **The count in `ci.yml` must be 9 once both PRs are in.** Each PR changes the expected passes of "Run Windows GDI fallback and screen metrics tests" from 7 to 8, for a different test. Git merges that without a conflict and leaves 8. Whichever PR lands second needs `main` merged in and the number set to 9 (both the comparison and the message).
2. In the same merge, start `serveBeforeLoop` in `session_screenshot.go` with `s.runLoop("screenshot before the capture loop", s.serveBeforeLoop)` instead of `s.wg.Go(rtcguard.Func(...))`. Otherwise a stop that gives up on this capture names it `unknown` in its Warn. `runLoop` exists only in #12627.

## Answers the brief asks for

### What a user sees while a terminated helper has not gone

The kill is kept. The service cannot tell beforehand whether a stuck thread will let the process end, and the abandoned capture pipeline keeps DXGI unusable for as long as the process lives. A helper is still asked only while idle, so no live session is cut.

From the kill until Windows has ended the process, that Windows session has no SYSTEM helper:

- **On-demand host:** a desktop start waits up to its normal limit. Then it fails with "the previous desktop helper was ended but Windows has not finished closing it; try again in a minute".
- **Always-on host:** a desktop start fails after about 10 s with the existing "no capable helper available" text.
- Screenshots and other single commands that arrive just as a helper is replaced fail with "this session's helper is being replaced; try again in a few seconds".
- As soon as the process is gone, the new helper starts by itself. No service restart, no wait for the startup timeout or the 30 s tick. On an on-demand host this needs a lease that is still held; otherwise the next start brings the helper up.
- **If the process never goes, only a restart of the device helps.** No second helper is started beside it. The service log says that the process was terminated but has not exited.

A helper that cannot be opened by PID (one the service did not start itself) is not terminated at all and keeps serving GDI video.

### Work that arrives between the last check and the kill

Closed. From the accepted replacement on, the broker session refuses new commands with a retryable error, under the same lock that registers them. If a command was registered first, the helper is not replaced. Desktop starts try once more on the new helper. Notifications have no answer and stay best effort: one that is sent just before the kill ends with the helper.

### A late peer close

`SessionManager.peerEnded` stops only its own session object. A session that somebody else had already taken out of the manager is still reported as stopped, because the capture backend watcher relies on that. The report is left out only when the id belongs to a newer session or start by then.

### A screenshot before the capture loop

One goroutine of the session captures, and no lock is held meanwhile. The caller waits at most 3 s. The loop starts at once, and captures only when that call has returned. If it never returns, the stream shows no picture until the session is stopped; no second capture runs beside it. In #12625 alone a stop waits for that call without a limit, as `main` does for the capture loop. #12627 adds the limit.

## Extra bugs found and fixed

- A second `TerminateProcess` on a process that is already ending is refused by Windows. That was reported as a failed kill.
- A helper that the service had not started was replaced beside its own, still existing process.
- After a failed first kill, the broker's retention of the old PID could hold back the replacement although the process was gone.
- A failed wait on a process handle counted as its exit.

## Review summary

Review run: in-session reviewer subagent, on both diffs. No must-fix finding.

| Finding | Result |
|---|---|
| A failed wait counts as the exit, so a second helper could start beside the old one | fixed, 2 tests seen red, 1 guard |
| A screenshot can capture beside `StartSession`'s probe | fixed, tests seen red |
| After both PRs, a hung screenshot before the loop is named `unknown` | for the second merge, see above |
| `startStreaming` asks the capturer for its size and can hang there | fixed, test seen red |
| The log and the error are wrong when the run loop is already starting the new helper | fixed, test seen red |
| The retry after a failed start ran inside the spawn backoff | fixed, test seen red |
| "Starts by itself" is wrong for on-demand hosts in the start error | text changed |
| `m.starting` stayed set after the session was published | fixed |
| `SendNotify` is not under the same gate | documented as best effort |

## Checks

Go suites with `go test -race -count=1`, from `agent/`. Passed / skipped / failed:

| Package | #12627 | #12625 | Both merged (scratch, not pushed, count set to 9) |
|---|---|---|---|
| `internal/remote/desktop` | 1913 / 7 / 0 | 1912 / 7 / 0 | 1946 / 7 / 0 |
| `internal/remote/tools` | 1513 / 14 / 0 | 1515 / 14 / 0 | 1515 / 14 / 0 (see 2) |
| `internal/remote/{clipboard,rtcguard,desktop/x11}` | 144 / 1 / 0 | 144 / 1 / 0 | 144 / 1 / 0 |
| `internal/sessionbroker` | 1517 / 26 / 0 | 1481 / 26 / 0 | 1517 / 26 / 0 |
| `internal/userhelper` | 704 / 1 / 0 | 694 / 1 / 0 | 704 / 1 / 0 |
| `internal/heartbeat` | 4703 / 19 / 2 (see 1) | 4693 / 19 / 2 (see 1) | 4702 / 19 / 3 (see 1 and 3) |

1. `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt` also fail on a clean `main` here.
2. `TestAnalyzeFilesystemClassifiesThroughTheRuleTable` fails when the checkout is below `/tmp`, because that directory is a cleanup rule itself. The first runs of #12625 and of the scratch branch were there. From another directory the package passes on both (the counts above).
3. `TestProductionWakeWiringNeverWritesBeforeActivation` failed once while three suites ran at the same time: `TempDir RemoveAll cleanup: directory not empty`. It passed 30 of 30 when repeated. These PRs do not touch it.

One earlier `heartbeat` run of #12627 hit Go's 10 minute limit while three suites ran at the same time. The count above is from a run alone, with a limit of 20 minutes.

| Check | #12627 | #12625 | Both |
|---|---|---|---|
| `go vet ./...`, Linux | ok | ok | ok |
| `scripts/check-windows-vet.sh`; `go vet ./...` for macOS, CGO off | ok | ok | ok |
| `go build ./...` for Windows and macOS, CGO off | ok | ok | ok |
| `GOOS=windows go test -c`: `remote/desktop`, `remote/tools`, `sessionbroker`, `userhelper`, `heartbeat`, `ipc` | ok | ok | ok |
| `golangci-lint` 2.12.2 with CI's Go version, Linux and Windows, new findings | 0 | 0 | not run |
| Tests of the Windows CI step, as a Windows binary under Wine | 8 passed | 8 passed | 9 passed |
| Screenshot, peer and stop tests under Wine | not run | not run | 89 passed |
| `pnpm pre-pr` | 57 passed, 0 failed | 57 passed, 0 failed | not run |

`npx vitest run contract` in `apps/api`: 291 files, 9651 passed, 3 skipped, 0 failed. Run on the tree of #12627. The two trees differ outside `agent/` only in the one step of `ci.yml`.

The last merge of `main` touched `agent/` only in `discovery`, `tunnel` and `heartbeat`. After it, vet, builds, the Windows test builds, `pre-pr`, the contract tests and the suites of those three packages ran again (`discovery` 475 / 1 / 0, `tunnel` 116 / 0 / 0). The other suites, the lint run in the table and Wine ran before it.

CI on the last heads, looked at once after the last push: Test Agent (Windows), both race shards and Lint Agent (Go) passed on both PRs. No job had failed; some were still queued or running.

## Seen red before the fix

- `sessionbroker`: 15 of the first 16 new tests, and 4 of the 5 added after the review. For example `err = <nil>, want ErrHelperRecyclePending`, `spawn count = 1 with pid 4100 tracked, want 2`, `spawned 1 helpers beside a process that still exists`.
- `remote/desktop` in #12627: 3 of 5 in `session_peer_ended_test.go` (new session stopped, removed, reported).
- `heartbeat`: `TestOnDemandStartMovesToTheReplacedHelper`, `TestOnDemandStartRetriesOnce`.
- `remote/desktop` in #12625: all of `session_screenshot_direct_test.go` except `TestScreenshotBeforeLoop_CallersAreServedInTurn`. For example `CaptureScreenshot did not return within 2s`.
- Guards that never were red: `TestStaleRecycleLeavesTheSessionUsable`, `TestAlwaysOnStartMovesToTheReplacedHelper`, `TestRecycleHelperWaitFailsWhileTheProcessLingers`, two in `session_peer_ended_test.go`, and the one named above.
- New functions needed small stand-ins to compile the tests against the old code.

## Refused calls

None. The review summary and `@strix-security review` are posted on both PRs. The comment tool added its standard "Generated by Claude Code" footer below the `@strix-security review` line, so that line is not the whole comment. If Strix did not start, post it again by hand.

## Not verified

- Nothing ran on Windows or macOS hardware. The lab cases are in both PR bodies; the six new ones are 8 to 13 in #12627.
- How long Windows really keeps a terminated process whose thread is inside a driver call. The tests use a fake process.
- A driver call that really hangs in a screenshot. The tests use a fake capturer.
- The step in `ci.yml` with the number 9 ran only in the merged scratch tree, not on a Windows runner.
- Left to CI: API unit suite, web suite, integration suites, macOS and Windows jobs.

## Decisions for the owner

1. **Kill or refuse up front.** Kept the kill. The alternative is to leave a helper with a stuck thread on GDI video for good. That never loses the helper, but also never brings DXGI back.
2. **Merge order.** Either works. The second one needs the two changes at the top.

## Release note

Windows remote desktop: when a session's screen capture gets stuck, the session now ends properly, and the desktop helper is replaced by itself once Windows has closed the old one. AI screenshots no longer disturb a running remote session, and can no longer block a session that is starting.
