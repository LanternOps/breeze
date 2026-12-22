# `/admin/patch-advisories`: Patch advisories

- Component: `components/admin/PatchAdvisoriesAdmin.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, how an advisory is found.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Findings

### F1. The list ends at 500 advisories without saying so.

- Rule: 15. Mark: Partial.
- Evidence: `apps/api/src/routes/admin/patchAdvisories.ts:43` and the `LIMIT` of the list query; `components/admin/PatchAdvisoriesAdmin.tsx:182-200` shows no number. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: say that the list is cut. Filed: . Fixed: .

### F2. The notice that a refresh failed has no Retry (shared fault 3).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/PatchAdvisoriesAdmin.tsx:178-180`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `PartialFailureNotice` with Retry. Filed: . Fixed: .
