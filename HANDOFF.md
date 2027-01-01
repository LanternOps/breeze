# Handoff: small windows, large text and dark mode on the pages of the daily work
## State
Finished. Read only: no product code was changed. Started from `origin/fix/shared-parts-joined-25` at `9464363f73`.

The worst first, in three sentences:
- On a ticket that has both AI cards, **the conversation is 0 pixels high**, on a tablet and also on a laptop at 1280 x 800.
- While a timer runs, **a phone loses the menu, the organization switcher, the search and the account menu**.
- In the remote tools, **the lists of files, registry values and tasks cannot be reached** with large text, and the event log not on a phone.

## How it was measured
- The production build of the web app in headless Chromium, with made-up answers of the API: long names, numbers over a million, many rows, 10 organizations.
- About 120 views (pages, tabs, dialogs, drawers) in English at 360, 768, 1024, 1280 px and at 200 % zoom (1280 px, so 640 x 400 is left). 64 of them also in German and Turkish, for the layout.
- Colours were measured at 360 and 1280 px, light and dark, in English only.
- A script looked for: page pushed sideways, control outside or covered, cut text, click area under 24 px, contrast, light colour in dark mode. I then looked at one dark picture of every view in the table below and at the pictures of most findings.
- Every finding below was measured again on a freshly loaded page, or is quoted from the code, or both. "Short names" means that it also happens with ordinary names.
- One reviewer tried to refute each finding from the code. Causes and lines that were wrong are corrected here.
- Paths: `C/` is `apps/web/src/components/`.

## 1. What I looked at

"Good" means: at the widths above I found nothing but the points named on the right. Numbers in brackets are findings.

| Page | Good | Not good |
|---|---|---|
| Frame: menu, header, search, bell | Without a timer everything can be reached at 360. The menu drawer, search and bell work. | With a timer (2). Organization list cut at 360 (20). |
| `/` | Cards stack well, dark is calm. | One long group name widens the page, also at 1280 (12). |
| `/devices` | Cards at 360, grid, menus, add dialog, columns. | At 768 long names leave room for only the device column (not proven list). Status marks pale in light (15). |
| `/devices/[id]`, 33 tabs | The tab strip works at every width. Most tabs are readable in dark. | Header widens every tab at 360 (9). Disk Cleanup and Backup too wide (11). Unreadable marks in dark (7). White boxes and black calendar icons (8). |
| `/devices/groups` | No sideways page at 360, dark good. | White boxes in dark (8). |
| `/organizations` | Board and add dialog good at 360. | Nothing of its own. |
| `/organizations/[id]`, 11 tabs | Contacts, Sites, Devices, Billing, Documents, Users, Activity. | Overview, Service, Trust Center at 360 (10). Tickets tab has the same list as (5). |
| `/sites/[id]`, 4 tabs | Overview, Devices, Policies. | Details: long mail address widens the page a little, 388 in 360 (12). |
| `/discovery`, 6 tabs | Assets, Profiles, Jobs, quick view. | Network changes and Topology at 360 with long names (12). |
| `/alerts`, drawer, bulk, resolve | Cards at 360, drawer, numbers in dark. | AI verdict mark: pale, tiny buttons (17). Status marks in light (15). |
| `/alerts/monitors` | Forms and lists, dark. | Long monitor name at 360 (12). |
| `/alerts/delivery` | Dialogs for channel, routing, escalation. | Channel cards (13). Dark "Failed" line (7). |
| `/monitoring`, 3 tabs | Assets, templates and results in dark. | Long names at 360 (12). |
| `/tickets`, review queue | 360 works: the row breaks over two lines. Review queue good. | Subject vanishes at 768 and 1024 (5). Tick boxes unseen on touch (16). |
| `/tickets/[id]` | 360: the whole page scrolls and can be used. No sideways page. Dark good. | Conversation has no height (1). Marks hidden in the time list (14). Border of the status field (21). |
| `/timesheet`, 2 tabs | "Not approved" tab. Log time dialog. | Rows at 768 and 200 % (6). |
| `/scripts` | Run dialog at 360, dark. | Names cut without a way to read (19). |
| `/scripts/[id]` | Form at 360, history. | AI panel pushes the editor away (4). |
| `/flows/[id]`, 3 tabs | All widths, dark. | Only the cut breadcrumb (19). |
| `/patches`, 7 tabs, drawer, job | Ring form, drawer at 360, dark. | Long names at 360 on patches, rings, jobs (12). |
| `/software`, deploy wizard | Wizard at 360, deployments list. | Cards (12), marks in dark (7). |
| `/remote/tools`, 7 tools | Processes and Services at every size, all tools at 1024. | Lists not reachable (3), page too wide at 360 (18). |
| `/approvals` | 360, 768 and dark all good. The best page for a tablet. | Nothing of its own. |

## 2. Findings

All are **client only**. No API change is needed for any of them.

### 1. The conversation of a ticket has no height
- **Where:** `/tickets/[id]`, every window from 640 px up that is not very tall.
- **The person** opens a ticket with "Suggested triage" and "AI-drafted reply". They see both cards and the reply box, but not one line of what the customer wrote. The page does not scroll to it, and the cards cannot be folded; only deciding on them gives the room back. They would expect to read first and decide then.
- **Proof** (height of the conversation in px, of about 2,700 to 3,900 needed):

  | Window | both cards | triage only | draft only | no card |
  |---|---|---|---|---|
  | 1024 x 768 | **0** | **2** | 66 | 239 |
  | 1180 x 820 | **0** | | | 291 |
  | 1280 x 800 | **0** | 148 | 126 | 299 |
  | 1366 x 768 | **0** | 136 | 114 | 287 |
  | 768 x 1024 | 78 | 242 | 220 | 393 |
  | 640 x 400 (200 %) | **0** | | | **0** |

  `C/tickets/TicketWorkbench.tsx:986` may shrink to nothing (`min-h-0 flex-1`). `C/tickets/TicketComposerZone.tsx:394-395` never shrinks and lets the cards take 45 % of the window, plus the composer. Only below 640 px does the whole page scroll instead.
- **Fixed by:** what the page already does on a phone (`max-sm:overflow-visible`): use it for low windows too, and give the conversation a minimum height. The cards could sit at the end of the conversation instead of in the fixed zone.
- **Files:** `tickets/TicketWorkbench.tsx`, `tickets/TicketComposerZone.tsx`. **M.**

### 2. A running timer breaks the header on a phone
- **Where:** every page, 360 to 430 px, also 200 % zoom. Short names.
- **The person** starts a timer at the customer and then wants to change the page. The AI and help buttons now lie over the menu button, the organization switcher and the search; a tap on "menu" opens the AI. The account menu with "Sign out" is outside the window. To get the menu back they must stop the timer.
- **Proof:** the point in the middle of each button was tested. At 360, 390 and 430: menu, switcher and search are all under "Breeze AI" or "Help". Account menu: 378 to 426 px in a window of 360. At 640: the search is under the switcher. `C/layout/Header.tsx:440` (right group `shrink-0`) against `:414`; `C/time/TimerWidget.tsx:110` adds about 150 px. The button that stops the timer is 18 x 18 px (`TimerWidget.tsx:118`).
- **Fixed by:** on a phone show only the clock as one button of 36 px that opens the existing pop-up (time, ticket, stop). Move help, and if needed AI, into the account menu below `sm`.
- **Files:** `layout/Header.tsx`, `time/TimerWidget.tsx`. **M.**

### 3. Remote tools: lists that cannot be reached
- **Where:** `/remote/tools`.
- **The person** works with large text (200 %) and opens File Browser, Registry or Scheduled Tasks. They see the bars on top, and below them nothing. Scrolling does nothing. On a phone the same happens with the Event Log.
- **Proof:** rows 1, 5 and 10 were scrolled to and then looked for under the finger, short names. At 640 x 400: files, registry and tasks 0 hits, the scrolling box is 0 px high with up to 2,579 px in it. Event Log at 360 x 740: 0 hits, box 110 x 0 px. Processes and Services pass everywhere; at 1024 x 768 all pass.
  `C/remote/RemoteToolsPage.tsx:1186` does not scroll for files. `RegistryEditor.tsx:1078,1132`, `ScheduledTasks.tsx:820,852` and `FileManager.tsx:1034,1320` squeeze the inner list. `EventViewer.tsx:498-500` keeps a fixed column of 200 px.
- **Fixed by:** the way of `ProcessManager` and `ServicesManager`: let the outer pane scroll, and give the inner list a minimum height. Event Log: put the list of logs above the rows below `sm`.
- **Files:** `remote/RemoteToolsPage.tsx`, `remote/FileManager.tsx`, `remote/RegistryEditor.tsx`, `remote/ScheduledTasks.tsx`, `remote/EventViewer.tsx`. **M.**

### 4. The AI panel pushes the script editor away
- **Where:** `/scripts/[id]`, button "Breeze AI".
- **The person** asks the AI to change a script and wants to watch the code. At 768 the editor is 220 px wide, at 1024 it is 284 px. At 360 it is 0 px and the page moves sideways (426 in 360).
- **Proof:** measured with the panel open. `C/scripts/ScriptAiPanel.tsx:56` is fixed at 384 px (`w-96 shrink-0`); `ScriptForm.tsx:870,920` has no breakpoint.
- **Fixed by:** below `lg` show the panel in `shared/Drawer`, or under the editor.
- **Files:** `scripts/ScriptAiPanel.tsx`, `scripts/ScriptForm.tsx`. **S.**

### 5. The ticket list loses the subject on a tablet
- **Where:** `/tickets` and the Tickets tab of an organization, 768 and 1024 px. Short names.
- **The person** looks for a ticket in the list. They see number, priority, marks, owner and time, but the subject is gone or one letter long ("P.", "I..."). Marks such as "Service request" lie under the name of the owner. On a phone the same row is fine.
- **Proof:** "Cannot print" and longer subjects have 0 to 56 px at 1024, and nothing is visible in most rows at 768. At 1280 in German 11 to 32 px. `C/tickets/TicketQueueList.tsx:179,184` goes to one line from a list of 576 px; `tickets/TicketRowSummary.tsx:49` lets the subject give way first, and the cluster at `TicketQueueList.tsx:187` never gives way.
- **Fixed by:** stay with the two lines of the phone until about 900 px, and give the subject a minimum width.
- **Files:** `tickets/TicketQueueList.tsx`, `tickets/TicketRowSummary.tsx`. **S.**

### 6. The timesheet is one word wide on a tablet
- **Where:** `/timesheet`, 768 px and 200 %; in German also 1024 and 1280.
- **The person** checks their week on a tablet. The note of a visit stands as a column of 12 single words, and the ticket it belongs to is "T" or not there. In dark mode the marks "Approved" and "Awaiting customer approval" stay light.
- **Proof:** short names at 768: ticket link 5 px of 386, organization 5 px of 94, note 60 px. At 1024: ticket 35 px of 186. German at 1280: 33 px of 337. `C/time/TimesheetPage.tsx:993` (work type fixed 128 px), `:997` (the middle column starts from 0 and gets the rest). At 360 the choice of the technician has no maximum width (`:731`), so a long name pushes the page to 573 px. Light colours: `:800`, `:1021`, `C/time/HeldEntryControls.tsx:18` (also 10 px text, while `DESIGN.md` says 12 at least).
- **Fixed by:** the card of `shared/ResponsiveTable` below `lg`, or a full line for ticket and note and a second line for the figures; `max-w-full` on the select; the ink colours for the marks.
- **Files:** `time/TimesheetPage.tsx`, `time/HeldEntryControls.tsx`. **M.**

### 7. Status marks that cannot be read in dark mode
- **Where:** device tabs Event Log, Activities, Change History, IP History, Patches, Scripts, Details, Management, Peripherals, Disk Cleanup, Boot performance, Playbooks; `/software` and its deployments; `/alerts/delivery`; result column of Scheduled Tasks.
- **The person** works in dark mode and looks at the colour marks to find the error. "Error", "Running", "System" are dark blue, dark red or dark grey on nearly black. They must open the row to know.
- **Proof** (4.5 is needed): "System" 1.41, "Security" 2.04, "Running..." and "Auto-approves" 2.05, "Installed" 2.21, "Error" 2.31, "Enabled" and "Completed" 2.39, "Utility" and "AI" 2.46, "Active" (tools) 2.58, "VPN" 2.77, "Failed" 3.76. Cause: text colours of light mode with no dark one, for example `C/devices/DeviceEventLogViewer.tsx`, `C/software/SoftwareCatalog.tsx:169-175`, `C/alerts/NotificationChannelList.tsx:380-415`, `C/devices/DevicePatchStatusTab.tsx:383,518`, `C/remote/ScheduledTasks.tsx:125-138`. In `DevicePlaybookHistory.tsx:75-78` the background stays light instead. `DESIGN.md` knows the general debt; here are the places that hurt most.
- **Fixed by:** the tokens `text-*-ink` on a 15 % tint, as on Services in the remote tools and on the ticket page; its guard `ticketChipContrast.test.tsx` can be copied for `components/devices` and `components/software`.
- **Files:** in `devices/`: `DeviceEventLogViewer`, the files of the tabs Activities, Management and Peripherals, `DeviceChangeHistoryTab`, `DeviceIpHistoryTab`, `DevicePatchStatusTab`, `DeviceInfoTab`, `DeviceBootPerformanceTab`, `DevicePlaybookHistory`, `filesystem/SnapshotPanels`. Also `scripts/executionStatus.ts`, `software/SoftwareCatalog`, `software/DeploymentList`, `software/DeploymentProgress`, `alerts/NotificationChannelList`, `remote/ScheduledTasks`. **M.**

### 8. Form fields of the browser stay light in dark mode
- **Where:** every list with tick boxes that are `input type="checkbox"`, and every date field (Alerts and Event Log of a device, IP History, deployments).
- **The person** in dark mode sees bright white squares in every row, the brightest thing on the page. In a date field they do not see the calendar button: it is black on nearly black.
- **Proof:** the tick box is `rgb(255,255,255)` on `/alerts` in dark. The calendar icon is black (0,0,0) on (13,16,23). There is no `color-scheme` at the root: `apps/web/src/lib/appearance.ts:279` and `C/layout/Header.tsx:267` only set the class. Single fields in `C/admin/AiModels.tsx` have it. The white boxes have another cause: the plugin `@tailwindcss/forms` (`globals.css:33`) paints them white.
- **Fixed by:** two rules in one file: `.dark { color-scheme: dark }` and a dark background and border for tick boxes and radio buttons.
- **Files:** `apps/web/src/styles/globals.css`. **S**, but look once at many pages afterwards.

### 9. The device record is too wide on a phone
- **Where:** `/devices/[id]`, every tab, 360 px, long names of organization and site.
- **The person** opens a device at the customer. Every tab can be moved sideways, and they must do it to read: 520 px in 360. With ordinary names it does not happen.
- **Proof:** the line "in organization > site" (`C/devices/DeviceRecordHeader.tsx:103`) is a flex child without `min-w-0`, so the cut of the two links never starts. With `min-w-0` tried in the browser the page goes from 520 to 429; breaking long words in the notice about a double enrolment (`possible-replacement-message`) brings it to 360.
- **Fixed by:** these two classes.
- **Files:** `devices/DeviceRecordHeader.tsx`, `devices/PossibleReplacementBanner.tsx`. **S.**

### 10. Organization record on a phone: names disappear, page too wide
- **Where:** `/organizations/[id]`, tabs Overview, Service, Trust Center, 360 px.
- **The person** opens Service to see what is due. In the list "Upcoming 90 days" the name of the deliverable has no width at all; only contract and date are there. On Overview and Trust Center the page moves sideways.
- **Proof:** with a long contract name the button "Restore test" is 0 px wide (`C/organizations/record/OrgServiceTab.tsx:204-218`) and the page 584 in 360. Overview is 680 with long names (`OrgOverviewTab.tsx:683`, grid without `grid-cols-1`). Trust Center is 482 with short names (`C/trustCenter/TrustDocumentsSection.tsx:196`); with `minmax(0,1fr)` tried in the browser it goes from 704 to 360.
- **Fixed by:** `grid-cols-1` and `min-w-0`; in Service put the contract under the name below `sm`.
- **Files:** `organizations/record/OrgServiceTab.tsx`, `organizations/record/OrgOverviewTab.tsx`, `trustCenter/TrustDocumentsSection.tsx`. **S.**

### 11. Disk Cleanup and Backup of a device are cut by long paths
- **Where:** Disk Cleanup up to 1023 px and at 200 %; Backup at 360 px. Short names of device and site; the paths are ordinary long ones.
- **The person** frees space on a tablet. The page is 951 px wide in 704, so the sizes on the right, the figures they came for, are outside.
- **Proof:** `C/devices/filesystem/SnapshotPanels.tsx:114` is a grid without `grid-cols-1`; its `truncate` paths widen it. Tried in the browser: 951 becomes 704. Backup: 804 in 360, `C/backup/DeviceVaultStatus.tsx:258`.
- **Fixed by:** `grid-cols-1` in both places. The path should also have a `title`.
- **Files:** `devices/filesystem/SnapshotPanels.tsx`, `backup/DeviceVaultStatus.tsx`. **S.**

### 12. One long word pushes a whole page sideways
- **Where:** 360 px: `/patches` (patches, rings, jobs), `/discovery` (changes, topology), `/alerts/monitors`, `/monitoring`, `/sites/[id]` details, `/software`, `/`. At 1280 px: `/` and `/software`.
- **The person** has one package, group or service with a long name without spaces (common in German, and in service names). The whole page then moves sideways; on `/software` the name also runs over the marks and out of the card.
- **Proof:** with one word of about 45 to 50 letters: 386 to 482 px in 360, `/software` 587; at 1280 the dashboard 1067 in 1024 and `/software` 1115. `overflow-wrap: anywhere` on the cards of `ResponsiveTable`, tried in the browser, brings patches (439) and discovery changes (469) to 360; on the dashboard card 1067 becomes 1024. Places: `C/shared/ResponsiveTable.tsx:80` (`DataCard`), `C/dashboard/DashboardGroupsCard.tsx:187`, `C/software/SoftwareCatalog.tsx:973`, `C/topology/TopologyEntry.tsx:147` (select without maximum width), and the list items on monitors and monitoring results.
- **Fixed by:** the class that the organization header has already (`[overflow-wrap:anywhere]`), once in `DataCard`.
- **Files:** `shared/ResponsiveTable.tsx`, `dashboard/DashboardGroupsCard.tsx`, `software/SoftwareCatalog.tsx`, `topology/TopologyEntry.tsx`, `monitoring/BuiltInAlertRules.tsx`, `shared/ContactResponsibilitiesCard.tsx`. **M.**

### 13. Delivery channels: name and state leave the card
- **Where:** `/alerts/delivery`, 1024 px and 360 px. Short channel names, some with one long word.
- **The person** checks which channels are active. At 1024 the "Active" mark stands outside its card, over the next one, and the page moves sideways: 824 in 768. At 360 it is 525.
- **Proof:** `C/alerts/NotificationChannelList.tsx:289` puts three cards side by side from 1024 px although the menu takes 256 of them; the left half (`:328,337`) has no `min-w-0`.
- **Fixed by:** `min-w-0` and word breaking on the name, `shrink-0` on the mark, three columns only from `xl`.
- **Files:** `alerts/NotificationChannelList.tsx`. **S.**

### 14. In the time list of a ticket "Awaiting customer approval" is not visible
- **Where:** `/tickets/[id]`, details, time and billing, every width.
- **The person** looks why an hour is not billed. The mark that says it stands behind the note, in the same line that is cut. With a note of normal length the mark is never on the screen, and no pointer text shows it.
- **Proof:** the column ends at 1256 px, the mark "Timer" begins at 1458, "From remote session" at 1380. `C/tickets/TicketTimeBilling.tsx:452-464`: both marks are children of the `truncate` span.
- **Fixed by:** put the marks beside the cut text, not in it.
- **Files:** `tickets/TicketTimeBilling.tsx`. **S.**

### 15. Pale status marks in light mode
- **Where:** `/devices`, device header, `/alerts`, and lists that use the same marks (47 views).
- **The person** stands in daylight with a tablet. "Maintenance", "Acknowledged", "Updates withheld", "Postponed 2 of 3" are light orange on cream.
- **Proof** (4.5 is needed): these 2.00, "Assist unavailable" 1.92 with 11 px, "Reboot is waiting..." 2.07, "Online" and "Resolved" 3.17. Few definitions feed most of them: `C/devices/list/deviceColumnCells.tsx:89,91`, `C/devices/DeviceInfoTab.tsx:654,656`, `C/devices/list/deviceRowBadges.tsx:17`, `C/alerts/alertConfig.ts:61,65`, `C/devices/RebootScheduledBadge.tsx:115`, `C/devices/DeviceQueuedActions.tsx` (`power-hold-banner`).
- **Fixed by:** `text-warning-ink` and `text-success-ink`, as the pill in the device header does already. The debt is written down in `DESIGN.md`; this is the short list that helps most.
- **Files:** the six above. **S.**

### 16. Tick boxes that a finger cannot see
- **Where:** `/tickets` and File Browser of the remote tools, every touch screen.
- **The person** wants to take three files or close four tickets on a tablet. There is no box to see. A tap on a file chooses it and drops the one before; a tap on a ticket opens it. The way round is "Select all" and then taking away.
- **Proof:** in a browser with touch and no hover all 36 ticket boxes have opacity 0. After a tap on one file and then another, one is chosen, not two. `C/tickets/TicketQueueList.tsx:145-149`, `C/remote/FileManager.tsx:1439`, `:385-406`. (An earlier report had the ticket boxes as "may be"; this is the proof.)
- **Fixed by:** `[@media(hover:none)]:opacity-100`, as `tickets/TicketFeed.tsx:57` and `layout/Sidebar.tsx:1432`.
- **Files:** `tickets/TicketQueueList.tsx`, `remote/FileManager.tsx`. **S.**

### 17. The AI verdict on alerts: pale, and the thumbs are 16 px
- **Where:** `/alerts`, its drawer, Alerts of a device.
- **The person** wants to say "this was wrong". Thumb up and thumb down are 16 x 16 px side by side; with a finger they hit the other one. "61% confidence" and who gave the feedback are hard to read.
- **Proof:** light 3.04 and 2.39, dark 4.09 for the confidence, 11 px. `C/alerts/AlertVerdictBadge.tsx:143,147` uses `opacity-75` and `opacity-60` on text that is coloured already; the buttons are 12 px with 2 px around.
- **Fixed by:** no opacity on text, buttons of 24 px at least.
- **Files:** `alerts/AlertVerdictBadge.tsx`. **S.**

### 18. Remote tools are wider than a phone
- **Where:** `/remote/tools`, 360 px, long names of device and organization.
- **The person** opens a tool at the customer. The page is 523 px wide. In File Browser "Upload" is fully outside its card and "New folder" half; in the Event Log the arrows for the next page are fully outside, with no scrolling to them.
- **Proof:** measured: "Upload" 139 px outside, arrows 86 px. The text beside the icon in the header has no `min-w-0` (`C/remote/RemoteToolsPage.tsx:1097`), and the links stay long. The bars of the tools do not wrap (`FileManager.tsx`, `EventViewer.tsx`).
- **Fixed by:** `min-w-0` in the header, `flex-wrap` on the bars.
- **Files:** the same as finding 3. **S.**

### 19. Names that are cut and can be read nowhere
- **Where:** breadcrumb of every record, names in `/scripts`.
- **The person** has several scripts that begin alike ("Reset the network adapter when..."). The list shows 280 px of the name and no pointer text, so they must open each one.
- **Proof:** script names show 45 to 79 % with no `title` (`script-name-…` in `C/scripts/`, drawn by `C/shared/EntityLink.tsx`). The last part of the breadcrumb ends at 200 px at every width, also on a wide screen (`C/layout/Breadcrumbs.tsx:77`); there a `title` is possible, but few pages give it. The heading below shows the full name, so the breadcrumb only looks untidy.
- **Fixed by:** let `EntityLink` and the last breadcrumb use their own text as `title` when they cut it.
- **Files:** `shared/EntityLink.tsx`, `layout/Breadcrumbs.tsx`. **S.**

### 20. The list of organizations is cut on a phone
- **Where:** header, organization switcher, 360 px. Short names.
- **The person** opens the list. Its right edge is about 12 px outside the window, so the border and the end of the search field are cut. It still works.
- **Proof:** `C/layout/OrgSwitcher.tsx:361`: 320 px wide, starting at 52 px.
- **Fixed by:** a maximum width of the window and a place counted from the window below `sm`.
- **Files:** `layout/OrgSwitcher.tsx`. **S.**

### 21. Fields and links with too little contrast
- **Where:** status field of a ticket; search box of Scheduled Tasks; blue words on a blue or warning tint in dark mode.
- **The person** does not see that the coloured status is a field that can be changed. In dark mode the button "Reattach" and links such as "Open alert" are dim.
- **Proof:** borders (3 is needed): ticket status 1.43 light and 1.63 dark; task search 1.24 and 1.25 (`border-input`). Text in dark: "Reattach" 3.72, chosen "24h", "Open alert", "Reinstalled on" 4.11; placeholder text 3.93.
- **Fixed by:** `text-primary-ink`; the field border of the other selects.
- **Files:** `tickets/TicketFocusHeader.tsx:237-267`, `remote/ScheduledTasks.tsx`, `devices/PossibleReplacementBanner.tsx`. **S.**

## 3. Packages

No file is in two packages. Where a finding is split, the part is named.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Ticket page and list | 1, 5, 14, 16 (tickets), 21 (status field) | all of `tickets/`: `TicketWorkbench`, `TicketComposerZone`, `TicketQueueList`, `TicketRowSummary`, `TicketTimeBilling`, `TicketFocusHeader` | M |
| B. Header and frame | 2, 19, 20 | `layout/Header`, `layout/OrgSwitcher`, `layout/Breadcrumbs`, `time/TimerWidget`, `shared/EntityLink` | M |
| C. Remote tools | 3, 16 (files), 18, 21 (task search), 7 (Scheduled Tasks) | `remote/RemoteToolsPage`, `FileManager`, `RegistryEditor`, `ScheduledTasks`, `EventViewer` | M |
| D. Device record | 9, 11, 7 (device tabs), 15 (device part), 21 (notice) | all of `devices/` named above, `backup/DeviceVaultStatus` | M |
| E. Alerts and delivery | 13, 17, 15 (`alertConfig`), 7 (delivery) | `alerts/NotificationChannelList`, `AlertVerdictBadge`, `alertConfig.ts` | S |
| F. Timesheet | 6 | `time/TimesheetPage`, `time/HeldEntryControls` | M |
| G. Software and scripts | 4, 12 (`SoftwareCatalog`), 7 (software) | `scripts/ScriptAiPanel`, `scripts/ScriptForm`, `scripts/executionStatus.ts`, `software/SoftwareCatalog`, `DeploymentList`, `DeploymentProgress` | M |
| H. Shared colours and cards | 8, 12 (rest) | `styles/globals.css`, `shared/ResponsiveTable`, `dashboard/DashboardGroupsCard`, `topology/TopologyEntry`, `monitoring/BuiltInAlertRules`, `shared/ContactResponsibilitiesCard` | M |
| I. Organization record | 10 | `organizations/record/OrgServiceTab`, `OrgOverviewTab`, `trustCenter/TrustDocumentsSection` | S |

Order: A, B, C first (they stop work). H before D and G, because it changes what they look like.

A test that would keep this: the page is not wider than its window at 360 with one word of 50 letters. It needs a real browser, so it belongs into the Playwright tests.

## 4. Not proven
- At 768 px the device list shows only the device column beside the fixed buttons when names are long; status needs scrolling sideways. With short names four columns show. I did not check how common such names are.
- At 1024 px the whole device header (marks, notices) fills the first screen, so each tab begins below it. My device had every possible mark at once.
- In German and Turkish the "More" button of a tab strip pushed the page by 4 px on some records. I did not find the cause and cannot see it with the eye.
- Search fields cut the end of their hint at many widths, more in German. Only the hint is lost.
- Text of 10 and 11 px is used in many marks (`DESIGN.md` says 12). Not one by one.
- Many tick boxes in lists are 16 px and column heads 16 px high. They have room around them, so I do not count them as findings.

## 5. Decisions for the owner
1. **Where do the two AI cards on a ticket belong?** Recommended: at the end of the conversation, so that the text of the customer always comes first. Otherwise: fold them to one line each when the window is low.
2. **What leaves the phone header when a timer runs?** Recommended: help goes into the account menu, the timer becomes one button. Menu, organization, search, bell and account must stay.
3. **How far should remote tools go on a phone?** Recommended: everything can be reached, nothing more. The tablet is the real case.
4. **All pale colours now, or only the named ones?** Recommended: only findings 7 and 15 before 1.0. The full debt is hundreds of places and can follow with the guard test.
5. **Dark tick boxes for the whole product at once?** Recommended: yes, in `globals.css`. It also changes settings and billing pages, which I did not look at.

## 6. What I did not look at
- All pages outside the list in the brief, among them settings, billing, reports, backup and the login.
- Vendor updates, missing apps and compliance of `/patches`: some columns had no data in my answers ("Not applicable" or a dash).
- The terminal: only its state "Failed". A live connection, a remote desktop and the files of a real device: not at all.
- The threat and EDR parts of the Security tab, pictures in tickets, the source of a ticket import, and the page of a single network asset: not shown with my data.
- German and Turkish: 64 of about 120 views, layout only. The last steps of the deploy wizard not at all. Colours do not change with the language, but I did not measure it.
- Colours at 768, 1024 and 200 %; contrast of text on pictures and in charts only in part.
- Hover, focus and pressed states were not measured. Keyboard use: not part of this look.
- Real devices, Safari and Firefox. Everything was Chromium. In Safari the date fields and tick boxes may look different.
- Lists in their error and empty states, and a person with few rights.
