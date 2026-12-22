# `/account/delete`: Delete account

- Component: `components/account/AccountDeletionPage.tsx`. Type: Editor.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mail itself, an account that signs in through single sign-on.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a (no list) | code |
| 2 | Everything named is a link | n/a (names only the signed-in user) | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no list) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | n/a (a form, not a list) | code |
| 8 | One action, one dialog | n/a (the request starts only here) | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | n/a (the page is about the user, not a customer) | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a (no tab, filter or open record) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. The page promises that the account is removed within 30 days, but nothing in the API carries out a request, approved or not.

- Rule: 9. Mark: Fail.
- Evidence: the promise: `locales/en/common.json` `account.deletion.description`, drawn at `components/account/AccountDeletionPage.tsx:183-186`, `:220`, `:323-325`. A search for `accountDeletionRequests` and `account_deletion_requests` in `apps/api/src` finds the table, its routes and the table lists, and no job; approving only sets `processing` (`apps/api/src/routes/auth/accountDeletion.ts:705-719`). Verified in code.
- Cost: A. Size: L.
- Belongs to: needs a spec.
- Fix: decide who removes the account and when; until then, say what really happens. Filed: . Fixed: .

### F2. "We've notified an administrator" is shown even when no mail was sent.

- Rule: 9. Mark: Fail.
- Evidence: `components/account/AccountDeletionPage.tsx:322-325`; the mail is skipped without a mail service or a recipient, and a failed one is only logged (`apps/api/src/routes/auth/accountDeletion.ts:100-122`, `:156-158`); the answer does not wait for it (`:320-331`). Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return whether an administrator was reached, and name another way when not. Filed: . Fixed: .

### F3. Once a request is approved, the page shows the empty form again, as if nothing had been requested.

- Rule: 15. Mark: Fail.
- Evidence: the read returns only `pending` requests (`apps/api/src/routes/auth/accountDeletion.ts:184-198`); `components/account/AccountDeletionPage.tsx:189-197`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: return the approved request too, and show its state. Filed: . Fixed: .

### F4. When the status cannot be read, the page shows the empty form and no error (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/account/AccountDeletionPage.tsx:66-80` sets an error that only the "request received" panel draws (`:189-195`). Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry in place of the form. Filed: . Fixed: .

### F5. Cancelling the request gives no message; the form is simply back.

- Rule: 9. Mark: Partial.
- Evidence: `components/account/AccountDeletionPage.tsx:156-157`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction` with a success message. Filed: . Fixed: .

### F6. Dates have a format of their own (shared fault 6).

- Rule: 4. Mark: Partial.
- Evidence: `components/account/AccountDeletionPage.tsx:27-37`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `lib/dateTimeFormat.ts`. Filed: . Fixed: .

### F7. The page opens outside the console, search does not find it, and the user menu does not have it (shared fault 8).

- Rule: 11. Mark: Partial.
- Evidence: `pages/account/delete.astro:2`; the user menu lists devices and connected apps only (`components/layout/Header.tsx:671`, `:679`). Verified in code.
- Cost: C. Size: M.
- Belongs to: this area.
- Fix: mount it in the console and register it for search. Filed: . Fixed: .

### F8. It is the only one of the three account tabs without the tab strip, and its header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/account/AccountSubNav.tsx:8-12` has the tab; `components/account/AccountDeletionPage.tsx:173-187` does not draw the strip. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccountSubNav` and `PageHeader`. Filed: . Fixed: .
