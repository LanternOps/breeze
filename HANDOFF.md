# Handoff: #15071, #15072, #15073

**PR:** 15088, https://github.com/LanternOps/breeze/pull/15088 (branch `fix/15071-local-input-block`, open, not merged)

| Issue | State |
|---|---|
| #15072 helper crashes | fixed (`Closes`) |
| #15073 paste | fixed (`Closes`) |
| #15071 local input block | **not fixed, stopped as the brief asks** (`Refs`) |

Premise: pull request 15066 is on main (`cda271f2`).

## Why #15071 stopped: does remote input work with a separate blocking thread?

According to Microsoft's documentation, it may not.

- The `BlockInput` page (https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-blockinput) says that while input is blocked, the thread that blocks can still change the key state by calling `SendInput`, and that no other thread can do this. It also says that only the thread that blocked can unblock, and that the system frees the input when that thread ends.
- **How this was read:** the page itself could not be opened here. The text comes from two search results that summarise it. Please open the page once before deciding.
- **What the injector does** (`input_windows.go`, `input_safe.go`): all input is injected with `SendInput` on the session's input worker, which `ensureInputDesktop` locks to one OS thread. A separate blocking thread would never be that thread.
- **Today:** `BlockInput(TRUE)` runs on the goroutine that handles the control message, so it is normally not the injecting thread either. The comment in `input_block_windows.go` ("SendInput from the thread that called BlockInput continues to work, so the remote operator's input keeps flowing") therefore does not match the code.
- The documentation speaks of key state. Whether plain clicks and characters still arrive, and only Shift/Ctrl combinations break, is not stated; only a device can tell.

Left unchanged because they depend on this decision: the Windows backend, the retry of a failed release, the watchdog staying on, and the holders. In `input_block.go` only the watchdog's `go` statement changed (panic guard, #15072).

## Decisions for the owner

1. **Which thread blocks the input?**
   - A: the session's input worker blocks and unblocks. It is the injecting thread, which fits the documentation, and it is already locked and ends with the session. Open: two sessions at once, and a wedged worker.
   - B: a separate thread, as in the brief. Simplest ownership, but it may break remote input.
   - C: low-level hooks that drop only physical input. Finest control, most work.
   - Suggested: in the lab, block input on the current release and try typing, Shift+letter, Ctrl+C and a drag remotely. If all work, B is safe; if not, A.
2. **PR title.** The title in the brief promises that local input is freed. That is not in this PR, so it is named after #15072 and #15073.
3. **Long line on Windows.** A paste is typed in pieces of 320 UTF-16 units, so the input desktop is re-checked (at most every 500 ms) inside a long line too, as already happens between lines. Accepted.
4. **Log shipper goroutine.** The last flush runs in `runAtMost`, which now recovers. `shipLoop` in `internal/logging/shipper.go`, which does the upload, is a goroutine of its own without a recover: a panic there still ends a helper with 2. It is outside the list in the brief, so it was left.
5. Also guarded beyond the brief's list, because the scan covers all of `internal/remote/desktop`: encoder warm-up, OpenH264 preload, start/stop reports, the WebSocket fallback loops. Without a handler they behave as before.

## Checks

| Check | Result |
|---|---|
| `go test -race` remote, sessionbroker, userhelper | pass, 7 packages; desktop, rtcguard, clipboard again on the final commit |
| `go test -race` agentapp | 2 failures: `TestNewUnifiAPIClient_DialsTLSThroughECH`, `TestFirstInstallHTTPClient_DialsTLSThroughECH`; both also fail on unchanged main here |
| `go test -race` heartbeat | 2 failures: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt`; 20 of 20 runs here and 20 of 20 on unchanged main; cause not looked into |
| Windows cross vet, macOS cross vet | clean |
| `golangci-lint` (new issues, changed trees) | 0 issues (one found and fixed) |
| API contract tests | 284 files, 9466 passed, 3 skipped |
| `pnpm pre-pr` | 56 passed, 0 failed (before and after merging main) |

`heartbeat` and `sessionbroker` were not repeated after the merge of main, which brought no agent changes, nor after the test-only review commit.

**Seen red first:** three paste tests; the goroutine scan (18 functions); panics in the input worker, input-block watchdog, stream lease watcher and clipboard watcher; exit code 2 instead of 3 on a real child process for the input worker and for the last log flush.

**Covered by the source scan only, not by a panic test:** RTCP reader, audio loop, session lifetime and capture watchers, disconnect timer, `StopWithReason` goroutines.

**Review:** in-session reviewer subagent. No production bug; two weak tests, one missing test and two wordings fixed; one point accepted (decision 3). A first reviewer never got to work and was replaced.

**Refused calls:** none on GitHub. Microsoft's site could not be opened.

## Not verified (lab run before the release)

- Windows: block and unblock of local input, and remote input while blocked.
- Windows: the block after a normal end of a session, a lost connection, and a crash of the helper.
- Windows: a helper crash gives exit code 3 and the agent starts it again with the normal backoff.
- Windows and macOS: a long paste arrives complete; ending the session stops it and no key stays down.
- The macOS cgo build and the tests on Windows are left to CI, as are the whole API and web unit suites.

## Release note

- Remote desktop: a crash inside a session no longer makes the agent wait several minutes before it starts the desktop helper again, and text being pasted stops when the session ends.
