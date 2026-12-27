# HANDOFF: cloud-15416-script-transaction

**Result:** the hang is reproduced on a real Postgres and fixed. PR: #15427, https://github.com/LanternOps/breeze/pull/15427 (branch `fix/15416-script-run-transaction`, `Refs #15416`). No migration.

"Verified" = seen in a run against Postgres 16; the hold test also ran on Postgres 18. "Read" = read in the code. "Inferred" = a conclusion from those.

## Short answer

- `dispatchScriptToDevice` inserted `script_executions` on the caller's transaction. It then opened a **second** connection to resolve and record the restore point, while the first transaction waited for it in JavaScript.
- The insert's foreign keys hold a `KEY SHARE` row lock on the device and organization, and table locks on `devices` and `organizations`. If the second connection needs something behind those locks, neither side can move. Postgres reports no deadlock, because the first session is idle in its client. The second connection has no statement or lock limit, so nothing ends the wait.
- **A flow run needs no third session (verified).** It locks the device row `FOR UPDATE`, and the restore-point row's foreign key then needs that row from the other connection. On the old code, every flow run on a Windows device whose policy asks for a restore point before scripts blocked itself.
- Manual runs, automations and script monitor ticks hung when a third session queued for an exclusive lock on `devices` or `organizations` between the two connections (verified).
- In every held wait of the final test, the holder's last statement was the insert into `script_executions`, as on the reporter's server (verified, Postgres 16 and 18). An automation can also hang a little earlier, in the actor read before that insert; its last statement is then a different one, so that variant does not match the report.

**What started the run on the reporter's server is still unknown.** A flow run fits best, because it needs nothing else (inferred). A schema change at the same moment fits too.

## 1. Steps between the insert and the commit (old code)

Locks held after the insert, for every caller (read; the device and organization conflicts are verified):
- `KEY SHARE` on the rows the execution points to: device, organization, script, user, and the automation run, monitor, proposal and review when set.
- `ROW SHARE` on those tables and `ROW EXCLUSIVE` on `script_executions`, plus the new row's index entries.
- Advisory locks: only where the second table lists one.

| Step after the insert | Needs | Limit on its wait |
|---|---|---|
| Restore point: resolve the policy (second connection) | `ACCESS SHARE` on `devices`, `organizations` and the policy tables | none once connected |
| Restore point: insert the ledger row (second connection) | `KEY SHARE` on the device row, through its foreign key | none |
| `queueCommand`: tenant status (second connection for a tenant-scoped caller, otherwise joins) | `ACCESS SHARE` on `devices`, `organizations`, `partners` | none |
| `queueCommand`: partner trust (second connection; hosted only, off when self-hosted) | `ACCESS SHARE` on the same tables; a denial also writes an audit row and waits for it | none |
| `queueCommand`: resolve `created_by` (second connection) | `ACCESS SHARE` on `users` | none |
| `queueCommand`: insert the command | runs on the held transaction | Postgres sees any deadlock |
| `queueCommand`: audit rows | other connections, **not awaited** | not relevant |
| On failure: delete the ledger row (second connection) | the ledger row | none |

- Payload encryption is in-process.
- Every production caller defers delivery, so Redis, sockets, queues and `fetch` come after the commit (read).
- Getting a pool connection is limited separately: `DB_POOL_ACQUIRE_TIMEOUT_MS`, 10 seconds by default. All the second connections above go through that limit (read). With 200 callers at once, every caller that had to wait got `DbPoolAcquireTimeoutError` at 10 seconds (verified). Setting it to 0 turns the limit off.

Extra locks and steps per caller:

| Caller | Transaction | Extra locks at the insert | Old-code result |
|---|---|---|---|
| Manual run (web, mobile, remediation) | tenant scope, one for **all** devices of the run | batch row; all earlier devices' rows. The actor and tenant reads for device 2 onward also ran behind device 1's locks | hangs with a third session (verified) |
| Automation | system scope, one per device | organization `FOR SHARE`, device `FOR NO KEY UPDATE`, claim row | hangs with a third session (verified). The actor read also waited behind the locks taken before the insert (verified) |
| Script monitor tick | system scope, one for the whole tick | tick advisory lock; all earlier devices' rows | hangs with a third session (verified) |
| Flow run | tenant scope, one per device | flow run `FOR SHARE`, **device `FOR UPDATE`**, claim row | **hangs alone** (verified) |
| AI `run_script`, proposal | system scope | approval lane advisory lock, policy lock | same steps (read), not run |
| AI `run_script`, library | system scope | none; it loaded variables on a second connection before the insert | same steps (read), not run |
| Review override, restore checkpoint | system scope | none | same steps (read), not run |
| Edition migration | system scope | device row, from its claim update | same steps (read), not run |

## 2. Third sessions tried on the old code (verified, script monitor tick)

| Third session | Result |
|---|---|
| `LOCK TABLE devices` or `organizations`, `ACCESS EXCLUSIVE` (what most `ALTER TABLE` takes) | hangs, for all four callers |
| `LOCK TABLE scripts` or `script_executions`, `ACCESS EXCLUSIVE` | no hang |
| `SELECT … FOR UPDATE` on `devices` or `organizations` | no hang |
| `DELETE FROM devices` | Postgres reports a deadlock and the run fails; it ends by itself |
| `CREATE INDEX` on `devices` | does not wait for the run |

The test proves with `pg_blocking_pids` that the third session waits for the run, and who holds whom.

## 3. Other explanations

- **A client connection that closes** while its transaction is open: Postgres ends the session at once (verified). It does not explain the report.
- **A client that goes silent without closing:** the session stays `idle in transaction / ClientRead` and keeps its locks (verified for a few seconds). With default Linux keepalive settings that can last about two hours (inferred from the settings). It fits the symptom, but needs a network path that drops packets silently, so it is unlikely between containers on one host.
- **A promise that never settles:** it gives the same picture in `pg_stat_activity` (verified). I found no step in this path that can stay unsettled except a database wait (read).
- **Waiting for a free connection only:** ends after 10 seconds, see section 1. It does not explain 16 minutes.

## 4. The fix

- The restore point and the actor are resolved **before** the first insert.
- In a system context, all reads of a dispatch join the caller's transaction instead of opening another connection.
- Manual and flow runs have a tenant scope, so they make those reads before they open the transaction (`prepareScriptDispatches`) and hand them over. Dispatch now throws if a tenant-scoped transaction is held and nothing was prepared.
- The restore-point row is written on the run's own transaction, so it commits or rolls back with the command.
- Partner trust is still checked for every command, now on the held transaction. Denials are audited after it ends, one at a time.
- A flow run prepares again, up to three times, if the device changed before it was locked.
- Kept: no orphan `pending` execution, ledger row only when a checkpoint is asked for, command id reserved before encryption, no rows after a refusal.

## 5. `idle_in_transaction_session_timeout` in production

**I would choose 60s, but only after the first group below is fixed** (package uploads, backup object lock and email matter most). It matches the development and test compose files, and device waits of 30 to 38 seconds still fit. 30s would break those. If protection is wanted sooner, start with 5 minutes: it would have ended the reported case, though very large uploads or retention runs could still exceed it.

This comes from reading the code; nothing was run with a limit, and it is not an exhaustive audit. Only idle time counts, and each statement resets it.

**Can stay idle longer than 60 seconds**
- `POST /software/catalog/:id/versions/upload` (`routes/software.ts`): reads the client's upload, then stores the package.
- Software upload `/complete` (`routes/softwareUploads.ts`): hashes and stores the package.
- Backup result processing with object lock (`services/backupResultPersistence.ts`, `jobs/backupWorker.ts`, backup snapshot, MSSQL and Hyper-V routes): one storage call per object, one after another.
- Backup configuration test (`routes/backup/configs.ts`), and storage deletes in `services/tenantCascade.ts` and `services/softwareCatalogOps.ts`.
- Email inside a transaction: `routes/users.ts`, `routes/userMembers/invite.ts`, `routes/accessReviews.ts`, `services/contractRenewal.ts`, `jobs/reportScheduleWorker.ts`.
- Google drift report (`services/aiToolsGoogle.ts`).
- Any route that reads a slow client's body inside its transaction, for example ticket attachments (partly read).

**About 30 to 38 seconds:** the 27 routes in `STILL_IN_TRANSACTION` (`routes/deviceWaits.contract.test.ts`: registry, services, tasks, event logs and similar) and 14 AI tools that wait for a device.

**Up to about 15 seconds:** macOS package search, direct Microsoft Graph tools, Redis and queue calls inside a transaction.

**What a cut-off transaction looks like:** the route answers 500 and nothing retries it, but the upload, email or device command may already have happened. A scheduled report could send its email twice on a job retry (inferred).

No compose file was changed.

## 6. Checks

| Check | Result |
|---|---|
| New hold test, old services, Postgres 16 | 18 of 30 fail, each on a run waiting behind its own transaction |
| New hold test, old services, Postgres 18 | the same 18 fail |
| New hold test, this branch, Postgres 16 and 18 | 30 of 30 pass on both |
| `vitest run --config vitest.integration.config.ts` on 111 files for script runs, automations, script monitors and restore points | 109 files pass, 2 failed. Both dispatched from a held tenant context without a preparation; I corrected their fixtures and re-ran both with the restore-point request and hold tests: 4 files, 68 tests pass |
| Unit suites of the changed services (102 files) | 97 files pass, 5 failed on missing mocks; corrected, and all 9 `scriptDispatch` files re-run: 173 tests pass |
| `npx vitest run contract` | 290 files: 289 pass (9584 tests, 3 skipped), 1 failed because new module state was not registered; registered, and re-run green |
| API typecheck | Source project (`tsconfig.src.json`): passes. The 24 changed test files, checked against its output: pass. The full test project ran out of memory twice and is left to CI |
| `pnpm pre-pr` | 57 checks pass, 1 failed: the API typecheck above, for memory; it reported no type error |

**Seen red:** the new integration test against the old services, 18 of 30 cases failed, all on a held wait. The 12 that passed: the four callers other than the flow run with no other session, and those four when refused by partner trust or when the command insert fails. Those last eight are regression cases, not proof of the bug.

## 7. Review

Review run: in-session reviewer subagent. No blocker.
- Fixed: denial audits all started at once after the commit; the "leaves no rows" cases could pass without a dispatch; nothing enforced the preparation; the command insert had no savepoint; partner-level manual runs and the AI variable load were not tested.
- Not changed: no integration case for the AI, review override, restore checkpoint and edition migration callers. They use the same joined path as the monitor tick.

## 8. Not verified

- The trigger on the reporter's server.
- The full API typecheck, which ran out of memory twice. CI has to confirm it.
- Postgres 18 beyond the hold test.
- The callers marked "not run" in section 1.
- Behaviour with a real agent.

## 9. Decisions for the owner

1. **Other restore-point callers.** Patch jobs, manual patch installs, software deployment, vulnerability remediation and fleet findings still open a second connection for the restore point (`buildRestorePointRequest`). The third-session hang can occur wherever the transaction already holds a lock on the device or organization (inferred, not tested). I left them out because the brief covers script runs. I recommend a follow-up that uses the two new functions there.
2. **The production idle limit** and the order of work in section 5.
3. One private note for the orchestrator: `apps/api/src/services/scriptDispatchPreparation.ts`.

## 10. Refused calls

None. `main` got one more commit (documentation only) after the last push; I did not merge it.

## Release note

Fixed: a script run on a Windows device with a restore-point policy could block itself or other work in the database until the API was restarted. Flow runs were affected every time, other script runs only when a schema change ran at the same moment. (#15416)
