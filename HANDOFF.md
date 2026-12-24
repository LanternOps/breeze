# Handoff: requests that wait for a device hold no database transaction

PR: #15240, https://github.com/LanternOps/breeze/pull/15240
Branch: `fix/device-waits-outside-transaction` (base `main`)

## Release note

Hyper-V, SQL Server, process and file actions no longer end in a plain "Internal Server Error" when a device takes long to answer. If nobody can say whether an action was carried out, the page now says exactly that instead of calling it failed.

## 1. Inventory: routes that await a device's answer

"Transaction" is the state before this change. None of the routes in the first two tables was in the self-managed list.

### Changed here

| Route | Longest wait | Transaction | Why |
|---|---|---|---|
| POST backup/hyperv/discover/:deviceId | 60 s | yes | 60 s or longer |
| POST backup/hyperv/checkpoints/:deviceId/:vmId | 120 s | yes | 60 s or longer |
| POST backup/hyperv/vm-state/:deviceId/:vmId | 60 s | yes | 60 s or longer |
| POST backup/mssql/discover/:deviceId | 60 s | yes | 60 s or longer |
| POST backup/mssql/verify/:snapshotId | 120 s | yes | 60 s or longer |
| GET system-tools/devices/:id/processes | 60 s | yes | 60 s or longer |
| GET …/processes/:pid | 30 s | yes | same file |
| POST …/processes/:pid/kill | 15 s | yes | same file |
| GET …/files | 30 s | yes | same file |
| GET …/files/drives | 15 s | yes | same file |
| GET …/files/download | 30 s | yes | same file |
| POST …/files/upload | 120 s for a large file, else 30 s | yes | 60 s or longer |
| POST …/files/copy, …/files/move | 60 s for each of up to 100 items | yes | 60 s or longer |
| POST …/files/mkdir | 30 s | yes | same file |
| POST …/files/delete | 30 s for each of up to 100 items | yes | 60 s or longer |
| GET …/files/trash | 30 s | yes | same file |
| POST …/files/trash/restore | 30 s for each of up to 100 items | yes | 60 s or longer |
| POST …/files/trash/purge | 30 s | yes | same file |

### Not changed

| Route | Longest wait | Transaction | Why not |
|---|---|---|---|
| GET backup/vss/status/:deviceId | 30 s | yes | one wait of 30 s |
| POST devices/:id/collect-boot-metrics | 30 s | yes | one wait of 30 s |
| POST devices/:id/startup-items/:itemName/disable, enable | 30 s | yes | one wait of 30 s |
| POST devices/:id/diagnose | 30 s | yes | one wait of 30 s |
| system-tools eventlogs (4 GET) | 30 s | yes | one wait of 30 s |
| system-tools tasks (3 GET; run, enable, disable) | 30 s | yes | one wait of 30 s |
| system-tools services (2 GET; start, stop, restart) | 30 s | yes | one wait of 30 s |
| system-tools registry keys, values, value (GET); key (POST, DELETE) | 30 s | yes | owned by another change |
| system-tools registry value (PUT, DELETE) | up to 30 + 30 s | yes | owned by another change; reaches 60 s |
| POST discovery/assets/:id/probe | 8 s | yes | short; holds its asset lock on purpose |

### Already without a transaction

`backup/hyperv/backup` and `backup/mssql/backup` (600 s), `filesystem/cleanup-execute` (about 270 s), `filesystem/system-cleanup/run`, `security/scan/:deviceId`, `remediation-suggestions/:id/execute` (60 s, through a service), `devices/:id/sessions/live` (10 s), and the tunnel host and HTTP paths, which open none.

MCP `tools/call` depends on the tool; `services/aiTools.deviceWaitContext.contract.test.ts` owns it.

## 2. Callers of `unknownOutcome`

All call sites are actions that change something; none is a GET. An API answer of 500 or more without a code now reads as "not known" there.

- Backup: RestoreWizard, VMRestoreWizard, MssqlDashboard, Hyper-V hosts. Failures that are certain got a code: `command_failed`, `command_not_sent`, `backup_job_not_created`, `restore_job_not_created`.
- Agreements: SendAgreementDialog, AgreementRequestsTable, RecordSignedAgreementDialog, AgreementTemplateEditor, TemplatesPage, SignedAgreementsPage.
- Contracts and billing: ContractDetail, DeleteDraftContract, InvoiceActions, InvoicesPage, billingWrite.
- Organizations: ContactsCard, OrganizationRecordPage, useDocumentQuestion.
- Software: cancelDeployment, EditPackageDialog.
- Devices: moveGroupDevice, reassignGroupDevices, DeviceGroupsPage, GroupScriptRun, scriptExecute, deviceActions.
- Time and tickets: timerActions, TimesheetPage, TicketQuickTimeEntry, TicketPartsCard, TicketChecklistCard, TicketsPage, TicketMoveOrgDialog, InboundReviewQueue.
- C2C: c2cAction and its users.
- PatchesPage uses only `isGatewayStatus`, which did not change.

No deliberate refusal with a 5xx and no code was found behind them, by search and not by proof, except two: `routes/c2c/connections.ts` "Failed to create connection" (owned by another change; practically unreachable) and a plain throw in the VM restore rebuild engine. Eight web tests used a 500 without a code to mean "refused"; they now use a real refusal.

## 3. Guard

`apps/api/src/routes/deviceWaits.contract.test.ts` reads the syntax tree. It fails for a route that waits 30 s or longer and is not listed, for a wait inside a database context, for a wait function that needs a context in a listed route, for a renamed import, and for anything it cannot read. 27 routes are allowed, each with its wait and a reason; a stale entry fails. It does not see a wait behind a service function, and counts a call in a loop once.

## 4. Review summary (Review run: in-session reviewer subagent)

One review, no blocker. Fixed:
- an interrupted command, or an answer that could not be recorded, was told as a failure on the backup routes;
- an error in the checks before a command existed was told as "did not answer in time";
- `command_not_sent` is now told on all backup device routes;
- the guard's gaps above, and its false alarm for two exclusive branches;
- a database test with a caller who may see both organizations of a move.

Not changed: a saturated database is answered with 500 `command_failed` and the text "Nothing was sent" on the converted backup routes, without `Retry-After`; an organization merge that runs at the same moment as the store after a discovery could make one of the two retry (suspected, not reproduced).

## 5. Checks

| Check | Result |
|---|---|
| API unit suites of the changed routes, command queue and route list | 3041 passed |
| All API contract tests (`npx vitest run contract`) | 9505 passed, 3 skipped, 1 failed; the one failure is fixed and its file passes (14) |
| New database suite, `idle_in_transaction_session_timeout` of 1 s, device answers after 2.5 s | 24 passed; 16 of its first 22 cases failed on the old code |
| 61 database suites: backup routes, commands, access context, row policies | 1062 passed |
| Web `src/lib` | 4676 passed, 1 todo |
| Web agreements and backup | 1539 passed |
| Web pages that use the changed helper | 4916 passed, 2 failed; both used a 500 without a code as a refusal, are corrected and pass (65) |
| `node --test .github/scripts/*.test.mjs` | 1650 passed, 2 failed (suite registration of the new file); fixed, that file passes (26) |
| `pnpm pre-pr` | all checks pass except the API typecheck, which ran out of memory here |
| API typecheck | all sources: no errors. Tests: the 15 changed test files have no errors; the full test half ran out of memory here three times and is left to CI |
| After merging `main`: API `routes/backup`, system tools, command queue, route list and guard | 2 of 1925 failed (new tests met the new code), corrected; `routes/backup` then 1860 passed |
| After merging `main`: web pages it touched | 452 passed, 1 failed (same reason), corrected; MssqlDashboard then 140 passed |

## 6. Seen red first

- Hyper-V, SQL Server and list tests on the old code: 62 failed, 663 passed.
- System tools and command queue tests on the old code: 34 failed, 917 passed.
- `unknownOutcome` tests on the old code: 3 failed, 11 passed.
- Database suite on the old code: 16 of 22 failed, with a closed connection and a plain 500. This confirmed the premise. The six that passed: the check of the timeout setting, three caller checks, two "device removed" cases.
- The guard, with the checkpoint and power routes taken off the list: failed and named both.
- Cases added after the review, with the first version of the two helpers put back: 13 failed, 174 passed. The `command_not_sent` cases, the guard's own new cases and the database case for a caller with both organizations were not seen red.

## 7. Not verified

- No real Hyper-V host, SQL Server or agent; the device's answer is written by the test.
- No browser run of the pages.
- The API typecheck of all test files: it ran out of memory. All sources and the 15 changed test files have no errors.
- The database suites after `main` was merged in, and the result of CI and of the strix review.
- The whole API unit suite, the whole web suite and the other database suites: left to CI.
- The database suite runs one route of each file against the short timeout; the other routes of the files are covered by unit tests and the guard.

## 8. Refused calls

None.

## 9. Decisions for the owner

1. The outcome audit entry stays under the organization in which the action was allowed and sent, also when the device moves during the wait.
2. Checkpoint, power state and verification store nothing, so nothing is read again after their wait.
3. Reads and actions with a single wait of up to 30 s in other files stay as they are.
4. Plain reads (process and file lists) still write no audit entry; the command row with its requester is the trace. Discoveries now have one.
5. SQL Server discovery whose result cannot be saved still answers 200 with `not_stored`, as its page expects; Hyper-V answers 503 `result_not_saved`.
6. `routes/c2c/connections.ts` could give its 500 a code.
7. The database suite is named `noTransactionDuringDeviceWait`, because a name starting with `device` would belong to the device suite, which may not import the backup routes.

One private note for the orchestrator: look at `apps/api/src/routes/systemTools/fileBrowser.ts`.
