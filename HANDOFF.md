# Handoff: single sign-on settings and settings overlays

Branch: `fix/sso-settings-and-overlays`. No pull request was opened, as the brief asks. The text for one is below.

## Round 2

Verdict of the independent review, as it was given: "merge after fixes".

| # | point | result |
|---|---|---|
| 1 | lockout question keeps its tick | fixed: each answer starts a question without a tick; while one activation is checked or sent, the activation buttons are disabled |
| 2 | opening and saving without a change | fixed: an edit sends only changed fields, and nothing at all when nothing was changed (the page says so). A mapping keeps its stored names, an emptied name leaves it, empty scopes stay empty. Saving the same role again is a checkbox next to the role, with its reason |
| 3 | a stored partner role that is gone | fixed: the form says that it does not exist among the usable roles and that nobody can sign in. It judges only when a list of roles was read |
| 4 | deletion or save that ends after a switch | fixed: every outcome names its provider, also a failure and an activation. The list read afterwards is that of the organization selected now; the page already dropped a late list of the former one, now with a test. An old request no longer releases the Save button of the next form |
| 5 | organization disappears while a form is open | fixed: a form with typed values stays readable, says that the organization is gone, and cannot be saved. The form of a partner-wide provider goes on. `orgStore.ts` was not changed |
| 6 | the tested issuer | fixed: the provider is read again right before the test, and the sentence says "Saved issuer URL when the test started". Without an answer no issuer is named |
| 7 | unmapping an EDR tenant | fixed: names the deleted installer data, and says that a new sync after mapping again brings back only what the provider offers |
| 8 | revoking an approval device | fixed: a 401 leads to the sign-in page. The failed revoke worked before; its missing test is there now |
| 9 | stored automatic creation on a partner-wide provider | fixed: the form says that it is saved as on and has no effect |

No point was left unchanged.

Size: with round 2 the branch has 2,779 changed lines without locale files, above the brief's limit of about 2,500. The new test file of round 2 is about 430 of them. No new page was added.

**What `main` does today when a provider is opened and saved without a change** (measured by running main's page in a test): it sends every field. Empty names for first name, last name and groups are added to the stored mapping, empty scopes become `openid profile email`, and the stored role is sent again. The server then notes the person who saved as the administrator behind the role. A role that the server does not accept is sent too, which `routes/sso.ts` answers with 400, so nothing of that save is stored.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/settings/sso` | F1, all organizations selected | fixed | The page says that customers' own providers are not listed and to choose an organization. Listing them all: see "Needs the API". |
| 2 | `/settings/sso` | F2, switches without effect on a partner-wide provider | fixed | Auto-provisioning and default role are not offered or sent. The form says that a person without an account must be invited. |
| 3 | `/settings/sso` | F4, Test Connection throws typed values away | fixed | The form stays open, the result stands in it, names the saved issuer and says that unsaved changes were not tried. |
| 4 | `/settings/sso` | F5, what the test proves | fixed | "Issuer reached" with what was not tried. "Nothing was tested" when no issuer is saved. A warning when the document names another issuer than the saved one. |
| 5 | `/settings/sso` | F6, stored default role not in the list | fixed | The stored role is always in the list; only custom roles of the customer are offered. A refused stored role is reported with its effect on sign-in. |
| 6 | 22 pages | shared fault 1, headers by hand | fixed | SSO, flow limits and connected apps were left on today's `main`; all three use `PageHeader`. The others: was fixed already, seen by searching `pages/settings` and `components/settings` for `<h1`. A test now keeps it so. |
| 7 | 16 pages | shared fault 2, overlays by hand | partly fixed, rest left | Fixed: SSO (four windows) and the revoke question of approval devices on the profile page. Left: `components/devices/RmmCustomFieldImport.tsx` (opened from custom fields), see below. The other pages: was fixed already, seen in `no-fixed-inset-overlay.txt` and by search. Organization settings: left: other work. |
| 8 | 5 pages | shared fault 3, the browser's own question box | fixed | The EDR customer match on `/integrations` asks in `ConfirmDialog`, with other words for a move than for an unmapping. The other four: was fixed already, seen in `no-window-confirm.txt`. |
| 9 | 12 pages | shared fault 5, English text or stored codes | fixed | SSO, integration cards (Microsoft 365, Google Workspace, Pax8, Huntress, SentinelOne, UniFi), approval devices, catalog item drawer, canned responses. Was fixed already: roles, access reviews, API keys, partner service principals, custom fields, remote tools, connected apps list, ticket form field types (each component reads its text from the locale files). |

### Left

- `components/devices/RmmCustomFieldImport.tsx`: with `Dialog`, Escape would close the window during a running import or with a chosen file and its column mapping. That needs a "busy" and a "has input" signal from both import steps, which is larger than the finding's label.
- Organization settings (`OrgSettingsPage`, `OrgDefaultsEditor` and everything below `/settings/organizations/[id]`): left: other work.

### Needs the API

- F1: the providers of all customers in one request. `GET /sso/providers` answers for one organization. The page therefore says what it does not show.

## Checks

| check | result |
|---|---|
| `vitest run src/components/settings` | 280 files, 4757 tests passed (before the last merge of `main`, which changes no file there; the single sign-on and approval device tests ran again after it) |
| `vitest run` of `src/components/integrations`, `src/components/shared`, all of `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `src/lib/ticketResponse*`, `src/components/devices/pageFilterFieldLabels.test.tsx` | 266 files, 4579 passed, 1 todo; after the last merge again, together with the single sign-on and approval device tests: 273 files, 4765 passed, 1 todo |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (with ESLint and `astro check` of the web app and the type check of the docs) |
| docs search for renamed controls | no control was renamed that the docs name; `reference/sso.mdx` now says what a partner provider's form does not offer |
| `origin/main` before the last push | merged twice; one conflict in the list of hand-written overlays (`no-fixed-inset-overlay.txt`), solved by removing the entries that either side had fixed |

### Seen red before the fix

- Round 2: 21 of the new tests failed first, each for its own fault. Three were green from the start: the failed revoke, a role list that was not read, and a late list of the former organization. The test for a confirmation that cannot be given any more was added with its fix and not seen red. Eight older tests had to follow: six saved without a change and now type a name first, one expected the unchanged role to be sent, one the old issuer sentence.

- SSO: the new state tests failed on the old page. Most failed first because the old window had no dialog role, so they were run again in a copy without that condition; there they failed for the fault itself (missing note, offered switches, empty stored role, English address message, lost form, no question before closing, late answer).
- After the review: nine more, each for its fault (refused role, other issuer, role list arriving late, failed organization list, three late answers, a change taken back). One of them, the late role list, was red with an empty choice.
- EDR question, integration texts, approval devices, page headers, canned responses, catalog drawer: each red first.
- Not seen red: "typed values stay when the redirect URI is switched". Its first version passed on the old code, so it was rewritten with a pending second read; the new version was not run against the old code. Two layout corrections on the SSO page (row actions at 390 px, two labels) have no test and were checked in a browser.

## Review

Review run: in-session reviewer subagent. Two medium and four low findings, all real, all fixed with a test: a refused stored role was described as harmless; the test named the document's issuer as the saved one; the stored role could show as empty when roles arrived late; a failed organization list was described as "all organizations"; late answers of save, delete and the lockout check after a switch; a change taken back still counted as unsaved. The independent review of round 2 followed. No further review was run on the fixes of round 2.

## Look at in a browser

`/settings/sso` was looked at in Chromium with made-up API answers at 390, 1024 and 1280 px (list, edit form with a test result): no sideways scrolling, row actions visible. In round 2 the role checkbox, the missing role and the stored automatic creation were looked at in the same way at 390 and 1280 px; the form of a vanished organization was only tested, not looked at. `/settings/connected-apps` was only checked as server-rendered HTML. Nothing was checked against a real API. Please look at:

| page | state |
|---|---|
| `/settings/sso` | all organizations selected: the note above the list |
| `/settings/sso` | edit a partner-wide provider: the invitation note, no switch, no role |
| `/settings/sso` | edit, type, Test Connection: the result in the form; then Escape: the question |
| `/settings/sso` | a provider whose default role is a built-in one: the warning |
| `/settings/sso` | edit a customer's provider with a default role: the checkbox to save the role again |
| `/settings/sso` | edit a partner-wide provider whose role was deleted: the warning; with automatic creation stored as on: the sentence |
| `/settings/sso` | type in a form, then remove that organization elsewhere and let the list refresh |
| `/integrations`, Security, EDR connection | change the customer of a mapped tenant, then "Unmapped" |
| `/integrations` in German | UniFi run history, Huntress incidents |
| profile page, approval security | Revoke |
| `/settings/connected-apps`, flow limits | header, Beta label beside the title |

## Not verified

- No run against a real API or a real identity provider.
- Playwright specs were not run. None uses a control that changed (searched for the test ids).
- The complete API and web unit suites and the integration suites were left to CI. No file in `apps/api` or `packages/` changed.

## Decisions for the owner

1. The default role of a partner-wide provider that already stores one stays visible, only to be kept or removed. Otherwise nobody could remove it on the page.
2. Changed in round 2: an unchanged default role is sent only when the person ticks "Save this role again, with me as its administrator". Until now any save by another administrator renewed the role as a side effect; an MSP that relied on it must tick the box now.
3. The provider form stays a dialog, although it has more than ten fields. Moving it to a page changes its address and is a decision of its own.
4. The list of providers stays a hand-written table; its action column is fixed at the right edge.
5. Unmapping an EDR tenant says that nothing is assigned to a customer until the tenant is mapped again. The old question promised a new sync also in that case.

6. Saving without a change sends no request and shows "Nothing was changed, so nothing was saved."
7. A partner-wide provider created on the page still gets "automatic creation" stored as on, because the page sends no choice and the API's default is on. So the sentence of point 9 appears for new ones too. Sending "off" at creation would avoid it.
8. Renaming an approval device ignores a 401 in the same way as revoking did. It was not part of the review and is unchanged.

## Refused calls

None.

## Release note

Single sign-on settings now say which providers are listed, what a connection test proves, and why a saved default role blocks sign-in. Testing a connection no longer discards what you typed. Editing a provider saves only what you changed; to renew the administrator behind a default role, tick the new box below the role. Moving an EDR tenant to another customer and revoking an approval device ask in the app, and integration, catalog and canned response messages follow your language.

## Pull request text

Title: `fix(web): honest single sign-on settings, shared dialogs and headers on settings pages`

```markdown
Refs #15009, #14905

## What changes

**Single sign-on (`/settings/sso`)**
- With all organizations selected the page says that customers' own providers are not listed.
- A partner-wide provider offers no automatic account creation and no default role, and says that people are invited.
- Test Connection keeps the form and what was typed. The result names the saved issuer, says what was not tried, and warns when the document names another issuer.
- An edit sends only changed fields. Saving the default role again, which renews the administrator behind it, is a checkbox of its own.
- Outcomes name their provider; a form whose organization disappears stays readable and cannot be saved.
- The stored default role is always in the list. One that the server refuses is reported with its effect on sign-in.
- Shared `Dialog`, `ConfirmDialog` and `PageHeader`; a changed form asks before it closes; after a switch of the organization, late answers are dropped.

**Other settings pages**
- `/integrations`: the EDR customer match asks in `ConfirmDialog`; load failures and stored states on the cards are translated.
- Approval devices: revoking asks in `ConfirmDialog`.
- Flow limits and connected apps use `PageHeader`; a test keeps hand-written titles out of the settings pages.
- Catalog item drawer and canned responses: messages in the reader's language.

One commit per page, plus one for the findings of each review round.

Settings rule 9: no setting is added, moved or removed. Home, level and resolver of each stay; places before and after are the same.

## Evidence

| check | result |
|---|---|
| `vitest run src/components/settings` | 280 files, 4757 tests passed (before the last merge of `main`, which changes no file there; the single sign-on and approval device tests ran again after it) |
| `vitest run` of `src/components/integrations`, `src/components/shared`, all of `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `src/lib/ticketResponse*`, `src/components/devices/pageFilterFieldLabels.test.tsx` | 266 files, 4579 passed, 1 todo; after the last merge again, together with the single sign-on and approval device tests: 273 files, 4765 passed, 1 todo |
| `pnpm pre-pr`, complete, after the last code change | 62 passed, 0 failed, 0 skipped (with ESLint and `astro check` of the web app and the type check of the docs) |
| docs search for renamed controls | no control was renamed that the docs name; `reference/sso.mdx` now says what a partner provider's form does not offer |
| `origin/main` before the last push | merged twice; one conflict in the list of hand-written overlays (`no-fixed-inset-overlay.txt`), solved by removing the entries that either side had fixed |

Review run: in-session reviewer subagent; six findings, all fixed with a test. An independent review followed; nine points, all fixed.

## Not verified

- No run against a real API or identity provider. `/settings/sso` was looked at in Chromium with made-up answers at 390, 1024 and 1280 px.
- Playwright specs were not run; none uses a changed control.
- Complete API and web unit suites and the integration suites are left to CI.

## Left

- `RmmCustomFieldImport` keeps its own window: closing it safely needs signals from both import steps.
- Providers of all customers in one list need an API answer.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbusJvV5TU2TSKsDRXgz
```
