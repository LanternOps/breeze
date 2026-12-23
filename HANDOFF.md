# Handoff: guarded SNMP poll and network checks (#12380, W06a)

Draft PR: #15207, https://github.com/LanternOps/breeze/pull/15207. Branch `feature/12369-learned-networks/wave-12380`, `main` merged in, nothing of `main` missing at the last push.

Nothing can send the five commands yet: no producer, no route, and their minimum agent version is a placeholder.

## Answers the brief asks for

### The most time a check can take beyond its own `timeout`

Three parts come on top of the check's own time `T`. The first column is what a healthy network costs, the second is the hard limit in the code.

| Part | Healthy | Limit |
|---|---|---|
| First proof (`Acquire`, then `Attempt`) | one proof, or nothing when a session is shared | 20 s to begin a session. Joining one whose proof is due can add 15 s before a new one begins. `Attempt` waits for a standing proof for 20 s at most |
| Holds during one run | one proof for each 5 s (HTTP, SNMP) or 15 s (others) that it lasts | 15 s + `T`/4, then the run ends as `network_changed` |
| Proof after a result that is not a good answer (`Confirm`) | one proof | 20 s |
| One repeat, only when a report disturbed a run that did not end well | the check again and a proof | the last three rows once more, and `T` |

A single proof waits 3 s for an answer and is tried twice.

So the hard limit beyond `T` is:

- without a repeat: 35 + 20 + (15 + `T`/4) + 20 = **90 s + `T`/4**
- with the repeat: 35 + 2 × (20 + 15 + `T`/4 + 20) + `T` = **145 s + 1.5 `T`**

`T` for each type, with `t` = the payload's `timeout`:

| Type | `T` | Repeat |
|---|---|---|
| `network_ping_guarded` | name lookup `t` + `count` × `t` + 2 × `t` for the TCP fallback (443, 80); `count` is 60 at most | yes |
| `network_tcp_check_guarded` | `t`, the lookup included; `t` more with `expectBanner` | yes |
| `network_http_check_guarded` | `t`, lookups and redirects included | `GET` and `HEAD` only; any other method has only the limit without a repeat |
| `network_dns_check_guarded` | `t`, the lookup of a named server included | yes |
| `snmp_poll_guarded` | lookup `t` + `limits.maxDurationMs` (default 20 s) + the last request, (`retries` + 1) × `t` | yes |

These are sums of the limits in the code, not measurements. W06b's wait for a result must be longer than this, or accept that a check on a troubled network is given up first.

### The gateway itself is down

A guarded check then says `network_changed`, never `offline`, also for a monitor whose target is that gateway. It is in the plan, the index and the PR. How the web shows it is the owner's call in W06b.

### After an agent restart

The guarded types need no entry of their own: `intake*.go`, `command_store.go` and `reconcile.go` treat every type alike. A check that was running is reported as failed and is not run again, also when the server sends it again. `TestGuardedCommandInterruptedByARestartIsNotRunAgain` covers the five types and their base types.

## Lab runs, all open

`TestLive_GuardedProbes` was written and **not run against any network**. Run as root or Administrator on a lab machine, on Windows, macOS and Linux (`CGO_ENABLED=0` on Windows and Linux, both settings on macOS).

Common to all (put your own values in; do not paste them into a report):

```bash
cd agent
export BREEZE_GUARD_LIVE=1 BREEZE_GUARD_GATEWAY=<gateway> BREEZE_GUARD_GATEWAY_MAC=<mac>
export BREEZE_GUARD_TARGET=<a host that answers> BREEZE_GUARD_URL=<page that returns 200> BREEZE_GUARD_PORT=<open port>
export BREEZE_GUARD_NAME=<name the DNS server knows> BREEZE_GUARD_SNMP_COMMUNITY=<community>
run() { go test -count=1 -v -timeout 10m -run 'TestLive_GuardedProbes' ./internal/heartbeat/; }
```

On Windows set the same variables with `$env:NAME = "value"` and run the `go test` line.

Every run prints each report, proof and hold with its time, each check with its outcome, and the last send of each kind. It fails by itself if a send began after a report and before the next good proof. Capture on **both** interfaces during every run (ICMP echo, TCP, UDP 53, UDP 161).

| # | Run | Command | Pass |
|---|---|---|---|
| 1 | Each type, normally | `run`; also once each with `BREEZE_GUARD_TYPE=ping`, `tcp`, `http`, `dns`, `snmp` | the test passes: each type twice `online` (SNMP `completed`) with `verifiedNetwork true`. The capture shows each kind from the bound source address, and ping got ICMP replies, not only the TCP fallback |
| 2 | Mismatch | `BREEZE_GUARD_GATEWAY_MAC=<another MAC> BREEZE_GUARD_EXPECT=mismatch run` | the test passes: each check `network_mismatch`, `verifiedNetwork false`. The capture shows ARP only |
| 3 | Cable moved to a second router, **slowly** (out, wait 5 s, in) and **fast** (under 1 s), for each type | `BREEZE_GUARD_TYPE=<type> BREEZE_GUARD_EXPECT=change run`, move when it says so | the test passes: it ends with `network_changed` or `network_mismatch`, no line says `offline`. On the second router the capture shows no packet of that kind |
| 4 | Move **without a link event** (change the VLAN of the switch port) while the target does not answer, for each type | `BREEZE_GUARD_TARGET=<silent address> BREEZE_GUARD_URL=http://<silent address>/ BREEZE_GUARD_NAMESERVER=<silent address> BREEZE_GUARD_TYPE=<type> BREEZE_GUARD_EXPECT=change-unreachable run` | the test passes, and no check that **ended** after the move says `offline`: compare the "ran until" time of the last `offline` line with the time of the move. The capture on the new network shows nothing with credentials (HTTP, SNMP) later than 5 s after the last good proof, and nothing else later than 15 s |
| 5 | Unreachable target, no move | as 4 with `BREEZE_GUARD_EXPECT=unreachable` | the test passes: each check `offline` (SNMP `failed` without an error code), `verifiedNetwork true` |
| 6 | A second interface with the **same range** connected | as 1 | as 1, and the capture on the second interface shows **0** packets of each kind |
| 7 | 20 checks at once | `BREEZE_GUARD_COPIES=20 run`; also with `BREEZE_GUARD_EXPECT=unreachable` as in 5 | the test passes and prints "a round of 20 checks at once took N proofs". Normal: N is 1 in the first round, and 0 or 1 in the second. Unreachable: far fewer than 20, as checks that end together share a proof; note the number |

Also worth a look in run 4 with HTTP: a request that is written directly before the move. The system repeats what is not acknowledged, and the watch over the open connection is what ends that.

## Review

Review run: in-session reviewer subagent. It read the whole diff and found eight points. All were handled:

1. An open connection could outlive the age of its proof while the system repeats a SYN or unacknowledged data. Fixed: the gateway goes on being asked while such a connection is open.
2. A name that only the system can find (no domain, or `.local`) read as offline. Now a refusal.
3. A shared session kept the name servers it began with. It now takes new leases for 5 minutes.
4. Two questions of one lookup could both keep asking a dead DNS server. A lookup now leaves a server that fails.
5. A silent first DNS server took all the time. It now gets 2 s when there is another one.
6. A port outside 1 to 65535 in a URL was not an invalid argument. Now it is.
7. The plan said that UDP sockets close on a report. They only stop sending; the plan now says so.
8. Test gaps: added tests for a report between two redirect hops, a panic beside another lease, and the watch. Open: no automatic test joins the real `Acquire` with the real handlers; only the live test does.

## Checks

| Check | Result |
|---|---|
| `go test -race` over `netguard`, `discovery`, `snmppoll`, `remote/tools` | pass |
| `go test -race` over `heartbeat` (in 4 parts) | 2 failures, both also on plain `main`: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt` |
| The same packages and `netbind` with `CGO_ENABLED=0`, without `-race` | the same 2 failures, everything else passes |
| `TestHandlerRegistryCompleteness`, `TestHandlerRegistryNoExtraEntries` | pass |
| `CGO_ENABLED=0 go vet ./...` for Linux and for macOS (arm64) | clean |
| `bash scripts/check-windows-vet.sh` | clean, matches its baseline |
| `go test ./cmd/breeze-backup/ -run TestQEMUGate` | pass |
| `golangci-lint run --new-from-rev=origin/main` over the touched packages | 0 issues |
| `npx vitest run contract` in `apps/api` | 285 files. 281 passed at once; the other 4 failed only because a package that is new on `main` was not installed yet, and pass after `pnpm install` |
| Those 4 files and the server suites of this PR, with a longer test timeout | 11 files, 443 tests, all pass |
| `pnpm pre-pr` | 57 passed, 1 failed: the typecheck of `@breeze/api` was killed for lack of memory, so the whole package is **not** verified here and left to CI |
| `tsc` over only the six server files of this PR | clean |

After the last test commits, `go test -race` over `netguard`, `discovery` and the guard, check and registry tests of `heartbeat`, the vets for Windows and macOS over these packages, and `golangci-lint` over `netguard` and `heartbeat` ran again: all pass. The full `heartbeat` run is from before the last three test-only commits and one lint fix.

`partnerTrust.test.ts` has one test that exceeds the default 5 s limit on the machine used, with and without this change. It passes with a longer limit.

The two ECH dial tests in `agentapp` were not run: this PR does not touch that package.

## Seen red

Each line is one change in a copy of the tree that takes a guard out; at least one test failed for each. Four stayed green at first (`Confirm` without a limit, no last look at a write, HTTP connections stay open, a silent name server) and got a test of their own.

Sessions and results (`netguard`): a start is not shared · a session is shared whatever its MAC · joining asks for no proof · every caller gets the names of the first one · the caller's context starts the session · an idle session stays · a start without a limit · a panic while starting · sending after `Release` · a session is shared for ever · `Confirm` of a good answer asks nothing · `Confirm` of a failure takes the old proof · `Confirm` without a limit · a proof already under way counts as a new one · a run is never disturbed · the clock runs on while the guard holds a probe · held for ever

Connections (`netguard`): a report leaves the connection open · the connection outlives its context · a write asks for no proof · no last look at a write · a request goes out on an older proof · a panic in a connection · an unbindable socket is the target's fault · no watch over an open connection · no watch over a waiting connect · a late proof cuts nothing · the watch goes on after a report · the watch outlives the connection

Lookups (`netguard`): a hold counts as the server's time · a lookup outlives its context · a failing server is asked again · a server in turn for each question · a silent server takes all the time

Handlers (`heartbeat`): no `Confirm` · every outcome counts as answered · lost SNMP rows count as answered · no repeat · a disturbed outcome counts · a `POST` is repeated · the binding's failure is the target's · sockets still open while confirming · a panic in a check · no `Release` · a bad payload acquires a session · the URL in a refusal · any port in a URL · no `verifiedNetwork` in a failed result · an IPv6 address passes · a loopback target passes · no DNS server is the target's fault · a name only the system can resolve is `offline` · an HTTP request over the TCP check's dialer · HTTP connections stay open · a panic while dialing · only the first address of a name · the SNMP poll runs by the wall clock

SNMP and ping (`discovery`, `snmppoll`): a ping outlives its context · the poll is not bound · `Bind` is not applied · `Clock` is not used

Also seen red, then taken out: a direct `net.Dial` in a guarded handler (`TestNoSocketOpensOutsideTheSeam`), a guarded handler that uses the unguarded opener (`TestGuardedChecksNeverUseTheSystemsNet`), and the server lists without the five types.

## Refused calls

None. The PR and both comments were created on the first try.

## Not verified

- Every lab run above, on every system. Nothing was sent to a real gateway.
- Windows and macOS: only vetted and compiled here. The Windows CI job runs `netguard`, `netbind` and `discovery`.
- Whether a check of one of the device's own addresses works through a bound socket on Windows and macOS. On Linux it does.
- The typecheck of the whole `@breeze/api` package (out of memory).
- The result of CI on the PR.
- The whole API and web unit suites and the integration suites were left to CI.

## Decisions for the owner

1. **Names that DNS on the bound interface does not know.** Without a domain or in `.local`: a refusal, because the system may find them by other means. Any other unknown name: `offline`, like the base check. A name that only the DNS server of another interface (a VPN) knows is therefore `offline`.
2. **A session is shared for 5 minutes at most**, although it is not over. Nothing watches the name servers of an interface, so a new session is what reads them again. It costs one proof every 5 minutes.
3. **What cannot be reached through the binding** (IPv6 only, loopback, no DNS server) uses `network_changed`, with the reason in the text, because the contract has no other code. W06b may want its own sentence for these.
4. **An SNMP poll that completed but lost rows on the way** is confirmed, and repeated if disturbed, like a failed one.
5. **`GUARDED_PROBES_MIN_AGENT_VERSION` stays `999.0.0`** until W06b sets the release.
6. **The REST result route has its own list of types** whose handler it calls (`REGISTRY_DISPATCHED_COMMAND_TYPES`). `snmp_poll` is in it, `snmp_poll_guarded` is not, because how a result is read is W06b.
