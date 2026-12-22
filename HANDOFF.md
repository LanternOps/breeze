# Handoff: #15000 desktop input order, and the agent half of #15021

- Pull request: #15076, https://github.com/LanternOps/breeze/pull/15076
- Branch: `fix/15000-desktop-input-order`
- Held branch, no pull request: `hold/15021-tunnel-ids` (`5f56fc3b10`). It gives both `tun-data-` ids in `tunnelWs.ts` a UUID and adds a test. The test failed before the change (1 of 43) and passes after it (43 of 43). VNC is only complete with this branch and the pull request together.

## Release note
Remote desktop over the WebSocket connection: typed and pasted text now arrives complete and in order, also when typing fast. VNC and proxy tunnel data is handled in order by the agent, and a tunnel ends cleanly if data cannot be delivered.

## Answers the brief asked for
- **The premise holds.** All three causes were found in the code.
- **Limit design:** a first-in first-out queue drained at 60 events a second, with 2,000 places. A move replaces the waiting move unless a button or wheel event lies between. At the bound presses are refused until the queue is empty, releases are still taken, and the viewer gets one `notice`.
- **Input during a lease renewal or an agent reconnect** was dropped silently before. It now waits in the same queue.
- **Lanes:** one per desktop session and per tunnel, at most 64 with work at the same time. Per tunnel 2,048 pieces or 32 MiB, per desktop 4,096 events plus 256 releases.
- **How a stop passes a stuck lane:** the desktop stops never queue and discard waiting input. `tunnel_close` waits at most one second for earlier data. None of them needs a worker of the shared pool.
- **Who reads the dropped answers:** nobody acts on them. `desk-input-*` matches no branch of the API's fast path. `tun-data-*` reaches a branch that acts on stop ids only. Twelve older release tags, v0.62.17 to v0.130.0-rc.1, were sampled with a text search, not every release.
- **Viewer:** changed, because the API queue is bounded. Paste Text without a control channel types 50 characters a second.

## Review
In-session reviewer subagent: no critical or high finding, five medium, seven low.
- Fixed: key codes in the agent log; two pastes mixing; a paste going on after a failed send; mouse movement filling the queue; an empty frame ending a tunnel; unlimited paste catch-up; waiting input lost at a short agent disconnect; the wedged-handler warning not repeating; a missing tunnel id not logged; a comment; the test gaps for the flood path, the byte bound, the clearing of the queue, and paste.
- Not changed: the tunnel ids in the API (held branch); showing the overflow notice (see below); `WsSessionManager.StopSession` holds the manager's lock while a session stops, on purpose according to its comment, so stopping a wedged session can briefly delay input to others.

## Checks
- `npx vitest run src/routes/desktopWs src/routes/desktopInputQueue` (apps/api): 10 files, 294 passed
- `npx vitest run contract` (apps/api): 284 files, 9466 passed, 3 skipped
- `npx vitest run` (packages/remote-desktop-ui): 68 files, 1090 passed; its typecheck passes
- `go test -race ./internal/websocket/... ./internal/remote/...`: all packages pass
- `go test -race ./internal/heartbeat`, run in three parts: 2397 passed, 14 skipped, 3 failed. The same three fail on a plain `origin/main` checkout here: `TestPrincipalClaimFromInstalledReceipt`, `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, and `TestApplyDevUpdateAutoUpdatePolicy_PreserveLeavesAutoUpdateUntouched`, which fails only when the package is split into parts
- `bash scripts/check-windows-vet.sh`: clean, matches the baseline
- `pnpm pre-pr`: 59 passed, 2 failed. One was a lint finding in a new test, fixed since. The other is the API typecheck: its source half finished without errors, its test half ran out of memory, so that half is **left to CI**. The three API test files changed here, with everything they import, typecheck without errors after the last merge

The contract, heartbeat, `internal/remote`, Windows vet and `pre-pr` runs were made before the last merge of `main`; the desktop, viewer and websocket suites were run again after it.

The lint finding was rechecked on `internal/websocket` and `internal/heartbeat`: 0 issues. CI on the pull request was not waited for.

## Seen red first
- API: 7 of 7 new route tests (same-millisecond ids for input and config, 500 events, key-up at the limit, session end, lease renewal, a disconnected agent). The queue's own unit tests were written before the code but not run red.
- Agent: 10 of the 12 lane tests. `TestBlockedLaneHoldsNothingElse` and `TestDuplicateTunnelDataDoesNotEndTheTunnel` guard behaviour that already held. All 5 cases of the worker-pool test.
- Viewer: the pacing test. The held branch's test.
- Tests added with the review fixes were not run red.

## Refused calls
None.

## Not verified
- Real typing, Paste Text and VNC on a device.
- A real reconnect of an agent during input (mocks only).
- The whole API and web unit suites, and the integration suites: left to CI.

## Decisions for the owner
1. `DesktopViewer.tsx` was off limits, so `INPUT_OVERFLOW` only reaches the viewer's console. A visible notice there is a small follow-up.
2. Input typed while the agent reconnects is delivered when it is back, instead of being dropped. A click can therefore land late. If that is not wanted, remove the `agentSocketGone` line in `createDesktopInputQueue`.
3. Paste Text over the WebSocket is slower on purpose: about 20 seconds for 1,000 characters.
4. Merge `hold/15021-tunnel-ids` once `tunnelWs.ts` is free.
5. One private note for the orchestrator: `agent/internal/remote/desktop/input_windows.go`.
