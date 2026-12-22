# `/ai-agents/impact`: AI impact

- Component: `components/aiAgents/ImpactPage.tsx`. Type: Overview.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the dialogs that promote or acknowledge a Wisp action, and the parts for unattended work.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | n/a, one time window | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/aiAgents/ImpactMeasuredBand.tsx:305-308` and `components/aiAgents/ImpactHelpdeskBand.tsx:165-168`; no Retry there. The main report has it.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: one line of text: `components/aiAgents/ImpactPage.tsx:638-642`.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: names in the table by organization are plain text: `components/aiAgents/ImpactEstimateBand.tsx:418`.
- SF4 (rule 2), device names are plain text, though the page has the device's id. Here: in the Wisp section: `components/aiAgents/WispTrustSection.tsx:282-296`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: the profile of the agent as stored: `components/aiAgents/ImpactHelpdeskBand.tsx:107`.

## Findings

### F1. The figures at the top cannot be opened: alerts judged, noise, triaged, drafts and fixes lead nowhere.
- Rule: 5. Mark: Fail.
- Evidence: `components/aiAgents/ImpactEstimateBand.tsx:180-213`; only the fixes ready for promotion link `components/aiAgents/ImpactEstimateBand.tsx:257-262`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: open the runs with that filter; the runs list needs the filters first (see its F4). Filed: . Fixed: .

### F2. In the helpdesk tables the same agent repeats once per organization, and the organization is not shown.
- Rule: 10. Mark: Partial.
- Evidence: `components/aiAgents/ImpactHelpdeskBand.tsx:62-68`, `components/aiAgents/ImpactHelpdeskBand.tsx:99-107`; the id is in the answer (`packages/shared/src/types/aiAgentImpactHelpdesk.ts:17`, `packages/shared/src/types/aiAgentImpactHelpdesk.ts:36`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: an organization column. Filed: . Fixed: .

### F3. When the main report cannot be read, the measured, helpdesk and Wisp parts go away too, though each has its own read.
- Rule: 15. Mark: Partial.
- Evidence: `components/aiAgents/ImpactPage.tsx:662-684`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: draw those parts beside the error. Filed: . Fixed: .

### F4. The menu of the page is made by hand.
- Rule: 14. Mark: Partial.
- Evidence: `components/aiAgents/ImpactPage.tsx:581`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ActionMenu`. Filed: . Fixed: .

### F5. The tiles are not the shared ones that open what they count.
- Rule: 13. Mark: Partial.
- Evidence: `components/aiAgents/ImpactEstimateBand.tsx:180-213`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the shared tile, once there is a list to open. Filed: . Fixed: .
