# Handoff: PR #13050, Windows elevation dialog on a thread of its own

- PR: #13050, https://github.com/LanternOps/breeze/pull/13050
- Branch: `fix/3177-pam-dialog-dedicated-thread`, head `4281929cd5845bbe720ae1416060bd72dd807bad`
- State: open, not merged, `Refs #3177`. Needs a Windows lab run before release.

## Answers to the brief

- **Merge.** No textual conflicts. #13690 (IT-approved copy, label-sized buttons, No as the MessageBox default) is kept in both renderings.
- **Shared native-thread helper in main?** None. Main only locks pooled threads, so the helper of this PR stays the only one.
- **Message loop.** -1 from `GetMessageW`, and `WM_QUIT` before a decision, are errors that reach the agent. The old check compared 64 bits of a 32-bit BOOL and could miss -1.
- **Desktop handle.** After a failed restore it is closed once the native thread has ended. `RunOnFreshThread` waits for that end, at most 2 s. If the thread is stuck, the close is refused and logged.
- **Log.** Three lines: timeout, helper could not run the dialog, broken round trip. All deny. `ErrPamDialogFailed` is the new broker error.
- **Found on the way and fixed.** A window given up before its loop ran left a `WM_QUIT` that would end the MessageBox fallback. Any MessageBox value other than Yes or No is an error.
- **Security of the flow.** Only a SYSTEM helper with the pam scope shows the dialog; any error means deny. Tests cover both.

## Review

Review run: in-session reviewer subagent. No high or medium findings, five low ones, all fixed: native code had no executed test; a dialog closed by the agent, and the stub for other platforms, answered as dismissed by the user; a panic was logged without its stack; BOOL results were compared at register width.

## Checks

| Check | Result |
|---|---|
| `go vet ./...` | pass |
| `go test -race` `userhelper`, `sessionbroker` | pass |
| `go test -race` `heartbeat` | 2577 tests on the final commit; only the three failures below, none from this PR |
| Windows build, `go test -c` for the three packages | pass |
| `scripts/check-windows-vet.sh` | pass, baseline unchanged |
| `golangci-lint` v2.12.2, new issues only | 0 |
| `TestPamNative*` under Wine 9.0 | 3 of 3 pass |
| `npx vitest run contract` (`apps/api`) | 291 files, 9651 passed, 3 skipped |
| `pnpm pre-pr` | 57 passed, 0 failed |

`sessionbroker`, the contract tests and `pre-pr` ran before the last merges of `main`. After those: vet, Windows build, lint, `TestPamNative*`, and the race tests of `userhelper` and `heartbeat`.

**Fail on a clean `main` too (3 of 3 runs), not touched:** `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt` (both `internal/heartbeat`).

**Depends on test order:** `TestApplyDevUpdateAutoUpdatePolicy_PreserveLeavesAutoUpdateUntouched` failed when the `heartbeat` suite was split in three by name. The same subset fails on a clean `main`; the test passes alone and in the unsplit run. Likely leftover viper state (inferred).

**Seen red:** every new cross-platform test before its implementation. `TestPamNative*` was written after the code; three deliberate breaks each turned it red.

**Refused calls:** none by GitHub.

## Not verified

- Windows hardware: the secure desktop next to a live UAC prompt, and all lab cases in the PR body.
- The new Windows CI step: its result was not awaited.
- The MessageBox fallback, and a `GetMessageW` that really returns -1.
- Whether Windows, like Wine, closes a thread's desktop handle with the thread. If it does, the close after a failed restore logs a harmless "invalid handle".

## Decisions for the owner

1. The PR adds a step to the Windows agent job for `TestPamNative*`. The brief did not ask for it; without it nothing executes the native code. Drop the step if it is unwanted.
2. A dialog that breaks while open ends the request; no second dialog appears.
3. `@strix-security review` was posted twice: `main` moved around the first push, so a merge and a second push followed. The second comment is the valid one. A footer was added to these comments automatically, so their body is not only the trigger line.
4. The brief says that API suites are not needed and also asks for the contract tests and `pre-pr`. Those two were run, no other API suite.

One private note for the orchestrator: `agent/internal/sessionbroker/broker.go`.

## Release note

Windows: the elevation request dialog no longer stays hidden behind the UAC prompt after other Breeze prompts were shown. If it cannot be shown, the request is denied and the reason is logged.
