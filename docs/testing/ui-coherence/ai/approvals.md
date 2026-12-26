# `/approvals`: Action approvals

- Component: `components/approvals/ApprovalsInbox.tsx`. Type: List.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the step that confirms who you are, and approving on a phone.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Pass | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: one text for every failure: `components/approvals/ApprovalsInbox.tsx:2033-2050`; Retry is there.
- SF3 (rule 10), the organization is missing, is only the word "Organization", or is plain text instead of a link. Here: plain text: `components/approvals/ApprovalsInbox.tsx:1515`.
- SF4 (rule 2), device names are plain text, though the page has the device's id. Here: `components/approvals/ApprovalsInbox.tsx:1586` and `components/approvals/ApprovalDeviceList.tsx:41`; the hostname, not the display name.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: `components/approvals/ApprovalsInbox.tsx:1960-2060`.
- SF6 (rule 12), filters, and on some pages the open row, are lost on reload and are not in a shared link. Here: `components/approvals/ApprovalsInbox.tsx:549-551`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: `components/approvals/ApprovalsInbox.tsx:1889`, `components/approvals/ApprovalsInbox.tsx:2107`.

## Findings

### F1. A link to one waiting request can say "That approval is no longer pending." while it still waits.
- Rule: 15. Mark: Fail.
- Evidence: the link is looked up only among the loaded rows `components/approvals/ApprovalsInbox.tsx:748-756`, and a page is 25 `components/approvals/ApprovalsInbox.tsx:88`; the other kind of link asks the server, but then opens a status to read and not the request to decide `components/approvals/ApprovalsInbox.tsx:713-735`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask the server for that request too. Filed: . Fixed: .

### F2. "Expiring soonest", the order the page starts with, sorts only the loaded rows; a request that expires first can be on a page not loaded yet.
- Rule: 13. Mark: Partial.
- Evidence: `components/approvals/ApprovalsInbox.tsx:551`, `components/approvals/ApprovalsInbox.tsx:1818`; the server sends the newest first (`apps/api/src/routes/approvals.ts:433`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: sort on the server. Filed: . Fixed: .

### F3. Search, the organization filter and its number look only at the loaded rows, and the text for no matches does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `components/approvals/ApprovalsInbox.tsx:1928`, `components/approvals/ApprovalsInbox.tsx:2063-2078`; the number of loaded rows and Load more stand elsewhere on the page `components/approvals/ApprovalsInbox.tsx:1992-2002`, `components/approvals/ApprovalsInbox.tsx:2253-2281`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say it in that text, with Load more beside it. Filed: . Fixed: .

### F4. The list does not follow the organization in the header, and does not say so.
- Rule: 10. Mark: Partial.
- Evidence: the line that names a page's scope stays empty for this kind of page (`lib/routeScope.ts:69`, `components/layout/ContextScopeLine.tsx:21-24`); the page's own filter starts at all `components/approvals/ApprovalsInbox.tsx:549-551`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: start the page's filter from the header. Filed: . Fixed: .

### F5. When a refresh in the background fails, the old rows stay and nothing says how old they are.
- Rule: 15. Mark: Fail.
- Evidence: `components/approvals/ApprovalsInbox.tsx:632-636`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say when the list was last read. Filed: . Fixed: .

### F6. Recent holds the newest 20 without saying so, and what was approved is not linked.
- Rule: 15. Mark: Fail.
- Evidence: `components/approvals/RecentApprovals.tsx:59`, `components/approvals/RecentApprovals.tsx:95`, `components/approvals/RecentApprovals.tsx:201`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the list is cut, and link the object. Filed: . Fixed: .
