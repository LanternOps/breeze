# Monitoring and discovery

Marked in code at: `d841adae485b0ac2cbb1b9b1ea3a5078aa800416`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/devices/network/[id]`](devices-network-id.md)<br>`pages/devices/network/[id].astro` | `NetworkDeviceDetailPage` | Record | done | not run | 15 |
| [`/discovery`](discovery.md)<br>`pages/discovery/index.astro` | `DiscoveryPage` | List | done | not run | 22 |
| [`/monitoring`](monitoring.md)<br>`pages/monitoring/index.astro` | `MonitoringPage` | List | done | not run | 16 |
| [`/monitoring/printers`](monitoring-printers.md)<br>`pages/monitoring/printers.astro` | `PrintersPage` | List | done | not run | 8 |
| [`/onedrive`](onedrive.md)<br>`pages/onedrive.astro` | `OneDriveFleetPage` | List | done | not run | 7 |

The number counts the findings in the page file. The shared faults below come on top.

## Notes for the reviewer

- `DiscoveryPage` holds the network map, assets and changes as tabs.
- `/onedrive` uses the shared device list. The list is marked on `/devices`; here only what the page adds.
- The network map explorer is its own body of work and was not marked; `/discovery` and the network asset record both open it.
- A network asset is shown by four pages: Discovery, Network, Printers and the network class of Devices. The first three draw one shared list, `components/networkAssets/NetworkAssetListView.tsx` (SF4).
- `DiscoveredAssetList.tsx` and `PrinterSuppliesTable.tsx` in the evidence are files of the commit above. They are gone since #15716 and #15713.

## Types

Read from each component at `345ef930c0`. They match the types the plan inferred. `/discovery` and `/monitoring` are hubs of tabs that open on a list; their page files say per tab where the marks differ.

## Shared faults

A fault that repeats on many pages, described once. Each page file names the ones it has. All verified in code.

### SF1. After a failed read the page shows the error and, below it, the text and the zeros of an empty list, as if there were nothing. The error itself has no Retry.
- Rule: 15. Pages: 2.
- Cost: A. Size: S.
- Fix: `ErrorState` with Retry in place of the list, the tiles and the count, not above them. Filed: . Fixed: .
- Belongs to: S1.

| Page | Evidence |
|---|---|
| [`/discovery`](discovery.md) | Changes tab: `components/discovery/NetworkChangesPanel.tsx:221-223`, "0 events loaded" at `:648`, error at `:662-666`, empty text at `:724-729`. Baselines tab: `components/discovery/NetworkBaselinesPanel.tsx:135-136`, "0 baselines configured" at `:431`, error at `:449-453`, "No network baselines yet" at `:475-480`. The Assets, Profiles and Jobs tabs do it right |
| [`/monitoring`](monitoring.md) | Assets tab: `components/monitoring/MonitoringAssetsDashboard.tsx:195-197`, error at `:441-445`, tiles at `:490-534`, "No assets found." at `:569-574`. Results tab: `components/monitors/NetworkMonitorList.tsx:144-146`, error at `:188-192`, empty text at `:294-306`. Templates tab: `components/snmp/SNMPTemplateList.tsx:124-126`, "0 templates available" at `:246`, error at `:258-262`, empty text at `:279-284`. With a site chosen, the first two tabs leave the empty text out |

### SF2. A network asset row does not offer the printer's, switch's or camera's own web page, and has no row menu: the user opens the record first.
- Rule: 3. Pages: 3.
- Cost: A. Size: M.
- Fix: One network asset row menu with Open web UI, Settings, Pause and Approve, on `ActionMenu`, used by all three lists. Filed: . Fixed: #15709, #15711, #15713 (the shared list draws `NetworkAssetRowActions` on each row).
- Belongs to: this area.
- A search for "proxy" and "webui" in the printers folder, `MonitoringAssetsDashboard.tsx`, `DiscoveredAssetList.tsx` and `AssetDetailModal.tsx` finds nothing. The record has the action in its header (`components/devices/networkDevice/NetworkDeviceHeader.tsx:140-151`). This is scenario S9.

| Page | Evidence |
|---|---|
| [`/monitoring/printers`](monitoring-printers.md) | `components/monitoring/printers/PrinterSuppliesTable.tsx:206-222` has no action cell; the only action is Set up on an unmonitored printer, `:74-81` |
| [`/monitoring`](monitoring.md) | icon buttons made by hand: `components/monitoring/MonitoringAssetsDashboard.tsx:347-390` |
| [`/discovery`](discovery.md) | icon buttons made by hand: `components/discovery/DiscoveredAssetList.tsx:522-573` |

### SF3. Names of network assets, sites and organizations are plain text.
- Rule: 2. Pages: 4.
- Cost: B. Size: S.
- Fix: `EntityLink` with its network asset, site and organization kinds. Filed: . Fixed: #15476, #15570, #15592 (every name in the table below is an `EntityLink`; the shared list of #15709, #15711 and #15713 keeps them).
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/monitoring`](monitoring.md) | asset: `components/monitoring/MonitoringAssetsDashboard.tsx:580-582`, `:613` |
| [`/discovery`](discovery.md) | asset in the Assets tab: `components/discovery/DiscoveredAssetList.tsx:474-480`; asset in the Changes tab: `components/discovery/NetworkChangesPanel.tsx:425-429`; site in the Baselines tab: `components/discovery/NetworkBaselinesPanel.tsx:485` |
| [`/monitoring/printers`](monitoring-printers.md) | organization and site: `components/monitoring/printers/PrinterSuppliesTable.tsx:214-215`, `:231-232`; `components/monitoring/printers/PrinterUsageTable.tsx:101`, `:108`, `:125`, `:132`. The printer itself is a link |
| [`/devices/network/[id]`](devices-network-id.md) | site: `components/devices/networkDevice/NetworkDeviceHeader.tsx:102-107`, `components/devices/networkDevice/IdentityCard.tsx:116` |

### SF4. Network assets are listed by three hand-written tables beside the network class of the Devices list. None has a column to sort by, pages, or column choice.
- Rule: 1, 7. Pages: 3.
- Cost: B. Size: L.
- Fix: Decide whether the shared device list, in its network class, can carry the approval, monitoring and supply columns; then replace the three tables. Filed: . Fixed: #15709, #15711, #15713 (one shared list of network assets with its own columns; `no-new-network-asset-tables.test.ts` keeps it the only one).
- Belongs to: needs a spec.
- A search for `SortableTh` in the three files finds nothing. The Devices list draws network assets already (`components/devices/list/deviceColumnCells.tsx:114`). The tables hold what the read returned, so sorting would be true in the browser today; only the printer list can be cut (see its page file).

| Page | Evidence |
|---|---|
| [`/discovery`](discovery.md) | `components/discovery/DiscoveredAssetList.tsx:709-764` |
| [`/monitoring`](monitoring.md) | `components/monitoring/MonitoringAssetsDashboard.tsx:551-602` |
| [`/monitoring/printers`](monitoring-printers.md) | `components/monitoring/printers/PrinterSuppliesTable.tsx:183-225`; one fixed order, `components/monitoring/printers/printerFilters.ts:80-86` |

### SF5. The page works for one organization only; with all organizations selected it asks the user to pick one.
- Rule: 10. Pages: 2.
- Cost: B. Size: L.
- Fix: A read across organizations with an Organization column, as the Printers page has. Filed: . Fixed: #15715 for both Assets tabs. The other tabs of `/discovery` and the Results tab of `/monitoring` ask for an organization.
- Belongs to: needs a spec.

| Page | Evidence |
|---|---|
| [`/discovery`](discovery.md) | `components/discovery/DiscoveryPage.tsx:805-806` |
| [`/monitoring`](monitoring.md) | Assets tab: `components/monitoring/MonitoringAssetsDashboard.tsx:418-424`. The Results and Templates tabs do open, without an Organization column |

### SF6. The page header is made by hand, not with `PageHeader`; three pages also draw their tabs as pills of their own instead of `OverflowTabs`.
- Rule: 13. Pages: 4.
- Cost: C. Size: S.
- Fix: `PageHeader` and `OverflowTabs`. Filed: . Fixed: .
- Belongs to: this area.
- The header of the network asset record is part of the record layout: see its page file.

| Page | Evidence |
|---|---|
| [`/discovery`](discovery.md) | header `components/discovery/DiscoveryPage.tsx:778-799`; tabs `:809-828`, without tab roles |
| [`/monitoring`](monitoring.md) | header `components/monitoring/MonitoringPage.tsx:93-128`; tabs `:130-143`, without tab roles |
| [`/monitoring/printers`](monitoring-printers.md) | header `components/monitoring/printers/PrintersPage.tsx:255-274`; tabs `:298-319` |
| [`/onedrive`](onedrive.md) | header `pages/onedrive.astro:8-13` |

### SF7. A network asset, which has no agent, is called a device.
- Rule: 4. Pages: 3.
- Cost: C. Size: S.
- Fix: "Network asset" in the English texts, as the glossary says. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/devices/network/[id]`](devices-network-id.md) | `locales/en/devices.json` under `networkDeviceDetailPage`: "Network device not found", "Device health", "Device type", "No network checks on this device" |
| [`/discovery`](discovery.md) | `locales/en/discovery.json`: "Known devices" (`networkBaselinesPanel.columns.knownDevices`), "disappeared devices" (`networkChangesPanel.empty.noProfilesDescription`) |
| [`/monitoring/printers`](monitoring-printers.md) | `locales/en/monitoring.json`: "The device moved" (`printers.reason.assetMoved`) |

### SF8. Relative times are made by a formatter written inside the component.
- Rule: 4. Pages: 2.
- Cost: C. Size: S.
- Fix: The shared formatters in `lib/dateTimeFormat.ts`. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/discovery`](discovery.md) | `components/discovery/DiscoveryPage.tsx:274-286` |
| [`/monitoring`](monitoring.md) | `components/monitoring/MonitoringAssetsDashboard.tsx:110-123`, `components/monitors/NetworkMonitorList.tsx:72-85`, `components/monitors/MonitorDetailModal.tsx:72-85` |

### SF9. Search finds the page, but not a tab in it by the tab's name.
- Rule: 11. Pages: 2.
- Cost: C. Size: S.
- Fix: Give the palette the tabs of a page, with their hash. Filed: . Fixed: .
- Belongs to: this area.
- The palette has tabs for Partner Settings only (`lib/paletteIndex.ts:201-208`).

| Page | Evidence |
|---|---|
| [`/discovery`](discovery.md) | `lib/paletteIndex.ts:53` has "scan", "network scan" and "find devices"; baselines, network changes and network map are not there |
| [`/monitoring`](monitoring.md) | `lib/paletteIndex.ts:51` has "snmp"; network checks and SNMP templates are not there |

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/discovery`](discovery.md), [`/monitoring`](monitoring.md) SF1 | 15 | After a failed read the page shows the error and, below it, the text and the zeros of an empty list, as if there were nothing. The error itself has no Retry. | A | S | |
| 2 | [`/devices/network/[id]`](devices-network-id.md) F1 | 15 | For an asset with SNMP on, the Overview says "Nothing is being monitored yet" and offers to set up monitoring when the monitoring data could not be read, and while it is still loading. | A | S | |
| 3 | [`/discovery`](discovery.md) F1 | 9 | Saving any edit of a profile that runs only by hand turns on a daily scan at 02:00 UTC. | A | S | |
| 4 | [`/discovery`](discovery.md) F4 | 13 | Network changes stop at the 200 newest and the page says "200 events loaded", with no word that there are more; older events are reached only by narrowing the filters. | A | S | |
| 5 | [`/discovery`](discovery.md) F6 | 5 | The subnet chips count and show assets of other subnets: they go by the subnets of the profile, not by the address of the asset. | A | S | |
| 6 | [`/monitoring`](monitoring.md) F1 | 9 | "Import from file" in the template editor does nothing when pressed. | A | S | |
| 7 | [`/monitoring`](monitoring.md) F2 | 15 | When the usage read fails, every SNMP template shows a usage of 0: the number that tells whether a template can be deleted. | A | S | |
| 8 | [`/monitoring/printers`](monitoring-printers.md), [`/monitoring`](monitoring.md), [`/discovery`](discovery.md) SF2 | 3 | A network asset row does not offer the printer's, switch's or camera's own web page, and has no row menu: the user opens the record first. | A | M | |
| 9 | [`/monitoring/printers`](monitoring-printers.md) F1 | 15 | When the supply history is too long to read, every run-out estimate disappears, "Runs out in 14 days" reads 0, and the page says only that the list of printers is cut, which it is not. | A | M | |
| 10 | [`/monitoring`](monitoring.md), [`/discovery`](discovery.md), [`/monitoring/printers`](monitoring-printers.md), [`/devices/network/[id]`](devices-network-id.md) SF3 | 2 | Names of network assets, sites and organizations are plain text. | B | S | |
| 11 | [`/devices/network/[id]`](devices-network-id.md) F2 | 9 | After monitoring is set up or changed in the settings dialog, the health card and the top figures behind it keep the old readings until the page is reloaded. | B | S | |
| 12 | [`/devices/network/[id]`](devices-network-id.md) F3 | 15 | "Lowest supply" and "Ports up" at the top show a last value of any age as if it were current, while the health card below marks the same reading as stale. | B | S | |
| 13 | [`/devices/network/[id]`](devices-network-id.md) F5 | 15 | For an SNMP value with many rows, the health card shows the first row only and does not say that there are more. | B | S | |
| 14 | [`/devices/network/[id]`](devices-network-id.md) F6 | 10 | The record does not say which organization the asset belongs to. | B | S | |
| 15 | [`/devices/network/[id]`](devices-network-id.md) F7 | 2 | The network checks and the discovery profile are named but cannot be opened. | B | S | |
| 16 | [`/devices/network/[id]`](devices-network-id.md) F9 | 8 | "Add a check" opens the settings dialog, where a second button has to be pressed to open the form. | B | S | |
| 17 | [`/discovery`](discovery.md) F2 | 15 | A profile that is switched off shows "Active" with its schedule, though it never scans. | B | S | |
| 18 | [`/discovery`](discovery.md) F5 | 13 | Baselines stop at 200 and the page says "200 baselines configured". | B | S | |
| 19 | [`/discovery`](discovery.md) F7 | 15 | A failed scan shows a full bar and "100%". | B | S | |
| 20 | [`/discovery`](discovery.md) F8 | 15 | A paused baseline still names its next scan. | B | S | |
| 21 | [`/discovery`](discovery.md) F9 | 15 | When the status and subnet filters together hide every job, the list says "No discovery jobs yet." | B | S | |
| 22 | [`/discovery`](discovery.md) F10 | 4 | A profile's schedule shows a time without its time zone; the form offers five zones, and a profile in another zone cannot be shown right in it. | B | S | |
| 23 | [`/discovery`](discovery.md) F11 | 4 | The dot beside an asset says Online or Offline from the last scan, however old, while the dialog of the same asset gives state, source and age. | B | S | |
| 24 | [`/discovery`](discovery.md) F12 | 6 | The assets cannot be searched, and the list does not show the site of an asset. | B | S | |
| 25 | [`/discovery`](discovery.md) F13 | 5 | "Assets" on a finished job opens all assets, the profile name on a job opens all profiles, and "Changes" on a baseline opens the changes of every baseline. | B | S | |
| 26 | [`/discovery`](discovery.md) F14 | 12 | Reload or Back loses the filters of the Assets, Jobs and Network changes tabs. | B | S | |
| 27 | [`/discovery`](discovery.md) F15 | 2 | A click on an asset opens a dialog that can only be read; the record is one more click away. | B | S | |
| 28 | [`/discovery`](discovery.md) F16 | 9 | Approving or dismissing the selected assets gives no message; the ticks just vanish. | B | S | |
| 29 | [`/discovery`](discovery.md) F17 | 9 | Cancelling a running scan happens at once, without a question or a message. | B | S | |
| 30 | [`/discovery`](discovery.md) F18 | 2 | The dialog of a network change shows the alert as a bare id and the two states as raw data. | B | S | |
| 31 | [`/monitoring`](monitoring.md) F3 | 9 | A built-in template opens for editing and is refused only on Save. | B | S | |
| 32 | [`/monitoring`](monitoring.md) F4 | 15 | When the type or status filter hides every check, the list says that there are no network checks yet and offers to create one. | B | S | |
| 33 | [`/monitoring`](monitoring.md) F5 | 5 | The "SNMP Warnings" tile leaves out assets that are not polled at all: no SNMP template, or no agent in the site to poll from. Their rows do carry a warning or a failure. | B | S | |
| 34 | [`/monitoring`](monitoring.md) F6 | 5 | The five tiles count assets but do not open them. | B | S | |
| 35 | [`/monitoring`](monitoring.md) F7 | 9 | The red cross on a row switches SNMP monitoring off at once; the settings of the same asset ask first. | B | S | |
| 36 | [`/monitoring`](monitoring.md) F8 | 4 | Polling intervals are cut to whole minutes or hours: 90 seconds reads "1m", 90 minutes reads "1h". | B | S | |
| 37 | [`/monitoring`](monitoring.md) F9 | 9 | Saving an SNMP template gives no message. | B | S | |
| 38 | [`/monitoring`](monitoring.md) F10 | 14 | Choosing another template throws away unsaved changes without a word. | B | S | |
| 39 | [`/monitoring`](monitoring.md) F11 | 13 | The OID browser shows 25 results and does not say that there are more. | B | S | |
| 40 | [`/monitoring`](monitoring.md) F12 | 12 | Reload or Back loses the check filters and the "all discovered assets" choice. | B | S | |
| 41 | [`/monitoring/printers`](monitoring-printers.md) F2 | 5 | On the Usage tab a pressed summary card is highlighted, and nothing in the report changes. | B | S | |
| 42 | [`/monitoring/printers`](monitoring-printers.md) F3 | 5 | The summary cards count only the printers that were loaded, and do not say so when the list is cut. | B | S | |
| 43 | [`/monitoring/printers`](monitoring-printers.md) F4 | 6 | The usage report cannot be narrowed to a printer or a state, or searched. | B | S | |
| 44 | [`/monitoring/printers`](monitoring-printers.md) F5 | 15 | For a printer that stopped reporting, the lowest level and the run-out estimate are drawn as current; the state cell says it stopped, and the bars are dimmed. | B | S | |
| 45 | [`/monitoring/printers`](monitoring-printers.md) F7 | 15 | A usage report over too long a period says only that it could not be loaded, with a Try again that cannot help; the API says to narrow it. | B | S | |
| 46 | [`/onedrive`](onedrive.md) F1 | 10 | With all organizations selected, the list does not show whose device each row is until the user adds the column. | B | S | |
| 47 | [`/onedrive`](onedrive.md) F2 | 5 | The four tiles count devices but do not filter the list, though the list has a quick filter for three of them. | B | S | |
| 48 | [`/onedrive`](onedrive.md) F3 | 15 | The empty page says to enable OneDrive Helper on a configuration policy, without a link to the policies. | B | S | |
| 49 | [`/devices/network/[id]`](devices-network-id.md) F4 | 15 | An asset that was never scanned for ports says "No open ports were found on the most recent scan" and shows 0. | B | M | |
| 50 | [`/devices/network/[id]`](devices-network-id.md) F8 | 13 | Alerts, tickets and the history of changes of this asset are not on its record. | B | M | |
| 51 | [`/discovery`](discovery.md) F3 | 9 | Saving any edit of a profile keeps only its first SNMP community, and turns a schedule the form cannot express into a daily, weekly or monthly one. | B | M | |
| 52 | [`/discovery`](discovery.md) F19 | 14 | The profile form, with four sections, is in a panel made by hand over the page. | B | M | |
| 53 | [`/monitoring`](monitoring.md) F13 | 6 | The assets can be neither searched nor filtered by type or state. | B | M | |
| 54 | [`/monitoring`](monitoring.md) F14 | 2 | A network check does not say which asset or site it checks. | B | M | |
| 55 | [`/onedrive`](onedrive.md) F4 | 7 | What the page shows cannot be opened in Devices or kept as a device group, because no OneDrive value is in the shared filter catalog. | B | M | |
| 56 | [`/discovery`](discovery.md), [`/monitoring`](monitoring.md), [`/monitoring/printers`](monitoring-printers.md) SF4 | 1, 7 | Network assets are listed by three hand-written tables beside the network class of the Devices list. None has a column to sort by, pages, or column choice. | B | L | |
| 57 | [`/discovery`](discovery.md), [`/monitoring`](monitoring.md) SF5 | 10 | The page works for one organization only; with all organizations selected it asks the user to pick one. | B | L | |
| 58 | [`/discovery`](discovery.md), [`/monitoring`](monitoring.md), [`/monitoring/printers`](monitoring-printers.md), [`/onedrive`](onedrive.md) SF6 | 13 | The page header is made by hand, not with `PageHeader`; three pages also draw their tabs as pills of their own instead of `OverflowTabs`. | C | S | |
| 59 | [`/devices/network/[id]`](devices-network-id.md), [`/discovery`](discovery.md), [`/monitoring/printers`](monitoring-printers.md) SF7 | 4 | A network asset, which has no agent, is called a device. | C | S | |
| 60 | [`/discovery`](discovery.md), [`/monitoring`](monitoring.md) SF8 | 4 | Relative times are made by a formatter written inside the component. | C | S | |
| 61 | [`/discovery`](discovery.md), [`/monitoring`](monitoring.md) SF9 | 11 | Search finds the page, but not a tab in it by the tab's name. | C | S | |
| 62 | [`/devices/network/[id]`](devices-network-id.md) F10 | 12 | The range and the values chosen in the history chart are lost on reload. | C | S | |
| 63 | [`/devices/network/[id]`](devices-network-id.md) F12 | 15 | When the read is refused, the page says to check the connection, and an asset that does not exist gets a Try again button that cannot help. | C | S | |
| 64 | [`/devices/network/[id]`](devices-network-id.md) F13 | 15 | There is no way to make a threshold alert from the panel that says there are none. | C | S | |
| 65 | [`/devices/network/[id]`](devices-network-id.md) F14 | 13 | In a site with more than 500 devices, the choice of the device that carries the web session leaves the rest out without saying so. | C | S | |
| 66 | [`/devices/network/[id]`](devices-network-id.md) F15 | 12 | Go back on the error page opens the whole Devices list, while the breadcrumb above it opens the network assets. | C | S | |
| 67 | [`/discovery`](discovery.md) F20 | 8 | "Details" and "Link" on a network change open the same dialog. | C | S | |
| 68 | [`/discovery`](discovery.md) F21 | 15 | An asset without a "last seen" time shows the time its row was last changed under "Last seen". | C | S | |
| 69 | [`/discovery`](discovery.md) F22 | 4 | A user who may not act reads the internal names of permissions, such as `devices:write`. | C | S | |
| 70 | [`/monitoring`](monitoring.md) F15 | 13 | The dialog of a check shows the last 20 results without saying so. | C | S | |
| 71 | [`/monitoring`](monitoring.md) F16 | 4 | The search box of the OID browser has an English placeholder in every language. | C | S | |
| 72 | [`/monitoring/printers`](monitoring-printers.md) F6 | 15 | The notice about a cut list tells the user to pick an organization, also when one is chosen already. | C | S | |
| 73 | [`/monitoring/printers`](monitoring-printers.md) F8 | 15 | A user without access gets a sentence in a red box, not the shared page for it. | C | S | |
| 74 | [`/onedrive`](onedrive.md) F5 | 4 | The description of the page is English in every language. | C | S | |
| 75 | [`/onedrive`](onedrive.md) F6 | 4 | The filters and a tile say "KFM gap" and "KFM protected"; only a column header spells the term out. | C | S | |
| 76 | [`/onedrive`](onedrive.md) F7 | 6 | Sorting by Known Folder Move goes by the number of folders moved, so a protected device with 2 of 2 stands below an unprotected one with 3 of 6. | C | S | |
| 77 | [`/devices/network/[id]`](devices-network-id.md) F11 | 14 | The settings are four sections, each with its own save or action buttons, inside one dialog. | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S2, from a site, open its policies, networks, software, alerts and custom fields without using the sidebar: passes for this area, in code. The site record links to the network map, network assets, Network page, printers, baselines and network changes (`components/sites/record/SiteOverviewTab.tsx:160-203`), and each link opens on that site (`lib/siteLinks.ts:126-159`). Not run in the app here. The other areas' parts are not judged here.
- S9, from a printer row, open the printer's own web page through the proxy: passes, in code. The row has **Open Web UI** beside its menu and in it (`components/devices/networkDevice/NetworkAssetRowActions.tsx`). Not run in the app here.
