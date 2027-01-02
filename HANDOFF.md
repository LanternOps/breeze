## State

Finished

# Walk through devices and the device record

Start: `origin/fix/shared-parts-joined-36` (`aca5a18af0`). No product code was changed. 14 lists, 116 points. 98 hold, 3 do not hold, 15 could be walked only in part or not at all here. 24 findings, all found in a real browser unless the finding says "read in the code".

**Worst first:** a date in a custom field is shown one day early west of UTC (1); the Compliance tab calls a failing policy "Unknown" (2); Escape does not leave a custom field (4).

## Lists

"Part" is a point of which at least one piece was not reached; what was reached holds. "Not here" needs a real device, viewer, screen reader or another browser.

| List | Points | Hold | Do not hold | Part | Not here |
|---|---|---|---|---|---|
| `approve-a-device-on-its-record` | 8 | 8 | 0 | 0 | 0 |
| `connect-desktop-first-use` | 7 | 2 | 1 (5) | 3 (2, 3, 4) | 1 (7) |
| `dates-and-missing-values` | 12 | 5 (3, 7, 8, 11, 12) | 0 | 5 (1, 2, 4, 5, 6), and 2 not walked (9, 10) | 0 |
| `device-backup-from-the-record` | 9 | 9 | 0 | 0 | 0 |
| `device-figures-true` | 6 | 6 | 0 | 0 | 0 |
| `device-groups-find-and-open` | 11 | 11 | 0 | 0 | 0 |
| `device-history-answers` | 9 | 9 | 0 | 0 | 0 |
| `device-record-filters` | 11 | 10 | 0 | 1 (11) | 0 |
| `device-record-names` | 4 | 3 | 1 (3) | 0 | 0 |
| `device-tab-details` | 6 | 6 | 0 | 0 | 0 |
| `first-weeks-add-device` | 8 | 8 | 0 | 0 | 0 |
| `import-by-keyboard` | 8 | 7 | 0 | 0 | 1 (7) |
| `keys-device-record` | 9 | 6 (4 to 9) | 1 (1) | 2 (2, 3) | 0 |
| `small-device-record` | 8 | 8 | 0 | 0 | 0 |
| **Sum** | **116** | **98** | **3** | **13** (11 part, 2 not walked) | **2** |

Passes: each list once in light, English, 1280x800; its main pages once in dark at 360 and once in German at 1280. Points 6 (approve) and 2 (small record) also in Turkish.

## Findings, worst first

S = under an hour, M = half a day. Paths without a folder are in `apps/web/src/components/devices/`. "Tried" means: put into the running copy, seen to work, taken back. The names in "Shot" are files on the machine; they are not in this branch.

1. **Custom field of type date shows the day before.** Device record, Details, computer west of UTC (New York): choose 03/04/2027, Save. It shows "Mar 3, 2027, 07:00 PM"; stored is `2027-03-04`. Expected: the chosen day, no time. `DeviceInfoTab.tsx:879` gives the plain date to `formatDate`, which reads it as midnight UTC. Repair, tried: `return formatDateOnly(value)` with `import { formatDateOnly } from '@/lib/dateOnly'`; it then shows 3/4/2027. S. Shot a19-2.
2. **The Compliance tab calls a failing policy "Unknown"** (`device-record-names`, point 3, does not hold). A failing check of a policy for all organizations should carry the policy's name. `getConfigPolicyComplianceRuleInfo` in `apps/api/src/routes/policyManagement/helpers.ts:571` keeps only `inArray(configurationPolicies.orgId, orgIds)`, so policies without an organization fall out; the page shows the gap at `DeviceComplianceTab.tsx:203-220`. In the history the commit `8153c7a142` left this tab out on purpose ("follows in its own change"). Repair: bring that change, or look the names up by the feature links of the rows already read. Not tried. M. Shot a9b-3.
3. **The number on the Compliance tab counts what the tab never lists.** The tab says "1", below it stands "No compliance results reported". `countDeviceComplianceAttention` in `apps/api/src/routes/devices/tabCounts.ts:68-78` also counts software policy results. Repair: count only the results the tab reads, or list them there. Not tried. M. Shot a9-3.
4. **Escape does not leave a custom field or the role** (`keys-device-record`, point 1, does not hold). Details tab, Enter on a pencil, Escape: the field stays open. Save and Cancel work and the focus returns to the pencil; Escape works for the display name only (`DeviceInfoTab.tsx:1047`). All five field types. Repair, tried for the custom fields: on the `<dd data-focus-row={def.fieldKey}>` at line 1741, `onKeyDown={(e) => { if (e.key === "Escape" && isEditing && savingField !== def.fieldKey) setEditingField(null); }}`; the focus then returns to the pencil. The same for the role at about line 1161. S. Shot a19-1text.
5. **Ticket at 360: the card "Viewer didn't open?" is cut by 13 pixels at the left** (`connect-desktop-first-use`, point 5, does not hold). `../remote/ConnectDesktopButton.tsx`, `absolute right-0 top-full z-50 mt-2 w-72`. Repair: below `sm`, place the card at the left edge of the button's row or limit it with `max-w-[calc(100vw-2rem)]` and a left anchor. Not tried. S. Shot a2b-tickcen.
6. **Phone, German and French: "2 weitere" / "2 de plus" in the head of the record runs off the screen.** At 360 with a warranty line; its end is at 383, and the arrow cannot be seen. `DeviceHeaderFacts.tsx:625`: the line may not wrap, and the first fact always stays (`factsToFold`). Repair, tried in German, French and English: `min-h-7 flex-wrap` in place of `h-7 flex-nowrap`. S. Shot a23-de-DEperformance.
7. **Trash in the file manager is drawn in fixed dark colours on the light page.** "60 items in trash" is grey on grey, and "Empty Trash" can hardly be read. `../remote/TrashView.tsx:297-510` (`bg-gray-800`, `bg-gray-900/50`, `text-gray-400`, ...). Repair: the tokens the file list beside it uses (`bg-card`, `bg-muted`, `text-muted-foreground`, `border`). S-M. Shot a11-t-trash.
8. **Backup tab: the focus is lost after Stop is confirmed**, and when the question closes by itself because the backup ended. It falls to the page body. `../backup/DeviceBackupTab.tsx` (about 521), `../backup/DeviceBackupActiveJobs.tsx:142-146`. Repair: focus the heading of the card when the row has gone. S.
9. **IP history: the focus is lost after "Load more" and after "Clear filters".** `DeviceIpHistoryTab.tsx:474-475`: the button is `disabled` while it loads. Repair: `aria-disabled` and a guard in the click, as the other tabs do. S.
10. **Add device window.** (a) At 375 and 360 "Generate token" stands outside its box: in `AddDeviceModal.tsx`, about line 1574, `flex items-end gap-2` needs `flex-wrap`; tried. (b) "WALK-NEW is connected" appears at the lower end of the window, below the visible part at 1280x800 and still cut at a height of 1100, so a person who waits does not see it. Repair: show `AddDeviceArrivals` above step 1, or scroll it into view. S. Shots a15-8, a15-4b.
11. **Event log filters.** The labels Level and Category are not tied to their fields, so a screen reader does not name them (`DeviceLogsTab.tsx:332`, `:350`: add `htmlFor` and `id`). At 1280 the two time fields cut off AM/PM (`lg:grid-cols-5`, about line 330). S. Shot a8d-9a.
12. **Devices opened from a group for all organizations: the filter chip shows the raw id of the group** in place of its name, with "All organizations" chosen. `DevicesPage.tsx:601` asks `/device-groups`; the API answers with the organization's groups only unless told otherwise (`apps/api/src/routes/groups.ts:152`). Repair: `/device-groups?ownerScope=all`. Tried, but the chip was not reached again, so not proven. S. Shot a6b-9c.
13. **Activities: the search does not find the words that the list shows.** "Updated device" finds nothing, "update" does. `apps/api/src/services/deviceEventFeed.ts:242-251` searches the stored action only. S-M.
14. **Wrong words.**
    - "Boots Tracked" as footwear, `apps/web/src/locales/*/devices.json:791`: German "Stiefel verfolgt", Spanish "Botas rastreadas", both French "Bottes sur chenilles", Turkish "Paletli Botlar". Italian and Portuguese are right.
    - IP history in German: "Assignment" is "Aufgabe" (a task), "All assignments" is "Alle Aufgaben" (`de-DE/devices.json:2029`, `:2041`). Should be "Zuweisung", "Alle Zuweisungen".
    - German invoice (`de-DE/billing.json`): tab Editor "Herausgeber" (1990, 2521), "Bill zu" (2081), the button for the PDF is a sentence (1490, 1857, 2228, 2502). German `reports.json:19`, `:188` "SLA Compliance" not translated.
    - French: the menu for Power is "Puissance" (`fr-FR/devices.json:605`, `:1951`); Scripts is "Scénarios" in the navigation (`fr-FR/common.json:33`, `:962`) and "script" on the button.
    S.
15. **Raw words of the program on the page.** Fleet fix run `restart_service` (`../fleet/RunProgressPanel.tsx:143`, `../fleet/FindingDrawer.tsx:344`; the words exist in the `FixPicker` part of `common.json`). Playbook history "Triggered by: ai" (`DevicePlaybookHistory.tsx:202`). "8 cores / 16 threads" in English in every language (`DeviceInfoTab.tsx:1310`). Queued actions "Backup Verify" in every language, while Activity says "Verify backup" (`DeviceQueuedActions.tsx:46`). Activities "Device anomaly episode resolve". Filter names of device groups stay English in German (`../filters/filterFields.ts`). S-M.
16. **Compliance tab at 390 and 360:** heading over three lines, chip "1 failing" squeezed, the sentence for "nothing" cut at the side. `DeviceComplianceTab.tsx:137-160`: `flex-wrap`, `shrink-0` on icon and chip. S. Shot a9b-390c.
17. **Activities and event log at 390 and 360:** date, "(4 minutes ago)" and title stand in narrow columns of three and more lines beside the chips; the event log cuts the message to "Walk ev...". `DeviceEventLogViewer.tsx:508-579`, `DeviceLogsTab.tsx`. Repair: chips below the title under `sm`. S. Shot a24-vdarkact.
18. **Contacts of an organization:** "Filter by site" and "Filter by role" touch their fields without a gap. `../settings/ContactsCard.tsx:679`, `:698`: the `<span>` needs `block`, as the `mt-1` of the field intends; tried. S. Shot a18-lbl.
19. **Contacts import says two different things for one result.** All linked: the yellow line says "Nothing imported: 2 already linked.", the panel "0 added, 2 left alone.". The organizations import uses one sentence in both places. `../organizations/BulkContactImport.tsx:477`. S.
20. **Quarantined Devices lists devices of all organizations while one is chosen in the header.** `../admin/QuarantinedDevices.tsx`, `context={{ scope: 'all' }}`. Perhaps meant so; then a sentence should say it. S. Shot a1-7b.
21. **"Run backup now" can be pressed by a role that may not run it** (read in the code). `../backup/DeviceBackupTab.tsx:829` does not look at `devices:execute`; the API asks for it (`apps/api/src/routes/backup/jobs.ts:247`), so the person gets a refusal. S.
22. **Overview: "Queued actions" has no limit.** Dozens of waiting rows push the whole page down. `DeviceQueuedActions.tsx`: show five, then "Show all". The number came from the walk's data. S. Shot a12-over.
23. **Red lines in the console for a person without the right:** the page asks for `/remote/devices/:id/active-sessions` (`ActiveSessionsBanner.tsx:119`, `DeviceDetailPage.tsx:364`), `/alerts?...&limit=6` and `/tickets/stats` and gets 403. For everybody: 404 for `/.well-known/oauth-authorization-server` on the dashboard (`McpUrlCard.tsx:45`), 404 for `/wisp/thread` on `/ai/chat`. S.
24. **Small looks.**
    - Performance cards say "Cpu" and "Ram", the chart CPU and RAM (`en/devices.json:2550`, `:2553`, also 2329, 4126, 4129).
    - IP history: "IPV4" in the table, "IPv4" in the filter.
    - Network asset: "Responding · Scan now" reads like a button; it means "scanned just now".
    - Device groups at 360: "Devices" and "Drag devices between groups" touch (`DeviceGroupsPage.tsx:1112`), and the hint speaks of dragging on a phone.
    - "Run backup now" breaks into three lines at 360 and 390, and the column Started in Job History into five.
    - "Run script when online" on a quarantined device at 360: two lines in a button made for one.
    - Record of another organization on a phone: a lone dot stands on a line of its own above "Switch to ...", and "in" stands alone above the organization.
    - Reattach window: the last column breaks inside words ("Riversid / e North").
    - Dark mode: the calendar sign of date fields (event log, IP history) is almost invisible; no `color-scheme: dark` for them.
    - Dark mode: the chip "Auto-detected" on the Details tab is blue on blue.
    - Breadcrumb at 360: "Devi..."; on the long device only "l" is left of it.
    S each.

## Packages

No two packages touch the same file.

| Package | Findings | Files |
|---|---|---|
| A. Details tab | 1, 4, 15 (cores), 24 (Auto-detected) | `DeviceInfoTab.tsx` |
| B. Compliance tab | 2, 3, 16 | `helpers.ts` of `policyManagement`, `tabCounts.ts`, `DeviceComplianceTab.tsx` |
| C. Head of the record and remote | 5, 6, 7, 23 | `DeviceHeaderFacts.tsx`, `ConnectDesktopButton.tsx`, `TrashView.tsx`, `ActiveSessionsBanner.tsx`, `DeviceDetailPage.tsx`, `McpUrlCard.tsx` |
| D. Backup tab | 8, 21, 24 (button, column) | `DeviceBackupTab.tsx`, `DeviceBackupActiveJobs.tsx` |
| E. Logs and history | 9, 11, 13, 15 (Playbooks, Queued actions), 17, 22, 24 (IPV4, calendar sign) | `DeviceIpHistoryTab.tsx`, `DeviceLogsTab.tsx`, `DeviceEventLogViewer.tsx`, `deviceEventFeed.ts`, `DevicePlaybookHistory.tsx`, `DeviceQueuedActions.tsx` |
| F. Lists, groups, adding | 10, 12, 15 (Fleet, filters), 20, 24 (groups, reattach) | `AddDeviceModal.tsx`, `DevicesPage.tsx`, `DeviceGroupsPage.tsx`, `QuarantinedDevices.tsx`, `filterFields.ts`, `RunProgressPanel.tsx`, `FindingDrawer.tsx`, `ReattachDeviceDialog.tsx` |
| G. Contacts | 18, 19 | `ContactsCard.tsx`, `BulkContactImport.tsx` |
| H. Words | 14, 24 (Cpu, Ram) | `apps/web/src/locales/**` only. New keys that A to G need go in through this package, or it goes last |

## Single steps

Steps done against prepared answers (`page.route`), because the step is about the page:

- Connect Desktop: the remote sessions. Mac and Linux were played by the browser's own description.
- Remote tools (files, trash, registry, event log, scheduled tasks): the device's answers, 60 rows each. All heads stay and are opaque, light and dark.
- Held version: the refusal of the server. Both questions go by keyboard, and the focus returns to the patch's button.
- UniFi key: the list of consoles. The question names the mapped site; with an incomplete list it says so.
- `/devices/unassigned`: the switch and the waiting devices.
- "Nothing yet?" after five minutes: the browser's clock. Sentences of the trial phase: the server's refusal for token, link and installer.
- Reattach: the candidate. Its button is 30 pixels high.
- A refused save of a custom field: one red message, the typed text stays.

Steps done with a stand-in:

- Adding a device: no agent, but a real token from the window and a real enrolment request. The device landed in the chosen organization and site, was named in the window, and the link led to its record.
- 200 % zoom: a window of 640x500.

Points walked in part or not at all:

- `connect-desktop-first-use` 2, 3, 4: no real file, install or viewer. Words for Windows and the last step "Built-in viewer" not seen. In 5, Quick Support and the dialog of the session history not seen. 7 needs the viewer.
- `dates-and-missing-values` 1: Analytics in German holds; chat history and an automation with an old run not seen. 2: the archive window opened, the message after it and the 12/24 hour setting not followed. 3: holds on the invoice; the send window shows no due date for a draft. 4: holds, also "Not applicable" for network devices; the vendor updates tab is not switched on here. 5: posture holds, the member list of a finding was not looked at for missing values. 6: holds, circuits not seen. 9 and 10 not walked (no data for them).
- `device-record-filters` 11: playbooks hold; more than 50 AI tasks not walked.
- `device-tab-details` 3: the topology card was seen in its "switched off" state only.
- `keys-device-record` 2, 3: every field has its name in the page, no screen reader was heard; Safari and touch not possible. 7: there is no "Collect now" any more; later work took it out, so that part of the point is out of date. Refresh keeps the focus.
- `import-by-keyboard` 7, `small-device-record` 8: no screen reader. The chosen file and the error stand in live regions, and every cut path carries its whole text in `title`.
- Hardware, mail, payments, Microsoft, Google and a model key: not possible here.

Left as it was found: the repairs marked "tried" are out of the running copy again. The stack and its data are deleted.

## Bringing up the stack

- The documents fit except for two things. `pnpm wt-stack up` needs a `.env` that they do not describe for a fresh machine; the list in the CI job was used, plus `AI_ENABLED=true`.
- Behind a proxy with its own certificate the image builds fail. Base images with that certificate were built first and given as build contexts, then `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`.
- Metric anomalies show only when `mlFeatureFlags` has `ml.anomalies.enabled` in the organization's settings. Charts over 7 and 30 days read `metric_rollups`, not `device_metrics`.
- The walk stayed on `-36`; the stack was already up when `-38` was named.
