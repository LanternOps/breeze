# `/onedrive`: OneDrive

- Component: `components/onedrive/OneDriveFleetPage.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the shared device list itself (marked on `/devices`); a device's OneDrive tab; how the page behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

Shared faults (see [the area README](README.md#shared-faults)): SF6 (rule 13).

## Findings

### F1. With all organizations selected, the list does not show whose device each row is until the user adds the column.
- Rule: 10. Mark: Partial.
- Evidence: the default columns are the name and the seven OneDrive columns (`components/onedrive/onedriveDeviceList.tsx:62`); the column exists (`components/devices/list/deviceColumns.tsx:109-112`) but is not shown by default (`:292`), verified in code.
- Cost: B. Size: S.
- Fix: Organization among the default columns when the list spans organizations. Filed: . Fixed: .
- Belongs to: this area.

### F2. The four tiles count devices but do not filter the list, though the list has a quick filter for three of them.
- Rule: 5. Mark: Partial.
- Evidence: `components/onedrive/OneDriveFleetPage.tsx:98-129`; the pairs are named in `components/onedrive/onedriveDeviceList.tsx:250-254`, verified in code.
- Cost: B. Size: S.
- Fix: A tile sets its quick filter. Filed: . Fixed: .
- Belongs to: this area.

### F3. The empty page says to enable OneDrive Helper on a configuration policy, without a link to the policies.
- Rule: 15. Mark: Partial.
- Evidence: `components/onedrive/OneDriveFleetPage.tsx:48-50` and `:79-81`, verified in code.
- Cost: B. Size: S.
- Fix: `EmptyState` with a button to Configuration policies. Filed: . Fixed: .
- Belongs to: this area.

### F4. What the page shows cannot be opened in Devices or kept as a device group, because no OneDrive value is in the shared filter catalog.
- Rule: 7. Mark: Partial.
- Evidence: `components/onedrive/onedriveDeviceList.tsx:39-49`, verified in code.
- Cost: B. Size: M.
- Fix: Put the OneDrive fields in the catalog. Filed: . Fixed: .
- Belongs to: this area.

### F5. The title and the description of the page are English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `pages/onedrive.astro:9-12`, verified in code.
- Cost: C. Size: S.
- Fix: Translated texts. Filed: . Fixed: .
- Belongs to: this area.

### F6. The filters say "KFM gap" and "KFM protected"; only a column header spells the term out.
- Rule: 4. Mark: Partial.
- Evidence: `components/onedrive/onedriveDeviceList.tsx:243-244`, with the texts under `longTail.onedrive.filters` in `locales/en/common.json`; the column is "Known Folder Move", verified in code.
- Cost: C. Size: S.
- Fix: "Folders protected" and "Folders not protected". Filed: . Fixed: .
- Belongs to: this area.

### F7. Sorting by Known Folder Move goes by the number of folders moved, so a protected device with 2 of 2 stands below an unprotected one with 3 of 6.
- Rule: 6. Mark: Partial.
- Evidence: `components/onedrive/onedriveDeviceList.tsx:132-133`, verified in code.
- Cost: C. Size: S.
- Fix: Sort by the share. Filed: . Fixed: .
- Belongs to: this area.
