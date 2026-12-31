# Handoff: #15467, automatic disk scans (round 3)

- **PR:** #16003, https://github.com/LanternOps/breeze/pull/16003 (ready, targets `main`, `Closes #15467`)
- **Branch:** `fix/15467-automatic-scan-restraint`
- **State:** review points handled, not merged. CI had not been read when this was written.

## Release note

Automatic scans of a nearly full disk now continue a scan that stopped before it was complete instead of starting again, run early only when the disk changed by 3 points or more, and use fewer resources on the device. The steps of a running scan still follow each other directly; a scan that stopped is continued two hours after the last scan at the earliest. The `FILESYSTEM_ANALYSIS_*` settings in `.env` now take effect.

**Changed behaviour:** the `auto` strategy of a scan you start now compares the disk usage with the last complete scan. Short scans in between no longer reset the comparison, so a disk that fills slowly gets a full scan sooner. Figures that short scans stored before the update stay until the next complete scan of that volume.

**Upgrade:** one new index on `device_commands`, built with `CREATE INDEX CONCURRENTLY`. The build waits for transactions that are already open, and the new API starts after it. Do not upgrade while a `pg_dump` runs.

## The five points (verdict: "merge after fixes"; six of nine statements hold)

| Point | Result |
| --- | --- |
| 1. The two hours before a continuation | Behaviour kept, texts corrected: the runs of one chain follow each other directly up to their limit, the two hours count for a chain that stopped. Reason below. |
| 2. Differently written paths | Fixed. The history query searches every spelling that `normalizeScanPath` turns into the scanned volume, one index search each; a command without a path has its own key. |
| 3. The reason for the lock | Lock taken out. Nothing could reach it at the same time: each heartbeat locks the row of its device with its first statement until it commits. |
| 4. The plan of the query | Pinned with `EXPLAIN EXECUTE` of a prepared statement, with `force_generic_plan` and with the plan for known values. |
| 5. Two heartbeats at the same time | Test added. Two real heartbeat requests wait on the row of one device together, and one scan is queued. |

**Reason for point 1.** A full scan with 2 workers can need many runs of five minutes. With two hours between them, 100 runs would take more than eight days instead of about eight hours, on the devices that need the result most, and the first folders would be out of date before the last ones are read. Two workers already keep a long scan out of the user's way. The two hours are for a chain that stopped, usually because a run failed, so that a failing scan is not repeated at once. No code changed for this point. The integration test already expected it.

**Limit of point 2.** A list of spellings, not a second normaliser in SQL, so that one function decides on both sides. It covers the case of the drive letter, both separators, up to two at the end, and no path. A stored command with dot segments, mixed separators or spaces around the path is not found; that scan is then continued after the interval instead of after two hours. Today's commands all carry the normal form.

**After point 3.** The decision is still taken twice, because a person can have started a scan while the policy and the tenant were read.

## Plan of the read

Device with 400 newer scans of another volume, 5,000 folders each, among 200,000 other commands, generic plan:

| | Read | Pages |
| --- | --- | --- |
| Round 1 | whole table, 50 payloads opened, unfinished scan not found | about 6,100 |
| Now | 11 searches in `idx_device_commands_filesystem_scan`, 2 rows | 25 |

The migration file was changed in place. It has not been released. A development database that already ran the version of round 2 has to drop the index and the row of the file in `breeze_migrations`.

## Checks

| Check | Result |
| --- | --- |
| Integration: `agentHotPathQueryBudget`, `filesystem*`, `commandResultFollowUps`, `commandResultReplay`, `commandAuthorizationSubject`, `commandReconcilePlans` | 9 files, 232 passed, 1 skipped |
| `vitest run contract` | 292 files, 9651 passed, 3 skipped |
| Unit: `filesystem envComposeParity envReadComposeCoverage envScan envInventory heartbeat staleCommandReaper processLocalState boundedTtlMap autoMigrate` | 69 files, 2141 passed, 4 skipped |
| `pnpm db:check-drift` | no drift |
| `pnpm pre-pr` | 61 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory |
| API typecheck, source half, and the 3 test files changed in this round | no errors |

The integration suites and the drift check ran before the last merges of `main`, the other checks before a final merge that brought documents only. None of these merges touches a file changed here.

## Seen red

- On the code of round 2: stored scans written as `c:/`, `C:`, without a path and with an empty one; the two newest runs of mixed spellings; two long paths with the same first 200 characters (2).
- Against a broken version, because the behaviour was already right: scan queued before the row is locked gives 2 scans (5); command type as a parameter gives reads of the whole table with the generic plan (4).
- Taking the lock out (3) has no red test of its own; the test of point 5 passed with the lock and passes without it.

## Refused calls

None.

## Not verified

- No real agent ran a scan.
- The build of the index on a large table was not measured.
- The typecheck of the other API test files, the whole API unit suite, the web suite and the other integration suites: left to CI.

## Decisions for the owner

1. **Runs of one chain without a pause** (point 1), for the reason above.
2. **Spellings instead of a normaliser in SQL** (point 2), with the limit above.
3. **The PR has a migration**, index only, for one command type.
4. From earlier rounds, unchanged: one early retry after a failed run, then the interval; a person's scan at the exact moment of the automatic insert is not excluded.

One private note for the orchestrator: `apps/api/src/routes/agents/helpers.ts`.
