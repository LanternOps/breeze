# Handoff: agent web check and causes (#15481)

PR: #15508, https://github.com/LanternOps/breeze/pull/15508 (branch `feat/15481-agent-web-check`, base `main`). Not merged, issue not closed.

## What it does
- Part 1: `agent/internal/tunnel/fetcherror*.go`, `httpfetch.go`, `heartbeat/handlers_httpproxy.go`.
- Part 2: `agent/internal/discovery/webcheck.go`, `scanner.go`, `scanner_bound.go`, `heartbeat/handlers_network.go`. `handlers_network_guarded.go` needed no change: it reads the same scan configuration. `ports.go` needed none either.
- The shared contract is unchanged. The server must accept these cases of it:
  - `web: { scheme: "https", checkedAt }` without `tls`: the device answers plain HTTP with 400 and speaks TLS, but no secure connection could be made (too old a version); or the system gave no verdict on the certificate.
  - `web` absent on a candidate port although `webCheck` was sent: the port could not be asked.
  - `openPorts` absent although `webCheck` was sent: the host was found by ARP or SNMP, but did not answer the ping, so its ports were not scanned.
- `checkedAt` is UTC with whole seconds and `Z`.
- An `http_request` failure that says nothing about the target (such as no free socket on the agent's computer) still has free text. The server needs a default for unknown text.

## Review
Review run: in-session reviewer subagent

One round over the full diff (correctness, silent failures, tests). Fixed:
- A port that could not be asked (no connection, no time left for the other scheme) was reported as `web: null`. It now stays without `web`.
- In a guarded scan the connect could wait for a second proof on the port's own time. The check now asks for a proof that is young enough for both.
- The web check has a limit of 2 minutes for the whole scan, so that something that accepts every connection cannot hold the other results back. What is left over stays without `web`.
- In a guarded scan on Windows and macOS, a certificate that matches the address and names a URL gets no `tls` value, because the system might fetch that URL by itself.
- `crypto/x509` and `tls.Client` are allowed in `webcheck.go` only.
- Two tests had little time to spare on a slow machine.

Left as it is, for the owner to decide: on Linux and macOS a device that is switched off in the same subnet gives `target_unreachable`, because the system reports "no route to host" for it.

## Checks
- `cd agent && go vet ./...`: clean.
- `go test -race ./internal/tunnel/... ./internal/discovery/... ./internal/netguard/...`: all pass.
- `go test -race` on `internal/heartbeat`, split in 6 groups: 2,557 pass, 16 skipped, 3 fail, no data race.
  - `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent` and `TestPrincipalClaimFromInstalledReceipt` fail the same way on an untouched copy of `main`.
  - `TestApplyDevUpdateAutoUpdatePolicy_PreserveLeavesAutoUpdateUntouched` shares global state with other tests and failed only in the split run. It passes alone and with its neighbours.
- `GOOS=windows` and `GOOS=darwin`, `CGO_ENABLED=0`: `go build ./...` passes, `go vet` and test compilation pass for the three changed packages.
- `pnpm pre-pr`: 58 passed, 0 failed, 0 skipped (includes golangci-lint).
- Each new behaviour test was seen failing first. Guards that were written with their code were also broken on purpose, one at a time, to see their test fail: only candidate ports, unchanged asset type, unchanged result without `webCheck`, proof before each connection, use of the binding, retry after a network report, "not asked" is not `null`.

## Seen red
- Part 1: all code tests failed before the classification existed.
- Part 2: JSON, device answers, port list, empty ports, concurrency, bound scan and report tests failed before the check existed.
- Broken on purpose, one at a time, each failed its test: candidate ports only; added ports kept out of the asset type; `webCheck` ignored in the scan and in the port list; no proof before a connection; dial without the binding; no retry after a report; proof too old for the connect; failed connection as `null`; no time left as `null`; certificate URL in a guarded scan.

## Refused calls
None. The pull request and both comments were accepted at the first try.

## Not verified
- Real devices, and a real guarded network.
- Windows and macOS: built (macOS without cgo), vetted, tests compiled, not run.
- The server side against this agent.
- `golangci-lint` and tests on the code of other platforms.

## Steps for a lab run
Use a profile without a port list and a server that sends `webCheck: true`. Test an unguarded and a guarded scan, on a Windows and on a Linux agent.
1. **Network printer** with 80, 443, 631 and 9100 open: nothing is printed. 9100 and 631 have no `web`. 80 and 443 have one. The type stays "printer". Repeat with a label printer that prints any bytes it gets on 9100.
2. **Printer with a slow or sleeping web server:** compare the first scan with a second one straight after. If the first gives `null`, 3 s is too short for it.
3. **UPS management card** (few sockets, slow TLS): the scan does not make it hang or restart, its own page opens during the scan, and `web` is right for 80 and 443. If `web` is missing, the card refused the connection straight after the port scan.
4. **Old switch** with TLS 1.0 only: 443 gives `https` without `tls` if it answers plain HTTP with 400, otherwise `null`. Opening its page gives `target_tls_failed`.
5. **Switch or access point with a self-signed certificate:** `untrusted`. Opening the page gives `tls_cert_untrusted` until verification is skipped.
6. **A device with a certificate from an internal CA** that names its IP address and that the agent's computer trusts: `trusted`. In a guarded scan on Windows or macOS there is no `tls` if the certificate names a URL.
7. **Hypervisor or NAS** (8006, 5000 and 5001, 10000): right scheme on each port; look at its log for one or two `GET /` from `BreezeRMM-Discovery/1.0` and no sign-in attempt or lockout.
8. **Firewall that accepts every connection** in front of a range: the scan ends, the check stops after 2 minutes, and the other results arrive.
9. **Causes:** open the page of a device that is switched off, one with the port closed, one in a subnet without a route, one behind a firewall that drops, an SSH port and a print port. Note the code for each, on Windows, macOS and Linux.
10. **Guarded scan:** change the switch port's network during the web check. The run ends without hosts and nothing is sent afterwards.

## Decisions for the owner
1. A device that is switched off in the same subnet gives `target_unreachable` on Linux and macOS (the system says "no route to host"), and usually `target_timeout` on Windows. The number is the same as for a real missing route. Suggestion: the page text for `target_unreachable` should also mention "switched off".
2. The web check uses the same TLS versions as the page proxy. A device with only an older TLS is not offered as a page that would then not open.
3. One host is asked for one port at a time. This is gentle on small devices, and slower on hosts with many open web ports.
4. The limit of 2 minutes for the whole check is an addition to the brief. Ports left over have no `web`.
5. The check accepts any certificate in one handshake and verifies it afterwards, instead of connecting twice.
6. The proxy test "closed during the TLS handshake" gives `target_connection_closed`, not `target_tls_failed`.
7. An answer that starts as HTTP but is malformed gives `target_not_http`.

One private note for the orchestrator: look at `agent/internal/heartbeat/monitor_net_bound.go`.

## Release note
Agent: opening a device's web page now says why it failed (no answer, refused, no route, secure connection failed, not a web page, too slow, connection closed). Network scans can check which open ports have a web page and whether the certificate is trusted.
