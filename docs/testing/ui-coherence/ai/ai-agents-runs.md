# `/ai-agents/runs`: Agent runs

- Component: `components/aiAgents/RunsListPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: nothing.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a, a past run offers no action | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, a log | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: one text for every status: `components/aiAgents/RunsListPage.tsx:653-662`; Retry is there.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: `components/aiAgents/RunsListPage.tsx:898`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: plain text: `components/aiAgents/RunsListPage.tsx:1014`.

## Findings

### F1. Under a status filter, and past the first 25 rows, a run that has moved on keeps its old status while the page says it is updating live.
- Rule: 15. Mark: Fail.
- Evidence: each poll reads the first page and merges only that `components/aiAgents/RunsListPage.tsx:743-747`; a run that left the filter is not in it. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the shown rows again by id, or say from which row on the list is not live. Filed: . Fixed: .

### F2. After new runs arrive, Load more leaves out some older ones.
- Rule: 13. Mark: Fail.
- Evidence: the list is cut back to 25 but the place to go on from is not moved `components/aiAgents/RunsListPage.tsx:749-752`; Load more uses the old place `components/aiAgents/RunsListPage.tsx:677`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: keep the loaded rows, or move the place with the cut. Filed: . Fixed: .

### F3. The chosen status and agent are not written to the address, so they are lost on reload; a link can carry only the agent.
- Rule: 12. Mark: Partial.
- Evidence: only the agent is read from the address `components/aiAgents/RunsListPage.tsx:559-565`; the changes set only the page's state `components/aiAgents/RunsListPage.tsx:837`, `components/aiAgents/RunsListPage.tsx:852`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: write them to the hash. Filed: . Fixed: .

### F4. Runs cannot be filtered by organization, trigger, verdict, device or date.
- Rule: 6. Mark: Partial.
- Evidence: the only filters are status and agent `components/aiAgents/RunsListPage.tsx:825-880`. Verified in code.
- Cost: B. Size: M.
- Belongs to: F1a.
- Fix: the generic filter bar. Filed: . Fixed: .

### F5. When a live update fails, the page goes on saying it is updating live.
- Rule: 15. Mark: Fail.
- Evidence: `components/aiAgents/RunsListPage.tsx:738`, `components/aiAgents/RunsListPage.tsx:754`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say when the list was last read. Filed: . Fixed: .

### F6. When the agents cannot be read, the filter offers only "All agents".
- Rule: 15. Mark: Fail.
- Evidence: `components/aiAgents/RunsListPage.tsx:592-609`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say so in the filter. Filed: . Fixed: .

### F7. The trigger does not say which alert or ticket started the run.
- Rule: 2. Mark: Partial.
- Evidence: `components/aiAgents/RunsListPage.tsx:1034`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: link the alert or ticket. Filed: . Fixed: .

### F8. "Duration" also counts the time the run waited in the queue.
- Rule: 4. Mark: Partial.
- Evidence: `components/aiAgents/RunsListPage.tsx:60-73`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: count from the start, or name the column for what it is. Filed: . Fixed: .

### F9. When the list updates itself during Load more, the rows just asked for never appear, and nothing is said.
- Rule: 9. Mark: Partial.
- Evidence: a live update makes the running read out of date `components/aiAgents/RunsListPage.tsx:730-731`, and its answer is dropped `components/aiAgents/RunsListPage.tsx:652-653`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: do not update while Load more runs. Filed: . Fixed: .
