# Second look before 1.0: settings, integrations, people, AI, administration
## State
Finished

Start commit: `edf514ef` (`fix/shared-parts-joined-15`). Read only; no product file was changed, and all scratch tests are deleted.

**How sure is this?** Everything was read in the code, page by page down to the API routes, and then one separate reviewer tried to refute each finding. No finding fell completely. Twelve were reworded and parts of them taken out; the texts below are the corrected ones. "Test" behind a proof means that a scratch test showed it; all others are proven by the quoted places. **Nothing was opened in a browser, and nothing was measured at 390 px.**

Short paths: `C/` = `apps/web/src/components/`, `W/` = `apps/web/src/`, `L/` = `apps/web/src/locales/en/`, `A/` = `apps/api/src/`.

One private note for the orchestrator: `apps/api/src/routes/lifecycle.ts`
One private note for the orchestrator: `apps/web/src/components/settings/OrgSecuritySettings.tsx`
One private note for the orchestrator: `apps/api/src/routes/auth/accountDeletion.ts`

## The five that matter most

1. Moving a customer's Huntress, SentinelOne or Pax8 mapping to another organization happens at once, without a question (finding 1).
2. The mail about an account deletion leads partner administrators to a page that refuses them (finding 2).
3. The software page says "ready to deploy to N mapped orgs" when none is mapped (finding 3).
4. A connection that could not be read looks like one that was never made (finding 4).
5. Organization settings show log forwarding as off while the partner forwards the logs, and Save answers with success (finding 5).

## 1. The pages

"Fails" lists every rule with at least one fault, also a partial one, and the finding it belongs to. "n/a" lists rules that do not apply. **Every rule in neither column is a pass for the parts that were read**; section 7 names the parts that were not. F = finding in section 3, S = short list in section 4, N = not proven (section 6). Rule numbers are those of `ui-coherence.md`.

### Settings

| Page | Rules that fail | n/a | Good enough to leave |
|---|---|---|---|
| /settings | 4 (S4), 11 (F23) | 1, 3, 5, 8, 10 | Shows the same cards, with the same conditions, as Cmd+K |
| /settings/partner | 4 (S4, S5), 9 (S1, S9), 15 (F24) | 1, 5 | Tab addresses, question before unsaved edits are lost, source of each inherited value |
| /settings/organizations/[id] | 4 (S5), 9 (F5), 11 (F13), 15 (F5, F24) | 1, 5 | Billing, Branding, Ticketing and AI approval time show the inherited value and its source |
| /settings/users | 11 (F11) | 5 | Invite and edit; a linked person is found and shown |
| /settings/roles | 2 (S7), 9 and 10 (F12) | 5 | Permission grid, notice when a role is copied |
| /settings/profile, /profile | 15 (F24) | 1, 2, 5, 6, 10 | The password form is the example for finding 7 |
| /settings/connected-apps | 4 (F25) | 5 | Shared list, search, question that names the people affected |
| /settings/variables | none | 5 | Names the scripts that use a variable before it is deleted |
| /settings/custom-fields | 10 (F10) | 5 | Loads all rows, so search and sort are complete |
| /settings/enrollment-keys | 4 (S2) | 5 | Questions before rotate and delete; says that it cannot be sorted |
| /settings/api-keys | 4 (S3) | 5 | Search and sort on the server; names the organization before revoke |
| /settings/partner-service-principals | 11 (S8, the link to it) | 5, 6, 10 | Questions; blocked buttons say why |
| /settings/plan | none | 1, 3, 5, 6, 8, 10 | Read only, error with Retry |
| /settings/flow-limits | 12 (F11, the link to it) | 1, 2, 5, 6 | Inherited value, source and ceiling are all shown |
| /settings/ai | none | 3, 5, 6, 8, 9, 12 | The same cards as the settings index |
| /settings/ai-agents | 4 (F9), 5 and 10 (F9) | 6 | Editor asks before edits are lost |
| /settings/ai-usage | 12 (F11), 15 (N) | 8 | Budgets are only shown here and edited in one place per level |
| /settings/ai-script-authoring | 9 (F6), 15 (N) | 5, 6, 7, 12 | Leaving the page with edits asks first |
| /settings/tool-sources | 14 (F18) | 5, 12 | The same delete question in list and record |
| /settings/tool-sources/[id] | 14 (F18, Escape only) | 5, 6 | Says when discovery takes too long |
| /settings/wisp-memory | 4 (F25) | 5, 8 | Says that the list is cut at 500 rows |

Redirects read and found right: `/settings/alert-templates` (and `[id]`), `/settings/sites` (and `[id]`), `/settings/organizations`, `/settings/filters`, `/settings/security`, `/settings/webhooks`, `/settings/integrations/*`, `/settings/system/deprecations`. `/settings/organization` is the exception (finding 11).

### Integrations

| Page | Rules that fail | n/a | Good enough to leave |
|---|---|---|---|
| /integrations, the frame | 11 (decision 4) | 2, 5, 6, 13 | Every tab address that a link builds is read; sign-in return addresses match |
| · Huntress | 4, 8, 9, 10, 15 (F1, F4, F8) | 6, 7, 13 | Disconnect question |
| · SentinelOne | 4, 8, 15 (F1, F4) | 6, 7, 13 | Says that its numbers are for all organizations |
| · Other EDR | 4, 15 (F4) | 7, 13 | Best mapping table of the security cards |
| · Backup | 15 (F4) | 7, 13 | Question before a customer is moved |
| · Google, Microsoft 365 | 4, 15 (F4; Google only 4) | 5, 6, 7, 13 | Google is the example for a failed read |
| · Pax8, TD SYNNEX | 4, 8, 15 (F1, F4; TD SYNNEX only 4) | 7, 13 | TD SYNNEX keeps what was typed |
| · Accounting, Payments | 4, 15 (F4, only accounting) | 6, 7, 13 | Disconnect question; Payments has Retry |
| · UniFi | 3, 4, 15 (F4, F22) | 6, 7, 13 | Removal question for cloud consoles |
| /integrations/psa, `#psa` | 11 (decision 4) | 7, 13 | Shared list, says when it is cut |
| /integrations/webhooks, `#webhooks` | 11 (decision 4), 3 (F19) | 7, 13 | Owner filter in the address, delivery history |

### People and sign-in

| Page | Rules that fail | n/a | Good enough to leave |
|---|---|---|---|
| /account/devices | 4 (F25) | 1, 5, 6, 10 | States, warning before the last phone goes |
| /account/connected-apps | 4 (F25) | 1, 5, 6, 10 | States, question |
| /account/delete | 9 (F21) | 1 to 3, 5 to 7, 10 | Pending state, cancel |
| /account/test-approval, /account/inactive | none | 1 to 3, 5 to 7, 10 | All |
| /login, /login/[slug], /forgot-password | none | 1 to 3, 5 to 7, 10 | All |
| /register, /register-partner | 9 (F7) | 1 to 3, 5 to 7, 10 | All but the password list |
| /reset-password | 9 (F7) | 1 to 3, 5 to 7, 10 | The panel for a dead link, the example for finding 20 |
| /accept-invite (reached from Users) | 9 (F7), 15 (F20) | 1 to 3, 5 to 7, 10 | Panel when the address holds no invitation |
| /setup | 9 (F7), 4 (N) | 1 to 3, 5 to 7, 10 | The frame with its steps |
| /oauth/consent | 4, 11 (F11) | 1 to 3, 5 to 7 | What the app may do; Deny |
| /oauth/consent/error | none | 1 to 3, 5 to 7, 10 | All |

### AI

| Page | Rules that fail | n/a | Good enough to leave |
|---|---|---|---|
| /ai-agents/impact | 5 (S6), 15 (N) | 6, 8 | The "Tickets triaged" tile opens the same period and organization |
| /ai-agents/fleet-design | 4 (F25) | 5, 6 | Organization-required state |
| /ai-agents/fix-memory | 4 (F25), 10 (F10) | 5 | Says when a sort is partial; a row names its organization |
| /ai-agents/runs | none | 8 | Reads every filter that links give it |
| /ai-agents/runs/[id] | 4 (F25), 15 (F24) | 6 | Status and findings match the list |
| /ai-script-proposals/[id] | 4 (F25) | 5, 6, 12 | Unknown, erased and switched off are told apart |
| /ai-for-office | 3 (F19), 4 (F25), 12 (N) | 5, 7, 8 | Editors ask before edits are lost |
| /ai-risk | 4 (F25), 12 (N), 13 (F19), 15 (N) | 3, 5, 7, 8 | Links to a tab, a conversation and one approval work |
| /ai/chat, /workspace, /wisp/chat | 14 (F17) | 1, 5, 6, 7, 8 | Links to a conversation; restore error with Retry |
| /ai/wisp/thread/[id] | 14 (F17), 15 (N) | 1, 5, 6, 7, 8 | Links to a concern, review or check-in |
| /wisp | 14 (F17), 15 (N) | 1, 5, 6, 7, 8 | The number that needs you comes from the server |
| /operator | 9 (F18, S10) | 5, 7 | List filters in the address, loads more |
| /operator/tasks/[id] | 4 (F25) | 5, 6, 7 | "Next action" opens the exact request |

### Administration

These pages are for Breeze's own platform staff. The earlier review scored only rules 4, 9, 14 and 15 for them (`docs/testing/ui-coherence/administration/README.md`). The same is done here, and another rule is named only where it clearly fails; all others are n/a.

| Page | Rules that fail | Good enough to leave |
|---|---|---|
| /admin/quarantined | 11 (F14) | Shared device list |
| /admin/account-deletion-requests, [id] | 11, 15 (F2) | Decision dialog |
| /admin/connected-apps | 4 (F25), 13 (hand-built list) | Question with a reason |
| /admin/users/[id]/devices | 4 (F25), 11 (F11) | Block question |
| /admin/trust-queue | 9, 15 (F15) | Dialogs that say what happens |
| /admin/trust/act | 9, 15 (F16) | Expired and invalid links are explained |
| /admin/sending-domains | 9, 15 (F15) | Search and sort on the server |
| /admin/patch-advisories | 14 (F18) | Right handling of a missing second factor |
| /admin/preview-features | 14 (F18) | Chosen partner in the address |
| /admin/system | 15 (F24) | Says what is not measured |
| /admin/monitor-conversion | 4 (F25) | List |
| /admin/third-party-catalog | none | List, filters, question before edits are lost |
| /admin/wisp | 4 (F25) | Separate states for no access, switched off, error |
| /admin/ai-models | 14 (F18) | Warns about a large price change |
| /admin/ai-kill-switch | none | One clear question with a reason |
| /admin/llm-provider-catalog | none | The example for finding 18 |

## 2. Settings rules 1 to 9

| Rule | Result |
|---|---|
| 1 One home per level | **Fails once:** approval security is a partner rule with an editor inside every organization (finding 13). No other concept was found with two editors at one level. |
| 2 Lives with its domain | **Fails:** finding 13. Business hours have the right home, but the settings index sends people elsewhere (short list 4). |
| 3 Partner, then organization | **Fails:** log forwarding (finding 5). Flow limits and currency state their exceptions. |
| 4 Shows the inherited value and its source | **Fails:** log forwarding (finding 5), enrollment keys (short list 2), approval mode names the source but links to the wrong tab (finding 11). Pass: tax rate, payment terms, footer, branding, AI approval time, flow limits. |
| 5 One resolver | Pass for log forwarding, enrollment defaults and AI switches. Others were not traced. |
| 6 One snapshot moment | Not checked; it belongs to the billing review. |
| 7 One save pattern | **Fails:** partner settings, AI Features (short list 9). |
| 8 In the menu, one address | **Fails in part:** approval security has one address per organization (finding 13). |
| 9 Stated in the PR | Cannot be judged from code. |

## 3. Findings, the worst for a technician's day first

### 1. Moving a customer's mapping asks in two cards and not in three
- **Page, rule:** /integrations: Huntress, SentinelOne, Pax8. Rules 8 and 9.
- **The person sees:** One wrong pick in the dropdown moves a mapped customer to another organization at once. They expect the question that the other EDR and Backup cards ask, which names both organizations.
- **Proof (test):** no question at `C/integrations/HuntressIntegration.tsx:1237` and Unmap `:1258`, `SecurityIntegration.tsx:900`, `Pax8CompanyList.tsx:146`; question at `EdrTenantMapping.tsx:376` and `BackupProviderCustomerMapping.tsx:270`. For Huntress only records changed since the last run follow (`A/jobs/huntressSync.ts`, about 800-820, `:431`, `:634`), so a wrong pick can split one customer's history over two organizations.
- **Fixed by:** `ConfirmDialog` as in `EdrTenantMapping`, only when a mapping exists already. Backup should also ask before it unmaps (`BackupProviderCustomerMapping.tsx:127-129`).
- **Files:** the three cards, `BackupProviderCustomerMapping.tsx`. **M, web only.**

### 2. The mail about an account deletion leads to a page that refuses the reader
- **Page, rule:** /admin/account-deletion-requests. Rules 11 and 15.
- **The person sees:** A partner administrator reads "You can review or cancel it from the admin console", follows the link and is refused. The page names a permission as missing that they may well have.
- **Proof:** link and sentence `A/routes/auth/accountDeletion.ts:126,134`, sent to the partner's administrators (`:106`, `:74`). `/admin` is answered first by `adminRoutes`, which is for platform administrators only (`A/index.ts:1378-1379`, `A/routes/admin/index.ts:32`). The route's own check would be `requireUsersWrite` (`accountDeletion.ts:523`), and the page names `users:write` (`C/admin/AccountDeletionRequestsList.tsx:226`).
- **Fixed by:** decision 1. Smallest step: a mail without the link and without the promise, and a true sentence on the page.
- **Files:** `accountDeletion.ts`, `AccountDeletionRequestsList.tsx`, `AccountDeletionRequestDetail.tsx`. **S, also API.**

### 3. "Ready to deploy to 5 mapped orgs" when none is mapped
- **Page, rule:** the software package page, from the Huntress connection. Rules 4 and 5.
- **The person sees:** After the first Huntress sync, "Organizations mapped" is ticked with a number, so nobody tells them to map. The number counts the organizations that Huntress reported, not those mapped in Breeze.
- **Proof:** `C/software/useEdrReadiness.ts:52` `mappedOrgCount = data?.lastSyncOrgs ?? 0` and the check below it; `A/jobs/huntressSync.ts:918` `lastSyncOrgs: discoveredOrganizations.length`; text `L/policies.json:2192`.
- **Fixed by:** counting rows with `mappedOrgId` from `GET /huntress/organizations`, which the Huntress card already reads.
- **Files:** `useEdrReadiness.ts` and its test. **S, web only.**

### 4. A connection that could not be read looks like no connection
- **Page, rule:** /integrations: Huntress, SentinelOne, Pax8, Accounting, UniFi. Rule 15.
- **The person sees:** During a server fault the card shows an error, but beside it stands "Not configured", "Inactive" or "Not connected" with a form or button to connect again, and no Retry for the connection. They expect only "could not be loaded" and Retry, so that nobody replaces a working key.
- **Proof (test: a 500 on all reads):** badge and "Save & Connect" or "Connect" in all five cards. `C/integrations/GoogleWorkspaceIntegration.tsx:279-281` states the opposite rule: "Without a successful read there is no form: a connection may be stored behind the failure". Retry is also missing in `EdrProvidersIntegration.tsx:297` and `BackupProvidersIntegration.tsx:240`. "No connection" also has three names: "Not configured", "Inactive" (`AccountingConnectionPanel.tsx:598`, `Pax8Integration.tsx:686`) and "Not connected" (`UnifiIntegration.tsx:143`).
- **Fixed by:** `ErrorState` in a `StateRegion`; example: the Google card. One name, "Not connected".
- **Files:** the seven cards named. **M, web only.**

### 5. Event Logs says "off" while the partner forwards the logs
- **Page, rule:** /settings/organizations/[id]#event-logs. Rules 9 and 15, settings rules 3 and 4.
- **The person sees:** An empty, locked box "Enable log forwarding" with "Managed by partner" and the advice to enable it above, which they cannot do. Save stays active and answers "Log forwarding settings saved", although the partner's destination goes on being used.
- **Proof (test):** the server uses the partner's destination (`A/services/logForwardingDestination.ts:46-49`); the tab reads only the organization's own value (`C/settings/OrgEventLogSettings.tsx:85`); Save is off only when all six fields are locked (`:46`, `:213`). `OrgSettingsPage.tsx:895-907` passes no `effective`, while Notifications and Security do (`:796`, `:816`).
- **Fixed by:** passing the value in force as Security does, and disabling Save when `enabled` is locked.
- **Files:** `OrgSettingsPage.tsx`, `OrgEventLogSettings.tsx`. **S, web only.**

### 6. Saving one card of Script authoring throws away the edits in the other
- **Page, rule:** /settings/ai-script-authoring. Rule 9.
- **The person sees:** They change the organization's limits, then save the partner card; the organization's fields jump back, and the only message says "saved". They expect unsaved fields to stay.
- **Proof (test for this direction):** `C/settings/ScriptAuthoringPage.tsx:541` runs the full `load()` after the save, and `:298` overwrites the organization's form. The other way round it is the same (`:330`). The comment at `loadPartner` states the opposite aim for Retry.
- **Fixed by:** reading again only the saved card, and keeping a changed draft in the other.
- **Files:** `ScriptAuthoringPage.tsx` and its test. **S to M, web only.**

### 7. The password checklist contradicts the server
- **Page, rule:** /register-partner, /reset-password, /accept-invite, /setup. Rules 4 and 9.
- **The person sees:** `password1!` gets four ticks and "Good", and is then refused because a capital letter is missing. `Password1` is accepted, although "Contains a symbol" stays open.
- **Proof (test):** `C/auth/PasswordStrength.tsx:13-18` asks for a letter, a number and a symbol; `A/services/password.ts:53-61` wants a lowercase letter, a capital and a number. /setup checks only the length (`C/setup/AccountSetupStep.tsx:68`). The profile was corrected in an earlier package, the others were not.
- **Fixed by:** the rule in `C/settings/ChangePasswordForm.tsx:11-13`, moved to one shared place.
- **Files:** `PasswordStrength.tsx`, `ResetPasswordForm.tsx`, `PartnerRegisterForm.tsx`, `AccountSetupStep.tsx`, `ChangePasswordForm.tsx`. **S, web only.**

### 8. The Huntress card did not get what the SentinelOne card got
- **Page, rule:** /integrations#huntress. Rules 9, 10 and 15.
- **The person sees:** (a) Coverage and incidents silently follow the organization in the header, so an unmapped one shows zeros above a table with 42 agents. (b) "Sync Now" turns the whole card into a spinner and empties an API key that was just typed. (c) A person of one organization always reads that the live status could not be loaded.
- **Proof:** (a, test) `HuntressIntegration.tsx:363,375` against `SecurityIntegration.tsx:240` (`orgIdOverride: null`) and its line about scope at `:791`. (b) `HuntressIntegration.tsx:355-358,405,620-645` against `SecurityIntegration.tsx:339,432`. (c) `/huntress/status` is open only to partner and platform (`A/routes/huntress.ts:864-866`), but the card always asks for it.
- **Fixed by:** copying the three solutions of the SentinelOne card; for (c) not asking.
- **Files:** `HuntressIntegration.tsx`. **S to M, web only.**

### 9. An agent's "last run" opens a list that may not hold that run
- **Page, rule:** /settings/ai-agents. Rules 4, 5 and 10.
- **The person sees:** With organization A in the header, an agent shows "3 findings to review" from a run at organization B; the link opens the runs of A, perhaps none. A blocked run is also shown as the raw word "blocked", while the runs list says "Blocked".
- **Proof:** the last run is taken over all organizations (`C/settings/AiAgentsPage.tsx:170`, `A/routes/aiAgents.ts:404`), the opened list is narrowed by the header (`aiAgents.ts:1408`), and the link names neither run nor organization (`AiAgentsPage.tsx:450`). The word (test): `AiAgentsPage.tsx:155-164,471` against `C/aiAgents/runLabels.ts:25`.
- **Fixed by:** sending the run's id and organization and linking the run itself; `statusLabel` from `runLabels.ts`.
- **Files:** `aiAgents.ts`, the shared `AiAgentDto`, `AiAgentsPage.tsx`. **M, also API** (the word alone: S, web only).

### 10. Two lists ignore the organization in the header and do not say so
- **Page, rule:** /ai-agents/fix-memory, /settings/custom-fields. Rule 10.
- **The person sees:** They choose customer A, and the list and its total still hold every customer. They expect A and the shared entries, as on Variables.
- **Proof:** `A/routes/fixMemory.ts:25-33` knows no `orgId`, although `W/lib/routeScope.ts:105` declares the page as following the header. `A/routes/customFields.ts`, list handler, uses all accessible organizations. Variables does it right (`A/services/tenantVariables.ts:260-263`). What helps today: both lists name the organization in the row.
- **Fixed by:** the condition of `tenantVariables.ts` in both routes. First check the other readers of `GET /custom-fields`.
- **Files:** `fixMemory.ts`; `customFields.ts`. **S to M, also API.**

### 11. Six links lead beside their target
- **Rules:** 2, 11 and 12. **The person sees:** a page where the thing they were sent to is not there. They expect the tab, the customer or the person that the link names.

| From | Opens | Should open | Proof |
|---|---|---|---|
| Users, "Session idle timeout is configured under Security", for a person of one organization | the Organizations list | that organization's Security tab | `C/settings/UsersPage.tsx:59`, `W/pages/settings/organization.astro` (test) |
| AI usage, source of Approval mode | partner tab AI budgets | `#ai-approvals` | `C/settings/AiUsagePage.tsx:66,271`; right in `OrgAiBudgetSettings.tsx:26-29` (test) |
| A customer's flow, "Flow limits" | the partner default | `/settings/flow-limits#org=<id>` | `C/flows/FlowUsageMeter.tsx:57`; read by `FlowLimitsSettings.tsx:26` |
| Sending a quote, "connect Stripe"; package page, Huntress | the integrations overview | `/integrations#stripe`, `#huntress` | `C/billing/quotes/QuoteActions.tsx:1547,1557`; `C/software/useEdrReadiness.ts:27` |
| A person's devices, "related audit events" | the whole audit log | `/audit#user=<id>` | `C/admin/UserDevicesPage.tsx:316`; read by `C/audit/auditFilterParams.ts:154` |
| App consent page, the sentence on how to revoke (plain text) | names Settings → Connected apps, the page for the whole partner | Account → Connected apps, as a link | `L/common.json:2950`, `C/oauth/ConsentForm.tsx:407`, `W/lib/settingsCatalog.ts:127` |

- **Fixed by:** the addresses in the table. `C/software/BuiltinPackageDetail.tsx:118` compares with `"/integrations"` and must change too. **Files:** those named. **S, web only.**

### 12. A new organization role is announced and then not in the list
- **Page, rule:** /settings/roles with all organizations selected. Rules 9 and 10.
- **The person sees:** They choose an organization in the form and read "role created", but the list does not show it. They will think it failed and make it a second time.
- **Proof:** `C/settings/RolesPage.tsx:291-297` announces and reads again; `A/services/roleDirectory.ts:195-208` adds organization roles only when one organization is chosen. Neither form nor page says so.
- **Fixed by:** now: a sentence on the page and an "Open this organization" action in the message. Later: listing them with an Organization column (API).
- **Files:** `RolesPage.tsx`. **S, web only.**

### 13. Approval security is a partner rule that can be edited only inside an organization
- **Page, rule:** /settings/organizations/[id]#approval-security. Rule 11, settings rules 1, 2 and 8.
- **The person sees:** The tab says that it applies to every organization and links to "the security section of Partner Settings", where nothing about it exists. They expect a partner rule in the partner settings.
- **Proof:** `C/settings/OrgApprovalSecurityTab.tsx:178-184`; `PartnerSecurityTab.tsx` does not contain the word "approval". With all organizations selected, the notice on Action approvals therefore has no link at all (`C/approvals/ApproverAssuranceNotice.tsx:122`).
- **Fixed by:** moving the editor to the partner's Security tab; a read-only line with a link stays in the organization.
- **Files:** `OrgApprovalSecurityTab.tsx`, `OrgSettingsPage.tsx`, `PartnerSettingsPage.tsx`, `partnerSettings/tabRegistry.ts`, `W/lib/palettePages.ts`, `ApproverAssuranceNotice.tsx`. **M, web only.**

### 14. Those who release a quarantined device cannot find the page
- **Page, rule:** /admin/quarantined. Rule 11.
- **The person sees:** An organization's security setting says "An administrator must manually approve the device", but menu, Cmd+K and the device itself offer nothing. They expect at least a link there.
- **Proof:** the menu entry is for platform administrators only (`C/layout/Sidebar.tsx:501`), and Cmd+K uses the same condition. The server asks for `devices:write` (`A/routes/agents/mtls.ts:1546,1641`). The sentence: `L/settings.json:7259`. Somebody who knows the address can use the page.
- **Fixed by:** an entry for people with `devices:write`, beside Unassigned Devices. Better still: Approve and Deny on the device record.
- **Files:** `Sidebar.tsx`, `Sidebar.rbac.test.tsx`. **S, web only** (M with the device record).

### 15. A missing second factor replaces the page with "Sign in as a platform admin"
- **Page, rule:** /admin/sending-domains, /admin/trust-queue. Rules 9 and 15.
- **The person sees:** After Suspend the whole list is gone and says that they are not an administrator. Only a short message names the real reason.
- **Proof (test for sending domains):** `C/admin/SendingDomainsAdmin.tsx:211`, `TrustQueue.tsx:134`; the server answers 403 with `MFA_REQUIRED` (`A/middleware/auth.ts:1173`). `PatchAdvisoriesAdmin.tsx:122` tells the two apart.
- **Fixed by:** the condition of `PatchAdvisoriesAdmin`. `TrustQueue.test.tsx:437-446` holds the present behaviour and must change.
- **Files:** the two components. **S, web only.**

### 16. Suspending a partner from the mail does not say what it does
- **Page, rule:** /admin/trust/act. Rules 8 and 9.
- **The person sees:** "Review the partner evidence", a field for the six-digit code and an ordinary blue button. In the queue the same action says first that people are signed out, keys revoked, the subscription canceled and the agents uninstalled.
- **Proof:** `C/admin/TrustActionPage.tsx:156,217-235` against `TrustActionDialog.tsx:28`; both end in the same suspension. A failed read has no Retry (`TrustActionPage.tsx:137`).
- **Fixed by:** showing the text of `TrustActionDialog` above the code, and a red button.
- **Files:** `TrustActionPage.tsx`, `TrustActionDialog.tsx`. **S, web only.**

### 17. Help and Ticket reply cover the right side of the chat
- **Page, rule:** /ai/chat, /wisp, the Wisp thread. Rule 14.
- **The person sees:** On a wide screen, Help lies over the buttons of the chat and the end of the message box. With Breeze AI the page makes room.
- **Proof (test for /ai/chat):** `C/layout/DockShell.tsx` shows three tools in one 400 px frame; `C/workspace/WorkspacePage.tsx:175,239` and `C/wisp/WispCompanionShell.tsx:61,68` ask only whether the AI tool is open.
- **Fixed by:** one value "the dock is open" in `dockStore`, read by both pages.
- **Files:** `DockShell.tsx`, `stores/dockStore.ts`, the two pages. **S, web only.**

### 18. Typed work is gone after Escape or a click beside the window
- **Page, rule:** six windows. Rule 14.
- **The person sees:** They fill in the offboarding form, press Escape, and everything is gone without a question. Comparable forms ask "Discard changes?".
- **Proof (test for the first four and Withdraw):** Offboard and Onboard a person (`C/aiOperator/OffboardPersonLauncher.tsx:67`, `OnboardPersonLauncher.tsx:66`), prices of an AI model (`C/admin/AiModels.tsx:209,409`), new tool source (`C/toolSources/ToolSourcesPage.tsx:176`), Withdraw an advisory (`C/admin/PatchAdvisoriesAdmin.tsx:318`), preview feature (`PreviewFeatureDialogs.tsx:56`). The edit window of a tool source stays open after a click beside it, but not after Escape (`ToolSourceDetail.tsx:284`).
- **Fixed by:** `C/settings/useDiscardGuard`; example `C/admin/LlmProviderCatalog.tsx:306`.
- **Files:** those named, `StartRecipeForm.tsx`. **M, web only.**

### 19. Rows that the keyboard or a phone cannot use
- **Page, rule:** Breeze AI for Office (Usage), AI governance (Denials), Webhooks. Rules 3 and 13.
- **The person sees:** Without a mouse they cannot open an organization's usage, and cannot choose which webhook's deliveries are shown. On a phone the last columns of Denials, with "Open request", can be cut off and cannot be scrolled to.
- **Proof:** `C/clientAi/UsageTab.tsx:309-310` and `C/webhooks/WebhookList.tsx:246` (test) put the click on the table row and nowhere else. `C/ai-risk/RejectionDenialLog.tsx:217` has `overflow-hidden` around five columns, which is the fault that `C/shared/ResponsiveTable.tsx:8-10` describes. The width itself was not measured.
- **Fixed by:** a button with `aria-expanded` as in `C/admin/WispAdminPage.tsx`; `ResponsiveTable`.
- **Files:** the three components. **S, web only.**

### 20. A dead invitation still asks for a password
- **Page, rule:** /accept-invite. Rule 15.
- **The person sees:** They choose a password twice and only then read that the invitation is invalid, above a form that stays open. The page knew it on arrival.
- **Proof (test):** `C/auth/AcceptInvitePage.tsx:51-60` handles only the good answer; the server says 404 or 410 (`A/routes/auth/invite.ts:108,127,128`). The right panel stands in the same file at `:109-129`.
- **Fixed by:** showing that panel on 404, and "already accepted, sign in" on 410; example: `ResetPasswordPage.tsx:45-49`.
- **Files:** `AcceptInvitePage.tsx`, `W/stores/auth.ts` (`apiPreviewInvite`). **S, web only.**

### 21. Who signs in only through SSO cannot ask for deletion of their account
- **Page, rule:** /account/delete. Rule 9.
- **The person sees:** The form wants a password that they never had, and answers "Invalid password" to whatever they type. Nothing says what to do instead.
- **Proof:** `C/account/AccountDeletionPage.tsx:78`; `A/routes/auth/accountDeletion.ts:240-253`. The web app knows such accounts (`C/settings/ProfilePage.tsx:666`, `hasPassword === false`).
- **Fixed by:** now: a sentence on whom to ask, in place of the form. Later: confirmation through SSO, as on the profile.
- **Files:** `AccountDeletionPage.tsx`. **S, web only** (the full way: M, also API).

### 22. A self-hosted UniFi controller cannot be removed
- **Page, rule:** /integrations#unifi. Rule 3.
- **The person sees:** A mistyped or retired controller stays in the list for good, with no action on its row. The only way out is to disconnect all of UniFi.
- **Proof:** `C/integrations/unifi/ControllersCard.tsx:75-96` draws only address and state. The server deletes only by cloud console (`A/services/unifi/unifiCollectorService.ts`, `deleteCollector`, by `unifiHostId`), and self-hosted rows have `unifiHostId: null`. A corrected address makes a second row.
- **Fixed by:** deleting by the row's id, with the question of `TelemetryCollectorsCard.tsx`.
- **Files:** `ControllersCard.tsx`, `unifiCollectorService.ts`, `A/routes/unifi/index.ts`. **M, also API.**

### 23. The search on /settings does not know the words that Cmd+K knows
- **Page, rule:** /settings. Rule 11, scenario S10.
- **The person sees:** "udf", "tax rate", "installer" or "mcp" in the box on the Settings page finds nothing. The same word in Cmd+K opens the right page.
- **Proof (test):** `C/settings/SettingsCatalog.tsx:62-69` compares with title and description only; `W/lib/settingsSearch.ts:38-39` also uses the page names and keywords.
- **Fixed by:** using `searchSettingsCatalog` on the page. "mfa" lives with the partner tabs (`W/lib/paletteIndex.ts:101`), so it also needs those entries.
- **Files:** `SettingsCatalog.tsx` and its test. **S, web only.**

### 24. Failed reads shown as facts, or as nothing
- **Rule:** 15. **The person sees:** a wrong statement or an empty place. They expect "could not be loaded" and Retry.

| Page | What a failed read shows | Proof |
|---|---|---|
| Run record, budget card | "No active agent policy for this run's organization", also on a 500 | `C/aiAgents/RunDetailPage.tsx:1333-1345` (test) |
| Partner and organization settings, AI data policy | the card is missing | `C/settings/PartnerAiDataPolicyCard.tsx:38`, `OrgAiDataPolicyCard.tsx:57-70,106` |
| Profile, passkeys | "No passkeys are registered for this account", with the error below it and no Retry | `C/settings/ProfilePage.tsx:424-439,2178` |
| System, Health | "Could not load" for a person without access; the two other tabs say that access is missing | `C/admin/system/HealthTab.tsx:114` (test) |

- **Fixed by:** `LoadErrorState` / `ReadFailed`; example: `C/settings/LoginBrandingCard.tsx`. **Files:** the five named. **S, web only.**

### 25. One thing, several names
- **Rule:** 4 and section 2 "Names". **The person sees:** different words for one thing, or one word for two things. They expect the word that the menu uses.

| Today | Should be | Proof |
|---|---|---|
| "Approve in Approvals" opens Action approvals; "AI activity feed (Approvals)" on the same record opens AI governance | "Action approvals"; "AI governance, Approvals" | `L/aiOperator.json:57,542`; also `L/ai.json:18,84-86,236,694`, `scripts.json:673,674,1499`, `alerts.json:473`, `settings.json:3126,3651,3710,4188,5518-5521,9158` (found by search, not each checked on its page) |
| "All clients", "This client", "Select a client" on Fix memory and Wisp memory | organization | `L/common.json:3388-3389`, `settings.json:9526,9570` |
| How fast an app loses access: "within 10 minutes", "immediately", "≤15 min" on three pages | one sentence. A token lives 30 minutes (`A/oauth/provider.ts:63`), but is checked on each request (`A/middleware/bearerTokenAuth.ts:506-523`), so none of the three is right | `L/common.json:816,823,825`, `settings.json:6110-6114`, `admin.json:107,119,154` |
| A phone: "Mobile devices" in the menu, "Trusted devices" as heading, "User devices" in the browser tab; one page says Revoke, the other Block, both lists then say "Blocked" | Mobile devices; Block | `L/settings.json:8455`, `pages.json:24`, `C/account/MobileDevicesPage.tsx:139,173`, `C/admin/UserDevicesPage.tsx:303` |
| "Refused" beside "Stopped" for one state in two charts, always English | Stopped | `C/ai-risk/ToolExecutionAnalytics.tsx:131`, `L/security.json:145` |
| "Monitor Conversion" in the menu, "Legacy alert conversion" on the page | the second | `L/common.json:114`, `pages.json:3` |
| Two menu entries "Wisp" for platform administrators | "Wisp overview" for the second | `C/layout/Sidebar.tsx:450,512` |
| "(spec §11)", "(spec §6)" in texts for technicians | without | `L/ai.json:390,394` |
| Skip reasons as codes, such as `kill_switch_off (15)` | words | `C/settings/AiAgentsPage.tsx:431` |

- **Files:** the locale files of all languages; `ToolExecutionAnalytics.tsx`, `Sidebar.tsx`, `AiAgentsPage.tsx`, `runLabels.ts`. **M, web only.**

## 4. Short list: proven, but below the 25

All are S and web only.

1. Partner branding offers a **Theme** that nothing reads (`C/settings/PartnerBrandingTab.tsx:182-195`). Take it out, as was done for organizations.
2. The form for an enrollment key calls every default **"(org default)"**, also Breeze's own (`C/settings/EnrollmentKeyManager.tsx:800,825`). The API already says which one it is.
3. The form for an API key shows its **errors in English** in every language (`C/settings/ApiKeyForm.tsx:276-300`; test).
4. The settings index promises **business hours** under Partner (`L/settings.json:1068,1312`). They are under Ticketing, Priorities.
5. **Log forwarding** is called Event Logs, Log Forwarding and "event log shipping", and the menu promises "retention", which the tab does not have (`L/settings.json:1015,2318,2324,7317`).
6. On AI impact the tile "Tickets triaged" opens its runs, but **the same number per organization** does not (`C/aiAgents/ImpactEstimateBand.tsx:405`).
7. For an organization's role, the **names in its user list** lead a partner to Users, where these people cannot be (`C/settings/RoleManager.tsx:1103`).
8. The user menu shows **Service principals** to people of one organization, while the settings index hides it from them (`C/layout/Header.tsx:674`, `W/lib/settingsCatalog.ts:88`).
9. Partner settings, AI Features: **one card, two ways of saving** (`C/settings/PartnerSettingsPage.tsx:481-485`).
10. A person who may only read can fill in **"Offboard a person"** in the recipe library and is refused afterwards (`C/aiOperator/RecipeCard.tsx:325`). `DelegateToOperatorButton.tsx:131` hides its button in that case.

## 5. The scenarios, and the packages

### Scenarios of section 4 that touch these pages (walked in the code only)

| | Result |
|---|---|
| S1 find another customer's device | Not walked; search belongs to another review. The palette addresses for these pages match what the pages read. |
| S2 from a site to its data | Only the custom fields step touches these pages. Nothing links to them from a customer, and the page would not narrow to one (finding 10). |
| S5, S13 groups for policies | No page of this review takes a group of devices. |
| S10 "UDF" and "jobs" | "UDF" works in Cmd+K, not in the search on /settings (finding 23). "jobs" belongs to Automations and was not checked. |
| S11 which customers does DNS security cover | Starts on /dns-security, which another review has. /integrations has no link to it (decision 5). |

Besides these: customer → Huntress → mapping → package page (findings 1, 3, 8); agent → run → findings (finding 9); task → approval (finding 25); invitation → password → sign-in (findings 7, 20).

### Packages

Nearly every package needs new words, and all packages would meet in the locale files. So **package 0 goes first and alone** and adds every text for the packages after it. After that no two packages touch the same file.

| Package | Findings | Files that belong to it alone | Size |
|---|---|---|---|
| 0 Words | 25 (texts), short list 4, 5, and all new texts for A to G | all files in `W/locales/` | M |
| A Integrations | 1, 3, 4, 8, 11 (Stripe and Huntress), 19 (webhooks), 22 | `C/integrations/**`, `C/webhooks/WebhookList.tsx`, `C/software/useEdrReadiness.ts`, `BuiltinPackageDetail.tsx`, `QuoteActions.tsx`, `A/**/unifi/**` | L; finding 3 first |
| B Partner and organization settings | 5, 13, 24 (data policy), short list 1, 9 | `OrgSettingsPage`, `OrgEventLogSettings`, `OrgApprovalSecurityTab`, `PartnerSettingsPage`, `partnerSettings/**`, `PartnerSecurityTab`, `PartnerBrandingTab`, both data policy cards, `ApproverAssuranceNotice`, `palettePages.ts` | M |
| C Agents and AI settings | 6, 9, 10 (fix memory), 11 (approval mode), 18 (tool sources), 24 (run record), 25 (skip reasons), short list 6 | `ScriptAuthoringPage`, `AiAgentsPage`, `AiUsagePage`, `C/aiAgents/**`, `C/toolSources/**`, `A/routes/aiAgents.ts`, `fixMemory.ts`, the shared agent type | L |
| D People and sign-in | 7, 11 (Users, consent), 12, 20, 21, 24 (passkeys), short list 7 | `C/auth/**`, `C/setup/AccountSetupStep.tsx`, `ChangePasswordForm`, `UsersPage`, `RolesPage`, `RoleManager`, `UserLink`, `ProfilePage`, `C/account/**`, `ConsentForm`, `W/stores/auth.ts` | M |
| E Administration and menu | 2, 11 (audit), 14, 15, 16, 18 (models, advisories, previews), 24 (Health), 25 (second Wisp entry), short list 8 | `C/admin/**`, `Sidebar.tsx`, `Header.tsx`, `A/routes/auth/accountDeletion.ts` | M to L |
| F Chat and AI work | 17, 18 (on- and offboarding), 19 (Usage, Denials), 25 (chart), short list 10 | `C/workspace/**`, `C/wisp/**`, `DockShell`, `dockStore`, `C/aiOperator/**`, `C/clientAi/**`, `C/ai-risk/**` | M |
| G Smaller settings pages | 10 (custom fields), 11 (flow limits), 23, short list 2, 3 | `A/routes/customFields.ts`, `SettingsCatalog`, `EnrollmentKeyManager`, `ApiKeyForm`, `FlowUsageMeter`, `FlowOverviewTab` | M |

## 6. Not proven, and decisions

### Not proven
- **390 px:** the period buttons and header of AI governance, and the editor of the third-party catalog (`ThirdPartyCatalogEditor.tsx:117,144`, two columns at every width), look too wide. Not measured.
- **Filters of AI governance and Usage months** are not in the address (`AiRiskDashboard.tsx:229-240`, `UsageTab.tsx:63-64`). Known from the earlier review as SF6; seen again, not tested.
- **More reads without Retry**, seen in code only: two bands of AI impact (`ImpactMeasuredBand.tsx:307`, `ImpactHelpdeskBand.tsx:182`), the organization's AI budget (`OrgAiBudgetSettings.tsx:381`), rate limits (`RateLimitStatus.tsx`), Wisp's side panels (`WispWorkersPanel.tsx:100`, `WispActivityPanel.tsx:65,75`).
- **Empty first tab of /integrations** for a partner user who may not read organizations (`ConnectionHealthPanel.tsx:56`). Not known whether such a role reaches the page.
- **Cancel closes at once, X and Escape ask** in the forms for invitations and roles (`UserInviteForm.tsx:114,265`, `RoleManager.tsx:708,928`). May be intended.
- **Accepting an invitation** may show "Resetting password…" while it works, because it uses the reset form.
- **Fixed English** in `ProfilePage.tsx:2247` and `AccountSetupStep.tsx:155`. Read, not tested.
- **Two lists of phones:** whether blocking a phone under Mobile devices also affects the approval phones on the profile was not established.

### Decisions for the owner
1. **Who reviews account deletions (finding 2)?** Partner administrators for their own people, or only platform staff? *Recommendation:* partner administrators, since mail, route and page text already assume it. Until then, correct the mail.
2. **Where does approval security live (finding 13)?** *Recommendation:* partner settings, Security tab.
3. **Should Custom fields and Fix memory follow the header (finding 10)?** *Recommendation:* yes, showing the customer's own entries and the shared ones. "Last run" on the agents page should not follow it; it should name the run's organization.
4. **PSA and webhooks have two homes each** (`/integrations/psa` and `/integrations#psa`, the same for webhooks). *Recommendation:* redirect the single pages to the tabs, as `/settings/webhooks` already does.
5. **DNS filtering is connected under /dns-security.** *Recommendation:* leave it there and add one link on the Security tab of /integrations.
6. **Is the quarantine list for every technician with `devices:write` (finding 14)?** *Recommendation:* yes.
7. **Deny in the chat is one click; Action approvals asks for an optional reason.** *Recommendation:* keep both and write the exception into rule 9, because in the chat the person who decides is normally the one who asked.
8. **"Remote Access" means desktop tools for the partner and tunnel rules for an organization.** *Recommendation:* call the organization's tab "Tunnel rules".

## 7. Not looked at

- **No browser, no phone width, no screen reader, no language but English** (except one test in German).
- **Left out as asked:** access reviews, SSO, Office add-in bindings, and the settings pages for catalog, billing, deliverable templates, ticketing and checklist templates.
- **Partner settings:** the tabs Email templates, Sender Addresses, AI Providers & Models, Trust Center and the caller verification form.
- **Organization settings:** Pax8, portal users, caller verification, extensions. Only in part: Billing, Domains, Remote Access, Notifications.
- **Integrations:** PSA ticket list, alert ticketing and company import; accounting customer import; the Microsoft 365 table of outdated consents. Only in part: accounting mapping, Pax8 lists, the PSA and webhook forms, UniFi mapping and telemetry.
- **People:** the setup steps Organization, Regional and Enroll device; the MFA cards, the e-mail field and the SSO card of the profile; about half of `ProfilePage.tsx` by search only.
- **AI:** agent schedules and the steps of creating an agent; fleet design's apply drawer and drift panel; spend today; the quality table; the tool test drawer; the tool discovery, tier matrix and conversation drawer of AI governance; the Wisp concerns panel.
- **API routes not read:** AI governance (`/ai/admin/*`, so its tile numbers are not checked against the server), monitor conversion, preview features, third-party catalog, the plan, most of Breeze AI for Office, script policy, script proposals, Wisp memory, and the routes behind the four AI administration pages.
