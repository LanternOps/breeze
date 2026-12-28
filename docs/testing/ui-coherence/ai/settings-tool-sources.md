# `/settings/tool-sources`: Tool sources

- Component: `components/toolSources/ToolSourcesPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: nothing.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a, a few sources | code |
| 6 | One filter language | n/a, a few sources | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | n/a, no view state | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/toolSources/ToolSourcesPage.tsx:61`; no Retry.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: a table with no rows: `components/toolSources/ToolSourcesPage.tsx:63-103`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: only the word "Organization": `components/toolSources/ToolSourcesPage.tsx:90`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: `components/toolSources/ToolSourcesPage.tsx:45-59`.

## Findings

### F1. "This organization only" does not say which one, and is offered with all organizations in view, where saving is then refused.
- Rule: 10. Mark: Partial.
- Evidence: `components/toolSources/ToolSourceForm.tsx:379-388`; without an organization none is sent `components/toolSources/ToolSourceForm.tsx:165-172`, and the server refuses (`apps/api/src/services/toolSources/service.ts:216-232`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name the organization, or let the person choose it. Filed: . Fixed: .

### F2. A row has no actions; to rediscover, edit or delete, the source is opened first.
- Rule: 3. Mark: Partial.
- Evidence: `components/toolSources/ToolSourcesPage.tsx:82-99`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the row menu with the actions of the record. Filed: . Fixed: .
