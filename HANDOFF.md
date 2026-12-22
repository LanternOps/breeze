# Handoff: process start time (A) and integration test isolation (B)

| | Branch | Pull request |
|---|---|---|
| A | `fix/agent-process-start-time` | #15040 https://github.com/LanternOps/breeze/pull/15040 |
| B | `test/secret-rotation-own-rows` | #15041 https://github.com/LanternOps/breeze/pull/15041 |

Neither is merged. No issue was closed.

## Scope changes received during the work

Two scheduled messages changed part B, and both were followed:
1. Add the late pushes in `softwareRemovalAtomicity.integration.test.ts`; new PR title.
2. Leave `encryptedColumnRotation.integration.test.ts` alone, because #15004 changes it.

## Answers

**A. Is the reading of the library right?** Yes. In gopsutil v3.24.5, `BootTimeWithContext` calls `readBootTimeStat`, discards the value, and returns `uint64(now - uptime)`. Without a readable `btime` line it returns an error, which `process_linux.go` ignores.

**A. Is `HOST_PROC` honoured?** Yes, because the package honoured it before, through gopsutil. `BootID` and `Uptime` never did, and still do not.

**A. Unit of the stored value.** Milliseconds since boot (ticks x 10), so the field name `createdMs` stays true.

**A. Other places that hold a creation time.** `dell_installers*.go` reads its own values on Windows. `marker.go` and `deps.go` only pass a `Ref` through. None changed.

**B. Which files leave a signing key?** Three, found by running 35 candidate files with a temporary setup file that emptied and then read both key tables around each file:
- `src/services/agentRollback.integration.test.ts`: `manifest_signing_keys`
- `trustSigningKeys.integration.test.ts`: `trust_signing_keys`
- `trustPagePublishRoute.integration.test.ts`: `trust_signing_keys`

**B. Is the reading of the late push right?** Yes. With the push held back 400 ms, the unexpected entry was a `held-...` agent id with `committed: false`.

## Seen red

- A: `TestAliveWhenTheBootTimeMoves` on the old code, `Alive(self) = false, <nil>` for all three shifts. My first version of it passed on the old code, because the fake `/proc` had no `stat` file; that was corrected before the fix was written.
- A: each other branch broken on purpose, and its test failed: epoch check, exit re-check, last bracket, comparison.
- B: the unchanged rotation test after the old `agentRollback`: 2 failed. After the old `trustSigningKeys`: 2 failed. After the new files: 4 passed.
- B: the old `softwareRemovalAtomicity` with held-back pushes: 1 failed, 9 passed. New: 10 passed, also with the waiting switched off.

## Checks

| Check | Result |
|---|---|
| A `go test -race -count=20` on `procident` and `flashguard` | pass |
| A `go vet ./...` | clean |
| A vet of `procident`, `flashguard`, `oemupdates` for windows and darwin | clean |
| A `go build ./...` for windows and darwin | pass |
| A `go test -race ./...` | 135 packages pass, 9 fail for the reasons below |
| A `pnpm pre-pr`, after merging `main` | 56 pass |
| A the 4 contract files that read agent sources | 159 pass, 1 skipped |
| B `softwareRemovalAtomicity`, ten runs | 10 of 10 pass |
| B changed files and neighbours, after merging `main` | 12 files, 188 tests pass |
| B unchanged rotation test and `deviceReattachProtocol`, after merging `main` | 53 pass |
| B all contract tests, before merging `main` | 284 files, 9464 pass, 3 skipped |
| B `pnpm pre-pr`, before merging `main` | 56 pass; API typecheck ran out of memory, no result |

Failures in A's full run:
- 6 encrypted-client-hello tests: the test host was refused by a proxy; they pass with the host exempted.
- `TestConfigureRunAsElevatedWhenNotRoot`, `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt`, `TestListIsQuietOnABoxWithNoGraphicalSession`: the same on an unchanged `main`.
- `TestBreezeBoundedLeavesNoTimerBehind`: failed once in the full run, passed alone.

## Review

Review run: in-session reviewer subagent, one per pull request.
- A: no blocking findings, four low. One led to a corrected comment.
- B: no findings to fix.

## Refused calls

No GitHub write was refused.

## Not verified

- The API typecheck for B. CI has to show it.
- A was not run on Windows or macOS, only vetted and compiled.
- The full integration suite, API unit suite and web suite: left to CI.
- CI results on both pull requests were not waited for.
- For A, all contract tests other than the 4 that read agent sources.

## Decisions for the owner

1. **#15004 clears `manifest_signing_keys` only.** A left-over `trust_signing_keys` row fails the same two cases. #15041 removes the two known sources. To protect the rotation test from any future one, #15004 could clear that table too.
2. **The `oemupdates` run marker keeps no boot id.** This does not matter while its lanes run on Windows only. Before a Linux lane ships, the marker needs one: after a restart, a reused process id could read as the old tool until the marker is too old.
3. **Exit between the two reads now counts as gone on every platform**, not only Linux, as the brief's rule is written. On Windows and macOS this only matters when the creation time cannot be read and the process has since exited.
4. **An epoch value whose process id no longer exists reads as gone**, not as "cannot be told". Nothing with that id is running, so no section ends early.
