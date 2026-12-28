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

## Round 2

| # | point | result | where, and which test |
|---|-------|--------|-----------------------|
| 1 | Run script can go to other devices than the ticked ones | fixed in the shared list | `DeviceListView.tsx`, `resolveMatching`: when rows were ticked or unticked meanwhile, the devices are resolved again; after Clear nothing opens. `DeviceListView.matching.test.tsx`, "rows ticked or unticked while the devices are being resolved" (3) |
| 2 | Training for somebody of another organization | fixed | `UserRiskPage.tsx`, `otherOrganization`: the question always names the organization; page and question say when it is not the chosen one. `UserRiskPage.test.tsx`, "names the organization of a person who is not in the chosen one…" and two more |
| 3 | A late answer | fixed | `UserRiskPage.tsx`, `assignTraining`, `refreshNow`: the question stays open while it is sent, and the list is read with the filter of now; the same for the two labels. "stays open while it is sent, and then reads the list with the filter of now", "is not held by the list being read again…" |
| 4 | Old links change their meaning | fixed | `AdminAuditPage.tsx`, `adoptFormerLink`: an issue opens the accounts drawer with the operating system and the search of the link; the page says what the list cannot apply (a search in account names, "no issues") and links to the nearest view. `AdminAuditPage.test.tsx`, three tests on old links |
| 5 | The accounts drawer | fixed | `AdminAccountsDrawer.tsx`: reads on until there are rows or the end, says "x of y devices read", Read more; rows of another choice never stay; issue, search, operating system and how far it read are in the address. "reads on past devices without administrators…", "adds the accounts of the next devices…", "keeps its search in the address", "of another issue do not stay…" |
| 6 | Unknown is shown as 0 | holds, needs the API | the row gets the number 0 from the device list, the same as for a device that reported none, so the page cannot tell them apart. The drawer is right |
| 7 | Training for a switched-off user | in part, rest needs the API | neither the list nor the detail says whether an account is active. After a refusal the page says why and offers the training to that person no more. "says why a switched-off person cannot get the training…" |
| 8 | Weakened check with several chips | fixed | `securityListScope.test.tsx`: more than one status chip is asked of every page again; only Admin audit, which has one, is marked so |
| – | Missing test: late comparison answer on Trends | the page was right already | `TrendsPage.test.tsx`, "drops the late answer of the comparison once one organization is chosen"; it passed without a change |

Seen red before the change: 2 for point 1, 5 for points 2, 3 and 7, 12 on admin audit (points 4 and 5). Because the address key of the drawer is new, the three reading tests of point 5 were also run with the former key: red because of the empty page, the missing count and the old rows.

The address key of the accounts drawer is now `accounts` (with `accountq`, `accountos`, `accountpage`), so that `issue` always means a link from the former page.

Changed for all pages with the shared list: point 1 only. #15610 and #15658 change the same file; a merge is to be expected in `resolveMatching` and at the start of `toolbar`.

## Needs the API

- **Recommendations, number to devices (F3):** the ids of the counted devices, or a device list filter for "affected by recommendation X". The number comes from the last score; the lists show the present reports and use simpler conditions (antivirus counts old definitions, patches count important ones too).
- **Recommendations, mixed category (F9):** one recommendation and one number per cause: active threats, risky open ports, old operating systems. Open ports and old operating systems have no device list to link to.
- **Admin audit:** device list filters for an administrator issue, for account names in the search, and "is empty" for the number of administrators. Until then the tiles "With Issues" and "Number of admins unknown" open nothing.
- **Admin audit, an empty report:** the device list gives 0 administrators for a report `{}`; the audit reads it as not reported. The list should give no number there, so that the row, the sort, the filter and the tile agree (`securityStatusValues.ts`, `accountSummary`).
- **User risk, a switched-off account:** whether the account is active, in the list and in the detail, so that the training is not offered at all.
- **Overview, flagged devices:** the organization in the answer itself would save the extra read.

## Decisions for the owner

1. **Old `#issue=no_issues` links** hold the list, say why, and offer the list without that condition. Recommendation: keep.
2. **Assign training** always uses the server's default module and sends no reason. Breeze sends the person no message, and the question says so. Recommendation: keep it simple; add a module choice only once there is a list of modules.
3. **Comparing organizations** takes one organization at a time and only its overall line. Recommendation: see whether people ask for more before building a table of all organizations.
4. **More actions on a risky user** (reset MFA, suspend) are not offered here; the name leads to where the user is managed. Recommendation: keep them on that page only.

5. **Closed accounts drawer after an old link:** the device list behind it keeps the operating system of the link and not its search, because a search for an account name finds no device. Recommendation: keep.
6. **The documentation index of the AI tools** (`apps/api/src/data/docsIndex.json`) is generated from the docs and was not built again, because `apps/api` was not to be changed. Recommendation: build it with the next docs change.

## Release note

Security: the admin audit is now a full device list with an Administrators column, recommendations link to the devices and policies they are about, training can be assigned to a risky user from User Risk, and the score and trends pages say whose figures they show, with a comparison of one organization on Trends. An action on all matching devices now always goes to the devices that are ticked when you confirm it.

## To look at in a browser

| Page | State that shows the change |
|------|------|
| /security/admin-audit | devices with, without and with an unknown number of administrators; open Administrators in a row; press Total Admins, then Back; at 390, 1024 and 1280 px |
| /security/admin-audit#os=linux | an old link: the shared filter shows Linux |
| /security/admin-audit#issue=stale_account&os=windows&q=NAME | the accounts drawer with all three filters; its three controls at 390 px |
| /security/admin-audit#os=windows&q=NAME and #issue=no_issues | the remark above the list, and its link |
| /security/admin-audit, Total Admins | more than 100 devices: "x of y devices read" and Read more |
| any device list | all matching, untick one, Run script, and change the ticks before the question opens |
| /security/user-risk | one organization chosen, a link to a person of another; the question for the training |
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

Round 1. Review run: in-session reviewer subagent. No high finding, 2 medium, 7 low, 2 suspicions.

- Fixed: the lists of a recommendation differ from its number and nothing said so; old `no_issues` links showed every device; the drawer said "Not reported" where the row said "Unknown"; accounts counted without a name were missing from the list; old links followed while the page is open; a decommissioned device showed a Retry that could not help; an extra step of Back after closing the accounts; the comparison was not in the address; a second read on a cold load.
- Not fixed: the two tiles that open nothing (needs the API).
- Suspicion checked: the pages for patches and configuration policies are listed for the same permission as the recommendations.

## PR

- #15659, https://github.com/LanternOps/breeze/pull/15659, branch `fix/admin-audit-and-advice-pages`, head `592b1b305e`, `Refs #14971, #14905`.
- Review summary and `@strix-security review` are posted as comments after the last push.
- Size: round 2 took the PR over 2,500 changed lines without locale files; nothing beside its eight points was added.

## Checks

| Command | Result |
|---|---|
| `pnpm pre-pr` | 61 passed, 0 failed, 0 skipped (contracts, eslint and `astro check` of web, typecheck of docs) |
| `vitest run src/components/devices` (web) | 6923 passed, with `pageFilterFieldLabels.test.tsx` |
| `vitest run src/components/security src/lib/__tests__ src/lib/i18n src/locales src/components/devices/pageFilterFieldLabels.test.tsx` (web) | 3238 passed, 1 todo |
| the 16 other web test files that select all matching devices (shared list, patches, software, remote, partner) | 643 passed; before the last merge of `main` |

On an earlier state of the PR, not run again in round 2: `src/components/shared` (web) 1531 passed, API contract tests 9684 passed, 3 skipped.

### Not verified

- Nothing was looked at in a browser, so the layout at 390, 1024 and 1280 px is not checked.
- The rest of the web suite, the API unit suite, the integration shards and Playwright were not run here; they are left to CI. No Playwright spec uses a changed control.
- The new strings in seven languages were not read by a native speaker.
- CI of the PR was not waited for.

## Changed beside the pages

- `components/devices/pageFilterFieldLabels.test.tsx`: the two new field lists are registered.
- `components/devices/list/DeviceListView.tsx`: round 2, point 1.
- Docs: `features/security.mdx`, `features/user-risk.mdx`.
- Nothing in `apps/api`, `packages/`, `components/shared/**`, `components/layout/**`, `lib/navGates.ts`, `lib/settingsCatalog.ts` or `lib/palettePages.ts`.

## Refused calls

None.
