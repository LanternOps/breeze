# `/settings/ai-agents`: AI agents

- Component: `components/settings/AiAgentsPage.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: each step of the form that makes an agent, and the table that promotes actions.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a, a few agents | code |
| 6 | One filter language | n/a, a few agents | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Pass | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/settings/AiAgentsPage.tsx:558-562`, and the schedules `components/settings/AiAgentSchedulesSection.tsx:1082-1086`; no Retry in either.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: `components/settings/AiAgentsPage.tsx:632-636`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: an agent of one organization does not say which one: `components/settings/AiAgentsPage.tsx:755-857`.

## Findings

### F1. Cancel, or closing the drawer, loses changes to an agent, or a new agent, without a warning; only changes to a schedule are asked about.
- Rule: 9. Mark: Partial.
- Evidence: the form tells the drawer only about the schedule `components/settings/AiAgentForm.tsx:129-131`, `components/settings/AiAgentsPage.tsx:606`; Cancel closes at once `components/settings/AiAgentForm.tsx:569-575`, and so does Cancel for a new agent `components/settings/AiAgentsPage.tsx:582`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: count every changed field as an edit. Filed: . Fixed: .

### F2. A link to an agent that is disabled or gone opens the plain list and says nothing.
- Rule: 15. Mark: Partial.
- Evidence: `components/settings/AiAgentsPage.tsx:211-223`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that the agent is disabled, with the way to enable it. Filed: . Fixed: .

### F3. "Run now" says the run is queued but does not lead to it.
- Rule: 9. Mark: Partial.
- Evidence: `components/settings/AiAgentsPage.tsx:477-493`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a link to the run in the message. Filed: . Fixed: .
