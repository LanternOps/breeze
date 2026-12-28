# Alerts and the record of a monitor

PR: #15651, https://github.com/LanternOps/breeze/pull/15651 (branch `fix/alert-record-and-monitor-devices`)

## Findings

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | `/alerts/monitors/[id]` | F14: devices of a monitor are plain tables | fixed | Both tables are one shared device list on the Activity tab, with the monitor's state on each device, ticking, and the device's row menu. "Devices (N)" on the Settings tab opens it. |
| 2 | `/alerts/monitors/[id]` | F15: covered devices have no filter | fixed | Shared filter bar: state, escalated, responses paused, enabled, status, OS, site, and a search by name or site. It filters in the browser; see "Needs the API". |
| 3 | `/alerts` | F17: organization, AI verdicts, save as device group | needs the API | Organization and save as group were fixed already (#15586, #15136): `alertFilterCatalog.ts` (`orgId`) and `AlertFilterBar.tsx`. A filter by AI verdict, and by organization for alerts without a device, need the API. |
| 4 | `/alerts` | F18: "Select all" takes only the page | fixed | Offers every matching alert, or the newest 100, which is what one bulk action takes. |
| 5 | `/alerts` | F26: rule and users plain text in the drawer | fixed | Users (`UserLink`) and the monitor's name were fixed already (`AlertDeviceInfo.tsx`, #15477, #15586). New: the rule stands beside a link to where it is. The rule's own name stays text, because no page shows one rule. |
| 6 | `/alerts/[id]` | F15: the same on the alert page | fixed | Same component as 5. |
| 7 | `/alerts/[id]` | F16: header and sections drawn by hand | fixed | `RecordPage` and `RecordHeader`; the sections stay one below the other, registered as a `variant` in `recordRoots.ts`. |
| 8 | `/alerts/correlations` | F11: group unchanged after feedback | needs the API | That the recorded answer shows until a reload was fixed already (#15122). `GET /alerts/correlations` does not return it. |

Nothing was left for other work. `CreateTicketFromAlertDialog.tsx` is unchanged. In `components/devices/**` only the list of filter catalogs in `pageFilterFieldLabels.test.tsx` got the new one, which that test asks for.

## Needs the API

- `GET /alerts`: a filter by AI verdict (today only `hideAiNoise`), and by the alert's own organization.
- `POST /alerts/bulk`: act on a filter, or give all ids. Today 100 ids a request.
- `GET /alerts/correlations`: the recorded grouping feedback.
- `GET /alerts/rules/:id`: whether the rule was converted or retired, and to which monitor. `convertedToMonitorId` in the answer is read from the overrides, while the conversion writes the column. Until then a hand-written rule links to the Monitors page, not to "Legacy alert rules".
- `GET /monitor-definitions/:id/devices`: at most 1,000 candidate devices are looked at and the answer does not say when there are more. It also leaves out a device's status, OS, site and organization; the page reads the first three from `/devices/options`. A removed device is not in that answer, so its status reads "unknown", Run script is offered for it, and the server refuses it.
- A monitor as a filter field of `POST /devices/query`: that would bring paging, sorting, export and "Open in Devices" to finding 1 and 2.

## Decisions for the owner

1. More than 100 matching alerts: "newest 100", repeated by hand. The page sends no batches of its own. Recommendation: let `POST /alerts/bulk` take the filter.
2. Alerts that failed in a bulk action stay ticked only when they are on the page on screen; the message gives the number of the others. Recommendation: keep until the bulk action takes a filter.
3. A page for one alert rule: none exists. Recommendation: none, since rules become monitors.
4. The devices of a monitor stand on the Activity tab. Recommendation: keep the tab name for now; "Devices" would fit better and changes an address that is in use.
5. On the alert page only one action stands in front (Acknowledge, else Resolve or End suppression). The others need one more click. That is the rule of the shared record header.

## Release note

Alerts can be selected across all pages of a filter, up to 100 at a time. The alert page uses the same record header as other records. A monitor lists its devices with filters, selection and row actions.

## Look at in a browser

- `/alerts`: more than one page of alerts; tick the page, "Select all N matching", then Bulk actions → Dismiss: the question says how many are not on the page. Also with more than 100 alerts.
- `/alerts/[id]`: an active, an acknowledged and a suppressed alert; the More actions menu; 390 px.
- `/alerts/[id]` and the drawer on `/alerts`: an alert of a built-in rule and one of a hand-written rule, for the link beside the rule.
- `/alerts/monitors/[id]#activity`: a monitor with several devices, one in breach and escalated; the filters, the row menu, Show episodes, Reset escalation; reload with a filter set; 390 and 1024 px, where the table has ten columns.
- `/alerts/monitors/[id]`: "Devices (N)" opens the Activity tab without a filter.

## Review

Review run: in-session reviewer subagent. Nine findings:

- Fixed: a link to filtered devices opened the Settings tab; a selection of the newest 100 made from a later page left out ticked rows; a late "select all" answer ticked rows of the next page; the link of a converted rule named a list without it; ticking the page again shrank the selection; a space in the search was lost on a tab switch.
- Did not hold: "a filter set on a later page shows an empty table". A test shows the matching device; the test is kept.
- Recorded above: failed alerts on other pages (decision 2), removed devices (Needs the API).

## Checks

| Check | Result |
|---|---|
| Alerts, monitoring, shared, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels`, `security/refreshKeepsRows`, after merging `main` | 353 files, 5421 passed, 1 todo |
| `MonitorActivityTab*` after the last commit (how an empty cell is drawn) | 24 passed |
| `pnpm pre-pr` after the last commit, with the web lint and `astro check` | 61 passed, 0 failed |
| Docs | `features/monitors.mdx` describes the device list; nothing else named a changed control |

The wide run was not repeated after the last commit. Contract tests of the API were not run: nothing they read changed.

## Seen red first

- Select all matching: 9 tests, no offer on the page.
- Alert page on the record layout: 7 tests, no record header.
- Rule link: 5 tests, the link went to the configuration policies.
- Devices of a monitor: 8 tests, no device list; the test file for the count could not find its component.
- Review findings: 6 tests.
- Not red first: `AlertDetailPage.server.test.tsx` and the "later page" filter test are pins.

## Not verified

- Nothing was opened in a browser, and no screenshots exist.
- Playwright specs were not run. `org-subject-alerts.spec.ts` uses `alert-detail-page` and `alert-device-action`; both ids are kept.
- The whole web and API unit suites and the integration suites are left to CI.

## Refused calls

None.
