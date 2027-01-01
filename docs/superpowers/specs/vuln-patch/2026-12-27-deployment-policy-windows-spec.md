---
title: Software deployments use the maintenance windows of Configuration Policies
status: approved 2026-12-27
date: 2026-12-27
plan: docs/superpowers/plans/vuln-patch/2026-12-27-deployment-policy-windows.md
issues: "#14905 (this spec)"
related: "#13183 (one deployment request over several organizations), #5128 (delivery deadline of queued commands), #7347 (commit first, then push), #14841 (maintenance windows of many devices in one read)"
---

# Software deployments use the maintenance windows of Configuration Policies

API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`, unless they start with `apps/`,
`docs/` or `packages/`. Facts about today were read in the code at `74630a2882` and checked again at
`380d885afe47` (2026-12-27).

**The owner's ruling (2026-12-26).** A software deployment that waits for a maintenance window accepts the
windows of Configuration Policies. There is no second page for windows.

**The change in one paragraph.** A person chooses **In each device's maintenance window**. Breeze sends the
install to each device when that device's own window opens. Devices of one deployment therefore start at
different times. A device that was offline for its whole window waits for the next one. After 35 days a device
that never started ends, with the reason. The deployment is finished when no device waits any more.

Words used below:

| Word | Meaning |
|---|---|
| **old window** | a row of `maintenance_windows` that a deployment names |
| **policy window** | an occurrence of the maintenance settings of the Configuration Policy that applies to a device |
| **waiting device** | a device of the deployment to which no install is on its way, because its policy window is not open yet |
| **start** | Breeze queues the install command for one device |
| **handed over** | the command left the queue for the agent: its row was claimed for sending, by a push or by an answer to a heartbeat, and was not given back because the sending failed |
| **attempt** | one start of one device, with its number (`retry_count`) |

---

## 1. How it works today

### 1.1 Two kinds of window

| | Old window | Policy window |
|---|---|---|
| Stored in | `maintenance_windows` | `config_policy_maintenance_settings`, one row per policy that sets maintenance |
| Time | one absolute start and one absolute end | once, daily, weekly or monthly; a start time, a length of 1 to 72 hours and a time zone |
| Belongs to | the deployment that names it (`software_deployments.maintenance_window_id`) | the device: the assignments of the device, its groups, its site, its organization and its partner decide which one policy applies |
| Created | `POST /maintenance/windows`, marked deprecated: `devices:write` and MFA; a partner-wide window also needs the right to manage partner-wide policies (`routes/maintenance.ts`) | on the **Maintenance** tab of a Configuration Policy |
| Created on a page | no page creates one; the wizard and the fleet page only read them | yes |
| The assistant | `manage_maintenance_windows` lists both kinds; its create, update and delete answer that the Configuration Policy is the place (`services/aiToolsFleet.ts`) | `manage_policy_feature_link` |

An old window can be created as recurring. Its occurrences are stored in `maintenance_occurrences`. A deployment
reads only the start and the end of the window row itself.

### 1.2 From the wizard to the device

1. **Choice.** `components/software/deploymentWizard/useDeploymentWindows.ts` reads the old windows of the
   organization: scheduled ones, not ended, with more than two minutes left. With none, the maintenance choice is
   disabled and says why.
2. **Create.** `POST /software/deployments` with `scheduleType: 'maintenance'` and `maintenanceWindowId`
   (`devices:execute` and MFA). The window must belong to the deployment's own organization, be scheduled and not
   have ended (`services/softwareDeploymentOps.ts`). The targets are fixed now: one `deployment_results` row per
   device, `pending` (`services/softwareDeployment.ts`).
3. **Claim.** `jobs/softwareDeploymentScheduler.ts` runs every minute. It reads at most 200 due deployments: not
   yet dispatched, with a pending row, and with the scheduled time reached or the old window open. One conditional
   update of `software_deployments.dispatched_at` claims **the whole deployment**. In the same transaction it
   checks that the package is still the one that was chosen, and queues one command per device. Commands are pushed
   to connected agents after the commit.
4. **Delivery.** A command to an offline device stays queued for the standard delivery time, 168 hours by default
   (`services/commandOfflinePolicy.ts`). The end of the old window plays no part in it. The download link is made
   fresh when the command is handed over (`services/commandDelivery.ts`).
5. **End.** The agent's result closes the row. Without one, `jobs/staleCommandReaper.ts` closes it: at the delivery
   deadline for a command that was never delivered, at the install timeout for one that was.

### 1.3 What a person sees while it waits

The list and the deployment's page show "Waiting for the maintenance window". Every device is shown as pending.
The page asks for news every 5 seconds while the deployment is pending or in progress, and offers **Cancel** for
the same time. **Retry** is refused until the deployment has been dispatched.

### 1.4 What exists and is reused

| Piece | Where |
|---|---|
| The one policy that applies to a device | `resolveMaintenanceConfigForDevice`, `services/featureConfigResolver.ts` |
| The same for many devices, in a fixed number of statements per 500 devices | `checkDeviceMaintenanceWindows`, `services/maintenanceWindowBatch.ts` |
| The window that is open now, or the next one, with start and end; daylight saving time included | `projectNextConfigPolicyWindow`, `services/maintenanceWindowProjection.ts` |
| Queueing installs for some devices of a deployment, with an attempt number per device | `buildAndDispatchSoftwareInstalls` with `scopeToDeviceIds` and `deviceRetryCounts` |
| A command that must not be delivered after a given time | `deliver_by`, set through `deliverWithinMs`; precedent `services/oemUpdates/dispatch.ts` |
| A policy window as the time in which Breeze acts | `jobs/maintenanceRebootWorker.ts` (**Reboot if a reboot is pending**) |

---

## 2. The change: each device starts by itself

Section 7 names the design that was not chosen.

### 2.1 What is stored

**On the deployment: a new value, no new column.** `software_deployments.schedule_type` is a text column of 30
characters without a fixed list. The new value is `policy_window`. `maintenance_window_id` stays empty. The value is
new on purpose: `maintenance`, and the older spelling `maintenance_window`, keep their meaning. The scheduler of an
API version without this work leaves such a deployment alone; its reaper does not, which decides the order of the
waves (section 9).

`software_deployments.dispatched_at` keeps its meaning "this deployment has started": the first start sets it.

**On each device's row: six columns on `deployment_results`,** all nullable and without a default.

| Column | Meaning |
|---|---|
| `window_next_check_at` | the scheduler looks at this row at this time. **A row waits when it is `pending` and this is set.** |
| `window_opens_at` | the opening found at the last check; empty when the device has no window. Later than `window_wait_until` means "opens too late". For display, and for the next check. |
| `window_closes_at` | the end of that window |
| `window_wait_until` | when the device stops waiting (section 4). Set when the row is made and never emptied, so it also tells that the row belongs to a `policy_window` deployment, without a read of the deployment. |
| `dispatched_at` | when an install was last queued for this device since the deployment was created or the device was retried; empty when none was. A retry empties it. |
| `cancel_requested_at` | a person cancelled while the install was already handed over (section 2.6) |

One partial index: `(window_next_check_at) WHERE status = 'pending' AND window_next_check_at IS NOT NULL`. It holds
the waiting rows only.

**The stored window is a note, not a promise.** The policy is read again before every start.

`deployment_results` has no organization column. Its access rule follows **the device**: a row can be read and
written by whoever has access to the organization of its device. It is not reached through its deployment. Two
things follow. After a move to another organization, the old organization no longer sees the row, so the move ends it
first (section 2.8), and a count of the deployment does not hold it. And a deployment whose devices all left has no
row that its organization sees (section 2.9). No new table, no new policy, no new entry in the cascade, merge or
export lists.

### 2.2 What the scheduler does each minute

A second step in the same job, after the step for scheduled deployments and old windows.

1. **Read the due rows.** Waiting rows with `window_next_check_at <= now`, oldest first, at most 500, joined to
   their deployment. This is a range of the partial index.
2. **End** the rows whose `window_wait_until` has passed, and cancel the rows whose device is decommissioned or no
   longer in the deployment's organization. Each row has its own savepoint.
3. **Read the windows** of the other devices in one batch. A new function beside `checkDeviceMaintenanceWindows`
   reads the policies once and gives two answers per device. Whether the window is **open now** comes from
   `isInMaintenanceWindow`, the check that the rest of Breeze uses. The **next opening** comes from the projection,
   asked for a year ahead, so that "opens too late" and "no window" can be told apart. An
   opening in an hour that comes twice counts both times. The end of an open window is
   **the end of the part that is open now** (section 2.4).
4. **Open, with at least 15 minutes left,** both in the window and until `window_wait_until`: start the device
   (section 2.3).
5. **Else:** one update writes the window and the next check. The next check is the earliest of: the next opening
   that lies **after now**, 10 to 15 minutes from now (spread evenly), and `window_wait_until`. A window with less
   than 15 minutes left counts as over, and the opening after it is used. So a next check is never in the past.

**Every write names what was read.** The new check time and the end of the wait are written only if the row is still
`pending` with the same `retry_count`, `window_next_check_at` and `window_wait_until` as in step 1. The start has the
same guard (section 2.3). A row that was started, retried or cancelled in between is left alone. The two times are
compared as the database stores them, in microseconds; a JavaScript date is too coarse for that.

The step repeats until no row is due, at most four times in one minute. The rest follows a minute later, oldest
first.

A new or retried row has its first check in the next minute.

**Why every 15 minutes at most, and not only at the opening.** The policy that applies to a device can change in
many ways: the settings, an assignment, a group, the site, a policy that is switched off. Asking again finds them
all without a hook in each place. A new or changed window is used within 15 minutes. The shortest window is one
hour, so none is missed for this reason.

**Cost.**

| Situation | Work |
|---|---|
| Nothing waits | one read of an empty index per minute |
| 10,000 devices wait | about 800 rows per minute: two batches. The spread of the later checks keeps them from coming all at once. |
| A deployment for 10,000 devices is created | its first checks take about 5 minutes |
| 10,000 windows open at the same minute | at most 2,000 starts per minute, so the last device starts about 5 minutes after the first |

500 rows and four rounds are first values. Wave 2b measures them.

**An error never blocks the queue.** If the windows of a batch cannot be read, or a start fails, no install is
sent. The next check of those rows moves 5 minutes ahead, in a transaction of its own, so other rows are read first.

### 2.3 A start happens once, and belongs to one attempt

The due rows with an open window are grouped by deployment, at most 100 devices per transaction. The batch read of
section 2.2 only chooses candidates. Each transaction:

1. locks the deployment row (`FOR NO KEY UPDATE`), as cancel and retry do;
2. reads the devices with a key-share lock, with skip (section 2.8), and keeps those that are still in the
   deployment's organization and not decommissioned. A device that is skipped or left out is due again in the next
   minute, and step 2 of section 2.2 then ends the row of one that has left;
3. locks the result rows that still are what the scheduler read:

   ```sql
   SELECT r.id, r.device_id, r.retry_count
     FROM deployment_results r
     JOIN unnest(:ids, :attempts, :checks, :ends) AS seen(id, attempt, next_check, wait_until) ON seen.id = r.id
    WHERE r.status = 'pending' AND r.retry_count = seen.attempt
      AND r.window_next_check_at = seen.next_check AND r.window_wait_until = seen.wait_until
    ORDER BY r.id FOR UPDATE OF r
   ```

4. **asks for the windows of these devices again**, in this transaction and at the time of this step. A device whose
   window is not open any more, or has less than 15 minutes left, gets a new check time and stays waiting. So does one
   whose `window_wait_until` is less than 15 minutes away; it ends there. The
   deadline of section 2.4 comes from this answer, not from the batch read;
5. checks that no earlier install of this row can still run (section 2.7);
6. checks that the package is still the one that was chosen;
7. claims the other rows: `window_next_check_at` becomes empty, `dispatched_at` is now. If it is empty,
   `software_deployments.dispatched_at` is set too;
8. queues the commands for exactly these rows, with their attempt numbers and the deadline, each device in its own
   savepoint. A device whose command cannot be queued because of an error goes back to waiting, with a next check in 5
   minutes; the others start.

The pushes go out after the commit, as today. The deployment is the only row for which the transaction may wait a few
seconds, and it holds nothing at that time. If it gives up, the rows are due again.

Several API instances can do this at the same time. The second one waits for the lock, finds no row in step 3 and
queues nothing. A slow scheduler that read a row before it was retried, or before it went back to waiting, finds
another attempt number or another check time and does nothing either. If the transaction fails, the claim and the
commands are gone together and the rows wait again.

**The package changed while devices waited.** The devices of step 3 and all devices that still wait end with today's
message. Installs that are already on their way are not touched, so this needs a narrower update than
`failAllPendingResults`. The rows that still wait are locked with skip; the next minute ends the rest.

**What "the same package" means for `latest`.** For an uploaded installer the check covers the file. For a
package-manager deployment it covers the method: the manager, the package id and the version choice. With the choice
**latest**, the version is the one that the package manager offers on the day of the install. Devices of one
deployment can start weeks apart, so they can get different versions, and none of them need be the version of the day
of the review. Breeze does not hold back a start for this. The review says so (section 5.1), and names **an exact
version** as the way to get the same one everywhere.

**Breeze refuses the start** (the device is not trusted, the tenant is not active, the agent is too old, a variable
has no value): the row ends with today's reason. It does not wait again, because the next window would not help. One
refusal passes by itself: while two organizations are being merged. Then the row stays waiting, with a next check in
5 minutes.

### 2.4 The install is handed over inside the window

**The promise.** An install is **handed over** to the agent only while the device's window is open. The installer
itself can start later: the agent first finishes what it is doing and downloads the file. An install that has begun
runs to its end, also when the window closes meanwhile. The page and the docs use the words "handed over in the
window", not "installed in the window".

**The deadline is a point in time.** The start calculates one absolute time: five minutes before the end of the part
of the window that is open now, or `window_wait_until` if that is earlier. The fan-out
(`buildAndDispatchSoftwareInstalls`), the dispatch to one device and `dispatchDeviceCommand` pass it on unchanged,
and it is stored as `deliver_by`. No step turns it into a length and back. For this the offline policy "queue" takes
either a length, as all other callers give it, or a time. A start needs 15 minutes, so an offline device has at least
10 minutes to appear. The other schedules keep the standard delivery time.

**It is checked at every handover, in the statement that hands over.** An install has two: the push and the claim of
a heartbeat (`services/commandDispatch.ts`). In both, the one `UPDATE` that marks the command as handed over has the
condition `deliver_by > clock_timestamp()`: the clock of the database at that statement, not a time that the server
read before. No row back means: not handed over. Breeze can also send some commands a second time when their arrival
is unknown (`services/commandReconcile.ts`). Installs are not among them (`services/commandReconcilePolicy.ts`), and
that stays so; a test holds it. That statement gets the same condition all the same, for a type that is added later.
`markCommandsSent`, which only tests call, is removed with those tests.

**The end of the part that is open now.** When clocks go back, one hour comes twice, and a window can be closed
between two open parts. So the end is the first moment from now at which `isInMaintenanceWindow` would say no, not
the wall-clock end. It is looked for up to the end of the occurrence as the projection gives it, and is that end at
the latest. So it exists also for a daily window of 24 hours or more, whose occurrences touch or overlap. Because
the deadline lies in the open part, a handover does not have to ask for the window again.

*Example.* A window from 01:30 to 02:30, in a zone that goes from UTC−4 back to UTC−5 at 02:00, in the night of 7
November 2027:

| UTC | Wall clock | Window |
|---|---|---|
| 05:30 to 06:00 | 01:30 to 02:00, the first time | open |
| 06:00 to 06:30 | 01:00 to 01:30, the second time | **closed** |
| 06:30 to 07:30 | 01:30 to 02:30 | open |

A start at 05:31 UTC gets the deadline 05:55 UTC. A device that connects at 06:10 UTC gets nothing. The row goes
back to waiting and can start again from 06:30 UTC, with the deadline 07:25 UTC. After 05:45 UTC, less than 15
minutes of the first part are left, so the device waits for the second part.

**The agent checks too, in a wave of its own (wave 6).** Between the handover and the first change on the device lie
the agent's own queue and a download. When the command is handed over, the server adds how many seconds are left
until the open part ends (`startWithinSeconds`), in the step that also makes the download link. The agent counts
them from the receipt with its monotonic clock, so a wrong clock on the device does not matter. It looks right
before its first change: the restore point, the script before the install, or the package manager. If the time is
over, it changes nothing and answers `window_passed`; the row goes back to waiting. An agent without this ignores
the field, and for it the promise above holds as written. OEM updates already have such a check in the agent
(`agent/internal/oemupdates`).

**After the start:**

- **Never handed over** until the deadline: the row does not end. It goes **back to waiting**: a next check, the
  attempt number plus one. The reaper does it where it ends such a row for the other schedules, for `policy_window`
  deployments whose `window_wait_until` lies ahead. The update names the command and the attempt it belongs to
  (`device_command_id`, `retry_count`, `status = 'pending'`, not waiting), so a row that a person retried, or that has
  a newer command, is left alone. **The same guard holds for every write that a command makes to its row,** also for a
  timeout, a refusal and a cancel: an old command that ends late never ends a row that waits for its next start.
- **Refused at delivery:** the row ends with that reason, as today. Another window would bring the same refusal. The
  reaper knows the refusal while it closes the command (`result.deliveryRefusal`). It hands the kind of the end
  (refused, deferred, never handed over) as a field to the function that ends the owner's row
  (`propagateTimedOutDeviceCommand`), next to the text. No rule reads a message text.
- **Deferred at delivery** (the preparation failed for a passing reason): counts as never handed over.
- **Handed over, and no answer** until the install timeout: the row ends as failed, as today. It does not go back to
  waiting by itself, because the software may be installed.

A window that was open at the start counts until its end as read then. A policy change in between does not call back
a command that is already queued.

### 2.5 Which answer counts

An attempt has one command, and the command carries the deployment and the attempt number.

| Answer | Row | Effect |
|---|---|---|
| **Success** of the current attempt or of any earlier one | not completed: pending, waiting, failed or cancelled | The row is **completed**. The software is on the device, whichever attempt put it there. |
| Success | completed | nothing |
| **Failure** of the current attempt | pending and not waiting | The row fails. |
| `window_passed` of the current attempt (wave 6) | pending and not waiting | Back to waiting, attempt number plus one; cancelled if a cancel was asked for. |
| Failure of an earlier attempt, or for a row that has ended | any | It stays on its command only. |

When a success of an earlier attempt completes the row, the same transaction looks at the newer attempt:

- it still waits: there is nothing to start any more;
- its command is queued: the command is cancelled;
- its command is handed over: it cannot be called back. The row stays completed, whatever the second answer is.

**A command that was given back.** When a push is reported as failed, the command goes back to the queue, and in
rare cases the agent has it all the same. The same holds when the push went through another API process that ended
before it confirmed: the relay is withdrawn and the command goes back. The release notes on the command that it was
sent once. A release because the preparation failed notes nothing, since nothing was sent. When such an install is
closed later, by its deadline, by a cancel, by a newer success or by a failed sending after a cancel, it is closed
as a server timeout, with the marker with which a late answer is accepted today
(`services/commandResultAcceptance.ts`), and not as `cancelled`, which accepts none. The row still reads as
cancelled until such an answer comes. When the device leaves the deployment (move, decommission, deletion), the
command is closed as today.

**How a second install is avoided.** An attempt starts by itself only when the one before was never handed over, or
when the agent answered `window_passed` and so changed nothing. In the rare case that such a command did reach the
agent, its success ends the row as above. After any other handover only a person can ask for another attempt, and
section 2.7 holds it until the first installer is over. What is left is one case: the first install succeeded and
its answer never came back. Then the agent's detection rule decides: an installed version is reported as a success
without an install. Without a detection rule, or with **Force reinstall**, the installer runs again, as with every
retry today. The retry dialog says this for devices that never answered.

**The person who started the deployment** is checked again each time an install is handed over, as today, also after
weeks of waiting. If that person is no longer active or lost the permission, the device ends as cancelled and the
page shows why. A person who has the permission deploys again.

### 2.6 Cancel

Cancel locks the deployment first, also after the first start of a `policy_window` deployment. Then it locks the
pending rows, then their commands, and only then decides, for each row:

| The device | Row | Command |
|---|---|---|
| waits | cancelled | none |
| its command is queued | cancelled | cancelled; closed with the marker of section 2.5 if it was sent once |
| its command is handed over, or is being sent now | stays pending, `cancel_requested_at` is set | not touched |

A row of the last kind then ends in one of these ways:

| What happens | Row |
|---|---|
| The push failed and the command would go back to the queue | **cancelled**. The command is closed in the same transaction, with the marker of section 2.5, and never becomes `pending` again. |
| The agent answers `window_passed` | cancelled |
| The install succeeds | **completed** |
| The install fails | failed, with the reason |
| No answer until the install timeout | failed: "The install was already with the device when the deployment was cancelled, and the device did not answer. The software may be installed." |
| A success comes later than any of these | completed (section 2.5) |

**When a device is being changed.** If another path holds one of the devices for more than 3 seconds (section 2.8),
cancel answers 409: "A device of this deployment is being changed. Try again in a moment." One such device refuses the
whole action, and nothing is changed. A retry gives the same answer.

So a cancelled row never leads to an install, and an install that happened never reads as cancelled. A row with
`cancel_requested_at` never goes back to waiting. Until its last such row
has ended, the deployment is "In progress", and the device shows "Cancelled too late: the install was already handed
over". These rules are for `policy_window` deployments; the other schedules keep today's cancel.

### 2.7 Retry

Retry takes the failed devices, as today, but it installs nothing itself. It locks the deployment first, like cancel
and the start, so the three run one after the other. The rows go **back to waiting**: a new 35 days, the attempt
number plus one, an empty `dispatched_at` and `cancel_requested_at`, a first check in the next minute. The link to
the last command stays until the next start replaces it. A device whose window is open starts at once, so a retry
never installs outside a window. Retry is possible as soon as a device has failed, also when no device has started
yet. A device that is waiting, or whose install is on its way, is skipped.

- **Retry and cancel:** the later one sees what the first one wrote. Cancel after retry cancels the waiting rows.
  Retry after cancel takes only the failed ones; cancelled rows stay cancelled, as today.
- **Retry and a start:** a start that read the row before the retry finds another attempt number and does nothing.
- **Retry and the automatic return:** the return needs a pending row with its own command and attempt, a retry needs a
  failed one. Only one of them fits.

**While the first installer may still run.** A person can mark a command as failed before its install timeout, and
the time that a command waits in the agent's own queue is not known to the server. Therefore a start needs that the
last command of the row was never handed over, or was answered, or was handed over longer ago than **twice the
install timeout**: the timeout covers all time limits of the agent for one install, the second one covers its queue.
Else the device stays waiting, and its next check is the end of that time, or `window_wait_until` if that is
earlier. This is the one next check that can be more than 15 minutes away. The page says "The earlier install may
still be running. The next one starts after it." If the first install answers with a success meanwhile, the row is
completed. An install that waits even longer in the agent's queue is not covered; there the detection rule decides
(section 2.5).

### 2.8 One order of locks

Every path that touches these rows takes its locks in this order: **deployment, device, result rows, commands**, and
several rows of one table in the order of their ids. A path can leave steps out, never go back. A read "with skip"
(`SKIP LOCKED`) never waits, so it can stand anywhere; what it skips is done in the next run.

| Path | Deployment | Device | Result rows | Commands | Part of wave 1 |
|---|---|---|---|---|---|
| Start (section 2.3) | 1. no-key update | 2. key share, with skip | 3. update | 4. insert | new, in wave 2b |
| New check time, end of the wait | – | – | 1. with skip | – | new, in wave 2b |
| Cancel of a `policy_window` deployment | 1. no-key update | 2. key share, with skip | 3. update | 4. update | takes the deployment also after the first start; reads the commands under a lock before it decides; a busy device is below the table |
| Retry of a `policy_window` deployment | 1. no-key update | 2. key share, with skip | 3. update | 4. update | takes the deployment first; closes a command that is still queued; a busy device is below the table |
| Reaper: a command that ran out of time | – | – | 1. with skip | 2. with skip | locks the row of an install before its command, in a transaction for installs only |
| Reaper: rows (section 2.9) | – | – | 1. with skip | 2. update | same |
| Answer of the agent | – | – | 1. update | 2. update | same |
| Claim by push or heartbeat | – | – | only for a refusal: with skip | with skip, first | a refused install whose row is busy stays queued until the next claim |
| Push failed, command goes back | – | – | 1. update | 2. update | locks the row first and reads `cancel_requested_at` |
| The answer to a heartbeat gives a command back in the transaction that claimed it | – | – | – | 1. held since the claim | touches the command only; see below the table |
| One command marked as failed by a person | – | – | 1. update | 2. update | locks the row first |
| Commands cancelled through `cancelDeviceCommands`: one by a person, all of a tenant that is closed or suspended | – | – | 1. update | 2. update | the change is inside this shared function, so it holds for every caller |
| The agent is installed again (`services/deviceInstallBoundary/`) | – | in its own order, before the rows | 2. update | 3. update | result rows before commands; what becomes of the rows is below the table |
| Move to another organization | – | 1. update | 2. update | 3. update | ends the waiting rows; result rows before commands |
| Device deletion | – | 1. update | 2. delete | 3. delete | locks the result rows before it deletes the commands |
| Decommission | – | 1. update | 2. update | 3. update | locks the device with `FOR UPDATE` as its first step; ends the waiting rows; result rows before commands |
| Merge of two organizations | in its own order | in its own order | – | – | no change: the start waits for no device, so the two cannot hold each other |
| Deletion of an organization | last | after the rows | after the commands | first | no change: the organization is closed before, so nothing starts and nothing is claimed for it any more |

"Locks the row first" is one shared function. It reads the command without a lock, finds the row by the deployment and
the device in the command, locks it, and then goes on to the command. For other types of command it does nothing.

**Cancel and retry never wait for a device while they hold anything.** The clean-up of Quick Support takes a device
and its rows, then the next device and its rows, in one transaction and in no fixed order, and a merge takes the
devices before the deployments. No order of waits fits both. So cancel and retry read the devices of their rows with
a key-share lock and with skip, in the order of their ids. When one is busy, they give everything back, wait for that
device alone for at most 3 seconds, and start again, ten times at most. After that the answer is the 409 of section
2.6. While they hold the devices, no other path can be inside the rows of several of them, so they can wait for the
rows and the commands. After the devices are locked, the sites of a person who is limited to some sites are read once
more with a new statement. If the deployment is out of reach by then, the answer is the same 404 as before.

**A command that is given back in the transaction that claimed it** was never seen as handed over by anyone else, so
no cancel can have set `cancel_requested_at` because of it. A cancel that came meanwhile waits for the command and
then finds it queued. This release therefore leaves the row alone and keeps the order. The caller says which of the
two cases it is.

**When the agent is installed again,** the answers of the old agent are not accepted any more. A row that waits
stays as it is. A row whose command was queued goes back to waiting. A row whose command was handed over, or sent
once, ends as failed: "The agent was installed again before it answered. The software may be installed."

**The device lock is `FOR KEY SHARE`.** It holds off what takes the device away: move, deletion and decommission use
`FOR UPDATE`, and a merge changes the organization, which is part of a key. It does not hold off a heartbeat, which
updates other columns. A device that another path has locked is skipped, so a start never waits for a device.
Queueing a command uses a second connection for some reads and for the audit log. Those are plain reads, which wait
for no row lock, or inserts whose foreign key takes the same key-share lock, which goes together with this one. So
nothing that the start itself calls waits for the start. The settling of automation actions, which also uses a
second connection, is not called for `policy_window` deployments, because an automation never creates one. Wave 1b-5
adds this condition to answer, reaper and propagation, wave 1b-7 to cancel.

### 2.9 Every wait ends

A pending row is always in one of three states, and each has its clock:

| State | What ends it |
|---|---|
| waiting | the next check, at the latest at `window_wait_until` |
| command queued | `deliver_by`, which is never later than `window_wait_until` |
| command handed over | the install timeout from the handover |

A row can fall out of the three when a step fails half-way. The reaper looks for such rows of `policy_window`
deployments every time it runs: pending, not waiting, and the command has ended or is missing.

| What the reaper finds | What it does |
|---|---|
| The command was never handed over, but its row was not updated | the rule of section 2.4 again: back to waiting, or the end |
| The command was refused or cancelled | the row ends with that reason, or as cancelled |
| The agent answered, but the answer could not be processed (`result_processing_failed`) | one install timeout long the row waits for the agent to send it again. Then it ends as failed: "The device answered, but Breeze could not process the answer. The software may be installed." |
| The command has an answer, but the row was not updated | the row takes the answer |
| The command is missing | failed after the install timeout from the row's `dispatched_at`: the outcome is unknown |

- **An end that fails** (section 2.2, step 2) is tried again with the next check, every 5 minutes. Each row has its
  own savepoint, so one bad row does not hold the others.
- **The last limit.** One day after `window_wait_until` a row that is still pending ends as failed with "outcome
  unknown", whatever state it is in. This is counted and logged, because it should never happen. A command that is
  still queued is closed first.
- **No device is left.** When all devices of a deployment were deleted or moved away, its organization sees no row.
  Such a `policy_window` deployment is **cancelled** and shows "No devices are left in this deployment". It is not
  "pending", and it has no Cancel button. A person who is limited to certain sites does not see it at all, as today
  for a deployment without a device of their sites.

### 2.10 Finished, counts, install timeout

**Finished** means that every row has ended. The status of a deployment is computed twice, in JS and in SQL
(`services/softwareDeploymentQueries.ts`), and a test compares the two. For `policy_window` deployments both get
this rule; the other schedules keep theirs:

| Rows of the deployment | Status |
|---|---|
| none | cancelled |
| all pending, and the deployment has not started | pending |
| any row pending, in every other case | in progress, also when a device has already failed |
| all ended: all completed, or all cancelled | completed, or cancelled |
| all ended: some completed, others failed or cancelled | completed with errors |
| all ended: none completed, some failed | failed |

The counts get one more number, `waiting`. It is a part of `pending`, not a number beside it. In the summary, a
`policy_window` deployment counts by this status: pending as scheduled, in progress as active, and a finished one as
completed or failed, also when no device ever started. The computation for a request over several organizations
(`services/fleetDeploymentRequests.ts`) follows the same rule.

**The install timeout** counts from the handover. Without one it counts from the row's own `dispatched_at` when it has
one, else from the deployment's. The reaper leaves waiting rows out in its SQL.

---

## 3. Cases

"Next check" is at most 15 minutes away, except while an earlier install may still run (section 2.7).

| Case | Wanted result |
|---|---|
| **No window reaches the device** | It is not started. It waits and shows **No maintenance window**. If a policy gives it a window within 35 days, it starts in that window; else it ends with the reason. (D1) |
| **The window is open now** | It starts within a minute or two after the deployment is created (a very large deployment takes a few minutes), if at least 15 minutes are left; else it waits for the next window. |
| **The window closes while the install is queued** | The command is not handed over any more. The device goes back to waiting. |
| **The window closes between the handover and the first change on the device** | With wave 6 the agent changes nothing and the device goes back to waiting. An older agent installs. |
| **The window closes while the install runs** | The install runs to its end and its result counts. |
| **The device is offline for the whole window** | Back to waiting; it gets the next window, again and again until the 35 days are over. Its row says that the install could not begin in its last window. |
| **The device comes online in the middle of its window** | It gets the install then, if at least 5 minutes are left. |
| **The policy changes while the device waits** | The new times count from the next check. The page shows them after that check. |
| **The policy, or its assignment, is removed** | Another policy that applies takes over; else the device waits as "No maintenance window". |
| **The policy changes after the start** | Nothing changes for this install (section 2.4). |
| **The device moves to another site** | Its targets are fixed, so it stays in the deployment. The window of the new site's policy counts from the next check. |
| **The device moves to another organization** | It leaves the deployment. The move ends its waiting row in the same transaction as **cancelled**, as it does today for a queued install, with the text "The device moved to another organization. The software was not installed." The start checks the organization again under a lock. |
| **The device is deleted** | Its row goes with it, as today. If it was the last one, the deployment is cancelled: "No devices are left in this deployment". |
| **The device is decommissioned** | The decommission ends its waiting row in the same transaction as cancelled, as it does today for a queued install. Where Breeze sets a device to decommissioned in another way, the next check ends the row. |
| **Cancel while the install is being sent** | The row stays open until the outcome is known: cancelled if the sending failed, else completed or failed (section 2.6). |
| **Retry while the first installer may still run** | The device waits until that install is over (section 2.7). |
| **An earlier attempt reports success late** | The row is completed, and a newer attempt that is not handed over yet is dropped (section 2.5). |
| **The version is "latest"** | Each device gets the version of the day of its install (section 2.3). |
| **The agent is installed again** | A waiting or queued device keeps waiting. One that had the install already ends as failed: the outcome is unknown (section 2.8). |
| **Two organizations are merged while devices wait** | The devices stay in the deployment, which moves with them. Starts pause during the merge. |
| **The start or the delivery is refused** | The row ends with the reason (sections 2.3 and 2.4). |
| **Clocks go forward over the start time** | The window opens when the clock jumps and closes at its usual wall-clock time, so it is shorter that day. A one-hour window that lies in the skipped hour does not open that day. With less than 15 minutes, the device waits for the next window. |
| **Clocks go back during the window** | The window can have two open parts with a closed one between them. An install is handed over only in an open part. The example is in section 2.4. The device starts once; only an install that was never handed over can start again in the second part. |
| **A window "once" that is over** | It is no window. The device waits as "No maintenance window". |
| **A window "once", or the next opening, later than 35 days from now** | The review counts it as "opens too late". The device waits, because the policy can change; else it ends with that reason. |
| **Two policies with a window reach the device** | One applies, as everywhere in Breeze. Windows are not added together. |
| **The window suppresses patching** | It opens for deployments like any other. The review says how many of the windows do this. (D3) |
| **A deployment over several organizations** | One request makes one deployment per organization, as today. Each device follows its own window, so the request needs no window that all organizations share. The review shows the counts per organization. |
| **Windows and macOS devices in one package-manager deployment** | Two deployments, as today, each with its own waiting devices. |
| **Two deployments of the same software wait for the same device** | Both start in the window, as two scheduled ones do today. The agent's own detection of an installed version decides what happens. |
| **The scheduler does not run for a while** | On its return it starts devices whose window is still open. The others get their next window. |

---

## 4. How long a device waits

**35 days** from the creation of the deployment, or from a retry (D2). A monthly window opens at most 31 days after
the last one, so every daily, weekly and monthly window opens at least once in that time. The one exception is a
short monthly window that falls into the hour skipped by daylight saving time.

Then the row ends as `failed`, with one of these messages. The first line that fits is used:

| What happened | Message |
|---|---|
| An install was queued at least once (`dispatched_at` is set) | "The install could not begin on this device in its maintenance windows in 35 days. The device was offline, or not ready in time. The software was not installed." |
| The device has no window at the last check | "No maintenance window reached this device in 35 days. The software was not installed." with a link to Configuration Policies |
| The next window opens after the end | "The next maintenance window of this device opens after the 35 days of this deployment. The software was not installed." |

The deployment ends with its last device: "Completed with errors" when other devices succeeded, "Failed" when none
did. **Retry** starts a new 35 days for the devices that ended this way.

---

## 5. What a person sees

### 5.1 The wizard

**The choice.** The step keeps **Deploy immediately** and **Schedule for later**. The third choice, today
**Maintenance window**, becomes **In each device's maintenance window**. It has no list to pick from. One line
below it: "Each device installs when its own maintenance window opens. Windows are set in Configuration Policies."
The last two words are a link. The choice is always available, also for several organizations.

**The review.** Before the start, the review step reads the windows of the chosen devices:

> **12 devices have a window, 3 have none.**
> 2 windows are open now: these devices start at once.
> Next opening: Sunday 4 January, 02:00 (time zone of the window). The last device's window opens Saturday 31 January, 22:00.
> The 3 devices without a window wait up to 35 days for one.
> 5 of the windows suppress patching. This deployment installs in them anyway.
> The version is **latest**: each device gets the newest version on the day of its install, which can differ from device to device. Choose an exact version to install the same one everywhere.

- Each number opens its devices in the shared device list, with the reason for a device without a window: none, or
  the window opens too late (`docs/agents/ui-coherence.md`, rule 5; `DeviceListView`).
- Times are shown in the time zone of the window, with the zone. If the viewer's zone differs, the viewer's time
  stands next to it.
- The line about the version is shown for package-manager deployments with **latest** only.
- With several organizations: one line per organization with the same counts.
- If **no** device has a window, the review says so first and in the warning style. The start stays possible.
- While the windows are being read, the step shows that. If they cannot be read, it says so and offers to read
  again. The deployment can still be created, because the scheduler reads the windows itself.
- The numbers are a picture of this moment. The review says "as of now", not "will".

### 5.2 While it waits

| Place | Text |
|---|---|
| Deployment list | "Starts in maintenance windows · 12 of 15 to start", then "In progress · 4 of 15 to start" |
| Deployment page, tiles | one more tile **To start**, which opens those devices; the results read gets a filter for waiting rows |
| Device row, window known | **Starts in its maintenance window** with the opening time |
| Device row, no window | **No maintenance window**, with the date the wait ends and a link to Configuration Policies |
| Device row, back from a missed window | the same, plus "The install could not begin in the last window" |
| Device row, cancelled after the handover | **Cancelled too late**, plus "The install was already handed over" until its outcome is known |
| Device row, an earlier install may still run | **Starts in its maintenance window**, plus "The earlier install may still be running" |

The glossary of `docs/agents/ui-coherence.md` has "Waiting for a maintenance window" for the opposite case: an
uninstall that is held until a window **ends**. So the device state here has its own words and its own glossary row:
"**Starts in its maintenance window**: a device of a deployment whose window has not opened yet".

The page asks for news every 5 seconds only while an install is on its way. While devices only wait, it asks once a
minute, and the text about the refresh says so.

**Cancel** says how many devices have not started: "12 devices have not started and will not install. 2 installs are
already with their devices and will finish."

The new texts are added in every language Breeze ships.

### 5.3 The API

- `POST /software/deployments` accepts `scheduleType: 'policy_window'`. `maintenanceWindowId` and `scheduledAt` are
  refused with it. The answer holds the counts of the preview. While a server of an older version is still running, it
  answers 409 "The servers are being updated. Try again in a few minutes." (section 9).
- `POST /software/deployments/window-preview` takes the targets of a create request and returns, per organization:
  devices, open now, with a window, without a window by reason, next opening, the opening of the last device. It
  writes nothing. The devices behind a count come from the shared list read, `POST /devices/query`, with a new
  projection `policyWindow` that takes the same targets. So the list keeps its own organization and site limits.
- `POST /software/deployment-requests` (several organizations) accepts `policy_window`; its preview returns the same
  counts. `maintenance` stays refused there.
- Reads return `waiting` in the counts, `cancelRequested` per device, and per device `windowOpensAt`,
  `windowClosesAt`, `waitUntil` and the reason when there is no window.
- **Permissions.** Create, cancel and retry keep `devices:execute` and MFA. The preview asks for the same two, like
  the preview for several organizations, and resolves the targets with the caller's own organization and site
  limits, the same way the create does.

### 5.4 The assistant's tool

`manage_software_deployments` gets the same schedule type and a read action `preview_windows`. It is the same
service function as the API, so the numbers agree. Before it proposes a deployment, the assistant states the counts
and the next opening, names the devices without a window, and says what **latest** means here. The approval shows
the schedule in words ("in each device's maintenance window, for up to 35 days") and the counts as of the proposal.
The approval still pins the package and the devices, not the window times: a policy can change after it, and section
2.2 then follows the policy. `preview_windows` changes nothing on a device and is registered so in the tool's
schema, permission, verb and coverage lists, with the permission of its route. The tool says "maintenance window of
the device's Configuration Policy" and points to `manage_policy_feature_link` when a device has none.

---

## 6. The old windows

| Thing | What becomes of it |
|---|---|
| Stored deployments that name an old window (`maintenance` and `maintenance_window`) | They keep working, unchanged: the same scheduler step, the whole deployment at once. They are not converted, because an old window and a policy window can lie at different times. |
| `software_deployments.maintenance_window_id` | Stays, for those deployments and their history. New deployments of the wizard and the assistant leave it empty. No column is dropped in this work. |
| `scheduleType: 'maintenance'` in the API | Stays accepted with a window id, marked deprecated. Outside callers can depend on it. |
| The wizard | Offers policy windows only. `MaintenanceWindowPicker.tsx` and `useDeploymentWindows.ts` are deleted. |
| The assistant's tool | Its description offers `policy_window` only. A call with `maintenance` and a window id is still accepted. |
| `/maintenance/windows` routes | Not changed here. Old windows also suppress alerts and other work, so their end is a question of its own. |
| Product docs | `software-inventory.mdx`, `maintenance-windows.mdx`, `ai.mdx` and `mcp-server.mdx` describe the new choice, and the old field as deprecated. |

A deployment never mixes both kinds, and `policy_window` does not look at old windows, also when the device has no
policy window. Otherwise a window that no page shows would start an install.

---

## 7. The design that was not chosen

All commands are created at once and held at each claim until the window opens
(`services/commandClaimEligibility.ts`). The approved design is section 2: the command is created when the window
opens.

---

## 8. Decisions of the owner (2026-12-27)

### D1. Devices without a window

**Ruled: a.** They wait up to the limit. The review lists them before the start, and the page shows them while they
wait.

### D2. How long a device waits

**Ruled: a.** 35 days, fixed. The limit is stored per device.

### D3. Does a window that suppresses patching open for deployments?

**Ruled: a.** Yes, every window opens. The review says how many of the windows suppress patching. The other switches
of the Maintenance tab (alerts, automations, scripts) play no part either.

### D4. The person who started the deployment leaves while devices wait

**Ruled.** When that person is no longer active or lost the permission, each device that still waits is cancelled as
its window opens, and the page says why.

---

## 9. Waves

Sizes: S is up to about 300 changed lines with tests, M up to about 800.

| Wave | Content | Size | Migration | Permissions or tenancy |
|---|---|---|---|---|
| **1a. Storage and status** | The columns and the index; status in JS and SQL (deployments and requests), counts, summary, filters. | M | yes: columns; the index in a file of its own, built without blocking writes | no new entry |
| **1b-1. Row before command: paths that never wait** | The shared function "locks the row first", in the claim and the reaper. The order changes, no outcome does. | S | no | no |
| **1b-2. Row before command: paths that wait** | The two answers of the agent, the failed push, "mark as failed", `cancelDeviceCommands`. | M | no | no |
| **1b-3. Row before command: paths of a device** | Organization move, deletion, decommission and a new install of the agent; move and decommission end waiting rows. | M | no | tenancy: the organization move ends waiting rows |
| **1b-4. The deadline as a time** | `deliver_by` as a point in time, checked in the statements that hand over; the note "sent once"; the kind of the end as a field. | M | no | no |
| **1b-5. Back to waiting** | Return to waiting, the guard on every write from a command to its row, which answer counts, `window_passed` as an answer the server knows. | M | no | no |
| **1b-6. Every wait ends** | The clocks, the sweep and the last limit of section 2.9. | M | no | no |
| **1b-7. Cancel and retry** | Sections 2.6 and 2.7. | M | no | the existing gates; two actions of a person |
| **1c. Fan-out for a part of the devices** | A deadline and a savepoint per device; failures only for the devices that start. | S | no | no |
| **2a. Windows of many devices** | The batch read of the open or next window and the end of the open part. | M | no | no |
| **2b. Scheduler** | The step of section 2.2; the start with its second look at the window; the end of the wait. | M | no | tenancy: a background job with system access; it checks each device's organization at the start |
| **3a. Preview** | The preview and the projection of the device list. | M | no | permissions: a new route |
| **3b. Create and reads** | `policy_window` with the check of the running servers, the reads, the API docs. | M | no | the existing gates for create, cancel and retry |
| **3c. Assistant** | The tool and the approval text. | S | no | permissions: a new tool action |
| **4a. Web: wizard** | The choice, the review, the devices behind a number. The old picker goes. | M | no | no |
| **4b. Web: list and page** | The list, the deployment page, cancel and retry dialogs, the glossary row, product docs. | M | no | no |
| **5. Several organizations** | `policy_window` for deployment requests, counts per organization in the preview and the wizard. | M | no | tenancy: one request over several organizations |
| **6. Agent** | The agent looks at the time right before its first change; the server adds the seconds. | S | no | no; it is code that ships to devices, so it gets the full agent suite |

The plan (`docs/superpowers/plans/vuln-patch/2026-12-27-deployment-policy-windows.md`) has the files, the tests and
the order in detail. Nothing creates a waiting row before wave 3b.

**Order.** 1a, 1b-1, 1b-2, then 1b-3 beside 1b-4 and 1c after it, 1b-5, then 1b-6 beside 1b-7, 2b, 3b, then 3c, 4a
and 4b side by side, then 5. Waves 2a and 3a do not touch the queue and can run beside waves 1 and 2. 1a to 1c
change the locks and the deadline check of every install, so they ship one release before the rest. Wave 6 ships a
release after 1b-5, because every server must know the answer `window_passed` before one asks an agent for it. Until
wave 5, the wizard offers the new choice for one organization only.

**The first deployment of the new kind waits for the last old server.** A server without waves 1a to 2b does not
know a waiting row, and its reaper would end it. That a release contains wave 3b says nothing about the other
servers while they are being updated. So the create asks, and the answer comes from the running servers themselves.
The check is a small shared service (`services/serverFeatures.ts`), because the feature for approved and denied
software titles needs the same answer. Wave A1 of
`docs/superpowers/plans/vuln-patch/2026-12-27-approve-and-deny-side-by-side.md` builds it, alone and first; this
work builds nothing of it. Wave 2b adds the name `policy_window` to its list and needs A1 to be merged.

This is the contract. It is the same in both plans:

```ts
// apps/api/src/services/serverFeatures.ts
export const SERVER_FEATURES: readonly ServerFeature[];              // what every process of this version can do
export type ServerFeature = 'policy_window' | 'software_list_answers'; // each feature adds its own name in its own wave
export const FEATURE_QUEUES: Record<ServerFeature, { atLeastOne: readonly string[]; ifAny: readonly string[] }>;
/** BullMQ worker `name`: `features:a,b`, no spaces; undefined with no feature. */
export function featureWorkerName(): string | undefined;
export type FeatureSupport = { ok: true } | { ok: false; reason: 'old_process' | 'no_process' | 'no_worker' | 'unreadable' };
/** Asks the running processes now. Never throws. */
export function readFeatureSupport(feature: ServerFeature): Promise<FeatureSupport>;
/** The software deployment scheduler's tick, once a minute, first, in its own try. Never throws. */
export function noteFeatureSupport(): Promise<void>;
/** The note has been true for 120 s or more, was checked at most 180 s ago, and readFeatureSupport is ok now. Never throws. */
export function serverFeatureReady(feature: ServerFeature): Promise<FeatureSupport | { ok: false; reason: 'too_soon' }>;
```

- **Clock:** every time in the note and every comparison uses the Redis command `TIME`, so clocks of different
  machines do not matter. No function takes a time.
- **API processes:** the instance record gets `features: [...]`; an older record or a bare token reads as none. At
  least one live record, and each one names the feature.
- **Job processes:** the name is read from `rawname` of `Queue.getWorkers()`, after `:w:`. A client without a name
  is an older process. A Redis that refuses `CLIENT LIST` is `unreadable`.
- **Queues:** `policy_window`: at least one worker on `stale-command-reaper`. `software_list_answers`: at least one
  worker on each of `software-compliance`, `software-remediation`, `action-intents`; if there are any, `flow-runs`
  and `ai-agent`. All of these workers have `placement: 'global'` in `services/workerRegistry.ts`, so the same
  processes start them. Every worker on a listed queue must name the feature. A source test holds that every queue
  in `FEATURE_QUEUES` has a worker that passes `featureWorkerName()`, and that every name fits a Redis client name
  (`^[a-z][a-z0-9_]{0,40}$`).
- **Note:** one Redis hash per feature, `server-feature:<name>`, with `since` and `checkedAt`, expiring after 10
  minutes. Deleted when a check fails. A gap of more than 180 s between two checks starts `since` again.
- **Deadline:** every read ends after 3 seconds and is then `unreadable`.
- With an empty `SERVER_FEATURES` nothing is read from Redis. Tests use an invented name, passed to inner functions
  that take a plain string.

Wave 3b creates a `policy_window` deployment only when `serverFeatureReady('policy_window')` is ok. Else the create
answers 409 (section 5.3), whatever the reason. The wizard shows that text and keeps the entries; the assistant's
tool returns it.

With one server this is true two to three minutes after its start. One process is not seen: one that started without
Redis runs the reaper by a timer and has no record. The upgrade notes say to restart such a process first.

**Going back** to a version before the feature is outside this check: the runbook says to cancel the waiting
deployments first. If nobody does, their devices end as failed, and nothing starts by itself outside a window.

**Tests that decide.** With a real database unless noted.

*One start, one attempt*

- Two scheduler runs at the same time start each device once.
- A scheduler that read a row, then waits while the row is retried, or started and sent back to waiting, starts
  nothing and writes no check time and no end.
- The window closes between the batch read and the start's transaction: no command, and a new check time.
- A return to waiting, a timeout or a cancel of command 1 does not touch a row that was retried and waits, or that has
  command 2.

*Window and deadline*

- "Open now" in the batch read agrees with the one-device check, also around both clock changes, east and west of
  UTC. The next check is always later than now.
- The example of section 2.4: deadline 05:55 UTC for a start at 05:31, no handover at 06:10, the next opening shown
  as 06:30, a second attempt from then. A daily window of 24 and of 72 hours gets an end.
- Push and heartbeat claim hand over nothing when the deadline passes between their read and their update. An
  install is never sent a second time by the reconcile step.
- The stored `deliver_by` is the calculated time, also when the fan-out takes long.
- An offline device gets no command after its window, waits again, and starts in the next one with a new attempt
  number. A command that was refused at delivery ends its row; one that was only never handed over does not.
- Agent (Go): after `startWithinSeconds` neither script, restore point nor installer runs; a wrong device clock
  changes nothing; the answer is `window_passed`.

*Cancel, retry, late answers*

- Cancel during the sending, with each outcome of section 2.6: failed push, success, failure, no answer, success after
  the timeout. After a failed push no claim finds the command again.
- A push that is reported as failed but arrived, then a cancel, then the success: the row is completed.
- Cancel, retry and start in every pair at the same time: the result is that of one after the other, without a
  deadlock.
- A success of attempt 1 while attempt 2 waits, is queued, is handed over: one completed row each time, and no second
  handover in the first two cases. A late failure changes nothing.
- A retry after "mark as failed" starts only after twice the install timeout of the first command.

*Locks and ends*

- For each pair of paths in the table of section 2.8 that share a row, both at the same time and both orders of
  arrival: no deadlock. A heartbeat is not held up by an open start.
- A start under a full connection pool finishes: nothing it calls waits for it. A start beside a merge: neither is
  aborted.
- One device whose command cannot be queued does not stop the others of its group.
- For each line of the second table of section 2.9: the row ends. A row whose end fails does not stop the others.
- A deployment whose devices were all deleted, or all moved away, reads as cancelled for its organization, in JS and
  in SQL.
- The status in JS and in SQL agree for every mix of waiting, sent, failed, cancelled and completed rows.
- A device that moves to another organization while it waits gets no command.

*Order of the waves, and rights*

- The create is refused for every reason that `serverFeatureReady` gives, and writes no row. The tests of the check
  itself belong to wave A1.
- The preview counts only devices the caller may target.

## 10. Not part of this work

- A page or a list of windows. The owner ruled it out.
- Policy windows for patches, scripts or automations.
- A start at a set time **and** in the window ("not before Monday").
- Uninstalls. A deployment installs only.
- The end of the old windows.
