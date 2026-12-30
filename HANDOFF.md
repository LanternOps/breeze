# Handoff: #15467, automatic disk scans (round 2)

- **PR:** #16003, https://github.com/LanternOps/breeze/pull/16003 (ready, targets `main`, `Closes #15467`)
- **Branch:** `fix/15467-automatic-scan-restraint`
- **State:** review points handled, not merged. CI had not been read when this was written.

## Release note

Automatic scans of a nearly full disk now continue an unfinished scan instead of starting again, run early only when the disk changed by 3 points or more, and use fewer resources on the device. The `FILESYSTEM_ANALYSIS_*` settings in `.env` now take effect.

**Changed behaviour:** the `auto` strategy of a scan you start now compares the disk usage with the last complete scan. Short scans in between no longer reset the comparison, so a disk that fills slowly gets a full scan sooner. Figures that short scans stored before the update stay until the next complete scan of that volume.

**Upgrade:** one new index on `device_commands`, built with `CREATE INDEX CONCURRENTLY`. The build waits for transactions that are already open, and the new API starts after it. Do not upgrade while a `pg_dump` runs.

## The seven points (verdict: "merge after fixes")

| Point | Result |
| --- | --- |
| 1. Continuation before two hours | Fixed. Every continuation waits two hours after the end of the last scan. With an interval below two hours, only a new scan from the root follows the interval. Documented. |
| 2. Unfinished scan hidden by another volume | Fixed with a partial index that has the scanned path in its key (`2027-03-03-160000-device-commands-filesystem-scan-idx.sql`). |
| 3. Memory | Fixed with the existing `BoundedTtlMap`: expired answers go whenever one is stored, at most 10,000 are held. |
| 4. Rounding | Fixed. Tolerance 2^-16, the precision of two `real` values up to 100. |
| 5. A person's `auto` scan | Kept, pinned by tests, named as a changed behaviour. |
| 6. The lock | Not changed. The reason is at `lockAutomaticScan`: the queued command is not visible to others before the commit. Test added. |
| 7. Missing tests | Added, plus the query plan. |

## Plan of the read (point 2)

Device with 400 newer scans of another volume, 5,000 folders each, among 200,000 other commands:

| | Read | Pages |
| --- | --- | --- |
| Before (newest 50, then the volume) | whole table, 50 payloads opened, unfinished scan not found | about 6,100 |
| Now | index scan on `idx_device_commands_filesystem_scan`, 2 rows | 3 |

No index fitted the finished scan commands of a device, so the other command figures of the decision also read the whole table. They now come from one read of the new index (13 pages for 402 scans). The times are in the session's result, not here.

## Checks

| Check | Result |
| --- | --- |
| Integration: `agentHotPathQueryBudget`, `filesystem*`, `commandResultFollowUps`, `commandResultReplay`, `commandAuthorizationSubject`, `commandReconcilePlans` | 9 files, 227 passed, 1 skipped |
| `vitest run contract` | 292 files, 9651 passed, 3 skipped |
| Unit: `filesystem envComposeParity envReadComposeCoverage envScan envInventory heartbeat staleCommandReaper processLocalState boundedTtlMap autoMigrate` | 69 files, 2141 passed, 4 skipped |
| `pnpm db:check-drift` | no drift |
| `pnpm pre-pr` | 61 passed, 1 failed: `typecheck @breeze/api` was killed for lack of memory |
| API typecheck, source half, and the 5 test files changed in this round | no errors |

`main` had not moved, so there was nothing to merge.

## Seen red

- On the code of round 1: short interval (1), 50 and 300 newer scans (2), bound of the map (3), 90 to 92.996 (4).
- Against a broken version, because the behaviour was already right: lock waited for, lock not held (6), stored figure moved by a short scan (5).
- Not seen red: the route cases for `auto` (the route did not change), the very long path (the same index without the cut refused it in a separate check) and "completed without a usable result".

## Refused calls

None.

## Not verified

- No real agent ran a scan.
- The build of the index on a large table was not measured.
- The typecheck of the other API test files, the whole API unit suite, the web suite and the other integration suites: left to CI.

## Decisions for the owner

1. **The PR now has a migration.** Without the index, point 2 needs either opened payloads or a rule that is only nearly right, and the decision read has no index that fits. The index covers one command type only.
2. **Interval below two hours:** a complete scan is still repeated after the interval, as configured. Only continuations wait.
3. **Figures stored by short scans before the update** are left as they are; the older figure is not stored anywhere.
4. From round 1, unchanged: one early retry after a failed run, then the interval; a person's scan at the exact moment of the automatic insert is not excluded.

One private note for the orchestrator: `apps/api/src/routes/agents/helpers.ts`.
