# Handoff: PRs #12625 and #12627 (AI screenshot during a live Windows remote desktop session)

| PR | Branch | Pushed head | State |
|---|---|---|---|
| [#12625](https://github.com/LanternOps/breeze/pull/12625) screenshot taken by the capture loop | `fix/12624-screenshot-capture-thread` | `625bbb6f82` | merged with `main`, body updated |
| [#12627](https://github.com/LanternOps/breeze/pull/12627) bounded stop, helper replacement | `fix/12624-helper-dxgi-recovery` | `730fe479b7` | merged with `main`, body updated |

Both keep `Refs #12624`. Both are still needed. **Not verified on Windows hardware; needs a lab run.** The lab cases are in each PR body.

## What the merges changed

### #12625

- `main` returns screenshots as RGBA (`normalizeOneShotFrame`). The loop and the direct capture before the loop now do that too.
- `main` keeps the last picture to send it again. A screenshot takes a frame from the stream, so that frame is kept as the current picture and sent to the viewer if the repaint brings nothing.
- `main`'s `captureFrameForScreenshot` (retry on the tool's goroutine) is dropped. That call from a second goroutine is the fault the PR removes.

### #12627

Parts that `main` does now, dropped from the PR (paths in `agent/internal/remote/desktop/`):

- A monitor switch that finishes after the end of the session closes its own capturer: `capturersReleased` in `session_control.go`. `swapCapturer` and its tests are gone.
- `ForceReattach` takes the capturer's lock: `dxgi_desktop_windows.go`.
- The ticker loop closes replaced capturers: `takeCapturerSwap` in `session_capture.go`.

Changed so that `main`'s newer behaviour holds:

- The GDI fallback is kept while DXGI fails, and still follows its display at every desktop check.
- A return to DXGI is no longer reported as a desktop switch, because that releases held keys. The DXGI loop binds the encoder to the capturer's device instead, and a session that went to software encoding gets its hardware encoder back.
- Cleanup may use what the loops left of the 4.5 s. `main`'s `TestThreadHangsForGood` failed without that: the stop was reported before the local input block was released.

Changed after review: only `E_INVALIDARG` answers in a row count towards a leaked duplication, and a helper is not replaced while a command waits for its answer.

## #15305 (helper leases) and #12627

A trial merge of the two has **no conflict**. It builds, and the lease, recycle and desktop tests of `internal/heartbeat` pass except the one that also fails on `main` here (see Checks). Not pushed.

Hunks of #12627 in files that #15305 changes:

| File in `agent/internal/heartbeat/` | #12627 | #15305 | Together |
|---|---|---|---|
| `heartbeat.go`, `helperLifecycleController` | adds `RecycleHelper` | not touched | independent |
| `heartbeat.go`, `handleUserHelperMessage` | adds the case `TypeHelperRecycleRequest` | changes the case for a disconnected peer, a few lines below: only what that helper held is released | both cases stay |
| `heartbeat.go`, `Heartbeat.desktopLeases` | not touched | one hold per start instead of one per session | #12627 never reads leases |
| `handlers_desktop_lease_test.go`, `fakeLifecycle` | adds a recycle recorder and `RecycleHelper` | adds `holders`, changes `AcquireLease` and `ReleaseLease` | both stay; different lines |

#12627 changes nothing in `consent_gate.go`, `desktop_fence_sync.go`, `handlers_desktop.go`, `handlers_desktop_helper.go` or `handlers_desktop_lease.go`.

How they work together:

- The lifecycle manager decides from the leases whether a replaced helper starts again. After a switch to another user session, #15305 releases the lease of the session that was left. If its helper is poisoned and idle, it is then ended and, on an on-demand host, not started again. That is right.
- A start that still waits for consent holds a lease but is not yet "in flight" for #12627. If the helper is replaced then, the lease makes the manager start the new one at once, and the start waits for it.
- #15305 stops renewing a lease when the streaming helper is no longer the same one. A replacement happens only without a session, so it cannot stop the renewal of a live one.

Either can merge first.

## #15414 (outside contributor) and #12625

Yes, they change the same function. #15414 adds a GDI read of the current screen to `captureFrameForScreenshot` in `session.go`, used on the first empty attempt. #12625 deletes that function. A trial merge conflicts in `session.go` and `session_screenshot_test.go`.

**Both are needed.** #12625 fixes which goroutine captures. #15414 fixes a still screen on which a repaint changes no pixel, so that DXGI reports nothing. With #12625 alone that case still ends in "no frame".

Whichever merges second must put the GDI read into `serveScreenshotRequest` (first empty attempt) and `captureScreenshotBeforeLoop`, both in `session_screenshot.go`. Its frame is already RGBA and must not go through `normalizeOneShotFrame`. The branch of #15414 was not touched.

## The two PRs together

They merge without a conflict (scratch branch, not pushed). `go vet` and `go build` for Windows pass. With `-race`: `remote/desktop` 1934 passed, `remote/tools` 1515, `sessionbroker` 1496, `userhelper` 704, no failure. The lease, recycle, helper, screenshot and desktop tests of `heartbeat`: 750 passed, 1 failed (the one that also fails on `main` here). As a Windows binary under Wine, 94 screenshot, stop, fallback and DXGI tests of `remote/desktop` passed.

An extra scratch test passed 3 times with `-race`: a screenshot waits for a stuck loop, the session is stopped, the loop comes back late. The caller gets one error, the capturer is closed once, and the process is no longer marked poisoned.

Merge order: either works. #12627 first is slightly better, because its "closed" mark also protects a screenshot that races the end of a session before the loop started.

## Checks

From `agent/`, Go 1.27.5 on Linux, as root. CI uses Go 1.26.12.

### #12625

| `go test -race -count=1` | Passed | Skipped | Failed |
|---|---|---|---|
| `internal/remote/desktop` | 1904 | 7 | 0 |
| `internal/remote/tools` | 1515 | 14 | 0 |
| `internal/remote/{clipboard,rtcguard,desktop/x11}` | 144 | 1 | 0 |
| `internal/sessionbroker` | 1481 | 26 | 0 |
| `internal/userhelper` | 694 | 1 | 0 |
| `internal/heartbeat` | 4691 | 19 | 2 |

The 2 failures in `internal/heartbeat` are the same on a clean `main` here: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`.

- `go vet ./...` for Linux, Windows (`scripts/check-windows-vet.sh`) and macOS: ok, CGO off.
- `go build ./...` for Windows and macOS: ok.
- `GOOS=windows go test -c` for `remote/desktop`, `remote/tools`, `sessionbroker`, `userhelper`, `heartbeat`, `ipc`: ok.
- `golangci-lint` 2.12.2 (CI's version), new findings against `main`, Linux and Windows: 0.
- As a Windows binary under Wine, `remote/desktop`: screenshot, capture guard, desktop handle and GDI fallback tests pass (34).
- `npx vitest run contract` (`apps/api`): 291 files, 9650 passed, 3 skipped.
- `pnpm pre-pr`: 57 passed, 0 failed.
- Left to CI: API unit suite, web suite, integration suites, macOS and Windows test jobs.

The Go checks ran before the last merge of `main`, which changed nothing in `agent/`. The heartbeat suite, vet, build and lint also ran before two comment-only edits.

### #12627

| `go test -race -count=1` | Passed | Skipped | Failed |
|---|---|---|---|
| `internal/remote/desktop` | 1908 | 7 | 0 |
| `internal/remote/tools` | 1513 | 14 | 0 |
| `internal/remote/{clipboard,rtcguard,desktop/x11}` | 144 | 1 | 0 |
| `internal/sessionbroker` | 1496 | 26 | 0 |
| `internal/userhelper` | 704 | 1 | 0 |
| `internal/heartbeat` | 4698 | 19 | 2 |

The 2 failures in `internal/heartbeat` are the same on a clean `main` here: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`.

- `go vet ./...` for Linux, Windows (`scripts/check-windows-vet.sh`) and macOS: ok, CGO off.
- `go build ./...` for Windows and macOS: ok.
- `GOOS=windows go test -c` for `remote/desktop`, `remote/tools`, `sessionbroker`, `userhelper`, `heartbeat`, `ipc`: ok.
- `golangci-lint` 2.12.2 (CI's version), new findings against `main`, Linux and Windows: 0.
- As a Windows binary under Wine, `remote/desktop`: the 8 tests that Test Agent (Windows) selects pass.
- `npx vitest run contract` (`apps/api`): 291 files, 9650 passed, 3 skipped (run on the tree of #12625; `apps/` and `packages/` are the same).
- `pnpm pre-pr`: 57 passed, 0 failed.
- Left to CI: API unit suite, web suite, integration suites, macOS and Windows test jobs.

The Go checks ran before the last merge of `main`, which changed nothing in `agent/`.

### Failures that are not from these PRs

Both fail in the same way on a clean `main` (`0350df6b27`) here, in `internal/heartbeat`:

- `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`: `consentReason = <nil>, want user`
- `TestPrincipalClaimFromInstalledReceipt`: `production threshold enabled claim`

The cause was not looked into.

### Seen red

- #12625: `Pix = 10 20 30 ff, want 30 20 10 ff` (`TestServeScreenshotRequest_ReturnsRGBA`); `frames = [], want them to end with picture 7` and `frames = [{key=true picture=1}], want a keyframe of picture 7` (the two viewer tests).
- #12627: six new tests, listed with their messages in the PR body.
- `TestThreadHangsForGood` (from `main`) on the first merge of #12627: `local input block: engaged = true with 1 holders, want true with 0`.

### Left to CI

API unit suite, web suite, integration suites, macOS and Windows test jobs.

## Review

Review run: in-session reviewer subagent. One round, both branches and the scratch merge. No blocking finding, 8 in total.

- **Fixed in #12627:** the encoder's device after a recovery before the loop started; software encoding that stayed after DXGI returned; a command lost while a helper is replaced; the leak count that included other errors.
- **Fixed in #12625:** two comments that said more than the code does.
- **Left alone, already on `main`** (paths in `agent/internal/remote/desktop/`):
  1. `dxgi_capture_windows.go`: after a graphics driver reset, `Capture` and `CaptureTexture` start DXGI again without telling the session. The encoder stays on the old device until the no-video watchdog acts.
  2. `session_webrtc.go`, `StartSession`: `displayIndex` is set after the capturer and without the lock that `CaptureScreenshot` reads it under.
  3. `session_webrtc.go`, `StartSession`: an encoder that is stored after a stop is never closed.

## Not verified

- Anything on Windows hardware: real DXGI, GPU encoders, the secure desktop, hanging driver calls, the replacement of a real helper.
- Windows-only tests ran under Wine, not on Windows. Tests that need a real screen skip there.
- `dxgi_capture_guard_windows_test.go` (#12625) runs in no CI job. The old PR body said that it does; corrected.
- GPU path of #12625: if the repaint after a screenshot brings no frame, a change that only the screenshot received reaches the viewer with the next change.

## Refused calls

None.

## Decisions for the owner

1. **#15414:** decide which PR merges first. The second one needs the small port described above. Recommended: #12625 first, because it moves the code that #15414 adds to.
2. **CI count:** #12627 changes one number in `.github/workflows/ci.yml`, the expected count of Windows GDI fallback tests (7 to 8), so that the new test runs there. If you do not want that file in this PR, remove the test `TestWindowsGDIFallbackIsKeptWhileDXGIFails` and the change.
3. **The three findings on `main`** above: file them or not. They were not fixed here, to keep the PRs small.
4. **Stop bound:** a stop now waits up to 4.5 s for a slow cleanup when the loops ended quickly; before, 1.5 s. It stays under the shortest caller's wait of 5 s.

## Release note

- Taking an AI screenshot during a live Windows remote desktop session no longer stops the video. If a session's screen capture gets stuck, ending the session now completes, and the next session gets full-speed video again without a restart of the device.
