# Handoff: the old device tables behind the shared device list

Branch `fix/old-device-tables-removed`, started from `origin/fix/small-pages-and-pax8-disconnect`. Compare with that branch, not with `main`. No pull request was opened, as asked; its text is below.

## Findings

| # | page | finding (its code, then a few words) | result | note |
|---|---|---|---|---|
| 1 | Device record, Linked Profiles (`DeviceLinkedProfilesTab.tsx`, `DeviceLinkedProfilesTable.tsx`) | 1, old table that cannot be reached | fixed | table file deleted |
| 1 | Device Groups, members of a partner group (`PartnerGroupDetails.tsx`) | 1, old table that cannot be reached | fixed | |
| 1 | Unassigned devices (`UnassignedDevicesPage.tsx`) | 1, old table that cannot be reached | fixed | |
| 1 | Software Inventory, application drawer (`DeviceDrawer.tsx`) | 1, old drawer that cannot be reached | fixed | the file is now a one-line re-export, see Decisions |
| 1 | Quarantined devices (`QuarantinedDevices.tsx`, `QuarantinedDevicesTable.tsx`) | 1, old table that cannot be reached | left | a later instruction took `components/admin/**` out of this work; see "What would have to go in the admin page" |
| 2 | all of the above | 2, what is left over | fixed, except the admin page | texts in 8 locales, tests, comments, baselines; the hook stays for two pages |

Nothing was "was fixed already" and nothing needs the API.

## Why each branch could not be reached

`useDeviceListPreview()` has one line: it returns `{ available: true, settled: true }`, a constant. It reads no flag, store or setting. So `!preview.available` and `!preview.settled` are always false. Each page took its answer only from this hook; no property or address key could choose the old table.

| file | what went | who else used it (`git grep`) |
|---|---|---|
| `DeviceLinkedProfilesTable.tsx` | the whole file: `DeviceLinkedProfilesTable`, its own `formatLastSeen`, `DAY_MS` | only `DeviceLinkedProfilesTab.tsx` |
| `DeviceLinkedProfilesTab.tsx` | the hook call, the "not settled" half of the loading condition, the choice between list and table | `LinkedProfile`, `orderedMembers`, `linkedProfileRow` stay: the new list uses them |
| `PartnerGroupDetails.tsx` | `LegacyPartnerGroupMembers`, type `GroupMember`, the "not settled" line, three imports | not exported, used only there. `groupApiErrorMessage` stays: `DeviceGroupsPage.tsx` uses it |
| `UnassignedDevicesPage.tsx` | the table with its toolbar, its own selection (`selected`, `toggle`, `allSelected`, `atCap`), `bulkOpen`, the second assign dialog, `formatDate` | not exported, used only there. `MAX_BATCH` is still used by `UnassignedDevicesList.tsx`, and is no longer exported |
| `DeviceDrawer.tsx` | `LegacyDeviceDrawer`, `DeviceRow`, `SiteRefusal`, the spinner while "not settled" | not exported, used only there. The default export stays for `SoftwareInventory.tsx` |
| locales, 8 languages | `devices`: 6 keys of `partnerGroups`, 3 of `unassignedDevices`, 7 of `deviceLinkedProfilesTab` (two of them, `fillSuccess` and `fillMutedForeground`, were used by nothing before either); `policies`: `software.deviceDrawer.hostname`, `.oS`, `.failedToFetchDevices`, `.deviceTotal_one`, `.deviceTotal_other` | none. `deviceDrawer.version` and `.lastSeen` stay, other columns use them |
| baselines | two lines of `no-new-device-tables.txt`, one line of `no-new-handwritten-selection.txt`, two entries of `humanizedKeyBaseline.json`, the pinned list in `no-new-device-tables.test.ts` (now empty) | |

## The old table could, the new list cannot

None of this changes with this branch: the old tables have not been shown since v0.133.0. Nothing was built for it.

| page | the old table could | the new list |
|---|---|---|
| Software drawer | "Last seen" was when the **software** was last seen on the device, and the newest stood first | "Last seen" is when the **device** was last seen. The answer still carries the software's own time (`projections.software.lastSeen`), and no column shows it |
| Software drawer | said that you have no access to the site, or that the site does not exist | the site is a filter condition, so by reading the code such a site answers with no rows and the drawer says "No devices found with this software." Read in the code, not tried. The page's site chip still says it |
| Software drawer | listed removed devices too | leaves them out |
| Software drawer | one row for each inventory record; OS as a standard column | one row for each device with its versions joined; OS can be chosen |
| Partner group members | listed removed devices that are still members | leaves them out, and a list on this page has no "Show removed" |
| Partner group members | all members on one page, the one added last first | paged, in the list's own order; "added" is not a column |
| Unassigned devices | "Select all" took the first 50 of a longer list, and ticking stopped at 50 | more than 50 can be ticked; Assign is then disabled and a line says why. The server holds at most 50 waiting devices for a partner, so this hardly occurs |
| Unassigned devices | the row whose assign dialog is open was highlighted | no highlight |
| Linked profiles | the row of the device you are on had a background, and rows not online were grey | "(this device)" as text; status as a chip |
| Linked profiles | "Never" for a device never seen; the date after one day; "v" before the agent version; the OS name written out | "Not reported" (a dash to see); the date after seven days; no "v"; an OS icon and the version |

## What was checked before each old test went

| old test | the same for the new list |
|---|---|
| `DeviceLinkedProfilesTab.test.tsx` | the file stays and now runs on the shared list. New: name with hostname below, link to the device, last seen |
| `PartnerGroupDetails.test.tsx`: error, Retry, empty, closes again | was there in `PartnerGroupDetails.list.test.tsx`; the server's reason is now checked too |
| same file: answer that is not JSON | new test |
| `UnassignedDevicesPage.test.tsx`: rights, MFA, system scope, key tab without the list, technician, German date | the file stays and now runs on the shared list |
| same file: 11 tests of rows, address, batch, cap, states and tabs | removed; `UnassignedDevicesPage.list.test.tsx` has each of them |
| `DeviceDrawer.test.tsx`, `DeviceDrawer.spacing.test.tsx` | removed. New in `ApplicationDevicesDrawer.test.tsx`: title and publisher, link to the device, empty, 403 and 404, a late answer for another site. "26 devices total" is gone with the old footer; the shared pager shows the range |
| `SoftwareInventory.siteDrawer.test.tsx` | the file stays and now reads the site from the device query |
| "preview off" and "not known yet" tests of the four pages | removed, they tested only the branch that is gone |

## What would have to go in the admin page

Not touched. Read on this branch:

- `QuarantinedDevices.tsx`: the import of the hook and of `LegacyQuarantinedTable`, `preview`, `legacyRefresh`, `refreshing` (so the Refresh button loses `disabled` and the turning icon), the spinner for "not settled" with the import `Loader2`, the choice between list and table. `refresh` becomes `setListRefreshKey((k) => k + 1)`. Two comments speak of the table before ("as the table before it", "the old table's").
- `QuarantinedDevicesTable.tsx`: the whole file. It is the only caller of `GET /agents/quarantined` in the web app.
- `quarantineActions.tsx` stays, the new list uses it. Only the old table reads the `busyId` it returns; inside, the Deny dialog still needs it.
- Texts under `quarantinedDevices` that only the table uses, 8 locales: `loading`, `retry`, `errors.fetch`, `errors.generic`, `table.hostname`, `table.os`, `table.actions`, `count_one`, `count_other`. Check `humanizedKeyBaseline.json` after that.
- `QuarantinedDevices.test.tsx` runs on the old table. Before it goes: `QuarantinedDevices.list.test.tsx` has the same for Approve, Deny, their failures and Refresh; by their titles I did not find there the server's reason in the message of a 403, and the messages for a device without a hostname. Move those two.
- `QuarantinedDevices.list.test.tsx`: the mock of the hook, and "(device_list_v2 on)" in its title.
- The old table could: show a spinner on the button while Approve runs, and a line with the number of devices. Check both against the new list.
- After that only `RemoteDeviceLauncherPage.tsx` uses the hook.

## Checks

| command | result |
|---|---|
| vitest `src/components/devices`, `src/components/software` | 526 files, 8817 tests passed |
| vitest `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 115 files, 2067 tests passed, 1 todo |
| vitest `src/components/shared` and the other tests that read the source from disk | 216 files, 3934 tests passed |
| `pnpm pre-pr` (lint, contracts, typecheck of API, web with `astro check`, docs) | 64 passed, 0 failed, 0 skipped |

Together 857 of the 3323 test files of the web app ran, among them all 202 that read the source from disk. After that run only two test files changed (one added check, one title); both ran again and passed, and `pnpm pre-pr` ran after the last change. Nothing was changed in the API, so its tests were not run.

Seen red:
- `no-new-device-tables` ("has no stale baseline entry") after each of the two tables went, and `no-new-handwritten-selection` (same) after the Unassigned table went; green when the line was deleted.
- The new tests check behaviour that exists, so they were seen red by breaking the code for a moment and putting it back: name and last seen of linked profiles; the server's reason and the unreadable answer of the members list; the site filter, publisher, empty text, 403, 404 and late answer of the software drawer.

Refused calls: none. Docs (`apps/docs/src/content/docs`) and Playwright specs were searched for the controls that went: none names them, nothing to change.

## Review

Review run: in-session reviewer subagent, over the diff against the start branch. No correctness finding and no change that a user sees. Two small ones, both fixed: the test for 403 and 404 promised more than it showed (renamed; the gap is in the table above), and one title said "last seen" without a check for a device never seen (added). One remark: `GET /software-inventory/:name/devices` has no caller in the web app any more (see Decisions).

## Deviations

- `components/admin/**` left out, after a change to the brief that came during the work.
- `no-new-handwritten-selection.txt` lost the line of `UnassignedDevicesPage.tsx`. The brief names only the other baseline, but the guard fails on a stale line.
- `LinkedProfilesList.tsx` and `UnassignedDevicesList.tsx`: one comment each that spoke of the old table, and `MAX_BATCH` is no longer exported.
- The review compared with the start branch, not with `origin/main`, because the start branch is not merged yet.

## Not verified

- No page was opened in a browser.
- The whole web suite was not run; CI does that. Playwright specs were not run.
- The site answer of the software drawer (table above) was read in the code, not tried.

## Look at in a browser

Nothing should look different from before. At 390, 1024 and 1280 px:

1. A device in a linked group, Linked Profiles tab: members in the shared list, "(this device)" on one; with a VM host the host first.
2. Device Groups, a group for all organizations, Show members: loads, then the members; an empty group says "No devices in this group."
3. Unassigned devices with two waiting devices: tick both, Assign, close; Assign on one row; Refresh; the Deploy keys tab and back.
4. Software Inventory, click an application: the drawer with its devices, also with a site chosen.

## For the next waves

- `useDeviceListPreview` has two callers left: `QuarantinedDevices.tsx` and `RemoteDeviceLauncherPage.tsx`. Who removes the last one deletes the hook and its mocks.
- The pinned list of `no-new-device-tables.test.ts` is empty: no page may join group A or B.
- Some tests of the Devices page still set `previewFeatures: ['device_list_v2']`, which nothing reads for the list any more. Not in this work's files.

## Release note

No visible change. The old device tables behind the shared device list, not shown since v0.133.0, were removed from Linked Profiles, partner group members, Unassigned devices and the Software Inventory drawer.

## Decisions for the owner

1. "Last seen" in the software drawer now means the device, not the software. Should a column show when the software was last seen? The answer already carries it.
2. `DeviceDrawer.tsx` stays as a one-line re-export of `ApplicationDevicesDrawer`, because `SoftwareInventory.tsx` and eight tests of other files name it. Taken: keep it. Removing it is a rename only.
3. `GET /software-inventory/:name/devices` has no caller in the web app any more. Taken: left alone, since API users may call it.
4. Removed devices that are still members of a partner group can no longer be seen on that page. Is that intended?

## Pull request text

Title: `refactor(web): remove the old device tables behind the shared device list`

````markdown
## Summary

The shared device list is the only device list since v0.133.0, but four places still carried their old table behind a check that always answers "yes". Those tables are gone. Nothing that a person sees changes.

- Linked Profiles tab, members of a partner group, Unassigned devices, and the device drawer of Software Inventory lose the old table and everything only it used.
- 21 texts go from each of the 8 locales, and the lines of these pages go from the guards' baselines. The pinned list of `no-new-device-tables` is now empty, so no page can go back.
- `useDeviceListPreview` stays for the two pages that still ask it: Quarantined devices and the remote device launcher. `DeviceDrawer.tsx` stays as a one-line re-export, so that its importers stay as they are.

## Linked Issues

Refs #14941, #14905

## Merge Danger

**Door:** two-way

**Blast radius:** four device lists in the web app

## Type of Change

- [x] Refactor (no behavior change)

## Testing

Each test of an old table was compared with the tests of the new list before it went. Files that tested more than the table (rights, refusals, dialogs, tabs) now run on the shared list. New tests cover what only the old ones checked: an answer that cannot be read for group members; name, link and last seen of linked profiles; title, empty list, refusals and a late answer in the software drawer. The new tests were seen to fail with the code broken on purpose.

| command | result |
|---|---|
| vitest `src/components/devices`, `src/components/software` | 526 files, 8817 tests passed |
| vitest `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 115 files, 2067 tests passed, 1 todo |
| vitest `src/components/shared` and the other tests that read the source from disk | 216 files, 3934 tests passed |
| `pnpm pre-pr` (lint, contracts, typecheck of API, web with `astro check`, docs) | 64 passed, 0 failed, 0 skipped |

**Not verified**
- Not opened in a browser.
- The rest of the web suite is left to CI. The Playwright specs were not run; none names a control that went.

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] UI coherence: no page added; page types unchanged; the shared parts are `DeviceListView` and `ObjectList`. Adds 0 hand-written tables, overlays, tab strips, search boxes and formatters; removes 4 tables and 2 local date formatters.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbutAbDEvbVjKYSRGUi4
````
