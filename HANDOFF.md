# Handoff: DNS servers of an interface on Linux (#15139)

- **Pull request:** [15140](https://github.com/LanternOps/breeze/pull/15140), branch `fix/15139-linux-dns-busctl`, base `main`, not a draft. Not merged, issue not closed.
- **Premise:** held. `busProperty` demanded exactly one element of `data` and returned it, `readResolved` and `readNetworkManagerDNS` were its only callers, `readLinuxDNS` fell back to `resolv.conf`.
- **Files:** only `dns_linux.go`, the new `dns_linux_test.go`, and one adjusted test in `linux_test.go` (all in `agent/internal/collectors/networkcontext`).

## Answers

### 1 and 2. The format
`busctl` prints a property's value itself in `data`. Recorded against a Python service on a private `dbus-daemon` with `a(iiay)`, `a(isb)` and `aa{sv}`, zero, one and three entries, with **systemd 245, 249 and 255: the bytes are identical**, so one form is supported. Also recorded: the real systemd-resolved 255 and the real NetworkManager 1.46.0, with two veth interfaces in a container. The tests say where each fixture comes from. The format was proven by running the program; the source of `busctl` was not read.

### 3. resolved answers with nothing
The reader goes on to NetworkManager, then to `resolv.conf`. See the decisions on `FallbackDNS` and `CurrentDNSServer`.

### 4. Rows
- Index 0: no interface key. Order kept. Link-local IPv6 keeps its zone; without an interface it cannot be scoped and counts as unreadable.
- **An unreadable entry:** the others are kept and the section is `partial`. `resolver_entry_unreadable` when a server is missing: the IP history then treats the list as unknown and keeps the last one. `split_dns_unavailable` when only domains are missing: the server list is whole and is used. When no server is readable, the next source is asked, and its answer counts as complete.
- A failed read of `Domains` does not cost the servers either.
- Found on the way: the API refuses a **whole report** for two equal rows, a domain that is not a host name, or more than 64 domains per row. The real resolved does report such a domain (`my_corp.test`). The two bus sources now leave those out.

### 5. Readers, before and after

Example: a device with a local stub, LAN server `10.0.0.1`, VPN server `10.8.0.1`.

| Reader | Before | After |
|---|---|---|
| IP history, `agent/internal/heartbeat/network_context_legacy.go` into `ip_tracking.go`, stored as `device_ip_history.dns_servers` | `127.0.0.53` on every interface | `10.0.0.1` on the LAN interface, `10.8.0.1` on the VPN interface, none on an interface without a server; global servers on every interface; at most 8 |
| Web, `DeviceIpHistoryTab.tsx` | DNS servers are not a column, only searchable: a search for `127.0.0.53` finds the rows | A search for the real server finds them |
| Device IP history route, IP history AI tool, partner API inventory (`dnsServers`) | the stub | the real servers |
| Topology `resolvers` section (network context report, `packages/shared` validator) | `partial`, `split_dns_unavailable`, one row without interface, `isLocalStub: true`, `resolv_conf` | normally `complete`, one row per interface and server, with zone and domains, `isLocalStub: false`, `systemd_resolved` or `network_manager` |
| Network diagnostics: planner (`diagnosticPlanner.ts`, `originEligibility.ts`) and agent (`networkdiagnostic/runner.go`, `native.go`) | the stub is the only resolver; a plan bound to an interface cannot match it, because the row has no interface | the real servers of the interface are matched and asked |
| Topology graph | resolver rows make no relationships | the same |

`IsLocalStub` stays "the address is loopback". It is now true for bus rows only if resolved or NetworkManager itself uses a loopback server.

What changes in the DNS part of a diagnostic, from reading the code:
- More than two applicable servers of one family give `ambiguous_dns_context`. With the stub there was only ever one.
- A link-local DNS server is refused by the destination policy of the agent.
- A global server has no interface, so a plan bound to an interface still does not match it.
- Until the first new report arrives, a plan can still name the old stub and then ends as `unsupported_context`.

**One-time entry: yes, but not as a new history row.** The agent compares the DNS servers with its saved state, so after the update every address of every affected Linux device is sent once in `changedIPs`. The API finds the active row and **updates it in place**: no row is added, the daily new-row limit is not touched, first seen stays, and the old DNS value is not kept. Each device also sends one full network context report instead of an "unchanged" one.
Proposal: build nothing. The change is correct, happens once, and agent updates spread it out. One sentence in the release notes is enough: "Linux devices now show the DNS servers of each interface instead of the local stub."

### 6. NetworkManager
Tested with recorded answers: none, one, and three entries (VPN, ordinary, `nameservers` missing), plus the real answer. An entry without `nameservers` is skipped and is not an error. The real answer did not include a VPN connection.

## Seen red
Before the change, every test of the readers that expects rows, or an empty list, from the bus failed with "malformed OS evidence" or with the `resolv.conf` row. The tests added after the review (domains without data, domains not a list, domains not readable) failed against the first commit.

Mutations, one at a time, in a copy, with the tests that failed:

| Changed line | Failing tests |
|---|---|
| return first element (old bug) | TestReadResolved/no_server<br>TestReadResolved/one_server<br>TestReadResolved/one_server,_no_domain (+33 more) |
| missing data accepted | TestBusPropertyReturnsTheValueAsItIs |
| resolved: empty list accepted as final | TestReadLinuxDNSOrderOfSources/resolved_has_none,_NetworkManager_has<br>TestReadLinuxDNSOrderOfSources/neither_has_any<br>TestReadLinuxDNSOrderOfSources/resolved_has_none,_NetworkManager_is_absent |
| NM: empty list accepted as final | TestReadLinuxDNSOrderOfSources/neither_has_any |
| index 0 gets an interface | TestReadResolved/global,_IPv4_and_link-local<br>TestReadResolved/real_answer<br>TestReadResolved/loopback_server (+2 more) |
| zone dropped | TestReadResolved/global,_IPv4_and_link-local<br>TestReadResolved/real_answer<br>TestReadNetworkManagerDNS/real_answer (+2 more) |
| link-local without interface kept | TestReadResolved/link-local_without_an_interface<br>TestReadNetworkManagerDNS/link-local_without_an_interface |
| bad resolved entry stops the loop | TestReadResolved/wrong_address_length<br>TestReadResolved/octet_out_of_range<br>TestReadResolved/entry_of_another_shape (+1 more) |
| lost server not reported | TestReadResolved/wrong_address_length<br>TestReadResolved/unknown_family<br>TestReadResolved/octet_out_of_range (+6 more) |
| lost domain not reported | TestReadResolved/real_answer<br>TestReadResolved/domains_without_data<br>TestReadResolved/domains_are_not_a_list (+6 more) |
| nothing readable is not an error | TestReadResolvedRefusesAnUnusableAnswer/no_server_readable<br>TestReadNetworkManagerDNS |
| duplicates kept | TestReadResolved/repeated_server |
| NM: missing nameservers = unreadable | TestReadNetworkManagerDNS/vpn_entry,_and_one_without_nameservers |
| NM: bad server stops the reader | TestReadNetworkManagerDNS/unreadable_server |
| NM: ~ not stripped | TestReadNetworkManagerDNS/vpn_entry,_and_one_without_nameservers<br>TestReadNetworkManagerDNS/real_answer<br>TestReadNetworkManagerDNS/unreadable_domain (+1 more) |
| domain limit off by one | TestReadResolvedKeepsDomainsWithinTheReportFormat |
| domain not lowered | TestReadResolvedKeepsDomainsWithinTheReportFormat |
| order reversed | TestReadResolved/global,_IPv4_and_link-local<br>TestReadResolved/real_answer<br>TestReadResolved/server_order_is_not_address_order (+7 more) |
| octet range unchecked | TestReadResolved/octet_out_of_range |
| domains of the wrong link | TestReadResolved/one_server<br>TestReadResolved/global,_IPv4_and_link-local<br>TestReadResolved/real_answer (+5 more) |

## Checks

| Check | Result |
|---|---|
| `go test -race ./internal/collectors/... ./internal/netattach/... ./internal/networkdiagnostic/...` | passed, 8 packages with tests |
| `CGO_ENABLED=0 go test ./internal/heartbeat/ -run 'NetworkContext\|Legacy\|IPHistory\|IPChanges'` | passed, 53 tests |
| `CGO_ENABLED=0 go vet ./...` for linux and for darwin | passed |
| `bash scripts/check-windows-vet.sh` | passed, baseline unchanged |
| `golangci-lint run --new-from-rev=origin/main ./...` as CI runs it (v2.12.2, Go 1.26.12, cgo off) | 0 issues |
| `cd apps/api && npx vitest run contract` | 285 files, 9480 tests passed, 3 skipped |
| `pnpm pre-pr` | 55 passed, 1 failed: its Go lint step runs with cgo on and stopped at the missing `pcap.h`. The same lint with cgo off is the row above |

End to end, in a container: the built `LinuxReader` with the real `busctl`, resolved and NetworkManager returned the configured servers with interface and zone; the API validator accepted both sections and left the rows unchanged.

## Review (in-session reviewer subagent)
- Fixed: a failed `Domains` read discarded the servers. Added tests for that, for an ordinary IPv6 server, and for row keys and outcome after the interface keys are replaced.
- Not built, `linux.go` is outside this brief: see decisions 4 and 5.
- Checked and not possible through resolved: a server on `lo`. resolved answers "Link lo is loopback device".
- Kept on purpose: when no resolved server is readable, NetworkManager's answer counts as complete.

## Refused calls
None. All GitHub writes were accepted.

## Not verified
- An installed Linux device that reports to a server, and the web page with such a device.
- A real VPN connection in NetworkManager's `Configuration`.
- systemd-resolved older than 255 itself, and systemd 247. For 245 and 249 only the output of `busctl` was compared.
- Left to CI: the whole API and web unit suites, the integration suites, the broad race run on macOS.

## Decisions for the owner
1. **`FallbackDNS`.** When resolved has no server, it asks its fallback servers. They would then be the honest answer, but they are a built-in default and not a setting of the device, and the report has no way to say so. Not built. If wanted, it needs its own mechanism value.
2. **`CurrentDNSServer`.** It is the server in use now and changes when a server fails. As a list it would lose the others and make the IP history flap. Not built.
3. **Domains the report cannot carry** (an underscore, for example) are left out and the section is `partial`. A server whose only route-only domain was left out then looks like a general server to the diagnostic planner. Accepting such names in the API validator would solve it.
4. **`resolv.conf` fallback:** `parseResolvConf` still passes on a `search` name with an underscore, and a `nameserver` line that occurs twice. By the validator's rules the API then refuses the whole report. This is older than this change and was found by reading. A small follow-up can use the same helpers.
5. **Race in `LinuxReader.Resolvers` (`linux.go`):** if an interface with a link-local DNS server disappears between the two reads, the loop stops and later rows keep a raw `linux-ifindex:` key until the next report. It should drop that row and go on.
6. **DNS-only changes** do not wake the change watcher (it listens to link, address and route events), so a new server appears with the next regular collection.
7. **Diagnostics with three or more DNS servers** on an interface now end as `ambiguous_dns_context`. Decide whether the planner should take the first two.
