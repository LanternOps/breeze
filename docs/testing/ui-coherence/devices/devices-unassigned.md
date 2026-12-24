# `/devices/unassigned`: Unassigned devices

- Component: `components/devices/UnassignedDevicesPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the old page table, which cannot be reached any more; the steps of the assign dialog after the customer is chosen; how the page behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a: at most 50 rows, no filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | n/a: no customer yet | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. The page cannot be found by search, not even by its own name.
- Rule: 11. Mark: Fail.
- Evidence: `lib/navGates.ts:110` hides it unless the search knows the feature is on, and `components/layout/CommandPalette.tsx:625-636` never says so; the search words at `lib/paletteIndex.ts:46` are there but unused, verified in code.
- Cost: B. Size: S.
- Fix: pass the pre-assignment state to the search. Filed: . Fixed: .

### F2. The table of deploy keys is written by hand: no sorting and none of the shared list's column choices.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/deployKeys/DeployKeysPanel.tsx:305-319`, verified in code.
- Cost: C. Size: M.
- Fix: `ObjectList`. Filed: . Fixed: .

### F3. The number of devices waiting under a deploy key is plain text.
- Rule: 5. Mark: Partial.
- Evidence: `components/devices/deployKeys/DeployKeysPanel.tsx:339-341`, verified in code.
- Cost: C. Size: M.
- Fix: link it to the waiting devices of that key. Filed: . Fixed: .

### F4. The deploy key on a waiting device is plain text.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/UnassignedDevicesList.tsx:55`, verified in code.
- Cost: C. Size: S.
- Fix: link it to the Deploy keys tab. Filed: . Fixed: .

### F5. The empty list does not say what to do next.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/UnassignedDevicesList.tsx:119-127` has a title only, verified in code.
- Cost: C. Size: S.
- Fix: a description and a button to the Deploy keys tab in `EmptyState`. Filed: . Fixed: .

### F6. If the sites of the chosen customer do not load, the assign dialog shows an error without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/AssignParkedDeviceDialog.tsx:183-186`, verified in code.
- Cost: C. Size: S.
- Fix: the shared error state with Retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the failure stands in the site field with Retry, in place of "no sites".

### F7. The dialog that assigns several devices is not in the address, while the one for a single device is.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/UnassignedDevicesPage.tsx:110` and `:190`, against `:188`, verified in code.
- Cost: C. Size: S.
- Fix: write the hash when it opens. Filed: . Fixed: .

### F8. Some text on the page is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: the breadcrumbs are fixed text in `pages/devices/unassigned.astro`, verified in code.
- Cost: C. Size: S.
- Fix: translation keys. Filed: . Fixed: .

### F9. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/UnassignedDevicesPage.tsx:219-224`, in a larger size than its neighbours, verified in code.
- Cost: C. Size: S.
- Fix: `PageHeader`. Filed: . Fixed: .
