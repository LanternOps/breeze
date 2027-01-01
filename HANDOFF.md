# Handoff: wave 1b-6, every wait ends

PR number and URL: none, as the brief asks. Title and text are under "Pull request text".
Branch: `feature/15447-deployment-policy-windows/wave-15456`, tip `348dddb280`. It starts at `d1c192b2c1` and has `d9fd023ddd` merged in (last section).

## Read first: what differs from the contract or the brief

1. **`errorCode` IS stored in the command's `result`**, for both transports (`services/storedCommandResult.ts`). The brief and the handoff of 1b-5 say that it is not. See "A stored `window_passed`".
2. No name, type or text of the contract was changed.

## What was asked for

| Task | State |
|---|---|
| Baseline: the other schedules keep outcome, text, count and order | Done: 5 tests, green on the old code and after |
| 1. The rows' timeout | Done |
| 2. The sweep, one test per line of the table in §2.9 | Done |
| 3. The last limit, one test per state | Done, with one counter and one log line |
| 4. A cancel that came too late | Done, on the clock of the row and on the clock of the command |
| The sweep beside an answer, a cancel and a start, both arrivals | Done. The start is the statements of §2.3 written in the test, because 2b does not exist yet |
| Every state has an end | Done: 24 states, each with and without a cancel, 37 days later, two runs of the whole reaper |
| Bounded run, and rows that always fail do not block others | Done: 500 rows per run, and the next run goes on behind the last one |
| Query plan with 10,000 deployments of other schedules | Done, see "The read" |
| `No devices are left in this deployment` (§2.9, last point) | Not in the plan's text of this wave. Not built here |

## Every state of an open row, and its end

T = the install timeout of a row, 75 minutes. "Limit" = one day after `window_wait_until`. "Waits again" becomes, by the rules of `returnRowToWaiting`, *cancelled* when a cancel was asked for and *failed: could not begin in 35 days* when `window_wait_until` is over. The reaper runs every 2 minutes, so each time is "at the next run after".

| State of the row and its command | When | End | End when a cancel was asked for |
|---|---|---|---|
| Waits (with or without an old command) | `window_wait_until` by the step of 2b; else the limit | by 2b; at the limit failed, outcome unknown | the same |
| Queued, also deferred | `deliver_by` | waits again (the install command domain) | cancelled |
| Queued, refused | `deliver_by` | failed with the refusal | the same |
| Sent once and given back, queued | `deliver_by` | waits again (§2.5) | cancelled |
| Claimed or sent | T after the handover; without that time, after the row's start, else the deployment's | failed, no response | failed, cancelled too late |
| No command linked, command missing, or the row names the command of an earlier attempt | T after the row's start, else the deployment's | failed, outcome unknown | the same |
| Closed: completed | next run | completed; failed if the exit code is not 0 | the same |
| Closed: failed by the device | next run | failed with its error | the same |
| Closed: `window_passed` | next run | waits again | cancelled |
| Closed: answer could not be processed | T after that answer | failed: "could not process the answer" | the same |
| Closed: no answer after the handover | next run | failed with the command's text | failed, cancelled too late |
| Closed: nobody took it in time, or deferred until the end | next run | waits again | cancelled |
| Closed: the same, but it was sent once | next run | failed, outcome unknown | cancelled |
| Closed: refused | next run | failed with the refusal | the same |
| Closed: marked as failed by a person | next run | failed with that text | the same |
| Closed: cancelled, never handed over | next run | cancelled | the same |
| Closed: cancelled after it was sent once | next run | cancelled, "after it was sent to the device once" | the same |
| Closed: cancelled while the device had it | next run | failed, outcome unknown | the same |
| Closed: the agent was installed again | next run | failed, "installed again before it answered" | the same |
| Closed, nothing stored, was handed over | T after the handover | failed, no response | failed, cancelled too late |
| Closed in a way that this version does not know | next run | failed, outcome unknown | the same |
| Anything above whose own end fails each time | limit | failed, outcome unknown | the same |

"Closed" rows are those whose command ended but whose row was not written. A success that arrives after any of the failed or cancelled ends still completes the row wherever `commandResultAcceptance.ts` accepts a late answer.

## A stored `window_passed`

- Stored with its code, on a `failed` command of the row's own attempt: the row **waits again**. Safe, because this answer says that the device read its windows and changed nothing, and it is what the live answer does too.
- Without the code: it is an ordinary failure. The row fails, and nothing starts. Also safe.
- The sweep reads the code only, never the message.
- **For wave 6:** if a command was delivered twice, the second copy must not answer `window_passed` while the first one installs. The server cannot tell the two apart.

## Which clock each comparison uses

All are the database's `clock_timestamp()`; no comparison of this wave uses the clock of the process.

| Comparison | Against |
|---|---|
| Silence since the handover | `device_commands.executed_at`, else the row's `dispatched_at`, else the deployment's |
| Answer that was not sent again | the command's `completed_at`, else its `created_at` |
| Last limit | `window_wait_until` plus one day |
| Waits again or is over (`returnRowToWaiting`) | the database's time, read after both locks are held |
| A command whose row ended: its delivery ends | `deliver_by` becomes the earlier of itself and now |

The two older paths that this wave uses but does not own compare by the process clock, as before: the install command domain of the reaper, and the `returnRowToWaiting` call in it.

## The read

Two reads in one statement: open rows through `software_deployments_schedule_idx`, and waiting rows through the index of wave 1a (`deployment_results_window_next_check_idx`).

- 10,000 deployments of other schedules with 50,000 rows, 10,000 of them pending: both indexes used, 15 buffers, none of those rows read.
- It does read the **finished** rows of `policy_window` deployments: 200 deployments with 20,000 finished rows took 859 buffers. This grows with the history. See decision 2.

## For the next waves

**Functions of this wave that 2b calls: none.** The sweep runs by itself in the reaper. What exists, in `jobs/policyWindowRowSweep.ts`:

| Signature | Meaning |
|---|---|
| `sweepPolicyWindowRows(options?: { limit?: number }): Promise<number>` | One run, in the system context of the reaper. Returns how many rows it ended or sent back to waiting. Also for the test "start beside the sweep" of 2b |
| `endOfRow(row: SweptRow): RowEnd` | Pure decision for one row: `leave`, `return`, `answer`, `fail` or `cancel` |
| `rowsToSweep(after: string \| null, limit: number): SQL` | The read, exported for its query plan |
| `OUTCOME_UNKNOWN`, `ANSWER_NOT_PROCESSED`, `CANCELLED_TOO_LATE`, `DEVICE_DID_NOT_ANSWER` | The texts |

What 2b will call is from 1b-5 and has not changed here: `returnRowToWaiting(tx, { row, commandId, now }): Promise<'waiting' | 'cancelled' | 'ended' | 'not_current'>`. The row must be locked, and `now` must be read after that lock.

- **2b:**
  - Write `dispatched_at`, `device_command_id` and the emptied `window_next_check_at` in one transaction. A row that is not waiting and has an old `dispatched_at` ends as "outcome unknown".
  - The command's `payload.retryCount` must equal the row's `retry_count`. If not, the sweep treats the command as one of an earlier attempt.
  - Ending a waiting row at `window_wait_until` is yours. The sweep only takes it a day later, and then the counter rises.
- **1b-7:**
  - The sweep reads `cancel_requested_at`. It changes the text of an install that never answered, and cancels one that never began.
  - Give a command that you close after sending the result of `closedAfterSending`.
- **Operations:** the counter `breeze_policy_window_rows_past_limit_total{state}` should stay at zero. States: `waiting`, `queued`, `handed_over`, `ended`, `missing`.

## Deviations

1. **The sweep owns every timeout of `policy_window` rows.** `reapStaleSoftwareDeploymentResults` leaves all of them out, not only the waiting ones. One owner, one clock, and the other schedules keep their code.
2. **Two small changes in the install command loop of the reaper**, which the plan does not name: it keeps the note `sentOnce` on a command that it closes (without it the sweep could not tell that the device may have the install), and it writes the text of a cancel that came too late.
3. **A command that was sent once, was closed, and whose row could not be written ends as unknown in the sweep.** The direct path sends the same row back to waiting (§2.5). See decision 1.
4. **A command that was cancelled while the device had it** ends as unknown and not as cancelled.
5. **A row that ends takes the delivery of its command with it**, also of one that is `sent`, so a send that fails later is not tried again.
6. **Files outside the plan's list**, each asked for by a repository test: `.github/scripts/integration-suites.txt` (one source line) and `__tests__/processLocalState.registry.ts` (one entry for the place where the next run goes on).

No assertion of an existing test was changed.

## Review

Review run: in-session reviewer subagent

Two rounds. The second one read only what changed after the first. Nothing blocking in either: no second install, no deadlock, no endless state.

| Point | Result |
|---|---|
| A row that the run leaves stayed locked until the run ended | Fixed, seen red |
| `window_passed` was measured by the clock of the process | Fixed, seen red |
| A failing row logged the statement with its values | Fixed: one line per run with ids of results and a cause, seen red |
| The test of every state did not check how each one ends | Fixed: status and text of all 48 |
| The read grows with finished rows | Decision 2 |
| Second round: the start could be later than the end, causes that are not from the database were lost, a wrong text for one unlikely state, two weak tests | Fixed, the first two seen red. Not reviewed again |

## Checks

| Check | Result |
|---|---|
| `softwareDeploymentSweep` (new) and `softwareInstallLockOrder`, final code | 87 passed |
| 24 neighbouring integration files (`softwareDeployment*`, `softwareInstall*`, automation, CIS, late results, resend, uninstall drain, remote sessions), before the last commit | 834 passed |
| `policyWindowRowSweep.test.ts`, final code | 18 passed |
| Unit suites of the reaper and its neighbours, 14 files, before the merge | 303 passed |
| Unit suites of the reaper, `softwareDeployment*`, the cancel, the late answers and the install boundary, 36 files, final code | 599 passed |
| All contract tests, 292 files, final code | 9652 passed, 3 skipped |
| `pnpm pre-pr` | 60 passed, 2 failed, both explained in the next two lines |
| `typecheck @breeze/api` | Source half passed. The tests half was ended for lack of memory; the three changed test files passed as a program of their own |
| `golangci-lint` | Did not run to the end: a system header (`pcap.h`) is missing. No Go code was changed |
| `integration-suites.test.mjs` | 26 passed |
| eslint on the changed files | passed |

## Seen red

- **Before the code:** 30 tests of the new file failed on their outcome, with the old reaper.
- **Review fixes, first round:** 8 tests failed on the code before them.
- **Review fixes, second round:** 3 tests failed on the code before them.
- **Two lines taken out on purpose:** the note `sentOnce`, and the filter that leaves `policy_window` rows to the sweep. The tests meant for them failed.

Only seen green: the 5 baseline tests, on purpose; most cases of both arrivals; the test with two organizations.

## Not verified

- The remaining integration files, the whole API unit suite and the web suite: left to the CI
- The sweep beside the real start of 2b and the real cancel of 1b-7, which do not exist here
- The tests half of the API typecheck as a whole, and the Go lint: left to the CI
- No browser check
- Whether this fits today's `main`. It was not merged, as the brief asks.

## What a person should look at in a browser

Nothing looks different: no `policy_window` row is created before 3b. To see that today's paths still work:

1. Deploy software to an online device and wait: the device in the deployment is completed.
2. Deploy to a device, and stop its agent after the install has reached it. After 75 minutes the device fails with "Server-side timeout: no response from agent".
3. Schedule a deployment for tomorrow: its devices stay pending.

## Refused calls

None.

## Private notes

None.

## Decisions for the owner

1. **Should an install that was sent once wait again when its row could not be written?** The spec sends it back on the direct path. The sweep ends it as unknown, because the brief asks for that where nobody can know. Recommended: keep it. It only happens when a write failed.
2. **Add a partial index for the sweep?** On `deployment_results (id)` where the row is pending, has a `window_wait_until` and no next check. It would stop the read from growing with finished deployments. It needs a migration, which this wave does not have. Recommended: together with the measuring in 2b.

## Release note

None.

## Pull request text

**Title:** `feat(api): every wait of a deployment that uses policy windows ends`

```markdown
## Summary

- A new domain of the stale command reaper ends every open row of a `policy_window` deployment that no other path ends: a device that got the install and never answered, a command that has ended or is gone while its row stayed open, and anything still open a day after the end of its 35 days.
- A device goes back to waiting only when its install cannot have begun. Where nobody can know, the row ends as "The outcome of this install is unknown. The software may be installed."
- Rows of the other schedules keep their outcome, text, count and order.

No route creates a `policy_window` deployment yet, so nobody sees a change.

## Linked Issues

Closes #15456
Refs #15447

## Merge Danger

**Door:** two-way

**Blast radius:** software deployments with policy windows, which nothing creates yet

## Type of Change

- [x] New feature

## How it works

- **The run.** At most 500 rows, by id, each in its own savepoint, row before command, and it waits for neither lock. A busy row is given back at once. The next run goes on behind the last row, so rows that always fail do not block the others.
- **The clocks.** Every comparison uses the clock of the database. Silence counts from the handover, else from the start of the device, else from the one of the deployment.
- **The last limit.** One day after `window_wait_until` a row fails as unknown in whatever state it is. A queued command is closed first. The counter `breeze_policy_window_rows_past_limit_total{state}` and one log line report it, without a device, an organization or a software name.
- **A cancel that came too late** has its own text when the device never answers.

Also changed:

- `reapStaleSoftwareDeploymentResults` leaves `policy_window` rows to the new domain.
- The install command domain keeps the note that a command was sent once, so that such an install does not start again by itself.
- `.github/scripts/integration-suites.txt` and `processLocalState.registry.ts` have one line more each, as their tests ask for.

## Testing

- [x] Added new tests

| Check | Result |
|---|---|
| `softwareDeploymentSweep.integration.test.ts` (new) and `softwareInstallLockOrder` | 87 passed |
| 24 neighbouring integration files, before the last commit | 834 passed |
| `policyWindowRowSweep.test.ts` (new) | 18 passed |
| Unit suites of the reaper and its neighbours, before the merge of the base | 303 passed |
| Unit suites of the reaper, `softwareDeployment*`, the cancel, the late answers and the install boundary, 36 files, final code | 599 passed |
| All contract tests, 292 files, final code | 9652 passed, 3 skipped |
| `pnpm pre-pr` | 60 passed, 2 failed, both explained in the next two lines |
| `typecheck @breeze/api` | Source half passed. The tests half was ended for lack of memory; the three changed test files passed as a program of their own |
| `golangci-lint` | Did not run to the end: a system header (`pcap.h`) is missing. No Go code was changed |

- One test holds a row in each of 24 states, with and without a cancel, moves the clock 37 days and checks the status and text of each after two runs.
- The sweep is tested beside an answer, a cancel and a start in both arrivals, on a real database.
- With 10,000 deployments of other schedules the read uses two indexes and reads none of their rows.
- No assertion of an existing test was changed.

### Not verified

- The remaining integration files, the whole API unit suite and the web suite: left to the CI
- The sweep beside the real start of a device, which a later wave builds
- The tests half of the API typecheck as a whole, and the Go lint: left to the CI
- No browser check: no page shows these rows yet

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MirLxg3Tk1zBRZbnWd
```

## Base moved

- `d9fd023ddd` (the second round of wave 1b-5) was merged into this branch. No conflict.
- **Changed here because of it:** the sweep now says of an install that was sent once what its cancel says ("Cancelled after it was sent to the device once…"), and no longer "before the device received it".
- **The 11 failures of `softwareDeploymentDeviceExit`** were there on `d1c192b2c1` without this wave, and are gone with the new base.
- `returnRowToWaiting` asks for the clock of the process, read after the lock. The sweep passes the time of the **database**, also read after the lock, as the brief asks.
- **A return that fails** leaves a closed command and a row that is pending and not waiting. The sweep takes it: `the command was never handed over (…): the row waits again`.
- The 24 neighbouring integration files, which hold every test file that the merge touches, ran again after the merge: 834 passed.

## Round 2

Branch tip: `9a9b91b473`. The base was not moved again, and nothing else was merged. What this section says replaces what stands above.

### The three points

| Point | What changed | Seen red |
|---|---|---|
| 1. One transaction for each row | `policyWindowRows` is in `SELF_CONTEXTED_DOMAINS`. `sweepPolicyWindowRows` opens its own transactions in the system context: one for the list, one for each row. The counter and the log line stay once per run, and `resumeAfter` stands where it stood | `each row has its own transaction: while the run works on one, the others can be locked`, run from the whole cycle: the first row was still pending and locked |
| 2. Both rules under one lock | Its own rule, then the last limit only if that says "leave". A busy row is left for the next run. After an error of its own rule, a second transaction tries the last limit | `a row that was busy is left, …` ended it as unknown; `both rules are decided under one lock` locked the row twice; `its own rule failed and the command was answered before the second try` ended it as unknown |
| 3. A success of an earlier attempt | The row takes it, at the time of that answer. A failure, an exit code other than 0, `window_passed`, an answer that was not processed and a command that is still queued say nothing, as before | `… that succeeded: the software is there, so the row is completed`, over both transports: nothing was done. The old test has become two |

Points 2 and 3 ran on the old code inside a transaction of the system context, so that they failed for the behaviour and not for the missing context.

### Where I went a little further

1. **The second try also asks the rule again** and leaves the row when the rule now says something else. Otherwise an answer that comes between the two transactions would be lost in the same way as in point 2.
2. **Point 3 also holds for a row that waits for its next window.** Section 2.5 names waiting rows too, and such a row would be installed a second time.
3. **A row that cannot even be read ends the run**, and the reaper counts the domain as failed (`-1`). Without this, a database that is away would cost the same error up to 500 times. The next run goes on behind that row. Seen red.

### State table, changed lines

| State of the row and its command | When | End |
|---|---|---|
| Open, and names the command of an earlier attempt that succeeded | next run | completed |
| Waits, and the same | next run | completed |
| Names the command of an earlier attempt that ended in any other way, or is still queued | T after the row's start | failed, outcome unknown |

The test of every state now has 26 states, each with and without a cancel.

### For the next waves

- `sweepPolicyWindowRows(options?: { limit?: number }): Promise<number>` **opens its own transactions. Call it with none held.** Inside a held one it joins that one, and all its rows stay locked. It throws when it could not read a row, after it has reported the rest.
- **2b, when it measures:** the sweep's read now also looks up the command of each waiting row that has one, by its primary key: 3 buffers for each such row (30,168 for 10,000). A row in its first wait has no command yet.

### Review

Review run: in-session reviewer subagent

On the first commit of this round. No second install by the sweep, no endless state, no wrongly completed row.

| Point | Result |
|---|---|
| A run that stops early did not count as failed | Fixed, see above. Not reviewed again |
| Two shapes of a stored success had no test (no exit code, no attempt number) | Added, only seen green |
| The cost of point 3 for waiting rows was not measured | Measured, see above |
| A known success is ended as unknown if writing it fails once, a day after the end of the wait | Not changed, decision 1 |
| A process that ends in the middle of a run loses the count of the rows that the last limit has ended so far | Not changed: the counter stays once per run, as asked |
| Nothing stops a caller that holds a transaction | Written in the comment of the function. The reaper holds none |

### Checks, all on the final code

| Check | Result |
|---|---|
| `softwareDeploymentSweep` alone | 68 tests, in the next line too |
| All `softwareDeployment*` integration files and `softwareInstallLockOrder*`, 13 files | 525 passed |
| `policyWindowRowSweep` and `staleCommandReaper*` unit suites, 13 files | 262 passed |
| All contract tests, 292 files | 9652 passed, 3 skipped |
| `typecheck @breeze/api`, source half | passed |
| `typecheck @breeze/api`, tests half | **Did not run:** the machine does not have 20 GB. The two test files of the sweep passed as a program of their own |
| eslint on the changed files | passed |

Not run again in this round: `pnpm pre-pr` and the other neighbouring integration files.

### Refused calls and private notes

None.

### Decision for the owner

1. **Should a stored success that cannot be written still end as unknown at the last limit?** It needs a row that is a day past its wait and one failed write, for example a lost connection. It follows your rule ("only when its own rule failed with an error, a second transaction tries the last limit"), so I kept it. The other way: leave such a row for the next run, and it would stay open for as long as the write fails. Recommended: keep it.

### Pull request text, whole again

**Title:** `feat(api): every wait of a deployment that uses policy windows ends`

```markdown
## Summary

- A new domain of the stale command reaper ends every open row of a `policy_window` deployment that no other path ends: a device that got the install and never answered, a command that has ended or is gone while its row stayed open, and anything still open a day after the end of its 35 days.
- A device goes back to waiting only when its install cannot have begun. Where nobody can know, the row ends as "The outcome of this install is unknown. The software may be installed."
- Rows of the other schedules keep their outcome, text, count and order.

No route creates a `policy_window` deployment yet, so nobody sees a change.

## Linked Issues

Closes #15456
Refs #15447

## Merge Danger

**Door:** two-way

**Blast radius:** software deployments with policy windows, which nothing creates yet

## Type of Change

- [x] New feature

## How it works

- **The run.** At most 500 rows, by id. The list is read in a transaction of its own, then each row gets one, row before command, and it waits for neither lock. A busy row is left for the next run, which goes on behind the last row, so rows that always fail do not block the others. When a row cannot even be read, the run stops and the reaper counts the domain as failed.
- **One decision for each row, under one lock.** Its own rule comes first, the last limit only when that rule says "leave". Only when its own rule failed, a second transaction tries the last limit, and only if the rule still says the same.
- **A success of an earlier attempt** that the row still names completes it, also while it waits for its next window. Nothing else of an earlier attempt says anything about the row.
- **The clocks.** Every comparison uses the clock of the database. Silence counts from the handover, else from the start of the device, else from the one of the deployment.
- **The last limit.** One day after `window_wait_until` a row fails as unknown in whatever state it is. A queued command is closed first. The counter `breeze_policy_window_rows_past_limit_total{state}` and one log line report it, without a device, an organization or a software name.
- **A cancel that came too late** has its own text when the device never answers.

Also changed:

- `reapStaleSoftwareDeploymentResults` leaves `policy_window` rows to the new domain.
- The install command domain keeps the note that a command was sent once, so that such an install does not start again by itself.
- `.github/scripts/integration-suites.txt` and `processLocalState.registry.ts` have one line more each, as their tests ask for.

## Testing

- [x] Added new tests

| Check | Result |
|---|---|
| `softwareDeploymentSweep.integration.test.ts` (new) | 68 passed |
| It, the other `softwareDeployment*` integration files and `softwareInstallLockOrder*`, 13 files | 525 passed |
| Unit suites of the sweep and the reaper, 13 files | 262 passed |
| All contract tests, 292 files | 9652 passed, 3 skipped |
| `typecheck @breeze/api` | Source half passed. The tests half did not run; the two new test files passed as a program of their own |
| eslint on the changed files | passed |

- One test holds a row in each of 26 states, with and without a cancel, moves the clock 37 days and checks the status and text of each after two runs.
- The sweep is tested beside an answer, a cancel and a start in both arrivals, on a real database.
- With 10,000 deployments of other schedules the read uses two indexes and reads none of their rows.
- No assertion of an existing test was changed.

### Not verified

- The remaining integration files, the whole API unit suite and the web suite: left to the CI
- The sweep beside the real start of a device, which a later wave builds
- The tests half of the API typecheck as a whole, and the Go lint (no Go code was changed): left to the CI
- No browser check: no page shows these rows yet

Review run: in-session reviewer subagent

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MirLxg3Tk1zBRZbnWd
```
