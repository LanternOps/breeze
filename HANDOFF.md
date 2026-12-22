# Handoff: gateway proof, one Windows method (#12373, W02b Task 8)

- Pull request: #12477, https://github.com/LanternOps/breeze/pull/12477 (still a draft)
- Branch: `feature/12369-learned-networks/wave-12373`
- Premise: held. The evidence file's decision says "Gate passed" and names W2.

## Kept behaviour, its test, and the test seen red

Each behaviour was removed in a build overlay (the tree was not touched) and the named test was run.
"Wine" means the windows/amd64 test binary run under Wine 9.0.

| Behaviour | Test | Removed how | Seen red |
|---|---|---|---|
| a permanent entry gives `ErrNoAnswer`, is never deleted or changed | `TestDeleteAndResolve_PermanentEntryIsNeverTouched` | state check disabled | `err = <nil>, want ErrNoAnswer`; calls `get delete resolve`, want only the state read |
| code 67 gives `ErrNoAnswer` | `TestDeleteAndResolve_ResultCodes` | mapping disabled | `67 is no answer: errors.Is(err, ErrNoAnswer) = false, want true` |
| the deadline ends the call while the resolve is blocked | `TestDeleteAndResolve_DeadlineWhileBlocked` | wait ignores the context | `deadlock: all goroutines in bubble are blocked` |
| the late call can still finish | same test | unbuffered result channel | `main bubble goroutine has exited but blocked goroutines remain` |
| on its own memory | `TestWindowsOps_EveryCallHasItsOwnRow` (Wine) | one shared row | `two calls share one MIB_IPNET_ROW2` |
| nothing is touched when the context is already over | `TestDeleteAndResolve_DoneContextTouchesNothing` | early check disabled | calls `get delete get delete`, want none |
| `Find()` before `Call()` | `TestCallProc_MissingExportIsAnError` (Wine) | `Find()` removed | panic: `Failed to find BreezeNoSuchExport procedure` |
| layout checks, compile time | constants in `prove_windows.go` | `Flags` widened | the windows build fails: `constant -8 of type uintptr overflows uintptr` |
| layout checks, at run time | `TestMibIpnetRow2Layout` (Wine) | the same, compile-time checks removed too | `Sizeof = 96, want 88` |

Also seen red: delete skipped (`_Sequence`), delete error ignored (`_TableErrorStopsTheCall`), 31 mapped to
`ErrNoAnswer` (`_ResultCodes`), 1168 treated as an error (`TestEntryStatus`), reach time dropped (`_Trace`),
method name changed (`TestLabMethod`, `_Trace`), lab gate removed (`TestProve_Lab`), interface index not
validated (`TestProveWindows_RejectsBeforeCalling`, Wine). 17 of 17 changes went red. The new tests were
also seen failing to build before the implementation.

Limit: `TestWindowsOps_EveryCallHasItsOwnRow` covers the row builder. That the three calls each use it was read,
not tested.

## Changes beyond the letter of the brief

- Contract notes 2 and 4 of the plan were corrected too (code 67 and the static entry on Windows).
- `entryStatus`: a small helper, so that code 1168 is tested on every OS. No change in behaviour.
- Two comments in `prove_darwin.go` and the CI comment for the package now state what the lab found.

## Checks

| Command | Result |
|---|---|
| `cd agent && go test -race ./internal/gatewayproof/...` | `ok`: 34 passed, 2 skipped (`TestProve_Lab`; `TestProveLinux_WithoutRawCapability`, which skips as root) |
| `TestProveLinux_WithoutRawCapability` and `TestHtons`, race build, unprivileged user without capabilities | 2 passed (`EPERM`, nothing sent) |
| `cd agent && CGO_ENABLED=0 go test ./internal/gatewayproof/...` | `ok`: 34 passed, 2 skipped |
| the windows/amd64 test binary under Wine | 35 passed, 4 skipped, 1 failed: `TestIphlpapiProcsResolve`, because Wine's `iphlpapi.dll` lacks the three exports |
| `CGO_ENABLED=0 go test -c` for linux/amd64, linux/arm64, darwin/arm64, darwin/amd64, windows/amd64 | exit 0 each |
| `cd agent && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go vet ./...` | exit 0 |
| `bash scripts/check-windows-vet.sh` | exit 0, baseline unchanged (15 files) |
| `build-edition.sh` loop, cgo off, linux/amd64, linux/arm64, windows/amd64, darwin/arm64 | exit 0 |
| `GOOS=windows go list -deps -test ./internal/gatewayproof \| grep -E 'remote/desktop\|runtime/cgo'` | no match |
| `grep -c 'internal/gatewayproof' .github/workflows/ci.yml` | 2 (the comment and the `test-agent-windows` line) |
| redaction grep for MACs on the evidence file | only `00:1a:8c:00:00:01`, `3c:37:86:aa:bb:10`, `a4:2b:b0:11:22:9c` |
| redaction grep for addresses on the evidence file | only `192.168.1.1`, `192.168.1.57` |
| `cd apps/api && npx vitest run contract` | 284 files passed; 9466 tests passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 1 failed: `golangci-lint`, because the libpcap header was not installed. Run again with the header: 0 issues |
| each kept behaviour removed in turn (17 changes) | the covering test or the build failed each time |

The vet, edition, contract and `pre-pr` runs were made before the last merge of `main`, which touched only the viewer,
`remote-desktop-ui` and one document.

## Review

In-session reviewer subagent: no bug, four low findings, all handled (see the summary comment on the pull request).

## Refused calls

None. The body update and both comments went through at the first try.

## Not verified

- The lab run with the gateway as the machine's default route on Windows. It is the reason the pull request stays a draft.
- The reduced code has not run in the lab. Its call sequence and trace for W2 are unchanged.
- `TestIphlpapiProcsResolve` fails under Wine, whose `iphlpapi.dll` lacks the three exports. `test-agent-windows` in CI is the proof.
- The CI result of the last push: not awaited. On the push before it, `NPM Audit` failed on advisories for packages in
  `pnpm-lock.yaml`, a file this branch does not change. The agent jobs had not finished when last read.
- Left to CI: the full API and web unit suites, and the integration suites.

## Decisions for the owner

- After the default-route run: take #12477 out of draft, or bring the result back to the gate.
- `golangci-lint` with GOOS=darwin reports one style hint in `prove_darwin.go` (`errors.As` could be `errors.AsType`). It was there before; left as it is. GOOS=linux and GOOS=windows report none.
