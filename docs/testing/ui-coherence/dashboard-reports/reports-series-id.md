# `/reports/series/[id]`: Edit multi-org report

- Component: `components/reports/series/SeriesEditPage.tsx`. Type: Editor.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: how the server brings the organizations in line after a change; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, one object | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | n/a, reached from the list | code |
| 12 | State lives in the URL | n/a, no tab or filter to keep | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/reports/series/SeriesEditPage.tsx:74-86`; no Retry, and only a missing record is told apart (`components/reports/series/seriesApi.ts:96-97`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/reports/series/SeriesEditPage.tsx:102-108`.
- SF7 (rule 9), most choices of the report builder change only the preview; the report that is made ignores them. Here: the same form (`components/reports/series/SeriesEditPage.tsx:119-125`).
- SF8 (rule 4), the report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values. Here: the same form.
- SF9 (rule 9), leaving a report form with unsaved edits loses them without a warning. Here: `components/reports/series/SeriesEditPage.tsx:60-64` and `:124`.

## Findings of the shared form

The builder form is marked once, on [`/reports/builder`](reports-builder.md). These findings there hold here too: F1, F2, F3, F4, F5, F8 and F9.

## Findings

### F1. When the organizations were changed, the message "saved" comes before they are saved, which can still fail.
- Rule: 9. Mark: Partial.
- Evidence: the first request shows it (`components/reports/ReportBuilder.tsx:1553-1557`), the second one follows (`:1560-1562`); then the page shows both "saved" and an error, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one message, after both. Filed: . Fixed: .

### F2. The page does not offer Run now, the state of each organization or a way to them.
- Rule: 3. Mark: Partial.
- Evidence: the page is only the form (`components/reports/series/SeriesEditPage.tsx:99-127`); those are in the opened row of the list (`components/reports/series/SeriesDrilldown.tsx:80-100`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: show that part on this page too. Filed: . Fixed: .
