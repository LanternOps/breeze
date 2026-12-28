# Handoff, round 2: agent web check and causes (#15481)

PR: #15508, https://github.com/LanternOps/breeze/pull/15508 (branch `feat/15481-agent-web-check`, base `main`). Not merged, issue not closed.

## What it does
- Part 1: `agent/internal/tunnel/fetcherror*.go`, `httpfetch.go`, `heartbeat/handlers_httpproxy.go`.
- Part 2: `agent/internal/discovery/webcheck.go`, `scanner.go`, `scanner_bound.go`, `heartbeat/handlers_network.go`. `handlers_network_guarded.go` needed no change: it reads the same scan configuration. `ports.go` needed none either.
- The shared contract is unchanged. The server must accept these cases of it:
  - `web: { scheme: "https", checkedAt }` without `tls`: the device answers plain HTTP with 400 or a redirect to its own HTTPS, and speaks TLS, but no secure connection could be made (too old a version, or it wants a client certificate); or there is no verdict on the certificate. The second is usual in a guarded scan on Windows and macOS.
  - `web` absent on a candidate port although `webCheck` was sent: the port could not be asked, or was too slow to tell.
  - `openPorts` absent although `webCheck` was sent: not all of the host's ports were tried (it did not answer the ping, only SNMP showed it, or a time limit came first) and none was found open.
- `checkedAt` is UTC with whole seconds and `Z`.
- An `http_request` failure that says nothing about the target (such as no free socket on the agent's computer) still has free text. The server needs a default for unknown text.

## Round 2
All six points are done, `main` is merged twice (at the start and before the last push), no rebase or force-push.
1. A TLS attempt that ends without a byte is "silent". With a plain 400, or a redirect to HTTPS on the same port, `web` is absent. Both measured devices are in the table test.
2. The five added default ports are a second pass, on hosts that ARP, ping or an open port has shown, 1 minute at most (`webAddedLimit`), hosts in random order.
3. A guarded scan on Windows and macOS never calls the system verifier. `untrusted` is kept only for a self-signed certificate for another name. A self-signed one for the right address gets no `tls`: it may be installed as trusted, which only the system knows.
4. Plain redirect to `https://` on the same address, same or default port, where the port speaks TLS: `https` without `tls`. The redirect is not followed.
5. The neighbour table is read before and after the web check.
6. At most 16 verifications at once (`webVerifySlots`). A check waits up to 1 s for a place, then `tls` is absent.

An in-session reviewer read the new code once. Fixed after it: a port that is silent to one scheme and hangs up on the other is no longer `null`; a connect that failed on the agent's own computer no longer counts as "closed" for the added ports; the random order of hosts. Not changed: decision 8 below.

Seen red: every new test failed before its change. Also broken on purpose, each failed its test: a connect cut by the end of the pass or by a report counts as closed; TLS tried after an ordinary redirect on port 80; the empty list kept for a host that was not finished; "silent" ignored.

## Review (round 1)
Review run: in-session reviewer subagent

One round over the full diff (correctness, silent failures, tests). Fixed:
- A port that could not be asked (no connection, no time left for the other scheme) was reported as `web: null`. It now stays without `web`.
- In a guarded scan the connect could wait for a second proof on the port's own time. The check now asks for a proof that is young enough for both.
- The web check has a limit of 2 minutes for the whole scan, so that something that accepts every connection cannot hold the other results back. What is left over stays without `web`.
- In a guarded scan on Windows and macOS, a certificate that matches the address and names a URL gets no `tls` value, because the system might fetch that URL by itself.
- `crypto/x509` and `tls.Client` are allowed in `webcheck.go` only.
- Two tests had little time to spare on a slow machine.

Left as it is, for the owner to decide: on Linux and macOS a device that is switched off in the same subnet gives `target_unreachable`, because the system reports "no route to host" for it.

## Checks (repeated in round 2 on the final agent code, same results; `pnpm pre-pr` also after the last merge)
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
None. The service adds a "Generated by" footer to every comment, so the body of the `@strix-security review` comment is that line plus the footer. Only the line was sent. Check that the review started.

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
4. **Old switch** with TLS 1.0 only: 443 gives `https` without `tls` if it answers plain HTTP with 400 or a redirect to itself, otherwise `http` or `null`. Opening its page gives `target_tls_failed`.
5. **Switch or access point with a self-signed certificate:** `untrusted`. Opening the page gives `tls_cert_untrusted` until verification is skipped.
6. **A device with a certificate from an internal CA** that names its IP address and that the agent's computer trusts: `trusted`. In a guarded scan on Windows or macOS there is no `tls`.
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
8. `openPorts` cannot say which ports were tried. When it is not empty, a port that is missing may be closed or not tried: a host that only ARP showed (with ping on) lists only added ports, and a host that the 1-minute limit cut lists only those of the normal list. The contract was not changed. If the server needs the difference, it needs a new field.
9. A scan with `webCheck` can take up to about 3 minutes longer than one without: 1 for the added ports, 2 for the web check. Both are constants in `webcheck.go`.
10. A port that never answers one scheme and hangs up on the other stays without `web` on every scan, also when it is no web server. That is the careful answer.

One private note for the orchestrator: look at `agent/internal/heartbeat/monitor_net_bound.go`.

## Release note
Agent: opening a device's web page now says why it failed (no answer, refused, no route, secure connection failed, not a web page, too slow, connection closed). Network scans can check which open ports have a web page and whether the certificate is trusted.
