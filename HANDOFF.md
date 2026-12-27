# Handoff: alert pages say more

- Pull request: 15477, https://github.com/LanternOps/breeze/pull/15477
- Branch: `fix/alert-pages-say-more`, `Refs #14958, #14905`
- Size: about 2,750 changed lines without locale files (about a third of them tests). I stopped adding there.

## Findings

| # | Finding | Result |
|---|---|---|
| 1 | Drawer: whose alert | fixed: names the site as well |
| 2 | Delivery lists replaced by "Loading" | fixed |
| 3 | Channel without address or key | fixed: the form says what is missing |
| 4 | Save disabled without a word | fixed: names what is missing |
| 5 | Rule shows only how many sites | fixed: names them |
| 6 | Preview names a channel by id | fixed |
| 7 | Monitor name and "New monitor" are buttons | fixed: links |
| 8 | Owner of a legacy rule | fixed |
| 9 | Device and source policy no links | fixed |
| 10 | Episode does not link to its alert | fixed |
| 11 | Detach runs at once | fixed: asks, names the policy |
| 12 | "Test on a device" while Activity is open | fixed |
| 13 | Owner badge | fixed |
| 14 | Ticket from the row | fixed: entry of the row menu |
| 15 | Resolve asks differently | fixed: always asks. A note for several alerts at once needs the API |
| 16 | Record lacks notifications and related alerts | fixed |
| 17 | Only 50 groups | needs the API |
| 18 | A group has no link | fixed: `#group=<id>`, also for a group older than the 50 |
| 19 | Groups cannot be filtered or searched | left: with only 50 groups in the answer a search on the page would mislead; belongs with 17 |
| 20 | Alerts of a group carry no actions | fixed |
| 21 | Recorded answer is lost on reload | needs the API |
| 22 | Open record and channel filters not in the URL | fixed |
| 23 | "Deployed to 3 policies" | fixed: a dialog names and links them, and says how many are not listed |
| 24 | Attach from the list | partly fixed: one monitor from its row menu. A selection is left |
| 25 | Recommended monitors use a picker of their own | left: that picker saves several monitors in one write, the dialog takes one monitor |
| 26 | Heading of the delivery page | fixed |
| 27 | Drawer written by hand | fixed: shared `Drawer` |
| 28 | Layout and colours of its own | fixed: colours of the alert list. The groups are still cards |
| 29 | Analysis text in English | needs the API |
| 30 | Groups called "incidents" | fixed in all 8 locales and in the docs |
| 31 | Raw severities in a rule | fixed |
| 32 | Badge for "all organizations" | fixed: `ScopeBadge` |
| 33 | Channel panels by hand | fixed: `Drawer`, `ConfirmDialog` |
| 34 | No message after one switch or delete | fixed |
| 35 | Target of a legacy rule | fixed |
| 36 | Heading and view switch by hand | fixed |
| 37 | "Convert everything" confirmed in a panel | fixed: `ConfirmDialog` |
| 38 | Kind disabled without a reason | fixed |
| 39 | Suggested policy name | fixed |
| 40 | Heading "Edit monitor" | fixed: the monitor's name, shared tabs |
| 41 | Drawer: rule, users, monitor name | partly fixed: the monitor link says its name. Users and rules without a monitor are left: there is no page of their own to link to |
| 42 | Record: the same | the same as 41 |
| 43 | Tiles are not links | left: there is no filter yet that a link could open (19) |
| 44 | Channels and escalation policies in a rule | fixed: links |
| 45 | Rules and escalation policies have no search | left |
| 46 | Opened alert not in the URL | fixed: beside the filter |
| 47 | Verdict and organization filters | needs the API |
| 48 | "Back to alerts" loses the filter | fixed: kept for the tab and the organization |
| 49 | Record layout | left: larger than its label |

## Needs the API

- 15: `POST /alerts/bulk` takes no note for a resolve.
- 17: paging and a total for `GET /alerts/correlations`; 19 and 43 follow from it.
- 21: the recorded grouping feedback in the answer of the groups.
- 29: codes instead of English sentences in the analysis.
- 47: a filter for each AI verdict, and one for the organization of the alert itself.

## Look at in a browser

| Page | State |
|---|---|
| `/alerts`, all organizations | open a row: drawer with organization and site, address with the id; row menu "Create ticket"; select one alert and then two, "Resolve"; at 390 px the drawer title and footer |
| `/alerts/[id]` | an alert with a failed notification and one with related alerts; one raised by a monitor; come from a filtered list and press "Back to alerts" |
| `/alerts/correlations` | press "Alert group: …" on a row of the list; open and close groups; menu of an alert in a group at 390 px; a link to a group that is gone; dark theme |
| `/alerts/delivery` | test a channel while a search is typed; create a Slack channel without an address; a rule with sites; press a channel in a rule; type and press Escape |
| `/alerts/monitors` | "Deployed to …"; switch one monitor on and off; row menu "Attach to configuration policy"; legacy rules; "Convert everything" |
| `/alerts/monitors/[id]` | "Test on a device" while Activity is open; detach; heading at 1024 px |

## Review

Review run: in-session reviewer subagent. No high finding, four medium, two low, all six fixed, each with a test: a linked older group vanished on refresh; Back threw away a changed channel form opened from a rule; a channel whose change was taken back still asked to discard; the suggested policy name could not be cleared and survived closing; a related alert's title could say "Unknown Device"; "Create ticket from RCA" was offered without the permission for tickets.

## Checks

| Check | Result |
|---|---|
| `src/components/alerts` | 75 files, 796 tests passed |
| `src/components/monitoring` | 56 files, 813 tests passed |
| `src/components/shared` | 101 files, 1498 tests passed |
| `src/lib/__tests__`, `src/lib/i18n`, `src/locales` | 107 files, 1855 tests passed, 1 todo |
| `DeviceGroupsPage` and `ConfigPolicyDetailPage` tests (use the changed dialog) | 20 files, 308 tests passed |
| `pnpm pre-pr` (ESLint on the changed files, `astro check` for web and docs, script contracts) | 59 passed, 0 failed, 0 skipped |

All on the last commit, after merging `main`.

Seen red first: every new test except those listed under "Not verified".

Docs: `features/ml-insights.mdx` changed for the new names. No other page names a control that was renamed.

Refused calls: none.

## Not verified

- Nothing was looked at in a browser; the layout at 390, 1024 and 1280 px was judged from the classes.
- No Playwright spec was run. None uses a control that changed, so none was adapted.
- The whole web and API suites and the integration suites are left to CI.
- The translations were not read by native speakers.
- Written after the code they cover: the reasons in the escalation policy drawer, the refused read of the related alerts, the link of a list row to its group.

## Decisions for the owner

- "Resolve group" now asks for any number of alerts; before only from three on.
- Acknowledging one or two selected alerts still does not ask.
- The arrow beside the heading of a monitor is gone; the breadcrumb "Monitors" leads back.
- An alert raised by a monitor shows the monitor only; the rule that the monitor writes itself has the same name and is no longer listed.
- "Back to alerts" keeps the last list address in the tab's session storage, for the same organization only.
- `AlertCorrelationView.tsx` is used by no page. I left it; it could be removed.
- The group lines keep the word "RCA" only in "Create ticket from RCA" and the feedback buttons.

## Release note

Alert pages: the drawer names the site and keeps the open alert in the address, tickets can be created from a row, the alert page shows who was told and the related alerts, correlation groups have links and actions for each alert, the delivery page keeps your search while it refreshes and says what a channel still needs, and detaching a monitor or resolving a selection always asks first.
