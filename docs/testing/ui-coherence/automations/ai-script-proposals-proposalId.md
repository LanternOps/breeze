# `/ai-script-proposals/[proposalId]`: Script proposal

- Component: `components/scripts/ScriptProposalDetail.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the proposal card on Action approvals, which this page links to; what a proposal of each status looks like with real data.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, no set | code |
| 6 | One filter language | n/a, no list | code |
| 7 | A view before a page | n/a, a record | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | n/a, nothing is changed here | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | n/a, a record, opened from a device's activity | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | n/a, no overlay | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF3 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/scripts/ScriptProposalDetail.tsx:105-106`; no Retry.
- SF4 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: nothing on the page names it (`components/scripts/ScriptProposalDetail.tsx:115-134`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/scripts/ScriptProposalDetail.tsx:116`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the tab title in `pages/ai-script-proposals/[proposalId].astro:8`.

## Findings

### F1. The page leaves out most of the proposal: not the script, not the devices, not the runs and not the expected effect.
- Rule: 13. Mark: Fail.
- Evidence: the server sends all of them (`packages/shared/src/types/scriptProposals.ts:132-172`), the page reads the goal, status, risk and review summary (`components/scripts/ScriptProposalDetail.tsx:12-19` and `:115-134`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: draw `ScriptProposalApprovalCard` read-only, as Action approvals does (`components/approvals/ApprovalsInbox.tsx:1904-1908`); it shows the script and the devices (`components/ai/ScriptProposalApprovalCard.tsx:380-397`). Filed: . Fixed: .

### F2. A proposal that was saved or has run does not lead to the script or to the devices it ran on.
- Rule: 2. Mark: Partial.
- Evidence: the only link is to Action approvals, and only for some statuses (`components/scripts/ScriptProposalDetail.tsx:47` and `:135-144`); the saved script's id and the devices are in the answer (`packages/shared/src/types/scriptProposals.ts:155` and `:170`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link the saved script and each device. Filed: . Fixed: .

### F3. While it loads, the page is one line of text.
- Rule: 15. Mark: Partial.
- Evidence: `components/scripts/ScriptProposalDetail.tsx:93-95`, verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: the shared loading state. Filed: . Fixed: #15225.

### F4. One proposal has two views that show different things: this page, and the card that every other link opens.
- Rule: 1. Mark: Partial.
- Evidence: the device's activity leads here (`components/devices/DeviceActivityFeed.tsx:513`); the script editor leads to the card (`components/scripts/ScriptProvenancePanel.tsx:140`), verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: one address for a proposal; F1 already makes the content the same. Filed: . Fixed: .
