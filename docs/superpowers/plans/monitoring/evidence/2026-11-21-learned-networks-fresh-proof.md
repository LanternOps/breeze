# Learned networks: fresh gateway proof (W02b evidence)

2026-12-22, agent commit `2fef8e44b138d661813ba6687341b9babc3b367f`, run by the lab operator session.

## Verdict

| OS | OS version | Mechanism | Account | C1 | C2 stale | C2 static | C3 | C4 | C5 | C6 | Median ms | Worst ms | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Windows | Server 2022 (build 20348) | W2 delete, then resolve | LocalSystem | pass | not plantable by command; learned wrong entry: pass (note 1) | pass (`ErrNoAnswer`, known limit) | pass | pass | pass | pass | 15.7 | 16.3 | pass with W2 |
| Windows | 11 Pro (build 22000) | W2 delete, then resolve | LocalSystem | pass | not plantable by command; learned wrong entry: pass | pass (`ErrNoAnswer`, known limit) | pass | pass for the 100 calls; 1 ping lost to W2 in an extended run (note 2) | pass | pass | 15.8 | 16.3 | pass with W2, see note 2 |
| macOS | 15.8.1, Intel | M1 BPF | root (LaunchDaemon) | pass | pass | pass | pass | pass | pass | pass | 23.3 | 36.2 | pass |
| Linux | Ubuntu 24.04.4, kernel 6.8 | L1 `AF_PACKET` | root (systemd) | pass | pass | pass | pass | pass | pass | pass | 12.0 | 18.0 | pass |

Note 1: in one of the two runs on Server 2022, call 10 of 10 has its request and reply up to 2.0 ms after
the end time that the harness printed. The machine's clock moved in steps of 15.6 ms, and that call was
printed with a length of 0.0 ms. Repeated with the clock set to steps of 0.5 ms, 20 of 20 calls have both
frames inside the printed window. Details in Windows, Results, row 2.

Note 2: criterion 4 asks for 100 calls, and those lost no ping. In 7500 further calls on Windows 11 beside
a dense ping loop, one ping was lost, and the capture shows that the call caused it. Details in Windows,
Results, row 4.

## Rig

- Virtual, not cabled: a small Linux VM as the router, with one adapter on a private virtual switch (Linux
  and Windows machines) and one bridged to the Ethernet segment of the Mac. No DHCP, no NAT, IPv6 off.
- The router's MAC was read from the hypervisor's settings, not from the machine under test. That stands in
  for the router's label.
- The gateway under test is the router's address on a second adapter (macOS: an alias address). It is not
  the machine's default gateway. Management ran over the normal adapter.
- The host beyond the router is a network namespace inside the router VM, reached only through its
  forwarding (packets arrive with TTL 63, and the router's forward counters rise with the TCP session). It
  runs a small TCP server that sends a timestamp every 100 ms; the client logs the arrival times.
- "Unplugged" (criterion 3) means that the router's adapter was disconnected from the virtual switch. The
  machine's own link stayed up.
- Two captures per run: on the machine and on the router. A script lines them up with the calls. It also
  checks a 190 ms span before the first call: no request there, except in one unreachable run of W1, where
  Windows was still resolving an earlier ping.
- The planted MAC `3c:37:86:aa:bb:10` was not seen on either segment before the runs. With a static planted
  entry, a ping to the gateway went unanswered on every system.
- Not covered by this rig: a physical router and switch, consumer router firmware, Wi-Fi, a gateway that is
  the default route, Apple silicon, arm64.

## Windows

### Candidates tried

| Candidate | Outcome | Criterion that decided it |
|---|---|---|
| W1 `ResolveIpNetEntry2` | fail (Server 2022 and 11) | 2, static entry: 10 of 10 calls returned the planted MAC, and no request left the machine |
| W2 `DeleteIpNetEntry2`, then `ResolveIpNetEntry2` | pass on 1 to 6 as written (Server 2022 and 11) | all; see row 4 for the ping lost in the extended run |
| W3 `DeleteIpNetEntry2`, then `SendARP` | fail (extra run, 11 only) | 3: one of 10 calls took 1123.8 ms, limit 1100; 4: 1 ping lost during the 100 calls, baseline 0 |
| W4 `FlushIpNetTable2`, then `ResolveIpNetEntry2` | not run | to be tried only if W1 to W3 fail |

### Results

W2, both Windows versions unless a row says otherwise.

| # | Criterion | How measured | Result (pass/fail) | Evidence (excerpt or harness lines) |
|---|---|---|---|---|
| 1 | Correct | one call; expected MAC read from the hypervisor | pass | `summary calls=1 ok=1 expected=1 planted=0 other=0 no_answer=0 errors=0`, 4.5 ms and 16.6 ms |
| 2 | Fresh, dynamic wrong entry | `New-NetNeighbor` accepts only `Permanent`, so: `not plantable`. Instead the router answered one ARP request with the planted MAC, and Windows learned it as `Reachable`. 10 calls after one such entry, then 10 single calls with the entry learned again before each | not plantable by command; learned entry: pass | both versions, both runs: 10 of 10 `match=expected`, `planted=0`. Request and reply inside the window in both captures: Server 2022 19 of 20 with the default clock and 20 of 20 with the 0.5 ms clock; Windows 11 40 of 40. In the one other call the reply came 2.0 ms after the printed end; the 10 calls had exactly 10 requests and 10 replies, each reply before the next request |
| 2 | Fresh, static wrong entry | `New-NetNeighbor -State Permanent`, 10 calls | pass, known limit | `summary calls=10 ok=0 expected=0 planted=0 other=0 no_answer=10 errors=0`, `detail=...get=0,state=6,permanent_untouched`; the entry is `Permanent` with the planted MAC before and after. No request is sent |
| 3 | Unreachable | router's adapter disconnected from the switch, adapter status `Up` before and after, 10 calls | pass | `no_answer=10`, slowest call 1001.9 ms (Server 2022) and 1000.6 ms (11); requests in the capture, no reply |
| 4 | Harmless | 100 calls during 60 s of a `Test-Connection -Count 1` loop (about 110 pings per second) and a TCP session through the router; a baseline of 60 s before | pass for the 100 calls; ping loss in the extended run on 11 | 100 calls, two runs per version: `expected=100` each time, 0 pings lost, baselines 0; largest gap in a 100 ms TCP stream 107 ms, baseline 104 ms. Extended, same windows: Server 2022, 6200 calls, 0 lost; Windows 11, 7500 calls, 1 lost. All extended calls returned the real MAC |
| 5 | Service account | one-shot scheduled task as SYSTEM | pass | `user=WORKGROUP\<machine>$ cgo=0 goos=windows method=W2-delete-resolve`; `whoami`: `nt authority\system` |
| 6 | No cgo | harness line | pass | `cgo=0` |
| 7 | Time | the 100 calls of criterion 4 | recorded | Server 2022 `median_ms=15.7 max_ms=16.3`; 11 `median_ms=15.8 max_ms=16.3`. Outside this run one answered call took 514 ms: its reply arrived after 0.4 ms, and the Windows call returned late (1 of about 7000 answered calls on Server 2022, none of about 15000 on 11) |

The lost ping: the capture shows that echo request leaving for the all-zero MAC 30 microseconds before the
ARP request of the call that was running. Inferred: Windows used the entry while it was being replaced. The same
happened with the other candidates on Windows 11, one such frame for each lost ping and none in a baseline:

| Candidate (Windows 11) | Pings lost in the 100 calls | Extended calls | Pings lost in the extended calls |
|---|---|---|---|
| W1 | 0 | 3500 | 2 |
| W2, run 1 | 0 | 4000 | 1 |
| W2, run 2 | 0 | 3500 | 0 |
| W3 | 1 | 3500 | 2 |

At this rate a run of 100 calls shows a loss only by chance, so the pass of row 4 says little about it. No
TCP segment went to a wrong MAC in the three runs whose capture included TCP.

W1, other criteria: 1 pass; 2 with the learned wrong entry pass, 40 of 40 calls, 40 of 40 in both captures;
3 pass (slowest call 1000.8 ms); 4 on Windows 11 as in the table above, not run on Server 2022.

States offered to `New-NetNeighbor`, same answer on both versions:

```text
Stale, Reachable, Probe, Delay, Incomplete, Unreachable:
  Can only modify/create/delete Neighbor object whose State is Permanent
Permanent: accepted
```

### Capture excerpts (redacted)

Learned wrong entry, Server 2022, 0.5 ms clock, `pktmon` on the machine. The second reply is the planted one,
before the first call:

```text
21:04:48.064944 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
21:04:48.065340 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at 3c:37:86:aa:bb:10
table before the run: 192.168.1.1 3C-37-86-AA-BB-10 Reachable
call=1 start=2026-12-22T21:04:48.6325095Z end=2026-12-22T21:04:48.6345406Z ms=2.0 result=ok match=expected detail=method=W2-delete-resolve,get=0,state=5,delete=0,resolve=0,row_state=5,reach_ms=0
21:04:48.633324 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
21:04:48.633640 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
call=2 start=2026-12-22T21:04:48.6345406Z end=2026-12-22T21:04:48.636012Z ms=1.5 result=ok match=expected detail=method=W2-delete-resolve,get=0,state=5,delete=0,resolve=0,row_state=5,reach_ms=0
21:04:48.634981 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
21:04:48.635268 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
```

The lost ping, Windows 11, extended run with W2:

```text
21:15:46.699343 ICMP echo request 14645 > a4:2b:b0:11:22:9c
21:15:46.699811 ICMP echo reply   14645
21:15:46.709015 ICMP echo request 14646 > all-zero MAC   (no reply)
21:15:46.709045 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1
21:15:46.709362 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
```

## macOS

One Intel Mac on Ethernet. Apple silicon was not run.

### Candidates tried

| Candidate | Outcome | Criterion that decided it |
|---|---|---|
| M1 BPF device | pass | all of 1 to 6 met |

### Results

| # | Criterion | How measured | Result (pass/fail) | Evidence (excerpt or harness lines) |
|---|---|---|---|---|
| 1 | Correct | one call; expected MAC read from the hypervisor | pass | `summary calls=1 ok=1 expected=1 planted=0 other=0 no_answer=0 errors=0 median_ms=30.8 max_ms=30.8` |
| 2 | Fresh, dynamic wrong entry | `arp -s <gw> 3c:37:86:aa:bb:10 temp`, 10 calls, capture on the machine and on the router | pass | `summary calls=10 ok=10 expected=10 planted=0 ... median_ms=23.1 max_ms=34.0`; 10 of 10 calls have a request and a reply inside their window in both captures. The entry had corrected itself by the end of the run, so a second run planted it again before each of 10 single calls: 10 of 10 `match=expected`, 10 of 10 in both captures |
| 2 | Fresh, static wrong entry | `arp -s <gw> 3c:37:86:aa:bb:10`, 10 calls | pass | `summary calls=10 ok=10 expected=10 planted=0 ... median_ms=22.5 max_ms=28.9`; entry still `permanent` with the planted MAC afterwards; a ping through it went to the planted MAC and got no answer |
| 3 | Unreachable | router's adapter disconnected from the switch, machine's link `status: active` before and after, 10 calls | pass | `summary calls=10 ok=0 ... no_answer=10 errors=0 median_ms=1007.0 max_ms=1011.7`; 4 requests per call in the capture, no reply |
| 4 | Harmless | 100 calls during 60 s of `ping -i 0.2` and a TCP session through the router | pass | `summary calls=100 ok=100 expected=100 ...`; ping loss 0 of 300, baseline 0 of 300; largest gap in a 100 ms TCP stream 113 ms, baseline 114 ms. Extended: 1500 more calls over 36 s in the same window, `expected=1500` |
| 5 | Service account | root LaunchDaemon in the system domain | pass | `user=root cgo=0 goos=darwin method=M1-bpf` |
| 6 | No cgo | harness line | pass | `cgo=0` |
| 7 | Time | the 100 calls of criterion 4 | recorded | `median_ms=23.3 max_ms=36.2` |

### Capture excerpts (redacted)

Dynamic wrong entry, calls 1 and 2, `tcpdump` on the machine:

```text
call=1 start=2026-12-22T21:05:56.504975Z end=2026-12-22T21:05:56.527093Z ms=22.1 result=ok match=expected detail=mech=bpf,bpf_wait=rtimeout
21:05:56.526321 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
21:05:56.526957 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
call=2 start=2026-12-22T21:05:56.527164Z end=2026-12-22T21:05:56.550345Z ms=23.2 result=ok match=expected detail=mech=bpf,bpf_wait=rtimeout
21:05:56.549579 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
21:05:56.550235 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
```

## Linux

### Candidates tried

| Candidate | Outcome | Criterion that decided it |
|---|---|---|
| L1 `AF_PACKET` raw socket | pass | all of 1 to 6 met |

### Results

| # | Criterion | How measured | Result (pass/fail) | Evidence (excerpt or harness lines) |
|---|---|---|---|---|
| 1 | Correct | one call; expected MAC read from the hypervisor | pass | `summary calls=1 ok=1 expected=1 planted=0 other=0 no_answer=0 errors=0 median_ms=6.2 max_ms=6.2` |
| 2 | Fresh, dynamic wrong entry | `ip neigh replace ... nud stale`, 10 calls, capture on the machine and on the router | pass | `summary calls=10 ok=10 expected=10 planted=0 ... median_ms=11.5 max_ms=18.0`; 10 of 10 calls have a request and a reply inside their window in both captures; the wrong entry was still in the table after the 10 calls. Planted again before each of 10 single calls: 10 of 10 `match=expected`, 10 of 10 in both captures |
| 2 | Fresh, static wrong entry | `nud permanent`, 10 calls | pass | `summary calls=10 ok=10 expected=10 planted=0 ... median_ms=10.9 max_ms=14.0`; entry still `PERMANENT` with the planted MAC afterwards; a ping through it went to the planted MAC and got no answer |
| 3 | Unreachable | router's adapter disconnected from the switch, `carrier=1` before and after, 10 calls | pass | `summary calls=10 ok=0 ... no_answer=10 errors=0 median_ms=1005.9 max_ms=1006.8`; at least 4 requests per call in the capture, no reply |
| 4 | Harmless | 100 calls during 60 s of `ping -i 0.2` and a TCP session through the router | pass | `summary calls=100 ok=100 expected=100 ...`; ping loss 0 of 300, baseline 0 of 300; largest gap in a 100 ms TCP stream 101 ms, baseline 101 ms. Extended: 3500 more calls over 37 s in the same window, `expected=3500` |
| 5 | Service account | `systemd-run`, transient system unit | pass | `user=root cgo=0 goos=linux method=L1-af_packet` |
| 6 | No cgo | harness line | pass | `cgo=0` |
| 7 | Time | the 100 calls of criterion 4 | recorded | `median_ms=12.0 max_ms=18.0` |

### Capture excerpts (redacted)

Dynamic wrong entry, calls 1 and 2, `tcpdump` on the machine:

```text
call=1 start=2026-12-22T20:46:54.232681142Z end=2026-12-22T20:46:54.240592444Z ms=7.9 result=ok match=expected detail=mech=af_packet
20:46:54.236611 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
20:46:54.236893 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
call=2 start=2026-12-22T20:46:54.240640984Z end=2026-12-22T20:46:54.258629889Z ms=18.0 result=ok match=expected detail=mech=af_packet
20:46:54.252638 ARP request 00:1a:8c:00:00:01 > broadcast, who-has 192.168.1.1 tell 192.168.1.57
20:46:54.252916 ARP reply   a4:2b:b0:11:22:9c > 00:1a:8c:00:00:01, 192.168.1.1 is-at a4:2b:b0:11:22:9c
```

## Unknowns resolved

| Unknown (as listed in the W02b plan) | Answer | How observed |
|---|---|---|
| W1: does it send a request for a `Reachable` entry | yes | 5 calls on a correct and 40 on a wrong `Reachable` entry: one request and one reply per call |
| W1: and for a `Permanent` entry | no; it returns the entry's MAC and sends nothing | 10 of 10 calls on both versions; the entry stays unchanged |
| W1: how long it blocks with no answer, and the error code | about 3.2 s, then 67 | Server 2022, harness timeout raised to 12 s, 2 calls each with W1 and W2; `SendARP` (W3, 11) also returns 67, after 3.1 s |
| W1: administrator rights | not needed for W1; needed for W2 | Server 2022, standard user: W1 3 of 3 `match=expected`; W2 `DeleteIpNetEntry2 returned 5` |
| W2: does the delete interrupt the machine's traffic | rarely, yes: single packets | 1 ping lost in 7700 calls on Windows 11, sent to the all-zero MAC; 0 in 6400 calls on Server 2022; W1 and W3 do the same |
| W2: can the machine's own traffic re-learn the entry between the two calls | not seen | about 110 pings per second during the calls: no more than two requests above one per call in a whole run |
| W3: `SendARP` answers from the table when an entry exists | not checked | W3 always deletes a dynamic entry first; after the delete it sent one request per call |
| W4: `FlushIpNetTable2` drops every neighbour | not checked | W4 not run |
| `ReachabilityTime.LastReachable` as proof of a new answer | not usable | it reads 0, 500 or 1000 ms, and 500 for the planted `Permanent` entry too |
| Windows: can a non-permanent entry be planted | not with `New-NetNeighbor`. The older `CreateIpNetEntry` with a dynamic type returns 0, but about 30 ms later the table holds the real MAC | both versions for `New-NetNeighbor`, Server 2022 for the older call |
| L1: Wi-Fi | not checked | no Wi-Fi in the rig |
| L1: a bridge (`br0`) | works | address on `br0` over the Ethernet port: C1, C2 stale and C2 static all 100 percent `match=expected`, request and reply in both captures |
| L1: does the kernel's own entry change | a stale wrong entry is corrected by the reply if it is older than about 1 s, and stays if it is newer; a permanent one stays | `ip neigh` before and after: 10 of 10 unchanged when planted just before the call, 3 of 3 corrected when planted 2 s before |
| M1: `BIOCSETIF` without cgo | works as `unix.Syscall(unix.SYS_IOCTL, ...)` with `CGO_ENABLED=0` | every macOS call; no `biocsetif=` error |
| M1: read timeout | `BIOCSRTIMEOUT`; Go's poller does not accept the device | `bpf_wait=rtimeout` on every call; `unix.Poll` was not tried |
| M1: local-network privacy for a launchd daemon | no effect seen on macOS 15.8.1 | the daemon's requests arrive in the router's capture; the screen was not checked for a prompt |
| M1: Wi-Fi as well as Ethernet | Ethernet works; Wi-Fi not checked | no Wi-Fi run |

## Decision

**Gate passed** on criteria 1 to 6 as written, on Windows, macOS and Linux. Windows uses W2:
`GetIpNetEntry2`, `DeleteIpNetEntry2` for a dynamic entry, then `ResolveIpNetEntry2`.

- **Why not the others.** W1 returned a planted static entry without asking the gateway (criterion 2). W3
  exceeded the time limit once and lost a ping during the 100 calls (criteria 3 and 4, Windows 11). W4 was
  not run, because W2 passed.
- **The stale case on Windows is `not plantable`.** `New-NetNeighbor` accepts only `Permanent`. The run used
  a wrong entry that Windows learned from the router instead, and W2 returned the real MAC in every call.
- **The lost ping is accepted.** One in 7500 extended calls, beside about 110 pings per second. A guarded
  scan makes three calls, so at that traffic it is about one packet in 2500 scans. The other candidates that
  were run do the same.
- **Deadline.** One answered W2 call took 514 ms. A caller that sets a deadline under about 600 ms could take
  an answering gateway for a silent one. The default of one second is enough.
- **Known limit.** With a static gateway entry on Windows the result is `ErrNoAnswer`, and nothing is sent.
- **Still open, checked before W02c starts:** a gateway that is the machine's default route on Windows, where
  deleting its entry could also make Windows identify the network again. The rig did not cover it.
- **Not run, for the W05 lab proof:** Apple silicon, Wi-Fi, a physical router.
