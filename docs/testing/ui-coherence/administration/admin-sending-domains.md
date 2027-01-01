# `/admin/sending-domains`: Partner sending domains

- Component: `components/admin/SendingDomainsAdmin.tsx`. Type: List.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the mail provider.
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

### F1. Suspend at once holds the mail that a partner sends from the domain, without asking.

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:87-94`, `:199-207`: only Force release asks; `apps/api/src/services/emailDomains/senderResolution.ts:183-191`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` with the domain and the partner. Filed: . Fixed: .

### F2. When an action is refused, for example because two-factor sign-in is missing, the list is replaced by "Sign in as a platform admin" (shared fault 9).

- Rule: 9. Mark: Fail.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:118-120`, `:132-138`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the list and show the reason. Filed: . Fixed: .

### F3. The list ends at 200 domains without saying so.

- Rule: 15. Mark: Fail.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:68`; `apps/api/src/routes/admin/sendingDomains.ts:27`, `:45-49` returns no total. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: return a total, or page the list. Filed: . Fixed: .

### F4. The messages, bounce rate and complaints on the row of a domain are those of the whole partner; with two domains, both rows show the same numbers.

- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/services/emailDomains/sendingDomainService.ts:528-546`; `components/admin/SendingDomainsAdmin.tsx:168-196` does not say so. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: count per domain, or say in the headings that the numbers are for the partner. Filed: . Fixed: .

### F5. After Unsuspend the row says "pending", which the page guesses; the server may have set "provisioning".

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:109-116`; `apps/api/src/services/emailDomains/sendingDomainService.ts:590-593`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: return the new status and show it. Filed: . Fixed: .

### F6. The messages read "Suspendd" and "Unsuspendd".

- Rule: 9. Mark: Partial.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:46-50`, `:104`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: a full sentence for each action. Filed: . Fixed: .

### F7. A partner that sent nothing has a bounce rate of 0.00%, like a healthy one.

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:191-193`; `apps/api/src/services/emailDomains/deliveryStats.ts:119`. Verified in code.
- Cost: C. Size: S.
- Belongs to: S1.
- Fix: `MissingValue`. Filed: . Fixed: .

### F8. The whole page is English in every language, with raw status codes and numbers in US format (shared faults 2 and 6).

- Rule: 4. Mark: Fail.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:46-58`, `:159-178`, `:186`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: translation keys and `lib/i18n/format.ts`. Filed: . Fixed: .

### F9. Force release asks in a browser dialog (shared fault 4).

- Rule: 14. Mark: Fail.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:91-93`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`. Filed: . Fixed: .

### F10. The "platform administrator" and empty panels are written by hand (shared fault 5).

- Rule: 15. Mark: Partial.
- Evidence: `components/admin/SendingDomainsAdmin.tsx:132-138`, `:162-165`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `AccessDenied` and `EmptyState`. Filed: . Fixed: .
