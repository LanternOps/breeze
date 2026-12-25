# `/admin/account-deletion-requests`: Account deletion requests

- Component: `components/admin/AccountDeletionRequestsList.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mail about a request.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (each request is decided on its own, no bulk action) | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a (the decision is made on the record) | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. A page can come back short or empty while more requests exist: the list then says "You're all caught up." or offers no Next.

- Rule: 15. Mark: Fail.
- Evidence: the server applies the page size before its last filter, and returns no total (`apps/api/src/routes/auth/accountDeletion.ts:532-557`); `components/admin/AccountDeletionRequestsList.tsx:147-157`, `:161`, `:257-261`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: apply the page size last, and return a total. Filed: . Fixed: .

### F2. "Processing" says that approved requests are being carried out, and "Completed" can never have a row (F1 of `/account/delete`).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:95-98`; `locales/en/admin.json` `accountDeletionRequestsList.description`; no code sets `completed` (search for `accountDeletionRequests` in `apps/api/src`). Verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: comes with the decision on who removes the account. Filed: . Fixed: .

### F3. The status filter and the page are not in the address: Back from a request starts again at page one of Pending.

- Rule: 12. Mark: Fail.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:42-43`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `lib/useHashState.ts`. Filed: . Fixed: .

### F4. A row does not say which organization the user belongs to.

- Rule: 10. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:177-204`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: an Organization column. Filed: . Fixed: .

### F5. The mail about a new request goes to the administrators of the partner, but the page is in the sidebar and in search only for platform administrators.

- Rule: 11. Mark: Partial.
- Evidence: `components/layout/Sidebar.tsx:546`; `apps/api/src/routes/auth/accountDeletion.ts:106-126`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the entry to the people the mail goes to. Filed: . Fixed: .

### F6. The user is plain text.

- Rule: 2. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:179-180`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: link to the user on `/settings/users`. Filed: . Fixed: .

### F7. Relative times are English in every language (shared fault 2), and the text speaks of "your tenant".

- Rule: 4. Mark: Partial.
- Evidence: `components/account/relativeTime.ts:7-22`, used at `components/admin/AccountDeletionRequestsList.tsx:183`, `:186`; `locales/en/admin.json` `accountDeletionRequestsList.description`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the shared formatters and the glossary word. Filed: . Fixed: .

### F8. The status filter is a select of its own, and there is no search by user.

- Rule: 6. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:86-99`. Verified in code.
- Cost: C. Size: M.
- Belongs to: F4.
- Fix: `FilterBar`. Filed: . Fixed: .

### F9. The page header is written by hand (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:78-84`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`. Filed: . Fixed: .

### F10. "You're all caught up." is also the text for no completed or no cancelled requests.

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:147-157`; `locales/en/admin.json` `accountDeletionRequestsList.empty.description`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use it for Pending only. Filed: . Fixed: .

### F11. The "not allowed" and empty panels are written by hand, and the first shows the raw name `users:write` (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestsList.tsx:118-126`, `:147-159`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied` and `EmptyState`. Filed: . Fixed: .
