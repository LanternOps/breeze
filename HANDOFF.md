## State
Done. Branch `fix/device-times-and-boxes`, from `origin/fix/shared-parts-joined-53`. No pull request is open.

| Point | Result |
| --- | --- |
| 1. Device pages use the zone of the site | **Fixed now** in the tabs of `W/devices/`. Parts that live in other folders are left on the zone of the browser; their lines are below. |
| 2. Boot performance: words and legend | **Fixed now** |
| 3. Long names in "Pending Third-Party Updates" | **Fixed now** |
| 4. Empty tick boxes and radio buttons in the light theme | **Fixed now** |
| 5. Pale words on `/alerts` | **Fixed now** |
| 5. Pale number at a tab of a device | **Left**: it is in `W/shared/OverflowTabs.tsx`, which belongs to another. One word to change, below. |

`W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`.

## What a person sees now
- **Zone.** All times in the tabs of a device, its head and its banners are on the clock of its site. Where a time or a day is picked (event log, IP history, alerts, processes at a moment, finished reliability work, "accept the risk until"), the field uses that zone, and a sentence names it when it is not the zone of the browser. Without a known zone nothing changes.
- **Boot.** Every kind of start program an agent sends has a word in 8 languages; an unknown kind is shown with spaces. The legend is grey text with a coloured sign.
- **Patches.** A long name breaks inside its column.
- **Boxes.** An empty box has an edge of 4.57 : 1 or more in the light theme (was 1.1 to 1.22).

## Deviations
1. Point 3: the column of the name also got `min-w-32`. With the two asked classes alone it shrank to 74 px of text, also at 1280 px, and broke ordinary words such as "Redistributable". The table still scrolls sideways at 360, 1024 and 1280 px, but less: 271 in place of 480 px, 251 in place of 460, 123 in place of 332. At 768 px it no longer scrolls. The other four columns need about 390 px by themselves.
2. "Accept the risk until" on a device sent midnight UTC at the **start** of the day. With a zone of the site it now sends the **end** of the chosen day there, as the dialog for many devices does with the day of the browser. Without a zone it sends what it sent.
3. The bounds of a day were an hour off where a clock changes at midnight (Santiago, Havana). The alerts tab had this before; the reviewer found that the IP history would have got it. Fixed for both, in a sixth commit.
4. Point 4: a switched off box keeps its look exactly, so the light rule leaves it out. Its edge is paler than in the dark theme, as before.
5. Point 5: the tiles without alerts use `text-foreground/70`, because `text-muted-foreground` gives 4.49 there.

## Left on the zone of the browser
- **In other folders, drawn on the page of a device:** last scan and definitions (Security), the patch history, external backups and vaults and "resumed at" (Backup), Tickets, earlier chats, operator tasks, "suppressed until" and "offline since" in the alerts, the dialog that defers a patch, the scheduling of a script, topology, extension tabs, the banner of active sessions.
- **The Details tab** (`DeviceInfoTab.tsx` belongs to another). `time/TimeSyncEnforcement.tsx` and the macOS permissions are drawn in it, and stay with it so that the tab has one zone.
- **Two places where this now shows:** in the Alerts tab the sentence about the zone stands above rows whose "suppressed until" and "offline since" are in the zone of the browser; and a patch deferred on a device is picked in the zone of the browser and then shown in that of the site. Please take their lines below first.

## Checks
- Web tests: all files under `W/devices/`, `W/alerts/`, `L/styles/`, `L/lib/i18n/` and `L/locales/`, and every test that reads the source from disk: **823 files, 821 passed, 2 failed**; 14,815 tests, 14,812 passed, 2 failed, 1 todo.
- **The 2 failures are on the starting commit too** (run there alone, same two tests), so the joined state brings them. Nothing was changed for them:
  - `W/backup/backupTexts.test.tsx`, "keeps every tab in the strip and brings the one a link opens into view"
  - `W/devices/deviceTabFilters.address.test.tsx`, "gives up on a server that never answers, and offers Retry"
- `npx astro check`: 0 errors, 0 warnings, 7,271 files.
- `pnpm pre-pr`: 81 passed, 1 failed. The one is `golangci-lint`: the C header `pcap.h` is missing on this machine. No file of the agent is changed.
- The repository's own "no page is wider than a phone" run on the final build: 139 of 139.
- API, contract and integration tests: not run, as nothing under `apps/api` is changed. The other web tests were not run.
- Node was 22.24.0, the repository asks for 22.23.4.

**Seen red first, for the right reason**
- Zone: 11 tests (UTC in place of the clock of the site, no sentence). After the review 5 more: two bounds of a day in Santiago an hour off, the two codes of an isolated device in UTC, the accepted day as midnight UTC.
- Boot: 6 kinds without a word, and 3 for the unknown kind and the legend.
- Boxes: 6 (edge 1.24 and 1.13 in the light theme).
- Tiles: 4 (3.84 and 1.94 light, 4.37 and 2.31 dark).
- Point 3 has no unit test: jsdom has no layout. It was measured.

**Measured in Chromium with made-up answers, on the built app, before and after**
- Zone: overview, alerts, IP history, event log, performance and boot at 360, 768, 1024 and 1280 px, in English and German: no page is wider than the window, no sentence is cut. The browser was in UTC, the site in Asia/Kolkata.
- Legend: 4.77 light, 5.58 dark.
- Words in the tiles: light 5.41 to 5.75 (was 3.79 to 4.28), dark 6.73 to 7.44 (was 4.53 to 5.24).
- Boxes, both themes: `/alerts`, `/devices` (360 and 1280 px), the runs of a script, an organization (service), `/patches`, `/software-inventory`, `/tickets`, `/scripts`, `/security/scans`, `/billing/invoices`, `/contracts`, the IP history of a device. Light 4.57 or more, dark 5.27 or more. The colours of ticked, half ticked, switched off and focused boxes are the same before and after on all of them.
- Not measured in a browser: the zone sentence in the dialog "accept the risk", which came with the review, and every page against a real server.

**Review:** one reader, one round, 7 findings. Taken: the bounds of a day, the accepted day, the codes of an isolated device, the missing tests. The rest is in other folders (lines below) or is decision 1.

## To look at in a browser
1. A site with the zone Asia/Kolkata and a device in it, a browser in another zone. Open the device: event log, alerts and IP history name the zone; the times differ from those of the browser.
2. The same device with a planned restart: the time at the badge and in the question before it is cancelled is that of the site.
3. The same device with an open vulnerability: "Accept risk", choose today. The sentence under the day names the zone, and it can be saved.
4. A site with the same zone as the browser: no sentence, times as before.
5. A device with boot records from Windows, macOS and Linux: every kind has a word; the legend is readable in both themes.
6. A device with a pending third-party update with a long name, at 360 px: the name breaks.
7. `/alerts`, `/scripts` and `/devices` in the light theme: empty boxes are seen; tick one, tick one of several (half ticked at the top), go through them with Tab.

## Decisions for the owner
1. **A site that never chose a zone shows UTC.** The server sends `UTC` for it and the form starts with it, so "never chosen" and "UTC chosen" look the same. People in Berlin with such a site now see UTC, with the sentence that says so. *Recommendation: keep it* (the pages of network devices do the same) and say in the release note to set the zone of the sites. The other way is to treat `UTC` as unknown in `deviceRecordRead.ts`, which then shows a site that really is in UTC in the zone of the browser.
2. **The accepted day on other pages** is written with the day of the browser. Near midnight it can be a day off from the one chosen on the device. *Recommendation: leave it.*

## Lines for files of others
**`W/shared/OverflowTabs.tsx`, line 45** (the number at a tab, 3.85 in the light theme): `text-warning-strong` becomes `text-warning-ink`.

**`W/devices/DeviceInfoTab.tsx`**: `formatDate` (line 207) is outside the component. Give it a second argument `timeZone?: string` and pass `timeZone` in the options; in the component `const timeZone = useDeviceTimezone();` (from `./deviceTimezone`) and hand it to every call, also for `MacOSPermissionsCard`. In the same change `W/devices/time/TimeSyncEnforcement.tsx:70`: `formatDateTime(result.at, { timeZone })`.

**Used only on the page of a device.** Each gets `import { useDeviceTimezone } from '../devices/deviceTimezone';`, in the component `const timeZone = useDeviceTimezone();`, and `timeZone` in the options:
- `W/security/DeviceSecurityStatus.tsx:194`: `formatDateTime(value, { timeZone, fallback: notReported })`
- `W/patches/PatchInstallHistory.tsx:57` and `:196`: `formatDateTime(entry.createdAt, { timeZone })`
- `W/patches/PatchHistoryDetail.tsx:108` and `:109`: `formatDateTime(entry.createdAt, { timeZone })`, `formatDateTime(entry.completedAt, { timeZone })`
- `W/backup/ExternalBackupCard.tsx:176`, `:182`, `:217`: `timeZone` in the options
- `W/backup/DeviceVaultStatus.tsx:270`: `formatTime` of `backupDashboardHelpers` needs the zone as an argument
- `W/tickets/DeviceTicketsTab.tsx:217`: both dates of the title
- `W/endpointMessages/EarlierChats.tsx:89`: `formatDateTime(c.createdAt, { timeZone })`
- `W/aiOperator/OperatorTaskActivityFeed.tsx:100`: `formatDateTime(task.updatedAt, { timeZone })`

**Used on other pages too.** The same hook is safe there: outside the page of a device it gives nothing, and the zone of the browser stays.
- `W/alerts/AlertSuppressedUntil.tsx` (in `untilText`) and `W/alerts/AlertStaleNote.tsx`
- `W/backup/BackupJobDataSummary.tsx:127`
- `W/patches/PatchApprovalModal.tsx`: for the field "defer until" (line 363) use `isoToZoneInput`, `zoneInputToIso` and `<DeviceZoneNote>` of `W/devices/deviceTimezone.tsx` when the hook gives a zone, for the first value (line 59), the check and the sent time (line 204)

**Docs, `apps/docs/src/content/docs/features/devices.mdx`**, under "The Device Details Tab", after the first paragraph: "Times on a device's page are in the time zone of its site. Where you pick a date or a time, a line below the field names the zone when it differs from your browser's. The **Details** tab and some parts shared with other pages still use your browser's time zone."

**Docs, `apps/docs/src/content/docs/features/ip-history.mdx:25`**, at the end of the item "Since / Until": "The dates are days in the time zone of the device's site."

## Release note
Times on a device's page are now shown in the time zone of its site, and fields for a date or a time say which zone they use. A site without a chosen time zone counts as UTC, so check the time zone in the settings of your sites. Empty check boxes are easier to see in the light theme, the boot chart and the alert summary are easier to read, and long names of third-party updates no longer stretch the table on a phone.

## Pull request text
fix(web): device pages use the time zone of the site, and empty check boxes can be seen

Refs #14905

**What changes**
- The pages of a device show times on the clock of its site. Fields for a day or a time use that zone and name it when it is not the zone of the browser. Without a known zone nothing changes.
- A day that is picked is a whole day of the site, also where the clock changes at midnight. "Accept the risk until" on a device now ends with the chosen day, not at midnight UTC at its start.
- The kinds of start programs have words in all 8 languages, and the legend of the boot chart is readable text.
- A long name in "Pending Third-Party Updates" breaks inside its column.
- Empty check boxes and radio buttons have an edge of at least 3 : 1 in both themes. Ticked, half ticked, switched off and focused ones look as before.
- The words in the tiles of the alerts summary have a contrast of at least 4.5.

**How**
`deviceTimezone.tsx` holds a context with the zone of the device whose page is drawn. Parts of the page read it, so dialogs and nested panels need no new property; outside the page of a device it is empty.

**Settings:** none added. **Migration:** none. **API:** unchanged.

**Tests**
New tests for the zone, the bounds of a day, the words, the edges of the boxes in both themes and the contrast of the tiles, each seen red first. Layout and colours were measured in a browser at 360, 768, 1024 and 1280 px in English and German.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuqvSNP5uMkRYkeRemP
