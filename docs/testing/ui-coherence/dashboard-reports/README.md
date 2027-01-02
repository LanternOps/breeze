# Dashboard and reports

Marked in code at: `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/analytics`](analytics.md)<br>`pages/analytics/index.astro` | `AnalyticsPage` | Overview | done | not run | 12 |
| [`/audit`](audit.md)<br>`pages/audit/index.astro` | `AuditLogViewer` | List | done | not run | 10 |
| [`/devices/posture`](devices-posture.md)<br>`pages/devices/posture.astro` | `FleetPostureReport` | Overview | done | not run | 5 |
| [`/devices/time`](devices-time.md)<br>`pages/devices/time.astro` | `FleetTimeSyncReport` | List | done | not run | 7 |
| [`/`](home.md)<br>`pages/index.astro` | `DashboardPage` | Overview | done | not run | 9 |
| [`/logs`](logs.md)<br>`pages/logs/index.astro` | `LogSearch` | List | done | not run | 11 |
| [`/partner`](partner.md)<br>`pages/partner/index.astro` | `PartnerDashboard` | Overview | done | not run | 14 |
| [`/reports/[id]/edit`](reports-id-edit.md)<br>`pages/reports/[id]/edit.astro` | `ReportEditPage` | Editor | done | not run | 3 |
| [`/reports/adhoc`](reports-adhoc.md)<br>`pages/reports/adhoc.astro` | `ReportBuilderPage` | Editor | done | not run | 7 |
| [`/reports/builder`](reports-builder.md)<br>`pages/reports/builder.astro` | `ReportBuilder` | Editor | done | not run | 11 |
| [`/reports`](reports.md)<br>`pages/reports/index.astro` | `ReportsPage` | List | done | not run | 13 |
| `/reports/new`<br>`pages/reports/new.astro` | `ReportBuilder` | Editor | same as `reports-builder.md` | not run | – |
| [`/reports/series/[id]`](reports-series-id.md)<br>`pages/reports/series/[id].astro` | `SeriesEditPage` | Editor | done | not run | 2 |
| [`/reports/templates`](reports-templates.md)<br>`pages/reports/templates.astro` | `ReportTemplates` | List | done | not run | 12 |

## Notes for the reviewer

- On an overview, rule 13 asks that each tile opens the list it counts.
- The number of open findings does not count the shared faults below.
- The report builder form is on five pages. It is marked once, on `/reports/builder`; the other pages name the findings that hold there too.
- `/reports/new` is that same form at a second address and has no file of its own.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/devices/time`: List, not Overview. Reason: device rows with filters and pages; a second view groups them by domain.

## Shared faults

Each is one fault on several pages. The page files name them in one line, with the place.

### SF1. No access reads the same as a server fault, and some load errors have no Retry.
- Rule: 15. Cost: B. Size: S. Belongs to: S1.
- Most pages have one text for every failed read. The line in each page file says what is there.
- Pages: [`/analytics`](analytics.md), [`/audit`](audit.md), [`/devices/posture`](devices-posture.md), [`/devices/time`](devices-time.md), [`/`](home.md), [`/logs`](logs.md), [`/partner`](partner.md), [`/reports/[id]/edit`](reports-id-edit.md), [`/reports/builder`](reports-builder.md), [`/reports`](reports.md), [`/reports/series/[id]`](reports-series-id.md), [`/reports/templates`](reports-templates.md).
- Fix: the shared error state, which tells no access from a fault and carries Retry. Filed: . Fixed: .

### SF2. With all organizations in view, a row or a card does not say whose it is.
- Rule: 10. Cost: B. Size: S. Belongs to: this area.
- The technician opens the object to learn which organization it belongs to, or cannot learn it at all.
- Pages: [`/audit`](audit.md), [`/`](home.md), [`/logs`](logs.md), [`/reports/[id]/edit`](reports-id-edit.md), [`/reports/templates`](reports-templates.md).
- Fix: an Organization column or line with `EntityLink`. The audit trail also needs the organization in the API answer; the event logs send its id, but not its name. Filed: . Fixed: .

### SF3. Filters, sorting, page or tab are lost on reload and are not in a shared link.
- Rule: 12. Cost: B. Size: M. Belongs to: this area.
- Each page keeps part or all of its view in the component. The line in each page file says which part.
- Pages: [`/analytics`](analytics.md), [`/audit`](audit.md), [`/devices/posture`](devices-posture.md), [`/logs`](logs.md), [`/partner`](partner.md), [`/reports`](reports.md).
- Fix: `useHashState`, with one key for each choice. Filed: . Fixed: .

### SF4. Names of organizations, sites, devices, users or reports are plain text.
- Rule: 2. Cost: B. Size: S. Belongs to: this area.
- To open the thing in front of them, the technician searches for it. `EntityLink` has no kind yet for a user or a report (`components/shared/EntityLink.tsx:5`).
- Pages: [`/audit`](audit.md), [`/devices/posture`](devices-posture.md), [`/devices/time`](devices-time.md), [`/`](home.md), [`/logs`](logs.md), [`/partner`](partner.md), [`/reports/adhoc`](reports-adhoc.md), [`/reports`](reports.md), [`/reports/templates`](reports-templates.md).
- Fix: `EntityLink`, and an id in the answers that send only a name. Filed: . Fixed: .

### SF5. The page header is written by hand instead of `PageHeader`.
- Rule: 13. Cost: C. Size: S. Belongs to: this area.
- Title, back link and buttons are laid out differently on each page. Of the area only `/reports` uses the shared header.
- Pages: [`/analytics`](analytics.md), [`/audit`](audit.md), [`/devices/posture`](devices-posture.md), [`/devices/time`](devices-time.md), [`/`](home.md), [`/logs`](logs.md), [`/partner`](partner.md), [`/reports/[id]/edit`](reports-id-edit.md), [`/reports/adhoc`](reports-adhoc.md), [`/reports/builder`](reports-builder.md), [`/reports/series/[id]`](reports-series-id.md), [`/reports/templates`](reports-templates.md).
- Fix: `PageHeader`. Filed: . Fixed: .

### SF6. Fixed English words, and names from the code, are shown in every language.
- Rule: 4. Cost: C. Size: S. Belongs to: this area.
- Categories, column names and breadcrumbs are drawn as they are stored or as they are written in the file.
- Pages: [`/analytics`](analytics.md), [`/devices/posture`](devices-posture.md), [`/logs`](logs.md), [`/reports/adhoc`](reports-adhoc.md), [`/reports/templates`](reports-templates.md).
- Fix: translation keys, also for the headers of the exported files. Filed: . Fixed: .

### SF7. Most choices of the report builder change only the preview; the report that is made ignores them.
- Rule: 9. Cost: A. Size: M. Belongs to: this area.
- The form saves data source, columns, filter rules, grouping, aggregation and chart (`components/reports/ReportBuilder.tsx:1659-1678`). The generators read only the date range and a few fixed filters: devices, sites, operating systems and groups (`apps/api/src/services/reportGenerationService.ts:459-480`), devices and groups (`:578-584`), severity (`:607-610`), sites and groups (`:666-672`), and none for performance (`:732-775`). A search for `filterConditions` and `dataSource` in the generators finds nothing. The preview does apply the filter rules, the columns and the grouping, in the browser (`components/reports/ReportBuilder.tsx:1203-1262`). So a technician sees the filtered table, saves, and the customer receives every row. Some choices do nothing even in the preview, such as the device scope and the region (`:322-333`, `:509-519`, against `:1106-1122`).
- Pages: [`/reports/[id]/edit`](reports-id-edit.md), [`/reports/adhoc`](reports-adhoc.md), [`/reports/builder`](reports-builder.md), [`/reports/series/[id]`](reports-series-id.md), [`/reports/templates`](reports-templates.md).
- Fix: remove each choice the generator does not read, or send the ones it does read under the key it reads. Making the generators read all of them needs a spec. Filed: . Fixed: #15013 (the choices are gone; a filter and columns that work come later).

### SF8. The report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values.
- Rule: 4. Cost: A. Size: M. Belongs to: this area.
- "Patches" is saved as `software_inventory` and "Activity" as `performance` (`components/reports/ReportBuilder.tsx:210-216`), while the tiles promise "Patch readiness, deployment status, and exposure" and "User, admin, and system activity trails" (`locales/en/reports.json:955-985`). In the preview "Approved at" is the install date, "Devices" is always 1 and "Missing" always 0 (`components/reports/ReportBuilder.tsx:680-687`); the user is the hostname, the result is always "Collected" and the duration is the average CPU (`:703-710`). For compliance, "Policy" is the hostname, "Control family" the operating system, and the score only 100 or 0 (`:696-702`). For devices, "Memory usage" is the installed memory, "Disk usage" the size of the disk and "Patch level" the agent version (`:664-666`).
- Pages: [`/reports/[id]/edit`](reports-id-edit.md), [`/reports/adhoc`](reports-adhoc.md), [`/reports/builder`](reports-builder.md), [`/reports/series/[id]`](reports-series-id.md), [`/reports/templates`](reports-templates.md).
- Fix: name the tiles after the report they make, and show only fields the report has. Filed: . Fixed: #15013.

### SF9. Leaving a report form with unsaved edits loses them without a warning.
- Rule: 9. Cost: A. Size: S. Belongs to: this area.
- A search for `beforeunload`, `unsaved` and `isDirty` in `components/reports/` finds nothing in the forms.
- Pages: [`/reports/[id]/edit`](reports-id-edit.md), [`/reports/builder`](reports-builder.md), [`/reports/series/[id]`](reports-series-id.md), [`/reports/templates`](reports-templates.md).
- Fix: the warning the script editor has, asked in `ConfirmDialog`. Filed: . Fixed: #15013.

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/analytics`](analytics.md) F1 | 15 | When the metrics cannot be read, the tiles show 0 sessions and 0.00% online as if measured; when the summary fails too, also 0 devices. | A | S | |
| 2 | [`/analytics`](analytics.md) F2 | 15 | The compliance gauge is green whatever its value: 0% is green, and so is a failed read. | A | S | |
| 3 | [`/audit`](audit.md) F1 | 15 | The export stops at 10,000 lines and does not say so. | A | S | |
| 4 | [`/audit`](audit.md) F2 | 15 | The list does not show whether an action succeeded, failed or was denied. | A | S | |
| 5 | [`/audit`](audit.md) F3 | 6 | A filter by date only is not shown as a filter: no mark on the button, no count and no Clear. | A | S | |
| 6 | [`/audit`](audit.md) F4 | 6 | The filter panel says "Last 7 days" while the list has no date limit; applying any other filter then adds those 7 days. | A | S | |
| 7 | [`/devices/posture`](devices-posture.md) F1 | 15 | The words of a move from another management tool are used for every category: with no antivirus detected a device counts as "Breeze-only (verified clean)", and with one as "Competing product detected". | A | S | |
| 8 | [`/`](home.md) F1 | 15 | "Your fleet is healthy" is shown when every device is online, also with critical alerts open beside it. | A | S | |
| 9 | [`/`](home.md) F3 | 2 | Clicking an alert opens what it is about, or nothing, but never the alert. | A | S | |
| 10 | [`/logs`](logs.md) F1 | 15 | A search that fails says "0 shown of 0 total" and "No logs matched the current filters." under the error. | A | S | |
| 11 | [`/logs`](logs.md) F2 | 15 | The total is often an estimate and is shown as an exact number. | A | S | |
| 12 | [`/logs`](logs.md) F3 | 15 | Pressing Search again never shows newer logs, because the end time stays at the moment the page was opened. | A | S | |
| 13 | [`/partner`](partner.md) F1 | 2 | Every organization card and "Add customer" lead to a page that does not exist. | A | S | |
| 14 | [`/reports/adhoc`](reports-adhoc.md) F1 | 15 | The live preview in the form never loads: it always says "No preview data for the current configuration." | A | S | |
| 15 | [`/reports/adhoc`](reports-adhoc.md) F2 | 10 | For a partner with several organizations Preview always fails, also when one organization is chosen. | A | S | |
| 16 | [`/reports/adhoc`](reports-adhoc.md) F3 | 15 | The Chart view of a result is empty, with no word why. | A | S | |
| 17 | [`/reports/builder`](reports-builder.md) F2 | 9 | "Save as template" and its name do nothing. | A | S | |
| 18 | [`/reports/builder`](reports-builder.md) F3 | 9 | Several file formats can be ticked, and only the first one is made. | A | S | |
| 19 | [`/reports`](reports.md) F1 | 13 | The list holds the 50 reports changed last and does not say that there are more. | A | S | |
| 20 | [`/reports`](reports.md) F2 | 15 | When the runs cannot be read, Recent Runs says that there are none. | A | S | |
| 21 | [`/reports`](reports.md) F3 | 4 | "Next" is worked out in the reader's time zone, but the report runs in the organization's. | A | S | |
| 22 | [`/reports/templates`](reports-templates.md) F1 | 9 | The Alert Summary template is meant for critical and high alerts; the report it makes has every severity. | A | S | |
| 23 | [`/reports/templates`](reports-templates.md) F2 | 9 | "Use template" on a saved report opens with the default options, not with the ones it was saved with. | A | S | |
| 24 | [`/reports/templates`](reports-templates.md) F3 | 9 | "Create custom template" makes a report, not a template. | A | S | |
| 25 | [`/reports/templates`](reports-templates.md) F4 | 4 | Two built-in cards promise what the report does not have: "uptime trends with device health scoring" and "severity trends, and response workload". | A | S | |
| 26 | [`/reports/templates`](reports-templates.md) F7 | 13 | Only the 50 saved reports changed last are shown, and the page does not say so. | A | S | |
| 27 | several, [SF9](#shared-faults) | 9 | Leaving a report form with unsaved edits loses them without a warning. | A | S | |
| 28 | [`/devices/posture`](devices-posture.md) F2 | 15 | "Orphaned remote-access agents" lists every ScreenConnect and Splashtop found, without checking that the tool that brought it is gone. | A | M | |
| 29 | [`/devices/posture`](devices-posture.md) F3 | 5 | "Never scanned" and "Stale scans" are numbers only: the page says to verify those devices and cannot show which ones they are. | A | M | |
| 30 | [`/devices/time`](devices-time.md) F1 | 15 | "By domain" groups only the 50 devices of the current page, so a domain looks complete while its other devices are on the next pages. | A | M | |
| 31 | [`/partner`](partner.md) F2 | 15 | Every organization is shown as "Needs attention", whatever its state, because the server sends no health. | A | M | |
| 32 | [`/reports/builder`](reports-builder.md) F1 | 4 | The "Compliance" report calls a device compliant when it was seen in the last 7 days; no policy is checked. | A | M | |
| 33 | several, [SF7](#shared-faults) | 9 | Most choices of the report builder change only the preview; the report that is made ignores them. | A | M | |
| 34 | several, [SF8](#shared-faults) | 4 | The report types "Patches" and "Activity" make a software list and a performance report, and the preview fills their columns with invented values. | A | M | |
| 35 | [`/analytics`](analytics.md) F3 | 5 | The Offline and Critical tiles open every device and every alert, not the set they count. | B | S | |
| 36 | [`/analytics`](analytics.md) F4 | 4 | "Critical" counts critical alerts here, and critical plus high on the dashboard; "Warnings" differs the same way. | B | S | |
| 37 | [`/analytics`](analytics.md) F5 | 15 | The alert counts ignore the date range above them, and the page does not say so. | B | S | |
| 38 | [`/analytics`](analytics.md) F7 | 9 | In the query builder, a custom range with one date missing runs over the last 30 days without a word. | B | S | |
| 39 | [`/analytics`](analytics.md) F8 | 4 | "Network Throughput" in the query builder is only the incoming traffic. | B | S | |
| 40 | [`/analytics`](analytics.md) F9 | 15 | The query builder leaves offline devices out and says so only for a fleet of a hundred online devices or more. | B | S | |
| 41 | [`/analytics`](analytics.md) F10 | 15 | In a chart of the query builder, a time without a value is drawn as 0. | B | S | |
| 42 | [`/analytics`](analytics.md) F11 | 4 | "Offline" counts devices in maintenance here, and does not on the dashboard. | B | S | |
| 43 | [`/audit`](audit.md) F5 | 13 | Sorting orders only the 25 lines on the page. | B | S | |
| 44 | [`/audit`](audit.md) F6 | 15 | When the users cannot be read, the user filter says "No users found". | B | S | |
| 45 | [`/audit`](audit.md) F7 | 15 | Every page and every filter change replaces the whole page with a spinner, filter button included. | B | S | |
| 46 | [`/devices/time`](devices-time.md) F4 | 4 | A device is named by its hostname only, also when it has a display name. | B | S | |
| 47 | [`/`](home.md) F2 | 4 | The "Critical" tile counts critical and high alerts together, and "Warnings" is the medium ones. | B | S | |
| 48 | [`/`](home.md) F4 | 4 | The offline devices never show their display name or since when they are offline, and are not in order of time. | B | S | |
| 49 | [`/`](home.md) F5 | 5 | The alert card shows six alerts and does not say that there are more; its two counts leave acknowledged alerts out, while its rows include them. | B | S | |
| 50 | [`/logs`](logs.md) F5 | 9 | Saving a search gives no message when it works. | B | S | |
| 51 | [`/logs`](logs.md) F7 | 15 | Export writes only the lines on the page, 250 at most, and does not say so. | B | S | |
| 52 | [`/logs`](logs.md) F9 | 9 | Each typed letter empties the list and starts a new search, so the Search button only repeats it. | B | S | |
| 53 | [`/partner`](partner.md) F4 | 5 | None of the counts opens the list it counts. | B | S | |
| 54 | [`/partner`](partner.md) F5 | 15 | A device that never reported is shown as last seen in 1970. | B | S | |
| 55 | [`/partner`](partner.md) F6 | 15 | A device that is pending, updating or in maintenance reads "Unknown". | B | S | |
| 56 | [`/partner`](partner.md) F7 | 15 | When the alert counts are not available to the reader, the page shows 0 alerts. | B | S | |
| 57 | [`/partner`](partner.md) F8 | 4 | "Compliance" is the average security score, which other pages call the security score. | B | S | |
| 58 | [`/partner`](partner.md) F13 | 4 | A device is named by its hostname only, also when it has a display name. | B | S | |
| 59 | [`/reports/[id]/edit`](reports-id-edit.md) F1 | 13 | The page has two ways of saving: ticking a customer contact saves at once, everything else waits for Save. | B | S | |
| 60 | [`/reports/[id]/edit`](reports-id-edit.md) F2 | 9 | Save is disabled without a reason when an option above the form is not valid. | B | S | |
| 61 | [`/reports/adhoc`](reports-adhoc.md) F4 | 9 | "Save as template" is offered though this page saves nothing. | B | S | |
| 62 | [`/reports/builder`](reports-builder.md) F4 | 15 | The live preview shows five rows and does not say of how many. | B | S | |
| 63 | [`/reports/builder`](reports-builder.md) F5 | 4 | The run time does not say in which time zone it is. | B | S | |
| 64 | [`/reports/builder`](reports-builder.md) F6 | 9 | Neither page has a Cancel button. | B | S | |
| 65 | [`/reports`](reports.md) F4 | 15 | A scheduled report whose last email failed, or reached only some people, looks fine in the list. | B | S | |
| 66 | [`/reports`](reports.md) F5 | 9 | Deleting a report gives no message, and a failure is an error line at the top of the list. | B | S | |
| 67 | [`/reports`](reports.md) F6 | 9 | A report the customer can open in the portal has no Edit and no Delete, and the row does not say why. | B | S | |
| 68 | [`/reports`](reports.md) F7 | 13 | Recent Runs stops at the newest 20 and offers no way to the older ones. | B | S | |
| 69 | [`/reports`](reports.md) F9 | 10 | With an organization selected in the header, Saved Reports follows it and Recent Runs still shows every organization, without saying so. | B | S | |
| 70 | [`/reports/series/[id]`](reports-series-id.md) F1 | 9 | When the organizations were changed, the message "saved" comes before they are saved, which can still fail. | B | S | |
| 71 | [`/reports/templates`](reports-templates.md) F5 | 8 | Executive Summary is made at once, monthly and without recipients, while other templates first ask when it runs and who gets it. | B | S | |
| 72 | [`/reports/templates`](reports-templates.md) F6 | 15 | Once a report is saved under a template's own name, the blank template is gone from the page. | B | S | |
| 73 | several, [SF1](#shared-faults) | 15 | No access reads the same as a server fault, and some load errors have no Retry. | B | S | |
| 74 | several, [SF2](#shared-faults) | 10 | With all organizations in view, a row or a card does not say whose it is. | B | S | |
| 75 | several, [SF4](#shared-faults) | 2 | Names of organizations, sites, devices, users or reports are plain text. | B | S | |
| 76 | [`/analytics`](analytics.md) F6 | 13 | The SLA tab shows only the first agreement and does not say that there are more. | B | M | |
| 77 | [`/devices/posture`](devices-posture.md) F4 | 3 | The devices under a product can only be read: no selection, and the page gives the list no actions. | B | M | |
| 78 | [`/devices/time`](devices-time.md) F2 | 1 | The page draws its own device table: no selection, no row menu, no columns to choose, no sorting and no search. | B | M | |
| 79 | [`/devices/time`](devices-time.md) F3 | 5 | Devices for the time commands are ticked in a second list of names above the table, one by one and for one page at a time. | B | M | |
| 80 | [`/`](home.md) F6 | 5 | Four numbers open no list: devices at risk, devices with a known exploited vulnerability, pending patches without a rating, and container images not checked. | B | M | |
| 81 | [`/`](home.md) F7 | 3 | An alert or an offline device on the dashboard has no actions; the technician opens it first. | B | M | |
| 82 | [`/logs`](logs.md) F4 | 9 | A saved search keeps fixed dates, so next week it still shows this week's logs. | B | M | |
| 83 | [`/logs`](logs.md) F6 | 6 | Choosing a saved search hides the filter form, so nobody can see what it searches for or change it. | B | M | |
| 84 | [`/logs`](logs.md) F8 | 6 | The search cannot be narrowed to a device, a site or a category, though each line shows them. | B | M | |
| 85 | [`/partner`](partner.md) F3 | 1 | The page draws its own table of every device of every organization, all at once: no paging, search, sorting, selection or actions. | B | M | |
| 86 | [`/reports/[id]/edit`](reports-id-edit.md) F3 | 3 | From the page of a report its runs cannot be seen, and it cannot be generated or deleted. | B | M | |
| 87 | [`/reports/adhoc`](reports-adhoc.md) F5 | 6 | The result cannot be searched, sorted or filtered. | B | M | |
| 88 | [`/reports/builder`](reports-builder.md) F7 | 13 | Customer contacts cannot be chosen while a report is made; the technician saves, opens it again and adds them. | B | M | |
| 89 | [`/reports/builder`](reports-builder.md) F8 | 6 | The filter rules are written by hand for this form and are not the shared filter. | B | M | |
| 90 | [`/reports/builder`](reports-builder.md) F9 | 13 | A monthly report cannot run on the last day of the month. | B | M | |
| 91 | [`/reports`](reports.md) F8 | 6 | The list has no search and no filter by type or schedule, and no column can be sorted. | B | M | |
| 92 | [`/reports/series/[id]`](reports-series-id.md) F2 | 3 | The page does not offer Run now, the state of each organization or a way to them. | B | M | |
| 93 | [`/reports/templates`](reports-templates.md) F8 | 6 | The page has no search and no filter. | B | M | |
| 94 | several, [SF3](#shared-faults) | 12 | Filters, sorting, page or tab are lost on reload and are not in a shared link. | B | M | |
| 95 | [`/partner`](partner.md) F9 | 11 | The page is not in the navigation and search does not find it. | B | L | |
| 96 | [`/analytics`](analytics.md) F12 | 13 | The tabs are written by hand. | C | S | |
| 97 | [`/audit`](audit.md) F8 | 15 | With a filter that matches nothing the page says "No audit logs found.", the same words as for an empty trail. | C | S | |
| 98 | [`/audit`](audit.md) F10 | 14 | The details window is written by hand. | C | S | |
| 99 | [`/devices/posture`](devices-posture.md) F5 | 9 | Export is disabled without a reason while there is no report. | C | S | |
| 100 | [`/devices/time`](devices-time.md) F6 | 9 | Disabled controls give no reason: the organization choice and both commands. | C | S | |
| 101 | [`/devices/time`](devices-time.md) F7 | 10 | The organization can be chosen in two places: the choice in the page changes this page only, the one in the header changes every page. | C | S | |
| 102 | [`/`](home.md) F8 | 15 | Recent activity leaves some kinds of action out and does not say so. | C | S | |
| 103 | [`/`](home.md) F9 | 15 | "Updated just now" follows the device numbers only. | C | S | |
| 104 | [`/logs`](logs.md) F10 | 14 | The name of a saved search is asked in a browser window. | C | S | |
| 105 | [`/logs`](logs.md) F11 | 13 | The logs have Previous and Next; a log uses "load more". | C | S | |
| 106 | [`/partner`](partner.md) F11 | 4 | An organization is called a "customer" everywhere, and the page "Partner Portal". | C | S | |
| 107 | [`/partner`](partner.md) F12 | 15 | With no organization at all the page says "No customers match this filter yet." | C | S | |
| 108 | [`/partner`](partner.md) F14 | 4 | A score of 1 out of 100 is shown as 100%. | C | S | |
| 109 | [`/reports/adhoc`](reports-adhoc.md) F6 | 11 | Search does not find this page; it is reached only from Reports. | C | S | |
| 110 | [`/reports/adhoc`](reports-adhoc.md) F7 | 13 | The back link and the page buttons of the result have no name for a screen reader. | C | S | |
| 111 | [`/reports/builder`](reports-builder.md) F10 | 7 | `/reports/builder` and `/reports/new` are the same form at two addresses, and nothing leads to `/reports/builder`. | C | S | |
| 112 | [`/reports/builder`](reports-builder.md) F11 | 11 | Search does not find the page that makes a report. | C | S | |
| 113 | [`/reports`](reports.md) F10 | 14 | Delete asks in a browser window. | C | S | |
| 114 | [`/reports`](reports.md) F11 | 3 | The row actions are a row of icons instead of the shared menu. | C | S | |
| 115 | [`/reports`](reports.md) F12 | 15 | After Generate or Delete the whole page turns into a spinner. | C | S | |
| 116 | [`/reports`](reports.md) F13 | 13 | The tabs are written by hand. | C | S | |
| 117 | [`/reports/templates`](reports-templates.md) F9 | 3 | The card of a saved report has no Edit, no Generate and no Delete. | C | S | |
| 118 | [`/reports/templates`](reports-templates.md) F10 | 11 | Search does not find this page; it is reached only from Reports. | C | S | |
| 119 | [`/reports/templates`](reports-templates.md) F11 | 12 | The opened template is not in the address, so a link to one template cannot be shared. | C | S | |
| 120 | [`/reports/templates`](reports-templates.md) F12 | 14 | The dialogs are written by hand. | C | S | |
| 121 | several, [SF5](#shared-faults) | 13 | The page header is written by hand instead of `PageHeader`. | C | S | |
| 122 | several, [SF6](#shared-faults) | 4 | Fixed English words, and names from the code, are shown in every language. | C | S | |
| 123 | [`/audit`](audit.md) F9 | 13 | The trail has numbered pages; a log uses "load more". | C | M | |
| 124 | [`/devices/time`](devices-time.md) F5 | 7 | This is the device list with five more columns and three filters, as a page of its own. | C | L | |
| 125 | [`/partner`](partner.md) F10 | 7 | The page repeats the Organizations list, with a revenue column and a device table added. | C | L | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S6, pin that group to the dashboard as a count that opens the list: passes in code, for the half that is on the dashboard. The card shows each chosen group with its count (`components/dashboard/DashboardGroupsCard.tsx:33-40`), and the count opens the Devices list for that group (`components/dashboard/dashboardLinks.ts:353-359`).
- S12, build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page: partly. Patch compliance is a tile (`components/dashboard/KpiStrip.tsx:202-214`). Pending reboots can be a group, as "Reboot Required" is a filter field (`components/filters/filterFields.ts:56`), and that group can be put on the dashboard. Backup status cannot: a search for `backup` in `components/filters/filterFields.ts` finds nothing, and the dashboard has no backup tile.
