# Handoff: cloud-15406-patch-job-running

PR: https://github.com/LanternOps/breeze/pull/15428 (`fix/15406-late-patch-result`), open, not merged. Issue not closed.

## Answer in short

- **Cause, verified in the code history and by a test:** a device that reconnects gets its queued `install_patches` in a heartbeat response and answers such a command over HTTP. In 0.133.0 `install_patches` was missing from `REGISTRY_DISPATCHED_COMMAND_TYPES` in `apps/api/src/routes/agents/commands.ts`, so the command became final and `handleInstallPatchesResult` was never called. Nothing logged that. (Checked in the tags v0.131.0, v0.132.0 and v0.133.0.)
- **Already fixed on `main`** by commit 565711460c (#14131), first in v0.134.0-rc.1. It had no test for a late device.
- **Minutes against days:** no difference. With the entry removed, a device 26 minutes late and one 6 days late fail in the same way; with it, both close.
- **The one late job that closed:** its answer probably came over the WebSocket, whose handler set had `install_patches`. *Inferred.*
- **Online jobs finish** because the job's own task polls the command row and records it. *Verified in code.*
- **#10418:** the same fault is *inferred*, not shown.

The PR therefore adds: a repair for jobs that are already stuck, a warning for a final command that closes no row, closing of the remaining ways to end without rows, and the missing tests.

## Every way the command becomes final

Paths are under `apps/api/src`, lines at the PR tip. All read in code; "tested" = integration test in or near this PR.

| Way | Where | Handler called? | Closes the rows? |
|---|---|---|---|
| Result over WebSocket | `routes/agentWs.ts:3164` | yes, in the transaction of the status change | yes, tested |
| Result over HTTP | `routes/agents/commands.ts:160`, `:764` | since v0.134.0; **no in 0.133.0** | yes now, tested |
| Several stored results after a reconnect | agent outbox sends them one by one | as the two rows above | yes |
| Result twice | second status change matches no row | no | nothing changes, tested |
| Result the server cannot process | `routes/agentWs.ts:3190`, `routes/agents/commands.ts:816` | yes, rolled back; command parked `failed`, may be sent again | on the second send; otherwise **now by the repair** after 7 days, tested |
| Reaper, execution time over or delivery deadline passed | `jobs/staleCommandReaper.ts:810` → `:281` | yes, same transaction as the status change | yes; if it fails, both roll back and the next pass retries, tested |
| Operator marks it failed | `routes/devices/commands.ts:1481` | yes, same transaction | yes |
| Agent says it never received it | `services/commandReconcile.ts:388` | yes, separate transaction | yes; if that one fails, **now the repair** |
| Cancel | `services/commandCancelPropagation.ts:309` | yes | yes; callers with `isolateFailures` can leave rows open, **now the repair**, tested |
| Refused at claim time | `services/commandClaimEligibility.ts:1387` | yes, in the claim transaction | yes |
| Update ring disabled or deleted | `services/updateRingQueuedWork.ts:161` | yes | yes |
| Replaced by the next occurrence | `jobs/patchSchedulerWorker.ts:304` | yes, separate transaction | yes; if that one fails, **now the repair** |
| Device decommissioned | `services/deviceDecommission.ts:60` | yes for waiting commands; sent ones end by result or reaper | yes |
| Device moved to another organization, command waiting | `services/deviceOrgMove/moveDeviceOrgInTransaction.ts:723` | yes | yes |
| Same, command already sent | result routes | yes, but it does not find the job | no; **now logged, and closed by the repair**, tested |
| Device installed again | `services/deviceInstallBoundary/handlers/commands.ts:79` | yes | yes |
| Device deleted, or command removed by retention | rows or command are gone | no | **no, not repaired** (below) |
| Agent restarts during the install | agent journal reports it as a normal result; else the reaper | as above | yes (*agent side read, not run*) |

Filters that could match no row silently, all now logged by `services/patchJobFinalizer.ts` (`PatchFinalizeMiss`): rows already closed, no rows, job not found, race lost.

## Left out, needs more than a repair

A device deleted while it waited loses its rows, so `devices_queued` keeps counting it. The same holds for a command removed by retention: nothing says how the install ended. Closing these means recounting the counters from the rows and choosing an outcome. That is a product decision.

## Review

Review run: in-session reviewer subagent. Ten findings, none that corrupts counters. Fixed: a savepoint in the reaper would have let a command be final without its rows and lost its alert (removed); a false warning for online devices that start late (the age of the command decides now); a result that may be sent again was closed after one hour (seven days now); the server's own text was stored as the install error; missing positive controls and a test with several commands. Accepted: `already_closed` is also logged when a result arrives after a timeout has closed the rows; a cancel closed by the repair keeps the stored reason instead of the general text; cost of the repair query and rows that always fail, see decisions.

## Checks

| Check | Result |
|---|---|
| `patchLateInstallResult.integration.test.ts` (new, real Postgres) | 15 passed |
| Patch job, patch outcome, patch install and broken-install integration suites (with the new one) | 17 files, 167 passed |
| Command result, reconcile, delivery, offline queue, removal outcome and caught-query integration suites | 28 files, 700 passed |
| All API contract tests, `npx vitest run contract` | 290 files, 9585 passed, 3 skipped |
| Unit suites of the changed files and their neighbours (finalizer, reaper, patch jobs, cancel, reconcile, command routes) | 62 files, 1224 passed |
| `pnpm pre-pr` | 57 of 58 passed; the one failure is the API typecheck, killed for lack of memory |
| API typecheck | source half passed; the test half ran out of memory, so only the three changed test files were checked (no errors). **The full test half is left to CI** |

The suites ran before the last merge of `main`, which touched docs, the web app and AI routes and services of the API, no patch or command file.

## Seen red

- 0.133.0 state (`install_patches` removed from the HTTP set): 7 of 15 failed, among them all four late-over-HTTP tests, row still `queued`.
- Finalizer and reaper of `main`, no repair: 8 of 15 failed.
- Repair allowed to restart and alert: 2 of 15 failed.
- Unit: the finalizer tests failed against the finalizer of `main` (first version of the tests).
- Green before and after (controls): late over the WebSocket, command still open or only just final, delivery expiry. The four late-over-HTTP tests are green on current `main`.

## Refused calls

None on GitHub. The API typecheck was killed for lack of memory once, and stopped at the Node heap limit on the second try.

## Not verified

- No real agent, no data of an affected installation.
- Query plan and cost of the repair query on a large history.
- Which transport the five reported jobs and the one that closed used.
- Suites left to CI: rest of the API unit suite, web suite, other integration suites.

## Decisions for the owner

1. The cause is already fixed in 0.134.0; the PR is the repair, the log line and the tests. Taken: open it all the same.
2. The repair waits 1 hour, and 7 days for a result the server could not process. It takes 200 devices per pass, every two minutes.
3. The repair never evaluates a restart and never raises an alert, also when the command ended recently.
4. A repaired job ends at the time of its last device result, not at the time of the repair.
5. A stuck device whose close always fails is tried again on every pass and reported each time. No backoff was added.
6. An index on `patch_job_results` for `status = 'queued'` could make the repair query cheaper. No migration was added, as the brief says.
7. One failing patch finalization still rolls back the whole reaper pass, as before. Making each command its own transaction would be a separate change.
8. Counters of deleted devices, see "Left out".

## Release note

Patch jobs no longer stay "running" after a device that was offline at the start has sent its result; jobs that are already stuck this way are closed automatically, without a restart or an alert.
