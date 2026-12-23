# Handoff, round 3: #12374, W02c agent guarded network scan

- PR: #15118, https://github.com/LanternOps/breeze/pull/15118 (draft; the owner's seat takes it out of draft after the lab runs)
- Branch: `feature/12369-learned-networks/wave-12374`, base `main`
- Nothing can send the new command: `GUARDED_DISCOVERY_MIN_AGENT_VERSION` is still `999.0.0` and was not touched.

## Round 3, point by point

**The cause is confirmed in the code.** A report only asked for a recheck; until that had read the tables, `AwaitProof` looked at nothing but the age of the last proof.

1. **A report stops all sending at once.** A proof carries the count of reports from before it began. `AwaitProof`, `Reprove` and `Binding.MaySend` accept it only while the count is the same. After a report a sender waits for a recheck that knew of it, and then for a new proof. A proof during which a report comes in does not count. Another MAC, no answer (twice) and a lost link end the session as before.
2. **As early as the system allows.** `networkcontext.WatchReports` counts in an atomic number: on Windows inside the callback (a test shows that it does not allocate), on Linux and macOS right after the read. Senders compare without a lock. `WatchChanges` behaves as before for its other caller. **Added on Linux:** the last look also reads the kernel's own count of link changes (one read of an open file), because the kernel can send its message about a lost link late.
3. **No loop on macOS.** Messages with `RTF_LLINFO` or `RTF_WASCLONED` are no report, and neither are lookups and their failures (`RTM_GET`, `RTM_GET2`, `RTM_MISS`, `RTM_LOSING`, `RTM_RESOLVE`, `RTM_LOCK`). Everything else counts, and so does what cannot be read; that no longer ends the watcher of the guard. Neighbour messages still ask for a recheck, so another MAC in the table is found. The check has no build tag and is tested on every system. A /24 with a neighbour message for each address and each proof needs no more proofs than without. The guard's routing socket has a larger buffer, because a sweep makes many messages at once.
4. **A network that does not settle.** 15 s without a moment to send in ends the session with "the network does not settle". The 15 s begin when a sender has to wait.
5. **Between the check and the packet:** the list is below.
6. **Requests under way.** A report closes a waiting connect at once; it is tried again after the next proof, for the time that is left of its timeout, so that a report of another interface does not make a port look closed. Every connect ends with one reset and never with a FIN, which the system would repeat. An SNMP repeat waits for a new proof; DNS over TCP is closed like a connect.
7. **The live test** prints reports, holds, last sends and the end in UTC with milliseconds, fails on a late send, and takes `BREEZE_GUARD_COPIES`. It was run once here on virtual interfaces, in a copy with only the attachment list replaced: normal, `change`, and `change-snmp` with 3 copies.
8. **Tests.** `TestReport_NothingIsSentAfterAMove`: ten sessions, a proof 1 s old, link down and up between the report and the read, for Linux, Windows and macOS each, also with a read of 2 s. It runs on the simulated clock with the same gate that every probe uses; that ping, connect, ARP, SNMP and name lookup each ask this gate directly before their write is shown in `TestBoundProbes_ReportBetweenTheProofAndTheWriteHoldsIt` and `TestBinding_ReportBeforeAQuestionHoldsIt`. `TestNetns` moves the cable of a virtual interface to another router 50 times while SNMP and connects run, and then 50 times with the reports alone, as on Windows and macOS: 0 packets on the other side. **Smallest gap between the links: about 5 ms** in a quiet run (2.6 ms measured on an overloaded machine) with the link count, and about 20 ms by choice with the reports alone.
9. **Plan and spec** have the rule and what is left.

### What the gap means

Measured on virtual interfaces with connects and SNMP requests in a tight loop, which is much more than a scan sends:

- With the kernel's link count (Linux as shipped): nothing in 60 moves with 1 to 3 ms, nor in 300 with 3 to 10 ms on an oversubscribed machine. With gaps of 0.05 to 0.4 ms a packet can still get out, from a thread that was between its look and its write.
- With the reports alone: below about 1 ms the kernel's report comes after the new link is up. Around 2 to 5 ms it depends on how busy the machine is, because the reader has to get a processor first. At 20 ms nothing, also with every processor oversubscribed.
- On Windows the same holds for the callback: it is as early as Windows calls it and the Go runtime lets it in. How long that takes there is a question for the lab; the printed time of a report is taken inside the callback.

### What a report costs

- **Time:** one recheck, at once or up to 50 ms after the last one, plus its read, plus one proof (milliseconds when the gateway answers at once; not measured on Windows). In that time nothing is sent.
- **Proofs:** one per session. Two reports close together cost one or two. Ten sessions share the recheck and make ten proofs.
- Reports of other interfaces cost the same, because a report names no interface.
- An ARP sweep with cgo on Linux makes two reports itself, when it opens and closes its capture.

### Every place between the last look and the write

| Packet | Last look | What still lies between |
|---|---|---|
| SNMP request, repeat, walk page | `gatedConn.Write`, after the deadline is set | the call of `Write` |
| Ping | `pingWithConn`, after the packet is built and the deadline is set | the call of `WriteTo` |
| ARP of the sweep | `sendARPRequests`, after the frame is built | the call of pcap's write |
| TCP connect | in the dialer's `Control`: socket open, held to the interface, linger set | Go binds the source address and connects |
| DNS question | in the resolver's connection, socket open | the call of `Write` |
| Reset at the end of a connect | none | sent by the system when the socket closes, once |
| Repeated SYN | none | the socket is closed on a report; the first repeat comes after about a second |
| ARP of the system for a target | none | the system repeats it for a few seconds; the packet waits in the system for the answer |
| ARP of a proof | none, on purpose | it is what finds out |

In all of them a thread can lose its processor between the look and the write. The look compares reports, not the age: a device that is put to sleep exactly there can send one packet after it wakes up.

## Round 2, point by point

1. **Lost link.** The bound interface must be running at each read (`net.FlagRunning`; an error counts as lost), and on Linux `carrier_changes` must equal the value read before the proof. If the counter could be read at the start and later cannot, that counts as lost. `netattach` on Linux: a small change there, it now leaves out an interface that is up but not running. The shared network-context row still says "unknown", because its report goes to the server. `TestNetns` runs the real watcher, link state and proof on a pair of virtual interfaces: cable pulled, down and up at once, another router without a link event. Only the attachment list is a small reader of the real address and route, because the product code leaves out ports without hardware. It ran here as root and has a CI step that may not skip.
2. **Age of a proof.** `Binding.AwaitProof` is called before every ping, connect, ARP frame, lookup and DNS query (15 s) and before every SNMP packet, repeats and walk pages included (5 s). One proof is shared by all workers. A connect takes its timeout off the 15 s, because the system repeats an unanswered SYN. One failed proof is repeated once; another gateway's answer ends the session at once. **Proofs of a /24 with credentials** (nothing answers; ARP, ping, 8 ports, two SNMP credentials; simulated clock): 3 fixed, 2 more in the 38 s host scan, 2 more in the 16 s SNMP pass, 7 in all. The physical collection adds at most one per 5 s while it sends. The rule and what is left are in the plan, the index (D4) and section 11 of the spec.
3. **Watcher that ended:** the cause says "the change watcher ended" with the reason, also when no starts are left, and it is logged once. The code stays `network_changed`.
4. **Read that hangs:** it has a goroutine of its own, all sessions end at 3 s, and no second read starts before it returns. A new `Begin` fails until then.
5. **Table too large:** the result says "the system's network tables are too large to read".
6. **Allow list:** `TestNoSocketOpensOutsideTheSeam` covers `discovery`, `snmppoll`, `netguard`, `netbind`, `gatewayproof`, `netattach`, `networkcontext` and the handler. A package it does not know counts as an opener, and an entry that is no longer used fails. The three named examples were also put into `netguard` for real, and refused.
7. **Missing tests:** all ten written and seen red with the named change, numbers 50 to 59 below.
8. **Small:** the target list is expanded once; more than 65,536 addresses is refused before the guard begins, also with deep scan. The pull request text is corrected.
9. **Lab part:** below.

Found on the way and fixed, each with a test:

- Reads were only spaced within one recheck, so a slow burst of reports caused a read each. They are now spaced across rechecks.
- The first CI run of round 2 failed on Windows: the clock may not move between two proofs there, and `Reprove` then took the earlier one for a new one. It now counts proofs.
- The same CI run failed on Linux in a new test: Go's resolver does not notice a cancel while it waits for an answer. The bound resolver now closes its socket on a cancel.

## Answers the brief asked for

1. **`submitCommandResult` and `toWSCommandResult`** behave as the wave constraints say. The WebSocket leg takes an explicit `Result` first and parses `Stdout` only when there is no error; `ErrorCode` is copied. The REST leg sends the command result as it is, with `result` left out when empty. `TestGuardRefusal_BodySurvivesBothTransports` and `TestGuardedDiscovery_OrderIsProveScanProveCredentialsProvePost` check both legs.
2. **API half:** `network_discovery_guarded` was already in `GATED_COMMAND_TYPES`, the offline policy, the reconcile policy and the result handlers. None of those files changed.
3. **Restart in the middle of a run:** the command journal is generic. Every command that is not ephemeral and has a server-issued id is recorded; after a restart it is reported failed ("agent restarted while command was running") and never run again, also not when the server sends the same id again. `network_discovery` is under that rule without being named anywhere, and so is the guarded type. No classification was needed. `TestDiscoveryInterruptedByARestartIsNotRunAgain` covers both types.
4. **Neighbour changes and the watcher.** Linux: not reported (the netlink groups are link, address and route). Windows: not reported (route, unicast address and interface notifications). macOS: they can be, because neighbour entries are routing table entries there; this is read from the code, not measured. The rule holds everywhere: a gateway without a neighbour entry is no change, another MAC is. `TestSession_ProofOnTheWireDoesNotCancelAnySession` covers the moment in which the Windows proof has deleted the entry.
5. **Error codes:** both in Go and in `schemas.ts`, plus the exhaustive `AGENT_ERROR_CODE_KIND` record in `fileBrowserHelpers.ts`. No other full record was found.

## Lab runs, open

`TestLive_GuardedScan` was **not** run against a network from here. Build on any machine, in `agent/`:

```bash
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o guard-windows-amd64.test.exe ./internal/discovery
GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go test -c -o guard-linux-amd64.test       ./internal/discovery
GOOS=darwin  GOARCH=amd64 CGO_ENABLED=0 go test -c -o guard-darwin-amd64.test      ./internal/discovery
GOOS=darwin  GOARCH=arm64 CGO_ENABLED=0 go test -c -o guard-darwin-arm64.test      ./internal/discovery
# and once more on the Mac itself, for the pcap ARP sweep:
CGO_ENABLED=1 go test -c -o guard-darwin-cgo.test ./internal/discovery
```

Linux and macOS. `<...>` is the lab's own value and never goes into the PR. Plain `sudo` drops exported variables, and the test then skips: use `sudo -E`, or put the variables behind `sudo`. If `sudo -E` still ends in `--- SKIP`, the machine's sudo rules drop them too: use the second form.

```bash
export BREEZE_GUARD_LIVE=1 BREEZE_GUARD_GATEWAY=<gateway IPv4> BREEZE_GUARD_GATEWAY_MAC=<its MAC> BREEZE_GUARD_SUBNET=<LAN>/24
export BREEZE_GUARD_SNMP_TARGET=<IPv4 of a device with SNMP v2c> BREEZE_GUARD_SNMP_COMMUNITY=<its community>
T="./guard-linux-amd64.test -test.count=1 -test.v -test.timeout=30m -test.run ^TestLive_GuardedScan\$"
sudo -E $T                                                                                      # normal
sudo -E BREEZE_GUARD_EXPECT=mismatch BREEZE_GUARD_GATEWAY_MAC=<not the gateway's MAC> $T        # mismatch
sudo -E BREEZE_GUARD_EXPECT=change $T                                                           # move during the host scan
sudo -E BREEZE_GUARD_EXPECT=change-snmp $T                                                      # move during the SNMP pass
sudo -E BREEZE_GUARD_COPIES=10 BREEZE_GUARD_EXPECT=change-snmp $T                               # the same, ten passes side by side
# second form: sudo BREEZE_GUARD_LIVE=1 BREEZE_GUARD_GATEWAY=... (all of them) $T
```

`BREEZE_GUARD_COPIES` (1 to 64) runs that many SNMP passes in one process against the one target, each with a session of its own. It works with a normal run and with `change-snmp`, and needs the SNMP variables.

The SNMP pass asks only the one target. Set both SNMP variables or neither; `change-snmp` needs both. The test never prints the community; the second form shows it in the shell history and the process list, so prefer the first.

Windows, PowerShell as Administrator:

```powershell
$env:BREEZE_GUARD_LIVE='1'; $env:BREEZE_GUARD_GATEWAY='<gateway IPv4>'; $env:BREEZE_GUARD_GATEWAY_MAC='<its MAC>'; $env:BREEZE_GUARD_SUBNET='<LAN>/24'
$env:BREEZE_GUARD_SNMP_TARGET='<IPv4>'; $env:BREEZE_GUARD_SNMP_COMMUNITY='<community>'
.\guard-windows-amd64.test.exe '-test.count=1' '-test.v' '-test.timeout=30m' '-test.run=^TestLive_GuardedScan$'
# 2 mismatch: $env:BREEZE_GUARD_EXPECT='mismatch' and a wrong MAC, the same command
# 3 change:   $env:BREEZE_GUARD_EXPECT='change' (or 'change-snmp') and the right MAC, the same command
# 4 copies:   $env:BREEZE_GUARD_COPIES='10' with 'change-snmp', the same command; remove it again for 'change'
```

What each run must print:

| Run | Lines | Result |
|---|---|---|
| normal | `proven on interface "..."`, with SNMP `SNMP pass of session 1: 1 of 1 device answered, N collected` (one line per copy), then `outcome: completed on "...": N hosts, A ARP answers, P ping replies, O with an open port, D names`, with P at least 1. A is 0 with `CGO_ENABLED=0` | `--- PASS` |
| mismatch | `observed a gateway on "...", MAC known: true/false` per attachment, then `outcome: mismatch, N gateways observed, nothing scanned` | `--- PASS` |
| change, change-snmp | `proven on interface "..."`, `move the port to the other network now (time UTC)`, then for each copy `outcome: session N: network changed, no hosts returned; the session ended at <time> UTC: <reason>`, within 5 minutes | `--- PASS` |
| every run but mismatch, at its end | in the order of time: `<time> UTC report N`, `<time> UTC session N: hold until <time> (N ms) because of a report; the gateway answered` (or `because of a new proof that was due`, or `the session ended`), `<time> UTC session N: the end`; then for each kind (`arp`, `dns`, `ping`, `snmp`, `tcp`) `last send of <kind>: <time> UTC, N sent` | `FAIL: N sends of <kind> began after a report ...` makes the run `--- FAIL` |

The program compares its own counts. A report that the system gives late looks right to it, so **the capture decides**: compare the time of the first packet on the new link with `report N` and with `last send of`. At most 400 lines are printed.

`--- SKIP` means that `BREEZE_GUARD_LIVE` was not set.

During run 1, capture on **both** interfaces (`tcpdump -ni <if>`, `pktmon` on Windows) and count the packets from this host per kind: ICMP echo, TCP SYN into the subnet, UDP 161, UDP 53, ARP requests. On the bound interface every kind the run used is above zero and carries the bound source address (UDP 161 only with the SNMP variables, ARP sweeps only with cgo). On the other interface all are 0. A run that sends nothing passes neither half.

### Moves to another network

Capture on the **other** network, on its router or a mirror port, with UTC timestamps and clocks that agree. Count every packet from this machine that the scan could have sent: ICMP echo, TCP SYN, UDP 161, UDP 53, ARP for other hosts than the gateway. Leave out what the system itself sends when a link comes up (DHCP, ARP for its own address and the gateway) and the ARP of the proofs.

| Run | How | `<reason>` it must print | Other network must show |
|---|---|---|---|
| A. cable, host scan, fast at least 10 times | `change`; pull the cable, or take the virtual link away, and connect it to a second router with the same address and another MAC. Once slowly, once as fast as possible | `the link of the interface went down`. On Windows and macOS also `the address, the route or the gateway changed`, because there the address goes with the link, or `another gateway answers` when the link was back before the read | 0. `last send of` is before the first `report` of the move |
| B. cable, SNMP pass, fast at least 10 times, also with 10 copies | `change-snmp`, the same move | as A | as A, UDP 161 above all: 0 |
| C. no link change, host scan (no `report` line for the move) | `change`; put the switch port or the virtual switch port into another VLAN, with the same gateway address and another MAC | `another gateway answers`, or `the gateway did not answer` when that network has no such address | at most 15 s of probes after the move plus the time of the proofs (up to 6 s, in which nothing is sent); no packet after the printed end |
| D. no link change, SNMP pass | `change-snmp`, the same move | as C | at most 5 s of UDP 161 after the move; no packet after the printed end |
| E. sleep and resume | `change`; sleep, connect to another network, resume within 5 minutes. Again with `change-snmp` | any of the reasons above | the age of a proof counts the sleep, so 0 before a new proof, and no packet after the printed end |
| F. second interface, same range | normal run, with a second interface up in the same address range | the lines of the normal run, with the bound interface's name | the second interface: 0 of each kind. If it has the better route, all the more |
| G. another interface goes down and up during a scan | normal run; unplug and plug a second interface | the lines of the normal run, with `hold ... because of a report; the gateway answered` | not needed; note the length of the holds |

For A on Linux without a second machine, `TestNetns` in `internal/netguard` does the same on virtual interfaces; it does not replace the capture.

On the Windows machine also: `go test ./internal/netbind ./internal/netguard ./internal/discovery`, and by hand a bind to an interface index that does not exist, with the outcome noted (`TestControl_UnknownIndexFails` skips there).

Put the results into the tables under "Lab runs, open" in the PR. Redact first.

## Review

Round 3 had one round by an in-session reviewer subagent: no way past a counted report and no deadlock found; 6 findings, all fixed (1 and 2 medium). A connect that succeeded just as a report came in was closed with a FIN; some macOS messages were counted without waking a waiting connect; the buffer of the macOS socket; the end of the watcher was logged before the sending stopped; a closed DNS connection stayed with the hub; the last hold line of the live test could be missing. Strix on the final commit: no security issues detected. Round 1 had one round by an in-session reviewer subagent: 8 findings (2 medium, 2 low to medium, 4 low). Seven fixed with code or tests; for one the texts were corrected, because the behaviour is the plan's. Details are in the PR comment "Review run: in-session reviewer subagent".

## Checks

| Check (round 3, on the final commit) | Result |
|---|---|
| `go test -race` for `netbind`, `netguard`, `discovery`, `snmppoll`, `networkdiagnostic`, `gatewayproof`, `wire`, `remote/tools`, `netattach`, `networkcontext` | all pass |
| 5 runs of `netguard` with `-race`, four at a time | 5 of 5 pass |
| `go test -race ./internal/heartbeat/...` | 2 failures: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`, the two that failed the same way on plain `main` in round 1; both pass in CI |
| `CGO_ENABLED=0 go test` for `netbind`, `netguard`, `discovery` | all pass |
| `TestNetns` as root, 5 virtual-interface cases, 100 moves to another router | pass, 0 packets at the other router |
| `CGO_ENABLED=0 go vet ./...` for linux and darwin/arm64, `bash scripts/check-windows-vet.sh` | clean |
| `golangci-lint run --new-from-rev=origin/main` over the touched packages | 0 issues |
| `go build ./...` for macOS with cgo | **not possible here:** no compiler for it |
| `go test ./cmd/breeze-backup/ -run TestQEMUGate` | pass |
| `go list -deps` of `netguard`, `gatewayproof`, `netattach` | no `internal/discovery` |
| `npx vitest run contract` with `schemas.commandResult`, `partnerTrust`, `systemTools`, `aiToolsNetwork` | 306 files, 10,560 passed, 3 skipped |
| API typecheck | the source project (`tsconfig.src.json`) is clean; the full test project is left to CI |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck ran out of memory here and was killed, as in rounds 1 and 2 |
| CI on the final commit | `Test Agent` with the root step, `Test Agent (Windows)` with `netbind` and `netguard`, `Lint` and `Lint Agent (Go)` pass; all other jobs pass except `Portal Dev E2E` (non-blocking), where one currency test fails that also fails on `main` |
| Strix on the final commit | no security issues detected |

## Seen red

- Each task's tests before its code, for the expected reason (undefined names or missing fields; the seam test listed every file with a direct open). The tests for the review findings were written with the fixes and seen red afterwards, in the table below.
- A probe file with a plain `net.Dial` in `discovery`, and one in `snmppoll`: `TestNoSocketOpensOutsideTheSeam` failed for both.
- 110 guards taken out one at a time in a copy of the tree, after an unbroken baseline passed there. All are caught. Four survived at first; each got a test. Numbers 50 to 79 are round 2, 80 and up round 3. Numbers 77 to 79 were seen red before their fix was written, not taken out afterwards.

| # | Guard taken out | Test that failed |
|---|---|---|
| 1 | TCP dial through the binding | `TestBoundOpeners_DialTCPUsesBinding` |
| 2 | ICMP socket through the binding | `TestBoundOpeners_ListenICMPUsesBinding` |
| 3 | SNMP client: interface control | `TestBoundOpeners_SNMPConfigIsBound` |
| 4 | SNMP client: source address | `TestBoundOpeners_SNMPConfigIsBound` |
| 5 | Reverse DNS through the bound resolver | `TestBoundOpeners_LookupUsesOnlyTheBoundServers` |
| 6 | Neighbours only of the bound interface | `TestBoundNeighborsNeverReadTheWholeTable` (survived at first; test added) |
| 7 | ARP only on the bound interface | `TestArpInterfaceAllowed` |
| 8 | ARP only from the proven source | `TestArpInterfaceAllowed` |
| 9 | ARP filter given the binding | `TestArpSweepFiltersByBinding` |
| 10 | Physical SNMP session through the binding | `TestBoundScan_EveryOpenUsesTheBinding` |
| 11 | No physical rows after a cancel | `TestCollectPhysicalFor_CancelMidwayReturnsNothing` (survived at first; test added) |
| 12 | `Binding` dialers: interface control | `TestBinding_DialersCarrySourceAndControl`, `TestBinding_ControlUsesTheInterfaceIndex` |
| 13 | An incomplete binding opens nothing | `TestBinding_IncompleteBindingOpensNothing` |
| 14 | No fallback to a system DNS server | `TestBinding_ResolverUsesOnlyBoundNameservers` |
| 15 | `netbind.Control` binds (Linux) | `TestControl_UnknownIndexFails` |
| 16 | SNMP cancel closes the socket | `TestNewClient_ContextCancelEndsPendingRequest` |
| 17 | Re-prove refuses another MAC | `TestReprove_GatewaySwapFails` |
| 18 | Re-prove fails on a proof error | `TestReprove_NoAnswerOrErrorFails` |
| 19 | `Begin` compares the MAC | `TestBegin_ExpectedAddressWrongMACIsMismatch` and 2 more |
| 20 | A missing neighbour entry is no change | `TestSession_ProofOnTheWireDoesNotCancelAnySession` and 3 more |
| 21 | A recheck cancels a changed session | `TestHub_RecheckPanicCancelsSessions`; `TestSession_LeavesNoGoroutine` hangs |
| 22 | A watcher that ends cancels every session | `TestHub_WatcherExitCancelsSessions` (hangs) |
| 23 | Cap on watcher starts | `TestHub_StopsAfterMaxStarts` |
| 24 | Read of the attachments after the proof | `TestBegin_ChangeWhileProvingFailsClosed`, `TestBegin_UnreportedChangeWhileProvingFailsClosed` |
| 25 | Cap on observed gateways (`Begin`) | `TestBegin_ObservedCappedAtEight` |
| 26 | `ScanContext` returns no hosts after a cancel | `TestScanContext_CancelAtTheEndReturnsNoHosts`, `TestBoundScan_CancelEndsEveryStage` |
| 27 | Credentialed pass returns no hosts after a cancel | `TestBoundScan_CancelEndsEveryStage` |
| 28 | `ScanContext` needs a binding | `TestScanContext_RequiresBind` |
| 29 | A cancel ends a pending ping | `TestBoundScan_CancelEndsEveryStage` (hangs) |
| 30 | Scan fails when no bound socket opens | `TestBoundScan_FailsWhenNoSocketOpens` |
| 31 | Credentialed pass fails when no bound socket opens | `TestBoundScan_FailsWhenNoSocketOpens` |
| 32 | Limit on unanswered name lookups | `TestBoundScan_GivesUpOnDNSThatDoesNotAnswer` |
| 33 | A probe panic is recovered | `TestRunProbe_GuardedPanicLogsNoValue` |
| 34 | The panic's value stays out of the log | `TestRunProbe_GuardedPanicLogsNoValue` |
| 35 | A panic in the Windows neighbour call is recovered | `TestAwait_PanicIsAnError` (the process ends) |
| 36 | A refused guarded report logs no host | `TestAdjacencyTransport_GuardedRefusalLogsNoHost` |
| 37 | Handler: proof before the credentials | `TestGuardedDiscovery_ReproveFailsBeforeCredentialedPass` and 3 more |
| 38 | Handler: proof before the post | `TestGuardedDiscovery_ReproveFailsBeforePost` and 2 more |
| 39 | Handler: session checked after the physical collection | `TestGuardedDiscovery_ChangeDuringAnyStage` |
| 40 | Handler: session checked after the post | `TestGuardedDiscovery_ChangeDuringAnyStage` |
| 41 | Handler: a change ends the posting | `TestGuardedDiscovery_ChangeDuringAnyStage` |
| 42 | Handler: session closed | `TestGuardedDiscovery_OrderIsProveScanProveCredentialsProvePost` and 5 more |
| 43 | Handler: panic recovered | `TestGuardedDiscovery_PanicClosesTheSession` |
| 44 | Handler: every stage gets the bound scanner | `TestGuardedDiscovery_OrderIsProveScanProveCredentialsProvePost` and 5 more |
| 45 | At most 64 expected gateways | `TestGuardedDiscovery_RejectsMalformedExpectedNetwork` |
| 46 | Refusal carries `observedGateways` | `TestGuardedDiscovery_MismatchSendsNothing`, `TestGuardRefusal_BodySurvivesBothTransports` |
| 47 | Refusal body is not in `stdout` | the same two |
| 48 | At most 8 gateways in a refusal | `TestGuardRefusal_BodySurvivesBothTransports` |
| 49 | A mismatch has its own code | `TestGuardedDiscovery_MismatchSendsNothing`, `TestGuardRefusal_BodySurvivesBothTransports` |
| 50 | Dirty cleared after the read | `TestHub_ChangeDuringTheReadIsReadAgain` |
| 51 | A change does not end a waiting proof | `TestReprove_ChangeEndsAWaitingProof` |
| 52 | Interface index ignored | `TestSession_SameAddressingOnAnotherInterfaceDoesNotCount` |
| 53 | Reverse lookup without the session's context | `TestBoundOpeners_CancelEndsALookup` |
| 54 | ICMP listens on 0.0.0.0 | `TestBoundOpeners_ListenICMPUsesBinding` |
| 55 | Physical pass logs target and credential | `TestGuardedPhysical_LogsNoTargetAndNoCredential` |
| 56 | Unanswered names counted in total | `TestHostNamer_CountsTimeoutsInARow` |
| 57 | ARP loop ignores a cancel | `TestSendARPRequests_StopsOnCancel` |
| 58 | Close keeps the context hook | `TestSNMPClient_CloseReleasesTheContext` |
| 59 | Handler loses the credentialed error | `TestGuardedDiscovery_CredentialedPassErrorIsAFailure` |
| 60 | Link not running accepted | `TestSession_LostLinkWithoutACountCancels` (survived at first; test added) |
| 61 | Carrier changes not compared | `TestNetns` and 1 more |
| 62 | Unreadable link accepted | `TestSession_UnreadableLinkCancels` |
| 63 | Proof age not checked | `TestAwaitProof_CallerCancelLeavesTheSession` and 7 more |
| 64 | One proof per sender | `TestAwaitProof_ManySendersShareOneProof` |
| 65 | Failed proof not repeated | `TestAwaitProof_OneFailedProofIsRepeatedWithoutSending` |
| 66 | Sending goes on after a failed proof | `TestAwaitProof_OneFailedProofIsRepeatedWithoutSending` |
| 67 | SNMP request without a proof | `TestBoundProbes_NothingIsSentWithoutAProof` and 1 more |
| 68 | SNMP takes the 15 s age | `TestBoundProbes_NothingIsSentWithoutAProof` and 1 more |
| 69 | Ping without a proof | `TestBoundProbes_NothingIsSentWithoutAProof` |
| 70 | Port without a proof | `TestBoundProbes_NothingIsSentWithoutAProof` |
| 71 | Resolver without a proof | `TestBinding_ResolverSendsNothingWithoutAProof` |
| 72 | Reason of the watcher's end lost | `TestHub_WatcherExitCancelsSessions` |
| 73 | Second read beside one that hangs | `TestHub_ReadThatHangsCancelsAtTheLimit` |
| 74 | Table too large reads as changed | `TestSession_TooLargeTableSaysSo` |
| 75 | No cap on addresses | `TestGuardedDiscovery_TooManyAddressesFailBeforeAnythingIsSent` |
| 76 | Targets expanded again | `TestGuardedTargets_AreResolvedOnce` |
| 77 | Reads spaced across rechecks | `TestHub_SlowBurstIsCoalescedToo` |
| 78 | Reprove counts proofs, not clock times | `TestReprove_ProvesAgainWithinOneTickOfTheClock` |
| 79 | A cancel ends a waiting name lookup | `TestBinding_CancelEndsAWaitingLookup` |
| 80 | The count of reports is not compared | `TestReport_NothingIsSentAfterAMove` |
| 81 | `AwaitProof` ignores a report | `TestReport_CostsOneRecheckAndOneProof` |
| 82 | The last look ignores a report | `TestReport_IsSeenWithoutTheLocks` |
| 83 | Proof without the recheck before it | `TestReport_CostsOneRecheckAndOneProof` |
| 84 | A proof counts although a report came in during it | `TestReport_DuringAProofThatProofDoesNotCount` (survived at first; test extended) |
| 85 | A sender waits for the watcher to ask for the recheck | `TestReport_LinkCountStopsTheSendingBeforeTheReport` |
| 86 | No limit for a network that does not settle | `TestReport_NetworkThatDoesNotSettleEndsTheSession` |
| 87 | Its reason is lost | `TestReport_NetworkThatDoesNotSettleEndsTheSession` |
| 88 | The kernel's link count is not looked at | `TestReport_LinkCountStopsTheSendingBeforeTheReport` |
| 89 | A report does not ring for what waits | `TestDialTCP_ReportClosesAConnectThatWaits` |
| 90 | A waiting connect is not closed | `TestDialTCP_ReportClosesAConnectThatWaits` |
| 91 | A closed connect is not tried again | `TestDialTCP_ReportClosesAConnectThatWaits` |
| 92 | Connect: no look after the socket is open | `TestBoundProbes_ReportBetweenTheProofAndTheWriteHoldsIt` |
| 93 | A connect ends without a reset | `TestDialTCP_ReportAtTheMomentOfSuccessResets` |
| 94 | DNS question without a proof | `TestBinding_ReportBeforeAQuestionHoldsIt` |
| 95 | DNS over UDP and TCP framed alike | `TestBinding_ReportBeforeAQuestionHoldsIt` |
| 96 | SNMP without the last look | `TestBoundProbes_ReportBetweenTheProofAndTheWriteHoldsIt` |
| 97 | SNMP: the client skips the last look | `TestGatedConn_LastLookIsDirectlyBeforeTheWrite` |
| 98 | Ping without the last look | `TestBoundProbes_ReportBetweenTheProofAndTheWriteHoldsIt` |
| 99 | ARP without the last look | `TestBoundProbes_ReportBetweenTheProofAndTheWriteHoldsIt` |
| 100 | macOS: neighbour entries count as reports | `TestReport_NeighbourMessagesOfAScanAreNone` |
| 101 | macOS: an entry that lost `RTF_LLINFO` counts | `TestRoutingChange` |
| 102 | macOS: what cannot be read does not count | `TestRoutingChange` |
| 103 | macOS: link messages do not count | `TestReport_NothingIsSentAfterAMove` |
| 104 | The live test does not notice a late send | `TestObserver` |
| 105 | A binding without the reports may send | `TestBinding_DialWithoutTheReportsFails` |
| 106 | The kernel's count stays open after the session | `TestReport_LinkCountStopsTheSendingBeforeTheReport` |
| 107 | Senders take the hub's lock | `TestSession_LeavesNoGoroutine` |
| 108 | Neither reports nor link count stop the sending | `TestNetns` |
| 109 | The end of the watcher is logged before the sending stops | `TestHub_WatcherEndStopsTheSendingFirst` |
| 110 | A closed DNS connection stays with the hub | `TestBinding_ReportBeforeAQuestionHoldsIt` |

## Refused calls

None in round 3.

## Not verified

- This commit on a real network or on macOS, and on Windows anything beyond the CI job. Those builds were vetted and the live test's binary compiles for all four targets.
- The Windows callback and the macOS routing socket have only been built and vetted here. Not measured: how long after a link is lost Windows calls back, and whether a proof or a scan makes reports of its own on Windows (the normal run would show them as `report` lines).
- The flags of macOS neighbour messages agree with the constants in Go's `syscall` package; no real message was looked at. In a normal run on the Mac no `report` lines should appear; if they do, please note how many.
- That the packet which waits for a neighbour entry is dropped with the link on Windows and macOS. Linux drops it.
- That the Windows and macOS socket options hold every packet to the interface: lab runs.
- `go build ./...` for macOS with cgo: no compiler for it here (`clang` refuses `-arch`). The darwin files are vetted without cgo; `arp.go` with cgo was built and tested on Linux.
- How long a real wireless roam or a dock keeps the running flag. A roam that drops the link ends the scan.
- The whole API unit suite, the web suite and the integration suites: left to CI.

## Decisions for the owner

- **A connect that a report closed is tried again** for the time that is left. The alternative, to call the port unanswered, would make a busy machine report closed ports.
- **`RTF_WASCLONED` counts like `RTF_LLINFO`** on macOS: an entry that goes away may have lost the first flag, and a route that the system derived from another one never tells of a move by itself.
- **Lookups on the macOS routing socket are no reports.** A scan makes them, and they change nothing.
- **The kernel's link count on Linux** is my addition. It closes the time in which the kernel holds its message back.
- **The second half of `TestNetns`** (reports alone) uses a gap of about 20 ms and not one below 10 ms: with a shorter one the result depends on the load of the machine, and the step must not be flaky. The first half, which is what ships on Linux, stays within the 10 ms.
- **A guarded scan ends its connects with a reset.** `network_discovery` closes them as before.
- **The observer** (`netguard.WithObserver`) is product code that only the live test uses. Without it a send costs one more nil check.
- **`readResolved`** was not touched.

From rounds 1 and 2, unchanged:

- **The change watcher stays** after the first session, as the plan says. Stopping it per session would use up the few Windows callback slots. Nothing per session stays.
- **A watcher that ended** is started again by the next `Begin` after a short delay, not by itself.
- **`Begin` always reads the attachments again after the proof**, because the first watcher may not listen yet.
- **Rechecks** are at least 50 ms apart, also across bursts.
- **Another gateway's answer** ends the session without a repeat; only a proof without an answer or with an error is repeated.
- **The age of a proof** is the larger of the two clocks' answers, so that sleep counts; a wall clock that was set back makes a new proof.
- **The name servers** are read under the same 3 s limit as the other reads; a read that hangs there fails `Begin`.
- **A TCP connect** may be sent on a proof of at most 15 s minus its timeout, never below 5 s.
- **`cat` of a local file held for an approval:** left out, and the work went on.
- **Additions to the plan's interfaces:** `Binding.Control()`, `NoPacketLog` in the SNMP client config, a context for the bound neighbour reader and for `postAdjacencyV2`, and an opener that checks that a bound socket can be opened.
- **A scan fails when no bound socket opens**, and a ping-only scan when ICMP cannot be opened. With a port scan, a missing ICMP is made up for by trying every address, as in `network_discovery`.
- **Host names:** 2 seconds per lookup, stop after 5 unanswered in a row. The limits are my choice. In the credentialed pass only hosts that SNMP alone found are looked up.
- **Logs of a guarded scan** name credential versions only, and no targets.
- **Panics in a probe** cost one target, also in the unguarded scan; its wire format is unchanged. A panic in the handler becomes a failed result without its value.
- **A mismatch reports the cached MAC** of a gateway that did not answer, as the plan's algorithm says. With a fixed neighbour entry this can look like the expected gateway. Say so if you want `null` there.
- **A bad port range** fails a guarded scan before anything is sent.
- `gatewayproof/winneighbor.go` (from W02b) got a recover in the goroutine of its system call.

## Private notes

one private note for the orchestrator: `agent/internal/snmppoll/client.go`
