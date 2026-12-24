# Handoff: SQL Server backup chains, round 2 (PR 15199)

Branch `fix/sql-log-positions`, tip `1f80f8facc`. `origin/main` is merged.

## Points

| # | Point | State |
|---|---|---|
| 1 | A mismatch keeps the full backup until the next full | done |
| 2 | Log backups change neither health nor reason | done |
| 3 | New key `baseCheckpointLsn`; `databaseBackupLsn` not sent and ignored | done |
| 4 | A finish time earlier than the job less five minutes is dropped | done |
| 5 | Troubleshooting text; also `sql-server.mdx`, `api-reference.mdx` and the AI tool text | done |
| 6 | The page. The file arrived on `main` during this round | done, 8 languages |
| 7 | Tests for what stayed green | done, all seen red |

Left: the complete API test typecheck (out of memory here) and the suites named in the PR are for CI.

## How it works

- The chain points at one full (`full_snapshot_id`). Further fulls it holds are listed in `chain_metadata.heldFullSnapshotIds`. No migration.
- `chainHoldsSnapshot` in `mssqlBackupChain.ts` is the one condition both retention queries use.
- The current full is the newest by finish time, unless the last differential, not older than that one, names another stored full. A full that arrives and is the newest releases the others.
- The base position is read from the full's own snapshot row, not from a copy on the chain.

## Orders of arrival

F1 finishes first, then D1 (names F1), F2, D2 (names F2). "Main" is read from its code (the pointer goes to the full that arrived last). "Now" is tested: all 24 orders run through the real cleanup with everything expired.

| Order of arrival | Held on main | Held now |
|---|---|---|
| F1 before F2, D1 and D2 anywhere (12 orders) | F2 | F2 |
| F2 before F1, D1 and D2 anywhere (12 orders) | F1 | F1 and F2 |

After all four the chain is healthy on F2 in each order.

| Other cases (each tested) | Held now | Chain |
|---|---|---|
| F1, upload of F2 lost, D names F2 | F1 | broken, mismatch, active |
| F1, full of another tool, log, D names the other | F1 | broken, mismatch, active |
| the same, then our next full F2 | F2 | healthy |
| F1, D names a third full, F2 (from before D) late | F2 | broken, mismatch, active |
| F1, D names F1, F2 (from before D) late | F1 and F2 | healthy on F1 |
| F2, D names F1, F1 late | F1 and F2 | healthy on F1 |
| F2, F1 late, result of F2 applied again | F1 and F2 | healthy on F2 |
| F2, F1 late, then F3 | F3 | healthy |
| F2 deleted, F1 late | F1 | healthy on F1 |
| no full | none | broken, `missing_full_backup`, inactive |

## Seen red

- **New behaviour:** 21 of 42 database tests against the round 1 code with only the key renamed; the review finding; 2 page tests.
- **Agent, one fault at a time (12):** header metadata not added; header not read in `RunBackup`; each of the three checks for a shifted row; `IsCopyOnly` as `!= "0"`; SQL error text not looked for; lines not joined, or joined as a field; finish date as UTC; the base sent for a full; the old key sent.
- **Server, one fault at a time (33):** missing full not broken; lookup without configuration, instance or organization; base kept or compared after the full changed; position 0; leading zeros; lower and upper limit of the finish time; either source of the full's time; `fullBackupAt`; a late full judged by unverified values, by the last full or by a log; the replay branch; stale last positions; late backup or differential applied; bad finish date kept; lock without the database, or no lock; mismatch inactive; nothing held; never released; released too early (2); named full ignored; old key kept; repaired by a differential; retention without the held list; log judged. The replay and the log fault first stayed green and got tests of their own.

To test the call in `RunBackup`, its body moved to `backuprun.go` without a build tag.

## Checks

See the table in the PR. Three failures are from the build environment: two `backupGcReclamation` cases (file permissions as root) and `TestNewShipperHTTPClient_DialsTLSThroughECH` (network policy). They were not run on `main` here. Reviewer: one, on the commits up to `2d72bf8a54`; the later commits were not reviewed.

## Decisions for the owner

1. **A log on a chain whose full is gone** leaves health and reason as stored, as the brief says. The chain list shows `missing_full_backup` by itself; the AI tool passes on the stored value until the next differential. A log that starts a new chain row without any full is stored as `missing_full_backup`.
2. **A mismatch stays until the next full**, also when a later differential names our full again.
3. **On the page** a broken chain that is held shows neither "Active" nor "Not active", only "Broken" and the line about its full.
4. **A chain an older server closed as broken** protects its full again from the next backup of that database on, not from the update itself.
5. **Overlapping uploads and no usable finish time** can mark a chain as a mismatch until the next full. No backup is released by it.

These replace the round 1 decisions on update order, on logs after another tool's full and on broken chains releasing their full.

## Release note

- SQL Server: a backup chain keeps its full backup until the next full backup has taken its place, also when a differential backup turns out to build on another full backup. Log backups no longer decide whether a chain is broken. Server and agents can be updated in any order.
