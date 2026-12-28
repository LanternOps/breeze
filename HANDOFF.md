# Handoff, rounds 4 and 5: agent web check (#15481)

PR: #15508 (branch `feat/15481-agent-web-check`, base `main`), head `5f982eae51`. Not merged, issue not closed. Lab steps and earlier decisions: `HANDOFF.md` on `handoff/cloud-15481-agent-r2`. The table of round 3 is replaced by the one below.

## Round 4
1. `TestBoundWebCheck_ThroughTheRealDialer` covers both values of `systemMayFetch`. The tests of the discovery package use an empty root pool, never the store of the computer. The package also passes on Linux with the Windows/macOS value.
2. Where HTTPS is tried first, a redirect to `https://` on another host or name, same or default port, is a weak hint. No lookup, not followed. Both devices are in the table test.
3. A certificate for another name is `untrusted` in a guarded scan on every system.
4. A test checks the connect time that reaches `openers.dialTCP` at the end of the second pass. No code change was needed; the test fails when the time is not shortened.
5. `webScanLimit`: the added ports and the web check end 12 minutes after `Scan` or `ScanContext` began, or are skipped.
- Also: CI formats with Go 1.26.12, and one test table was formatted differently by a newer Go. It is now written so that both agree.

## Round 5: `openPorts` with `webCheck: true`
| `openPorts` | `openPortsPartial` | Meaning |
|---|---|---|
| entries | absent | complete list |
| entries | `true` | these are open; a port that is missing is unknown |
| `[]` | never | every port tried, none open |
| `null` | never | none found open and not every port tried, or not port-scanned |

- The key is on every host. Without `webCheck` nothing changed, and the key can be absent as before.
- With `null` the key stands at the end of the host object; the order of keys has no meaning.
- Ports are listed once when ranges or subnets overlap. The port scan itself still connects once per range that names the port; the web check asks once.

## Checks
- `go vet`, `go test -race` for tunnel, discovery, netguard: pass. Heartbeat in 6 local groups: 2,557 pass, 16 skipped, the same 3 failures as in all rounds.
- Windows and macOS: build, vet, test compilation pass. `pnpm pre-pr`: 58 passed.
- CI on the head: Windows agent job, agent lint and both race shards pass. Other CI jobs had not all ended.
- Seen red first: all new behaviour tests except the one of point 4, see there.

## Left
- `main` moved after the last push (agent dependency updates among it). It merges without a conflict; it was not merged again, so that the checked head stays.
- The 12 minutes count from the start of the scan on the agent, not from when the server sent it. SNMP, host names and the physical collection come after the web check and are not covered by the limit.
- Not verified: real devices, a real guarded network, a run on macOS, the server side. No second reviewer in rounds 3 to 5.
- One `@strix-security review` comment covers both rounds, after the last push. The service adds a footer to it. Check that the review started.
