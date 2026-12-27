# Handoff: device pages (`fix/device-pages-say-more`)

PR: [#15480](https://github.com/LanternOps/breeze/pull/15480) to `main`, `Refs #14941, #14905`. Not merged, nothing closed.

Web only: nothing in `apps/api` or `packages/`, `components/layout`, `lib/navGates.ts`, `lib/paletteIndex.ts` or `components/shared`. One file outside `components/devices` and its pages needed a fix of its own: `components/endpointMessages/SendMessageDialog.tsx` replaced the whole address hash while open, which would have thrown away a comparison or a record's tab now that both open it. `components/tickets/DeviceTicketsTab.tsx` is a tab of the record.

The diff is 1,802 lines added and 563 removed in 66 files without locale files. Work on new findings stopped there, as the brief asks.

## Findings

| # | Finding | Result | Note |
|---|---|---|---|
| 1 | `/devices/[id]` F7 | fixed | The record and its open tab stay while the page reads again |
| 2 | `/devices/[id]` F17 | fixed | "Status", "Accept the risk of CVE…", "Mark CVE… as mitigated" |
| 3 | `/devices/[id]` F21 | fixed | One patch asks first and says that the device may restart |
| 4 | `/devices/[id]` F22 | fixed | Remediate and Remediate all ask, with the finding or the number, and say when the device is offline |
| 5 | `/devices/[id]` F23 | fixed | Unlinking asks; for a host it names how many others are unlinked |
| 6 | `/devices/groups` F5 | fixed | Every device of a static group has its actions menu |
| 7 | `/devices` F10 | fixed | The card names the customer while all customers are shown |
| 8 | `/devices` F11 | fixed | The link picker searches on the server |
| 9 | `/devices` F14 | fixed | The script question says how many are offline and will run later |
| 10 | `/devices/[id]` F11 | fixed | Alerts and Tickets say so (Alerts has "Show more"); Scripts says that older runs are not listed. Reading older script runs needs the API |
| 11 | `/devices/[id]` F15 | fixed | The script name is a link |
| 12 | `/devices/[id]` F20 | fixed | The tiles filter the list; the choice is in the address |
| 13 | `/devices/[id]` F24 | fixed | The counters use the server's totals |
| 14 | `/devices/groups` F6 | fixed | Row actions, selection and bulk actions as on the Devices page |
| 15 | `/devices/groups` F8 | fixed | A Move menu on each device; dragging still works |
| 16 | `/devices/groups` F11 | fixed | The policy dialog names the features that refuse the group before Apply |
| 17 | `/devices` F3 | fixed | Wake is in the row menu |
| 18 | `/devices` F5 | fixed | Same dialog and Undo from a row and a card |
| 19 | `/devices` F6 | fixed | One device: asked by name, with Undo. Several: the typed number, as before |
| 20 | `/devices` F7 | fixed | "Delete anyway" from a row too |
| 21 | `/devices` F8 | left | Selection in the grid is a change of the shared `ObjectList` and of the linked-group layout, larger than its label |
| 22 | `/devices/[id]` F18 | left | Two ways of writing the last contact (diff limit) |
| 23 | `/devices/[id]` F19 | left | Performance chart ranges, boot chart series and some Details messages (diff limit) |
| 24 | `/devices/[id]` F27 | left | The vulnerability dialog is a `Dialog` now. Left: software uninstall, key rotation, and the browser question of the monitor reset (`DeviceMonitoringTab.tsx`) |
| 25 | `/devices/compare` F9 | left | It already reads through the shared `useDeviceOptions`; there is no shared component for picking several devices |
| 26 | `/devices/compare` F10 | fixed | Shared names and colours |
| 27 | `/devices/compare` F12 | fixed | `#ids=…&metric=…&range=…`; old `?ids=` links still open |
| 28 | `/devices/compare` F13 | fixed | A dialog with the link to copy |
| 29 | `/devices/compare` F14 | fixed | It says that the browser blocked the window |
| 30 | `/devices/compare` F15 | fixed | `PageHeader` |
| 31 | `/devices/groups` F13 | fixed | The number is the link. For an all-customers group it is text while the switcher names one customer, because the Devices page would show fewer |
| 32 | `/devices/groups` F15 | fixed | "Policy: name" or "No policy", in all languages |
| 33 | `/devices/groups` F16 | fixed | The message is translated |
| 34 | `/devices/groups` F19 | fixed | `#create` and `#edit=<id>` |
| 35 | `/devices/groups` F21 | fixed | `PageHeader` |
| 36 | `/devices` F4 | fixed | Shut down (online only), Lock, Send message, Deploy software, Add to group |
| 37 | `/devices` F9 | fixed | The card's name is a link |
| 38 | `/devices` F15 | fixed | The message links to the waiting run |
| 39 | `/devices` F18 | left | Fixed for the add-device and manual-asset dialogs; the advanced filter still does not write its address |
| 40 | `/devices` F19 | left | The Add menu is an `ActionMenu`. The Groups menu has a search and switches, which no shared part offers |
| 41 | `/devices` F20 | fixed | Translated |
| 42 | `/devices` F21 | fixed | `PageHeader` |
| 43 | `/devices/unassigned` F4 | fixed | The key opens the keys of that name; text for a technician, who may not see them |
| 44 | `/devices/unassigned` F5 | fixed | Says what to do, with a link for a person who manages keys |
| 45 | `/devices/unassigned` F7 | fixed | `#assign=<id>,<id>` |
| 46 | `/devices/unassigned` F9 | fixed | `PageHeader` |
| 47 | `/devices/[id]` F16 | left | CVE ids are links; the policy's parent, the peripheral policy and the policy of a compliance check are left |
| 48 | `/devices/compare` F7 | fixed | An actions menu on each compared device |
| 49 | `/devices/unassigned` F3 | needs the API | The waiting devices carry the key's name, not its id |
| 50 | `/devices/[id]` F3 | was fixed already | The record has "Reboot when online". Shut down stays online only by the ruling written at the top of `DeviceActions.tsx` |
| 51 | `/devices/[id]` F1 | fixed | Lock, Send message, Add to group |
| 52 | `/devices/[id]` F13 | needs the API | Status is fixed; severity is left |
| 53 | `/devices/[id]` F14 | left | Fixed for the filters of Alerts and Vulnerabilities; the filters and pages of the other tabs are still lost on reload |

## Needs the API

- 10: script runs older than the newest 50 of a device.
- 49: the deploy key's id on a waiting device (`GET /pre-assignment/devices`). Names can repeat (a rotated key keeps its name), so a number cannot be made to open the same rows.
- 52: a severity on `GET /devices/:id/alerts`; the suppressed status there as well.
- 31: the number of a static group counts removed devices, which the Devices list hides by default.

## Review

Review run: in-session reviewer subagent. It found 11 points; 10 are changed:

1. Deploy key links changed the address but not the page: fixed (`HashLink`).
2. One ticked offline device: the shut down question did not say that it waits: fixed.
3. Deploy software from an all-customers group under one customer: no longer offered there.
4. Number of an all-customers group and the list it opens: fixed; removed devices of a static group are under "Needs the API".
5. Send message replaced the address hash: fixed.
6. `#edit=` lost when the first read fails: fixed.
7. Numbers around an all-customers list stayed old after an action: fixed.
8. The alert dates used the browser's days, the rows the site's: fixed.
9. "Show more" on alerts blanked the list: fixed.
10. A device removed from the comparison's menu stayed in it: fixed.
11. Left: for a Mac or an old agent, Lock on the record is disabled with the reason, while a row or card offers it and then gives the reason.

After the review the full folder run found one more fault of this branch, also fixed: the record no longer showed Deploy software, disabled with its reason, on a removed device.

Points 7, 9 and 10 have no test of their own.

## Checks

On the final commit, with the newest `main` merged:

| Check | Result |
|---|---|
| `vitest run src/components/devices` (two shards) | 404 files, 6,705 tests passed |
| `vitest run src/components/endpointMessages src/lib/i18n src/locales src/lib/__tests__ src/components/tickets/DeviceTicketsTab` | 112 files, 1,936 passed, 1 todo |
| `vitest run src/components/shared` (before the last merge, which changed no web code) | 101 files, 1,499 tests passed |
| `pnpm pre-pr` (contracts, eslint, `astro check` of web and docs) | 59 passed, 0 failed, 0 skipped |
| Docs search for changed controls | `features/devices.mdx` and `features/linked-profiles.mdx` updated |

Seen red on the old code, for the reason each test names: record 13 + 6 tests; list, grid and shared actions 6 + 13; groups 4 + 2; comparison 3 new (and 2 that were adapted); unassigned 4; after the review 6, and the deploy key click.

Old tests changed on purpose: removing or deleting one row asks by name instead of for a typed number; "Shutdown and Lock get no box" uses two devices; the Add menu has the role `menu`; an all-customers group offers row and bulk actions; the record's action table has Lock, Send message and Add to group. Three entries of `humanizedKeyBaseline.json` and one of `no-fixed-inset-overlay.txt` are gone because their cause is.

## Not verified

- Nothing was looked at in a browser. The widths 390, 1024 and 1280 px were not measured.
- Playwright specs were not run. None was changed: no test id they use has changed.
- The whole web suite, the API unit suite and the integration suites are left to CI.
- Translations were not read by native speakers.
- `apps/api/src/data/docsIndex.json` is built from the docs and was not rebuilt, because it is in `apps/api`.

## Look at in a browser

- `/devices/groups`: a static group with several devices (chips with Move and Actions) at 390 px; an all-customers group with "Show members", once with one customer in the switcher and once with all; the policy dialog with a group that a feature refuses.
- `/devices`: grid with all customers in the switcher (customer on the card, full actions menu); a row's menu on an online and an offline device; Remove and Delete permanently for one row (Undo); Add menu; the manual asset dialog's link picker.
- `/devices/[id]`: Alerts with more than 50 alerts and with dates; Vulnerabilities tiles and both dialogs; Linked Profiles of a VM host; Lock and Send message on a wide screen and a phone.
- `/devices/compare#ids=…`: header, device menus, Share with the clipboard refused, Export with pop-ups blocked.
- `/devices/unassigned`: empty, as a full partner administrator and as a technician; a deploy key's name; two ticked devices and Assign, then reload.
- The four new `PageHeader`s (Devices, Groups, comparison, Unassigned) at 390, 1024 and 1280 px.

## Decisions for the owner

- One row's permanent delete now asks by name with an Undo of a few seconds, as the card and the record did, instead of a typed number.
- Shut down is in the row menu and on the card only while the device is online, as on the record.
- `#edit=<group id>` is a new address form; the comparison moved from `?ids=` to `#ids=` (old links are read).
- Should Lock in a row be disabled with its reason, as on the record (review point 11)?

## Refused calls

None.

## Release note

Device pages: Breeze asks before it installs a patch, remediates or unlinks; one device has the same actions in the list, on its card, on its record, in a group and in a comparison; devices can be moved between groups without dragging; and tabs, filters and comparisons stay in the address.
