# `/flows`: Flows

- Component: `components/flows/FlowsPage.tsx`. Type: List.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the limits page behind "Run limits"; what a bulk action answers for each reason it skips a flow; the tab strip above the page beyond its counts.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | Fail | code |
| 7 | A view before a page | n/a, this is the home list | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/flows/FlowsPage.tsx:44-49`; the list has Retry, but no access and a timeout are both told as "could not load". F4e.
- SF4 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: `components/flows/FlowsPage.tsx:74`.
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/flows/FlowsPage.tsx:123-150`.

## Findings

### F1. Enable from the list skips the enable dialog, so the approvals given in advance are dropped and the flow then waits for a person at each such step.
- Rule: 8. Mark: Partial.
- Evidence: the list sends at once (`components/flows/flowListActions.tsx:108-116`) and the server enables with none (`apps/api/src/routes/flowsBulk.ts:175-177`); the record asks first (`components/flows/FlowDetailPage.tsx:344-357`, `components/flows/FlowEnableDialog.tsx:148-211`). Turning a flow off and on again from the list is enough, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: open the same dialog for one flow, and say before a bulk enable which flows will wait for approval. Filed: . Fixed: .

### F2. Disable from the list starts at once, though it cancels runs in progress; the record asks first and says so.
- Rule: 9. Mark: Partial.
- Evidence: `components/flows/flowListActions.tsx:117-125` against `components/flows/FlowDetailPage.tsx:359-368`; the text is in `locales/en/flows.json:374`, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the same `ConfirmDialog`, with the number of flows. Filed: . Fixed: .

### F3. When Enable from the list clears a webhook secret, nobody is told, and every request to the flow is refused until a new one is made.
- Rule: 9. Mark: Partial.
- Evidence: the server reports it (`apps/api/src/services/flows/versions.ts:494`) and the bulk action keeps only success (`apps/api/src/routes/flowsBulk.ts:177-178`); the record shows it (`components/flows/FlowDetailPage.tsx:229-238`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: return it for each flow and name those flows in the answer. Filed: . Fixed: .

### F4. The list has no search and no filter, not even by status.
- Rule: 6. Mark: Fail.
- Evidence: `components/flows/FlowsPage.tsx:152-179` passes no toolbar; the request has only a page (`:38-41`), verified in code.
- Cost: B. Size: M.
- Belongs to: F4e.
- Fix: the filter bar with status; a search by name also needs the server, which F4e leaves out. Filed: . Fixed: .

### F5. A row offers no Run now, no Edit and no way to the runs.
- Rule: 3. Mark: Partial.
- Evidence: `components/flows/flowListActions.tsx:98-139`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: add the three, from the actions of the record. Filed: . Fixed: .

### F6. No column can be sorted.
- Rule: 13. Mark: Partial.
- Evidence: no column has a `sortKey` (`components/flows/FlowsPage.tsx:55-112`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: sorting on the server for name, status and updated. Filed: . Fixed: .

### F7. The button says "New Automation" on a page of flows.
- Rule: 4. Mark: Partial.
- Evidence: `components/flows/FlowsPage.tsx:146`; the text is in `locales/en/scripts.json:411`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: "New flow". Filed: . Fixed: .

### F8. Searching for "components" does not find the page.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:36-37`; the glossary lists the word (`docs/agents/ui-coherence.md:258`), verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: add the word. Filed: . Fixed: .
