# `/security/trends`: Security Trends

- Component: `components/security/TrendsPage.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the chart with real data; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: no object list | code |
| 2 | Everything named is a link | n/a: nothing is named | code |
| 3 | An object carries its actions | n/a: no object rows | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no count of objects | code |
| 6 | One filter language | n/a: no filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a: no action on the page | code |
| 9 | Every action answers | n/a: no action on the page | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF3 (rule 4), SF4 (rule 11), SF5 (rule 12).

## Findings

### F1. With no data, the page shows a score of 0, a change of +0 and the word "stable".
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/compliance.ts:69-81`, drawn at `components/security/TrendsPage.tsx:205-248`, verified in code.
- Cost: A. Size: S.
- Fix: an empty state when there are no points. Filed: . Fixed: #15224.
- Belongs to: S1.

### F2. The page does not say whose trend it is, and cannot compare organizations.
- Rule: 10. Mark: Partial.
- Evidence: the header at `components/security/TrendsPage.tsx:190-195` names no organization, verified in code.
- Cost: B. Size: M.
- Fix: name the scope; a line per organization needs a spec. Filed: . Fixed: .
- Belongs to: needs a spec.

### F3. "Stable" is drawn with a falling arrow.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/TrendsPage.tsx:186-187`, verified in code.
- Cost: C. Size: S.
- Fix: a level arrow. Filed: . Fixed: .
- Belongs to: this area.

### F4. The dates under the chart are not in the user's own date format (they read 2026-12-22).
- Rule: 4. Mark: Partial.
- Evidence: `components/security/TrendsPage.tsx:300-301`, verified in code.
- Cost: C. Size: S.
- Fix: the shared date format on the axis. Filed: . Fixed: .
- Belongs to: this area.
