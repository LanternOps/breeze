# Handoff: a SQL Server full backup is kept while stored backups need it

PR: #15256, https://github.com/LanternOps/breeze/pull/15256 (branch `fix/keep-full-while-needed`, base `main`, `Refs #14905`). No migration.

## The rule

A stored SQL Server backup is held when another stored backup of the same database, device and storage, which has not expired, can be restored with it and not without it (`apps/api/src/services/mssqlNeededBackups.ts`).

- **How the restore picks its backups:** it does not. `POST /backup/mssql/restore` applies the one snapshot a person names, with or without `NORECOVERY`. There is no chain to copy the reading from, so the rule is SQL Server's own: a differential needs the full backup whose `checkpointLsn` it names; a log needs a start (a full backup, or a differential with its full) and every log from there on, where `first <= reached <= last`.
- **Full:** held for unexpired differentials on it, and for unexpired logs until a later stored full, or a differential on a later stored full, can start the restore.
- **Differential (point 2), the rule found:** it is needed only when the logs before it are no longer all there. While the full and all logs are stored, they are enough, and it goes. Since cleanup goes oldest first, the logs between a full and a differential normally expire first, and then the last such differential takes their place. That keeps one differential instead of many logs.
- **Newest full with nothing after it:** decided by the chain row (`chainHoldsSnapshot`), as before. If no further full ever comes, that full stays, and so does the newest restore point of the device and configuration (`retentionKeeperId`). What that kept restore point needs is held too, so it can be restored. That is one state, replaced by the next backup.
- **Reason text:** the active chain base has none in the snapshot list today, so none was added there. The log line and the result count it as `skippedNeededBackup`. There is no separate metric for the chain base either.

## Logs in the middle (point 3)

Logs do expire in order, and that is exactly what makes the gap. Real dates, 30 days of retention, full on 1 March, hourly logs, next full on 8 March:

- The full and the first log expire on 31 March. The last log before the next full expires on 7 April.
- Before this change the full was removed on 31 March and the logs followed one by one. From 31 March to 7 April every remaining log of that week was listed but could not be restored.
- Holding the full alone would not help, because the first logs are missing as well. So the logs in the middle are held too.
- Longer GFS tiers do the same: a log or differential from the last day of a month can outlive its neighbours by months. It then holds its full (and a log also its sequence) for that long.

## A person who deletes a full by hand

There is no such action. No route or AI tool deletes a snapshot, and the storage page says so ("there is no per-snapshot delete"). Snapshots go through retention, device purge or organization erasure. Nothing to warn about, nothing changed.

## How much more is stored

Weekly full, daily differentials, 30 days (calculated, not measured on a customer system):

- 30 backups are inside their retention. The hold adds **1 full on 6 of 7 days: 31 at most, 30.9 on average**.
- With hourly logs beside the daily differentials it is also at most 1 more.
- Without differentials the logs carry the sequence: at most one week of them, for example up to 145 with hourly logs (about 73 on average, on top of 724), or up to 25 with four a day.

## Checks

| Check | Result |
|---|---|
| Unit: `backupRetention`, `mssql*`, `backupResultPersistence`, `backupWorker.dbcontext` | 795 passed, 5 skipped (with the new unit file, on the final merge) |
| Unit: `mssqlNeededBackups` | 11 passed (3,000 generated histories compared with a restore that is tried out) |
| Integration: `backup*`, `mssql*`, `backupProgress`, 89 files | 1,525 cases passed, 13 skipped, after the three re-runs below |
| RLS coverage contract | 117 passed |
| All contract tests | 9,511 passed, 3 skipped |
| `node --test .github/scripts/*.test.mjs` | 1,652 passed |
| `pnpm pre-pr` | 57 checks passed, 1 not finished: the API typecheck ran out of memory (see below) |

Re-runs: two cases of `backupGcReclamation` use `chmod` and fail for a root user; as another user both passed. One case of `backupProviderRls` (org merge) hit its time limit in the parallel run; the whole file passed alone.

API typecheck: the source half passed on the final merge. The test half ran out of memory twice, once inside `pnpm pre-pr` and once alone, so it is left to CI. It did not pass here. The three test files this PR adds or changes were checked alone against the source declarations, without errors.

Order: `origin/main` was merged once more at the end (a patches change; only the generated docs index conflicted and was generated again). The integration, contract, RLS and `pre-pr` lines ran before that merge.

The new integration file is `backupMssqlNeeded.integration.test.ts`. The existing glob `backup[!a-z0-9]*` in `integration-suites.txt` already registers it, so that file did not change.

**Seen red:**

- All 18 integration cases that existed before the hold did.
- The version-count case, before the fix from the review.
- Both race cases, each run alone, with the lock taken out. In the first, cleanup deletes the full backup that the arriving differential needs (`deleted: 1` instead of 0). The second fails because the arriving result never has to wait. With the lock back, 20 of 20 passed.
- **Not** seen red: the unit tests, and the case that counts reads. They were written with their code.

**Existing suites** are unchanged. Two of them shaped the result: `backupRetentionNewestComplete` (the mark of the newest complete backup is decided first) and `backupRetentionSelectionDifferential` (see decision 1).

**Cost:** plan in the PR. One read per database and run through `backup_snapshots_device_id_idx`, plus one per removal. It reads the entries of the device, and filters out its other databases: an index by database needs a migration, which was to be avoided. A run that kept 865 logs read the database once.

## Review summary

Review run: in-session reviewer subagent. Four findings:

1. High, fixed: after a removal, the list kept for the run was stale, so the version count removed one superseded log per run. Reproduced in a test, then fixed.
2. Owner decision, see 2 below.
3. Low, comment made precise: the arrival lock is per destination, see 3 below.
4. Test gaps: the version count is now covered. Older agents are still covered by hand-written cases only.

## Refused calls

- `pnpm test-stack` could not be used, so PostgreSQL 16 with pgvector and Redis were started directly.
- No GitHub write was refused.

## NOT verified

- Nothing ran on a real SQL Server.
- Whole API unit suite, whole web suite, the other integration suites, and the typecheck of the API tests as a whole: left to CI.
- PostgreSQL 17 and 18: left to CI.

## Lab plan

1. One SQL Server, one database in the FULL recovery model, a policy with 1 day of retention, test storage.
2. Take F1, D1, D2, L1, L2, then F2 and L3. Move `expires_at` of F1 and D1 into the past and run the cleanup. Expect F1 and L1 kept as far as D2, L1 and L2 need them, D1 gone, and the log line with the count.
3. Restore F1 with No Recovery, then D2 with recovery. Then F1, L1, L2 in the same way. Expect no message 3118 and no 4305.
4. Expire D2, L1 and L2 as well and run the cleanup. Expect all of them and F1 gone, F2 and L3 left.
5. Take F3 with `COPY_ONLY` in another tool, then a differential. Expect the chain still healthy.
6. Repeat step 2 with an agent that does not report `checkpointLsn`. Expect the full kept for the differential.
7. Restore the database to an earlier state, take logs and a full, expire the first full. Expect the logs from before the restore to keep it.

## Decisions for the owner

1. **Logs of older agents (no positions) hold nothing.** Point 5 asks for the safe side for differentials only, and `backupRetentionSelectionDifferential`, which was to stay unchanged, expects such logs to hold nothing. So for them it stays as it was: the full can go first. A log that has positions does hold older rows before it. To hold for all logs, drop one condition in `restoredThrough` and adapt that suite.
2. **A backup that has expired but stays because of its own legal hold or immutability does not hold its full.** That is the brief's wording ("not itself expired"). It means that a held differential can lose its base. Recommended: let such a backup hold what it needs, as a follow-up.
3. **Storage is the storage identity.** A differential written to another storage than its full does not hold it, though SQL Server could restore the pair. If two destinations point at the same storage, backups count across them, but the lock for an arriving result is per destination.
4. **Copy-only fulls** are neither held nor do they release anything, like in the chain. SQL Server could start a log restore from one.
5. **A gap in the logs ends the hold** for everything behind it, also if the missing log is only late.
6. **A late differential on a full that is already gone** is recorded. When the chain has gone on to a newer full, nothing says that this one differential cannot be restored, as before.

## Release note

- SQL Server: a full backup now stays past its retention period while a stored differential or log backup still needs it, and so do the log and differential backups in between. Before, the last backups of a week could be listed but not restored once their full backup had expired. A server with weekly full and daily differential backups keeps at most one more backup per database; with log backups and no differentials it can be up to a week of logs.
