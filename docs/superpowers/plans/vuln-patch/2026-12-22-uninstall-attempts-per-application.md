# Plan: count automatic uninstall attempts per application, not per policy and device

Refs #14842, Refs #14640

> **For agentic workers:** use superpowers:executing-plans, one wave at a time. Read "Rulings", section 3 and
> "Tenant and permission rules" before any wave.

All `path:line` references are on `main` at `345ef930c0c77df939a88256dca1500e915fe1e8`, which contains pull
request 14862. **(V)** means the author read the lines. **(I)** means inferred, estimated or not tested. No
code was run.

| Short name | File |
|---|---|
| pass | the compliance check, `apps/api/src/jobs/softwareComplianceWorker.ts` |
| job | `processRemediateDevice` in `apps/api/src/jobs/softwareRemediationWorker.ts` |
| result helpers | `apps/api/src/routes/agents/helpers.ts` |
| row | one `software_compliance_status` row: one device and one policy |
| state | one row of the new table: one device, policy and application |

Other paths without a folder are under `apps/api/src/`.

**Approved 2026-12-22**, with the choices as written: 30 days for an exhausted application, eight automatic jobs per
device and policy in 24 hours, and at most 4 for a copied count. **Start W1 only after the command reconcile feature
(#14621) has merged its last code wave:** both change the two result transports, result acceptance and the stale command
reaper. Re-read section 3.1 and every line number against that `main` first.

## Problem

A software policy can uninstall applications by itself. It should try each application five times, then
stop. Today the count, the status and the errors belong to the row, so all applications the policy blocks on
a device share them. A lab run showed two faults, and the code explains both:

1. **Shared limit.** A second application can be given up on after fewer than five failures of its own.
2. **Lost failure.** When one application is removed, the failed state and the errors of the others are
   cleared. Software Inventory stops showing the failure until a later pass.

**Wanted:** attempts, last status and last error per application, device and policy. Five attempts each. Its
own "gave up" each. A success clears only its own state.

## Rulings

These were open decisions. They are settled.

| | Ruling | Reason |
|---|---|---|
| OD-1 | The state lives in a new table | The two inventory readers search by application name across all devices |
| OD-2 | An application is its name, trimmed and lowercased | A command carries no vendor, and with the version in the key each update would start five new attempts |
| OD-3 | Rows that gave up and name no failed application are held until a person acts | An upgrade must not start uninstalls that had stopped |
| OD-4 | Cooldown and grace period stay per device and policy | Timing changes are a separate issue |
| OD-5 | A policy edit does not reset a count | Most edits do not make an uninstall more likely to work |
| OD-6 | A device move deletes the device's states | The reason text belongs to the previous organization's work |
| OD-7 | "Gave up" shows until it is reset | Only a person can end it |
| OD-8 | The install counter is not changed | Installs have another identity (catalog id) and no reported fault |

## What exists

- **Row.** Unique on (device, policy). It holds `remediation_status`, `last_remediation_attempt`,
  `remediation_errors` and `uninstall_remediation_attempts` (`db/schema/softwarePolicies.ts:151-194`, V).
- **Pass**, every 15 minutes (`:90`). It gives up for the whole row at the limit (`:1236-1259`), else it
  queues the device after the grace period and the cooldown (`:1261-1277`), and then marks **every** target
  `pending`, also those whose job was dropped as a duplicate (`:1352-1370`). (V)
- **Job.** It locks the device (`:333-342`), clears the errors (`:592-598`), queues one command per armed
  violation and version (`:693-752`) and adds one attempt (`:799-806`). (V)
- **Results.** A success sets the row to `completed` and clears **all** errors (result helpers `:1251-1260`,
  V). That is fault 2.
- **Transports.** Each updates the command row to its final status and calls the result helper later in the
  same transaction (`routes/agents/commands.ts:575-619`, `:678-680`; `routes/agentWs.ts:3038-3071`,
  `:3128-3131`, V).
- **Removal runs** already derive one status from all commands of a target
  (`services/softwareRemoval/outcomes.ts:143-161`, V). This plan uses the same function.

## The design

### 1. One table

`software_policy_uninstall_states`, primary key `(device_id, policy_id, title_key)`.

| Column | Meaning |
|---|---|
| `title_key`, `software_name` | `lower(btrim(name))`, computed in SQL by one helper; and the name for display |
| `status` | `none`, `pending`, `failed`, `uninstalled`, `gave_up`, `held` (CHECK) |
| `attempts` | integer, 0 or more |
| `round_command_ids` | `uuid[]`: every command of the present round. No foreign key: finished commands can be pruned (`jobs/deviceCommandRetention.ts:1-10`, V) |
| `round_started_at`, `round_automatic`, `round_counted` | start of the round; queued by the policy or by a person; whether it counts as an attempt |
| `round_error` | the reason when the queue refused one or more versions |
| `last_error`, `last_error_status`, `last_failed_at` | redacted reason, cut to 500 characters as removal runs do (`outcomes.ts:58-59`, `:107-117`, V) |

- Foreign key `(device_id, policy_id)` to the row, `ON DELETE CASCADE`. The unique index it needs exists
  (`db/schema/softwarePolicies.ts:193`, V).
- Foreign key `device_id` to `devices`, `ON DELETE CASCADE`. Contract tests find device tables by it
  (`__tests__/integration/installBoundaryContract.integration.test.ts:92-131`, V).
- Partial index `(title_key, device_id) WHERE status IN ('failed','gave_up','held')`.
- Two columns on the row for the daily guard (section 4): `uninstall_window_started_at`,
  `uninstall_window_jobs`.

**Write rate (I, arithmetic).** 10,000 devices, one policy, cooldown 120 minutes. The pass already rewrites
10,000 rows per 15 minutes, about 11 per second. One application failing everywhere adds about 3 state
writes per second, and stops after five rounds. The pass writes a state only when it changes.

### 2. The present columns become a roll-up

They stay, so old readers and old processes keep working.

| Column | Meaning |
|---|---|
| `remediation_status` | first that applies among applications the policy still arms and the device still has: `pending`, `failed`, `gave_up` (also for `held`), `uninstalled` (stored as `completed`), else `none` |
| `uninstall_remediation_attempts` | the highest `attempts` of all kept states; a `held` state counts as the limit |
| `remediation_errors` | one entry per failed, given-up or held application, newest last, at most 25, with name, command, message, status and time |

- A compliant device still settles to `completed` first, as today (pass `:1083-1094`, V).
- The policy page therefore shows the right status and newest reason with no change.
- Device-wide reasons (cooldown, tenant not active, policy not armed) are still written to the row. They
  last until the next roll-up. A row is `in_progress` only inside the job's own transaction.

### 3. Rounds, locks and settling

All state writes are in one new file, `services/softwareUninstallStates.ts`.

#### 3.1 Lock order

**policy, device, command, removal run, run target, row, states.** Skip what a path does not need. Never
take an earlier one later. A path with several rows locks them all in one statement, by ascending row id,
after its commands and before it settles any. **Never wait for a second database connection while a row is
locked:** Postgres cannot see that kind of deadlock.

| Path | Locks |
|---|---|
| Job | policy `FOR SHARE`, device `FOR UPDATE`, row `FOR UPDATE`, states |
| Result, both transports | device `FOR KEY SHARE` **before** the terminal update of the command, then command, removal run and target, row, states |
| Organization move | device `FOR UPDATE`, commands, rows, states |
| Cancel, expiry, timeout | command, removal run and target, row, states. They never create a state, so they need no device lock |
| Policy save or delete | policy, commands, rows, states |
| Pass | rows, states. It never creates a state |
| A person's removal run | device (by the insert trigger of its commands), rows, states |

Why the result needs the early lock: a new state has a foreign key to the device, and that check takes the
key lock. The move holds the device and then wants the commands and rows (`services/deviceOrgMove/
moveDeviceOrgInTransaction.ts:511-516`, `:677-721`, V). Taking the device after the command could deadlock.
The audit apply result has the same problem and already solves it so
(`services/auditApplyResultLock.ts:6-24`; called at `routes/agents/commands.ts:582` and
`routes/agentWs.ts:3039`, V).

- Extend that helper to every `software_uninstall` result, successful or not, and rename it. Both call sites
  stay where they are. A device that is not visible any more is not locked, and then no state is written.
- The job locks the policy **before** the device. "Keep removing" writes the policy and then queues commands
  in one transaction (`services/softwareRemoval/run.ts:203-208`, `:271-275`, V), and that insert takes the
  device key lock (`2027-01-02-120100-device-commands-incarnation.sql:57-61`, V).
- Every `FOR UPDATE` on `software_policies` becomes `FOR NO KEY UPDATE`: `routes/softwarePolicies.ts:230`;
  `services/aiToolsCompliance.ts:418`, `:626`; `services/aiToolsPolicyPrereqs.ts:653`;
  `services/softwareInventoryDefaultLists.ts:260`; `services/softwareKeepRemoving.ts:209`, `:280`, `:422`;
  `services/securityAgents/managedPolicyGenerator.ts:326` and any other a source scan finds (V). A result
  holds the row and inserts an audit entry, whose foreign key needs only the policy's key lock. With
  `FOR UPDATE` that could wait on a save that waits for the same row (I).
- Cancel and the reaper settle the row first and the removal run second (`services/
  commandCancelPropagation.ts:390-419`, `jobs/staleCommandReaper.ts:384-424`, V). A result does the opposite
  (result helpers `:1150`, `:1181`, V). Swap the two blocks in cancel and in the reaper.
- The reaper handles all stale commands in one transaction (`jobs/staleCommandReaper.ts:638`, `:2105`, V). So
  it holds a row and then wants the next command. Give each command its own transaction.
- The pass writes the coverage of generated policies on a second connection, before it commits
  (`:1440-1452`; `services/securityAgents/coverageStatusStore.ts:28-31`, `:53-54`, V). Move that call after
  the commit, with `runAfterDbContextCommit` (`db/index.ts:1023`, V).

#### 3.2 A round

A round is every command one job queued for one application: one per installed version. Its ids are the ids
the queue returned.

- **No round starts while one is open.** Open means that a command of `round_command_ids` is `pending` or
  `sent`.
- **Recompute, do not step.** After any change, `recomputeRound` locks the row, reads **all** commands of the
  round in a new statement, and derives the outcome with `deriveRemovalTargetState`. It passes one entry per
  id. A missing command becomes a failed entry with "no result was recorded", and `round_error` becomes one
  more failed entry. The expected count is the number of entries. Without those entries the function gives no
  answer for an empty round, and does not join the reasons (`outcomes.ts:147`, `:154-157`, V).
- Two results at the same time are safe. The second waits for the row lock and then sees the first (I, tested
  below).

| Commands of the round | State |
|---|---|
| one is `pending` or `sent` | `pending` |
| none open; one failed, timed out, expired or was refused by the queue | `failed`, with the joined reasons |
| none open; all completed | `uninstalled`, reason cleared |
| none open, none failed; one was cancelled | `none` |
| a command row no longer exists | that command counts as failed: "no result was recorded" |

So version 1 failed and version 2 timed out is `failed`. If version 2 then succeeds late, the round is still
`failed`, because of version 1. If version 1 had succeeded, the late success makes it `uninstalled`.

**Attempts.** An automatic round adds 1 when it starts (`round_counted` true). It gives the 1 back, once, only
if **every** command was cancelled and has no `executed_at`, and no version was refused. That is final: a
cancelled command accepts no late result (`services/commandResultAcceptance.ts:45-58`, V).

**`gave_up` and `held` are sticky.** A recompute that gives `failed`, `pending` or `none` keeps the status; a
failure still updates the reason. Only three things end them: `uninstalled`, the start or adoption of a
person's round (which first sets the status to `none`), and a reset.

#### 3.3 State table

| Event | From | Effect on that application only |
|---|---|---|
| Job starts an automatic round | `none`, `failed`, `uninstalled`; `attempts` below the limit; no open round | `attempts` + 1, new ids, reason cleared, recompute |
| Job starts a person's round | any, no open round | `attempts` = 0, new ids, reason cleared, recompute |
| Job finds the round open, or **any** version of the application in flight from another source | any | no round for that application, no change, no attempt. Today's check is per version. The row keeps today's treatment (job `:703-713`, `:778-798`, V) |
| Job stops because the tenant is not active | any | applications not reached: no change |
| Result, cancel, expiry or timeout of a command in the round | any | recompute |
| Result of a command that is in no round (section 3.5) | any | adopt or ignore |
| Pass: round closed, `attempts` at the limit, cooldown over | `none`, `failed`, `uninstalled` | `gave_up`, one audit entry with the application's name |
| Pass: `pending`, but no command of the round is open | `pending` | recompute |
| Pass: absence proven (section 4) | not `pending` | state deleted; `gave_up` and `held`: see section 4 |
| A person removes the application from Software Inventory | no open round | state deleted, in every policy on those devices |
| Device moved | any | deleted in the move, after its commands are cancelled |

The person's removal replaces today's reset of the whole row (`services/softwareRemoval/run.ts:159-180`, V).
An open round is left alone there: its result settles it.

#### 3.4 Facts at dispatch

**Rule: the job decides on facts it reads under its locks, never on what the pass saw.** Before it queues an
application it checks, in this order:

1. The policy is active, not in audit mode, and owns the device. As today (`:310`, `:385-414`, `:446-527`,
   V), but read under the policy lock, so a save that disarms waits for the job and then sees its commands.
2. The policy still covers the device: the winner for this one device is this policy
   (`services/featureConfigResolver.ts:1420`). A generated policy uses its own resolver (`:2183-2191`). Do not
   use `remediationCoveredDeviceIds`: it expands every assigned device first (`:2235-2242`). (V)
3. The application is still a violation: evaluate the device's present inventory against the present rules,
   with the function the pass uses (`services/softwarePolicyService.ts:534`, `:631`, V). It must also be in
   the row's stored violations, read under the row lock. An application in only one of the two is skipped.
4. An automatic job: the present rules arm removal of **this** application (`matchArmedUninstallViolations`,
   `softwarePolicyService.ts:335-359`, V), the grace period of the eligible applications is over, the cooldown
   is over, the daily guard is not reached, and the state is not `gave_up`, not `held` and below the limit.
5. A person's verified retry skips check 4 and the attempt limit, as today. It does not skip checks 1 to 3.

If nothing is left, no round starts and nothing is counted. The row gets its roll-up, never `pending`.

#### 3.5 Commands that are in no round

An old process queues commands without a state during the deploy. A keep-removing run queues a person's
commands for the policy. The result carries all that is needed: name, time, requester and organization stay
on a finished command (`services/sensitiveCommandPayload.ts:177-189`, `:206-225`, V).

| Command compared with the state | Effect |
|---|---|
| No state | new round with this command and its siblings; `attempts` 1 if automatic, 0 if a person's |
| Same `created_at` as the round, or newer while the round is open | added to the round |
| Newer, round closed | new round with this command and its siblings; automatic: `attempts` + 1; a person's: 0 |
| Older than the round | ignored |

- Siblings are all commands of the same device, policy, application and `created_at`, **whatever their
  status**. So a version that expired first still counts, in either order.
- Only a **result** adopts. A cancel, expiry or timeout of an unknown command does what it does today: it
  settles the row if the command names it (`complianceStatusId`), else nothing. A keep-removing command does
  not name it (`services/softwareRemoval/run.ts:80-86`; result helpers `:1346-1352`, V).
- `round_started_at` is SQL `now()` in the job's transaction, as is the commands' `created_at`. That column
  has no time zone and is stored as UTC (`outcomes.ts:436-437`, V). Compare it with `AT TIME ZONE 'UTC'`.
- Nothing is written when `submitted_org_id` is set and is not the device's present organization.
- `device_commands` has no index that finds finished commands by device and policy
  (`services/softwareRemoval/automatic.ts:15-16`, V). So the sibling read is bounded: it runs only on
  adoption, for one device. W2 checks its plan with `EXPLAIN` and adds an index if it scans the table.

#### 3.6 Nothing stays pending

`pending` can be left with nothing behind it in three ways: the queue dropped the job as a duplicate and the
pass marked the row anyway (job `:1549-1553`, pass `:1354-1370`, V); the job threw, and its own failure
write (`:835-852`) was in the transaction that rolled back (`:1397`; `db/index.ts:1147-1148`, `:1247-1248`,
V; the effect is I); or a settle failed and was only logged (`jobs/staleCommandReaper.ts:388-402`, V).

- **Accepted ids.** `scheduleSoftwareRemediation` returns the device ids it enqueued, as its install sibling
    already does (job `:1590-1606`, V). The pass marks only those. The retry route works in this order: create
  the authorizations (they commit on a second connection, job `:1461`, V), lock
  and mark the rows, enqueue, then give the devices that were not accepted their roll-up. Today it enqueues
  before it marks (`routes/softwarePolicies.ts:1232-1256`, V), so a fast job could be overwritten. Creating
  the authorizations after the lock could hang: the insert needs the device, a job can hold the device and
  wait for the row (I). So the function is split in two.
- **Failure outside the transaction.** When BullMQ will not retry a job any more, the worker's `failed`
  listener (job `:1421`, V) writes, in its own transaction and only if the row is still `pending`: row
  `failed` with the reason, the cooldown stamp, and one job in the daily guard. No application gets an
  attempt, because no command exists.
- **Orphans.** The pass reconciles a row that is `pending` or `in_progress` when all of these are true: no
  state has an open round; no uninstall for this device with this `payload.policyId` is open; the automatic
    job id is not live in the queue; no retry authorization is unused and unexpired (at most one hour, job
  `:59`, V). The row then gets its roll-up.

#### 3.7 The pass

The pass reads the rows before it loads the inventory (`:928`, `:947`, V), so a result can arrive in between.
It therefore decides after the evaluation. Just before it writes, it sorts all row ids, and then for each
chunk of 500: lock the rows, read the states and the inventory evidence, repair, apply absence, give up, then
decide whether to queue. The rows stay locked until the pass commits, as its
writes already do today. After the first lock it opens no second connection (3.1).

- It queues a device if one armed application may start a round. The grace period is measured over those only.
- A failed evaluation stores an empty violation list (`:1321-1327`, V). For that device the pass changes no
  state.

### 4. Attempt budget

**Absence resets a count, and only proof of absence.** The state is deleted when one statement finds all of:

- the device's latest accepted report has `absence_resolution_eligible`. Only a complete, untruncated report
  that did not collapse has it (`services/softwareInventoryObservations.ts:178-205`, V);
- the visible inventory is that report (`visible_observation_id = latest_accepted_observation_id`), as
  removal runs require (`outcomes.ts:278-283`, V);
- it was received after `round_started_at`, and it does not list the application.

An empty violation list, a partial report, an older agent's report or a rule that no longer matches is not
proof. Then the state and its count stay. The roll-up ignores its status, and readers do not show it.

**An exhausted application** (`gave_up` or `held`) keeps its record after proven absence, for **30 days** from
`round_started_at`. If it comes back in that time, it is still given up, and a person can retry. Thirty days
covers a monthly update that puts the application back. After that it costs at most five rounds a month.
Other states that are no longer armed or present are also deleted after 30 days. An exhausted application
that is still armed and present never expires.

**Daily guard.** At most **8 automatic jobs that queued something** per device and policy in 24 hours. One
failing application needs five, so a normal case never reaches it. It bounds what the count cannot see: an
application that changes its name under a wildcard rule, or one that comes back after each removal. The job
counts under the row lock: a window older than 24 hours starts again at 1. At the guard the job queues
nothing, no attempt is counted, and the row says why. It is a constant, not a setting. A person's retry is
not limited and not counted.

**Keep removing still works.** An application that was removed, was then reported absent and is installed
again by a person has no state, so it is removed again with five new attempts. If the first complete report
after the uninstall already lists it again, the count continues. An older agent that never sends a complete
report cannot prove absence: after five rounds within 30 days a person must retry. State this in the
documentation.

### 5. Other resets

| Event | Rule |
|---|---|
| Policy edited, switched off and on, or no longer covering the device | count kept, up to 30 days when not armed. Readers do not show it meanwhile |
| Policy deleted; device deleted or reinstalled | deleted with the row (`routes/softwarePolicies.ts:937-939`; `services/deviceInstallBoundary/handlers/installState.ts:115-116`, V) |
| Organizations merged | nothing. No `org_id`; devices and policies are repointed (`services/orgMergeRegistry.ts:1111`, `:1384`, V) |

### 6. The two inventory readers

Titles row (`services/softwareRemoval/summary.ts:190-212`) and drawer column and filter
(`services/deviceListQuery/projections/softwareRemoval.ts:87-98`, `:152-157`). Both use
`services/softwareRemoval/automatic.ts:42-70` (V).

- The failed part reads states: `failed` for 24 hours as today, `gave_up` and `held` until reset. Only
  `round_automatic` states, and only for an active policy.
- Both are returned as today's `failed`. No new API value, no new text, no web change, and the CSV text of
  14862 stays right (`projections/softwareRemoval.ts:140-142`, V).
- Not shown: applications the device does not report. The titles row checks this already (`summary.ts:207`,
  V). The drawer's state gets the same check.
- Not shown: a state that the row's stored violations no longer contain. This hides kept records of rules
  that no longer match.
- The queued and running parts still read open commands.

### 7. Upgrade, overlap and rollback

**Backfill**, in the migration of the wave that starts using the table. Only rows with a counter above 0:

| Row | State |
|---|---|
| `failed`, an error names an application, its command exists, failed, was automatic and was queued in the device's present organization | that application only: `failed`, its newest reason, and the row's count but at most 4 |
| `gave_up`, the same | that application only: `gave_up`, its reason, the row's count |
| `gave_up`, no such error | each unauthorized application on the row: `held`, `attempts` 0, no reason |
| Anything else | nothing. An open command follows section 3.5 |

A shared count is only an upper bound, so it goes only to an application with a failure of its own. The cap
of 4 gives each at least one round of its own before "gave up". A `held` state gets the time of the
migration as `round_started_at`, so its 30 days start there. `held` is not a copied count: the policy does
not try the application until a person retries it, removes it, or its record expires.

**Overlap of old and new processes:**

| Mix | Effect |
|---|---|
| Old job, new result code | section 3.5 adopts the command |
| New job, old result code | the round has no open command; the pass recomputes it from the commands |
| Old job on a known state | the same as the first line. An attempt can be missed if the old code also handles the result |
| Person's retry handled by an old process | it sets the row's counter to 0. In new code the counter is never 0 while a state has attempts or is `held`. So the pass reads that as a reset: every state of the row without an open round goes to `none` with 0 attempts |
| Old pass or old removal code sets the counter to 0 | read the same way. This gives at most one new budget |
| Old pass reads the highest count | it can give up the whole row. The next new pass writes the roll-up |
| Old process moves a device | states stay. The pass deletes states older than the device's newest move (`db/schema/deviceOwnershipEpochs.ts:31-40`, cause `device_move`, V); until then readers compare the same time |

**A rollback loses** the separate counts, statuses and reasons, the daily guard and the held marks. The row
keeps the highest count and up to 25 reasons, so old code gives up sooner, never later; a held row stays
`gave_up`. The two old faults return. After a new upgrade the kept states can be out of date. The repair, the
reset rule and adoption above correct them; an attempt made meanwhile can be missing.

## Tenant and permission rules

- **Shape 5** in `docs/agents/tenancy-rls.md`: reached through `device_id`, no `org_id`, like its parent. It
  holds machine state, not policy, so "partner-wide first" does not apply.
- The creating migration enables and forces RLS and adds the four policies on `breeze_has_org_access` of the
  device's organization. Copy `2027-01-04-120500-software-compliance-rls-service-watches.sql` (V).
- **Site is not in RLS.** Both readers keep the join to `devices` and their site filter (`siteIn` in
  `summary.ts:114-116`, `:192`, V; the drawer's device scope). No reader starts from the new table alone.
- No new route and no new permission. Retry keeps its execute permission, MFA and site checks.
- Device text is redacted before it is stored, as today (result helpers `:1206-1210`, V).

| Registration | Entry |
|---|---|
| `DEVICE_ID_JOIN_POLICY_TABLES`, `__tests__/integration/rls-coverage.integration.test.ts:1268-1275` | add |
| `services/deviceCascadeTables.ts:245` | before `software_compliance_status` |
| `INTENTIONALLY_NO_ORG_ID`, `routes/devices/moveOrg.coverage.test.ts:36-105`, and the comment in `routes/devices/core.ts:145-149` | add |
| `services/deviceInstallBoundary/classification.ts:284`, `handlers/installState.ts:58-72` | add, and delete before the row |
| `services/deviceInstallBoundary/orgMoveParity.ts` | with the move's change: `call:` plus the delete function's name, boundary `install_state` (`__tests__/helpers/orgMoveParityScan.ts:6-18`, V) |
| `__tests__/integration/tenantCascadeFkChildren.integration.test.ts:376`, `:518` | add a child row |
| Org cascade order, org merge registry, tenant export policy | none: they take tables with `org_id` |

## Waves

Three pull requests to `main`, in order, shipped in one release. Tests first; they must fail first.

### W1: table, locks and accepted ids (about 520 lines, 310 of them tests)

No behaviour change for a person. **Files:** migration; `db/schema/softwarePolicies.ts`; the registrations
except `orgMoveParity.ts`; `services/auditApplyResultLock.ts`; both transports; the policy reads in 3.1;
`commandCancelPropagation.ts`; `staleCommandReaper.ts`; the coverage call in the pass;
`scheduleSoftwareRemediation` and its two callers.

- [ ] RLS test: another organization cannot select, insert, update or delete a state. Deleting the policy,
  the device or the row deletes it.
- [ ] Lock test, on **each** transport: the device key lock is taken before the terminal update of a
  `software_uninstall`, for a success and for a failure.
- [ ] Unit: a duplicate job is not in the returned ids, and its row is not marked `pending`, in the pass and
  in the retry route.
- [ ] Source scan: no `FOR UPDATE` on `software_policies` is left.
- [ ] Integration: a cancel and a result for two versions of one removal run, at the same time: no deadlock.
  The reaper commits each command alone: a failure in the second keeps the first.
- [ ] Integration: a retry while a job or a move holds the device finishes. So does a pass for a generated
  policy during a move.
- [ ] Migration: no rows written, `IF NOT EXISTS`, no inner `BEGIN` or `COMMIT`. The newest file today is
  `2027-02-27-120000-ai-action-reviews.sql` (V). Check again.

### W2: rounds, budget, dispatch and repair (about 850 lines, 550 of them tests)

**Files:** new `services/softwareUninstallStates.ts`; pass; job; result helpers; `softwareRemoval/run.ts`;
`moveDeviceOrgInTransaction.ts`; `orgMoveParity.ts`; `installState.ts`; `softwareInstallRemediationKnobs.ts`;
backfill migration.

Integration tests, real database:

- [ ] **Lab case.** One job, A fails and B succeeds, in both orders: A keeps `failed` and its reason.
- [ ] **Own budget.** A has failed four times when B appears. A gives up at five; B still gets five.
- [ ] **Move against result**, each transport, each starting first: no deadlock; no state left behind.
- [ ] **Job against result**, each transport: no deadlock; no second round while one is open.
- [ ] **Two results for one row**, the same application and two applications, each transport and one on each:
  both outcomes are kept.
- [ ] **Order of rows:** a pass over more than 500 devices against a save and a person's removal: no deadlock.
- [ ] **Save against job and against result**: a save that disarms cancels the job's commands, or the job
  queues none. Repeat with five jobs running: the save finishes.
- [ ] **Result during a pass**: neither is lost.
- [ ] **Rounds:** one version fails, the other times out and later succeeds; both succeed, one late; one
  cancelled and one failed; all cancelled gives the attempt back once; one refused by the queue; a late
  result of an older round. A person's retry of a given-up application that fails becomes `failed`, not
  `gave_up`. One version in flight from another source blocks the round.
- [ ] **Never pending:** a duplicate job; a job that throws three times; a settle that failed; a pruned
  command. Each ends in a pass with no `pending`. A row with a live job, or with an unused retry, is left alone.
- [ ] **Dispatch:** between pass and job, the policy is disarmed, switched to audit, unassigned, or its rule
  no longer matches; the application is gone. Nothing is queued and nothing is counted.
- [ ] **Budget:** a partial, truncated, collapsed or older agent's report does not reset; a complete one
  does. An exhausted application that returns within 30 days stays given up; after 30 days it is tried. New
  names under a wildcard rule stop at eight jobs a day.
- [ ] **Keep removing:** removed, reported absent, installed again by a person: removed again.
- [ ] **Move and tenant:** the move deletes the states; a late result from the old organization writes nothing.
- [ ] **Backfill:** each line of the table; running it twice changes nothing. **Overlap:** an old automatic
    command is adopted; two versions, one expired and one successful, give `failed` in both orders; the counter
  set to 0 resets the states.
- [ ] Keep `softwareComplianceWorker.uninstall.test.ts:226-251` green. Change
  `softwareKeepRemoving.integration.test.ts:488` only where the meaning changed.

The backfill writes rows, so it starts with `SELECT set_config('breeze.scope', 'system', true);`, uses
`ON CONFLICT DO NOTHING` and reports its counts.

### W3: the two readers, documentation (about 180 lines, 110 of them tests)

**Files:** `softwareRemoval/automatic.ts`, `summary.ts`; `projections/softwareRemoval.ts`;
`apps/docs/src/content/docs/features/software-policies.mdx:304-323`; `docs/release-notes/next-release-draft.md`.

- [ ] A failure still shows after another application succeeded, and while another is `pending`.
- [ ] `gave_up` and `held` show as `failed` after 24 hours; not for an inactive policy, an application the
  device does not report, a person's round, or a device that moved.
- [ ] A person limited to one site sees nothing from another site, in the row, the drawer and the filter.
- [ ] `EXPLAIN (ANALYZE, BUFFERS)` with 200 titles, 10,000 devices and 100,000 states uses the partial index.

### Commands

```bash
pnpm --filter @breeze/api test --run src/services/softwareUninstallStates.test.ts   # and the other unit files
pnpm db:migrate && pnpm db:check-drift
pnpm test-stack up
cd apps/api && npx vitest run --config vitest.integration.config.ts src/__tests__/integration/softwarePolicyUninstallStates.integration.test.ts
cd ../.. && DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
pnpm test-stack down
pnpm pre-pr
```

Also run `softwareUninstallPathSettlement`, `softwareKeepRemoving`, `softwareRemovalOutcomes`,
`deviceListSoftwareRemovalProjection`, `softwareRemovalSiteScope`, `installBoundary`,
`installBoundaryContract` and `tenantCascadeFkChildren`. The cascade suites fail only in Integration Tests.

**Size:** about 1,550 lines in all, 970 of them tests (I). The first version was about 1,850.

## Rollout and release note

No flag and no new setting. `SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS` keeps its name and default of 5
(`services/softwareInstallRemediationKnobs.ts:26-29`, V) and now applies to each application.

> Automatic uninstall now counts attempts for each application. One application that cannot be removed no
> longer uses up the attempts of another, and removing one no longer hides the failure of another in Software
> Inventory. An application that was given up on stays marked as failed until you retry or remove it. **After
> the upgrade:** devices that had already given up stay stopped until you retry. Other applications may be
> tried again, up to five times. A count starts again only when a complete inventory report shows that the
> application is gone. A policy queues automatic uninstalls on one device at most eight times in 24 hours.

## Later, not planned here

- A list per application in `GET /software-policies/violations`, and a policy page that shows it.
- Name, status and attempts per application in the AI tool's answer.
- A "gave up" text of its own in the drawer and the CSV.
- Audit owner: two result audit entries carry only the policy's organization, so they are lost for a
  partner-wide policy (result helpers `:1228-1229`, `:1269-1270`; `softwarePolicyService.ts:818-820`, V).
- Cooldown and grace period per application (OD-4), and the install counter (OD-8).
- Dropping the old counter column.
