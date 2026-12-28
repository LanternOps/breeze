# Handoff, round 2: server half of the web check in the network scan

- **PR:** none, as briefed. No comment was posted anywhere.
- **Branch:** `hold/15481-scan-ingest`, tip `3e741abd8e`. It contains `origin/main`; nothing newer was there to merge. 14 files, +885/-11, all in `apps/api`. No migration.
- This file replaces the one on `handoff/cloud-15481-scan-ingest`.

## For the release

- **Promote agents with the web check only after every API and worker process runs this build.** An older process refuses a result that carries `web` or `openPorts: null`, and that scan fails.
- **On a rollback, the worker goes back before the API.** The worker asks for the web check; once it no longer asks, no new answer carries the new keys. A scan already sent can still fail if the API goes back before its answer arrives.

## Text for the pull request

**Title:** `feat(api): request, accept and store the web check of a network scan`

**Body:**

> A network scan now asks the agent which open ports answer as a web server, and stores the answer with the port.
>
> - The scan request of a discovery profile carries `webCheck: true`.
> - An open port may carry `web`: absent (not checked), `null` (checked, no web server) or `{ scheme, tls?, checkedAt }`. `tls` is optional with https and refused with http. An unusable value is dropped alone, with one log line per scan.
> - `openPorts` says what the scan knows about a host's ports:
>
>   | `openPorts` | Stored ports |
>   |---|---|
>   | entries | replaced |
>   | entries with `openPortsPartial: true` | added and updated, none removed |
>   | `[]` | empty list |
>   | `null` | kept |
>   | key absent (older agent) | cleared after a port scan, kept when the scan did not scan ports |
>
> - When the stored and the reported MAC address are both known and differ, the address belongs to another device: only what this scan found is stored.
> - A host has one entry per valid port. An entry with a web server wins. A service name is cut to 64 characters.
> - The methods sent with a scan are recorded with its dispatch and decide whether ports were scanned, so an edit of the profile during a scan has no effect on it.
> - After a partial list or `null`, a device type from an earlier scan is kept. An unknown type still takes the new one.
> - Network change events do not record the web value, so a new `checkedAt` never makes an event look new.
>
> No migration: `discovered_assets.open_ports` and `discovery_jobs.network_dispatch` are already jsonb.
>
> **Release order:** promote agents with the web check only after every API and worker process runs this build. On a rollback, the worker goes back before the API.
>
> ### Evidence
> - Unit suites for discovery, queue schemas, baselines, result handlers and readers: 83 files, 1797 tests passed
> - `npx vitest run contract`: 291 files, 9650 passed, 3 skipped
> - 26 discovery, baseline and topology-discovery integration files, one at a time against real Postgres: all passed. The new `discoveryWebCheckIngest` file has 38 tests.
> - `pnpm pre-pr`: 57 checks passed. The full API typecheck did not finish (out of memory) and is left to CI. A typecheck of the 14 changed files passed.
>
> ### Not verified
> - The full API typecheck, the whole API unit suite and the remaining integration files (left to CI)
> - A scan by a real agent with the web check
>
> Refs #15481
>
> 🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Release note

Network scans now record which open ports answer as a web server. A scan that did not try every port no longer clears the open ports found by an earlier scan.

## What changed in this round

1. **Explicit signal.** The recognition by `[]`, partial list or `web` key is gone. `null` stays `null` through the API schema, the queue schema and JSON. Tested: a complete list of 135 and 445 next to a host with `null`; every host `null`; both again with the key absent.
2. **Changed MAC address.** Decided by Postgres inside the same UPDATE, with the normalisation of `nicMacMatches`. Tested with real Postgres: a partial list, `null`, a partial list without a port, a scan without port scanning, either MAC unknown, and the same MAC written another way. `device_changed` lists only the new device's ports.
3. **One entry per port, bounded.**
   - Done in the schema, so it holds for the replace path too. A web server wins, then a checked port, then the first entry.
   - Valid ports are 1 to 65535; other numbers are dropped.
   - `service` is cut to **64 characters**. The longest name the agent sends today is far shorter.
   - The merged list has at most 65,535 entries, tested with 70,000 stored entries.
4. **Edited profile.** Done without a migration. The sent methods are added to the existing dispatch record (`network_dispatch`), each method once because the column has a size limit. A job dispatched before this build has no methods there and falls back to the profile as it is now.
5. **Wiring test.** Deleting the call in `discoveryWorker.ts` turns 4 unit tests red. Leaving the call but not using the merge turns 1 red. Both were tried and restored.
6. **Stored non-numeric `port`.** Skipped in the merge, as are text, fractions, out-of-range numbers and entries that are no object. The scan is stored.
7. **Partial list and device type.** It was local, so it is done, in `applyPortCoverage`.
   - Held: a type an earlier scan stored, also one from before sources were recorded.
   - Not held: an unknown type, another device's type, or a type guessed from the vendor name only.
   - A manual type and a stronger source still win.

## Review

Review run: in-session reviewer subagent, once, on the first commit of this round, by reading only. No serious defect.

- **Fixed, with a test that failed first:** repeated methods in a profile could exceed the size limit of the dispatch record; an empty stored port entry (`null`) stopped the baseline comparison.
- **Tests added:** manual type, stronger source and vendor-name type after a partial list.
- **Left, see decision 1 below.**

The second commit (these fixes) had no further review.

## Checks

| Check | Result |
|---|---|
| Related unit suites | 83 files, 1797 passed |
| Contract tests | 291 files, 9650 passed, 3 skipped |
| 26 integration files, one at a time | all passed |
| ESLint on the changed files | passed |
| Typecheck of the 14 changed files | passed |
| `pnpm pre-pr` | 57 passed, 1 failed: API typecheck killed, out of memory |

All ran on the final code, `3e741abd8e`.

**Seen red first:** 12 unit and 10 integration tests before the change, then 2 unit tests for the review fixes. The following passed at once:
- the `null` round trip and the tests for `null` and a missing key, because the earlier rule gave the same result for those answers;
- the unknown-MAC and same-MAC tests, which guard what was already right;
- the type tests added after the review.

**Refused calls:** none.

## Not verified

- The full API typecheck, the whole API unit suite and the other integration files. **Without a pull request no CI has run on this branch.**
- **The agent's half of point 1: read, not run.** The agent branch at `5f982eae51` writes `openPorts: null` with the web check where it does not know the ports, which matches this side. Earlier commits of that branch leave the key out; such a host is read as an older agent's and loses its stored ports after a port scan, so only agents built from `5f982eae51` or later should be used with this.
- Both halves together, or any real device.
- Two scans writing the same host at the same moment (one SQL statement; no concurrency test).
- The web pages with the new key: checked by reading only, in round 1.

## Decisions for the owner

1. **The MAC address can be replaced or lost between two scans.** The check compares with the MAC stored now.
   - A scan that reports no MAC keeps the ports but stores "no MAC", as scans already did. If another device then answers with `null` or a partial list, the earlier device's ports and type are kept, and `device_changed` can list them.
   - The UniFi sync can also write a new MAC to an address without touching its ports, with the same result.
   - A complete list corrects both. Possible fix: keep the stored MAC when a scan reports none, and clear the ports where UniFi changes a known MAC. I left it because it changes how MAC addresses are stored, and the brief asks to keep the ports when a MAC is unknown.
2. **A held device type.** After a partial list or `null`, a real change of type that does not come from ports, such as one seen over SNMP, waits for the next complete list.
3. **AI tool.** Its scan does not ask for the web check. It has no job, so nothing is stored.
4. **Existing fault, not changed.** `designEvidence.ts` turns every stored `{ port, service }` entry into "no port", so Fleet Design evidence shows no open ports. This needs its own fix.
