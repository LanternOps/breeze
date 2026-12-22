# Settings

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/integrations`<br>`pages/integrations/index.astro` | `IntegrationsPage` | Overview | todo | not run | – |
| `/integrations/psa`<br>`pages/integrations/psa/index.astro` | `PsaConnectionsPage` | List | todo | not run | – |
| `/integrations/webhooks`<br>`pages/integrations/webhooks/index.astro` | `WebhooksPage` | List | todo | not run | – |
| `/settings/access-reviews`<br>`pages/settings/access-reviews.astro` | `AccessReviewPage` | List | todo | not run | – |
| `/settings/api-keys`<br>`pages/settings/api-keys.astro` | `ApiKeysPage` | List | todo | not run | – |
| `/settings/billing`<br>`pages/settings/billing.astro` | `PartnerBillingSettingsPage` | Editor | todo | not run | – |
| `/settings/catalog`<br>`pages/settings/catalog.astro` | `CatalogSettingsPage` | List | todo | not run | – |
| `/settings/connected-apps`<br>`pages/settings/connected-apps.astro` | `McpUrlCard`, `ConnectedAppsList` | List | todo | not run | – |
| `/settings/custom-fields`<br>`pages/settings/custom-fields.astro` | `CustomFieldsPage` | List | todo | not run | – |
| `/settings/deliverable-templates`<br>`pages/settings/deliverable-templates.astro` | `DeliverableTemplatesPage` | List | todo | not run | – |
| `/settings/enrollment-keys`<br>`pages/settings/enrollment-keys.astro` | `EnrollmentKeyManager` | List | todo | not run | – |
| `/settings/flow-limits`<br>`pages/settings/flow-limits.astro` | `FlowLimitsSettings` | Editor | todo | not run | – |
| `/settings`<br>`pages/settings/index.astro` | `SettingsCatalog` | Overview | todo | not run | – |
| `/settings/office-addin-bindings`<br>`pages/settings/office-addin-bindings.astro` | `OfficeAddinBindingsPage` | List | todo | not run | – |
| `/settings/organizations/[id]`<br>`pages/settings/organizations/[id].astro` | `OrgSettingsPage` | Editor | todo | not run | – |
| `/settings/partner-service-principals`<br>`pages/settings/partner-service-principals.astro` | `PartnerServicePrincipalsPage` | List | todo | not run | – |
| `/settings/partner`<br>`pages/settings/partner.astro` | `PartnerSettingsPage` | Editor | todo | not run | – |
| `/settings/plan`<br>`pages/settings/plan.astro` | `PlanAndFeaturesPage` | Record | todo | not run | – |
| `/settings/profile`<br>`pages/settings/profile.astro` | `ProfilePage` | Editor | todo | not run | – |
| `/settings/roles`<br>`pages/settings/roles.astro` | `RolesPage` | List | todo | not run | – |
| `/settings/sso`<br>`pages/settings/sso.astro` | `SsoProvidersPage` | List | todo | not run | – |
| `/settings/ticketing`<br>`pages/settings/ticketing.astro` | `TicketingHubPage` | List | todo | not run | – |
| `/settings/users`<br>`pages/settings/users.astro` | `UsersPage` | List | todo | not run | – |
| `/settings/variables`<br>`pages/settings/variables.astro` | `TenantVariablesPage` | List | todo | not run | – |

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

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

From `docs/agents/ui-coherence.md` §4.

- S10, find custom fields by typing "UDF", and Automations by typing "jobs": todo
- S11, set up DNS security for some organizations and see on its page which organizations and sites it covers: todo
