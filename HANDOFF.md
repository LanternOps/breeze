# Handoff: viewer transport switch, reconnect limit and Retry

- PR: #15079, https://github.com/LanternOps/breeze/pull/15079 (base `main`, branch `fix/14990-viewer-transport-switch`). Open, not merged.
- Premise: PR 14977 is on main. Passed.

## Answers

| Fault | Result | PR line |
|---|---|---|
| #14990 switch | New session and token first, then the old one is closed. Refused: the old one stays usable, with a notice. A late or unwanted grant is closed. No empty session id is sent. | Closes |
| #15056 limit | One outage, one 30 second limit, ended only by a connected peer. Then VNC for a Mac, a clear card for others. | Closes |
| #15057 Retry | Offered only while the API still has the session. The check only reads. | Closes |
| #15058 login window | Fixed in the order of events, in the agent and the viewer. No API change and no longer hold. | Refs: not seen on a real Mac |
| #15022 password | Says the name or password was not accepted and asks again on a new tunnel. On a 401 the loop stops and the card says what to do. | Refs: asking again needs #14393 for this viewer |

`tunnels.ts`, `tunnelWs.ts`, `desktopWs.ts` and the keyboard and Paste Text code were not changed. There is one commit per fault, plus one for the review fixes, one for lint in tests, and merges of main.

## Review summary

In-session reviewer subagent, read only: no blockers, 3 major and 3 minor findings. Five fixed. One needed no change: a desktop start cannot reach a closing helper, because starts are refused at the login window. Details are in the PR comment.

## Checks

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`, whole suite | 1136 passed, 69 files (1083 passed, 68 files before the work) |
| `apps/viewer`, whole suite | 130 passed, 11 files |
| Typecheck of both | passed for both before the review fixes; `remote-desktop-ui` passed again after them |
| API contract tests | 9466 passed, 3 skipped, 284 files |
| `go test -race`: sessionbroker, remote/desktop, userhelper | passed |
| `go test -race ./internal/heartbeat` | 2 failures, below |
| `go vet`; darwin build and vet without cgo | passed |
| golangci-lint, new findings only | 0 issues, after 3 were fixed |
| `pnpm pre-pr` | 58 passed, 2 failed: lint (fixed since) and the API typecheck, which ran out of memory. The API typecheck is not a pass. `pre-pr` was not run again. |
| `desktopReconnectGrace*` | not run by itself: not touched |

The contract tests and `pre-pr` ran before the last merge of main and the lint fix. After those, both viewer suites, the heartbeat tests named `Desktop`, userhelper and sessionbroker were run again.

The two heartbeat failures are `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`. Both fail in the same way on a plain copy of main (3 of 3 runs each) in this environment. The cause was not looked for.

Left to CI: the whole API unit suite, the web suite, the integration shards, the API typecheck.

## Seen red

- Limit: 4 of 6 tests.
- Switch: 14 of 23. Four more tests were added after the fix and were not seen red.
- Login window: 1 viewer test and the helper broadcast test. The tests of the agent's logout order were written with the code and were not seen red.
- Retry: 4 of 9.
- Password: 7.
- Review: 2 viewer tests. The new agent tests were not seen red, and the fix for an outdated attempt's marker has no test of its own.

## Refused calls

None on GitHub.

## Not verified

- A real device: no session was opened against an agent.
- A logout, fast user switch and login on a real Mac.
- A wrong password against macOS Screen Sharing.
- The native window close during a switch (simulated in tests).
- `agent/internal/sessionbroker/detector_darwin.go` needs cgo and was not compiled here.

## Decisions for the owner

1. **Refs or Closes for #15058 and #15022.** `Refs` was chosen for both. Close #15058 once a real Mac shows it; #15022 depends on #14393.
2. **A full logout where macOS ends the helper before the agent sees the logout.** The agent looks every five seconds, so the message can come too late. Then the viewer goes through its normal reconnect. A fix needs a faster logout signal on the Mac.
3. **Five seconds of grace** for the old helpers at a logout. It ends early when no viewer is on them or a user logs in.
4. **The limit and its card also apply to a browser host.** The Retry check does not.
5. **A window closed before the answer to a switch arrives** can leave a new session that never started, if the page is gone by then. It is not ended by the viewer.
6. **A new VNC tunnel that is not wanted any more** is closed with a request that is refused until #14393. Until then the agent's idle limit ends it.
7. **A switch now records the old desktop session as ended by the operator.**
8. **VNC reconnects** still end their limit when the new connection is made, not when it is signed in. It has no effect until #14393 lets this viewer open a new tunnel.

One private note for the orchestrator: `packages/remote-desktop-ui/src/components/DesktopViewer.tsx`.

## Release note

Remote desktop viewer: switching between WebRTC and VNC keeps the current session until the new one is ready, a lost connection stops trying after 30 seconds with a clear message, Retry is shown only while it can work, a Mac at the login window hands off to VNC more reliably, and a wrong macOS password is reported as such.
