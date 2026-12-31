| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | `GET /users/me` | API-1: names the open change | fixed | `pendingEmail`, `pendingEmailRequestedAt`; null once the link cannot be opened any more |
| 2 | `PATCH /users/me` | API-2: `verificationSent` says what happened | fixed | true only when the mail service took the mail to the new address; still 200, still stored as pending |
| 3 | `/settings/profile` | FORM-1: "Change" opens a form | fixed | new address, password, second factor (passkey, authenticator app, text message) |
| 4 | `/settings/profile` | FORM-2: address check, present address | fixed | answered in the form, also in capitals |
| 5 | `/settings/profile` | FORM-3: line after success, "Send a new link" | fixed | the line after a reload has other words, see decision 1 |
| 6 | `/settings/profile` | FORM-4: every refusal in its own words, 8 locales | fixed | |
| 7 | `/settings/profile` | FORM-5: a confirmation is used once, asked again only when used up | fixed | |
| 8 | `/settings/profile` | FORM-6: single sign-on says where the address is managed | needs the API | the refusal says it; no answer that the page has tells it before, so "Change" is still offered |
| 9 | `/settings/profile` | FORM-7: password managers, no password in address, log or toast | fixed | |
| 10 | docs | DOC-1: the profile text | fixed | `reference/users-and-roles.mdx` |
| 11 | `/auth/verify-email` | CHECK-1: what the page behind the link says | left | nothing changed, report below |

# Change the own email address

No pull request was opened, as ordered. Work branch: `fix/change-own-email` (tip `a2bc8fb847`). `main` moved by 5 commits after the last merge; they merge without a conflict.

## Pull request text

Title: `feat(web): change your own email address on the profile page`

```markdown
## Summary

- "Change" beside the address on **Settings → Profile** opens a form: new address, current password, and the second factor where the account has one (passkey, authenticator app or text message).
- After that the page says which address signs in until the link is opened, also after a reload, and offers "Send a new link". When the mail could not be sent, it says that instead.
- Every refusal has its own words in 8 locales. The form keeps what was typed, except the password and the code, and asks for the second factor again only when the confirmation was used up or has expired.
- `GET /users/me` answers `pendingEmail` and `pendingEmailRequestedAt` of the caller while the link can be opened, otherwise null.
- `verificationSent` of `PATCH /users/me` is true only when the mail to the new address was handed to the mail service.

## Linked Issues

Refs #15009, #14905

## Merge Danger

**Door:** two-way. No migration; two added answer fields and one that now says what happened.

**Blast radius:** the email field of the profile page, `GET` and `PATCH /users/me`

## Type of Change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor (no behavior change)
- [ ] Documentation
- [ ] CI / build / tooling

## Settings and page rules

- **Setting:** the person's own email address. Home: Settings → Profile. Level: the person. Resolver: none, it is a column of the account. Places it is configured: 1 before (the setup wizard), 2 after (the wizard and the profile page).
- **Page:** a settings page. Shared parts: `Dialog`, `useDiscardGuard`, `useUnsavedForm`, `runAction`, `formatDateTime`, `pickReauthTier`, `mintStepUpGrant`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

## Testing

| command | result |
|---|---|
| `users.test.ts` and every API unit file named `pendingEmail`, `emailChange`, `verifyEmail` | 4 files, 285 passed |
| all API contract tests (`npx vitest run contract`) | 293 files, 9669 passed, 3 skipped |
| integration with a test database: `changeOwnEmail` (the whole way), `emailEpoch`, `emailChangeCommit`, `usersMe*` | 6 files, 29 passed |
| API typecheck, `tsconfig.src.json` | passed |
| API typecheck, `tsconfig.tests.json` | NOT passed: it ran out of memory. The three test files changed here were checked by themselves: passed. The whole half is left to CI |
| web `src/components/settings`, whole folder | 283 files, 4865 passed |
| web `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the form's and the profile page's tests | 239 files, 3902 passed, 1 todo |
| every web test that reads the source from disk, after the last merge of `main` | 196 of 196 files, 4283 passed, 1 todo |
| `astro check` | 0 errors |
| `pnpm pre-pr` | 63 passed, 1 failed: `typecheck @breeze/api`, stopped for lack of memory (see above). Lint, contracts, docs and web typecheck passed |
| layout in a browser at 390, 1024 and 1280 px, with a faked API: form, line after sending, line after a reload | nothing pushes the page sideways |

Left to CI: the whole API unit suite, the whole web suite and the other integration suites.

## Not verified

- A real mail, passkey, text message and identity provider
- The link opened in a browser (an integration test goes the whole way through the routes)
- Playwright specs: none uses the control that changed, and none was run
- The translations by native speakers

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] States the setting's home, level, resolver and count of places
- [x] States the page type and the shared parts

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_013fj5MisKk7KPLzt35pmBd6
```

## Answers that the brief asks for

**The operation of the second factor.** `PATCH /users/me` takes a confirmation for `add_factor`. `changeOwnEmail.integration.test.ts` proves it against the real routes (`/auth/mfa/step-up`, then the change): one for another operation is refused, a wrong password does not use it up, and it works once.

**The status of a wrong password.** 401 with the code `invalid_credentials`. The form sends without the automatic repeat, so a wrong password counts once and does not sign the person out. A 401 without that code means that the access token ran out: the form renews it with a plain read and sends the change once more. If the session is over, the person goes to sign-in.

**The lifetime of the link.** It is `TOKEN_TTL_MS` in `services/emailVerification.ts`, which is not exported. `GET /users/me` reads the end that is stored with the link, so the number is not written a second time.

**Who spreads the answer of `GET /users/me`.** `stores/auth.ts` (`completeBootstrapLogin`) keeps the whole answer as the signed-in user, so the two new fields can lie in the browser's stored user after such a sign-in; nothing reads them there. `ProfilePage` keeps the whole answer too, and shows it. All other readers pick single fields.

**Who reads `verificationSent`.** Before this change only the route and two of its tests, no web, mobile or docs code. `components/setup/AccountSetupStep.tsx` (the setup wizard) asks for the same change and says that a confirmation was sent without reading it. That file is outside this order: left.

**Single sign-on.** Neither `GET /users/me` nor the list of providers that the page reads says that the organization has turned passwords off. The refusal says it, in the form. This refusal and the one for an account that cannot change its address carry no code, so the form tells them apart by their words; a web test reads those words in the route, so a changed text fails there. A code for each would be better.

**`StepUpPrompt`.** The form uses its `pickReauthTier` and its texts, not the component itself: its inputs have fixed ids, and the card for approval devices on the same page draws it too, so a label could lead to the wrong field. Its passkey text also speaks of registering a device.

**`/auth/verify-email` (nothing changed).**
- First the page asks: "Confirm your email", "Click the button below to confirm your email address and finish setting up your account." These are the words of a sign-up, also for a change of address.
- Done: "Email verified", "Thanks for confirming your email. You can close this tab and return to Breeze.", with "Sign in". It does not say that the address has changed, which one signs in now, or that every session has ended.
- An old, used or replaced link: "This link has expired", "If you were signing up, start your sign-up again. If you already have an account, sign in to request a new link." It does not name the profile page, where the new link is asked for.
- Signed in with the old address in another tab: the page says nothing of it. The change ends that session: its next request is refused with 401 (seen in the integration test), and the web client then goes to sign-in (read in the code, not seen in a browser).

## Review

Review run: in-session reviewer subagent (one round, `git diff origin/main...HEAD`, reading only). No serious finding.

| finding | what became of it |
|---|---|
| The docs promised "Send a new link" after the link had expired | fixed: the docs say to choose "Change" again |
| After a reload, a mail that was not sent looks like a link that waits | the words now add "If no mail arrived, send a new link."; see decision 1 |
| "An administrator has to set up mail" is not the only cause | the text now says to check the address first |
| The server asks for a factor that the page did not know of: only the passkey was offered | fixed: the form reads the account again and asks for the right factor |
| The same for a password that the page did not know of | fixed the same way |
| After a lost connection the form keeps the confirmation, which may be used up | left: the next try says so and asks again. The brief wants it asked again only where the server used it up |
| Tests missing for the conditions of the open link, for an old confirmation and for one of an earlier sign-in | added |

## Checks

| command | result |
|---|---|
| `users.test.ts` and every API unit file named `pendingEmail`, `emailChange`, `verifyEmail` | 4 files, 285 passed |
| all API contract tests (`npx vitest run contract`) | 293 files, 9669 passed, 3 skipped |
| integration with a test database: `changeOwnEmail` (the whole way), `emailEpoch`, `emailChangeCommit`, `usersMe*` | 6 files, 29 passed |
| API typecheck, `tsconfig.src.json` | passed |
| API typecheck, `tsconfig.tests.json` | NOT passed: it ran out of memory. The three test files changed here were checked by themselves: passed. The whole half is left to CI |
| web `src/components/settings`, whole folder | 283 files, 4865 passed |
| web `src/components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, and the form's and the profile page's tests | 239 files, 3902 passed, 1 todo |
| every web test that reads the source from disk, after the last merge of `main` | 196 of 196 files, 4283 passed, 1 todo |
| `astro check` | 0 errors |
| `pnpm pre-pr` | 63 passed, 1 failed: `typecheck @breeze/api`, stopped for lack of memory (see above). Lint, contracts, docs and web typecheck passed |
| layout in a browser at 390, 1024 and 1280 px, with a faked API: form, line after sending, line after a reload | nothing pushes the page sideways |

The contract tests, the integration tests, the whole settings folder and the API typecheck ran before the last merge of `main`. After the settings folder only literal translation keys, the click of one link and one type changed; the form's and the profile page's tests ran again after that.

## Seen red

- `users.test.ts` before the route changed: 3 failed, 215 passed (link has run out, no mail service, mail refused).
- `changeOwnEmail.integration.test.ts` against the old route: 5 failed, 1 passed. The one that passed describes what the server did already (`add_factor`).
- The conditions of the open link taken out (all but its end): 5 failed, 6 passed.
- The form's tests and the profile page's own before the form was there: 34 failed, 49 passed, all for the missing button, line or text.
- The form without the stop that keeps its submit from the profile form around it, and with every confirmation held as unused: 26 failed, 9 passed.
- `emailEpoch.integration.test.ts` expected `verificationSent: true` though that suite has no mail service. It now expects false.

## Refused calls

None. The memory limit stopped the API test typecheck three times; that is a limit of the machine, not a refusal.

## Not verified

- A real mail, a real passkey, a real text message and a real identity provider.
- The way through the link in a browser. The integration test goes it through the routes.
- The translations were not read by native speakers.
- Playwright specs of `e2e-tests`: none uses the control that changed, and none was run.
- The whole API unit suite, the whole web suite and the other integration suites: left to CI.

## Pages to look at in a browser

| page | state |
|---|---|
| `/settings/profile` | an account with a password and no second factor: "Change", then the line with "Send a new link", then reload |
| `/settings/profile` | an authenticator app; a passkey with an authenticator app beside it; text message |
| `/settings/profile` | a wrong password with a second factor: "Your second factor is confirmed." stays, only the password is asked again |
| `/settings/profile` | no mail service set up: the page says that the mail was not sent |
| `/settings/profile` | an organization that allows single sign-on only: the refusal in the form |
| `/settings/profile` | an account without a password and without a second factor: no "Change", and the reason |
| `/auth/verify-email` | the link of a change, then the same link again |

## Release note

You can now change your own email address under Settings → Profile. Breeze sends a link to the new address, and the old one stays the one to sign in with until that link is opened.

## Decisions for the owner

1. **The line after a reload.** The brief wants "a link was sent to …" to stay after a reload, and also no claim of a mail when none was sent. `GET /users/me` does not say whether the mail left. Taken: right after the request the page says exactly what happened. After a reload it says that the link has not been opened yet, that the old address signs in until then, and to send a new link if no mail arrived. To say it exactly, the server would have to keep the outcome of the mail.
2. **Codes for two refusals.** Single sign-on and "this account cannot change its email address here" have no code. Should they get one? And should `GET /users/me` say that single sign-on manages the address, so that "Change" is not offered at all?
3. **Signing out cancels the change.** The docs say so already, the form does not. A person who asks, signs out and then opens the link finds it dead. Should the form say it?
4. **The words of `/auth/verify-email`** are those of a sign-up. Should a change of address get its own?
5. **The setup wizard** says that a confirmation was sent without looking whether it was. Should it read `verificationSent`?
6. **`apps/api/src/openapi.ts`** does not list the two new fields of `GET /users/me`. It was outside this order.
