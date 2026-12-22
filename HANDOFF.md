# Handoff: wave #14572 (W10 of #13883)

**PR:** #14940, https://github.com/LanternOps/breeze/pull/14940 (branch `feature/13883-agent-hot-path/wave-14572`, base `main`). Not merged. CI had not reported when this was written.

All three parts are done; every premise in the brief still held, so none was aborted. One commit per part, one commit of review fixes, two merges of main.

## Answers the brief asks for

**Statements for one tick** ("before" = the kept tests on the old source files)

| Tick | Before | After |
|---|---|---|
| A, script monitors, nothing due, 2 monitors x 10 devices: all statements | 123 | 7 |
| A, policy and group reads: 2x10 / 1x10 / 2x3 | 60 / 30 / 18 | 3 / 3 / 3 |
| A, statements that name an offline device | 11 | 0 |
| B, network checks, policy and group reads: 2 checks / 1 check x 10 devices | 15 / 9 | 3 / 3 |
| B, checks that reach only the tenth device: 2 / 1 | 87 / 45 | 21 / 21 |
| C, security scans, all statements: 2 policies x 10 devices / 2x3 / 1x10 | 84 / 28 / 43 | 6 / 6 / 5 |

**What still grows.** A: the batch is 500 devices; one group check per device reached through a group by a monitor that acts, once per device; sending a due probe costs what it did. B: the search for another alert device is still one by one, now once per device for all checks. C: one expansion statement per assignment, and winners are still resolved before the schedule checks whether a scan is due.

**Offline.** `devices.status = 'online'`, the test `dispatchScriptToDevice` already applied to these probes.

**Skipped tick.** It writes nothing. Whether a probe is due depends on the age of the newest execution. A returning device gets one probe on the next tick if its interval has passed, otherwise when the rest has passed. No burst, no lost interval (tested).

**Same winners.** Tested on one shared fleet: reviewed-group members, replace links, device-level override, partner-wide policy, a device in another organization of the same partner; plus filters, parent policies, exact ties, special organizations and 501 devices.

**Old and new side by side (one-off, not committed).** 32 integration files, 751 comparisons, 748 equal, 3 different:

| Compared | Calls | Different |
|---|---|---|
| Monitors, resolver reading for itself | 363 | 1 |
| Monitors, resolver given a policy set | 249 | 2 |
| Network check: rule evaluation | 24 | 0 |
| Network check: handler's choice of device | 29 | 0 |
| Security winner at claim | 54 | 0 |
| Security winner in the schedule | 32 | 0 |

The 3 come from two parity tests that pass in a doctored policy set or hierarchy on purpose (`devicePolicySetResolverParity`, `deviceHierarchyResolverParity`). Rerunning only those tests reproduced exactly those 3. That run also had 18 failing tests, all statement counts, because the comparison adds statements; the same four files passed without it.

**The brief and the code differ in one place.** The network-check handler has no call to `resolveMonitorOverrideForDevice`. What it repeated was the choice of the alert device (`resolveNetworkCheckAlertDeviceForMonitor`); that is what was removed.

## Review

Review run: in-session reviewer subagent. No critical or important findings, six minor, all fixed. The one with an effect: a device moved between two reads of the same tick could be probed twice. Details are in the PR comment.

## Checks

- `npx vitest run --config vitest.integration.config.ts` on 36 related files (monitors, network checks, security scans, alert evaluation, policy-set parity, agent hot-path budget): 496 passed, 1 skipped. This was before the review fixes.
- The same command on the four files for this change, after the review fixes: 33 passed.
- `npx vitest run` on 349 unit and contract files, before merging main and the review fixes: 9,708 passed. On the 91 files nearest the change, after both: 1,571 passed.
- `pnpm pre-pr`: 56 passed (eslint for the API included), **1 failed: the API typecheck was killed for lack of memory**. It did not pass here and is left to CI. A smaller typecheck of the 24 changed files and all they import found 0 errors.
- `node --test .github/scripts/integration-suites.test.mjs`: 26 passed.

**Seen red:** all count tests and the offline test on the old source; the C winner tests on the old source, only because the function did not exist; the moved-device test before its fix; the monitor tie test with the batch's ordering removed. The A and B winner tests and A's interval tests also pass on the old source, as they should.

**Refused calls:** none.

## Not verified

- The full API typecheck: killed for lack of memory. CI decides it.
- The full API unit suite, the web suite and the other integration shards: left to CI.
- The 36-file integration run was not repeated after the review fixes; the four files for this change were.
- Run time or load on a real fleet, and a run against a live agent.

## Decisions for the owner

1. **Catch blocks without a savepoint in `networkCheckAlertSweep.ts` (older than this PR).** By reading, a SQL error in one check aborts the organization's transaction, so its other checks miss that tick. Not reproduced. Left alone because it changes error handling outside the brief. Recommend a small follow-up.
2. **`devicesConsidered` now counts online devices only.** Taken as fine because offline devices are no longer looked at. Say so if a dashboard or log query depends on the old number.
3. **Exact ties between security policies** now go to the lowest assignment id, in the schedule and when a scan is claimed. The order was undefined before.

Nothing is left running: the test stack and the container daemon are stopped.
