# Handoff: backup, discovery and SNMP results over HTTP

PR: #15260, https://github.com/LanternOps/breeze/pull/15260
Branch: `fix/backup-results-over-http`. Refs #14905. No migration.

## Premise

Holds. Over the WebSocket the agent parses its output into `result` (`toWSCommandResult`); over HTTP only `stdout` carries it, and the handlers read `result`.

## What changed

1. `services/agentStructuredResult.ts`: the agent's rule in one function (an explicit result wins; otherwise the output, when there is no error and it is JSON). The HTTP result route applies it, after redaction, to a fixed list of five types.
2. `services/backupResultPayload.ts` and `tryParseBackupResultPayload`: one reader for the two provider handlers, the two manual routes and the WebSocket path. It accepts output encoded twice.
3. `applyBackupCommandResultToJob`: a completed result without a snapshot ends the job `failed` with the plain reason.

How each kind was treated before:

| Agent output with status completed | Before | Now |
|---|---|---|
| none, plain text, or JSON without a snapshot, manual | job `completed`, route answered 200 | job `failed`, route answers 500 with the reason |
| the same, by policy | job `completed` | job `failed` with the reason |
| details in a wrong shape | `failed`, "Malformed ..." | `failed`, the reason, then "(Malformed backup result payload: ...)" |
| encoded twice | `failed` as malformed on the WebSocket, `completed` without a restore point over HTTP | restore point |
| failed, with unreadable output | the device's own error was replaced | the device's own error |

## The registry types, one by one

| Type | What the server handler reads | Change |
|---|---|---|
| `mssql_backup`, `hyperv_backup` | structured result | fixed |
| `network_discovery`, `network_discovery_guarded` | structured result | fixed; the network check is the same code on both transports |
| `snmp_poll` | structured result | fixed |
| `bare_metal_rebuild` | structured result | none needed: result validation already rebuilds it from the output over HTTP |
| `script` | output, exit code; `result` has its own meaning (custom field writes) | left out: a script's JSON output is not a result |
| `script_cancel`, `wake_on_lan`, `oem_update_run`, `oem_update_release`, `oem_observe`, `system_cleanup_run`, `file_delete`, `vault_configure`, `caller_verify`, `notify_user`, `retract_message`, `chat_open`, `chat_message`, `execute_containment`, `release_containment`, `collect_audit_policy`, `apply_audit_policy_baseline`, `install_patches`, `verify_packages`, `repair_package` | output or status, never `result` | left out: they get the same object as before |

## What still cannot arrive over HTTP

**The lab plan's scheduled cases depend on this.** Scheduled and policy backups, discovery scans and SNMP polls are dispatched only over a live WebSocket or relay, and without a `device_commands` row. An agent that has no WebSocket at all is never sent them, and the HTTP route has no row to attach such a result to. The policy-over-HTTP tests use a seeded command row that names the job. Making these work without a WebSocket needs a dispatch change and is not in this PR.

## Jobs already closed without a restore point

The existing storage search (`POST /backup/reconcile`, run by an operator per destination) adopts such a job today, proven by tests, when:

- the job recorded its snapshot id (`backup_jobs.snapshot_id`; jobs that upload through brokered S3 access record it at dispatch);
- the manifest is readable and at most 108 hours old;
- the destination is S3 or local; 5 snapshots per call by default, 25 at most.

It does not adopt a job whose `snapshot_id` is NULL (`no-matching-job`). I did not widen it: only the time would link the files to the job, and that is a guess.

An adopted SQL Server backup gets a restore point but **no chain**, and its type reads `file`: the manifest does not say which database it holds. To rebuild chains, the agent would have to write the database, backup type and LSNs into the manifest, or the server would have to take them from the stored output of the command, where that still exists.

What such a job looks like: `status = 'completed'`, no `backup_snapshots` row, `publish_lease_expires_at` still set. To count them (read-only; run against an empty test database for syntax only):

```sql
SELECT COALESCE(backup_mode::text, backup_type::text) AS kind,
       COUNT(*) AS jobs,
       COUNT(*) FILTER (WHERE snapshot_id IS NOT NULL) AS snapshot_id_recorded,
       COUNT(*) FILTER (WHERE completed_at > now() - interval '108 hours') AS recent_enough_to_search
FROM backup_jobs j
WHERE status IN ('completed', 'completed_with_errors')
  AND (backup_mode IN ('mssql', 'hyperv') OR backup_type IN ('database', 'application'))
  AND NOT EXISTS (SELECT 1 FROM backup_snapshots s WHERE s.job_id = j.id)
GROUP BY 1;
```

Jobs started by hand have no `backup_mode`; the second condition covers them.

## What the console shows for such a job (read from code, not seen in a browser)

- Jobs list: an ordinary green "completed" row, no error; the details show "--" for the snapshot id and 0 files, and the size is "--" when none was recorded.
- SQL Server tab: only real chains are listed. A database whose backups all ended this way has no chain; with no chain at all it says "No backup chain yet. The first full backup of a database starts one." Nothing links the completed job to the missing chain.
- With this change a new job of this kind shows as failed, with the reason.

## Checks

| Check | Result |
|---|---|
| Integration suites `backup*`, `mssql*`, `discovery*`, `snmp*`, `commandResult*` | 1783 passed, 13 skipped, 2 failed |
| Unit suites of the changed areas together with all contract tests (`npx vitest run contract commandResultHandlers agentWs src/routes/agents/ backupProgress backupResultPersistence src/routes/backup/ backupWorker discovery snmp ...`) | 17291 passed, 8 skipped, 1 failed |
| `packages/shared` failure category tests | 230 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| `pnpm pre-pr` | 58 passed, 1 failed: API typecheck |

- The 3 failing tests (2 in `backupGcReclamation`, 1 in `discovery-report`) provoke a file permission error, which does not happen when the tests run as root. Without root's permission override both files pass (48 of 48, 10 of 10).
- The API typecheck ran out of memory in its test half. Its source half passes, and so do the 11 changed test files checked on their own. The full test half is left to CI.
- The integration suites ran before the last merge of `main` (patch changes only) and before a last change to types only; they were not run again after it.

Seen red first:

- backup transports: 42 of 48 failed before the change. The product failures: HTTP by hand and by policy `completed` with no restore point; empty, plain-text and no-snapshot output `completed` on both transports; output encoded twice refused; a failed backup losing its own error. Some of the 42 were mistakes in my test setup, in the reaper and storage-search cases; the storage-search cases pass on unchanged product code and are proofs, not regressions.
- discovery and SNMP: with the shared function switched off, 6 of 72 failed, all HTTP. The failed-poll case passes either way.
- failure category: 2 failed before the pattern was added.
- The review fixes (own error of an unreadable failure, kept upload size) were changed together with their tests and not seen red separately.

## Review

One in-session reviewer subagent; no blocking bug. Fixed: a SQL Server route test that passed by accident; a missing test for skipped runs; a failed result with neither error nor readable details now names the bad field again; the new failure keeps the uploaded byte count; a handler failure test that had moved to another branch.

Not fixed, existed before: when a device names a snapshot it was not allowed to write, the job is failed correctly but the manual SQL Server and Hyper-V routes still answer 200 with that id.

## Refused calls

None.

## Not verified

- No real agent, SQL Server, Hyper-V, switch or browser.
- The whole API and web unit suites (left to CI).

## Decisions for the owner

1. The new rule covers every backup kind, not only SQL Server and Hyper-V. Runs the device skipped still complete.
2. A job failed by the new rule carries no reaper marker, so by today's rules a later agent result does not repair it; the storage search can. I did not widen the rule.
3. `packages/shared` got one pattern so the new message is in the `agent` failure category instead of `unknown` (the brief said API only).
4. Should scheduled backups, scans and polls reach a device that has no WebSocket? See above.

## Lab plan

Real agent, with the WebSocket path refused at the edge and HTTP left open.

1. SQL Server by hand: full, differential, log. Expect three restore points and one chain with all three.
2. Hyper-V by hand: expect one restore point.
3. SQL Server and Hyper-V by schedule: expect that nothing is dispatched while the WebSocket is refused. Then let the WebSocket connect and expect restore points.
4. One discovery scan and one SNMP poll: the same two steps; hosts and metrics are stored once connected.
5. Repeat step 1 with the WebSocket open and compare the rows.
6. Stop the SQL Server service and back up by hand over HTTP: expect `failed` with the device's own error.

## Release note

- Fixed: SQL Server and Hyper-V backups from a device that reports over HTTP now get their restore point, and SQL Server its backup chain.
- Changed: a backup that a device reports as successful without details is now shown as failed, because there is nothing to restore from.
- Fixed: discovery scan and SNMP poll results that arrive over HTTP are recorded.

