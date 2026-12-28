# `/fleet`: Findings

- Component: `components/fleet/FleetOrchestrationPage.tsx`. Type: Overview.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: each kind of fix in the dialog that starts one.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the drawer has no Retry: `components/fleet/FindingDrawer.tsx:213-222`. The list has it.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: a bare spinner for the figures: `components/fleet/FleetOrchestrationPage.tsx:393-397`.
- SF4 (rule 2), device names are plain text, though the page has the device's id. Here: in the progress of a fix: `components/fleet/RunProgressPanel.tsx:237`.
- SF6 (rule 12), filters, and on some pages the open row, are lost on reload and are not in a shared link. Here: `components/fleet/FindingsFeed.tsx:99-101`; the open finding is in the address. Belongs with F4h.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: header: `components/fleet/FleetOrchestrationPage.tsx:351-366`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: the kind of command `components/fleet/FindingDrawer.tsx:321`, `components/fleet/RunProgressPanel.tsx:144`; the prompts are fixed English `components/fleet/FleetOrchestrationPage.tsx:69-78`.

## Findings

### F1. When a read fails, every figure except the alerts is drawn as 0.
- Rule: 15. Mark: Fail.
- Evidence: a failed read becomes an empty list or a zero `components/fleet/FleetOrchestrationPage.tsx:146-198`, `components/fleet/FleetOrchestrationPage.tsx:211-213`; only alerts show that they are not known. A line above names the reads that failed `components/fleet/FleetOrchestrationPage.tsx:369-374`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: "—" for every figure that was not read. Filed: . Fixed: .

### F2. The figures for policies, automations, reports and deployments count the first page of each list, so they stop at 25 or 50.
- Rule: 15. Mark: Fail.
- Evidence: the reads ask for no size `components/fleet/FleetOrchestrationPage.tsx:84-93`, and the page counts the rows `components/fleet/FleetOrchestrationPage.tsx:163-172`, `components/fleet/FleetOrchestrationPage.tsx:188-197`; the server's sizes (`apps/api/src/routes/configurationPolicies/crud.ts:68`, `apps/api/src/utils/pagination.ts:1-5`, `apps/api/src/routes/deployments.ts:81`). Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: use the total each list already sends; for deployments, a count by status. Filed: . Fixed: .

### F3. The deployment figure does not follow the organization chosen in the header.
- Rule: 10. Mark: Partial.
- Evidence: `components/fleet/FleetOrchestrationPage.tsx:86`, `components/fleet/FleetOrchestrationPage.tsx:168-172`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: count the deployments of the chosen organization. Filed: . Fixed: .

### F4. A figure does not open what it counts: a click sends a question to Breeze AI, and without the right to use AI it does nothing.
- Rule: 13. Mark: Partial.
- Evidence: `components/fleet/FleetOrchestrationPage.tsx:334-340`, `components/fleet/FleetOrchestrationPage.tsx:398-420`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: link each figure to its list; keep the question as a separate action. Filed: . Fixed: .

### F5. The fixes already run for a finding are listed, but none can be opened to see what happened on each device.
- Rule: 2. Mark: Partial.
- Evidence: `components/fleet/FindingDrawer.tsx:304-332`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: open the progress panel that exists for a new run. Filed: . Fixed: .

### F6. The organization filter offers only organizations met in the findings loaded so far.
- Rule: 6. Mark: Partial.
- Evidence: `components/fleet/FindingsFeed.tsx:104-107`, `components/fleet/FindingsFeed.tsx:276-318`. Verified in code.
- Cost: B. Size: S.
- Belongs to: F4h.
- Fix: the organization field of the filter bar. Filed: . Fixed: #15323.

### F7. The evidence of a finding is raw program text, cut at 4,000 characters.
- Rule: 4. Mark: Partial.
- Evidence: `components/fleet/FindingDrawer.tsx:20-22`, `components/fleet/FindingDrawer.tsx:39-46`, `components/fleet/FindingDrawer.tsx:271-283`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the facts in words for each kind of finding. Filed: . Fixed: .

### F8. Findings cannot be selected, so ten of them are dismissed one drawer at a time.
- Rule: 5. Mark: Partial.
- Evidence: a search for `select` in `components/fleet/FindingsFeed.tsx` finds only the filters and the open finding. Verified in code.
- Cost: B. Size: M.
- Belongs to: F4h.
- Fix: selection and a bulk bar with the filter bar. Filed: . Fixed: #15323.

### F9. The progress of a fix is lost on reload.
- Rule: 12. Mark: Partial.
- Evidence: the run is only in memory `components/fleet/FleetOrchestrationPage.tsx:235-236`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the run in the address. Filed: . Fixed: .

### F10. The progress of a fix is an overlay made by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/fleet/FleetOrchestrationPage.tsx:491-510`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Drawer`. Filed: . Fixed: .
