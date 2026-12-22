# `/admin/trust/act`: Trust action

- Component: `components/admin/TrustActionPage.tsx`. Type: Editor.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mail with the link.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | not reviewed (OD-R2) | – |
| 2 | Everything named is a link | not reviewed (OD-R2) | – |
| 3 | An object carries its actions | not reviewed (OD-R2) | – |
| 4 | One name per thing | Fail | code |
| 5 | Act on the set you see | not reviewed (OD-R2) | – |
| 6 | One filter language | not reviewed (OD-R2) | – |
| 7 | A view before a page | not reviewed (OD-R2) | – |
| 8 | One action, one dialog | not reviewed (OD-R2) | – |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When the action cannot be loaded, the page shows an error without Retry (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/TrustActionPage.tsx:89-97`, `:136-138`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F2. A link that has expired or was used is a dead end: one sentence, and no way to the partner or to the trust queue.

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/TrustActionPage.tsx:56-61`, `:133-135`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link to `/admin/trust-queue`. Filed: . Fixed: .

### F3. After a suspension the page says "Resulting trust state: suspended", but suspended is the status of the partner, not its trust state.

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/TrustActionPage.tsx:118`, `:139-145`; `apps/api/src/routes/admin/abuse.ts:457-460`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: name what changed. Filed: . Fixed: .

### F4. The whole page is English in every language (shared fault 2).

- Rule: 4. Mark: Fail.
- Evidence: `components/admin/TrustActionPage.tsx:56-66`, `:128-150`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys. Filed: . Fixed: .

### F5. The "platform administrator" text is written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/TrustActionPage.tsx:130-132`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied`. Filed: . Fixed: .
