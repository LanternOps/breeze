# `/devices/time`: Time Sync

- Component: `components/devices/time/FleetTimeSyncReport.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the commands on a real device; what each role sees; the content of the exported files.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Fail | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| List | The device rows of the current page: F2, F4. |
| By domain | The same rows, grouped in the browser: F1. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/devices/time/FleetTimeSyncReport.tsx:79-83` and `:316-327`; Retry is there, no access is not told apart. The error of the site choice (`:249-253`) has no button of its own and points to Refresh.
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: organization and site (`components/devices/time/DomainGroupView.tsx:47-52`, `:135`); the device is a link.
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/devices/time/FleetTimeSyncReport.tsx:154-159`.

## Findings

### F1. "By domain" groups only the 50 devices of the current page, so a domain looks complete while its other devices are on the next pages.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/time/DomainGroupView.tsx:107-113` groups the rows it is given, which are one page (`components/devices/time/FleetTimeSyncReport.tsx:341-342`, `components/devices/time/fleetState.ts:44`); no line in the group says so, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: page by domain on the server, or show each domain's full count and a link to its devices. Filed: . Fixed: .

### F2. The page draws its own device table: no selection, no row menu, no columns to choose, no sorting and no search.
- Rule: 1. Mark: Fail. The same fault marks rules 3, 6 and 13.
- Evidence: `components/devices/time/DomainGroupView.tsx:10-96`; the shared list is `components/devices/list/DeviceListView.tsx`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `DeviceListView` with the time columns added. Filed: . Fixed: .

### F3. Devices for the time commands are ticked in a second list of names above the table, one by one and for one page at a time.
- Rule: 5. Mark: Partial.
- Evidence: `components/devices/time/FleetTimeSyncReport.tsx:330-335`, `components/devices/time/TimeSyncActions.tsx:128-152`; there is no "select all", verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the selection and the bulk bar of the device list. Filed: . Fixed: .

### F4. A device is named by its hostname only, also when it has a display name.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/time/DomainGroupView.tsx:39-46`; the answer has no display name (`components/devices/time/fleetTypes.ts:2-10`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: send the display name and use `DeviceCell`. Filed: . Fixed: .

### F5. This is the device list with five more columns and three filters, as a page of its own.
- Rule: 7. Mark: Partial.
- Evidence: `components/devices/time/DomainGroupView.tsx:17-25`, `components/devices/time/FleetTimeSyncReport.tsx:178-204`, verified in code.
- Cost: C. Size: L.
- Belongs to: needs a spec.
- Fix: decide whether the time columns and filters belong to the Devices list; the domain view is the part that is not a device list. Filed: . Fixed: .

### F6. Disabled controls give no reason: the organization choice and both commands.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/time/FleetTimeSyncReport.tsx:210`; `components/devices/time/TimeSyncActions.tsx:157` and `:166`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say why in the title. Filed: . Fixed: .

### F7. The organization can be chosen in two places: the choice in the page changes this page only, the one in the header changes every page.
- Rule: 10. Mark: Partial.
- Evidence: `components/devices/time/FleetTimeSyncReport.tsx:205-223`; the choice in the page is kept only in its own address (`components/devices/time/fleetState.ts:47-48`), verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one choice, the header's. Filed: . Fixed: .
