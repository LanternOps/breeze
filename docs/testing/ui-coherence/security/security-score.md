# `/security/score`: Security Score

- Component: `components/security/ScoreDetailPage.tsx`. Type: Overview.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page with real data; what each role sees.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: no object list | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a: no object rows | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Fail | code |
| 6 | One filter language | n/a: no filter | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a: no action on the page | code |
| 9 | Every action answers | n/a: no action on the page | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | n/a: no state to keep | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a: no overlay | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF3 (rule 4), SF4 (rule 11), SF6 (rule 5).

## Findings

### F1. With no data at all, the page shows a score of 0, grade F and every category as critical.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:238-251` and `apps/api/src/routes/security/helpers.ts:900-901`; drawn at `components/security/ScoreDetailPage.tsx:163-207`, verified in code.
- Cost: A. Size: S.
- Fix: an empty state when no device was measured. Filed: . Fixed: #15224.
- Belongs to: S1.

### F2. A category without data still gets a score, and the page shows it as measured.
- Rule: 15. Mark: Fail.
- Evidence: 100 for patches (`apps/api/src/services/securityPosture.ts:174-183`), 50 for encryption (`:216-221`); the data gap noted there is not shown (`components/security/ScoreDetailPage.tsx:235-285`), verified in code.
- Cost: A. Size: M.
- Fix: show how many devices each category is based on. Filed: . Fixed: .
- Belongs to: this area.

### F3. A category does not lead to its own page, though most have one.
- Rule: 2. Mark: Fail.
- Evidence: `components/security/ScoreDetailPage.tsx:240-242`, verified in code.
- Cost: B. Size: S.
- Fix: link the name to Encryption, Firewall and the others. Filed: . Fixed: .
- Belongs to: this area.

### F4. "Devices audited" stops at 2,000 and does not say so.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/security/dashboard.ts:217-222`, verified in code.
- Cost: B. Size: M.
- Fix: count on the server without the limit, or say how many were read. Filed: . Fixed: .
- Belongs to: this area.

### F5. The page does not say whose score it is.
- Rule: 10. Mark: Partial.
- Evidence: the header at `components/security/ScoreDetailPage.tsx:148-153` names no organization, and there is no split by organization, verified in code.
- Cost: B. Size: M.
- Fix: a score per organization when all are in view. Filed: . Fixed: .
- Belongs to: needs a spec.

### F6. The bar and the badge of one category can disagree: the bar turns green at 80, the badge at 90.
- Rule: 4. Mark: Partial.
- Evidence: `components/security/ScoreDetailPage.tsx:249` and `:267`; `apps/api/src/routes/security/dashboard.ts:223`, verified in code.
- Cost: C. Size: S.
- Fix: one set of limits. Filed: . Fixed: .
- Belongs to: this area.
