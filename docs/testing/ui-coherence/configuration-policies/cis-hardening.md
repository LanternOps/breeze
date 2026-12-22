# `/cis-hardening`: CIS Benchmarks

- Component: `components/cisHardening/CisHardeningPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the read-only role, the scan on the agent.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `agent/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | n/a (scan and remediation are started only here) | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Compliance | One row per device and baseline; a row opens its failed checks: F5, F6, F8, F10. |
| Baselines | Create, change and scan: F3, F4, F13. |
| Remediations | Approve and reject, with a reason when the own request cannot be approved: F5, F6. |

## Findings

### F1. Before anything has been scanned, the score card shows 100% in green.

- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/cisHardening.ts:751` (`?? 100`); `components/cisHardening/CisSummaryCards.tsx:16-18,33`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: return no score when there are no results, and draw `MissingValue`. Filed: . Fixed: .

### F2. When the summary cannot be read, the cards show 0%, 0, 0 and 0 under the error line, as if measured.

- Rule: 15. Mark: Fail.
- Evidence: `components/cisHardening/CisHardeningPage.tsx:28-30,66-69,106-122`; `components/cisHardening/CisSummaryCards.tsx:16,19`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry in place of the cards. Filed: . Fixed: .

### F3. Trigger Scan says "queued" when no device was eligible and nothing was queued.

- Rule: 9. Mark: Fail.
- Evidence: `components/cisHardening/CisBaselinesTab.tsx:108-117`; `apps/api/src/routes/cisHardening.ts:630-637` answers with `jobId: null, deviceCount: 0`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read `deviceCount`: say how many devices will be scanned, or that none matched. Filed: . Fixed: .

### F4. Saving a baseline deletes excluded checks that were set through the API: the form neither shows nor sends them.

- Rule: 9. Mark: Fail.
- Evidence: `components/cisHardening/CisBaselineForm.tsx:61-71`; `apps/api/src/routes/cisHardening.ts:463` (`body.customExclusions ?? []`); the next scan uses the emptied list (`apps/api/src/jobs/cisJobs.ts:367`). `customExclusions` does not occur in `apps/web/src`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the stored list when the field is absent; show the exclusions in the form. Filed: . Fixed: .

### F5. The three lists stop at 200 rows without saying so, and the search looks only at the rows already loaded.

- Rule: 13. Mark: Fail.
- Evidence: `components/cisHardening/CisComplianceTab.tsx:35,63-70`; `components/cisHardening/CisBaselinesTab.tsx:65`; `components/cisHardening/CisRemediationsTab.tsx:123`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: paging and search on the server, with a total. Filed: . Fixed: .

### F6. When a list cannot be read, the tab shows an error and, below it, the text for an empty list, without Retry (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/cisHardening/CisComplianceTab.tsx:74-78,127-132`; `components/cisHardening/CisBaselinesTab.tsx:136-140,187-192`; `components/cisHardening/CisRemediationsTab.tsx:217-221,271-276`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` in place of the empty text. Filed: . Fixed: .

### F7. A failed check cannot be fixed from the page: there is no way to request a remediation, only to approve one.

- Rule: 3. Mark: Fail.
- Evidence: `components/cisHardening/CisComplianceRow.tsx:68-96` has no action; the only remediation request in `apps/web/src` is `/cis/remediate/approve` (`components/cisHardening/CisRemediationsTab.tsx:169`), though the API has the request itself (`apps/api/src/routes/cisHardening.ts:894-898`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: "Request remediation" on a failed check and on a selection of them. Filed: . Fixed: .

### F8. "Failing Devices" counts each device once per baseline, and none of the cards opens what it counts.

- Rule: 5. Mark: Fail.
- Evidence: `apps/api/src/routes/cisHardening.ts:719,741,831-834`; `components/cisHardening/CisSummaryCards.tsx:22-83`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: count distinct devices; make the cards links to the filtered tab. Filed: . Fixed: .

### F9. The tab, the filters and the search are lost on reload and are not in a shared link.

- Rule: 12. Mark: Fail.
- Evidence: `components/cisHardening/CisHardeningPage.tsx:25`; `components/cisHardening/CisComplianceTab.tsx:22-23`; `components/cisHardening/CisRemediationsTab.tsx:110`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `useHashTab` and `useHashState`. Filed: . Fixed: .

### F10. With all organizations in view, the results and the remediations do not say whose device it is (shared fault 7).

- Rule: 10. Mark: Fail.
- Evidence: `components/cisHardening/CisComplianceRow.tsx:45-48` and `components/cisHardening/CisRemediationsTab.tsx:301` (`showOrg={false}`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an Organization column while all organizations are in view. Filed: . Fixed: .

### F11. Baseline names are plain text everywhere, and a baseline has no page to link to (shared fault 5).

- Rule: 2. Mark: Fail.
- Evidence: `components/cisHardening/CisBaselinesTab.tsx:198`; `components/cisHardening/CisComplianceRow.tsx:50`; `components/cisHardening/CisRemediationsTab.tsx:303`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: link the name to the baseline in the Baselines tab. Filed: . Fixed: .

### F12. A device in the results has no row menu and no selection.

- Rule: 1. Mark: Partial.
- Evidence: `components/cisHardening/CisComplianceRow.tsx:45-66`: `DeviceCell` in a table of its own. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `DeviceListView` with the score and the baseline as extra columns. Filed: . Fixed: .

### F13. Trigger Scan is grey on an inactive baseline and does not say why.

- Rule: 9. Mark: Fail.
- Evidence: `components/cisHardening/CisBaselinesTab.tsx:270-277`: the title stays "trigger scan". Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the reason in the title. Filed: . Fixed: .

### F14. A CIS baseline cannot be deleted.

- Rule: 9. Mark: Fail.
- Evidence: searched `DELETE` in `components/cisHardening/` and `.delete(` in `apps/api/src/routes/cisHardening.ts`: nothing found; only "inactive" exists. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a delete action that says what happens to the results. Filed: . Fixed: .

### F15. The results can be filtered by system only, not by baseline or score.

- Rule: 6. Mark: Partial.
- Evidence: `components/cisHardening/CisComplianceTab.tsx:22-23,34-37`; the API takes a lowest and a highest score (`apps/api/src/routes/cisHardening.ts:727-733`). Verified in code.
- Cost: B. Size: M.
- Belongs to: F1 to F4.
- Fix: `FilterBar`. Filed: . Fixed: .

### F16. "Devices below a CIS score" cannot be asked on the Devices list or saved as a device group.

- Rule: 7. Mark: Partial.
- Evidence: searched `cis` in `components/filters/`: nothing found. Verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: a device filter on the CIS score. Filed: . Fixed: .

### F17. Relative times and one date are English or in a local format (shared faults 2 and 6).

- Rule: 4. Mark: Partial.
- Evidence: `lib/utils.ts:98-112`, used at `components/cisHardening/CisComplianceRow.tsx:65` and `components/cisHardening/CisRemediationsTab.tsx:332,335`; `components/cisHardening/CisRemediationsTab.tsx:392`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the shared formatters. Filed: . Fixed: .

### F18. The tabs, such as Remediations, cannot be found by search.

- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:66` knows only the page. Verified in code.
- Cost: C. Size: M.
- Belongs to: needs a spec.
- Fix: page tabs in the palette. Filed: . Fixed: .

### F19. The header, the tab strip and the tables are written by hand (shared faults 1 and 4).

- Rule: 13. Mark: Fail.
- Evidence: `components/cisHardening/CisHardeningPage.tsx:88-104,124-143`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`, `OverflowTabs`, `ObjectList`. Filed: . Fixed: .

### F20. The baseline form is an overlay written by hand (shared fault 4).

- Rule: 14. Mark: Partial.
- Evidence: `components/cisHardening/CisBaselineForm.tsx:118-123`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog`. Filed: . Fixed: .
