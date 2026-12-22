# Handoff, round 2: viewer transport switch, reconnect limit and Retry

- PR: #15079, https://github.com/LanternOps/breeze/pull/15079 (base `main`, branch `fix/14990-viewer-transport-switch`). Open, not merged.
- `main` was merged first and was current at the last push. It has moved by three commits since. #15066 changes `remote/desktop`, `userhelper` and a `sessionbroker` test, packages this PR also changes. The merge was tried locally and not pushed: no conflict; `go vet`, the darwin build without cgo, the race tests of those three packages and the heartbeat tests of the logout order pass.
- `tunnels.ts`, `tunnelWs.ts` and `desktopWs.ts` were only read.

## The five points

| Point | Result | Seen red |
|---|---|---|
| 1. Straight return to WebRTC | After an automatic change to VNC only a change from another state to `user_session`, seen by this poll, goes back. After the reconnect limit nothing goes back by itself. The guard is now set in one place, when VNC takes over, for both paths that give WebRTC up. | 4 tests |
| 2. Unused VNC tunnel | `src/unusedTunnel.ts` opens the granted socket and closes it. Used for a grant that comes too late, a tunnel that does not come up, and a first tunnel that is not used. | 7 tests |
| 3. VNC cards | No Retry when the viewer has only a viewer token and no desktop session. The card says why and to start the session again from the dashboard. The code that asks again stays; its test is marked as the case that a tunnel is given. | 4 tests |
| 4. Mocks | See below. | not applicable |
| 5. #15058 | Stays `Refs`. Text corrected in the PR, here and in the header of `desktop_handoff_order.go`. No faster signal was built. | not applicable |

One difference from the request, point 2: the socket is not closed at the moment it opens but at the server's first message, 3 seconds after opening at the latest (10 seconds at most to open). The server takes a tunnel up just after the socket opened, and ends only one it has taken up; an earlier close could leave the tunnel open.

## Mocks changed to what the routes give

All answers are now in `packages/remote-desktop-ui/src/__tests__/viewerApi.ts`. A request with no answer there fails the test; before, it got a 500.

| Request | Before | Now |
|---|---|---|
| `DELETE /tunnels/:id` | 200 or 500 | 401 `Invalid or expired token` |
| `POST /tunnels` | 401 `Unauthorized`; 503 in one test | 401 `Invalid or expired token`; the 503 test now has a request with no answer |
| `POST /tunnels` and its ticket, new tunnel given | 200 | 201 and 200, marked as the case that a tunnel is given |
| `upgrade-to-webrtc` refused | 401 and 500 `not now` | 401 `Session closed`, 500 `Failed to create desktop session` |
| `downgrade-to-vnc` refused | 500 `not now`; 400 and 500 without a body | 500 `Failed to create tunnel`, 400 `Agent is not connected`, 403 with the policy text of the route |
| both, granted | ids and token only | also `expiresInSeconds`; for VNC the real form of `wsUrl` and `clipboard` |
| VNC code exchange | short URL, no `clipboard` | the fields of the route |
| `viewer/ice-servers` | empty body or 500 | `iceServers` |
| `viewer/session` | a few fields; `active` with a pending end; `disconnected` without a reason | the fields of the route; ended rows only as 401, or `failed`, `denied` or `disconnected` with a reason |
| `viewer/session` 503 | no body | `Device is not online` |
| `viewer/lease/renew` | 500 | `renewed` |
| `vnc-viewer/desktop-access` | 500 | `desktopAccess` and `lastUser` |

Also changed: the refusal text in `tunnel.test.ts`, and an older test in `DesktopViewer.browserPolicy.test.tsx` that looked for the DELETE and now looks for the socket.

## Checks

On the round 2 code:

| Check | Result |
|---|---|
| `packages/remote-desktop-ui`, whole suite | 1150 passed, 70 files |
| `apps/viewer`, whole suite | 130 passed, 11 files |
| `tsc --noEmit` in both | passed |
| `go vet` on the four agent packages of this PR | passed |
| `go test -race`: sessionbroker, userhelper, remote/desktop | passed |
| `go test -race ./internal/heartbeat` | 2 failures: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt`. In round 1 both failed the same way on a plain copy of main in this environment; main was not run again. The cause was not looked for. |

Only on the round 1 code: API contract tests (9466 passed, 3 skipped), darwin build without cgo, golangci-lint (0 issues), `pnpm pre-pr` (58 passed, 2 failed: lint, fixed since, and the API typecheck, which ran out of memory and is not a pass).

Left to CI: the API unit suite, the web suite, the integration shards, the API typecheck. There was no reviewer subagent in round 2.

## Refused calls

None on GitHub.

## Not verified

- A real device or a real API: the end of an unused tunnel was read in the server's code and tested against a fake socket.
- A logout, a fast user switch and a login on a real Mac; a wrong password against macOS Screen Sharing.
- `agent/internal/sessionbroker/detector_darwin.go` needs cgo and was not compiled here.

## Decisions for the owner

1. **#15058, for the lab.** The fix is expected to work when the helper survives (fast user switching to the login window). On a full logout macOS usually ends the helper before the agent's five second look at the console user; does the message still get out?
2. **A user who signs in before the first heartbeat from the login window.** The poll then never sees another state, so VNC stays until the operator picks WebRTC in the toolbar.
3. **The window closes during a switch.** The new tunnel is ended if its grant arrives while the page still lives. The close is not held for it.
4. **The missing Retry also covers a link whose code was refused.** There was nothing to connect to again there either.
5. **Five seconds of grace** for the old helpers at a logout, unchanged.
6. **The limit and its card also apply to a browser host**, unchanged. The Retry check does not.
7. **A switch records the old desktop session as ended by the operator**, unchanged.
8. **VNC reconnects** still end their limit when the new connection is made, not when it is signed in. No effect until #14393.

One private note for the orchestrator: `packages/remote-desktop-ui/src/components/DesktopViewer.tsx`.

## Release note

Remote desktop viewer: switching between WebRTC and VNC keeps the current session until the new one is ready, and VNC no longer jumps back to WebRTC right after an automatic change. A lost connection stops trying after 30 seconds with a clear message, and Retry is shown only while it can work. A wrong macOS name or password is now reported as such; start the session again from the dashboard to enter it again (asking again in the viewer comes with #14393). A Mac that goes to the login window by fast user switching hands off to VNC more reliably.
