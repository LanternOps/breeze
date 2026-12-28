# Devices

Marked in code at: `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/devices/[id]`](devices-id.md)<br>`pages/devices/[id].astro` | `DeviceDetailPage` | Record | done | not run | 28 |
| [`/devices/compare`](devices-compare.md)<br>`pages/devices/compare.astro` | `DeviceCompare` | Overview | done | not run | 15 |
| [`/devices/groups`](devices-groups.md)<br>`pages/devices/groups.astro` | `DeviceGroupsPage` | List | done | not run | 22 |
| [`/devices`](devices.md)<br>`pages/devices/index.astro` | `DevicesPage` | List | done | not run | 21 |
| [`/devices/unassigned`](devices-unassigned.md)<br>`pages/devices/unassigned.astro` | `UnassignedDevicesPage` | List | done | not run | 9 |

## Notes for the reviewer

- `/devices/network/[id]` belongs to [monitoring and discovery](../monitoring-discovery/README.md); posture and time belong to [dashboard and reports](../dashboard-reports/README.md).
- `/devices/compare` is a preview feature: it renders only while the server previews it.
- `DeviceListView` is marked once, on `/devices`. The other pages are checked for how they mount it.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred.

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/devices/[id]`](devices-id.md) F9 | 15 | When the security status cannot be read, the Security tab says there is no security data and shows no error. | A | S | |
| 2 | [`/devices/compare`](devices-compare.md) F1 | 9 | The performance chart is drawn from invented numbers and looks like a measurement. | A | S | |
| 3 | [`/devices/groups`](devices-groups.md) F3 | 15 | The script dialog for groups offers only the first 50 scripts, and an empty choice when the read fails. | A | S | |
| 4 | [`/devices/compare`](devices-compare.md) F2 | 15 | The software, patch and configuration sections are always empty, and the page says "No shared software" and "No configuration differences" as if it had looked. | A | M | |
| 5 | [`/devices/groups`](devices-groups.md) F1 | 8 | Running a script on a group uses a dialog of its own: no parameters, no run-as choice, no time. | A | M | |
| 6 | [`/devices`](devices.md) F1 | 3 | Connect is missing from a device's row, which offers only a remote terminal; for a remote desktop the technician opens the record first. | A | M | |
| 7 | [`/devices/[id]`](devices-id.md) F3 | 9 | Reboot and Shut down are refused here while the device is offline, but the list queues the same reboot. | B | S | |
| 8 | [`/devices/[id]`](devices-id.md) F7 | 9 | After a maintenance change, a move to another site or customer, or a wake, the whole record is replaced by a spinner and the open tab starts again. | B | S | |
| 9 | [`/devices/[id]`](devices-id.md) F8 | 13 | The record does not show which device groups the device is in. | B | S | |
| 10 | [`/devices/[id]`](devices-id.md) F10 | 15 | Vulnerabilities, OneDrive, Peripherals and the recovery keys show a load error without Retry. | B | S | |
| 11 | [`/devices/[id]`](devices-id.md) F17 | 4 | The Vulnerabilities tab shows unfinished labels: "Status Label", "Accept Title" and "Mitigate Title". | B | S | |
| 12 | [`/devices/[id]`](devices-id.md) F21 | 9 | Installing one patch starts at once, while installing all pending ones warns that the device may restart. | B | S | |
| 13 | [`/devices/[id]`](devices-id.md) F22 | 9 | Remediate and Remediate all on the Vulnerabilities tab start without a confirmation. | B | S | |
| 14 | [`/devices/[id]`](devices-id.md) F23 | 9 | Unlinking a VM host removes the whole group without asking; only a hover title says so. | B | S | |
| 15 | [`/devices/[id]`](devices-id.md) F28 | 15 | On a failed read, Backup, Peripherals and Playbooks show an error and, below it, content that says there is nothing: "assign a backup policy", zero events, no runs. | B | S | |
| 16 | [`/devices/compare`](devices-compare.md) F3 | 15 | Memory and storage always read "Unknown". | B | S | |
| 17 | [`/devices/compare`](devices-compare.md) F4 | 15 | When a device cannot be read, the page compares placeholder values for it, under an error line without Retry. | B | S | |
| 18 | [`/devices/compare`](devices-compare.md) F5 | 9 | Clear all does not clear: the first two devices are chosen again at once. | B | S | |
| 19 | [`/devices/compare`](devices-compare.md) F6 | 2 | The compared devices are plain text; opening one means searching for it. | B | S | |
| 20 | [`/devices/compare`](devices-compare.md) F8 | 10 | The page does not say which customer each device belongs to, though devices of several customers can be compared. | B | S | |
| 21 | [`/devices/groups`](devices-groups.md) F4 | 15 | A static group shows only members that are among the first 500 devices; the rest are missing without a word, and a group can say "Drop devices here" next to a count above zero. | B | S | |
| 22 | [`/devices/groups`](devices-groups.md) F5 | 1 | The devices of a static group are drawn as chips without a link or an action. | B | S | |
| 23 | [`/devices/groups`](devices-groups.md) F14 | 10 | With all customers in view, a group does not say whose it is. | B | S | |
| 24 | [`/devices`](devices.md) F10 | 10 | With all customers in view, a grid card does not say whose device it is. | B | S | |
| 25 | [`/devices`](devices.md) F11 | 5 | A manual asset can be linked only to devices the list has already loaded. | B | S | |
| 26 | [`/devices`](devices.md) F14 | 9 | The confirmation before a script run on several devices does not say how many are offline and will run it later. | B | S | |
| 27 | [`/devices`](devices.md) F16 | 15 | When organizations, sites or groups do not load, their filters are empty and nothing says so. | B | S | |
| 28 | [`/devices/unassigned`](devices-unassigned.md) F1 | 11 | The page cannot be found by search, not even by its own name. | B | S | |
| 29 | [`/devices/[id]`](devices-id.md) F2 | 8 | A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations. | A | L | |
| 30 | [`/devices/groups`](devices-groups.md) F2 | 8 | A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations. | A | L | |
| 31 | [`/devices`](devices.md) F2 | 8 | A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations. | A | L | |
| 32 | [`/devices/[id]`](devices-id.md) F1 | 3 | The record has no Lock, Send message or Add to group action; the list has them in its bulk bar. | B | M | |
| 33 | [`/devices/[id]`](devices-id.md) F6 | 15 | When the record does not load, the only way on is Go back: there is no Retry, and no access reads the same as a server fault. | B | M | |
| 34 | [`/devices/[id]`](devices-id.md) F11 | 13 | The Alerts, Tickets and Scripts tabs stop at the newest 50 rows and do not say so. | B | M | |
| 35 | [`/devices/[id]`](devices-id.md) F13 | 6 | The Alerts tab can be filtered by date only, not by status or severity. | B | M | |
| 36 | [`/devices/[id]`](devices-id.md) F14 | 12 | Filters and pages inside several tabs are lost on reload and are not in a shared link. | B | M | |
| 37 | [`/devices/[id]`](devices-id.md) F15 | 2 | A script's name in the Scripts tab is plain text; to open the script the technician searches for it again. | B | M | |
| 38 | [`/devices/[id]`](devices-id.md) F20 | 5 | The Vulnerabilities tab shows how many findings are critical or high, but cannot show only those. | B | M | |
| 39 | [`/devices/[id]`](devices-id.md) F24 | 13 | The 24-hour counters on the Peripherals tab count only the last 50 events, so a busy device shows too few. | B | M | |
| 40 | [`/devices/[id]`](devices-id.md) F25 | 11 | Searching for a record tab by its name, such as Event Log or Boot performance, does not lead to the tab. | B | M | |
| 41 | [`/devices/[id]`](devices-id.md) F26 | 11 | A device cannot be found by serial number or address in the global search. | B | M | |
| 42 | [`/devices/groups`](devices-groups.md) F6 | 3 | The devices of a group for all customers are in the shared list, but without row actions or selection. | B | M | |
| 43 | [`/devices/groups`](devices-groups.md) F7 | 15 | The chooser of a static group's members offers only the first 500 devices and is silently empty when the read fails. | B | M | |
| 44 | [`/devices/groups`](devices-groups.md) F8 | 9 | On the page, a device is moved between groups only by dragging, and a move that worked says nothing. | B | M | |
| 45 | [`/devices/groups`](devices-groups.md) F9 | 13 | There is no search, sorting or paging over the groups. | B | M | |
| 46 | [`/devices/groups`](devices-groups.md) F11 | 6 | The policy dialog does not say which features refuse the chosen group; that comes only after Apply. | B | M | |
| 47 | [`/devices`](devices.md) F3 | 3 | Wake is missing from the row menu of an offline device. | B | M | |
| 48 | [`/devices`](devices.md) F5 | 9 | Removing a device can be undone for five seconds from a grid card, but not from a list row. | B | M | |
| 49 | [`/devices`](devices.md) F6 | 9 | Deleting one device for good asks for the typed count in the list, and gives a five-second undo in the grid. | B | M | |
| 50 | [`/devices`](devices.md) F7 | 9 | When the uninstall is not confirmed, "Delete anyway" is offered from a grid card only; from the list the device is just reported as skipped. | B | M | |
| 51 | [`/devices`](devices.md) F8 | 5 | In the grid nothing can be selected, so there are no bulk actions there. | B | M | |
| 52 | [`/devices`](devices.md) F12 | 6 | Editing or removing a chip turns an "any of" filter into "all of", and the list changes without a word. | B | M | |
| 53 | [`/devices`](devices.md) F13 | 6 | Nested conditions show no chip, and a filter made only of them shows no Clear either, so the list is narrowed without a sign. | B | M | |
| 54 | [`/devices/[id]`](devices-id.md) F12 | 1 | The Alerts and Tickets tabs draw their own rows, with fewer columns and actions than the Alerts and Tickets lists. | B | L | |
| 55 | [`/devices/groups`](devices-groups.md) F12 | 2 | A group's name does not open anything. | B | L | |
| 56 | [`/devices/[id]`](devices-id.md) F18 | 4 | The same last contact is written in two ways on one page: "25m ago" in the figures and, for an offline device, the shared wording in the header. | C | S | |
| 57 | [`/devices/[id]`](devices-id.md) F19 | 4 | Some text on the page is English in every language. | C | S | |
| 58 | [`/devices/[id]`](devices-id.md) F27 | 14 | Software uninstall, the vulnerability dialog and key rotation are overlays written by hand, and the monitor reset uses the browser's own dialog. | C | S | |
| 59 | [`/devices/compare`](devices-compare.md) F9 | 1 | The page has its own device picker, which writes "Unknown" for every version and calls any unknown system Windows. | C | S | |
| 60 | [`/devices/compare`](devices-compare.md) F10 | 4 | The page has its own table of status names and colours. | C | S | |
| 61 | [`/devices/compare`](devices-compare.md) F11 | 11 | The page cannot be found by search. | C | S | |
| 62 | [`/devices/compare`](devices-compare.md) F12 | 12 | The measure and time range are lost on reload, and the chosen devices are in the query string instead of the hash. | C | S | |
| 63 | [`/devices/compare`](devices-compare.md) F13 | 14 | Share falls back to the browser's own prompt. | C | S | |
| 64 | [`/devices/compare`](devices-compare.md) F14 | 9 | Export to PDF does nothing when the browser blocks the window. | C | S | |
| 65 | [`/devices/compare`](devices-compare.md) F15 | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 66 | [`/devices/groups`](devices-groups.md) F13 | 5 | The device count is plain text; the way to the devices is a separate button. | C | S | |
| 67 | [`/devices/groups`](devices-groups.md) F15 | 4 | The policy line reads "Group assignment: None", which is not the name of the thing and is English in every language. | C | S | |
| 68 | [`/devices/groups`](devices-groups.md) F16 | 4 | Some text on the page is English in every language. | C | S | |
| 69 | [`/devices/groups`](devices-groups.md) F17 | 9 | The message after a queued script has no link to where the run waits. | C | S | |
| 70 | [`/devices/groups`](devices-groups.md) F18 | 11 | Searching for "smart group" or "custom view" does not find the page. | C | S | |
| 71 | [`/devices/groups`](devices-groups.md) F19 | 12 | Opening the create or edit dialog does not change the address, although `#create` opens one. | C | S | |
| 72 | [`/devices/groups`](devices-groups.md) F20 | 15 | A read without permission looks like any other error, and a filter without a match offers no way to clear it. | C | S | |
| 73 | [`/devices/groups`](devices-groups.md) F21 | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 74 | [`/devices/groups`](devices-groups.md) F22 | 2 | A group shows the name of its configuration policy but does not link it. | C | S | |
| 75 | [`/devices`](devices.md) F4 | 3 | A row menu lacks Shut down, Lock, Send message, Deploy software and Add to group; for one device the technician ticks it and uses the bulk bar. | C | S | |
| 76 | [`/devices`](devices.md) F9 | 2 | A grid card's name is not a link, so it cannot be opened in a new tab. | C | S | |
| 77 | [`/devices`](devices.md) F15 | 9 | The message after a queued script has no link to where the run waits. | C | S | |
| 78 | [`/devices`](devices.md) F17 | 15 | The script dialog shows a load error without Retry. | C | S | |
| 79 | [`/devices`](devices.md) F18 | 12 | The advanced filter and the add-device dialogs do not change the address when opened, although the address can open the dialogs. | C | S | |
| 80 | [`/devices`](devices.md) F19 | 14 | The Add menu and the Groups menu are popovers written by hand. | C | S | |
| 81 | [`/devices`](devices.md) F20 | 4 | Some text on the page is English in every language. | C | S | |
| 82 | [`/devices`](devices.md) F21 | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 83 | [`/devices/unassigned`](devices-unassigned.md) F4 | 2 | The deploy key on a waiting device is plain text. | C | S | |
| 84 | [`/devices/unassigned`](devices-unassigned.md) F5 | 15 | The empty list does not say what to do next. | C | S | |
| 85 | [`/devices/unassigned`](devices-unassigned.md) F6 | 15 | If the sites of the chosen customer do not load, the assign dialog shows an error without Retry. | C | S | |
| 86 | [`/devices/unassigned`](devices-unassigned.md) F7 | 12 | The dialog that assigns several devices is not in the address, while the one for a single device is. | C | S | |
| 87 | [`/devices/unassigned`](devices-unassigned.md) F8 | 4 | Some text on the page is English in every language. | C | S | |
| 88 | [`/devices/unassigned`](devices-unassigned.md) F9 | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 89 | [`/devices/[id]`](devices-id.md) F4 | 9 | A disabled item under More actions explains itself only in a hover title, and Refresh gives no reason at all. | C | M | |
| 90 | [`/devices/[id]`](devices-id.md) F5 | 14 | The More menu and the phone sheet are built by hand beside `ActionMenu`. | C | M | |
| 91 | [`/devices/[id]`](devices-id.md) F16 | 2 | Vulnerability ids, a configuration policy's parent and a peripheral policy are plain text, and a compliance check does not name its policy. | C | M | |
| 92 | [`/devices/compare`](devices-compare.md) F7 | 3 | Nothing can be done to a device from the comparison. | C | M | |
| 93 | [`/devices/groups`](devices-groups.md) F10 | 6 | The owner and review filters are buttons of their own instead of the filter bar. | C | M | |
| 94 | [`/devices/unassigned`](devices-unassigned.md) F2 | 13 | The table of deploy keys is written by hand: no sorting and none of the shared list's column choices. | C | M | |
| 95 | [`/devices/unassigned`](devices-unassigned.md) F3 | 5 | The number of devices waiting under a deploy key is plain text. | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S1, reach another customer's device from any page in one search, without touching the organization switcher: passes in code. The search asks for every customer (`components/layout/CommandPalette.tsx:423-428`); it matches names, not serial numbers
- S4, filter devices to "has application X at version Y, on Windows", run a script on the result, and save the filter as a group from that page: passes in code. The filter has the application and its version (`components/filters/filterFields.ts:100-103`), the bulk run and Save as group are on the page (`components/devices/DeviceFilterToolbar.tsx:524-538`)
- S5, apply a configuration policy to that group, then edit the rule and have the policy follow: partly, in code. The policy is applied from the groups page (`components/devices/DeviceGroupsPage.tsx:704-731`); features that refuse the group say so only after Apply ([groups](devices-groups.md) F11). Whether the policy follows an edited rule was not run
- S7, queue a script for an offline device from the device's own page and see it waiting: passes in code. Run script stays on for an offline device (`components/devices/DeviceActions.tsx:521-527`) and the page opens the waiting run (`components/devices/DeviceDetailPage.tsx:861-873`)
- S8, schedule the same script weekly from the dialog that runs it now: fails. The dialog has no time choice ([devices](devices.md) F2)
- S13, define a group once for every customer and run a script or a deployment against it: partly, in code. A script runs on a group for all customers from the groups page (`components/devices/DeviceGroupsPage.tsx:601-651`), without parameters or a time ([groups](devices-groups.md) F1, F2); the deployment was not checked here
