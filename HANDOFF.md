# Handoff, round 3: long SQL Server and Hyper-V backups

Pull request #15203, https://github.com/LanternOps/breeze/pull/15203, branch `fix/long-database-backups`.
Rounds 1 and 2 are on `handoff/cloud-long-database-backups` and `handoff/cloud-long-database-backups-r2`.

`origin/main` was merged first (`7a768d48b1`). The one conflict, `docsIndex.json`, was solved by rebuilding the index and taking only the three pages this branch changes. It was merged once more before the last push (`30a6a32878`, no conflict).

## Points

1. **Limit for a job that waits in the device's queue: done.** It is the end of the publish lease, for every backup type, in the SQL filter and per row. A row without a lease counts `resolveBackupBaseLeaseMs()` from `created_at`. The silence rule is unchanged and the device still gets the stop. Reason: "Backup timed out: it was still waiting to start when the time for its result ran out (limit 168h)", with the length from the knob. It begins with "Backup timed out" because the job list sorts failures by that text; without it the job would show as an unknown failure. A test pins this.
2. **Texts: done.** The sentence about "24 hours for waiting and running together" is deleted in both pages, and the waiting limit is corrected. The pull request says what happens to jobs already running at the deployment. Decision 3 of round 2 is withdrawn: a child job that waits loses its start time with the first `queued` signal and has its 24 hours from its own start. The release note is corrected below.
3. **Tests for the faults that stayed green: done**, see "Planted faults".

## Tests seen red

On the branch with `main` merged, before the rule changed:

- Policy suite, 18 of 32 failed. For SQL Server and Hyper-V: the daily policy over 4 days; the job caught up after 19 hours, still waiting 12 and 30 hours later; the end of the lease with the new reason and the stop. For file, system image, database and application jobs: 30 hours of waiting; held to the lease whenever created; without a lease, with a changed knob. The catch-up test first failed for a wrong reason (no policy in the fixture); it was corrected and seen red for the right one.
- Manual suite, 4 of 48 failed: waiting until the lease runs out, and 4 days of waiting before the 24 hours of work.

The tests of point 3 pass on the old code, as they must. Each was seen red with its fault.

## Planted faults

Each alone; every one was caught.

| Fault | Failed |
|---|---|
| SQL filter without the lease condition | policy suite, 6 |
| SQL filter without the condition for rows that have no lease | policy suite, 4 |
| Per row: counted from creation instead of the lease | policy suite, 4 |
| Fixed 7 days instead of the knob | policy suite, 4 |
| Lease of a policy job one day long | policy suite, 10 |
| No stop to the device after the limit of waiting | policy suite, 6 |
| No stop to the device after 24 hours of work | policy suite, 2 |
| AI tool for SQL Server without the mark | manual suite, 1 |
| AI tool for Hyper-V without the mark | manual suite, 1 |
| Older helper: the selection leaves out marked rows | manual suite, 4 |
| Older helper: the preview leaves out marked rows | manual suite, 4 |

## Review of the new commits

One subagent reviewed the commit with the new rule. It found no error in the rule. The commit after it holds only the fixes from this review (texts, comments, one assertion, one test name).

| Finding | Result |
|---|---|
| A storage session ends 24 hours after dispatch, the wait does not | decision 1 |
| "Later runs are skipped while a policy's backup waits" is not true for every policy | sentence deleted; decision 2 |
| A file or image backup that starts at the very end of its lease cannot publish any more | decision 3 |
| The stop does not reach a SQL Server backup started by hand that still waits | decision 4 |
| The test of the refused late result did not pin the reason | fixed, it pins `publish_lease_expired` |
| The tests move the rows' clocks, not the lifetime of the dispatch record | see "Not verified" |
| The reason names the current knob, not the length at dispatch | left, as the brief asks; it differs only for a job sent before the knob changed |

## Checks

On the final code of this pull request. The typecheck and `pre-pr` also ran after the last merge of `main`; the test rows ran just before it. That merge brought only changes to patches and the web app.

| Check | Result |
|---|---|
| `backupManualLongRun` / `backupPolicyLongRun` | 48 / 32 passed |
| Those two and 14 more integration files next to the change (unanswered routes, skipped schedules, reaper, retention, results, progress, chains, catch-up) | 16 files, 325 passed |
| Unit suites of backup, reaper and commands | 253 files passed, 1 skipped; 7600 passed, 6 skipped |
| Contract tests (`npx vitest run contract`) | 286 files, 9491 passed, 3 skipped |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| API typecheck, sources half | passed |
| API typecheck, tests half, split into six parts to fit in memory | passed, all 8766 files |
| `pnpm pre-pr` | 57 passed, 1 failed: the API typecheck, stopped for lack of memory in its tests half. The two rows above cover it |
| 146 integration suites around backup and commands | not repeated in this round; in the round before, all passed but 2 tests in `backupGcReclamation`, which fail the same way on unchanged `main` here (file permissions) |
| 2 opt-in acceptance suites (`backup*.acceptance`) | not run |

## Not verified

- No run against a real agent, SQL Server or Hyper-V host. Hours are played by moving the rows' clocks back.
- The dispatch record in Redis is renewed by every `queued` signal; this was read in the code, not waited out.
- The long runs use a local destination, not one with a storage session.
- The rest of the API unit suite and the web suite were left to CI. CI was not watched.

## Decisions for the owner

1. **Destinations with a storage session.** The session lasts 24 hours from dispatch. A job that waits longer now keeps its place until its turn, then cannot upload, and the policy's runs in between are skipped. The rule was asked for every backup type, and `main` has no limit there either, so it is built that way; both pages say it. Recommendation: open the session when the backup starts, or renew it while the job waits, in a change of its own.
2. **Policy with a profile and several databases or machines.** The jobs after the first carry no mode, so while only they wait, the next run is not held back. With the longer wait more of them can pile up on a busy device. Recommendation: give them the mode, in a change of its own.
3. **File and image backups near the end of the lease.** The helper refuses to publish in the last hour of a lease, and nothing renews it. One that waits for most of the lease can upload everything and still fail.
4. **Stop for a waiting SQL Server backup started by hand.** The server sends it, but the helper knows such a backup only by its command id; Hyper-V backups are also known by the job id. It is the same on `main`. The fix belongs in `agent/cmd/breeze-backup/execution_queue.go` (`admitBackupWorkload`), which this brief does not touch.
5. **Older helpers without a queue** (before 0.110.0): a backup started by hand still holds back the policy's run there. Now pinned by tests.
6. **Jobs running at the deployment:** those started by hand already carry their type and get the 24 hours. Those of a policy have neither type nor lease and end by the old limits. None has the mark, so one started by hand can still hold back a policy run until it ends.

## Refused calls

None.

## Release note

- SQL Server and Hyper-V backups can now run for up to 24 hours, whether started by hand or by a policy. Before, they were marked failed after one to two hours and their result was discarded.
- A SQL Server or Hyper-V backup started by hand no longer causes the policy's next backup to be skipped (backup helper 0.110.0 or later).
- A backup that waits for others on the same device keeps waiting for up to 7 days after it was sent. After that it is marked failed, because its result could no longer be recorded.
