# `/ai-agents/fix-memory`: Fix memory

- Component: `components/aiAgents/FixMemoryPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: how a success rate is worked out, beyond the read the page uses.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, the only action ends one fix | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Fixes | Filters for system, status, scope and condition, Load more, evidence per row, Retire. |
| Reviewed steps | No filters and no Load more: stops at 100 (F2). |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/aiAgents/FixMemoryPage.tsx:114-122`; Retry is there.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: a table with no rows on the first load: `components/aiAgents/FixMemoryPage.tsx:256-262`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: the scope says "This client" and not which one, though the id is in the answer: `components/aiAgents/FixMemoryPage.tsx:27`, `components/aiAgents/FixMemoryPage.tsx:287`.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: `components/aiAgents/FixMemoryPage.tsx:228-252`.
- SF6 (rule 12), filters, and on some pages the open row, are lost on reload and are not in a shared link. Here: `components/aiAgents/FixMemoryPage.tsx:72-76`; the tab is in the address.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: tabs: `components/aiAgents/FixMemoryPage.tsx:196-223`.
- SF8 (rule 11), the page cannot be found in search. Here: links to it are on `/settings/ai-agents` and on the runs only.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: "client" for Organization, and "Signature" with eight characters when the condition has no name: `components/aiAgents/FixMemoryPage.tsx:287-289`.

## Findings

### F1. A failed "Load more" replaces the rows already loaded with an error, and Retry starts again at the first page.
- Rule: 15. Mark: Partial.
- Evidence: `components/aiAgents/FixMemoryPage.tsx:108-126`, `components/aiAgents/FixMemoryPage.tsx:256-262`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the rows and put the error beside the button. Filed: . Fixed: .

### F2. Reviewed steps stop at the newest 100 and the tab does not say so.
- Rule: 15. Mark: Partial.
- Evidence: the read asks for no limit `components/aiAgents/FixMemoryPage.tsx:140-143`, and the server answers with 100 (`apps/api/src/services/fixMemory/instructions.ts:26-34`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that the list is cut, or page it. Filed: . Fixed: .

### F3. The name of a fix is plain text; to see the script or playbook behind it the technician searches for it.
- Rule: 2. Mark: Partial.
- Evidence: `components/aiAgents/FixMemoryPage.tsx:284`. The answer has no id of the script or playbook (`apps/api/src/routes/fixMemory.ts:74-79`). Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the id and use `EntityLink`. Filed: . Fixed: .

### F4. No column can be sorted, so the fixes that fail most cannot be brought to the top.
- Rule: 13. Mark: Partial.
- Evidence: a search for `sort` in `components/aiAgents/FixMemoryPage.tsx` finds nothing. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: sorting on the server, by success rate and by last use. Filed: . Fixed: .

### F5. The dialog that retires reviewed steps asks "Retire this fix?".
- Rule: 4. Mark: Partial.
- Evidence: `components/aiAgents/FixMemoryPage.tsx:355-360`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a title for each kind. Filed: . Fixed: .
