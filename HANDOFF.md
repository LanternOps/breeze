# Handoff: a patch scan that finds nothing is reported and stored

**PR:** #15253, https://github.com/LanternOps/breeze/pull/15253
**Branch:** `fix/empty-patch-scan-is-reported` · not merged

## Decisions for the owner

1. **A scan where one provider failed beside a clean one still counts as a scan.** If at least one source was covered, the report sets the time, as the brief says. Example: Windows Update fails, Chocolatey is clean and the installed list goes up; a device without any patch row then reads as scanned and compliant. The report has no field that says a provider failed, so the server cannot tell. Closing this needs a new field from the agent. The new empty upload itself does not add to it: any scan error stops it.
2. **Deferred updates block the time (narrower than the brief).** When the allowance for new catalog rows refuses an update, the scan time is not set. Otherwise a device whose updates were all deferred would read 100 %. The next scan that is stored completely sets it.
3. **A new install that takes over a device row clears the column.** The brief says no other write touches it. That step already deletes the device's patch rows, so keeping the time would call the new install scanned. The older proof (a completed scan command) can still count there, as before.
4. **The device page can show a newer time beside notes from an older scan.** Time and status follow the newest scan. The notes on per-user apps and third-party failures still come from the last requested scan, because a scheduled report carries no such detail. I kept them: hiding them could hide a failure that is still there.
5. **dnf/yum with unreachable repositories.** The provider trusts exit code 0. If a repository is configured to be skipped when unavailable, dnf may exit 0 with an empty list, and that would now be reported as an empty scan. Suspected from the code, not reproduced. apt has a check for this (a stale index is a failed scan); yum has none. A separate change could add it.
6. **The device row stays locked while the report is stored.** The brief asks for the same transaction, and the lock order asks for the device row first. A very large first report can make that device's next heartbeat write wait. Not measured.

## Answers the brief asks for

**Is the premise true?** Yes, both parts.
- An empty Linux scan sent nothing: the new Go tests for apt and yum failed with "got 0 uploads".
- Pending rows stay until the pending route is called. When it is called with an empty full list, the rows of the covered sources become missing. That server half already worked; only the call was absent.

**Which callers already reported an empty result?**

| Caller | Before | Now |
|---|---|---|
| Scan command (`handlePatchScan`) | yes; it uploads by itself, also with no covered source | unchanged |
| Rescan after an install (`runPostInstallRescan`) | no | yes |
| Inventory refresh command | no | yes |
| Scheduled scan, start-up, resume after assignment | no | yes |

The last three rows go through `sendPatchInventory`. The scan command uploads nothing when the scan failed without results, unless an installed listing is complete.

**Does the combined `PUT /patches` of old agents prove a full scan?** No. Its body has neither `full` nor covered sources, so an empty list can also be a failed scan. It does not set the column.

**Copies and resets of device columns**
- Organization move: the value moves with the device, like its patch rows. Right.
- Re-enrollment in place: the patch rows are kept, so the time is kept. Right.
- New install on the same row: patch rows are deleted and the time is cleared (decision 3).
- Restore of a removed device: only the lifecycle columns change; time and patch rows stay. Right.
- New device row: empty.
- Tenant export: the column is included.

**Old and new versions together**
- New agent, older server: the pending schema already accepts an empty list with `full` and the covered sources. Old rows become missing; the time is not stored.
- Older agent, new server: as before, the two older proofs still count.

## What a user notices

- **After the server update:** a device that reports a full scan with covered sources gets its scan time. The newest true time shows on the compliance page, in the device list and on the device page. An up to date Linux device on an old agent still reads "Not scanned", unless someone runs a patch scan on it.
- **After the agent update:** such a device reads as scanned and 100 % after its next scheduled scan. Updates installed outside Breeze leave the pending list at the next scan, even when nothing is left to report.

## Short test on real machines

**Ubuntu and Rocky/RHEL, all updates installed**
1. Update the agent and take a device that reads "Not scanned".
2. Wait for the scheduled scan or restart the agent. Do not use the scan button: that path already reported empty results.
3. Expect: 100 % and a scan time on the device page, in the device list and on the Patches page.

**Ubuntu, five updates pending**
1. Let Breeze show the five pending updates.
2. Install them by hand with `apt`.
3. Wait for the scheduled scan or restart the agent. Expect: the five are gone from pending and the device reads 100 %.

**Rocky/RHEL, extra check for decision 5**
1. With updates pending, make a repository unreachable that has `skip_if_unavailable` set, and restart the agent.
2. Expect: the pending updates stay. If they disappear, decision 5 is real.

## Release note

Linux devices with no outstanding updates now show as scanned and compliant instead of "Not scanned", and updates installed outside Breeze leave the pending list at the next scan. This needs the new agent version.

## Review summary

Review run: in-session reviewer subagent. No defect found in the main path; six findings.

| Finding | Result |
|---|---|
| A partly failed scan counts as proof | the brief's rule; decision 1 |
| Device page mixes two scans | wrong comment corrected; decision 4 |
| Deferred rows did not block the time | fixed, with a test |
| dnf may hide a failed repository | not confirmed; decision 5 |
| Longer lock on the device row | follows from the brief; decision 6 |
| Missing tests | added: deferred rows, one failed provider beside a clean one |

The review ran before the fixes; the fixes had no second review.

## Checks

Commands and results. "First merge" is the branch with the then current `main` merged in; the last merge of `main` touched no patch, agent or migration file.

| Check | Result |
|---|---|
| `go test -race ./internal/heartbeat/... ./internal/patching/...` | `patching` passes. 3 tests fail in `heartbeat` and `patching/linuxsession`; the same 3 fail on an unchanged `main` in the same environment (below) |
| `go test -race ./internal/heartbeat/ -run '…Patch…'`, final agent code | pass |
| `GOOS=windows go vet` and `GOOS=darwin go vet` of `internal/heartbeat` | pass |
| New database suite `patchEmptyScanReport`, through the real routes | 7 of 7 |
| Database suites for patches, the device list's patch column, tenant export and install boundary, first merge | 66 files, 561 tests pass |
| API unit suites of the changed files, last merge | 54 files, 1364 tests pass |
| `npx vitest run contract`, before the first merge | 286 files, 9491 pass, 3 skipped |
| `pnpm db:check-drift`, before the first merge | pass |
| `node --test .github/scripts/*.test.mjs` | 1651 of 1652; the failure was a missing line in `integration-suites.txt`, added since. That file now passes 26 of 26 |
| `pnpm pre-pr`, first merge | 58 of 59; the API typecheck ran out of memory |
| API typecheck, source files (`tsconfig.src.json`), last merge | pass |
| API typecheck, all test files | **not completed** (out of memory), left to CI. The changed test files were checked on their own and pass |

The 3 Go tests that also fail on `main` here: `TestDesktopStreamStartAfterAllowStartsAndReportsUserConsent`, `TestPrincipalClaimFromInstalledReceipt`, `TestListIsQuietOnABoxWithNoGraphicalSession`.

## Seen red first

- Go: empty scan for apt and yum ("got 0 uploads"), the rule itself, and "upload fails, retry armed" ("uploads = 0, want 1").
- Database suite: 4 of 6 failed with only the column in place; 2 of 6 after the write and the proof; none after the page changes.
- Deferred updates: failed because the time was set.
- **Not red first:** the Go cases where nothing may be sent passed before the change; they guard against sending too much. The API unit tests were written after the code. They were checked by breaking it: never setting the time failed 2 tests, always setting it failed 33.

## Not verified

- No real Linux, Windows or macOS device; no old agent or old server binary. Compatibility is read from the code and the schema.
- The dnf behaviour in decision 5 and the lock effect in decision 6.
- The API typecheck of all test files ran out of memory twice and is left to CI. Source files and the changed test files pass.
- The full API, web and Go suites are left to CI. CI results were not awaited.

## Refused calls

None. The pull request and both comments were accepted at the first try.
