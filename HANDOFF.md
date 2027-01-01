# The keyboard and the screen reader on the pages for security, money and settings
## State
Finished

Base: `99a0e6ac1eba62333fad28d7bb2131bf5700c870` (`fix/shared-parts-joined-22`). No product code is changed.

**In short.** The newer shared parts are good: lists, drawers, tabs, record pages and the read states carry most pages, and many pages are already an example for the others. What is wrong stands mostly in the older forms and in tables with their own rows. The worst: looking through a list of choices already saves it (1); tick boxes that decide something and do not say what (2); the code boxes at sign-in (3); secrets that appear once, in silence (4).

**How I proved it.**
- "Test": a scratch test in jsdom with the real component showed it (35 tests, all passed, all deleted).
- "Browser check": a small page in Chromium on Linux. jsdom keeps the focus on a button that is switched off, a browser does not, so I checked this separately. Result: when a button is switched off or taken away, Chromium drops the focus, but the next Tab goes on at the next control. When a whole list is replaced, the next Tab starts at its first control. When a window closes and the button that opened it is gone, the next Tab starts at the top of the page. The order of the findings follows this.
- "By code": read from the click to the result, not run.
- A reviewer tried to refute each finding from the code. None fell as a whole; in 14 of them single places or sentences did not hold, and these are taken out or corrected.
- No real screen reader was used, and no Firefox or Safari.

## What I looked at

The number in the last column is the finding below. "Nothing found" means: in the files that I read.

### Security

| Page or screen | Good | Not good |
|---|---|---|
| /security | Content stays during a refresh; a failed read is an alert; bars have a name and a value | 22, 25 (Refresh) |
| /security/antivirus, encryption, firewall, password-policy, admin-audit | States in words; shared device lists; tiles are links or buttons; drawers give the focus back | 25 (Refresh) |
| /security/user-risk | People are buttons that say which one is open | 25 (Refresh) |
| /security/recommendations | Filters have names; the organization stands beside each button | 25 (pager) |
| /security/score | Real table, each part is a link | 25 (Refresh) |
| /security/trends | Period buttons say what is pressed | 13 (one group of buttons), 25 |
| /security/scans: Scans | Refresh and pager keep the focus: the example for the others | 13 (tabs) |
| /security/scans: Threats | A threat opens with a real button; the full path opens on focus | 2 |
| /security/scans: one threat | Action buttons keep the focus; copy button has a name | 20 |
| /security/scans: Sweeps | Progress has name and value; errors tied to fields | left-out list |
| /security/detection-rules (list, editor) | Full tab pattern; the rule window asks before it drops text | 18 (Test) |
| /security/edr | Boxes name the threat; tabs are the shared pattern | 23 |
| /incidents | Filter has a name; severity and status in words | 5, 25 (pager) |
| /incidents/[id] | Focus goes to the heading after an action; refusals are alerts; typed text stays | nothing big found |
| /pam: Overview, Requests | Full tab pattern; the live refresh keeps the rows; approve and deny say what is pressed | 23, 25 |
| /pam: Rules | The switch has the name of the rule | 1, 2, 18, 24 |
| /pam: Signer groups | The question names the group | 24 |
| /pam: Audit | Filters have labels | 25 (pager) |
| /dns-security: Overview | Shared read states | nothing found |
| /dns-security: Integrations | Windows ask before they drop text; the background refresh keeps the table | 20, 23 |
| /dns-security: Policies, Events | Buttons name the domain; problems are alerts | nothing big found |

### Backup, cloud backup, integrations

| Page or screen | Good | Not good |
|---|---|---|
| /backup: tab strip, Overview, Health, Verification, SLA | Shared tabs with panels; after an action the focus goes to the heading or the filters (read in part) | nothing found in the parts read |
| /backup: Snapshots | Search and filters have labels | 13 |
| /backup: Restore, Restore as VM | The first wizard says which step is open; questions name the device | 13 |
| /backup: Hyper-V, SQL Server, profiles | Questions name the machine | 15 |
| /c2c | Lists stay while they are read; errors are alerts; the scopes of a connection are labelled | 13 (wizard) |
| /integrations: frame | The open section is marked; a labelled list on small screens | nothing found |
| /integrations: Huntress, SentinelOne | Name and account are labelled | 1, 15 |
| /integrations: Pax8, Payments, UniFi mapping | Mapping tables sort and have heads | 15 |
| /integrations#webhooks | Shared windows | 15 |

### Money

| Page or screen | Good | Not good |
|---|---|---|
| /billing/invoices, /billing/quotes | Shared list, rows with a label, count of marked rows announced | nothing big found |
| /billing/invoices/[id] draft | Quantity and price are named after the item; "Saved" is announced | 8, 9, 11 |
| /billing/invoices/[id] issued | Payment errors are alerts; "Reverse payment" has the amount in its name | 10 |
| /billing/quotes/[id] editor | Sections can be moved and jumped by keyboard; the quick row takes the focus back: the example | 8, 10, 11, 18 |
| /billing/quotes/[id] detail and send | A blocked Send says why; the countdown is announced once | 10 |
| /billing/autopay | Result announced; boxes named after the customer | left-out list |
| /settings/billing (six tabs) | Every field has a label and a tied error | 20 |
| /settings/catalog | Named groups; buttons in rows name the item | 15, 20 |
| /contracts | Shared list (searched, not read through) | nothing found in the parts read |
| /contracts/[id], editor | Cancel of a line gives the focus back; a refresh keeps the page | 8, 9 |
| /contracts/[id], detail | Progress named; overlap notice is an alert | nothing big found |
| /agreements/templates, /agreements/templates/[id] | Labels tied; page stays on reload | nothing big found |
| /agreements/signed and Send agreement | What is missing is tied to the blocked button | 10 |

### Reports, audit, AI

| Page or screen | Good | Not good |
|---|---|---|
| /reports (saved, recent runs) | Row menus carry the name; refused action stays in the menu with its reason | 2, 18 |
| /reports/templates | Windows ask before options are lost | left-out list |
| /reports/new, /reports/[id]/edit, /reports/series/[id] | Form error is an alert; the reason of a blocked Save is tied | 15 (recipients) |
| /reports/adhoc | Back link has a name | 13, 18 |
| /analytics (three tabs) | Shared tabs with panels; dates labelled | 20 (storage) |
| /audit | Row buttons say open or closed; shared drawer | 18 |
| /ai-risk, all tabs | Shared read states; filters say what is pressed | 4, 13 |
| /ai-agents/impact | Ranges grouped; weights labelled with their unit | nothing big found |
| /ai-agents/fleet-design | A run is a status, a failed run an alert | 2, 18 |
| /ai-agents/fix-memory | Shared tabs; labelled filters | 23 |
| /ai-agents/runs, /ai-agents/runs/[id] | Rows are links; Stop asks first | 23 |
| /ai-for-office (all tabs) | Limit fields: error tied, announced and focused | 2, 13 |
| /ai-script-proposals/[id] | The script is a named area that takes the focus | nothing found |

### Settings

| Page or screen | Good | Not good |
|---|---|---|
| /settings, /settings/ai, /settings/plan | Links with text; state in words | nothing big found |
| /settings/partner, all sections except the three named below | Labels, tied errors, a status line that leads to the field: the example | 17 (known guests, sending domains), 23 (DNS records) |
| /settings/organizations/[id]: General, Ticketing, Audit retention, Billing, Domains | Reset buttons have names; silent reload | left-out list |
| /settings/organizations/[id]: Branding | Colour pickers have names | 5 |
| /settings/organizations/[id]: Security, Notifications, Event logs, Approval security | Headings | 14 |
| /settings/organizations/[id]: AI | Data policy in a group with a legend | 1, 14, 20 |
| /settings/organizations/[id]: Remote access | Sites say open or closed | 14, 20 |
| /settings/organizations/[id]: Portal, Pax8 | Named user actions; the quantity is named after the product | 19 |
| /settings/ticketing: Statuses, Categories, Priorities | Move buttons carry the name; a wrong time is announced | 14, 20 |
| /settings/ticketing: Routing | Drawer with labels; list stays: the example | 18 |
| /settings/ticketing: Forms, Templates | Labels | 19 |
| /settings/ticketing: Email | Choices in a group with a legend | 1, 20 |
| /settings/ticketing: Time tracking | Labels | 17, 20 |
| /settings/deliverable-templates, /settings/roles | Labels; each permission box names resource and action | nothing big found |
| /settings/flow-limits | Labels | 17 |
| /settings/users | After a removal the focus goes to the heading: the example | 17 |
| /settings/profile | E-mail state is a status; theme buttons say what is pressed | 3, 17 |
| /settings/sso | The result of a test is a status | 17, 23, 24 |
| /settings/access-reviews | Boxes name the person; an error stays and is an alert | 16 |
| /settings/api-keys | A new key opens in a window | 17 |
| /settings/partner-service-principals | Focus after each action, tied errors: the example | nothing big found |
| /settings/connected-apps | "+N" has a name and a state | 23 |
| /settings/enrollment-keys | Create form: help and errors tied | 4 |
| /settings/variables | The number of uses in the question is live | 17 |
| /settings/custom-fields | Main fields labelled | 13, 15 |
| /settings/office-addin-bindings | The question names the person | 23, 24 |
| /settings/ai-agents | "Mode" can be used fully with the arrow keys | 2, 17, 19 |
| /settings/ai-usage, /settings/ai-script-authoring, /settings/wisp-memory | Labels; errors are alerts; shared tabs | left-out list |
| /settings/tool-sources, /settings/tool-sources/[id] | Boxes name the tool | 1, 23 |
| Other addresses under /settings (filters, security, organization, sites, alert-templates, webhooks, most of integrations, system/deprecations, ticket-checklist-templates) | They only lead to another page | not pages of their own |

### Sign-in, account

| Page or screen | Good | Not good |
|---|---|---|
| /login, /login/[slug], /auth | Labels tied; recovery code has a real label | 3, 6, 7, 22 |
| /forgot-password, /reset-password, /accept-invite | Errors tied and announced: the example | 5, 6, 22 |
| /register-partner | The password error is tied | 5, 6, 22 |
| /auth/verify-email, /auth/mfa/setup, /auth/connect-sso | Set-up key is text with a named copy button | 3, 6, 13, 22 |
| /setup | The account step ties its field error | 6, 13, 19, 22 |
| /oauth/consent | The customer list has a label; warnings are text | 6, 22 |
| Idle warning, "Too many requests" | Named window, countdown as text | 21 |
| /account/devices, /account/connected-apps | The open page is marked; questions keep the focus | 23, 24 |
| /account/delete | Labels, tied error | 6 |
| /account/test-approval, /account/inactive | Result is a status | only 22 |

### Admin

| Page or screen | Good | Not good |
|---|---|---|
| /admin/account-deletion-requests (list, one request) | Shared list and record page; row action names the person | nothing big found |
| /admin/ai-kill-switch | Focus noted before the question | nothing big found |
| /admin/ai-models | Fields labelled, shared drawer | 19 |
| /admin/connected-apps, /admin/users/[id]/devices | Focus kept after Block | 23 |
| /admin/llm-provider-catalog | Focus kept after Delist and Verify | 18 |
| /admin/monitor-conversion, /admin/patch-advisories, /admin/third-party-catalog | Shared list; named rows; focus stays | nothing found |
| /admin/preview-features | Each switch is named after its feature | 21 |
| /admin/quarantined | Shared device list and question | see "Not proven" |
| /admin/sending-domains | After an action the focus goes to the status or the title: the example | nothing found |
| /admin/system (Health, Connections, Deprecations) | Shared tabs; errors are alerts | 18 |
| /admin/trust-queue, /admin/trust/act, /admin/wisp | Open rows say so and name the partner | left-out list |

## Findings, the worst for a person's day first

Paths start at `apps/web/src/components/`, and `layouts/` at `apps/web/src/`. None of the findings needs the API, unless it says so.

### 1. Looking through the choices already changes them

- **Where:** /pam Rules (default verdict); /settings/ticketing Email (unknown senders); organization settings, AI (device file reads); /integrations Huntress and SentinelOne (organization mapping); /settings/tool-sources/[id] (risk tier); second sign-in step (verification method)
- **The person:** The person reaches a list or a group of choices and presses an arrow key to hear what there is. Each step is saved at once: "Auto-deny" for every request without a rule, "Drop silently" for mail from unknown senders, a customer mapping, a text message that is sent. They expect to look first and then confirm.
- **Proof:** Browser check (Chromium on Linux): an arrow key on a closed select and on a radio group fires `change` at each step, and Arrow Up on the first radio wraps to the last one. Tests: a change of the PAM verdict, of "Unknown senders", of a Huntress mapping and of a tool's tier sends the request at once and asks nothing. Places: `pam/PamRulesTab.tsx:313`, `settings/InboundEmailCard.tsx:295`, `settings/OrgAiDataPolicyCard.tsx:192`, `integrations/HuntressIntegration.tsx:1234`, `integrations/SecurityIntegration.tsx:897`, `toolSources/DiscoveredToolsTable.tsx:173`, `auth/MFAVerifyForm.tsx:157`. On macOS the arrow opens the list of a select instead; the radio groups behave the same there.
- **What fixes it:** A draft with a Save button, as the same AI setting at partner level has (`settings/PartnerAiDataPolicyCard.tsx:61`); for a mapping table, save when the list is left. For the code by text message: take out the sending on its own (`auth/MFAVerifyForm.tsx:68`), the "Send code" button is already there. That a mapping asks no question is finding 1 of the settings report; the arrow keys are new.
- **Files to change:** `pam/PamRulesTab.tsx`, `settings/InboundEmailCard.tsx`, `settings/OrgAiDataPolicyCard.tsx`, `integrations/HuntressIntegration.tsx`, `integrations/SecurityIntegration.tsx`, `toolSources/DiscoveredToolsTable.tsx`, `auth/MFAVerifyForm.tsx`
- **Size:** M, only the client

### 2. Tick boxes and choices that decide something do not say what

- **Where:** /security/scans Threats; /pam rule window; new AI agent, "What it does"; /ai-agents/fleet-design, Apply; /reports, combine copies; /ai-for-office policy, own rules
- **The person:** The person hears "check box, not checked" and nothing more, or the same sentence for every row. The box may choose the file to quarantine, give an AI agent a whole capability, or turn one condition of a rule around. They expect the name of the threat, the capability, the condition.
- **Proof:** Tests: the threat boxes ("select all" too) and the capability box have no name at all; the rule window has at least six boxes whose whole text is "Negate (does not match)"; two policies give two boxes "Accept displacement". Places: `security/ThreatList.tsx:210` and `:365`, `settings/aiAgents/CapabilityPicker.tsx:509`, `pam/PamRuleModal.tsx:1038`, `fleetDesign/ApplyDrawer.tsx:311`, `reports/series/CombineDialog.tsx:244` (radios per address, no group), `clientAi/PolicyEditor.tsx:899` (action list without a name).
- **What fixes it:** `aria-label` with the object, as in `security/edr/EdrFindingList.tsx:80`; a `fieldset` with a legend where there are two radios per item, as the same combine window has for its target (`CombineDialog.tsx:203`).
- **Files to change:** `security/ThreatList.tsx`, `settings/aiAgents/CapabilityPicker.tsx`, `pam/PamRuleModal.tsx`, `fleetDesign/ApplyDrawer.tsx`, `reports/series/CombineDialog.tsx`, `clientAi/PolicyEditor.tsx`
- **Size:** M, only the client

### 3. The six boxes for the sign-in code have no name, and a wrong code is not said

- **Where:** /login, /auth/connect-sso, /auth/mfa/setup, /settings/profile (switch on, switch off)
- **The person:** After the password the person lands in a text box that says nothing about a code. They type, press Enter, and if the code is wrong they hear nothing. They expect "Verification code, digit 1 of 6", and then "wrong code".
- **Proof:** Test: all six boxes have no name; the error text is there but no alert; while the code is checked, the box with the focus is disabled. Places: `auth/MFAVerifyForm.tsx:259-277`, error `:312`; `auth/MFASetupForm.tsx:186-204`, `:212`; `settings/MFASettings.tsx:624-668`, `:673`.
- **What fixes it:** One named field, as the recovery code has (`auth/MFAVerifyForm.tsx:240`), or a named group with a number per box; `role="alert"`; `readOnly` while checking, and the focus back to the first box after an error.
- **Files to change:** `auth/MFAVerifyForm.tsx`, `auth/MFASetupForm.tsx`, `settings/MFASettings.tsx`
- **Size:** S, only the client

### 4. A secret that is shown once appears without a word

- **Where:** /ai-risk Approvals (temporary password); /settings/enrollment-keys (new or rotated key)
- **The person:** The person presses "Reveal temporary password", or rotates a key. The secret appears, with the warning that it will not be shown again, but nothing is said and the focus is not there. On /ai-risk, closing the row throws the password away for good, for a person with a mouse too; the new key stays until it is dismissed. They expect to be taken to the secret.
- **Proof:** Tests: after Reveal the focus is on the page body and the password is in no live region; after closing and opening the row it is gone. After Rotate, the box with the new key has no role and no focus, and no toast comes. Places: `ai-risk/ApprovalHistoryFeed.tsx:247`, `:347`, `:420`; `settings/EnrollmentKeyManager.tsx:392`, `:518`. The server gives the password once: `apps/api/src/routes/actionIntents.ts:142`.
- **What fixes it:** A window with the secret and a Done button, as `settings/PartnerServicePrincipalsPage.tsx:422` has; keep the revealed password in the list, not in the open row.
- **Files to change:** `ai-risk/ApprovalHistoryFeed.tsx`, `settings/EnrollmentKeyManager.tsx`
- **Size:** S, only the client

### 5. Three things that only a mouse can do

- **Where:** /incidents (open a tracked incident); organization settings, Branding (upload the logo); /reset-password, /accept-invite, /register-partner (show the password)
- **The person:** In the incident list Tab goes only to the device; the incident itself opens on a click on the row. On Branding, Tab passes from "Remove" to the next field and never stops on "Upload". On the password pages it passes the eye button.
- **Proof:** Tests: a tracked incident without a device has no link, button or Tab stop in its row, Enter does nothing, a click opens it; the logo field has the class `hidden` inside a label that takes no focus. Places: `incidents/IncidentsPage.tsx:226-233`; `settings/OrgBrandingEditor.tsx:383`; `auth/PasswordInput.tsx:32` (`tabIndex={-1}`). The security report (F4) says that the incident title is no link; that the keyboard is shut out is new.
- **What fixes it:** `EntityLink` in the title cell (`shared/EntityLink.tsx`, used in `security/RowDevice.tsx:36`); `shared/form/FileField.tsx` or the label of `settings/PartnerBrandingTab.tsx:213`; take the `tabIndex` away.
- **Files to change:** `incidents/IncidentsPage.tsx`, `settings/OrgBrandingEditor.tsx`, `auth/PasswordInput.tsx`
- **Size:** S, only the client

### 6. Sign-in and sign-up: the answer is only on the screen

- **Where:** /login, /register-partner, /forgot-password, /reset-password, /auth/verify-email, /auth/mfa/setup, /setup, /oauth/consent, /account/delete
- **The person:** The person presses Enter with a wrong password and hears nothing: red text appears above the button. On success "Check your email" replaces the whole form, in silence too. When a field is wrong, they are put into it, but do not hear why. They expect to hear the error or the result.
- **Proof:** By code: refusals of the server are plain text without a role (`auth/LoginForm.tsx:143`, `auth/PartnerRegisterForm.tsx:286`, `setup/AccountSetupStep.tsx:260`, `oauth/ConsentForm.tsx:275`, `auth/ForcedMfaSetupPage.tsx:294`). The reason of a wrong field is not tied to it (`auth/LoginForm.tsx:113`, `:137`; `auth/PartnerRegisterForm.tsx:161`, except for the two password fields). Results take the place of the form without a role and without focus (`auth/ForgotPasswordPage.tsx:33`, `auth/PartnerRegisterPage.tsx:152`, `auth/ResetPasswordPage.tsx:92`, `auth/VerifyEmailPage.tsx:195`, `:213`, `auth/ForcedMfaSetupPage.tsx:339`, `account/AccountDeletionPage.tsx:296`).
- **What fixes it:** Errors as in `auth/ForgotPasswordForm.tsx:74`. One small result card whose heading takes the focus (`admin/SendingDomainsAdmin.tsx:193` does that with the title of the page).
- **Files to change:** `auth/LoginForm.tsx`, `auth/PartnerRegisterForm.tsx`, `auth/PartnerRegisterPage.tsx`, `auth/ForgotPasswordPage.tsx`, `auth/ResetPasswordPage.tsx`, `auth/VerifyEmailPage.tsx`, `auth/ForcedMfaSetupPage.tsx`, `setup/AccountSetupStep.tsx`, `oauth/ConsentForm.tsx`, `account/AccountDeletionPage.tsx`
- **Size:** M, only the client

### 7. The sign-in page takes the password field away while the person types in it

- **Where:** /login, /login/[slug], /auth, for a customer with single sign-on
- **The person:** The person types the address, tabs to the password and starts typing. Then the answer about single sign-on arrives: the field and the button vanish, and the keys go nowhere. They expect to hear that this address signs in elsewhere, and where to go on.
- **Proof:** Test: with a late answer, the password field that has the focus is removed, the focus is on the page body and there is no status text. Places: `auth/LoginForm.tsx:106`, `:118`, `:152`; `auth/LoginPage.tsx:401`.
- **What fixes it:** Keep the password field while the focus is in it, or move the focus to a text above the button, never to the button itself: the next Enter or Space of a typing person would press it. A status line that is always mounted.
- **Files to change:** `auth/LoginForm.tsx`, `auth/LoginPage.tsx`
- **Size:** S, only the client

### 8. Searching the catalog: the marked product is never read out, and Enter takes it

- **Where:** Quote, invoice and contract editors, and parts of a ticket: "Search catalog"
- **The person:** The person types, presses Arrow Down and Enter. Only a colour shows which product is marked, so they take a product without hearing which. In a quote it goes on the document at once (`billing/quotes/QuoteBlockCard.tsx:827`); the invoice and the contract show the pick first. Tab leaves the list open on the screen.
- **Proof:** Test: after Arrow Down the field has no `aria-activedescendant` and only its sample text as a name; after leaving the field the list is still there; Enter takes the marked item. Place: `catalog/CatalogItemPicker.tsx:185-202`.
- **What fixes it:** As `billing/shared/OrgCombobox.tsx:205-262`; close the list when the field is left.
- **Files to change:** `catalog/CatalogItemPicker.tsx`
- **Size:** S, only the client

### 9. Invoice and contract lines: the place is lost at each line

- **Where:** /billing/invoices/[id] (draft), /contracts/[id]
- **The person:** Picking a product, "Add" and "Remove" each take away or switch off the control just used. A toast says that the line was added, but the person has to find the next field again, two times per line. They expect to go on with the quantity, and then with the next product.
- **Proof:** Test (invoice): after Enter on a product, and after "Remove" on a line, the focus is on the page body. By code the same in `contracts/ContractEditor.tsx:2021`, `:2068`; after "Save line" too (`saveLine`), while Cancel gives the focus back (`:1577`). Places in the invoice: `billing/InvoiceEditor.tsx:411`, `:492`, `:808`, `:817`. In both files every "Remove" has the same name.
- **What fixes it:** The quick row of the quote puts the focus back (`billing/quotes/QuoteLineRows.tsx:485`); `contracts/ContractEditor.tsx:366` has the effect that returns it.
- **Files to change:** `billing/InvoiceEditor.tsx`, `contracts/ContractEditor.tsx`
- **Size:** M, only the client

### 10. Sending and pricing: a refusal without a reason, and Undo that must be searched for

- **Where:** Send quote, Send invoice, Send agreement; prices and quantities in the quote editor
- **The person:** With a bad address in Cc, Send moves the person to "To", although that address is right, and gives no reason. A refused quantity stays on the line with an error that is not read out. After Send on a quote, the 30 seconds for Undo start; that is announced, but the button under the focus is replaced and "Undo send" must be searched for.
- **Proof:** Tests: a bad Cc leaves the focus on "To", without a description on either field and without an alert; when sending is scheduled, the focus is not on "Undo send". Places: `billing/InvoiceSendComposer.tsx:246`, `:375`; `billing/quotes/QuoteActions.tsx:644`, `:1005`, `:1052`, `:1494`; `agreements/SendAgreementDialog.tsx:338`, `:585`; `billing/quotes/QuoteLineRows.tsx:598` (no tie, no role); tied to the field but not announced: `billing/quotes/QuoteLineRows.tsx:1517`, `billing/quotes/QuoteBlockCard.tsx:923`, `billing/quotes/QuoteEditor.tsx:3178` (the deposit).
- **What fixes it:** Focus the field that is wrong and tie the reason to it, as `billing/BillingDefaultsTab.tsx:66` ties it for the tax rate; `role="alert"` as in `billing/quotes/DistributorLookup.tsx:369`; focus "Undo send" when it takes the place of Send.
- **Files to change:** `billing/InvoiceSendComposer.tsx`, `billing/quotes/QuoteActions.tsx`, `agreements/SendAgreementDialog.tsx`, `billing/quotes/QuoteLineRows.tsx`, `billing/quotes/QuoteBlockCard.tsx`, `billing/quotes/QuoteEditor.tsx`
- **Size:** M, only the client

### 11. Shared part: the message with "Undo" goes away after a few seconds, also while the person is on it

- **Where:** `shared/Toast`. Reaches every page with an action in a toast: lines of quotes and invoices, alerts, scripts, devices, AI agents, EDR
- **The person:** "Line removed. Undo" stands at the very end of the page. Even when the person gets there in time, the message vanishes under the focus. They expect it to stay while they are on it.
- **Proof:** Test: with the focus on "Undo", the message goes after its time (5 seconds where the caller gives none) and the focus is on the page body. Quotes and invoices give 6 seconds. Place: `shared/Toast.tsx:134-141`; the container is at the end of `layouts/DashboardLayout.astro`. Callers: `billing/quotes/QuoteEditor.tsx:1952`, `billing/InvoiceEditor.tsx:505`; each has its own clock that deletes the line (`billing/InvoiceEditor.tsx:497`).
- **What fixes it:** Stop the clock while the focus or the pointer is on a toast, and give a toast with an action a longer time. The clock of the caller that deletes must wait with it, or Undo comes too late: so the toast must tell its caller. There is no example in the repo.
- **Files to change:** `shared/Toast.tsx`, `billing/InvoiceEditor.tsx`, `billing/quotes/QuoteEditor.tsx`
- **Size:** M, only the client

### 12. Shared part: a question is read without what it says

- **Where:** `shared/ConfirmDialog`, about 330 places in the whole app
- **The person:** The person hears the title and "Cancel, button". The sentence below the title, for example that installers stop working or that a fee is due, is not read. They expect the whole question.
- **Proof:** Test: the window has a name but no `aria-describedby`, and "Cancel", which gets the focus in most of them, has none either. Place: `shared/ConfirmDialog.tsx:167-185`.
- **What fixes it:** `aria-describedby` from the window to the message, with an id from `useId`. One change reaches all.
- **Files to change:** `shared/ConfirmDialog.tsx`, `shared/Dialog.tsx`
- **Size:** S, only the client

### 13. What is chosen or open is shown by colour or an arrow only

- **Where:** /backup Restore (kind, destination) and Restore as VM (steps, backup); Snapshots (folders); /c2c new connection; /security/scans, /security/trends; /ai-risk, /ai-for-office (tabs); /reports/adhoc; /settings/custom-fields (type); /setup; the "More" menu of the shared tabs
- **The person:** The person presses "Full restore" or a backup in a list, and nothing says that it is now chosen. Going back over the buttons, all sound alike: what is picked can be read only from other text or a later step.
- **Proof:** Tests: the chosen kind of restore has the colour and none of `aria-pressed`, `aria-checked`, `aria-selected`, `aria-current`; the same for a chosen backup in the VM wizard, whose steps have no `aria-current` either. Places: `backup/RestoreWizard.tsx:825`, `:976`; `backup/VMRestoreWizard.tsx:681`, `:746`; `backup/SnapshotBrowser.tsx:710` (arrow without name or state); `c2c/C2CConnectionWizard.tsx:318`; `security/SecurityScansPage.tsx:86`; `security/SecurityScanManager.tsx:225`; `security/TrendsPage.tsx:264`; `ai-risk/AiRiskDashboard.tsx:411`, `:453`; `clientAi/AiForOfficePage.tsx:134`; `reports/ReportPreview.tsx:221`; `settings/CustomFieldsPage.tsx:710`; `setup/EnrollDeviceStep.tsx:286`; `auth/ForcedMfaSetupPage.tsx:261`; `shared/OverflowTabs.tsx:554` (test: the open tab inside the "More" menu; the closed menu does show its name).
- **What fixes it:** Tabs: `shared/OverflowTabs` with panels, as `pam/PamPage.tsx:183`. Choices: `aria-pressed` in a named group, as `settings/ThemingSettings.tsx:206`. Steps: `aria-current="step"`, as `backup/RestoreWizard.tsx:785`.
- **Files to change:** `backup/RestoreWizard.tsx`, `backup/VMRestoreWizard.tsx`, `backup/SnapshotBrowser.tsx`, `c2c/C2CConnectionWizard.tsx`, `security/SecurityScansPage.tsx`, `security/SecurityScanManager.tsx`, `security/TrendsPage.tsx`, `ai-risk/AiRiskDashboard.tsx`, `clientAi/AiForOfficePage.tsx`, `reports/ReportPreview.tsx`, `settings/CustomFieldsPage.tsx`, `setup/EnrollDeviceStep.tsx`, `auth/ForcedMfaSetupPage.tsx`, `shared/OverflowTabs.tsx`
- **Size:** M, only the client

### 14. Organization settings: fields without their label

- **Where:** /settings/organizations/[id]: Security, Notifications, Event logs, Approval security, AI features, Remote access; /settings/ticketing Priorities
- **The person:** On Security four number fields have only the name "Not set", from their placeholder. On Notifications the grid of alert kinds and channels is a row of nameless boxes. On Remote access the edit fields and the icons of a rule do not say which rule. They expect the label that stands beside the field.
- **Proof:** Tests: the fields of Security (four numbers, two lists, a text area) have no label tied to them and no `aria-label`; at least 12 boxes of the grid have no name. Places: `settings/OrgSecuritySettings.tsx:157`, `:367`; `settings/OrgNotificationSettings.tsx:158`, `:379`; `settings/OrgEventLogSettings.tsx:259`; `settings/OrgApprovalSecurityTab.tsx:192`; `settings/OrgMlFeaturesCard.tsx:150`; `settings/OrgRemoteAccessSettings.tsx:327`, `:380`, `:413`; `settings/TicketPrioritiesTab.tsx:188` (here the sample text is the priority itself, so only "label" is missing).
- **What fixes it:** The partner pages do it right: `settings/PartnerSecurityTab.tsx:125`, `settings/PartnerNotificationsTab.tsx:41`; for a grid `settings/OrgTicketSettingsEditor.tsx:436`.
- **Files to change:** `settings/OrgSecuritySettings.tsx`, `settings/OrgNotificationSettings.tsx`, `settings/OrgEventLogSettings.tsx`, `settings/OrgApprovalSecurityTab.tsx`, `settings/OrgMlFeaturesCard.tsx`, `settings/OrgRemoteAccessSettings.tsx`, `settings/TicketPrioritiesTab.tsx`
- **Size:** M, only the client

### 15. Integrations, backup and price pages: fields without their label

- **Where:** /integrations Pax8, SentinelOne, Huntress (mapping), Payments, UniFi; webhook headers; /backup Hyper-V and SQL Server; /settings/catalog item; /settings/custom-fields choices; report recipients
- **The person:** The person hears the sample text in place of the label, for example "https://your-tenant.sentinelone.net", or only the present value, "Not mapped", without the customer it belongs to. The bin beside a webhook header says nothing at all.
- **Proof:** Test: the Huntress mapping list has no name. By code: `integrations/Pax8Integration.tsx:713-817`; `integrations/SecurityIntegration.tsx:620-655`; `integrations/StripePaymentsIntegration.tsx:392`; `integrations/unifi/SiteMappingCard.tsx:180`, `:373`; `webhooks/WebhookForm.tsx:498`; `backup/HypervDashboard.tsx:353`; `backup/MssqlDashboard.tsx:471` (both only on the empty page with several hosts); `backup/BackupProfileEditor.tsx:509`; `settings/CatalogItemEditorDrawer.tsx:1133`, `:1235`; `settings/CustomFieldsPage.tsx:742`, `:760`; `reports/ReportBuilder.tsx:1094`; `reports/series/SeriesRecipientsSection.tsx:158`.
- **What fixes it:** `htmlFor` and `id`, or `aria-label` with the row. Huntress has both right for its own name field; the SentinelOne mapping names its lists (`integrations/SecurityIntegration.tsx:905`).
- **Files to change:** `integrations/Pax8Integration.tsx`, `integrations/SecurityIntegration.tsx`, `integrations/HuntressIntegration.tsx`, `integrations/StripePaymentsIntegration.tsx`, `integrations/unifi/SiteMappingCard.tsx`, `webhooks/WebhookForm.tsx`, `backup/HypervDashboard.tsx`, `backup/MssqlDashboard.tsx`, `backup/BackupProfileEditor.tsx`, `settings/CatalogItemEditorDrawer.tsx`, `settings/CustomFieldsPage.tsx`, `reports/ReportBuilder.tsx`, `reports/series/SeriesRecipientsSection.tsx`
- **Size:** M, only the client

### 16. Access review: after each decision the person starts again at the top of the window

- **Where:** /settings/access-reviews, a review
- **The person:** They approve the 20th person. The focus jumps to the window itself, and nothing says that the decision was saved. To reach person 21 they pass all the others again, or come from the end with Shift and Tab. The buttons say "Approve" and "Revoke" without the name.
- **Proof:** Test: after "Approve" on the last of three people the focus is on the window and stays there; no toast, and no live text says that it was approved. Places: `settings/AccessReviewPage.tsx:549-579`, `:1143-1167`; the window catches the focus in `shared/overlayFocus.ts:107`.
- **What fixes it:** `aria-disabled` with an early return, as `settings/MoveUserToOrgDialog.tsx:542`; the name in the button, as the box of the row has it (`AccessReviewPage.tsx:1049`); one status line.
- **Files to change:** `settings/AccessReviewPage.tsx`
- **Size:** S, only the client

### 17. Save refuses and says nothing

- **Where:** /settings/api-keys, variables, users, sso, profile (password); new AI agent; /settings/ticketing time tracking; /settings/partner known guests and sending domains; /settings/flow-limits
- **The person:** Something is missing, the person presses Save, and a red line appears. On most of these pages the focus stays on the button and nothing is read: they believe that it was saved. On invite, single sign-on and password they are put into the wrong field, without the reason.
- **Proof:** Tests: an empty new API key shows "Name is required" with no alert and no `aria-invalid`; "Next" in a new AI agent without a name shows the list of problems with no alert, the focus stays on "Next". By code the same in `settings/TenantVariablesPage.tsx:569`, `settings/OrgAccessFields.tsx:71`, `settings/TimeTrackingSettingsCard.tsx:342`, `settings/KnownGuestsSettings.tsx:165`, `settings/sendingDomains/SenderIdentitiesForm.tsx:186`. Focus goes to the field but the reason is not tied: `settings/UserInviteForm.tsx:170`, `settings/SsoProviderForm.tsx:412`, `settings/ChangePasswordForm.tsx:153`. In `settings/FlowLimitsSettings.tsx:268` the field is marked as wrong and Save is off, and the reason is not tied.
- **What fixes it:** `aria-invalid`, `aria-describedby` and `role="alert"`, as `settings/PartnerServicePrincipalsPage.tsx:506` and `settings/TicketPrioritiesTab.tsx:203` do.
- **Files to change:** `settings/ApiKeyForm.tsx`, `settings/aiAgents/AgentCreateFlow.tsx`, `settings/TenantVariablesPage.tsx`, `settings/OrgAccessFields.tsx`, `settings/UserInviteForm.tsx`, `settings/SsoProviderForm.tsx`, `settings/ChangePasswordForm.tsx`, `settings/TimeTrackingSettingsCard.tsx`, `settings/KnownGuestsSettings.tsx`, `settings/sendingDomains/SenderIdentitiesForm.tsx`, `settings/FlowLimitsSettings.tsx`
- **Size:** M, only the client

### 18. The result of an action appears and is not announced

- **Where:** /ai-agents/fleet-design Apply; /pam "Preview matches"; /security/detection-rules Test; /settings/ticketing "Run test"; /admin/llm-provider-catalog verification; /admin/system "Check now"; /reports failed download; /reports/adhoc; supplier searches; /audit filters
- **The person:** The person presses "Confirm" and the window changes, but they do not hear that only a part of the design was applied. In the provider catalog the whole result is in words, but which step failed is only a red cross. They expect the result to be read.
- **Proof:** Test: a partial Apply is in no alert, status or live region. By code: `fleetDesign/ApplyDrawer.tsx:147` (no success message), `:214-234`; `pam/PamRuleModal.tsx:880`; `security/detectionRules/RuleTestPanel.tsx:218`; `settings/TicketRoutingTestPanel.tsx:214`; `admin/LlmProviderCatalog.tsx:991`, `:1009`; `admin/system/ConnectionsTab.tsx:161`; `reports/ReportsList.tsx:853`; `reports/ReportPreview.tsx:125`; `billing/quotes/DistributorLookup.tsx:275`; `:279`; `billing/quotes/Pax8ProductLookup.tsx:160` (only the error and the found products); `audit/AuditLogViewer.tsx:304` (loading is announced only for an empty list, `:733`, the new result never).
- **What fixes it:** A `role="status"` that is mounted before the text comes, as `settings/orgDomains/DomainVerificationPanel.tsx:299`; `role="alert"` for a partial or failed result; the words "passed" and "failed" per step.
- **Files to change:** `fleetDesign/ApplyDrawer.tsx`, `pam/PamRuleModal.tsx`, `security/detectionRules/RuleTestPanel.tsx`, `settings/TicketRoutingTestPanel.tsx`, `admin/LlmProviderCatalog.tsx`, `admin/system/ConnectionsTab.tsx`, `reports/ReportsList.tsx`, `reports/ReportPreview.tsx`, `billing/quotes/DistributorLookup.tsx`, `billing/quotes/Pax8ProductLookup.tsx`, `audit/AuditLogViewer.tsx`
- **Size:** M, only the client

### 19. A form or a question opens somewhere else on the page, unnoticed

- **Where:** /settings/ticketing Forms and canned responses; organization settings, Portal (invite) and Pax8 (cancel a subscription); new AI agent; /setup steps; /admin/ai-models price question
- **The person:** They press "Edit" and the form opens above the list; Tab goes on downwards, away from it. For a portal invitation it is the other way round: the button is at the top, the form below the whole list. They press "Cancel" on a subscription and the question with the fee appears above, unread; it seems as if the button did nothing.
- **Proof:** Test: after "Edit" on a canned response the focus is still on "Edit", and the form stands before it in the page. By code: `settings/CannedResponsesCard.tsx:114`; `settings/TicketFormsCard.tsx:267`, `:472`; `settings/OrgPortalUsersEditor.tsx:463`, `:512`; `organizations/Pax8OrgTab.tsx:294`; `settings/aiAgents/AgentCreateFlow.tsx:159`; `setup/SetupWizard.tsx:172`; `admin/AiModels.tsx:245`, `:576` (the question has a role but never gets the focus).
- **What fixes it:** The shared `Drawer`, as `settings/TicketRoutingRuleDrawer.tsx`; `ConfirmDialog` for the two questions; for steps, focus the heading of the new step.
- **Files to change:** `settings/CannedResponsesCard.tsx`, `settings/TicketFormsCard.tsx`, `settings/OrgPortalUsersEditor.tsx`, `organizations/Pax8OrgTab.tsx`, `settings/aiAgents/AgentCreateFlow.tsx`, `setup/SetupWizard.tsx`, `admin/AiModels.tsx`
- **Size:** M, only the client

### 20. After each change the whole list or form is taken away and built again

- **Where:** /settings/ticketing statuses, categories, priorities, work types, mailboxes; organization AI budget and Remote access; /settings/billing, Rates, catalog defaults; /dns-security Integrations; one threat; /analytics storage list (on turning its page)
- **The person:** They deactivate the tenth status. A toast says it, but the list becomes "Loading…", comes back, and the next Tab starts at its first row, or at the top of the page where the whole form was replaced. They expect to go on with the eleventh.
- **Proof:** Test: after "Deactivate" the pressed button is gone, "Loading" stands in its place, and when the list is back the focus is on the page body. Browser check: the next Tab then goes to the first control of the new list. Places: `settings/TicketStatusesTab.tsx:115`, `:319`; `settings/TicketCategoriesPage.tsx:124`; `settings/TicketPrioritiesTab.tsx:93`; `settings/WorkTypesCard.tsx:175` (add, rename, restore; archive is right); `settings/GmailMailboxCard.tsx:343`, `:415`; `settings/M365MailboxCard.tsx:530` (trusted senders); `settings/OrgAiBudgetSettings.tsx:301`; `settings/OrgRemoteAccessSettings.tsx:110` (the open site only); `billing/PartnerBillingSettingsPage.tsx:274`; `billing/BillingRatesTab.tsx:147`; `settings/CatalogDefaultsCard.tsx:83`; `dnsSecurity/DnsSecurityIntegrationsTab.tsx:134`; `security/ThreatDetail.tsx:343`; `analytics/StorageRunway.tsx:139`.
- **What fixes it:** Show "Loading" only for the first read, as `settings/TicketRoutingTab.tsx:131` and `contracts/ContractWorkspace.tsx:99` do; `shared/states/useRead.ts` keeps what was read.
- **Files to change:** `settings/TicketStatusesTab.tsx`, `settings/TicketCategoriesPage.tsx`, `settings/TicketPrioritiesTab.tsx`, `settings/WorkTypesCard.tsx`, `settings/GmailMailboxCard.tsx`, `settings/M365MailboxCard.tsx`, `settings/OrgAiBudgetSettings.tsx`, `settings/OrgRemoteAccessSettings.tsx`, `billing/PartnerBillingSettingsPage.tsx`, `billing/BillingRatesTab.tsx`, `settings/CatalogDefaultsCard.tsx`, `dnsSecurity/DnsSecurityIntegrationsTab.tsx`, `security/ThreatDetail.tsx`, `analytics/StorageRunway.tsx`
- **Size:** M, only the client

### 21. The windows "Are you still there?" and preview feature do not give the focus back

- **Where:** Every signed-in page (idle warning); the mask "Too many requests"; /admin/preview-features
- **The person:** In the middle of a long form the warning opens. They press a key to stay, the warning closes, and their place in the form is lost. They expect to go on typing where they were.
- **Proof:** Test: with the focus in a field, the warning takes it, and after "Stay signed in" it is on the page body. Places: `auth/IdleWarningDialog.tsx:58`, `auth/AdminSessionManager.tsx:195`; `auth/AuthOverlay.tsx:574-613` (the mask also has no role and no name); `admin/PreviewFeatureDialogs.tsx:86` (`autoFocus` runs before the window notes where to go back to; `admin/ReasonDialog.tsx:44` explains that).
- **What fixes it:** Note the element with the focus before taking it, and give it back. For the mask, `auth/AuthOverlay.tsx:678` shows the role and the name, not the return of the focus; it matters there only when the retry works without loading the page again.
- **Files to change:** `auth/IdleWarningDialog.tsx`, `auth/AuthOverlay.tsx`, `admin/PreviewFeatureDialogs.tsx`
- **Size:** S, only the client

### 22. No way past the menu, and pages without a main part

- **Where:** Every page with the sidebar; all sign-in, setup and account pages
- **The person:** On each new page the person passes the whole menu and the top bar before the content. On the sign-in, set-up and account pages a screen reader finds no main part. On those with the plain layout the first heading says "Breeze", not what the page is for.
- **Proof:** Measured: with every permission and the menu open, the sidebar draws 118 links and buttons before the top bar. No layout has a link past it, and `<main>` has no id (`layouts/DashboardLayout.astro:59`). `layouts/AuthLayout.astro:54`, `layouts/SetupLayout.astro:45`: the h1 is "Breeze" (/login, /login/[slug] and /auth have a right one; two pages have two: `auth/ForcedMfaSetupPage.tsx:227`, `auth/ConnectSsoLoginPage.tsx:203`); neither these nor `layouts/AuthShellBranded.astro` has a `<main>`. Softened: a screen reader can jump to `<main>` where it exists, and there are shortcuts ("g" and a letter).
- **What fixes it:** One link "Skip to content" as the first Tab stop and `<main id="main" tabindex="-1">` in the layouts; `layouts/ErrorLayout.astro:33` has a main part. The page title as h1.
- **Files to change:** `layouts/DashboardLayout.astro`, `layouts/AuthLayout.astro`, `layouts/SetupLayout.astro`, `layouts/AuthShellBranded.astro`, `layouts/Layout.astro`
- **Size:** S, only the client

### 23. Buttons in rows that do not say what they act on

- **Where:** /ai-agents/fix-memory (also its question), /ai-agents/runs; /account/devices, /account/connected-apps; /settings/sso, connected-apps, office-addin-bindings, tool-sources/[id]; /pam Requests and Overview; /dns-security Integrations; /security/edr; sending domains (Copy); /admin/connected-apps, /admin/users/[id]/devices
- **The person:** In a list of buttons they hear "Retire, Retire, Retire" or "Revoke, Revoke". For a fix even the question "Retire this fix?" does not name it. They expect "Retire <name>".
- **Proof:** Test: in the tool table the list "Risk tier" has the same name in two rows. By code: `aiAgents/FixMemoryPage.tsx:475`, `:552`; `:532`; `aiAgents/RunsListPage.tsx:333` (names the agent, so only its own runs sound alike); `account/MobileDevicesPage.tsx:166`; `account/MyConnectedAppsPage.tsx:169`; `settings/SsoProviderList.tsx:245`; `settings/ConnectedAppsList.tsx:298`; `settings/OfficeAddinBindingsPage.tsx:131`; `toolSources/DiscoveredToolsTable.tsx:169`; `pam/PamRequestsTab.tsx:401`; `pam/PamOverviewTab.tsx:409`; `dnsSecurity/DnsSecurityIntegrationsTab.tsx:433`; `security/usePromotion.tsx:117` (its question does name the threat); `settings/sendingDomains/DnsRecordsTable.tsx:70`; `admin/OrgConnectedAppsPage.tsx:290`; `admin/UserDevicesPage.tsx:294`.
- **What fixes it:** The object in the name: `accessibleName` of the shared row actions (`shared/list/RowActions.tsx:99`, used in `sensitiveData/PoliciesTab.tsx:281`), or `aria-label` as `dnsSecurity/DnsSecurityPoliciesTab.tsx:273`.
- **Files to change:** `aiAgents/FixMemoryPage.tsx`, `aiAgents/RunsListPage.tsx`, `account/MobileDevicesPage.tsx`, `account/MyConnectedAppsPage.tsx`, `settings/SsoProviderList.tsx`, `settings/ConnectedAppsList.tsx`, `settings/OfficeAddinBindingsPage.tsx`, `toolSources/DiscoveredToolsTable.tsx`, `pam/PamRequestsTab.tsx`, `pam/PamOverviewTab.tsx`, `dnsSecurity/DnsSecurityIntegrationsTab.tsx`, `security/usePromotion.tsx`, `settings/sendingDomains/DnsRecordsTable.tsx`, `admin/OrgConnectedAppsPage.tsx`, `admin/UserDevicesPage.tsx`
- **Size:** M, only the client

### 24. After "Revoke" or "Delete" the row is gone and the place with it

- **Where:** /account/devices, /account/connected-apps, /settings/office-addin-bindings, /settings/sso; /pam Rules and Signer groups
- **The person:** They confirm, the toast speaks, and the next Tab starts at the top of the page, because the button that should get the focus back is gone.
- **Proof:** By code: the row is taken out in the same step that closes the window (`account/MobileDevicesPage.tsx:67`, `account/MyConnectedAppsPage.tsx:70`, `settings/OfficeAddinBindingsPage.tsx:71`), or before it (`settings/SsoProvidersPage.tsx:654`); `shared/Dialog.tsx:294` gives the focus to the element that was there. Browser check: then the next Tab goes to the first control of the page. In /pam the row goes a moment after the window (`pam/PamRulesTab.tsx:248`, `pam/PamSignerGroupsTab.tsx`): there the browser goes on at the next row, and only the reading place is lost.
- **What fixes it:** `shared/list/useListFocus.ts`, as `settings/PartnerServicePrincipalsPage.tsx:419`, or `shared/record/useFocusAfterAction.ts`, as `settings/UsersPage.tsx:69`.
- **Files to change:** `account/MobileDevicesPage.tsx`, `account/MyConnectedAppsPage.tsx`, `settings/OfficeAddinBindingsPage.tsx`, `settings/SsoProvidersPage.tsx`, `pam/PamRulesTab.tsx`, `pam/PamSignerGroupsTab.tsx`
- **Size:** S, only the client

### 25. Shared part: "Next" and "Refresh" switch themselves off under the focus

- **Where:** `shared/list/ListPager` where it gets no `busy` (the shared list `ObjectList` and most settings and integration tables); pagers of /incidents, /security/recommendations, /pam; Refresh on nine pages of /security
- **The person:** On the last page "Next" goes dead under the focus, and nothing says which rows are shown now. In Chromium the next Tab goes on from there, so for a person who sees the screen this is small; a screen reader loses its place.
- **Proof:** Test: after the last "Next" the element with the focus is disabled, and no status region holds the range. Browser check: a disabled button gives the focus to the page body, the next Tab goes to the next control. Places: `shared/list/ListPager.tsx:85`, `shared/list/ObjectList.tsx:1037`; `incidents/IncidentsPage.tsx:337`; `security/RecommendationsPage.tsx:562`; `pam/ui.tsx:206`; `security/SecurityPageHeader.tsx:28`.
- **What fixes it:** The pager already has the right way when `busy` is given; make it the only way, and put the range in a `role="status"`. Refresh as `security/SecurityScanManager.tsx:171`.
- **Files to change:** `shared/list/ListPager.tsx`, `incidents/IncidentsPage.tsx`, `security/RecommendationsPage.tsx`, `pam/ui.tsx`, `security/SecurityPageHeader.tsx`
- **Size:** S, only the client

## Packages

Each file stands in exactly one package (checked with a script over the lists above), so no two packages touch the same component. A finding can be spread over packages: each does its own places. Package 1 goes first, because the others use its parts; 2 to 9 can then run side by side. The text files `apps/web/src/locales/*/settings.json` and `common.json` are needed by several packages: each adds only its own keys.

| Package | Findings | Size |
|---|---|---|
| 1. Shared parts, layouts, idle warning | 11, 12, 13, 21, 22, 25 | S, but every page is touched: run the whole web suite |
| 2. Sign-in, set-up, account | 1, 3, 5, 6, 7, 13, 17, 19, 23, 24 | M |
| 3. Security, PAM, DNS, incidents | 1, 2, 5, 13, 18, 20, 23, 24, 25 | L: split as 3a (`security/`, `incidents/`) and 3b (`pam/`, `dnsSecurity/`) |
| 4. Quotes, invoices, contracts, catalog | 8, 9, 10, 11, 15, 18, 19, 20 | L: split as 4a (`billing/`) and 4b (the rest) |
| 5. Organization, partner and ticketing settings | 1, 5, 14, 17, 18, 19, 20, 23 | L: split as 5a (organization and partner) and 5b (ticketing) |
| 6. Integrations, webhooks, backup, /c2c | 1, 13, 15 | M |
| 7. People and AI agents in the settings | 1, 2, 4, 13, 15, 16, 17, 19, 23, 24 | L: split as 7a (`settings/aiAgents`, `toolSources`) and 7b (the rest) |
| 8. Reports, analytics, audit, AI pages | 2, 4, 13, 15, 18, 20, 23 | M |
| 9. Admin | 18, 19, 21, 23 | S |

Files of each package (the findings in brackets):

- **1:** `shared/Toast.tsx` (11), `shared/ConfirmDialog.tsx` (12), `shared/Dialog.tsx` (12), `shared/OverflowTabs.tsx` (13), `auth/IdleWarningDialog.tsx` (21), `auth/AuthOverlay.tsx` (21), `layouts/DashboardLayout.astro` (22), `layouts/AuthLayout.astro` (22), `layouts/SetupLayout.astro` (22), `layouts/AuthShellBranded.astro` (22), `layouts/Layout.astro` (22), `shared/list/ListPager.tsx` (25)
- **2:** `auth/MFAVerifyForm.tsx` (1, 3), `auth/MFASetupForm.tsx` (3), `settings/MFASettings.tsx` (3), `auth/PasswordInput.tsx` (5), `auth/LoginForm.tsx` (6, 7), `auth/PartnerRegisterForm.tsx` (6), `auth/PartnerRegisterPage.tsx` (6), `auth/ForgotPasswordPage.tsx` (6), `auth/ResetPasswordPage.tsx` (6), `auth/VerifyEmailPage.tsx` (6), `auth/ForcedMfaSetupPage.tsx` (6, 13), `setup/AccountSetupStep.tsx` (6), `oauth/ConsentForm.tsx` (6), `account/AccountDeletionPage.tsx` (6), `auth/LoginPage.tsx` (7), `setup/EnrollDeviceStep.tsx` (13), `settings/ChangePasswordForm.tsx` (17), `setup/SetupWizard.tsx` (19), `account/MobileDevicesPage.tsx` (23, 24), `account/MyConnectedAppsPage.tsx` (23, 24)
- **3:** `pam/PamRulesTab.tsx` (1, 24), `security/ThreatList.tsx` (2), `pam/PamRuleModal.tsx` (2, 18), `incidents/IncidentsPage.tsx` (5, 25), `security/SecurityScansPage.tsx` (13), `security/SecurityScanManager.tsx` (13), `security/TrendsPage.tsx` (13), `security/detectionRules/RuleTestPanel.tsx` (18), `dnsSecurity/DnsSecurityIntegrationsTab.tsx` (20, 23), `security/ThreatDetail.tsx` (20), `pam/PamRequestsTab.tsx` (23), `pam/PamOverviewTab.tsx` (23), `security/usePromotion.tsx` (23), `pam/PamSignerGroupsTab.tsx` (24), `security/RecommendationsPage.tsx` (25), `pam/ui.tsx` (25), `security/SecurityPageHeader.tsx` (25)
- **4:** `catalog/CatalogItemPicker.tsx` (8), `billing/InvoiceEditor.tsx` (9, 11), `contracts/ContractEditor.tsx` (9), `billing/InvoiceSendComposer.tsx` (10), `billing/quotes/QuoteActions.tsx` (10), `agreements/SendAgreementDialog.tsx` (10), `billing/quotes/QuoteLineRows.tsx` (10), `billing/quotes/QuoteBlockCard.tsx` (10), `billing/quotes/QuoteEditor.tsx` (10, 11), `settings/CatalogItemEditorDrawer.tsx` (15), `billing/quotes/DistributorLookup.tsx` (18), `billing/quotes/Pax8ProductLookup.tsx` (18), `organizations/Pax8OrgTab.tsx` (19), `billing/PartnerBillingSettingsPage.tsx` (20), `billing/BillingRatesTab.tsx` (20), `settings/CatalogDefaultsCard.tsx` (20)
- **5:** `settings/InboundEmailCard.tsx` (1), `settings/OrgAiDataPolicyCard.tsx` (1), `settings/OrgBrandingEditor.tsx` (5), `settings/OrgSecuritySettings.tsx` (14), `settings/OrgNotificationSettings.tsx` (14), `settings/OrgEventLogSettings.tsx` (14), `settings/OrgApprovalSecurityTab.tsx` (14), `settings/OrgMlFeaturesCard.tsx` (14), `settings/OrgRemoteAccessSettings.tsx` (14, 20), `settings/TicketPrioritiesTab.tsx` (14, 20), `settings/TimeTrackingSettingsCard.tsx` (17), `settings/KnownGuestsSettings.tsx` (17), `settings/sendingDomains/SenderIdentitiesForm.tsx` (17), `settings/FlowLimitsSettings.tsx` (17), `settings/TicketRoutingTestPanel.tsx` (18), `settings/CannedResponsesCard.tsx` (19), `settings/TicketFormsCard.tsx` (19), `settings/OrgPortalUsersEditor.tsx` (19), `settings/TicketStatusesTab.tsx` (20), `settings/TicketCategoriesPage.tsx` (20), `settings/WorkTypesCard.tsx` (20), `settings/GmailMailboxCard.tsx` (20), `settings/M365MailboxCard.tsx` (20), `settings/OrgAiBudgetSettings.tsx` (20), `settings/sendingDomains/DnsRecordsTable.tsx` (23)
- **6:** `integrations/HuntressIntegration.tsx` (1, 15), `integrations/SecurityIntegration.tsx` (1, 15), `backup/RestoreWizard.tsx` (13), `backup/VMRestoreWizard.tsx` (13), `backup/SnapshotBrowser.tsx` (13), `c2c/C2CConnectionWizard.tsx` (13), `integrations/Pax8Integration.tsx` (15), `integrations/StripePaymentsIntegration.tsx` (15), `integrations/unifi/SiteMappingCard.tsx` (15), `webhooks/WebhookForm.tsx` (15), `backup/HypervDashboard.tsx` (15), `backup/MssqlDashboard.tsx` (15), `backup/BackupProfileEditor.tsx` (15)
- **7:** `toolSources/DiscoveredToolsTable.tsx` (1, 23), `settings/aiAgents/CapabilityPicker.tsx` (2), `settings/EnrollmentKeyManager.tsx` (4), `settings/CustomFieldsPage.tsx` (13, 15), `settings/AccessReviewPage.tsx` (16), `settings/ApiKeyForm.tsx` (17), `settings/aiAgents/AgentCreateFlow.tsx` (17, 19), `settings/TenantVariablesPage.tsx` (17), `settings/OrgAccessFields.tsx` (17), `settings/UserInviteForm.tsx` (17), `settings/SsoProviderForm.tsx` (17), `settings/SsoProviderList.tsx` (23), `settings/ConnectedAppsList.tsx` (23), `settings/OfficeAddinBindingsPage.tsx` (23, 24), `settings/SsoProvidersPage.tsx` (24)
- **8:** `fleetDesign/ApplyDrawer.tsx` (2, 18), `reports/series/CombineDialog.tsx` (2), `clientAi/PolicyEditor.tsx` (2), `ai-risk/ApprovalHistoryFeed.tsx` (4), `ai-risk/AiRiskDashboard.tsx` (13), `clientAi/AiForOfficePage.tsx` (13), `reports/ReportPreview.tsx` (13, 18), `reports/ReportBuilder.tsx` (15), `reports/series/SeriesRecipientsSection.tsx` (15), `reports/ReportsList.tsx` (18), `audit/AuditLogViewer.tsx` (18), `analytics/StorageRunway.tsx` (20), `aiAgents/FixMemoryPage.tsx` (23), `aiAgents/RunsListPage.tsx` (23)
- **9:** `admin/LlmProviderCatalog.tsx` (18), `admin/system/ConnectionsTab.tsx` (18), `admin/AiModels.tsx` (19), `admin/PreviewFeatureDialogs.tsx` (21), `admin/OrgConnectedAppsPage.tsx` (23), `admin/UserDevicesPage.tsx` (23)

## Seen, and left out because of the limit of 25

Real, smaller, and mostly in the files of the packages above:

- /pam and sweep windows: Escape closes them with typed text in them (test for the rule window).
- /contracts/[id]: the pills for device roles show no ring when they have the focus.
- /settings/catalog: changing the currency of a price row builds the row again.
- /settings/ticketing Routing: the order of the rules moves only with the arrow keys on a plain button, Enter does nothing, and a successful move says nothing.
- /settings/sso: the button that shows the client secret has no name.
- AI for Office: a transcript opens in silence and has no close button; /analytics: whether a figure rose or fell is not in the text; default AI models: the same field names for each feature; /settings/wisp-memory: the content button does not say open or closed.
- /admin/llm-provider-catalog: "Show revisions" does not say open or closed.
- /billing/autopay, /reports, /reports/templates: buttons in rows or cards with the same name.
- Several tables with an empty head over the column of buttons (statuses, categories, DNS records).
- Two headings of the first level on one threat (`security/ThreatDetail.tsx:475`).

## Not proven

- How each screen reader speaks these places, and how Firefox and Safari keep the place after a button is switched off.
- `shared/Dialog.tsx` has its own list of what can take the focus, beside `tabbableNodes`. With a radio that has `tabIndex={-1}` as the last control, Tab could leave the window. I found no window in use where this happens.
- /settings/profile, a wrong code: `settings/MFASettings.tsx:436` puts the focus back to the first box while the boxes may still be switched off.
- /ai-risk Approvals: whether Refresh or another filter also throws a shown password away. Likely by the code.
- /admin/quarantined: where the focus is after "Approve" takes the row out.
- Charts: whether their points can be reached with the keys.
- Live regions that are mounted together with their text (for example `reports/series/CombineDialog.tsx:214`): some screen readers miss the first message.
- The messages in /setup that have no place to be shown: whether they come up later on the first page after it.

## Decisions for the owner

1. **Settings that save at once.** A Save button for lists and groups of choices, or keep saving at once? *Recommendation:* a Save button wherever the choice decides about access, mail or customers (finding 1); switches stay as they are.
2. **How long a toast with "Undo" stays.** *Recommendation:* 15 seconds, and it does not go while the focus or the pointer is on it.
3. **Six boxes or one field for the code.** *Recommendation:* one field. It is simpler to hear, to paste into and to fill in by a password manager.
4. **A temporary password that closing the row destroys.** *Recommendation:* show it in a window that closes only with "Done".
5. **The question of `ConfirmDialog` read in full.** With `aria-describedby`, long questions are read from start to end. *Recommendation:* do it everywhere; the person can stop the reading.
6. **Names for buttons in rows.** *Recommendation:* make the object in the name a rule of the shared row actions, and a test that looks for rows with equal names.

Taken without asking: I did not change or report the pages that the brief names as known, and I count a fault that many files share as one finding.

## What I did not look at

- The pages named as known: audit baselines, vulnerabilities, recovery plan editor.
- Only searched, or read in part: in Backup the recovery disk, bare metal, vaults, keys, SLA and health panels; in Integrations the accounting, Microsoft 365, Google, TD SYNNEX and PSA cards and the delivery history of webhooks; in Billing the order tracking, work types and the accounting card; the contract and template lists; the option forms of the reports; the run page of an AI agent (long parts in the middle); `security/RecoveryKeysPanel.tsx` after line 270.
- Not opened: in /settings/partner caller verification, the Trust Center and the Wisp cards; in the organization settings the order builder of Pax8; the choice of MCP domains and tools; the download window of the installer.
- Contrast, zoom, small screens and touch: not part of this look.
- This was no look at access or data protection. I noticed nothing that needs a private note.
