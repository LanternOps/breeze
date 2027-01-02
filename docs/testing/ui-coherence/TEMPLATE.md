# `<route>`: <page name as the user sees it>

- Component: `<path>`. Type: List | Record | Editor | Overview | none of the four.
- Marked in code at `<commit>`, <date>. In the app: not run | <date>, local stack at `<commit>`.
- Not looked at: <tabs, roles or states that were skipped, and why>

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass / Partial / Fail / n/a | code / app |
| 2 | Everything named is a link | | |
| 3 | An object carries its actions | | |
| 4 | One name per thing | | |
| 5 | Act on the set you see | | |
| 6 | One filter language | | |
| 7 | A view before a page | | |
| 8 | One action, one dialog | | |
| 9 | Every action answers | | |
| 10 | The customer is the spine | | |
| 11 | One home, reachable by search | | |
| 12 | State lives in the URL | | |
| 13 | One skeleton per page type | | |
| 14 | One overlay grammar | | |
| 15 | Every state is designed | | |

## Findings

### F1. <one sentence: what the user cannot do, or does twice>
- Rule: 12. Mark: Partial.
- Evidence: `components/x/Y.tsx:120`, verified in code. Or: Alerts → Severity → High → reload → the filter is
  gone; verified in the app.
- Cost: A | B | C. Size: S | M | L.
- Fix: <the shared part to use, or what it lacks>. Filed: #<n>. Fixed: #<PR>.
