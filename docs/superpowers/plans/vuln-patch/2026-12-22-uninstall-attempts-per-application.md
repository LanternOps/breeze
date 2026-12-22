# Plan: count automatic uninstall attempts per application, not per policy and device

Refs #14842, Refs #14640

> **For agentic workers:** use superpowers:executing-plans, one wave at a time. Read "The design" and
> "Tenant and permission rules" before any wave.

All `path:line` references are on commit `da4c4ecc955b38a16140672ab8ea7cfdc0c6f0ac` (`main`). **(V)** means
the author read the lines. **(I)** means inferred, estimated or not tested. No code was run.

Short names used below:

| Short name | File |
|---|---|
| compliance worker | `apps/api/src/jobs/softwareComplianceWorker.ts` |
| remediation worker | `apps/api/src/jobs/softwareRemediationWorker.ts` |
| result helpers | `apps/api/src/routes/agents/helpers.ts` |
| schema | `apps/api/src/db/schema/softwarePolicies.ts` |
| the row | one `software_compliance_status` row: one device and one policy |

## Problem

A software policy can uninstall applications by itself. It should try each application five times, then
stop and say "gave up". Today the count belongs to the row, so all applications the policy blocks on a
device share it. A lab run showed two faults, and the code explains both:

1. **Shared limit.** A second application can be given up on after fewer than five failures of its own.
2. **Lost failure.** When one application is removed, the failed state and the errors of the others are
   cleared. Software Inventory stops showing the failure until a later compliance pass.

**Wanted:** attempts, last status and last error per application, device and policy. Five attempts each.
Its own "gave up" each. A success clears only its own state.

## What exists

**Storage.** The row holds `remediation_status`, `last_remediation_attempt`, `remediation_errors` and
`uninstall_remediation_attempts`, and is unique on (device, policy) (schema `:151-194`, V). The counter
column came with `2027-02-25-100400-software-compliance-uninstall-attempts.sql`. No release tag contains
it yet (V, `git tag --contains`), so few installations have counts in progress.

**Compliance pass**, every 15 minutes (compliance worker `:90`, V):

- It finds the violations that an armed rule may remove (`:1222`). None: counter to 0 (`:1225-1234`).
- `pending` or `in_progress`: it waits (`:1240`). Counter at the limit: the whole row becomes `gave_up`,
  with one audit entry that names no application (`:1241-1259`). Otherwise it queues the device after the
  grace period and the cooldown (`:1261-1277`). (V)
- It rewrites the row of every device it evaluated, changed or not (`:1282-1294`, `:1345-1347`, V).
- If evaluation throws, it stores `unknown` with an empty violation list (`:1321-1327`, V).

**Remediation job**, one per device and policy. It clears the row's errors (`:592-598`), queues one
command per armed violation (`:693-752`) and adds **one** attempt, whatever the number of applications
(`:799-806`). A person's retry sets the counter to 0 (`:804-805`). (V)

**Results** (result helpers, V):

- Failure: append an error with the application's name; the row becomes `failed` (`:1198-1226`).
- Success: the row becomes `completed` and **all** errors are cleared (`:1251-1260`). This is fault 2.
- Expired or timed out: `failed` (`:1377-1396`). Cancelled: `none`, one attempt given back, once no other
  command of the row is open (`:1421-1454`).

**Readers (V):**

| Reader | Reads |
|---|---|
| Titles row, `services/softwareRemoval/summary.ts:187-209` | errors of every row, expanded and matched by name, up to 200 titles per page |
| Drawer column, `services/deviceListQuery/projections/softwareRemoval.ts:87-98`, `:135`, `:146-151` | the same for one title, also as a filter |
| `GET /software-policies/violations`, `routes/softwarePolicies.ts:567-571` | row status and the newest error |
| Policy dashboard, `apps/web/src/components/software/ComplianceDashboard.tsx:108-110` | the same; the text says "5 attempts" as a fixed word (`locales/en/policies.json:2070`) |
| AI tool, `services/aiToolsCompliance.ts:170`, `:197` | row status |

`services/softwareRemoval/automatic.ts:15-19` already documents fault 2 as a known limit (V).

**Pull request 14862** (head `d8afe3a219`, not merged when this was written) adds `finishedCounts` to
`summary.ts`, a CSV text for the Removal column, and new policy defaults in the worker and the editor. It
does not change the attempt logic (V). Every wave starts from a `main` that contains it.

## The design

### 1. One small table

`software_policy_uninstall_states`: one row per device, policy and application, only for applications the
policy has tried to remove.

| Column | Meaning |
|---|---|
| `device_id`, `policy_id`, `title_key` | primary key; `title_key` = `lower(btrim(name))`, always computed in SQL by one helper, because JavaScript `trim()` removes more characters |
| `software_name` | the name as last reported, for display |
| `attempts` | integer, 0 or more |
| `status` | `none`, `pending`, `failed`, `uninstalled`, `gave_up` (CHECK) |
| `last_attempt_at`, `last_command_id` | last dispatch, and the command that last set the state. No foreign key: finished commands can be pruned (`jobs/deviceCommandRetention.ts:1-8`, V) |
| `last_error`, `last_error_status`, `last_failed_at` | redacted reason, at most 500 characters |
| `automatic` | whether the last command was queued by the policy itself, not by a person |
| `updated_at` | |

- Foreign key `(device_id, policy_id)` to the row, `ON DELETE CASCADE`. The unique index it needs exists
  (schema `:193`, V). Deleting a policy, a device or the row clears the state.
- Foreign key `device_id` to `devices`, `ON DELETE CASCADE`. The contract tests find device tables by it
  (`installBoundaryContract.integration.test.ts:92-131`, V).
- Partial index `(title_key, device_id) WHERE status IN ('failed','gave_up')` for the inventory readers.
- The reason is cut by `shortenSoftwareRemovalReason`, as removal runs do
  (`services/softwareRemoval/outcomes.ts:50-59`, V).

**Why a table.** The titles row asks "which devices failed for these 200 names?" across all devices. An
index answers that. Today the readers expand only rows that are `failed` or `gave_up` (`automatic.ts:49`, V).
With "gave up" kept until it is reset (OD-7), that set grows and stays. An allowlist policy can also block
many applications per device, and each result would rewrite the whole JSON document.

**Write rate (I, arithmetic only).** 10,000 devices, one policy, default cooldown of 120 minutes
(compliance worker `:91`, V):

| Case | State writes |
|---|---|
| Today, for scale: rows rewritten by each pass | 10,000 per 15 minutes, about 11 per second |
| One application failing everywhere: dispatch and result | 20,000 per 2 hours, about 3 per second |
| Fifty applications failing on every device | about 140 per second, for at most five rounds, then none |

The limit ends the writes. The pass writes a state only when it changes.

### 2. What an application is

The name, trimmed and lowercased. Not the vendor and not the version.

- The command carries name and version, never the vendor (remediation worker `:721-727`, V). The queue
  cancels by lowercased name (`services/softwarePolicyUninstallCancel.ts:47-62`, V).
- With the version in the key, each update of the application would start five new attempts.
- Two installed versions are two commands but **one** attempt, because one job queued both.

### 3. State changes

All writes go through one new file, `apps/api/src/services/softwareUninstallStates.ts`.

**A round** is the commands one job queued for one application: one per installed version. A state stays
`pending` until no command of that application and row is open. Then it settles once. A command belongs to
the present round if its `created_at` is not before `last_attempt_at`. Both are SQL `now()` in the job's
transaction, so they are equal within a round.

| Event | Allowed from | Effect on that application only |
|---|---|---|
| Automatic job queues it, or fails to queue it | any but `gave_up` | `attempts` + 1, once per job; the old error is cleared; `pending`, or `failed` with the reason |
| Person's retry queues it | any | `attempts` = 0, error cleared, `pending` |
| Command fails, expires or times out | `pending`, present round | store the reason. No other command open: `failed`. Else stay `pending` |
| Command succeeds | `pending`, present round | no other command open: `failed` if this round stored a reason, else `uninstalled` |
| Late success, after a timeout | `failed` or `gave_up`, and `last_command_id` is this command | `uninstalled`, error cleared |
| Late failure | `failed`, `gave_up` | the reason is updated; the status stays |
| Command is cancelled | `pending`, no other command open | `failed` if this round stored a reason, else `none` and `attempts` − 1 |
| Result of an older round while a new one is `pending` | | nothing |
| Pass finds `attempts` at the limit and the cooldown over | any but `pending`, `gave_up` | `gave_up`, one audit entry |

- **Two versions.** The failure of one version is kept, whatever the other does and in either order.
- **A success does not reset `attempts`.** An uninstaller can report success and leave the application.
  Only its absence from the violations proves the removal.
- **The cooldown before "gave up"** gives the inventory time to report a success on the fifth attempt.
- **Skipped by the job.** An application is not counted and its state does not change when its uninstall is
  already in flight from this policy, is in flight from another source, or was not reached because the
  tenant is not active. The row keeps today's treatment (remediation worker `:703-713`, `:742-745`,
  `:754-787`, V).
- **A result with no state** (queued by an old process) creates the state. `attempts` is the row's counter,
  at least 1, for an automatic command, and 0 for a person's. A cancel, an expiry or a timeout creates
  nothing. Nothing is created when the command was queued in another organization than the device's present
  one.
- **A lost result.** One `pending` state holds back the whole row, so the pass repairs it. When no command of
  the application and row is open and the round ended more than 5 minutes ago, it settles from the
  commands. If none exists any more, it sets `failed`. Removal runs already have such a repair
  (`outcomes.ts:495-500`, V).

**Lock order: device, row, states, everywhere.** The job already locks the device first (remediation worker
`:333-342`, V), and so does the organization move. A new state needs a key lock on the device for its
foreign key. So a result that may create a state takes `FOR KEY SHARE` on the device first, as
`services/auditApplyResultLock.ts:18-24` does (V). Then the row `FOR UPDATE`, several rows ordered by id.
Cancel, expiry and timeout never create a state, so they start at the row.

**The pass** groups the armed violations by application. It deletes states of applications no longer armed,
except `pending` ones, whose result is still due. It skips this when evaluation failed, because the empty
list then does not mean "gone". A full pass also deletes the states, except `pending` ones, of devices the
policy no longer covers. It queues the device if at least one application is below its limit; the
grace period is measured over those applications only.

The pass reads the row before it loads the inventory (compliance worker `:928`, `:947`, V), so a result can
arrive in between. It therefore takes these decisions after the evaluation, just before it writes the rows:
per chunk of 500 it locks the rows, reads the states again, then decides. The rows stay locked until the
pass commits, which is about as long as its writes hold them today.

**The job** reads the states again and leaves out applications at their limit. A person's retry leaves out
none. Without this, one eligible application would bring back the exhausted ones.

### 4. The present columns stay, as a roll-up

| Column | New meaning |
|---|---|
| `remediation_status` | the first that applies: any `pending`, `failed`, `gave_up`, `uninstalled` (stored as `completed`), else `none` |
| `uninstall_remediation_attempts` | the highest `attempts` of the applications |
| `remediation_errors` | one entry per failed application, newest last, at most 25 |

- **Compliant wins.** The present rule that a compliant device settles to `completed` (compliance worker
  `:1083-1094`, V) stays ahead of the roll-up.
- An error entry keeps the application's name, message, command, status and time. Version and exit code are
  dropped: no reader uses them, and the command keeps them. Given-up applications are included.
- **The row is still written directly** by the pass when it queues a device (`:1360-1370`), by the retry
  route (`routes/softwarePolicies.ts:1247-1255`) and by the job (`in_progress`, and its device-wide reasons:
  cooldown, not armed, tenant not active). The roll-up is recomputed only when a state changes. A result
  that arrives while a job waits in the queue can replace the row's `pending`, as it can today. The job
  still runs, and an automatic job has a fixed id, so it is not queued twice (remediation worker `:1547`, V).

Old readers and old processes keep working. The counter column can be dropped one release later. The cooldown and the grace period stay per device and policy (OD-4).

### 5. Rows with a count in progress

A second migration, in W2 with the code that uses the table, fills it once. If W1 filled it, the copies would be
stale by the time W2 runs. Only rows with a counter above 0 are read:

| Row | Result |
|---|---|
| `failed` or `gave_up`, with errors that carry a `commandId` | each application named gets the row's count, its newest reason, and the row's status |
| `gave_up`, with no error that can be copied | every unauthorized application on the row gets the count and `gave_up` (OD-3) |
| Anything else | nothing is copied; an open command follows the "no state" rule; otherwise the count starts again |

An entry is copied only if its command still exists and was queued in the device's present organization.
Entries without a `commandId` are not copied: some are notes, such as "already queued from another source"
(remediation worker `:707-710`, V). `automatic` is true unless the command names a requester.

The shared count is never lower than an application's own count (I), so no application gets more tries than
it should where a count is copied. Where nothing is copied, an application can get up to five more.

### 6. Reset rules

| Event | Rule |
|---|---|
| Application gone from the device | state deleted at the next pass. If it returns, five new attempts |
| Rule changed so that it is no longer armed, or enforcement switched off | the same |
| Policy edited, application still armed | count kept (OD-5) |
| Policy switched off, then on | count kept. While it is off, readers do not show its states |
| Policy no longer covers the device | states deleted at the next full pass |
| Policy deleted | state deleted with the row (`routes/softwarePolicies.ts:937-939`, V) |
| Retry pressed | 0 for each application the retry queued |
| A person removes the application from Software Inventory | state for that application deleted on those devices, in every policy. Today the whole row is reset (`services/softwareRemoval/run.ts:163-180`, V) |
| Device moved to another organization | the device's states deleted in the move's transaction, after queued commands are cancelled (`services/deviceOrgMove/moveDeviceOrgInTransaction.ts:709-721`, V) (OD-6) |
| Organizations merged | nothing. The table has no `org_id`; devices and policies are repointed (`services/orgMergeRegistry.ts:1111`, `:1384`, V). Counts are kept |
| Device reinstalled (install boundary) | deleted with the row (`services/deviceInstallBoundary/handlers/installState.ts:115-116`, V) |

### 7. What people see

| Place | Change |
|---|---|
| Titles row and summary counts | `automatic` gains `gave_up`. One state per device: running, queued, gave up, failed. A gave-up shows until it is reset, not only for 24 hours (OD-7) |
| Drawer, Removal column, filter and CSV | "Automatic uninstall gave up after N attempts", with the reason. The reason is missing today (`apps/web/src/components/software/removal/removalColumn.tsx:120-127`, V) |
| `GET /violations` | new optional list `uninstalls`: name, status, attempts, reason, last attempt; at most 25, failed and given-up first, plus a total |
| Policy dashboard | one line per application, with the real count instead of the fixed "5" |
| AI tool | name, status and attempts per application. No error text, because it comes from the device |
| Audit | `remediation_gave_up` once **per application**, with `softwareName`, `attempts`, `maxAttempts`. `remediation_queued`, `_partial` and `_failed` list the application names |

Two audit entries (`remediation_command_failed`, `software_uninstalled`) pass only the policy's
organization (result helpers `:1228-1229`, `:1269-1270`, V). A partner-wide policy has none, and
the audit writer rejects an entry without an owner (`services/softwarePolicyService.ts:818-820`, V), so these entries are lost.
Pass the device's organization and the policy's partner.

### 8. The install verb is not changed

Installs have their own counter on the same row, with a limit of 3 (compliance worker `:352-405`;
`services/softwareInstallRemediationKnobs.ts:24`, V). It has the same shared-limit shape. But an install is
identified by catalog id, not by name, and has deployment records of its own. A shared table would need two
identities. See OD-8.

## Tenant and permission rules

- **Shape 5** in `docs/agents/tenancy-rls.md`: tenant reached through `device_id`, no `org_id`, the same as
  its parent. The table holds machine state, not policy, so "partner-wide first" does not apply.
- The migration that creates the table also enables and forces RLS and adds four policies (select, insert,
  update, delete) on `breeze_has_org_access` of the device's organization. Copy
  `2027-01-04-120500-software-compliance-rls-service-watches.sql` (V).
- **Site is not in RLS.** Every reader keeps its join to `devices` and its present site filter: `siteIn` in
  the summary (`summary.ts:189`), `allowedSiteIds` in `/violations` (`:539-548`), the AI tool's own
  conditions (`:185`), and the drawer's device scope. No reader may start from the new table alone.
- For `failed` and `gave_up`, inventory readers use `automatic` instead of the join to `device_commands`
  (`automatic.ts:42-53`, V). A backfilled state has no command, and an old command can be pruned. What the
  join protects is kept: a person's uninstall is not `automatic`, the move deletes the device's states, and
  no state is created for a command queued in another organization. The readers also require an active
  policy. The queued and running parts still read `device_commands` as today.
- No new route and no new permission. Retry keeps its execute permission, MFA and site checks.
- Text from the device is redacted before it is stored, as today (result helpers `:1206-1210`, V).

**Registrations**

| Where | Entry |
|---|---|
| `DEVICE_ID_JOIN_POLICY_TABLES`, `rls-coverage.integration.test.ts:1268-1275` | add |
| `services/deviceCascadeTables.ts:245` | add before `software_compliance_status` |
| `INTENTIONALLY_NO_ORG_ID`, `routes/devices/moveOrg.coverage.test.ts:36-105`, and the comment in `routes/devices/core.ts:145-149` | add |
| `services/deviceInstallBoundary/classification.ts:284`, `handlers/installState.ts:58-72` | add, and delete before the row |
| `services/deviceInstallBoundary/orgMoveParity.ts` | in W2, with the move's change: `call:` plus the name of the delete function, boundary `install_state`. The scan names imported functions, not their tables (`__tests__/helpers/orgMoveParityScan.ts:6-18`, V) |
| `tenantCascadeFkChildren.integration.test.ts:376`, `:518` | add a child row |
| Org cascade order, org merge registry, tenant export policy | **none**: all three take tables with `org_id`; the parent is in none of them |

## Mixed versions during a deploy

The migrations run before new code serves. Old and new processes then overlap for a short time.

| Mix | Effect |
|---|---|
| Old job, new result code | no state exists: the "no state" rule creates it |
| New job, old result code | the state stays `pending`; the repair step settles it at the next pass |
| Old job, a state exists | only the row's counter goes up, and the next roll-up replaces it. One extra attempt at most per overlap |
| Old process moves a device | the backfilled states stay, with their reason. W2 adds the check below |
| Old pass, new states | it reads the highest count and may mark the whole row `gave_up`. The next new pass corrects it |
| New API, old web | the new fields are ignored. The drawer may show an untranslated word for `gave_up` until the web is updated (I) |
| Old API, new web | the fields are optional; the web falls back to the row's status |
| Rollback | the table is unused. The row's counter is the highest count, so old code gives up sooner, never later |

The check for the moved device: the pass deletes states last updated before the device's newest move. The
time is stored: `device_ownership_epochs`, cause `device_move`, `started_at`
(`db/schema/deviceOwnershipEpochs.ts:17-40`, V).

## Waves

Each wave is one pull request to `main`, in order, after 14862 has merged. Tests come first and must fail
first. W1 to W4 ship in the same release.

### W1: table and registrations (about 250 lines, half of them tests)

**Files:** a new migration; `db/schema/softwarePolicies.ts`; the registration files above, except `orgMoveParity.ts`; new
`src/__tests__/integration/softwarePolicyUninstallStates.integration.test.ts`.

- [ ] Tests: another organization cannot select, insert, update or delete a state. Deleting the policy, the
  device or the row deletes it.
- [ ] Migration. The newest file today is `2027-02-27-120000-ai-action-reviews.sql` (V); check again and sort
  after it. No inner `BEGIN` or `COMMIT`. `IF NOT EXISTS`. It writes no rows.
- [ ] Schema and registrations.

### W2: count, settle and give up per application (about 950 lines, 550 of them tests)

**Files:** a backfill migration; new `services/softwareUninstallStates.ts` and test; both workers; result helpers;
`services/softwareRemoval/run.ts`; `moveDeviceOrgInTransaction.ts`; `orgMoveParity.ts`; `installState.ts`.

- [ ] Integration test, the lab case: A fails and B succeeds in one job. A stays `failed` with its error,
  B is `uninstalled`. Also in the other order.
- [ ] Integration test for each line of the state table, with "allowed from" broken once per line: a cancel
  after a failure keeps the failure; an old round's result does not settle a new one.
- [ ] Concurrent tests: job against result, move against result, result during a pass. No deadlock, and no
  lost result.
- [ ] Integration test: A has failed four times when B appears. A gives up at five. B still gets five.
- [ ] Unit, pass: one application exhausted and one eligible still queues the device; one audit entry per
  application; a failed evaluation deletes nothing; no give-up inside the cooldown.
- [ ] Unit, job: an exhausted application is not queued; two versions count once; retry resets only what it
  queued.
- [ ] Integration, results on both transports: two versions in both orders; late success after a timeout;
  cancel with and without another open command; a result with no state; a result after a device move.
- [ ] Integration: the repair step; two results at the same time for one row; every line of the reset table.
- [ ] Integration: each line of the backfill table. Running the migration twice changes nothing.
- [ ] Backfill migration. It writes rows, so it starts with `SELECT set_config('breeze.scope', 'system', true);`.
  `ON CONFLICT DO NOTHING`, one entry per application, and it reports its row counts.
- [ ] Code: the new service, then the pass, the job, the results, the resets.
- [ ] Update the assertions on the old counter in `softwareKeepRemoving.integration.test.ts` (`:439-444`,
  `:502-506`) only where the meaning changed. `softwareComplianceWorker.uninstall.test.ts:226-251` must stay
  green: a compliant device settles to `completed` with the counter at 0.

### W3: readers and audit (about 350 lines, half of them tests)

**Files:** `packages/shared/src/constants/softwareRemoval.ts:54` and `types/softwareRemoval.ts`;
`softwareRemoval/automatic.ts`, `summary.ts`; `projections/softwareRemoval.ts`; `routes/softwarePolicies.ts`;
`services/aiToolsCompliance.ts`; result helpers (audit owner).

- [ ] Tests: the failed application is still counted after another succeeded; `gave_up` is counted and can
  be filtered; the order running, queued, gave up, failed; a backfilled state without a command shows; an inactive policy's states do not; a person limited to one site sees no state from
  another site in the summary, the drawer, `/violations` and the AI tool.
- [ ] Tests: `uninstalls` is capped and its total is right; the AI tool returns no error text; a
  partner-wide policy's two audit entries are written.
- [ ] `EXPLAIN (ANALYZE, BUFFERS)` of the summary with 200 titles, 10,000 devices and 100,000 states. The
  partial index must be used. Put the plan in the pull request.
- [ ] Read states instead of `remediation_errors`.

### W4: web, texts and documents (about 300 lines)

**Files:** `ComplianceDashboard.tsx`; `removal/removalColumn.tsx`, `TitleRemovalStatus.tsx`; every locale
that has the present keys; `apps/docs/src/content/docs/features/software-policies.mdx:304-321`;
`docs/release-notes/next-release-draft.md`.

- [ ] Tests: two applications with different states and counts; an API without `uninstalls`; the drawer
  reason; the CSV text; the filter value.
- [ ] Code and texts. No new table, overlay or formatter.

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

Also run `softwareUninstallPathSettlement`, `softwareKeepRemoving`, `deviceListSoftwareRemovalProjection`,
`softwareRemovalSiteScope`, `installBoundary`, `installBoundaryContract` and `tenantCascadeFkChildren`. The
cascade suites fail only in Integration Tests, never in Test API.

## Rollout and release notes

No flag and no new setting. `SOFTWARE_UNINSTALL_REMEDIATION_MAX_ATTEMPTS` keeps its name and its default of
5 (`softwareInstallRemediationKnobs.ts:28-29`, V). It now applies to each application. The migrations only
add a table and copy counts, so rollback is a revert of the code.

Release note: "Automatic uninstall now counts attempts for each application. One application that cannot be
removed no longer uses up the attempts of another, and removing one no longer hides the failure of another.
Software Inventory and the policy page show which application was given up on and why. **After the upgrade,
some applications may be tried up to five more times.** Attempts already counted are kept where the
application is known."

## Out of scope

- The install counter (OD-8), and a cooldown or grace period per application (OD-4).
- A notification when an application is given up on.
- Dropping the old counter column.
- The error handler of the remediation job. The job runs in one transaction (`db/index.ts:1147-1148`,
  `:1247-1248`; remediation worker `:1397`, V). The handler writes `failed` and throws again
  (`:835-852`, V), so that write may be rolled back and the row may stay `pending` with no command and no
  `pending` state (I, not tested). The repair in section 3 does not cover that. Check it in W2 with one
  test. If it is true, open a separate issue.

## Open decisions

**OD-1. Where the state lives.** Three readers search by application name across all devices.
- *New table.* Indexed by name; small writes; the database enforces one state each. Cost: a migration and
  the registrations above.
- *JSON on the row.* The smaller change: no RLS, registration or foreign key. But the readers expand every
  failing row on each page load, that set grows with OD-7, and each result rewrites the whole document.
- *Derive from removal targets or commands.* Nothing stored. But targets exist only for runs a person
  started (`automatic.ts:2-3`, V). Finished commands have no index for this and are pruned. Neither can hold
  a reset or a refused queue.

**Recommend the new table**, because the main readers search by name and "gave up" now stays. If the owner
prefers the 24-hour rule in OD-7, JSON on the row becomes a fair choice.

**OD-2. What identifies an application.**
- *Name.* Matches the command, the cancel and the readers. Two vendors with the same name share a count.
- *Name and vendor.* Separates them, but a result cannot say which vendor it was for.
- *Name and version.* Exact, but each update starts five new attempts.

**Recommend the name**, because a result carries nothing better that is stable.

**OD-3. Rows that already gave up, with no named error.** We cannot tell which application failed.
- *Keep all given up.* No surprise uninstalls. Some applications wait for a person's retry.
- *Start all again.* Self-correcting, but devices get a round of uninstalls just after the upgrade.

**Recommend keeping them given up**, because an upgrade should not start uninstalls that had stopped.

**OD-4. Cooldown and grace period per application.** Both are per row today. A new application can wait for
another's cooldown, or be queued early because another has passed its grace period.
- *Leave them.* Small change; not part of the reported problem.
- *Move them too.* More correct, but it changes when software is removed.

**Recommend leaving them**, in a separate issue, because timing changes need their own release note.

**OD-5. Does an edit of the policy reset the count?**
- *Keep.* Edits to unrelated fields do not restart failed uninstalls. A person can press retry.
- *Reset.* Simple to explain, but renaming a policy would start five attempts on every device.

**Recommend keeping the count**, because most edits do not make an uninstall more likely to work.

**OD-6. Device moved to another organization.** A partner-wide policy can cover it before and after.
- *Delete the states.* A clean start under the new owner. Up to five more attempts.
- *Keep them.* No extra attempts, but the count and the reason come from the previous organization.

**Recommend deleting**, because the reason text belongs to the previous organization's work.

**OD-7. How long "gave up" shows in Software Inventory.** Failures show for 24 hours today.
- *Until reset.* It is a lasting condition: nothing more happens until a person acts.
- *24 hours.* Same as failures, but the title then looks healthy while it is still installed.

**Recommend until reset**, because only a person can end it.

**OD-8. Change installs too?**
- *Not now.* Different identity, and no reported fault.
- *Now.* Both verbs would match, but the change is about twice as large.

**Recommend not now**, in a separate issue, because the reported problem is about uninstalls.
