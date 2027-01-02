# `/reports/templates`: Report templates

- Component: `components/reports/ReportTemplates.tsx`. Type: List.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the options form of each template; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no bulk action | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/reports/ReportTemplates.tsx:803-812` and `:1385-1389`; no Retry, and the built-in cards below look complete.
- SF2 (rule 10), with all organizations in view, a row or a card does not say whose it is. Here: the cards of saved reports, `components/reports/ReportTemplates.tsx:1303-1325`.
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: the name of a saved report on its card (`components/reports/ReportTemplates.tsx:1331-1337` offers only Use template).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/reports/ReportTemplates.tsx:1345-1368`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the default range (`components/reports/ReportTemplates.tsx:1320-1322`), the text of a saved report (`:595`) and the breadcrumb (`pages/reports/templates.astro:8-11`).
- SF7 (rule 9), most choices of the report builder change only the preview; the report that is made ignores them. Here: the same form in a dialog (`components/reports/ReportTemplates.tsx:1432-1439`).
- SF8 (rule 4), the report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values. Here: the same form in a dialog.
- SF9 (rule 9), leaving a report form with unsaved edits loses them without a warning. Here: the form dialog closes at once (`components/reports/ReportTemplates.tsx:1422-1428`).

## Findings of the shared form

The builder form is marked once, on [`/reports/builder`](reports-builder.md). These findings there hold here too: F1, F2, F3, F4, F5, F7, F8 and F9.

## Findings

### F1. The Alert Summary template is meant for critical and high alerts; the report it makes has every severity.
- Rule: 9. Mark: Partial.
- Evidence: the template sets the severities (`components/reports/ReportTemplates.tsx:509-516`), the form saves them only as `legacyFilters` (`components/reports/ReportBuilder.tsx:1675-1676`, with `components/reports/ReportDeviceScopeField.tsx:13`), and the generator reads `filters.severity` (`apps/api/src/services/reportGenerationService.ts:607-610`). The preview does use them (`components/reports/ReportBuilder.tsx:1092-1095`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: save the severities under `filters`. Filed: . Fixed: #15013.

### F2. "Use template" on a saved report opens with the default options, not with the ones it was saved with.
- Rule: 9. Mark: Partial.
- Evidence: eight types are reset (`components/reports/ReportTemplates.tsx:1022-1061`); only the business types take the saved ones (`:1062-1077`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: fill the form from the saved report for every type. Filed: . Fixed: .

### F3. "Create custom template" makes a report, not a template.
- Rule: 9. Mark: Partial.
- Evidence: `components/reports/ReportTemplates.tsx:1359-1366` opens the report form in create mode (`:1431-1439`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: name the button "New report". Filed: . Fixed: #15013.

### F4. Two built-in cards promise what the report does not have: "uptime trends with device health scoring" and "severity trends, and response workload".
- Rule: 4. Mark: Partial.
- Evidence: `components/reports/ReportTemplates.tsx:490` and `:508`; the first makes averages and peaks of processor, memory and disk (`apps/api/src/services/reportGenerationService.ts:764-774`), the second a list of alerts with a count for each severity (`:651-655`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: describe what the report holds. Filed: . Fixed: #15013.

### F5. Executive Summary is made at once, monthly and without recipients, while other templates first ask when it runs and who gets it.
- Rule: 8. Mark: Partial.
- Evidence: `components/reports/ReportTemplates.tsx:1078-1081` and `:914-927`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the same dialog. Filed: . Fixed: .

### F6. Once a report is saved under a template's own name, the blank template is gone from the page.
- Rule: 15. Mark: Partial.
- Evidence: `components/reports/ReportTemplates.tsx:627-657`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the built-in cards and list saved reports apart. Filed: . Fixed: .

### F7. Only the 50 saved reports changed last are shown, and the page does not say so.
- Rule: 13. Mark: Partial.
- Evidence: `components/reports/ReportTemplates.tsx:802-810` reads no total; the server sends 50 and the total (`apps/api/src/routes/reports/core.ts:528-539`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say how many there are, with a way to the rest. Filed: . Fixed: .

### F8. The page has no search and no filter.
- Rule: 6. Mark: Fail.
- Evidence: a search for `type="search"` in `components/reports/ReportTemplates.tsx` finds nothing; the cards are `components/reports/ReportTemplates.tsx:1391-1404`, verified in code.
- Cost: B. Size: M.
- Belongs to: F1.
- Fix: a search box over the cards. Filed: . Fixed: .

### F9. The card of a saved report has no Edit, no Generate and no Delete.
- Rule: 3. Mark: Partial.
- Evidence: `components/reports/ReportTemplates.tsx:1327-1338`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the row menu of the Reports list. Filed: . Fixed: .

### F10. Search does not find this page; it is reached only from Reports.
- Rule: 11. Mark: Partial.
- Evidence: `lib/__tests__/baselines/no-orphan-pages.txt:45`; the link is `components/reports/ReportsList.tsx:773-779`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a palette entry under Reports. Filed: . Fixed: .

### F11. The opened template is not in the address, so a link to one template cannot be shared.
- Rule: 12. Mark: Fail.
- Evidence: `components/reports/ReportTemplates.tsx:822-825` and `:1018-1036` keep it in the component, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the template's id in the hash. Filed: . Fixed: .

### F12. The dialogs are written by hand.
- Rule: 14. Mark: Fail.
- Evidence: `components/reports/ReportTemplates.tsx:1189` and `:1407`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog`; the form with many fields belongs on a page. Filed: . Fixed: .
