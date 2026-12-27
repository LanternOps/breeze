# Handoff: cloud-15428-repair-cost

PR: https://github.com/LanternOps/breeze/pull/15428 (`fix/15406-late-patch-result`), open, not merged. No issue closed. No new PR.

## What changed (paths under `apps/api/src`)

1. **No read of `patch_job_results` by job.** `checkAndFinalizeJob` (`services/patchJobFinalizer.ts`) takes the end time from its caller: the latest end of the commands this pass has closed for the job, kept between the job's start (or its creation, without a start) and now. No migration.
2. **One transaction per device**, the short end of "one per job, or at most 25". With a whole job in one transaction, a device that always fails would keep its job's other devices from ever closing. Failures: one log line and one Sentry event per pass, with the count and the first case. If a transaction cannot even be opened, the pass stops, because the rest would fail the same way.
   - For this to be real, the reaper cycle no longer wraps this one step in a transaction (`SELF_CONTEXTED_DOMAINS` in `jobs/staleCommandReaper.ts`). All other steps are wrapped as before.
3. **Rotation.** A pass closes at most 200 devices and tries at most 600, oldest first. The next pass goes on behind the last device tried; the pass that reaches the end sends the following one back to the oldest. The position is in memory, per process; the comment at `resumeAfter` in `services/patchSettledInstalls.ts` explains it. It is classified in `__tests__/processLocalState.registry.ts`.
4. **Tests on real Postgres:** one failing device among others, two passes at once, a locked command (`skipLocked`), an index check of every statement that closes a device (`EXPLAIN` with `enable_seqscan = off`; it asks for an index condition, not only for the absence of `Seq Scan`), rotation, end time, and "a device is committed while the next one still waits".
5. **Candidate query: left as it is.** `idx_patch_job_results_status_created` is partial on `status IN ('failed', 'queued')` with `created_at` as its key, so no predicate can make it serve only `queued` rows. An age limit would drop the oldest stuck jobs, which are the ones to repair. It would take a new index, for example `(created_at) WHERE status = 'queued'`.

Also: the repair no longer warns when another path closed the device first; that is normal when passes overlap.

## Review

Review run: in-session reviewer subagent. No blocking bug. Fixed: a pass that filled its batch sent the next one back to the oldest failing devices (now it always goes on behind the last one); the comment about rotation; the misleading warning for overlapping passes. Accepted, not changed:
- A stored output that is not valid JSON is still reported on its own by the finalizer, beside the one report per pass.
- A final command without an end time is recorded as ending now, as before. No writer of such a row was found.
- The rotation position is module state in the test file too: if the rotation test breaks halfway, later tests of that file can fail with it.

## Checks

| Check | Result |
|---|---|
| `patchLateInstallResult.integration.test.ts` (real Postgres) | 24 passed |
| Patch job, patch outcome, patch install, broken-install, caught-query patch paths and install delivery suites, and the suites that use the reaper (with the one above) | 25 files, 417 passed |
| Unit suites of the changed files and neighbours (finalizer, repair, reaper, patch job executor, cancel, reconcile) | 25 files, 546 passed |
| All API contract tests, `npx vitest run contract` | 290 files: 9584 passed, 3 skipped, 1 failed (the new rotation position was not classified in `processLocalState.registry.ts`); classified, and the two process-state suites run again: 18 passed |
| `pnpm pre-pr` | 57 of 58 passed; the one failure is the API typecheck, killed for lack of memory |
| API typecheck | source half passed; the test half ran out of memory, so only the changed test files were checked (no errors). **The full test half is left to CI** |

The database stack and its daemon were stopped before the contract tests, the typecheck and `pre-pr`. The integration suites ran on the final product code; only the test registry changed after them.

## Seen red

- Against the first version of the repair: one report per pass, the job's start as lower bound, "committed while the next one still waits", failing devices using up places, rotation, and the index check (`Seq Scan` on `patch_job_results`). The index check first passed for the wrong reason (it accepted the index condition of a subplan); it was tightened and then seen red.
- Three of the four unit cases for the end time. "Not in the future" is a control.
- Cycle holding a transaction around the step: "committed while the next one still waits" fails.
- Without `skipLocked`: the locked-command test fails.
- Restarting at the oldest after a full batch: the rotation test fails.
- Never red: two passes at once, and "a job ends with the last of its devices". They are controls; the first version got them right.

## Refused calls

None on GitHub. The API typecheck (test half) was killed once for lack of memory.

## Not verified

- No real agent, no data of an affected installation.
- Cost of the candidate query on a large history.
- Several processes running passes in production; only two passes at once inside one test process.
- Left to CI: the rest of the API unit suite, the web suite, the other integration suites.

## Decisions for the owner

1. One transaction per device instead of one per job (reason above). Up to 600 short transactions in the worst pass.
2. The reaper cycle does not open a transaction for this step. The brief says not to change the reaper's own transaction; this was read as the transactions of its existing steps, which are unchanged. Keeping the wrapper would have held one connection open for the whole pass.
3. When a job's devices are closed in several passes, or another path closed a device later, the job's end is that of the last pass's own commands. That follows from not reading the results again.
4. A new partial index for `queued` rows, if the candidate query turns out to be costly.

## Release note

Patch jobs no longer stay "running" after a device that was offline at the start has sent its result; jobs that are already stuck this way are closed automatically, without a restart or an alert.
