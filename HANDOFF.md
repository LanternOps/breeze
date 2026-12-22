# Handoff: #14989 desktop helper crash at session end, #15002 Linux scroll direction

- PR: #15066, https://github.com/LanternOps/breeze/pull/15066
- Branch: `fix/14989-desktop-close-crash-linux-scroll`, two fix commits (one per fault), a merge of `main`, and a small test-only lint commit.
- Not merged, no issue closed.

## Release note

Remote desktop: the desktop helper no longer crashes when a session closes, and the mouse wheel scrolls the right way on Linux devices.

## Answers

### 1. The crash (#14989)

- The race is real. A `viewer_stats` message handled after `VideoEncoder.Close` gives the reported panic through `handleControlMessage` and `AdaptiveBitrate.Update`. That the one field crash was this race is still inferred from its stack and timing.
- Five methods used the backend unchecked: `SetBitrate`, `SetQuality`, `SetFPS`, `SetCodec`, `SetDimensions`. `Encode`, `EncodeTexture` and `ForceKeyframe` already had a check; they now return the same error, `ErrEncoderClosed`.
- `ReplacePlaceholderBackend` did not panic, but it could install a new backend in a closed encoder, which nothing would release. It now refuses.
- The same crash was possible in the middle of a session: `Update` takes the encoder pointer, then an encoder swap closes that encoder. The same fix covers it.
- `ErrEncoderClosed` is logged at debug level by the adaptive controller and by the bitrate and fps control messages. All other encoder errors stay warnings; a test pins this.

### 2. Found nearby, not changed (a different fault)

From reading the code only, none reproduced. `handleControlMessage` does not check whether the session has stopped, so a message handled during or after `doCleanup` still acts:

1. `switch_monitor` opens a new capturer that `doCleanup` has already passed, so nothing closes it.
2. `block_local_input` can engage the local input block after the automatic release at session end. The block's own maximum-duration watchdog would then be what ends it.
3. Separately, `AdaptiveBitrate.SetEncoder` does not apply the current bitrate and quality to the new encoder after a swap. They arrive with the next adjustment.

A check of `s.done` at the top of `handleControlMessage` would cover most of 1 and 2.

### 3. The cooldown: what it is and why it exists

- Set in `agent/internal/sessionbroker/lifecycle_core.go` (`fatalCooldown`, 10 minutes) and applied in `lifecycle_registry.go`, `noteExit`: **a helper that exits with code 2 is not started again for 10 minutes.** `lifecycle_wait.go` turns that into the state that `handlers_desktop_lease.go` words as "helper is in crash cooldown".
- It exists for permanent rejections. A helper whose identity the agent refuses (wrong binary hash, SID mismatch) exits with 2 on purpose, and without a pause it would restart and be refused in a loop.
- A crash is caught by it by accident: 2 is also the code the Go runtime uses for an uncaught panic. Other exit codes only get the normal retry backoff.
- The code partly allows for this. Code 3 means "panic, try again", and `runHelperProcess` in `agentapp/main.go` turns a panic on the main goroutine into 3. Its comment says that panics on other goroutines still exit with 2 and get the cooldown, and that each such goroutine needs its own `recover()` and `os.Exit(3)`. The WebRTC callback that crashed has none.
- **Should one crash in an ending session lock out the next one?** No: the lockout is described as "meant for genuinely fatal errors".
- **Not changed.** The brief allows a change only if the code and tests show that a single crash was never meant to do this. The comment records the behaviour for other goroutines as known, a test pins fatal = 2, and there is more than one reasonable fix. Proposal below.

### 4. Scroll (#15002)

- Vertical: swapped for X11 (positive = button 5, down). Horizontal: compared with the viewer (positive = right = button 7), already right, unchanged.
- Changed on purpose: `TestX11ScrollLegacyUnchanged` pinned the old direction and is now `TestX11ScrollVertical`; the combined case in `TestX11ScrollHorizontal` changed sign.
- `TestScrollDirectionAllPlatforms` pins both axes for Windows, macOS and Linux side by side.
- Other senders: only the AI `computer_control` tool. It documents negative = up, positive = down, so it was inverted on Linux as well and is now right without a change of its own. A new test pins that the value reaches the handler unchanged. The WebSocket fallback path passes the viewer's value through. Nothing found compensated for the old sign.

## Decisions for the owner

1. **Should a helper crash still cost 10 minutes?** Proposal: keep the cooldown for permanent rejections, and make a panic in the WebRTC callbacks of a helper process exit with code 3, as the comment in `agentapp/main.go` prescribes. The next session then starts after the normal backoff.
   - Alternative A: recover in the callback and keep the helper alive, as the capture and adaptive loops do. The session survives, but possibly in a damaged state.
   - Alternative B: give permanent rejection its own exit code. This covers every goroutine, but an older helper with a newer agent (or the reverse) would be misread during an update.
2. **Guard control messages of a stopped session** (section 2, items 1 and 2) in a follow-up?

## Review

Review run: in-session reviewer subagent. No blocking finding, no code changed after it.

- An adjustment that loses the race with an encoder swap is now quiet. Pre-existing gap, listed in section 2, item 3.
- Some new tests are guards that also pass without the fix (second `Close`, `request_keyframe`, the tool's scroll sign, the Windows and macOS rows). Accepted; the PR says which scroll rows are guards.
- The log-capture helper replaces the global logger, like others in the package. No offender found.
- An invalid argument to a closed encoder returns the argument error. Accepted: it never needs the backend.

## Checks

| Command | Result |
| --- | --- |
| `go test -race ./internal/remote/... ./internal/sessionbroker/...` | pass: 4033 tests and subtests, 42 skipped |
| `go test -race ./internal/heartbeat/...` | does not build locally (`pcap.h` missing), left to CI |
| `CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go vet ./...` | clean |
| `bash scripts/check-windows-vet.sh` | clean, matches the baseline |
| `golangci-lint run --new-from-rev=origin/main ./internal/remote/...` | 0 issues |
| `cd apps/api && npx vitest run contract` | 284 files, 9464 passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 1 failed: the whole-agent `golangci-lint` cannot load `internal/discovery` without `pcap.h`. The scoped lint above is clean. |

- The contract tests, both full vets and `pre-pr` ran before the last merge of `main` (which changed no agent file) and before a final test-only commit that changes loop syntax. After them the scoped lint, the close and scroll tests, and both vets of `internal/remote/...` ran again and passed.
- `pre-pr` selected no TypeScript package, so no typecheck ran locally.
- Left to CI: `internal/heartbeat`, the whole-agent lint, the full API and web unit suites, the integration suites.

## Seen red

- 11 of the 24 `VideoEncoder` methods after `Close`: 5 panicked, 6 returned no error or a different one.
- `viewer_stats`, `set_bitrate` (with and without the adaptive controller), `set_fps`, `SoftResetForActivity` / `CapForSoftwareEncoder`: panicked.
- Statistics racing `Close`: the panic ended the test process.
- Linux `down` and `up` rows, `TestX11ScrollVertical`, the combined horizontal case.

## Refused calls

None.

## Not verified

- A real device: closing a Windows session under load, and the wheel on a Linux device. For the lab run before the release.
- The 4-notches-gave-3-steps observation, which is out of scope.
- The `internal/heartbeat` tests, and the suites listed as left to CI above.
