## State
Finished. Eight lists walked. No product code is changed on any branch.

# Fourth walk: devices, networks, remote tools and lists

Start commit: `498b778c33` (`origin/fix/shared-parts-joined-60`).

| List | Steps walked | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| `device-actions-one-way` | 10 | 9 | 1 (step 10) | 0 |
| `device-record-and-shared-second-walk` | 8 | 8 | 0 | 0 |
| `networks-and-remote-after-the-walk` | 8 | 8 | 0 | 0 |
| `device-parts-after-the-third-walk` | 7 | 6 | 1 (step 6, one of its pages) | 0 |
| `device-times-and-boxes` | 7 | 7 | 0 | 0 |
| `repairs-devices-and-backup` | 9 | 7 | 2 (steps 4 and 6) | 0 |
| `lists-and-windows-after-the-third-walk` | 6 | 6 | 0 | 0 |
| `pages-fit-in-german` | 8 | 8 | 0 | 0 |
| **Sum** | **63** | **59** | **4** | **0** |

The brief counts 68 steps. The eight reports hold 63 numbered steps, and all 63 were walked. No real agent was connected, so answers of a device were made up in the browser; each such step says "answer made up" below. Those steps prove the page, not the agent or the server.

Paths are below `apps/web/src/components/` unless they start with `apps/`, `locales/` or `styles/`. Screenshots stayed on the machine; the names are given for reference only.

# Findings, worst first

Sizes: S is some lines, M is half a day, L is more. "Tried" means: put into the running product, seen to work in the browser, and taken back. No test suite was run for these tries.

## Steps that do not hold

**1. After a removal the whole table leaves the page, and the place in the list is lost.** (`repairs-devices-and-backup`, step 6.) Size S.
- What a person does: removes a device on its own page, goes back to `/devices`, scrolls down, and lets Undo run out.
- Sees: the table is gone for about 0.2 seconds, then comes back without the row. The page jumps to the top (scroll position 600 before, 0 after). The same after "Delete permanently". Every other use of `refreshKey` or `reloadKey` on this list goes the same way.
- Expected: only the row goes away.
- Cause: `devices/list/DeviceListView.tsx:1333` gives `ObjectList` a `key` of `refreshKey:reloadKey`, so each refresh builds the list from nothing.
- Repair, tried: `refreshToken={...}` in place of `key={...}`, same value. The table stayed, the scroll position stayed at 600, and `POST /devices/query` was sent again. To check when it is built: what stays ticked, because the `key` also emptied the selection.
- Proof: `fl0`, `fl1`.

**2. "Ask an administrator to add one." stands directly above an "Add" menu that works.** (`repairs-devices-and-backup`, step 4.) Size S.
- What a person does: has `devices:write` but not `organizations:write`, and opens `/devices` for an organization without devices.
- Sees: "No devices you can see yet. Ask an administrator to add one." and below it "Add" with two entries that work. After "Add device" by link (`#add-device`) the repaired sentence about the agent stands above the list, and the old one still stands in the middle: two sentences that contradict each other. The same in German and French at 375 pixels, where both sentences wrap well.
- Cause: the repair reached the sentence above the list (`devices/DevicesPage.tsx:2301`), not the empty list (`:2340`).
- Repair, tried: at line 2340, when `installDenied` and `canWriteDevices`, use `devicesPage.addAgentNoAccess` with `add: t('devicesPage.addMenu.trigger')`. With `#add-device` the same sentence then stands twice, so leave the upper one out while the list is empty.
- Proof: `f1280len-4`, `f375lde-4`, `f375lfr-4`.

**3. "Remove" and "Save" touch on a policy tab.** (`device-parts-after-the-third-walk`, step 6, tab Automations.) Size S.
- At 360 pixels "Remove" ends at x 146 and "Save · reaches … devices" begins at x 146. The other pages of this step hold.
- Files: `configurationPolicies/featureTabs/FeatureTabShell.tsx:450`, the footer of all policy tabs. In the same file, line 376, the header has no gap either: on Monitors at 1280 the description touches the badge "Not set".
- Repair: `flex flex-wrap items-center justify-between gap-3` at 450 (tried: "Save" goes to its own line, 12 pixels below). At 376 `gap-3`, and `shrink-0` on the badge (not tried).
- Proof: `d360den-6-automation`, `d1280len-6-monitors`, `r-foot`.

**4. An empty last column "Row actions" for a person who may only read.** (`device-actions-one-way`, step 10.) Size S.
- `/devices#class=agent` as a person with only `devices:read`: every row ends in an empty cell of 24 pixels that stays in place while the table scrolls.
- Cause: `shared/list/ObjectList.tsx:667` asks only whether an action is permitted, not whether any row shows one.
- Repair, tried: also ask `!data.rows.length || data.rows.some((row) => visibleRowActions(actions, row, can).length > 0)`, with `data.rows` in the dependencies. The column went for the reader and stayed for an administrator. Do not use `everyRow` there: it is null for lists that the server pages.
- Proof: `a1280len-10`.

## Other findings

**5. In dark, the box that a chart shows under the mouse is white with almost white text.** Size S.
- Measured on Boot Performance: background `rgb(255, 255, 255)`, text `rgb(232, 234, 238)`. The date cannot be read.
- Cause: `styles/globals.css:33152`. `chart-tooltip` looks for `.recharts-default-tooltip` inside itself, but `wrapperClassName` puts both classes on the same element. The class is used in ten files (performance, boot, storage, security, antivirus, reports, AI pages), so the same is expected there; only Boot Performance was looked at.
- Repair, tried: `&.recharts-default-tooltip, & .recharts-default-tooltip { … }`. Background then `rgb(19, 23, 32)`.
- Proof: `e1280den-5-6`.

**6. Names on the cards of the device grid have almost no room.** Size M.
- The name has 60 pixels for a computer and 31 for a network device at 1280, 73 and 44 at 360, beside "Connect" or "Open Web UI". Most names are cut after three to seven letters.
- File: `devices/DeviceCard.tsx:305-330`. Repair (not tried): let the header wrap, or give the buttons a line of their own.
- Proof: `a1280len-1c-grid`, `n390-gridnet`.

**7. In every language but English, moving between pages ends in a React hydration error in the console.** Size M.
- Seen in German on `/scripts`, `/remote`, `/discovery`, `/dns-security`, `/tickets`, `/alerts` and `/organizations`, when a link inside the product is used. The server draws English while the browser already speaks German, so the part is thrown away and drawn again.
- File: `apps/web/src/lib/i18n/index.ts`, `startNewFrameInEnglish` returns early when the frame stays. Found by reading and by the console; no repair tried. Seen on the development server only.

**8. Boot Performance, and the planned restart, show site times without naming the zone.** Size S.
- The browser was in New York and the site in Kolkata: "3:30 PM" stands there without a word, while Event Log, Alerts and IP history do name the zone. The badge of a planned restart and its question "Cancel" do not name it either, and the badge shows the time only under the mouse.
- Files: `devices/DeviceBootPerformanceTab.tsx`, `RebootScheduledBadge.tsx`, `CancelRestartButton.tsx`. Repair: the sentence that the other tabs use (`DeviceZoneNote`).
- Not clear: for a site in UTC the boot times appeared in the browser's zone. UTC is also the database's default for a new site, so this may be meant as "not set". Worth a question to the owner.

**9. Dashboard: a hole where the alerts were.** Size S.
- A person without `alerts:read` sees two thirds of a row empty, with "Fleet Status" alone at the right (1280 pixels; on a phone only a gap of double height).
- File: `dashboard/DashboardPage.tsx:360-378`. The cell of `AlertsFeed` stays when its content goes. Repair (not tried): draw that cell, and the three columns, only when the alerts are drawn.
- Proof: `g1280len-3-after`.

**10. The Backup tab asks five times for what the server always refuses.** Size S.
- A person with only `devices:read`: `/backup/status`, `/jobs`, `/snapshots`, `/seed-series` and `/providers/devices` answer 403, five red lines in the console, and two messages on the page.
- Files: `backup/DeviceBackupTab.tsx`, `backup/ExternalBackupCard.tsx`. Repair: ask `can('backup', 'read')` first and say it once.
- The external card also shows "Unlink" to a person without the right to change it (`ExternalBackupCard.tsx:245`; seen with a made-up card). The server refuses it, so the button only fails. Repair: show it only with `backup:write`.

**11. `/devices` asks for `/orgs` and `/orgs/sites` although the person may not read them.** Size S. Two red lines in the console at each load for a person with only `devices:read`. File: `devices/DevicesPage.tsx:603-604`.

**12. Wrong or missing words in German.** Size S.
- `locales/de-DE/devices.json:821`: `bootsTracked` is "Stiefel verfolgt" (footwear). Meant: "Systemstarts erfasst".
- Patches: the column "Update" is called "Aktualisieren" (the verb).
- Columns of devices: the group "Hardware" is called "Geräte".
- "Angefordert von ein Benutzer" (Queued actions).
- "Laden Sie URL herunter" for the field "Download URL".
- Tags card of a device: title "Schlagworte", text "Keine Tags".
- Still English: "12 logs", "(Completed)", and the warning about `titleTemplate` and `messageTemplate` at the old rules, which is hard to read in English too.
- Delivery of alerts, "Diesen Regelsatz testen": "Organisationsstandard: Everything else", while the row above is called "Alles andere". The name is stored in English (`apps/api/src/services/delivery/routingRuleWrites.ts:16`); the preview (`alerts/delivery/DeliveryRuleSetPreview.tsx`) should use the page's own word for the default row.
- "duty@example.com+1 mehr": the space before "+" is missing in `de-DE`, `es-419` (1005) and `tr-TR` (1005) of `alerts.json`, key `moreCount`.
- One thing, several names: alerts are "Warnung", "Alarm" and "Warnmeldung"; monitors are "Monitore", "Überwachungen" and "Überwachungsmonitor"; anomalies are "Erkenntnisse" and "Befunde".

**13. The file scan banner.** Size S. `devices/DeviceFilesystemTab.tsx:318-326`.
- It shows the state's raw name: "Scan running (sent)", in German "Scan läuft (sent)".
- It has fixed light colours, so it is a light blue box in dark. Proof: `f360den-5-first`.

**14. Focus falls away after a button.** Size S.
- Disk cleanup, by keyboard: after "Check available actions" the focus is on the page's body (`devices/filesystem/SystemCleanupPanel.tsx:372-380`; the button is disabled while it holds the focus).
- Occurrences: "Cancel" in the form of "Mark delivered" puts the focus on the whole drawer and not on the button, so a keyboard person begins at the top of 19 rows (`deliverables/OccurrenceDrawer.tsx:188`, `closeAction`).

**15. Disabled bins in an email channel stay bright red** for a person who may only read (`alerts/NotificationChannelForm.tsx:465-471`, no `disabled:opacity-50`). Size S. Proof: `d1280len-5-channel`.

**16. Messages touch the left edge of a phone.** At 360 pixels a wide message goes from x 0 to 336, with 24 pixels free at the right only (`shared/Toast.tsx:400-412`). Repair (not tried): `max-width: calc(100vw - 3rem)`. Size S. Proof: `b360den-4-toast`, `f360den-5-toast`.

**17. Small things, all S.**
- `/alerts`: the fixed column "Actions" has another background than its row under the mouse, and a darker head (`alerts/AlertList.tsx`).
- `/alerts`: the number beside "Alerts" in the side bar stays the same after an alert is resolved, until the next load.
- `/alerts/delivery`, English, 360: in the row "Everything else" the text has about 115 pixels beside "Edit" and "Use partner default", so its last sentence takes seven lines. In German the buttons go below and the text has the whole width.
- Export of scripts at 1280: the sentence stands beside "Select all" while few are chosen, and goes below it when the number has three digits. The list then moves down by a line.
- Registry on a phone: the line with the number of values stands below all values (1500 rows), so nobody sees it. At 1280 it stays in place.
- OS cleanup panel: fixed bluish colours in dark (`slate-*` classes in `SystemCleanupPanel.tsx`).

# Packages

No two packages touch the same file.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Device list | 1, 2, 4, 11 | `devices/list/DeviceListView.tsx`, `devices/DevicesPage.tsx`, `shared/list/ObjectList.tsx` | S |
| B. Device cards | 6 | `devices/DeviceCard.tsx` | M |
| C. Device tabs | 8, 13, 14 (cleanup), 17 (cleanup colours, registry) | `devices/DeviceBootPerformanceTab.tsx`, `RebootScheduledBadge.tsx`, `CancelRestartButton.tsx`, `DeviceFilesystemTab.tsx`, `devices/filesystem/SystemCleanupPanel.tsx`, `remote/RegistryEditor.tsx` | S |
| D. Backup tab | 10 | `backup/DeviceBackupTab.tsx`, `backup/ExternalBackupCard.tsx` | S |
| E. Shared looks | 3, 5, 16 | `configurationPolicies/featureTabs/FeatureTabShell.tsx`, `styles/globals.css`, `shared/Toast.tsx` | S |
| F. Alerts and dashboard | 9, 12 (preview of the rule set), 15, 17 (alerts) | `dashboard/DashboardPage.tsx`, `alerts/*` | S |
| G. Words | 12 (the rest) | `locales/*` only | S |
| H. Language at the change of pages | 7 | `lib/i18n/index.ts` | M |
| I. Drawer and export | 14 (occurrences), 17 (export) | `deliverables/OccurrenceDrawer.tsx`, `scripts/ScriptBundleImport.tsx` | S |

If C or F need new words, G adds them to `locales/*`, or C and F go after G.

# Single steps

Each list was walked in light, English, 1280 x 800; then its pages in dark at 360 x 740 and in German at 1280. Exceptions are named.

**`device-actions-one-way`**
1. Holds. 2. Holds (on the phone only as far as the menu on the device's own page). 3. Holds (answer of the wake request made up). 4.–9. Hold. 10. **Does not hold**, finding 4.

**`device-record-and-shared-second-walk`**
1. Holds, with the browser's own choosing events imitated, because the native list of choices cannot be driven here. 2. Holds. 3. Holds. 4. Holds for "Suppress"; "Resolve" has no Undo. 5. Holds. 6. Details holds; the Backup tab has finding 10. 7. Holds (answers made up). 8. Holds.

**`networks-and-remote-after-the-walk`**
1. Holds (answers of the file browser made up). 2. Holds at 1920; at 1280 three columns give way while a task is open. 3. Holds at 360. 4. Holds as administrator and as a person who reads only. 5. Holds. 6. Holds; an approved device shows no mark in the window, only in the list. 7. Holds ("Unknown site" seen with a made-up row). 8. Holds. At 360 steps 7 and 8 were seen only as far as "Select an organization".

**`device-parts-after-the-third-walk`**
1. Holds. 2. Holds. 3. Holds. 4. Holds. 5. Holds; side finding 15. 6. Monitors, software and the finding with unreadable runs (answer made up) hold; Automations **does not hold** at 360, finding 3. 7. Holds.

**`device-times-and-boxes`**
1. Holds. 2. Holds; the zone is not named, finding 8. 3. Holds. 4. Holds; only the vulnerabilities, event log, alerts and IP history were looked at. 5. Holds; side finding 5. 6. Holds. 7. Holds.

**`repairs-devices-and-backup`**
1. Holds (answers after 7 seconds made up): asked at 1.9 s, answered at 8.9 s, asked again at 13.9 s. Not walked in German.
2. Holds on all four pages, also at 375 pixels in dark: error with "Retry", no word of a missing right, Retry by keyboard, focus stays in the page. Backup shows the page below the error. Not walked in German.
3. Holds (answers made up), all three rounds.
4. **Does not hold**, finding 2. Walked in English at 1280 and in German and French at 375, not in dark.
5. Holds (answers made up), all three rounds.
6. **Does not hold**, finding 1. The row goes, both after "Remove" and after "Delete permanently". When the agent's uninstall is still waiting, the deletion is refused with a message, as meant. English at 1280 only.
7. Holds (tunnel answers made up). English at 1280 only: on a phone the button "Connect Desktop" is not among the visible buttons.
8. Holds (answers made up), at 1280 in both languages; on a phone see finding 17.
9. Holds, English and German at 1280. On the phone the script did not reach the organization in the switcher, so not walked there.

**`lists-and-windows-after-the-third-walk`**
1. Holds, all three rounds; side finding 17. 2. Holds, all three rounds; side finding 14. 3. Holds, in light and in dark at 360, not in German; side finding 9. The first refresh sends two requests that are refused. 4. Holds, all three rounds. 5. Holds in English and German, also after a load. 6. Holds, all three rounds.

**`pages-fit-in-german`**
1. Holds, German at 360 and 1280, English at both. 2. Holds. 3. Holds (answer made up). 4. Holds. 5. Holds, both languages. 6. Holds at 1024. 7. Holds. 8. Holds (the state of the move made up): the text goes from 895 to 973, the badge from 886 to 982.

# Not reached

- Nothing with a real agent: no command was run on a device.
- Screens in other languages than English and German, except the one French page.
- Charts in dark other than Boot Performance (finding 5).

# How the product came up

- The Docker service was not running and was started by hand. The images could not load packages through this machine's network proxy, so own base images with the proxy's certificate were built, and the containers of the build used the host's network.
- `BREEZE_WT_CADDY_PORT` was set to 18080.
- The topology pages need `topologyFeatureFlags` (materialization and ui) in the organization's settings; `docs/agents/local-stacks.md` does not say so.
- A background job resolves a finding that was made by SQL, so it has to be made again right before it is used.
- All names in the data are invented, all addresses end in `example.com`.
