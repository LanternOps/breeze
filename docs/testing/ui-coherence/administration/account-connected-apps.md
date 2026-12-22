# `/account/connected-apps`: Connected apps

- Component: `components/account/MyConnectedAppsPage.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the consent screen of an app.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | n/a (an app has no record to open) | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (a few apps of one user, no bulk action) | code |
| 6 | One filter language | n/a (a few rows, nothing to filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a (revoking your own app starts only here) | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | n/a (the page is about the user, not a customer) | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a (no tab, filter, sort or page to keep) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. An app whose authorization has ended is still shown as Active.

- Rule: 15. Mark: Fail.
- Evidence: `components/account/MyConnectedAppsPage.tsx:175-190` looks only at `revokedAt`; the answer also lists ended authorizations and does not say so (`apps/api/src/routes/lifecycle.ts:264-277`, `:324-326`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: return the end of the authorization and show "Ended". Filed: . Fixed: .

### F2. The page says that access stops within 10 minutes; `/admin/connected-apps` says 15 for the same thing.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/common.json:735`, `:741`, `:743`; `locales/en/admin.json:139`, `:175`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one sentence for both pages, checked against what the server does. Filed: . Fixed: .

### F3. The warning before revoking the only app speaks of "your tenant"; the glossary word is organization.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/common.json:745`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use the glossary word. Filed: . Fixed: .

### F4. Error texts and relative times are English in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/account/MyConnectedAppsPage.tsx:56`, `:62`, `:99`; `components/account/relativeTime.ts:7-22`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys and the shared formatters. Filed: . Fixed: .

### F5. Revoke does not go through `runAction` (shared fault 7).

- Rule: 9. Mark: Partial.
- Evidence: `components/account/MyConnectedAppsPage.tsx:84-116`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction`. Filed: . Fixed: .

### F6. The page opens outside the console and search does not find it (shared fault 8).

- Rule: 11. Mark: Partial.
- Evidence: `pages/account/connected-apps.astro:2`; the only links are the user menu (`components/layout/Header.tsx:679`) and the tabs of the account pages. Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: mount it in the console and register it for search. Filed: . Fixed: .

### F7. The page header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/account/MyConnectedAppsPage.tsx:120-132`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .

### F8. The revoke dialog is written by hand (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/account/MyConnectedAppsPage.tsx:345`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with a reason field. Filed: . Fixed: .
