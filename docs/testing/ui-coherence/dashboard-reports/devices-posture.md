# `/devices/posture`: Fleet Posture Report

- Component: `components/devices/FleetPostureReport.tsx`. Type: Overview.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: what the scan detects in each category; what each role sees. `DeviceListView` is marked on `/devices`; here only its use is checked.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Pass | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, starts no action | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/devices/FleetPostureReport.tsx:160` and `:290-301`; Retry is there, no access is not told apart.
- SF3 (rule 12), filters, sorting, page or tab are lost on reload and are not in a shared link. Here: the freshness window and the opened product (`components/devices/FleetPostureReport.tsx:122` and `:128`); the category is kept.
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: the organization (`components/devices/FleetPostureReport.tsx:381` and `:393`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/devices/FleetPostureReport.tsx:223-281`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the categories (`components/devices/FleetPostureReport.tsx:239-243`), the headers of the file (`:189-208`) and the breadcrumb (`pages/devices/posture.astro:8-11`).

## Findings

### F1. In every category but remote management, the words are wrong: a device with no antivirus or no backup detected counts as "Breeze-only (verified clean)", and one that has it as "Competing product detected" and "running both (mid-migration)".
- Rule: 15. Mark: Partial.
- Evidence: the same words are used for all eleven categories (`components/devices/FleetPostureReport.tsx:67-79`, `:312-319`, `:400-412`; `locales/en/devices.json:3984` and `:3998-4001`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: those words only for remote management; "detected" and "none detected" for the rest. Filed: . Fixed: .

### F2. "Orphaned remote-access agents" lists every ScreenConnect and Splashtop found, without checking that the tool that brought it is gone.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/FleetPostureReport.tsx:214-219` and `:361-371`; the comment says the real check is still to be made (`:83-93`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: title it "may be left over" now; the check on both products needs the server. Filed: . Fixed: .

### F3. "Never scanned" and "Stale scans" are numbers only: the page says to verify those devices and cannot show which ones they are.
- Rule: 5. Mark: Fail.
- Evidence: the tiles have no link (`components/devices/FleetPostureReport.tsx:324-335`, `:464-486`); the hint is `locales/en/devices.json:3989`; the drill-down lists detected devices only (`components/devices/fleetPostureList.tsx:65-69`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: open the shared device list for these two sets as well. Filed: . Fixed: .

### F4. The devices under a product can only be read: no selection, and the page gives the list no actions.
- Rule: 3. Mark: Fail.
- Evidence: `components/devices/FleetPostureDrillDown.tsx:69-70`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: pass the actions and the selection of the device list, first of all Uninstall and Run script. Filed: . Fixed: .

### F5. Export is disabled without a reason while there is no report.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/FleetPostureReport.tsx:270-275`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say why in the title. Filed: . Fixed: .
