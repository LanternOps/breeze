# Handoff, third round: settings and integrations

- **Pull request:** #15014, https://github.com/LanternOps/breeze/pull/15014, branch `fix/settings-no-silent-loss` at `c3baa94026`. Main had not moved since the second round, so there is no new merge commit.
- **Held parts:** none. No migration, no change to API code in this round.
- private notes: none new

## Done

1. **Security card:** both sign-in methods are disabled with the "managed by partner" note when the partner sets them, and a method the partner does not name shows as allowed. A save leaves out every locked field, also one that was locked after it was edited. If nothing is left to send, the page makes no request and is no longer marked unsaved.
2. **Section route, real Postgres:** new cases for the 409 of a rule that would lock users out, the 409 of a managed organization, and the audit entry (names section and fields, never a value).
3. **Notifications card:** the SMTP password field and its key in all 8 locales are removed, with one line in the release note. The other SMTP fields are unchanged.

## Seen red first

- Web: 4 (locked methods, late lock, no password field, nothing left to send).
- The three Postgres cases pass on the present route. With the guard's lines taken out, exactly the matching case fails each time: managed organization 200 instead of 409, lockout 200 instead of 409, audit 0 entries instead of 1. The route file was restored and compared.

## Checks

| Check | Result |
|---|---|
| Web settings | 3,808 passed (249 files) |
| Web guards, i18n, locales | 1,763 passed, 1 todo (97 files) |
| API suites of the second round | 2,255 passed (37 files) |
| API contract tests | 9,464 passed, 3 skipped (284 files) |
| Integration on real Postgres | 47 passed (3 files) |
| Lint of the changed files | clean |
| `pnpm pre-pr` | 59 passed, 1 failed: the API typecheck of all tests ran out of memory, left to CI |
| API typecheck, partial | source half passed; the 10 changed test files have no type errors |

## Not verified

- No page was looked at in a browser.
- No reviewer ran in this round.
- The web integrations and billing suites were not run again; this round changes nothing there.
- The whole API unit suite, the whole web suite and the full API typecheck are left to CI, which had not finished when this was written.
- Refused calls: none.

## Decisions for the owner

- The SMTP password question of the second handoff is settled. The other decisions stand.
- Two people who edit the webhook list at the same time: not in this round, to become its own issue.
