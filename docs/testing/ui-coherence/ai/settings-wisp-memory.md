# `/settings/wisp-memory`: Wisp memory

- Component: `components/settings/WispMemoryPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: what Wisp does with each kind of memory.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, each memory is judged alone | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Mine | The person's own memories. |
| Organization | Needs an organization, chosen on the page. |
| Partner | Only for partner users. |
| Users | Only for those who manage the whole partner; needs a person. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: Retry for the memories, none for the list of people: `components/settings/WispMemoryPage.tsx:249-251`, `components/settings/WispMemoryPage.tsx:260-270`.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: no search and no filter for type or status: `components/settings/WispMemoryPage.tsx:217-248`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: header `components/settings/WispMemoryPage.tsx:192-195`, tabs `components/settings/WispMemoryPage.tsx:197-216`.

## Findings

### F1. What Wisp remembers is shown as raw program text, with the subject's internal key.
- Rule: 4. Mark: Partial.
- Evidence: `components/settings/WispMemoryPage.tsx:313-328`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a sentence for each type of memory. Filed: . Fixed: .

### F2. The device or person a memory is about is not a link.
- Rule: 2. Mark: Partial.
- Evidence: `components/settings/WispMemoryPage.tsx:301-304`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: send the id with the subject and use `EntityLink`. Filed: . Fixed: .

### F3. Retract takes effect at once and cannot be undone here.
- Rule: 9. Mark: Partial.
- Evidence: `components/settings/WispMemoryPage.tsx:376-385`, `components/settings/WispMemoryPage.tsx:138-157`; a retracted memory has no action `components/settings/WispMemoryPage.tsx:365-376`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F4. The Organization tab ignores the organization in the header, and the choice made here is lost on reload.
- Rule: 10. Mark: Partial.
- Evidence: it starts empty `components/settings/WispMemoryPage.tsx:59` and is only in memory `components/settings/WispMemoryPage.tsx:217-224`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: start from the header, and keep the choice in the address. Filed: . Fixed: .

### F5. The chosen organization or person is not in a shared link.
- Rule: 12. Mark: Partial.
- Evidence: only the tab is written to the address `components/settings/WispMemoryPage.tsx:69-72`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: write it beside the tab. Filed: . Fixed: .

### F6. The list stops at 500 memories and does not say so.
- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/services/wisp/memoryService.ts:109-115`; the page draws what it gets `components/settings/WispMemoryPage.tsx:125-126`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the list is cut. Filed: . Fixed: .
