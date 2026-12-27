# Handoff: account settings pages

- Pull request: #15475, https://github.com/LanternOps/breeze/pull/15475
- Branch: `fix/account-pages-say-more`
- `#15423` was on `main` and is merged into the branch. `#15420` was not on `main` at the last merge.

## Findings

| # | Page | Result | Note |
|---|---|---|---|
| 1 | six pages, whose row it is | fixed | Enrollment keys got the column. Users (who can reach what) and roles (scope) too. API keys had it already. Variables lists only partner-wide rows with all organizations in view, and says so. |
| 2 | nine pages, refused buttons | fixed | Users, roles, enrollment keys, variables, access reviews, connected apps. API keys and service principals were fixed already. |
| 3 | three pages, "This organization only" | fixed | Variables and enrollment keys ask which organization. Roles was fixed already. |
| 4 | users | fixed | No Edit on your own row. |
| 5 | users | fixed | Column "Organization access". |
| 6 | roles | fixed | Clone says why not before the form opens. Hiding the button needs the API, see below. |
| 7 | roles | fixed | Column "Scope", with the organization's name. |
| 8 | roles | fixed | Every row opens and shows its permissions. |
| 9 | access reviews | was fixed already | The due date is compared by day. |
| 10 | access reviews | was fixed already | A completed review shows no deadline. |
| 11 | access reviews | was fixed already | A decision changes its own row only. |
| 12 | access reviews | was fixed already | "+N more" opens. |
| 13 | API keys | was fixed already | A failed copy is said, and the key is selected. |
| 14 | API keys | was fixed already | "Created by" in the details. |
| 15 | service principals | was fixed already | "Expired", expiry, last use and rate limit are shown. |
| 16 | service principals | was fixed already | The form names the missing fields. |
| 17 | service principals | was fixed already | Issue key has expiry and rate limit. |
| 18 | service principals | was fixed already | A failed copy is said. |
| 19 | profile | fixed | Said before and after the change. |
| 20 | profile | fixed | The rule is written out, and the meter stays at Weak while the server would refuse. |
| 21 | profile | fixed | A refused change keeps the fields. |
| 22 | enrollment keys | fixed | Goes to the page before. |
| 23 | enrollment keys | fixed | Defaults of the chosen organization. Without them the form names what the server then uses. |
| 24 | enrollment keys | fixed | A failed copy is said, and the key stays on screen. |
| 25 | enrollment keys | fixed | Date and time. |
| 26 | variables | fixed | Says that the stored value cannot be read. |
| 27 | variables | fixed | The partner's row says which organization does not use it. |
| 28 | access reviews | was fixed already | Saved decisions stay, and the error is a toast above the window. |
| 29 | profile | left | The false text is gone. A form to change the address is larger than its label: it needs the current password, a second factor and a pending state. |
| 30 | variables | fixed | Edit opens in a drawer. |
| 31 | connected apps | needs the API | The list does not send who authorized an app. |
| 32 | seven pages, dates | fixed | Users, roles, profile, API keys. Connected apps, service principals and access reviews used the shared formatters already. |
| 33 | users | fixed | "Disabled" with its colour. |
| 34 | users | fixed | "Mobile devices". |
| 35 | access reviews | fixed | "Last login", in the report too. |
| 36 | API keys | fixed | "Left empty, the key may make 1,000 requests an hour." |
| 37 | API keys | was fixed already | The window after a rotate names the key. |
| 38 | service principals | fixed | The list stays, and the focus goes back to "Issue key". |
| 39 | profile | fixed | The result leaves the address. |
| 40 | enrollment keys | fixed | Opens the sites of that organization. |
| 41 | variables | fixed | The value is in the field, and is sent only when changed. |
| 42 | connected apps | fixed | "Partner" in all 8 languages. |

## Needs the API

- 31: the list of connected apps would have to send who authorized each one.
- 6: the list of roles would have to send whether a role can be cloned, to hide the button up front.

## Look at in a browser

| Page | State that shows the change |
|---|---|
| `/settings/users` | A person with "selected" organizations, a disabled person, your own row; Escape in a filled invite |
| `/settings/roles` | One customer selected; open a custom role that inherits; Clone on Partner Admin |
| `/settings/enrollment-keys` | All organizations; Create Key with two organizations; delete the last key of the last page |
| `/settings/variables` | One customer with its own value for a partner key; edit a plain variable in a long list; New variable with all organizations |
| `/settings/profile` | A new password without a number; a wrong current password; come back from linking SSO |
| `/settings/access-reviews` | A typed reason, then Escape, then Complete Review; the window at 390 px |
| `/settings/api-keys` | Create form (rate limit); details of a key in another language |
| `/settings/partner-service-principals` | Disable one far down the list: the place stays |
| `/settings/connected-apps` | Revoke; a user without the manage permission; no apps at all |

All of them at 390, 1024 and 1280 px.

## Review

Review run: in-session reviewer subagent. It read the diff only and ran nothing. Ten findings, no must-fix. All ten were handled:

1. Variables: values for all organizations are offered only with access to all of them. Fixed.
2. Enrollment form: the text about unread defaults was untrue. Fixed.
3. Completing a review dropped typed reasons silently. The question now says so.
4. A late role answer could replace an open form. Fixed.
5. and 6. Variables and connected apps lost the list when it could not be read again. Fixed.
7. Creating a review replaced the page. Fixed.
8. Cancel worked while a request was on its way. It now waits.
9. Few tests of late answers and refused forms. Added for roles, enrollment keys and invites. Still without a test of their own: the guards in users, in the open rows of roles, in service principals, in access reviews and in connected apps.
10. The text of a refused clone was untrue for a partial wildcard. Reworded.

## Checks

| Command | Result |
|---|---|
| vitest `src/components/settings` (270 files) | 4,410 passed |
| vitest `src/components/shared` (101 files) | 1,498 passed |
| vitest `src/lib/__tests__`, `src/lib/i18n`, `src/locales` (107 files) | 1,855 passed, 1 todo |
| `astro check` (6,001 files) | 0 errors, 0 warnings |
| `pnpm pre-pr`, after the last code change and the last merge of `main` | exit 0, 58 passed (with ESLint and `astro check` of the web app) |

- Docs search in `apps/docs/src/content/docs` for the renamed controls: no text is wrong now.
- Playwright: no spec drives a changed control, so none was adapted. None was run.

## Seen red first

- Users 13, roles 10, variables 9, access reviews 5, profile 11, enrollment keys 13 of 14. The 14th (no organization column for one organization) held before.
- API keys 1, service principals 1, connected apps 2. The German test of the dates in a key's details was first red for a wrong button name, and was then seen red with the old formatter put back. The date test of the API key list was not seen red: the old and the new form are the same in English.
- Review findings: 11 tests. The test of a late page of enrollment keys passed at once, because the guard was there; it was seen red with the guard taken out. The test that the list stays after a new review was first red for a wrong button name, and was then seen red with the fix taken out.

## Refused calls

None. One difference: a footer was added automatically to the `@strix-security review` comment, so its body is not only that text. If the review did not start, post the comment again by hand.

## Not verified

- No browser: layout was judged from the classes only.
- Playwright, the whole web suite, the API and integration suites. They are left to CI.
- Translations were not read by native speakers.

## Decisions for the owner

- The diff is about 2,900 changed lines without locale files, above the limit of about 2,500. The last three pages got only fixes of a few lines, and the rest is the review findings with their tests.
- 29: should the profile page get a form to change the email address?
- Left, written by hand still: the overlays in `InstallerDownloadDialog.tsx` and `ApproverDevicesSection.tsx`, the header of `connected-apps.astro`, and English validation texts in `ApiKeyForm.tsx`.
- API keys: Rotate is offered for a key that another person made, and the server refuses it with a reason. Hiding it is a small follow-up.

## Release note

Settings pages for users, roles, keys, variables, access reviews and your profile now say whose a row is, what a blank field means and why an action is not possible, and they keep typed text and lists on screen.
