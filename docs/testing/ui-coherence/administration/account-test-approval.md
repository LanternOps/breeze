# `/account/test-approval`: Test the approval flow

- Component: `components/account/TestApprovalPage.tsx`. Type: None of the four.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the push on a phone.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a (no list) | code |
| 2 | Everything named is a link | n/a (names only the signed-in user) | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a (no list) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | n/a (one button, not a list) | code |
| 8 | One action, one dialog | n/a (the test starts only here) | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | n/a (the page is about the user, not a customer) | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | n/a (nothing to keep) | code |
| 13 | One skeleton per page type | n/a (none of the four types: one button that sends a test) | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Pass | code |

## Findings

### F1. The green heading "Sent. Check your phone within a few seconds." is shown even when the line below it says that the push went to 0 phones.

- Rule: 9. Mark: Fail.
- Evidence: `components/account/TestApprovalPage.tsx:53-57`, `:123-134`: only "no phone registered" is told apart; the answer carries `errors` (`:16`), which the page never shows. `apps/api/src/routes/auth/testApproval.ts:97-125`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a warning when fewer pushes were sent than phones are registered, with the number that failed. Filed: . Fixed: .

### F2. The green message stays after the test has expired at 60 seconds.

- Rule: 9. Mark: Fail.
- Evidence: `components/account/TestApprovalPage.tsx:123-136` does not use `expiresAt` (`:12`). Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: replace it with "expired, send again" at `expiresAt`. Filed: . Fixed: .

### F3. No page links here, and search does not find it.

- Rule: 11. Mark: Fail.
- Evidence: a search for `test-approval` in `apps/web/src` finds only the component; `pages/account/test-approval.astro` is in the list of pages without a way in (`lib/__tests__/baselines/no-orphan-pages.txt:8`). Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: link it from `/account/devices`. Filed: . Fixed: .
