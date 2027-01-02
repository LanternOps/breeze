## State

Finished.

A read-only walk of eight lists, on the joined product at `41faf776ee` (`origin/fix/shared-parts-joined-48`). No product code changed. Chromium only, headless. All data invented.

"Measured" means read from the page with a script. "Seen" means I looked at the screenshot. Repairs marked **tried** were tried as a style in the open page, not as a change of the source; no repair here has been through the tests.

## Result

| List | Steps | Hold | Hold in part (rest named below) | Do not hold | Not possible here |
|---|---|---|---|---|---|
| keys-sign-in | 12 (9 + 3; the brief says 0) | 6 | 5 | 0 | 1 |
| small-leftovers-starting-and-saving | 6 | 4 | 1 | 1 | 0 |
| frame-follows-the-menu | 8 | 8 | 0 | 0 | 0 |
| loose-ends-header-and-ticket | 6 | 5 | 0 | 1 | 0 |
| leftovers-focus-and-results | 9 | 7 | 2 | 0 | 0 |
| small-shared-colours | 8 | 6 | 1 | 1 | 0 |
| status-colours-and-long-words | 10 | 6 | 4 | 0 | 0 |
| time-zones-with-todays-names | 10 (6 + 4) | 7 | 3 | 0 | 0 |

No private note of mine. The frame list's own report names one; I add nothing to it.

## Findings, the worst for a person's day first

### 1. Ticket, "Log time" open: the form covers the conversation, and its Save is out of sight (M)

- **Where:** `/tickets/<id>`, 1280 x 800 and lower, with the MFA banner at the top.
- **What happens:** pressing "Log time" opens a form as high as 45 % of the window. It lies over the whole conversation. The form's own Save stands below the part one sees, and nothing shows that the form scrolls. "AI draft waiting" disappears behind the head of the ticket, and "Send reply" is at or under the lower edge. At 1000 px high all is well.
- **Proof:** measured at 1280 x 800: conversation 300-540 px, panel 300-660 px (content 426 px in 360), Save at 686-710, so below the panel's edge. At 720: panel 273-597, Save 659-683, Send reply 736-768 in a window of 720. Shots `fix1_800`, `fix1_720`, `loose5_open`.
- **Files:** `apps/web/src/components/tickets/TicketComposerZone.tsx:213-214`, `TicketWorkbench.tsx:1018`.
- **Repair:** where the workbench scrolls and a panel is open, let the zone neither stick nor have its own scroll: drop `sticky bottom-0` and `max-h-[45vh] overflow-y-auto` for that case. **Tried:** the conversation is free and the form is whole. Price: one scrolls the page to Save (926 px at 800). If that is not wanted: open the form in a drawer.

### 2. The pages of a device never learn the time zone of the device (M)

- **Where:** `/devices/<id>`, above all Event Log.
- **What happens:** a technician in another zone sees every time in the zone of the browser. The sentence that should say which zone the times and the date filter use ("time zone of the device") can never appear.
- **Proof:** site on `Asia/Kolkata`, one event. Browser in India: 8:29 AM. Browser on UTC: 2:59 AM and no sentence. The API sends `siteTimezone: "Asia/Kolkata"` for this device.
- **Files:** `DeviceDetailPage.tsx:369` draws `<DeviceDetails>` without `timezone`; `deviceRecordRead.ts:43` (`toRecordDevice`) drops `siteTimezone`; `DeviceDetails.tsx:407` then falls back to the browser and hands that on to every tab, so the tabs that read `siteTimezone` themselves never use it (`timezone ?? siteTimezone`).
- **Repair:** in `deviceRecordRead.ts`, after `siteName`: `siteTimezone: data.siteTimezone ?? undefined,` (and the field in `Device`); in `DeviceDetailPage.tsx`: `timezone={device.siteTimezone}`. Not tried. It changes the times on all tabs, so look at each once. If the browser's zone is wanted on purpose, remove the sentence and the unused property.

### 3. Inbound email settings: each change throws a keyboard user to the top of the page (S)

- **Where:** `/settings/ticketing#email`.
- **What happens:** tick a box with Space. It saves, and the focus is lost: the next Tab starts at the top of the page. The grey after 300 ms works as planned.
- **Proof:** measured for two boxes and one radio button: focus on `BODY` after the save.
- **File:** `apps/web/src/components/settings/InboundEmailCard.tsx:230, 244, 269, 286, 304, 322, 339, 355` (`disabled={!mayChange || saving}`).
- **Repair:** `disabled={!mayChange}` and `aria-disabled={saving || undefined}`, with `if (saving) return;` at the top of `saveConfig`; or the shared `useKeptFocus`, as in the other repaired pages. Not tried.

### 4. Tool source on a phone: the level field runs out of its card (S)

- **Where:** `/settings/tool-sources/<id>` at 360 px.
- **What happens:** in German and French the field "Stufe 1 - Lesen" goes past the card and the window; its arrow cannot be seen. In German the two buttons above have two lines of text in a height for one, so the second line stands outside the button.
- **Proof:** measured in German: field to 460 px, card to 311. English: field to 342, its room to 327. Shots `ca_de-DE_1`, `ca_fr-FR_1`.
- **File:** `apps/web/src/components/toolSources/DiscoveredToolsTable.tsx`: the `<div className="flex flex-wrap items-center gap-2">` around the select in `tierSelect` (from line 218); buttons lines 359 and 362.
- **Repair:** that wrapper `flex min-w-0 max-w-full flex-wrap items-center gap-2` (**tried** on it and its parents: 294 px in German, inside). Buttons: `h-8` to `min-h-8 py-1`, and `flex-wrap` on their row (not tried).

### 5. Backup destination: Edit and Test connection move when the result comes (S)

- **Where:** a configuration policy, Backup.
- **What happens:** after the test the two buttons jump by 50-81 px at 1280; with "Not tested here" Test connection falls 32 px to the next line. At 360 px the same, in German up to 195 px. A second press misses.
- **Proof:** measured before and after, three destinations. Shots `small6_*`.
- **File:** `featureTabs/BackupDestinationSection.tsx:378-393`.
- **Repair:** take `<TestResult status={testStatus} />` out of the group of buttons and put it on a line of its own under the row; `ml-auto` on the group. Not tried.

### 6. Approving a critical step in a ticket: the message covers the password field it asks for (S)

- **Where:** ticket at 1280 x 800, card "AI diagnosis", a step that needs a password (answers made up).
- **What happens:** Approve brings a red message at the lower right: "Confirm it's you with your password". It lies on the card, over the new field. It goes after about five seconds. The same sentence already stands at the step.
- **Proof:** seen, `fo3_2`.
- **Files:** `apps/web/src/components/ai/AiRunCard.tsx` (`decide`), `apps/web/src/lib/intentApprovals.ts:695`.
- **Repair:** no toast for `reauth_required` where the caller shows the field itself, or scroll the field into view above the messages. Not tried. Other cards with this field should be looked at too.

### 7. On/off switches are squashed beside a long text (S)

- **Where:** policy, Backup, for example "Skip application caches", at 1280.
- **What happens:** the switch is a circle and the knob stands outside it.
- **Proof:** measured: 26 and 36 px wide instead of 44. Shot `small6_1280_good`.
- **File:** `featureTabs/backupTabPrimitives.tsx:32`.
- **Repair:** `shrink-0` on the button, `gap-4` on the row (line 21). `shrink-0` **tried**: 44 and 44. The same class is missing in `DeviceLifecycleTab:157`, `MaintenanceTab:219`, `SecurityTab:43`, `HelperTab:209, 243, 370, 396`, `MonitorsTab:586`, `WarrantyTab:227, 295` (same folder), `PeripheralPolicyForm:427`, `BackupProfileEditor:52`. Found by searching; I did not see those squashed.

### 8. German ticket: "nobody is emailed" is cut away (S)

- **Where:** ticket in German at 1280, note under the reply field.
- **What happens:** "Die Antwort wird im Ticket ..." and the important half is missing. A technician believes that the customer gets a mail.
- **Proof:** seen, `small_g_4`.
- **File:** `apps/web/src/components/tickets/TicketComposer.tsx:647`.
- **Repair:** `recipient === 'email' ? 'break-words' : 'truncate'` becomes `'break-words'`. Not tried.

### 9. Empty tick boxes in lists are nearly invisible in light mode (S)

- **Where:** `/alerts`, script runs, device list on a phone, service deliverables.
- **Proof:** measured on `/alerts`: edge `rgb(225,228,234)` on white, about 1.3 : 1. Dark is repaired (`rgb(135,144,161)`). Other boxes on the same pages have a dark edge. Shots `stx_alerts_l`, `st8`, `co6_up_false`.
- **File:** `apps/web/src/styles/globals.css:193-196`.
- **Repair:** the rule for dark mode without `html:where(.dark)`, so that it holds in both. Not tried; about 230 boxes change.

### 10. Site details on a phone: the cards grow past the edge (S)

- **Where:** `/sites/<id>`, Details, 360 and 375 px, zone `America/Argentina/Buenos_Aires`.
- **What happens:** the zone itself is cut with dots as meant, but all cards of the form get 18-33 px wider than the page and lose their right edge.
- **Proof:** measured at 360: card to 377 px. Shot `ov375`.
- **File:** `apps/web/src/components/sites/record/SiteDetailsTab.tsx:96, 99, 123`.
- **Repair:** `min-w-0` on the `fieldset` (**tried**: the cards stay inside, but the field alone still goes to 352), and `grid-cols-1` on the two grids so that the field shrinks as well (not tried).

### 11. Policy on a phone: the warning "applies to nothing" stands in a column 104 px wide (S)

- **File:** `apps/web/src/components/configurationPolicies/AppliesToStrip.tsx:122`.
- **Repair:** `min-w-0 flex-1` becomes `min-w-0 flex-1 max-sm:order-last max-sm:basis-full`. **Tried:** 104 x 200 px becomes 294 x 60. Shots `small_d_1` before, `fixstrip` after.

### 12. Sign-in: Tab goes from the address to "Forgot password?" (S)

- **What happens:** who types address, Tab, password, Enter without looking opens the page for a forgotten password.
- **Proof:** keyboard only, `keys4`.
- **File:** `apps/web/src/components/auth/LoginForm.tsx:171`.
- **Repair:** put the link after the field in the source and place it above with `order`. Not tried.

### 13. Wrong words in the translations (S)

- "Boots Tracked" (starts of a computer) is footwear in four languages: German "Stiefel verfolgt", French "Bottes sur chenilles", Spanish "Botas rastreadas", Turkish "Paletli Botlar": `locales/{de-DE,fr-FR,es-419,tr-TR}/devices.json:809`. Also French "Historique des bottes" (`devices.json:820`), and "instant boots" in `fr-FR/backup.json:773` and `es-419/backup.json:773`.
- German "im Wert von API" ("worth API"): `integrations.json:477, 905, 1039`, `common.json:3113`. "Mein S1-Mieter" (a tenant of a flat): `integrations.json:1040`.
- The same German tab is called "Startleistung", its page "Boot-Leistung".
- **Proof:** seen in German (`sg_g_5`, `fg_g_7`), the others read in the files. **Repair:** "Erfasste Starts", "Démarrages suivis", "Inicios registrados", "İzlenen önyüklemeler"; "API-Schlüssel und -Geheimnis"; "Mein S1-Mandant".

### 14. Single sign-on with the API down: "Failed to fetch" (S)

- **What happens:** the reason stands under the button as meant, but it is the English sentence of the browser.
- **File:** `apps/web/src/components/auth/LoginPage.tsx:281, 424, 437`; the second choice there, "Authentication bootstrap failed", is not translated either. Shot `keysr3`.
- **Repair:** use the translated `login.completeSignInFailed` (as line 227 does as second choice) for everything that is not an answer of the server. Not tried.

### 15. SentinelOne and Huntress in dark mode: a white pill "Not connected" (S)

- **Files:** `integrations/SecurityIntegration.tsx:110, 143`, `HuntressIntegration.tsx:121, 190, 220` (`border-slate-200 bg-slate-50 text-slate-600`).
- **Repair:** the neutral tone of `shared/chipTones`. Seen, `fn_d_1`, `fn_d_2`. Not tried.

### 16. The tour and some hints name Mac keys to everybody (S)

- "Press Cmd+K" and the Mac signs for Breeze AI, while the header beside it says CTRL+K. `locales/en/common.json:820, 864, 867, 1027, 2629, 2968, 2976` and the same lines in the other languages. Repair: insert the key name as a value, from the code that draws the header's sign. Shots `loose2_*`.

### 17. Boot performance (S)

- A start program of the type `startup_folder` is shown with this raw name. `DeviceBootPerformanceTab.tsx:106` looks for `recordWords.startup.<type>`; the files know `folder`, `registry`, `service`, `scheduled_task`, `login_item`, while the API sends `startup_folder`, `run_key`, `launch_agent`, `launch_daemon`, `cron`, `init_d`. Repair: add these six words in each language. Only `startup_folder` was seen.
- The legend of the chart is written in the colours of the lines: contrast 2.09, 2.22, 3.59 and 3.86 in light. Shot `st3_light`. Repair: text in `text-muted-foreground`, colour only in the sign.

### 18. Device on a phone, two cuts (S)

- The strip of tabs shows a third tab as one icon and a letter before "More" ("L", "Sci"): `components/shared/OverflowTabs.tsx`. Shots `st6_l`, `sd_d_2`.
- Patches, "Pending Third-Party Updates": a long name is cut instead of broken, and the table scrolls sideways: `DevicePatchStatusTab.tsx:2042-2062`. Repair: `[overflow-wrap:anywhere]` and `min-w-0` on the name (not tried). Shot `st9b_3`.

### 19. VM restore on a phone: the hint sticks to "Back" (S)

- `components/backup/VMRestoreWizard.tsx:1011`: add `gap-3` (not tried). `RestoreWizard.tsx:1129` has the same row. Shot `frame6_hyperv_360`.

### 20. Small ones

- The card of shortcuts lists "Assign to me", "Write a reply" and "Resolve" for a person who may only read tickets (`frame1_card`).
- `/alerts` in light: the words in the tiles of the summary have a contrast of 3.8-4.3, the number at the tab of a device 3.85.
- "Add status" in the ticket settings breaks into two lines at 1280 (`co3`, the first run).
- `/remote` and Quick Support: larger titles than other pages, and no line with the organization on a phone.
- German: "Notfallwiederherstel..." in the menu, the placeholder of the ticket search is cut, the Linux sign in the quick start of Backup is squeezed.
- Key dates: the label is cut with dots. `/fleet`: "Active deploym..." at 1280.
- Ticket queue at 360 x 740: one and a half tickets between filters and pager.
- Seen once, not repeated in the next run: "Reconnecting", then "Your session expired", when my script left the page while the sign-in was being renewed.

## Packages (no file in two of them)

| Package | Findings | Files |
|---|---|---|
| A Ticket | 1, 8 | `TicketComposerZone`, `TicketWorkbench`, `TicketComposer` |
| B Device page | 2, 17 (chart), 18 | `deviceRecordRead`, `DeviceDetailPage`, `DeviceBootPerformanceTab`, `DevicePatchStatusTab`, `OverflowTabs` |
| C Policy and backup | 5, 7, 11, 19 | `BackupDestinationSection`, `backupTabPrimitives`, the switches, `AppliesToStrip`, both wizards |
| D Sign-in | 12, 14 | `LoginForm`, `LoginPage` |
| E Settings and integrations | 3, 4, 10, 15 | `InboundEmailCard`, `DiscoveredToolsTable`, `SiteDetailsTab`, `SecurityIntegration`, `HuntressIntegration` |
| F Words | 13, 16, 17 (words) | only `locales/**`, plus the component of the tour for 16 |
| G Boxes | 9 | `globals.css` |
| H Approvals | 6 | `AiRunCard`, `intentApprovals` |

The small ones (20) have no package.

## Single steps

"Made up" = the answer of the API came from `page.route`.

**keys-sign-in**
1. In part: the arrows send nothing, Send code sends once, focus on digit 1. Safari and Firefox not possible.
2. In part: one alert, boxes empty, focus on digit 1. Nothing was read aloud: no screen reader.
3. In part: pasting and filling by script fill six boxes. Password manager and iOS not possible.
4. Holds. Beside it: finding 12.
5. In part: Enter, Space and a letter keep the text. The tap on a phone was not done.
6. Holds: no unusual room.
7. Holds: seen on `/setup`. Not a new installation; the account was set back to "not set up".
8. Holds (made up).
9. Holds.
10. (Round 2, 1) In part: wrong code, then a code with the same first digit, in an emulated phone. Keyboard on the screen not possible.
11. (Round 2, 2) Not possible: screen reader.
12. (Round 2, 3) Holds: the reason stands under the button. Its text is finding 14.

**small-leftovers**
1. Holds: the card stays 31 s (made up).
2. Holds.
3. Holds in emulated iPhone, Pixel and iPad; no real phone.
4. In part: the focus stays on Save and the refusal is an alert. A successful save was not reached (no such host here).
5. Holds.
6. Does not hold: finding 5.

**frame-follows-the-menu:** 1-8 hold, 5 in English, German and French, 6 also at 360 px and with the arrow keys.

**loose-ends**
1. Holds at 1280 and 360.
2. Holds: 3 cards at 360, 4 at 768 and 1280, all inside the window.
3. Holds.
4. Holds at 1280 x 900, 1280 x 700 and 360 x 740.
5. Does not hold: finding 1.
6. Holds, light and dark.

**leftovers-focus**
1. Holds: Check now, Try again, Send test, Save by button and by Enter, Remove. After Remove the focus is on the next domain's first button.
2. Holds, with the requests broken off in the browser instead of the API switched off: notice after 13 s, gone by itself 15 s after the line is back.
3. In part: Deny, then Approve with password; each time the focus is on the card. Made up, and in the card of a ticket, which is the same component; not in the chat.
4. In part: each result comes once in its live region: hold without reason, set, released; Hyper-V with and without machines (made up); Huntress and SentinelOne, good and refused (made up). SentinelOne says results a second time as a toast, as its report states. Nothing was read aloud.
5. Holds (requests broken off in the browser).
6. Holds.
7. Holds: mark in the table and on a phone; the page of the source names the tool; the warning stays on the new source (made up). Beside it: finding 4.
8. Holds (walked with loose-ends 2).
9. Holds: the number is 1.

**small-shared-colours**
1. Holds in dark: none, one, all. Ten alerts on one page, not more than one page. Light: finding 9.
2. In part: the closed date field is right in dark. Pop-ups, Firefox and Safari not possible.
3. Holds: grey within 420 ms, and back. Beside it: finding 3.
4. Holds: both embedded pages stay on white (made-up pages; the real help site cannot be reached here).
5. Holds as described: the preview follows the theme. A mail is read on white by most people; I would show it on white. Your decision.
6. Holds: 36 x 36 px, up and then down, light and dark.
7. Does not hold: no word is broken inside, but the tool card is cut (finding 4). The antivirus cards are right in both languages.
8. Holds, light and dark.

**status-colours**
1. Holds.
2. Holds; "success" is only a green dot.
3. Holds. Beside it: finding 17.
4. In part: all eight states in light; in dark not every one.
5. In part: German is cut with Retry visible, Turkish fits. "N more" did not appear with my data.
6. In part: the display name holds. Custom field not done.
7. Holds. The label of a key date is cut with dots.
8. Holds: the cross stays visible for a preset with a long patch name; a long search text stays in its field.
9. Holds for patches, threats, autopay (made up) and known guests. Vulnerabilities left out as known. Beside it: finding 18.
10. In part: press, close, press again (made up). Terminal not possible: no real device.

**time-zones**
1. Holds, also after a reload.
2. Holds.
3. Holds.
4. In part: name and arrows are right; no screen reader.
5. In part: the name is cut with dots and the offset visible, but the card grows: finding 10.
6. Holds: "Patches applied this month 1", "Service delivered 1 of 1", stored zone `Asia/Calcutta`.
7. In part: `Asia/Kolkata` once, in Asia; after the save the stored name and the last run are unchanged. I did not wait for a next tick.
8. Holds.
9. Holds.
10. Holds to the letter: no line in India. But the line never comes, see finding 2.

## Dark at 360 and German at 1280

Done for the main pages of each list; all of them fit their window. Not done: sign-in and register in German, `/setup` in dark or German, the customer portal in dark and German, tool sources and AI agents in German at 1280. Only the top of most of these pages was looked at.

## How the stack came up

- `pnpm wt-stack up --org-users` works once Docker runs; here the Docker service had to be started by hand.
- The images need the certificate of the outgoing proxy, so the base images were built again with it, outside the repository.
- `.env` was written by hand after the list in the CI job, with `FORCE_HTTPS=false` and the feature switches on. `BREEZE_PREVIEW_FEATURES` stayed empty. With `BREEZE_WT_CADDY_PORT` a fixed port can be chosen.
- A sign-in by script must first ask for the browser binding (`POST /auth/browser-binding/bootstrap`), otherwise the answer is 428. The documents do not say so.
- Addresses of most requests end in `?orgId=...`: patterns of `page.route` need a `*` at the end.
- Taken down at the end; `.env` deleted. The scripts and screenshots stayed on the machine and go with it.
