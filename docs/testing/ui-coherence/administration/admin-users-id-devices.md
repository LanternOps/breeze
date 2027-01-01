# `/admin/users/[id]/devices`: Trusted devices of a user

- Component: `components/admin/UserDevicesPage.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mobile app.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | n/a (phones for approvals, not managed devices) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (a few phones of one user, no bulk action) | code |
| 6 | One filter language | n/a (a few rows, nothing to filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | n/a (the page is about one user, named at the top) | code |
| 11 | One home, reachable by search | n/a (opened from the row of the user on `/settings/users`) | code |
| 12 | State lives in the URL | n/a (no tab, filter, sort or page to keep) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. "See related audit events" opens the whole audit log, not the events of this user.

- Rule: 2. Mark: Fail.
- Evidence: `components/admin/UserDevicesPage.tsx:306-311`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: open the audit log filtered by the user. Filed: . Fixed: .

### F2. When the user cannot be read, the page shows the id in place of the name and no error (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/UserDevicesPage.tsx:95-105`, `:214`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: a partial-failure notice with Retry. Filed: . Fixed: .

### F3. The same phones are drawn by a second component on `/account/devices` (F1 there).

- Rule: 1. Mark: Partial.
- Evidence: `components/admin/UserDevicesPage.tsx:240-303`. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: one list component for both pages. Filed: . Fixed: .

### F4. Block here is Revoke on `/account/devices` (F2 there).

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/UserDevicesPage.tsx:295`; `components/account/MobileDevicesPage.tsx:225`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one word for the action. Filed: . Fixed: .

### F5. Relative times are English in every language (shared fault 2), and a text says "in your tenant".

- Rule: 4. Mark: Partial.
- Evidence: `components/account/relativeTime.ts:7-22`, used at `components/admin/UserDevicesPage.tsx:270`, `:274`, `:280`; `locales/en/admin.json` `userDevicesPage.unauthorized.description`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the shared formatters and the glossary word. Filed: . Fixed: .

### F6. Blocking a phone has a dialog of its own (F4 of `/account/devices`).

- Rule: 8. Mark: Partial.
- Evidence: `components/admin/UserDevicesPage.tsx:327-345`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one dialog for both pages. Filed: . Fixed: .

### F7. Block does not go through `runAction` (shared fault 7).

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/UserDevicesPage.tsx:120-153`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction`. Filed: . Fixed: .

### F8. The page header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/admin/UserDevicesPage.tsx:203-218`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .

### F9. The block dialog is written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/UserDevicesPage.tsx:345`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with a reason field. Filed: . Fixed: .

### F10. The "not allowed" and empty panels are written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/UserDevicesPage.tsx:163-178`, `:234-238`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied` and `EmptyState`. Filed: . Fixed: .
