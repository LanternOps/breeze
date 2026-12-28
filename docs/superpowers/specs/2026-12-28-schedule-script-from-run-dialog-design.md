---
title: Run a script now, once later, or on a schedule, from the dialog that runs it
status: draft, waiting for the owner's answers (section 8)
date: 2026-12-28
issues: "#14941, #14970"
related: "#12433 (Jobs are retired into Flows), #13824 (several triggers per flow), #14682 (partner device groups in flows), #13116 (queued actions)"
---

# Run a script now, once later, or on a schedule, from the dialog that runs it

API paths are relative to `apps/api/src/`, web paths to `apps/web/src/`, unless they start with `apps/`, `docs/`
or `packages/`. Facts about today were read in the code at `56ea2f8bf7`. Nothing was run in a browser. A
statement marked *assumed* was not confirmed in code.

**The change in one paragraph.** The run dialogs get one new choice, **When**: **Now**, **Once, at a time** or
**On a schedule**. **Now** works as it does today. The other two make a normal flow with one script step and
switch it on, without leaving the page. The flow is listed on the script, the device and the device group it was
made from, and in Automations, where it is changed and stopped. There is no new table and no migration.

| Word | Meaning |
|---|---|
| **schedule** | in this document, a flow made from a run dialog: one time rule, one script step |
| **maker** | the person who switched the flow on; its runs use that person's rights |
| **device limit** | the most devices one run may take without asking (`maxTargets`) |

## 1. What a technician wants

1. **Tonight, not now.** A fix restarts a service. The technician has the device open at 14:00 and wants the
   script to run at 22:00 at the customer's site, once.
2. **Every Sunday.** Twelve servers are ticked in the Devices list. A cleanup script should run on them every week.
3. **The whole group, whoever is in it.** A check should run each morning on the group "Reception PCs", also on
   the PC that joins next month.
4. **What is planned here?** A colleague opens a device, sees a script that ran at 02:00, and wants to know what
   started it, when it runs next, and how to stop it.
5. **Not this week.** The customer has an event. The technician stops the schedule and starts it again later.

## 2. What exists today

### 2.1 Where a script is run

| Start | Code | Can choose |
|---|---|---|
| Device record | `components/devices/useDeviceRecordActions.tsx`, `ScriptPickerModal.tsx` | script, identity, parameters, session |
| Devices list, organization devices, devices of an application | `components/devices/useScriptRun.tsx`: picker, then a question with the number of devices | script, identity, parameters |
| Device groups page | `components/devices/GroupScriptRun.tsx`: count from the server, picker, question | the same, on groups |
| Scripts list, script editor, script runs, "Run again" on a device | `components/scripts/ScriptExecutionModal.tsx` | devices or groups, identity, parameters |
| Fleet fix | `components/fleet/FixPickerModal.tsx` uses the same picker | not part of this spec |

*Verified:*

- None of them has a choice of time. Scenario S8 in `docs/agents/ui-coherence.md` records this as a fail. Rule 8
  there asks for the choice, and allows a hand-off to the feature that owns the schedule.
- All send `POST /scripts/:id/execute`. A run on groups first reads `POST /scripts/group-target/preview`.
- A script without parameters starts as soon as its row in the picker is clicked. On the device record nothing
  is asked after that.
- Runs are listed on `/scripts/:id/executions` and on the device's **Scripts** tab (`DeviceScriptHistory.tsx`).

### 2.2 What can already run a script on a schedule

A **flow** (`db/schema/flows.ts`, pages `/flows`, `/flows/new`, `/flows/:id`, `/flows/:id/edit`). *Verified:*

- It belongs to one organization or to the partner. Its document holds up to five triggers, at most three of them
  schedules (`packages/shared/src/validators/flows.ts`). A schedule is a cron rule with a time zone. **There is no
  trigger for one point in time.**
- `compileFlowForm` (`packages/shared/src/flows/form/compile.ts`) already builds a document with a schedule and a
  script step from plain values.
- Making one takes two steps: save a draft, then **Enable**, with MFA (`routes/flows.ts`). An enabled flow is
  read-only until it is disabled.
- `jobs/flowScheduleTick.ts` looks once a minute. A start missed by less than 24 hours is made up, only the latest
  one. Older ones are not.
- The script step (`services/flows/builtins/runScriptOnTargets.ts`) reads its devices anew on every run, at most
  500. Its results are normal script runs, so they show in the script and device history.
- A script step needs an approval for each run, unless the person who enables the flow approves it in advance with
  a device limit. The approval in advance holds the script's content, parameters, identity and offline choice, the
  target, and the rule of a dynamic group (`services/flows/fleetPreApproval.ts`). A change to one of them stops
  the next run and pauses the flow, with a reason and an in-app notice.
- `GET /flows` filters by organization and status. It cannot answer "which flows run this script" or "when next".
- **Jobs** (`/jobs`, table `automations`) can also run a script on a cron rule. They are being retired into flows.

### 2.3 Time zones and maintenance windows

- *Verified:* a site has a time zone, and so has the partner (`db/schema/orgs.ts`). An organization can have one
  in its settings; the order site, organization, partner is in `services/featureConfigResolver.ts`. The flow
  editor starts with the browser's zone.
- *Verified:* a maintenance window that suppresses scripts applies to every run of a script, also from a flow. The
  device is recorded as skipped, not as failed (`services/scriptFleetDispatch.ts`).

## 3. Three ways

| | A. Hand off to the editor | **B. Make the flow in the dialog** | C. A table of scheduled scripts |
|---|---|---|---|
| What the person sees | **Schedule...** opens `/flows/new` with script and devices filled in | two more choices in the same dialog, then one question | the same as B |
| Work | about 900 lines | about 6,400 lines in ten parts, tests included | B, plus a table, a worker, approvals, history and pages |
| Database | none | none | new tenant table, with export, merge and delete rules |
| What it breaks | the person leaves the page and the selection, meets steps, triggers and drafts, and must find **Enable** on a third page | nothing that exists; the flow document gains one trigger kind | there would be two kinds of schedule, in two lists, while Jobs are being removed to get to one |
| "Once" | not possible without the new trigger kind | the new trigger kind | own column |

**Recommendation: B.** It meets the five situations on the page where they start, and leaves one kind of schedule
in the product. The editor stays the place for everything more: several steps, alerts, notices. A is kept as a
link inside B (**More options in the editor**) for a person who needs that. C is not justified: everything it
would store fits in a flow, and the flow engine already has the approvals, the limits and the history.

## 4. The design

### 4.1 The When choice

One shared control, used by both run dialogs:

- **Now** (always preselected). No other field. Every click, question and message of today stays the same.
- **Once, at a time.** Date, time, time zone.
- **On a schedule.** Every day, every week (one or more days) or every month (day 1 to 28), a time, a time zone.
  **Custom** takes a cron rule. Below it one sentence says the rule in words, and the next three starts.

In `ScriptPickerModal` the control stands under the search field, next to **Run as**, and again on the parameter
step with the same value. It comes before the script for the same reason as **Run as**: a click on a script
without parameters ends the picker. With **Once** or **On a schedule** that click leads to the question in 4.2 and
starts nothing. The hint above the list then reads "Choose the script to schedule". In `ScriptExecutionModal` it
stands above the buttons, and the button reads **Review schedule** instead of the run label.

Rules:

- **Time zone.** Filled in from the site when all chosen devices are at one site, else from the organization, else
  from the partner. For devices of several sites a line says: "One time for all devices. Sites in other time zones
  start at the same moment, not at the same local time." The person can change the zone.
- **A time in the past** is refused at the field.
- **Clock changes.** A time that happens twice in autumn starts the first time. A time that the clock skips in
  spring: **Once** starts at the next minute that exists; a repeating schedule passes over that day, as every flow
  does today. The three next starts are worked out with the rules of the scheduler, so they show the gap.
- **Session.** The choice of a signed-in session belongs to **Now**. With another choice it is hidden, and "as the
  signed-in user" means whoever is signed in when the script starts.
- **Offline devices.** **Wait until the device is online** (up to the normal delivery time, 7 days unless the
  server is set otherwise) or **Skip this time**. Preselected: wait for once, weekly and monthly; skip for daily
  and custom, so that a laptop that was away for a week does not get seven copies.

**When the choice is not available**, both options are disabled and say why in place:

| Situation | Text |
|---|---|
| no `automations:write` | "Scheduling needs the permission to change automations." |
| access limited to some sites | "Your access is limited to some sites. Someone with access to the whole organization can schedule this." |
| devices or groups of several organizations | "A schedule belongs to one organization. Choose devices of one organization, or a partner-wide device group." |
| a partner-wide group, without the right to manage partner-wide items | "Only people who manage partner-wide items can schedule on this group." |
| flows are switched off on the server | the control is not shown at all |

Two kinds of script are disabled in the list, with the reason on the row, while **When** is not **Now**: one saved
to run elevated, until another identity is chosen (needs `scripts:write`, as today); and a script of one
organization when the target is a partner-wide group, because a partner-wide flow takes only partner-wide and
built-in scripts. A group above 500 devices is refused before the list opens, as it is for a run now.

### 4.2 The question before it is made

One step, in the shared `Dialog`, for every start point:

- **Name**, filled in as "`<script>` on `<device or group>`". It can be changed.
- The script, the devices or groups, the organization, the time rule in words and the first start.
- **For a group:** "Runs on the devices that are in the group at that time. Now: 14 devices."
- **Approval**, two options:
  - **Run without asking each time.** Preselected when it is possible. For groups it shows **At most N devices per
    run**, filled in with the count of now plus a quarter, at least 10 more, at most 500. For a list of devices the
    limit is their number and is not shown. For a partner-wide group the limit counts per organization, is filled
    in from the largest one, and the text adds: "If one organization goes over it, the schedule pauses for all."
  - **Ask for approval each time.** When the first option is not possible, this one is selected and the reason
    stands under the other, in the words the enable dialog uses today (`flows:enable.notEligible.*`).
- Buttons **Cancel**, **More options in the editor**, and **Schedule**.

**Schedule** goes through `runAction`. The dialog closes on success, and the message reads "Scheduled. First start:
Sunday 22:00 (Europe/Paris)" with the link **Open**. When the server refuses, the dialog stays open with
everything filled in and the reason in it, and nothing is left behind.

**More options in the editor** saves the same values as a draft and opens `/flows/:id/edit`. The person sees "Saved
as a draft. It does not run until you enable it."

### 4.3 Finding, changing and stopping it

One shared part, **Scheduled**, shows a short list: name, time rule in words, next start, last run, state, and a
menu with **Open**, **Edit** and **Stop**. The last run is told in devices ("11 of 12, 1 offline") and links to it,
so a schedule that fails every time is seen although it stays on. A paused or stopped one has no next start. The
part is collapsed to one line ("2 schedules, next Sunday 22:00"). It is absent when there are none or the person
has no `automations:read`.

| Page | Where | What it lists |
|---|---|---|
| `/scripts/:id/executions` | above the runs | flows that run this script |
| device record, **Scripts** tab | above the runs | flows that name the device, a group it is in, or all devices of its organization |
| Device groups page | the card of the group, as **Schedules** in its menu; also in the delete question, next to the reports that use the group | flows that target the group |
| `/flows` | new column **Next start**; no other change | all flows |
| `/flows/:id` | the header says "Next start" | |

A flow can name a group in a target, in a filter or in the older condition list; the lookup reads all three. Flows
that choose devices by a filter are not matched to a device. The list on the device says so below its rows.

- **Stop** is the existing **Disable** with its question. The question adds: "Scripts already sent to devices, or
  waiting for offline devices, still run."
- **Change** is the existing editor: **Disable and edit**, save, **Enable**. The editor learns the new "Once"
  trigger. It gets no other new field.
- **Start again** after a stop is **Enable** on the flow.

### 4.4 A flow that runs once

The flow document gets one more kind of trigger, in version 2 documents only:

```json
{ "kind": "once", "at": "2027-01-14T22:00", "timezone": "Europe/Paris" }
```

`at` is the local time at `timezone`. It counts as a schedule for the limit of three. Configuration policies share
the list rules (`packages/shared/src/validators/automationTriggers.ts`) and do not accept it.

- The tick treats it as a schedule with one start: the same 24 hours for a late start, the same key that keeps a
  start from happening twice. The run is recorded with the existing trigger kind `schedule`.
- **Afterwards** the tick disables the flow when all its triggers are "once", each start is dealt with, and no run
  is open. A start is dealt with when the flow's cursor (`flows.schedule_last_occurrence_key`) holds it, or when it
  is more than 24 hours late; the tick then writes it to the cursor as missed. A start that is still being tried
  again is not dealt with. The check and the change are one conditional update.
- The API works out the end from the cursor: **Finished**, **Finished without a run** (missed), or plain
  **Disabled** for a flow that a person stopped before its time. Nothing new is stored in a column.
- Enabling a flow whose triggers are all in the past is refused as invalid: "Choose a time that is still to come."

### 4.5 What happens when

| Case | Behaviour | New? |
|---|---|---|
| A device is offline at the start | waits or is skipped, as chosen. A skipped device makes the run read failed, as in every flow today; **Scheduled** therefore says how many were offline | list only |
| A device joins the group | it is in the next run | no |
| A device leaves the group, or a dynamic group no longer matches it | it is not in the next run; a script already waiting for it still runs | no |
| The rule of a dynamic group is edited | with approval in advance: the next run starts nothing, the flow pauses with the reason; otherwise the approver sees the new devices | no |
| The group grows past the device limit | nothing runs and the flow pauses; the reason names the limit. For a partner-wide group: nothing runs in that organization, others may already have run, and the flow pauses for all | wording |
| The group is deleted, or grows past 500 devices | nothing runs, the run fails with the reason, the flow stays on; **Scheduled** shows the failed last run, and the delete question warned | list only |
| A device in a fixed list is moved to another organization or deleted | it drops out; with none left the run ends without devices | no |
| The script is edited | as for a group rule: the flow pauses until someone enables it again | no |
| The script needs an approval for each run | the run waits, with its list of devices fixed at that moment, up to the approval time (24 hours unless the server is set otherwise), then ends | no |
| A device is in a maintenance window that suppresses scripts | skipped for this run, not made up later | no |
| The script does not fit the device's system | that device is a failure, so the run reads failed; the others run | no |
| The maker loses a needed permission, leaves, or becomes limited to some sites | the next run starts nothing; the flow pauses with "the person who enabled it no longer has the access it needs"; a colleague who has it can enable it and becomes the maker | wording: today it says "no longer active" |
| The organization is suspended | its starts are passed over, not made up later | no |
| The monthly limit of runs is reached | that start is refused and shown on the flow, as for every flow | no |

A paused flow is visible without a notice being read: **Scheduled** shows **Paused** with the reason, and its line
on the script, device and group then starts with "1 paused".

### 4.6 The document that is made

Version 2. One trigger. `quietPeriodMinutes: 0`, so that a second start on one day is not swallowed. One
`run_script_on_targets` step from `compileFlowForm`, with a `devices` or a `groups` target, the parameters, and
`runAs` only when the person chose another identity than the saved one. On failure: stop. No notice step; the
editor adds one. The flow is owned by the organization of the devices, or by the partner for a partner-wide group.

### 4.7 API

| Address | Change | Permission |
|---|---|---|
| `POST /flows/publish` | new. Takes the owner, the document, the approval in advance and the device limit. Saves and enables in one transaction, through `saveDraftFlow` and `enableFlow`. Both answer a refusal without throwing, so the route throws inside `withDbTransaction` and catches outside it; audit entries are written after the commit. A refusal leaves no draft and no audit entry of one. Answers with the flow and its next start | `automations:write` and MFA, the same as enable; enabling still checks the rights each step needs |
| `POST /flows/validate` | the answer gains `preApprovalEligibility`, so that the question can show the reason before anything is saved | unchanged |
| `GET /flows` | new filters `scriptId`, `deviceId`, `groupId`; each row gains `triggers`, `nextRunAt`, `pausedReason`, `ended` (finished, missed) and `lastRun` (status and device counts) | unchanged |
| `GET /flows/:id` | gains `nextRunAt` and `ended` | unchanged |

`nextRunAt` is worked out when it is read and not stored. `nextCronOccurrenceAt` (`packages/shared/src/utils/cron.ts`)
does not know clock changes, so the new helper checks its answer against the scheduler's rule and moves on.
`POST /scripts/:id/execute` does not change. No permission, role or setting is added.

**Table or migration:** none. The new trigger is part of the document column. The states `disabled` and `paused`
and the trigger kind `schedule` exist already.

**Agents:** no change of any version. A scheduled start sends the same script command as a run from the dialog.

**Mixed versions:** an API older than part 1 cannot read a "once" flow, also after a rollback. An API with part 1
but not part 2 would accept one and never start it, so parts 1 and 2 go into the same release, before any web part.

### 4.8 Addresses

All old addresses keep working and none is added: `/flows` and the pages under it, `/jobs`,
`/scripts/:id/executions`, `/devices/:id#scripts`. `/automations` still leads to `/jobs`.

### 4.9 Shared parts used

`Dialog`, `ActionMenu`, `TimezoneSelect`, `describeCron`, `lib/simpleCron`, `TriggerSummary`, `FleetMaxTargetsField`,
`FlowDisableDialog`, `EntityLink`, `lib/dateTimeFormat`, `runAction`, `StateRegion`. New shared parts: **When** and
**Scheduled**. No new table, tab strip, search box or local date formatter.

## 5. What goes away

- **The detour.** Making a flow by hand to repeat a script that was just run. `/flows/new` stays for flows with
  more than one step, so there is no redirect.
- **Scenario S8** moves from Fails to Passes in `docs/agents/ui-coherence.md`.
- **No page, address or button is removed.** The two run dialogs stay two; they share the control and the question.

## 6. Parts

Each part is one PR of at most about 800 changed lines, tests included. A file has one owner. Parts on the same
line of the order can be built at the same time.

| Order | Part | Files it owns | Lines |
|---|---|---|---|
| 1 | **1. The "once" rule** in the shared package, and the new fields of the answers | `packages/shared/src/validators/flows.ts`, `automationTriggers.ts`, new `flowPublish.ts`, `flows/form/*`, new `utils/flowNextStart.ts`; `services/flows/triggerIds.ts` (its switch must know the kind) | 700 |
| 2 | **2. The tick runs and finishes it**; enable refuses a past time, save an unknown time zone | `jobs/flowScheduleTick.ts`, `services/flows/definitionSql.ts`, `scheduleCursor.ts`, `versions.ts`, `services/flowValidator.ts`, new `finishOnce.ts`, `services/aiToolsFlows.ts` (the trigger kinds the assistant is told) | 750 |
| 2 | **3. Publish in one call, and the lookups** | `routes/flows.ts`, `services/flows/service.ts`, `draftValidation.ts`, new `publish.ts` and `flowReferences.ts` | 750 |
| 2 | **4. The words and the When control** | new `locales/*/scriptSchedule.json` (the new strings of parts 4 to 10, every language) and its registration, new `components/scripts/when/WhenChoice.tsx`, `whenValue.ts`, `components/flows/TriggerSummary.tsx`, `lib/simpleCron.ts` and `components/automations/describeCron.ts` (several weekdays in words) | 800 |
| 3 | **5. The question and the request** | new `components/scripts/when/ScheduleQuestion.tsx`, `useScheduleScript.tsx`, `components/flows/api.ts` | 700 |
| 3 | **6. The editor and the flow page** know "once", next start and Finished | `components/configurationPolicies/featureTabs/AutomationTriggerList.tsx`, `components/flows/flowRecordHeader.tsx`, `flowIssueMessage.ts`, `FlowDisableDialog.tsx`, `FlowsPage.tsx`, `locales/*/flows.json` (changed wording) | 550 |
| 4 | **7. Device record and device lists** | `components/devices/ScriptPickerModal.tsx`, `useScriptRun.tsx`, `useDeviceRecordActions.tsx` | 600 |
| 4 | **8. Scripts pages** | `components/scripts/ScriptExecutionModal.tsx` | 400 |
| 4 | **9. Scheduled on script and device** | new `components/scripts/when/ScheduledRuns.tsx`, `ScriptExecutionsPage.tsx`, `DeviceScriptHistory.tsx` | 500 |
| 5 | **10. Device groups**: schedule and list | `components/devices/GroupScriptRun.tsx`, `DeviceGroupsPage.tsx`, `DeviceGroupMenu.tsx`, new `DeviceGroupSchedules.tsx`, `docs/agents/ui-coherence.md` | 600 |

Part 10 needs the picker of part 7 and the list of part 9. Parts 7, 8 and 10 each turn the choice on for their
own dialog; until then the dialog has no **When**. Part 9 may land before them: it then lists flows made by hand.

## 7. Tests and browser walks

| Part | Tests | Walk |
|---|---|---|
| 1 | "once" is accepted in a flow and refused in a configuration policy; it counts toward three; values to document and back give the same values; next start across both clock changes | none (no page) |
| 2 | starts once; a second tick starts nothing; late by 23 hours starts, by 25 is missed; a failed creation is tried again and does not finish the flow, also with one of two organizations; finishes only with no open run; stopped before its time never reads Finished; a flow that also has a cron rule never finishes; enable with a past time is refused | local stack: a flow for two minutes ahead runs, then reads Disabled |
| 3 | a refusal leaves no flow and no audit entry; MFA and permission as for enable; each filter; a device found through a static and a dynamic group; a group found in each of the three selector forms; next start is empty when paused or stopped; last run with offline devices; an organization over the limit pauses a partner flow; an organization user sees only their own rows (integration suite) | none |
| 4 | each choice gives the expected value; past time; time zone order; offline choice per rule; several weekdays; the three starts across a clock change; disabled reasons; hidden when flows are off; all languages have all keys | none (not mounted yet) |
| 5 | the reason under a disabled approval; the limit filled in; a refusal keeps the values; **More options** saves a draft and opens it; success names the first start | none (not mounted yet) |
| 6 | "once" is edited and saved unchanged; Finished and Finished without a run | open a "once" flow, change its time, enable it; see Next start in the list |
| 7 | **Now** sends exactly what it sends today, with and without parameters; a row click with **Once** starts nothing; several organizations; elevated script | device record: schedule a script once, tonight. Devices list: tick three, schedule weekly, open it from the message |
| 8 | the same for devices and for groups; "Run again" starts with **Now** | Scripts list: schedule on a group. Run again: still immediate |
| 9 | rows, paused line, no permission, failed read with retry | script page and device tab show a weekly flow made by hand; stop it there |
| 10 | the count is read again before the question; a partner-wide group makes a partner flow and disables scripts of one organization; the delete question names the schedules | schedule on a group, add a device, see it in the next run; walk scenario S8 |

An end-to-end test (`data-testid` only) for "schedule once from the device record, then stop it" comes with part 9.

## 8. Owner questions

1. **Should the two built-in technician roles be able to schedule?** They have `scripts:execute` but not
   `automations:write`, so on a new installation they see the choice disabled with the reason. *Recommendation:*
   change no role now; an administrator can add the permission to a role of their own. *No answer:* the choice
   stays disabled for those two roles.
2. **Is "Run without asking each time" preselected?** The enable dialog of a flow starts with it off. *Recommendation:*
   preselected here, because a script planned for the night that waits for a click has missed its purpose, and the
   question names script, devices and limit. *No answer:* preselected.
3. **May a selection of several organizations be scheduled?** *Recommendation:* not in this version. One flow per
   organization would leave a person with several to change and stop; a partner-wide group covers the repeated
   case. *No answer:* refused, with the text in 4.1.
4. **What does a daily schedule do with offline devices?** *Recommendation:* skip is preselected for daily and
   custom, wait for the others. *No answer:* as recommended.
5. **What becomes of a "once" flow afterwards?** *Recommendation:* it stays in the list as **Finished**, so its
   run can be found. Clearing old ones is a later question. *No answer:* it stays.
6. **Can this be on while Flows are still marked as a preview?** The question and the message lead into pages with
   that mark. *Recommendation:* yes, and remove the mark when part 10 lands. *No answer:* it is on, and the mark
   stays.

## 9. Not in this spec

A start in each device's own maintenance window or time zone; the fleet fix dialog; schedules for other actions
(software, reboot); joining the two run dialogs; a new notice when a run fails (the editor can add one today).
