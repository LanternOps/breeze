---
title: Software deployments use the maintenance windows of Configuration Policies
status: Draft; waits for the owner's decisions D1 to D3
date: 2026-12-27
issues: "#14905 (this spec)"
related: "#13183 (one deployment request over several organizations), #5128 (delivery deadline of queued commands), #7347 (commit first, then push), #14841 (maintenance windows of many devices in one read)"
---

# Software deployments use the maintenance windows of Configuration Policies

API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`, unless they start with `apps/`,
`docs/` or `packages/`. Facts about today were read in the code at `74630a2882` (2026-12-27).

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

This section is the recommended design (design A). Section 7 compares it with the alternative.

### 2.1 What is stored

**On the deployment: a new value, no new column.** `software_deployments.schedule_type` is a text column of 30
characters without a fixed list. The new value is `policy_window`. `maintenance_window_id` stays empty. The value is
new on purpose: `maintenance`, and the older spelling `maintenance_window`, keep their meaning. The scheduler of an
API version without this work leaves such a deployment alone; its reaper does not, which decides the order of the
waves (section 9).

`software_deployments.dispatched_at` keeps its meaning "this deployment has started": the first start sets it.

**On each device's row: five columns on `deployment_results`,** all nullable and without a default.

| Column | Meaning |
|---|---|
| `window_next_check_at` | the scheduler looks at this row at this time. **A row waits when it is `pending` and this is set.** |
| `window_opens_at` | the opening found at the last check; empty when the device has no window. Later than `window_wait_until` means "opens too late". For display, and for the next check. |
| `window_closes_at` | the end of that window |
| `window_wait_until` | when the device stops waiting (section 4) |
| `dispatched_at` | when an install was last queued for this device since the deployment was created or the device was retried; empty when none was. A retry empties it. |

One partial index: `(window_next_check_at) WHERE status = 'pending' AND window_next_check_at IS NOT NULL`. It holds
the waiting rows only.

**The stored window is a note, not a promise.** The policy is read again before every start.

`deployment_results` has no organization column. It is reached through its deployment, and that stays so. No new
table, no new policy, no new entry in the cascade, merge or export lists.

### 2.2 What the scheduler does each minute

A second step in the same job, after the step for scheduled deployments and old windows.

1. **Read the due rows.** Waiting rows with `window_next_check_at <= now`, oldest first, at most 500, joined to
   their deployment. This is a range of the partial index.
2. **End** the rows whose `window_wait_until` has passed.
3. **Read the windows** of the other devices in one batch. A new function beside `checkDeviceMaintenanceWindows`
   reads the policies once and gives two answers per device. Whether the window is **open now** comes from
   `isInMaintenanceWindow`, the check that the rest of Breeze uses. The **next opening** comes from the projection,
   asked for a year ahead, so that "opens too late" and "no window" can be told apart. The end of an open window is
   the earlier of the two ends they give.
4. **Open, with at least 15 minutes left:** start the device (section 2.3).
5. **Else:** one update writes the window and the next check. The next check is the earliest of: the next opening
   that lies **after now**, 10 to 15 minutes from now (spread evenly), and `window_wait_until`. A window with less
   than 15 minutes left counts as over, and the opening after it is used. So a next check is never in the past.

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

500 rows and four rounds are first values. Wave 2 measures them.

**An error never blocks the queue.** If the windows of a batch cannot be read, or a start fails, no install is
sent. The next check of those rows moves 5 minutes ahead, so other rows are read first.

### 2.3 A start happens once

The due rows with an open window are grouped by deployment, at most 100 devices per transaction. Each transaction:

1. locks the deployment row, as a cancel does;
2. reads the devices with a key-share lock, and keeps those that are still in the deployment's organization;
3. claims the rows:

   ```sql
   UPDATE deployment_results
      SET window_next_check_at = NULL, dispatched_at = now()
    WHERE id = ANY(:rows) AND status = 'pending' AND window_next_check_at IS NOT NULL
   RETURNING device_id, retry_count
   ```

4. sets `software_deployments.dispatched_at` if it is empty;
5. checks that the package is still the one that was chosen;
6. queues the commands for exactly the rows of step 3, with their attempt numbers.

The pushes go out after the commit, as today.

Several API instances can do this at the same time. The second one waits for the lock, finds no row in step 3 and
queues nothing. If the transaction fails, the claim and the commands are gone together and the rows wait again. The
reads of section 2.2 decide only which rows to try; step 3 alone decides who starts them.

**The package changed while devices waited.** The devices claimed in step 3 and all devices that still wait end with
today's message. Installs that are already on their way are not touched, so this needs a narrower update than
`failAllPendingResults`. One deployment never installs two different things.

**Breeze refuses the start** (the device is not trusted, the tenant is not active, the agent is too old, a variable
has no value): the row ends with today's reason. It does not wait again, because the next window would not help.

### 2.4 The install must arrive inside the window

The command gets `deliver_by` = five minutes before the window closes, or `window_wait_until` if that is earlier.
After that time it is not handed over, whichever way the agent connects. A start needs 15 minutes, so an offline
device has at least 10 minutes to appear. The fan-out and the dispatch function take the deadline as a parameter;
the other schedules keep the standard delivery time.

- **Delivered in time:** the install runs to its end, also when the window closes meanwhile. Breeze does not stop an
  installer half-way.
- **Never delivered:** the row does not end. It goes back to waiting: a next check, the attempt number plus one, no
  command. This is one new branch where the reaper ends a row whose command was never delivered. It applies to
  `policy_window` deployments whose `window_wait_until` lies ahead.
- **Refused at delivery** (the command carries `deliveryRefusal`): the row ends with that reason, as today. Another
  window would bring the same refusal.
- **A late success.** In rare cases a command reaches the agent although the sending was reported as failed. If the
  agent then reports success for the attempt just before, while the device waits, the row is completed. The device
  does not get the software a second time. A late failure of that attempt is ignored; the next window tries again.

A window that was open at the start counts until its end as read then. A policy change in between does not call back
a command that is already queued.

### 2.5 Cancel, retry, finished

**Cancel** locks the deployment row first, for a `policy_window` deployment also after its first start. It then
does what it does today: every pending row becomes cancelled, waiting ones included, and commands that were not
delivered are cancelled. Installs that already arrived run on. Afterwards the scheduler finds no waiting row.

**Retry** takes the failed devices, as today. They go **back to waiting**: a new 35 days, the attempt number plus
one, an empty `dispatched_at`, a first check in the next minute. A device whose window is open starts at once, so
a retry never installs outside a window. For `policy_window` deployments, retry is possible as soon as a device
has failed, also when no device has started yet. A device that is still waiting is skipped.

**Finished** means that every row has ended. The status of a deployment is computed twice, in JS and in SQL
(`services/softwareDeploymentQueries.ts`), and a test compares the two. For `policy_window` deployments both get
this rule; the other schedules keep theirs:

| Rows of the deployment | Status |
|---|---|
| all pending, and the deployment has not started | pending |
| any row pending, in every other case | in progress, also when a device has already failed |
| all ended: all completed, or all cancelled | completed, or cancelled |
| all ended: some completed, others failed or cancelled | completed with errors |
| all ended: none completed, some failed | failed |

The counts get one more number, `waiting`. It is a part of `pending`, not a number beside it. In the summary, a
`policy_window` deployment counts by this status: pending as scheduled, in progress as active, and a finished one as
completed or failed, also when no device ever started. The computation for a request over several organizations
(`services/fleetDeploymentRequests.ts`) follows the same rule.

**The install timeout** counts from the row's own `dispatched_at` when it has one, else from the deployment's. The
reaper leaves waiting rows out in its SQL.

---

## 3. Cases

"Next check" is at most 15 minutes away.

| Case | Wanted result |
|---|---|
| **No window reaches the device** | It is not started. It waits and shows **No maintenance window**. If a policy gives it a window within 35 days, it starts in that window; else it ends with the reason. (D1) |
| **The window is open now** | It starts within a minute or two after the deployment is created (a very large deployment takes a few minutes), if at least 15 minutes are left; else it waits for the next window. |
| **The window closes while the install is queued** | The command is not delivered any more. The device goes back to waiting. |
| **The window closes while the install runs** | The install runs to its end and its result counts. |
| **The device is offline for the whole window** | Back to waiting; it gets the next window, again and again until the 35 days are over. Its row says that the install did not reach it in its last window. |
| **The device comes online in the middle of its window** | It gets the install then, if at least 5 minutes are left. |
| **The policy changes while the device waits** | The new times count from the next check. The page shows them after that check. |
| **The policy, or its assignment, is removed** | Another policy that applies takes over; else the device waits as "No maintenance window". |
| **The policy changes after the start** | Nothing changes for this install (section 2.4). |
| **The device moves to another site** | Its targets are fixed, so it stays in the deployment. The window of the new site's policy counts from the next check. |
| **The device moves to another organization** | It leaves the deployment. The move ends its waiting row in the same transaction as **cancelled**, as it does today for a queued install, with the text "The device moved to another organization. The software was not installed." The start checks the organization again under a lock. |
| **The device is deleted** | Its row goes with it, as today. |
| **The device is decommissioned** | The decommission ends its waiting row in the same transaction as cancelled, as it does today for a queued install. |
| **The start or the delivery is refused** | The row ends with the reason (sections 2.3 and 2.4). |
| **Clocks go forward over the start time** | The window opens when the clock jumps and closes at its usual wall-clock time, so it is shorter that day. A one-hour window that lies in the skipped hour does not open that day. With less than 15 minutes, the device waits for the next window. |
| **Clocks go back during the window** | The window is open whenever `isInMaintenanceWindow` says so. The hour that comes twice can open it twice. The device starts once, because a started row does not wait; only an install that never reached the device can start again. |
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
| An install was queued at least once (`dispatched_at` is set) | "The install did not reach this device in its maintenance windows in 35 days. The device was offline or could not take the command. The software was not installed." |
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

- Each number opens its devices in the shared device list, with the reason for a device without a window: none, or
  the window opens too late (`docs/agents/ui-coherence.md`, rule 5; `DeviceListView`).
- Times are shown in the time zone of the window, with the zone. If the viewer's zone differs, the viewer's time
  stands next to it.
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
| Device row, back from a missed window | the same, plus "The install did not reach the device in the last window" |

The glossary of `docs/agents/ui-coherence.md` has "Waiting for a maintenance window" for the opposite case: an
uninstall that is held until a window **ends**. So the device state here has its own words and its own glossary row:
"**Starts in its maintenance window**: a device of a deployment whose window has not opened yet".

The page asks for news every 5 seconds only while an install is on its way. While devices only wait, it asks once a
minute, and the text about the refresh says so.

**Cancel** says how many devices have not started: "12 devices have not started and will not install. 2 installs are
running and will finish."

The new texts are added in every language Breeze ships.

### 5.3 The API

- `POST /software/deployments` accepts `scheduleType: 'policy_window'`. `maintenanceWindowId` and `scheduledAt` are
  refused with it. The answer holds the counts of the preview.
- `POST /software/deployments/window-preview` takes the targets of a create request and returns, per organization:
  devices, open now, with a window, without a window by reason, next opening, the opening of the last device. It writes nothing.
  A second, paged read returns the devices behind a count.
- `POST /software/deployment-requests` (several organizations) accepts `policy_window`; its preview returns the same
  counts. `maintenance` stays refused there.
- Reads return `waiting` in the counts, and per device `windowOpensAt`, `windowClosesAt`, `waitUntil` and the reason
  when there is no window.
- **Permissions.** Create, cancel and retry keep `devices:execute` and MFA. The preview needs what the target step
  needs, and resolves the targets with the caller's own organization and site limits, the same way the create does.

### 5.4 The assistant's tool

`manage_software_deployments` gets the same schedule type and a read action `preview_windows`. It is the same
service function as the API, so the numbers agree. Before it proposes a deployment, the assistant states the
counts and the next opening, and names the devices without a window. The approval shows the schedule in words ("in
each device's maintenance window, for up to 35 days") and the counts as of the proposal. The approval still pins
the package and the devices, not the window times: a policy can change after it, and section 2.2 then follows the
policy. `preview_windows` is registered as a read in the tool's schema, permission, verb and coverage lists. The
tool says "maintenance window of the device's Configuration Policy" and points to `manage_policy_feature_link`
when a device has none.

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

## 7. Two designs

**A. Each device's row waits, and the scheduler starts it (section 2).** The command is created when the window
opens.

**B. All commands are created at once and held until the window opens.** `services/commandClaimEligibility.ts` can
already hold a type of command when an agent asks for its work. A hold for `software_install` would ask at each
claim whether the device's window is open.

| | A | B |
|---|---|---|
| Storage | five columns and one index | nearly none; the opening time still has to be stored for display |
| Work while devices wait | one batch read per minute, whatever the devices do | a policy read per waiting device at every claim |
| Opening for a connected device | the scheduler pushes within a minute | nothing happens at the opening by itself; a wake-up has to be added |
| Package check, install variables, minimum agent version, destination rules | checked at the start, as for scheduled deployments | checked when the deployment is created, up to 35 days before the install |
| Delivery deadline | the end of the window, known at the start | 168 hours today; must become 35 days, and says nothing about the window |
| What a person sees | "Starts in its maintenance window" | "Queued", unless the display learns the hold |
| A fault in the rule | no install is sent | a hold that fails open sends installs outside a window |
| Other installs | not touched | every `software_install` command passes the new hold, also immediate ones |
| Size | larger: scheduler, status, reaper | smaller at first; the wake-up, the display and the refresh at delivery add up |
| Main risk | a place that reads "pending" as "on its way": status, reaper, cancel, retry (section 2.5; wave 1 comes first for this) | installs outside the window |

**Recommendation: A.** It decides everything at the moment of the install, touches no other install, and a fault in
it leaves a device waiting instead of installing at the wrong time.

---

## 8. Decisions for the owner

### D1. Devices without a window

| Option | For | Against |
|---|---|---|
| **a. They wait up to the limit (recommended)** | One rule for a device that never had a window and one that loses it for an hour; giving it a policy is enough to start it. | The deployment stays open for the sake of those devices. |
| b. They end at once: "No maintenance window" | The deployment ends sooner. | Each one needs a retry after the policy is set, and a device that loses its policy for a moment is lost. |
| c. They start at once | Nothing is left behind. | Installs in working hours on devices for which nobody chose a time. |

**Recommendation: a.** The review shows them before the start, and the page shows them while they wait.

### D2. How long a device waits

| Option | For | Against |
|---|---|---|
| **a. 35 days, fixed (recommended)** | Every monthly window opens at least once; nothing to choose or explain. | A device that misses its one monthly window may get no second one. |
| b. Chosen in the wizard, 1 to 90 days, 35 to begin with | Fits urgent and slow rollouts. | One more field that most people leave alone. |

**Recommendation: a.** The limit is stored per device, so b can be added later without a migration.

### D3. Does a window that suppresses patching open for deployments?

The Maintenance tab has a switch **Suppress patching**, off by default. With it on, patches are not installed during
the window. The settings example that the assistant follows has it on, so windows that the assistant made often have
it.

| Option | For | Against |
|---|---|---|
| **a. Yes, every window opens (recommended)** | A window is a window, as in the ruling; the person chose this time for the install and reads the note in the review. | Software is installed in a time in which the same policy keeps patches away. |
| b. No, such a window does not count | "No patches now" is read as "no installs now". | Many devices that have a window would show as having none, and their owners would have to change the policy first. |

**Recommendation: a.** The switch is about patches that Breeze installs by itself. A deployment is a person's choice
of this window. The other switches (alerts, automations, scripts) play no part either way.

---

## 9. Waves

Sizes: S is up to about 300 changed lines with tests, M up to about 800, L more.

| Wave | Content | Size | Migration | Permissions or tenancy |
|---|---|---|---|---|
| **1. Storage and readers** | The columns and the index. Status in JS and SQL (deployments and requests), counts, summary, filters, reaper, cancel, organization move and decommission know a waiting row. Nothing creates one yet. | M | yes: columns; the index in a file of its own, built without blocking writes | tenancy: the organization move ends waiting rows |
| **2. Scheduler** | The batch read of the open or next window; the step of section 2.2; start, deadline, return to waiting, end of the wait. | L | no | tenancy: a background job with system access; it checks each device's organization at the start |
| **3. API and assistant** | `policy_window`, the preview, retry, the tool, the approval text, the API docs. | M | no | permissions: the new preview route and tool action; the existing gates for create, cancel and retry |
| **4. Web** | The wizard, the list, the deployment page, the texts, the glossary row, product docs. The old picker goes. | M | no | no |
| **5. Several organizations** | `policy_window` for deployment requests, counts per organization in the preview and the wizard. | S | no | tenancy: one request over several organizations |

**Order.** Wave 1 must be on every running instance before wave 3 lets anyone create such a deployment: an
instance without wave 1 does not know a waiting row, and its reaper would end it. Waves 1 and 2 change nothing
that a person sees. Until wave 5, the wizard offers the new choice for one organization only.

**Tests that decide.**

- Two scheduler runs at the same time start each device once (real database).
- A cancel and a start at the same time: each device is either cancelled without a command, or its command is
  cancelled or already delivered.
- The status in JS and in SQL agree for every mix of waiting, sent, failed and completed rows.
- "Open now" in the batch read agrees with the one-device check, also around both clock changes, east and west of
  UTC. The next check is always later than now.
- A command that was refused at delivery ends its row; one that was only never delivered does not.
- An offline device gets no command after its window, waits again, and starts in the next one with a new attempt
  number.
- A device that moves to another organization while it waits gets no command.
- The preview counts only devices the caller may target.

## 10. Not part of this work

- A page or a list of windows. The owner ruled it out.
- Policy windows for patches, scripts or automations.
- A start at a set time **and** in the window ("not before Monday").
- Uninstalls. A deployment installs only.
- The end of the old windows.
