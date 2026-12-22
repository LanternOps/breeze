# `/ai-agents/fleet-design`: Fleet design

- Component: `components/fleetDesign/FleetDesignPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: what Apply writes on the server.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a, one organization's designs, newest first | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the list `components/fleetDesign/FleetDesignPage.tsx:496`, the open design `components/fleetDesign/FleetDesignPage.tsx:537` and the preview in the drawer `components/fleetDesign/ApplyDrawer.tsx:197-199`; no Retry.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: the list has no loading state: `components/fleetDesign/FleetDesignPage.tsx:496-512`.
- SF8 (rule 11), the page cannot be found in search. Here: links to it are on `/settings/ai-agents` and on the runs only.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: kinds of drift and names of functions as stored: `components/fleetDesign/DriftPanel.tsx:16-24`.

## Findings

### F1. After another organization is chosen, the designs of the previous one stay in the table while the new ones load, and for good when that read fails.
- Rule: 15. Mark: Fail.
- Evidence: the read does not clear the rows, and a failure only sets the error `components/fleetDesign/FleetDesignPage.tsx:132-143`; the table draws whatever rows it has `components/fleetDesign/FleetDesignPage.tsx:496-512`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: clear the rows when the organization changes, and drop an answer that comes too late. Filed: . Fixed: .

### F2. "What the designer is unsure about" leaves out the devices it could not reach and the roles it was not sure of; when only those exist, the section is blank.
- Rule: 15. Mark: Fail.
- Evidence: the section draws two of the lists `components/fleetDesign/FleetDesignViewer.tsx:274-298`; the design has more (`packages/shared/src/types/fleetDesign.ts:115-120`). Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: draw every list the design has. Filed: . Fixed: .

### F3. The page never says that a design was made from cut evidence.
- Rule: 15. Mark: Fail.
- Evidence: the field is in the answer (`lib/api/fleetDesign.ts:20`); a search for `evidenceTruncated` in `components/fleetDesign/` finds no use, and only the run page shows it (`components/aiAgents/RunDetailPage.tsx:2220`). Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the same notice as on the run page. Filed: . Fixed: .

### F4. The Applied column is "—" for every design except the open one, so applied designs look as if they were not.
- Rule: 15. Mark: Fail.
- Evidence: `components/fleetDesign/FleetDesignPage.tsx:526-527`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: send the state with each row, or leave the column out. Filed: . Fixed: .

### F5. When a design run fails, "running" goes away and nothing is said.
- Rule: 9. Mark: Partial.
- Evidence: `components/fleetDesign/FleetDesignPage.tsx:183-186`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that it failed and link the run. Filed: . Fixed: .

### F6. Roll back starts at once, without asking.
- Rule: 9. Mark: Partial.
- Evidence: `components/fleetDesign/FleetDesignPage.tsx:316-333`, `components/fleetDesign/FleetDesignPage.tsx:571-579`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with what will be undone. Filed: . Fixed: .

### F7. A corrected role does not say for which device.
- Rule: 2. Mark: Partial.
- Evidence: `components/fleetDesign/FleetDesignViewer.tsx:282-291`; the correction has the device's id (`packages/shared/src/types/fleetDesign.ts:97-104`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` for the device. Filed: . Fixed: .

### F8. When the sites cannot be read, nothing is said: on the first load the choice of site is missing, and after a change of organization it holds the sites of the previous one.
- Rule: 15. Mark: Fail.
- Evidence: the failure is dropped `components/fleetDesign/FleetDesignPage.tsx:237-241`; the choice is drawn only when there are sites `components/fleetDesign/FleetDesignPage.tsx:416`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that the sites could not be read, with Retry. Filed: . Fixed: .

### F9. The page has its own organization choice, and a link to one design does not carry the organization.
- Rule: 10. Mark: Partial.
- Evidence: the header's organization is used only as the start value `components/fleetDesign/FleetDesignPage.tsx:90-93`, `components/fleetDesign/FleetDesignPage.tsx:397-408`; the address holds the run only `components/fleetDesign/FleetDesignPage.tsx:114`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: follow the header, or put the organization in the address. Filed: . Fixed: .

### F10. The number of devices for a role cannot be opened.
- Rule: 5. Mark: Partial.
- Evidence: plain numbers in `components/fleetDesign/FleetDesignViewer.tsx:120-240`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `DeviceCountLink` or the shared device list. Filed: . Fixed: .

### F11. A design opens only by a click on its row, not by keyboard or in a new tab.
- Rule: 12. Mark: Partial.
- Evidence: `components/fleetDesign/FleetDesignPage.tsx:513-522`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a link on the date. Filed: . Fixed: .

### F12. The list ends at the newest 100 designs and does not say so.
- Rule: 13. Mark: Partial.
- Evidence: `apps/api/src/services/fleetDesign/listing.ts:60-66`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the list is cut. Filed: . Fixed: .

### F13. While another design loads, the previous one stays on the page, and its buttons already act on the new one.
- Rule: 15. Mark: Fail.
- Evidence: the read does not clear the design `components/fleetDesign/FleetDesignPage.tsx:247-262`; it is drawn under the loading line `components/fleetDesign/FleetDesignPage.tsx:536-541`, and the buttons use the chosen run `components/fleetDesign/FleetDesignPage.tsx:316-321`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: clear the design when another is chosen. Filed: . Fixed: .
