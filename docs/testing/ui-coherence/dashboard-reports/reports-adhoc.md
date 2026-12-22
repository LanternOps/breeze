# `/reports/adhoc`: Ad-hoc report

- Component: `components/reports/ReportBuilderPage.tsx`. Type: Editor.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the exported files; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, a result table with no object of its own | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a, result rows are not objects | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, result rows are not objects | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, starts no action on an object | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a, a form that is not kept | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: every cell of the result, hostnames included (`components/reports/ReportPreview.tsx:656-664`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/reports/ReportBuilderPage.tsx:81-94`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the column names of the result are made from field names (`components/reports/ReportPreview.tsx:134-142`).
- SF7 (rule 9), most choices of the report builder change only the preview; the report that is made ignores them. Here: the same form (`components/reports/ReportBuilderPage.tsx:106-110`); the live preview is filtered and the generated result below it is not.
- SF8 (rule 4), the report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values. Here: the same form.

## Findings of the shared form

The builder form is marked once, on [`/reports/builder`](reports-builder.md). These findings there hold here too: F1, F3, F4 and F8.

## Findings

### F1. With all organizations in view, Preview fails even after an organization was chosen in the form.
- Rule: 10. Mark: Partial.
- Evidence: the preview sends no organization (`components/reports/ReportBuilderPage.tsx:34-44`), and the server refuses that for a partner with several (`apps/api/src/routes/reports/generate.ts:127-135`); Generate does send it (`components/reports/ReportBuilder.tsx:1691-1700`). Try again repeats the same request (`components/reports/ReportBuilderPage.tsx:119-122`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: send the chosen organization with the preview. Filed: . Fixed: .

### F2. The Chart view of a result is empty, with no word why.
- Rule: 15. Mark: Partial.
- Evidence: Chart is offered for four types (`components/reports/ReportPreview.tsx:185-189`) and reads `bySeverity`, `overview`, `averages` and `topCpu` (`:709-860`), which the generators do not return (`apps/api/src/services/reportGenerationService.ts:651-655`, `:720-729` and `:774`); the empty text is for the table only (`components/reports/ReportPreview.tsx:863-868`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: draw the chart from the summary that is sent, or leave the switch out. Filed: . Fixed: .

### F3. "Save as template" is offered though this page saves nothing.
- Rule: 9. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:1976-2002` is drawn in every mode; the request of this page keeps nothing (`:1688-1706`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: leave it out here; see `/reports/builder` F2. Filed: . Fixed: .

### F4. The result cannot be searched, sorted or filtered.
- Rule: 6. Mark: Partial.
- Evidence: `components/reports/ReportPreview.tsx:640-668`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `SortableTh` and a search box. Filed: . Fixed: .

### F5. Search does not find this page; it is reached only from Reports.
- Rule: 11. Mark: Partial.
- Evidence: `lib/__tests__/baselines/no-orphan-pages.txt:42`; the link is `components/reports/ReportsList.tsx:780-786`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a palette entry under Reports. Filed: . Fixed: .

### F6. The back link and the page buttons of the result have no name for a screen reader.
- Rule: 13. Mark: Partial.
- Evidence: `components/reports/ReportBuilderPage.tsx:82-87`, `components/reports/ReportPreview.tsx:683-701`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a label on each. Filed: . Fixed: .
