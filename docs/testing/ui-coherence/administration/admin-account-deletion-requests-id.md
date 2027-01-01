# `/admin/account-deletion-requests/[id]`: Account deletion request

- Component: `components/admin/AccountDeletionRequestDetail.tsx`. Type: Record.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mails.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a (one record, no list) | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no list) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | n/a (a record with a decision, not a list) | code |
| 8 | One action, one dialog | n/a (approve and reject exist only here) | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | n/a (no tab or filter; the record is in the address) | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. "Approved and queued for processing" is not true: nothing picks an approved request up (F1 of `/account/delete`).

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:110`, `:307-308`, `:376-379`; `locales/en/admin.json` `accountDeletionRequestDetail.confirm.approveDescription`; `apps/api/src/routes/auth/accountDeletion.ts:705-719`. Verified in code.
- Cost: A. Size: L.
- Belongs to: needs a spec.
- Fix: decide who removes the account; until then, say that an administrator still has to do it. Filed: . Fixed: .

### F2. A request that the user cancelled reads "Rejected. User has been notified."

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:309-310`; the user's own cancel sets the same status (`apps/api/src/routes/auth/accountDeletion.ts:367-373`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say "Cancelled by the user" when nobody processed it. Filed: . Fixed: .

### F3. After a rejection the page says that the user has been notified, also when no mail was sent.

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:107-112`; without a mail service nothing is sent, and a failure is only logged (`apps/api/src/routes/auth/accountDeletion.ts:628-629`, `:742-749`). Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return whether the mail went out. Filed: . Fixed: .

### F4. The record does not say which organization the user belongs to.

- Rule: 10. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:211-229`; the answer has `orgId`, no name. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: show the organization as a link. Filed: . Fixed: .

### F5. The user is plain text (F6 of the list).

- Rule: 2. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:217-226`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: link to the user on `/settings/users`. Filed: . Fixed: .

### F6. Relative times are English in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/account/relativeTime.ts:7-22`, used at `components/admin/AccountDeletionRequestDetail.tsx:248`, `:252`, `:258`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the shared formatters. Filed: . Fixed: .

### F7. The "not found" text says "in your tenant"; the glossary word is organization.

- Rule: 4. Mark: Partial.
- Evidence: `locales/en/admin.json` `accountDeletionRequestDetail.notFound.description`, drawn at `components/admin/AccountDeletionRequestDetail.tsx:148`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: use the glossary word. Filed: . Fixed: .

### F8. Approve and Reject do not go through `runAction` (shared fault 7).

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:78-118`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `runAction`. Filed: . Fixed: .

### F9. The page leads back to a list that only platform administrators see in the sidebar (F5 of the list).

- Rule: 11. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:122-127`; `components/layout/Sidebar.tsx:546`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: see F5 of `/admin/account-deletion-requests`. Filed: . Fixed: .

### F10. The record header is written by hand and has neither the status nor the actions (shared fault 1).

- Rule: 13. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:199-208`; the actions are a card below (`:283-301`). Verified in code.
- Cost: C. Size: S.
- Belongs to: C1.
- Fix: `RecordPage`. Filed: . Fixed: .

### F11. The approve and reject dialog is written by hand, under the name of the shared one (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:327-353`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog` from the shared parts. Filed: . Fixed: .

### F12. The "not allowed" and "not found" panels are written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/AccountDeletionRequestDetail.tsx:135-151`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `AccessDenied` and `NotFoundState`. Filed: . Fixed: .
