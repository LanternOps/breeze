# `/analytics`: Analytics

- Component: `components/analytics/AnalyticsPage.tsx`. Type: Overview.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: what each role sees; how the charts look; the forecasts behind the storage list; whether a trend can hold a time with only one of processor and memory, where the page would draw 0 for the other.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Pass | code |
| 3 | An object carries its actions | n/a, no rows of objects with actions | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a, no list of its own but the storage forecast | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, starts no action on an object | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Operations | Processor and memory, operating systems, alerts, weekly trend and compliance: F1, F3, F4, F5. |
| Capacity | The storage list comes first; it links its devices and organizations and has its own states. Its window and page are lost on reload: SF3. |
| SLA | One agreement and its live figure: F6. The form to make the first one says why when the reader may not. |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: `components/analytics/AnalyticsPage.tsx:818-820` and `:1160-1172`; Retry is there, no access is not told apart.
- SF3 (rule 12), filters, sorting, page or tab are lost on reload and are not in a shared link. Here: the date range (`components/analytics/AnalyticsPage.tsx:480-485`), and the window and page of the storage list (`components/analytics/StorageRunway.tsx:117-118`); the tab is kept.
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/analytics/AnalyticsPage.tsx:1058-1096`.
- SF6 (rule 4), fixed English words, and names from the code, are shown in every language. Here: the error names its sources by their names in the code (`components/analytics/AnalyticsPage.tsx:819`, filled at `:639`, `:650` and `:700`).

## Findings

### F1. When the metrics cannot be read, the tiles show 0 sessions and 0.00% online as if measured; when the summary fails too, also 0 devices.
- Rule: 15. Mark: Partial.
- Evidence: a failed read is stored as zeros (`components/analytics/AnalyticsPage.tsx:638-641` and `:649-652`, summed at `:775-796`) and drawn like any other number (`:834-871`), with the icon of the first tile in red (`:840`); only the alert tile shows a dash (`:875`). An error line above names the failed source, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: keep the figure empty when its read failed and draw the dash the alert tile has. Filed: . Fixed: .

### F2. The compliance gauge is green whatever its value: 0% is green, and so is a failed read.
- Rule: 15. Mark: Partial.
- Evidence: the page passes no limits (`components/analytics/AnalyticsPage.tsx:1027-1038`), and without limits the gauge is always "good" (`components/analytics/GaugeWidget.tsx:49-57`); a failed read becomes 0% (`components/analytics/AnalyticsPage.tsx:699-702`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: colour by low values, and show no gauge when the read failed. The gauge's limits now mean "higher is worse", so it needs the other direction. Filed: . Fixed: .

### F3. The Offline and Critical tiles open every device and every alert, not the set they count.
- Rule: 5. Mark: Partial.
- Evidence: `components/analytics/AnalyticsPage.tsx:864-881`; the rows of the alert card are not links (`:970-978`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the filtered links the dashboard already uses (`components/dashboard/dashboardLinks.ts:92-95`). Filed: . Fixed: .

### F4. "Critical" counts critical alerts here, and critical plus high on the dashboard; "Warnings" differs the same way.
- Rule: 4. Mark: Partial.
- Evidence: `components/analytics/AnalyticsPage.tsx:262-268` against `components/dashboard/KpiStrip.tsx:117-118`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one rule for both pages; see `/` F2. Filed: . Fixed: .

### F5. The alert counts ignore the date range above them, and the page does not say so.
- Rule: 15. Mark: Partial.
- Evidence: the page sends the range (`components/analytics/AnalyticsPage.tsx:682`), but the server reads only organization and site there (`apps/api/src/routes/alerts/alerts.ts:615`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say "now" on the figures that are not of the chosen range. Filed: . Fixed: .

### F6. The SLA tab shows only the first agreement and does not say that there are more.
- Rule: 13. Mark: Partial. The same fault marks rule 10.
- Evidence: `components/analytics/AnalyticsPage.tsx:709-734`; the form to make one is offered only while there are none (`:1040-1049`), so a second one, a change or a removal has no place in the page. With all organizations in view the card does not say whose agreement it is (`:1041-1046`), verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: list the agreements with their organization, and with add, edit and delete. Filed: . Fixed: .

### F7. In the query builder, a custom range with one date missing runs over the last 30 days without a word.
- Rule: 9. Mark: Partial.
- Evidence: `components/analytics/QueryBuilder.tsx:104-127`; the chart is titled by the metric only (`components/analytics/AnalyticsPage.tsx:1314-1322`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: ask for both dates, as the range at the top of the page does. Filed: . Fixed: .

### F8. "Network Throughput" in the query builder is only the incoming traffic.
- Rule: 4. Mark: Partial.
- Evidence: `components/analytics/QueryBuilder.tsx:77`; the server reads the incoming rate for it (`apps/api/src/routes/analytics.ts:501`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: name it for what it reads, and offer the outgoing rate. Filed: . Fixed: .

### F9. The query builder leaves offline devices out and says so only for a fleet of a hundred online devices or more.
- Rule: 15. Mark: Partial.
- Evidence: it asks for online devices (`components/analytics/AnalyticsPage.tsx:751`); the note that tells it is drawn only at the limit (`:1308-1312`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the note always. Filed: . Fixed: .

### F10. In a chart of the query builder, a time without a value is drawn as 0.
- Rule: 15. Mark: Partial.
- Evidence: the server can send a point without a value (`apps/api/src/routes/analytics.ts:561`), and the page makes it 0 (`components/analytics/AnalyticsPage.tsx:907`, with `:115`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the gap in the line. Filed: . Fixed: .

### F11. "Offline" counts devices in maintenance here, and does not on the dashboard.
- Rule: 4. Mark: Partial.
- Evidence: `apps/api/src/routes/analytics.ts:1959` against `components/dashboard/FleetStatusCard.tsx:53`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: one rule for both pages. Filed: . Fixed: .

### F12. The tabs are written by hand.
- Rule: 13. Mark: Partial.
- Evidence: `components/analytics/AnalyticsPage.tsx:1138-1158`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `OverflowTabs`. Filed: . Fixed: .
