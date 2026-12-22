# Handoff, round 2: #14989 desktop helper crash at session end, #15002 Linux scroll direction

- PR: #15066, https://github.com/LanternOps/breeze/pull/15066
- Branch: `fix/14989-desktop-close-crash-linux-scroll`. Round 2 adds three commits: the helper exit code, the control messages, and one for review findings.
- `main` had not moved since the last merge, so there is no new merge commit.
- The two round 1 fixes are unchanged. Not merged, no issue closed.

## Release note

Remote desktop: the desktop helper no longer crashes when a session closes while the viewer still sends statistics, and after a crash in a WebRTC callback it is available again within seconds instead of 10 minutes. Ending a session during a monitor switch or while local input is being blocked no longer leaves the screen capture open or the local keyboard and mouse blocked. On Linux devices the mouse wheel now scrolls in the right direction.

## 1. A panic in a WebRTC callback

- All 11 callbacks given to pion go through `internal/remote/rtcguard`: 10 in `session_webrtc.go` and the message callback of the clipboard channel in `clipboard/sync.go`.
- `TestEveryPionCallbackIsGuarded` reads the callback methods from pion's own types and fails for any registration without the wrapper.
- `runHelperProcessWith` installs the handler. It logs the stack, writes it to stderr, sends the logs off and exits with 3.
- Without a handler the wrapper does not recover at all, so in the agent's own process the panic simply goes on. That is "panic again" without a changed trace.
- On Windows a helper has no log shipper and relays its warnings to the agent. It now waits at most 2 seconds for that relay. Agent Logs keep only 512 bytes of the stack, so the stack starts at the frame that panicked. The local panic file has all of it. After a burst of warnings the relay's rate cap can drop the record.
- `TestHelperExitCodeDecidesTheRespawnDelay` pins the delays: normal backoff for 3, 10 minutes for 2.

### Goroutines still uncovered

A panic in one of these still ends a helper with code 2. All are in `internal/remote/desktop` unless noted.

- **Most code runs in:** the input worker (`SafeInput.loop`), the RTCP reader, the Windows audio loop, and the `go s.StopWithReason` calls of the capture loop, which include the whole cleanup.
- **Session watchers:** `watchSessionLifetime`, `watchSessionBackend`, `watchLease`, the input-block watchdog.
- **Started from a callback:** `onPeerDisconnected`, the 20-second disconnect timer, `OnSessionStarted` and `OnSessionStopped`.
- **Small ones:** the input status message, the input release and epoch announcements in `session_input.go`, the copy-chord notice, the hardware encoder warm-up, the outer loop of `lockedThread` (its work items recover).
- **WebSocket stream:** `captureLoop` and `metricsLogger` started in `ws_stream.go`.
- **Outside the package:** the clipboard watcher (`clipboard/watch.go`).

Goroutines that recover and keep the helper alive: the capture, metrics, adaptive and cursor loops of a WebRTC session, and the IPC handlers.

## 2. Control messages during or after the end

Once the session has begun to end, every message is ignored. This is what each one can leave behind when the session ends right after that check:

| Message | Left behind |
| --- | --- |
| `switch_monitor` | Nothing now. A capturer that opens too late is closed by the switch. |
| `block_local_input` | Nothing now. The cleanup or the handler gives the block back, exactly once. Another session's block stays. See decision 1 for Windows. |
| `type_text` | **Can go on.** The cleanup waits about 4 seconds for the input worker. A long paste that is still being typed then continues to its end. See decision 3. |
| `send_sas`, `lock_workstation` | The secure screen or the lock, which is what was asked for. |
| `release_held_input` | Nothing. It only releases keys. |
| `set_bitrate`, `set_fps`, `request_keyframe`, `viewer_stats` | Nothing. The encoder is closed and refuses. |
| `toggle_audio`, `set_cursor_stream` | Nothing. They set a flag of the ended session. |
| `list_sessions`, `list_monitors`, `input_capabilities` | Nothing. The reply goes to a closed channel. |

- The end of a session does not wait for a monitor that is opening, or for the system to engage a block.
- Item 3 of round 1 (bitrate of a new encoder) stays out, as asked.

## Decisions for the owner

These four were found by reading and predate this PR. None is fixed here.

1. **Windows: is the input block really lifted?** Microsoft documents that only the thread that called `BlockInput(TRUE)` can lift it. We block and release from goroutines that are not tied to one thread. When the release fails, `InputBlockManager` still counts the block as lifted and stops its 4-hour watchdog. Proposal: run both calls on one locked thread, and keep the block marked as engaged when the release fails. Check this first in the lab.
2. **macOS (ScreenCaptureKit): a monitor switch may hang.** The new capturer waits for a lock that the current one holds until it is closed, and the current one is closed only after the switch. If the resolution also changes meanwhile, the capture loop waits too, and then the session cannot end. The Windows build with cgo has the same lock. Proposal: a separate issue, starting with a monitor switch on a Mac.
3. **Should a paste stop when the session ends?** Proposal: yes, by checking between pieces of text.
4. **After the 4-hour watchdog lifted a block**, a session that engaged it still believes it holds it, and can later release another session's block. Small follow-up.

About this round:

5. **The standalone macOS helper** (`cmd/breeze-desktop-helper`) hosts sessions too but does not install the handler, because the brief names `runHelperProcess`. launchd restarts it whatever its exit code is, so it has no 10-minute wait, but the stack does not reach Agent Logs. Extend it?
6. **Cover more goroutines?** The four under "Most code runs in" would be the ones to take first.

## Review

Review run: in-session reviewer subagent. It read the diff and ran nothing.

- Fixed: the wait for a helper's own log shipper had no limit (now 10 seconds); a panic during the report could change the exit code; two overlapping `block_local_input` messages took two references; one test depended on a sleep; one package comment was wrong about the macOS helper.
- Not changed: decisions 1 to 5 above, and the case that the main goroutine exits by itself while a panic is being reported.

## Checks

| Command | Result |
| --- | --- |
| `go test -race` on `./internal/remote/...`, `sessionbroker`, `userhelper`, `agentapp`, `heartbeat` | 9580 tests and subtests passed, 61 skipped, 4 failed. The same four fail on `main` in the same environment: `TestNewUnifiAPIClient_DialsTLSThroughECH` and `TestFirstInstallHTTPClient_DialsTLSThroughECH` (`agentapp`), `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt` (`heartbeat`). |
| `CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go vet ./...` | clean |
| `bash scripts/check-windows-vet.sh` | clean, matches the baseline |
| `golangci-lint run --new-from-rev=origin/main` on the changed packages | 0 issues |
| `cd apps/api && npx vitest run contract` | 284 files, 9466 passed, 3 skipped |
| `pnpm pre-pr` | 56 passed, 0 failed |

- All of them ran on the final commit of the PR branch.
- The `libpcap` headers were installed this time, so `heartbeat`, `agentapp` and the whole-agent lint ran locally. The cause of the four failures was not looked into; they fail the same way on `main`.
- Left to CI: the full API and web unit suites and the integration suites.

## Seen red

- Exit code: a child process that panics in a wrapped callback exited with 2 when the handler is not in effect.
- All 11 callbacks were reported by `TestEveryPionCallbackIsGuarded` before they were wrapped.
- Monitor switch: the late capturer stayed open, also in the race test under `-race`.
- Input block: still engaged after the session ended during the call; a late message added a second reference beside another session's; two overlapping messages took two.
- Messages after the end: monitor opened, input blocked, SAS sent, flags changed.
- Not red without the fix: the opposite orders (action first, then the end), the random race test of the input block, and the respawn delays. The delay test fails when code 3 is treated as fatal or code 2 is not.
- `lock_workstation` is not in the after-the-end test, because a failing run would lock the machine it runs on.

## Refused calls

None.

## Not verified

- A real device: a Windows helper that crashes and comes back, a session ended during a monitor switch or a block, the wheel on Linux.
- The panic record on its way from a Windows helper to Agent Logs. The wait for the relay is tested with a fake connection.
- The CI result of the last push.
