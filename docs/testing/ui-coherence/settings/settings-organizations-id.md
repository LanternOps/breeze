# `/settings/organizations/[id]`: Organization settings

- Component: `components/settings/OrgSettingsPage.tsx`. Type: Editor.
- Marked in code at `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser, the builder for Pax8 orders, the routes behind Domains, SCIM and the directory, the jobs that delete old data, narrow screens.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `packages/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Pass | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | n/a (no counts to follow and no action on several rows) | code |
| 6 | One filter language | n/a (the lists have no search and no filter) | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Fail | code |
| 12 | State lives in the URL | Fail | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| General, `#general` | Name and type each with a Save of their own, facts, defaults with a third Save: F14, F18. |
| Contacts and Cloud tenants | Not tabs: they leave for another page: F19. |
| Domains, `#domains` | Partner users only; the one tab with a no-permission state. |
| Billing, `#billing` | One Save, and a separate change of currency: F12, F17. |
| Pax8, `#pax8` | Mapping, subscriptions, orders: F16. |
| Branding, `#branding` | One Save: F6. |
| Customer Portal, `#portal` | Settings, preview, sign-in and people: F9, F15. |
| Security, `#security` | Four parts, three ways to save: F4. |
| Approval Security, `#approval-security` | The rule for all organizations: F10. |
| AI, `#ai` | Six ways to save: F8, F12. |
| Remote Access, `#remote-access` | Saves at once: F7, F11, F13. |
| Event Logs, `#event-logs`; Audit Retention, `#audit-retention`; Ticketing, `#ticketing` | One form each: F3. |
| Notifications, `#notifications` | One form: F1, F2, F5. |
| Extensions, `#extensions` | An empty pane when no extension adds a section. |

## Shared faults on this page

Described, with cost and fix, in the [area README](README.md#shared-faults) under the same number.

- 1, a hand-written page header (rule 13). With a breadcrumb and a back link of its own. `components/settings/OrgSettingsPage.tsx:980-1012`.
- 2, hand-written overlays (rule 14). The cancellation of a Pax8 subscription is a box in the page. `components/organizations/Pax8OrgTab.tsx:247`.
- 3, the browser's own question box (rule 14). The question about unsaved changes. `components/settings/OrgSettingsPage.tsx:291`.
- 4, dates in the browser's format (rule 4). Portal users, access requests and the tenant of a customer. `components/settings/OrgPortalUsersEditor.tsx:279`; `components/settings/portalAccess/PortalAccessRequestsList.tsx:320`; `components/settings/portalAccess/EntraTenantPanel.tsx:250,339`.
- 5, english text or stored codes (rule 4). The status of the organization. `components/settings/OrgSettingsPage.tsx:886`.
- 6, an error without Retry (rule 15). AI budget, Approval Security, Branding and log forwarding; the AI data policy card disappears. `components/settings/OrgAiBudgetSettings.tsx:366-377`; `components/settings/OrgApprovalSecurityTab.tsx:122-128`; `components/settings/OrgBrandingEditor.tsx:157-166`; `components/settings/OrgAiDataPolicyCard.tsx:56-68,106`.
- 7, a failed read drawn as empty (rule 15). Sites, allow rules and tunnels on Remote Access; the default device group on General. `components/settings/OrgRemoteAccessSettings.tsx:69-106,174,248,334`; `components/settings/OrgDefaultsEditor.tsx:203-219`.
- 8, no access shown as a failed load (rule 15). `components/settings/OrgSettingsPage.tsx:399-405,645-658`.
- 9, state that is not in the address (rule 12). The tab is in the address; an open site or panel is not. `components/settings/OrgSettingsPage.tsx:269-277,298`.
- 11, names that are plain text (rule 2). The name of the organization; the page has no link to its record. `components/settings/OrgSettingsPage.tsx:980-1001`.
- 12, no sorting, no pages (rule 13). Portal users have no search either. `components/settings/OrgPortalUsersEditor.tsx:226-240`.
- 14, not found by common words (rule 11). None of the tabs ("branding", "log forwarding", "portal"). `lib/settingsCatalog.ts:77`; `lib/paletteIndex.ts:186-212`.

## Findings

### F1. On Notifications, "Test" for Slack says "Test sent to" the channel, but nothing is sent.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgNotificationSettings.tsx:119-121,321-332`; `locales/en/settings.json:2193`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: remove it, or make a real call through `runAction`. Filed: . Fixed: .

### F2. Nothing set on Notifications is used: sender, mail server, Slack, webhooks and the table per alert type are saved and no code reads them. An organization that never set them sees invented values as if stored.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgNotificationSettings.tsx:29-42,58-64,74-88,123-140`; `apps/api/src/routes/orgs.ts:907-932`; `apps/api/src/services/email.ts:1174`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: take the tab away and link to the alert notification channels. Filed: . Fixed: .

### F3. When log forwarding cannot be read, the tab shows it switched off with an empty address, and Save then switches it off and drops the stored set-up (shared fault 7).

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/OrgEventLogSettings.tsx:38-70,83-117,165-184`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry instead of the form. Filed: . Fixed: .

### F4. Saving one card reloads the whole page and throws away unsaved edits in the other cards.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgSettingsPage.tsx:396,495,544,577,618-627,731,772`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: reload quietly, as the certificate card does. Filed: . Fixed: .

### F5. Fields "Managed by partner" on Notifications show the organization's own or a made-up value, not the partner's; Save is then refused, and because every save sends all settings, a save on another tab can be refused for the same reason.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgNotificationSettings.tsx:73-88,123-140,184-208`; `components/settings/OrgSettingsPage.tsx:478-497`; `apps/api/src/services/effectiveSettings.ts:432-483`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: show the partner's value with its source, and send only the changed section. Filed: . Fixed: .

### F6. Pressing Save on Branding before the stored values arrive erases the customer's own CSS.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/OrgBrandingEditor.tsx:86-90,215-226,247-251,493-512`. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: no Save until the values are loaded. Filed: . Fixed: .

### F7. Remote Access says "No remote access policy assigned" for every site, because it waits for a value the server does not send.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/OrgRemoteAccessSettings.tsx:81-94,205-217`; `apps/api/src/routes/tunnels.ts:866-890`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: read the policy in force, or remove the block. Filed: . Fixed: .

### F8. In the AI budget, setting "AI enabled" or the approval mode back to Default, or clearing the limit on turns or messages, says "saved", but the old value returns; only the two amounts of money can be cleared.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgAiBudgetSettings.tsx:223-280,470-476`; `apps/api/src/routes/ai.ts:1785-1796,1836`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: the server accepts an empty value for every field. Filed: . Fixed: .

### F9. "Resend" and "Invite pending" always say the invitation was sent, also when no e-mail went out or people were skipped.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgPortalUsersEditor.tsx:118-152,205-209,298-302`; `apps/api/src/routes/orgPortalUsers.ts:748-801`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: check the answer, as the first invitation does. Filed: . Fixed: .

### F10. Approval Security, opened from one organization, edits the rule for all organizations; only a small note says so.

- Rule: 10. Mark: Partial.
- Evidence: `components/settings/OrgSettingsPage.tsx:736-744`; `components/settings/OrgApprovalSecurityTab.tsx:149-151`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: one home in Partner Settings, and a read-only line here. Filed: . Fixed: .

### F11. Active tunnels show no target, no device and no real amount of data: the page reads fields the server does not send.

- Rule: 15. Mark: Fail.
- Evidence: `components/settings/OrgRemoteAccessSettings.tsx:15-45,355-388`; `apps/api/src/db/schema/tunnels.ts:19-47`; `apps/api/src/routes/tunnels.ts:830-842`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read the real fields, with the device as `EntityLink`. Filed: . Fixed: .

### F12. Unsaved edits on AI, Approval Security and Billing are lost without a question; Back, Forward or a link to another tab never asks.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgSettingsPage.tsx:269-277,736-784`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: let these tabs report their edits, and ask in one place. Filed: . Fixed: .

### F13. Remote Access shows only the first 50 sites and does not say so, so later sites cannot be given a rule.

- Rule: 13. Mark: Partial.
- Evidence: `components/settings/OrgRemoteAccessSettings.tsx:69-79`; `apps/api/src/routes/orgs.ts:505-511,3466-3474`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: read all pages, with a search. Filed: . Fixed: .

### F14. The "Contract" card on General says "No contract dates set" although the customer has contracts.

- Rule: 1. Mark: Partial.
- Evidence: `components/settings/OrgSettingsPage.tsx:921-933`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: link to the contracts of the record. Filed: . Fixed: .

### F15. Disabling a portal user, an allow rule's Delete and closing a tunnel happen on one click, without a question.

- Rule: 9. Mark: Fail.
- Evidence: `components/settings/OrgPortalUsersEditor.tsx:316-326`; `components/settings/OrgRemoteAccessSettings.tsx:118-153,309,388`; `apps/api/src/routes/orgPortalUsers.ts:714-720`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` and `runAction`. Filed: . Fixed: .

### F16. Pax8 stops at 100 orders, 200 products and 100 subscriptions without saying so.

- Rule: 13. Mark: Partial.
- Evidence: `components/organizations/Pax8OrgTab.tsx:121-122`; `lib/api/pax8Orders.ts:136-137`; `apps/api/src/services/pax8OrderService.ts:905,953`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: the total, and a search on the server. Filed: . Fixed: .

### F17. The currency can be changed while the summary of what that affects is still loading or could not be read; when the payment settings cannot be read, reminders and automatic payment disappear without a word.

- Rule: 9. Mark: Fail.
- Evidence: `components/billing/OrgBillingSettings.tsx:379-383,473-476,609`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: wait for the summary, and show the error with Retry. Filed: . Fixed: .

### F18. "Inherit from partner" for the life of a link and the number of devices does not say which value is inherited.

- Rule: 4. Mark: Partial.
- Evidence: `components/settings/OrgDefaultsEditor.tsx:712,731`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: show the value and its source. Filed: . Fixed: .

### F19. "Contacts" and "Cloud tenants" look like tabs but leave the page; "Cloud tenants" also switches the organization in the header.

- Rule: 11. Mark: Fail.
- Evidence: `components/settings/OrgSettingsPage.tsx:363-382`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: draw them as links out of the page. Filed: . Fixed: .
