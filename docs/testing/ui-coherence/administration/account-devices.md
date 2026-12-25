# `/account/devices`: Trusted devices

- Component: `components/account/MobileDevicesPage.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mobile app.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | n/a (a phone has no record to open) | code |
| 3 | An object carries its actions | n/a (phones for approvals, not managed devices) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (a few phones of one user, no bulk action) | code |
| 6 | One filter language | n/a (a few rows, nothing to filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | n/a (the page is about the user, not a customer) | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a (no tab, filter, sort or page to keep) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Pass | code |

## Findings

### F1. The same phones are drawn by a second component on `/admin/users/[id]/devices`, with other fields.

- Rule: 1. Mark: Partial.
- Evidence: `components/account/MobileDevicesPage.tsx:169-233`; `components/admin/UserDevicesPage.tsx:240-303`. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: one list component for both pages. Filed: . Fixed: .

### F2. The button says Revoke, the state after it says Blocked, and the administrator's page calls the same action Block.

- Rule: 4. Mark: Partial.
- Evidence: `components/account/MobileDevicesPage.tsx:191`, `:225`; `components/admin/UserDevicesPage.tsx:295`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one word for the action and its state. Filed: . Fixed: .

### F3. "Unknown device", error texts and relative times are English in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/account/MobileDevicesPage.tsx:40`, `:63`, `:69`, `:101`, `:200`; `components/account/relativeTime.ts:7-22`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys and the shared formatters. Filed: . Fixed: .

### F4. Revoking a phone has a dialog of its own here and another one on `/admin/users/[id]/devices`.

- Rule: 8. Mark: Partial.
- Evidence: `components/account/MobileDevicesPage.tsx:249-264`; `components/admin/UserDevicesPage.tsx:327-345`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one dialog, with the reason required or not as a setting. Filed: . Fixed: .

### F5. Revoke does not go through `runAction` (shared fault 7).

- Rule: 9. Mark: Partial.
- Evidence: `components/account/MobileDevicesPage.tsx:91-113`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction`. Filed: . Fixed: .

### F6. The page opens outside the console and search does not find it (shared fault 8).

- Rule: 11. Mark: Partial.
- Evidence: `pages/account/devices.astro:2`; the links are the user menu (`components/layout/Header.tsx:671`) and the tabs of the account pages. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: mount it in the console and register it for search. Filed: . Fixed: .

### F7. The page header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/account/MobileDevicesPage.tsx:117-129`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .

### F8. The revoke dialog is written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/account/MobileDevicesPage.tsx:264`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with a reason field. Filed: . Fixed: .
