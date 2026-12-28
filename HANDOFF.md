# Handoff: schedule a script from the run dialog (spec approved, plan for stage 1), round 3

**PR:** #15627, https://github.com/LanternOps/breeze/pull/15627 (draft, to `main`, `Refs #14941, #14970`)
**Branch:** `docs/spec-schedule-script` at `0277c50833`
**Spec:** `docs/superpowers/specs/2026-12-28-schedule-script-from-run-dialog-design.md` (approved, 380 lines)
**Plan:** `docs/superpowers/plans/2026-12-28-schedule-script-from-run-dialog.md` (about 600 lines)

## Waves

All ten are web. Stage 1 changes no API, so there is no API wave. Waves that can run together share no file.

| Wave | Files it owns (short) | After | Lines | Rigor |
|---|---|---|---|---|
| 1. The stored choice and the texts | `lib/flowPrefill.ts`, `locales/*/scriptSchedule.json` | none | 600 | normal |
| 2. Unknown start kinds | shared `validators/flows.ts`, `TriggerSummary.tsx`, `FlowEnableDialog.tsx`, `locales/*/flows.json` | none | 200 | normal |
| 3. One group preview | `hooks/useScriptRunGroupPreview.ts`, `GroupTargetPicker.tsx`, `locales/*/scripts.json` | none | 400 | normal |
| 4. The button, its rules, the picker | `components/scripts/schedule/*`, `ScriptPickerModal.tsx` | 1 | 750 | high |
| 5. The editor opens filled in | `FlowEditorPage.tsx`, `editorState.ts`, `useNewRecordOrg.ts` | 1 | 750 | high |
| 6. Device record and device lists | `useScriptRun.tsx`, `useListDeviceActions.tsx`, `useDeviceRecordActions.tsx`, `ApplicationDevicesDrawer.tsx` | 4, 5 | 450 | high |
| 7. Device groups page | `GroupScriptRun.tsx`, `DeviceGroupsPage.tsx` | 4, 5 | 400 | high |
| 8. Scripts pages | `ScriptExecutionModal.tsx` | 3, 4, 5 | 450 | high |
| 9. Ticks come back | `useListSelection.ts`, `ObjectList.tsx`, `DeviceListView.tsx`, `DevicesPage.tsx` | 6 | 450 | normal |
| 10. End to end | new Playwright test, its page object, S8 in `ui-coherence.md` | 6 to 9 | 200 | normal |

**Can start at once: 1, 2 and 3.** Then 4 and 5 together, then 6, 7 and 8 together, then 9, then 10.
Wave 2 must be in a release before stage 2 writes the first "once" trigger.

## Before the first wave

- No issue was created. `register_feature` makes the parent and one sub-issue per wave; its number goes into the plan.

## Changed in the spec

- Status approved; section 9 holds six decisions, each as recommended.
- No file named in the spec had moved. Three were missing from stage 1's list and are added: `GroupTargetPicker.tsx` (the browser's own
  count is made there), `DeviceGroupsPage.tsx`, and the shared list files that ticks on Back need.

## Decided without asking

- **The skill `superpowers:writing-plans` is not available here.** The plan follows the form of the plans already in the repository.
- Ten waves instead of the spec's five parts, so that more can run together and each stays below about 800 lines.
- For Back, the whole ticked rows are stored, not only their ids. Ids alone could not tick rows on pages that are not loaded.
- When the organization of a ticked device is not known in the page, it is read on the press with two addresses that exist.
- Ticked groups above 500 devices in total open the picker with running disabled, so that they can still be scheduled.
- Groups without any device keep today's message, also for scheduling.
- The group run's request stays as it is in the Scripts pages; wave 3 changes only where the shown number comes from.
- Once the draft is saved, Back shows the Devices list without ticks, because the stored choice is deleted then, as the spec says.

## Checks

| Check | Result |
|---|---|
| `pnpm pre-pr` on `0277c50833` (`main` merged) | 58 passed, 0 failed, 0 skipped |
| Each file named in the plan looked up in the repository | exists, or is created by the plan |

- `pre-pr` ran no typecheck or lint: no package changed.
- API, web, contract and integration suites were not run. They are left to CI. CI results were not read.
- **Seen red:** nothing.
- **Refused calls:** none.

## Not verified

- Nothing was run in a browser, and nothing of the plan was tried in code. The riskiest parts are designed only: opening the editor
  without a mismatch between server and browser rendering (wave 5), and ticking the rows again on Back (wave 9).
- `e2e-tests/pages/FlowEditorPage.ts` looks for ids that a text search does not find in the web source. Wave 10 corrects them; the
  existing test was not run to confirm that it fails.
- Line counts are estimates.
- The plan had no second reader. The spec's first version had one review round.

## Decisions for the owner

None open.

## Release note

For stage 1, when waves 6 to 9 are merged: "Schedule a script from the dialog that runs it: **Schedule…** opens the flow editor with the
script and the devices or device groups filled in."

## Private notes for the orchestrator

One private note for the orchestrator: `apps/api/src/services/groupConsumers.ts`.
