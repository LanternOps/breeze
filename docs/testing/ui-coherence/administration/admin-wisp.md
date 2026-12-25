# `/admin/wisp`: Wisp

- Component: `components/admin/WispAdminPage.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, how grants are made.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Partial | code |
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
| 15 | Every state is designed | Fail | code |

## Findings

### F1. After Refresh, a partner that was opened before keeps its old grants under the new numbers.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/WispAdminPage.tsx:77-102` does not clear the grants; they are read again only when missing or failed (`:142-143`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: read the grants of the open partner again, and drop the others. Filed: . Fixed: .

### F2. The scope of a grant for one organization is the id of the organization, not its name.

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/WispAdminPage.tsx:374-376`; `apps/api/src/services/wisp/adminOverview.ts:231-246` returns only the id. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: return the name and link it. Filed: . Fixed: .

### F3. The budget is a bare number of cents, and a person without a name is the first 8 characters of an id.

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/WispAdminPage.tsx:372`, `:382`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `lib/i18n/format.ts`; the email in place of the id. Filed: . Fixed: .

### F4. The "platform administrator" panel is written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/WispAdminPage.tsx:189-205`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
