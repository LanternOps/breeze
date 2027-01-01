# Handoff: password, invitation, roles and account pages tell the truth

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | /register-partner | T7 password checklist | fixed | one list in `apps/web/src/lib/passwordRule.ts`; the refusal is named at the field |
| 2 | /reset-password | T7 password checklist | fixed | same form as /accept-invite (`ResetPasswordForm.tsx`) |
| 3 | /accept-invite | T7 password checklist | fixed | same form as /reset-password |
| 4 | /setup | T7 password checklist | fixed | the list appears once a new password is typed |
| 5 | /settings/profile | T7 password checklist | was fixed already | seen in `ChangePasswordForm.tsx:11-13` of the base; it now uses the shared list |
| 6 | /settings/roles | T12 new role of an organization is not in the list | fixed | sentence on the page, and "Open this organization" in the message. One list with an Organization column needs the API |
| 7 | /accept-invite | T20 dead invitation asks for a password | fixed, with other words than decided | see "Deviations" 1 |
| 8 | /account/delete | T21 no password, form cannot be sent | fixed | confirming through single sign-on needs the API |
| 9 | /settings/users | T11 (a) link to the session idle timeout, person of one organization | fixed with a sentence, no link | the link needs the API; see "Deviations" 2 |
| 10 | app consent page | T11 (b) names the wrong place | fixed | link to Account → Connected apps, in a new tab |
| 11 | /settings/roles, people of a role | T-short 7 names lead a partner to Users | fixed | leads to the Users tab of that organization, filtered by the email address; plain text for who has no such tab |

Pull request: none, as the brief asks. Work branch: `fix/sign-in-pages-true`. The text is under "Pull request text".

## Review

Review run: in-session reviewer subagent. Five findings, all confirmed in the code and fixed:

1. (medium) The preview answers 404 for an invitation that was accepted, because the link is used up. The page said only "invalid or has expired". It now also names "already used" and tells the person to sign in.
2. (medium) 410 means that the account is not waiting for an invitation, which is not always an accepted one. The page no longer says "already accepted".
3. (low) A preview answer that never comes hid the form for good. After 10 seconds the form and Retry appear; a late answer still counts.
4. (low) A Retry still under way could replace the page after the password was sent. Sending now ends it.
5. (low) The strength level "Fair" could no longer be reached. Level, colour and the eight texts are removed; the bar has three parts.

## Checks

- Chosen web tests (`components/{auth,setup,settings,account,oauth,shared}`, `lib/__tests__`, `lib/i18n`, `locales`, `lib/passwordRule.test.ts`, and every web test that reads source from disk): 691 files of 691 passed, in two parts (346 files, 6,288 tests; 345 files, 6,064 tests and 1 todo). Run on the last change of web code.
- `ci-area-gating` and `classify-pr-paths`: 433 passed.
- `pnpm pre-pr`, complete, on the tip of the branch: 68 checks passed, 0 failed, exit 0. It holds eslint for web and API, `astro check`, and the typechecks of API, docs, web and shared. An earlier run failed in `ci-area-gating.test.mjs`: the new comparison reads an API file, so a rule was missing in `.github/scripts/classify-pr-paths.sh`. It is there now.
- Docs search for changed controls: two pages corrected, see "Deviations" 5.
- Refused calls: none.

## Seen red first

- First run, before any change: 23 failed, 25 passed in 6 files (password rule, strength list, reset form, registration form, setup step, accept-invite). Reasons: the shared list did not exist, labels and ticks were missing, no refusal at the field, no panel and no Retry.
- Second run: account deletion, consent, users page 4 failed, 77 passed; roles page (2 files) 4 failed, 52 passed.
- Before the fixes of the review: 5 failed, 9 passed in `AcceptInvitePage.test.tsx`.
- The comparison with the server was seen red with `>= 8` changed to `> 8` in the shared list (2 failed), then restored.
- Two existing tests went red because of the change and were corrected: `ResetPasswordPage.test.tsx` sent `strong-password`, which the server refuses; the list of exceptions in `no-bare-hash-anchor.test.ts` still named `UsersPage.tsx`, which needs none any more.

## Not verified

- Nothing was looked at in a browser: no layout at 390, 1024 and 1280 px, no focus order, no dark mode.
- No request reached a real API; the answers are stubbed in the tests.
- The texts in the seven other languages are machine-drafted and wait for a native reader.
- Playwright specs were not run. No spec uses a changed control; `e2e-tests/live-signup/phases/uiFlow.ts` uses the `register-password` test ids, which are unchanged.
- The complete web and API unit suites and the integration suites were not run.

## Deviations

1. **T20, the words for 404 and 410.** The brief decides 404 → "invalid" and 410 → "already accepted, sign in". The API answers 404 for an accepted invitation too (`apps/api/src/routes/auth/invite.ts`: accepting marks the link used, and the preview reads only unused links), and 410 for any account that is not waiting for an invitation. "Already accepted, sign in with your password" would be false for some of them. So 404 says "This link doesn't work … invalid, has expired or was already used. If you already set your password, sign in. Otherwise, ask your administrator …", and 410 says "This invitation can no longer be used. If you already accepted it, sign in. Otherwise, ask your administrator …".
2. **T11 (a), no link for a person of one organization.** `GET /orgs/organizations/:id` takes only a partner or system session (`apps/api/src/routes/orgs.ts:2536`), and the settings page of an organization shows a full-page error without it. The users page therefore says "Your partner sets the session idle timeout."
3. In the registration form the messages of the two password fields no longer wait until the field was left: after a refused send they were not drawn.
4. `src/lib/__tests__/no-bare-hash-anchor.test.ts` and `components/auth/ResetPasswordPage.test.tsx` are not in the list of files, and had to follow.
5. Two pages in `apps/docs` described the old rule and meter: `reference/partner-management.mdx`, `reference/users-and-roles.mdx`.
6. `.github/scripts/classify-pr-paths.sh` got one rule: a change to the server's password rule runs the web tests.

## Decisions for the owner

1. **Should the page know for certain that an invitation was accepted?** Recommendation: yes, later, in the API: answer 410 `already_accepted` for a used link of an active account, and another code for the rest. Then the page can say exactly one thing. Weigh that the answer tells the holder of an old link something about the account.
2. **Should a person of one organization see the session idle timeout?** Recommendation: a read of their own organization's security settings in the API, then a page for it and a link. Until then the sentence stays.
3. **One list of all roles with an Organization column?** Recommendation: yes; it needs the API. The sentence and the button can go then.
4. **Deletion request without a password?** Recommendation: confirm through single sign-on, as adding a second factor does already; it needs the API.

## Release note

Forms that set a password now list exactly what the server asks for, and an invitation link that no longer works says so instead of asking for a password. The roles page tells where a new role of an organization is listed and opens it with one click.

## Browser checklist

1. Data: none. Open /register-partner, type `password1!`: no tick at the capital letter, meter "Weak". Leave the field: the rule is named under it. Type `Password1`: four ticks, "Good".
2. Data: a reset link. On /reset-password repeat step 1, then set `Password1`: accepted.
3. Data: a new installation. On /setup type a new password: the same list appears; `Password` is refused with the rule.
4. Data: an open invitation. Open the link: first a loading card, then name and organization, then the form. Accept it.
5. Data: the link of step 4 again. "This link doesn't work", with the advice to sign in, and no password field.
6. Data: an open invitation, API stopped. The form with "Your invitation could not be checked" and Retry. Type a password, start the API, press Retry: the name appears and the typed password is still there.
7. Data: a partner administrator, two organizations, "All organizations" selected. On /settings/roles read the second sentence under the title. Create a role for one organization: the message names it; press "Open this organization": the list shows the role.
8. Data: step 7 with that organization selected. The sentence is gone, and the message is the short one.
9. Data: a role of an organization with one person. Open its people, press the name: the Users tab of that organization opens, filtered to that person. As a partner member with selected organizations only: the name is plain text.
10. Data: an account that signs in only through single sign-on. /account/delete shows one sentence and no form. With a password account the form is there.
11. Data: a person of one organization. /settings/users has the sentence about the partner and no link. As a partner administrator the link opens the Security tab.
12. Data: an app that asks for access. On the consent page the link opens Account → Connected apps in a new tab, and the request stays open.
13. Steps 1, 5, 6, 7 and 12 at 390, 1024 and 1280 px, and once in German.

## For the next waves

- A form that sets a staff password uses `PASSWORD_RULES` / `meetsPasswordRule` from `@/lib/passwordRule` and `auth:validation.passwordRule`. The test compares the list with `isPasswordStrong` in the API: change both together.
- `components/portal/PasswordResetForm.tsx:112-113` (portal) still checks only the length. It was not named in the brief.
- `validation.passwordMin` is used only by the sign-in form now.

## Lines for files that are not mine

`apps/web/src/stores/auth.ts`, `apiPreviewInvite`: return the status, so the page need not read it out of the text:

```ts
// in the result type
status?: number;
// where the answer is not ok
return { success: false, status: response.status, error: `Preview unavailable (${response.status})` };
```

`refusedState` in `AcceptInvitePage.tsx` then takes `result.status`, and its regular expression goes.

## Pull request text

fix(web): password, invitation, roles and account pages tell the truth

```markdown
## Summary

- **Passwords:** every form that sets a staff password (registration, reset, invitation, setup, profile) uses one list, `apps/web/src/lib/passwordRule.ts`, equal to `isPasswordStrong` of the API. A test reads the API's rule and compares both with the same examples. The meter may rate a password higher, and never ticks or refuses something else.
- **/accept-invite:** the page checks the invitation first. A link that does not work (404) or an account that waits for no invitation (410) shows that, with what to do next, and no password field. Any other failure says that the invitation could not be checked, offers Retry and keeps the form with what was typed.
- **/settings/roles:** with all organizations selected, a sentence says when the roles of an organization are listed. After a role is made for an organization that is not selected, the message names it and has the action "Open this organization". The names of the people of an organization's role lead to the Users tab of that organization, or are plain text for a person without that tab.
- **/account/delete:** one sentence in place of the form for an account without a password.
- **/settings/users:** a person of one organization reads who sets the session idle timeout; a partner keeps the link.
- **App consent:** links to Account → Connected apps, in a new tab.

## Linked Issues

Refs #14905

Shipped: the web half. Left, because each needs an API change: one list of all roles with an Organization column, confirming a deletion request through single sign-on, a page with the session idle timeout for a person of one organization, and a separate answer for an invitation that was accepted.

## Merge Danger

**Door:** two-way

**Blast radius:** sign-up, password reset and invitation forms

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests
- [ ] Manual testing: none

- `npx vitest run` over the tests of `components/{auth,setup,settings,account,oauth,shared}`, `lib/__tests__`, `lib/i18n`, `locales` and every web test that reads source files: 691 of 691 files passed, 12,352 tests passed, 1 todo.
- `node --test .github/scripts/ci-area-gating.test.mjs .github/scripts/classify-pr-paths.test.mjs`: 433 passed.
- `pnpm pre-pr`, complete, after the last change: 68 checks passed, 0 failed (with eslint, `astro check` and the API typecheck).
- New tests were seen red before the change. The comparison with the server's rule was also seen red with a changed limit.

**Not verified:** nothing was looked at in a browser, so neither layout at 390, 1024 and 1280 px nor keyboard focus; no request reached a real API; Playwright specs were not run (none uses a changed control).

**Left to CI:** the complete web and API unit suites, the integration suites, the Playwright suites.

es-419, fr-FR, fr-CA, de-DE, it-IT and tr-TR strings are machine-drafted pending native review.
pt-BR strings are machine-drafted pending native review.

## Checklist

- [x] My code follows the project's code style
- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] `*Settings*`: no setting is added or moved. Places where the session idle timeout is configured: unchanged.
- [x] Pages in `apps/web`: existing pages only. Shared parts used: `ErrorState`, `StateRegion`, `EntityLink`, `UserLink`, `showToast`, `PageHeader`. Hand-written tables, overlays, tab strips, search boxes and formatters added: 0.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburzNHKFAijxD5VJJCf
```

## Closed or open

- T7: **closed**
- T12: **open**. The sentence and the action are there; one list with an Organization column needs the API.
- T20: **open**. The page is right for every answer; telling an accepted invitation from a dead one needs the API.
- T21: **open**. The sentence is there; confirming through single sign-on needs the API.
- T11 (a): **open**. A person of one organization gets a sentence; a page to link to needs the API.
- T11 (b): **closed**
- T-short 7: **closed**
