# Handoff: wave 9 "Ticks come back" (#15675)

PR: #15803, https://github.com/LanternOps/breeze/pull/15803 (ready, base `main`, after #15767, #15735, #15793)

## Round 2

Head: `c3e0aac82a`, one push. The four points, each with tests that were red first (12 in all):

1. **No trial write.** `storableSelection` only measures the size now. `putFlowPrefill` tries the choice with the ticks once, without making room, and then the choice alone, which makes room as in wave 1. No other choice is deleted for ticks.
2. **The ticks never stop the editor.** The same second try covers a long parameter, and ticks that are no JSON.
3. **A waiting restore is over with its address.** Before a deferred restore `ObjectList` asks the new optional `stillStored()`. The Devices page reads the key, the person and the entry again there.
4. **Changed ticks leave the entry.** New `dropListSelection` in `flowPrefill.ts`; the choice and the draft stay. A refresh of the list, which unticks, counts as a change.

Beyond the four points, one addition in `flowPrefill.ts`: without the trial no room is reserved for the editor's draft any more. So when `updateFlowPrefill` is refused, it writes the draft without the ticks. Work typed in the editor is worth more than the ticks.

Not changed: "all matching", and the rule for exclusions with another total. `useScheduleScript.ts` is not changed, so `wave-15673` (#15781) was not merged; `git merge-tree` with it shows no conflict.

Checks of this round, in `apps/web` with `npx vitest run`:

| Suites | Result |
|---|---|
| `src/components/shared/list src/components/devices/list src/lib/listReturn` | 52 files, 1294 passed |
| `src/components/devices/DevicesPage src/components/flows` | 55 files, 1334 passed |
| `src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `src/lib/i18n src/lib/flowPrefill src/components/scripts/schedule useScriptRun useListDeviceActions DeviceDetailPage ApplicationDevicesDrawer PartnerDevices` | 64 files, 1089 passed |

- `pnpm pre-pr`: 62 passed, 1 failed: the typecheck of `@breeze/api` ran out of memory again, without a type error. Left to CI; no API file changes in this wave.
- Browser walk with mocked answers, 1360 px and 390 px: all steps of round 1, and schedule, Back, clear, Forward, link: none ticked, no key in the address. A nearly full store, the long parameter and the change of person are covered by tests only.
- No reviewer subagent was run in this round.
- `main` got three commits just before the push. They touch no file of this PR and merge without a conflict; they are not merged in, to keep it at one push.

**Decision for the owner.** Ticks make no room, so in a tab whose store is nearly full of large selections the next **Schedule…** opens the editor, but Back shows no ticks. Entries go after a save, at sign-out and after 24 hours. Alternative: let ticks take the place of the ticks, not the choices, of older entries.

The sections below are from round 1; where they differ, this one counts.

## Deviations from the plan

- Two new helper files that the plan does not name: `apps/web/src/lib/listReturn.ts` (address and size rules) and `apps/web/src/components/devices/useTicksForReturn.ts` (the "already restored" note of the Devices page).
- `selectionStore` has two more optional members, `onRestored` and `onChanged`. `restore` has an optional second argument: the rows on the page now and the total now.
- The page tests are in the new `DevicesPage.ticks.test.tsx`, not in `DevicesPage.listV2.test.tsx`, because that file mocks the list.
- The key leaves the address once the ticks differ from the stored ones, so a reload does not bring old ticks back.
- "All matching" with exclusions is not restored when the total has changed, because the number in the bar would be wrong.

## What the plan asked and where it stands

- Back and the link at the top show the same ticks, filter and page, without a dialog: done.
- `snapshot()` and `restore()` in `useListSelection`: done.
- Optional `selectionStore` on `ObjectList` and `DeviceListView`; only the Devices page passes it, and not when it is hosted: done.
- Restore once, after the address was read and the first current rows are there: done.
- `leaving` goes to `useScriptRun`, which is unchanged: done.
- Entry of another person, too old, gone after a save, or too large: no ticks, `from` removed, no message: done.
- The store refuses the selection: the editor opens, and the ticks are left out: done.
- 500 ticked rows with facts: under half of the size limit of 2,000,000 characters, so they come back (tested).
- The one change in the flow editor (`FlowEditorPage.tsx`): the link at the top carries the key, for the Devices list only: done.
- Hash format of lists: unchanged.
- Existing test changed: one, "the link at the top leads back to the page the person came from" in `FlowEditorPage.prefill.test.tsx`; it now expects the key in the link.

## What a person should look at in a browser

1. Devices, filter to Windows, tick two devices on page 1 and one on page 2.
2. **Run script**, choose a script, **Schedule…**. The editor says it is filled in for 3 devices.
3. Browser Back: "3 selected", same filter and page, no dialog. Forward: the editor as it was.
4. The link at the top of the editor: the same as Back.
5. Clear the selection and reload: nothing is ticked.
6. Schedule again, save the flow, press Back: no ticks and no `from` in the address.
7. The same with "select all matching", and at phone width.

## Release note

Back from the flow editor keeps the devices you had ticked.

## Review

Review run: in-session reviewer subagent. Five findings: three fixed (count of "all matching" with exclusions, room for a large selection, key left in the address after a change), two kept (see decisions).

## Checks

In `apps/web`, `npx vitest run`, on the head of the PR:

| Suites | Result |
|---|---|
| `src/components/shared/list src/components/devices/list src/lib/listReturn` | 52 files, 1294 passed |
| `src/components/devices/DevicesPage src/components/flows` | 55 files, 1326 passed |
| `src/lib/__tests__` | 54 files, 869 passed, 1 todo |
| `src/lib/i18n src/lib/flowPrefill src/components/scripts/schedule useScriptRun useListDeviceActions DeviceDetailPage ApplicationDevicesDrawer` | 63 files, 1080 passed |
| `src/components/partner/PartnerDevices` | 1 file, 3 passed |
| eslint on the changed web files; `astro check` | no errors |

- `pnpm pre-pr`: 62 passed, 1 failed. The failure is the typecheck of `@breeze/api`, which was ended because memory ran out; it gave no type error. It is left to CI. This run was before the last merge of wave-15672 (three web files); after that merge the rows above were run.
- Browser walk with mocked answers in Chromium, at 1360 px and 390 px: every step as described above, except "select all matching", which only tests cover. It was not repeated after that last merge.

Seen red first: 26 tests for the missing functions and two files that could not import; the page tests before `DevicesPage` was wired; the link test before the editor change; 4 tests for the review fixes.

Refused calls: none.

## Not verified

- A real API, Firefox, Safari.
- The whole web and API unit suites, API contract tests, integration suites and E2E (no API file changes in this wave).
- The typecheck of `@breeze/api`.
- The results of CI and of the security review on the PR.

A React notice, "This root received an early update, before anything was able hydrate", is in the console on each full load of `/devices`. It is there without this wave too. On Back after a save it came once or twice from run to run with this wave, and once in the single run without it.

## Decisions for the owner

- Ticks of rows on other pages come back as they were stored. A device that was removed or moved meanwhile is refused by the server, as for every older tick. Alternative: read those rows again first.
- Ticks on rows that are folded into another row after Back (multi-boot profiles, guests under their host) are dropped, the list's own rule for rows it does not draw. The bar shows the number that is left.

## Conflicts with other branches (`git merge-tree` with the head of the PR)

- `feature/15690-device-questions-on-devices-list/wave-15706`: `packages/shared/src/constants/deviceListColumns.ts`. It is there with `main` alone too, not from this wave. Take `...ONEDRIVE_FACT_SORT_KEYS` and add `'onedrive.kfmShare'` to that constant in `packages/shared/src/deviceFacts/onedrive.ts`, where it is missing.
- `feature/15691-one-network-asset-list/wave-15697`: the import lines in `apps/web/src/components/shared/list/ObjectList.tsx`. Keep `import { useListSelection, type SelectionSnapshot } from './useListSelection';` and `import { useListState } from './useListState';`. The rest merges by itself; the restore waits for that branch's `ready`, because no rows count as loaded before it.
