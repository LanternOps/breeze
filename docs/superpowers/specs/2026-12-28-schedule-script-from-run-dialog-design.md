---
title: Schedule a script from the dialog that runs it
status: approved (2026-12-28)
plan: docs/superpowers/plans/2026-12-28-schedule-script-from-run-dialog.md (stage 1)
date: 2026-12-28
issues: "#14941, #14970"
related: "#12433 (Jobs are retired into Flows), #13824 (several triggers per flow), #14682 (partner device groups in flows), #13116 (queued actions)"
---

# Schedule a script from the dialog that runs it

API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`, unless they start with `apps/`, `docs/` or `packages/`.
Facts about today were read in the code at `347c9de17c`; the files of stage 1 were read again at `0cc5d6cf27`. Nothing was run in a browser. A statement marked *assumed* was not
confirmed in code.

**The change in one paragraph.** Three stages, each complete and useful alone. **Stage 1:** the run dialogs get **Schedule…**,
which opens the flow editor already filled in. It needs no server change. **Stage 2:** a flow can start **once**, at a chosen
time, and afterwards says how that went. **Stage 3:** the script, the device and the device group show what is scheduled for
them, with **Stop**. A schedule is always a normal flow. There is no new table and no migration, with one limit that was
measured (section 6.2).

**Maker:** the person who enabled the flow; its runs use that person's rights. **Version:** what is published when a flow is
enabled (`flow_versions`); it never changes. **Device limit:** the most devices one run may take without asking (`maxTargets`).

## 1. What a technician wants

1. **Every Sunday.** Twelve servers are ticked in the Devices list. A cleanup script should run on them each week.
2. **The whole group, whoever is in it.** A check should run each morning on the group "Reception PCs", also on the PC that
   joins next month.
3. **Tonight, not now.** A fix restarts a service. The technician has the device open at 14:00 and wants the script to run at
   22:00 at the customer's site, once.
4. **What is planned here?** A colleague sees a script that ran at 02:00 and wants to know what started it, when it runs next,
   and how to stop it.
5. **Not this week.** The technician stops the schedule and starts it again later.

Stage 1 answers 1, 2 and 5, stage 2 answers 3, stage 3 answers 4.

## 2. What exists today

### 2.1 Where a script is run

| Start | Code |
|---|---|
| Device record | `components/devices/useDeviceRecordActions.tsx`, `ScriptPickerModal.tsx` |
| Devices list, organization devices, devices of an application | `components/devices/useScriptRun.tsx`: picker, then a question |
| Device groups page | `components/devices/GroupScriptRun.tsx`: count from the server, picker, question |
| Scripts list, script editor, script runs, "Run again" | `components/scripts/ScriptExecutionModal.tsx`: devices or groups |

*Verified:* none has a choice of time. Scenario S8 in `docs/agents/ui-coherence.md` records this as a fail; rule 8 there allows
a hand-off "with the action and the target filled in". In the picker, a script without parameters starts as soon as its row is
clicked.

### 2.2 Flows

*Verified:*

- `editorState.ts:newFlowValues` already starts a new flow with a schedule (02:00 each day) and one script action
  (`components/flows/editor/`). `FlowEditorPage.tsx` saves, and with **Save and enable** opens the enable step on the same page.
  It has no way to be opened with values.
- A document holds up to five triggers, three of them schedules. A schedule is a cron rule with a time zone. There is no trigger
  for one point in time.
- `jobs/flowScheduleTick.ts` looks once a minute. A start missed by less than 24 hours is made up, only the latest.
- The script step (`services/flows/builtins/runScriptOnTargets.ts`) works out its devices on every run.
- A script step waits for an approval on each run, unless the maker approves it in advance with a device limit. The approval in
  advance counts for scheduled starts and for starts by hand (`services/flows/fleetPreApproval.ts`).
- `GET /flows` filters by organization and status and ignores any other key (`routes/flows.ts:listQuerySchema`).
- `/automations` leads to `/flows` when flows are on, else to `/jobs` (`AutomationsRedirect.tsx`).

## 3. Three ways

| | **A. Hand off to the editor** | B. Schedule form inside the run dialog | C. A table of scheduled scripts |
|---|---|---|---|
| What the person sees | the editor, filled in; two more clicks | a time choice and one question in the dialog | the same as B |
| Work | about 1,900 lines, web only | about 3,000 lines more than A, with a save-and-enable address | B, plus a table, a worker, approvals, history |
| What it breaks | the person leaves the page | the form, its checks and its errors exist twice, here and in the editor | two kinds of schedule, while Jobs are being removed to get to one |

**Recommendation: A, as stage 1.** It gives a weekly schedule from the dialog with parts that exist. "Once" and the list of what
is scheduled do not depend on where the form stands, so they follow as stages 2 and 3. C is not justified: a flow already has
the approvals, the limits and the history. **B is for later:** it is worth it when people often open the editor from
**Schedule…** and leave without enabling.

## 4. Stage 1: Schedule… opens the editor, filled in

### 4.1 In the run dialogs

- **`ScriptPickerModal`:** each script row gets a second button, **Schedule…**. A click on the row still runs. A script with
  parameters opens the parameter step first; there **Schedule…** stands next to the run button.
- **`ScriptExecutionModal`:** **Schedule…** stands next to the run button, for devices and for groups.

A chosen signed-in session belongs to a run now and does not travel. "As the signed-in user" does.

**When it is not possible**, the button is disabled and says why. It is absent when flows are off on the server.

| Situation | Text |
|---|---|
| no `automations:write` | "Scheduling needs the permission to change automations." |
| devices or groups of several organizations | "A schedule belongs to one organization. Choose devices of one organization, or a partner-wide device group." |
| a partner-wide group, and the person does not manage partner-wide items | "Only people who manage partner-wide items can schedule on this group." |
| a partner-wide group and a script of one organization | "A partner-wide schedule takes only partner-wide and built-in scripts." |
| the script would run elevated | "A schedule cannot run a script elevated. Choose another identity." |

### 4.2 How the choice travels

`lib/selectionHandoff.ts` does this for software: the selection waits in `sessionStorage`, and the address carries only a short
key. Its reader deletes the entry at once, so a reload loses it. Stage 1 adds `lib/flowPrefill.ts` with the same storage and
key, and other reading rules:

- The address is `/flows/new#from=@<key>`. It has the same length for one device and for 200.
- The entry holds the owner (organization or partner), the script, parameters, identity, the ids and names of the devices or
  groups, and the address the person came from. Secret parameters are never typed in a run dialog; the server fills them in, so
  none is stored.
- **Reading keeps the entry.** The editor writes each change back to it, so a reload shows the form as it was left.
- **Back** returns to the page. The Devices list ticks the same devices again from the entry; its own address got the key before
  the person left. The dialog does not open again. **Forward** shows the editor as it was left.
- The editor's tabs write the whole hash today (`openTab`). They must keep `from`, with `lib/hashParams.ts`.
- The entry is deleted when the draft is saved, when another person signs in, and after 24 hours. Saving changes the address to
  `/flows/:id/edit`, as today.
- If the browser refuses to store it, the dialog stays open and says so. If the key is unknown, the editor opens empty with "The
  choice from the run dialog is no longer here."

One trap: the editor takes its organization from the header and empties the target when the organization changes
(`forOrganization`). The hand-off must set owner and target together, before that comparison starts.

### 4.3 What the person sees first

The editor, with everything filled in, and one notice at the top:

> Filled in from the run dialog: **Clean temp files** on **12 devices**. Choose when it runs, then **Save and enable**.
> Nothing runs before that.

- The focus is on the time. It starts at 02:00 each day, as for every new flow; every week is one choice in the same field.
- **Name:** "`<script>` on `<device, group or number of devices>`".
- **Time zone:** the site's when all devices are at one site, else the browser's, as today. `GET /orgs/sites` already answers
  with it.
- **Offline devices:** wait, as for every new flow. The field stands next to the script.
- The enable step stays as it is: approval in advance is not ticked. The notice adds: "In the last step, approve the script in
  advance, or every run waits for someone to approve it." See decision 2.

After **Enable** the flow's page opens, as today. **Without the right:** the button is disabled as in 4.1. Someone who opens
such an address anyway sees the form without Save, as `/flows/new` does today. A refusal in the enable step keeps the saved
draft and shows the reason, as today.

### 4.4 Groups: one preview

`GroupScriptRun` shows the server's count (`POST /scripts/group-target/preview`). `ScriptExecutionModal` counts in the browser.
Stage 1 moves the second onto the first through one shared hook, for a run now and for **Schedule…**. The owner comes from the
group. The two limits differ, and the dialog says so where it matters:

| | Run now | A run of a flow |
|---|---|---|
| Counted | all devices of all chosen groups together | each organization on its own |
| Most | 500 | 500 in each organization, or the device limit when that is lower |
| Above it | refused before it starts | nothing runs in that organization |

So a partner-wide group of 1,200 devices in four organizations cannot run now, but can be scheduled. The preview leaves the
numbers per organization out above 500 in total. In stage 1 the button then stays on, with "The limit of 500 counts for each
organization when it runs." Stage 2 adds the owner, the time zone and the numbers per organization to the preview's answer.

## 5. Stage 2: once, and how it ended

### 5.1 The trigger

```json
{ "id": "…", "kind": "once", "at": "2027-01-14T22:00", "timezone": "Europe/Paris" }
```

Version 2 documents only. `at` is the local time in `timezone`. It counts as one of the three schedules. Configuration policies
share the list rules (`packages/shared/src/validators/automationTriggers.ts`) and refuse it. The editor's schedule field gets
**Once**, with date, time and zone; **Schedule…** then opens with that choice in view. A time in the past is refused at the
field and by enable: "Choose a time that is still to come." A time that the clock skips in spring starts at the next minute that
exists; one that happens twice in autumn starts the first time. For a flow with only "once" triggers the editor sets the quiet
period to 0, so a run by hand shortly before does not swallow the start.

### 5.2 A start belongs to its version

Today the tick reads a version and then asks `createFlowRun` for a run of the flow. That call takes whatever version is enabled
at that moment. A flow that is stopped, edited and enabled in between would run its new content at the old time. Manual, webhook
and tool starts already pass the version they were checked against (`expectedPublicationSeq`). "Once" starts do the same, and
the version is part of the key that keeps a start from happening twice. When the version is no longer the enabled one, nothing
runs; the new version waits for its own time. Stopping the flow already cancels a run that is still queued.

### 5.3 How it ended

The tick's bookmark (`schedule_last_occurrence_key`) says only that the tick has dealt with a start. It also moves on when the
organization is suspended or the start was refused. So the bookmark decides **whether** the flow is over, and the runs of that
version decide **how**. A run started by hand does not count.

| Shown | When |
|---|---|
| **Ran** | the start has a run in that version, and the script was sent to every device or waits for it |
| **Ran in part** | the run failed, was cancelled or expired, or left devices out; for a partner-wide flow also when that is so in one organization |
| **Refused** | no run, and the flow holds a refusal (a limit of runs) from the start time or later |
| **Missed** | no run and no refusal: the server was off for 24 hours, or the organization was suspended |
| **Stopped before it ran** | the bookmark does not hold the start |

A refused start leaves no run, so **Refused** cannot come from the runs. It comes from `last_admission_refusal_at` and its code,
which the flow already stores, at most once a minute; a refusal less than a minute before the start therefore counts too. The
flow no longer starts anything then, so the value stays.

**When it is over:** all triggers are "once", the bookmark holds each start (the tick also enters one that is more than 24 hours
late), and no run of that version is open. The tick then disables the flow in one conditional update. That clears the enabled version and the reason for a pause, as **Disable** does.
The versions, the runs, the bookmark and the refusal stay, because the result is read from them. The approval in advance ends
with the version. To use the flow again, a person sets a new time and enables it.

A paused flow is not ended. It says "Its time passed while it was paused", and enabling asks for a new time. **Run now** on a
waiting "once" flow is an extra run and does not use up the start. The question before it says "This is an extra run. The
planned start on 14 January, 22:00 stays." See decision 5.

### 5.4 Who started a run

A script run that a flow started shows only "Flow" on the device, and nothing on the script's page. The only trace of the flow
is in the run's step ledger, whose contents are cleared after 90 days (the default). Stage 2 makes the dispatch write the flow
run into columns that exist on `script_executions`: `trigger_kind` `automation`, `trigger_ref_id` the flow run, `trigger_key`
`flow:<flow id>`. The check on that column already allows this value. Stage 3 reads it. Runs from before stage 2 keep saying
"Flow".

### 5.5 Two releases, and a step back

A reader that does not know a kind gets `undefined` from `flowTriggerViews`, and `TriggerSummary.tsx` and `FlowEnableDialog.tsx`
fail on it. So the readers ship **one release before** the first writer: stage 1 contains the part that shows an unknown kind as
"A start this version does not know". One release for both is not enough, because an open page or a server stepped back by one
version would meet a stored "once" flow.

After a step back to a release with that part, a stored "once" flow:

- is listed, can be opened and can be stopped; the editor shows it read-only on the Document tab;
- does not start. If the flow also has a cron rule, that does not start either, because the whole document is refused;
- after the next update starts if its time was less than 24 hours ago, else reads **Missed**.

## 6. Stage 3: what is scheduled here

### 6.1 The list

One shared part, **Scheduled**: name, rule in words, next start, last run, state, and a menu with **Open**, **Edit** and
**Stop**. It is closed to one line at first: "3 schedules, 1 paused, next Sunday 22:00". It is absent without
`automations:read`, when there are none, and when the server does not know the address (6.2).

| Page | Lists |
|---|---|
| `/scripts/:id/executions`, above the runs | flows that run this script |
| device record, **Scripts** tab, above the runs | flows that name the device, a group it is in, or all devices of its organization |
| Device groups page, **Schedules** in the group's menu, and the delete question | flows that name the group |

- Flows that choose devices by a filter are not matched to a device; the list says so below its rows.
- **Stop** is the existing **Disable** with its question. It adds: "Scripts already sent to devices, or waiting for offline
  devices, still run." **Edit** is the existing editor. Starting again is **Enable**.
- **Last run** says "sent to 11 of 12, 1 offline" and links to the run. It never says that the script succeeded.
- **The runs below** show the flow's name as a link where they said "Flow". The page's run ids are looked up in one read, from
  `trigger_ref_id` to the flow run and the name in that run's version. A person who may not read the flow, or a deleted flow,
  leaves the word "Flow".

### 6.2 The lookup

**A new address, `GET /flows/scheduled`**, with exactly one of `scriptId`, `deviceId`, `groupId`, and `orgId`. An older API
takes `scheduled` for a flow id and answers 400, so the web shows nothing instead of other flows. The answer also repeats what
it was asked for, and the web offers **Stop** only when that matches. Permission: as `GET /flows`.

- **One condition** finds the matching flows. The count, the number paused, the earliest next start and the page all come from
  it. Next starts are worked out in code; above 500 matches the line gives the number without a next start.
- **Which content counts:** for an enabled or paused flow the published version, for a draft or disabled one its document. A
  paused flow edited since then is listed by what is published and says "Changed, not enabled yet".
- **The last run** of the flows on the page is read in one query, on the index over flow and time (measured for 50 flows: one index step each).
- **What is reused:** `fleetBuiltinReferences` (`services/flows/validateBuiltins.ts`) knows every place where a step names a
  script, group or device. A contract test holds the database condition to it. From `services/groupConsumers.ts` come the rule
  for which flows a person may see named and the count of the others. Its own search looks for the id in the document's text;
  its flow branch moves to the new condition.

**Measured** on a local database with all migrations, 100,000 flows and 180,000 versions:

| Lookup | What was read |
|---|---|
| for one organization and its partner's flows (script, device or group) | only the flows of those two owners, through indexes that exist |
| without an organization, by text or by structure | every published version |
| without an organization, with an index on the document's steps | still every published version: the index was not used |

So **no migration** holds for a lookup in one organization. A device always has one. A script or a partner-wide group seen with
**All organizations** in the header does not, and the part then says "Choose an organization to see its schedules". Showing all
organizations at once needs a small table of references, filled when a flow is enabled. In the same measurement it read only the
matches. That table is **later**, worth it when people ask for that view.

## 7. For all stages

### 7.1 What happens when

| Case | Behaviour |
|---|---|
| A device is offline | waits up to the normal delivery time, or is skipped, as chosen. A skipped device makes the run read failed |
| A device joins or leaves the group | it is in, or not in, the next run. A script already waiting for it still runs |
| The rule of a dynamic group, or the script, is edited | with approval in advance: nothing runs and the flow pauses until someone enables it again. Otherwise the approver sees the new content |
| The group grows past the device limit | nothing runs and the flow pauses. For a partner-wide group: nothing runs in that organization, others may have run, the flow pauses for all |
| The group is deleted, or grows past 500 devices in an organization | nothing runs, the run fails with the reason, the flow stays on and fails again next time |
| **One device of a fixed list moved to another organization or no longer exists** | **the step is refused as a whole: no device gets the script. The flow stays on and fails each time, until someone takes the device out of the list and enables it again** |
| A device changes organization while an approval is awaited | the approved list no longer holds; nothing runs and the flow pauses |
| The script needs an approval for each run | the run waits, with its devices fixed at that moment, 24 hours by default, then ends |
| A device is in a maintenance window that suppresses scripts | skipped for this run, not made up later |
| The maker loses a needed permission or leaves | the next run starts nothing and the flow pauses. A colleague who has the permission can enable it and becomes the maker |

**What a run promises.** A run is complete when the script was **sent** to its devices or waits for them. Its numbers count sent
scripts, not results. Whether a script succeeded is in the script runs of each device, and every text about a flow run keeps to
that. Because one moved device stops a fixed list, the notice in 4.3 adds for more than one device: "If one of these devices
moves to another organization, nothing runs until you change the list. A device group follows changes."

### 7.2 Addresses, API, database, agents

- **Addresses.** None goes away: `/flows` and the pages under it, `/jobs`, `/scripts/:id/executions`, `/devices/:id#scripts`
  with its views and run ids (`lib/deviceScriptsLink.ts`). `/automations` keeps leading to `/flows` or `/jobs`; only
  `/flows/new` learns `#from`.
- **API.** Stage 1: nothing. Stage 2: the trigger; `ended` and `nextRunAt` on `GET /flows/:id`; three fields on the group
  preview. Stage 3: `GET /flows/scheduled`; `startedByFlow` on the two lists of script runs. Permissions and MFA stay as they
  are. No role or setting is added.
- **Database.** No table, no migration. A "once" run is stored with the trigger kind `schedule`.
- **Agents.** No change, for any version: a scheduled start sends the same command as a run from the dialog.
- **What goes away.** Building a flow by hand to repeat a script; the browser's own group count in `ScriptExecutionModal`; the
  text search for flows in `groupConsumers.ts`. No page, address or button is removed, so no redirect is needed.

## 8. Parts, tests and walks

The plan cuts stage 1 (1a to 1e) into ten waves and is the one to follow for its files.

Each part is one PR of at most about 800 changed lines, tests included. A file has one owner within a stage. Parts with the same
order can be built at the same time. Line counts are estimates.

| Order | Part | Files it owns | Lines |
|---|---|---|---|
| | **Stage 1** | | **1,900** |
| 1 | **1a. The hand-off and the editor** | new `lib/flowPrefill.ts`; `components/flows/editor/FlowEditorPage.tsx`, `editorState.ts`; `hooks/useNewRecordOrg.ts`; new `components/scripts/schedule/ScheduleButton.tsx`; new `locales/*/scriptSchedule.json` (all strings of stage 1) | 700 |
| 1 | **1b. Unknown start kinds are tolerated** | `packages/shared/src/validators/flows.ts`, `components/flows/TriggerSummary.tsx`, `FlowEnableDialog.tsx`, `locales/*/flows.json` | 200 |
| 2 | **1c. Device record, device lists, groups** | `components/devices/ScriptPickerModal.tsx`, `useScriptRun.tsx`, `useListDeviceActions.tsx`, `useDeviceRecordActions.tsx`, `GroupScriptRun.tsx`, `DeviceGroupsPage.tsx`, `components/software/ApplicationDevicesDrawer.tsx`; ticks on Back: `components/shared/list/useListSelection.ts`, `ObjectList.tsx`, `components/devices/list/DeviceListView.tsx`, `DevicesPage.tsx` | 550 |
| 2 | **1d. Scripts pages, one preview** | `components/scripts/ScriptExecutionModal.tsx`, `GroupTargetPicker.tsx` (where the browser counts today), `lib/scriptRunGroupPreview.ts` | 350 |
| 3 | **1e. End to end** | one Playwright test; S8 in `docs/agents/ui-coherence.md` becomes a pass | 100 |
| | **Stage 2**, one release after 1b | | **2,500** |
| 1 | **2a. The "once" kind** | `packages/shared/src/validators/flows.ts`, `automationTriggers.ts`, `flows/form/*`, new `utils/flowNextStart.ts`; `services/flows/triggerIds.ts`, `services/flowValidator.ts`, `services/aiToolsFlows.ts` | 650 |
| 1 | **2b. Dispatch names its flow run** | `services/scriptFleetDispatch.ts` | 150 |
| 2 | **2c. The tick, the version, the end** | `jobs/flowScheduleTick.ts`, `services/flows/runService.ts`, `definitionSql.ts`, `scheduleCursor.ts`, `versions.ts`, `service.ts`, new `finishOnce.ts` and `onceOutcome.ts` | 800 |
| 2 | **2d. The preview's owner, zone and numbers** | `services/scriptRunGroupPreview.ts`, its shared type, `lib/scriptRunGroupPreview.ts` | 250 |
| 3 | **2e. Editor and flow page** | `components/configurationPolicies/featureTabs/AutomationTriggerList.tsx`, `components/flows/flowRecordHeader.tsx`, `FlowRunDialog.tsx`, `TriggerSummary.tsx`, `locales/*/flows.json`; one Playwright test | 650 |
| | **Stage 3** | | **2,100** |
| 1 | **3a. The lookup** | `routes/flows.ts`, new `services/flows/flowReferences.ts` and `scheduledFlows.ts`, `services/groupConsumers.ts` | 750 |
| 1 | **3b. The flow's name on script runs** | `routes/scripts.ts`, `routes/devices/scripts.ts`, new `services/scriptRunFlow.ts` | 300 |
| 2 | **3c. Scheduled on script and device** | new `components/scripts/schedule/ScheduledFlows.tsx`, `ScriptExecutionsPage.tsx`, `ExecutionHistory.tsx`, `components/devices/DeviceScriptHistory.tsx`, `components/flows/FlowDisableDialog.tsx`, `locales/*/scriptSchedule.json` | 650 |
| 3 | **3d. Device groups, end to end** | `components/devices/DeviceGroupsPage.tsx`, `DeviceGroupMenu.tsx`; one Playwright test | 400 |

2a and 2c go into one release; without 2c the server refuses to enable a "once" flow.

| Part | Tests | Browser walk |
|---|---|---|
| 1a | 200 devices; reload before and after an edit; the Document tab keeps the key; unknown key; another person; storage refused; the header shows another organization and the target stays | open a stored choice, reload, save and enable |
| 1b | an invented kind renders in the list, on the flow page and in the enable step | none |
| 1c | a row click still sends what it sends today; each disabled reason; a partner-wide group makes a partner flow | tick three devices, schedule weekly, press Back: three ticks |
| 1d | both dialogs show the same count; more than 500 in total, below 500 in each organization | Scripts list, group, **Schedule…** |
| 1e | S8 from the Devices list to the enabled flow | S8 |
| 2a | accepted in a flow, refused in a configuration policy; counts toward three; form to document and back; both clock changes | none |
| 2b | the three columns are written; a second attempt sends nothing twice | none |
| 2c | starts once; late by 23 and by 25 hours; stop, edit and enable between read and start runs nothing early; every row of 5.3, for one and for two organizations; Run now changes none of them; the end waits for an open run; a flow that also has a cron rule never ends | a flow two minutes ahead runs, then reads **Ran** |
| 2d | numbers per organization above 500; older answer without the fields | none |
| 2e | "once" is edited and saved unchanged; each result has its text | schedule once from a device, then **Run now**: the planned start stays |
| 3a | each kind of reference against `fleetBuiltinReferences`; count, paused, earliest start and page agree; published against edited; one key only (integration suite) | none |
| 3b | name from the version that ran; deleted flow; person without the right; a run from before stage 2 | none |
| 3c | 400 from an older server hides the part; an answer for something else offers no **Stop**; failed read with retry; All organizations | find a weekly flow on the script and the device, stop it there |
| 3d | the delete question names the flows | schedule on a group, add a device, see it in the next run |

## 9. Decisions

Taken by the owner on 2026-12-28.

1. **No role changes now.** The two built-in technician roles have `scripts:execute` but not `automations:write`, so on a new
   installation they see the button disabled with the reason. An administrator can add the permission to a role of their own.
2. **The approval in advance is not ticked** for a flow that comes from a run dialog, because it also covers starts by hand. The
   enable step stays as it is, and the notice in the editor explains it.
3. **Stage 1 is enough for version 1.0.** Stages 2 and 3 follow after it.
4. **Offline devices wait in stage 1,** as for every new flow. Because a laptop that was away for a week can then get several
   copies of a daily script, stage 2 preselects "skip" for a daily rule.
5. **"Run now" on a "once" flow does not use up its start.** It is an extra run, and the question before it says so.
6. **A "once" flow stays in the list with its result** afterwards, so that its run can be found.

## 10. Not in this spec

A selection of several organizations (one flow for each would leave several to change and stop); a start in each device's own
time zone or maintenance window; the fleet fix dialog; schedules for other actions (software, reboot); joining the two run
dialogs; a new notice when a run fails (the editor can add one today).
