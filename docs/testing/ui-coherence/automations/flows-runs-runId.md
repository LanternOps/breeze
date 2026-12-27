# `/flows/runs/[runId]`: Flow run

- Component: `components/flows/FlowRunPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: runs with steps that repeat for many items, seen only as code; what each error code reads like.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, one object is shown | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no set | code |
| 6 | One filter language | n/a, no list | code |
| 7 | A view before a page | n/a, a record | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | n/a, opened from the flow and from the deliveries | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/flows/FlowRunPage.tsx:47-56`; Retry is there; nothing is drawn while it loads (`:46`).
- SF4 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: `components/flows/FlowRunPage.tsx:83`, where an unknown name becomes an id (`:60`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/flows/FlowRunPage.tsx:65-86`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the step id and tool (`components/flows/FlowRunTimeline.tsx:244-245`).

## Findings

### F1. The person who approved a step is shown as an id.
- Rule: 2. Mark: Partial.
- Evidence: `components/flows/FlowRunTimeline.tsx:195-198`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return the name with the step and link the user. Filed: . Fixed: .

### F2. A run that waits for approval opens Action approvals in general, not the request it waits for.
- Rule: 9. Mark: Partial.
- Evidence: `components/flows/FlowRunPage.tsx:110-117`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: link to the request. Filed: . Fixed: .

### F3. Cancel run starts at once and cannot be undone.
- Rule: 9. Mark: Partial.
- Evidence: `components/flows/FlowRunPage.tsx:25-31` and `:134-142`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F4. A failed run cannot be started again from its own page.
- Rule: 3. Mark: Partial.
- Evidence: the only action is Cancel run (`components/flows/FlowRunPage.tsx:132-144`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Run again, which opens the run dialog of the flow with the same inputs. Filed: . Fixed: .

### F5. The devices and scripts of a step are only ids inside its raw input and output.
- Rule: 2. Mark: Partial.
- Evidence: `components/flows/FlowRunTimeline.tsx:164-170`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: a line above the raw text with links to the devices and the script. Filed: . Fixed: .

### F6. The cost of an AI step is always in the same format, and a cost below half a cent reads $0.00.
- Rule: 4. Mark: Partial.
- Evidence: `components/flows/FlowRunTimeline.tsx:22-24`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the shared money format, with "less than" for small amounts. Filed: . Fixed: .

### F7. The opened step is not in the address, so a link to a failed step shows it closed.
- Rule: 12. Mark: Partial.
- Evidence: `components/flows/FlowRunTimeline.tsx:98`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: keep the open step in the hash. Filed: . Fixed: .

### F8. When a step's details do not load there is no Retry; closing and opening the step reads them again.
- Rule: 15. Mark: Partial.
- Evidence: `components/flows/FlowRunTimeline.tsx:151-153`, verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: the shared error state. Filed: . Fixed: #15225.
