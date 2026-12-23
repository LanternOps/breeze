# Hand-off: still screen, round 2

Pull request: https://github.com/LanternOps/breeze/pull/15152, branch `fix/15149-still-screen-frame`, tip `53c62f1c8a`. Not merged; the issue was not closed.

## Answers

### 1. A still screen goes quiet again

- A PLI/FIR 2.5 s or more after the last written sample counts as the browser's idle timer.
- **Rule chosen:** the first one in a still period is answered, unless the last such answer was less than 30 s ago. All others are ignored: no request, no keyframe mark, and they are not answered later.
- A still period ends with a real change. A monitor or desktop switch also starts a new one. An answer, a refinement, a re-send and a frame from our own repaint do not end it.
- Sooner PLI/FIR and `request_keyframe` are as before.
- Fake clock: one answer in ten minutes on a still screen; at most one per 30 s with a change every 4 s; a loss 200 ms after a frame is answered at once; an outage of 6 s that took the last frame is answered. GPU branch: one series of repaints.

Real browser: headless Chromium 159, WebRTC on localhost, real ticker loop, OpenH264 2.4.1, fixed 1280 x 720 picture, no loss, 60 s, counted by `inbound-rtp`:

| Version | Picture | PLIs | Frames | Keyframes | Bytes |
|---|---|---|---|---|---|
| `main` | still, 2.5 Mbit/s | 1 | 1 | 1 | 71,807 |
| `05eea57d98` | still, 2.5 Mbit/s | 16 | 17 | 16 decoded | 965,438 |
| now | still, 2.5 Mbit/s | 2 | 26 | 2 | 248,910 |
| now | still, 0.5 Mbit/s | 2 | 2 | 2 | 109,783 |
| now | a change every 4 s, 2.5 Mbit/s | 9 | 30 | 3 | 385,798 |

One run each. They were made at `52cdfe2c87`; later commits change the order at a desktop switch, which encoders are refined and AMF's stall check, not this path. Firefox was not available, so it was not measured.

### 2. The kept picture is the current desktop's

- After every capture, with or without a frame, a desktop switch is handled before anything is encoded or sent.
- On Windows the kept picture is used only if the input desktop can be named at that moment and is `Default`. Otherwise it is dropped and a repaint is asked for. With a request open, the encoder's own pictures are dropped too.
- Tests: the switch found inside `Capture()`, with and without a frame, and a desktop without a readable name; CPU and GPU branch, with a repaint that brings something and one that does not.

### 3. Answers fit the line

The next answer waits max(500 ms, 1.5 x size / target bitrate), at most 5 s. With measured keyframe sizes:

| Target | Keyframe | Wait |
|---|---|---|
| 0.5 Mbit/s | 68,754 B | 1650 ms |
| 0.5 Mbit/s | 89,000 B | 2136 ms |
| 1 Mbit/s | 84,926 B | 1019 ms |
| 2.5 Mbit/s | 88,908 B | 500 ms |
| 10 Mbit/s | 146,094 B | 500 ms |
| 0.5 Mbit/s | 1 MB (made up) | 5 s |

A monitor switch does not wait.

### 4. Never the old monitor's picture

- **The device pointer is not enough.** Each DXGI capturer makes its own D3D11 device, so the pointer normally differs between two monitors. But it is 0 on the GDI fallback, and an address can be used again. So the picture is dropped explicitly in `takeCapturerSwap`, and at a desktop switch.
- By reading each encoder:

| Encoder | Can an older picture come out? | Now |
|---|---|---|
| Media Foundation, software | yes: the kept NV12 | flushed and dropped |
| Media Foundation, hardware | yes: frames inside it and the output queue | flushed |
| AMF | yes: it is one frame late | shut down; starts again with the next frame |
| NVENC, OpenH264, VideoToolbox | no: each frame comes back at once | nothing to do |
| QuickSync | placeholder only | nothing to do |

- A capture that was under way at the switch is not sent.
- The wrong comment on `SetDimensions` is corrected.
- Test: a fake encoder that submits its last picture again.

### 5. Refinement: kept

OpenH264 2.4.1, 1920 x 1080, 30 fps, one core. PSNR against the original:

| Target | Before | Answer | After | Gain | Answer | Refinement (skipped of 30) | Extra CPU |
|---|---|---|---|---|---|---|---|
| 0.5 Mbit/s | 29.8 | 32.0 | 32.5 | 0.6 dB | 68,754 B | 9,718 B (23) | 0.32 s |
| 1 Mbit/s | 37.2 | 34.2 | 36.7 | 2.5 dB | 84,926 B | 52,253 B (13) | 0.48 s |
| 2.5 Mbit/s | 39.3 | 35.3 | 43.4 | 8.1 dB | 88,908 B | 233,913 B (4) | 0.59 s |
| 10 Mbit/s | 44.5 | 37.8 | 42.4 | 4.6 dB | 146,094 B | 89,844 B (0) | 0.42 s |

- The gain is above 1 dB from 1 Mbit/s and below it at 0.5, so the limit of 1 Mbit/s stays. At 1 and 10 Mbit/s the picture does not get back all it had before.
- It runs on the ticker and the DXGI CPU branch, for encoders without a refresh of their own. The GPU branch keeps no picture and has none.

### 6. Small ones

The warning comes at most once a minute per session. The kept frame is dropped in `doCleanup` and when the loop goes to the GPU branch.

## Review

One in-session reviewer subagent read the round 2 diff: no "must fix", 5 "should fix", 3 nits.

| Finding | Result |
|---|---|
| A capture that finds a desktop switch and returns a frame at once went into an encoder that still had old pictures | fixed, test seen red |
| AMF stall recovery could run without an encoder component | fixed: skipped until there is one; vetted only |
| Hardware MFT was counted as refining itself | fixed, test seen red |
| A test could panic instead of fail | fixed |
| An idle PLI whose request is given up still uses up the still period | kept: the brief allows one series of repaints per still period (decision 1) |
| Encoder catch-up without an open request does not check the desktop | not changed (decision 2) |
| A real change within 1 s after our own repaint does not end the still period (DXGI) | known limit |
| A second identical frame from one repaint ends the refinement (DXGI) | known limit |

The fixes after the review were not reviewed again.

## Checks

| Check | Result |
|---|---|
| `go test -race` on the whole `internal/remote/desktop` package, all 842 tests, run as three processes | 835 passed, 7 skipped, no race |
| The 54 tests of this change, `-race`, 20 times each | all passed |
| The same package with Go 1.26.12, as in CI | ok |
| `go vet ./...` for Linux and macOS, `scripts/check-windows-vet.sh` | clean / baseline unchanged |
| `golangci-lint` 2.12.2 on the changed lines | 0 issues |
| All API contract tests (`vitest run contract`) | 285 files, 9480 passed, 3 skipped |
| `pnpm pre-pr` (with `CGO_ENABLED=0`) | 56 passed, 0 failed |

The first full `-race` run failed in `TestVideoEncoderEveryMethodIsSafeAfterClose`: that guard wants a case for each encoder method, and three were new. They were added and the whole package was run again.

`TestLiveStillScreen` with Xvfb and OpenH264 2.4.1 passed: 0 frames in 10 s unasked; one request 21 frames with 1 keyframe; ten requests 24 and 2; a request every 50 ms for 5 s 15 and 11; monitor switch 23 and 1. It ran before the review fixes.

### CI on the tip

- `Test Agent` failed, and with it `CI Success`: `TestRestoreConcurrentVerifyRSSFast` in `agent/internal/backup` measured a peak of 115.8 MiB, above its limit. The pull request changes nothing in that package. The desktop package passed in the same job.
- The job was not started again: that needs your go-ahead. `Test Agent (race)` and the Strix review were still running when this was written.

## Seen red

- First 13 new tests against `05eea57d98`: 11 failed for the expected reason. `TestIsOrdinaryDesktop` and `TestRefinementAsksForNoRepaint` passed; they are guards.
- The tests for the two review findings failed before their fix.
- 58 single changes to the new lines, and the 33 of round 1 that still match the code. The table with the failing tests is in the pull request.
- Two were not caught: the guard against a bitrate of 0 (the division gives the same result on this platform), and returning a buffer to the pool.

## Not verified

- Windows and macOS on a device. All hardware encoders. `TestSoftwareMFT_DropOldPictures` was compiled for Windows, not run.
- How AMF and the hardware MFT take the restart or flush at a switch.
- Whether the forced repaint can be seen.
- Firefox, Safari, and a line with real loss.
- Left to CI: the full API and web unit suites, integration suites, the other Go packages' tests.

## Decisions for the owner

1. **A lost last frame may stay lost.** If the last frame of a change is lost within 30 s after an idle answer, or the one answer could not be made (GPU branch, repaint without a frame), the viewer gets a picture only with the next change or `request_keyframe`. Default taken: the rule as briefed. Alternative: answer once more when the 30 s are over, for one more keyframe per still period.
2. **Encoder catch-up without a request.** While the desktop cannot be named, the software MFT may still finish its last picture, which the viewer normally has already. Default taken: unchanged. Alternative: check the desktop before each catch-up, which opens the input desktop more often.
3. **Refinement is sent for every answer,** also after a loss on a slow line above 1 Mbit/s. It obeys the rate control.

## Lab table

Count with the browser's WebRTC statistics (`inbound-rtp`: `pliCount`, `framesReceived`, `keyFramesDecoded`, `bytesReceived`). "Still" means no clock, no blinking cursor and no moving pointer. "Refinement" is at most 30 small frames, from 1 Mbit/s.

| # | Case | Windows with a GPU | Windows without a GPU | Linux |
|---|---|---|---|---|
| 1 | Still screen, 5 min; note frames and bytes at 1 and 5 min | one answer after about 3 s, no refinement; then no frames. No visible flicker | one answer; the encoder may refine it itself; then no frames | one answer and its refinement; then no frames |
| 2 | Still screen, a change every 4 s, 5 min | at most one idle answer per 30 s | same | same |
| 3 | `request_keyframe` on a still screen | one keyframe within 1 s; on an empty desktop perhaps none, with one warning in the log | one keyframe at once | one keyframe at once, then refinement |
| 4 | Ten requests in a row | two keyframes at 2.5 Mbit/s | same | same |
| 5 | Lock, wait 10 s, unlock; ask for a picture on each side | never a picture of the other desktop; picture back within 1 s | same | not applicable (same session) |
| 6 | Elevation prompt on the secure desktop, then cancel | as 5 | as 5 | not applicable |
| 7 | Monitor switch, two monitors of one size, both still | first picture is the new monitor's; never the old one's; input opens on it | same; look hard, this was the failing case | same |
| 8 | Monitor switch, different sizes | as 7, right size | same | same |
| 9 | Switch A, B, A within 1 s | ends on A | same | same |
| 10 | Slow line, 0.5 Mbit/s, still and moving | answers about 1.5 to 2 s apart; no storm of PLIs | same | same |
| 11 | 5% loss for 1 min, moving, then still | picture recovers; quiet afterwards | same | same |
| 12 | Line cut for 6 s during a change | picture right after the line is back, or see decision 1 | same | same |
| 13 | AMD, NVIDIA and Intel card: rows 1, 5, 7 | no black or frozen picture after the switch | not applicable | not applicable |

Row 1 on macOS is worth one run too: same as Linux, with the stream's kept frame.

## Refused calls

None. The platform added its own footer below `@strix-security review` in the last comment, so that text is not the whole body. The comment was not posted a second time.

## Private notes

None.
