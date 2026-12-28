# Handoff, round 3: server half of the web check in the network scan

- **PR:** none, as briefed. No comment was posted anywhere.
- **Branch:** `hold/15481-scan-ingest`, tip `23d8f108e3`. `origin/main` was merged at the start of this round. 15 files, +1021/-12, all in `apps/api`. No migration.
- This file replaces those on `handoff/cloud-15481-scan-ingest` and `-r2`.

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
> - When the stored and the reported MAC address are both known and differ, the address belongs to another device: only the ports and the device type this scan found are stored, `unknown` included. A type a person set stays. MAC addresses are compared without regard to notation.
> - A host has one entry per valid port. An entry with a web server wins. A service name is cut to 64 characters.
> - The methods sent with a scan are recorded with its dispatch and decide whether ports were scanned, so an edit of the profile during a scan has no effect on it.
> - After a partial list without SNMP data, a stored scan type is kept against `workstation` or `router`, which the agent gives because a port is absent. Every other new type is taken.
> - Network change events do not record the web value, so a new `checkedAt` never makes an event look new.
>
> No migration: `discovered_assets.open_ports` and `discovery_jobs.network_dispatch` are already jsonb.
>
> **Release order:** promote agents with the web check only after every API and worker process runs this build. On a rollback, the worker goes back before the API.
>
> ### Evidence
> - Unit suites for discovery, queue schemas, baselines, result handlers and readers: 83 files, 1797 tests passed
> - `npx vitest run contract`: 291 files, 9650 passed, 3 skipped
> - 26 discovery, baseline and topology-discovery integration files, one at a time against real Postgres: all passed. The new `discoveryWebCheckIngest` file has 65 tests.
> - ESLint and a typecheck of the 15 changed files passed.
>
> ### Not verified
> - The full API typecheck (runs out of memory here), the whole API unit suite and the remaining integration files (left to CI)
> - A scan by a real agent with the web check
>
> Refs #15481
>
> 🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Release note

Network scans now record which open ports answer as a web server. A scan that did not try every port no longer clears the open ports found by an earlier scan.

## What changed in this round

1. **Device type no longer gets stuck.** The stored type is held only when the list is partial, the host has no SNMP data in the answer, and the new type is `workstation` or `router`. After `null` a new type is always taken. All cases of the brief are tested, and the case that sent `null` with `workstation` is gone.
   - Unchanged: an unknown stored type, or one from the vendor name only, takes the new type. A manual type and a stronger source still win for the same device.
2. **One rule for MAC addresses.** The rule of `macComparisonKey` in `assetApproval.ts`, written in SQL because the comparison runs inside the UPDATE. All 16 combinations of the four notations are tested as the same device, and another MAC in each notation as another device.
3. **Another device at the address.** The stored type becomes this scan's own answer: the reported type, else the vendor hint, else `unknown`. This holds for complete lists too. A type a person set stays, but the scan type behind it is cleared. `device_changed` gives the new type; its "previous state" still describes the earlier device, as intended.
   - **The ranking of sources does not apply here,** because the stored answer was about the earlier device. So `unknown` or a vendor hint also replaces a type from UniFi.
   - **A fix this made necessary:** when a scan drops an automatic link, the device gets its role back only if that role equals the asset's type. The type has already changed by then, so the check now also accepts the type from before the scan. Without it the new test fails.

## What the check of `classifyType` showed

`server` and `nas` also depend on an absent port, but only against a stored `printer` or `nas`: ports 9100 and 631, or 5000 with 5001, are looked at first. A partial list with 22 and 5432 can therefore turn a stored printer into a server until the next complete list. I kept to the two types named in the brief, because holding `server` in general would bring the stuck type back.

## Checks

| Check | Result |
|---|---|
| Related unit suites | 83 files, 1797 passed |
| 26 discovery integration files, one at a time | all passed |
| Contract tests | 291 files, 9650 passed, 3 skipped |
| ESLint on the changed files | passed |
| Typecheck of the 15 changed files | passed |

All ran on the final code, `23d8f108e3`. `pnpm pre-pr` was not part of this round; in round 2 it passed 57 checks and failed one, the API typecheck, which ran out of memory.

**Seen red first:** 1 unit and 21 integration tests. The role test was also seen red with only that fix undone. Passed at once: notations that differ only in case or dashes, another MAC in each notation, `router` without SNMP data, and an unknown type of the same device.

**Review:** no reviewer ran in this round. Round 2 had one, on its first commit.

**Refused calls:** none.

## Not verified

- The full API typecheck, the whole API unit suite and the other integration files. **Without a pull request no CI has run on this branch.**
- Both halves together, or any real device. Use agents built from `5f982eae51` or later; earlier commits of the agent branch leave `openPorts` out where they should send `null`.
- Two scans writing the same host at the same moment (one SQL statement; no concurrency test).
- The web pages with the new key: checked by reading only, in round 1.

## For the owner to know

1. **UniFi devices with two MAC addresses.** If the controller reports another MAC than the scan sees at the same address, each scan reads it as another device and replaces the UniFi type and the stored ports, until the next UniFi sync sets the type again. I read this from the code and did not test it.
2. **A port reported without `web`.** The newest agent commit (`916206be71`) leaves `web` out for a port that stays silent. A port that a list names without `web` loses the value stored earlier, with a partial list too. That follows the contract ("not checked").
3. **Same MAC, other notation, in events.** `networkBaseline.ts` compares MAC addresses by case only, so a change of notation still raises `device_changed`. Not changed here.
4. **AI tool.** Its scan does not ask for the web check. It has no job, so nothing is stored.
5. **Existing fault, not changed.** `designEvidence.ts` turns every stored `{ port, service }` entry into "no port", so Fleet Design evidence shows no open ports. This needs its own fix.
