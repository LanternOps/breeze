# Handoff, round 2: VNC data from a Mac arrives complete, or the session ends with a clear message

| | Branch | Pull request |
|---|---|---|
| PR 1 (agent) | `fix/15164-tunnel-data-batches` | #15171, https://github.com/LanternOps/breeze/pull/15171 |
| PR 2 (server) | `fix/15164-tunnel-data-budget` | #15174, https://github.com/LanternOps/breeze/pull/15174 |

Both have `main` merged in at the end, in more than one merge commit, because `main` moved during the last checks. Neither is merged, and the issue is not closed by hand. PR 2 comes first.

## Agent

### A1. Ping, text and the size of a piece: done

- **Ping.** It has its own goroutine (`pingPump` in `agent/internal/websocket/write_pump.go`) and uses `WriteControl`.
- **What gorilla v1.5.3 does** (`conn.go`): the client's write buffer is 4 KiB. `messageWriter.Write` calls `flushFrame` each time it is full, and `Conn.write` takes and gives back the lock `c.mu` for each fragment. `WriteControl` waits for that same lock, with its own deadline. A waiting goroutine gets the lock as soon as it is given back, so a ping waits for one fragment: 64 ms at 512 kbit/s. `WriteControl` does not touch the field that holds the deadline of data messages.
- **One writer.** Everything else is written by `writePump` alone. The one other `WriteControl` is the close frame at Stop, as before.
- **New condition.** The pings end when the write pump ends. Otherwise they would keep a connection open on which nothing goes out any more.
- **Order.** Text, results and reconcile frames go first. After 16 of them in a row one binary frame goes, if one waits. So binary data cannot starve: at least one of 17 messages is binary while any waits, and each text message is bounded in size and by its write deadline.
- **Size.** 64 KiB. It is the largest of the three where text waits less than before, on average and at most.

The real pumps ran over a throttled `net.Conn`, uplink always full, 280 s, 40 connections for each row, one text message every 1.5 s. "Before" is the pump of `main`.

| Uplink | Pump | Piece | Connections cut | Wait of a text message, average / most |
|---|---|---|---|---|
| 512 kbit/s | before | 32 KiB | 1 of 40 | 0.89 s / 7.69 s |
| 512 kbit/s | before | 128 KiB | 16 of 40 | 30.65 s / 141.02 s |
| 512 kbit/s | now | 32 KiB | 0 of 40 | 0.26 s / 0.53 s |
| 512 kbit/s | **now** | **64 KiB** | **0 of 40** | **0.52 s / 1.05 s** |
| 512 kbit/s | now | 128 KiB | 0 of 40 | 1.04 s / 2.08 s |
| 1 Mbit/s | before | 32 KiB | 0 of 40 | 0.42 s / 4.72 s |
| 1 Mbit/s | before | 128 KiB | 4 of 40 | 3.60 s / 25.38 s |
| 1 Mbit/s | now | 32 KiB | 0 of 40 | 0.14 s / 0.27 s |
| 1 Mbit/s | **now** | **64 KiB** | **0 of 40** | **0.27 s / 0.54 s** |
| 1 Mbit/s | now | 128 KiB | 0 of 40 | 0.51 s / 1.08 s |

The rows for "before, 128 KiB" show the same fault as the review. Their waits are longer here, because the text messages come at a fixed pace and pile up. The throttled connection has no send buffer of its own. The buffers of a real system come on top of these waits, for the old and the new pump alike.

The short version is `TestAPingDoesNotWaitForALargeMessage`: a throttled `net.Conn`, a read deadline of 3 s, and a message that takes 4 s.

### A2. The close goes out after the last data: done

- The agent counts the pieces of each tunnel that are queued, wait for room, or are being written. `SendResult` holds a `tun-closed-…` result while that count is above zero. When the last piece is done, the result goes into the ordinary result channel.
- **From there nothing is new:** the resend record is made when `SendResult` is called, as before. Without a connection, or when the write fails, the result goes to the outbox. If the channel is full at that moment, it goes to the outbox as well.
- **At Stop** the results that are still held go to the outbox together with those in the channel, once each.
- A tunnel without data on its way is not held at all.

### A3. A lost piece ends its tunnel: done

`writeBinary` calls the existing `endTunnel` with "the connection to the server was lost". The rest of that tunnel's queue is not sent, and new data for it is refused. Desktop pictures are dropped as before. The change is well under 60 lines.

It covers what the agent can see: no connection, or a failed write. See the first decision below.

### A4. Tests: done

All six lines now have a test that fails without them; the table is in the pull request. The test of the read error waits for a read that ends after the close.

### A5. Recover: done

Both goroutines use `observability.Recoverer`. After a panic in the reader, what it had read goes out, and the tunnel ends with "the relay of the tunnel failed". The sender always gets an answer from the reader. A panic in the sender closes the connection to the target, which ends the reader.

### A6. Text of the pull request: done

It says that the server half has to be there first, and why. No pace for old servers was built.

## Server

### B1. Held data: done

`EARLY_FRAME_OVERHEAD_BYTES` = 256 is counted for each piece, in the limit of the tunnel, the device and the process, and given back with it. The tests use 1-byte pieces for each limit and check for zero after attach, release and end. The 4 KiB that each tunnel may always hold count it as well.

### B2. A total per connection: done

Twice one lane, derived, for messages and bytes, burst and refill. The tunnel whose piece does not fit ends.

### B3. The mark after the credential check: done

`rememberTunnelOverLimit` is called in `endTunnelOverBudget`, which runs after `reauthorizeCredentialGeneration`. That the tunnel ended on this socket stays with the socket.

### B4. A row that stays open: done, `endTunnelThenRelease` fits

`endTunnelWithoutViewer` in `tunnelRelayState.ts` uses it while no viewer is attached. When the row cannot be written, the sweep tries again with the same reason. An attached viewer is closed at once, by the same path as before. `tunnelWs.ts` is not changed.

### B5. Values of the variables: done

0, a negative number, a fraction below 1 and anything unreadable give the default, for these four only.

### B6. The reason and a closed row: done

A test compares the whole condition of the update. It fails without `FIRST_VERDICT_ONLY`.

### B7. Network proxy: confirmed and taken out

`tunnels.ts` sends no `tunnel_open` for a proxy session, so no `0x03` frame ever comes from one. The words are gone from the docs page, the comments, the release note sentences and both pull requests.

## New and old together

- **New agent, server without PR 2:** tunnel data counts in the general limit of 300 messages at once and 60 a second. A steady stream of small pieces still loses data there. So the server comes first.
- **Old agent, new server:** works. Tiny pieces go through the tunnel's own lane. Over it the session ends with a reason.

## Lab table (to be done by hand)

Mac device, viewer on Windows or Mac, server with default settings and PR 2. Run it with the new agent and, if possible, once with the old one.

| Step | Viewer | Agent log | Server log |
|---|---|---|---|
| Change to VNC and back, 8 times | full picture each time, no empty areas | one `tunnel opened` and one `tunnel closed` each time; no `disconnected` | no `Message-rate budget exceeded`, no `Closing connection`, no `is over its limit` |
| Login window, then sign in | login window complete; the desktop follows, or the viewer says that the session ended | no `failed to send tunnel data` | as above |
| Type 500 characters | all there, in order, no noticeable delay | at most one `processing command` for `tunnel_data` per tunnel in 10 s, with `moreSinceLastReport` | as above |
| 10 minutes with a moving picture | picture keeps moving, no freeze | log grows by a few lines a minute; no `binary write error` | as above; the agent stays online |
| **Uplink limited to 1 Mbit/s, moving picture for 10 minutes** | picture is slow but whole | no `disconnected`, no `read error`, no `binary write error` | the agent stays online the whole time; a command sent meanwhile is answered |
| Close the viewer while the picture moves | back to the device page | `tunnel closed` once | no `Closing connection`; the agent stays online |
| Cut the network of the Mac for 10 s while the picture moves, then restore it | message that the session ended, or a whole picture | if a piece failed: `ending a tunnel: data could not be delivered` once | `closed by agent: tunnel data could not be delivered` in the first case |
| Two VNC sessions to the same Mac | both whole | nothing new | no `is over its limit` |
| Set `AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY=50` and `AGENT_WS_TUNNEL_MESSAGE_BUDGET_REFILL_PER_SECOND=1`, restart, open VNC | message that the session ended; the exact reason in the session history | `tunnel closed` once | `is over its limit; ending it` once; the agent stays online |

## Review summary

Review run: in-session reviewer subagent, one round, the changes of this round on both branches. No deadlock, leak or lost data on the normal paths was found.

| Finding | Done |
|---|---|
| The close of a tunnel that ends while the client stops was only logged | it goes to the outbox, with a test |
| A viewer that attaches in the moment in which a tunnel over its limit ends reads the reason for early data | left; see the decisions |
| Third finding | one private note for the orchestrator: `apps/api/src/routes/agentWs.ts` |

## Checks

Agent:

- `go test -race` for `internal/websocket` and `internal/tunnel`: pass. `internal/tunnel` with `-count=20` and the new pump tests with `-count=10`: pass
- `go test -race` for `internal/heartbeat`: 2,486 tests in four parts, 2 failed: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`. Both fail in the same way on plain `main` in the same environment
- `go vet` for linux, darwin and windows (`scripts/check-windows-vet.sh`): pass
- `pnpm pre-pr` with `golangci-lint`: 56 passed, 0 failed, 0 skipped

Server:

- `agentWs`, tunnel, budget, relay state, teardown and environment variable tests: 21 files, 914 passed
- All contract tests: 285 files, 9,480 passed, 3 skipped
- Type check: the source and the five changed test files pass
- `pnpm pre-pr`: 57 passed, 1 failed, 0 skipped. The failed one is the type check of all API test files (`tsconfig.tests.json`), which ran out of memory here. The source and the five changed test files pass a type check of their own

After the full runs, two changes followed on the agent branch: two calls of `SetReadDeadline` got an explicit `_ =` for the linter, and `main` was merged again, which brought only viewer and docs files. The websocket and tunnel packages ran again after the first.

## Seen red

Each new line was broken once, 26 on the agent and 26 on the server, and a test failed each time. The tables are in the pull requests. The old way of sending the ping (through the same queue as the data) fails the short test.

## Refused calls

None. No GitHub call was refused.

## Not verified

- Nothing was run on a Mac, with a real VNC server or with a real viewer.
- The slow uplink was simulated in a test, not on a network.
- No integration suite was run; the whole API unit suite is left to CI.
- The type check of the API test files that were not changed here is left to CI, because it ran out of memory.
- The CI of the last push of both pull requests was still running when this was written.

## Decisions for the owner

1. **A piece that the system had taken when the connection broke.** For the agent it counts as written, so its tunnel goes on after a reconnect, as before this pull request. The safe way would be to end every tunnel that sent data on the lost connection. That ends more sessions at a short break, so it was not done without a decision.
2. **The viewer's text.** It still shows its own message for a session that ended, and in the rare case above the reason for early data. Both need a change in `tunnelWs.ts`.
3. **64 KiB instead of 128 KiB** costs twice as many messages: 800 instead of 400 for 50 MB. That is far below the server's new limit.
4. **Files outside the first list for PR 2:** `tunnelRelayState.ts` and its test (B1, B4), and one number in `tunnelWs.test.ts`, which checks the count of held data.
