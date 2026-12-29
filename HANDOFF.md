# Handoff: wave 8, scripts pages (#15674)

**PR:** #15795, https://github.com/LanternOps/breeze/pull/15795 (branch `feature/15666-schedule-script-from-run-dialog/wave-15674`, ready, to `main`). It comes after #15767, #15735 and #15722. Do not merge before them.

No name, type or text of the contract was changed. No file of another wave was changed. The merges of waves 3, 4 and 5 had no conflicts.

## For the other waves

1. **`from` keeps the page's own dialog link.** `useScheduleScript` takes only `from=@…` out of the address. The Scripts list writes `#run=<script>` while its dialog is open, so Back and the editor's link would have opened an empty run dialog again (spec 4.2 says it does not). This wave takes the link out before `schedule()` and puts it back when the page is not left. A host in waves 6 and 7 whose dialog is in the address needs the same.
2. **A press can end without a text.** When the header changes during the read, `schedule()` gives `false` with `message` null. This dialog then shows `checkFailed`. Other hosts show nothing.
3. **Cancel does not stop a hand-off once the page change has begun.** `isCurrent` is asked only after the read. This dialog therefore cannot be closed from `keepKey` until the press is over. `ScriptPickerModal` can still be closed then, and the editor opens all the same.
4. `checkFailed` speaks of devices also for a group without a known organization.

## What the plan asked for

| Asked | Where it stands |
|---|---|
| Button between Cancel and the run button, on all four pages | done, in the shared dialog |
| Target from the ticked devices or from `groupSummary.groups` | done |
| `overLimit` for groups | was done by wave 3; the line about the limit per organization is new |
| A press skips the run's own question | done; it also closes an open one |
| The nine named tests | written first, seen red, green |
| Browser walk with mocked answers, also at 390 px | done, see below |

## Deviations

- **The header's organization is never used.** The plan (step 1) took it when one is chosen; the brief forbids it. A device counts as one of the pinned organization only when the settled list of the server for that organization holds it. Otherwise it is read on the press, also when the page brings its own list of devices.
- With nothing chosen, a wrong parameter, too many devices, no device in the groups or an unfinished filter, the button stays on and the press says why, above the buttons. `ScheduleButton` can only be switched off by a `ScheduleBlock`.
- Ticked groups that the list no longer holds are refused as a whole with an existing text. They are never left out in silence.
- A small copy of the picker's click guard (`guardStepOpenedBy`, not exported there) stands in this dialog. It can become one function when all waves are on `main`.

## Look at in a browser

1. Scripts, **Run** on a partner-wide script, "All organizations" in the header. Tick devices of two customers, **Schedule…**: the reason appears above the buttons and the run stays possible.
2. Leave devices of one customer, change a parameter, **Schedule…**: the editor has the right customer, devices, value and time zone. Back: the list, no dialog. Forward: the editor as it was.
3. **Device groups**, a partner-wide group above 500 devices: Execute is off, **Schedule…** is on, with the line about the limit.
4. A device's Scripts tab, open a run, **Run again**, **Schedule…**: the earlier value is in the editor. This page was not walked.
5. The same at 390 px: the buttons take two lines.
6. As a person without the right to change automations: the button is off and the reason can be read.

## Review

Review run: in-session reviewer subagent. No wrong organization, no incomplete list and no run through the press was found. Six findings. Five are fixed: the reopened dialog, closing while the editor opens, the silent end after a header change, the old answer that stayed during a run, held inputs that did not look held. The sixth is half fixed: groups that are gone get their own text; for a group without a known organization the text still speaks of devices (point 4 above). The missing tests it named were added, except the API one: no test asks `GET /devices/options` with one organization and the id of a device of another organization that the caller may also see. The reviewer read the route and it answers only with devices of the organization asked for.

## Checks

After the merge of the newest `main`, in `apps/web`:

| Command | Result |
|---|---|
| `npx vitest run src/components/scripts/ScriptExecutionModal src/components/scripts/ScriptEditPage src/components/scripts/schedule src/components/devices/ScriptPickerModal` | 14 files, 395 passed |
| `npx vitest run src/components/scripts/ScriptsPage src/components/scripts/ScriptExecutionsPage src/components/devices/DeviceScriptHistory src/hooks/useScriptRunGroupPreview src/components/scripts/GroupTargetPicker` | 17 files, 292 passed |
| `npx vitest run src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `npx vitest run src/lib/i18n` | 24 files, 374 passed |
| `npx tsc --noEmit -p tsconfig.json` | passed |

Before that merge, `pnpm pre-pr`: 62 passed, 1 failed. The failure is the API typecheck, which ran out of memory; it is **not** passed and is left to CI. This wave changes no API file. `pre-pr` was not run again after the merge.

**Seen red:** the first 37 tests ran before the code: 36 failed. 35 of them for the missing button; one stopped earlier at a wrong label in the test, was corrected, and was not seen red again. After the review five new or changed cases failed against the first version. Twelve deliberate faults, each in a copy of the component, are caught. One more fault survived because it changed nothing in the result.

**Once red later:** `ticked groups that the list no longer holds…` failed once when the suites ran side by side. The likely cause, not proven: the test pressed before the picker had told the dialog what it read. It now waits; three runs after that were green.

**Existing tests changed:** none.

## Refused calls

None.

## Not verified

- A real API; saving and enabling the filled-in flow.
- "Run again" on the device's Scripts tab in a browser (the same dialog was walked from the runs page).
- Dark theme, other languages, a real touch device.
- The whole web and API unit suites (left to CI).

## Decisions for the owner

- None is needed for this wave. To consider: moving points 1 to 3 above into `useScheduleScript`, so that every dialog behaves the same.

## Release note

**Schedule…** is also in the run dialog of the Scripts pages.
