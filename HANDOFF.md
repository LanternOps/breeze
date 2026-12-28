# Handoff: security posture pages

- PR: #15506, https://github.com/LanternOps/breeze/pull/15506 (branch `fix/security-posture-pages-say-more`, tip `666faa76c5`)
- Size: about 2,950 changed lines without locale files, about 1,400 of them tests. That is above the 2,500 asked for: the last part is fixes for the review findings and their tests.

## Findings

| # | Finding | Result |
|---|---|---|
| 1 | SF1 page header by hand | fixed: all my pages use `PageHeader`, no second link back |
| 2 | SF3 states as code (password policy, user risk) | fixed |
| 3 | SF5 filters, page, tab not in address | fixed: vulnerabilities, trends, recommendations, admin audit, user risk; details of encryption and password policy |
| 4 | SF6 tile numbers do not open their set | fixed where the list has such a filter; admin audit tiles that count accounts, not devices, stay plain |
| 5 | SF7 row does not say whose it is | fixed: recommendations, user risk; admin audit needs the API |
| 6 | SF8 tab strip by hand (/vulnerabilities) | fixed: `OverflowTabs` |
| 7 | recommendations F3 affected devices cannot be opened | needs the API |
| 8 | encryption F2 invented volume | fixed |
| 9 | admin-audit F4 weak passwords stay 0 | fixed: "Passwords older than 180 days", "Not reported" while no device sent an age; also on /security |
| 10 | /security F6 "Updated" moves on failure | fixed |
| 11 | /security F7 only BitLocker and FileVault counted | fixed |
| 12 | /security F8 provider cards plain | fixed |
| 13 | recommendations F4 no message | fixed |
| 14 | recommendations F5 completed reopens | fixed: said on the page and in the message |
| 15 | recommendations F6 critical + high counts all | fixed: open only |
| 16 | recommendations F7 one organization not named | fixed |
| 17 | score F3 part does not lead to its page | fixed; open ports, old systems and the mixed part have no page of their own |
| 18 | user-risk F2 25 of more, not said | fixed: total and pages |
| 19 | user-risk F3 name plain | fixed: Users tab of the organization, or Users page; plain when the person may see neither |
| 20 | /vulnerabilities F2 select all takes closed findings | fixed |
| 21 | admin-audit F5 own device table | needs the API |
| 22 | admin-audit F6 no row action | needs the API (comes with the shared list) |
| 23 | admin-audit F7 shared filters | needs the API; its search box is now the shared one |
| 24 | admin-audit F8 no sorting | needs the API |
| 25 | /security F10 stops at 2,000 | fixed: said |
| 26 | recommendations F8 cannot be acted on | partly fixed: leads to the page of its category; policy and devices need the API |
| 27 | recommendations F9 mixed category | needs the API |
| 28 | score F4 stops at 2,000 | fixed: said |
| 29 | user-risk F4 only rating | left: training assignment is a feature of its own |
| 30 | user-risk F5 no search or filter | fixed |
| 31 | /vulnerabilities F5 own device list in the drawer | left: larger than its label |
| 32 | /vulnerabilities F6 no Connect or Run script | left: goes with 31 |
| 33 | /vulnerabilities F9 organizations affected | needs the API |
| 34 | antivirus F3 colours repeat | fixed |
| 35 | encryption F4 details not in address | fixed |
| 36 | encryption F5 volume state as code | fixed |
| 37 | encryption F6 device in title plain | fixed |
| 38 | encryption F7 rotate dialog by hand | fixed: `Dialog` |
| 39 | encryption F8 Rotate off without a reason | fixed |
| 40 | password-policy F4 English failures | fixed |
| 41 | password-policy F5 details not in address | fixed |
| 42 | password-policy F6 device in title plain | fixed |
| 43 | admin-audit F9 totals change with filters | fixed |
| 44 | /security F11 flagged devices do not say whose | needs the API |
| 45 | score F6 bar and badge disagree | fixed |
| 46 | trends F3 Stable with a falling arrow | fixed |
| 47 | trends F4 dates | fixed, also on /security |
| 48 | user-risk F6 six events, not said | fixed, with Show all |
| 49 | user-risk F7 tiles open nothing | fixed: score bands |
| 50 | /vulnerabilities F10 status as code | fixed |
| 51 | /vulnerabilities F11 message in English | fixed |
| 52 | /vulnerabilities F12 message leads nowhere | fixed |
| 53 | recommendations F11 shared filter bar | left: the three filters keep their look, now in the address |
| 54 | user-risk F8 tiles about the model | fixed: they moved below the list |

"Was fixed already": the part of finding 2 on `/security` itself (#15244).

## Needs the API

- Recommendations: the ids, or a device filter, of the affected devices (7, 26); the mixed vulnerability category split into threats, ports and old systems (27).
- Admin audit: conditions for the shared device query (accounts, issues) and the organization of a row (21 to 24, 5).
- `/security/dashboard`: the organization of a flagged device (44).
- `/vulnerabilities`: the number of organizations of a CVE or software row (33).
- User risk: event descriptions come in English from the server.
- Admin audit: how many accounts have a password age, so that 0 can mean 0 (9). Until then the page shows "Not reported" for 0.

## Checks

On the branch with `main` merged, after the last code change:

- `npx vitest run src/components/security src/components/vulnerabilities DeviceSecurityTab`: 78 files, 1326 passed
- `npx vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales`: 210 files, 3374 passed, 1 todo
- `pnpm pre-pr`: 59 passed, 0 failed, 0 skipped (eslint on the changed files, Node contracts, `astro check` for web and docs)

Seen red first: 13 tests (/vulnerabilities), 7 (/security), 17 (antivirus, password policy, encryption, recovery keys), 23 (score, trends, recommendations, admin audit, user risk), 13 (review fixes). All failed because the behaviour was missing.

## Review

Review run: in-session reviewer subagent. 10 findings, all checked and fixed:

1. A label for a person opened by a link was saved with score 0 and no name.
2. The name led partner staff to a page that does not list the person.
3. Opening or closing a vulnerability drawer read the list again.
4. After a band was chosen, the detail showed somebody outside it.
5. Refresh did not read the open person again.
6. A failed refresh of the encryption card was not said.
7. A failed read of the admin audit tiles, or of the open critical + high count, was not said; Retry now reads both.
8. Label buttons are shown only to people who may label.
9. A search longer than the server takes is cut to its limit.
10. Three behaviours had no test.

The fixes were not reviewed a second time.

## Not verified

- Nothing in a browser; no layout measured at 390, 1024 and 1280 px.
- No Playwright spec was run. The test ids that the specs and page objects use are unchanged, so none was edited.
- The whole web suite and the API suites: left to CI. No API typecheck was needed or run.
- Translations were written with care but not read by a native speaker.

## Look at in a browser

- `/security`: an organization with Linux devices with LUKS (encryption card); fail one read, then Refresh ("Updated" stays).
- `/security/encryption`: a device that sends no volumes (no invented volume); a BitLocker device, Rotate with and without the permission, at 390 px (dialog).
- `/security/password-policy`: open details, reload, Back.
- `/security/antivirus`: five or more providers (colours, links).
- `/security/score`: a part between 80 and 89 (amber bar and badge). `/security/trends`: a stable trend.
- `/security/recommendations`: all organizations, one affected; Mark complete, then reopen.
- `/security/admin-audit`: a filter set (tiles do not move); no password age ("Not reported").
- `/security/user-risk`: more than 25 people, a band, a search, page 2, a link opened again; at 390 px the search beside the score filter.
- `/vulnerabilities`: a CVE with open, accepted and patched findings (Select all), Remediate, then the link in the message.
- Also changed through shared parts: header of Firewall, Scans, Threats and Detection rules; Security tab of a device (recovery keys).

## Decisions for the owner

- "Critical + high" now means open ones, counted from the list with a second read.
- An address key per filter (`#q=…&band=…&page=…`); a change of a filter adds no history entry.
- Generated `apps/api/src/data/docsIndex.json` was not regenerated, because the brief allows no change in `apps/api`. To do it: `npx tsx scripts/build-docs-index.ts` (14 lines).
- The size is above the limit (see top).

## Refused calls

None on GitHub. Commands: none refused.

## Release note

Security pages: tiles, providers, score parts and people open what they count; User Risk can be searched, filtered and paged; the encryption card counts LUKS devices; recommendations say that a completed one opens again when a later reading still shows the problem.

## Round 2

Branch tip `ad3bd976f5`, `main` merged (one conflict, in the list `no-fixed-inset-overlay.txt`: both sides had taken entries out, so all of them are out).

| # | Point | Result |
|---|---|---|
| 1 | ids of `#user=` | fixed: only two UUIDs name a person, both encoded in every path; another form opens the list as if it named nobody. Same treatment: `details=` on encryption and password policy (UUID only), and the open record of `/vulnerabilities` (CVE or `sw:`/`os:` key only) |
| 2 | drawers of `/vulnerabilities` | fixed: `key` from the selection, and only the last read's answer is shown, also for the findings of one device in the software drawer |
| 3 | 2,000 devices sentence | fixed in 8 languages and in the comment: score and recommendations |
| 4 | Back and details | fixed: `usePageHistory()` on the six pages; closing steps back when the page added the entry, once also when closed twice; details opened by a link are closed in place |
| 5 | unknown filter values | fixed on admin audit, recommendations and `/vulnerabilities` (there also days above 365 and a search above 200 characters, which is cut) |
| 6 | devices reviewed | fixed: the devices that reported |
| 7 | user-risk.mdx | fixed |
| 8 | password age | left as asked, see "Needs the API" |

Notes:

- Point 1: "no request for a person" is read as "none for what the address names". The first person of the list still opens by itself, as without an address.
- Seen red first: 28 tests with the sources of round 1. The test "step back once when they are closed twice" was written after the fix and seen red with the guard taken out.
- One test of round 1 (search in User Risk) failed now and then on a busy machine: it typed in the same moment as the box appeared. It and its neighbours now wait until the page has read the person; 16 runs, 8 at a time, all passed.
- No second reviewer was run for round 2.
- Still not verified: a browser, Playwright, the whole web and API suites (CI). Look at: `/security/encryption`, open details, close, Back (leaves the page); tick rows, open details, Back (ticks stay).

Checks of round 2, after the merge:

- `npx vitest run src/components/security src/components/vulnerabilities DeviceSecurityTab`: 80 files, 1360 passed
- `npx vitest run src/components/shared src/lib/__tests__ src/lib/i18n src/locales`: 210 files, 3377 passed, 1 todo
- `pnpm pre-pr`: 59 passed, 0 failed, 0 skipped (eslint on the changed files, Node contracts, `astro check` for web and docs)

`main` got one more commit after the last push. It merges without a conflict and changes none of these pages, so it was not merged.
