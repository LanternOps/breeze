# `/reports/[id]/edit`: Edit report

- Component: `components/reports/ReportEditPage.tsx`. Type: Editor.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the options form of each report type beyond its validity check; what each role sees.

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
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | n/a, reached from the list | code |
| 12 | State lives in the URL | n/a, no tab or filter to keep | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/reports/ReportEditPage.tsx:223-254`; only a link back, no Retry.
- SF2 (rule 10), with all organizations in view, a row or a card does not say whose it is. Here: a search for `orgName` in `components/reports/ReportEditPage.tsx` finds nothing; the header has only the report's name (`components/reports/ReportEditPage.tsx:440-443`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/reports/ReportEditPage.tsx:431-445`.
- SF7 (rule 9), most choices of the report builder change only the preview; the report that is made ignores them. Here: the same form (`components/reports/ReportEditPage.tsx:546-556`), for the types that have no options form of their own.
- SF8 (rule 4), the report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values. Here: the same form.
- SF9 (rule 9), leaving a report form with unsaved edits loses them without a warning. Here: Cancel and the back link go at once (`components/reports/ReportEditPage.tsx:206-208`, `:432-438`).

## Findings of the shared form

The builder form is marked once, on [`/reports/builder`](reports-builder.md). These findings there hold here too: F1, F2, F3, F4, F5, F8 and F9.

## Findings

### F1. The page has two ways of saving: ticking a customer contact saves at once, everything else waits for Save.
- Rule: 13. Mark: Partial.
- Evidence: `components/reports/ReportBuilder.tsx:1409-1440` against `:1710-1730`. Cancel does not undo the contacts, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: hold the contacts until Save. Filed: . Fixed: .

### F2. Save is disabled without a reason when an option above the form is not valid.
- Rule: 9. Mark: Partial.
- Evidence: `components/reports/ReportEditPage.tsx:415-423` and `:553`; the button has no title (`components/reports/ReportBuilder.tsx:2647-2652`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say which option stops it. Filed: . Fixed: .

### F3. From the page of a report its runs cannot be seen, and it cannot be generated or deleted.
- Rule: 3. Mark: Partial.
- Evidence: a search for `generate` and `/reports/runs` in `components/reports/ReportEditPage.tsx` finds nothing; those are only in the list (`components/reports/ReportsList.tsx:693-732`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Generate now, Delete and the runs of this report on the page. Filed: . Fixed: .
