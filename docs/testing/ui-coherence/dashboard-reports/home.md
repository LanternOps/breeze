# `/`: Dashboard

- Component: `components/dashboard/DashboardPage.tsx`. Type: Overview.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: what each role sees; `components/dashboard/DashboardCustomizer.tsx`, which nothing mounts.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Pass | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | n/a, no list of its own | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | n/a, starts no action | code |
| 9 | Every action answers | Pass | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | n/a, no filter, tab or page to keep | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Pass | code |
| 15 | Every state is designed | Partial | code |

## Shared faults

Described in the [area page](README.md#shared-faults).

- SF1 (rule 15), no access reads the same as a server fault, and some load errors have no Retry. Here: four cards show the failure without Retry (`components/dashboard/FleetStatusCard.tsx:40-49` and `:103-105`, `components/dashboard/PatchComplianceCard.tsx:43-51`, `components/dashboard/SecurityPostureCard.tsx:52-61`, `components/dashboard/VulnerabilitiesCard.tsx:45-54`); the round button in the header reads everything again.
- SF2 (rule 10), with all organizations in view, a row or a card does not say whose it is. Here: the offline devices (`components/dashboard/FleetStatusCard.tsx:106-125`) and Recent activity (`components/dashboard/RecentActivity.tsx:105-111`); the alerts name it.
- SF4 (rule 2), names of organizations, sites, devices, users or reports are plain text. Here: user and target in Recent activity (`components/dashboard/RecentActivity.tsx:128-135`).
- SF5 (rule 13), the page header is written by hand instead of `PageHeader`. Here: `components/dashboard/DashboardPage.tsx:196-217`.

## Findings

### F1. "Your fleet is healthy" is shown when every device is online, also with critical alerts open beside it.
- Rule: 15. Mark: Partial.
- Evidence: the only condition is that all devices are online (`components/dashboard/FleetStatusCard.tsx:63` and `:93-100`; `locales/en/common.json:333`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say only "All devices online". Filed: . Fixed: .

### F2. The "Critical" tile counts critical and high alerts together, and "Warnings" is the medium ones.
- Rule: 4. Mark: Partial.
- Evidence: `components/dashboard/KpiStrip.tsx:117-118`, `:148` and `:160`; the same in `components/dashboard/AlertsFeed.tsx:50-51`. The link opens the same set (`components/dashboard/dashboardLinks.ts:92-95`), so only the word is wrong, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Critical and high" and "Medium", or one tile for each severity. Filed: . Fixed: .

### F3. Clicking an alert opens what it is about, or nothing, but never the alert.
- Rule: 2. Mark: Partial.
- Evidence: `components/dashboard/AlertsFeed.tsx:233-238`, with `components/alerts/AlertSubjectChip.tsx:19-26`; the title is plain text (`components/dashboard/AlertsFeed.tsx:203`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: make the title an `EntityLink` to the alert and let the row open it. Filed: . Fixed: .

### F4. The offline devices never show their display name or since when they are offline, and are not in order of time.
- Rule: 4. Mark: Partial.
- Evidence: the card reads `name`, `lastSeen` and `lastHeartbeat` (`components/dashboard/FleetStatusCard.tsx:55-61`, `:107`, `:116`), and the server sends `displayName` and `lastSeenAt` (`apps/api/src/routes/devices/core.ts:1340-1370`). The alerts show the hostname only, too (`components/dashboard/AlertsFeed.tsx:211`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: read the names the server sends, and use `DeviceCell`. Filed: . Fixed: .

### F5. The alert card shows six alerts and does not say that there are more; its two counts leave acknowledged alerts out, while its rows include them.
- Rule: 5. Mark: Partial.
- Evidence: six rows, active and acknowledged (`components/dashboard/DashboardPage.tsx:89-93`); the counts are `components/dashboard/AlertsFeed.tsx:50-51`, of active alerts only (`components/dashboard/dashboardLinks.ts:90-91`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "6 of 41" beside View all, over one set. Filed: . Fixed: .

### F6. Four numbers open no list: devices at risk, devices with a known exploited vulnerability, pending patches without a rating, and container images not checked.
- Rule: 5. Mark: Partial.
- Evidence: `components/dashboard/dashboardLinks.ts:224-228`, `:293-296`, `:297-300` and `:335-338`, each with the reason that no list has it, verified in code.
- Cost: B. Size: M.
- Belongs to: F1.
- Fix: the first three as filters in the lists they count; the images have no list yet. Filed: . Fixed: .

### F7. An alert or an offline device on the dashboard has no actions; the technician opens it first.
- Rule: 3. Mark: Partial.
- Evidence: `components/dashboard/AlertsFeed.tsx:234-242`, `components/dashboard/FleetStatusCard.tsx:108-124`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the row menu of the alert list and of the device list. Filed: . Fixed: .

### F8. Recent activity leaves some kinds of action out and does not say so.
- Rule: 15. Mark: Partial.
- Evidence: `components/dashboard/DashboardPage.tsx:47-49`; no text in `components/dashboard/RecentActivity.tsx:41-50` tells it, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: one line under the title. Filed: . Fixed: .

### F9. "Updated just now" follows the device numbers only.
- Rule: 15. Mark: Partial.
- Evidence: `components/dashboard/DashboardPage.tsx:152-155`; a separate mark does tell that another card could not be read again (`:190` and `:202-206`), verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the time of the oldest card. Filed: . Fixed: .
