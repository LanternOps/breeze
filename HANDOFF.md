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

## Round 2

All eight points held. Paths are under `apps/web/src/components`.

| Point | Result | Where, and which test |
|---|---|---|
| 1. An alert that somebody resolved meanwhile is dismissed | fixed on the web side | Just before any bulk action the chosen alerts are read again, with the filter of the list, for the time they were triggered in. Those that changed or left the filter are left out, and the message says how many. If none is left, or the read fails, nothing is sent. `alerts/readUnchangedAlerts.ts`, `AlertsPage.tsx`. Test: `AlertsPage.selectMatching.test.tsx`, "an alert that somebody else changed after it was chosen" (4 tests). A short gap between read and request stays: see "Needs the API". |
| 2. Sites filtered by name | fixed | The filter goes by the id of the site and shows "HQ (Organization)" when several organizations are listed. For a monitor of every organization the list has an Organization column. `monitoring/monitorDeviceFilter.ts`, `useSiteOrganizations.ts`. Test: `MonitorActivityTab.devices.test.tsx`, "two customers that each have a site HQ" (3 tests, with the ids that Run script gets). |
| 3. More than 1,000 devices look complete | fixed for an answer of 1,000 | The link says "Devices (1,000 or more)", and a line above the list says that it may not be complete. `MonitorDevicesLink.tsx`, `MonitorDevicesList.tsx`, `monitors.mdx`. Tests: "gives no exact number…" in `MonitorDevicesLink.test.tsx`, "says that the list may not be complete… (1,001 devices)" in `MonitorActivityTab.devices.test.tsx`. A shorter answer can still be cut off: see "Needs the API". |
| 4. Removed devices can be acted on | fixed | They stand in a list of their own below, "Removed or not available (N)", without ticks and device actions. While it is not known which devices are still there, none can be ticked. `MonitorDevicesList.tsx`, `monitorDeviceRow.ts`. Test: "a device that was removed" (3 tests) and "while it is not known which devices are still there…". |
| 5. The selection changes behind an open question | fixed | Bulk actions are off while "Select all matching" reads. `AlertList.tsx`. Test: "no bulk action can start while the other alerts are being read". |
| 6. Failed alerts of other pages are lost | fixed | Exactly the failed ones stay chosen, also those of other pages; more rows can be ticked in addition. `useMatchingAlerts.ts`, `AlertsPage.tsx`, `AlertList.tsx`. Test: "after a partial failure exactly the failed alerts stay chosen…", which checks the ids of the second request. |
| 7. Actions against what the server allows | fixed | Create PSA ticket only for an open alert. A suppressed alert offers Resolve and "Change suppression", on the page, in the drawer and in the row menu. Undo of a changed suppression puts back the former end. `alertRecordHeader.tsx`, `AlertDetails.tsx`, `AlertList.tsx`, `useAlertActions.ts`. Tests: `AlertDetailPage.psaTicket`, `AlertDetailPage.layout`, `AlertsPage.actions`, `useAlertActions`. |
| 8. The link beside a hand-written rule | fixed | "Legacy alert rules" and `#needs-conversion` when that list holds the rule, else "Monitors". `AlertDeviceInfo.tsx`. Test: `AlertDeviceInfo.test.tsx`. |

The test of Run script that only looked for a button now checks the device ids, before and after filtering. `main` is merged; there was no conflict in `pageFilterFieldLabels.test.tsx`.

## Needs the API

- `GET /alerts`: a filter by AI verdict (today only `hideAiNoise`), and by the alert's own organization.
- `POST /alerts/bulk`: take the status that the person saw for each alert, and skip an alert that has another one by then. Only that closes the gap of point 1.
- `POST /alerts/bulk`: act on a filter, or give all ids. Today 100 ids a request.
- `GET /alerts/correlations`: the recorded grouping feedback.
- `GET /alerts/rules/:id`: whether the rule was converted or retired, and to which monitor. Today the page looks for the rule in the list of unconverted rules.
- `GET /monitor-definitions/:id/devices`: say when there are more devices. It looks at 1,000 candidates and then leaves out those on which the monitor does not apply, so an answer below 1,000 can also be cut off, and the page cannot tell.
- The same answer, or `GET /devices/options`: the organization of each device, and whether a device was removed. Today the organization comes from `GET /orgs/sites`.
- A monitor as a filter field of `POST /devices/query`: that would bring paging, sorting, export and "Open in Devices" to finding 1 and 2.

## Decisions for the owner

1. More than 100 matching alerts: "newest 100", repeated by hand. The page sends no batches of its own. Recommendation: let `POST /alerts/bulk` take the filter.
2. Removed devices stand in a second list, because the shared device list cannot take the tick from single rows and `components/devices/**` was not to be changed. Recommendation: keep; a property for that in `DeviceListView` would allow one list.
3. A page for one alert rule: none exists. Recommendation: none, since rules become monitors.
4. The devices of a monitor stand on the Activity tab. Recommendation: keep the tab name for now; "Devices" would fit better and changes an address that is in use.
5. On the alert page only one action stands in front (Acknowledge, else Resolve or End suppression). The others need one more click. That is the rule of the shared record header.
6. Without the permission to read sites, a monitor of every organization cannot say whose device it is. Then there is no Organization column, sites of one name read "(organization not known)", and Deploy software is not offered. Recommendation: keep until the API gives the organization.

## Release note

Alerts can be selected across all pages of a filter, up to 100 at a time. The alert page uses the same record header as other records. A bulk action leaves out alerts that someone else changed in the meantime. A suppressed alert can be resolved or suppressed for another time. A monitor lists its devices with filters, selection and row actions.

## Look at in a browser

Round 2:

- `/alerts`: select several pages, resolve one of the alerts in another window, then dismiss: the message says that one was left out.
- `/alerts`: a suppressed alert, in the row menu, the drawer and on its page: Resolve and Change suppression.
- `/alerts/monitors/[id]#activity`: a monitor of every organization with two sites of one name; a monitor with a removed device; 390, 1024 and 1280 px, because the table can have one more column and the second list is new.

Round 1:

- `/alerts`: more than one page of alerts; tick the page, "Select all N matching", then Bulk actions → Dismiss: the question says how many are not on the page. Also with more than 100 alerts.
- `/alerts/[id]`: an active, an acknowledged and a suppressed alert; the More actions menu; 390 px.
- `/alerts/[id]` and the drawer on `/alerts`: an alert of a built-in rule and one of a hand-written rule, for the link beside the rule.
- `/alerts/monitors/[id]#activity`: a monitor with several devices, one in breach and escalated; the filters, the row menu, Show episodes, Reset escalation; reload with a filter set; 390 and 1024 px, where the table has ten columns.
- `/alerts/monitors/[id]`: "Devices (N)" opens the Activity tab without a filter.

## Review

Review run: in-session reviewer subagent. Nine findings:

- Fixed: a link to filtered devices opened the Settings tab; a selection of the newest 100 made from a later page left out ticked rows; a late "select all" answer ticked rows of the next page; the link of a converted rule named a list without it; ticking the page again shrank the selection; a space in the search was lost on a tab switch.
- Did not hold: "a filter set on a later page shows an empty table". A test shows the matching device; the test is kept.
- Recorded then, fixed in round 2: failed alerts on other pages, removed devices.

## Checks (round 2)

| Check | Result |
|---|---|
| Alerts, monitoring, shared, `src/lib/__tests__`, `src/lib/i18n`, `src/locales`, `pageFilterFieldLabels`, `security/refreshKeepsRows` | 353 files, 5449 passed, 1 todo |
| `pnpm pre-pr` after the last commit | 61 passed, 0 failed |
| Type check of the web app | clean |
| Docs | `features/monitors.mdx` describes the organization, the second list and the limit. `apps/api/src/data/docsIndex.json` is generated from the docs and was not regenerated, because `apps/api` was not to be changed |

The contract tests of the API were not run: nothing they read changed.

## Seen red first

- Round 2: 24 tests failed before the change, for all eight points.
- Round 2, not red first: "follows the filter as the others do" for removed devices, a shorter answer without the notice, and a monitor of one organization that asks for no organizations. They are pins.
- Round 1: 35 tests; two were pins.

## Not verified

- Round 2 was not opened in a browser. Of round 1, the selection of the newest 100 of 144 and the widths 390, 1024 and 1280 px were confirmed by the orchestrator.
- The Playwright specs were not run.
- No independent review of round 2 was run in this session.
- The whole web and API unit suites and the integration suites are left to CI.

## Refused calls

None.
