---
tracking_issue: LanternOps/breeze#15666
---

# Schedule a Script from the Dialog That Runs It — Implementation Plan (Stage 1)

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global sections
> here, then your wave. In every wave the failing tests are written and seen red first.

**Problem.** A technician who wants a script to run every week has to leave the run dialog and build a flow by hand.

**Goal.** The run dialogs get **Schedule…**. It opens the flow editor with the script and its devices or groups filled in.

**Spec.** `docs/superpowers/specs/2026-12-28-schedule-script-from-run-dialog-design.md`, approved 2026-12-28. "§" below
means that spec. Its decisions (§9) are final.

**Written against.** `main` as merged in `0cc5d6cf27`. Web paths are relative to `apps/web/src/`, API paths to `apps/api/src/`,
unless they start with `apps/`, `packages/`, `docs/` or `e2e-tests/`. Find each symbol again before you edit.

**Evidence.** Names and behaviour of today were **verified** by reading the code, unless marked **inferred**; confirm an inferred
one first. Nothing was run in a browser. Line counts are estimates.

**Tracking.** Before the first wave, `register_feature` makes the parent issue and one sub-issue per wave, and its number goes
into a `tracking_issue:` line at the top of this file. No issue exists yet.

## Waves

All ten are **web**. Stage 1 changes no API, so there is no API wave. One wave is one PR to `main`.

| Wave | Files it owns | After | Lines | Rigor |
|---|---|---|---|---|
| **1. The stored choice and the texts** | new `lib/flowPrefill.ts`; new `locales/*/scriptSchedule.json`; `lib/i18n/translationCoverage.test.ts` | none | 600 | normal |
| **2. Unknown start kinds** | `packages/shared/src/validators/flows.ts`; `components/flows/TriggerSummary.tsx`, `FlowEnableDialog.tsx`; `locales/*/flows.json` | none | 200 | normal |
| **3. One group preview** | new `hooks/useScriptRunGroupPreview.ts`; `components/scripts/GroupTargetPicker.tsx`; `locales/*/scripts.json` | none | 400 | normal |
| **4. The button, its rules, the picker** | new `components/scripts/schedule/*`; `components/devices/ScriptPickerModal.tsx` | 1 | 750 | **high** |
| **5. The editor opens filled in** | `components/flows/editor/FlowEditorPage.tsx`, `editorState.ts`, new `FlowPrefillNotice.tsx`; `hooks/useNewRecordOrg.ts` | 1 | 750 | **high** |
| **6. Device record and device lists** | `components/devices/useScriptRun.tsx`, `useListDeviceActions.tsx`, `useDeviceRecordActions.tsx`; `components/software/ApplicationDevicesDrawer.tsx` | 4, 5 | 450 | **high** |
| **7. Device groups page** | `components/devices/GroupScriptRun.tsx`, `DeviceGroupsPage.tsx` | 4, 5 | 400 | **high** |
| **8. Scripts pages** | `components/scripts/ScriptExecutionModal.tsx` | 3, 4, 5 | 450 | **high** |
| **9. Ticks come back** | `components/shared/list/useListSelection.ts`, `ObjectList.tsx`; `components/devices/list/DeviceListView.tsx`; `components/devices/DevicesPage.tsx` | 6 | 450 | normal |
| **10. End to end** | new `e2e-tests/tests/schedule-script.spec.ts`; `e2e-tests/pages/FlowEditorPage.ts`; `docs/agents/ui-coherence.md` | 6 to 9 | 200 | normal |

- **Can start at once:** 1, 2 and 3. **Then together:** 4 and 5. **Then together:** 6, 7 and 8. Then 9, then 10.
- Waves that can run at the same time share no file. A wave also owns the test files beside its files.
- 4 and 5 meet only in wave 1's contract. 4 can be merged before 5, because no page passes the new props until 6, 7 and 8.
- **Release order.** Wave 2 must be in a release before stage 2 writes the first "once" trigger (§5.5).

## What exists

| Part | Today |
|---|---|
| Script picker | `ScriptPickerModal`: a list step and, for a script with parameters, a parameter step. Each row is one `<button data-testid="script-picker-row-<id>">`. `onSelect(script, runAs, parameters?, targetSessionId?)` may return `false` to keep it open |
| Its users | `useScriptRun.tsx`, `useDeviceRecordActions.tsx`, `GroupScriptRun.tsx`, `components/fleet/FixPickerModal.tsx` |
| Users of `useScriptRun` | `DevicesPage.tsx`, `useListDeviceActions.tsx`, `ApplicationDevicesDrawer.tsx` |
| Scripts pages | `ScriptExecutionModal`, opened by `ScriptsPage.tsx`, `ScriptEditPage.tsx`, `ScriptExecutionsPage.tsx` and `DeviceScriptHistory.tsx` ("Run again") |
| Group count | the server's in `GroupScriptRun` (`readScriptRunGroupPreview`), the browser's own in `GroupTargetPicker` |
| Editor | `FlowEditorPage` holds its state in `FlowEditor`; `newFlowValues(timezone)` is the blank flow; `/flows/new` is rendered on the server first |
| Hash | `lib/hashParams.ts` (`parseHashGrammar`, `writeHashKeys`), `lib/useHashState.ts`, `lib/replaceUrl.ts`. A shared list keeps hash keys it does not own |
| Models | `lib/selectionHandoff.ts` for storage under a short key; `stores/logoutHooks.ts` for clearing at sign-out |
| Flows switched on? | `useFlowsGate()` in `stores/featuresStore.ts`: `{ enabled, loaded }`. An API that does not send the field reads as off |

## Global constraints

- **No new route, table, migration, setting, permission, environment variable or flag.** A wave that finds it needs one stops
  and amends this plan. `docs/agents/tenancy-rls.md`, `apps/api/migrations/README.md` and `docs/agents/settings.md` therefore
  have nothing to apply in stage 1; stages 2 and 3 read them again.
- **The run stays as it is.** Clicking a row, running, asking, and the requests they send do not change. Existing assertions
  are not edited. A wave that must change one names it in its PR with the reason.
- **Nothing is sent to a device by Schedule….** It stores a choice and opens a page. The draft is created by the editor's own
  Save, through its existing `runAction` calls. A new changing request would need `runAction` too; stage 1 has none.
- **The server decides.** A disabled button is an explanation. Save, validate and enable answer as today, and the editor shows
  their answer as today.
- **Browser storage and the hash are not read while rendering first.** The server renders the page without them
  (`no-hash-in-usestate.test.ts`). Read them after mount.
- **Rewriting the address** goes through `replaceUrl`, going to a page through `navigateTo`.
- **Texts** stand in all 8 locales (`en`, `de-DE`, `es-419`, `fr-CA`, `fr-FR`, `it-IT`, `pt-BR`, `tr-TR`), with real
  translations; `locales/TERMINOLOGY.md` applies. Waves 4 to 9 add no text: they use those of wave 1.
- **`docs/agents/ui-coherence.md`.** Each PR carries the statement of its section 6. The expected answer is: no new page, list,
  table, overlay or tab strip. No device table is drawn by hand, and no second selection is written.
- Every new control has a `data-testid`, a name for screen readers and a place in the Tab order. A disabled button's reason
  is visible text tied to it with `aria-describedby`, not only a tooltip.
- **Public repository.** PR texts describe what is built. No customer names, hostnames or machine details.
- The release note goes into the PR body. No wave edits `CHANGELOG.md` or the release notes draft.

## The contract

Waves 4 to 9 are written against these names. Wave 1 builds the first block, wave 4 the second.

```ts
// lib/flowPrefill.ts (wave 1)
export const FLOW_PREFILL_TTL_MS = 24 * 60 * 60 * 1000;
export type FlowPrefillOwner = { scope: 'organization'; orgId: string } | { scope: 'partner' };
export interface FlowPrefill {
  owner: FlowPrefillOwner;
  script: { id: string; name: string };
  parameters?: Record<string, string | number | boolean>;
  runAs?: 'system' | 'user';           // only when it differs from the script's saved identity
  target: { type: 'devices' | 'groups'; items: Array<{ id: string; name: string }> };
  siteId?: string;                     // only when every device is at this one site
  flowName: string;                    // at most 120 characters
  from: string;                        // path and hash of the page the person left
}
/** What the editor holds after a change. `text` is the document as text, also when it is not valid JSON. */
export interface FlowPrefillDraft { text: string; owner: FlowPrefillOwner; edited: boolean }
export interface StoredFlowPrefill { prefill: FlowPrefill; draft: FlowPrefillDraft | null; timezone: string | null }

export class FlowPrefillError extends Error {}
export function putFlowPrefill(p: FlowPrefill, by: { userId: string; listSelection?: unknown }, now?: number): string; // throws FlowPrefillError
export function readFlowPrefill(key: string, userId: string, now?: number): StoredFlowPrefill | null;                   // never deletes a valid entry
export function updateFlowPrefill(key: string, userId: string, change: { draft?: FlowPrefillDraft; timezone?: string }): boolean;
export function readListSelection(key: string, userId: string, now?: number): unknown;                                  // null when none
export function dropFlowPrefill(key: string): void;
export function flowPrefillPath(key: string): string;               // `/flows/new#from=@<key>`
export function flowPrefillKeyOf(hash: string): string | null;      // reads `from=@<key>` in any place of the hash

// components/scripts/schedule/ (wave 4)
export type ScheduleBlock = 'no_permission' | 'several_owners' | 'partner_forbidden' | 'partner_script' | 'elevated';
export type ScheduleTarget =
  | { type: 'devices'; devices: Array<{ id: string; name: string; orgId?: string; siteId?: string | null }> }
  | { type: 'groups'; groups: Array<{ id: string; name: string; orgId?: string | null; partnerWide: boolean }> };
export type ScheduleScript = { id: string; name: string; orgId?: string | null; runAs?: 'system' | 'user' | 'elevated' };
export interface ScheduleRequest {
  script: ScheduleScript; parameters?: Record<string, unknown>; runAs: 'system' | 'user'; target: ScheduleTarget;
}
export interface UseScheduleScript {
  available: boolean;                                                 // false: draw no button
  blockFor(script: ScheduleScript, target: ScheduleTarget): ScheduleBlock | null;
  schedule(request: ScheduleRequest, opts?: { listSelection?: unknown; keepKey?: (key: string) => void }): Promise<boolean>;
  busy: boolean;
  message: string | null;                                             // why the last press did not leave the page
}
export function useScheduleScript(): UseScheduleScript;
export function ScheduleButton(props: {
  onPress(): void; block: ScheduleBlock | null; busy?: boolean; message?: string | null; scriptName?: string; testId: string;
}): JSX.Element;

// ScriptPickerModal, new optional props (wave 4). Without `schedule` the picker looks and works as today.
schedule?: {
  blockFor(script: Script): ScheduleBlock | null;
  onSchedule(script: Script, runAs: ScriptRunAsSelection, parameters?: Record<string, unknown>): void;
  busy: boolean; message: string | null; note?: string;
};
runBlocked?: string;   // why nothing can run now: shown once, and the run controls are disabled
```

**Rules of the hand-off**

| Question | Answer |
|---|---|
| Owner | devices of one organization, or groups of one organization: that organization. Only partner-wide groups: the partner. Anything mixed: `several_owners` |
| An unknown organization (a device ticked on a page that was never shown, or a device from the Scripts pages) | asked for on the press, see wave 4 |
| Identity | left out when it equals the script's saved one. Saved as elevated: `elevated` for a person who cannot choose an identity (`useMayChooseRunContext()`), else the chosen `system` or `user` goes along |
| Parameters | those of the dialog, only text, number and yes or no. Values that the server fills in are never in the dialog, so never in the entry |
| Signed-in session | does not travel |
| Several reasons at once | the first in this order: permission, owner, partner-wide right, partner-wide script, elevated |

**Texts (English).** Namespace `scriptSchedule`.

| Key | Text |
|---|---|
| `button`, `buttonFor` | "Schedule…", "Schedule {{script}}…" (name for screen readers in a row) |
| `block.no_permission`, `.several_owners`, `.partner_forbidden`, `.partner_script`, `.elevated` | the five texts of §4.1 |
| `limitPerOrganization` | "The limit of 500 counts for each organization when it runs." |
| `checking`, `checkFailed`, `storeFailed` | "Reading the organization of the devices…", "The organization of the devices could not be read. Try again.", "The browser did not store the choice, so the editor cannot open with it." |
| `name.item`, `name.devices_one/_other`, `name.groups_one/_other` | "{{script}} on {{name}}", "{{script}} on {{count}} device(s)", "{{script}} on {{count}} device group(s)" |
| `notice.item`, `notice.devices_*`, `notice.groups_*` | "Filled in from the run dialog: {{script}} on …." |
| `notice.next`, `notice.approval`, `notice.moved` | the sentences of §4.3 and §7.1: choose when it runs; approve in advance in the last step; a moved device stops a fixed list |
| `notice.gone`, `back` | "The choice from the run dialog is no longer here.", "Back to the page you came from" |

## Cases for the waves marked high

The routes and their checks do not change, so these are tests of what the page shows and sends.

| Case | Expected |
|---|---|
| Another organization | The entry's organization is the one of the devices or groups, whatever the header shows. Every request of the filled-in editor names it |
| A person limited to some organizations | Only their devices and groups can be chosen. If the server refuses the organization, the editor shows that answer, as today |
| A person limited to some sites | The device lists offer only their devices. For groups the dialog shows the server's number and the line about devices at other sites, as today |
| A person with no site | No device to choose, and a group preview of 0: the same message as today, no picker, nothing to schedule |
| Without `automations:write` | The button is there, disabled, with its reason. Nothing is stored. `/flows/new#from=…` shows the form without Save |
| Without partner-wide management | A partner-wide group gives `partner_forbidden`. The editor never selects the partner as the owner for this person |
| An API key | It opens no page. No route changes; the PR states that it holds no API file |

## Wave 1. The stored choice and the texts

**Goal.** A run dialog can leave a choice that the editor can read, reload and change, and all texts of stage 1 exist.

**Creates:** `lib/flowPrefill.ts`, `lib/flowPrefill.test.ts`, `locales/<8 locales>/scriptSchedule.json`.
**Changes:** `lib/i18n/translationCoverage.test.ts` (one line `'scriptSchedule.json': 0` in each of the seven baselines, because
the test compares the list of namespaces).
**Must not touch:** `lib/selectionHandoff.ts`, any component, `flows.json`, `scripts.json`, `devices.json`.

**Tests first** (`flowPrefill.test.ts`)

| Test | Proves |
|---|---|
| `reads the same choice twice` | reading keeps the entry |
| `keeps an edited draft, also text that is not JSON` | reload after an edit |
| `is unknown to another person` | the entry names its maker; the entry is then deleted |
| `is unknown after 24 hours, and put prunes old entries` | expiry |
| `throws FlowPrefillError when storage refuses` | the dialog can stay open |
| `sign-out drops every entry` | `runLogoutHooks()` clears its own prefix and nothing else |
| `the address has one length for 1 and for 200 devices` | the choice is not in the address |
| `finds the key beside other hash keys, and rejects a key of another shape` | `#document&from=@…` and `#from=@…` |
| `drops an entry whose shape is not known` | a newer or broken entry never reaches the editor |
| `keeps only an own address in from` | `from` starts with one `/`; `//host` and `https:` give `/flows` |

**Steps**
1. Write the tests, see them red. Copy the storage pattern of `selectionHandoff.ts` (random key of 32 hex digits, version
   field, prune on write) with its own prefix `breeze.flowPrefill.`. Do not extend that file: its reader deletes.
2. Parse every field on reading. Cut `flowName` at 120 characters on writing.
3. Register the clearing with `registerLogoutHook` at module load. The check of the person on reading stays as well, because a
   page that never loaded this module does not run the hook.
4. Write the English file, then the seven translations. `lib/i18n/index.ts` finds new files by itself.

**Commands.** `cd apps/web && npx vitest run src/lib/flowPrefill.test.ts src/lib/i18n src/lib/__tests__`
**In a browser.** Nothing to see. **Against an older API.** No request is made.
**Release note.** None (no visible change).

## Wave 2. Unknown start kinds

**Goal.** A flow with a kind of start that this version does not know is shown, can be opened and can be stopped.

**Changes:** `packages/shared/src/validators/flows.ts` (`flowTriggerViews`), `components/flows/TriggerSummary.tsx`,
`FlowEnableDialog.tsx`, `locales/*/flows.json` (`trigger.unknown`: "A start this version does not know"); tests
`flowsV2.test.ts`, `TriggerSummary.test.tsx`, `FlowEnableDialog.test.tsx`, `FlowDraftCard.test.tsx`.
**Must not touch:** the accepted kinds (`flowDocumentSchema`, `automationTriggers.ts`): an unknown kind is still refused on save.

**Tests first**

| Test | Proves |
|---|---|
| `flowTriggerViews gives { type: 'unknown', kind } for a kind it does not know` | no `undefined` in the list |
| `a known kind beside an unknown one keeps its line` | order and text of the others |
| `TriggerSummary says that this version does not know the start` | list, record and chat card, which share the part |
| `the enable step opens for a flow with an unknown kind` | it is not taken for a webhook flow, and shows the server's refusal |

**Steps**
1. Tests red, with a document cast past the schema (the API can send what this version cannot parse).
2. Add the view type `FlowTriggerView = FlowDocumentV1['trigger'] | { type: 'unknown'; kind: string }` and a default branch.
   The only readers are the two components above; let the compiler confirm it.
3. The document tab and the read-only form need nothing: `recognizeFlowForm` already answers `invalid_document`. Pin that
   with one assertion beside `recognizeFlowForm` in `packages/shared/src/flows/form/`. Leave `components/flows/editor/` alone:
   wave 5 owns it.

**Commands.** `cd packages/shared && npx vitest run src/validators/flows`, then
`cd apps/web && npx vitest run src/components/flows src/lib/i18n`
**In a browser.** The flows list and one flow of each known kind look as before. **Against an older API.** No difference.
**Release note.** None. Internal: must ship one release before stage 2.

## Wave 3. One group preview

**Goal.** The group choice in `ScriptExecutionModal` shows the number of devices that the server would use.

**Creates:** `hooks/useScriptRunGroupPreview.ts` and its test.
**Changes:** `components/scripts/GroupTargetPicker.tsx`, `GroupTargetPicker.test.tsx`, `GroupTargetPicker.verdict.test.tsx`,
`ScriptExecutionModal.groups.test.tsx` (its request fixtures only); `locales/*/scripts.json` if a text is missing.
**Must not touch:** `ScriptExecutionModal.tsx` (wave 8), `GroupScriptRun.tsx` (wave 7), `lib/scriptRunGroupPreview.ts` (used as
it is), the API.

**Built against** `POST /scripts/group-target/preview`, which exists: `count`, `maxTargets`, `groups[]`, `organizations[]` (empty
above 500 in total), `outsideSites`. It has no names, no offline devices and no match with the script's systems. Therefore:

| In `GroupSelectionSummary` | From |
|---|---|
| `uniqueDevices`, `allSkipped`, new `maxTargets`, new `overLimit` | the preview |
| `compatibleDevices`, `offlineCompatible`, `deviceLabels` | the member rows, as today, never more than `uniqueDevices` |
| new `groups: Array<{ id, name, orgId, partnerWide }>` | the group list, whose rows carry `orgId` (dropped by `toGroupRow` today) |

**Tests first**

| Test | Proves |
|---|---|
| `shows the server's number when the member lists would give another` | one source for the number |
| `counts a device in two groups once` (existing) | stays green with the preview |
| `drops the answer for an earlier selection` | the hook keeps only the latest request |
| `asks once for the same groups in another order` | no extra request |
| `says that the number could not be read, and retries` (existing) | the error state now comes from either read |
| `says how many devices are at sites without access` | the existing text of the groups page is reused |
| `gives the owner of each chosen group` | what wave 8 needs |

**Steps**
1. Hook: `useScriptRunGroupPreview(groupIds, { enabled })` gives `{ status, preview, error, retry }` over
   `readScriptRunGroupPreview`. Wait about 300 ms after the last
   tick before asking.
2. Move the number, `allSkipped` and the cap to it. Keep the member read for the three fields above.
3. Leave the request of the run as it is.

**Commands.** `cd apps/web && npx vitest run src/hooks/useScriptRunGroupPreview src/components/scripts/GroupTargetPicker src/components/scripts/ScriptExecutionModal`
**In a browser.** Scripts, **Run** on a script, **Device groups**, two groups that share a device: the number equals the one on
the Device groups page. **Against an older API.** If the address is missing or refuses, the picker shows today's "could not be
read" with retry, and the run stays possible as today.
**Release note.** "The number of devices for a script run on device groups is now the same on every page."

## Wave 4. The button, its rules, the picker

**Goal.** The shared button decides whether scheduling is possible, says why not, and hands the choice over; the picker can
show it.

**Creates** in `components/scripts/schedule/`: `scheduleRules.ts` (pure), `scheduleOwner.ts` (the read below),
`useScheduleScript.ts`, `ScheduleButton.tsx`, and a test beside each.
**Changes:** `components/devices/ScriptPickerModal.tsx`, `ScriptPickerModal.test.tsx`.
**Must not touch:** any user of the picker, `FixPickerModal.tsx` (it passes no `schedule`, so it gets no button), locale files.

**The organization of devices that no page showed.** On the press, only when an `orgId` is missing: take a known one, else read
`GET /devices/:id` of the first device. Then ask `GET /devices/options?orgId=<it>&limit=1&includeIds=<ids>` in portions of 100
ids. The answer holds only devices of that organization, so a missing id means `several_owners`. The same answer gives `siteId`.
Both addresses exist.

**Tests first**

| File | Test | Proves |
|---|---|---|
| `scheduleRules.test.ts` | each row of "Rules of the hand-off", each block alone, and the order of the blocks | the rules |
| | `leaves the identity out when it is the saved one` and `sends system for an elevated script when the person can choose` | identity |
| | `gives the site only when all devices share it` | time zone |
| | `cuts the name at 120 characters` | name |
| `scheduleOwner.test.ts` | `asks nothing when every organization is known`; `200 devices take two requests`; `a missing id means several organizations`; `a failed read is not several organizations` | the read |
| `useScheduleScript.test.tsx` | the cases table above; `not available while flows are off or not known`; `stores, then navigates`; `a refused store keeps the page and says so`; `a second press while reading does nothing`; `hands the key to keepKey before it navigates` | the hand-off |
| `ScheduleButton.test.tsx` | `a disabled button is described by its reason`; `each reason has its text` | accessibility |
| `ScriptPickerModal.test.tsx` | `a click on the row still runs` with the same arguments; `without schedule no button is drawn`; `Schedule… on a script with parameters opens the parameter step`; `Schedule… there checks the parameters first`; `runBlocked disables every run control and not Schedule…`; `the chosen session is not handed over` | the picker |

**Steps**
1. Rules and their tests, then the owner read, then the hook, then the button.
2. Picker: the row becomes a container with two buttons beside each other. The first keeps its `data-testid`, its text and its
   whole area except the second button. Never a button inside a button. `data-testid="script-picker-schedule-<id>"`.
3. Parameter step: **Schedule…** (`script-picker-schedule`) between Cancel and the run button; both use `validateParameters`.
4. A blocked reason that is the same for all scripts (permission, owner, partner-wide right) is shown once above the list and
   describes all buttons; one that depends on the script stands in its row.

**Commands.** `cd apps/web && npx vitest run src/components/scripts/schedule src/components/devices/ScriptPickerModal src/components/fleet/FixPickerModal src/lib/__tests__`
**In a browser.** No page shows the button yet. Run a script from a device record and from the fleet fix dialog: as before.
**Against an older API.** An API that does not send the flows switch reads as "off": `available` is false.
**Release note.** None (no visible change).

## Wave 5. The editor opens filled in

**Goal.** `/flows/new#from=@<key>` opens the editor with owner, script, devices, name, time and time zone set, and keeps them
over reload, Back and Forward.

**Creates:** `components/flows/editor/FlowPrefillNotice.tsx`, `FlowEditorPage.prefill.test.tsx`, `FlowPrefillNotice.test.tsx`.
**Changes:** `FlowEditorPage.tsx`, `editorState.ts`, `editorState.test.ts`, `hooks/useNewRecordOrg.ts`; new
`hooks/useNewRecordOrg.test.tsx`.
**Must not touch:** `FlowFormView.tsx`, `AutomationTriggerList.tsx`, `FlowEnableDialog.tsx` (approval in advance stays not ticked),
`pages/flows/new.astro`, locale files.

**Tests first** (`FlowEditorPage.prefill.test.tsx`, with the request mocks of `FlowEditorPage.test.tsx`)

| Test | Proves |
|---|---|
| `opens with owner, script, 200 devices, name and offline "wait"` | everything is there at once |
| `keeps the devices when the header shows another organization` | owner and target are set together |
| `an untouched filled-in form leaves without a question; an edited one asks` | the guard for unsaved work |
| `a reload shows it as opened`, `a reload shows the last edit and still asks` | the entry |
| `the Document tab keeps from, and a reload there shows the document` | the hash |
| `text that is not JSON survives a reload` | the draft is text |
| `takes the time zone of the site, else the browser's` | also when the site read is refused |
| `an unknown key opens the blank editor and says so`; `so does another person's` | the lost choice |
| `Save deletes the entry and changes the address to /flows/:id/edit` | one draft, no second copy |
| `a failed save keeps the entry` | nothing is lost |
| `a partner-wide choice selects the partner; without that right it selects none` | cases table |
| `without automations:write there is no Save` | as `/flows/new` today |
| `the focus is on the time` | first step |
| `/flows/new without a key is as before` | the existing suites of this folder stay green unedited |

**Steps**
1. `editorState.ts`: `flowValuesFromPrefill(prefill, timezone)` on top of `newFlowValues`, and `editorFromText(text)` for a
   stored draft (`editorFromDocument` when it parses, else the text with a locked form).
2. `FlowEditorPage` (the outer part) renders as today first. After mount it reads the key in a layout effect. With a key it
   waits for the signed-in person, reads the entry, then the time zone (`GET /orgs/sites/:id`, only if the entry has a site and
   no zone yet), and stores the zone. Only then it mounts `FlowEditor` with `prefill` and a `key`, so every initial state is
   set once. Meanwhile it shows the loading state of `StateRegion`.
3. `useNewRecordOrg(ownOrgOnly, initialOrgId?)`: the given one counts as the organization the page opened with, not as chosen.
   `formOrg` then starts on it, and the effect that empties the target does not run.
4. `unsaved`: compare with what was opened. An owner that came from the entry is not a change; `draft.edited` is.
5. Write each change to the entry where the page changes `editor` or the owner. A refused write is ignored; the page goes on.
6. Tabs: read with `useHashState` and `parseHashGrammar(hash, EDITOR_TABS)`, write with a helper that replaces the leading tab
   and keeps the rest. A bare `#document` still works.
7. Notice (`flow-prefill-notice`, `role="status"`) above the form with the texts of wave 1; `notice.moved` only for more than one
   device. The link at the top leads to `prefill.from` with the text `back`.
8. Focus the first trigger's field (`flow-form-trigger-0-cron`) once after mount, not after a reload with an edited draft.
9. `dropFlowPrefill` where a create has succeeded, for **Save** and for **Save and enable**.

**Commands.** `cd apps/web && npx vitest run src/components/flows src/hooks/useNewRecordOrg src/lib/__tests__`
**In a browser.** Put an entry into the storage by hand (the PR gives the snippet), open the address, reload, edit, reload, switch
to Document and back, then Save and enable. Check the light and dark theme and a narrow window.
**Against an older API.** All requests exist. If the server refuses a partner-wide group in a flow, its message appears where
validation messages stand today.
**Release note.** None yet (nothing leads there).

## Wave 6. Device record and device lists

**Goal.** **Schedule…** works from a device record, the Devices list, an organization's devices and an application's devices.

**Changes:** `components/devices/useScriptRun.tsx`, `useListDeviceActions.tsx`, `useDeviceRecordActions.tsx`,
`components/software/ApplicationDevicesDrawer.tsx`; tests `useScriptRun.test.tsx`, `useDeviceRecordActions.organization.test.tsx`,
new `useDeviceRecordActions.schedule.test.tsx`.
**Must not touch:** `ScriptPickerModal.tsx`, `DevicesPage.tsx` (wave 9; it passes whole devices, so it needs no change here).

**Tests first**

| Test | Proves |
|---|---|
| `Schedule… stores the ticked devices and opens the editor; no script is sent` | no request to run |
| `a click on a row asks and runs as before` | the existing path |
| `devices of two organizations: disabled, with the reason` | cases table |
| `a device never shown: the organization is read on the press` | all matching devices of several pages |
| `the scope changes while it reads: nothing opens` | same rule as the open dialogs |
| `Schedule… does not set the page's busy flag` | other actions stay usable |
| `the device record hands over its organization, not the header's` | another organization |
| `an address with the open tab goes into from` | the way back |

**Steps**
1. `ScriptTarget` gets an optional `siteId`; both `toScriptTarget` helpers fill it.
2. `useScriptRun` gets an optional `leaving?: { selection(): unknown; keepKey(key: string): void }`, passed to `schedule()` as
   `listSelection` and `keepKey`. Nobody passes it before wave 9.
3. Pass `schedule` to the picker in both hooks. It closes when the page is left, and stays open with the message otherwise.

**Commands.** `cd apps/web && npx vitest run src/components/devices/useScriptRun src/components/devices/useDeviceRecordActions src/components/devices/DevicesPage src/components/devices/DeviceDetailPage src/components/software/ApplicationDevicesDrawer`
**In a browser.** Tick three devices, **Run script**, **Schedule…**, choose every Sunday, **Save and enable**, and see the flow's
next start. The same from a device record. As a person without the right to change automations: the reason is readable.
**Against an older API.** Flows off or unknown: no button, the dialog as before.
**Release note.** "Schedule a script from the dialog that runs it: **Schedule…** opens the flow editor with the script and the
devices filled in."

## Wave 7. Device groups page

**Goal.** **Schedule…** works for ticked device groups, also when together they are too large to run now.

**Changes:** `components/devices/GroupScriptRun.tsx`, `DeviceGroupsPage.tsx` (only the call of `scriptRun.start`: it adds `orgId`),
`DeviceGroupsPage.bulkScript.test.tsx`.
**Must not touch:** `ScriptPickerModal.tsx`, `GroupScriptRunTargets.tsx`, `lib/scriptRunGroupPreview.ts`.

**Tests first**

| Test | Proves |
|---|---|
| `Schedule… stores the group, not its devices` | later members are included |
| `a partner-wide group makes a partner-wide flow` | owner |
| `a partner-wide group without that right`, `… with a script of one organization`: disabled, each with its reason | cases table |
| `a partner-wide group beside an organization's group: disabled` | mixed owners |
| `1,200 devices: the picker opens, running is disabled with the number, Schedule… says that the limit counts per organization` | §4.4 |
| `1,200 devices without flows or without the right to schedule: the message of today, no picker` | no dead end |
| `no device in the groups: as today` | no picker |
| the existing tests of the file | the run is unchanged |

**Steps**
1. `ScriptRunGroup` gets `orgId?: string | null`; the page fills it from the group.
2. In `start`, a preview above `maxTargets` opens the picker only when scheduling is available and permitted; `runBlocked` is
   the message that `cannotRun` gives today, and `note` is `limitPerOrganization`. A click that still arrives at the run path is
   stopped by `canRunPreview`.
3. Read permissions once with `useScheduleScript`; do not repeat a rule here.

**Commands.** `cd apps/web && npx vitest run src/components/devices/DeviceGroupsPage`
**In a browser.** Tick one group, **Run script**, **Schedule…**, and see the group (not a list of devices) in the editor. Then a
partner-wide group: the editor shows "All organizations".
**Against an older API.** As wave 6. **Release note.** "Scripts can be scheduled on device groups from the Device groups page. The
flow follows the group: devices that join later are included."

## Wave 8. Scripts pages

**Goal.** **Schedule…** stands next to the run button in the dialog of the Scripts list, the editor, the runs page and "Run again".

**Changes:** `components/scripts/ScriptExecutionModal.tsx`, new `ScriptExecutionModal.schedule.test.tsx`.
**Must not touch:** `GroupTargetPicker.tsx` (wave 3 has given it `groups`, `maxTargets` and `overLimit`), the four pages that open
the dialog.

**Tests first**

| Test | Proves |
|---|---|
| `Schedule… hands over the ticked devices, parameters and identity` | the hand-off; `onExecute` is not called |
| `Schedule… hands over the groups` | group mode |
| `a script of one organization: that organization, whatever the header shows` | another organization |
| `a partner-wide script with all organizations in the header: the organization is read on the press` | `DeviceOption` carries none |
| `devices of two organizations: the reason appears after the press` | the read |
| `groups above the limit: running is disabled, Schedule… is on, with the line about the limit` | §4.4 |
| `nothing chosen, or a wrong parameter: no hand-off` | same checks as a run |
| `after a run was sent there is no Schedule…` | only in the state before a run |
| `Run again: the earlier devices and values travel` | the fourth page |

**Steps**
1. Build the target from `selectedDeviceIds` (name and site from `deviceOptions` and `selectedOutside`, the organization from
   `orgId` when it is known, else the header's when one is chosen) or from `groupSummary.groups`.
2. Use `overLimit` in place of the local comparison with `MAX_SCRIPT_RUN_TARGETS` for groups. Devices keep theirs.
3. Place the button between Cancel and the run button. A press skips the run's own question.

**Commands.** `cd apps/web && npx vitest run src/components/scripts/ScriptExecutionModal src/components/scripts/ScriptsPage src/components/scripts/ScriptExecutionsPage src/components/scripts/ScriptEditPage src/components/devices/DeviceScriptHistory`
**In a browser.** Scripts list, a script with a parameter, one group, **Schedule…**: the parameter value is in the editor. Then
"Run again" on a device's Scripts tab.
**Against an older API.** As wave 6. **Release note.** "**Schedule…** is also in the run dialog of the Scripts pages."

## Wave 9. Ticks come back

**Goal.** Back from the editor shows the Devices list with the same devices ticked.

**Changes:** `components/shared/list/useListSelection.ts`, `ObjectList.tsx`, `components/devices/list/DeviceListView.tsx`,
`components/devices/DevicesPage.tsx`; tests `useListSelection.test.ts`, `ObjectList.test.tsx`, `DeviceListView.test.tsx`,
`DevicesPage.listV2.test.tsx`.
**Must not touch:** the hash format of lists, `useScriptRun.tsx`, other lists (the new props are optional).

**Design.** A tick holds the row and its facts as they were when ticked, also for rows on other pages. So the whole selection is
stored in the entry (`listSelection`), not only ids; then no row has to be found again. "All matching devices" is stored as its
query, exclusions and total. On leaving, `keepKey` writes `from=@<key>` into the list's own address with `replaceUrl`. Later
actions go to the server with the ids and are checked there, as for every tick made earlier.

```ts
// useListSelection
export type SelectionSnapshot<Row, Q> = { v: 1; resetKey: string } & (
  | { mode: 'ids'; rows: Array<TickedRow<Row>> }
  | { mode: 'matching'; query: Q; excluded: string[]; total: number });
snapshot(): SelectionSnapshot<Row, Q>;
restore(stored: unknown): boolean;   // false: another shape, another version or another resetKey
// ObjectList and DeviceListView, optional
selectionStore?: { read(): unknown; ref: MutableRefObject<(() => unknown) | null> };
```

**Tests first**

| Test | Proves |
|---|---|
| `restores rows of two pages in tick order` | rows not loaded now |
| `restores "all matching" with its exclusions` | the other mode |
| `restores nothing under another filter, search or organization` | `resetKey` differs |
| `ignores a stored value it does not know` | older or newer page |
| `restores once: ticks cleared by the person stay cleared after a refresh` | the list is mounted again on refresh |
| `restores after the address was read, not before` | the filter in the hash first changes `resetKey`, which clears ticks |
| `three ticks, Schedule…, Back: three ticks and no dialog` | the page |
| `without a key in the address nothing changes` | all other lists |

**Steps**
1. Hook, then list. Restore after the first settled answer (`hashReady` and `data.current`), one time.
2. `DevicesPage` holds the "already restored" note, because `DeviceListView` mounts its list again when `refreshKey` changes. It
   passes `leaving` to `useScriptRun` and removes `from` from the address when the entry is unknown.
3. Only the Devices page passes `selectionStore`. A pinned or hosted list does not.

**Commands.** `cd apps/web && npx vitest run src/components/shared/list src/components/devices/list src/components/devices/DevicesPage src/lib/__tests__`
**In a browser.** Filter to Windows, tick two devices on page 1 and one on page 2, schedule, press Back: "3 selected", the same
filter, no open dialog. Press Forward: the editor as it was. After saving the flow, Back shows the list without ticks, because the
entry is gone. **Against an older API.** Nothing differs.
**Release note.** "Back from the flow editor keeps the devices you had ticked."

## Wave 10. End to end

**Goal.** Scenario S8 passes in a browser and is recorded as passing.

**Creates:** `e2e-tests/tests/schedule-script.spec.ts`.
**Changes:** `e2e-tests/pages/FlowEditorPage.ts`: `cron()` and `trigger('schedule')` look for ids that the web source no longer has;
the field is `flow-form-trigger-0-cron`, and a new flow already has a schedule. `docs/agents/ui-coherence.md`: the "Today" cell of
S8, with date and commit.
**Must not touch:** product code. A fault found here goes back to the wave that owns the file.

**Tests**

| Test | Proves |
|---|---|
| `schedule a script weekly from the Devices list` | tick, **Run script**, **Schedule…**, every Sunday, Save and enable, the flow is enabled with these devices |
| `reload and Back keep the choice` | entry and ticks |

**Steps**
1. Reuse `helpers/devicesListPreview.ts` (`waitForDevicesList`, `pinTemplateOrg`) and the script fixture of `flows-editor.spec.ts`.
   `data-testid` selectors only. The test deletes or disables the flow it made.
2. Run it on a local stack (`worktree-stack` skill, flows on), then `flows-editor.spec.ts`. Take the stack down and say so.
3. Do the walks of waves 6 to 9 once more in one session, then edit S8.

**Commands.** `cd e2e-tests && npx playwright test tests/schedule-script.spec.ts tests/flows-editor.spec.ts --trace off`
**Release note.** None.

## Checks for every wave

```bash
cd apps/web && npx vitest run <the paths of your wave>      # paths are substrings; check the file count it prints
cd apps/web && npx vitest run src/lib/__tests__ src/lib/i18n
pnpm pre-pr                                                  # directly, last, before every PR
```

Never `pnpm --filter <pkg> test -- --run <path>`: it runs the whole suite (`docs/agents/testing.md`). Each PR lists its commands
with counts, what was seen red first, what was walked in a browser, and what was not verified.

## Choices made in this plan

| Choice | Instead of |
|---|---|
| Whole ticked rows are stored for Back | ids only: rows on pages not loaded could not be ticked |
| The organization of unseen devices is read with two existing addresses | a new field in an API answer, which stage 1 does not allow |
| Picker, button and rules in one wave before the pages | each page with its own copy, or one large PR |
| The group number moves to the server in a wave of its own | together with the button: it can start at once and is useful alone |
| The editor waits for the site's time zone before it shows the form | changing the field after the person has begun |
| A reload does not send the person back to the time field once they edited | focus on every load |

## Later stages

They get plans of their own after version 1.0 and read the code again.

**Stage 2: once, and how it ended (§5).** A flow can start once at a chosen time and then says how that went. It adds the trigger
kind `once` in `packages/shared/src/validators/flows.ts` and `flows/form/*`; the tick, the version of a start and the end of a flow
in `jobs/flowScheduleTick.ts` and `services/flows/*`; the flow run on `script_executions` in `services/scriptFleetDispatch.ts`; the
owner, zone and numbers per organization in `services/scriptRunGroupPreview.ts`; and the editor field, the flow page and the
preselected "skip" for daily rules in `AutomationTriggerList.tsx`, `components/flows/*`. Parts 2a to 2e of §8, API and web apart.
It waits for wave 2 of this plan to be in a **release**, and for the rest of stage 1 on `main`.

**Stage 3: what is scheduled here (§6).** The script, the device and the device group list the flows that run there, with next
start, last run and **Stop**. It adds `GET /flows/scheduled` (`routes/flows.ts`, new `services/flows/flowReferences.ts` and
`scheduledFlows.ts`), moves the flow search of `services/groupConsumers.ts` onto the same condition, names the flow on script runs
(`routes/scripts.ts`, `routes/devices/scripts.ts`), and adds the shared part `components/scripts/schedule/ScheduledFlows.tsx` to the
runs page, the device's Scripts tab and `DeviceGroupsPage.tsx`. Parts 3a to 3d of §8. The names on script runs wait for stage 2's
change of `scriptFleetDispatch.ts`; the lookup itself waits only for stage 1.
