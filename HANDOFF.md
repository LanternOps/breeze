# Handoff: VNC data from a Mac arrives complete, or the session ends with a clear message

## Pull requests

| | Branch | Pull request |
|---|---|---|
| PR 1 (agent) | `fix/15164-tunnel-data-batches` | #15171, https://github.com/LanternOps/breeze/pull/15171 |
| PR 2 (server) | `fix/15164-tunnel-data-budget` | #15174, https://github.com/LanternOps/breeze/pull/15174 |

Both start from `main` and do not need each other. Neither is merged; the issue is not closed by hand.

## Premise check

It holds. `checkAgentWsMessageBudget` ran at the top of `onMessage`, before `reauthorizeCredentialGeneration` and before the `0x03` branch, and its verdict `drop` returned silently for binary frames. `isTunnelOwnedByAgent` is a lookup in memory. The new test with 5,000 small frames showed the loss on the old code: about 3,000 arrived, and the verdict to close the connection was given several times.

PR 2 could be done without editing `tunnels.ts` or `tunnelWs.ts`. The function used is `teardownDisconnectedTunnels` (`services/remoteSessionTeardown.ts`), after the reason was written on the session row. It closes the viewer's socket, releases the ownership and sends the agent a close.

## Measurements

| | Before | After |
|---|---|---|
| Messages for 1,000 pieces of 40 bytes at once | 1,000 | 1 |
| Messages for 50 MB (14,866 reads, slow sender) | 14,866 | 400 |
| Most data held in that case | one read | 1.2 MB |
| CPU for 100,000 small frames through `onMessage`, median of 7 rounds, test mocks included | 303 ms | 417 ms |

The CPU numbers were taken with limits raised so that no frame is dropped in either version. The difference is about 1 µs per frame. They were taken before the review fixes, which add one `Set` lookup per frame.

## New and old together

- **New agent, old server:** works. An old server relays any `0x03` frame up to 1,000,000 bytes; the agent sends at most 128 KiB. The old general limit (300 at once, then 60 per second) still applies there. Small updates now fit in it. A stream kept above about 7.5 MB per second for long can still lose pieces on an old server, as today, only much later. Only the new server removes that.
- **Old agent, new server:** works. Tiny pieces go through the tunnel's own lane (10,000 at once, 4,000 per second). Over it the session ends with a reason, instead of a gap.

## Lab table (to be done by hand)

Mac device, viewer on Windows or Mac, server with default settings. Run it with the new agent and, if possible, once with the old one.

| Step | Viewer | Agent log | Server log |
|---|---|---|---|
| Change to VNC and back, 8 times | full picture each time, no empty areas | one `tunnel opened` and one `tunnel closed` each time; no `disconnected` | no `Message-rate budget exceeded`, no `Closing connection`, no `is over its limit` |
| Login window, then sign in | login window complete; the desktop follows, or the viewer says that the session ended | no `failed to send tunnel data` | as above |
| Type 500 characters | all there, in order, no noticeable delay | at most one `processing command` for `tunnel_data` per tunnel in 10 s, with `moreSinceLastReport` | as above |
| 10 minutes with a moving picture | picture keeps moving, no freeze | log grows by a few lines a minute; no `binary write error` | as above; the agent stays online |
| Close the viewer while the picture moves | back to the device page | `tunnel closed` once | no `Closing connection`; the agent stays online |
| Set `AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY=50` and `AGENT_WS_TUNNEL_MESSAGE_BUDGET_REFILL_PER_SECOND=1`, restart, open VNC | message that the session ended; the exact reason in the session history | `tunnel closed` once | `is over its limit; ending it` once; the agent stays online |

## Review summary

Review run: in-session reviewer subagent, one round, both diffs. No race, deadlock or relay after a gap on one connection was found.

| Finding | Done |
|---|---|
| Important: a 256 KiB piece needs a faster uplink than 32 KiB pieces to meet the write deadline, else the agent's connection drops | piece capped at 128 KiB; the deadline of tunnel data grows with its size |
| A test did not check the bound while a send hangs; no test had a real read error | both added |
| The end was remembered only per connection | ended tunnels are remembered per process, at most 1,000; a new connection ends the tunnel again |
| An owned frame over 1 MB was left out, which is a gap | it ends the tunnel |
| Comment on when the 10 s start | corrected |
| No test that the authorization comes before the end | added |

## Checks

After the last code change; `main` was merged into both branches before the last push.

| Check | Result |
|---|---|
| **PR 1** `go test -race` `internal/tunnel`, `internal/websocket`, `internal/logging`, after the merge | pass |
| PR 1 new tunnel tests, `-race -count=20` | pass (before edits for the linter only; `-count=3` after them) |
| PR 1 log limit tests (`RepeatLimit`), `-race -count=20` | pass. The whole `internal/logging` package at count 20 did not finish and was stopped |
| PR 1 `internal/heartbeat`, `-race`, before the merge | 2,484 tests in four parts, 3 failed, see below; no data race |
| PR 1 `internal/heartbeat`, tests on tunnels, desktop streams and disconnects, after the merge | 61 passed, 1 failed (the first one below) |
| PR 1 `go vet` linux, darwin, `scripts/check-windows-vet.sh`, after the merge | pass, baseline matches |
| PR 1 `golangci-lint` | no new issues |
| PR 1 `pnpm pre-pr`, before the merge | 56 passed, 0 failed, 0 skipped |
| **PR 2** `agentWs.test.ts`, `agentWsMessageBudget.test.ts` | 2 files, 566 passed |
| PR 2 other related suites | 18 files, 319 passed |
| PR 2 all contract tests | 285 files, 9,480 passed, 3 skipped |
| PR 2 `pnpm pre-pr` | 57 passed, 1 failed: type check of `@breeze/api`, out of memory |
| PR 2 type check in parts | source half passed; the three changed test files passed on their own |

The merge into PR 2 brought only files under `agent/`, so its checks were not repeated after it.

The heartbeat tests that failed:

- `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`: 5 of 5 fail in the same way on plain `main` in the same environment.
- `TestAVendorRunThatFinishedWhileTheAgentWasDownIsDeliveredAtTheNextStart`: failed once with the parts side by side; passed 5 of 5 alone and in an earlier run of the whole package.

## Seen red

- PR 1, against the old read loop: few messages for 1,000 pieces; full piece at once; 50 MB; close while a send hangs. The log tests were seen red with the limit switched off, not against the old code.
- PR 2, against the old general lane: 9 tests of the lane and 5 tests through `onMessage`.
- Every new rule was then broken one at a time; the lists are in the pull requests. Rules not caught at first got a test: no wait for more (only on a loaded machine), wait from the last byte (likewise), a piece after the close, an ended lane forgotten.
- The contract test `processLocalState` was red until the new state was registered.

## Refused calls

None.

## Not verified

- Nothing was run on a Mac, with a real VNC server or with a real viewer.
- No integration suite was run; the whole API unit suite is left to CI.
- The type check of all other API test files is left to CI, because it ran out of memory.
- The CI of the last push of both pull requests was still running when this was written.

## Decisions for the owner

1. **One piece is at most 128 KiB, not 256 KiB.** This is inside the brief's limit and safer on slow uplinks. The queue of the websocket holds 30 pieces, so it can now hold up to 3.75 MiB (before: about 1 MiB).
2. **The text in the viewer's close frame.** The existing function always closes the viewer's socket with "Access revoked". The web viewer does not show it: it shows its own message for a session that ended. The exact reason is only in the session history. Showing it in the viewer needs a change in `tunnelWs.ts`, which was not allowed here.
3. **One lane per tunnel**, not one for all tunnels of an agent, so that a busy session cannot end another one.
4. **Files outside the list for PR 2:** `.env.example`, both compose files, the docs page and `internalEnvVars.ts` (the brief asks for the variables to be documented where the others are), and `processLocalState.registry.ts` (a contract test asks for it).
5. **At a reconnect the agent can still lose a piece.** `writePump` in `agent/internal/websocket/client.go` takes a binary frame from the queue and drops it when there is no connection or the write fails, and the tunnel goes on. This was so before and was not part of the brief. It is the next place to look if a picture breaks after a reconnect.
