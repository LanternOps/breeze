# Handoff: command order (#16022) and SentinelOne isolation (#16023)

- Branch: `fix/command-order-and-isolation-count`, from `origin/main` at `43b511f6ee`. `main` had not moved at the last push.
- Pull request: **none opened, as the brief says.** The text is below under "Pull request text". No comment was posted and no security review was asked for.

## Round 2

Tip `731bdfc265`, one new commit. `main` had not moved.

| Asked | State |
|---|---|
| 1. `commandReconcile.ts`, `notSuperseded` | Done: `isQueuedBefore(deviceCommands, newer)` in place of `id <>`, with `created_at >=` kept beside it. `commandReconcilePlans` passes unchanged |
| 2. `commandClaimEligibility.ts`, the preparation | Done: ordered with `claimOrder()`; one import, one line, nothing else. No import circle at run time: the import back is of a type only |
| 3. The migration | Renamed to `2027-03-05-150000-device-commands-queue-seq.sql`; schema comment, test path and the sentence in the header corrected |
| 4. Header of `commandOlderInFlight.ts` | Done, under "Limits of a hold" |

Seen red first:
- Re-send: of two `set_log_level` with the same `created_at`, the first finished and the second lost, the second was not sent again. Its counterpart (the first lost, the second finished: never sent again) passes with and without the change.
- Preparation: 130 waiting commands of one transaction, the first ten moved to the end of the table. The heartbeat took none, because the ten that the claim takes first were not prepared.
- 3 and 4 change names and comments only, so no test could be red.

Checks of round 2, all on the new code:

| Check | Result |
|---|---|
| Integration: `commandOlderInFlight*`, `commandReconcile*`, `caughtQueryServiceRows`, `patchJobRestartAfterCommit`, and two files that use the preparation | 9 files, 303 passed, 1 skipped |
| Unit files that use the changed services, and all unit and contract tests that read migrations (`migration*` included) | 181 files, 7,036 passed |
| `test:rls-coverage`; `check-drift`; migration naming and immutability scripts | 117 passed; no drift; OK |
| Typecheck of the source project and of the two changed test files; ESLint on the changed files | clean |

Not run again: `pnpm pre-pr`, all contract tests that do not read migrations, and the other suites of round 1. There was no second reviewer.

## What the brief asked for (round 1)

| Asked | State |
|---|---|
| Show the wrong order on a real database | Done: freed places, 30 commands in one transaction, 8 to 29 went out before 0 to 7 |
| An order of writing that the database keeps; compare (a) and (b), choose, say why | Done: (b), a nullable sequence column `queue_seq`, only between equal `created_at` |
| Order inside one transaction | Proven, one by one and in one statement, by heartbeat and by push |
| Order over several transactions, not worse than today | Proven; `created_at` still comes first |
| Rows from before the change | Proven: they stay `NULL`, sort first, keep the order they had |
| The migration does not rewrite or lock for long | The file of the table and its rows are untouched, shown by a test; short lock with `lock_timeout` 5 s |
| Export and cascade registries | Nothing to register (`device_commands` has no `org_id`); suites pass |
| Plan before and after with 200,000 rows of other devices | Same index, node types and estimated cost; table in the pull request text |
| Do not edit the four files of the other worker | Not edited in round 1; round 2 asked for one change each in two of them |
| One spelling of device ids, answer in that spelling | Done |
| Look at the threat action | It had the same fault with internal ids; fixed. SentinelOne's own ids keep their spelling |
| 502 with both messages, also for threats | Done |
| Who may isolate, which devices are reached | Unchanged |
| Two commits | **Four**, and one for round 2, see deviations |
| Reviewer subagent | Done, see below |

## Deviations

1. Four commits, not two. Two are the points of the brief. Two small ones follow from the review and the typecheck. The first commit was already pushed and force-push is not allowed; a squash merge removes the difference.
2. `services/patchJobFinalizer.ts` is changed (one comparison). It asks whether a newer restart was sent before it gives a stranded one back, by the same rule as the claim. With the old comparison the two would disagree.
3. For types of which an agent keeps only the last command (`set_auto_update`, `schedule_reboot`, ...) commands of one transaction now also go in the order of writing. Before, their random id decided. An existing test that expects "by id" now describes rows from before the column.
4. `services/commandAudit.ts` removes `queueSeq` from the command history, because it counts the commands of all tenants.
5. The threat action now counts an id that was sent twice once (`requestedThreats`), as isolation already did.

## Review summary

Review run: in-session reviewer subagent. No finding that blocks.

| Finding | Done |
|---|---|
| My first form of the 502 went through the success path of the route | Fixed: the error shape is as before, only the status changed |
| `ALTER SEQUENCE ... OWNED BY` fails where the role that migrates does not own the table | Removed |
| `commandReconcile.ts`, `notSuperseded`, does not use the new order | Fixed in round 2 |
| The command history lists equal times by id | Not touched, see decision 1 |

## Checks of round 1

| Check | Result |
|---|---|
| Integration, real PostgreSQL and Redis: files with `commandOlderInFlight`, `commandDelivery`, `commandClaim`, `heartbeat` in their names, and `commandReconcile`, `patchJobRestartAfterCommit`, `caughtQueryServiceRows` | 18 files, 445 tests passed |
| Integration: cascade, org merge, and the changed files again after the review fixes | 19 files, 234 passed |
| Integration: export policy, unprivileged migrator, command history scope, offline queue | 4 files, 56 passed |
| `test:rls-coverage` | 117 passed |
| `check-drift` | no drift |
| Unit: `services/sentinelOne`, `routes/sentinelOne`, commands, patch jobs, reaper, `db/` | 358 files, 9,701 passed, 4 skipped |
| All contract tests (`vitest run contract`) | 292 files, 9,651 passed, 3 skipped |
| Last run of the changed files, after a types-only fix | integration 5 files, 120 passed; unit 11 files, 185 passed |
| `pnpm pre-pr` | 60 steps passed; the API typecheck did not finish |
| API typecheck in parts | source project clean; the changed test files clean; the whole test project ran out of memory and is left to CI |

- The unit, contract and larger integration runs were before the last commit, which changes types only. The changed files were run again after it.
- `pre-pr` first found two real type errors in the shared comparison; the check of the changed test files found one more. All three are fixed. `pre-pr` was not run again as a whole; ESLint on the changed files passes.

## Seen red in round 1

- Order: both cases with freed places, the last-one-wins types by heartbeat and by push, the old row before a newer one of the same time, the two migration tests (no migration yet).
- `patchJobFinalizer`: red with the old comparison put back (`pending` instead of `sent`).
- SentinelOne: 8 unit tests (6 on spelling, 2 with 500 instead of 502) and 2 on real PostgreSQL.
- Not seen red on their own: the history test for `queueSeq`. Guards that pass without the change are named in the pull request text.

## Refused calls

None.

## Not verified

- The full API unit suite, the full integration suite and the typecheck of the whole API test project (out of memory here): CI has to show them.
- The migration on a table of production size, a real SentinelOne console, and old and new API processes side by side during a rollout.

## Decisions for the owner

1. **The command history** (`routes/devices/commands.ts`) lists commands of the same time by id, so a stop and its start can be shown the other way round. Should it use `queue_seq` too? Display only; left as it is.
2. One private note for the orchestrator: `apps/api/src/routes/sentinelOne.ts`.

## Release note

Commands queued together, such as a service stop and the start after it, now always reach the device in the order they were queued, and of two settings queued together the later one is sent again if it was lost. SentinelOne isolation no longer lists a device as not accessible because its ID was written in capital letters, and a request that SentinelOne refuses is always reported as such (#16022, #16023).

## Pull request text

Title: `fix(api): deliver commands in the order they were queued, and count SentinelOne devices once`

---

## Summary

- **Commands queued together reach the device in the order they were queued.** All commands of one database transaction have the same `created_at`, and the place of a row in the table (`ctid`) decided between them. A freed place is used again, so a start could go out before the stop queued ahead of it. The database now numbers every new row (`device_commands.queue_seq`), and equal times are decided by that number.
- **Of two settings queued together, the later one is sent again when it was lost.** Each used to count as newer than the other, so neither was. The earlier one is still never sent after the later one.
- **More than 100 waiting commands of one transaction do not hold up a claim.** The check before a claim reads its first 100 rows in the claim's own order, so it covers the rows that the claim takes.
- **SentinelOne: one device counts once, however its id is written.** Device ids are brought into the stored spelling before they are made unique, and the answer uses that spelling. The threat action does the same for internal threat ids. An id of SentinelOne keeps its spelling.
- **SentinelOne: a refused action stays a 502 when its record cannot be saved**, with both messages, for isolation and for threat actions (it was a 500).

### Why a sequence column and not `clock_timestamp()` for `created_at`

| | `created_at` from `clock_timestamp()` | `queue_seq` (chosen) |
|---|---|---|
| Order in one transaction | by clock: two rows can have the same microsecond, and a clock can be set back | strictly growing, kept by the database |
| Order between transactions | changes from the start of the transaction to the time of writing | unchanged: `created_at` still comes first |
| Other readers of `created_at` | every one gets a new meaning: age limits, lists, retention, and comparisons with the transaction's own `now()` | none affected |
| Existing rows | unchanged | `NULL`; they sort first and keep their previous order |
| Migration | default only | nullable column, then its default: catalog only, no row rewritten |

- The migration takes a short exclusive lock with `lock_timeout = '5s'`. `ADD COLUMN` with the `nextval()` default in it would rewrite the table, so the default is set in a second statement.
- `device_commands` has no `org_id`: no cascade, merge or export registration is needed, and those suites pass.
- The number counts the commands of all tenants, so it is removed from command history and from what the AI evidence reads.
- One rule, in `commandOlderInFlight.ts`, now decides everywhere: the claim of a heartbeat and the preparation before it, the wait behind an older command, the re-send of a lost command (`commandReconcile.ts`), and the check before a stranded patch restart is given back (`patchJobFinalizer.ts`). The re-send keeps its condition on `created_at` beside it, so its index probe is unchanged. For the types of which an agent keeps only the last, commands of one transaction now also go in the order of writing, where the random id decided before.
- While servers of the old and the new version run together, two such commands of one transaction can wait for each other, until the old version is gone or the time of the hold is over.

### The plan of the claim, with 200,000 rows of other devices (10,000 of them open)

| Device | Before | After |
|---|---|---|
| ordinary history | `Limit > LockRows > Sort > Bitmap Heap Scan`, index `idx_device_commands_target_role` | the same, one more sort key |
| 5,000 finished commands of its own | `Limit > LockRows > Incremental Sort > Index Scan`, index `idx_device_commands_pending_created` | the same, one more sort key |

Estimated cost and rows are equal before and after. The look for an older command also keeps its plan (`device_commands_pkey` and `idx_device_commands_device_open`).

## Linked Issues

Closes #16022
Closes #16023

## Merge Danger

**Door:** two-way. Reverting the code leaves a nullable column that nothing reads.

**Blast radius:** the order in which every device gets its waiting commands; which lost setting is sent again; the answers of the two SentinelOne actions.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests; each was seen to fail first, except those marked as guards
- [x] Existing tests pass (the suites below; the full unit suites are left to CI)

| Check | Result |
|---|---|
| Integration, real PostgreSQL and Redis: files with `commandOlderInFlight`, `commandDelivery`, `commandClaim`, `heartbeat` in their names, and `commandReconcile`, `patchJobRestartAfterCommit`, `caughtQueryServiceRows` | 18 files, 445 tests passed |
| Integration: cascade, org merge, and the changed files again after the review fixes | 19 files, 234 passed |
| Integration: export policy, unprivileged migrator, command history scope, offline queue | 4 files, 56 passed |
| `test:rls-coverage` | 117 passed |
| `check-drift` | no drift |
| Unit: `services/sentinelOne`, `routes/sentinelOne`, commands, patch jobs, reaper, `db/` | 358 files, 9,701 passed, 4 skipped |
| All contract tests (`vitest run contract`) | 292 files, 9,651 passed, 3 skipped |
| Last run of the changed files, after a types-only fix | integration 5 files, 120 passed; unit 11 files, 185 passed |
| After the last commit, integration: `commandOlderInFlight*`, `commandReconcile*`, `caughtQueryServiceRows`, `patchJobRestartAfterCommit`, and two files that use the preparation | 9 files, 303 passed, 1 skipped |
| After the last commit, unit: files that use the changed services, and all that read migrations | 181 files, 7,036 passed |
| After the last commit: `test:rls-coverage`, `check-drift`, migration naming and immutability | 117 passed, no drift, OK |
| `pnpm pre-pr`, before the last commit | 60 steps passed; the API typecheck did not finish |
| API typecheck in parts | source project clean; the changed test files clean; the whole test project ran out of memory and is left to CI |

Seen red before the change:

- On real PostgreSQL, with freed places in the table, 30 commands queued in one transaction: the heartbeat took commands 8 to 29 before 0 to 7. The test first checks that the places really are out of order.
- Three `set_auto_update` among other commands of one transaction came in the order of their random ids; pushed, the later one was not held behind the earlier one.
- A stranded restart was given back although one written after it was with the agent (seen with the old comparison put back).
- Of two `set_log_level` of one transaction, the first finished and the second lost: the second was not sent again.
- With 130 waiting commands of one transaction and the first ten moved to the end of the table, the heartbeat took none.
- A device id in capital letters counted as a second device and as not accessible; an internal threat id in capital letters counted as unmatched.
- A refused action whose record could not be saved: 500, in the unit tests and on real PostgreSQL in a held transaction.

Guards that also pass without the change: the earlier of two settings is never sent again, the order over several transactions, the order of rows from before the column, SentinelOne's own ids, and an accepted action whose record fails (200).

### Not verified

- The full API unit suite, the full integration suite and the typecheck of the whole API test project: left to CI.
- The migration on a table of production size. Shown instead: the file of the table and the existing rows are untouched by it.
- A real SentinelOne console. The provider call is a stub in the tests.
- Old and new API processes running side by side during a rollout.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5Mgzpt6mZ26v1JqnV2v
