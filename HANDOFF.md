## State
Finished

# Requests and weight of all pages

Compared: `fix/shared-parts-joined-58` (0c48aad60e) with `main` (50655c13d2). 68 addresses of `pages.ts`, 1280 px, production builds, made-up answers. `W/` is `apps/web/src/components/`, `L/` is `apps/web/src/`.

## In short

- **Requests:** the branch asks almost as much as `main`: 1,952 against 1,918 requests over all 68 pages. Two pages ask clearly more: the ticket and the security overview.
- **Coming back to a ticket** reads six things again, every time. `main` reads none of them.
- **Weight:** every page of the console loads 50 to 106 kB more JavaScript (4 to 6 %), the device record the most.
- **Time:** every console page needs longer until it is usable, 16 % in the middle of all pages, and 35 of 68 are more than 15 % slower. The device overview needs more than twice as long (6.4 → 14.5 s). One class on the message container causes nearly all of that and a third or more of the difference on the other pages I checked; its repair is one line. The sign-in is unchanged.
- **The large costs are older than this branch.** A trial build with small repairs asks 1,691 requests (13 % fewer) and loads 110 to 340 kB less JavaScript and 128 kB less CSS per console page. That is lighter than `main`.

## How it was measured

- **Requests:** counted until nothing is under way for a while. Administrator: two runs per build; person with few rights: one run per build. The first administrator run was partly cut short on `main`; the tables use the second.
- **Time:** from the first byte until the page shows no loading state, nothing is under way and every part is alive. CPU 4× slower, five runs, the middle one, three pages at a time in turn. 15 console pages and the sign-in were measured a second time with four builds: `main`, the branch, the branch without one rule, and the trial build. The other pages above 15 % were measured once.
- **Timing of a request matters:** some reads are sent or not depending on which answer comes first. A difference of one request between the two builds is not a finding.
- **Weight:** gzip level 6 of the files the browser loaded. CSS is 239 kB on a console page in both builds.
- **Repaired:** my trial build, not pushed. The type check passes with all repairs. I ran the tests beside the changed files, not the whole suite; what fails is said at each repair.

## Worse than `main`

### 1. One class on the message container makes every page slower, pages with charts twice as slow

| Page, until usable, CPU 4× slower, middle of five | `main` | branch | branch without this one rule | all trial repairs |
|---|--:|--:|--:|--:|
| `/devices/:id#overview` | 6.4 s | 14.5 s (+126 %) | 6.9 s | 6.5 s |
| `/security` | 4.0 s | 6.4 s (+59 %) | 4.6 s | 4.3 s |
| `/devices/:id#details` | 5.3 s | 6.7 s (+25 %) | 6.3 s | 5.4 s |
| `/organizations/:id#overview` | 5.1 s | 6.2 s (+22 %) | 5.7 s | 5.1 s |
| `/settings/partner` | 3.6 s | 4.3 s (+21 %) | 4.0 s | 3.3 s |
| `/billing/quotes/:id` | 4.8 s | 5.8 s (+20 %) | 4.9 s | 3.9 s |
| `/alerts` | 4.4 s | 5.2 s (+19 %) | 4.8 s | 4.0 s |
| `/configuration-policies` | 4.0 s | 4.7 s (+18 %) | 4.1 s | 3.7 s |
| `/tickets/:id` | 5.2 s | 6.1 s (+18 %) | 5.6 s | 5.4 s |
| `/settings/ticketing` | 3.4 s | 3.9 s (+15 %) | 3.5 s | 3.0 s |
| `/backup` | 4.5 s | 5.1 s (+15 %) | 4.6 s | 4.1 s |

- **Cause:** `W/shared/Toast.tsx:395`, class `[body:has([role=menu])_&]:z-10` (from `d624d87305`). The browser has to watch `body` for a menu. Together with a rule that is also on `main` (`[&:has(p)]:space-y-1`, `W/devices/ScriptPickerModal.tsx:458`, `W/scripts/ScriptExecutionModal.tsx:1242`), every change anywhere in the page styles the whole page again.
- **Measured on the finished device overview:** one small change costs 10 ms here and 0.02 ms on `main`. With only this rule taken out of the built stylesheet it is 0.02 ms again. The chart library measures each label in the page, so it pays for every one.
- **It does not end with loading.** The container is on every console page, so I expect typing and opening a list to pay it too. I measured only the loading and a small change on the finished page.
- **What it does not explain:** on 9 of the 15 console pages measured this way it is more than half of the difference. On the device's details, the organization overview, `/settings/partner`, `/alerts`, `/devices` and `/software-inventory` about a third to a half. I did not find a single cause for the rest; the heavier pages (point 5) are likely a part of it.
- **Smallest repair, tried:** put the class there only while a message is shown (`toasts.length > 0`). While a message is shown, the page is as slow as now. The full repair says "a menu is open" with an attribute instead of `:has()`; 11 components draw a menu.
- **Test:** `Toast.test.tsx` "lies under an open menu" looks for the class without a message; it must show one first.
- **Worth a guard:** no `body:has(`, `html:has(` or `main:has(` in a class.

### 2. A ticket reads itself again at every return to the window

- **Page:** `/tickets/:id`. Requests when the window gets the focus back: 10 here, 3 on `main`. Three seconds after the last return: 6 here, 0 on `main`.
- **What goes out:** the ticket, its checklist, billing summary, time entries, parts and links.
- **Cause:** `W/tickets/useReadOnReturn.ts:10` only holds back a read that is still running. It is used five times: `TicketWorkbench.tsx:399`, `TicketTimeBilling.tsx:318`, `TicketPartsCard.tsx:131`, `TicketChecklistCard.tsx:154`, `TicketLinksCard.tsx:153`.
- **Smallest repair:** in that one file, do not read again within 30 seconds of the last read. **Tried:** at the second return nothing goes out any more; the first return still reads all six. One test of `TicketWorkbench.record.test.tsx` fails, because it returns twice within a moment.

### 3. A ticket asks four requests more when it opens

- **Page:** `/tickets/:id`, 50 requests here, 46 on `main` (both administrator runs).
- **Causes:**
  - `GET /partner/me` a second time: `L/lib/useEmailConfigured.ts:18` asks what `W/auth/AccountInactiveGuard.tsx:18` has just asked.
  - `GET /ticket-config` a second time: `W/tickets/ReplyMailLine.tsx:30` through `W/settings/inboundEmailConfig.ts:93`, beside the page's own read in `L/lib/ticketConfigApi.ts:78`.
  - `GET /time-entries/running` a second time in one of two runs.
  - `GET /tickets/:id/invoices` is new and its answer is shown (`W/tickets/TicketInvoiceLinks.tsx:27`). Nothing to repair.
- **Smallest repair:** share a read that is under way, as `L/lib/api/partnersMe.ts` does for `/orgs/partners/me`. Not tried.

### 4. The security overview counts the same devices three times

- **Page:** `/security`. `POST /devices/query/counts` goes out 3 to 6 times here, once on `main`. All requests: 27 to 30 against 25.
- **Cause:** three cards ask for themselves: antivirus and firewall (`W/security/SecurityDashboard.tsx:634-635`, hook at `:478`) and encryption (`W/security/EncryptionOverviewCard.tsx:29`). With unlucky timing each asks twice, see "The organization is not known on the first render" below.
- **Smallest repair:** one request can hold 8 counts (`packages/shared/src/validators/deviceList.ts:113`). The cards need 11 different ones, so two requests are enough. Not tried. The doubling is repaired by the trial build: 3 requests in both runs, 22 requests on the page.

### 5. Every page is heavier

| Page | JS `main` | JS branch | more |
|---|--:|--:|--:|
| Device record, every tab | 1,962 kB | 2,068 kB | +106 kB |
| Organization record, every tab | 1,912 kB | 2,015 kB | +103 kB |
| `/alerts` | 1,544 kB | 1,629 kB | +86 kB |
| `/devices/groups` | 1,545 kB | 1,627 kB | +82 kB |
| `/software-inventory`, `/devices`, `/tickets` | 1,485–1,563 kB | 1,563–1,641 kB | +78 kB |
| `/patches` | 1,591 kB | 1,666 kB | +75 kB |
| `/` | 1,379 kB | 1,444 kB | +65 kB |
| other console pages | 1,251–1,618 kB | 1,305–1,680 kB | +50 to 62 kB |
| `/login` | 893 kB | 931 kB | +38 kB |

What came in, and through which import:

- **English texts, +42 kB on every page, the sign-in too.** One file with all catalogues: 747 kB here, 705 kB on `main` (`L/lib/i18n/index.ts:28`). The most was added to `admin.json`, `devices.json`, `billing.json` and `settings.json`.
- **The filter of the alerts page, on every page.** `W/layout/NavCountLink.tsx:3` needs one function that writes a link, `encodeAlertsHash`. It gets all of `W/alerts/alertsHash.ts:11-17` with `alertFilterQuery`, `alertConfig` and the list state. Also through `W/layout/orgSwitcherDestinations.ts:1`, `L/lib/orgLinks.ts:14` and `L/lib/siteLinks.ts:20`.
  - **Repair, tried:** the function in a small file of its own, `W/alerts/alertsLink.ts`; four imports change. Type check and tests pass.
- **The mail settings, on every page.** `W/layout/DockShell.tsx:7` → `TicketReplyTool` → `TicketComposer` → `ReplyMailLine` → `W/settings/inboundEmailConfig.ts`. Gone with repair 1 of "Bad in both".
- **The panel that opens a network device's web page, with every device list.** `W/devices/list/DeviceListView.tsx:96` and `W/devices/DeviceCard.tsx:3` → `NetworkAssetRowActions` → `NetworkAssetWebUiButton.tsx:15` → `ProxyConnectPopover` (29 kB before compression, the largest new part). It is shown only after a press. Loading it on the press is the repair; the button holds the panel's state, so it is not a one-line change. Not tried.
- **Software lists, with the device record.** `W/devices/DeviceEffectiveConfigTab.tsx:37` → `L/lib/siteLinks.ts:9` → `W/software/softwareDeviceList` and the removal column, for the address of a link.
- **AI cards of the ticket:** `W/tickets/TicketWorkbench.tsx:32` → `TicketAiCards` (16 kB before compression), shown on the page.

## Bad in both

### Weight

**1. The closed dock loads the whole chat, on every console page.**
`W/layout/DockShell.tsx:3,7,200` mounts the chat and the reply tool although the dock is closed. With them come Markdown, the Wisp thread, the approval dialog and the ticket composer. The hidden chat also asks `/partner/me/entitlements` and, once more, `/orgs/partners/me`.
- **Repair, tried:** both tools load when they are first shown. JavaScript of a light page (`/settings`): 1,305 → 1,127 kB, together with the repair of the links above. In the browser the chat opens with the focus in its field, keeps a draft, and gives the focus back, as before. 5 tests of `DockShell.test.tsx` and `DockShell.keyboard.test.tsx` fail because they want the content at once; 11 more fail only together with repair 2, whose style address the test setup does not know.

**2. 128 kB of editor CSS on every console page.**
`DockShell` → `AiChatSidebar` → `AiChatMessages` → `AiApprovalDialog` → `ScriptProposalApprovalCard` → `L/lib/monacoLoader.ts:36`. It is more than all other CSS together (111 kB) and is needed only where the code editor is.
- **Repair, tried:** the file's address instead of the file, and a `<link>` added when an editor starts. CSS per page: 239 → 111 kB.
- **Not finished:** `L/lib/monacoEditorCss.test.ts` demands the import on purpose, because a page change removes styles that the new page does not name. The trial adds the link again at each editor start. Its 5 tests (this file and `monacoLoader.test.ts`) must be written anew, and an editor must be looked at after a page change. With repair 1 alone the CSS may already leave most pages; I did not build that alone.

**3. All English texts on every page, 747 kB.**
Half of all JavaScript of a light page and 80 % of the sign-in (`L/lib/i18n/index.ts:28`, `eager: true`). `settings.json` is 135 kB, `devices.json` 86 kB, `policies.json` 59 kB. The file says why it is so: the first render needs its texts at once. A repair gives each page its catalogues and touches every island. It is the largest gain and no small change. Not tried.

**4. `/alerts` loads the whole devices page.**
`AlertFilterBar` → `W/devices/DeviceGroupMenu.tsx:27` takes a badge from `PartnerGroupDetails`, which brings `DevicesPage` (`PartnerGroupDetails.tsx:4`) and the device list.
- **Repair, tried:** take the badge from `W/devices/AllOrgsBadge.tsx`, where it already is. One line, tests pass.

**5. The text editor (141 kB) on the organization record and the partner settings.**
It is used only on the trust center tab: `OrganizationRecordPage.tsx:36` → `TrustCenterTab` → `TrustContentSection.tsx:4`, and `PartnerSettingsPage.tsx:30` → `TrustTemplateSettings.tsx:14`.
- **Repair, tried:** both tabs load when they are opened. Tests pass.

All together, JavaScript: `/alerts` 1,629 → 1,293 kB, organization record 2,015 → 1,691 kB, device record 2,068 → 1,865 kB, `/settings` 1,305 → 1,127 kB.

**Also loaded before a press, not tried:** the group form with every device list (`W/devices/DeviceFilterToolbar.tsx`, 16 kB), the group dialog and the remote desktop button through the device menu on `/` and `/tickets` (12 and 9 kB), the recipe form on `/tickets` (14 kB), the run dialog on `/scripts` (11 kB), "What's new" on every page (13 kB).

The ten largest parts of a console page, in kB: English texts 747, editor CSS 128, common CSS 111, React 64, Markdown (`lib`) 35, `zod` 27, header 24, session 19, sidebar 17, message handling of the chat 14. Before these on single pages: device record page 180, text editor 141, integrations page 126, policy page 101, charts 90, device list 83, partner settings 69, tickets page 67, organization record 61, quote page 59.

### Requests

**6. The organization is not known on the first render, so reads go out twice.**
The store gives `currentOrgId = null` on the first render after loading and the stored organization on the second. An effect that depends on it runs twice.
- **Where:** `L/hooks/useDashboardQuery.ts:79` (on `/`, 5 to 9 reads), `W/monitoring/MonitorsListPage.tsx:66`, `W/alerts/DeliveryPage.tsx:31`, `W/security/SecurityDashboard.tsx:479,607`, `W/security/EncryptionOverviewCard.tsx:30`.
- **Repair, tried:** a hook of 5 lines that gives the stored value at once (`L/hooks/useReadOrgId.ts`). `/` 36 → 29 requests, `/alerts/monitors` and `/alerts/delivery` 33 → 28 and 28 → 23, `/security` 27 → 22. Two tests of `DeliveryPage.permissions.test.tsx` fail because their stand-in store ignores what is asked of it; the test must change.
- **Same picture, not tried:** the sums of `/billing/invoices`, `/billing/quotes`, `/contracts` (`W/billing/shared/useBillingTotals.ts:40`), `/devices/unassigned` (`UnassignedDevicesPage.tsx:174`), `/patches` (`PatchComplianceDeviceList.tsx:150`).

**7. A quote asks the device groups seven times and the sites seven times.**
`/billing/quotes/:id`: every block and every line reads both lists (`W/billing/quotes/useDeviceSetOptions.ts:43`, used in `QuoteBlockCard.tsx:157` and `QuoteLineRows.tsx:315`). A longer quote asks more.
- **Repair, tried:** lines that ask at the same time share one read. 41 → 26 requests, tests pass.

**8. Privileged access reads the overview for somebody who opens the requests.**
`/pam#requests` sends up to nine requests and drops them at once. The first tab is mounted before the address is read (`W/pam/PamPage.tsx:205`, `PamOverviewTab.tsx:151-157`). My counts show it here in all three runs and not on `main`, but a closer look found it in both builds: 10 requests each. It depends on timing.
- **Repair, tried:** the overview waits until the address was read. 10 → 1 in both tries, 30 → 18 requests on the page, tests pass.
- **Same picture, not tried:** every tab of the device record other than the overview sends the overview's measurements, events and counts and drops them (`W/devices/DeviceActivityFeed.tsx:203`, `DeviceDetails.tsx:875,890`).

**9. Every page asks its own settings several times.**
- `/orgs/partners/me` 2 to 6 times. The shared read exists (`L/lib/api/partnersMe.ts`), but `L/lib/wispVisibility.ts:41` does not use it. **Repair, tried:** it does. With the closed dock no longer asking, 31 pages ask once, 23 twice, 13 three times.
- `/orgs/organizations/:id/effective-settings` twice, on every page: once before the access token is there, once after (`W/auth/AdminSessionManager.tsx:294-301`). **Repair, tried:** wait for the token also when the organization is known. Once on every page, tests pass.
- `/notifications` twice on 31 of 68 pages: the texts arrive, and the read depends on them (`W/layout/NotificationCenter.tsx:460`, through `:388`). **Repair, tried:** the read no longer depends on the texts. Once on every page, tests pass.

**10. The organization's billing tab reads all organizations four times.**
`/organizations/:id#billing`: each of the four lists loads them for names (`ContractsList.tsx:138`, `InvoicesPage.tsx:238`, `QuotesPage.tsx:157`, `SignedAgreementsPage.tsx:118`). On this page only one organization is shown. Repair: pass its name in. Not tried.

**11. The device record asks its counts two to three times.**
`/devices/:id/tab-counts`: `DeviceDetails.tsx:786` at opening and at every change of tab, `DeviceActivityFeed.tsx:203` for the number of open alerts that the page already holds. On `main` the feed asked for the alerts instead, so the sum is the same. Repair: pass the number in. Not tried.
`/config/ml-feature-flags` goes out twice on the record and four times on its performance tab (`L/hooks/useMlFeatureFlags.ts:77`).

### One after the other

- **`/devices`:** the list waits for the target versions of the agent, which only colour one column (`W/devices/DevicesPage.tsx:618-626`). **Repair, tried:** the list starts before that read. Tests pass.
- **`/backup`:** the page shows nothing until the usage of 14 days has been read, after the overview (`W/backup/BackupDashboard.tsx:308`). Both can start together. Not tried.
- **Device software:** waiting removals are read as `pending`, then as `sent` (`W/devices/DeviceSoftwareInventory.tsx:232`). **Repair, tried:** together. Tests pass.

### Answers that nothing on the page uses

I opened every page again once for each answer, with that answer emptied: 484 loads on the branch. In 142 of them the page showed the same text. I read the code for these groups. Most are not waste: a notice or a badge that shows only when there is something to say, or an answer that was empty in the made-up data anyway. What remains is asked before anybody can see it:

- **Every tab of the device record** other than the overview: six reads of the overview, as in point 8 (`W/devices/DeviceDetails.tsx:800-890`).
- **`/alerts`:** the custom fields, the device groups, the saved filters and the list of devices for the filter menu, before it is opened (`W/devices/useListCustomFieldDefinitions.ts:29`, `W/devices/useMenuGroups.ts:96,101`, `L/hooks/useDeviceOptions.ts:284`). The filters of `/devices` do the same with their fields.
- **A quote and a ticket:** 200 catalog items for a picker that is not open (`W/billing/quotes/QuoteEditor.tsx:737`, `W/tickets/TicketPartsCard.tsx:144`).
- **A ticket:** all organizations for the "move" choice and the currency (`W/tickets/TicketWorkbench.tsx:550`), which the organization switcher has just read.
- **`/settings/partner`:** the agent versions for the defaults tab, while another tab is open (`W/settings/partnerSettings/usePartnersMeUnit.ts:515`).
- **The closed dock:** two reads, see point 1.

Repair for all: read when the menu or the tab opens. Only the dock was tried. The check compares text only: a change in colour or a symbol without a name is not seen.

### Standing still, and coming back

- **Every page, two minutes:** 12 requests: notifications 4, open approvals 4, numbers in the navigation 2, running timer 2. Every return: 3.
- **More than that in two minutes:** `/` 16, `/software-inventory` 15, `/security/scans` 13, `/pam#requests` 12, device record 8 (its scripts tab 18), `/approvals` 4, `/integrations` 4.
- **Network isolation is asked every 15 seconds on the device record, also while the window is hidden** (`W/devices/networkIsolation/useDeviceIsolation.ts:29`). That is from the code; I did not hide the window for two minutes. Repair: ask only while visible, as `W/remote/ActiveSessionsBanner.tsx:122` does. Not tried.

## Packages

No file is in two packages. The order is by gain.

| # | Package | Files | State |
|--:|---|---|---|
| 1 | Message container without `body:has()` | `W/shared/Toast.tsx`, `W/shared/Toast.test.tsx` | tried; first, alone |
| 2 | Ticket: no second look within 30 seconds, one read of each setting | `W/tickets/useReadOnReturn.ts`, `W/tickets/ReplyMailLine.tsx`, `L/lib/useEmailConfigured.ts`, `L/lib/ticketConfigApi.ts`, `W/auth/AccountInactiveGuard.tsx`, `W/settings/inboundEmailConfig.ts`, tests | first part tried |
| 3 | Dock: load a tool when it is first shown | `W/layout/DockShell.tsx`, `DockShell.test.tsx`, `DockShell.keyboard.test.tsx` | tried |
| 4 | Organization on the first render, and the counts of the security overview in two requests | new `L/hooks/useReadOrgId.ts`, `L/hooks/useDashboardQuery.ts`, `W/monitoring/MonitorsListPage.tsx`, `W/alerts/DeliveryPage.tsx`, `W/security/SecurityDashboard.tsx`, `W/security/EncryptionOverviewCard.tsx`, `W/billing/shared/useBillingTotals.ts`, `W/devices/UnassignedDevicesPage.tsx`, `W/patches/PatchComplianceDeviceList.tsx`, tests | first five tried |
| 5 | Shell: one read of each | `L/lib/wispVisibility.ts`, `W/layout/NotificationCenter.tsx`, `W/auth/AdminSessionManager.tsx`, tests | tried |
| 6 | Links without their pages | `W/alerts/alertsHash.ts`, new `W/alerts/alertsLink.ts`, `W/layout/NavCountLink.tsx`, `W/layout/orgSwitcherDestinations.ts`, `L/lib/orgLinks.ts`, `L/lib/siteLinks.ts`, `W/software/softwareDeviceList.tsx` | tried without the software part |
| 7 | Quote: one read of groups and sites | `W/billing/quotes/useDeviceSetOptions.ts`, test | tried |
| 8 | Privileged access: read the address first | `W/pam/PamPage.tsx`, test | tried |
| 9 | Alerts page without the devices page | `W/devices/DeviceGroupMenu.tsx` | tried |
| 10 | Trust center loads when opened | `W/organizations/record/OrganizationRecordPage.tsx`, `W/settings/PartnerSettingsPage.tsx` | tried |
| 11 | Editor CSS only with an editor | `L/lib/monacoLoader.ts`, `apps/web/astro.config.mjs`, `L/lib/monacoLoader.test.ts`, `L/lib/monacoEditorCss.test.ts` | tried, needs new tests and a look |
| 12 | Devices: the list does not wait for the version targets | `W/devices/DevicesPage.tsx` | tried |
| 13 | Device software: both states together | `W/devices/DeviceSoftwareInventory.tsx` | tried |
| 14 | Device record: counts once, overview reads only on the overview, isolation only while visible | `W/devices/DeviceDetails.tsx`, `W/devices/DeviceActivityFeed.tsx`, `W/devices/networkIsolation/useDeviceIsolation.ts`, `L/hooks/useMlFeatureFlags.ts`, tests | not tried |
| 15 | Backup: overview and usage together | `W/backup/BackupDashboard.tsx` | not tried |
| 16 | Organization's billing tab without all organizations | `W/contracts/ContractsList.tsx`, `W/billing/InvoicesPage.tsx`, `W/billing/quotes/QuotesPage.tsx`, `W/agreements/SignedAgreementsPage.tsx` | not tried |
| 17 | Panel of a network device's web page loads on the press | `W/devices/networkDevice/NetworkAssetWebUiButton.tsx`, `NetworkAssetRowActions.tsx`, `ProxyConnectPopover.tsx` | not tried |
| 18 | Filter menu of alerts and devices reads when it opens | `W/devices/useMenuGroups.ts`, `W/devices/useListCustomFieldDefinitions.ts`, `L/hooks/useDeviceOptions.ts`, tests | not tried |
| 19 | Pickers and tabs read when they open | `W/billing/quotes/QuoteEditor.tsx`, `W/tickets/TicketPartsCard.tsx`, `W/tickets/TicketWorkbench.tsx`, `W/settings/partnerSettings/usePartnersMeUnit.ts`, tests | not tried |
| 20 | English texts per page | `L/lib/i18n/index.ts` and every island | not tried, large; last |

## All pages

Administrator. *Repeats* are requests with the same address again while loading. *On return* is what goes out when the window gets the focus back after a while, *2 min idle* what goes out in two minutes of standing still; both are the branch and equal to `main` except on the ticket. *Usable* is the first timing, with a percentage where the branch is more than 15 % slower; *JS* is compressed.

| Page | Requests `main` | branch | repaired | repeats `main` | branch | on return | 2 min idle | JS kB `main` | branch | repaired | Usable `main` | branch |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| `/` | 39 | 36 | 28 | 11 | 8 | 11 | 28 | 1,379 | 1,444 | 1,282 | 4.9 s | 5.4 s |
| `/devices` | 32 | 32 | 28 | 6 | 6 | 3 | 12 | 1,494 | 1,572 | 1,422 | 4.8 s | 5.6 s **+16 %** |
| `/patches` | 29 | 29 | 25 | 5 | 5 | 3 | 12 | 1,591 | 1,666 | 1,519 | 5.2 s | 5.6 s |
| `/devices/groups` | 27 | 27 | 24 | 3 | 3 | 3 | 12 | 1,545 | 1,627 | 1,477 | 4.2 s | 4.8 s |
| `/devices/unassigned` | 23 | 23 | 19 | 5 | 5 | 3 | 12 | 1,306 | 1,363 | 1,203 | 3.6 s | 4.1 s |
| `/devices/unassigned#:id` | 24 | 24 | 20 | 5 | 5 | 3 | 12 | 1,306 | 1,363 | 1,203 | 3.5 s | 3.9 s |
| `/devices/:id#overview` | 45 | 46 | 43 | 6 | 8 | 4 | 20 | 1,962 | 2,068 | 1,865 | 6.2 s | 13.6 s **+118 %** |
| `/devices/:id#hardware` | 46 | 46 | 44 | 7 | 8 | 4 | 20 | 1,962 | 2,068 | 1,865 | 5.2 s | 6.2 s **+19 %** |
| `/devices/:id#software` | 47 | 47 | 45 | 9 | 10 | 4 | 20 | 1,962 | 2,068 | 1,865 | 4.9 s | 6.1 s **+23 %** |
| `/devices/:id#patches` | 51 | 51 | 48 | 9 | 10 | 4 | 20 | 1,962 | 2,068 | 1,865 | 5.8 s | 6.7 s **+17 %** |
| `/devices/:id#alerts` | 45 | 45 | 43 | 7 | 8 | 4 | 20 | 1,962 | 2,068 | 1,865 | 5.1 s | 6.1 s **+20 %** |
| `/devices/:id#details` | 52 | 52 | 50 | 11 | 12 | 4 | 20 | 1,962 | 2,068 | 1,865 | 4.9 s | 6.1 s **+24 %** |
| `/devices/:id#security` | 47 | 48 | 45 | 7 | 9 | 4 | 20 | 1,962 | 2,068 | 1,865 | 4.9 s | 5.7 s **+17 %** |
| `/devices/:id#scripts` | 47 | 48 | 44 | 8 | 10 | 5 | 30 | 1,962 | 2,068 | 1,865 | 5.5 s | 6.3 s |
| `/devices/:id#activities` | 45 | 46 | 43 | 7 | 9 | 4 | 20 | 1,962 | 2,068 | 1,865 | 4.9 s | 5.6 s |
| `/devices/:id#performance` | 49 | 49 | 47 | 9 | 10 | 4 | 22 | 1,962 | 2,068 | 1,865 | 6.4 s | 14.3 s **+126 %** |
| `/organizations` | 22 | 22 | 18 | 3 | 3 | 3 | 12 | 1,352 | 1,402 | 1,231 | 3.9 s | 4.6 s **+18 %** |
| `/organizations/:id#overview` | 26 | 26 | 24 | 4 | 4 | 4 | 12 | 1,912 | 2,015 | 1,691 | 4.5 s | 6.3 s **+39 %** |
| `/organizations/:id#sites` | 25 | 25 | 22 | 5 | 5 | 4 | 12 | 1,912 | 2,015 | 1,691 | 5.1 s | 6.0 s **+19 %** |
| `/organizations/:id#contacts` | 26 | 26 | 24 | 4 | 4 | 3 | 12 | 1,912 | 2,015 | 1,691 | 4.6 s | 5.4 s **+18 %** |
| `/organizations/:id#devices` | 33 | 33 | 30 | 6 | 6 | 3 | 12 | 1,912 | 2,015 | 1,691 | 5.8 s | 6.6 s **+16 %** |
| `/organizations/:id#tickets` | 26 | 27 | 24 | 4 | 5 | 3 | 12 | 1,912 | 2,015 | 1,691 | 4.7 s | 5.6 s **+19 %** |
| `/organizations/:id#billing` | 37 | 38 | 34 | 8 | 9 | 4 | 12 | 1,912 | 2,015 | 1,691 | 5.8 s | 6.6 s |
| `/organizations/:id#service` | 27 | 28 | 24 | 6 | 7 | 3 | 12 | 1,912 | 2,015 | 1,691 | 5.1 s | 5.7 s |
| `/organizations/:id#documents` | 25 | 26 | 22 | 5 | 6 | 3 | 12 | 1,912 | 2,015 | 1,691 | 5.0 s | 5.4 s |
| `/organizations/:id#trust` | 32 | 33 | 29 | 6 | 7 | 4 | 12 | 1,912 | 2,015 | 1,882 | 5.6 s | 6.8 s **+23 %** |
| `/organizations/:id#users` | 25 | 25 | 22 | 5 | 5 | 4 | 12 | 1,912 | 2,015 | 1,691 | 5.0 s | 5.7 s |
| `/organizations/:id#activity` | 23 | 24 | 22 | 4 | 4 | 4 | 12 | 1,912 | 2,015 | 1,691 | 4.9 s | 5.7 s **+18 %** |
| `/sites` | 22 | 22 | 18 | 3 | 3 | 3 | 12 | 1,326 | 1,377 | 1,205 | 3.7 s | 4.2 s |
| `/alerts` | 27 | 27 | 24 | 3 | 3 | 4 | 12 | 1,544 | 1,629 | 1,294 | 4.7 s | 5.4 s |
| `/alerts/:id` | 27 | 27 | 25 | 3 | 3 | 3 | 12 | 1,289 | 1,350 | 1,183 | 3.7 s | 4.3 s **+16 %** |
| `/alerts/monitors` | 33 | 33 | 27 | 10 | 9 | 4 | 12 | 1,338 | 1,395 | 1,227 | 4.1 s | 4.8 s **+16 %** |
| `/alerts/delivery` | 28 | 28 | 22 | 6 | 6 | 3 | 12 | 1,300 | 1,356 | 1,181 | 3.5 s | 4.1 s **+17 %** |
| `/tickets` | 24 | 24 | 21 | 2 | 2 | 3 | 12 | 1,485 | 1,563 | 1,437 | 3.9 s | 4.6 s **+18 %** |
| `/tickets/:id` | 46 | 50 | 49 | 3 | 6 | 10 | 12 | 1,485 | 1,563 | 1,437 | 5.4 s | 6.7 s **+24 %** |
| `/tickets/new` | 24 | 24 | 21 | 2 | 2 | 3 | 12 | 1,265 | 1,319 | 1,144 | 3.5 s | 3.8 s |
| `/timesheet` | 21 | 21 | 18 | 2 | 2 | 3 | 12 | 1,282 | 1,337 | 1,167 | 3.8 s | 4.1 s |
| `/billing/invoices` | 26 | 26 | 22 | 4 | 4 | 3 | 12 | 1,319 | 1,379 | 1,207 | 4.2 s | 4.8 s |
| `/billing/invoices/:id` | 21 | 21 | 19 | 3 | 3 | 3 | 12 | 1,329 | 1,385 | 1,223 | 3.7 s | 4.2 s |
| `/billing/quotes` | 25 | 26 | 21 | 4 | 5 | 4 | 12 | 1,319 | 1,373 | 1,201 | 3.9 s | 4.2 s |
| `/billing/quotes/:id` | 40 | 41 | 26 | 17 | 18 | 4 | 12 | 1,519 | 1,574 | 1,410 | 3.9 s | 4.9 s **+25 %** |
| `/contracts` | 26 | 27 | 22 | 4 | 5 | 3 | 12 | 1,319 | 1,373 | 1,201 | 3.6 s | 4.0 s |
| `/scripts` | 21 | 22 | 18 | 3 | 4 | 3 | 12 | 1,358 | 1,416 | 1,248 | 3.9 s | 4.4 s |
| `/jobs` | 24 | 24 | 20 | 3 | 3 | 3 | 12 | 1,336 | 1,394 | 1,234 | 3.9 s | 4.6 s **+18 %** |
| `/security` | 25 | 27 | 21 | 5 | 5 | 4 | 12 | 1,375 | 1,427 | 1,251 | 3.6 s | 6.7 s **+88 %** |
| `/integrations` | 22 | 21 | 18 | 3 | 2 | 5 | 16 | 1,469 | 1,525 | 1,363 | 3.7 s | 4.2 s |
| `/configuration-policies` | 22 | 23 | 19 | 2 | 3 | 3 | 12 | 1,320 | 1,375 | 1,203 | 3.9 s | 4.8 s **+22 %** |
| `/scripts/:id` | 25 | 25 | 22 | 2 | 2 | 3 | 12 | 1,397 | 1,457 | 1,347 | 4.1 s | 4.7 s **+16 %** |
| `/flows` | 22 | 22 | 19 | 3 | 3 | 4 | 12 | 1,327 | 1,381 | 1,217 | 3.7 s | 4.3 s **+16 %** |
| `/software-inventory` | 22 | 22 | 18 | 3 | 3 | 4 | 27 | 1,563 | 1,641 | 1,401 | 4.2 s | 5.1 s **+20 %** |
| `/configuration-policies/:id` | 23 | 24 | 20 | 2 | 3 | 3 | 12 | 1,618 | 1,680 | 1,526 | 4.3 s | 4.9 s |
| `/backup` | 23 | 24 | 19 | 3 | 4 | 3 | 12 | 1,354 | 1,409 | 1,241 | 4.2 s | 5.0 s **+18 %** |
| `/security/scans` | 21 | 21 | 18 | 2 | 2 | 6 | 25 | 1,379 | 1,434 | 1,269 | 3.7 s | 4.3 s **+15 %** |
| `/approvals` | 23 | 23 | 20 | 4 | 4 | 3 | 16 | 1,269 | 1,328 | 1,178 | 3.2 s | 3.7 s **+17 %** |
| `/pam#requests` | 20 | 30 | 17 | 3 | 4 | 4 | 24 | 1,323 | 1,381 | 1,221 | 3.4 s | 3.9 s |
| `/settings` | 20 | 21 | 16 | 4 | 5 | 4 | 12 | 1,251 | 1,305 | 1,127 | 3.0 s | 3.7 s **+25 %** |
| `/settings/roles` | 21 | 21 | 17 | 3 | 3 | 3 | 12 | 1,297 | 1,350 | 1,178 | 3.9 s | 4.2 s |
| `/settings/api-keys` | 21 | 21 | 17 | 3 | 3 | 3 | 12 | 1,316 | 1,369 | 1,197 | 3.7 s | 4.3 s |
| `/settings/enrollment-keys` | 21 | 21 | 17 | 3 | 3 | 3 | 12 | 1,295 | 1,348 | 1,181 | 3.5 s | 3.7 s |
| `/settings/ticketing` | 19 | 20 | 16 | 2 | 3 | 3 | 12 | 1,314 | 1,375 | 1,209 | 3.1 s | 3.8 s **+23 %** |
| `/settings/users` | 22 | 23 | 18 | 3 | 4 | 3 | 12 | 1,317 | 1,370 | 1,200 | 3.6 s | 4.0 s |
| `/settings/custom-fields` | 21 | 21 | 17 | 3 | 3 | 3 | 12 | 1,306 | 1,359 | 1,186 | 3.5 s | 4.2 s **+18 %** |
| `/settings/catalog` | 24 | 24 | 20 | 4 | 4 | 3 | 12 | 1,357 | 1,410 | 1,239 | 3.9 s | 4.2 s |
| `/settings/partner` | 22 | 22 | 19 | 3 | 3 | 3 | 12 | 1,525 | 1,587 | 1,404 | 3.4 s | 4.4 s **+29 %** |
| `/settings/billing#documents` | 19 | 20 | 16 | 3 | 4 | 3 | 12 | 1,292 | 1,347 | 1,175 | 3.3 s | 3.7 s |
| `/settings/variables` | 22 | 23 | 18 | 4 | 5 | 3 | 12 | 1,306 | 1,360 | 1,188 | 4.1 s | 4.3 s |
| `/profile` | 25 | 25 | 22 | 2 | 2 | 3 | 12 | 1,295 | 1,352 | 1,181 | 3.4 s | 3.9 s **+15 %** |
| `/login` | 3 | 3 | 3 | 1 | 1 | 0 | 0 | 893 | 931 | 931 | 1.0 s | 1.1 s |
