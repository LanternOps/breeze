# `/settings/ai-usage`: AI usage and budget

- Component: `components/settings/AiUsagePage.tsx`. Type: Overview.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the quality table, beyond its frame.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a, no home list for conversations | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a, figures and a log | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a, a log | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, no action | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and many load errors have no Retry. Here: `components/settings/AiUsagePage.tsx:231-235` and the breakdown `components/settings/aiModels/AiUsageBreakdown.tsx:221-222`; no Retry.
- SF2 (rule 15), while it loads, a page or panel is one line of text, a bare spinner, or a table with no rows. Here: `components/settings/AiUsagePage.tsx:188-194`; the same spinner replaces the page when the flagged filter is set.
- SF5 (rule 6), filters are controls made for one page, and some lists have none. Here: one checkbox, no person, date or status: `components/settings/AiUsagePage.tsx:357-364`.
- SF6 (rule 12), filters, and on some pages the open row, are lost on reload and are not in a shared link. Here: the flagged filter `components/settings/AiUsagePage.tsx:114` and the dates of the breakdown `components/settings/aiModels/AiUsageBreakdown.tsx:72-73`; the breakdown's tab is in the address.
- SF7 (rule 13), the page header or the tabs are written by hand instead of with the shared parts. Here: header `components/settings/AiUsagePage.tsx:219-229`, tabs `components/settings/aiModels/AiUsageBreakdown.tsx:189-217`.
- SF9 (rule 4), fixed English words, names from the code, and dates or sizes in the page's own format are shown. Here: status `components/settings/AiUsagePage.tsx:389-395`, a fixed word `components/settings/AiUsagePage.tsx:401`, and a model name cut to its first two parts, without its version `components/settings/AiUsagePage.tsx:385`.

## Findings

### F1. When the usage cannot be read, the page shows a cost of zero, zero messages and zero tokens.
- Rule: 15. Mark: Fail.
- Evidence: an answer that is not a success is passed over `components/settings/AiUsagePage.tsx:134-136`, and the tiles fall back to zero `components/settings/AiUsagePage.tsx:239-264`. After the flagged filter is changed, the previous figures stay instead. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an error with Retry in place of the tiles. Filed: . Fixed: .

### F2. With all organizations in view, the page says there are no AI sessions, under figures that count them.
- Rule: 15. Mark: Fail.
- Evidence: without an organization the server sends an empty list (`apps/api/src/routes/ai.ts:1881-1883`), while the figures cover all (`apps/api/src/routes/ai.ts:1756-1762`); the text `components/settings/AiUsagePage.tsx:412-416`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: ask to choose an organization, or list the conversations of all. Filed: . Fixed: .

### F3. When the conversations cannot be read, the page says there are none; after the flagged filter is changed, it keeps the previous ones.
- Rule: 15. Mark: Fail.
- Evidence: a failed answer is passed over `components/settings/AiUsagePage.tsx:138-141`; the empty text `components/settings/AiUsagePage.tsx:412-416`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: an error with Retry in the table. Filed: . Fixed: .

### F4. The conversations stop at the newest 50, and the page neither says so nor offers more.
- Rule: 13. Mark: Partial.
- Evidence: `components/settings/AiUsagePage.tsx:120-122`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Load more. Filed: . Fixed: .

### F5. A conversation does not say whose it is and cannot be opened, not even when it is flagged.
- Rule: 2. Mark: Partial.
- Evidence: `components/settings/AiUsagePage.tsx:380-411`; the person's id is in the answer `components/settings/AiUsagePage.tsx:54-57`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the person's name, and the conversation for those who may read it. Filed: . Fixed: .

### F6. The page does not name the organization the figures are for.
- Rule: 10. Mark: Partial.
- Evidence: `components/settings/AiUsagePage.tsx:219-229`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the organization's name, or "All organizations", in the header. Filed: . Fixed: .
