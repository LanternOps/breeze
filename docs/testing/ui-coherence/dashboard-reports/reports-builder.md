# `/reports/builder`: Report builder

- Component: `components/reports/ReportBuilder.tsx`. Type: Editor.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the multi-organization choices beyond what the form sends; how the charts of the preview look; what each role sees; that Cancel is missing on `/reports/new` in the app (F6 follows from how the page is written). This file also covers `/reports/new`, the same form with the choice of what it covers. The form is also used by the edit, ad-hoc, series and template pages.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, a form | code |
| 2 | Everything named is a link | n/a, a form names no record | code |
| 3 | An object carries its actions | n/a, a form | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, a form | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Partial | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a, a form that is not kept | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: the live preview, `components/reports/ReportBuilder.tsx:2714-2718`, and the contacts, `:991-993`; neither has Retry.
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `pages/reports/builder.astro:16-21`, `pages/reports/new.astro:17-22`.
- SF7 (rule 9), most choices of the report builder change only the preview; the report that is made ignores them. Here: see the area page.
- SF8 (rule 4), the report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values. Here: see the area page.
- SF9 (rule 9), leaving a report form with unsaved edits loses them without a warning. Here: `components/reports/ReportBuilder.tsx:2624-2660` has no check on Cancel.

## Findings

### F1. The "Compliance" report calls a device compliant when it was seen in the last 7 days; no policy is checked.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/services/reportGenerationService.ts:703-716`; the tile promises "Audit readiness and policy alignment visibility" (`locales/en/reports.json:968-971`), and an organization with no devices gets 100% (`apps/api/src/services/reportGenerationService.ts:727`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: name it for what it measures now; a report on real policy results needs its own design. Filed: . Fixed: #15013 (the tile says what is checked).

### F2. "Save as template" and its name do nothing.
- Rule: 9. Mark: Partial.
- Evidence: both are stored (`components/reports/ReportBuilder.tsx:1673-1674`) and nothing reads them (`apps/api/src/services/reportSeries/combineKey.ts:30-31` says so); the templates page lists every saved report (`apps/api/src/routes/reports/core.ts:528-534`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: remove the choice, or list only the reports that have it. Filed: . Fixed: #15013.

### F3. Several file formats can be ticked, and only the first one is made.
- Rule: 9. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:1485`, `:1610` and `:1634`; the preview lists them all (`:2690-2692`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: one choice of format. Filed: . Fixed: #15013.

### F4. The live preview shows five rows and does not say of how many.
- Rule: 15. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:1259-1262` and `:2726-2740`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "5 of 214 rows". Filed: . Fixed: #15013.

### F5. The run time does not say in which time zone it is.
- Rule: 4. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:2432-2442`; the server uses the organization's (`apps/api/src/jobs/reportScheduleWorker.ts:305-307`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name the time zone beside the field. Filed: . Fixed: .

### F6. Neither page has a Cancel button.
- Rule: 9. Mark: Partial.
- Evidence: `pages/reports/builder.astro:23` passes none; `pages/reports/new.astro:24-33` passes a function from the server page to a browser component, which does not arrive, and the button is drawn only with it (`components/reports/ReportBuilder.tsx:2625-2633`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: let the form go back to `/reports` by itself. Filed: . Fixed: .

### F7. Customer contacts cannot be chosen while a report is made; the technician saves, opens it again and adds them.
- Rule: 13. Mark: Partial.
- Evidence: the contacts are read only for a saved report (`components/reports/ReportBuilder.tsx:966`); the template dialogs do offer them at once (`components/reports/ReportTemplates.tsx:834-860`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the contact choice of the template dialogs. Filed: . Fixed: .

### F8. The filter rules are written by hand for this form and are not the shared filter.
- Rule: 6. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:741-752` and `:1124-1134`, verified in code.
- Cost: B. Size: M.
- Belongs to: F1.
- Fix: the shared filter, over the fields the report reads. Filed: . Fixed: .

### F9. A monthly report cannot run on the last day of the month.
- Rule: 13. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:764` stops at 28, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a "last day" choice, which the schedule needs to know too. Filed: . Fixed: .

### F10. `/reports/builder` and `/reports/new` are the same form at two addresses, and nothing leads to `/reports/builder`.
- Rule: 7. Mark: Partial.
- Evidence: `pages/reports/builder.astro:23` and `pages/reports/new.astro:24-26`; only the choice of what the report covers differs (`components/reports/ReportBuilder.tsx:851`). A search for `reports/builder` as a link finds nothing; `lib/__tests__/baselines/no-orphan-pages.txt:43` lists it, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: redirect `/reports/builder` to `/reports/new`. Filed: . Fixed: .

### F11. Search does not find the page that makes a report.
- Rule: 11. Mark: Partial.
- Evidence: `lib/__tests__/baselines/no-orphan-pages.txt:44`; the word list is `lib/paletteIndex.ts:78`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a "New report" entry in the palette. Filed: . Fixed: .
