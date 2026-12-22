# `/operator/tasks/[taskId]`: AI task

- Component: `components/aiOperator/OperatorTaskDetail.tsx`. Type: Record.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the server's own rules for each step.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Fail | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, one task | code |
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

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Steps | The steps with their times, and a link to the ticket where a person must act. |
| Plan | Each version of the plan with its actions and approvals. |
| Events | The history. Says when it is cut. |
| Accounts | Only for a new employee. F2 is here. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/aiOperator/OperatorTaskDetail.tsx:247-259`; Retry is there.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: `components/aiOperator/OperatorTaskDetail.tsx:229-235`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: not named at all; the id is in the answer (`packages/shared/src/types/aiOperator.ts:197`): `components/aiOperator/OperatorTaskDetail.tsx:281-337`.
- SF4 (rule 2), device names are plain text, though the page has the device's id. Here: `components/aiOperator/OperatorTaskDetail.tsx:264-266`, `components/aiOperator/OperatorTaskDetail.tsx:289-290`.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: `components/aiOperator/OperatorTaskDetail.tsx:279-285`, `components/aiOperator/OperatorTaskDetail.tsx:359-378`. Belongs with C1.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: operation keys `components/aiOperator/OperatorTaskDetail.tsx:401`, the id and status of a run `components/aiOperator/OperatorTaskDetail.tsx:426-427`, steps in the history `components/aiOperator/OperatorTaskEvents.tsx:92`.

## Findings

### F1. The page does not update by itself and does not say how old it is, so "Running" can be long over.
- Rule: 15. Mark: Partial.
- Evidence: the task is read once `components/aiOperator/OperatorTaskDetail.tsx:223-225`; a search for `setInterval` and `refresh` in the file finds nothing. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: read again while the task runs, as the run page does. Filed: . Fixed: .

### F2. "Reveal" for a new account's password opens AI governance in general, not the account's entry.
- Rule: 9. Mark: Partial.
- Evidence: the link goes to the page's address only `components/aiOperator/OperatorTaskAccounts.tsx:35`, `components/aiOperator/OperatorTaskAccounts.tsx:65-72`; that page opens on Guardrails, and the password is under Approvals (`components/ai-risk/ApprovalHistoryFeed.tsx:245-262`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: open the Approvals tab at that entry, or reveal it here. Filed: . Fixed: .

### F3. A running task cannot be stopped or paused, though the page has words for both states.
- Rule: 3. Mark: Fail.
- Evidence: the page has no button besides Retry and the tabs; a search of `apps/api/src/routes/aiOperatorTasks.ts` finds no route for it, only the note that it comes later (`apps/api/src/routes/aiOperatorTasks.ts:7-9`). Verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: Stop for a running task, with what has been done so far. Filed: . Fixed: .

### F4. The agent and the ticket of a task are not links in the summary.
- Rule: 2. Mark: Partial.
- Evidence: the agent `components/aiOperator/OperatorTaskDetail.tsx:282-284`, where the task came from `components/aiOperator/OperatorTaskDetail.tsx:293-295`; the ticket is linked only on a step that waits for a person `components/aiOperator/OperatorTaskSteps.tsx:130-139`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink` for both. Filed: . Fixed: .
