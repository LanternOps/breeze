# Handoff: dashboard, analytics, audit trail and log search

- PR: #15512, https://github.com/LanternOps/breeze/pull/15512
- Branch: `fix/dashboard-and-log-pages-say-more`, to `main`, `Refs #14998, #14905`. Not merged, no issue closed.
- Answers asked: none. The open choices are under "Decisions for the owner".

## Findings

| # | Page | Finding | Outcome |
|---|---|---|---|
| 1 | `/analytics` | Alert counts ignore the date range | fixed: the alert card and the tiles say "as of now" |
| 2 | `/analytics` | "Network Throughput" is only incoming | fixed: the name says so. Outgoing traffic needs the API |
| 3 | `/analytics` | Query builder leaves offline devices out | fixed: always said, with the number of online devices |
| 4 | `/audit` | The whole page is replaced by a spinner | fixed |
| 5 | `/` | Offline devices without display name, time and order | fixed |
| 6 | `/logs` | Saving a search gives no message | fixed |
| 7 | all | A row does not say whose it is | fixed for log lines and offline devices; alerts, storage list and SLA picker had it already; audit entries and recent activity need the API |
| 8 | `/` | Alerts and offline devices have no actions | fixed |
| 9 | `/logs` | A saved search hides the form | fixed: it fills the form |
| 10 | several | State lost on a reload | fixed for `/analytics` and `/logs`; `/devices/posture`, `/partner` and `/reports` left, they are not pages of this PR |
| 11 | `/analytics` | Tabs by hand | fixed |
| 12 | `/audit` | Details window by hand | fixed |
| 13 | `/` | Recent activity leaves kinds of action out | fixed: it says so |
| 14 | `/` | "Updated just now" follows the device numbers only | fixed: it follows the oldest figures |
| 15 | `/logs` | Name asked in a browser window | fixed |
| 16 | `/logs` | Previous / Next | fixed: Load more |
| 17 | `/audit` | Numbered pages | fixed: Load more |
| 18 | `/` | Four numbers open no list | fixed for unrated patches (a link beside the number, because the number counts a patch once for each device); the other three need the API |
| 19 | `/logs` | Cannot narrow to device, site or category | fixed |

## Needs the API

- 2: the metrics answer has no outgoing network traffic.
- 7: an audit entry in the lists of `/audit` and Recent activity does not hold its organization.
- 18: no list reproduces the devices at risk, the devices with a known exploited vulnerability (only the CVEs can be listed) or the container images not checked.

## Look at these in a browser

- `/analytics`: choose 7 days, reload; press Capacity Planning and go to page 2, reload. Read the notes at the tiles and at the alert card. Open the query builder.
- `/audit`: Load more twice, reload (the same number of lines); choose a filter and watch the table while it loads; open the details of a line.
- `/` with all organizations and at least one offline device and one open alert: names, times and organizations of the offline devices, the menus of both, the line under Recent activity, the hover text of the page's age, and the unrated patches link.
- `/logs` with all organizations: choose a saved search and change one field; narrow to a device, a site and a category; copy the address into a new tab; Load more; Save Query with one organization and with all.
- All of them at 390, 1024 and 1280 px. The filter rows of `/logs` are the most crowded.

## Review

One reviewer subagent read the diff. It found one important fault, a late answer on `/audit` that wrote into the address of the next page, and several small ones. The confirmed ones are fixed with a test that was red first, except that opening an offline device's menu no longer reads the whole page again, which has no test. Not changed: ticking a filter in `/logs` also sends the text typed so far (as before); the late-answer test of `/analytics` delays one read, not each. The summary is a comment on the PR.

## Checks

On the branch tip, with `main` merged:

| Command | Result |
|---|---|
| `npx vitest run` over `components/{dashboard,analytics,audit,logs,shared}`, `lib/__tests__`, `lib/i18n`, `locales`, `hooks` (in `apps/web`) | 283 files, 4303 passed, 1 todo |
| `astro check` | 0 errors, 0 warnings |

After the last code change, one merge of `main` earlier:

| Command | Result |
|---|---|
| `pnpm pre-pr` | 58 passed, 0 failed, 0 skipped |
| `npx eslint src` (in `apps/web`) | no errors |
| `npx vitest run src/routes/analytics.test.ts` (in `apps/api`; it reads the query builder's source) | 75 passed |

Seen red first, each for the missing behaviour: `/analytics` 13, `/audit` 9, `/logs` 15, `/` 10 tests, and 6 after the review. The unrated patches link got its test together with the code: that one was never red for the missing link.

Guards that failed on the way and were corrected: two baselines had to lose a file that is now clean (hand-written tab strip, hand-made overlay), one label baseline lost its entry, and the count of words equal to English went up by one for es-419 and pt-BR ("Hardware").

## Not verified

- Nothing was looked at in a browser. The layout was judged from the code.
- Playwright was not run. No spec uses a control that changed.
- The whole API suite, the whole web suite and the integration suites are left to CI.
- The docs were searched for the changed controls; no text needed a change.

## Refused calls

None. `gh issue` and `gh pr` were not used.

## Decisions for the owner

- The age on the dashboard is that of the oldest figures. Security, patches and vulnerabilities are read every fifth minute, so it often says a few minutes. The other choice is to show two ages.
- `/logs`: the category Security is offered only to a person who may read security logs. A link or saved search that holds it says that they are not included.
- `/logs`: a change of organization drops the chosen devices and sites and keeps the other filters.
- `/audit`: a reload restores at most 20 reads of 25 lines.
- `/logs`: the total of a large search stays an estimate, and the footer then gives only the number shown.

## For the orchestrator

- One private note for the orchestrator. File to look at: `apps/api/src/routes/logs.ts`.

## Release note

The dashboard, Analytics, the audit trail and the log search say more about what they show: offline devices have their name, organization and last contact, alerts and devices can be acted on from the dashboard, log searches can be narrowed to devices, sites and categories, and a reload keeps ranges, filters and loaded lines.

## Round 2

Ten points of an independent review of `8b5346c587`, fixed on the same branch and PR. All of them held. `main` was merged first. Where this part differs from the parts above, this one is right.

| # | Point | Outcome | Seen red first |
|---|---|---|---|
| 1 | `/logs`: a saved search shows the times of the search before | fixed: the fields take the end from the answer, and the start is always the chosen length before it, also while the answer is awaited | 4 tests: the fields, Custom, another End, before the answer (24 hours in place of 168) |
| 2 | `/audit`: Load more over a list that grows at the top | fixed: from read 2 on `to` is the first line's time plus 1 ms, or the person's earlier end; "there is more" comes from a full read | a) 73 of 75 lines; b) 30 lines in place of 50, with newer ones at the bottom |
| 3 | `/audit`: reload of a long text search | fixed: three reads at most with text (20 without), each shown as it comes | 1 test: nothing on screen after the first read |
| 4 | `/logs`: the switch in the header drops the filters | fixed: registered with `keepHashAcrossOrgSwitch`, without `device` and `site`; a saved search stays chosen | 2 tests through the real `applyOrgSwitch`; only the router is a stand-in |
| 5 | `/logs`: the order of a saved search is lost | fixed: carried along, also in the address (`sort=`) and when saved; the page names it and has "Show newest first" | 2 tests |
| 6 | `/logs`: devices or sites of another organization | fixed: the page says how many of the chosen ones are not there. Nothing is said when the lists could not be read | 2 tests: a link and a saved search |
| 7 | `/logs`: security logs left out without a category | fixed: the note stands in both cases | the present test, made longer |
| 8 | `/`: the row stays after maintenance was set | fixed: read again when the device goes into maintenance or is removed. Opening the menu alone does not do it | 1 test, for maintenance; the removed device has none |
| 9 | Device picker with English text in the code | fixed: all of its texts, 8 languages | 1 test, in German |
| 10 | Unrated patches link: test never red | shown: with `critical` in place of `unrated` in the link the test fails, and passes again with the right filter. No code changed | yes, by that change |

Two more tests guard what must stay and passed from the start: an earlier end that the person chose is kept (point 2), and nothing is called missing when the lists could not be read (point 6).

### Tests that changed

- `AuditLogViewer.loadMore.test.tsx`: the test with two new lines and one press is replaced by the two for point 2.
- `AuditLogViewer.hash.test.tsx`: its made-up answers held one line while more were announced. They are full reads now, because "there is more" comes from that.
- `DeviceTargetSelector.test.tsx`: it replaced the translations by their keys. It uses the real ones now, because the picker inside it has its texts there.

### Checks

On the branch tip, with `main` merged (one later commit of `main` changes only Rust lock and audit files of two desktop apps and is not in):

| Command | Result |
|---|---|
| `npx vitest run` over `components/{dashboard,analytics,audit,logs,filters,shared}`, `lib/__tests__`, `lib/i18n`, `locales`, `hooks` (in `apps/web`) | 300 files, 4643 passed, 1 todo, 2 failed: old assertions of `DeviceTargetSelector.test.tsx` that expected translation keys. Corrected in the last commit; then `components/filters` alone: 17 files, 327 passed |
| `npx vitest run` over the folders of the other pages that use the device picker | 309 files, 5564 passed |
| `npx eslint src` (in `apps/web`) | no errors |
| `pnpm pre-pr`, with `astro check` for the web app in it | 58 passed, 0 failed, 0 skipped |

### Not verified

- Nothing was looked at in a browser, and Playwright was not run.
- The whole API and web suites and the integration suites are left to CI.

### Refused calls

None.

### Worth knowing

- When the number of audit entries is an exact multiple of 25, Load more shows once more and then goes away.
- The text that the device picker shows for a failed read is the server's, or a short English one from `hooks/useDeviceOptions.ts` when the server gives none. That hook was not on the list and is unchanged.
- "Not in this organization or were removed" is one sentence, because the answer of the API does not tell the two apart.
- The note about missing devices stands only while the page may read the list; for sites that needs the permission to read sites.
- The count mode of a saved search is not carried into a custom one: that one always counts by estimate and says so.

