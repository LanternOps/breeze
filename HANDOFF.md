# Handoff: wave A1 (#15431), round 2

- **PR:** #15471, https://github.com/LanternOps/breeze/pull/15471. Not merged. `main` had not moved, so nothing was merged into the branch.
- **Branch:** `feature/15430-software-approve-and-deny/wave-15431`. The round 1 report is in this branch's history.

## Changes

| Point | Done |
|---|---|
| 1 | The test expects both queues to be asked and the write script to run, after clearing the earlier calls |
| 2 | Integration case: `a note that could not be deleted does not keep its old since` |
| 3 | An entry whose `db` differs from our connection's is ignored; without a readable `db` it counts. Unit cases for both directions and for unreadable numbers, one integration case with real workers on another number |
| 4 | Both plans send the editor to `services/serverFeatureNames.ts`, also 2b "Files" and task 7. The two tests are named in the contract |
| 5 | `FEATURE_QUEUES.policy_window` requires `stale-command-reaper` and `software-deployment-scheduler` (the name in the code). The scheduler's worker therefore passes `featureWorkerName()` |
| 6, 7, 8 | Written in the contract, in "What the server check does not cover", and in A10 |

Beyond the list:
- The contract got one sentence on the database number (point 3), so that it still describes the code.
- `featureWorkerName()` with the empty list is now asserted in the test for the empty list, so exactly two tests change with the first feature.
- The A1 section of the approve-and-deny plan names the scheduler's worker options.

A script compared the contract in both plans, ignoring line breaks: identical.

## Checks

| Check | Result |
|---|---|
| Unit: `serverFeatures`, `instanceRegistry`, `softwareDeploymentScheduler`, `processLocalState`, `agentCommandRelay*` | 12 files, 387 passed |
| Unit: `workerEntrypointClosure`, `workerRegistry*`, `serverFeatures` | 22 files, 414 passed |
| Integration: `serverFeatures`, `agentCommandRelayPermit`, `softwareDeploymentSchedulerSelection` | 3 files, 46 passed |
| `pnpm test:docs-automation` | 6 passed |
| `pnpm pre-pr` | 57 passed, **1 failed: the full API typecheck was killed for lack of memory, as in round 1** |
| Scoped `tsc`: the changed files and everything they import | no errors |

There are no unit files named `agentCommandRelayPermit`; its tests are the integration file. No integration files exist for
`instanceRegistry` and `processLocalState`.

## Seen red

- Before the code: the two unit cases and the integration case for the database number, and the two unit tests that expect
  the second queue.
- `noteFeatureSupport` as an empty function: `a feature of this version is asked on its own queues` fails, no queue asked.
- `noteFeatureSupport` that reads and does not write: the same test fails, the script ran 0 times.
- The script without `ARGV[3] == '1'`: the new integration case fails on real Redis, the old `since` stays.
- An unreadable `db` treated as another number: 18 unit tests fail.

## Not verified

- The full API typecheck, the whole API unit suite and the whole web suite: left to CI. No CI result was looked at.
- All contract tests, the unit tests of the six other workers and `agentCommandRelayWithdraw` ran in round 1 only.
- Two real environments on one Redis. The test uses workers on a second number.

## Decisions for the owner

1. **The specs still hold the old text.** `docs/superpowers/specs/vuln-patch/2026-12-27-deployment-policy-windows-spec.md` has a
   copy of the contract (one queue for `policy_window`, `services/serverFeatures.ts` for the list), and the approve-and-deny
   spec names the old queue. The task was about the plans, so they were not changed.
2. **Windows plan, wave 3b task 2** describes its integration test with an unnamed worker on `stale-command-reaper` only. It
   stays right, but the accepted case now needs a named worker on the scheduler's queue too. Not changed.
3. **"What the server check does not cover" stands only in the approve-and-deny plan.** The windows plan has no such section;
   the two new cases hold for `policy_window` as well.

## Release note

None.
