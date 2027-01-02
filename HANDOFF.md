## State
Finished

# Second walk: settings, security and AI

Started at `41faf776ee` (`fix/shared-parts-joined-48`). No product code was changed. No tests were run, because nothing was changed.

"Made-up answer" means that the browser got the API answer from the script (`page.route`), because the real one needs something this machine does not have. The page itself was the real one. Screenshot names are given as proof. The pictures stayed on the machine.

| List | Steps | Hold | Do not hold | Not possible here |
|---|---|---|---|---|
| organization-and-ai-for-readers | 16 | 13 | 0 | 3 in part (6, 7, R3) |
| keys-agents-and-tools | 8 | 7 | 1 (4) | 0 |
| keys-pam-and-dns | 8 | 8 | 0 | 0 |
| keys-reports-and-ai | 10 | 8 | 1 (8) | 1 (2) |
| keys-security-pages | 6 | 5 | 1 (1) | 0 |
| security-lists-second-step | 10 | 10 | 0 | 0 |
| windows-close-before-they-read | 7 | 7 | 0 | 0 |
| windows-close-first-everywhere | 10 | 9 | 1 (2) | 0 |
| windows-close-first-second-group | 13 | 12 | 0 | 1 (13) |
| **Sum** | **88** | **79** | **4** | **5** |

Most findings below were seen beside the steps, or in the dark phone round and the German round.

## Findings, worst first

All paths are under `apps/web/src/`. "Tried" means: put into the open page as a style, looked at, and gone with the page. "Not tried" means that the lines come from reading the code.

### 1. Detection rules on a phone: View, Edit and Delete of a rule cannot be reached (S)
- **Where:** `/security/detection-rules#<set>`, tab Rules, 360 and 375 px.
- **What happens:** the table is 464 px wide in a box of 326 px, and the box cuts it off without a way to scroll. The buttons start at x = 367. A finger cannot get to them. Only keyboard focus moves them into view.
- **Expected:** the table scrolls sideways, or rules are cards as in the other lists.
- **Proof:** `r-dark-e3`, `f-dr`; measured `overflow: hidden`, 464 against 326.
- **File:** `components/security/detectionRules/RuleSetRules.tsx:46`
- **Repair** (tried, scrolls to the last button):
  ```diff
  -    <div className="overflow-hidden rounded-lg border bg-card">
  +    <div className="overflow-x-auto rounded-lg border bg-card">
  ```

### 2. Action approvals in AI governance: Back loses a temporary password that is shown once (S)
- **Where:** `/ai-risk#approvals`, after a reset that returns a temporary password (made-up answer).
- **What happens:** the browser's Back goes to the tab before. The window closes, and Forward does not bring it back. The password is lost and the reset has to be done again.
- **Expected:** the window stays until "Done".
- **Proof:** `l4-back`; after Back the password is on the page 0 times, after Forward 0 times.
- **Files:** `components/ai-risk/AiRiskDashboard.tsx`, `components/ai-risk/ApprovalHistoryFeed.tsx:168`
- **Repair** (not tried; the lines are in the handoff `keys-reports-and-ai`, "Lines for files of others"):
  ```tsx
  // AiRiskDashboard.tsx
  const tempPassword = useTempPasswordReveal();
  // on <ApprovalHistoryFeed>:  tempPassword={tempPassword}
  // beside {drawer}, outside the tabs:  {tempPassword.window}
  ```
  `ApprovalHistoryFeed` then takes `tempPassword` as a prop and no longer calls the hook.

### 3. Privileged access: a change of tab throws the unsaved default verdict away (M)
- **Where:** `/pam#rules`. Choose another default verdict, do not save, press the tab Overview.
- **What happens:** no question. Back on Rules the old verdict is there. A link to another page and a change of the organization do ask. A person can believe that "Auto-deny" is on.
- **File:** `components/pam/PamPage.tsx:90` (`switchTab`)
- **Repair:** the patch in the handoff `keys-pam-and-dns` (`useUnsavedForms`, `leaveView` around the two lines of `switchTab`, `UnsavedFormsContext.Provider` around `PamRulesTab`). Not tried again here.

### 4. AI Tasks, library, on a phone: the recipe card is wider than the screen (S)
- **Where:** `/operator#tab=library`, 360 px.
- **What happens:** the card runs from 16 to 505 px. Every sentence is cut at the right edge, and the whole page has to be pushed sideways to read it.
- **Proof:** `r-dark-d1`, `f-op` before, `f-op2` after.
- **File:** `components/aiOperator/RecipeLibrary.tsx:108`
- **Repair** (tried, all cards end at 344):
  ```diff
  -      <div className="grid gap-4 lg:grid-cols-2">
  +      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
  ```

### 5. Recommendations and Storage runway: after "Next" by key the view jumps (S each)
- **Where:** `/security/recommendations` and `/analytics#capacity`.
- **What happens, recommendations:** the rows give way to the loading picture, the page gets short and goes to its top (5916 to 0). The focused button is then about 6600 px further down.
- **What happens, storage runway:** on the shorter last page the list and the focused button end above the window (y from 414 to -65). The person sees the next card instead.
- **Proof:** `l4-8`, `l4-8b`, and the measured positions.
- **Files:** `components/security/RecommendationsPage.tsx:397`, `components/analytics/StorageRunway.tsx:357-369`
- **Repair** (not tried): recommendations keep the old rows, marked busy, while the next page is read. Storage runway brings the pressed button back into view once the new rows are drawn: `button.scrollIntoView({ block: 'nearest' })`.

### 6. DNS integrations on a phone: the reason of a failed sync cannot be read (S)
- **Where:** `/dns-security#integrations`, 360 px.
- **What happens:** the fixed action column (219 to 343) lies on the column "Last sync" (195 to 326). Of the date and of the error one letter per line is left. Sideways scrolling shows it, but nothing tells so.
- **Proof:** `r-dark-e6`
- **File:** `components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:445`
- **Repair** (not tried): the action column is fixed only from `sm` up:
  ```diff
  -                    <td className="sticky right-0 bg-card px-4 py-2 text-right">
  +                    <td className="bg-card px-4 py-2 text-right sm:sticky sm:right-0">
  ```
  Better, and larger: cards on a phone, as in the other lists.

### 7. Keyboard focus is lost or lands in the wrong place after an action (S each)

| Where | What happens | File | Repair (not tried) |
|---|---|---|---|
| Partner settings, AI models: turn a model off and confirm | focus is on nothing, also after the list was read | `components/settings/aiModels/ModelsCard.tsx:252` | the switch takes `aria-disabled` and ignores a press while busy, instead of `disabled`, so that the window can give the focus back |
| The same tab: remove a model in its drawer | focus falls away when the row goes | the same file | `useListFocus` around the list, `data-focus-row` on the rows |
| Detection rules: change the name of a set and save | the form goes, focus is on nothing | `components/security/detectionRules/RuleSetEditor.tsx:334` | focus the pencil (`rule-set-edit-details`) when `editing` ends |
| Integrations, webhooks: delete the first webhook | focus goes to the search field, not to the next row | `components/webhooks/WebhookList.tsx` (row) | `data-focus-row={webhook.id}` on the row; the page already calls `useListFocus` |
| Ticketing, Gmail mailbox: press "Change mail handling" | focus goes to "Turn on email-to-ticket", above the form that opened | `components/settings/GmailMailboxCard.tsx:177-190` | focus the label field when the form opens |
| Organization settings, SCIM: press "Create provisioning token" | the field appears below, focus is on nothing | `components/settings/portalAccess/ScimProvisioningPanel.tsx:293` | `autoFocus` on the field, and `createRef` again after Cancel |

### 8. English words in the German product (S each)
- **Privileged access:** the states in the filter of Requests and Audit ("Pending", "Approved", …), the flows ("UAC intercept", …) and the verdict of a rule ("Auto-approve"). On the same page the default verdict reads "Automatische Ablehnung". `components/pam/types.ts:311-340` holds finished English words (`STATUS_LABELS`, `FLOW_LABELS`, `VERDICT_LABELS`). Repair: keys instead of words, translated where they are drawn.
- **Ticketing settings, Statuses:** the headings of the groups are "NEW, OPEN, PENDING, ON HOLD, RESOLVED, CLOSED". `components/settings/TicketStatusesTab.tsx:399` draws `statusConfig[…].label`. Repair: the translated status names that `tickets.json` already has.
- **Users:** "Never" in the column of the last sign-in, 3 of 3 loads, though `usersPage.never` is translated ("Niemals"). `components/settings/UsersPage.tsx:130` makes the word when the list is read. By reading the code: the words of the language come later than that. Repair: keep the empty time in the row and write the word in `UserList.tsx:301`.
- **Proof:** `r-de-e5`, `r-de-b2`, `r-de-c7`, `r-de-c3`

### 9. "Match" is translated as a game of sport (S)
- **`security.json`, `pamPamRulesTab.description`:** German "Das erste Spiel entscheidet", Spanish "el primer partido decide", French (both) "Le premier match décide", Turkish "ilk maç belirler".
- **`security.json`, `pamPamRuleModal.preview.action`:** German "Vorschau der Spiele", Spanish "Vista previa de partidos", Turkish "Maçları önizleyin".
- **`alerts.json`, `notificationChannelsPage.matchSeverities`:** Spanish "Severidades del partido", French "Sévérités des matchs".
- **`common.json`, `filters.group.match`:** Spanish "Grupo: Partido", French "Groupe : Match".
- **`tickets.json`, `ticketQueueList.empty`:** French "Match sans tickets."
- **French "Pas de matchs"** in remote, policies and devices.
- **Repair:** the word for a hit, for example German "Der erste Treffer entscheidet" and "Treffer ansehen", Spanish "la primera coincidencia", French "La première correspondance", Turkish "ilk eşleşme". The first two entries were seen on the page, the others in the files.

### 10. Tools of a tool source in German and French: the risk tier runs out of its card on a phone (S)
- **Where:** `/settings/tool-sources/<id>`, 360 px. The field is 460 px wide.
- **Proof:** `l2-4-de-DE`, `l2-4-fr-FR`
- **File:** `components/toolSources/DiscoveredToolsTable.tsx:240`
- **Repair** (tried): `<div className="flex w-full min-w-0 flex-wrap items-center gap-2">`
- **At 1280 px** the same table is 1043 px in 974 px. The button "Test" is cut off until one scrolls sideways (`l2-1-notsaved`), and in German also most of the tier (`r-de-d4`).

### 11. IOC scans on a phone: the two inner boxes stand out of their card (S)
- **Where:** `/security/scans`, 360 px: they end at 358, the card at 344.
- **Beside it:** after a failed scan the red line is at the top of the page, out of sight. The message at the bottom is seen, but lies on "Start scan". The line says "All 1 scan requests failed".
- **Proof:** `l6-9`, `r-dark-e2`
- **File:** `components/security/SecurityScanManager.tsx:268`
- **Repair** (tried, both end at 319): `mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3`

### 12. AI for Office that is not part of the plan: the page names the wrong cause (S)
- **Where:** `/ai-for-office`, with the server set up and only the partner's plan without it.
- **What happens:** Organizations says to set `CLIENT_AI_ENTRA_CLIENT_ID`, which is already set. Templates shows "The list could not be loaded" in red and still offers "New template". A link to a policy says "Failed to load the org policy".
- **Proof:** `l4-5-375`
- **Files:** `components/clientAi/OrgsTab.tsx:211`, `components/clientAi/TemplatesTab.tsx`, `components/clientAi/PolicyEditor.tsx`
- **Repair** (not tried): one check in the page for "not found". It shows one sentence for all tabs that names both causes.

### 13. Ticket from an AI conversation: the word "Organization" stands in place of the name (S)
- **Where:** the window "Create ticket" after the draft by AI failed.
- **Proof:** `l1-5-dlg`
- **Files:** `components/ai/CreateTicketFromChatModal.tsx:89`, `components/workspace/WorkspaceChatPanel.tsx:286`
- **Repair** (not tried): without a draft give the name of the organization of the conversation, or leave the line out.

### 14. Archived organization: Restore is offered to a person who can only read (S)
- **Where:** the page of an archived organization, as partner viewer. What the server answers to the press was not tried.
- **Beside it:** the status reads "Offboarding" while the line above says archived. The report history says "this organization is Offboarding".
- **Proof:** `l1-2-archived-viewer`
- **File:** `components/organizations/record/OrganizationRecordPage.tsx:413` and `:463-478`
- **Repair** (not tried): give `ArchivedBanner` the right to change organizations. Without it there is no button, and the sentence ends before "Restore it".

### 15. Table heads: the cell above the actions has a darker box than the rest (S)
- **Where:** nearly every list at 1280 px, most visible on single sign-on, users, variables and sites, and in dark.
- **Cause:** the row has `bg-muted/40`, the fixed cell has full `bg-muted` (measured).
- **Proof:** `l9-2`, `r-de-c3`; `f-head` shows the repair.
- **Files:** `components/shared/list/ListTable.tsx:103`, and with the same words `components/pam/ui.tsx:35`, `components/settings/SsoProviderList.tsx:154`, `components/settings/KnownGuestsSettings.tsx:255`, `components/settings/OfficeAddinBindingsPage.tsx:109`, `components/admin/OrgConnectedAppsPage.tsx:240`, `components/admin/LlmProviderCatalog.tsx:670`
- **Repair** (tried on Users), for the head cell only:
  ```diff
  -bg-muted
  +bg-card bg-[linear-gradient(hsl(var(--muted)/0.4),hsl(var(--muted)/0.4))]
  ```

### 16. Fleet design: labels touch their fields, boxes without a border (S)
- "Site (optional)" touches its field. `components/fleetDesign/FleetDesignPage.tsx:501` and `:533`: add `mb-1 block` to both labels.
- An empty checkbox is nearly invisible. `components/fleetDesign/FleetDesignViewer.tsx:80`: `border-muted` becomes `border-input`.
- "1 devices · 90% confidence" and "Applied 1 item(s)." `locales/*/fleetDesign.json:90` and `:140-151`: forms for one and for many.
- **Proof:** `l4-7`, `l4-7b`, `r-dark-a6`

### 17. Smaller things

| Where | What | File, repair | Size |
|---|---|---|---|
| `/ai-risk#approvals`, 360 px | the heading is squeezed to 74 px and four lines, the filter "Denied" is cut (`r-dark-a3`) | `ai-risk/ApprovalHistoryFeed.tsx:91`: add `flex-wrap gap-2` (tried) | S |
| Organization settings, Customer portal, 360 px | the field "preview as" ends at 401 px and makes the page scroll sideways | `settings/OrgPortalPreviewPanel.tsx:143`: `w-full` on the field, `min-w-0 max-w-full` on its label (tried) | S |
| `/settings/users`, German, 1280 px | the address is broken after every four or five letters (`r-de-c3`) | `settings/UserList.tsx:243`: `wrap-anywhere` with a smallest width in place of `break-all` (not tried) | S |
| `/integrations#webhooks`, 1280 px | the actions, or the name, are out of the box until one scrolls; the action column is not fixed as in the other lists (`l8-2`, `r-de-c9`) | `webhooks/WebhookList.tsx` | S |
| EDR detection, drawer | "Open incident" stands so close to "Device" that its outline lies on the label (`l6-1b`, `l6-2`) | `security/edr/FindingDrawer.tsx:39-53`, cause not found | S |
| EDR page | the tab is "EDR provider", its heading "Other EDR detections" | `locales/*/security.json` | S |
| AI for Office, policy, 1280 px | two fields cut their choice: "Read & write (how changes are approve…" | `clientAi/PolicyEditor.tsx:490`: two columns in place of three | S |
| Warning about MFA, 1280 px | two lines and a button in the middle, though there is room for one | `auth/MfaPolicyOffBanner.tsx:182`: without `max-w-prose` | S |
| `/ai/chat` | a red 404 line for the Wisp thread in the console where Wisp is off | ask only where Wisp is on | S |
| Users, roles | every "Edit" has the same name for a screen reader; custom fields say "Edit: Floor" | `settings/UserList.tsx`, `settings/RoleManager.tsx` | S |

### Seen once, could not be repeated
In the German round one account was asked to sign in again after the second page. The screen "Connection to the server is being restored" came first. Three browsers were loading pages at that moment. Three rounds of fast page changes with the same account later did not bring it back. It is no finding, only a thing to remember.

## Packages

No two packages touch the same file.

| Package | Findings | Files | Size |
|---|---|---|---|
| A. Detection rules | 1, 7 (name of a set) | `security/detectionRules/RuleSetRules.tsx`, `RuleSetEditor.tsx` | S |
| B. AI governance | 2, 17 (heading) | `ai-risk/AiRiskDashboard.tsx`, `ApprovalHistoryFeed.tsx` | S |
| C. Privileged access and `security.json` | 3, 8 (PAM), 9 (`security.json`), 15 (PAM), 17 (EDR name), 11 (sentence) | `pam/*`, `locales/*/security.json` | M |
| D. AI Tasks and fleet design | 4, 16 | `aiOperator/RecipeLibrary.tsx`, `fleetDesign/*`, `locales/*/fleetDesign.json` | S |
| E. Security pages and runway | 5, 6, 11, 17 (drawer) | `security/RecommendationsPage.tsx`, `security/SecurityScanManager.tsx`, `security/edr/FindingDrawer.tsx`, `analytics/StorageRunway.tsx`, `dnsSecurity/DnsSecurityIntegrationsTab.tsx` | M |
| F. Focus in settings | 7 (the rest), 17 (webhooks) | `settings/aiModels/ModelsCard.tsx`, `webhooks/WebhookList.tsx`, `settings/GmailMailboxCard.tsx`, `settings/portalAccess/ScimProvisioningPanel.tsx` | M |
| G. Lists and table heads | 15 (the rest), 8 (users, ticket states), 17 (address, names, portal field) | `shared/list/ListTable.tsx`, `settings/SsoProviderList.tsx`, `KnownGuestsSettings.tsx`, `OfficeAddinBindingsPage.tsx`, `admin/OrgConnectedAppsPage.tsx`, `admin/LlmProviderCatalog.tsx`, `settings/UsersPage.tsx`, `UserList.tsx`, `RoleManager.tsx`, `TicketStatusesTab.tsx`, `OrgPortalPreviewPanel.tsx` | M |
| H. AI pages | 10, 12, 13, 17 (policy, console) | `toolSources/DiscoveredToolsTable.tsx`, `clientAi/*`, `locales/*/ai.json`, `ai/CreateTicketFromChatModal.tsx`, `workspace/WorkspaceChatPanel.tsx` | M |
| I. Organization page and MFA line | 14, 17 (MFA) | `organizations/record/OrganizationRecordPage.tsx`, `auth/MfaPolicyOffBanner.tsx` | S |
| J. Words for "match" | 9 (the rest) | `locales/*/alerts.json`, `common.json`, `tickets.json`, `remote.json`, `policies.json`, `devices.json` | S |

I would do A, B, C and D first.

## Single steps

**organization-and-ai-for-readers**
- 1 to 4: hold. Finding 14 was seen beside step 2.
- 5: holds. Finding 13 was seen beside it.
- 6, 7: hold in the side panel. The `/wisp` page is not possible here (Wisp needs Breeze Cloud).
- 8: holds.
- 9: holds, made-up answers.
- 10, 11: hold.
- 12: holds.
- R1, R2: hold. The line of a key date was seen by the administrator, not again by a reader.
- R3: card, form and ticket hold. The contact part is not possible: a person of one organization cannot open the organization page.
- R4: holds, made-up answers.

**keys-agents-and-tools**
- 1, 2, 3, 5, 6, 7, 8: hold.
- 4: does not hold in German and French on a phone (finding 10). Holds in English.

**keys-pam-and-dns**
- 1 to 8: hold. Findings 3, 6, 8 and 9 were seen beside them.

**keys-reports-and-ai**
- 1, 3, 4: hold, made-up password.
- 2: not possible, needs a real screen reader. Roles and names are in the page.
- 5, 6: hold.
- 7: holds, made-up design.
- 8: focus, range and a failed read hold. The view jumps on the last page (finding 5).
- 9: holds.
- 10: holds, in German.

**keys-security-pages**
- 1: does not hold, the view jumps to the top (finding 5). The pager at 375 px is fine.
- 2, 3: hold.
- 4: holds. The compile error was a made-up answer.
- 5: holds, light and dark. At 800 px height the result is below the window.
- 6: holds, also at 375 px.

**security-lists-second-step**
- 1, 2, 8, 9, 10: hold. Finding 11 was seen beside step 9.
- 3 to 7: hold, made-up recommendations.

**windows-close-before-they-read**
- 1, 2, 3: hold.
- 4: holds, the drawer goes before the list changes. Focus is lost afterwards (finding 7).
- 5: holds, with the error line after a failed read.
- 6: holds, the old name stays until the read is done. Focus is lost (finding 7).
- 7: holds, keyboard and 375 px. The message does not cover the button that was used.

**windows-close-first-everywhere**
- 1: holds, no question at the link.
- 2: does not hold. Focus is in the search field, not in the next row (finding 7).
- 3, 4, 5: hold.
- 6: holds. Mail was the test sender of the stack, no real one.
- 7: holds, both could be turned off while the list was read. Focus is lost (finding 7).
- 8: holds, the second opening had the new name.
- 9: holds, made-up 503, sentence in German.
- 10: holds, made-up answers.

**windows-close-first-second-group**
- 1 to 4: hold.
- 5: holds. Finding 7 was seen at the opening of the form.
- 6, 7: hold.
- 8: holds. The request was cut off in the browser, the server was not stopped.
- 9: holds.
- 10: holds on `/settings/connected-apps`, made-up answers.
- 11: holds. Disable, enable and "Invite pending" were done at 1280 px, remove at 375 px.
- 12: holds, on `/sites` and in the Sites tab.
- 13: not possible, needs a real screen reader. The order in the page is right: first the window goes, then the message comes.

## What was not reached

- The rounds in dark (360x740) and in German (1280) opened each page of the lists. They did not open every window on them again.
- `/wisp`, a real model, a real device, a real mail server, Microsoft and Google: not possible here.
- `/account/connected-apps` was seen empty only. Sign-in for AI programs is off on this stack.
- The lower parts of the longest pages were looked at down to about 1900 px on the phone.

## How the stack was brought up, where the documents did not fit

- `dockerd` was not running and had to be started by hand.
- The images are built behind a proxy with its own certificate. The base images had to get that certificate first, and the build needed the network of the host.
- The usual port of Caddy did not work here: `BREEZE_WT_CADDY_PORT=18080 pnpm wt-stack up --org-users`.
- `.env` was made by hand. AI for Office needs `CLIENT_AI_ENTRA_CLIENT_ID` (any id) and the partner's flag `ai_for_office_enabled`, otherwise its pages stay closed.
- Devices go offline after some minutes without an agent. A loop kept them online.
- At the end the stack was taken down and `.env` was deleted.
