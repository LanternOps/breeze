# Settings: headers, windows, names, words and lists

PR: #15613, https://github.com/LanternOps/breeze/pull/15613 (branch `fix/settings-pages-shared-parts`, `Refs #15009, #14905`)

I stopped adding pages at about 2,560 changed lines without locale files, as the brief asks. The PR now has 2,647 (1,425 added, 1,222 removed), after the review fixes.

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | 22 pages | shared fault 1, header by hand | left | Most were fixed already on `main`: 24 page components use `PageHeader`. Five are still by hand and are left: `FlowLimitsSettings.tsx`, `pages/settings/connected-apps.astro`, `account/MobileDevicesPage.tsx`, `account/MyConnectedAppsPage.tsx`, `account/AccountDeletionPage.tsx`; also `account/TestApprovalPage.tsx`. SSO is other work. |
| 2 | 13 pages remaining | shared fault 2, windows by hand | fixed in part, rest left | Fixed: installer download (enrollment keys), TD SYNNEX and Pax8 import (catalog, contract editor). Left: `ApproverDevicesSection.tsx` (profile), `account/MobileDevicesPage.tsx`, `account/MyConnectedAppsPage.tsx`. SSO is other work. The others use the shared parts already (`baselines/no-fixed-inset-overlay.txt` no longer names them). |
| 3 | 12 pages | shared fault 5, English text or codes | fixed in part, rest left | Fixed: roles, custom fields, access reviews with their CSV, the import errors of the catalog. Left: see "Left". |
| 4 | 17 pages | shared fault 11, names are plain text | fixed in part, rest left | Fixed: users of a role, organization of a custom field, site of an enrollment key, reviewer and people of an access review. Fixed already: organization on API keys (`ApiKeyList.tsx`). Left: Tenant variables (organization, scripts), Office add-in bindings (user). |
| 5 | 17 pages | shared fault 12, no sorting and no pages | fixed in part, rest left or needs the API | Fixed: roles, custom fields, access reviews (list and history). Fixed already: sites (`SiteList.tsx`), catalog items (sorted and paged by the server). See "Left" and "Needs the API". |
| 6 | `/settings/office-addin-bindings` | F1, tenant is a raw identifier | needs the API | The answer holds only `entraTenantId`. |

## Every finding in one word

| finding | result |
|---|---|
| 1, headers | left (5 components and one `.astro` page; the others were fixed already) |
| 2, windows | fixed for 3 windows, left for 3 |
| 3, words | fixed for 4 pages, left for the rest |
| 4, names | fixed for 4 pages, left for 2 |
| 5, lists | fixed for 3 pages, needs the API for 3, left for the rest |
| 6, Microsoft tenant | needs the API |

## The pages, as they were on `main`

"yes" means the fault was there; "→ fixed" means this PR removes it. Header, window and list come from a text search. Words and names come from reading the components, not from a full audit of every string.

| page | 1 header | 2 window | 5 words | 11 names | 12 lists |
|---|---|---|---|---|---|
| roles | no | no | yes → fixed | yes → fixed | yes → fixed |
| sites, sites/[id] | no | no | no | no | no |
| custom-fields | no | no | yes → fixed | yes → fixed | yes → fixed |
| api-keys | no | no | no (scopes are technical names) | creator needs the API | needs the API |
| enrollment-keys | no | yes → fixed | no | yes → fixed | needs the API |
| catalog | no | yes → fixed | yes → fixed; EC Express shows the feed's own status text | no | no (server sorts and pages; the state is not in the address) |
| billing | no | no | no | no | no |
| ticketing | no | no | no | no | order of statuses and priorities has a meaning |
| access-reviews | no | no | yes → fixed | yes → fixed | yes → fixed (the people in an open review keep their own table with decisions) |
| tool-sources, tool-sources/[id] | no | no | no | no | needs the API |
| variables | no | no | no | yes | yes |
| office-addin-bindings | no | no | no (finding 6) | yes | yes |
| partner-service-principals | no | no | no | no | yes |
| connected-apps | yes | no | no | no | yes |
| flow-limits | yes | no | no | no | no |
| wisp-memory | no | no | no | no | yes |
| ai-usage | no | no | no | not checked | not checked |
| ai-agents, ai, ai-script-authoring, plan, deliverable-templates, index | no | no | no | no | no |
| profile | no | yes | yes | no | no |
| partner | no | no | yes (theming fallback) | other work (security, notifications) | other work (known guests: yes) |
| organizations/[id] | no | no | yes (status, ticket settings) | other work (contacts, portal users) | other work |
| users | no | no | other work | other work | other work |
| sso | other work | other work | other work | other work | other work |
| account/devices | yes | yes | yes | no | no |
| account/connected-apps | yes | yes | yes | no | no |
| account/delete | yes | no | yes | no | no |
| account/test-approval | yes | no | not checked | no | no |

The other addresses below `/settings` only redirect. `account/inactive` has no component and was not examined.

## Left

- **`account/MobileDevicesPage.tsx`, `account/MyConnectedAppsPage.tsx`: take these first.** The window to revoke is by hand and loses a typed reason. Both have English texts ("Unknown device", "Request failed", "Network error"), relative times in English (`account/relativeTime.ts`), requests without `runAction`, and a list that turns into a spinner when it is read again.
- `account/AccountDeletionPage.tsx`: header, and a date by `toLocaleDateString`.
- `ApproverDevicesSection.tsx`: window by hand, "This device" in English. `ProfilePage.tsx`: "Passkey" as a name.
- `OrgSettingsPage.tsx`: the status is a stored code. `OrgTicketSettingsEditor.tsx`: a code with a capital letter. `ThemingSettings.tsx`: English fallback.
- `TenantVariablesPage.tsx`: list, organization link, script links in the question before a delete.
- `OfficeAddinBindingsPage.tsx`: list, link to the user.
- Lists of partner service principals, Wisp memory, known guests and connected apps.
- Headers of flow limits, connected apps and test approval.

## Needs the API

- Office add-in bindings: a customer name or domain beside `entraTenantId`.
- API keys: sorting by the server, and the name of the creator (only an id today).
- Enrollment keys: sorting by the server (it sends pages of 50).
- Tool sources: pages or a total (the list is cut at 50).

## For the browser

| page | state that shows the change |
|---|---|
| `/settings/roles` | a built-in and a custom role; the permissions window; the row menu with Delete on a role with users (disabled, with the reason); 390 px |
| `/settings/custom-fields` | partner view with a field of one organization; German; open and close the RMM import after a search |
| `/settings/enrollment-keys` | a key with a site; type a number in the installer window and press Escape |
| `/settings/catalog`, and a contract's line editor | Import from TD SYNNEX and from Pax8: type a price, then Escape; a long result list at 390 px |
| `/settings/access-reviews` | one open and two completed reviews; sort the upper list (the history must not move); type a reason and click a person's name; the report in German; Notify Reviewers without e-mail set up |

## Checks

| check | result |
|---|---|
| `components/{settings,toolSources,shared,account}`, `lib/__tests__`, `lib/i18n`, `locales`, `pageFilterFieldLabels` | 493 files: 8,308 passed, 2 failed (list id pattern, stale entry in `humanizedKeyBaseline.json`) |
| after fixing those two: the `listId` and `no-*` guards, `locales`, `lib/i18n`, access reviews, custom fields | 81 files, 1,575 passed. The whole set was not run again. |
| `pageFilterFieldLabels` and all of `lib/__tests__`, after merging `main` | 55 files, 1,006 passed |
| `eslint src` in `apps/web` | clean (before the last merge of `main`; `pre-pr` ran it on the changed files after it) |
| `astro check` | 0 errors in 6,194 files, again in `pre-pr` after the merge |
| `pnpm pre-pr`, complete, after the last code change | 61 passed, 0 failed, 0 skipped |
| docs search for changed controls | `user-risk.mdx` and `product-catalog.mdx` corrected |

**Seen red.** Before the fix: installer window, site link, both catalog windows, unknown codes in a review, mail link. Written with the change and then run against the old source: roles and custom fields (58 failed, 58 passed; many fail because the old page has no list of that name) and the unknown type in the address. Never run against the old source: the new tests of the access review list, its links and its German report.

**Review:** one in-session reviewer subagent, seven findings, all fixed (summary in the PR comment).

**Refused calls:** none.

## Not verified

- Nothing was looked at in a browser: not the layout at 390, 1024 and 1280 px, not the mail fallback, not focus in a real browser.
- Playwright specs were not run. None uses a control changed here; `custom-field-import.spec.ts` opens the import wizard, whose controls are unchanged.
- The whole web suite, API suites, API typecheck and integration suites: left to CI. No API file is changed.
- The translations were not read by a native speaker.

## Decisions for the owner

1. The permissions of a role open in a window, no longer below the row: the shared list has no place for a row that opens.
2. Create Role and New Review are in the page header. Delete of a role and Report of a completed review are in the row menu.
3. The labels of permissions are kept in the web locales, with the server's label as fallback, else the code. A new permission needs a label there.
4. In the catalog import windows only a typed price asks before closing, not a search.
5. The limits for words equal to English in `translationCoverage.test.ts` are raised for es-419, fr-FR and fr-CA, with the reason beside them.
6. Leaving the page with a typed, unsaved reason in an access review now asks first, because the names in the window are links.

## Release note

Settings: roles, custom fields and access reviews can be sorted, filtered and paged, and keep that in the address. Permissions, field types and the access review report are in your language, names lead to the user, site or organization, and import windows ask before a typed value is lost.
