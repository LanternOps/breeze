# Handoff: #15666 wave 4 (#15670), the Schedule button, its rules and the script picker

PR: 15735, https://github.com/LanternOps/breeze/pull/15735. It comes after #15719 (wave 1), whose commits it contains.

## Changes to the contract: read before waves 6, 7 and 8

All names and types of the contract are kept. Three optional additions and one clearer meaning:

1. **`schedule(request, { isCurrent })`**, optional `() => boolean`. **A host should always pass it**: true while the dialog that was pressed is open and in scope. The contract gave a host no way to say that the person closed the dialog while the organization is read; without it the person is taken to the editor after Cancel. It also lets a press in the next dialog through while the read of the closed one waits. The hook itself already drops a press when the page is gone, the header changes, the person changes, or flows are switched off.
2. **`busy` and `message`.** `busy` is true from the press until the page is left. While the organization is read, `message` is the text `checking`; afterwards it is the reason why the page was not left. It stays until the next press. The picker shows both only after a press in the open dialog. **Wave 8** has a dialog of its own and should do the same: show the message only for the choice that was pressed.
3. **`ScheduleButton` has an optional `describedBy`**: the id of a text on the page. The button then draws no reason and no message of its own. The picker uses it; wave 8 needs it only if it places the text elsewhere.
4. **`available` is also false while the permissions are not read**, so that no reason is shown that may be wrong. A test that mocks `usePermissions` needs `permissions: []` or a `can` that allows `automations:write`.

For waves 5 and 9: `prefill.from` is the address before `keepKey` ran, without any earlier `from=@…`. The link "Back to the page you came from" therefore brings no ticks unless it adds the key; the browser's Back does. If the person stays because of unsaved work, `keepKey` has run and its entry is deleted.

## What the plan asked for

- Rules (`scheduleRules.ts`): done, with every block, their order, identity, site and name.
- Reading the organization (`scheduleOwner.ts`): done, 100 ids per request.
- Hook (`useScheduleScript.ts`): done.
- Button (`ScheduleButton.tsx`): done, reason in sight and tied to the button.
- Picker, list and parameter step: done. No button inside a button; without `schedule` the row is drawn as before.
- Shared reason once above the list, script reason in its row: done. In the parameter step the reason stands above the parameters.
- No user of the picker, `FixPickerModal.tsx` or locale file is changed: kept.

## Other deviations

- Run controls and "back to the list" are disabled while a press of Schedule… is worked on.
- A group that is not partner-wide and has no organization cannot be read: a press says `checkFailed`. Wave 7 must fill `orgId`.
- A script whose `orgId` is absent is not blocked on a partner-wide group; the server decides. Hosts should pass `orgId`.
- A single device without a known name is counted ("on 1 device"), not named by its id.
- When the script's saved identity is not known, the chosen one is always sent along.

## Tests and checks

| Command (in `apps/web`, except the last) | Result |
|---|---|
| `npx vitest run src/components/scripts/schedule src/components/devices/ScriptPickerModal src/components/fleet/FixPickerModal src/lib/__tests__ src/lib/i18n` | 85 files, 1435 passed, 1 todo |
| `npx vitest run src/components/devices/useScriptRun src/components/devices/useDeviceRecordActions src/components/devices/DeviceGroupsPage src/components/software/ApplicationDevicesDrawer src/lib/flowPrefill` (users of the picker, unchanged) | 22 files, 324 passed |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped (with ESLint and the web typecheck) |

Run on the final code. After them only a merge commit of wave 1 was added; it changed no file.

Seen red first: 76 tests against stubs without behaviour, then 8 more after the review, before their fix. The first `pre-pr` run found one type error in a new test; it is fixed.

## Review

Review run: in-session reviewer subagent. 7 findings, none about a wrong or guessed owner.

- Fixed: a closed dialog kept its press; nothing was held while the page was being left; an old message stood beside another script; an earlier key in `from`.
- Handled by point 1 above: `isCurrent` is optional, because other waves are written against the contract.
- Left, see the decisions: a removed device; the text for a parameter that cannot be stored.
- Two missing tests added.

## To look at in a browser

No page shows the button before waves 6 to 8. Now:

1. Device record, **Run script**: the list looks as before and a click on a row runs.
2. A script with parameters: the parameter step has Cancel and Run Script only.
3. Fleet fix dialog, choose a script: as before.

Seen here on a temporary page with made-up answers (removed, not committed): list with a failed read, all runs blocked, and at 390 px the dark list and the parameter step. No sideways scrolling. In the narrow parameter step the run button wraps to a second line.

## Not verified

- The whole web suite and the API unit suite (left to CI). No API file is changed.
- The button with a real API, and the editor opening filled in (wave 5).
- A real screen reader.

## Decisions for the owner

1. **A device that was removed after it was chosen reads as "several organizations".** The plan says that a missing id means `several_owners`, and the answer also leaves out removed devices. Nothing wrong is scheduled, but the reason is not true. This can happen from "Run again" (wave 8). Recommendation: a text of its own, for example "Some devices are no longer available", which needs a new key in wave 1's file.
2. **A parameter that cannot be stored gives the text "The browser did not store the choice…"**, as the brief asks. The parameter form cannot produce such a value. Recommendation: leave it.
3. **A script of one organization with devices of another** has no block in the contract. The server refuses it on save. Recommendation: leave it.

## Refused calls

None.

## Release note

None (no visible change).
