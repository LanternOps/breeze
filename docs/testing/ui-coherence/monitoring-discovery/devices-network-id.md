# `/devices/network/[id]`: Network asset record

- Component: `components/devices/NetworkDeviceDetailPage.tsx`. Type: Record.
- Marked in code at `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. In the app: not run.
- Not looked at: the Network map tab (`components/topology/TopologyEntry.tsx` read, the map explorer behind it not); the physical placement and circuit cards; the site-change dialog; the proxy session itself; how it behaves for each role.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | n/a: one asset, no list of objects | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a: no set of objects | code |
| 6 | One filter language | n/a: no list to filter | code |
| 7 | A view before a page | n/a: a record | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Fail | code |
| 11 | One home, reachable by search | Pass | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Overview | The mark of rule 15: health is said to be missing when its read failed or has not finished (F1). Stats without age (F3), ports (F4), first row of a table value (F5). |
| Monitoring | Each panel has its own error with Retry, and loading: it passes rule 15. Check names are plain text (F7); the chart range is not in the address (F10). |
| Network map | Shown only when the asset has a site. Opens the shared site map on this asset; not marked here. |

Shared faults (see [the area README](README.md#shared-faults)): SF3 (rule 2), SF7 (rule 4).

## Findings

### F1. For an asset with SNMP on, the Overview says "Nothing is being monitored yet" and offers to set up monitoring when the monitoring data could not be read, and while it is still loading.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/NetworkDeviceDetailPage.tsx:60` takes neither `error` nor `loading` from the hook; a failed read sets the data to null (`components/devices/networkDevice/useAssetMonitoring.ts:86-94`), null picks the empty card (`components/devices/networkDevice/health/index.ts:30`), and the card has only that text, or "No SNMP health data" when a network check exists (`components/devices/networkDevice/health/EmptyHealth.tsx:27-32`), verified in code.
- Cost: A. Size: S.
- Fix: Pass the loading and error states to the card; `ErrorState` with Retry. Filed: . Fixed: .
- Belongs to: S1.

### F2. After monitoring is set up or changed in the settings dialog, the health card and the top figures behind it keep the old readings until the page is reloaded.
- Rule: 9. Mark: Partial.
- Evidence: a save reads only the asset again (`components/devices/NetworkDeviceDetailPage.tsx:408`), so the on/off state is new and the readings of `:60` are not. The Monitoring tab has a read of its own (`components/devices/networkDevice/MonitoringTab.tsx:23-24`), new only when the tab is opened again, verified in code.
- Cost: B. Size: S.
- Fix: Read monitoring again after a save in that section. Filed: . Fixed: .
- Belongs to: this area.

### F3. "Lowest supply" and "Ports up" at the top show a last value of any age as if it were current, while the health card below marks the same reading as stale.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/networkDevice/NetworkDeviceStats.tsx:59-72`, `components/devices/networkDevice/health/printerMib.ts:106-110` and `components/devices/networkDevice/health/ifTable.ts:4-8` do not look at the state; the card does: `components/devices/networkDevice/health/PrinterHealth.tsx:28-39`, verified in code.
- Cost: B. Size: S.
- Fix: Show the stale mark and the age in the stat too. Filed: . Fixed: .
- Belongs to: this area.

### F4. An asset that was never scanned for ports says "No open ports were found on the most recent scan" and shows 0.
- Rule: 15. Mark: Fail.
- Evidence: `components/discovery/DiscoveredAssetList.tsx:160-161` turns "no value" into an empty list; the column can be empty (`apps/api/src/db/schema/discovery.ts:210`); shown at `components/devices/networkDevice/OpenPortsSection.tsx:62-63` and `components/devices/networkDevice/NetworkDeviceStats.tsx:49`. A scan that found none is stored as "no value" too (`apps/api/src/jobs/discoveryWorker.ts:1528`), so the page cannot tell the two apart, verified in code.
- Cost: B. Size: M.
- Fix: Store an empty list when a scan found none, then show "not scanned" for no value. Filed: . Fixed: .
- Belongs to: S1.

### F5. For an SNMP value with many rows, the health card shows the first row only and does not say that there are more.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/networkDevice/health/GenericHealth.tsx:31-34`, drawn at `:74-87`. The table on the Monitoring tab does give the number of rows (`components/devices/networkDevice/OidTable.tsx:57`), verified in code.
- Cost: B. Size: S.
- Fix: Show the number of rows, as the table does, and link to it. Filed: . Fixed: .
- Belongs to: this area.

### F6. The record does not say which organization the asset belongs to.
- Rule: 10. Mark: Fail.
- Evidence: the page reads the organization (`components/devices/networkDevice/useNetworkAsset.ts:77`) but a search for `orgName` in `components/devices/NetworkDeviceDetailPage.tsx` and `components/devices/networkDevice` finds nothing, verified in code.
- Cost: B. Size: S.
- Fix: The organization link in the record header. Filed: . Fixed: .
- Belongs to: C1.

### F7. The network checks and the discovery profile are named but cannot be opened.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/networkDevice/NetworkChecksSection.tsx:81-86`; `components/devices/networkDevice/IdentityCard.tsx:188`, verified in code.
- Cost: B. Size: S.
- Fix: Link the check to its monitor and the profile to the Profiles tab. Filed: . Fixed: .
- Belongs to: this area.

### F8. Alerts, tickets and the history of changes of this asset are not on its record.
- Rule: 13. Mark: Partial.
- Evidence: the tabs are Overview, Monitoring and the map (`components/devices/NetworkDeviceDetailPage.tsx:184-189`); a search for "alert", "ticket" and "history" in that file finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: Tabs from the record shell, each the home list filtered to this asset. Filed: . Fixed: .
- Belongs to: C1.

### F9. "Add a check" opens the settings dialog, where a second button has to be pressed to open the form.
- Rule: 8. Mark: Partial.
- Evidence: `components/devices/networkDevice/MonitoringTab.tsx:70`, then `components/devices/networkDevice/settings/MonitoringSection.tsx:303-306`, verified in code.
- Cost: B. Size: S.
- Fix: Open the new-check form with this asset filled in from the first button. Filed: . Fixed: .
- Belongs to: this area.

### F10. The range and the values chosen in the history chart are lost on reload.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/networkDevice/MetricHistoryCharts.tsx:138-139`, verified in code.
- Cost: C. Size: S.
- Fix: `useHashState`. Filed: . Fixed: .
- Belongs to: this area.

### F11. The settings are four sections, each with its own save or action buttons, inside one dialog.
- Rule: 14. Mark: Partial.
- Evidence: `components/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx:56-115`, verified in code.
- Cost: C. Size: M.
- Fix: Settings as a tab of the record. Filed: . Fixed: .
- Belongs to: C1.

### F12. When the read is refused, the page says to check the connection, and an asset that does not exist gets a Try again button that cannot help.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/networkDevice/useNetworkAsset.ts:57-62`; one block for every case at `components/devices/NetworkDeviceDetailPage.tsx:133-163`, verified in code.
- Cost: C. Size: S.
- Fix: `AccessDenied` and `NotFoundState`. Filed: . Fixed: .
- Belongs to: S1.

### F13. There is no way to make a threshold alert from the panel that says there are none.
- Rule: 15. Mark: Fail.
- Evidence: `components/devices/networkDevice/ThresholdAlertsSection.tsx:57-64` has no action, the panel for checks beside it has one (`components/devices/networkDevice/NetworkChecksSection.tsx:57-66`), verified in code.
- Cost: C. Size: S.
- Fix: An action that opens the monitor form for this asset. Filed: . Fixed: .
- Belongs to: this area.

### F14. In a site with more than 500 devices, the choice of the device that carries the web session leaves the rest out without saying so.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/networkDevice/useNetworkAsset.ts:161-177` reads one page; the size of a page: `apps/api/src/routes/devices/cursor.ts:39`, verified in code.
- Cost: C. Size: S.
- Fix: A device picker that searches on the server. Filed: . Fixed: .
- Belongs to: this area.

### F15. Go back on the error page opens the whole Devices list, while the breadcrumb above it opens the network assets.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/NetworkDeviceDetailPage.tsx:89-91` and `:139`, verified in code.
- Cost: C. Size: S.
- Fix: One target for both. Filed: . Fixed: .
- Belongs to: C1.
