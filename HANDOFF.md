## State
Finished

All nine lists were walked on the joined product, commit `bbdcfb5277` of `fix/shared-parts-joined-55`. No product file was changed. **No step that could be followed here fails.** What does not hold was seen beside the steps: 23 findings, two of them important.

One private note for the orchestrator: `apps/api/src/routes/pam.ts`

## Table

| List | Steps | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| `policies-alerts-fixes-second-walk` | 8 | 8 | 0 | 0 (the screen reader part of step 4 was read in the DOM only) |
| `small-lines-after-reviews` | 9 | 9 | 0 | 0 |
| `scripts-say-whose-groups` | 6 | 5 | 0 | 1 (screen reader: the DOM only) |
| `back-keeps-your-place` | 5 | 1 | 0 | 4 (Safari swipe, phone gesture, screen reader, production build); what can be done in Chromium of them holds |
| `shared-windows-and-tab-strips` | 11 | 9 | 0 | 2 (screen reader, Safari and Firefox) |
| `a-read-ends-and-rows-stay` | 6 | 6 | 0 | 0; two parts not reached: screen reader in 3 and 5, more than 1,000 devices in 6 |
| `copies-of-scripts-have-an-owner` | 11 | 10 | 0 | 1 (screen reader) |
| `printer-page-and-queued-actions` | 5 | 4 | 0 | 1 (Firefox and Safari) |
| `english-in-word-lists` | 14 | 14 | 0 | 0; three parts not possible: the model's answer in 7, the import below cost in 11, Wisp in 13 |

"Holds" with an answer made up by `page.route` is marked in the single steps.

## Findings

Paths without a beginning are under `apps/web/src/components/`. "Tried" means: the lines were put into the running stack, looked at, and taken back. All other repairs are proposals that were not run.

### Important

**1. Privileged access: the name of the program is cut off in the window where one approves it.** Size S.
- A person presses "Respond" on a request with a long path. The window shows the beginning of the path and "…"; the file name at the end, the thing that is approved, is only in the hover title. On a phone it cannot be read at all.
- Proof: `l5-en-3-1024-0`, `l5-en-3-640-0`, `l5-dark-3-360-1`.
- File: `pam/PamRespondModal.tsx:357`. Tried, the whole path shows at 360 px (`fix-pam`):
```diff
-            <div className="truncate font-medium" title={requestTarget(request)}>
+            <div className="break-all font-medium">
```

**2. Software package window on a phone: the Close button is outside the window.** Size S.
- At 360 px, open a package from the software library. The marks beside the name push the Close button over the edge: in English it begins at 352 of 360 px, in German at 361, so it cannot be seen or pressed. The mark "Partner-wide" sticks out as well. Only a tap beside the window or Esc closes it. Seen again in a fresh browser.
- Proof: `l9-close-en-US`, `l9-close-de-DE`, `l9-dark-8v`.
- File: `software/SoftwareCatalog.tsx:1141-1191`. Tried, the button stands at 283 to 319 px (`fix-pkg`):
```diff
-            <div className="flex items-start justify-between">
-              <div className="flex items-center gap-3">
+            <div className="flex items-start justify-between gap-3">
+              <div className="flex min-w-0 flex-wrap items-center gap-3">
@@ the Close button
-                className="inline-flex h-9 w-9 items-center justify-center rounded-md border bg-background hover:bg-muted"
+                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border bg-background hover:bg-muted"
```

### Annoying on a normal day

**3. An alert names a different device than the list it was opened from.** Size S.
- The list of alerts and the device page show the display name; the page of the alert and "Needs attention" on the dashboard show the host name.
- Proof: `l1-en-alerts`, `l1-en-6`.
- Files: `alerts/AlertDetailPage.tsx:159` (tried, `fix-alert`), `dashboard/AlertsFeed.tsx` (the same idea, not tried):
```diff
-        ? data.device?.hostname || data.deviceName || stableT('alertDetailPage.unknownDevice')
+        ? data.deviceName || data.device?.hostname || stableT('alertDetailPage.unknownDevice')
```

**4. Export of scripts: "Select all" takes 200 of 2,100 and does not say that 1,900 are left.** Size M.
- The window has no search either, so a script further down is found only by scrolling. It does say that a bundle holds 200 at most.
- Proof: `l6-en-6`. File: `scripts/ScriptBundleImport.tsx`, about 150-215.
- Repair: a search field over the list, and beside the button "200 of 2,100 chosen. A bundle holds 200 scripts at most."

**5. Manual asset: the choice of a device to link offers devices of other sites, and the server refuses them.** Size S.
- The person chooses, saves, and gets "Device does not belong to the same site as this asset". The placeholder is cut too ("Search network ass").
- Proof: `l4-en-assetlinked`. File: `devices/ManualAssetLinkPicker.tsx`; the device list client already takes `siteIds` in its `scope`.
- Repair: pass the asset's site in the `scope` of the picker.

**6. A right that is taken away leaves the dashboard half empty until the next sign-in.** Size S.
- Take `alerts:read` from a role. The person reloads: the alert tiles stay with dashes, and two requests are refused on each load. (A right that is *given* arrives with the reload, as the list says.)
- Proof: `l2-de-9tix`. File: `dashboard/useReadRights.ts:22`: the account is read again only when a right is missing.
- Repair: when a tile is refused with 403, call `fetchAndApplyPreferences()` once.

**7. Ticket list without the right to read tickets: five red console lines.** Size S.
- The repaired question for the numbers is gone, but the page still asks for the tickets, their settings, the mail settings, the categories and the users, and each is refused.
- Proof: `l8-en-5`. File: `tickets/TicketsPage.tsx:269,270,507-528`.
- Repair: put these reads behind the same check as `/tickets/stats`.

**8. Occurrences of a deliverable: "Mark delivered" on the last row opens its form out of sight.** Size S to M.
- The form opens below the visible edge, and the focus falls back to the drawer. The same after "Reopen".
- Proof: `l5-en-4b`. File: `deliverables/OccurrenceDrawer.tsx`, about 638 and 672.
- Repair: after opening, focus the note field and call `scrollIntoView({ block: 'nearest' })`.

**9. Each occurrence says "Next due", also one delivered a year ago.** Size S.
- Proof: `l5-en-4`. File: `deliverables/OccurrenceDrawer.tsx:387`.
- Repair: a word of its own, `t('drawer.due')` "Due" ("Fällig"), in place of `t('table.nextDue')`.

**10. Queued actions of a device.** Size S.
- Cancel with the keyboard leaves the focus on nothing (`devices/DeviceQueuedActions.tsx:386`); repair: focus the heading of the card, or the next row's button. Proof: `l8-en-4c`.
- On a phone the day of expiry is cut ("Expires 1/8…", line 366 `truncate`); repair: `sm:truncate`. Proof: `l8-dark-4`.
- The list of activities beside it says "script" and "update", the code names, while the card says "Run script". Proof: `l8-en-4`.

**11. Episodes of a monitor: three columns without headings, and after a day each row says "1 day ago".** Size S.
- 23 rows in a row read the same. The columns do not stand under each other.
- Proof: `l5-en-9b`. File: `monitoring/MonitorActivityTab.tsx:134-140`.
- Repair: a grid with fixed columns, headings, and date and time in place of the relative time.

**12. On a phone, nothing says that there are more tabs.** Size M, a decision.
- The tabs of an organization and of `/backup` scroll sideways. In German `/backup` shows exactly 3 of 11 tabs, whole, so the strip looks complete. Ticketing and tickets have "More". The comment in the code says that scrolling is wanted there.
- Proof: `l5-de-8-360-backup`. Files: `shared/OverflowTabs.tsx:86-102`, `backup/BackupTabStrip.tsx`.
- Repair: keep the scrolling and add a shade at the edge that has more.

### Small

**13. Ticket list in German at 1024 px: the box "Zusammengeführte anzeigen" runs out of the window;** at 360 it touches the edge. `tickets/TicketFilterBar.tsx`, let the line wrap. `l5-de-8-1024-tickets`. S

**14. Choice of a condition field on a phone ("Run script", more filters): the list is wider than the window.** It ends 3 px beyond the edge, and opens under the foot of the window, so one sees only its search box until one scrolls. `filters/FieldSelector.tsx:108`, `w-72 max-w-[calc(100vw-6rem)]` and scroll it into view on opening. `l9-field`, `l9-dark-5`. S

**15. Gmail card on a phone: "Connected" lies over the name and sticks out of the card.** `settings/GmailMailboxCard.tsx`, `flex-wrap` and `min-w-0`. `l6-dark-g`. S

**16. Buttons that do nothing for a reader look alive:** "Add automation" and its bin, `configurationPolicies/featureTabs/AutomationTab.tsx:534-545`, and "Add recipient", `alerts/NotificationChannelForm.tsx:449`. Add `disabled:cursor-not-allowed disabled:opacity-50`. `l1-en-auto`, `l1-en-8`. S

**17. Parts that touch.** S each.
- Automations of a policy at 360: the button sticks out of the card (`AutomationTab.tsx`, about 505-545, `flex-wrap gap-2`). `l1-dark-auto`
- Monitors of a policy: the two blocks about conversion (`configurationPolicies/featureTabs/MonitorsTab.tsx:692`, `space-y-6`). `l1-de-mon`
- "Add package": the label "SOURCE" and its first choice (`software/AddPackageModal.tsx:863`, `cn("block", labelCls)`). `l1-en-soft`
- A finding: the line that the latest runs could not be read and the first run (`fleet/FindingDrawer.tsx:324`, `mb-2`). `l2-en-2`

**18. Sensitive data: the scans name only the host, the findings the display name.** `apps/api/src/routes/sensitiveData.ts:635,685,799`, send the display name too. `l1-en-7scans`, `l1-en-7findings`. S

**19. "Recent" in the side bar:** a script and its history of runs stand there with the same name and sign, one below the other. Add "History" to the second. `l3-en-list`. S

**20. The tour says "Press Cmd+K" on every computer,** while the search box beside it says CTRL+K. `locales/*/common.json:2974`, "Press Ctrl+K (Cmd+K on a Mac)". `l4-en-tour1`. S

**21. Words that are wrong or missing** (all `locales/`). S together.

| File and line | Now | Better |
|---|---|---|
| de `devices.json:2218,2805` | "Erniedrigend" (humiliating), the trend of the reliability | "Abnehmend" |
| tr `devices.json:2218,2805` | "Aşağılayıcı" (the same mistake) | "Kötüleşiyor" |
| de `scripts.json:767` | "Löschen ({{count}})" on the button that clears the choice of devices | "Auswahl aufheben ({{count}})" |
| tr `alerts.json:197` | "Teşekkürler" (thank you) | "Onayla" |
| de `alerts.json:197` | "Ack" | "Bestätigen" |
| de `policies.json:2116,2998` | "Laden Sie URL herunter" | "Download-URL" |
| de `scripts.json:773` | "Bestätigen Sie Ausführen" | "Ausführung bestätigen" |
| de `devices.json:4512` | "Angefordert von ein Benutzer" | "einem Benutzer" |
| de `common.json:3116` | "Akzeptiere" | "Akzeptieren" |
| de and tr `tickets.json:533` | "Alles offen", "Hepsi açık" | "Alle offenen", "Tüm açıklar" |
| de `devices.json:673,1001` | "Alarmverlauf" under the tab "Warnungen" | "Warnungsverlauf" |
| de `policies.json:931,934,935` | "Überwachung(en)" beside "Monitore" in one tab | "Monitor(e)" |
| de `billing.json:1537` | "Vorschlag senden" in a window about an "Angebot" | "Angebot senden" |
| de `admin.json` | "AI-…" in 23 names, "KI" everywhere else; "Quotes" in the audit log | "KI-…", "Angebote" |
| tr `common.json:74` | menu "Organizasyonlar", pages "Kuruluşlar" | one of the two |
| fr `common.json:33,923` | menu "Scénarios", pages "script" | "Scripts" |

**22. English in a German device page, list and chat.** S to M.
- Management tab: "4 Werkzeugs quer erkannt 4 Kategorieies". The sentence is glued from parts with the English endings "s" and "ies". `devices/DeviceManagementTab.tsx:343-351`; one key with plural forms, `detectedSummary`, for all languages. `l9-de-4`
- Columns of the device list: "Tags, Last User, Uptime, Enrolled, Desktop Access, Reliability" stay English, also as headings. They have no word under `deviceList.tableColumns` in `devices.json`; the fallback is the English list in `packages/shared/src/constants/deviceListColumns.ts`. `l9-de-2c`, `l9-de-2`
- Findings page: the mark above the chat says "Findings". `fleet/FleetOrchestrationPage.tsx:290`; use the page's title. `l9-de-7b`

**23. Code names as text, a decision that is still open from the earlier report:** "Run disk_cleanup" (`remediation/SuggestionRow.tsx`) and "run_script" in the window of privileged access. Recommendation: the names that the preview uses already.

## Packages

No two packages touch the same file.

| Package | Findings | Files |
|---|---|---|
| A. Windows that hide something (first) | 1, 2, 14, 17 (Add package), 23 (privileged access) | `PamRespondModal`, `SoftwareCatalog`, `AddPackageModal`, `FieldSelector` |
| B. Names of devices | 3, 18 | `AlertDetailPage`, `AlertsFeed`, `sensitiveData.ts` |
| C. Rights | 6, 7, 13, 16, 17 (Automations, Monitors) | `useReadRights`, `TicketsPage`, `TicketFilterBar`, `AutomationTab`, `MonitorsTab`, `NotificationChannelForm` |
| D. Drawers and lists | 4, 5, 8, 9, 10, 11, 15, 17 (finding) | `ScriptBundleImport`, `ManualAssetLinkPicker`, `OccurrenceDrawer`, `DeviceQueuedActions`, `MonitorActivityTab`, `GmailMailboxCard`, fleet `FindingDrawer` |
| E. Words (alone, because all language files are in it) | 19, 20, 21, 22, 23 (suggested fix) | `locales/**`, `DeviceManagementTab`, `FleetOrchestrationPage`, `SuggestionRow`, the side bar |
| F. Tabs on a phone, after a decision | 12 | `OverflowTabs`, `BackupTabStrip` |

The new word of finding 9 ("Due"), the sentence of 4 and the headings of 11 go into the language files: D either comes after E or hands its words to E.

## Single steps

"en" is light at 1280x800, "dark" is 360x740, "de" is German at 1280. Steps are named by their number in the report.

**`policies-alerts-fixes-second-walk`** (en, dark, de)
1. Monitors as a reader: holds.
2. As a person of one site: holds.
3. "Attach all" pale and without effect: holds.
4. Patches, two ticked, by keyboard: holds; the reason was read in the DOM, not with a screen reader.
5. Chat approval with four devices: holds (made-up stream).
6. Alert with a suggested fix: holds; see finding 3.
7. Sensitive data in dark: holds; see finding 18.
8. Channel as a reader: holds; see finding 16.

**`small-lines-after-reviews`** (en; dark 1, 3, 6, 8, 9; de)
1. Show a key again: holds. Wrong and right code with the server; the refusal itself made up.
2. Finding with runs that cannot be read: holds; see finding 17.
3. Holds.
4. Times of the backup: holds with a made-up state (no backup policy in the data).
5. Slow look-up: holds (made up).
6. New AI agent, box announced: holds.
7. Activities in German: holds.
8. Printers: holds.
9. Dashboard by rights: holds; see finding 6.

**`scripts-say-whose-groups`** (en, dark, de for 1 to 3)
1. Real run on groups of two organizations: holds, only the chosen one was queued.
2. Partner-wide group: holds.
3. Six groups and "and N more": holds in the DOM; no screen reader.
4. French and Italian: holds (made-up answer).
5. Right given later: holds.
6. Distances between blocks: holds on the settings of an organization, the AI tab, the portal and billing.

**`back-keeps-your-place`** (en, dark; not in German)
1. Safari swipe: not possible. The same way with Back in Chromium holds on devices, organizations, audit log and alerts.
2. Gesture on a phone: not possible.
3. Asset linked by keyboard: the focus goes to the list and after saving to the row; no screen reader. See finding 5.
4. Production build: not possible. Holds in development mode with 119 devices.
5. Draft quote with the line about the second factor: holds, 16 px free at 1280 and 360.
- Points of the table: the line of the chat and the tour with 4 steps (3 on a phone) hold; see finding 20.

**`shared-windows-and-tab-strips`** (en, dark, de; 8 in Turkish as well)
1. Long window at 720 px: holds; the scroll bar with visible bars at 600 px.
2. At 200 %: holds.
3. Privileged access at 1024 and 640: holds as a window; see finding 1.
4. Last occurrence marked as delivered: holds; see findings 8 and 9.
5. More than five backup alerts by keyboard: holds.
6. AI for Office, step 6, refused read: holds (made up).
7. Tool sources, "Add" and "Edit": hold ("Edit" on a made-up row).
8. "More" in German and Turkish at 1024 and 1280, tickets at 360: holds; see findings 12 and 13.
9. 40 episodes, the last one reached: holds; the link of the monitor to the device was made up, the episodes are real. See finding 11.
10. Screen reader: not possible. In the DOM the focus and the name are right; nothing says that the window is loading.
11. Safari and Firefox: not possible.

**`a-read-ends-and-rows-stay`** (en, dark, de; refusals made up)
1. A read that hangs: holds, the error came after 33 s with the real clock, Retry loads, the focus stays.
2. Lockout question: holds, the question and the tick stay.
3. Start scan, one device refuses: holds; no screen reader.
4. Device that is not trusted: holds.
5. Delete a site while the list fails: holds on both pages; no screen reader.
6. 2,100 scripts: holds, listed in under 2 s. Accounts with more than 1,000 devices: not reached. See finding 4.
- Points of the table: Gmail card and service principals hold; the rows of the sign-in providers after a delete were not walked.

**`copies-of-scripts-have-an-owner`** (en; dark 1, 2, 8; de 1, 3, 6, 8, 9)
1 to 9. Hold.
10. Save after the rights were taken out of the browser: holds, 7 s with the load.
11. Screen reader: not possible. Title, sentence and "Copy into" are right in the DOM.

**`printer-page-and-queued-actions`** (en, dark, de)
1. Pop-ups blocked: holds (made-up tunnel, blocked window imitated).
2. Link after 11 minutes: holds (clock put forward), a second tunnel is made.
3. Firefox and Safari: not possible.
4. More than five queued actions: holds; see finding 10.
5. No question for the ticket numbers: holds; see finding 7.

**`english-in-word-lists`** (de first; dark in German except 2, 3, 10 and 11; English only for 13)
1. VM host with 2 and with 3 devices: holds; on a phone with 2.
2. Badge of reliability: holds, score and trend; the word of the trend is wrong, finding 21. The provisional form was not seen, no device in the data has it.
3. Badge of the watchdog: holds.
4. Names of the categories: hold; the sentence above them does not, finding 22.
5. Run by condition, search "betrieb": holds, the headings are German too; see finding 14.
6. Help bubbles: all 7 hold in German in both views with the keyboard and with the mouse. On a phone the cards have no bubbles.
7. Fleet buttons: hold, all 8 were pressed, and each name and each prompt sent is German (made-up session; the model's answer is not possible here).
8. "Insert variable": holds, groups and names are German, Esc closes only the menu.
9. Kinds of detection rules: hold.
10. Huntress and SentinelOne, both not connected: hold. The steps of a connected one were not seen.
11. Price file: saving without a connection gives the German sentence, holds (connection cut, state made up). The other panel, with the import below cost, is hidden from the page on purpose: not possible.
12. New scan of sensitive data: holds.
13. Times in English: notifications, approvals and CIS results have room at 1280; at 360 looked at in German, where they fit too. Wisp: not possible, no model key.
14. Reviewed group without network: holds, a German error with Retry.

## Not reached

- Real devices, mail, model answers, Microsoft and Google accounts, TD SYNNEX, screen readers, Safari, Firefox, a production build.
- German for `back-keeps-your-place`.
- English and light for `english-in-word-lists` except step 13; the parts named in its steps.
- The contrast of the orange "medium" mark on a suggested fix in light was noticed by eye as weak and not measured (`remediation/suggestionRowModel.ts:53`).

## The stack, where the documents did not fit

- The Docker daemon had to be started by hand.
- Behind a proxy that opens TLS, the images do not build. The base images were built first with the proxy's certificate in them, with the host's network and the proxy as build arguments.
- `.env` came from the list of the CI job `portal-dev-e2e`. Added for these lists: `AI_ENABLED`, `TOOL_SOURCES_ENABLED`, `PRE_ASSIGNMENT_ENROLLMENT_ENABLED`, `PUBLIC_ENABLE_NETWORK_DEVICES_IN_LIST` (all `true`), `BREEZE_PREVIEW_FEATURES`, `CLIENT_AI_ENTRA_CLIENT_ID`, `FORCE_HTTPS=false`.
- AI for Office must also be switched on for the partner in the database.
- Then `pnpm wt-stack up --org-users`: 1,622 migrations, six healthy containers.
- Afterwards the stack was taken down and the `.env` deleted. The screenshots stayed on the machine.
