# Settings

Marked in code at: `76e69a46d501353e901d6c29f3e1fa7008bd6c8e`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/integrations`](integrations.md)<br>`pages/integrations/index.astro` | `IntegrationsPage` | Overview | done | not run | 25 |
| [`/integrations/psa`](integrations-psa.md)<br>`pages/integrations/psa/index.astro` | `PsaConnectionsPage` | List | done | not run | 13 |
| [`/integrations/webhooks`](integrations-webhooks.md)<br>`pages/integrations/webhooks/index.astro` | `WebhooksPage` | List | done | not run | 11 |
| [`/settings/access-reviews`](settings-access-reviews.md)<br>`pages/settings/access-reviews.astro` | `AccessReviewPage` | List | done | not run | 12 |
| [`/settings/api-keys`](settings-api-keys.md)<br>`pages/settings/api-keys.astro` | `ApiKeysPage` | List | done | not run | 8 |
| [`/settings/billing`](settings-billing.md)<br>`pages/settings/billing.astro` | `PartnerBillingSettingsPage` | Editor | done | not run | 13 |
| [`/settings/catalog`](settings-catalog.md)<br>`pages/settings/catalog.astro` | `CatalogSettingsPage` | List | done | not run | 11 |
| [`/settings/connected-apps`](settings-connected-apps.md)<br>`pages/settings/connected-apps.astro` | `McpUrlCard`, `ConnectedAppsList` | List | done | not run | 3 |
| [`/settings/custom-fields`](settings-custom-fields.md)<br>`pages/settings/custom-fields.astro` | `CustomFieldsPage` | List | done | not run | 6 |
| [`/settings/deliverable-templates`](settings-deliverable-templates.md)<br>`pages/settings/deliverable-templates.astro` | `DeliverableTemplatesPage` | List | done | not run | 5 |
| [`/settings/enrollment-keys`](settings-enrollment-keys.md)<br>`pages/settings/enrollment-keys.astro` | `EnrollmentKeyManager` | List | done | not run | 8 |
| [`/settings/flow-limits`](settings-flow-limits.md)<br>`pages/settings/flow-limits.astro` | `FlowLimitsSettings` | Editor | done | not run | 2 |
| [`/settings`](settings.md)<br>`pages/settings/index.astro` | `SettingsCatalog` | Overview | done | not run | 5 |
| [`/settings/office-addin-bindings`](settings-office-addin-bindings.md)<br>`pages/settings/office-addin-bindings.astro` | `OfficeAddinBindingsPage` | List | done | not run | 2 |
| [`/settings/organizations/[id]`](settings-organizations-id.md)<br>`pages/settings/organizations/[id].astro` | `OrgSettingsPage` | Editor | done | not run | 19 |
| [`/settings/partner-service-principals`](settings-partner-service-principals.md)<br>`pages/settings/partner-service-principals.astro` | `PartnerServicePrincipalsPage` | List | done | not run | 7 |
| [`/settings/partner`](settings-partner.md)<br>`pages/settings/partner.astro` | `PartnerSettingsPage` | Editor | done | not run | 18 |
| [`/settings/plan`](settings-plan.md)<br>`pages/settings/plan.astro` | `PlanAndFeaturesPage` | Record | done | not run | 4 |
| [`/settings/profile`](settings-profile.md)<br>`pages/settings/profile.astro` | `ProfilePage` | Editor | done | not run | 8 |
| [`/settings/roles`](settings-roles.md)<br>`pages/settings/roles.astro` | `RolesPage` | List | done | not run | 8 |
| [`/settings/sso`](settings-sso.md)<br>`pages/settings/sso.astro` | `SsoProvidersPage` | List | done | not run | 7 |
| [`/settings/ticketing`](settings-ticketing.md)<br>`pages/settings/ticketing.astro` | `TicketingHubPage` | List | done | not run | 17 |
| [`/settings/users`](settings-users.md)<br>`pages/settings/users.astro` | `UsersPage` | List | done | not run | 5 |
| [`/settings/variables`](settings-variables.md)<br>`pages/settings/variables.astro` | `TenantVariablesPage` | List | done | not run | 6 |

## Notes for the reviewer

- Read `docs/agents/settings.md` too.
- Rule 6 is mostly n/a on a settings page.
- `IntegrationsPage` also mounts `WebhooksPage` and `PsaConnectionsPage` as tabs. Mark those two on their own routes.
- `SettingsCatalog` also serves `/settings/ai`, with only the AI cards. That row is in [AI and Wisp](../ai/README.md); cover it in `settings.md` here.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/integrations`: Overview, not Editor. Reason: opens on connection health for partner users; most other tabs are editors.
- `/settings/plan`: Record, not Editor. Reason: read-only facts of one plan and its features; no form.
- `/settings/ticketing`: List, not Editor. Reason: opens on the ticket statuses list; some other tabs are forms.

Each number in "Open findings" counts the page's own findings; the faults below come on top. A page can also have a finding that is a case of a fault without being listed under it; that finding names the number of the fault.

## Shared faults

Described once here; the page files refer to them by number.

1. **The page header is written by hand.** Title, text and buttons are drawn in the page. Rule 13. Cost: C. Size: S. Belongs to: this area. Fix: `PageHeader`.
   Pages: All pages except `/integrations`, `/settings/plan`.
2. **Overlays are written by hand.** They are boxes over the page without the shared behaviour for focus, Escape and unsaved changes; most are in `no-fixed-inset-overlay` of `apps/web/src/lib/__tests__/baselines/`. Rule 14. Cost: C. Size: S. Belongs to: this area. Fix: `Dialog`, `Drawer` or `ConfirmDialog`.
   Pages: `/settings/users`, `/settings/roles`, `/settings/sso`, `/settings/access-reviews`, `/settings/api-keys`, `/settings/partner-service-principals`, `/settings/catalog`, `/settings/ticketing`, `/settings/deliverable-templates`, `/settings/custom-fields`, `/settings/profile`, `/settings/enrollment-keys`, `/settings/office-addin-bindings`, `/integrations`, `/settings/organizations/[id]`, `/settings/billing`.
3. **A question is asked with the browser's own box.** Rule 14. Cost: C. Size: S. Belongs to: this area. Fix: `ConfirmDialog`.
   Pages: `/settings/access-reviews`, `/settings/ticketing`, `/integrations`, `/settings/organizations/[id]`, `/settings/partner`.
4. **Dates and times follow the browser, not the choice of the person.** Rule 4. Cost: C. Size: S. Belongs to: this area. Fix: the formatters of `lib/dateTimeFormat`.
   Pages: `/settings/users`, `/settings/roles`, `/settings/sso`, `/settings/api-keys`, `/integrations/psa`, `/settings/profile`, `/settings/organizations/[id]`.
5. **English text or stored codes in every language.** Rule 4. Cost: C. Size: S. Belongs to: this area. Fix: locale keys.
   Pages: `/settings/roles`, `/settings/sso`, `/settings/access-reviews`, `/settings/api-keys`, `/settings/partner-service-principals`, `/settings/catalog`, `/settings/ticketing`, `/settings/custom-fields`, `/settings/profile`, `/settings/connected-apps`, `/integrations`, `/settings/organizations/[id]`.
6. **An error without Retry.** The only way out is to reload the page. Rule 15. Cost: B. Size: S. Belongs to: S1. Fix: `ErrorState` with Retry.
   Pages: `/settings/sso`, `/settings/ticketing`, `/settings/deliverable-templates`, `/settings/custom-fields`, `/settings/profile`, `/settings/variables`, `/settings/connected-apps`, `/integrations`, `/settings/organizations/[id]`, `/settings/partner`, `/settings/billing`, `/settings/flow-limits`.
7. **A failed read is drawn as "none", "not configured" or an empty form.** The person reads a wrong fact, and in some places a Save then writes the empty form over what was stored. Where that happens the page file has a finding of its own. Rule 15. Cost: A. Size: S. Belongs to: S1. Fix: keep "could not be read" apart from "empty": `ErrorState` with Retry in place of the list or the form, and no Save before a good read.
   Pages: `/settings/users`, `/settings/sso`, `/settings/access-reviews`, `/settings/ticketing`, `/settings/profile`, `/integrations`, `/settings/organizations/[id]`, `/settings/partner`.
8. **No access looks like a failed load.** A refusal by the server is shown as "Failed to load", often with a Retry that can never work. Rule 15. Cost: B. Size: S. Belongs to: S1. Fix: `AccessDenied` when the server refuses.
   Pages: `/settings/sso`, `/settings/access-reviews`, `/settings/api-keys`, `/settings/partner-service-principals`, `/integrations/psa`, `/settings/ticketing`, `/settings/deliverable-templates`, `/settings/custom-fields`, `/settings/variables`, `/settings/connected-apps`, `/settings/office-addin-bindings`, `/integrations`, `/settings/organizations/[id]`, `/settings/billing`.
9. **Search, filters, page or open row are not in the address.** A reload, Back or a shared link loses them. Rule 12. Cost: B. Size: S. Belongs to: F1. Fix: `useHashState`; for a list with several filters, the shared filter bar.
   Pages: All pages except `/settings/profile`, `/settings/connected-apps`, `/settings/office-addin-bindings`, `/settings/plan`.
10. **With all organizations in view, a row does not say whose it is.** Rule 10. Cost: B. Size: S. Belongs to: this area. Fix: an Organization column with `EntityLink`.
   Pages: `/settings/sso`, `/integrations/webhooks`, `/settings/ticketing`, `/settings/deliverable-templates`, `/settings/enrollment-keys`, `/integrations`.
11. **Names are plain text.** A person, an organization or a site does not open what it names. Rule 2. Cost: C. Size: S. Belongs to: this area. Fix: `EntityLink`.
   Pages: `/settings/users`, `/settings/roles`, `/settings/sso`, `/settings/access-reviews`, `/settings/api-keys`, `/integrations/webhooks`, `/integrations/psa`, `/settings/catalog`, `/settings/ticketing`, `/settings/custom-fields`, `/settings/enrollment-keys`, `/settings/variables`, `/settings/office-addin-bindings`, `/integrations`, `/settings/organizations/[id]`, `/settings/partner`, `/settings/billing`.
12. **Lists have no sorting and no pages.** The tables are written by hand. Rule 13. Cost: C. Size: M. Belongs to: this area. Fix: `SortableTh`, and pages from the server where the list can grow.
   Pages: `/settings/users`, `/settings/roles`, `/settings/sso`, `/settings/access-reviews`, `/settings/partner-service-principals`, `/integrations/webhooks`, `/integrations/psa`, `/settings/ticketing`, `/settings/deliverable-templates`, `/settings/custom-fields`, `/settings/enrollment-keys`, `/settings/variables`, `/settings/connected-apps`, `/settings/office-addin-bindings`, `/integrations`, `/settings/organizations/[id]`, `/settings/billing`.
13. **Buttons are offered that the server always refuses.** A person without the right learns it only after the click. Rule 9. Cost: B. Size: S. Belongs to: this area. Fix: hide or disable them, with the reason.
   Pages: `/settings/partner-service-principals`, `/integrations/psa`, `/settings/catalog`, `/settings/deliverable-templates`, `/settings/enrollment-keys`, `/settings/variables`, `/settings/connected-apps`, `/integrations`, `/settings/partner`.
14. **The page cannot be found by the words people use.** The search over settings and the command palette look only at the name and the description of an entry; other words exist only for pages in the sidebar. Rule 11. Cost: B. Size: S. Belongs to: this area. Fix: a field for search words in `lib/settingsCatalog.ts`, read by both searches.
   Pages: `/settings/users`, `/settings/roles`, `/settings/sso`, `/settings/api-keys`, `/settings/partner-service-principals`, `/integrations/webhooks`, `/integrations/psa`, `/settings/ticketing`, `/settings/custom-fields`, `/settings/profile`, `/settings/enrollment-keys`, `/settings/variables`, `/settings/connected-apps`, `/settings`, `/integrations`, `/settings/organizations/[id]`, `/settings/partner`, `/settings/billing`.
15. **"This organization only" is refused when all organizations are open.** The form has no field to choose the organization, and the server asks for one. Rule 10. Cost: B. Size: S. Belongs to: this area. Fix: the organization picker that the intake forms and the PSA form have.
   Pages: `/integrations/webhooks`, `/settings/ticketing`, `/settings/deliverable-templates`.

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | Shared fault 7 (8 pages) | 15 | A failed read is drawn as "none", "not configured" or an empty form. | A | S | |
| 2 | [`/settings/users`](settings-users.md) F1 | 10 | With a customer selected, the page still lists the MSP's own staff and calls them users of "your organization"; nothing says whose users these are. | A | S | |
| 3 | [`/settings/roles`](settings-roles.md) F1 | 9 | Cloning a role that inherits from another, with nothing changed but the name, says "Role cloned", but the copy has no parent and lacks the inherited permissions the window showed. | A | S | |
| 4 | [`/settings/roles`](settings-roles.md) F2 | 15 | When the users of a role cannot be read, the window says "No users are assigned to this role"; the error is only in a banner behind it (shared fault 7). | A | S | |
| 5 | [`/settings/roles`](settings-roles.md) F3 | 15 | When the inherited permissions cannot be read, their boxes are drawn as not granted, without a message (shared fault 7). | A | S | |
| 6 | [`/settings/sso`](settings-sso.md) F1 | 10 | With all organizations selected, the providers of customers are not read, and the page says "No SSO providers configured" or lists only the partner-wide ones, without a word. | A | S | |
| 7 | [`/settings/sso`](settings-sso.md) F2 | 9 | A partner-wide provider offers "Auto-provision users", ticked, and a default role, but neither has any effect: a person without an account is told an invitation is needed. | A | S | |
| 8 | [`/settings/sso`](settings-sso.md) F3 | 15 | When the details of a provider cannot be read, Edit still opens, as an empty form with default values; once a name is typed, Save writes them over the stored settings. | A | S | |
| 9 | [`/settings/sso`](settings-sso.md) F5 | 9 | The test answers "Connection successful. Provider configuration is valid" though it only reads the issuer's public document; client id, secret and callback address are not tried. | A | S | |
| 10 | [`/settings/access-reviews`](settings-access-reviews.md) F1 | 9 | Several reviewers can be ticked, but only the first is stored; with none ticked you become the reviewer. The page says neither. | A | S | |
| 11 | [`/settings/access-reviews`](settings-access-reviews.md) F2 | 9 | When the message to the reviewer fails after a review is created, the error is cleared at once and the window closes as if all went well. | A | S | |
| 12 | [`/settings/access-reviews`](settings-access-reviews.md) F3 | 10 | The choice "Scope" changes nothing: an MSP user always gets a review of MSP staff, never of the selected customer. | A | S | |
| 13 | [`/settings/access-reviews`](settings-access-reviews.md) F4 | 9 | When Complete is refused, the page says only "Failed to complete review", behind the window; the reason from the server is dropped. | A | S | |
| 14 | [`/settings/api-keys`](settings-api-keys.md) F1 | 9 | Most of the scopes that can be given to a key open nothing: "Run scripts on devices", "View and download reports", alerts and users have no address that takes a key, and "Create, update and delete devices" only writes custom fields. | A | S | |
| 15 | [`/settings/api-keys`](settings-api-keys.md) F3 | 10 | With all organizations selected, neither the list nor the details say which customer a key belongs to, though the API sends it; the wrong customer's key can be revoked (shared fault 10). | A | S | |
| 16 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F1 | 3 | Disable works at the first click, without asking, and the page has no way to enable the principal again, though the server accepts it. | A | S | |
| 17 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F2 | 14 | Rotate and Revoke cut a key off at the first click, without asking; the same two actions on the API keys page do ask. | A | S | |
| 18 | [`/integrations/webhooks`](integrations-webhooks.md) F1 | 9 | The help says a test "sends a sample payload for the selected event", but every test sends the same fixed message, so a receiver built against it breaks on the first real event. | A | S | |
| 19 | [`/integrations/psa`](integrations-psa.md) F1 | 9 | "Default project or queue" is explained as "Used when creating tickets from Breeze alerts", but nothing reads it. | A | S | |
| 20 | [`/integrations/psa`](integrations-psa.md) F3 | 15 | When the details of a connection cannot be read, Edit opens an empty Jira form without a message, and what is typed there is saved into the stored connection. | A | S | |
| 21 | [`/integrations/psa`](integrations-psa.md) F4 | 15 | When the tickets cannot be read, the page says there are no alert tickets (shared fault 7). | A | S | |
| 22 | [`/integrations/psa`](integrations-psa.md) F5 | 9 | The connection test says success and hides the server's warning that alert ticketing could not be resumed; the banner for a paused connection asks for this very test. | A | S | |
| 23 | [`/settings/catalog`](settings-catalog.md) F1 | 9 | "Default markup" is explained as the start price for imports, but the import windows on this page ignore it and fill in the list price. | A | S | |
| 24 | [`/settings/catalog`](settings-catalog.md) F2 | 9 | Turning off "Auto-tax hardware items" has no effect on imports from this page: the items are always taxable. | A | S | |
| 25 | [`/settings/catalog`](settings-catalog.md) F3 | 3 | Whether an item is taxable cannot be seen or changed here, every new item is taxable, and the value goes onto quote lines. | A | S | |
| 26 | [`/settings/catalog`](settings-catalog.md) F5 | 15 | When an item's details cannot be read, a short message appears, but the editor goes on to say no organization has its own price: "every organization is billed the base price" (shared fault 7). | A | S | |
| 27 | [`/settings/ticketing`](settings-ticketing.md) F1 | 9 | Changing the inbound address a second time cuts off the address customers were using, though the question says "Customers using your current address will still reach you." | A | S | |
| 28 | [`/settings/ticketing`](settings-ticketing.md) F3 | 9 | Typing "4h" as an SLA target saves 4 minutes, and "abc" clears the target; both say "Priorities and SLAs saved". | A | S | |
| 29 | [`/settings/ticketing`](settings-ticketing.md) F4 | 15 | A routing rule that uses a switched-off category shows "Any" or "No change", though the rule still has it. | A | S | |
| 30 | [`/settings/ticketing`](settings-ticketing.md) F5 | 15 | The default triage organization shows "None" when the organizations cannot be read, though one is set (shared fault 7). | A | S | |
| 31 | [`/settings/deliverable-templates`](settings-deliverable-templates.md) F1 | 15 | A deliverable's checklist template shows "None" when that template was switched off or the list failed to load (shared fault 7). | A | S | |
| 32 | [`/settings/custom-fields`](settings-custom-fields.md) F1 | 9 | With all organizations open, choosing "This organization only" creates the field for every organization, and says it was created. | A | S | |
| 33 | [`/settings/custom-fields`](settings-custom-fields.md) F2 | 15 | When the fields cannot be read, the page shows the error and also "No custom fields defined yet." (shared fault 7). | A | S | |
| 34 | [`/settings/custom-fields`](settings-custom-fields.md) F4 | 6 | Every letter typed in the search replaces the whole page with a spinner, and the search box loses the cursor. | A | S | |
| 35 | [`/settings/profile`](settings-profile.md) F1 | 9 | Choosing "Use organization default" as the remote tool says "Preferred remote tool saved.", but the old tool stays in use. | A | S | |
| 36 | [`/settings/profile`](settings-profile.md) F2 | 15 | When the profile cannot be read, the page says the authenticator app is "Disabled" and offers to enable it, also to somebody who uses it (shared fault 7). | A | S | |
| 37 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F1 | 5 | "Delete expired" deletes the expired keys of every customer the person can reach, also when one customer is selected and only its keys are listed; the question does not say so, and it cannot be undone. Only keys behind a working installer link are kept. | A | S | |
| 38 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F2 | 9 | Rotating an expired key hands out a new key that has already expired; the page then says "Save this enrollment key now". | A | S | |
| 39 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F3 | 9 | The question before a rotate does not say that installers already made but not used stop working, that the short link changes and that the use count returns to 0. | A | S | |
| 40 | [`/settings/variables`](settings-variables.md) F1 | 15 | When the variables cannot be read, the page shows the error and also "No variables yet"; after changing customer it keeps showing the previous customer's variables (shared fault 7). | A | S | |
| 41 | [`/integrations`](integrations.md) F1 | 5 | On the Microsoft 365 tab, choosing an organization in the table of old consents leaves the previous organization's connection on screen under the new organization's name; Save and Disconnect then act on the new one. | A | S | |
| 42 | [`/integrations`](integrations.md) F2 | 15 | When the TD SYNNEX settings cannot be read, both tabs show "Not configured" and an empty form with Save active; Save then deletes the stored customer number, e-mail and password, or clears the account number, and switches the connection off (shared fault 7). | A | S | |
| 43 | [`/integrations`](integrations.md) F3 | 15 | When the saved mappings of a UniFi controller cannot be read, every site shows "Not mapped"; "Save mappings" then deletes the stored mappings (shared fault 7). | A | S | |
| 44 | [`/integrations`](integrations.md) F4 | 9 | Google Workspace and the older Microsoft 365 form say "leave blank to keep the stored" key or secret, but every save without it is refused. | A | S | |
| 45 | [`/integrations`](integrations.md) F5 | 15 | Google Workspace shows a green "Active" also when Breeze's own check has found the connection broken; the overview says the opposite. | A | S | |
| 46 | [`/integrations`](integrations.md) F6 | 15 | With all organizations selected, Google Workspace shows a raw error about a missing organization, "Inactive" and an empty form. | A | S | |
| 47 | [`/integrations`](integrations.md) F7 | 10 | With one organization selected, the Pax8 tab, marked partner-wide, lists only that organization's subscriptions without saying so, and says "No subscriptions yet. Run a sync" when it has none. | A | S | |
| 48 | [`/integrations`](integrations.md) F10 | 15 | When the accounts of one backup connection cannot be read, every connection says "0 unmapped customers" and "No customers discovered yet. Run a sync." (shared fault 7). | A | S | |
| 49 | [`/integrations`](integrations.md) F11 | 9 | The Microsoft 365 Read card says "Connection retest completed." in green also when the test found the connection degraded. | A | S | |
| 50 | [`/integrations`](integrations.md) F13 | 9 | Changing the organization of a backup account deletes its stored devices and backup history at once, without a question; EDR asks first. | A | S | |
| 51 | [`/integrations`](integrations.md) F14 | 9 | QuickBooks, UniFi, Stripe and Google Workspace are disconnected on one click, without a question, though stored keys and mappings go with it; Xero asks. | A | S | |
| 52 | [`/integrations`](integrations.md) F15 | 9 | When a Pax8 subscription is linked to a new contract line and the link fails, pressing Link again adds a second line to the contract. | A | S | |
| 53 | [`/settings/organizations/[id]`](settings-organizations-id.md) F1 | 9 | On Notifications, "Test" for Slack says "Test sent to" the channel, but nothing is sent. | A | S | |
| 54 | [`/settings/organizations/[id]`](settings-organizations-id.md) F3 | 15 | When log forwarding cannot be read, the tab shows it switched off with an empty address, and Save then switches it off and drops the stored set-up (shared fault 7). | A | S | |
| 55 | [`/settings/organizations/[id]`](settings-organizations-id.md) F4 | 9 | Saving one card reloads the whole page and throws away unsaved edits in the other cards. | A | S | |
| 56 | [`/settings/organizations/[id]`](settings-organizations-id.md) F6 | 15 | Pressing Save on Branding before the stored values arrive erases the customer's own CSS. | A | S | |
| 57 | [`/settings/organizations/[id]`](settings-organizations-id.md) F9 | 9 | "Resend" and "Invite pending" always say the invitation was sent, also when no e-mail went out or people were skipped. | A | S | |
| 58 | [`/settings/organizations/[id]`](settings-organizations-id.md) F11 | 15 | Active tunnels show no target, no device and no real amount of data: the page reads fields the server does not send. | A | S | |
| 59 | [`/settings/organizations/[id]`](settings-organizations-id.md) F13 | 13 | Remote Access shows only the first 50 sites and does not say so, so later sites cannot be given a rule. | A | S | |
| 60 | [`/settings/partner`](settings-partner.md) F2 | 9 | An emptied company name, marked required, is saved with a success message, and the old name stays. | A | S | |
| 61 | [`/settings/partner`](settings-partner.md) F3 | 9 | The AI budget fields rewrite the amount to two decimals at every key, so typing 50 does not give 50. | A | S | |
| 62 | [`/settings/partner`](settings-partner.md) F4 | 9 | On a server that manages domains itself, a waiting domain says it "becomes usable once your mail server accepts a test message", but the button for the test is hidden until the domain is verified. | A | S | |
| 63 | [`/settings/partner`](settings-partner.md) F5 | 9 | "Reset to default" on an e-mail template erases the saved text at once, without a question. | A | S | |
| 64 | [`/settings/partner`](settings-partner.md) F6 | 9 | In the box for allowed addresses Enter does nothing, so a second address can only be pasted. | A | S | |
| 65 | [`/settings/billing`](settings-billing.md) F3 | 9 | Every wrong value on Payments gives the same message about days and a cap amount, also when a reminder or a fee is wrong. | A | S | |
| 66 | [`/settings/billing`](settings-billing.md) F5 | 15 | When the work types cannot be read, the table of rates loses their columns; the error is only in the card below (shared fault 7). | A | S | |
| 67 | [`/settings/sso`](settings-sso.md) F4 | 9 | "Test Connection" while editing tests the saved provider, not what was typed, and closing the result throws the unsaved changes away. | A | M | |
| 68 | [`/settings/api-keys`](settings-api-keys.md) F2 | 13 | Search, status filter and "50 of 50 keys" cover only the page on screen; a key on page 2 gives "No API keys found". | A | M | |
| 69 | [`/integrations/psa`](integrations-psa.md) F2 | 9 | "Pause" stops nothing: alert tickets, tests and the import of companies keep working on a paused connection. | A | M | |
| 70 | [`/settings/catalog`](settings-catalog.md) F4 | 13 | At 200 items the page says "Use search to narrow the list", but the search looks only at those 200. | A | M | |
| 71 | [`/settings/custom-fields`](settings-custom-fields.md) F3 | 9 | Minimum length and pattern are saved but never checked, and "Required" only adds a mark; a value that breaks them is accepted. | A | M | |
| 72 | [`/settings/profile`](settings-profile.md) F3 | 15 | Somebody whose second factor is a text message sees "Authenticator app: Disabled" and nothing about the phone, and cannot change it here. | A | M | |
| 73 | [`/settings/variables`](settings-variables.md) F2 | 9 | Delete does not say that scripts use the variable; neither the page nor the server checks it, and the question is only a second click on the same button. | A | M | |
| 74 | [`/integrations`](integrations.md) F8 | 13 | Pax8 shows only the 100 subscriptions seen last, without saying there are more, and has no search. | A | M | |
| 75 | [`/integrations`](integrations.md) F9 | 15 | The overview says "All connections are healthy" also to a person who may not see the connections that have problems. | A | M | |
| 76 | [`/integrations`](integrations.md) F16 | 13 | In an organization with more than 200 devices, an EDR endpoint cannot be linked to a device that is not in the first 200; the picker has no search. | A | M | |
| 77 | [`/settings/organizations/[id]`](settings-organizations-id.md) F2 | 9 | Nothing set on Notifications is used: sender, mail server, Slack, webhooks and the table per alert type are saved and no code reads them. An organization that never set them sees invented values as if stored. | A | M | |
| 78 | [`/settings/organizations/[id]`](settings-organizations-id.md) F5 | 9 | Fields "Managed by partner" on Notifications show the organization's own or a made-up value, not the partner's; Save is then refused, and because every save sends all settings, a save on another tab can be refused for the same reason. | A | M | |
| 79 | [`/settings/organizations/[id]`](settings-organizations-id.md) F7 | 15 | Remote Access says "No remote access policy assigned" for every site, because it waits for a value the server does not send. | A | M | |
| 80 | [`/settings/organizations/[id]`](settings-organizations-id.md) F8 | 9 | In the AI budget, setting "AI enabled" or the approval mode back to Default, or clearing the limit on turns or messages, says "saved", but the old value returns; only the two amounts of money can be cleared. | A | M | |
| 81 | [`/settings/organizations/[id]`](settings-organizations-id.md) F10 | 10 | Approval Security, opened from one organization, edits the rule for all organizations; only a small note says so. | A | M | |
| 82 | [`/settings/partner`](settings-partner.md) F1 | 9 | Notifications saves a sender, a reply address, a mail server and a Slack channel, but nothing uses them; mail always goes through the server's own settings. | A | M | |
| 83 | [`/settings/billing`](settings-billing.md) F1 | 9 | A billing profile is archived on one click, and organizations that use it move to the default rates without a word. | A | M | |
| 84 | Shared fault 6 (12 pages) | 15 | An error without Retry. | B | S | |
| 85 | Shared fault 8 (14 pages) | 15 | No access looks like a failed load. | B | S | |
| 86 | Shared fault 9 (20 pages) | 12 | Search, filters, page or open row are not in the address. | B | S | |
| 87 | Shared fault 10 (6 pages) | 10 | With all organizations in view, a row does not say whose it is. | B | S | |
| 88 | Shared fault 13 (9 pages) | 9 | Buttons are offered that the server always refuses. | B | S | |
| 89 | Shared fault 14 (18 pages) | 11 | The page cannot be found by the words people use. | B | S | |
| 90 | Shared fault 15 (3 pages) | 10 | "This organization only" is refused when all organizations are open. | B | S | |
| 91 | [`/settings/users`](settings-users.md) F2 | 9 | In Edit on your own row you can choose another role, and the server always refuses it. | B | S | |
| 92 | [`/settings/users`](settings-users.md) F3 | 10 | The list does not show which organizations a person can reach; Edit has to be opened for each one, though the list already has the data. | B | S | |
| 93 | [`/settings/roles`](settings-roles.md) F4 | 9 | Clone on Partner Admin is offered and always refused, after the form has been filled in. | B | S | |
| 94 | [`/settings/roles`](settings-roles.md) F6 | 9 | While editing, the parent list also offers roles of the other kind, which the server refuses. | B | S | |
| 95 | [`/settings/roles`](settings-roles.md) F7 | 10 | With a customer selected, the list mixes MSP roles and that customer's roles and does not say which is which. | B | S | |
| 96 | [`/settings/roles`](settings-roles.md) F8 | 7 | The permissions of a custom role can be seen only by opening Edit; only system rows expand. | B | S | |
| 97 | [`/settings/sso`](settings-sso.md) F6 | 9 | While editing a partner-wide provider, its stored default role is missing from the list, which offers a customer's roles instead; the server refuses those. | B | S | |
| 98 | [`/settings/sso`](settings-sso.md) F7 | 9 | "Test Connection" while adding a provider does nothing when clicked. | B | S | |
| 99 | [`/settings/access-reviews`](settings-access-reviews.md) F5 | 15 | On its due date a review already reads "1 day overdue"; "Due today" can never appear. | B | S | |
| 100 | [`/settings/access-reviews`](settings-access-reviews.md) F6 | 15 | A finished review still shows "days overdue" in the list. | B | S | |
| 101 | [`/settings/access-reviews`](settings-access-reviews.md) F7 | 9 | Every single decision reloads the review: the filter goes back to "all", the selection is cleared and reasons typed for other rows are lost. | B | S | |
| 102 | [`/settings/access-reviews`](settings-access-reviews.md) F9 | 15 | When creating a review is refused and there are none yet, the page becomes an error page and what was typed is gone. | B | S | |
| 103 | [`/settings/access-reviews`](settings-access-reviews.md) F10 | 7 | A person's row shows three permissions and "+N more", which cannot be opened, so the decision is made without seeing the rest. | B | S | |
| 104 | [`/settings/api-keys`](settings-api-keys.md) F4 | 15 | An expired key keeps reading "Active" until somebody tries to use it. | B | S | |
| 105 | [`/settings/api-keys`](settings-api-keys.md) F5 | 9 | When copying a new key fails, nothing is said, though the key is shown only once. | B | S | |
| 106 | [`/settings/api-keys`](settings-api-keys.md) F6 | 7 | Who created a key is not shown, though the API sends it. | B | S | |
| 107 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F3 | 15 | An expired principal or key still reads "active", and expiry, last use and rate limit are not shown, though all are loaded. | B | S | |
| 108 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F4 | 9 | Save without a name or scope, and Issue without a key name, do nothing and say nothing. | B | S | |
| 109 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F5 | 9 | Issue key does not offer an expiry or a rate limit, though the server accepts both. | B | S | |
| 110 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F6 | 9 | When copying a new key fails, nothing is said, though the key is shown only once. | B | S | |
| 111 | [`/integrations/webhooks`](integrations-webhooks.md) F2 | 2 | For a webhook that covers all organizations, the Organization column of the history shows a raw ID. | B | S | |
| 112 | [`/integrations/webhooks`](integrations-webhooks.md) F3 | 15 | Deliveries older than 90 days (by default) are deleted; the page then says "No delivery attempts yet" while the row still counts successes and failures. | B | S | |
| 113 | [`/integrations/webhooks`](integrations-webhooks.md) F6 | 15 | A delivery that waits for another try is shown as plain "Pending", without the number of tries or the next one, though the API returns both. | B | S | |
| 114 | [`/integrations/webhooks`](integrations-webhooks.md) F7 | 9 | Test and Retry are offered on a disabled webhook and are always refused. | B | S | |
| 115 | [`/integrations/webhooks`](integrations-webhooks.md) F8 | 15 | A refused Retry replaces the whole delivery history with an error panel. | B | S | |
| 116 | [`/integrations/webhooks`](integrations-webhooks.md) F9 | 12 | Testing a webhook reloads the page and clears the search and the status filter. | B | S | |
| 117 | [`/integrations/psa`](integrations-psa.md) F6 | 9 | "Test connection" in the Add window does nothing when clicked. | B | S | |
| 118 | [`/integrations/psa`](integrations-psa.md) F7 | 9 | The provider can be changed while editing, but the change is dropped without a word. | B | S | |
| 119 | [`/integrations/psa`](integrations-psa.md) F10 | 4 | A ticket that was never created is still listed as "Ticket" with a number made from Breeze's own row ID. | B | S | |
| 120 | [`/integrations/psa`](integrations-psa.md) F11 | 15 | The ticket activity counts states such as "Rejected" or "Ambiguous company link", then lists only three states and can say none need attention. | B | S | |
| 121 | [`/integrations/psa`](integrations-psa.md) F12 | 9 | Adding, editing, pausing and deleting a connection give no message when they work. | B | S | |
| 122 | [`/integrations/psa`](integrations-psa.md) F13 | 14 | Testing from the edit window closes it and loses unsaved changes to the name or the queue. | B | S | |
| 123 | [`/settings/catalog`](settings-catalog.md) F6 | 15 | After an import made in the view Archived, active items appear under "Archived" with a Restore action. | B | S | |
| 124 | [`/settings/catalog`](settings-catalog.md) F7 | 15 | When the partner's currency cannot be read, every price and margin shows "—", as if no price was set. | B | S | |
| 125 | [`/settings/catalog`](settings-catalog.md) F9 | 14 | Escape, Cancel or a click outside closes the item editor and drops unsaved changes without asking. | B | S | |
| 126 | [`/settings/ticketing`](settings-ticketing.md) F2 | 4 | A checklist template that was switched off wears a badge that reads "Active". | B | S | |
| 127 | [`/settings/ticketing`](settings-ticketing.md) F6 | 9 | The arrows that order statuses often appear to do nothing: they swap with the next status of all, which may be in another table. | B | S | |
| 128 | [`/settings/ticketing`](settings-ticketing.md) F7 | 9 | "Re-test" on a Microsoft 365 mailbox says nothing about its result, good or bad. | B | S | |
| 129 | [`/settings/ticketing`](settings-ticketing.md) F8 | 15 | The fallback assignee reads "Unavailable user" when only the list of people failed to load. | B | S | |
| 130 | [`/settings/ticketing`](settings-ticketing.md) F9 | 4 | The Categories tab says "SLA enforcement arrives with the SLA engine", but category targets already count. | B | S | |
| 131 | [`/settings/ticketing`](settings-ticketing.md) F11 | 9 | "Inbound address copied" appears also when nothing was copied. | B | S | |
| 132 | [`/settings/ticketing`](settings-ticketing.md) F12 | 9 | Disconnecting a support mailbox happens on one click, without a question. | B | S | |
| 133 | [`/settings/ticketing`](settings-ticketing.md) F13 | 9 | A canned response and a checklist step are deleted on one click. | B | S | |
| 134 | [`/settings/deliverable-templates`](settings-deliverable-templates.md) F2 | 9 | Emptying "lead days" or "grace days" saves 7 and 14, and says the deliverable was saved. | B | S | |
| 135 | [`/settings/deliverable-templates`](settings-deliverable-templates.md) F3 | 9 | A deliverable is deleted from a set on one click. | B | S | |
| 136 | [`/settings/custom-fields`](settings-custom-fields.md) F5 | 9 | Choices of a dropdown with an empty label or value are dropped without a word, and two empty rows pass the check for "at least 2 choices". | B | S | |
| 137 | [`/settings/profile`](settings-profile.md) F4 | 9 | After a password change the page says only "Password changed successfully", though every session ends, this one too, and live remote sessions close. | B | S | |
| 138 | [`/settings/profile`](settings-profile.md) F5 | 9 | The strength meter can call a password without a number "Good", and the server then refuses it; the form names only the rule for length. | B | S | |
| 139 | [`/settings/profile`](settings-profile.md) F7 | 9 | A refused password change clears all three fields, so one mistyped password means typing everything again. | B | S | |
| 140 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F4 | 15 | Deleting the last key on the last page shows "No enrollment keys found. Create one to get started." while earlier pages still hold keys. | B | S | |
| 141 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F5 | 9 | The form shows product defaults as "(org default)" when the defaults of that organization were not read. | B | S | |
| 142 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F6 | 9 | When copying a key fails, nothing is said, though the key is shown only once. | B | S | |
| 143 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F7 | 4 | "Expires" shows only a date, although a key can last an hour. | B | S | |
| 144 | [`/settings/variables`](settings-variables.md) F3 | 15 | A variable whose stored value cannot be read shows an empty value, as if it were empty. | B | S | |
| 145 | [`/settings/variables`](settings-variables.md) F4 | 6 | A customer's value and the value for all organizations with the same key are both listed, and nothing says which one applies. | B | S | |
| 146 | [`/settings/connected-apps`](settings-connected-apps.md) F1 | 15 | The address for connecting an AI client disappears without a word when its check fails; a failed copy is silent too. | B | S | |
| 147 | [`/settings`](settings.md) F1 | 11 | "webhooks" and "psa" in the command palette lead to other pages: the notifications of Partner Settings, and Tickets. | B | S | |
| 148 | [`/integrations`](integrations.md) F12 | 15 | When the Microsoft 365 consents cannot be read, the heading says no tenant is connected; on the page that confirms a tenant, every failed read is shown as "expired". | B | S | |
| 149 | [`/integrations`](integrations.md) F17 | 15 | A search in the TD SYNNEX price file without a match says "No price rows yet. Run a sync", also when the file is loaded; at most 50 rows are shown without a word. | B | S | |
| 150 | [`/integrations`](integrations.md) F18 | 15 | On SentinelOne the coverage counts are those of the organization in the header, though the tab says partner-wide, and "High/Critical" also counts solved threats. | B | S | |
| 151 | [`/integrations`](integrations.md) F19 | 15 | A backup connection that was switched off or needs a new sign-in can still show a green "Active"; before the first sync the card shows 0 customers and 0 devices. | B | S | |
| 152 | [`/integrations`](integrations.md) F20 | 15 | A backup account nobody has decided on is labelled "keep unmapped", the words for a deliberate choice. | B | S | |
| 153 | [`/integrations`](integrations.md) F23 | 9 | After "Sync now" the SentinelOne tab turns into a spinner, resets typed fields and never says how the sync ended; UniFi says "started" and keeps showing the old one. | B | S | |
| 154 | [`/integrations`](integrations.md) F24 | 15 | After a connection is repaired, the overview and the badges in the side list keep the old problem until the page is reloaded. | B | S | |
| 155 | [`/integrations`](integrations.md) F25 | 4 | In the accounting mapping the column with Confirm, Unlink and Sync is headed "Income account", and a row that is not linked shows its state as "Unlink". | B | S | |
| 156 | [`/settings/organizations/[id]`](settings-organizations-id.md) F14 | 1 | The "Contract" card on General says "No contract dates set" although the customer has contracts. | B | S | |
| 157 | [`/settings/organizations/[id]`](settings-organizations-id.md) F15 | 9 | Disabling a portal user, an allow rule's Delete and closing a tunnel happen on one click, without a question. | B | S | |
| 158 | [`/settings/organizations/[id]`](settings-organizations-id.md) F17 | 9 | The currency can be changed while the summary of what that affects is still loading or could not be read; when the payment settings cannot be read, reminders and automatic payment disappear without a word. | B | S | |
| 159 | [`/settings/organizations/[id]`](settings-organizations-id.md) F19 | 11 | "Contacts" and "Cloud tenants" look like tabs but leave the page; "Cloud tenants" also switches the organization in the header. | B | S | |
| 160 | [`/settings/partner`](settings-partner.md) F10 | 9 | Any Save writes UTC, MM/DD/YYYY, 12 hours and English as chosen values, though nobody chose them; the PDFs of reports then change their date format. | B | S | |
| 161 | [`/settings/partner`](settings-partner.md) F11 | 9 | The choice of a theme (Light, Dark, System) on Branding is saved, but nothing reads it. | B | S | |
| 162 | [`/settings/partner`](settings-partner.md) F12 | 9 | "Back to list" drops unsaved edits of an e-mail template without a question. | B | S | |
| 163 | [`/settings/partner`](settings-partner.md) F13 | 15 | A failed refresh in the background replaces Sender Addresses with an error and drops what was typed. | B | S | |
| 164 | [`/settings/partner`](settings-partner.md) F14 | 9 | "Copied" appears also when the copy failed; a domain that is refused is cleared from its field. | B | S | |
| 165 | [`/settings/partner`](settings-partner.md) F15 | 4 | Prices of a model are typed in cents, while the list of models shows dollars. | B | S | |
| 166 | [`/settings/partner`](settings-partner.md) F16 | 14 | The drawers for a model and a connection drop what was typed on close, without a question. | B | S | |
| 167 | [`/settings/billing`](settings-billing.md) F4 | 9 | Saving fees or automatic payment says "Reminder settings saved", and a failure "Could not save reminder settings". | B | S | |
| 168 | [`/settings/billing`](settings-billing.md) F6 | 9 | A work type is archived on one click, though that also removes it as the default of ticket categories; the person learns it afterwards. | B | S | |
| 169 | [`/settings/billing`](settings-billing.md) F8 | 9 | Leaving the page drops unsaved changes without a warning. | B | S | |
| 170 | [`/settings/billing`](settings-billing.md) F9 | 9 | A wrong website on Documents disables Save on Defaults and Agreements, where no reason is shown. | B | S | |
| 171 | [`/settings/billing`](settings-billing.md) F12 | 14 | The drawer of a billing profile drops edits on close without a question. | B | S | |
| 172 | [`/settings/flow-limits`](settings-flow-limits.md) F1 | 9 | Changing the level drops typed numbers without a question. | B | S | |
| 173 | [`/settings/flow-limits`](settings-flow-limits.md) F2 | 15 | The page is empty when Flows is switched off, and shows nothing while the limits load. | B | S | |
| 174 | [`/settings/plan`](settings-plan.md) F1 | 4 | The Limits column shows internal names and bare numbers, such as "maxRepairsPerStep: 2" and "perRunCostCents: 200". | B | S | |
| 175 | [`/settings/plan`](settings-plan.md) F2 | 4 | "No limit" is shown as "—", the same as "nothing known". | B | S | |
| 176 | [`/settings/plan`](settings-plan.md) F3 | 15 | When the limit on devices cannot be read, the page does not say so, and paused enrollment stays unmentioned. | B | S | |
| 177 | [`/settings/roles`](settings-roles.md) F5 | 9 | When the second step of a clone fails, the copy already exists, but the window stays open and the list is not refreshed; pressing the button again makes a second copy. | B | M | |
| 178 | [`/settings/access-reviews`](settings-access-reviews.md) F8 | 5 | When part of a decision for several people fails, the ones that were saved are not shown, and the error is behind the window. | B | M | |
| 179 | [`/integrations/webhooks`](integrations-webhooks.md) F4 | 13 | Only the first 50 webhooks load; the page says "x of 50 webhooks" and the search does not look further. | B | M | |
| 180 | [`/integrations/webhooks`](integrations-webhooks.md) F5 | 13 | Only the newest 50 deliveries load, and the count line does not say there may be more. | B | M | |
| 181 | [`/integrations/psa`](integrations-psa.md) F8 | 9 | Clearing a field such as the user name while editing does not clear it. | B | M | |
| 182 | [`/integrations/psa`](integrations-psa.md) F9 | 13 | The alert tickets list holds the newest 25 but says "x of 25 tickets", and the search looks only at those. | B | M | |
| 183 | [`/settings/catalog`](settings-catalog.md) F8 | 15 | A part of a bundle that is archived, or beyond the first 200 items, is shown as "Unknown item", and the picker offers only loaded items. | B | M | |
| 184 | [`/settings/catalog`](settings-catalog.md) F10 | 14 | In the item editor, prices for an organization and the image save at once while everything else waits for Save. | B | M | |
| 185 | [`/settings/ticketing`](settings-ticketing.md) F14 | 9 | Correcting the label of an intake field changes its key, so a title template that uses it is refused on save. | B | M | |
| 186 | [`/settings/ticketing`](settings-ticketing.md) F15 | 3 | A step in a checklist template cannot be renamed or moved; it has to be deleted and typed again, though the API can do both. | B | M | |
| 187 | [`/settings/ticketing`](settings-ticketing.md) F16 | 14 | Clicking a routing rule opens its editor below all the rules, where it can be off screen. | B | M | |
| 188 | [`/settings/profile`](settings-profile.md) F6 | 9 | "Email cannot be changed. Contact support for assistance.", though the server accepts a change by the person. | B | M | |
| 189 | [`/settings/variables`](settings-variables.md) F5 | 14 | Edit opens above the table, out of sight in a long list. | B | M | |
| 190 | [`/settings/connected-apps`](settings-connected-apps.md) F2 | 9 | The list does not say who authorized an app, so the person who revokes it does not know who is affected. | B | M | |
| 191 | [`/settings`](settings.md) F2 | 11 | The tabs of Integrations, Ticketing, Billing and an organization's settings cannot be found, apart from Payments and the checklists; the tabs of Partner Settings can. | B | M | |
| 192 | [`/integrations`](integrations.md) F21 | 3 | A UniFi controller cannot be removed or edited, though the server can remove it. | B | M | |
| 193 | [`/integrations`](integrations.md) F22 | 3 | The page has no way to disconnect Pax8 or switch it off; the server can store it as inactive, but no route deletes it. | B | M | |
| 194 | [`/settings/organizations/[id]`](settings-organizations-id.md) F12 | 9 | Unsaved edits on AI, Approval Security and Billing are lost without a question; Back, Forward or a link to another tab never asks. | B | M | |
| 195 | [`/settings/organizations/[id]`](settings-organizations-id.md) F16 | 13 | Pax8 stops at 100 orders, 200 products and 100 subscriptions without saying so. | B | M | |
| 196 | [`/settings/partner`](settings-partner.md) F7 | 9 | Date format and time format change only the PDF of a report; no page and no e-mail was found that uses them, and the tab does not say so. | B | M | |
| 197 | [`/settings/partner`](settings-partner.md) F8 | 9 | A wrong remote tool, AI limit or number of devices does not stop Save; the server then refuses all ten tabs at once. | B | M | |
| 198 | [`/settings/partner`](settings-partner.md) F9 | 9 | The Save in the header sends all ten tabs, so it undoes a colleague's change on another tab without a word. | B | M | |
| 199 | [`/settings/partner`](settings-partner.md) F17 | 5 | The number of organizations with their own AI default opens the list of all organizations; switching off a model in use names none of them. | B | M | |
| 200 | [`/settings/billing`](settings-billing.md) F2 | 5 | The menu of every billing profile says "Organization usage is unavailable." as a fixed text; nothing is looked up. | B | M | |
| 201 | [`/settings/billing`](settings-billing.md) F7 | 3 | Archived billing profiles are not shown, and neither they nor archived work types can be restored. | B | M | |
| 202 | [`/settings/billing`](settings-billing.md) F10 | 9 | Save sends every field of three tabs, so it undoes a colleague's change without a word. | B | M | |
| 203 | Shared fault 1 (22 pages) | 13 | The page header is written by hand. | C | S | |
| 204 | Shared fault 2 (16 pages) | 14 | Overlays are written by hand. | C | S | |
| 205 | Shared fault 3 (5 pages) | 14 | A question is asked with the browser's own box. | C | S | |
| 206 | Shared fault 4 (7 pages) | 4 | Dates and times follow the browser, not the choice of the person. | C | S | |
| 207 | Shared fault 5 (12 pages) | 4 | English text or stored codes in every language. | C | S | |
| 208 | Shared fault 11 (17 pages) | 2 | Names are plain text. | C | S | |
| 209 | [`/settings/users`](settings-users.md) F4 | 4 | A disabled user shows the raw word "disabled" without a colour; the page has colours for two states the server does not know. | C | S | |
| 210 | [`/settings/users`](settings-users.md) F5 | 4 | "Devices" on a user's row means that person's phones, not managed devices. | C | S | |
| 211 | [`/settings/access-reviews`](settings-access-reviews.md) F11 | 4 | "Last Active" is the last sign-in, which the users page calls "Last login". | C | S | |
| 212 | [`/settings/access-reviews`](settings-access-reviews.md) F12 | 15 | With no reviews at all, the list says "No access reviews match your criteria." | C | S | |
| 213 | [`/settings/api-keys`](settings-api-keys.md) F7 | 9 | Leaving the rate limit empty means 1000 an hour, and the form does not say so. | C | S | |
| 214 | [`/settings/api-keys`](settings-api-keys.md) F8 | 4 | After a rotate the window says "Your new API key has been created". | C | S | |
| 215 | [`/settings/partner-service-principals`](settings-partner-service-principals.md) F7 | 15 | After every action the whole page is replaced by "Loading", so the place in the list is lost. | C | S | |
| 216 | [`/integrations/webhooks`](integrations-webhooks.md) F10 | 4 | Events read "Device online" in the form but `device.online` in the list and the history. | C | S | |
| 217 | [`/integrations/webhooks`](integrations-webhooks.md) F11 | 15 | The empty list says "No webhooks found." for none and for no match, with no next step. | C | S | |
| 218 | [`/settings/catalog`](settings-catalog.md) F11 | 10 | A price for one organization is written "USD 12.5", not as an amount, and cannot be opened from the customer's side here. | C | S | |
| 219 | [`/settings/ticketing`](settings-ticketing.md) F10 | 9 | Reordering or switching a status, a category or a checklist template gives no message when it works. | C | S | |
| 220 | [`/settings/deliverable-templates`](settings-deliverable-templates.md) F4 | 15 | An empty page has a sentence but no button. | C | S | |
| 221 | [`/settings/deliverable-templates`](settings-deliverable-templates.md) F5 | 4 | The same switch is called "Artifact required" here and "Evidence required before marking delivered" on the deliverable itself. | C | S | |
| 222 | [`/settings/custom-fields`](settings-custom-fields.md) F6 | 4 | The page calls the same thing "custom attributes" and "custom fields". | C | S | |
| 223 | [`/settings/profile`](settings-profile.md) F8 | 12 | The result of linking SSO stays in the address, so its message returns at every reload. | C | S | |
| 224 | [`/settings/enrollment-keys`](settings-enrollment-keys.md) F8 | 2 | "Create a site" opens the list of organizations, not the organization or its sites. | C | S | |
| 225 | [`/settings/variables`](settings-variables.md) F6 | 9 | Editing a plain variable shows an empty Value field although the value is in the list. | C | S | |
| 226 | [`/settings/connected-apps`](settings-connected-apps.md) F3 | 4 | The texts say "your tenant" where the product says organization or partner. | C | S | |
| 227 | [`/settings/office-addin-bindings`](settings-office-addin-bindings.md) F1 | 4 | The Microsoft tenant is a raw identifier, without the name of a customer or a domain. | C | S | |
| 228 | [`/settings/office-addin-bindings`](settings-office-addin-bindings.md) F2 | 15 | The empty page does not say how a technician connects the add-in. | C | S | |
| 229 | [`/settings`](settings.md) F3 | 11 | Eight of the cards reviewed here have no description, which also makes them harder to find. | C | S | |
| 230 | [`/settings`](settings.md) F4 | 11 | On `/settings/ai`, "No settings match your search." also appears for settings that exist outside AI. | C | S | |
| 231 | [`/settings`](settings.md) F5 | 4 | The description says "Manage your organization settings, users, and sites.", but the page also lists billing, devices, AI and integrations. | C | S | |
| 232 | [`/settings/organizations/[id]`](settings-organizations-id.md) F18 | 4 | "Inherit from partner" for the life of a link and the number of devices does not say which value is inherited. | C | S | |
| 233 | [`/settings/partner`](settings-partner.md) F18 | 4 | Network Topology is labelled "Beta". | C | S | |
| 234 | [`/settings/billing`](settings-billing.md) F11 | 4 | Payments says "clients" for organizations, and the card fee is typed in hundredths of a percent. | C | S | |
| 235 | [`/settings/billing`](settings-billing.md) F13 | 9 | Archive and "Set as default" both answer "Billing profile saved."; on the default profile Archive is disabled without a reason. | C | S | |
| 236 | [`/settings/plan`](settings-plan.md) F4 | 15 | A feature the server did not return is shown as Locked and "Never" expiring. | C | S | |
| 237 | Shared fault 12 (17 pages) | 13 | Lists have no sorting and no pages. | C | M | |
| 238 | [`/settings/ticketing`](settings-ticketing.md) F17 | 13 | The tab strip is written by hand. | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S10, find custom fields by typing "UDF", and Automations by typing "jobs": half. "UDF" finds nothing: the entry has only its name (`lib/settingsCatalog.ts:106`), and the search looks at name and description (`lib/settingsSearch.ts:35-38`; shared fault 14). "jobs" does find Automations (`lib/paletteIndex.ts:36`): other words exist for pages in the sidebar, not for pages that are only in the settings catalogue.
- S11, set up DNS security for some organizations and see on its page which organizations and sites it covers: setting up works, one organization at a time (`components/dnsSecurity/AddDnsIntegrationModal.tsx:113-115,203-223`). Seeing the coverage fails: no tab of `/dns-security` names an organization or a site (`components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:299-307`, `components/dnsSecurity/DnsSecurityPoliciesTab.tsx:175-197`, `components/dnsSecurity/DnsSecurityEventsTab.tsx:229-252`, `components/dnsSecurity/DnsSecurityOverviewTab.tsx:101-132`). That page belongs to another area; its findings go there.
