# Remote access and leftovers

Marked in code at: `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/endpoint-messages`](endpoint-messages.md)<br>`pages/endpoint-messages.astro` | `EndpointMessagesPage` | List | done | not run | 5 |
| [`/extensions/[name]/[...path]`](extensions-name-path.md)<br>`pages/extensions/[name]/[...path].astro` | `ExtensionPageHost` | None of the four | done | not run | 4 |
| [`/remote/files/[deviceId]`](remote-files-deviceId.md)<br>`pages/remote/files/[deviceId].astro` | `RemoteFilesPage` | None of the four | done | not run | 7 |
| [`/remote/files`](remote-files.md)<br>`pages/remote/files/index.astro` | `RemoteDeviceLauncherPage` | List | done | not run | 1 |
| [`/remote`](remote.md)<br>`pages/remote/index.astro` | `RemoteAccessPage` | Overview | done | not run | 2 |
| [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md)<br>`pages/remote/proxy/[tunnelId].astro` | `ProxyTunnelPage` | None of the four | done | not run | 5 |
| [`/remote/quick-support`](remote-quick-support.md)<br>`pages/remote/quick-support.astro` | `QuickSupportPage` | List | done | not run | 8 |
| [`/remote/sessions`](remote-sessions.md)<br>`pages/remote/sessions.astro` | `SessionHistoryPage` | List | done | not run | 12 |
| `/remote/terminal/[deviceId]`<br>`pages/remote/terminal/[deviceId].astro` | `RemoteToolsPage` | None of the four | same as `remote-tools.md` | not run | – |
| `/remote/terminal`<br>`pages/remote/terminal/index.astro` | `RemoteDeviceLauncherPage` | List | same as `remote-files.md` | not run | – |
| [`/remote/tools`](remote-tools.md)<br>`pages/remote/tools.astro` | `RemoteToolsPage` | None of the four | done | not run | 16 |
| [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md)<br>`pages/remote/vnc/[tunnelId].astro` | `VncViewerPage` | None of the four | done | not run | 4 |

The number counts the findings in the page file. The shared faults below come on top.

## Notes for the reviewer

- Never open a real session to a customer device for a mark.
- `/remote` is four link cards with no counts. Overview is the nearest type.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/remote/quick-support`: List, not None of the four. Reason: the support sessions, with a button for a new one; the session itself opens in the desktop viewer.

## Shared faults

A fault that repeats on several pages, described once. Each page file names the ones it has. All verified in code.

### SF1. The page header is made by hand, not with `PageHeader`.
- Rule: 13. Pages: 5.
- Cost: C. Size: S.
- Fix: `PageHeader`. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/endpoint-messages`](endpoint-messages.md) | `components/endpointMessages/EndpointMessagesPage.tsx:171-177` |
| [`/remote/files`](remote-files.md) | `components/remote/RemoteDeviceLauncherPage.tsx:202-219` |
| [`/remote`](remote.md) | `components/remote/RemoteAccessPage.tsx:10-13` |
| [`/remote/quick-support`](remote-quick-support.md) | `components/remote/QuickSupportPage.tsx:456-470` |
| [`/remote/sessions`](remote-sessions.md) | `components/remote/SessionHistory.tsx:351-369` |

### SF2. A read that failed is shown without a way to try again.
- Rule: 15. Pages: 6.
- Cost: B. Size: S.
- Fix: the shared error state with Retry. Filed: . Fixed: .
- Belongs to: S1.

| Page | Evidence |
|---|---|
| [`/endpoint-messages`](endpoint-messages.md) | `components/endpointMessages/EndpointMessagesPage.tsx:232` |
| [`/extensions/[name]/[...path]`](extensions-name-path.md) | `components/extensions/ExtensionElementHost.tsx:46-57` |
| [`/remote/files/[deviceId]`](remote-files-deviceId.md) | `components/remote/RemoteFilesPage.tsx:86-102` |
| [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) | `components/remote/ProxyTunnelPage.tsx:486-507` |
| [`/remote/quick-support`](remote-quick-support.md) | `components/remote/QuickSupportPage.tsx:740` |
| [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) | `components/remote/VncViewerPage.tsx:239-242` |

### SF3. Dialogs and side panels are made by hand, some with a close button that has no name.
- Rule: 14. Pages: 3.
- Cost: C. Size: S.
- Fix: `Dialog`, `ConfirmDialog` and `Drawer`. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/remote/quick-support`](remote-quick-support.md) | `components/remote/QuickSupportPage.tsx:472-474` |
| [`/remote/sessions`](remote-sessions.md) | `components/remote/SessionHistoryPage.tsx:159-170` |
| [`/remote/tools`](remote-tools.md) | `components/remote/ProcessManager.tsx:580-581`, `components/remote/ServicesManager.tsx:312`, `components/remote/RegistryEditor.tsx:322`, `components/remote/EventViewer.tsx:793-798` |

### SF4. A heading shows the name of its own text: "Error Title", "Details Title", "Session Title".
- Rule: 4. Pages: 4.
- Cost: C. Size: S.
- Fix: write the real headings, in every language. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/remote/files/[deviceId]`](remote-files-deviceId.md) | `components/remote/RemoteFilesPage.tsx:90` |
| [`/remote/sessions`](remote-sessions.md) | `components/remote/SessionHistoryPage.tsx:163` |
| [`/remote/tools`](remote-tools.md) | `components/remote/EventViewer.tsx:818` |
| [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) | `components/remote/VncViewerPage.tsx:223` |

### SF5. Dates are written with the browser's format or an own one, not the shared one.
- Rule: 4. Pages: 4.
- Cost: C. Size: S.
- Fix: `lib/dateTimeFormat.ts`. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/endpoint-messages`](endpoint-messages.md) | `components/endpointMessages/EndpointMessagesPage.tsx:208` |
| [`/remote/files/[deviceId]`](remote-files-deviceId.md) | `components/remote/FileManager.tsx:176-182` |
| [`/remote/sessions`](remote-sessions.md) | `components/remote/SessionHistory.tsx:149-188` |
| [`/remote/tools`](remote-tools.md) | `components/remote/ProcessManager.tsx:85-90`, `components/remote/EventViewer.tsx:194`, `components/remote/ScheduledTasks.tsx:192-209` |

### SF6. The page does not say which organization the device or the session belongs to.
- Rule: 10. Pages: 7.
- Cost: B. Size: S.
- Fix: the organization in the row or in the header; `DeviceCell` can draw it. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/endpoint-messages`](endpoint-messages.md) | `components/endpointMessages/EndpointMessagesPage.tsx:192-213`, `components/endpointMessages/EndpointMessageDetailView.tsx:104` |
| [`/remote/files/[deviceId]`](remote-files-deviceId.md) | `components/remote/RemoteFilesPage.tsx:172-177` |
| [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) | `components/remote/ProxyTunnelPage.tsx:412-416` |
| [`/remote/quick-support`](remote-quick-support.md) | `components/remote/QuickSupportPage.tsx:674-676` |
| [`/remote/sessions`](remote-sessions.md) | `components/remote/SessionHistory.tsx:518` |
| [`/remote/tools`](remote-tools.md) | `components/remote/RemoteToolsPage.tsx:1036-1039` |
| [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) | `components/remote/VncViewerPage.tsx:222-225` |

### SF7. One tool has four names: File Transfer, Start File Transfer, Remote File Manager and File Browser.
- Rule: 4. Pages: 4.
- Cost: C. Size: S.
- Fix: one name on the card, the launcher, the page and the tab. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/remote`](remote.md) | `components/remote/RemoteAccessPage.tsx:31-44` |
| [`/remote/files`](remote-files.md) | `locales/en/pages.json:102` |
| [`/remote/files/[deviceId]`](remote-files-deviceId.md) | `locales/en/pages.json:101` |
| [`/remote/tools`](remote-tools.md) | `components/remote/RemoteToolsPage.tsx:1080` |

### SF8. The page is in neither the menu nor the palette; the way in is the card on Remote access.
- Rule: 11. Pages: 3.
- Cost: B. Size: S.
- Fix: palette entries for the four pages, with the words technicians use. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/remote/files`](remote-files.md) | `lib/__tests__/baselines/no-orphan-pages.txt:38` |
| [`/remote/quick-support`](remote-quick-support.md) | `lib/__tests__/baselines/no-orphan-pages.txt:39` |
| [`/remote/sessions`](remote-sessions.md) | `lib/__tests__/baselines/no-orphan-pages.txt:40` |

### SF9. The header names no device, or names it as plain text.
- Rule: 2. Pages: 3.
- Cost: B. Size: S.
- Fix: the device or network asset as a link in the header, with its hostname. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) | `components/remote/ProxyTunnelPage.tsx:414-416` |
| [`/remote/tools`](remote-tools.md) | `components/remote/RemoteToolsPage.tsx:1037-1039` |
| [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) | `components/remote/VncViewerPage.tsx:222-225` |

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file. The shared faults stand first within their group.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/endpoint-messages`](endpoint-messages.md) F1 | 9 | "Message retracted." appears while the retract still waits for the device. | A | S | |
| 2 | [`/extensions/[name]/[...path]`](extensions-name-path.md) F1 | 15 | When the list of extensions cannot be read, the page says it was not found or the extension is not enabled. | A | S | |
| 3 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F1 | 9 | Copy and Move fail for every file on a Windows device. | A | S | |
| 4 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F2 | 9 | A copy, move or delete that failed looks as if nothing happened. | A | S | |
| 5 | [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) F1 | 15 | A tunnel that failed to start says "Session expired"; the real reason stands hidden behind it. | A | S | |
| 6 | [`/remote/quick-support`](remote-quick-support.md) F1 | 15 | While the list loads, the page says "No support sessions yet." | A | S | |
| 7 | [`/remote/quick-support`](remote-quick-support.md) F2 | 15 | A session opened from a link is shown as waiting for the user until it has been read, or for as long as it cannot be read. | A | S | |
| 8 | [`/remote/quick-support`](remote-quick-support.md) F3 | 15 | Only the newest 50 sessions are listed, and the page does not say so. | A | S | |
| 9 | [`/remote/sessions`](remote-sessions.md) F1 | 15 | When the sessions cannot be read, the page shows no sessions and totals of zero. | A | S | |
| 10 | [`/remote/sessions`](remote-sessions.md) F3 | 15 | The page calls itself an audit log, but lists only your own sessions that have ended. | A | S | |
| 11 | [`/remote/sessions`](remote-sessions.md) F4 | 4 | Start times are in UTC, and nothing says so. | A | S | |
| 12 | [`/remote/tools`](remote-tools.md) F1 | 15 | Scheduled Tasks shows conditions and settings that are not the task's own. | A | S | |
| 13 | [`/remote/tools`](remote-tools.md) F2 | 15 | Services says "Dependent services: None" for every service. | A | S | |
| 14 | [`/remote/tools`](remote-tools.md) F3 | 15 | Scheduled Tasks shows the first 50 tasks and counts them as all. | A | S | |
| 15 | [`/remote/tools`](remote-tools.md) F5 | 15 | With two levels chosen, Event Log asks the device for the first only. | A | S | |
| 16 | [`/remote/tools`](remote-tools.md) F6 | 15 | Registry can show a large 64-bit number wrongly, and saving it writes the wrong number. | A | S | |
| 17 | [`/remote/tools`](remote-tools.md) F7 | 9 | When a task cannot be read, the panel and its buttons stay on the task opened before. | A | S | |
| 18 | [`/remote/tools`](remote-tools.md) F8 | 15 | A value the page does not know is shown as a known one. | A | S | |
| 19 | [`/remote/tools`](remote-tools.md) F11 | 15 | When the device cannot be read, nothing on the page says so. | A | S | |
| 20 | [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) F1 | 9 | A wrong password ends as "Failed to connect", without a word about the password. | A | S | |
| 21 | [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) F2 | 9 | When a session drops, the page goes to Remote access without a word. | A | S | |
| 22 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F4 | 15 | A folder is cut at 1,000 entries and the trash at 500, and the page does not say so. | A | M | |
| 23 | [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) F2 | 15 | The badge says "Connected" as soon as the frame loads anything, also an error page. | A | M | |
| 24 | [`/remote/sessions`](remote-sessions.md) F2 | 15 | The totals, the search and the dates cover only the newest 100 sessions, and the page does not say so. | A | M | |
| 25 | [`/remote/tools`](remote-tools.md) F4 | 15 | Event Log searches only the newest 50 events, and does not say so. | A | M | |
| 26 | 6 pages, [SF2](#shared-faults) | 15 | A read that failed is shown without a way to try again. | B | S | |
| 27 | 7 pages, [SF6](#shared-faults) | 10 | The page does not say which organization the device or the session belongs to. | B | S | |
| 28 | 3 pages, [SF8](#shared-faults) | 11 | The page is in neither the menu nor the palette; the way in is the card on Remote access. | B | S | |
| 29 | 3 pages, [SF9](#shared-faults) | 2 | The header names no device, or names it as plain text. | B | S | |
| 30 | [`/endpoint-messages`](endpoint-messages.md) F4 | 3 | A new message cannot be started here, and the empty list does not say where it is started. | B | S | |
| 31 | [`/extensions/[name]/[...path]`](extensions-name-path.md) F3 | 11 | No extension page can be found in the palette. | B | S | |
| 32 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F3 | 9 | A restore from the trash that failed is written in the Activity list as a success. | B | S | |
| 33 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F5 | 9 | Items that could not be deleted from the trash are not reported. | B | S | |
| 34 | [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) F3 | 9 | After Close the page says the session timed out. | B | S | |
| 35 | [`/remote/quick-support`](remote-quick-support.md) F4 | 9 | End stops a live session at once, without a question. | B | S | |
| 36 | [`/remote/quick-support`](remote-quick-support.md) F5 | 10 | The next session keeps the organization of the last one. | B | S | |
| 37 | [`/remote/quick-support`](remote-quick-support.md) F7 | 2 | Who started a session and why it ended are not shown. | B | S | |
| 38 | [`/remote/sessions`](remote-sessions.md) F6 | 5 | The average duration counts a session without a duration as zero. | B | S | |
| 39 | [`/remote/sessions`](remote-sessions.md) F7 | 9 | Export says nothing when it fails, and exports other rows than the screen shows. | B | S | |
| 40 | [`/remote/sessions`](remote-sessions.md) F10 | 3 | A row offers only the details; connecting again takes a visit to the device. | B | S | |
| 41 | [`/remote/tools`](remote-tools.md) F9 | 5 | Processes and Services stop at 500, and the tiles count only those. | B | S | |
| 42 | [`/remote/tools`](remote-tools.md) F10 | 9 | Changing the name of a registry value makes a second value and keeps the old one. | B | S | |
| 43 | [`/remote/tools`](remote-tools.md) F12 | 9 | When an agent restart takes too long, the notice disappears and nothing says that the wait was given up. | B | S | |
| 44 | [`/remote/tools`](remote-tools.md) F13 | 9 | After a registry key is created or deleted, the folder shows no keys at all until it is closed and opened again. | B | S | |
| 45 | [`/remote/tools`](remote-tools.md) F14 | 9 | Copy in the terminal says nothing, whether or not it copied. | B | S | |
| 46 | [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) F3 | 2 | Back and Disconnect lead to Remote access, not to the device. | B | S | |
| 47 | [`/remote/vnc/[tunnelId]`](remote-vnc-tunnelId.md) F4 | 9 | A clipboard that could not be sent is not reported. | B | S | |
| 48 | [`/endpoint-messages`](endpoint-messages.md) F2 | 6 | The list cannot be searched or filtered, not even by severity or date. | B | M | |
| 49 | [`/endpoint-messages`](endpoint-messages.md) F3 | 2 | Who sent a message is not shown. | B | M | |
| 50 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F6 | 12 | The open folder, the sort order and the trash view are lost on reload and cannot be shared. | B | M | |
| 51 | [`/remote`](remote.md) F1 | 11 | A search for "rdp" or "remote desktop" leads here, and the page offers no remote desktop. | B | M | |
| 52 | [`/remote`](remote.md) F2 | 13 | The overview shows no sessions, neither open ones nor the last ones. | B | M | |
| 53 | [`/remote/quick-support`](remote-quick-support.md) F6 | 6 | The list has no search and no filter by status. | B | M | |
| 54 | [`/remote/sessions`](remote-sessions.md) F5 | 6 | The "File Transfer" type finds only sessions that never connected, and VNC and proxy sessions are not listed. | B | M | |
| 55 | [`/remote/sessions`](remote-sessions.md) F8 | 12 | The filters, the page and the open session are lost on reload and cannot be shared. | B | M | |
| 56 | [`/remote/sessions`](remote-sessions.md) F9 | 6 | There is no filter by status, so failed sessions cannot be picked out. | B | M | |
| 57 | [`/remote/tools`](remote-tools.md) F16 | 12 | Only the open tab is kept in the address; the search, the filters and the open folder in a tab are lost on reload. | B | M | |
| 58 | 5 pages, [SF1](#shared-faults) | 13 | The page header is made by hand, not with `PageHeader`. | C | S | |
| 59 | 3 pages, [SF3](#shared-faults) | 14 | Dialogs and side panels are made by hand, some with a close button that has no name. | C | S | |
| 60 | 4 pages, [SF4](#shared-faults) | 4 | A heading shows the name of its own text: "Error Title", "Details Title", "Session Title". | C | S | |
| 61 | 4 pages, [SF5](#shared-faults) | 4 | Dates are written with the browser's format or an own one, not the shared one. | C | S | |
| 62 | 4 pages, [SF7](#shared-faults) | 4 | One tool has four names: File Transfer, Start File Transfer, Remote File Manager and File Browser. | C | S | |
| 63 | [`/endpoint-messages`](endpoint-messages.md) F5 | 4 | The menu says "Messages", the page says "Endpoint messages"; everywhere else the thing is a device. | C | S | |
| 64 | [`/extensions/[name]/[...path]`](extensions-name-path.md) F2 | 9 | A message an extension sends as information is shown as a success. | C | S | |
| 65 | [`/extensions/[name]/[...path]`](extensions-name-path.md) F4 | 4 | The frame's texts are English in every language, and every extension has the browser title "Extension". | C | S | |
| 66 | [`/remote/files/[deviceId]`](remote-files-deviceId.md) F7 | 5 | The boxes that select files cannot be reached with the keyboard. | C | S | |
| 67 | [`/remote/files`](remote-files.md) F1 | 15 | A partner with no organizations is told "No online devices are available." | C | S | |
| 68 | [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) F4 | 12 | The target in the header comes from the link; a link without it shows a dash. | C | S | |
| 69 | [`/remote/proxy/[tunnelId]`](remote-proxy-tunnelId.md) F5 | 4 | The page shows a tunnel id and says "tunnel" where the technician opened a device's web page. | C | S | |
| 70 | [`/remote/quick-support`](remote-quick-support.md) F8 | 4 | The form says "Attribute to customer" where the product says organization. | C | S | |
| 71 | [`/remote/sessions`](remote-sessions.md) F11 | 13 | The table cannot be sorted. | C | S | |
| 72 | [`/remote/sessions`](remote-sessions.md) F12 | 2 | The user, and the device in the details, are plain text. | C | S | |
| 73 | [`/remote/tools`](remote-tools.md) F15 | 4 | Some texts are English in every language. | C | S | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; not run in the app.

- S9, from a printer row, open the printer's own web page through the proxy: partly. The row on the Printers page has no such action; its name opens the printer's record (`components/monitoring/printers/PrinterSuppliesTable.tsx:14`, `:55`, `components/monitoring/printers/PrinterUsageTable.tsx:40`). The button is in the record's header (`components/devices/networkDevice/NetworkDeviceHeader.tsx:140`) and opens the page in a new tab (`components/devices/networkDevice/ProxyConnectPopover.tsx:272`). `grep -rni proxy components/monitoring/printers components/devices/list` finds nothing
