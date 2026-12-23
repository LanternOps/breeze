# Hand-off: a request for a fresh picture gets a frame, also on a still screen

- PR: #15152, https://github.com/LanternOps/breeze/pull/15152 (not a draft, `Closes #15149`)
- Branch: `fix/15149-still-screen-frame`
- Not merged, issue not closed. CI results were not waited for.

## Answers the brief asks for

**Premises:** all five hold, checked in the code before the work started.

**How a request becomes a frame.** `request_keyframe`, PLI and FIR set a time on the session. The capture goroutine takes it, marks a keyframe and lets the current picture pass the differ. The request ends when a keyframe was written to the track, or after 1 second. The keyframe is marked again every 250 ms while it is open, because an encoder can drop the marked frame.

**DXGI, what is there and what was taken:**

| Option | Result |
|---|---|
| Forced repaint | Taken for the GPU branch: every 250 ms, for at most 1 second, no mouse nudge. Not certain on a desktop without windows |
| `CatchUpIdle` | Only gives out frames the software MFT still holds. It does not answer a request alone. It still runs first |
| The capturer's kept texture | It exists, but there is no safe way to it from the allowed files: it is freed when DXGI starts over |
| CPU branch | The session keeps the last CPU frame and encodes it again. No repaint needed |

**Limit:** two answers a second for each session. Ten requests in 100 ms give two keyframes, now and about 500 ms later. A PLI inside its own 500 ms is delayed, not dropped.

**Rate control:** the keyframes go through the encoder's normal rate control. The bitrate and the adaptive controller are not touched, and an answer does not count as activity on the screen. The effect described at `shouldForceStaticKeyframe` does not come back: nothing periodic was added.

**Monitor switch:** a keyframe right away, then fresh frames at 400, 800 and 1200 ms, counted from `monitor_switched`. The later ones are normally not keyframes: keyframes every 400 ms would break the limit of two a second.

**The ticker loop** takes the swap in the same function as the DXGI loop, exactly once whichever loop runs. In the ticker loop the capture size is left to the first frame, so `followFrameGeometry` runs no second transition.

**Watchdog:** an open request lasts at most 1 second, below the 3 second limit, so it is no stall. A stalled encoder with a moving screen and a failing capturer are still found while a viewer keeps asking.

## What a request costs in bits (1920 x 1080, OpenH264, Xvfb run)

One answer was 89 kB, about 0.71 Mbit, for a desktop-like picture with a table, a menu and a colour gradient, at 2.5 Mbit/s and 30 fps. The first frame of the session was 111 kB. A viewer that asks all the time gets a bit under two a second, about 1.4 Mbit/s, which is more than half of the 2.5 Mbit/s target. The re-sends after a monitor switch cost 5.6 to 7.2 kB each. At 0.5 Mbit/s one answer was 69 kB. The picture gets slightly coarser: 32.5 dB at the start and 31.8 dB after a request at 2.5 Mbit/s; 31.8 dB and 28.9 dB at 0.5 Mbit/s.

## Frames in the Xvfb run

| Step | Before | After |
|---|---|---|
| Still screen, 10 s | 0 | 0 |
| One request | 0 | 1 |
| Ten requests in 100 ms | 0 | 2 |
| A request every 50 ms for 5 s | 0 | 10 |
| Monitor switch (two RandR monitors) | 1 | 4 |

To repeat it: an X server with a still picture and two RandR monitors in `DISPLAY`, then `BREEZE_LIVE_OPENH264=/path/to/libopenh264.so go test -run TestLiveStillScreen -v ./internal/remote/desktop/`.

## Table for a lab run

"Ask" means: let the viewer window lose and regain the focus, or send `request_keyframe`. Keep the remote screen completely still for 10 seconds first (no clock with seconds, no blinking cursor).

| Device | What to do | What must be seen |
|---|---|---|
| Windows, GPU capture | Ask, with some windows open | One keyframe within about 0.3 s. No flicker on the device's screen. The mouse does not move |
| Windows, GPU capture | Ask, on a monitor without any window | A keyframe, or after 1 s the log line `No keyframe could be sent for the viewer's request`. Note which |
| Windows, GPU capture | Ask after 10 s of stillness, then watch the bitrate | One keyframe only, no drop of the bitrate |
| Windows, GPU capture | Switch to a still second monitor and back, also twice quickly | The new picture is there within about 0.5 s, up to four frames, right size |
| Windows, CPU path (software encoder) | Ask; switch the monitor; lock and unlock while still | One keyframe for each ask, never the picture from before the lock |
| Windows, lock screen or UAC prompt | Switch the monitor there, then leave it | The stream goes on in both loops, no old picture |
| Linux | Ask; switch between two monitors several times; move the pointer | One keyframe for each ask. X connections do not grow with each switch. The pointer still moves after a switch |
| macOS | Ask on a still screen | One keyframe within about 0.3 s |
| macOS | Switch the monitor | See the note below. Compare with a build of `main` |
| Any | Drop packets on the line to the viewer for a while | At most two keyframes a second |

macOS note: from reading the code, a new capturer waits for a lock that the old one holds until it is closed, and it is closed only after the switch. If that is right, a monitor switch cannot finish there, on `main` as well. This PR does not change it.

## Review

Review run: in-session reviewer subagent. Two findings were fixed (a second keyframe with encoders that run one frame late; a frame from the repaint counted as activity), one was measured and left (OpenH264 quality), one is the known limit of the GPU branch, one is the macOS note above. The full review by the orchestrator is still to come.

## Checks

| Check | Result |
|---|---|
| `go test -race ./internal/remote/desktop/...` | passed, 2 packages |
| The 34 new tests and 2 existing ones their names match, `-race -count=20` | 720 passes (36 x 20), 0 failures, 0 races |
| New tests with Go 1.26.12, as CI uses it | passed |
| `go vet ./...` linux; `scripts/check-windows-vet.sh`; darwin arm64 | clean; Windows matches the baseline of 15 files |
| `golangci-lint` v2.12.2, built with Go 1.26.12, new issues only | 0 issues |
| `npx vitest run contract` in `apps/api` | 285 files, 9480 passed, 3 skipped |
| `pnpm pre-pr`, first run | 55 passed, 1 failed: its linter needs `pcap.h` with cgo on |
| `pnpm pre-pr` with `CGO_ENABLED=0`, as the CI lint job runs | 56 passed, 0 failed, 0 skipped |

## Seen red

With the production code of `main`, 20 of the first 26 tests failed: 18 for the expected reason, 2 are unit tests of new helpers and failed only against a stand-in. 6 passed there and are guards. The 8 tests added later were not run against `main`; the broken lines below cover them.

Lines broken one at a time, 37, all caught:

| # | Line | Failed |
|---|---|---|
| 1 | `!s.differ.HasChanged(img.Pix) && !fresh &&` | TestConstantRequestsStayAtTwoKeyframesASecond, TestLoopChangeWithASwapPending, TestManyRequestsFoldIntoTwoKeyframes and 15 more |
| 2 | `f.notBefore = now.Add(freshKeyframeInterval) ⏎ 	default:` | TestConstantRequestsStayAtTwoKeyframesASecond, TestManyRequestsFoldIntoTwoKeyframes |
| 3 | `case h264ContainsIDR(h264Data):` | TestRequestIsDoneOnlyWhenAKeyframeWasWritten, TestRequestWithAnEncoderOneFrameLate |
| 4 | `// frame behind it: do not wait for the next repaint. ⏎ 		f.repaintAt = time.` | TestRequestWithAnEncoderOneFrameLate |
| 5 | `f.notActivity = now.Sub(f.repaintAt) < freshRetryEvery` | TestAnswerDoesNotEndTheIdleState, TestRepaintThatBringsTwoFramesIsNoActivity, TestRequestWithAnEncoderOneFrameLate |
| 6 | `if f.keyframe && now.After(f.deadline) {` | TestRepaintsForARequestAreLimited, TestRequestThatCannotBeAnsweredIsGivenUp, TestWatchdogRequestsOnStillScreenAreNoStall |
| 7 | `\|\| now.Sub(f.markedAt) >= freshRetryEvery)` | TestRequestIsDoneOnlyWhenAKeyframeWasWritten, TestRequestSurvivesAFailedWrite, TestRequestThatCannotBeAnsweredIsGivenUp and 1 more |
| 8 | `(f.markedOn != enc \|\| now.Sub(f.markedAt) >= freshRetryEvery)` | TestRequestThatCannotBeAnsweredIsGivenUp, TestRequestWithAnEncoderOneFrameLate |
| 9 | `s.takeFreshFrameRequest(now) ⏎ 	case !now` | TestRequestsWhileOneIsPendingAreFolded |
| 10 | `if open != 0 && open <= want {` | TestRequestFreshFrameKeepsTheEarliest |
| 11 | `if at == 0 \|\| s.capturerSwapped.Load() {` | TestNoResendBeforeTheSwapIsTaken |
| 12 | `f.switchedAt, f.resends = at, 0` | TestTwoMonitorSwitchesInQuickSuccession |
| 13 | `f.otherFrame = false // the viewer takes frames up to now for the old monit` | TestLoopChangeWithASwapPending, TestMonitorResendCountsFromTheMessage, TestMonitorSwitchAcrossLoops and 4 more |
| 14 | `if !f.otherFrame {` | TestMonitorSwitchToAMovingScreenAddsNoFrames |
| 15 | `s.takeCapturerSwap() ⏎  ⏎ 			// Check` | TestMonitorResendCountsFromTheMessage, TestMonitorSwitchAcrossLoops, TestMonitorSwitchDuringAResolutionChange and 4 more |
| 16 | `enc.SetD3D11Device(tp.GetD3D11Device(), tp.GetD3D11Context()) ⏎ 		} ⏎ 		if w, h` | TestCapturerSwapPreparesTheEncoder, TestMonitorSwitchAcrossLoops |
| 17 | `s.openKeyframeRequest(time.Now()) ⏎ 	// The first` | TestLoopChangeWithASwapPending, TestMonitorSwitchToAnIdenticalPicture |
| 18 | `if fresh { ⏎ 				s.repaintForFreshFrame() ⏎ 			}` | TestAnswerDoesNotEndTheIdleState, TestConstantRequestsStayAtTwoKeyframesASecond, TestManyRequestsFoldIntoTwoKeyframes and 16 more |
| 19 | `now.Sub(f.repaintAt) >= freshRetryEvery {` | TestRepaintsForARequestAreLimited, TestRequestsWhileOneIsPendingAreFolded |
| 20 | `if f.kept != nil && f.keptFrom == cap {` | TestKeptPictureIsDroppedWhenItIsOutdated, TestRequestNeedsNoRepaintWhereThePictureIsKept |
| 21 | `if lp, ok := cap.(LatestFrameProvider); ok {` | TestRequestNeedsNoRepaintWhereThePictureIsKept |
| 22 | `if s.cursorStreamNeeds(oc) {` | TestMonitorSwitchKeepsTheCursorStreamsCapturer |
| 23 | `if err := oc.Close(); err != nil {` | TestCapturerSwapPreparesTheEncoder, TestLoopChangeWithASwapPending, TestMonitorSwitchAcrossLoops and 5 more |
| 24 | `if sent && s.fresh.notActivity {` | TestAnswerDoesNotEndTheIdleState, TestRepaintThatBringsTwoFramesIsNoActivity, TestRequestWithAnEncoderOneFrameLate |
| 25 | `if delivered { ⏎ 		s.metrics` | TestRequestNeedsNoRepaintWhereThePictureIsKept |
| 26 | `w == f.kept.Rect.Dx() && ht == f.kept.Rect.Dy()` | TestKeptPictureIsDroppedWhenItIsOutdated |
| 27 | `s.dropKeptFrame() ⏎ 	s.gpuEncodeErrors` | TestKeptPictureIsDroppedWhenItIsOutdated |
| 28 | `&& tight && h.TightLoop() &&` | TestKeptPictureIsDroppedWhenItIsOutdated |
| 29 | `s.dropKeptFrame() // it shows the desktop that was just left` | TestKeptPictureIsDroppedWhenItIsOutdated |
| 30 | `s.adoptCaptureSize(newCap, w, h)` | TestCapturerSwapPreparesTheEncoder |
| 31 | `s.ensureEncoderDimensions(enc, w, h) ⏎ 			}` | TestCapturerSwapPreparesTheEncoder |
| 32 | `if err := enc.SetDimensions(w, h); err != nil { ⏎ 					slog.Warn("Failed to s` | TestCapturerSwapPreparesTheEncoder |
| 33 | `s.requestFreshFrame(time.Now())` | TestAnswerDoesNotEndTheIdleState, TestConstantRequestsStayAtTwoKeyframesASecond, TestManyRequestsFoldIntoTwoKeyframes and 12 more |
| 34 | `s.monitorSwitchedAt.Store(time.Now().UnixNano())` | TestLoopChangeWithASwapPending, TestMonitorResendCountsFromTheMessage, TestMonitorSwitchAcrossLoops and 4 more |
| 35 | `return l.last.Add(pliInterval)` | TestPLILimiter |
| 36 | `enc == l.enc &&` | TestPLILimiter |
| 37 | `*rtcp.PictureLossIndication, *rtcp.FullIntraRequest:` | TestPictureLossOnStillScreenSendsAKeyframe |

## Refused calls

None on GitHub. The codec's official download host could not be reached, so the live run used a distribution build of OpenH264 2.4.1 instead of the pinned binary. The product's hash check was not changed.

## Not verified

- Windows and macOS on a device, and every hardware encoder.
- Whether the forced repaint can be seen on a Windows desktop. It now also runs when a viewer reports lost packets on a still screen.
- A real viewer. Frames were counted at the track.
- The agent's search for a login session on Linux: the live run opened the X display directly.
- Left to CI: the full API and web unit suites, the integration suites, the other Go packages' tests.

## Decisions for the owner

1. **GPU branch.** Should the DXGI capturer offer its kept texture, so that a request is certain to be answered? Recommended: a small change in `dxgi_capture_windows.go`, with a flag that is cleared when DXGI starts over. Taken here: repaint with limited retries, as the brief allows.
2. **Linux cursor.** `cursorStreamLoop` in `session_stream.go` reads the pointer through the session's first capturer, so that one stays open until the session ends (one, not one per switch). Letting the loop read the current capturer would remove the exception. That file was outside the brief.
3. **Quality after a request.** With OpenH264 at a low bitrate the answer is coarser and stays until the next change. A few refinement frames would fix it, but then a request is no longer exactly one frame. Taken here: one frame.
4. **Re-sends after a switch** are normal frames, not keyframes. If a viewer needs a keyframe later than the first one, it asks and gets it.
5. **macOS monitor switch:** see the note above. It probably needs its own issue.
