| Point | State | Where |
|---|---|---|
| 1 The device list leaves the page at a refresh | fixed now | `devices/list/DeviceListView.tsx`, new `devices/list/goneRows.ts` |
| 2 The box of a chart in dark | fixed now, and the words in it | `styles/globals.css` |
| 3 The planned restart without its zone | fixed now | `devices/RebootScheduledBadge.tsx`, `devices/CancelRestartButton.tsx` |
| 4 The banner of a file scan | fixed now | `devices/DeviceFilesystemTab.tsx` |
| 5 Disk cleanup: focus and colours | fixed now | `devices/filesystem/SystemCleanupPanel.tsx` |
| 6 The bins of a channel | fixed now | `alerts/NotificationChannelForm.tsx` |
| 7 Messages touch the edge of a phone | fixed now | `shared/Toast.tsx`, `styles/globals.css` |
| 8 Export of scripts: the list moves | fixed now | `scripts/ScriptBundleImport.tsx` (the export window is in this file) |
| 9 The registry on a phone | fixed now | `remote/RegistryEditor.tsx` |
| 10 The Backup tab asks for what is refused | fixed now; the external card is in "Lines for files of others" | `backup/DeviceBackupTab.tsx` |
| 11 "Everything else" in every language | fixed now | `alerts/delivery/DeliveryPreview.tsx` (the row is drawn there, not in `DeliveryRuleSetPreview.tsx`) |
| 12 Words in German and seven languages | fixed now, two were fixed already | `locales/*`, `devices/DeviceLogsTab.tsx`, `devices/DevicePatchStatusTab.tsx` |

Branch: `fix/repairs-after-the-fourth-device-walk`, from `origin/fix/shared-parts-joined-67` (`c50d38c5a5`).

**Was fixed already in the starting state (point 12):** the group "Hardware" in the columns of devices (commit `f44da8f21e`), and "Angefordert von ein Benutzer" (`devices.json`, `queuedActions.requestedBy` with `aUser` = "einem Benutzer"; the other seven languages are right too).

## Point 1: what happens to the ticks

- **Before:** every refresh emptied the selection, whatever caused it.
- **After an action on the ticked devices:** they are all unticked when the list is read again. This is as it was, and kept.
- **Now after any other refresh:** the tick of a device that is gone goes, the others stay. An action from the menu of one row leaves the ticks of the others.
- An open row menu, the page number, the focus and the place in the list stay. The live region stays too, and says "N selected" when the number changes.
- If a refresh fails, the rows stay and one notice says so. If the first read or a page turn failed, the next refresh builds the list again and reads it.
- If no ticked device fits the chosen action any more, a message says so. Before, nothing happened.

Known limits, left as they are:

- Choose an action for the ticked devices, cancel its question, then refresh: the ticks go (as before).
- A ticked device that is removed while another page is shown keeps its tick until its page is read again. The server then refuses that one device.
- "Select all N matching" keeps its old number after a refresh. The question before the action counts again and is right. The repair is in `ObjectList.tsx`, see "Lines for files of others".

Pages that mount the list: `devices/DevicesPage` (also as the list of a group, a site, an organization and a policy, and for missing apps and vendor updates), `admin/QuarantinedDevices`, `monitoring/MonitorDevicesList`, `backup/BackupHealthDeviceTable`, `devices/time/TimeDeviceList`, `devices/LinkedProfilesList`, `cisHardening/CisCheckDevices`, `software/deploymentWizard/DeploymentDevicePicker`, `software/ApplicationDevicesDrawer`, `patches/PatchComplianceDeviceList`. The lists that get their rows from the page (`CisCheckDevices`, `MonitorDevicesList`) show no notice of their own, so none is doubled.

## Measured before and after

Both states were built and opened in Chromium with made-up answers of the server. English and German gave the same numbers except where the table says otherwise. Before / after:

| Point | 360 px | 1280 px |
|---|---|---|
| 1 Rows gone at a refresh | 233 ms / 0 ms | 239 ms / 0 ms |
| 1 Place in the list, from 600, when the first device is gone | 0 / 291 | 0 / 551 |
| 1 Two ticked, one of them gone | no tick left / the other stays | same |
| 2 Date in the box, dark | 1.2 / 14.89 | same |
| 2 Names and values in the box, dark | 2.28 to 3.96 / 14.89 | same |
| 2 Names and values in the box, light | 2.28 to 3.96 / 16.01 | same |
| 3 Text under the mouse (site in Kolkata, browser in New York) | no zone / "… time zone of the device: Asia/Kolkata" | same |
| 3 The question | no zone / "… 1:30:00 AM (Asia/Kolkata) will not happen" | same |
| 4 Words of the banner | "Scan running (sent)", "Scan läuft (sent)" / "Scan is running on the device.", "Der Scan läuft auf dem Gerät." | same |
| 4 Colours of the banner, light | `#193cb8` on `#eff6ff` 8.11 / `#2f54c6` on `#dde3f5` 5.13 | same |
| 4 Colours of the banner, dark | `#193cb8` on `#eff6ff` (light blue box) / `#7d98e8` on `#1d263d` 5.41 | same |
| 5 Focus after "Check available actions" by keyboard | the page's body / the button | same |
| 5 Lowest contrast in the panel, light / dark | 2.63 and 3.74 / 4.77 and 5.58 | same |
| 6 Bins for a person who may only read | opacity 1 / 0.5 | same |
| 7 Room left and right of a message | 0 and 24 / 24 and 24 (also at 320) | 24 at the right, unchanged |
| 7 The same with the dock open | 16 and 56 / 24 and 24, below the dock's own buttons (also at 320) | unchanged |
| 8 Top of the list with 1 and with 200 chosen | 341, 341 / 351, 351 | English 277, 301 / 311, 311; German 321, 321 / 331, 331 |
| 9 The line with the number (1500 values) | at 68184, the values start at 644 / at 644, the values start at 677 | at 726, unchanged |
| 10 Reads and messages with only `devices:read` | 5 reads, 2 messages / 0 reads, 1 message | same |
| 11 German, name of the default row | "Partnerstandard: Everything else" / "Partnerstandard: Alles andere" | same |
| 12 German, log count, patch scan, column | "12 logs", "(Completed)", "Aktualisieren" / "12 Protokolle", "(Abgeschlossen)", "Update" | same |

Point 1: the place moves by exactly the height of the row that left, so the rows the person looks at stay where they are. At 360 px a row is a card of 309 px.

### The colours of the box of a chart

The box is now `#fcfcfd` in light and `#131720` in dark. All words in it have the colour of the text: 16.0 in light and 14.9 in dark. The colour of a series is a small square before its name.

That second part is more than the brief asked for. With the tried repair alone, the words keep the colour of their series, and the dark ones of the antivirus chart can no longer be read in dark. Contrast of a series colour as text, old white box / light card / dark card:

| Chart files | Colours that stay under 4.5 on at least one card |
|---|---|
| `DevicePerformanceGraphs`, `DeviceCompare`, `DeviceBootPerformanceTab` | `#3b82f6` 3.68 / 3.59 / 4.88, `#22c55e` 2.28 / 2.22 / 7.87, `#a855f7` 3.96 / 3.86 / 4.53, `#06b6d4` 2.43 / 2.37 / 7.39, `#0ea5e9` 2.77 / 2.70 / 6.47, `#16a34a` 3.30 / 3.21 / 5.44, `#f97316` 2.80 / 2.73 / 6.40, `#f59e0b` 2.15 / 2.09 / 8.35 |
| `StorageVolumeBlock` | `#a855f7` 3.96 / 3.86 / 4.53, `#64748b` 4.76 / 4.64 / 3.77 |
| `AntivirusPage` | `#1e3a8a` 10.36 / 10.10 / **1.73**, `#881337` 9.57 / 9.33 / **1.87**, `#7c2d12` 9.37 / 9.14 / **1.91**, `#475569` 7.58 / 7.39 / **2.37**, `#166534` 7.13 / 6.95 / **2.51**, `#a16207` 4.92 / 4.80 / 3.64, `#dc2626` 4.83 / 4.71 / 3.71, `#8b5cf6` 4.23 / 4.13 / 4.23, `#84cc16` 1.98 / 1.93 / 9.08, `#14b8a6` 2.49 / 2.43 / 7.20, `#ec4899` 3.53 / 3.44 / 5.08, `#a1a1aa` 2.56 / 2.50 / 7.00 |
| `TrendsPage`, `ToolExecutionAnalytics` | `#ef4444` 3.76 / 3.67 / 4.77, `#8b5cf6` 4.23 / 4.13 / 4.23, `#64748b` 4.76 / 4.64 / 3.77, and the blue, green and orange above |
| `SecurityDashboard`, `ChartWidget` (colours of the theme) | success 3.75 on the light card, strong warning 4.42 on the light card, info 3.36 on the dark card |
| `ImpactEstimateBand` (its own colours per theme) | none: 4.90 or more |

With the words in the colour of the text, none of these pairs is used for text any more. Only the box of the performance tab was opened with real chart data; the other files use the same class and the same box of the chart library, and their pairs are computed from the colours in the code.

## Deviations

1. **Point 2:** the words of the box take the colour of the text (above).
2. **Point 7:** with the dock open on a phone, messages stand below the bar of the dock, so its close button stays free. Equal room at both sides would otherwise have covered it.
3. **Point 6:** the bins of the header rows and of the SMS numbers had the same fault and got the same class.
4. **Point 10:** the tab is refused to a person who has neither `backup:read` nor `organizations:read`, through `mayReadTab` as on the Backup page. Asking only for `backup:read` would have hidden the status and the jobs from people who can read them today. The words are those of the shared "Access denied". A role with exactly one of the two rights still gets some refused reads, as today.
5. **Point 9:** the line is moved with CSS, so a screen reader still hears it after the values.
6. **Point 5:** text of 10 and 11 px in the panel became 12 px, the floor of `DESIGN.md`.
7. **Point 12:** "logs" and "(Completed)" were fixed English in the code, so `DeviceLogsTab.tsx` and `DevicePatchStatusTab.tsx` changed too. The number of logs is also written as the language writes numbers.
8. **One existing test changed its expectation:** `DevicesPage.ticks.test.tsx` held that a refresh unticks everything. Point 1 asks for the opposite.

## Checks

| Check | Result |
|---|---|
| Every web test that reads the source from disk, on the final state | 254 of 254 files, 6016 tests passed, 1 marked as to do |
| `components/devices` | 506 of 506 files, 8743 tests |
| `components/alerts`, `backup`, `scripts` | 250 of 250 files, 5231 tests |
| `components/remote`, `shared`, `styles`, `locales`, `lib/i18n` | 296 of 296 files, 5476 tests |
| `npx astro check` in `apps/web` | 7469 files, 0 errors, 0 warnings |
| `pnpm pre-pr` | 73 passed, 0 failed, 0 skipped |

The run of `alerts`, `backup` and `scripts` began before the last three commits; those changed only files of `devices`, their texts and tests. All other runs began after them, and the first line was run again at the end.

No file of the API changed, so no API, contract or integration tests were needed.

**Seen red on the old source, then green:** point 1 (5 of 6 tests of the refresh; the sixth holds the kept behaviour after an action on several devices and passes on both, as meant), the two repairs after the review (1 test each), 2 (2), 3 (2, and 2 for an older name of a zone), 4 (3, and the guard for colours), 5 (1), 6 (1), 7 (2), 8 (1), 9 (1), 10 (2), 11 (2), 12 (18).

**Review:** one reviewer read the whole difference, one round. Taken: a refresh after a failed read, an action that no longer fits, the format of the number of logs, the older name of a zone. Left with the reason: the limits under point 1, the role with one of two rights (deviation 4), the words for tags (decision 1).

## To look at in a browser

1. Remove a device on its own page, go back to `/devices`, scroll down and let Undo run out. Needs: a list longer than the window, and a device that may go. The list stays where it is.
2. The same after "Delete permanently". Needs: a removed device.
3. Tick two devices, remove one of them from its own row menu, wait for Undo. The other stays ticked.
4. Open each chart in dark and light and put the mouse on it. Needs: data for security, antivirus, reports, AI pages, storage, boot times and compare. Look at the square before each name, above all for the dark colours of antivirus.
5. The badge of a planned restart with a screen reader. Needs: a site in another zone than the browser, and a planned restart.
6. A file scan that fails, one that is cancelled and one that runs out of time. Needs: a connected agent.
7. Undo of a removal on a real phone with the dock open.
8. The registry on a phone with a key that has many values.

## Decisions for the owner

1. **One German word for tags.** The card on the page of a device now says "Schlagwort" and "Schlagworte". The page of a network device says "Schlagwörter", and some other texts say "Tag" and "Tags". Recommend "Schlagwörter" everywhere, as the usual plural of this meaning, in a change of its own.
2. **Ticks after a cancelled question.** They go at the next refresh, as before. Recommend leaving it until someone is bothered by it.

## Lines for files of others

**`W/backup/ExternalBackupCard.tsx`:** its read needs `backup:read`. Without it, ask for nothing and draw nothing:

```tsx
import { usePermissions } from '@/lib/permissions';
// in the component
const { permissions, can } = usePermissions();
const mayRead = permissions !== undefined && can('backup', 'read');
// first lines of load()
if (!mayRead) { onPresenceChange?.(false); return; }
// add mayRead to the dependencies of load
```

**`W/shared/list/ObjectList.tsx`:** after a quiet re-read, bring the ticked rows and the number of "all matching" up to date, with the part that already does it for a selection that comes back:

```tsx
// when data.sorted is the answer of a re-read (refreshToken changed) and something is selected
selection.restore(selection.snapshot(), { rows: pageRows, total: data.total });
```

**`W/devices/facts/useListFacts.tsx`** (about 150 and 216), **`W/devices/useTicksForReturn.ts`** (about 53 and 81) and **`W/software/deploymentWizard/DeploymentDevicePicker.tsx`** (about 68): comments say that a refresh mounts the list again and unticks. It now reads in place and keeps the ticks.

**Documentation:** searched `D/` for the words that changed; no page needs a change.

## Release note

The device list stays in place when it refreshes: the place in the list, the open menu and the ticks of devices that are still there stay. Charts can be read in dark mode when you point at them. A planned restart names the time zone of the site. Messages no longer touch the edge of a phone, and several German texts are corrected.

## Pull request text

**fix(web): the device list stays in place after a change, and small repairs on devices, alerts and scripts**

Refs #14905

**What changes**

- Devices: a refresh reads the list again in place. Ticks on devices that are still there stay, a device that is gone loses its tick, and after an action on the ticked devices they are unticked as before.
- Charts: the box under the mouse has the colours of the theme, with readable words and the colour of each series as a mark.
- Planned restart: the badge and the question "Cancel" name the time zone of the site where it is not that of the browser.
- File scan and disk cleanup: words for each state, the colours of the theme, and the focus stays on the button.
- Channels: the bins are dimmed for a person who may only read.
- Messages have the same room at both sides of a phone, also with the dock open.
- Script export: the list no longer moves while you choose.
- Registry: on a phone the number of values stands above them.
- Backup tab of a device: a role that can read none of it is told once, and nothing is asked of the server.
- Alert delivery: the preview names the default row in the language of the person.
- Wrong and missing words in German and the other languages.

**How it was checked**

Tests of every changed folder, every web test that reads the source, `npx astro check` and `pnpm pre-pr` pass. The state before and after was measured in a browser at 360 and 1280 px, in English and German.

No migration, no change of the API, no change of who may do what. No new setting.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtburwLiRC31kdJ43zuGe
