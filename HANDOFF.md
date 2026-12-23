# SQL Server backup chains: handoff

PR: #15199, https://github.com/LanternOps/breeze/pull/15199
Branch: `fix/sql-log-positions`, base `main`. Refs #14905. No migration.

## Did the premise hold?

Yes. Microsoft's site was not reachable from the build environment, so the page was checked through search excerpts of it. These confirm:
- `FirstLSN`, `LastLSN`, `CheckpointLSN`, `DatabaseBackupLSN` are adjacent and in that order. `DatabaseBackupLSN` therefore cannot be ten columns after `FirstLSN`, as the old parser assumed.
- A differential's `DatabaseBackupLSN` equals the `CheckpointLSN` of its full backup.
- 56 columns through SQL Server 2019 and 59 from 2022, with the additions at the end. That agrees with the brief's positions.

The exact positions 13 to 16 were not seen on the page itself. The new code does not depend on them.

## Answers the brief asks for

**Are our own full backups copy-only?** No. The statement is `BACKUP DATABASE ... WITH [COMPRESSION,] INIT, STATS=10`, and a test now guards that. So:
- Our full backups are the base of our differentials, as the chain assumes.
- They also become the base for another tool's differentials on the same database, and that tool's full backups become the base for ours. Running two tools side by side breaks both sets of differentials. The chain now shows this for ours.

**Can the next differential repair a chain that was wrongly marked broken?** No, only the next full backup does. The full backup of such a chain came without `checkpointLsn`, so a differential cannot be proven to build on it. The full was also open to retention while the chain was broken.

**Log gap check (`log_gap`): left out.** The order of arrival is not certain:
- The server accepts results late, including after a job was given up on.
- Dispatches without the agent's queue run outside its first-in, first-out order.
- A log backup whose upload failed looks the same to the chain as one that is still on its way.

A false `log_gap` would also release the full backup to retention. `lastFirstLsn` and `lastLastLsn` are now stored verified, so the check can be added once results carry an order.

**Order of backups.** The time SQL Server finished is compared first. If either side lacks it, the snapshot times are compared.

**Readers of `backup_chains` / `chain_metadata`:**

| Reader | Uses | Result |
|---|---|---|
| `services/mssqlBackupChain.ts` | everything | the only writer of the positions |
| `jobs/backupRetention.ts` | `full_snapshot_id`, `is_active` | unchanged meaning |
| `services/backupSeedRetention.ts` | `full_snapshot_id`, `is_active` | unchanged meaning |
| `services/aiToolsMssql.ts` | `health`, `lastBackupAt`, whole metadata passed through | fine; new and renamed keys show up in the output |
| `routes/backup/mssql.ts` (`GET /mssql/chains`) | whole row passed through | fine |
| `services/resilienceSiteAuthorization.ts` | org and device only | fine |
| `services/deviceInstallBoundary/handlers/backup.ts` | sets `is_active = false` | a later backup of a chain that is not broken opens it again, as before |
| tenant cascade, org merge, export registries | table and columns only | fine; `chain_metadata` stays excluded from export |

The restore and verify routes read `backup_snapshots.metadata` (file name, instance, kind), not the chain and no log positions.

`chain_metadata` keys: `baseDatabaseBackupLsn` is gone. New: `baseCheckpointLsn`, `baseSnapshotId`, `lastCheckpointLsn`, `lastBackupFinishedAt`, `fullBackupAt`, `fullBackupFinishedAt`.

## Checks

| Check | Result |
|---|---|
| `go test -race ./internal/backup/mssql` | ok |
| `go test -race ./cmd/breeze-backup` (complete, before the last lint fix) | 1 failure, `TestNewShipperHTTPClient_DialsTLSThroughECH`, see below |
| `go test -race ./cmd/breeze-backup`, SQL Server, header and restore tests, final code | ok |
| `GOOS=windows go build ./...` | ok |
| `GOOS=windows go vet` on the two changed packages | ok |
| `backupMssqlChain.integration.test.ts` (new, real database) | 14 passed |
| 32 integration suites that touch SQL Server, chains or backup results | 687 passed, 2 failed (both `backupGcReclamation`), see below |
| `npx vitest run contract` | 285 files, 9480 passed, 3 skipped |
| API unit suites for backup results, retention, SQL Server routes and AI tools | 739 passed, 6 skipped |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck, next row. Run after the last code change, before a final merge of `main` |
| API typecheck | source half and the new test file pass; the complete test half ran out of memory and is left to CI |

**Seen red first**
- Header tests against the old parser: it returned the date, `52` and the computer name.
- 12 of the 13 first database tests against the old server code. The 13th (two results at once) passed there by timing. It was rewritten to hold one transaction open, and fails with two chain rows when the lock is removed.
- Tests for both review findings.

**Red in the build environment, not caused by this change**
- `backupGcReclamation`: "scenario 5: an undeletable object..." and "a listing that fails part-way...". Both rely on `chmod`, which root ignores.
- `TestNewShipperHTTPClient_DialsTLSThroughECH`: uses a made-up host that the network policy refuses.
- `GOOS=windows go vet` over all of `internal/backup/...` reports `unsafe.Pointer` warnings in `internal/backup/vss`, a package this change does not touch.

These were judged from the error text and the test code, not by running them on `main`.

## Review

One in-session reviewer subagent, two findings, both fixed:
1. A finish time in the hour that repeats when the clocks go back could be an hour off, and could mark a good new full backup broken. The agent now leaves an ambiguous time out.
2. A chain closed by the install boundary stayed inactive while its health said active. It opens again with the next backup, as before this change.

## Not verified

- Nothing ran against a real SQL Server or `sqlcmd.exe`. The heading line, the finish date format and the behaviour with line breaks are from documentation and constructed output.
- Left to CI: full API unit suite, web suite, other integration suites, RLS coverage contract, complete Go suite.

## Lab plan for a real SQL Server

Use a database in the FULL recovery model, ideally on one old (2014 to 2019) and one 2022 or later instance. Read the chain with `GET /backup/mssql/chains` after each step.

| # | Step | The chain must say |
|---|---|---|
| 1 | Breeze full F1 | active / ok; `baseCheckpointLsn` = `checkpoint_lsn` of F1 in `msdb.dbo.backupset` |
| 2 | Breeze differential | active / ok; `lastDatabaseBackupLsn` = `baseCheckpointLsn` |
| 3 | Breeze log, twice | active / ok; second `lastFirstLsn` = first `lastLastLsn` |
| 4 | In SSMS: `BACKUP DATABASE ... WITH COPY_ONLY`, then Breeze differential | still active / ok |
| 5 | In SSMS: an ordinary full, then Breeze differential | broken / `database_backup_lsn_mismatch` |
| 6 | Breeze differential again | still broken |
| 7 | Breeze full F2 | active / ok, points at F2 |
| 8 | Rename the computer, restart, Breeze differential | active / ok |
| 9 | Full with an older agent, then a differential with the new one | active / ok; `baseCheckpointLsn` null |
| 10 | Full with the new agent, then a differential with an older one | active / ok |
| 11 | On step 1, compare `backupFinishDate` in the snapshot metadata with `backup_finish_date` in msdb | same moment, in UTC |

Also run `sqlcmd -S . -E -W -w 65535 -s "|" -Q "RESTORE HEADERONLY FROM DISK='...'"` by hand once. It must print one line of names, one line of dashes, then the row. Repeat with a file made `WITH NAME='a|b', DESCRIPTION='c|d'`.

## Release note

- SQL Server backup chains now compare the right log positions. A full backup made by another tool is noticed when the next differential or log backup runs, and renaming a computer no longer marks a good chain as broken. The comparison needs the updated agent; backups from older agents are recorded without it. A chain wrongly marked broken becomes active again with the next full backup.
- An earlier full backup that finishes uploading late no longer replaces the newer one in the chain, so the newer one stays protected from retention.

## Decisions for the owner

1. **Update servers before agents.** An older server compares a differential with the full's own `databaseBackupLsn`. With correct values from a new agent those always differ, so every chain would look broken there.
2. **Log backups after another tool's full.** Following the brief, a log backup is compared like a differential, so another tool's full marks the chain broken. The log chain itself can still be restorable from our full in that case. Softening this for log backups would be a separate change.
3. **A broken chain still releases its full backup to retention**, as before. Earlier differentials may still need that full. Consider holding it until the next full arrives.
4. **`log_gap`** needs an order that the server can trust, for example a per-database sequence number from the agent.

## Refused calls

- Microsoft Learn could not be opened (network policy). No GitHub write was refused.
