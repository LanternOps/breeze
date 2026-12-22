# `/ai-agents/runs/[id]`: Agent run

- Component: `components/aiAgents/RunDetailPage.tsx`. Type: Record.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the workspace's own files, and each kind of proposal in every state.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, one run | code |
| 6 | One filter language | n/a, no list to filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/aiAgents/RunDetailPage.tsx:1449`; Retry is there for the run, not for the budget `components/aiAgents/RunDetailPage.tsx:1362`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: not named at all, though the id is in the answer (`packages/shared/src/types/aiAgentRuns.ts:723`).
- SF4 (rule 2), device names are plain text, though the page has the device's id. Here: `components/aiAgents/RunDetailPage.tsx:1830` and the devices of a patch plan `components/aiAgents/RunDetailPage.tsx:659-661`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: `components/aiAgents/RunDetailPage.tsx:1709-1735`. Belongs with C1.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: times `components/aiAgents/RunDetailPage.tsx:305`, sizes `components/aiAgents/RunArtifactsSection.tsx:9`, workspace status `components/aiAgents/RunWorkspaceSection.tsx:35`.

## Findings

### F1. A failed run does not say why, though the server sends the reason.
- Rule: 15. Mark: Partial.
- Evidence: the code of the error is read only for a cancelled run `components/aiAgents/RunDetailPage.tsx:1645`; only the limits on budget, time and turns are shown, as badges `components/aiAgents/RunDetailPage.tsx:1912-1930`; it is in the answer for every run (`packages/shared/src/types/aiAgentRuns.ts:758`). Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: show the reason for failed runs, in words. Filed: . Fixed: .

### F2. To attach a file to a ticket the technician must type the ticket's internal id by hand.
- Rule: 9. Mark: Partial.
- Evidence: `components/aiAgents/AttachArtifactToTicket.tsx:101-107`; the server takes only that id (`apps/api/src/routes/tickets/attachments.ts:254-260`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: a ticket picker that searches by number and subject. Filed: . Fixed: .

### F3. The alert or ticket that started the run is named by kind only.
- Rule: 2. Mark: Fail.
- Evidence: `components/aiAgents/RunDetailPage.tsx:1834`; the alert's id is in the answer (`packages/shared/src/types/aiAgentRuns.ts:726`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` for it. Filed: . Fixed: .

### F4. "Open report" opens the list of reports, not the report this run wrote.
- Rule: 2. Mark: Fail.
- Evidence: `components/aiAgents/RunDetailPage.tsx:2151`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link the report run. Filed: . Fixed: .

### F5. A failed run cannot be started again from its page.
- Rule: 3. Mark: Partial.
- Evidence: a search for `retry`, `rerun` and `runAgain` in `components/aiAgents/RunDetailPage.tsx` finds only Retry for the reads of the page. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Run again, for the triggers that can be repeated. Filed: . Fixed: .

### F6. Changes that wait for approval open Action approvals in general, not the request.
- Rule: 2. Mark: Fail.
- Evidence: `components/aiAgents/TicketProposalCard.tsx:256-257`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the link with the request's id, as the task page has. Filed: . Fixed: .

### F7. A suggested category is shown as "name not available".
- Rule: 15. Mark: Partial.
- Evidence: `components/aiAgents/TicketProposalCard.tsx:167`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: send the name with the proposal. Filed: . Fixed: .
