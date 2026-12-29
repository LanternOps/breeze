# Handoff: wave 7, device groups page (#15673)

PR: #15781, https://github.com/LanternOps/breeze/pull/15781 (ready, to `main`)
Branch: `feature/15666-schedule-script-from-run-dialog/wave-15673`. Comes after #15767 (waves 1, 2, 5) and #15735 (wave 4); both are merged in, without conflicts.

**The contract is unchanged.** No name or behaviour of waves 4 and 5 was missing or wrong.

## What the plan asked for

| Item | State |
|---|---|
| **Schedule…** stores the group, not its devices | done, tested, seen in a browser |
| A partner-wide group makes a partner-wide flow | done, tested, seen in a browser |
| Partner-wide group without the right, or with a script of one organization: disabled with the reason | done, tested; the second seen in a browser |
| Partner-wide group beside an organization's group: disabled | done, tested, seen in a browser; also groups of two organizations |
| 1,200 devices: picker opens, running off with the number, line about the limit | done, tested, seen in a browser |
| 1,200 devices without flows or the right: the message of today, no picker | done, tested |
| No device: as today | done, tested |
| `ScriptRunGroup.orgId`, filled by the page from the group | done |
| A click that still arrives at the run path is stopped by `canRunPreview` | done, tested |
| Run unchanged, existing tests kept | no existing test was changed |

## Deviations

1. Above the limit the picker also stays closed for the reasons that concern the groups (several owners, no partner-wide right) and when a group's organization is not known. The plan names only flows and the right to schedule. Nothing could be done in that picker.
2. To find out whether the groups can be scheduled before a script is chosen, `blockFor` is asked with a script without organization and identity. `ownerOf` of `scheduleRules.ts` is used for the unknown organization. No rule is repeated.

## Added cases

Owner other than the header's; unknown organization at and above the limit; two groups with parameters and identity; script of another organization; elevated script; two quick presses; a refused store; a page that is not left; the late end of a press after Cancel and after a change of organization; rights that change while the number is read; exactly 500 devices.

## Look at in a browser

1. Device groups, tick one group, **Run script**, **Schedule…**: the editor shows the group, not a list of devices, with the focus on the time. Use the link back, then the browser's Back: no dialog reopens, and the group is no longer ticked (ticks come back only on the Devices list, wave 9).
2. The same with a script that has a parameter, from the parameter step.
3. A partner-wide group: the editor is set to all organizations.
4. A partner-wide group beside an organization's group: **Schedule…** is off with its reason, and running still works.
5. Groups with more than 500 devices: rows off with the number, **Schedule…** on.
6. **Save and enable** against a real API, which was not possible here.

## Review

In-session reviewer subagent: no blocking or high finding.

- Fixed: the picker with nothing to do above the limit when the organization is unknown; a test for the guard on the run path; tests for the late end of a press.
- Not changed: see decision 1.

## Checks

| Check | Result |
|---|---|
| Device groups page, `scripts/schedule`, `ScriptPickerModal` suites | 21 files, 405 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `flowPrefill`, `FlowEditorPage.prefill` | 80 files, 1346 passed, 1 todo |
| Web `tsc --noEmit` | passed on the first commit, and in `pre-pr` on the final code |
| `pnpm pre-pr` | 62 of 63 steps passed. The typecheck of `@breeze/api` ran out of memory and is left to CI; this wave holds no API file |
| Contract tests | not run separately: nothing they read was changed |

Seen red: 18 new tests before the code; 9 still red until the page passed `orgId`. Four cases were written after the code (listed in the PR).

Browser walk: Chromium with mocked answers, 1280 and 390 px, no page errors, no script request from **Schedule…**.

## Refused calls

None.

## Not verified

- After `pre-pr`, `origin/main` had moved by two commits and was merged. On that state only `DeviceGroupsPage.bulkScript` was run again (82 passed).
- The typecheck of `@breeze/api`.
- Save and enable against a real API.
- The page behind the dialog at 390 px: an open sidebar in the mocked session squeezed the page and the editor. The dialogs themselves were fine.
- Dark theme and a screen reader.
- The full unit and integration suites (left to CI).

## Decisions for the owner

1. **What a group leaves out is not said before Schedule….** The run question lists refused groups, members that wait for admission and devices at sites the person has no access to; **Schedule…** leaves before that question. The sentences there describe a run now ("They are left out"), so they were not copied to a schedule. The editor asks for the groups' verdicts itself (`/groups/execution-verdicts`); how it words them was not checked. Should the picker get a line of its own?
2. **One organization's group with more than 500 devices** can be scheduled, as the spec says, although nothing runs in an organization above 500. The only hint is the line about the limit. Keep it, or block that case?

## Release note

Scripts can be scheduled on device groups from the Device groups page. The flow follows the group: devices that join later are included.

# Round 2

Branch tip merged with `origin/main`, wave 5 and wave 4 before the push. Tests first for every point.

**For waves 6 and 8: `components/scripts/schedule/` changed here** (files of #15735). The contract's names stay; no host has to change.

| Point | State |
|---|---|
| 1. An identity the person may no longer choose | A new reason `identity` in `scheduleRules.ts`, asked at the press and after the read of the organization. It comes as `message`, not through `blockFor`, because a button does not know the identity in the dialog. `elevated` and its text are unchanged. Text in 8 locales |
| 2. Above the limit without `scripts:read` | The message of today, no picker; judged when the number arrives |
| 3. Devices at sites without access | The existing text in both steps, after the line about the limit when both apply |
| 4. Cancel while the page is being left | One guard for the whole page: no press counts until the navigation has settled, from any dialog. It is also asked before a press that was reading stores its choice. A person who stays can press again |
| 5. A press that ended without a word | `checkFailed` when the dialog is still open and is the one that was pressed; nothing when it is closed. The same when the person changed or flows were switched off meanwhile |
| The confirmed run sends the same request | Tested in four situations: beside **Schedule…**, without flows, without the right to schedule, after a press that did not leave the page |

Groups stay fixed when **Run script** is pressed, as asked.

## To know

- **Point 1, the way out:** in the list, "Script default" can be chosen again. In the parameter step the script's own identity is locked for this person by the shared `RunContextSelect`, so they go back to the list and choose "Script default" there. That component was not changed.
- A script that comes without its saved identity counts as "another identity" for a person who may not choose, because the flow would then carry one.
- **Point 3** is part of the `schedule` props of the picker, so the line is not in the dialog while flows are off. The run question has it as before.
- Decision 1 of round 1 is settled for other sites. Refused groups and members that wait for admission are still named in the run question only.

## Checks

| Check | Result |
|---|---|
| Device groups page, `scripts/schedule`, `ScriptPickerModal` | 21 files, 422 passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `flowPrefill`, `FlowEditorPage.prefill` | 109 files, 1978 passed, 1 todo |
| `pnpm pre-pr` | 62 of 63 passed; the typecheck of `@breeze/api` ran out of memory and is left to CI |
| On the final state, after the last fix and merges | `eslint` on the changed web files and the web `tsc --noEmit` passed; `pre-pr` as a whole was not repeated |

Seen red: 9 tests for points 1 to 3, 2 for points 4 and 5. The tests of the confirmed run, of a cancelled or failed navigation, of the closed dialog and of a press that was still reading when another one left were not seen red.

In a browser (mocked answers): the two lines in both steps at 390 px, and the way to the editor and back at 1280 px. Points 1, 2, 4 and 5 are covered by tests only. Refused calls: none.
