## State

Finished

# Second walk: devices, networks and remote tools

Start: `origin/fix/shared-parts-joined-48` (`41faf776ee`). No product code was changed. 9 lists, 73 points. 69 hold, 1 does not hold, 3 could be walked only in part here. 24 findings beside the steps and from them, all seen in a real browser.

**Worst first:** on a phone the File Browser pushes "Upload" and "Empty Trash" past the edge (1); taking a suggestion of the browser throws an error on the page (2); the settings window of a network device has no close button (3, the one point that does not hold).

## Lists

"Part": a piece of the point was not reached; what was reached holds.

| List | Points | Hold | Do not hold | Part | Not here |
|---|---|---|---|---|---|
| `device-and-drawer-say-it-first` | 8 | 8 | 0 | 0 | 0 |
| `device-page-for-readers` | 10 | 9 | 0 | 1 (8) | 0 |
| `device-record-asks-and-knows` | 11 | 11 | 0 | 0 | 0 |
| `dns-schedule-and-version-filter` | 8 | 7 | 0 | 1 (7: Firefox, phone) | 0 |
| `network-device-for-readers` | 9 | 8 | 1 (2) | 0 | 0 |
| `networks-printers-and-monitors` | 8 | 8 | 0 | 0 | 0 |
| `remote-tools-on-a-phone` | 7 | 7 | 0 | 0 | 0 |
| `agent-sessions-and-tunnels` | 4 | 3 | 0 | 1 (3: mobile app) | 0 |
| `browser-tests-found-pages` | 8 | 8 | 0 | 0 | 0 |
| **Sum** | **73** | **69** | **1** | **3** | **0** |

The brief names 14 points for `remote-tools-on-a-phone` and 7 for `browser-tests-found-pages`; the lists have 7 and 8 numbered steps, and those were walked.

Passes: each list once in light, English, 1280x800, or the width the step names. Then 19 main pages and 8 windows or states in dark at 360x740, and 19 pages and 2 windows or states in German at 1280.

## Findings, worst first

S = under an hour, M = half a day. Paths without a folder are in `apps/web/src/components/`. "Tried" means: put into the running copy, seen to work, taken back. The names after "Shot" are files on the machine; they are not in this branch.

1. **File Browser on a phone: buttons run past the edge and cannot be reached.** At 360, Trash open, one item ticked (made-up files). "Upload" stands at 348-443, "Empty Trash" at 307-399, the refresh of the trash at 407-427; the card cuts them and does not scroll. "Restore Selected (1)" and "Delete Permanently (1)" spill out of their buttons. Expected: every button whole. `remote/FileManager.tsx:1036` and `:1045`, `remote/TrashView.tsx:368`. Repair, tried in both: `flex-wrap` and `gap-2` on the header row, `flex-wrap [&>button]:shrink-0` on the two button rows. S. Shots D-t1, F-1.
2. **Taking a suggestion of the browser throws an error on the page.** In the Software Version filter, choose an entry of the suggestion list: red line "Cannot read properties of undefined (reading 'length')". The browser then sends a `keydown` without `key`; autofill can do the same. Seen twice. `apps/web/src/lib/keyboard/bareKeyGuard.ts:55`. Repair, tried with such an event: `typeof event.key === 'string' && event.key.length === 1 && ...`. S.
3. **The settings window of a network device has no close button** (`network-device-for-readers`, point 2, does not hold). The point says "close" can be reached with Tab. Tab goes through Identity, Monitoring, Link, Danger and there is nothing else; only Escape or a click beside the window closes it. For a person who may edit, Cancel is off until something was changed. Repeated in fresh browsers. Other windows, such as Edit Discovery Profile, have an X. `devices/networkDevice/settings/NetworkAssetSettingsModal.tsx:72`. Repair, tried: in the head an X button with `onClick={onClose}` and `aria-label={t('common:actions.close')}`. S. Shots 5-2, F-4.
4. **Network map on a phone: "Done editing" runs off the screen** (316-410 at 360). `discovery/NetworkTopologyMap.tsx:1401`. Repair, tried: `flex flex-wrap items-center gap-2`. S. Shots 6-4n, D-t4, F-2.
5. **DNS integrations on a phone: the error of the last sync stands in two or three letters a line, half under the buttons.** `dnsSecurity/DnsSecurityIntegrationsTab.tsx:394` and `:445`. Repair, tried: `min-w-48` on the cell, and `sm:sticky sm:right-0` in place of `sticky right-0`. The table then scrolls sideways. S. Shots D-d8, F-5.
6. **Wrong words.** All in `apps/web/src/locales/`.
   - German, Network changes: the filter for sites says "Alle Seiten" (all pages), `de-DE/discovery.json:603`. It must be "Alle Standorte".
   - German, the same page: "Schurke" (villain) for a rogue device, `:405` and `:621`. Line 399 already says "Nicht autorisiertes Asset". French has "Voleur" (thief) in both files, Turkish "haydut" and "Sahtekar", on the same lines. French and Turkish were read in the files, not seen.
   - German, map: "Passt" (it fits) for the button "Fit", `:640`; "Einpassen".
   - German, Network: the button says "Verwalten Sie Netzwerkprüfungen", `de-DE/common.json:2369`; "Netzwerkprüfungen verwalten".
   - German, Remote Tools: "Registrierung" (sign-up) for the Windows registry, `de-DE/remote.json:669`, `de-DE/devices.json:6535`; "Registry".
   - Turkish: "Site" in the settings of a network device, "Konum" in the lists.
   - English, in the trash: "Permanently delete 1 item(s)?". AdGuard Home help, English and German: the program words "(apiKey)" and "(apiSecret)".
   - English: the record of a network device says "Probe now" (`en/devices.json:3653`), the lists say "check now".

   S together.
7. **Program words on the page in every language.** (a) After a topology template is applied: "completed", "applied" (`topology/TopologyTemplateApply.tsx`, `operation.state` and `site.state`, last lines). (b) Anomaly card: "spike" (`devices/AnomalyEpisodeCard.tsx:122`, `devices/DeviceAnomaliesPanel.tsx:255`). (c) Details, hardware: "8 cores / 16 threads" (`devices/DeviceInfoTab.tsx:1317`). (d) Trust Center, German page: "Not met", "Not assessed" (the label comes ready from `packages/shared/src/trustCenter/evaluate.ts:136`; the page has the state itself). Repair: translate by the state. S each, (d) M. Shots 6-6d, G-j, G-2, G-g.
8. **Lists with row buttons: the head of the last column is a darker grey block**, on every shared list. `shared/list/ListTable.tsx:103`. Repair, tried in light and dark: `bg-[color-mix(in_srgb,var(--color-muted)_40%,var(--color-card))]` in place of `bg-muted`. Also, the tint of a ticked row stops before the buttons (`:246`, `:284`, `bg-card`); not tried. S. Shots 1-7, 3-4, F-6.
9. **Organization users, German, 1280: the e-mail address is broken into five lines** ("aview / er@e / xampl / e.co / m"); two lines in English. `organizations/record/OrgUsersTab.tsx`. Repair: a minimum width for the column. Not tried. S. Shot G-h.
10. **Software Version filter asks the server with an empty version** and gets a red 400 while the person is still typing. `devices/FilterPreviewFooter.tsx:64`. Repair: no request before name and version are both there. Not tried. Also, Enter in the version field does nothing; only the button Apply does. S.
11. **File Browser in the light theme keeps fixed dark colours:** the active "Trash" button (`remote/FileManager.tsx:1118`), "Activity (1)" (`:1226`), the menu of a file (`:1601-1617`) and the whole File Activity panel (`remote/FileActivityPanel.tsx:90-116`). Repair: the tokens `TrashView.tsx` uses. Not tried. S-M. Shots 7-4, 7-4r.
12. **Network device, dark: the type mark "Switch" can hardly be read** (contrast 2.4). `networkAssets/assetTypes.ts:107`. Repair, tried for the switch: `dark:text-cyan-300`. The `color` of the other types has no dark step either (read in the code). S. Shots D-d9, F-3.
13. **Baselines tab of Network Discovery shows the raw id of the site** when the names of sites are not available to the person. `discovery/NetworkBaselineList.tsx:69` falls back to `baseline.siteId`. Repair: a dash or "Unknown site". S.
14. **Details tab for a reader: "No responsible contacts · Assign"**, though the person cannot assign. `devices/DeviceAssetRecord.tsx`. Repair: "Assign" only with the right to write. S. Shot 2-1.
15. **Backup tab without the right to see backups: two sentences run together:** "Could not load external backup status You don't have permission to view this." `backup/ExternalBackupCard.tsx:115-118`. S. Shot 2-4.
16. **OS cleanup.** (a) After the run is confirmed by keyboard the focus falls to the page body (`devices/filesystem/SystemCleanupPanel.tsx:338`); repair: focus the running line, as after Cancel. (b) The result reads "C:: 1.4 GB freed", with two colons, because the drive name brings its own (`:510`); repair: cut a colon at the end of the name. S. Shots 3-8b, G3-de9.
17. **A message with a button and the F8 hint is squeezed to seven short lines.** `shared/Toast.tsx:240-283`. Repair: the button below the text. S. Shot 1-1b.
18. **A tab chosen from "More" can push the strip past its box.** Organization record, German, 1280: "Vertrauenszentrum" ends at 1290, its arrow is cut by the window. Likewise IP History on the device record by about 16 pixels. `shared/OverflowTabs.tsx:192-212`: the width kept free is that of "More", not that of the chosen tab, which is wider (the cause is read in the code). Not tried. S-M. Shots G-g, 8-2.
19. **Monitor, tab Activity, German, 1280: "Richtlinie öffnen" is cut by the held button column** and the operating system lies under it. The same cut stands on the Network page ("Antwortet · Scan v"). The table scrolls. Repair: a shorter button text than "Episoden anzeigen", or fewer columns by default. S. Shots G3-mon, G-a.
20. **Group card on a phone: "Devices" and "Drag devices between groups" touch.** `devices/DeviceGroupsPage.tsx:1112`. Repair: add `gap-2`. S. Shot D-d7.
21. **Scheduled Tasks with a task open, 1280:** dates stand in five lines, "LAST RESUL", "Succes" are cut. S. Shot 7-3.
22. **First focus.** Execution Details opens with the focus on "Stop"; the new DNS policy window starts on the second field while Integration above it is not chosen. S. Shots 1-5b, 4-1.
23. **Topology configuration panel: fields and buttons are in a larger type than the rest.** S. Shot 6-6d.
24. **Red 403 lines for people with few rights.** `/backup/jobs` for Org Viewer and for a role with `devices:read` only; for the latter also `effective-settings`, `partners/me` and `sites`. Nothing is missing on the page. Repair: ask only with the right. S-M.

## Packages

No two packages touch the same file.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Remote tools on a phone and in light | 1, 11, 21 | `remote/FileManager.tsx`, `remote/TrashView.tsx`, `remote/FileActivityPanel.tsx`, the scheduled tasks component | M |
| B. Shared parts | 2, 8, 17, 18 | `lib/keyboard/bareKeyGuard.ts`, `shared/list/ListTable.tsx`, `shared/Toast.tsx`, `shared/OverflowTabs.tsx` | M |
| C. Networks | 3, 4, 5, 12, 13, 22 (DNS policy), 23 | `NetworkAssetSettingsModal.tsx`, `NetworkTopologyMap.tsx`, `dnsSecurity/*`, `assetTypes.ts`, `NetworkBaselineList.tsx`, the topology configuration panel | M |
| D. Device record and lists | 7b, 7c (code), 10, 14, 15, 16, 20, 22 (Execution Details), 24 | `AnomalyEpisodeCard.tsx`, `DeviceAnomaliesPanel.tsx`, `DeviceInfoTab.tsx`, `FilterPreviewFooter.tsx`, `DeviceAssetRecord.tsx`, `ExternalBackupCard.tsx`, `SystemCleanupPanel.tsx`, `DeviceGroupsPage.tsx` | M |
| E. Words and organization | 6, 7a, 7d, 9, 19, and the new keys for 7b and 7c | `locales/**`, `TopologyTemplateApply.tsx`, `trustCenter/*`, `OrgUsersTab.tsx` | M |

E goes before D, or D leaves its new keys to E.

## Single steps

"Made up" means the answer of the server or the device was given by the test (`page.route`).

**`device-and-drawer-say-it-first`**: 1 holds, made up (see 17). 2 holds. 3 holds. 4 holds, also at 390: Cancel ends at 344, the long name is cut with its full text in the tooltip. 5 holds, keyboard. 6 holds. 7 holds. 8 holds. What a screen reader says was read from the page's names, not heard.

**`device-page-for-readers`**: 1 to 7 hold. 8 in part: one of its sentences was not seen by itself, the rest holds. 9 holds. 10 holds, with an Org Technician.

**`device-record-asks-and-knows`**: 1 to 4 hold. 5 holds: Disk Cleanup and Time each have one line with the reason and no button. 6, 8 and 9 hold, made up. 7 holds. 10 holds. 11 holds in German and French at 360 (point 8 made up; see 16b).

**`dns-schedule-and-version-filter`**: 1 holds. 2 holds, the list was cut down to one integration by a made-up answer. 3 holds at 1280 and 375 in English and for all five providers in German at 1280. 4 to 6 hold, 5 also with a double click and Escape. 7 in part: holds in Chromium with mouse and keyboard; Firefox and a real phone are not possible here (see 2). 8 holds.

**`network-device-for-readers`**: 1 holds. 2 does not hold, see 3; the line at the top, the locked fields and dark mode are as written. 3 to 9 hold, 9 in German and Turkish.

**`networks-printers-and-monitors`**: 1 to 3 hold. 4 holds, also while editing and at 360, light and dark (see 4). 5 holds in English and German, for both monitors (see 19). 6 to 8 hold.

**`remote-tools-on-a-phone`**: 1 to 4 hold, made up; 4 in light and dark (see 1 and 11). 5 holds: the card stands at 24-312, from the tab Details too. 6 holds: 39-327, and the card after a "no" is whole; the "no" was made up. 7 holds.

**`agent-sessions-and-tunnels`**: 1, 2 and 4 hold. 3 in part: holds in the web, the mobile app is not possible here.

**`browser-tests-found-pages`**: 1 holds at 1280x720, by wheel and Tab, candidate made up. 2 holds at 360x640, parked device and the switch of the page made up. 3 and 4 hold. 5 holds in English and German: Scan, UniFi, Manual; the export keeps the stored words. 6 holds: no "Copy link" before publishing, it comes with publishing and goes with unpublishing. 7 holds: no mail server; the menu lies over the message, F8 brings the message to the front with "Copy link" focused. The entry is called "Resend invite". 8 holds.

## Not reached

- A real device, a real desktop viewer, a screen reader, Firefox, a phone and the mobile app.
- Assigning or reattaching to the end: the windows were opened and read; the final button was not pressed, since the device was made up.
- Dark at 360 and German at 1280 cover the main pages and windows, not every step again.

## How the stack was brought up

`docs/agents/local-stacks.md` and the `worktree-stack` skill fit, apart from this:

- The Docker service had to be started by hand.
- Behind a proxy with its own certificate, the images need base images that carry the certificate; they were built by hand with `--build-context` and the host network.
- The `.env` came from the list in the CI job `portal-dev-e2e`, plus `AI_ENABLED=true`, `FORCE_HTTPS=false` and the preview features.
- `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`. A sign-in with curl is refused without the binding the page sets, so the API was called from the signed-in browser.

The stack was taken down and the `.env` deleted.
