# Handoff, round 2: guarded SNMP poll and network checks (#12380, W06a)

Draft PR: #15207, https://github.com/LanternOps/breeze/pull/15207. Branch `feature/12369-learned-networks/wave-12380`, `main` merged in once at the end.

All five points are done. No lab run was made; the lab table below is open.

## What was done

### 1. The age of an open connection

- The limit counts from the last good proof. The connection is closed 100 ms before that proof is 5 s old (HTTP) or 15 s old (TCP check, DNS over TCP). It does not matter how old the proof was when the connection opened or wrote, or whether a newer try failed.
- The connect and each write ask for a proof of at most the limit minus 2 s (`age - proofLead`). The watch renews from the same age.
- A connect is watched when it may last longer than its proof allows, so the SYN has the same limit.
- `TestOpenConnection_IsClosedBeforeItsProofIsTooOld` measures from the proof, on a simulated clock: a fresh proof, one just under the limit that another check left, and one exactly at the age a write accepts. The gateway is silent from then on. `TestOpenConnection_StaysOpenWhileTheGatewayAnswers` shows that a gateway that takes 0.6 s cuts nothing.

### 2. Keep-alives, and connections that only read

- `KeepAlive: -1` for every guarded TCP connection. `TestDialers_SendNoKeepAlives` reads the socket option on a real loopback socket. It ran on Linux here. The Windows CI job runs this package; for macOS it depends on the CI job there.
- On an idle connection the system can still answer a segment of the other side. The watch therefore starts with the connection, not with the first write, and a banner check is cut like any other.

### 3. Name servers the interface cannot reach

- When the servers come from the fallback and none gives a usable answer, the check is a refusal. One test for each of: ping, TCP, HTTP, SNMP by name, a DNS check without a named server, and a named server given by name.
- With the interface's own servers it stays `offline`. Before that counts, the servers are read once more. If they are others now, the run counts as disturbed: one repeat with the new servers, then a refusal. This also holds for a refusal whose reason is the DNS servers.
- Found on the way and fixed: an HTTP check could end at its deadline before a dial under way had reported that the guard cannot tell. The check now waits for that dial, which ends with the check's context.

### 4. A datagram that waits in the system

- `CredentialDatagramAge` = 2 s: `CredentialProofAge` minus the 3 s for which Linux asks for a hardware address (3 tries, 1 s apart). It is used in the one function that the poll and the guarded scan share. The comment says that macOS and Windows were not measured.
- When the gateway takes longer than that age allows to answer, a new proof would not help. The check, or the scan, then ends as `network_changed`.
- The plan is corrected: the system repeats no datagram, but it can hold one back.

**Proofs, counted** with real loopback SNMP agents that answer after 100 ms, and a stand-in for the proof that costs no time. These are renewals during the run; the first proof is not in them.

| Run | Duration | Proofs at 5 s (before) | Proofs at 2 s (now) |
|---|---|---|---|
| Poll of 50 single values (one request) | 0.1 s | 0 | 0 |
| Poll of 50 walks of 20 rows each (150 requests) | 15 s | 2 | 7 |
| Scan, 20 SNMP hosts, one credential, nothing else in the range | 0.1 s | 0 | 0 |
| Scan, 20 SNMP hosts, two credentials, the second one right | 4 s | 0 | 2 |
| Scan, 20 SNMP hosts and 230 silent addresses, one credential | 16 s | 2 | 7 |
| The same with two credentials | 32 s | 5 | 15 |

On Windows a proof takes about half a second, so the last row costs about 5 s more there. That is an estimate from the 0.5 s, not a measurement. The count was a throwaway test and is not in the PR.

**Is the hardware address there before the first datagram? A way to know, not built:**

- Target behind the gateway: the next hop is the gateway, and the proof has just had its answer. What is left is to check that the system's own entry for it is complete.
- Target on the same network: send a packet without credentials to it first (an ICMP echo, or an empty UDP datagram to a closed port). That makes the system ask for the address. Then read the system's neighbour table until the entry is complete, for 3 s at most, and only then send the SNMP datagram. The agent already reads that table on all three systems (`networkcontext.Reader`, `Neighbors`).
- What it does not solve: an entry can go stale between the look and the send. The 2 s would stay as the backstop.

### 5. Small things

- `Attempt` uses the proof it was given and no longer reads a shared value that can be empty between two tries. `lost()` has a proper text when the session is not over.
- `Acquire` waits 20 s at most for sessions that exist (`joinLimit`).
- The plan names the one reset at the close, and says that 20 checks take one proof only when all get a good answer.
- The new tests were searched for real time. Those that measured it now use a simulated clock, wait for an event, or have a limit of a minute that only a hang reaches. Left in real time: a few tests in `heartbeat` that must let a check of 1 to 3 s run out.

## The most time a check can take beyond its own `timeout`

| Part | Healthy | Limit |
|---|---|---|
| Join a session that exists | nothing, or one proof | 20 s, for all sessions tried |
| Begin a session | one proof | 20 s |
| Proof before a run (`Attempt`) | nothing | 20 s |
| Holds during a run | one proof for each 2 s (SNMP), 3 s (HTTP) or 13 to 15 s (others) that it lasts | 15 s + `T`/4, then `network_changed` |
| DNS servers read again, only after a run that asked them and did not end well | well under 1 s | 6 s |
| Proof after a result that is not a good answer (`Confirm`) | one proof | 20 s |
| One repeat of a disturbed run | the run again and a proof | the last four rows once more, and `T` |

A single proof waits 3 s for an answer and is tried twice. The hard limit beyond `T` is:

- without a repeat: 40 + 20 + (15 + `T`/4) + 6 + 20 = **101 s + `T`/4**
- with the repeat: 40 + 2 × (20 + 15 + `T`/4 + 6 + 20) + `T` = **162 s + 1.5 `T`**

`T` for each type, with `t` = the payload's `timeout`:

| Type | `T` | Repeat |
|---|---|---|
| `network_ping_guarded` | name lookup `t` + `count` × `t` + 2 × `t` for the TCP fallback (443, 80); `count` is 60 at most | yes |
| `network_tcp_check_guarded` | `t`, the lookup included; `t` more with `expectBanner` | yes |
| `network_http_check_guarded` | `t`, lookups and redirects included | `GET` and `HEAD` only; any other method has only the limit without a repeat |
| `network_dns_check_guarded` | `t`, the lookup of a named server included | yes |
| `snmp_poll_guarded` | lookup `t` + `limits.maxDurationMs` (default 20 s) + the last request, (`retries` + 1) × `t` | yes |

These are sums of the limits in the code, not measurements. W06b's wait for a result must be longer than this, or accept that a check on a troubled network is given up first.

## Lab runs, all open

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
| 4 | Move **without a link event** (change the VLAN of the switch port) while the target does not answer, for each type | `BREEZE_GUARD_TARGET=<silent address> BREEZE_GUARD_URL=http://<silent address>/ BREEZE_GUARD_NAMESERVER=<silent address> BREEZE_GUARD_TYPE=<type> BREEZE_GUARD_EXPECT=change-unreachable run` | the test passes, and no check that **ended** after the move says `offline`: compare the "ran until" time of the last `offline` line with the time of the move. The capture on the new network shows nothing with credentials (HTTP, SNMP) later than 5 s after the last good proof and nothing else later than 15 s. Exceptions: the one reset that closes a connection after a report, and on Linux a ping or DNS question that waited for a hardware address (up to 3 s more) |
| 5 | Unreachable target, no move | as 4 with `BREEZE_GUARD_EXPECT=unreachable` | the test passes: each check `offline` (SNMP `failed` without an error code), `verifiedNetwork true` |
| 6 | A second interface with the **same range** connected | as 1 | as 1, and the capture on the second interface shows **0** packets of each kind |
| 7 | 20 checks at once | `BREEZE_GUARD_COPIES=20 run`; also with `BREEZE_GUARD_EXPECT=unreachable` as in 5 | the test passes and prints "a round of 20 checks at once took N proofs". Normal: N is 1 in the first round, and 0 or 1 in the second; a check that lasts gets more, because open connections and SNMP renew the proof. Unreachable: far fewer than 20, as checks that end together share a proof; note the number |
| 8 | TCP check with `expectBanner` and a timeout of 60 s against a service that accepts and says nothing; change the VLAN of the port **without a link event** 5 s after the start | `BREEZE_GUARD_BANNER=never BREEZE_GUARD_TIMEOUT=60 BREEZE_GUARD_PORT=<port> BREEZE_GUARD_TYPE=tcp BREEZE_GUARD_EXPECT=change-unreachable run` | the test passes: the run ends with `network_changed` or `network_mismatch`. The capture on the new network shows nothing of this connection later than 15 s after the last good proof. The capture on the old one shows no keep-alive |
| 9 | A computer with a VPN whose resolver is the only one: the system names no DNS server for the bound interface, and that interface does not reach the resolver | `BREEZE_GUARD_TARGET=<a name> BREEZE_GUARD_URL=http://<a name>/ BREEZE_GUARD_EXPECT=refused run` | the test passes: every type is refused with `network_changed`, no line says `offline`, `verifiedNetwork false` |
| 10 | SNMP poll of an address on the same network that nobody has; change the VLAN without a link event; on the new network a computer takes this address 1 to 3 s after the move | `BREEZE_GUARD_TARGET=<free address> BREEZE_GUARD_TYPE=snmp BREEZE_GUARD_EXPECT=change-unreachable run` | the capture on that computer shows no packet with the community later than 5 s after the last good proof. Run it on all three systems: for macOS and Windows this is the measurement that is missing |
| 11 | One normal guarded scan, because it shares the SNMP change | `go test -count=1 -v -timeout 30m -run 'TestLive_GuardedScan' ./internal/discovery/` with the inputs named at the top of `guarded_live_test.go` | as in the scan's own lab runs: the hosts are found, SNMP answers included, and there is no `network_changed` |

## Review

Review run: in-session reviewer subagent. It read this round's changes, up to the commit before the last fix, and ran nothing. One medium and four low findings:

1. A refusal over DNS servers did not read them again, so a shared session could go on refusing for up to 5 minutes. Fixed, with a test.
2. A comment on the holds still named 5 s. Corrected; the consequence is decision 3 below.
3. The text "no DNS server answered" was wrong for a server that answers with a failure. It now says "no usable answer".
4. The wait for an HTTP dial had only a test that depended on timing. It has one that does not.
5. A 1 s limit in a test was tight for a slow runner. It is 2 s now.

## Checks

On the merged state:

| Check | Result |
|---|---|
| `go test -race` over `netguard`, `discovery`, `snmppoll`, `remote/tools` | pass |
| `go test -race` over `heartbeat` (in 4 parts) | 2 failures, both also on plain `main`: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt` |
| The same packages and `netbind` with `CGO_ENABLED=0`, without `-race` | the same 2 failures, everything else passes |
| `CGO_ENABLED=0 go vet ./...` for Linux and for macOS (arm64) | clean |
| `bash scripts/check-windows-vet.sh` | clean, matches its baseline |
| `go test ./cmd/breeze-backup/ -run TestQEMUGate` | pass |
| `golangci-lint run --new-from-rev=origin/main` over the touched packages | 0 issues |
| Server suites for the lists this PR changes, with a longer test timeout | 18 files, 355 tests, all pass |

Run before the last merge of `main`, and not again; no server file of this PR has changed since:

| Check | Result |
|---|---|
| `npx vitest run contract` in `apps/api` | all 285 files pass; 4 of them needed a `pnpm install` first |
| `pnpm pre-pr` | 57 passed, 1 failed: the typecheck of `@breeze/api` was killed for lack of memory, so the whole package is **not** verified here and left to CI |
| `tsc` over only the six server files of this PR | clean |

A plain `go vet ./...` for Windows reports the known baseline findings, none in the packages of this PR; the script above compares them.

## Seen red

Each line is one change in a copy of the tree that takes a guard out; at least one test failed for each. Those of round 1 ran again.

Sessions and results (`netguard`): a start is not shared · a session is shared whatever its MAC · joining asks for no proof · every caller gets the names of the first one · the caller's context starts the session · an idle session stays · a start without a limit · a panic while starting · sending after `Release` · a session is shared for ever · `Confirm` of a good answer asks nothing · `Confirm` of a failure takes the old proof · `Confirm` without a limit · the wait on existing sessions without a limit · a proof already under way counts as a new one · a run is never disturbed · the clock runs on while the guard holds a probe · held for ever

Connections (`netguard`): a report leaves the connection open · the connection outlives its context · a write asks for no proof · no last look at a write · a request goes out on an older proof · a panic in a connection · an unbindable socket is the target's fault · the limit counts from the start of the watch · no cut at the limit · the watch does not renew the proof · it renews at the limit only · a write on a proof just under the limit · a connect on such a proof, for a request and for a TCP check · no watch over a waiting connect · the watch goes on after a report · the watch outlives the connection · what the watch finds is the target's fault · keep-alives are on · a failed try hides the age of the last good proof

Proofs (`netguard`, `discovery`): a gateway that answers too slowly is asked for ever · it is the target's fault · a scan goes on with it · an SNMP datagram on a proof of 5 seconds · the wait of Linux for a hardware address is not taken off · the text of a session that is not over

Lookups (`netguard`): a hold counts as the server's time · a lookup outlives its context · a failing server is asked again · a server in turn for each question · a silent server takes all the time · servers of no interface count as the interface's own · a failure code counts as an answer · an answer over TCP does not count · the next run asks the old servers · an empty read is kept · each check reads the servers by itself · a read that began earlier is shared · the order of the servers counts

Handlers (`heartbeat`): no `Confirm` · every outcome counts as answered · lost SNMP rows count as answered · no repeat · a disturbed outcome counts · a `POST` is repeated · the binding's failure is the target's · sockets still open while confirming · a panic in a check · no `Release` · a bad payload acquires a session · the URL in a refusal · any port in a URL · no `verifiedNetwork` in a failed result · an IPv6 address passes · a loopback target passes · no DNS server is the target's fault · a name only the system can resolve is `offline` · an HTTP request over the TCP check's dialer · HTTP connections stay open · a panic while dialing · only the first address of a name · the SNMP poll runs by the wall clock · silence of servers of no interface is `offline` · silence of the interface's own is a refusal · a DNS check does not look at who answered · a report during the silence · servers that moved are ignored · they are read after a good answer as well · a refusal over DNS servers does not read them again · that they cannot be read is ignored · the HTTP client does not wait for a dial under way

SNMP and ping (`discovery`, `snmppoll`): a ping outlives its context · the poll is not bound · `Bind` is not applied · `Clock` is not used

Also seen red, then taken out: a direct `net.Dial` in a guarded handler (`TestNoSocketOpensOutsideTheSeam`), a guarded handler that uses the unguarded opener (`TestGuardedChecksNeverUseTheSystemsNet`), and the server lists without the five types.

## Not verified

- Every lab run above, on every system. Nothing was sent to a real gateway.
- Windows and macOS: only vetted and compiled here.
- For how long macOS and Windows hold a datagram back.
- Whether a check of one of the device's own addresses works through a bound socket on Windows and macOS. On Linux it does.
- The typecheck of the whole `@breeze/api` package (out of memory here), the whole API and web unit suites and the integration suites: left to CI. This round changes no server file.
- The result of CI on the PR.

## Decisions for the owner

New in this round, each taken the careful way:

1. **A server of no interface that answers with a failure** (SERVFAIL, REFUSED) counts like silence: a refusal. "No such name" counts as an answer, so it is `offline`.
2. **A ping or a DNS question can also wait in the system** for up to 3 s on Linux, so it can leave up to 18 s after its proof. They carry no credentials, so their limit stays 15 s at the write.
3. **A slow gateway.** One that takes about 1.9 s or more to answer makes every SNMP poll a refusal. At 1 s to 1.9 s a long poll can use up its holds and is refused as well. A higher allowance would lengthen the limits above.

From round 1, still open:

4. **Names that the interface's own DNS servers do not know.** Without a domain or in `.local`: a refusal. Any other: `offline`, also when only a VPN's server knows it.
5. **A session is shared for 5 minutes at most.** The DNS servers are now also read after a failed check, so this matters less.
6. **What cannot be reached through the binding** (IPv6 only, loopback, no DNS server) uses `network_changed`, with the reason in the text. W06b may want its own sentence for these.
7. **An SNMP poll that completed but lost rows on the way** is confirmed, and repeated if disturbed, like a failed one.
8. **`GUARDED_PROBES_MIN_AGENT_VERSION` stays `999.0.0`** until W06b sets the release.
9. **The REST result route has its own list of types** (`REGISTRY_DISPATCHED_COMMAND_TYPES`). `snmp_poll` is in it, `snmp_poll_guarded` is not, because how a result is read is W06b.
