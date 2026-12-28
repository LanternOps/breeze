# Handoff: server half of the web check in the network scan

- **PR:** none, as briefed. No comment was posted anywhere.
- **Branch:** `hold/15481-scan-ingest`, tip `a31b03768f`, `origin/main` merged in. 12 files, +563/-7, all in `apps/api`. No migration.
- **Agent side read for reference:** `feat/15481-agent-web-check` at `307d26ad30`. The two halves were not run together.

## Text for the pull request

**Title:** `feat(api): request, accept and store the web check of a network scan`

**Body:**

> A network scan now asks the agent which open ports answer as a web server, and stores the answer with the port.
>
> - The scan request of a discovery profile carries `webCheck: true`.
> - An open port may carry `web`: absent (not checked), `null` (checked, no web server) or `{ scheme, tls?, checkedAt }`. `tls` is optional with https and refused with http. An unusable value is dropped alone, with one log line per scan. The rest of the scan is stored.
> - `openPortsPartial: true` adds and updates the ports in the list and removes none. The merge runs inside the UPDATE.
> - A host whose ports were not scanned keeps the ports an earlier scan stored. Before, a scan without port scanning cleared them.
> - Network change events do not record the web value, so a new `checkedAt` never makes an event look new.
>
> No migration: `discovered_assets.open_ports` is already jsonb.
>
> ### Evidence
> - Unit suites for discovery, queue schemas, baselines, result handlers and readers: 81 files, 1782 tests passed
> - `npx vitest run contract`: 291 files, 9650 passed, 3 skipped
> - 26 discovery, baseline and topology-discovery integration files, one at a time against real Postgres: all passed. The new `discoveryWebCheckIngest` file has 20 tests.
> - `pnpm pre-pr`: 57 checks passed, including ESLint. The full API typecheck did not finish (out of memory) and is left to CI. A typecheck of the 15 changed and directly dependent files passed.
>
> ### Not verified
> - The full API typecheck, the whole API unit suite and the remaining integration files (left to CI)
> - A scan by a real agent with the web check
>
> Refs #15481
>
> 🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Release note

Network scans now record which open ports answer as a web server. A scan without port scanning no longer clears the open ports found by an earlier scan.

## Answers

1. **Who gets `webCheck: true`.** Two places build a `network_discovery` payload.
   - `buildDiscoveryScanPayload` (`discoveryWorker.ts`): gets it. It serves every profile scan (scheduled, manual, baseline), both plain and guarded, and its results are stored.
   - The AI tool `network_discovery` (`aiToolsNetwork.ts`): does not get it. It has no job, so nothing is stored, and the raw answer goes to the model. An existing test pins its exact payload.
2. **Schema.** `web` is strict. The unusable value is dropped in `discoveredOpenPortSchema` with `.catch(undefined)`, so it becomes "not checked", never "no web server". The same schema runs when a result is queued and when it is read. `openPorts: null` is accepted too. `openPortsPartial` accepts only `true`; any other value refuses the result, because ignoring it would make a partial list look complete.
3. **From answer to row.** Shown against real Postgres, through the queue schema and a JSON round trip:

   | Agent sends | Stored |
   |---|---|
   | `web` absent, `null`, object | three different values |
   | entries, no partial field | replaces the stored ports |
   | entries with `openPortsPartial: true` | added or updated; unnamed ports keep `web` and `checkedAt` |
   | `[]` | `[]` |
   | `openPorts` absent, agent with web check | stored ports kept |
   | `openPorts` absent, older agent that scanned ports | NULL, as before |

4. **Did a scan without port scanning wipe the ports?** Yes, confirmed by a failing test. The rule is now in `jobs/discoveryPortCoverage.ts`. An empty `methods` list counts as "ports scanned", because the agent then uses defaults that include it.
   The job does not record whether the agent understood `webCheck`. The server recognises such an agent by a `[]`, a partial list or a `web` key anywhere in the answer.
5. **Readers.**
   - `networkBaseline.ts`: ports are not compared. They were copied into the event state, which is part of the repeat check, so `web` is now left out there. A first scan with 8006, 8080, 8443, 9443 and 10000 on an existing baseline, and a second with a later `checkedAt`, raise no event and no alert.
   - A changed asset type is still a change. The agent branch classifies without the extra default ports, so they should not cause one.
   - `routes/devices/network.ts` and `routes/discovery.ts` pass the value through unchanged.
   - Exports: `open_ports` is already excluded from the tenant export and from the partner export's change detection.
   - `designEvidence.ts` is not changed. It already turned every `{ port, service }` entry into "no port" before this work, so Fleet Design evidence shows no open ports. This needs its own fix.
6. **Size.** `web` adds at most 128 bytes to a port. A merge keeps one entry per port number and only stored ports from 0 to 65535. The existing 5 MB limit on a result still applies.

## Review

Review run: in-session reviewer subagent. It ran on the first version, before the partial list and the final "absent" rule were added; those later commits had tests but no second review.

- **No important defect in the API code.**
- **Important, agent side:** port 8443 could turn a workstation into a server and raise an event. Settled in the agent branch, by reading its code.
- **Test gap:** keeping ports was covered only by integration tests. Unit tests were added.
- **Nits recorded under "Decisions for the owner":** profile edited during a scan, reused address, mixed versions.

## Checks

| Check | Result |
|---|---|
| Related unit suites, final code | 81 files, 1782 passed |
| Contract tests | 291 files, 9650 passed, 3 skipped |
| 26 integration files, one at a time | all passed |
| ESLint on the changed files | passed |
| Scoped typecheck, 15 files, final code | passed |
| `pnpm pre-pr` | 57 passed, 1 failed: API typecheck killed, out of memory (twice) |

The contract, integration and `pre-pr` runs came before the last two commits: a type-only fix in `discoveryPortCoverage.ts` and a merge of three dependency bumps from `main`.

**Seen red first:** 19 unit tests; the two "keeps the ports" integration tests; 3 unit and 5 integration tests for partial lists; the case of a host left out by the port scan, by restoring the older rule. `discoveryNetworkGate` failed once because it lists the exact payload keys; `webCheck` was added to that list. The scoped typecheck found type errors in a new test, now fixed.

**Refused calls:** none.

## Not verified

- The full API typecheck, the whole API unit suite and the other integration files. **Without a pull request no CI has run on this branch.**
- Both halves together, or any real device.
- Two scans writing the same host at the same moment (the merge is one SQL statement; there is no concurrency test).
- The web pages with the new key: checked by reading only.

## Decisions for the owner

1. **An answer that shows no sign of the web check.** If a new agent's whole answer has no `[]`, no partial list and no `web` key, it looks like an older agent's, and a host without `openPorts` loses its stored ports. Example: one host with only port 22 open, another only partly scanned. A marker on the whole answer would close this; it needs a contract change.
2. **Mixed versions during an update or rollback.** A new worker can ask for the web check while an older API process receives the answer. The older schema refuses `web`, and that scan fails. The next scan works once all processes are updated.
3. **Reused addresses.** Assets are identified by address. If another device takes the address, a scan without port scanning keeps the previous device's ports. This follows the brief; clearing them on a changed MAC address would be a small addition.
4. **Profile edited during a scan.** The methods are read when the result is stored, not when the scan was sent. Adding or removing port scanning in between can clear or keep ports once.
5. **AI tool.** It does not ask for the web check (see answer 1).
