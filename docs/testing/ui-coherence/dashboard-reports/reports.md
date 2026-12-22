# `/reports`: Reports

- Component: `components/reports/ReportsList.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the banner that combines reports; the content of the exported files; what each role sees. `pages/reports/index.astro` mounts it through `components/reports/ReportsPage.tsx`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, reports have no bulk action | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a, this is the home list | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Saved Reports | The list, with multi-organization reports as rows that open: F1, F3 to F6, F8, F11, F12. |
| Recent Runs | The newest runs, with their delivery: F2, F7, F9. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/reports/ReportsList.tsx:301-303` and `:751-764`; Retry is there, no access is not told apart.
- SF3 (rule 12), filters, sorting, page or tab are lost on reload and are not in a shared link. Here: the active tab (`components/reports/ReportsList.tsx:184`); the filter chips and the opened series are kept.
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: the report (`components/reports/ReportsList.tsx:559` and `:970`), the series of a run (`:986`) and the organization of a series (`components/reports/series/SeriesDrilldown.tsx:90`).

## Findings

### F1. The list holds the 50 reports changed last and does not say that there are more.
- Rule: 13. Mark: Partial.
- Evidence: the page asks without a page or a limit (`components/reports/ReportsList.tsx:286`) and reads only the rows (`:306`); the server sends 50 and the total (`apps/api/src/utils/pagination.ts:3`, `apps/api/src/routes/reports/core.ts:474-481`). The filter chips look only in those rows (`components/reports/ReportsList.tsx:549-550`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: pages with a total. The reports for all organizations on the same page already say when some are missing (`components/reports/ReportsList.tsx:838-846`). Filed: . Fixed: .

### F2. When the runs cannot be read, Recent Runs says that there are none.
- Rule: 15. Mark: Partial.
- Evidence: the failure goes only to the browser's log (`components/reports/ReportsList.tsx:328-336`); the empty text is at `:931-938`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: an error with Retry. Filed: . Fixed: .

### F3. "Next" is worked out in the reader's time zone, but the report runs in the organization's.
- Rule: 4. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:614-632`, where the comment says so; the server's zone is `apps/api/src/jobs/reportScheduleWorker.ts:305-307`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: work it out in the organization's time zone and name the zone. Filed: . Fixed: .

### F4. A scheduled report whose last email failed, or reached only some people, looks fine in the list.
- Rule: 15. Mark: Partial.
- Evidence: only "no recipients" is shown (`components/reports/ReportsList.tsx:643-651`), though the chip also knows "partial" and "failed" (`components/reports/DeliveryStatusChip.tsx:14-16`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: give the chip the status as it is. Filed: . Fixed: .

### F5. Deleting a report gives no message, and a failure is an error line at the top of the list.
- Rule: 9. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:381-403`; the request does not go through `runAction`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `runAction` with a success text. Filed: . Fixed: .

### F6. A report the customer can open in the portal has no Edit and no Delete, and the row does not say why.
- Rule: 9. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:661-692`; the reason is only in a comment, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the actions disabled, with the reason in the title. Filed: . Fixed: .

### F7. Recent Runs stops at the newest 20 and offers no way to the older ones.
- Rule: 13. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:327`; the table ends without a word (`:1041-1044`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Load more", and the runs of one report from its row. Filed: . Fixed: .

### F8. The list has no search and no filter by type or schedule, and no column can be sorted.
- Rule: 6. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:853-855` offers only the chips for what a report covers; the headers are `:873-898`, verified in code.
- Cost: B. Size: M.
- Belongs to: F1.
- Fix: the shared filter bar and `SortableTh`. Filed: . Fixed: .

### F9. With an organization selected in the header, Saved Reports follows it and Recent Runs still shows every organization, without saying so.
- Rule: 10. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:324-327`, by design according to the comment, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one line above the runs, or follow the header. Filed: . Fixed: .

### F10. Delete asks in a browser window.
- Rule: 14. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:382`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`, as the multi-organization reports on this page do. Filed: . Fixed: .

### F11. The row actions are a row of icons instead of the shared menu.
- Rule: 3. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:693-733`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ActionMenu`. Filed: . Fixed: .

### F12. After Generate or Delete the whole page turns into a spinner.
- Rule: 15. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:281` and `:740-749`, called again at `:364` and `:397`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep the list while it is read again. Filed: . Fixed: .

### F13. The tabs are written by hand.
- Rule: 13. Mark: Partial.
- Evidence: `components/reports/ReportsList.tsx:804-834`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `OverflowTabs`. Filed: . Fixed: .
