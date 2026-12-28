# Handoff: #15666 wave 4 (#15670), the Schedule button, its rules and the script picker

PR: 15735, https://github.com/LanternOps/breeze/pull/15735. It comes after #15719 (wave 1), whose commits it contains.

## Round 2: the points of the second review

1. **Double press**: done. Opening the parameter step, from Schedule… or from the row, arms the guards of `Dialog.tsx` for the second click and for the second tap. A fresh press and a key work at once.
2. **What was typed**: done. Identity, session and parameters are disabled while a press is worked on, in the list and in the parameter step, and come back as typed.
3. **`script_other_owner`**: done, in `scheduleBlock`, asked again after the read.
4. **`devices_unavailable`**: done. `several_owners` stays for organizations that are known to differ. The first device is checked through the list like any other one, so a single unknown device now takes two requests.
5. **Read permission**: done. The button needs `automations:read` and `automations:write`; fixtures corrected.
6. **`isCurrent`**: required, and the text in the hook says why.
7. **Translator**: passed for Schedule… and for Run Script.
8. **Request size**: tests for 100 and 101 unknown ids (one and two requests).

Texts for 3 and 4 are in all 8 locales. `origin/main` is merged (no conflict); wave 1 had nothing new.

## The contract as it is now, for waves 5 to 9

```ts
type ScheduleBlock = 'no_permission' | 'several_owners' | 'devices_unavailable'
  | 'partner_forbidden' | 'partner_script' | 'script_other_owner' | 'elevated';

useScheduleScript(): {
  available: boolean;
  blockFor(script, target): ScheduleBlock | null;
  schedule(request, opts: { isCurrent: () => boolean; listSelection?: unknown; keepKey?: (key: string) => void }): Promise<boolean>;
  busy: boolean;
  message: string | null;
}
```

- **`isCurrent` is required**: true while the dialog that was pressed is open and still shows this choice. When it is false after the read, nothing is stored or opened.
- **`blockFor`** gives the first reason in the order `no_permission`, `several_owners`, `partner_forbidden`, `partner_script` or `script_other_owner`, `elevated`. It never gives `devices_unavailable`: that is known only after the read and comes as `message`.
- **Hosts pass `orgId` of the script and, for a group, of the group.** A script whose `orgId` is absent is not blocked; the server decides. A group that is not partner-wide and has no `orgId` gives `checkFailed` (wave 7).
- **`busy`** is true from the press until the page is left or it is clear that it is not. **`message`** is the text `checking` during the read and afterwards the reason; it stays until the next press. **Wave 8** has a dialog of its own: show the message only for the choice that was pressed, hold the inputs while `busy`, and guard a step that opens where the button was.
- **`available`** is false while flows or the permissions are not read. A test that mocks `usePermissions` needs `automations:read` and `automations:write` for a button that can be pressed.
- **`ScheduleButton`**: `onPress(event)` now gets the click; a function without parameters still fits. Optional `describedBy`: the id of a text on the page; the button then draws none of its own.
- **Waves 5 and 9**: `prefill.from` is the address before `keepKey` ran, without an earlier `from=@…`. The link back brings no ticks unless it adds the key; the browser's Back does. If the person stays because of unsaved work, `keepKey` has run and its entry is deleted.

## What the plan asked for

- Rules (`scheduleRules.ts`): done, with every block, their order, identity, site and name.
- Reading the organization (`scheduleOwner.ts`): done, 100 ids per request.
- Hook (`useScheduleScript.ts`): done.
- Button (`ScheduleButton.tsx`): done, reason in sight and tied to the button.
- Picker, list and parameter step: done. No button inside a button; without `schedule` the row is drawn as before.
- Shared reason once above the list, script reason in its row: done. In the parameter step the reason stands above the parameters.
- No user of the picker and not `FixPickerModal.tsx` is changed: kept. `scriptSchedule.json` has two new keys (round 2).

## Other deviations

- Run controls and "back to the list" are disabled while a press of Schedule… is worked on.
- A single device without a known name is counted ("on 1 device"), not named by its id.
- When the script's saved identity is not known, the chosen one is always sent along.

## Tests and checks

| Command (in `apps/web`, except the last) | Result |
|---|---|
| `npx vitest run src/components/scripts/schedule src/components/devices/ScriptPickerModal src/components/fleet/FixPickerModal src/lib/__tests__ src/lib/i18n` | 85 files, 1452 passed, 1 todo (run in two parts: 209 and 1243) |
| `npx vitest run src/components/devices/useScriptRun src/components/devices/useDeviceRecordActions src/components/devices/DeviceGroupsPage src/components/software/ApplicationDevicesDrawer src/lib/flowPrefill` (users of the picker, unchanged) | 22 files, 324 passed |
| `pnpm pre-pr` | 60 passed, 0 failed, 0 skipped (with ESLint and the web typecheck) |

Run on the pushed head of round 2, with `origin/main` merged.

Seen red first: 76 tests against stubs without behaviour, then 8 more after the first review and 20 more in round 2, before their fix. In round 2 the test for the double tap failed at first because of its own mock; it was seen red for the right reason by taking out only the touch guard.

## Review

Review run: in-session reviewer subagent. 7 findings, none about a wrong or guessed owner.

- Fixed: a closed dialog kept its press; nothing was held while the page was being left; an old message stood beside another script; an earlier key in `from`.
- `isCurrent` and the reason for a removed device: settled in round 2.
- Left, see the decision: the text for a parameter that cannot be stored.
- Two missing tests added.

## To look at in a browser

No page shows the button before waves 6 to 8. Now:

1. Device record, **Run script**: the list looks as before and a click on a row runs.
2. A script with parameters: the parameter step has Cancel and Run Script only.
3. Fleet fix dialog, choose a script: as before.

Seen here in round 1 on a temporary page with made-up answers (removed, not committed): list with a failed read, all runs blocked, and at 390 px the dark list and the parameter step. No sideways scrolling. In the narrow parameter step the run button wraps to a second line.

## Not verified

- The whole web suite and the API unit suite (left to CI). No API file is changed.
- The button with a real API, and the editor opening filled in (wave 5).
- Round 2 in a browser: the double press is covered by tests with made-up events, not with a real mouse or finger.
- A real screen reader.

## Decisions for the owner

1. **A parameter that cannot be stored gives the text "The browser did not store the choice…"**, as the brief asks. The parameter form cannot produce such a value. Recommendation: leave it.
2. **A first device that answers 403 gives `devices_unavailable`**, as a device of a site without access does in the list. Recommendation: leave it.

## Refused calls

None.

## Release note

None (no visible change).
