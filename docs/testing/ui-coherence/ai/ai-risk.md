# `/ai-risk`: AI governance

- Component: `components/ai-risk/AiRiskDashboard.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the text of each tier; a test already binds the tiers to the server.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a, a log | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, a log | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Guardrails | The tools by tier, with a search. Not from the period. |
| Analytics | Figures and a chart for the period. F1 and F5. |
| Approvals | Actions of the third tier. F1, F2 and F3. |
| Rate limits | The limits in force. Its error has no Retry. |
| Denials | Refused and failed actions. F1 and F3. |
| Proposals | Script proposals. F4. |
| Discovery | The only tab that asks to choose an organization. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: the rate limits have one text and no Retry: `components/ai-risk/RateLimitStatus.tsx:100-106`. The other tabs tell no access apart, and Refresh reads them again.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: no tab says whose figures these are: `components/ai-risk/AiRiskDashboard.tsx:244-257`.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: `components/ai-risk/ApprovalHistoryFeed.tsx:70-80`, `components/ai-risk/AiRiskDashboard.tsx:260-300`.
- SF6 (rule 12), filters, and on some pages the open row, are lost on reload and are not in a shared link. Here: the period `components/ai-risk/AiRiskDashboard.tsx:142` and the filters of each tab; the tab is in the address.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: header `components/ai-risk/AiRiskDashboard.tsx:244-257`, tabs `components/ai-risk/AiRiskDashboard.tsx:305-323`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: `components/ai-risk/ToolExecutionAnalytics.tsx:131`, `components/ai-risk/ToolExecutionAnalytics.tsx:167`.

## Findings

### F1. With all organizations in view, the page says there were no tool executions, no approvals and no denied actions, whatever happened.
- Rule: 15. Mark: Fail.
- Evidence: without an organization the server answers with zeros and empty lists (`apps/api/src/routes/ai.ts:1907-1909`, `apps/api/src/routes/ai.ts:1974-1981`); the tabs draw that as an answer `components/ai-risk/ToolExecutionAnalytics.tsx:73-82`, `components/ai-risk/ApprovalHistoryFeed.tsx:127-129`, `components/ai-risk/RejectionDenialLog.tsx:156-158`. Only Discovery asks to choose an organization `components/ai-risk/ToolDiscoveryPanel.tsx:114-122`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: the same request to choose an organization on every tab, or figures across all. Filed: . Fixed: .

### F2. The Approvals tab knows 18 tools by name; every other action that needs approval is missing, and the tab can say there were none.
- Rule: 15. Mark: Fail.
- Evidence: the list `components/ai-risk/ApprovalHistoryFeed.tsx:23-42` and its use `components/ai-risk/ApprovalHistoryFeed.tsx:77`; the server's own list is longer (`apps/api/src/services/aiGuardrails.ts:518-540`). Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: take the tier from the server with each execution. Filed: . Fixed: .

### F3. Approvals and denials are picked from the newest 200 executions and 100 events of all kinds, and the tabs do not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/ai-risk/AiRiskDashboard.tsx:176-177`; the server's limits (`apps/api/src/routes/ai.ts:1915`, `apps/api/src/routes/ai.ts:1987`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: ask the server for that kind, with Load more. Filed: . Fixed: .

### F4. When the script proposals cannot be read, the tab says there are none in the period.
- Rule: 15. Mark: Fail.
- Evidence: `components/ai-risk/AiRiskDashboard.tsx:218-222`, `components/ai-risk/ScriptProposalsPanel.tsx:20-27`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an error with Retry; and a word when the feature is off. Filed: . Fixed: .

### F5. When the executions cannot be read, Analytics stays grey and the other tabs say nothing was found; after a change of period, the figures of the previous one stay.
- Rule: 15. Mark: Fail.
- Evidence: an error line stands above, but the tabs contradict it: the failure is thrown before the figures are replaced `components/ai-risk/AiRiskDashboard.tsx:204-208`; without figures the tab draws its loading state `components/ai-risk/ToolExecutionAnalytics.tsx:33`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: the shared error state in each tab. Filed: . Fixed: .

### F6. The conversation behind an action is eight characters of its id and cannot be opened.
- Rule: 2. Mark: Partial.
- Evidence: `components/ai-risk/RejectionDenialLog.tsx:210`, `components/ai-risk/ApprovalHistoryFeed.tsx:221`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: open the conversation, for those who may read it. Filed: . Fixed: .

### F7. Failed and still running actions wear the badge of a waiting one.
- Rule: 4. Mark: Partial.
- Evidence: `components/ai-risk/ApprovalHistoryFeed.tsx:134`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a badge for each status. Filed: . Fixed: .
