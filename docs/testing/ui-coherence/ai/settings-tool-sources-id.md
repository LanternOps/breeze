# `/settings/tool-sources/[id]`: Tool source

- Component: `components/toolSources/ToolSourceDetail.tsx`. Type: Record.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: how a source is read on the server.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | n/a, no other object is named | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | n/a, no view state | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the error replaces the page, also for a source that is gone, with no way back and no Retry: `components/toolSources/ToolSourceDetail.tsx:125-127`.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: the word for "back" stands in for the loading state: `components/toolSources/ToolSourceDetail.tsx:129`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: only the word "Organization": `components/toolSources/ToolSourceDetail.tsx:143`.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: a source can have many tools; there is no search and no filter for enabled or to review: `components/toolSources/DiscoveredToolsTable.tsx:228-272`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: `components/toolSources/ToolSourceDetail.tsx:138-160`. Belongs with C1.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: the proposed tier is a bare number beside a tier in words: `components/toolSources/DiscoveredToolsTable.tsx:263-264`.

## Findings

### F1. While tools are discovered, one failed read replaces the whole page with an error until the next read.
- Rule: 15. Mark: Partial.
- Evidence: the page reads again every three seconds `components/toolSources/ToolSourceDetail.tsx:89-97`; any failure sets the error `components/toolSources/ToolSourceDetail.tsx:61-64`, and the error is drawn before the record `components/toolSources/ToolSourceDetail.tsx:125-127`. When the last read fails, the error stays. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the record and say that the refresh failed. Filed: . Fixed: .

### F2. Discovery that takes longer than a minute ends without a word; the button comes back as if it had finished.
- Rule: 9. Mark: Partial.
- Evidence: twenty reads, then the state is cleared `components/toolSources/ToolSourceDetail.tsx:90-96`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that it is still going on. Filed: . Fixed: .

### F3. Tools cannot be selected: all reading tools are enabled at once, or each one by hand.
- Rule: 5. Mark: Partial.
- Evidence: the two bulk buttons `components/toolSources/DiscoveredToolsTable.tsx:186-191`; no checkboxes in the table `components/toolSources/DiscoveredToolsTable.tsx:228-272`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: selection with Enable, Disable and a tier. Filed: . Fixed: .
