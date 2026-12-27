# Handoff, round 2: wave 1a of #15447 (#15448)

**PR:** #15474, https://github.com/LanternOps/breeze/pull/15474, open, not merged. Tip: `efe03b9903`.

## Changes

1. `expectRowLockedBeforeCommand({ resultId, commandIds }, path)` probes every command with `NOWAIT` while the path waits for the row, and refuses an empty list. Two new helper tests: the loop over two rows, and a wait for another lock. The doc comment names what it does not show: the row first and then the device or the deployment, and a later transaction that takes the command first.
2. `2027-03-02-135000-deployment-results-window.sql`: `SET LOCAL lock_timeout = '5s';` before the `ALTER TABLE`.
3. `fleetDeploymentRequests.test.ts`: the title says that the test covers one call.
4. Plan: the four statements corrected at their places; wave 5 refuses a repeated request id with another schedule type; the new signature of the helper.

`main` had not moved at the push. Both migration names sort after its newest file, `2027-03-02-130100`.

## Checks

| Check | Result |
|---|---|
| `softwareDeploymentPolicyWindowStatus.integration.test.ts`, with the 5 helper tests | 13 passed |
| Migration unit suites and `fleetDeploymentRequests` | 3554 passed |
| First migration replayed twice | no error |
| The same beside an open reader of the table | gives up with a lock timeout, as wanted |
| `pnpm db:check-drift` | clean |
| `pnpm test:docs-automation` | 6 passed |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck was killed for lack of memory again |
| Scoped `tsc` over the changed files and their imports | clean |

## Seen red

- The loop test against the helper of round 1: "promise resolved instead of rejecting". The same when the new helper probes the last command only.
- The test for another lock, with that check removed.

## Not verified

- The full API typecheck, the whole unit suites and the other integration files: left to CI, which was not watched.
- The contract suites and the other integration files of round 1 were not run again; no product code changed except the migration.

## Release note

None.
