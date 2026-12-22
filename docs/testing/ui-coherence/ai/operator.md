# `/operator`: AI tasks

- Component: `components/aiOperator/OperatorWorkspace.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the form that sets up a new employee; the form for a leaver was read.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no action on a task | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Tasks | The list, with Load more. F1 to F3. |
| Library | The recipes of one organization; asks to choose one. F4. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: a refusal shows the server's words, a fault has Retry: `components/aiOperator/OperatorTaskList.tsx:84-101`. The library does the same.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: `components/aiOperator/OperatorTaskList.tsx:83-85`, `components/aiOperator/RecipeLibrary.tsx:38-44`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: the list does not name it, though the id is in each row (`packages/shared/src/types/aiOperator.ts:197`): `components/aiOperator/OperatorTaskList.tsx:115-128`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: no header at all, and tabs by hand: `components/aiOperator/OperatorWorkspace.tsx:46-67`.
- SF8 (rule 11), the page cannot be found in search. Here: left out when the search index is built.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: the names of tools in "Allow tools": `components/aiOperator/RecipeCard.tsx:167-170`.

## Findings

### F1. A row shows only state, goal and time, not the device or person, not the agent, and not what the task waits for.
- Rule: 2. Mark: Partial.
- Evidence: `components/aiOperator/OperatorTaskList.tsx:115-128`; all of it is in the answer (`packages/shared/src/types/aiOperator.ts:192-214`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: columns for target, agent and reason to wait, with links. Filed: . Fixed: .

### F2. Tasks cannot be filtered or searched, not even for those that wait for a person.
- Rule: 6. Mark: Fail.
- Evidence: the read sends only size and place `components/aiOperator/OperatorTaskList.tsx:21-24`; the server takes state and device (`apps/api/src/routes/aiOperatorTasks.ts:253-265`). Verified in code.
- Cost: B. Size: M.
- Belongs to: F1a.
- Fix: the generic filter bar, with state first. Filed: . Fixed: .

### F3. The list does not update by itself and has no Refresh, so a task that began to wait looks as if it still runs.
- Rule: 15. Mark: Partial.
- Evidence: it is read once when the page opens `components/aiOperator/OperatorTaskList.tsx:78-81`; a search for `setInterval` and `refresh` in the file finds nothing. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: read again while tasks run, or a Refresh button with the time of the last read. Filed: . Fixed: .

### F4. A recipe that starts from a device or an alert says so, but does not lead there.
- Rule: 9. Mark: Partial.
- Evidence: `components/aiOperator/RecipeCard.tsx:317-319`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a link to the devices and the alerts. Filed: . Fixed: .
