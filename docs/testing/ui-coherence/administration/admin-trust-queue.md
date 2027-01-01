# `/admin/trust-queue`: Partner trust queue

- Component: `components/admin/TrustQueue.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, how the evidence is made.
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
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | not reviewed (OD-R2) | – |
| 11 | One home, reachable by search | not reviewed (OD-R2) | – |
| 12 | State lives in the URL | not reviewed (OD-R2) | – |
| 13 | One skeleton per page type | not reviewed (OD-R2) | – |
| 14 | One overlay grammar | Fail | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When an action is refused, for example because two-factor sign-in is missing, the queue is replaced by "Sign in as a platform admin", and only a reload brings it back (shared fault 9).

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/TrustQueue.tsx:278-283`, `:315-320`, `:329-331`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the queue and show the reason. Filed: . Fixed: .

### F2. After the last loaded partner is approved, the page says that the queue is empty, with "Load more" below it.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/TrustQueue.tsx:265-266`, `:350-355`, `:443-454`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the next page when no row is left and there is a cursor. Filed: . Fixed: .

### F3. When "Load more" fails, the rows already loaded disappear, and Retry starts again at the first page.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/TrustQueue.tsx:194-205`, `:332-338`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: keep the rows, with a notice and Retry below them. Filed: . Fixed: .

### F4. Reason, account email and both confirmations are asked in browser dialogs; a reason that is too short is refused only afterwards, and the text is lost (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/TrustQueue.tsx:215-238`, `:295`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one `Dialog` with the reason, its minimum and the email. Filed: . Fixed: .

### F5. A change without a date reads "Not requested" in the Changed column.

- Rule: 4. Mark: Partial.
- Evidence: `components/admin/TrustQueue.tsx:100-101`, `:408`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `MissingValue`. Filed: . Fixed: .

### F6. The whole page is English in every language, with raw codes and dates in US format (shared faults 2 and 6).

- Rule: 4. Mark: Fail.
- Evidence: `components/admin/TrustQueue.tsx:104-110`, `:327-354`, `:398-410`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys and `formatDateTime`. Filed: . Fixed: .

### F7. The "platform administrator" and empty panels are written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/TrustQueue.tsx:329-331`, `:350-355`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied` and `EmptyState`. Filed: . Fixed: .
