# Handoff: a SQL Server or Hyper-V backup started by hand is kept, however long it runs

PR: #15203, https://github.com/LanternOps/breeze/pull/15203
Branch: `fix/long-database-backups` (base `main`). No migration, no agent or web change.

## Premise

All four findings were proven again on a real database before anything was changed.

1. Both routes insert a `pending` job, the device acknowledges, the answer is 202, and the row stays `pending`.
2. A frame that carries the command id was dropped as "not-found".
3. After 60 minutes the reaper ended the job with "Backup dispatch never completed".
4. A later success was refused with `publish_lease_expired`; no restore point, no chain entry.

One sentence of the brief does not hold: "scheduled backups are not affected". The backup worker gives a lease to file and image backups only. A scheduled SQL Server or Hyper-V job gets none (see decision 1).

## What the agent sends, and which reaper rule applies

Read from `agent/cmd/breeze-backup/main.go`, `execution_queue.go` and `agent/internal/heartbeat/backup_forwarder.go`. The same for both kinds. Every frame carries the command id and `current:0, total:0`; no counter ever advances.

| Phase | What is sent | Interval | Job status | Reaper rule that can end it |
|---|---|---|---|---|
| Command not taken | nothing | - | `pending`, no sign of life | dispatch limit, 60 min after creation |
| Accepted into the queue | reply `{"queued":true}` | once | `pending`, sign of life | 15 min of silence, and at least 60 min old |
| Waiting for other work | frame `queued` | 15 s | `pending`, sign of life | the same |
| Starts | frame `starting` | once | `running`, start time | silence 15 min; offline 10 min |
| Runs | frame `executing` | 15 s | `running`, sign of life | silence 15 min; offline 10 min; 24 h in total |
| A counter advances (no agent does this today) | frame with bytes or files | - | `running` | the no-transfer rule (2 h or more) instead of the 24 h total |
| Reply `{"started":true}` | no agent in the history sends it for these types; the server accepts it | once | `running` | silence 15 min, so a job without frames ends then; a later success is still recorded |
| Ends | an ordinary command result; no last frame | once | `completed` or `failed` | - |
| Helper older than the queue | no acknowledgement, no frame; the agent gives up after 30 min | - | `pending` | unchanged |

- Frames go over the socket only and are dropped while it is down. The result is kept and sent later.
- Before this work the no-transfer rule would have ended a linked job after 2 hours, because no counter advances. That is why the reaper changed.

## The lease

- Same function as for file and image backups: now `backupPublishLeaseExpiresAt()` in `backupGcKnobs.ts`, used by the worker and by the four places that insert these jobs.
- The brief speaks of a renewal. There is none for scheduled backups either: the lease is a fixed 7 days from dispatch. None was added.
- No base pin: these backups have no dedupe base.
- `checkLateResultBaseFence` is unchanged. No lease and an expired lease are still refused; both are tested.

## Who starts these commands

| Caller | Writes a job | Now |
|---|---|---|
| `POST /backup/mssql/backup`, `POST /backup/hyperv/backup` | yes | fixed |
| AI tools `trigger_mssql_backup`, `trigger_hyperv_backup` (chat and MCP) | yes | fixed. Nobody recorded the acknowledgement on their job before |
| `jobs/backupWorker.ts` (schedule and "run now") | yes; job id is the command id | unchanged |

No other caller was found.

## Decisions for the owner

1. **Scheduled SQL Server and Hyper-V backups** have no lease, and end after 2 hours by the no-transfer rule although the agent still reports. The brief asks for scheduled jobs "as before", so they are unchanged, and a test pins it. The same two changes would fix them. Recommended as a follow-up.
2. **A queued job stays `pending`** (with a sign of life) until the agent says it starts. The brief says "running at the acknowledgement"; scheduled backups and an existing suite do it this way, so a waiting backup does not show as running.
3. **A lost reply** no longer ends a job that gave a sign of life within 15 minutes (found by the review).
4. **A route that times out** while waiting for the reply still fails the job without the reaper's mark, so its late success is refused. The open PR on those two files changes exactly that, so it was left to it. When it is on main, merge main and run `backupManualLongRun` again.
5. **Stopping a SQL Server backup:** `backup_stop` names the job id. The helper knows Hyper-V work by that id, but SQL Server work only by the command id. A cancelled SQL Server backup stays cancelled in Breeze but keeps running on the device. Needs an agent change.
6. **Storage sessions** last 24 hours from delivery, including the time spent waiting, and end when the job ends. With such a destination, a success after the reaper is only possible if the upload had already finished. The docs state the 24 hours.
7. **`trigger_mssql_backup`** sends only `backupJobId`; the agent reads `jobId` for the snapshot attestation. The Hyper-V tool sends both. Not in this brief, left alone.

## Seen red first

`backupManualLongRun.integration.test.ts` on unchanged code: 16 of 24 failed, for the reasons in "Premise". The 8 that passed are limits that must hold before and after: device never took the command, same success twice, late failure, no or expired lease (each for both kinds).

Cases added later were proven by breaking the code: the device check of the link, the HTTP acknowledgement, the counter condition, the `manual` condition, and the sign-of-life check on a timed-out command. Each made its own test fail.

## Checks

| Check | Result |
|---|---|
| `backupManualLongRun.integration.test.ts` (new) | 34 passed |
| 107 integration suites: `backup*`, the stale-backup and other expiry reapers, `command*`, late results, query budget, AI backup tools (one at a time) | 106 files passed, 1 failed; 1975 tests passed, 2 failed, 1 skipped |
| The 2 failures, in `backupGcReclamation` | the same 2 fail on unchanged `main`: they need file permissions that the user running the tests bypasses |
| 2 opt-in acceptance suites (`backup*.acceptance`) | skipped by default, 13 tests |
| After the last merge of `main`: the new suite, stale-backup reaper, route write session, progress, command replay | 5 files, 100 passed |
| Unit suites of what changed | 39 files, 1620 passed |
| All contract tests (`npx vitest run contract`), before the last merges of `main` and the CI-map change | 285 files, 9480 passed, 3 skipped |
| `pnpm pre-pr` on the final code | 57 passed, 1 failed: the API typecheck ran out of memory |
| API typecheck, sources half (`tsc --build tsconfig.src.json`) | passed |
| API typecheck, tests half | **not completed** (out of memory). The changed and new test files alone pass |

The first `pre-pr` run also failed `.github/scripts/integration-suites.test.mjs`: the new suite imports sources of other suites. Four lines in `.github/scripts/integration-suites.txt` fix it.

## Review

One in-session reviewer subagent read the diff: no blocker, 1 medium and 4 low findings.

- Fixed: a command timeout ending a job that still reports; a silent acknowledgement that names no job; the missing tests; the docs on the 24 hours.
- Left: the route timeout (decision 4) and stopping a SQL Server backup (decision 5).

## Refused calls

None. The API typecheck was tried three times (twice in `pre-pr`, once alone with a smaller heap).

## Not verified

- No real agent, SQL Server or Hyper-V host. Frames are played from the agent's source; hours are played by moving the rows' clocks back.
- The long runs use a local destination, not a storage session.
- The tests half of the API typecheck (out of memory). CI has to confirm it.
- The full API unit suite and the web suite were left to CI. CI results were not watched.
- Jobs already in flight at deploy have no lease; their late success is still refused.

## Release note

- A SQL Server or Hyper-V backup started by hand is now recorded when it takes longer than an hour, up to 24 hours. Before, it was marked failed after an hour and its result was dropped.
