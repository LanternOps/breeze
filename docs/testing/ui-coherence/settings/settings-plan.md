# `/settings/plan`: Plan and features

- Component: `components/settings/PlanAndFeaturesPage.tsx`. Type: Record.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, a plan with a limit on devices, the routes for the plan and the number of devices, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | n/a (nothing can be changed here) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts to follow) | code |
| 6 | One filter language | n/a (no filter; the list is short) | code |
| 7 | A view before a page | n/a (the page is the full view) | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | n/a (no action on the page) | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Pass | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. The Limits column shows internal names and bare numbers, such as "maxRepairsPerStep: 2" and "perRunCostCents: 200".

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/PlanAndFeaturesPage.tsx:81-92,276-285`; `packages/shared/src/entitlements/registry.ts:90-94,126-129`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: translated names, and amounts as money. Filed: . Fixed: .

### F2. "No limit" is shown as "—", the same as "nothing known".

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/PlanAndFeaturesPage.tsx:81-92`; `packages/shared/src/entitlements/registry.ts:113-117`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "No limit". Filed: . Fixed: .

### F3. When the limit on devices cannot be read, the page does not say so, and paused enrollment stays unmentioned.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/PlanAndFeaturesPage.tsx:53-72`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: one line with Retry. Filed: . Fixed: .

### F4. A feature the server did not return is shown as Locked and "Never" expiring.

- Rule: 15. Mark: Partial.
- Evidence: `components/settings/PlanAndFeaturesPage.tsx:225-227,263`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `MissingValue`. Filed: . Fixed: .
