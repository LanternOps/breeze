# `/account/inactive`: Account inactive

- Component: `components/auth/AccountInactiveScreen.tsx`. Type: None of the four.
- Marked in code at `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the texts a hosted deployment sets for its own message and button.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a (no list) | code |
| 2 | Everything named is a link | n/a (names no object) | code |
| 3 | An object carries its actions | n/a (no device, network asset, ticket or alert on the page) | code |
| 4 | One name per thing | Pass | code |
| 5 | Act on the set you see | n/a (no list) | code |
| 6 | One filter language | n/a (no list) | code |
| 7 | A view before a page | n/a (a status message) | code |
| 8 | One action, one dialog | n/a (no action on an object) | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | n/a (shown in place of the console) | code |
| 11 | One home, reachable by search | n/a (shown in place of the console, not a page to look for) | code |
| 12 | State lives in the URL | n/a (nothing to keep) | code |
| 13 | One skeleton per page type | n/a (none of the four types: a status message in place of the console) | code |
| 14 | One overlay grammar | n/a (no overlay) | code |
| 15 | Every state is designed | Fail | code |

## Findings

### F1. When the status cannot be read, the page still says "Account Inactive" as its title, and offers no Retry (shared fault 3).

- Rule: 15. Mark: Fail.
- Evidence: `components/auth/AccountInactiveScreen.tsx:88-97`, `:124-129`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: a neutral title and `ErrorState` with Retry. Filed: . Fixed: .
