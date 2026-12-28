# Handoff: organization and site pages

PR: #15507, https://github.com/LanternOps/breeze/pull/15507 (branch `fix/organization-pages-say-more`, tip `59c24c44a4`, `main` merged in). Round 2 is at the end and replaces what it corrects above.

## Findings

| # | Page | Finding | State | Note |
|---|---|---|---|---|
| 1 | `/organizations/[id]` | F4 critical alerts link | was fixed already | the link is `/alerts?orgId=…`; the alerts page switches the organization and keeps the filter |
| 2 | `/organizations/[id]` | F10 contract choice stops at 100 | was fixed already | the form shows `form.contractsCut` with the total |
| 3 | `/organizations/[id]` | F16 names as plain text | was fixed already | `ContactName`, `UserLink`, `auditResourceLink` |
| 4 | `/organizations` | F7 switcher after merge and import | was fixed already | `refreshSwitcherAfterMerge`, `refreshOrgs` |
| 5 | `/organizations` | F15 numbers in a row | was fixed already | `renderCount` links them |
| 6 | `/organizations` | F16 integrations in a row | was fixed already | badges are links and say the reason |
| 7 | `/organizations` | F18 import drops rows silently | was fixed already | the import names the rows left out (`leftOut`) |
| 8 | `/settings/sites/[id]` | F10 leaving with unsaved Details | was fixed already | `useUnsavedGuard` |
| 9 | `/settings/sites` | F2 Delete with removed devices | was fixed already | Delete is off with the reason |
| 10 | `/settings/sites` | F5 names in a row | was fixed already | `EntityLink` |
| 11 | `/organizations/[id]` | F6 currencies summed | was fixed already | totals by currency |
| 12 | `/organizations/[id]` | F17 custom fields, printers, backups | fixed | three links on Overview, each with the permission of its page |
| 13 | `/organizations` | F9 table names in merge preview | fixed | 16 named groups; the server's own warnings still hold names, see "Needs the API" |
| 14 | `/settings/sites` | F8 handwritten table | fixed | shared `ObjectList` |
| 15 | `/organizations/[id]` | F28 "org" wording | fixed | English only; the other languages were right |
| 16 | `/organizations` | F17 organization and account | fixed | |
| 17 | `/organizations` | F19 header | fixed | `PageHeader` |
| 18 | `/settings/sites/[id]` | F2 device group name | was fixed already | link in `SiteAppliedPoliciesList` |
| 19 | `/settings/sites/[id]` | F8 "Saved at" | was fixed already | shared `formatTime` uses the person's language |
| 20 | `/settings/sites/[id]` | F9 disabled form without a reason | fixed | a note above the form |
| 21 | `/settings/sites/[id]` | F11 policy messages, Priority | was fixed already | own messages and a hint |
| 22 | `/settings/sites` | F9 header | fixed | `PageHeader` |
| 23 | `/organizations/[id]` | F20 contacts and documents tables | left | larger than its label: contacts have selection, portal access and server pages |
| 24 | `/organizations` | F5 Archived number | fixed | counts all that were read, also during a search; `+` past the limit |
| 25 | `/organizations` | F13 `ObjectList` | left | larger than its label: lenses, manual order by dragging |
| 26 | `/settings/sites/[id]` | F7 links without a number | needs the API | |
| 27 | `/organizations` | F12 search lost on reload | fixed | search and sorting in the address |
| 28 | `/organizations` | F14 filters that combine | left | belongs with 25 |
| 29 | `/organizations/[id]` | F9 search contacts | needs the API | |
| 30 | `/organizations/[id]` | F14 Tickets | fixed in part | search and pages, all tickets reachable; other filters are left |
| 31 | `/organizations/[id]` | F19 choices lost on reload | fixed in part | Tickets, Contacts, Documents, Activity; the filters on Billing are left |
| 32 | `/settings/sites` | F7 search lost on reload | fixed | |
| 33 | `/settings/sites` | F6 search too narrow | fixed | address, contact, e-mail, phone; always shown |
| 34 | `/organizations/[id]` | F5 "Customer since" | was fixed already | "Added on …" |
| 35 | `/organizations/[id]` | F18 number of sites | was fixed already | link to the tab |
| 36 | `/organizations/[id]` | F23 second title | fixed | |
| 37 | `/settings/sites/[id]` | F4 no Delete | fixed | |
| 38 | `/settings/sites/[id]` | F5 contact on Overview | was fixed already | `mailto:` and `tel:` |

## Needs the API

- Numbers for tickets, network monitoring, printers, baselines, changes and software in the site summary (26).
- A search in the contacts list (29).
- An exact total of archived organizations past the read limit (24).
- The merge warnings are English sentences with table names (13).

## Where to look in a browser

- `/organizations`: type a search, choose a sorting, reload. Open Merge on an organization with devices and tickets.
- `/organizations` with the Archived filter: the number during a search.
- `/settings/sites` at 390, 1024 and 1280 px: search by street or phone, sort by devices, open the menu of a site with devices.
- `/organizations/[id]#sites`: the same list inside the record, then change the tab and come back.
- `/organizations/[id]#tickets` with more than 50 tickets: pages, search, reload.
- `/organizations/[id]#contacts`: choose a site and a role, reload; open and close caller verification.
- `/organizations/[id]#activity`: no second title; filter, next page, reload.
- `/organizations/[id]`: the links to printers, backups and custom fields while another organization is selected.
- `/settings/sites/[id]`: Delete Site for a site with devices, with removed devices only, and with none. Details as a person who may only read.

## Checks

On the final commit, after `main` was merged:

- Named web suites (shared, `lib/__tests__`, i18n, locales, organizations, sites, audit, settings, address hook, org helpers): 560 files, 9051 passed, 1 todo.
- `pnpm pre-pr`: exit 0, 59 checks passed (ESLint web, `astro check` web, docs check, script contracts).
- An earlier full run had 2 failures, both the reviewed count of words that are equal in French and English ("contacts"). The count was raised by one with the reason.

Seen red first:

- `/organizations`: 18 failed, 307 passed.
- Sites list and page: 39 failed, 4 passed. This number is large because the new test ids do not exist on the old list; the search by address, contact and phone and the address keys are the behaviour.
- Site record: 6 failed, 29 passed.
- Organization record: 14 failed, 291 passed, and the test file of the new hook could not load.
- Review fixes: 6 failed, 130 passed.

## Review

Review run: in-session reviewer subagent. Nine findings: eight fixed, one kept on purpose (a click on a site's row no longer opens it). A test for new kinds of data in the merge preview came in round 2. The summary is a comment on the PR.

## Refused calls

None.

## Not verified

- No browser look, so no layout was measured.
- Playwright was not run. Adapted: `e2e-tests/pages/SitesPage.ts`, `tests/organization-record.spec.ts`, `tests/organizations-board.spec.ts`, `tests/sites-reachability.spec.ts`.
- The rest of the web suite and all API and integration suites are left to CI. No API or shared package file changed, so the contract tests were not run.
- Translations were not read by native speakers.

## Decisions for the owner

- A click anywhere on a site's row no longer opens the site; the name and Open do, as in every shared list. Is that right for Sites?
- The tickets of an organization come 50 at a time, before it was 100 at once.
- The activity tab adds a step to Back for each filter or page, as the audit page does. The other tabs do not.

## Release note

Organization and site pages: the Sites list can be sorted, paged and searched by address or contact. An organization's Tickets tab has a search and pages. Searches and filters stay after a reload. A site can be deleted from its own page.

## Round 2

An independent review read `e6ba811b1d`. All five points are fixed, on the same branch and PR.

| # | Point | What it does now |
|---|---|---|
| 1 | Merge preview | Heading "Records of this organization". Each group says how many records move, stay with the old organization or are permanently deleted, for example "Devices: 20 will move; 6 will be permanently deleted". The moving parts add up to the total of the server. Records that move but collide with one of the surviving organization are named as a part of the moving number ("2 of them will not be kept"), because the server counts them in its total. |
| 2 | Activity, a page past the end | A late answer is dropped after the tab or page was left, also when Back already shows another address while this page is still on screen. |
| 3 | Ticket search | The box takes 200 characters. A longer value in the address is cut before the request, and the box shows what was searched. `SearchBox` has a new optional `maxLength`. |
| 4 | Sites without `sites:write` | The test looks at the menu button. The same test runs with the permission and opens the menu: Edit and Delete. |
| 5 | Groups of the merge preview | New groups "Manual assets and checkouts" and "Custom fields, variables and saved filters". A test reads the merge registry as text and fails when a table falls into "Other records" and is not in the list of twelve accepted ones. |

One file outside the web app changed: `.github/scripts/classify-pr-paths.sh`. The test of point 5 reads a file of the API, and the repository's own check asks for a rule that runs the web tests when that file changes. The merge paragraph in the docs (`reference/organizations-and-sites.mdx`) says the new wording.

### Seen red first

- Points 1, 2, 3 and 5: 20 failed, 86 passed, in five test files.
- Point 4: a fault in a test, so there was no fault in the page to see red. With the permission given to the case without it, the test fails, on the Add button and, with that line taken out, on the menu button.
- The registry test was already green for the tables of today. With a made-up table added to the registry it fails and names it. The registry was put back.

### Checks

On `77130c3bb9`, with `main` merged:

- Named web suites: 566 files, 9175 passed, 1 todo.
- `pnpm pre-pr`: exit 0, 59 checks passed.
- An earlier `pnpm pre-pr` failed on `ci-area-gating.test.mjs`, which asked for the CI rule above. With the rule it passes (241 tests).

`main` moved once more after that. The last merge brought six files (agent guides, the PR template, API tests) and nothing these checks read, so they were not run again on the tip.

### Not verified

- Browser, Playwright, and the other suites, as in round 1. No Playwright file uses the changed texts.
- The new translations were not read by native speakers.
- The registry test reads the core registry. Tables that extensions add at run time are not in it; they show as "Other records" unless a rule fits their name.

### Left

- A site that holds only Quick Support devices: needs the API.
- Ctrl-click on Printers, Backups and Custom fields.

### Refused calls

None.
