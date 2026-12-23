# Handoff: #12374, W02c agent guarded network scan

- PR: #15118, https://github.com/LanternOps/breeze/pull/15118 (draft; the owner's seat takes it out of draft after the lab runs)
- Branch: `feature/12369-learned-networks/wave-12374`, base `main`
- Nothing can send the new command: `GUARDED_DISCOVERY_MIN_AGENT_VERSION` is still `999.0.0` and was not touched.

## Answers the brief asked for

1. **`submitCommandResult` and `toWSCommandResult`** behave as the wave constraints say. The WebSocket leg takes an explicit `Result` first and parses `Stdout` only when there is no error; `ErrorCode` is copied. The REST leg sends the command result as it is, with `result` left out when empty. `TestGuardRefusal_BodySurvivesBothTransports` and `TestGuardedDiscovery_OrderIsProveScanProveCredentialsProvePost` check both legs.
2. **API half:** `network_discovery_guarded` was already in `GATED_COMMAND_TYPES`, the offline policy, the reconcile policy and the result handlers. None of those files changed.
3. **Restart in the middle of a run:** the command journal is generic. Every command that is not ephemeral and has a server-issued id is recorded; after a restart it is reported failed ("agent restarted while command was running") and never run again, also not when the server sends the same id again. `network_discovery` is under that rule without being named anywhere, and so is the guarded type. No classification was needed. `TestDiscoveryInterruptedByARestartIsNotRunAgain` covers both types.
4. **Neighbour changes and the watcher.** Linux: not reported (the netlink groups are link, address and route). Windows: not reported (route, unicast address and interface notifications). macOS: they can be, because neighbour entries are routing table entries there; this is read from the code, not measured. The rule holds everywhere: a gateway without a neighbour entry is no change, another MAC is. `TestSession_ProofOnTheWireDoesNotCancelAnySession` covers the moment in which the Windows proof has deleted the entry.
5. **Error codes:** both in Go and in `schemas.ts`, plus the exhaustive `AGENT_ERROR_CODE_KIND` record in `fileBrowserHelpers.ts`. No other full record was found.

## Lab runs, open

`TestLive_GuardedScan` was **not** run against a network. Build on any machine, in `agent/`:

```bash
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go test -c -o guard-windows-amd64.test.exe ./internal/discovery
GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go test -c -o guard-linux-amd64.test       ./internal/discovery
GOOS=darwin  GOARCH=amd64 CGO_ENABLED=0 go test -c -o guard-darwin-amd64.test      ./internal/discovery
GOOS=darwin  GOARCH=arm64 CGO_ENABLED=0 go test -c -o guard-darwin-arm64.test      ./internal/discovery
# and once more on the Mac itself, for the pcap ARP sweep:
CGO_ENABLED=1 go test -c -o guard-darwin-cgo.test ./internal/discovery
```

Run as root (Linux, macOS), where `<...>` is the lab's own value and never goes into the PR:

```bash
export BREEZE_GUARD_LIVE=1 BREEZE_GUARD_GATEWAY=<gateway IPv4> BREEZE_GUARD_GATEWAY_MAC=<its MAC> BREEZE_GUARD_SUBNET=<LAN>/24
./guard-linux-amd64.test -test.count=1 -test.v -test.timeout=30m -test.run '^TestLive_GuardedScan$'                                   # 1 normal
BREEZE_GUARD_EXPECT=mismatch BREEZE_GUARD_GATEWAY_MAC=<a MAC that is not the gateway's> ./guard-linux-amd64.test -test.count=1 -test.v -test.run '^TestLive_GuardedScan$'   # 2 mismatch
BREEZE_GUARD_EXPECT=change ./guard-linux-amd64.test -test.count=1 -test.v -test.timeout=30m -test.run '^TestLive_GuardedScan$'        # 3 change
```

Windows, PowerShell as Administrator:

```powershell
$env:BREEZE_GUARD_LIVE='1'; $env:BREEZE_GUARD_GATEWAY='<gateway IPv4>'; $env:BREEZE_GUARD_GATEWAY_MAC='<its MAC>'; $env:BREEZE_GUARD_SUBNET='<LAN>/24'
.\guard-windows-amd64.test.exe '-test.count=1' '-test.v' '-test.timeout=30m' '-test.run=^TestLive_GuardedScan$'
# 2 mismatch: $env:BREEZE_GUARD_EXPECT='mismatch' and a wrong MAC, the same command
# 3 change:   $env:BREEZE_GUARD_EXPECT='change' and the right MAC, the same command
```

What each run must print:

| Run | Lines | Result |
|---|---|---|
| normal | `proven on interface "..."`, then `outcome: completed on "...": N hosts, A ARP answers, P ping replies, O with an open port, D names`, with P at least 1. A is 0 with `CGO_ENABLED=0` | `--- PASS` |
| mismatch | `observed a gateway on "...", MAC known: true/false` per attachment, then `outcome: mismatch, N gateways observed, nothing scanned` | `--- PASS` |
| change | `proven on interface "..."`, `toggle the bound link now` (take the link down at once), then `outcome: network changed after ...s, no hosts returned`, within 120 s | `--- PASS` |

`--- SKIP` means that `BREEZE_GUARD_LIVE` was not set.

During run 1, capture on **both** interfaces (`tcpdump -ni <if>`, `pktmon` on Windows) and count the packets from this host per kind: ICMP echo, TCP SYN into the subnet, UDP 161, UDP 53, ARP requests. On the bound interface every kind the run used is above zero and carries the bound source address (UDP 161 is not used by this test, ARP sweeps only with cgo). On the other interface all are 0. A run that sends nothing passes neither half.

On the Windows machine also: `go test ./internal/netbind ./internal/netguard ./internal/discovery`, and by hand a bind to an interface index that does not exist, with the outcome noted (`TestControl_UnknownIndexFails` skips there).

Put the results into the tables under "Lab runs, open" in the PR. Redact first.

## Review

One round by an in-session reviewer subagent: 8 findings (2 medium, 2 low to medium, 4 low). Seven fixed with code or tests; for one the texts were corrected, because the behaviour is the plan's. Details are in the PR comment "Review run: in-session reviewer subagent".

## Checks

| Check | Result |
|---|---|
| `go test -race` for `netbind`, `netguard`, `discovery`, `snmppoll`, `networkdiagnostic`, `gatewayproof`, `wire` | all pass |
| `go test -race ./internal/remote/tools/...` | pass |
| `go test -race ./internal/heartbeat/...` | 2 failures: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt`. Both fail with the same messages on plain `main` in the same machine. Everything else passes |
| `CGO_ENABLED=0 go test` for `netbind`, `netguard`, `discovery` | all pass |
| `CGO_ENABLED=0 go vet ./...` for linux, and for darwin/arm64 | clean |
| `bash scripts/check-windows-vet.sh` | clean; unsafeptr matches the baseline |
| `golangci-lint run --new-from-rev=origin/main` | first run over `./...`: 5 issues, all in this wave's tests, fixed; then 0 issues over the packages this wave touches |
| `go test ./cmd/breeze-backup/ -run TestQEMUGate` | pass |
| `go list -deps` of `netguard`, `gatewayproof`, `netattach` | no `internal/discovery` |
| `npx vitest run contract` with `schemas.commandResult`, `partnerTrust`, `systemTools`, `aiToolsNetwork` | 305 files, 10,541 passed, 3 skipped |
| `partnerTrust`, `workstation.contract`, `schemas.commandResult` on their own | 3 files, 90 passed |
| `grep -c "'network_discovery_guarded'" apps/api/src/services/partnerTrust.ts` | 1 |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck ran out of memory and was killed |
| API typecheck in parts | the source project (`tsconfig.src.json`) and the two API test files this PR changes are clean; **the full test project was not checked here** and is left to CI |

## Seen red

- Each task's tests before its code, for the expected reason (undefined names or missing fields; the seam test listed every file with a direct open). The tests for the review findings were written with the fixes and seen red afterwards, in the table below.
- A probe file with a plain `net.Dial` in `discovery`, and one in `snmppoll`: `TestNoSocketOpensOutsideTheSeam` failed for both.
- 49 guards taken out one at a time in a copy of the tree, after an unbroken baseline passed there. All are caught. Two survived at first and got a test each.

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

## Refused calls

None. The pull request and both comments were written on the first try.

## Not verified

- Anything on a real network, on Windows or on macOS. Those builds were vetted and the live test's binary compiles for all four targets.
- That the Windows and macOS socket options hold every packet to the interface: lab runs.
- `test-agent-windows` with the two new packages: this PR's CI.
- The whole API unit suite, the web suite and the integration suites: left to CI.

## Decisions for the owner

- **The change watcher stays** after the first session, as the plan says. Stopping it per session would use up the few Windows callback slots. Nothing per session stays.
- **A watcher that ended** is started again by the next `Begin` after a short delay, not by itself.
- **`Begin` always reads the attachments again after the proof**, because the first watcher may not listen yet.
- **Rechecks** are at least 50 ms apart.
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
