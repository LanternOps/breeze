# Handoff, round 2: SQL Server backup chains and five answers

- **Pull request:** #15145, https://github.com/LanternOps/breeze/pull/15145
- **Branch:** `fix/sql-chains-and-answers`, tip `2a3f820642`, base `main`. `main` was merged at the start, before the suites and before the last push.
- No migration. `CHANGELOG.md` and the release-notes draft are not touched.

## The points

| Point | State | Notes |
|---|---|---|
| 1. No chain that cannot be restored is called healthy | done | `fullSnapshotId` null answers `broken` / `missing_full_backup`, sorted first. The fallback for `lastFullBackupAt` is gone; the page says "No full backup is stored". "No break recorded" in 8 languages, not green, with one line under the heading. The stored value is `active`, not `healthy`; its meaning is in the shared type and the API reference. |
| 2. "View backup jobs" shows the job | done | The link is `#overview&job=<id>`: it opens the full list and that job, and reads the overview again. It also works in a new tab and after a reload. The text names the job; without `backupJobId` the link opens the full list. |
| 3. The promise that is not kept yet | done | `sql-server.mdx` and the text of `database_backup_lsn_mismatch` say only that a backup does not match the chain's full backup. The agent is not changed. |
| 4. Docs, late result after an hour | done | |
| 5. A backup that was never sent | done, small change | See below. |
| 6. An older read never replaces a newer list | done | Checked again after each of the three bodies. |
| 7. Tests for what stayed green | done | See "Seen red". |

### Point 5

`observeCommandResult` closes the row in two steps: first only while it is `pending`, then as before (`pending` or `sent`). If the first step closes it, no sender had claimed it: every sender claims the row before a frame can leave, and gives it back only when none did. `executed_at` is not read. The result then carries `neverSent: true`.

| Route | Before | After |
|---|---|---|
| `POST /backup/mssql/backup`, `POST /backup/hyperv/backup`, never sent | 503 `command_timeout`, job pending for up to an hour, audit `dispatched` | 503 `command_not_sent` with `backupJobId`, job failed at once with "The backup was never sent to the device (host), so it did not run", audit `failure` |
| the same, frame perhaps sent, or taken by a heartbeat | 503 `command_timeout`, job open | the same |
| `GET /backup/mssql/chains`, chain without its full backup | the stored state; `lastFullBackupAt` from the last backup | `broken`, `missing_full_backup`, `lastFullBackupAt: null` |

No other answer changed.

## Seen red

Before the code:

- API unit: the chain without its full backup (3 cases), never sent for SQL Server and Hyper-V, the wait (2).
- Integration: the chain after its full backup was removed, never sent (both routes).
- Web: the words of the chains, the mismatch text, the job link, never sent, the late body (instances, chains, devices), the jobs after a timeout, the link in a new tab.

With the fault put in, then taken out again:

| Fault | Caught by |
|---|---|
| organization filter of the chains out | integration, partner user with two organizations |
| organization filter of the instances out | the same test |
| early answer for a person limited to a site without devices out (instances; chains) | route unit test |
| an instance, or a chain, whose device cannot be read leaves the list | integration |
| "Broken" in green | page test |
| check after the body out (instances; chains; devices) | page test, one case each |
| overview not read again | `BackupDashboard.test.tsx` |
| first closing step also takes `sent` | integration, 6 of 8 fail |

## Review

Review run: in-session reviewer subagent (new commits only, read only). It found nothing important and could not refute point 5.

- Fixed: the link in a new tab or after a reload; the explaining line claimed that the last backup "found" no break; the note on `neverSent` names `schedule_reboot`, which one path gives back although it may have arrived.
- Not changed: decisions 1 to 4.

## Checks

| Check | Result |
|---|---|
| API unit: `src/routes/backup`, `src/routes/alerts`, `src/services/command*`, `agentCommandRelay*`, backup results and AI tools | 177 files, 4,197 passed |
| API contract tests (`npx vitest run contract`) and `aiToolsDocs` | 286 files, 9,524 passed, 3 skipped |
| Integration on a real database: all `backup*`, SQL Server and Hyper-V suites, suppressed alerts, channel by id | 82 files: 1,267 passed, 13 skipped, 2 failed in `backupGcReclamation`, which this change does not touch (they need directory permissions that the test run ignored; with the permissions in force the file passes, 47 of 47) |
| Integration: the command suites (`command*`, late and parked results, offline queue) | 26 files, 618 passed |
| Web: `src/components/backup`, `src/components/cisHardening`, `DeviceAlert*`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 163 files: 3,120 passed, 1 todo, 3 failed in `localeParity` (one text named the product twice). Fixed; `src/lib/i18n`, `src/locales` and `MssqlDashboard` run again: 1,099 passed |
| `pnpm pre-pr` after the last code change | not complete: 55 Node contract files, ESLint (API, web), `astro check` and the typecheck of docs, web and shared pass; **the API typecheck ran out of memory** |
| API typecheck in parts | source: passes; the changed test files: pass; all test files: left to CI |
| After the last merge of `main` | API source typecheck passes; `mssql`, `hyperv`, `commandQueue*`, `agentWs*`: 1,041 passed; web SQL Server tab, backup page and locales: 1,159 passed; 5 integration suites: 26 passed |

## Refused or different calls

- The comment `@strix-security review` was posted after the last push with only that text; the GitHub proxy added its generated footer to it.

## Not verified

- Nothing was looked at in a browser. No real SQL Server, Hyper-V host or agent was used.
- The full API and web unit suites, the other integration suites and the typecheck of all API test files are left to CI.
- The translations were not read by native speakers.

## Decisions for the owner

1. **The AI tool.** `get_mssql_backup_status` still reports the stored health, so it can say `active` for a chain that the page calls broken. The brief names only the route and the page. Suggested: the same rule in `services/aiToolsMssql.ts`.
2. **A refused or postponed delivery.** When a heartbeat refuses a backup or puts it off, the reason stays on the command row and does not reach the job. If the reaper closes the row first, the answer is `command_timeout`. Suggested: a separate change that carries the reason to the job.
3. **`isActive`.** It stays as stored, so a chain whose full backup was removed can show "Broken" beside "Active".
4. **Other docs.** `troubleshooting.mdx` names "a backup to a different tool" as a cause of a broken chain, and `overview.mdx` speaks of chain tracking for point-in-time recovery. Both are older than this pull request. Suggested: look at them with the change of the agent.

## Release note

- The SQL Server backup tab no longer calls a chain healthy: it says whether a break is recorded, and a chain without a stored full backup is shown as broken.
- A SQL Server or Hyper-V backup that was never sent to the device is marked as failed at once and no longer holds up the next backup.
- "View backup jobs" after an unanswered SQL Server backup opens the job.
