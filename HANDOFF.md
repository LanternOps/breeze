# Keyboard and screen reader: signing in, signing up and the own account

Branch `fix/keys-sign-in`, from `origin/fix/shared-parts-joined-24`. No pull request is open.

| Point | State | What, or why not |
|---|---|---|
| S1 MFAVerifyForm: arrow keys send a text message | fixed now | Picking "Text message" sends nothing; "Send code" does. When text message is the method the form *starts* with, it still sends once by itself, as before. The list also keeps the focus while it is looked through. |
| S3 Six code boxes | fixed now | One shared part, `auth/CodeBoxes.tsx`, in place of four copies (MFAVerifyForm, MFASetupForm, twice in MFASettings). Named group, "Digit 1 of 6", error is an alert and tied to the group, `readOnly` while checking, first box after a wrong code. Paste and fill-in of a password manager are tested. |
| S5 PasswordInput: eye button | fixed now | `tabIndex={-1}` is gone. |
| S6 Errors and results | fixed now | `auth/FormMessage.tsx` (errors) and `auth/ResultCard.tsx` (result whose heading takes the focus), in LoginForm, PartnerRegisterForm, PartnerRegisterPage, ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage. ConsentForm: the title of the refusal takes the focus. AccountDeletionPage: the heading of the answer takes it. |
| S7 Late single sign-on answer | fixed now | While the focus is in the password part, nothing is taken away: a status line says where the address signs in, and that button comes after "Sign in". The same for the partner answer in LoginPage, which took the whole form away. |
| S17 ChangePasswordForm | fixed now | All three fields, and the error and success of the form. |
| S21 IdleWarningDialog | fixed now | Gives the focus back after the key is up, so that the key does nothing in the field. |
| S22 Three layouts | fixed now | One `<main>`, page title as the only `h1`. Two pages keep their own, see "Lines for files of others" 1 and 2. |
| S23 "Revoke" names the app | fixed now | "Revoke: <app>", and "Save tool list: <app>". |
| S24 Focus after revoke | fixed now | `useListFocus`: next app, or the heading when none is left. |

## Deviations

1. **S7, once kept, stays kept.** The form does not collapse when the person leaves the password field; a new address decides again. A form that changes on Tab would take away the button that Tab goes to.
2. **S7, one way at a time.** With both buttons on the form, each waits while the other is under way. Without that, a password could be sent while the page is leaving for single sign-on.
3. **S1, the first "Send code" has no waiting time.** After a message was sent, going to another method and back used to send again at once. Now "Send code" can be pressed at once there; otherwise the person would stand before a button that waits up to 60 seconds without saying so. "Resend code" waits as before.
4. **A late text message leaves the person alone.** The focus goes into the boxes only from the heading or from nowhere, not from a control that the person has gone to.
5. **MFA step without boxes** (passkey, message not sent yet, recovery code): the heading takes the focus when the form comes, never a button.
6. **PartnerRegisterForm:** after pressing the button, the reasons under company, name and email were not shown unless the field had been touched. They are now.
7. **VerifyEmailPage:** the reason for a refused sign-up password comes together with its alert, because that step is drawn anew. The focus is in the field, and the field names the reason.
8. **AccountDeletionPage:** only how the result is announced, as written. No sentence changed.
9. **MFASettings, more than S3:** its success messages are in a status region, and the phone number has its label.
10. **IdleWarningDialog, more than S21:** the end of the session is said once, and the button keeps its focus then.

## Left, in files of this task

- MFASettings: after a step that changes the view (MFA switched off, phone confirmed, Cancel) the focus is nowhere. Not in the findings; needs one rule for all its views.
- MFASettings (SMS set-up, recovery codes, removing the app) and AccountDeletionPage: buttons are still `disabled` while they wait.
- PasswordInput: `aria-pressed` and a label that changes say the same thing twice.
- LoginPage: when single sign-on is enforced and the form is folded away, an error of the partner button is not shown at all (it is drawn inside the form only).

## Checks

- **Web tests: 558 of 558 files pass, 10,612 tests (1 todo).** These are all test files of the changed folders (`components/{auth,account,oauth,settings}`, `layouts`, `locales`, `lib/i18n`) and every web test that reads source from disk. The rest of the web suite was not run.
- After that run only two lint comments were taken out of MFASetupForm and MFAVerifyForm; the 6 MFA test files in `auth` ran again: 59 of 59 tests pass.
- One test outside this task needed a new look-up, because an empty alert region is in the page now: `settings/ProfilePage.test.tsx`. What it checks is the same.
- `npx astro check`: 7,002 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 69 of 71 steps pass. The two others:
  - Web lint failed on those two comments. Repeated after the fix over the same file list (1,329 files): passes.
  - The type check of `@breeze/api` was ended by the machine for lack of memory, not by a type error. Repeated alone with a smaller memory limit: passes. This branch changes nothing under `apps/api`, `packages` or `ee`.
- No API, contract or integration test: no route or service changed.
- One reviewer read the difference, one round: ten points. Fixed: both sign-in ways at once, late text message, success messages of the MFA settings, room at the foot of the MFA card, end of the idle warning, tests that looked up an alert too early. Left and written down here: headings in files of others, waiting buttons in the deletion form and parts of the MFA settings, the alert in VerifyEmailPage.

## Seen red

Every new test was run against the old code first: 63 failed (26 and 37 in two runs), for these reasons: no group, no "Digit n of 6", no alert or status region, the focus on `body`, the text message sent by looking through the list, the password field gone, "Revoke" without a name, no `<main>`, `h1` "Breeze". Tests that could pass before (paste, one password sent) were red because they look up the boxes by their new name.
Written later, each red against the version before its fix: both buttons at once, late text message, end of the idle warning, late partner answer (fix taken out, seen red, put back).

## Seen in a browser already

Chromium against the development server with a made-up API: the seven signed-out pages have one `<main>`, and those that draw a page one `h1`; the late answer keeps the field and what is typed; real arrow keys in the list send nothing; a wrong code goes to the first box; "Check your email" has the focus. `/setup` redirects to sign-in without an API, so its layout was not seen.

## To look at in a browser

1. Sign in with an account that has an authenticator app **and** text message: arrow through the list (no message arrives), then "Send code". Safari and Firefox too: the list behaves differently there.
2. Same account, wrong code, with VoiceOver or NVDA: "Invalid MFA code" is heard once, then "Digit 1 of 6".
3. The code from a password manager, and the code that iOS offers above the keyboard: all six boxes fill.
4. An address of an organization that enforces single sign-on: type the address, go on into the password at once. The line appears, the field stays.
5. An account that is signed in and idle until the warning, with the cursor in a text field: press Enter, Space, a letter; the field keeps its text. On a phone: tap the button.
6. Settings, profile: status card of MFA and "Change password" without a message: no more empty room than before.
7. `/setup` on a new installation: the line under "Breeze" looks as before (it is the `h1` now).
8. Two connected apps, revoke the first by keyboard: the focus is on "Revoke" of the second.
9. A consent request that has expired meanwhile: "Approve" puts the focus on "Something went wrong".

## Decisions for the owner

1. **Should the partner button's error be shown when the form is folded away?** Recommendation: yes, one line in LoginPage above the folded form. Left out because it changes what is shown.
2. **Should the MFA settings get one focus rule for all their views?** Recommendation: yes, as its own small task: the heading of the view takes the focus.
3. **Waiting buttons in the account deletion form:** Recommendation: `aria-disabled` with a guard, as everywhere else, in a task that may touch that form.

## Lines for files of others

1. `auth/ForcedMfaSetupPage.tsx:202-221`: three states return without any heading (loading, options error, no method). Each needs, as first child:
   `<h1 className="sr-only">{t('forcedMfa.title', { defaultValue: 'Set up multi-factor authentication' })}</h1>`
   Line 294, the error of the password step: `<FormError>{error}</FormError>` from `./FormMessage` in place of the condition and its box. Line 301: `aria-disabled={loading || undefined}` and `disabled={!currentPassword}`, with `if (loading) return;` first in the handler.
2. `auth/ConnectSsoLoginPage.tsx:195`, while checking:
   `<h1 className="sr-only">{t('connectSso.submit', { defaultValue: 'Connect and sign in' })}</h1>` inside the placeholder. Line 332: `aria-disabled={loading || undefined}` and `disabled={!password}`, with the same guard.
3. `auth/AuthPage.tsx`, sign-up tab: PartnerRegisterPage has no `h1`. Above it: `<h1 className="sr-only">{t('partnerRegister.createCompanyAccount', { defaultValue: 'Create company account' })}</h1>`
4. `auth/ForgotPasswordForm.tsx:96` and `auth/ResetPasswordForm.tsx:119`: `aria-disabled={isLoading || undefined}` in place of `disabled={isLoading}`, and in `onSubmit` `if (isLoading) { event.preventDefault(); return; }` first.
5. `auth/AuthPanelBranding.tsx:89`: its `h2` comes before the `h1` of the page. `<p …>` with the same classes.
6. `layouts/Layout.astro:50`: the account pages have no `<main>`: `<main><slot /></main>`, after a look at the other pages that use this layout.
7. Documentation: nothing in `apps/docs` describes these steps, so nothing to change.

## Release note

Signing in, signing up and your own account work by keyboard and with a screen reader: code boxes have names, errors are read out and lead back to the field, and results are announced. Looking through the verification methods no longer sends a text message; press "Send code". After a wrong code the boxes are empty and the next code can be typed at once. If single sign-on is found while you type your password, the field stays; if it cannot start, the page says so.

## Pull request text

**Title:** fix(web): signing in, signing up and the own account by keyboard and screen reader

**Body:**

## Summary

- The six code boxes are one shared, named part. A wrong code is read out, the boxes are empty then, and the next one starts in the first box. The same after a code that was sent again.
- Looking through the verification methods sends no text message any more; "Send code" does. When text message is the way the account signs in, the form sends one by itself, and after a failure waits for "Send code".
- In the MFA settings every step puts the focus on the heading of the view that comes, and what waits keeps the focus.
- An error of the partner's single sign-on is shown also while the password form is folded away.
- Reasons are tied to their fields, results take the focus, and a late single sign-on answer takes nothing away from a person who is typing.
- The idle warning gives the focus back, "Revoke" names its app, and the signed-out layouts have one main part and one first heading. The account and remote pages on `Layout.astro` have one main part too.

## Linked Issues

Refs #14905

## Merge Danger

**Door:** two-way

**Blast radius:** every page of the web app that is drawn with `Layout.astro`, which is also the base of the dashboard layout. The account and remote pages on it get a `<main>` around them; the dashboard pages and the browser desktop page keep their own. Otherwise signing in, signing up and the MFA settings. In the compact and dense density the spacing of the account, remote and signed-out pages changes, because the density rules apply inside `<main>`.

## Type of Change

- [x] Bug fix

## Testing

- [x] Added new tests: real key presses, and where the focus is afterwards
- [x] Existing tests pass: every test file of the changed folders and every web test that reads source
- [x] Manual testing in Chromium with a made-up API: signed-out pages; a second code after a refused one, with real key presses, in all three forms; place and size of every element, before and after, 1100 × 800:
  - dashboard and profile settings: nothing moved, in the normal, compact and dense density
  - the ten account and remote pages on `Layout.astro`: nothing moved in the normal density; in compact and dense nine of them get tighter, the browser desktop page does not
  - five signed-out pages: nothing moved in the normal density; in compact and dense their spacing changes

## Checklist

- [x] I have reviewed my own changes
- [x] No secrets, credentials, or personal data included
- [x] Settings: no setting is added or moved; the count of places stays the same
- [x] Pages: no new page, list, table, overlay or tab strip; four copies of the code boxes become one

🤖 Generated with [Claude Code](https://claude.com/claude-code)

## Round 2

Same branch, one commit per point. What stands above describes round 1; the release note and the pull request text are corrected in place. Points 1 and 2 of "Decisions for the owner", the first and last line of "Left", and lines 2 to 6 of "Lines for files of others" are done now.

| Point | State | What |
|---|---|---|
| 1 A second code gets stuck | fixed now | The boxes are emptied after a refusal and after a code that was sent again, and a digit that the box holds already moves on. A digit key replaces what is in the box wherever the cursor stands, because a full box would swallow it. |
| 2 A failed text message is sent without end | fixed now | One by itself, and after a failure only "Send code" sends. |
| 3 "This address signs in with …" | fixed now | It is there only while the answered address is in the field. Case and spaces at the ends do not count. |
| 4 Error of the partner button, form folded away | fixed now | An alert between the button and "Sign in with password instead". Once the form is open, the form shows it, not both. |
| 5 MFA settings: one rule for the focus | fixed now | The heading of the view that comes takes it, unless the person has gone to another part of the page. Buttons that wait are `aria-disabled` with a guard. |
| 6 Lines for files of others | fixed now | All five components and `Layout.astro`; the error in ConnectSsoLoginPage goes when the method changes. |

### Deviations

1. **Point 1, what is typed while a code is being sent again stays.** It is the new code. If sending fails, the boxes stay as they are.
2. **Point 5 counts for opening a view too.** "Enable" and "Disable" used to put the cursor into the password or the first box; now the heading has the focus and the field is one Tab or more away. It is the rule as written, and the set-up key and the QR code are no longer skipped. One exception: the boxes that come after "Send code" for a phone number take the focus, because the view stays the same.
3. **Point 5, fields that wait** are `readOnly`, not `disabled`: Enter in the password field lost the focus otherwise.
4. **Point 6, `Layout.astro`:** the browser desktop page draws its own `<main>`, so it is named in a list in the layout, as `AuthLayout.astro` does for headings. A test compares the list with the pages.

### Left

- MFA settings: when a request for new recovery codes, or for removing the app with a code, is refused, the field is emptied and its button is `disabled` again, so the focus is nowhere. Not a change of view. Recommendation: the emptied field takes it.
- ConnectSsoLoginPage: when the link turns out to have expired after the password was sent, the focus is nowhere. Recommendation: its heading takes it.
- Still open from above: PasswordInput says the same thing twice, the deletion form, and `ForcedMfaSetupPage.tsx` (line 1 of "Lines for files of others").

### Seen red

Each new test ran before its fix: 9 for point 1 (the old code was sent a second time), 1 for point 2 (6 messages in place of 1), 1 for point 3, 1 for point 4, 22 for point 5, 8 for point 6. Two of the tests of round 1 in `MFASettings.codeBoxes.test.tsx` press Tab once more now, because of deviation 2.

### Seen in Chromium, with real key presses and made-up answers

- MFAVerifyForm, MFASetupForm, MFASettings (switching on, switching off): 123456 is refused, the boxes are empty, 129870 arrives whole, and so does 129870 once more. 129870 over full boxes too, with the cursor behind the digit. The three components were drawn on a page of their own, not behind a real sign-in.
- A text message that fails: 1 sent after 1.5 seconds, 2 after pressing "Send code", and the focus is in the first box.
- The ten pages on `Layout.astro`, before and after, **in the normal density only** (see Round 3): every element at the same place with the same size, and exactly one `<main>`. The lists were empty and no remote session was connected.
- The text in the branding panel looks the same as a paragraph (same size, weight, line height).

### Checks

All on the last commit of the branch:

- **Web tests: 559 of 559 files pass, 10,655 tests (1 todo):** every test file of `components/{auth,account,oauth,settings}`, `layouts`, `locales`, `lib/i18n`, and every web test that reads source from disk. The rest of the web suite was not run.
- `npx astro check`: 7,003 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 71 of 71 steps pass, the API type check included.
- No API, contract or integration test: no route or service changed. No reviewer in this round.

### To look at in a browser

1. Phone, keyboard on the screen: a wrong code, then one that starts with the same digit.
2. MFA settings with VoiceOver or NVDA: Enable, Cancel, switching off; each time the heading is read, and after switching off also the message.
3. Sign-in page of a partner that enforces single sign-on, with the API stopped after the page has loaded: the reason stands under the button.

## Round 3

Same branch, one commit per point. Where Round 2 says that nothing moved on `Layout.astro`, that was the normal density and the ten pages that import it directly; the dashboard was missed. The pull request text is corrected in place. The first two points under "Left" of Round 2 are done now.

| Point | State | What |
|---|---|---|
| 1 Two nested `<main>` on every dashboard page | fixed now | `Layout.astro` has a property `ownMain`. `DashboardLayout.astro` and the browser desktop page set it; the list of round 2 is gone. 166 pages had two. |
| 2 MFA settings, the emptied field | fixed now | After refused recovery codes the code field takes the focus, or the password where no code is asked for. After a refused removal with a code, the code field. Not when the person has gone to another part of the page. |
| 3 ConnectSsoLoginPage, expired link | fixed now | The heading takes the focus when an answer says so: after the password, the code or the passkey. A page that opens with an expired link leaves the focus alone. |

The test in `authLayouts.test.ts` now follows the layouts: it counts the main parts of a dashboard, a settings, an account, a sign-in and the browser desktop page, of every layout that is built on `Layout.astro`, and of every page that is drawn with a layout (without `RedirectLayout.astro`, which only sends on). It also fails when another component starts to draw a `<main>`.

### Measured

Place and size of every element in Chromium at 1100 × 800, made-up answers with empty lists, the layouts of the starting branch against those of now:

| Pages | Normal | Compact | Dense |
|---|---|---|---|
| Dashboard `/` and `/settings/profile` | same | same | same |
| Browser desktop page | same | same | same |
| The nine other pages on `Layout.astro` (account, remote tools, terminal, VNC, proxy) | same | tighter | tighter |
| `/login`, `/auth`, `/forgot-password`, `/auth/connect-sso`, and `/register-partner`, which led to `/login` here | same | spacing changes | spacing changes |

In the real DOM each of them has exactly one `<main>` and none inside another.

### New, and for the owner to decide

**In the compact and dense density the account and remote pages are tighter than before, messages included, and the spacing of the signed-out pages changes** (the box of `/login` is 6 pixels taller in compact, that of `/auth/connect-sso` 52 shorter in dense). The density rules apply to everything inside `main`, and these pages had none. On the deletion page the content is 128 pixels shorter in dense, and the head of the remote tools 16. The comment in `globals.css` says the rules are for pages on DashboardLayout.

Recommendation: limit them to the dashboard's main part, as their first rule already is. `styles/globals.css` is not a file of this task, so the change is not made. The exact lines, from `apps/web`:

```
sed -i -E "s/^( *\[data-density='(compact|dense)'\] main) \./\1.flex-1 ./" src/styles/globals.css
```

Tried in the dense density and taken out again: the nine pages and the signed-out pages are where they were before, the dashboard pages do not move, and `styles/densityIsolation.test.ts` passes. It has one side effect: the browser desktop page, and by the same rule the error pages (not measured), lose their tighter look.

### Seen red

Before the fixes 12 tests were red: 6 for point 1 (two main parts in place of one, 166 pages named, the property missing), 4 for point 2 and 2 for point 3 (the focus was not there).

### Checks

All on the last commit of the branch:

- **Web tests: 561 of 561 files pass, 10,742 tests (1 todo):** the folders of round 2 and every web test that reads source from disk, with every test that reads or names a layout. The rest of the web suite was not run.
- `npx astro check`: 7,003 files, 0 errors, 0 warnings.
- `pnpm pre-pr`: 71 of 71 steps pass.
- No API, contract or integration test: no route or service changed. No reviewer in this round.
