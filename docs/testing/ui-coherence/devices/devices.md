# `/devices`: Devices

- Component: `components/devices/DevicesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the import dialogs; what each role sees; every action on a network or manual row; the live behaviour of any action. `DeviceListView` is marked here once; the other device lists are checked for use only.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Fail | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. Connect is missing from a device's row, which offers only a remote terminal; for a remote desktop the technician opens the record first.
- Rule: 3. Mark: Partial.
- Evidence: `components/devices/list/deviceActions.ts:457-463` defines Connect as the row's one primary action; the page passes no handler for it, only one for the terminal (`components/devices/DevicesPage.tsx:2159-2170`), verified in code.
- Cost: A. Size: M.
- Fix: pass a Connect handler that uses the record's launcher. Filed: . Fixed: .

### F2. A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations.
- Rule: 8. Mark: Fail.
- Evidence: a search for `chedul` in `components/devices/ScriptPickerModal.tsx` finds nothing; the page opens that dialog at `components/devices/DevicesPage.tsx:2533-2540`, verified in code.
- Cost: A. Size: L.
- Fix: add a "when" choice to the one script dialog; scenario S8. Needs a spec: schedule choices are outside the shared-parts plan. Filed: . Fixed: .

### F3. Wake is missing from the row menu of an offline device.
- Rule: 3. Mark: Partial.
- Evidence: `components/devices/list/deviceActions.ts:399-407` needs an answer the row does not carry (`components/devices/list/deviceRowToLegacyDevice.ts:14-48`), verified in code.
- Cost: B. Size: M.
- Fix: add the wake answer to the list's rows. Filed: . Fixed: .

### F4. A row menu lacks Shut down, Lock, Send message, Deploy software and Add to group; for one device the technician ticks it and uses the bulk bar.
- Rule: 3. Mark: Partial.
- Evidence: `components/devices/list/deviceActions.ts:372-374`, `:382` and `:397-398`, verified in code.
- Cost: C. Size: S.
- Fix: add the row surface to those actions. Filed: . Fixed: .

### F5. Removing a device can be undone for five seconds from a grid card, but not from a list row.
- Rule: 9. Mark: Partial.
- Evidence: grid: `components/devices/DevicesPage.tsx:1071-1092`; list: `:1720-1727`, routed at `:2159-2166`, verified in code.
- Cost: B. Size: M.
- Fix: one path for one device, whichever view it starts from. Filed: . Fixed: .

### F6. Deleting one device for good asks for the typed count in the list, and gives a five-second undo in the grid.
- Rule: 9. Mark: Partial.
- Evidence: list: `components/devices/DevicesPage.tsx:1756-1765`; grid: `:1115-1131`, verified in code.
- Cost: B. Size: M.
- Fix: one path for one device, whichever view it starts from. Filed: . Fixed: .

### F7. When the uninstall is not confirmed, "Delete anyway" is offered from a grid card only; from the list the device is just reported as skipped.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:864-867` and `:2678-2690`, against `:1842-1850`, verified in code.
- Cost: B. Size: M.
- Fix: offer the same dialog from the list. Filed: . Fixed: .

### F8. In the grid nothing can be selected, so there are no bulk actions there.
- Rule: 5. Mark: Partial.
- Evidence: `components/shared/list/ObjectList.tsx:605-606` hands the rows over without selection; `components/devices/list/DeviceListView.tsx:1016-1035`, verified in code.
- Cost: B. Size: M.
- Fix: a tick box on the card, on the list's selection. Filed: . Fixed: .

### F9. A grid card's name is not a link, so it cannot be opened in a new tab.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/DeviceCard.tsx:302-304` and `:324-330`, verified in code.
- Cost: C. Size: S.
- Fix: `EntityLink`. Filed: . Fixed: .

### F10. With all customers in view, a grid card does not say whose device it is.
- Rule: 10. Mark: Partial.
- Evidence: `components/devices/DeviceCard.tsx:498` shows the site only, verified in code.
- Cost: B. Size: S.
- Fix: the organization link beside the site. Filed: . Fixed: .

### F11. A manual asset can be linked only to devices the list has already loaded.
- Rule: 5. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:2457`; used at `components/devices/ManualAssetModal.tsx:333-334`, verified in code.
- Cost: B. Size: S.
- Fix: the shared device picker, which searches on the server. Filed: . Fixed: .

### F12. Editing or removing a chip turns an "any of" filter into "all of", and the list changes without a word.
- Rule: 6. Mark: Partial.
- Evidence: `components/devices/DeviceFilterToolbar.tsx:388-397`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar keeps the operator. Filed: . Fixed: .

### F13. Nested conditions show no chip, and a filter made only of them shows no Clear either, so the list is narrowed without a sign.
- Rule: 6. Mark: Partial.
- Evidence: `components/devices/DeviceFilterToolbar.tsx:224-233`, `:706` and `:758`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar shows a filter it cannot draw as chips. Filed: . Fixed: .

### F14. The confirmation before a script run on several devices does not say how many are offline and will run it later.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:2542-2566`; the message afterwards says it for one device (`:829-837`) but not for several (`:839`), verified in code.
- Cost: B. Size: S.
- Fix: count the offline devices in the confirmation. Filed: . Fixed: .

### F15. The message after a queued script has no link to where the run waits.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:832-839`, verified in code.
- Cost: C. Size: S.
- Fix: a link to the runs in the message. Filed: . Fixed: .

### F16. When organizations, sites or groups do not load, their filters are empty and nothing says so.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:653-673` and `:685-688` only log, verified in code.
- Cost: B. Size: S.
- Fix: an error with Retry in the picker. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: a line above the list names the filter choices that could not be loaded, with Retry.

### F17. The script dialog shows a load error without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/ScriptPickerModal.tsx:392-395`, verified in code.
- Cost: C. Size: S.
- Fix: the shared error state with Retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the shared error state with Retry; the count of scripts is not shown for a failed read.

### F18. The advanced filter and the add-device dialogs do not change the address when opened, although the address can open the dialogs.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/DeviceFilterToolbar.tsx:320`; `components/devices/DevicesPage.tsx:2362-2363`, against the network asset at `:2364-2367`, verified in code.
- Cost: C. Size: S.
- Fix: write the hash when they open. Filed: . Fixed: .

### F19. The Add menu and the Groups menu are popovers written by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:173-289`; `components/devices/DeviceGroupMenu.tsx:300-311`, verified in code.
- Cost: C. Size: S.
- Fix: `ActionMenu` for Add; the filter bar's Groups menu for the other. Filed: . Fixed: .

### F20. Some text on the page is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:117`, `:617-618`, `:1177`, `:1182` and `:1570`, verified in code.
- Cost: C. Size: S.
- Fix: translation keys. Filed: . Fixed: .

### F21. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/DevicesPage.tsx:2309-2325`, verified in code.
- Cost: C. Size: S.
- Fix: `PageHeader`, once it can show the customer in the title. Filed: . Fixed: .
