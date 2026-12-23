# Handoff: SQL Server backup chains and five answers

- **Pull request:** #15145, https://github.com/LanternOps/breeze/pull/15145
- **Branch:** `fix/sql-chains-and-answers`, base `main`. PR body: `Refs #14905`.
- **Premise check:** both premises held on `main` when the work began.

## The points

| Point | State | Notes |
|---|---|---|
| 1. Backup chains | done | Shared type in `packages/shared`; one fixture holds the route's answer: the route's unit test asserts it and the page's test draws it. `snapshots` is `null` when the stored chain does not say which instance and database it belongs to. Limit: 10 per chain, sent as `snapshotsPerChain`. |
| 2. A device that does not answer | done (Hyper-V page: nothing to word) | No component calls `POST /backup/hyperv/backup`; the Hyper-V page has no backup button. None was added. |
| 3. Names of SQL Server devices | done | The page no longer looks at the discovery targets for a name. |
| 4. Suppressed until | done | `null` means without an end, as in `GET /alerts`; the status tells whether the alert is suppressed. The second read that the device record made for this is gone. |
| 5. Scan without devices | done | |
| 6. One notification channel | done | The list and the read by id share one visibility function. The read by id ignores `?orgId`. A text that is no id also answers 404. |

No migration was needed, and no table or column was added.

## Answers before and after

### `POST /backup/mssql/backup` and `POST /backup/hyperv/backup`

The two handlers behave alike unless a row says otherwise.

| Result of the command | Before | After |
|---|---|---|
| `completed`, readable result | 200 with the result and `backupJobId` | the same |
| `completed`, result unreadable or not stored | 500, job failed | the same |
| device only confirmed that it queued or started the backup | 202 `running` | the same |
| `failed` | 500 with the error of the device, job failed | the same |
| `cancelled` | 500 (the dispatcher turns it into `failed`) | the same |
| `timeout` | 200, and the job was marked failed, so a late result was dropped | **503 `command_timeout` with `backupJobId`; the job is left as it is; a late result completes it; audit result `dispatched` with the code** |
| `result_processing_failed` (the server could not store the result of the device) | 200, job failed | the same; see decision 1 |
| helper must be updated, or tenant not active | 409 | the same |

Hyper-V only: a `failed` result because the helper's session closed while it waited stays 500 (decision 3).

### The other routes

| Route | Before | After |
|---|---|---|
| `GET /backup/mssql/chains` | the stored rows | the same fields, and `deviceName`, `database`, `instance`, `health`, `continuity`, `lastBackupAt`, `lastBackupType`, `lastFullBackupAt`, `snapshots`; beside `data`: `snapshotsPerChain`. Order: broken, device, database |
| `GET /backup/mssql/instances` | without a name | adds `deviceName` (display name, else hostname, else `null`) |
| `GET /devices/:id/alerts` | without the end | adds `suppressedUntil` |
| `POST /cis/scan`, no device | 202, `CIS scan queued`, `jobId: null` | 202, a message that nothing was queued, `reason: 'no_eligible_devices'`, `jobId: null`, `deviceCount: 0` |
| `POST /cis/scan`, queued | 202 | 202, adds `deviceCount` |
| `GET /alerts/channels/:id` | no such route | 200 as in the list, 404 for any other channel, 403 without the permission |

## Review

Review run: in-session reviewer subagent (read only). It found nothing that blocks.

- Fixed: an old "no backup chain yet" stayed on the page after a read that got no answer; the API reference did not say that a silent job is marked failed after an hour; `sql-server.mdx` said that no chain is tracked; one more visibility case for the channel by id (partner user with selected organizations).
- Not changed: decisions 1, 2, 4 and 5 below.
- Not added: a channel-by-id test with system scope.

## Decisions for the owner

1. **`result_processing_failed`.** When the server cannot store the result of a finished backup, both routes still answer 200 and mark the job failed. This is older than this pull request, and the brief allows no other change of an answer. Suggested: an error with a code of its own, and leave the job open.
2. **A command that was never sent.** If the push fails and the device does not fetch the command either, the wait also ends as `timeout`: 503, audit `dispatched`, and the job stays pending until the hourly limit of the reaper marks it failed. Before, it failed at once. The answer cannot tell the two apart today.
3. **Hyper-V, lost helper session.** Other Hyper-V actions treat it as "not answered". The backup still answers 500, because the brief names only `timeout`.
4. **Audit of SQL Server backups.** The route writes `mssql.backup` only for a timeout. The other outcomes keep the general entry of the request, as before.
5. **A chain without a stored type.** The writer of a chain takes a missing type as `full`; the list of its backups shows no type then. Current agents always send it.
6. A job without a result is marked failed by the reaper after an hour. Whether a result after that is still accepted follows the existing rules.

## Checks

| Check | Result |
|---|---|
| API unit, changed routes (`src/routes/backup/`, `src/routes/alerts`, `src/routes/cisHardening`, `devices.endpoints`, OpenAPI) | 106 files, 2,591 passed |
| API contract tests (`npx vitest run contract`) and `aiToolsDocs` | 286 files, 9,524 passed, 3 skipped |
| Integration on a real database: the `backup*` suites that touch SQL Server or Hyper-V, channels, late results, and the 4 new suites | 21 files, 355 tests: 353 passed, 2 failed in `backupGcReclamation`, which this change does not touch (they need directory permissions that the test run ignored; with the permissions in force the file passes, 47 of 47) |
| The 4 new integration suites again, on the final code | 14 passed |
| Web: `src/components/backup`, `src/components/cisHardening`, `DeviceAlert*`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 162 files, 3,109 passed, 1 todo |
| `MssqlDashboard.test.tsx` again, after the last change of the page | 125 passed |
| `pnpm pre-pr` on the final code | not complete: 55 Node contract files, ESLint (API, web), `astro check` and the typecheck of docs, web and shared pass; **the API typecheck ran out of memory** |
| API typecheck in parts | source: passes, before the last merge of `main`; the changed test files: pass; all test files: ran out of memory, left to CI |

### Seen red first

- API: chains (shape, order, damaged data, limit), instance names and the SQL Server timeout (11 failing); CIS scan (2); channel by id (5); `suppressedUntil` on a real database.
- Web: 96 failing, among them the crash of the tab on the real answer of the route, the names, the link to the jobs, the CIS messages; later the stale "no backup chain yet" after a read without an answer.

Not seen red for the right reason:

- the Hyper-V timeout unit test (written together with the code);
- the `suppressedUntil` assertion in `devices.endpoints.test.ts` (added after the code);
- the chains integration test (written after the route; its first failures came from the fixture);
- the first failures of the late-result integration test came from the fixture;
- the extra case for selected organizations (the route already did this).

## Not verified

- **Nothing was seen in a browser**: not the chain list, the link to the backup jobs, the "suppressed until" line, nor the CIS messages.
- No real SQL Server, Hyper-V host or agent.
- The full API and web unit suites and the other integration suites: left to CI.
- The translations were written by the author of the change and not read by native speakers.
- The typecheck of all API test files did not finish here and is left to CI.

## Refused calls

None. One write came out different: the comment `@strix-security review` was sent with only that text, but a generated footer was added to it on the way. If the review did not start, post the comment again by hand.

This branch has two commits, because this paragraph was added after the first push.

## Release note

- The SQL Server tab of Backup shows the backup chains of each database again, broken chains first, with the device, the last backup and the reason why a chain is broken.
- When a device does not answer a SQL Server or Hyper-V backup in time, Breeze says that the outcome is not known, and a late result still completes the backup job. API: `POST /backup/mssql/backup` and `POST /backup/hyperv/backup` answer `503` with `command_timeout` and `backupJobId` in this case, no longer `200`.
- SQL Server instances show the name of their device also when no backup policy covers it any more.
- A CIS scan says for how many devices it was queued, and says so when no device could be scanned.
- API: `GET /alerts/channels/:id` reads one notification channel; `GET /devices/:id/alerts` sends `suppressedUntil`.
