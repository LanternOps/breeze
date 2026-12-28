# `/settings/flow-limits`: Flow limits

- Component: `components/settings/FlowLimitsSettings.tsx`. Type: Editor.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the switch that turns Flows on, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a (no counts and no list) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). `components/settings/FlowLimitsSettings.tsx:141-144`.
- 6, an error without Retry (rule 15). `components/settings/FlowLimitsSettings.tsx:48-70,167`.
- 9, state that is not in the address (rule 12). The chosen organization. `components/settings/FlowLimitsSettings.tsx:36,146-165`.

## Findings

### F1. Changing the level drops typed numbers without a question.

- Rule: 9. Mark: Partial.
- Evidence: `components/settings/FlowLimitsSettings.tsx:146-165`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask when something was changed. Filed: . Fixed: .

### F2. The page is empty when Flows is switched off, and shows nothing while the limits load.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/FlowLimitsSettings.tsx:48-52,89,167-170`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: say that Flows is off, and draw a skeleton. Filed: . Fixed: .
