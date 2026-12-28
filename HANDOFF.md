| # | page | finding | result | note |
|---|------|---------|--------|------|
| 1 | /security/admin-audit | F5, own device table | fixed | the shared device list, with an Administrators column; names in a drawer |
| 2 | /security/admin-audit | F6, no row action | fixed | row menu, Connect, Run script and selection of every device list |
| 3 | /security/admin-audit | F7, own filters and search | fixed | shared filter bar and search; the filter by issue and the search by account name live in the accounts drawer (see "Needs the API") |
| 4 | /security/admin-audit | F8, columns not sortable | fixed | sorts on the server, most administrators first |
| 5 | /security/recommendations | F3, number of devices is plain text | fixed in part, rest needs the API | links beside the number open the devices that have the problem now; the number itself is no link, because no list can show exactly the devices it counted |
| 6 | /security/recommendations | F8, steps lead nowhere | fixed | what stood after #15506: each step done in the console links to its devices, threats, accounts, patches or the configuration policies |
| 7 | /security/recommendations | F9, one category mixes three causes | needs the API | the card now says that its number mixes them, and links each cause that has a list |
| 8 | /security/recommendations | F11, own filters | fixed | shared filter bar; old links still open the same filter |
| 9 | /security/user-risk | F4, nothing can be done | fixed | Assign training (with a question) and the person's actions in the audit log |
| 10 | /security | F11, flagged devices without organization | fixed | looked up by hostname and matched by id, only with all organizations in view |
| 11 | /security/score | F5, whose score | fixed | under the title; reads again when the header's choice changes |
| 12 | /security/trends | F2, whose trend, no comparison | fixed | the same, and "Compare with" draws one organization beside all |

None was fixed already on `main`. Nothing had to be marked "left: other work".

## Needs the API

- **Recommendations, number to devices (F3):** the ids of the counted devices, or a device list filter for "affected by recommendation X". The number comes from the last score; the lists show the present reports and use simpler conditions (antivirus counts old definitions, patches count important ones too).
- **Recommendations, mixed category (F9):** one recommendation and one number per cause: active threats, risky open ports, old operating systems. Open ports and old operating systems have no device list to link to.
- **Admin audit:** device list filters for an administrator issue, for account names in the search, and "is empty" for the number of administrators. Until then the tiles "With Issues" and "Number of admins unknown" open nothing.
- **Overview, flagged devices:** the organization in the answer itself would save the extra read.

## Decisions for the owner

1. **Old `#issue=no_issues` links** hold the list and say that the filter cannot be applied, because the shared list has no such filter. Recommendation: keep.
2. **Assign training** always uses the server's default module and sends no reason. Breeze sends the person no message, and the question says so. Recommendation: keep it simple; add a module choice only once there is a list of modules.
3. **Comparing organizations** takes one organization at a time and only its overall line. Recommendation: see whether people ask for more before building a table of all organizations.
4. **More actions on a risky user** (reset MFA, suspend) are not offered here; the name leads to where the user is managed. Recommendation: keep them on that page only.

## Release note

Security: the admin audit is now a full device list with an Administrators column, recommendations link to the devices and policies they are about, training can be assigned to a risky user from User Risk, and the score and trends pages say whose figures they show, with a comparison of one organization on Trends.

## To look at in a browser

| Page | State that shows the change |
|------|------|
| /security/admin-audit | devices with, without and with an unknown number of administrators; open Administrators in a row; press Total Admins, then Back; at 390, 1024 and 1280 px |
| /security/admin-audit#os=linux | an old link: the shared filter shows Linux |
| /security/recommendations | open recommendations of several categories; open the steps; the vulnerability management card; the filter bar at 390 px |
| /security/user-risk | a person with a score of 50 or more, signed in with `users:write` and `audit:read` |
| /security | all organizations in view, with a flagged device |
| /security/score | all organizations, then one |
| /security/trends | all organizations in view with at least two that have a trend; choose one in "Compare with" |

## Seen red before the change

- Admin audit: 22 of 23 tests against the old page.
- Recommendations: 4 (filter bar, old link, unreadable filter, links of cards and steps).
- User risk: 6. Overview: 2. Score: 1. Trends: 4.
- Review fixes: 8 (6 on admin audit, 1 on trends, 1 on recommendations).

## Review

Review run: in-session reviewer subagent. No high finding, 2 medium, 7 low, 2 suspicions.

- Fixed: the lists of a recommendation differ from its number and nothing said so; old `no_issues` links showed every device; the drawer said "Not reported" where the row said "Unknown"; accounts counted without a name were missing from the list; old links followed while the page is open; a decommissioned device showed a Retry that could not help; an extra step of Back after closing the accounts; the comparison was not in the address; a second read on a cold load.
- Not fixed: the two tiles that open nothing (needs the API).
- Suspicion checked: the pages for patches and configuration policies are listed for the same permission as the recommendations.

## PR

- #15659, https://github.com/LanternOps/breeze/pull/15659, branch `fix/admin-audit-and-advice-pages`, head `720aa57050`, `Refs #14971, #14905`.
- Review summary and `@strix-security review` are posted as comments after the last push.
- Size: about 2,440 changed lines without locale files, so nothing further was added.

## Checks

| Command | Result |
|---|---|
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped (contracts, eslint and `astro check` of web, typecheck of docs) |
| `vitest run src/components/security src/components/devices/pageFilterFieldLabels.test.tsx` (web) | 1366 passed |
| `vitest run src/components/shared` (web) | 1531 passed |
| `vitest run src/lib/__tests__ src/lib/i18n src/locales` (web) | 1859 passed, 1 todo |
| `vitest run contract` (api) | 291 files, 9684 passed, 3 skipped; before the last commit, which only adds type annotations |

### Not verified

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is not checked.
- The rest of the web suite, the API unit suite, the integration shards and Playwright were not run here; they are left to CI. No Playwright spec uses a changed control.
- The new strings in seven languages were not read by a native speaker.
- CI of the PR was not waited for.

An earlier `pnpm pre-pr` failed on two type errors in `AdminAccountsDrawer.tsx`; they are fixed and the run above is after that.

## Changed beside the pages

- `components/devices/pageFilterFieldLabels.test.tsx`: the two new field lists are registered.
- Docs: `features/security.mdx`, `features/user-risk.mdx`.
- Nothing in `apps/api`, `packages/`, `components/shared/**`, `components/layout/**`, `lib/navGates.ts`, `lib/settingsCatalog.ts` or `lib/palettePages.ts`.

## Refused calls

None.
