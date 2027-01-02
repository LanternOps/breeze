## State

Finished. All 12 lists are walked. The stack stayed on `fix/shared-parts-joined-36` at `aca5a18af0`, because it ran already when `…-38` was named. Nothing here was checked on `…-38`.

# A walk through the product: remote tools, networks and printers

Read only: no product file is changed. Paths without a folder in front are under `apps/web/src/`.
"Made up" means that the answer of the server was given by `page.route`; the page itself was the real one.

| List | Steps | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| discovery-lists | 12 | 12 | 0 | 0 |
| histories-on-a-phone | 9 | 8 | 1 (step 9: Audit Trail at 1024) | 0 |
| keys-remote-tools | 11 | 11 | 0 | 0 |
| last-browser-prompts | 7 | 5 | 0 | 2 (steps 6, 7) |
| last-hand-strips | 7 | 7 | 0 | 0 |
| last-searches-and-choices | 10 | 9 | 0 | 1 (step 4, one of its two price files) |
| monitoring-lists | 11 | 10 | 1 (step 4, harmless) | 0 |
| network-asset-actions-true | 9 | 8 | 1 (step 5: Printers) | 0 |
| old-device-tables | 4 | 4 | 0 | 0 |
| remote-tools-ask-and-stay | 10 | 9 | 0 | 1 (step 8, its second half) |
| shared-selection-and-windows | 15 | 15 | 0 | 0 |
| small-remote-tools | 5 | 3 | 0 | 2 (steps 1, 5) |
| **Together** | **110** | **101** | **3** | **6** |

Most findings below were seen beside the steps, on the pages that the lists open.

## Findings, worst for a person's day first

"Tried" means that the repair was put into the running page (as a style, or as a line that was taken back) and measured. "Not tried" is said where it is so.

**1. Printers: a paused printer cannot be resumed from its list. Size S.**
Monitoring, Printers → row menu → "Pause polling" on a printer that never reported supplies. The row then reads "Not monitored" and offers "Set up monitoring"; the menu has no "Resume polling". The lists on Discovery and Network do offer it. This is step 5 of `network-asset-actions-true`.
Cause: a paused printer without data gets no reason, so the list cannot tell it from one that was never set up.
- `packages/shared/src/utils/printerDerivations.ts:205`: `: { state: 'not_monitored', reason: 'paused' };`
- `components/networkAssets/NetworkAssetListView.tsx:58`: `configured: printer.state !== 'not_monitored' || printer.stateReason === 'paused',` and take the comment above it out
- `components/networkAssets/networkAssetPrinterColumns.tsx:42`: `if (printer.state === 'not_monitored' && printer.stateReason !== 'paused') {` so that the row says "paused"

Tried for the second line, with the answer of the first made up: "Resume polling" is there (without the line it is not). First and third line not tried; the tests of `derivePrinterState` name the old answer. Screenshot `r3-8`.

**2. Webhooks: Test, Edit and Delete are outside the table at 1280 px. Size S; M with cards for a phone.**
Integrations → Webhooks. The buttons stand from 1298 to 1436 px, the table ends at 1231; one has to scroll the table sideways to find them. On a phone they stand from 794 to 932 px and there are no cards.
`components/webhooks/WebhookList.tsx:226` and the cell of the same column: add `sticky right-0 bg-card` (head: `bg-muted`). Tried: 1076 to 1214 px. Better in the long run: the shared `ObjectList`, which gives the cards too. Screenshot `rl-18`.

**3. Audit Trail at 1024 px: "View details" is outside the table. Size S.**
The button starts at 1062 to 1111 px (by the length of the rows), the table ends at 999. In German it is outside at 1280 px too (1202 to 1462). Step 9 of `histories-on-a-phone` does not hold for this page.
`components/audit/AuditLogViewer.tsx:624-632`: the button is in the sixth of seven columns. Repair: make it a row action of the list, which the shared table keeps at the right edge, and leave only the text in the column. Not tried. Screenshot `rl-14`.

**4. Remote tools, Services at 360 px: the buttons cover the names. Size S.**
The Actions column stays at the right edge, from 138 to 310 px, over the names from 98 to 222 px. Three letters of each service can be read beside Start, Stop and Restart, so one can stop the wrong service.
`components/remote/ServicesManager.tsx:379` and `:459`: `max-xl:sticky max-xl:right-0` → `sm:max-xl:sticky sm:max-xl:right-0`. Tried: nothing covers the names, and the buttons are reached by scrolling the table. Screenshots `small-phone-services`, `rp-1`.

**5. Scheduled Tasks at 1280 px with a task open: buttons are cut. Size S.**
The row buttons reach to 977 px, the open task begins at 948: Disable and Enable are cut off. In the panel the tab History is cut as well.
`components/remote/ScheduledTasks.tsx:897` and `:951`: the column is held at the edge only below `xl` (`max-xl:sticky …`); take `max-xl:` away at all three words of both lines. Tried: 872 to 932 px. For the tabs of the panel: `overflow-x-auto` on their row (not tried). Screenshot `rp-5`.

**6. An organization's tabs in German: "Mehr" is outside the window at 1280 px. Size S.**
Organization record in German. "Mehr" stands from 1231 to 1295 px in a window of 1280, so its arrow is cut and the page begins to scroll sideways inside. Every page with this strip can have it.
Cause: the widths are measured with the English words, before the German ones are there, and are measured again only when an id or a count changes.
`components/shared/OverflowTabs.tsx`, `primaryKey`: `` `${t.id}:${t.count ?? 0}:${t.label}` ``. Tried: 1108 to 1172 px, one more tab goes into "Mehr". Screenshot `hg-2`.

**7. Event Logs at 1280 px: one long message pushes the device out. Size S.**
The Device column stands from 1366 to 1535 px, the table ends at 1255. One reads the error and not where it happened.
`components/logs/LogSearch.tsx:373`: `max-w-[640px]` → `max-w-[320px] 2xl:max-w-[640px]`. Tried at 1280: 1086 to 1255, all of it in view. Screenshot `rl-16`.

**8. Terminal and File Browser at 360 px: "Disconnect" and "Upload" are outside. Size S.**
Disconnect stands from 304 to 427 px, Upload from 362 to 457 px.
`components/remote/RemoteTerminal.tsx` (the row under `{/* Header */}`) and `components/remote/FileManager.tsx:1036`: `flex flex-wrap items-center justify-between gap-2`, and `flex-wrap` on the group of buttons in it. Tried: 192 to 315 and 41 to 136 px. Screenshots `rp-2`, `rp-3`.

**9. Dark mode: the calendar icon is black on black. Size S.**
Every date field; tick boxes are bright white as well. Nothing tells the browser that the page is dark.
`styles/globals.css`: `.dark { color-scheme: dark; }`. Tried on one page: the icon shows. All pages with native fields change, so look at a few. Screenshot `hz-3` shows a date field as it is now.

**10. Configuration policy at 360 px: "Applies to" lies on itself. Size S.**
Name of the target (to 258 px by its box, its chip longer), the device count (190 to 258) and Edit (274 to 327) are on one line and cover each other.
`components/configurationPolicies/AppliesToStrip.tsx:122`: `min-w-0 flex-1` → `min-w-0 flex-1 basis-40`. Tried: count and Edit go to the next line. Screenshots `rs-19a`, `rs-19`.

**11. Audit Trail, detail window on a phone: the details run out of the window. Size S.**
The line `{"path":…}` goes past the card and is cut at the edge, at 360 and 390 px.
`components/audit/AuditLogDetail.tsx`: `wrap-anywhere` on the value under "Details". Tried: all of it is readable. Screenshots `r2-15a`, `r2-15`.

**12. Three strips do not show the open tab on a phone. Size S each.**
Opened by an address, the strip stays at its beginning and no tab looks chosen:
- Remote tools at 360 px at `#eventlog`, `#tasks`, `#terminal`, `#files`: `components/remote/RemoteToolsPage.tsx:1217`
- AI governance at 390 px at `#denials`: `components/ai-risk/AiRiskDashboard.tsx:473`
- Settings of a network asset at 360 px opened at Danger (the focus is on Identity too): `components/devices/networkDevice/settings/NetworkAssetSettingsModal.tsx:79`

Repair: the shared `OverflowTabs` does this already (`showOpenTab`); otherwise `scrollIntoView({ block: 'nearest', inline: 'nearest' })` for the open tab in an effect. The call was tried on AI governance: Denials goes from 518–621 to 271–374 px. The other two not tried.

**13. German: words with a wrong meaning. Size S.** All under `locales/de-DE/`.

| Where | Reads | Means | Should be | Line |
|---|---|---|---|---|
| Network changes, filter | Alle Seiten | all pages | Alle Standorte | `discovery.json:600` |
| Network changes | Schurke | villain | Unbekanntes Gerät | `discovery.json:403`, `:618` |
| Billing filters | Alle Seiten | all pages | Alle Standorte | `billing.json:284`, `:2604` |
| Device, boot history | Stiefel verfolgt | footwear | Erfasste Starts | `devices.json:791` |
| Device, IP history | Aufgaben | tasks | Zuweisungen | `devices.json:2029`, `:2041` |
| Remote tools, tab | Dienstleistungen | services one buys | Dienste (as the page below says) | `remote.json:701` |
| SNMP templates | OID zählen | count the OID | Anzahl OIDs | `common.json:2393` |
| Quote, tab Editor | Herausgeber | publisher | Editor | `billing.json:1990`, `:2521` |
| Accounting connection | Umwelt | nature | Umgebung | `integrations.json:1423`, `settings.json:6942` |
| Privileged access, date | Zu | closed / to | Bis | `security.json:1251`, `billing.json:2624`, `policies.json:2348`, `settings.json:1064` |
| AI governance, tab | Zulassungen | licences | Genehmigungen | `security.json:59`, `:2757`, `aiOperator.json:543`, `:553` |
| Catalog settings | AI-Produktkopierstil | style of copying | KI-Stil für Produkttexte | `billing.json:2777` |

Of the four "Zu" only the first was seen on its page; the other three stand beside "Von" in the file in the same way. One of the "Aufgaben" lines reads "Alle Aufgaben" and becomes "Alle Zuweisungen".

**14. "1m ago" stays English in every language. Size S to M.**
Seen on approvals and lists in German ("6m ago" beside German words). `lib/utils.ts:98-112` has the English words in the code; about 15 components use it. `lib/dateTimeFormat.ts:160` has a function of the same name that follows the language. Repair: `export { formatRelativeTime } from './dateTimeFormat';` in `lib/utils.ts` in place of the old one. Not tried; the words get longer ("6 minutes ago"), and after a week it still counts days where the old one shows a date, so look at narrow places.

**15. Script proposal in Action approvals: two Approve buttons side by side. Size S.**
With the proposal open, the window's own Approve is grey until the dangerous patterns are ticked. Right beside it, under it on a phone, the row's Approve stays green and sends no ticks. By the code the server refuses such an approval (`apps/api/src/services/approvals/strictAcknowledgement.ts`, `strict_acknowledgement_incomplete`). The press itself was not carried out, because the request was made up.
`components/approvals/ApprovalsInbox.tsx:2120` ff.: leave the row's Approve and Deny out while `reviewOpenId === approval.id`. Not tried. Screenshots `h-7b`, `hd-7b`.

**16. Partner trust queue at 1280 px: "Review requested" is covered. Size S.**
The last column is almost wholly under the row's buttons, in English and German. `components/admin/TrustQueueList.tsx:216`: put it before "Devices", or leave it out of the columns shown at first. Not tried. Screenshots `i-1`, `ig-1`.

**17. Scripts, Export at 390 px: "Export 200 selected" is cut in its button. Size S.**
`components/scripts/ScriptBundleImport.tsx:196-216`: `flex-wrap` on the row, `h-10` → `min-h-10` on the two buttons. Not tried.

**18. Services of an offline device: "- of - services on …". Size S.**
`components/remote/ServicesManager.tsx:313`: when `unknown`, leave the line out; the message below says already that the device is offline. Not tried.

**19. Network record: "No OIDs in this template" where there is no template. Size S.**
An asset without SNMP shows it under Collection. `components/devices/networkDevice/reachabilityCopy.ts:149`: answer with the words for "Not applicable" when `templateId` is null. Not tried. While the only network check has not run yet, the card also says "Nothing is being monitored yet"; once it has a result the card is right (checked with a fresh asset).

**20. Smaller things, each S.**
- Two headings nearly alike and two Refresh buttons on Fleet findings ("Findings", "Fleet Findings").
- Network changes, Results at 1024 and in German at 1280: Status is hidden behind the row's buttons; Baselines at 1280: "Known assets" too. The same cause as number 16.
- Two "New check" buttons on one page of Monitoring.
- German, Network changes: "Anerkannt" beside "Unbestätigt" and "bestätigte"; "Entdeckungsprofile" beside "Erkennungsprofile"; "Basislinie" beside "Baseline". One word each.
- "Every 1 hours" / "Alle 1 Stunden" (`locales/*/discovery.json:160`, `:257`) and "Acknowledged 2 event(s).": no plural forms.
- Raw names in lists: `run_key`, `startup_folder`; "blocked" in small letters in DNS events; "Event Id", "Parent Pid".
- Change history: the number at the heading says 100 when 100 of 130 are loaded; IP history says "50+" there.
- Registry and Scheduled Tasks: the foot shows the raw id of the device.
- Timesheet for a person without the right to read users: a red 403 for `/users` in the console at each load (`components/time/timesheetShared.tsx:237`). The page works.
- Custom fields, import of values: "Import 2 rows" stays on though every value says "No such field". The question on leaving the window speaks of "this section" and "switching".
- Add package: the categories are made from English words (`components/software/AddPackageModal.tsx:804`); the label "Source" touches its field. Catalog settings: "Default markup (%)" touches its field.
- Wisp, "Link an item": the status of a ticket reads "open" or "closed" in German too.
- Filter words in the software drawer stay English in German ("Removal", "Devices with …").
- Table heads in capitals on some pages and in small letters on others; dates as "1/2/2027, 1:56:04 AM" and "Jan 2, 2027" on one page.

## Packages

No two touch the same file, apart from the one order named in the last line.

| Package | Findings | Files |
|---|---|---|
| A. Remote tools | 4, 5, 8, 12 (remote tools), 18 | `components/remote/*` |
| B. Printers | 1 | `printerDerivations.ts`, `NetworkAssetListView.tsx`, `networkAssetPrinterColumns.tsx` and their tests |
| C. Logs and audit | 3, 7, 11 | `components/audit/*`, `components/logs/LogSearch.tsx` |
| D. Shared strip and dark mode | 6, 9 | `OverflowTabs.tsx`, `styles/globals.css` |
| E. Webhooks | 2 | `components/webhooks/*` |
| F. German words | 13, the German lines of 20 | `locales/de-DE/*` |
| G. Relative times | 14 | `lib/utils.ts` and its tests |
| H. Approvals and trust queue | 15, 16 | `components/approvals/ApprovalsInbox.tsx`, `components/admin/TrustQueueList.tsx` |
| I. Single phone repairs | 10, 12 (AI governance), 17 | `AppliesToStrip.tsx`, `AiRiskDashboard.tsx`, `ScriptBundleImport.tsx` |
| J. Network record | 12 (settings), 19 | `components/devices/networkDevice/*` |
| K. Small things | the rest of 20 | the files named there; plural forms need `locales/*`, so after F |

Start with B, E and A.

## Single steps

**discovery-lists**: 1 to 12 hold; 6 with made up answers.

**histories-on-a-phone**
- 1 to 8 hold. Step 6 speaks of next and last page; the page has "Load more" now.
- 9 does not hold for the Audit Trail at 1024 px (finding 3). It holds for IP history, boot history and DNS. Change history was looked at at 1280 in German, not measured at 1024.

**keys-remote-tools**: 1 to 11 hold, by keyboard only, with a made up device.

**last-browser-prompts** (390 × 500 and 1280 × 800)
- 1 holds. Restrict and Suspend open on Cancel; a short reason keeps the button off; Enter sends nothing in either field; a wrong email is refused by the real server, in the window, and both texts stay.
- 2 holds. After Cancel in the second question the reason is there again and nothing was sent. The refusal by the server was not tried, only Cancel.
- 3 holds. With an earlier version the field is filled and marked; without one it is empty and the button is off. The test itself was not run.
- 4 holds. Added, changed, removed. `mailto:a@example.com` is refused with "Only http:// and https:// links are allowed". Nothing was saved in 2.5 seconds with the window open; one save after leaving the block.
- 5 holds. The link is on the whole text of the cell.
- 6 not possible: no page puts the rich text editor into a dialog or drawer now (searched in the code). Instead: with a table cell in editing, Escape closes only the link window and the focus goes back to the cell.
- 7 not possible here (Safari, a real phone).

**last-hand-strips**
- 1 holds at 390: arrows, Home and End move the tab, the strip follows, the address too.
- 2 holds at 390: one line; End opens Closed.
- 3 holds, connection and mappings made up: after Back, Customers is open and no item row is left.
- 4 holds: the question appears, Cancel keeps the text and the tab.
- 5 holds, grant and thread made up, the picker and its rows real: the first Escape closes the menu, the second the dialog, and the focus goes back to "Link an item". At 360 the kinds scroll (810 px of tabs in 286 px); 390 was not opened for this step.
- 6 holds, both isolations made up: each token stands at its own device.
- 7 holds, request and proposal made up: the link opens the page of the proposal.

**last-searches-and-choices**
- First round: 1, 2, 3, 5, 6 hold; 1, 3, 5 and 6 with parts made up (long lists, import buttons, the support flag, uploads configured).
- First round, 4: holds for the SFTP price file (no request while typing, one on Enter). Not possible for the other distributor: its panel is hidden in the product on purpose (`components/integrations/IntegrationsPage.tsx:108-114`).
- Second round: 1 to 4 hold.

**monitoring-lists**
- 1, 2, 3 hold. 1: the new state after a real run needs an agent.
- 4 does not hold as written: the address of Results keeps `templates.*` keys. The comment in `monitoringHash.ts` says that this is meant, and nothing on the page is wrong by it.
- 5 to 11 hold; 6 and the held number of 9 made up. 11: the drawer with a filled form could not be reached by hand.

**network-asset-actions-true**: 1 to 4 and 6 to 9 hold. 5 does not hold on Printers (finding 1).

**old-device-tables**: 1 to 4 hold; 3 with a page flag and two devices made up. Not tried: a site chosen in the drawer, 1024 px.

**remote-tools-ask-and-stay**: 1 to 7, 9 and 10 hold with a made up device. 8: leaving closes the connection both ways; that Session history shows it needs a real device.

**shared-selection-and-windows**
- First round, 1 to 9 hold. Made up: the 250 candidates of 1, the catalog of 2, the paused fixes of 8. The list of actions in 2 had only two entries, so it did not have to scroll.
- Second round, 1 to 6 hold.

**small-remote-tools**: 2, 3, 4 hold. 1 (a real phone) and 5 (Safari) not possible here.

**Looks.** The pages of each list were opened dark at 360 px and in German at 1280; for `last-browser-prompts` the windows were walked dark at 390 × 500 and the pages opened dark at 360. On every page the console shows one 404 from the sign-in page; its cause was not looked for. No other red lines than the one in number 20 and those of refusals that the steps ask for.

## What was not got to

- The first and third line of finding 1 together with the real server.
- The repairs marked "not tried".
- Everything that needs a real device, a real phone or Safari.
- The Wisp page's own conversation: it needs the server part that is off here, so the page said that it could not open it. Only the picker was walked.
- Whether any of this is different on `fix/shared-parts-joined-38`.

## How the stack was brought up

- The Docker service did not run and had to be started by hand.
- Behind a proxy with its own certificate the image builds failed at the package steps. The images were built beforehand with that certificate given to the build; then `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users` worked as the documents say.
- `--org-users` is needed for the organization admin and viewer.
- Devices of two organizations have to be written in separate transactions.
- Ids have to be real UUIDs (version and variant digit): with made up hashes some detail routes answer 400 or 404, which looks like a fault of the page.
- Scheduled workers run in the stack and time out running jobs that are only seeded; seed them right before the step.
- All data was invented. The stack was taken down at the end.
