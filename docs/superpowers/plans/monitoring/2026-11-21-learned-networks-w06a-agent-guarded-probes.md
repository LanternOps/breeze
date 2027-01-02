# Learned Networks W06a: Agent guarded SNMP poll and network checks

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Five guarded commands (`snmp_poll_guarded`, `network_ping_guarded`, `network_tcp_check_guarded`,
`network_http_check_guarded`, `network_dns_check_guarded`) run their existing probe only through an
interface whose gateway was proven to be one the command names, and return the base result plus
`verifiedNetwork`, or a coded refusal that never reads as "offline".

**Architecture:** `netguard.Acquire` gives a check a lease on a session (select, prove, bind, watch: spec
7.2 steps 1 to 3). Checks that expect the same gateway share one session, so many checks at once cost one
proof. Each run of a check is a `netguard.Attempt`: its clock stands still while the guard holds it back,
and it tells whether a report disturbed it. Each existing probe body moved behind a small `monitorNet`
interface: the unguarded handlers keep a `systemNet` that makes the calls they always made; the guarded
handlers get a `boundNet` built from the attempt's `Binding`. A wrapper validates, acquires, probes,
confirms the gateway and stamps `verifiedNetwork`.

**Tech stack:** Go agent (`net`, `net/http`, gosnmp v1.47.0 through `snmppoll`).

**Spec:** `docs/superpowers/specs/monitoring/2026-11-20-learned-networks-discovery-gate-design.md`
(12; 7.2 steps 1 to 3; 13 items 13 and 14).

**Index:** `docs/superpowers/plans/monitoring/2026-11-21-learned-networks.md`. Its Global constraints,
Review focus and Cross-wave contract apply to every task. This wave owns C5, the agent half of H, and
plan call 11.

**This plan is corrected to what was built.** The first version kept a proof for 60 seconds and held only
the connect. W02c showed that a device can be moved without any link event, which only the next proof
sees, so the ages of W02c apply to the checks as well.

## Wave constraints

- **The age of a proof is W02c's.** A request with credentials (the SNMP poll, and the HTTP check, whose
  URL may carry some) goes out on a proof no older than `CredentialProofAge` (5 s); every other probe on
  one no older than `ProbeProofAge` (15 s); nothing after a report until the gateway has answered again,
  except the one reset that closes a TCP connection that was open.
- **An SNMP datagram is written on a proof no older than `CredentialDatagramAge` (2 s)**, in a poll and in a
  scan: Linux can hold a datagram back for 3 s while it asks for the hardware address of the next hop. For
  how long macOS and Windows hold one was not measured.
- Order for every guarded check: validate the payload (base fields and `expectedNetwork`) → `Acquire` →
  `Attempt` → the base probe through `boundNet` → `End` (everything is closed) → `Confirm` → the result
  plus `"verifiedNetwork"`. Nothing leaves the host before `Acquire` returns.
- **When a result counts.** `online`, or an SNMP poll that lost no answer: the session lives and a proof no
  older than 15 s stands without a later report. Any other outcome: the gateway must answer in a proof
  that **began after the probe ended**, or the result is `network_changed`.
- **A disturbed run says nothing about its target.** When a change was reported during a run that did not
  end well, or its DNS servers are no longer the interface's, the check runs once more after the next proof. If that run is disturbed too, the result is
  `network_changed`. The HTTP check is repeated for `GET` and `HEAD` only.
- **Index C5: every result that counts carries `verifiedNetwork`, a failed probe included** (an `offline`
  ping, an SNMP poll that fails as a whole). A refusal carries none, and never says `offline`.
- Refusals use W02c's `guardRefusal`: `*MismatchError` → `network_mismatch` with `observedGateways` in
  `Result`; anything else the guard cannot tell → `network_changed`. Status is `failed`, `Stdout` empty. A
  missing base field, a malformed `expectedNetwork`, a URL that is not http or https, a port outside
  1 to 65535 or an IPv6 address as target, URL host or name server → `invalid_argument`, before anything
  is acquired.
- **IPv4 only.** A name is reached at its IPv4 addresses. A name with IPv6 addresses only, a redirect to an
  IPv6 address, a loopback address and a name without a DNS server on the bound interface cannot be
  reached through the binding: `network_changed` with the reason, not `offline`. So is a name without a
  domain or in `.local` that those servers do not know, because the system may find it by other means. Any
  other unknown name is `offline`, as in the base check.
- **Silent DNS servers.** When the system names no DNS server for the bound interface, the guard asks those
  that belong to no interface (a plain `resolv.conf`). They can be a VPN's, which the interface does not
  reach, so a lookup without a usable answer from any of them (the
  addresses, or that there is no such name) is a refusal. Silent servers of the interface itself are
  `offline`, as in the base check. Before any check that asked these servers and did not end well counts,
  they are read once more, also before a refusal because of them: when they are others, the run counts as
  disturbed, and the next one asks those.
- **Known effect: when the gateway itself is down, a guarded check says `network_changed` and not
  `offline`**, also a monitor whose target is that gateway. A dead gateway and another network look the
  same from here. W06b decides how the web shows it.
- **Where each body travels** (index C7; the same rule as W02c's Wave constraints). A completed result's
  body, `verifiedNetwork` included, is its JSON `Stdout`: the WebSocket leg reparses it into `result`
  (`toWSCommandResult`); the REST leg (`submitCommandResult`) carries it as `stdout` only. A result with
  `Error` set (a refusal, or a failed SNMP poll that counts) carries its body in `CommandResult.Result`
  with `Stdout` empty; it is the `result` key on both transports.
- **After an agent restart** the guarded types follow the rule of every command: reported as failed, not run
  again.
- Agent-shipped code: TDD, `go test -race`, one review round. Fixtures as in W02c.

## File structure

| File | Responsibility |
|---|---|
| `agent/internal/netguard/acquire.go` | `Acquire`, `Lease`, `Confirm`, the pool of shared sessions |
| `agent/internal/netguard/attempt.go` | `Attempt`: the clock, the limit on holds, whether it was disturbed |
| `agent/internal/netguard/binding.go` | every open connection behind the guard: `DialTCP`, `DialRequest`, `LookupResolver` |
| `agent/internal/snmppoll/metrics.go` | `SNMPDevice.Bind` and `.Clock` |
| `agent/internal/discovery/bound_probes.go`, `netops.go` | `PingBound`, `CollectSNMPBound`, behind `openers`; `boundSNMPConfig` serves the scan and the poll |
| `agent/internal/heartbeat/monitor_net.go` | `monitorNet`, `systemNet` |
| `agent/internal/heartbeat/monitor_net_bound.go` | `boundNet` |
| `agent/internal/heartbeat/handlers_monitor.go`, `handlers_network.go` | bodies take a `monitorNet` |
| `agent/internal/heartbeat/handlers_probe_guarded.go` | the five guarded handlers |
| `agent/internal/discovery/seam_guard_test.go` | the one guard against opens elsewhere; now covers the files above |
| `apps/api/src/services/partnerTrust.ts`, `commandMinVersion.ts`, `commandOfflinePolicy.ts`, `commandReconcilePolicy.ts` | the five types are known, and no agent version takes them yet |

## How each probe opens its socket

| Probe | Unguarded (`systemNet`) | Guarded (`boundNet`) |
|---|---|---|
| A name | `net.LookupIP` | `Binding.LookupResolver` at the interface's servers; IPv4 only; once per run |
| Ping, ICMP | `discovery.PingSweep` | `discovery.PingBound`: the bound raw socket of the scan |
| Ping, TCP fallback; TCP check | `net.DialTimeout` | `Binding.DialTCP`, each address in turn |
| HTTP check | bare `http.Transport` | the same with `DialContext` over `Binding.DialRequest`, `Proxy` nil, no HTTP/2, every redirect hop alike, no connection left open |
| DNS check, `nameserver` set | `net.Resolver`, always UDP | `Binding.LookupResolver` at that server, UDP and TCP; a server given by name is looked up through the binding first |
| DNS check, no `nameserver` | the system's configuration | `Binding.LookupResolver` at the interface's own servers |
| SNMP poll | `snmppoll.CollectMetrics` | `discovery.CollectSNMPBound`, with the client configuration of the scan |

Each write of the right column waits for a proof and takes the last look directly before it. A TCP
connection, and a connect that waits, is closed as soon as a change is reported; closing an open one sends
one reset.

The system also sends by itself: it repeats a SYN and unacknowledged data, and it answers segments of the
other side, also on a connection that only reads. So an open connection, and a connect that may last longer
than the age allows, is watched. The gateway is asked again from 2 s before the limit (5 s for HTTP, 15 s for
the others), and the connection is closed before the last good proof reaches the limit, counted from that
proof. A connect and a write that go on with such a watch need a proof that is 2 s younger than the limit, so
that a renewal has its time. Guarded connections send no keep-alives.

The system repeats no datagram, but it can hold one back while it looks for the hardware address of the next
hop, and nothing calls it back. That is why SNMP needs a younger proof. A DNS question and a ping carry no
credentials and are sent on a proof of 15 s at most; what the system holds back of those can leave up to 3 s
later on Linux.

## Interfaces

```go
// netguard
func Acquire(ctx context.Context, expected []ExpectedGateway) (*Lease, error)
func (l *Lease) Context() context.Context
func (l *Lease) Binding() Binding                                  // under the caller's networkId and gatewayId
func (l *Lease) Confirm(ctx context.Context, answered bool) error  // answered: a standing proof is enough
func (l *Lease) Attempt() (*Attempt, error)
func (l *Lease) Release()
func (a *Attempt) Context() context.Context
func (a *Attempt) Binding() Binding
func (a *Attempt) Now() time.Time                                  // stands still while the guard holds it
func (a *Attempt) WithTimeout(d time.Duration) (context.Context, context.CancelFunc)
func (a *Attempt) Fail(err error)                                  // the binding, not the target, is why
func (a *Attempt) Failure() error
func (a *Attempt) Disturbed() bool
func (a *Attempt) Nameservers() (servers []netip.AddrPort, own bool)
func (a *Attempt) NameserversMoved() (bool, error)                 // reads them once more
func (a *Attempt) End()
func (b Binding) DialTCP(ctx context.Context, address string, timeout time.Duration) (net.Conn, error)
func (b Binding) DialRequest(ctx context.Context, address string, timeout time.Duration) (net.Conn, error)
func (b Binding) LookupResolver(ctx context.Context, servers []netip.AddrPort, seen *Answers) *net.Resolver
func (a *Answers) None() bool                                      // servers were asked, and none answered
```

- Leases share a session when its interface, gateway address and MAC match one of the caller's expected
  gateways and it is not over. Callers that arrive while a session for the same gateways starts share the
  start and its outcome, a refusal too. `Begin` never shares.
- After the last release the session stays until its proof is `ProbeProofAge` old, then it is closed. So 20
  checks at once that all get a good answer take one proof, and one such check every 10 seconds takes one
  proof every 20 seconds. Each other outcome needs a proof that began after it; checks that end at the same
  moment share that one.
- A session takes new leases for 5 minutes. Then the next check begins another one, which reads the name
  servers of the interface again; nothing watches those.
- A lookup stays with a DNS server until that one fails, for 2 seconds at most when there is another.
- The end of a caller's context ends that caller's wait and lease only.
- Each wait has an end: 20 s for sessions that exist, 20 s for a start, 20 s for the proof an attempt begins
  with, 20 s for `Confirm`, 6 s for the DNS servers that are read again; 15 s plus a quarter of its own time for
  all holds of one attempt. A gateway that takes as long to answer as the proof may be old ends the attempt, or
  the scan.

## Tasks

- [x] **Task 1: `Acquire`, `Lease`, `Confirm`, `Attempt`; every open connection behind the guard.**
  `acquire_test.go` (`TestAcquire_ChecksAtOnceShareOneProof`,
  `TestAcquire_ACheckEveryTenSecondsProvesEverySecondTime`, `TestBegin_NeverSharesASession`,
  `TestConfirm_*`), `attempt_test.go`, `watch_test.go`, `proof_test.go`.
- [x] **Task 2: `SNMPDevice` carries the binding**, through `boundSNMPConfig`. `metrics_bind_test.go`,
  `bound_probes_test.go`.
- [x] **Task 3: `monitorNet`.** `monitor_net_test.go`; the existing handler tests pass untouched.
- [x] **Task 4: the five guarded handlers and the server's lists.** `handlers_probe_guarded_test.go`,
  `monitor_net_bound_test.go`, `TestNoSocketOpensOutsideTheSeam`,
  `TestGuardedChecksNeverUseTheSystemsNet`, `TestGuardedCommandInterruptedByARestartIsNotRunAgain`. The API
  test `partnerTrust.test.ts` parses the Go handler registry, so it fails until each type is classified.
- [x] **Task 5: the live test** `TestLive_GuardedProbes` in
  `agent/internal/heartbeat/guarded_probe_live_test.go`. Its comment lists the inputs.
- [ ] **Lab runs, on Windows, macOS and Linux**, as Administrator or root against a real router:
  each type normally; mismatch; the cable moved to a second router during each type, slowly and fast; a move
  without a link event while the target is unreachable (never `offline` after the move); an unreachable
  target without a move (`offline` with `verifiedNetwork`); a second interface with the same range (nothing
  leaves on it); 20 checks at once (count the proofs); a TCP check that waits for a banner while the port is
  moved; names when a VPN's resolver is the only one; an SNMP poll of an address that another computer takes
  after the move; a guarded scan.

## Done when

- [x] `cd agent && go test -race ./internal/netguard/... ./internal/heartbeat/... ./internal/snmppoll/... ./internal/discovery/...` and the same with `CGO_ENABLED=0` (without `-race`) pass, apart from failures that `main` has too.
- [x] `cd agent && CGO_ENABLED=0 go vet ./...`, `bash scripts/check-windows-vet.sh` and `cd agent && GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go vet ./...` are clean; `golangci-lint run --new-from-rev=origin/main` reports nothing new.
- [x] `TestHandlerRegistryCompleteness` and `TestHandlerRegistryNoExtraEntries` pass with the five types.
- [x] The API tests that read the Go files pass, and each of the five types appears once in `GATED_COMMAND_TYPES`.
- [ ] The `test-agent-windows` job log shows `./internal/netguard` ran, including `TestAcquire_*`.
- [ ] The lab runs above are done, with no addresses, MACs, host names or machine names in the report.

## Contract notes

1. **`Lease.Confirm(ctx, answered)`** is in index D4. After anything but a good answer it asks for a proof
   that began afterwards, because a device moved without a link event would otherwise report every target
   as offline.
2. **Every failure that is not a mismatch is `network_changed`**, as in W02c, including a target that cannot
   be reached through the binding. W06b can also receive `invalid_argument`, for a command its own builder
   got wrong. None of these carries `verifiedNetwork`, so the index H rule ("any guarded result without a
   valid `verifiedNetwork` is not checked") covers them all.
3. **An SNMP poll that completed with rows lost on the way** (`timeout`, `walk_failed`) is confirmed like a
   failed one.
4. **A check can take longer than its own `timeout`**, because the proofs come on top. W06b's wait for a
   result must allow for that.
5. **Where W06b reads `verifiedNetwork`** is settled by index C7: a completed body is `result` on the
   WebSocket and `stdout` on REST; a failed body that counts and a refusal body (`observedGateways`) are
   `result` on both.
6. **`commandMinVersion.ts` has its own value for the checks**, `GUARDED_PROBES_MIN_AGENT_VERSION`, because
   they ship in a later release than the scan. W06b sets it.
