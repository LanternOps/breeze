# Handoff, round 2: long SQL Server and Hyper-V backups

Pull request #15203, https://github.com/LanternOps/breeze/pull/15203, branch `fix/long-database-backups`.
Round 1 is in `HANDOFF.md` on `handoff/cloud-long-database-backups`.

`origin/main` had not moved since the last merge (`41f5ce832f`), so there was nothing to merge at the start. It moved during the work and was merged three times, without conflicts (last `89b5e0edf9`). That brought in #15145, which changes the same two route files: an unanswered backup now leaves its job open, which closes the open point of round 1. Its new note in `api-reference.mdx` said that a job fails after an hour and that a later result is not accepted. That is wrong with this pull request, so the note is corrected. It also brought in #15199 (chain positions): the chain hold in retention does not read the lease or the job's type, and the long-run suites pass with it.

## The six points

1. **Policy backups longer than two hours: done.** `stampDispatchPinAndIdentity` stamps the lease (same function as file backups) and `backup_type` for the policy's job and for every child job. `reportsNoCounters` depends on the backup type and the missing counter alone. A 3-hour backup, by schedule or "Run now", completes with its restore point, and so does the child that waited 3 hours and then ran 3 hours. `backupWorker.test.ts` pinned "no lease"; the test now pins lease, type and "no base pin", because that missing lease is what refused the late success.
2. **A manual backup no longer cancels the nightly one: done, but not as suggested.** See "Difference from the suggested patch".
3. **A job that only reports `queued`: done.** It ends after 24 hours, in the SQL filter and per row, with "Backup timed out (still waiting to start after 24h)". Applies to every backup type. The silence rule keeps its own reason text. The device is still told to stop the job.
4. **Documentation: done**, in both pages, for manual and policy runs. Two limits beyond the 7 days are stated: a write session ends with its job, so with a storage session the upload must have finished before the job was marked failed; and a policy backup's result needs its dispatch record, which lasts 24 hours from the last sign of life recorded for the running job.
5. **Comments: done** (`db/schema/backup.ts`, `backupWorker.ts`, also the rule list in the reaper).
6. **AI tool for SQL Server sends `jobId`: done.** It keeps `backupJobId` too, as the Hyper-V tool does.

### Difference from the suggested patch (point 2)

The patch excluded rows that are `manual`, have no mode and have type `database`/`application`. With point 1 in place, "Run now" of a policy **without a profile** has exactly those values once the worker has dispatched it. It would no longer count as the running run: a second "Run now" and the nightly job would both start beside it. Planted as a fault, the suggested condition fails the new test for this.

So the four places that start a backup of one database or machine now write `mode_targets = {"onDemand": true}` (`ON_DEMAND_BACKUP_TARGETS`), and the scope leaves out rows with that mark. No migration. `mode_targets` was empty on these rows; its readers are the worker (only for rows with a mode) and the verification comparison (only file and system image). The preview of "Run now" (`loadActiveBackupSelections`) had the same fault and has the same fix.

## Readers of the two columns

What changes for a scheduled SQL Server / Hyper-V job that now carries a lease and a `backup_type`. Line numbers are those of the reviewed head.

### `publish_lease_expires_at`

| Reader | What changes |
|---|---|
| `backupRetention.ts` `findBackupBasePin` (283, called at 493) | Nothing. It matches on `base_snapshot_id`, which these jobs never have. Tested with a failed job that still holds its lease. |
| `backupSeedRetention.ts` `heldOrPinned` (139) | Nothing, same reason. |
| `backupSeedPromotion.ts` (437) | Nothing. Only jobs of a seed series. |
| `backupResultPersistence.ts` publish fence (851 to 870) | **The intended change.** A success that arrives after the reaper gave up is accepted while the lease runs. |
| Same file, 1373 to 1560 | The locked row is read for that fence. A confirmed failure from the agent clears the lease. A reaped or cancelled job keeps it, as for file backups. |
| Same file, 1846, 1974, 2018 | Nothing. Seed publications only. |
| Same file, 2048 | A recorded success clears the lease. Before, there was none to clear. |
| `backupWorker.ts` dispatch payload | Nothing. The lease goes only into `backup_run` payloads; a test pins that Hyper-V gets none. |
| `tenantExportPolicyRegistry.ts` | Nothing. Already an exported column; it now has a value. |

A finished or failed job can keep a lease, but no cleanup reads one without a base snapshot.

### `backup_type` (of the job)

| Reader | What changes |
|---|---|
| `staleCommandReaper.ts` `reportsNoCounters` | **The intended change.** 24 hours instead of the no-transfer rule while no counter has advanced. |
| `backupResultPersistence.ts` 1157, 1233 | Nothing. A success overwrites it with the type in the result; a failure without a type keeps the stamp (before: `file`). |
| Same file, 1725 to 1730 (type of the snapshot) | Nothing. The result's type comes first. |
| `verificationService.ts` 290, 445 | Nothing. The comparison runs only for file and system image jobs. |
| `dashboard.ts` 868 and the active jobs on the device page | The page shows the mode first and the type only without one. Child jobs have no mode, so they now read as database / application instead of file. |
| `backupSnapshotIndexPublish.ts`, `backupTreeCheckpointGc.ts`, `backupStoredBytes.ts`, `bmr.ts`, `snapshots.ts`, `backupRetention.ts` | Nothing. They read the snapshot's type, not the job's. |
| `backupSnapshotReconcile.ts` | Nothing. It writes a type, it does not read the job's. |
| `tenantExportPolicyRegistry.ts` | Nothing. Already exported; the value is now right. |

## Seen red first

- Policy suite (`backupPolicyLongRun.integration.test.ts`, new, 10 tests): 8 failed on the reviewed head. The other 2 ("Run now" without a profile still holds back the next run) must hold before and after.
- Manual suite: the new cases for points 2, 3 and 6 failed on the reviewed head.

## Planted faults

Each was planted alone, and the suite named failed.

| Fault | Failed |
|---|---|
| Any target role accepted for the frames | manual suite, 2 |
| A command of an earlier installation accepted | manual suite, 2 |
| HTTP acknowledgement without its savepoint | manual suite, 2 |
| No-counter rule for every backup type | manual suite, 4 |
| No-counter rule for `manual` only again | policy suite, 2 |
| 24 hours counted from creation | manual suite, 2 |
| 24-hour limit missing in the pending SQL filter | manual suite, 2 |
| 24-hour limit missing in the pending check per row | manual suite, 2 |
| AI tool without `jobId` | manual suite, 1 |
| "Run now" preview counts the manual backup | manual suite, 4 |
| Exclusion by type instead of the mark (suggested patch) | policy suite, 2 |
| No lease at dispatch | policy suite, 2 |

The old pinning test for `type === 'manual'` is replaced: the rule no longer reads the job's type. File and system image jobs, manual and scheduled, are pinned to the no-transfer rule instead.

## Checks

`main` was merged three times during this round. The three rows marked "final" ran on the final code; the others ran just before the last merge unless they say otherwise. No code of this pull request changed after them.

| Check | Result |
|---|---|
| Final: `backupManualLongRun` / `backupPolicyLongRun` | 48 / 10 passed |
| Final: those two and 14 more integration files next to the change (unanswered routes, skipped schedules, reaper, retention, results, progress, chains, catch-up) | 16 files, 303 passed |
| 146 integration suites: `backup*`, reapers, retention and cleanup, `command*`, SQL Server, Hyper-V, AI backup tools (before the merges of `main`) | 145 files passed, 1 failed; 2228 tests passed, 2 failed, 1 skipped |
| The 2 failures, in `backupGcReclamation` | the same 2 failed on unchanged `main` in round 1: they need file permissions that the user running the tests bypasses |
| Final: unit suites of backup, reaper and commands | 253 files passed, 1 skipped; 7600 passed, 6 skipped |
| Wider unit run: everything that names backup, retention or the reaper (after the first merge) | 481 files passed, 1 skipped; 18695 passed, 6 skipped |
| Contract tests (`npx vitest run contract`) | 285 files, 9481 passed, 3 skipped |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| API typecheck, sources half | passed |
| API typecheck, tests half, split into six parts to fit in memory | passed, all 8752 files |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck, stopped for lack of memory in its tests half. The two rows above cover it |
| 2 opt-in acceptance suites (`backup*.acceptance`) | not run |

`src/config/validate.test.ts` first failed here because this session sets a variable the validator refuses. Without it, all 933 tests pass.

## Not verified

- No run against a real agent, SQL Server or Hyper-V host. Hours are played by moving the rows' clocks back; the lifetime of the dispatch record was read in the code, not waited out.
- The long runs use a local destination, not one with a storage session.
- The rest of the API unit suite and the web suite were left to CI. CI was not watched.

## Decisions for the owner

1. **Older helpers without a queue** (before 0.110.0): a manual backup of one database still holds back the policy's run there, now for as long as it runs. Such a helper would run both side by side, which that wider scope exists to prevent. The suggested patch does the same.
2. **Child jobs carry no mode**, as before. For a policy with a profile, a child still waiting when the next nightly comes does not hold it back. Children can now live 24 hours instead of 2, so this can be met more often. Left alone; it needs its own change.
3. **Child jobs count their 24 hours from dispatch**, because the worker creates them as running. A policy with many large databases can use that up while the last ones wait. Their late success is still recorded. The documentation says so.
4. **Jobs in flight at the deployment** have neither the stamp nor the mark and end by the old rules.

## Refused calls

None.

## Release note

- SQL Server and Hyper-V backups can now run for up to 24 hours, whether started by hand or by a policy. Before, they were marked failed after one to two hours and their result was discarded.
- A SQL Server or Hyper-V backup started by hand no longer causes the policy's next backup to be skipped.
- A backup that stays queued on the device for 24 hours is now marked failed.
