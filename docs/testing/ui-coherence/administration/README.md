# Administration and account

Marked in code at: not yet. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| `/account/connected-apps`<br>`pages/account/connected-apps.astro` | `MyConnectedAppsPage` | List | todo | not run | – |
| `/account/delete`<br>`pages/account/delete.astro` | `AccountDeletionPage` | Editor | todo | not run | – |
| `/account/devices`<br>`pages/account/devices.astro` | `MobileDevicesPage` | List | todo | not run | – |
| `/account/inactive`<br>`pages/account/inactive.astro` | `AccountInactiveScreen` | None of the four | todo | not run | – |
| `/account/test-approval`<br>`pages/account/test-approval.astro` | `TestApprovalPage` | None of the four | todo | not run | – |
| `/admin/account-deletion-requests/[id]`<br>`pages/admin/account-deletion-requests/[id].astro` | `AccountDeletionRequestDetail` | Record | todo | not run | – |
| `/admin/account-deletion-requests`<br>`pages/admin/account-deletion-requests/index.astro` | `AccountDeletionRequestsList` | List | todo | not run | – |
| `/admin/ai-kill-switch`<br>`pages/admin/ai-kill-switch.astro` | `AiKillSwitch` | Editor | todo | not run | – |
| `/admin/ai-models`<br>`pages/admin/ai-models.astro` | `AiModels` | List | todo | not run | – |
| `/admin/connected-apps`<br>`pages/admin/connected-apps.astro` | `OrgConnectedAppsPage` | List | todo | not run | – |
| `/admin/llm-provider-catalog`<br>`pages/admin/llm-provider-catalog.astro` | `LlmProviderCatalog` | List | todo | not run | – |
| `/admin/monitor-conversion`<br>`pages/admin/monitor-conversion.astro` | `MonitorConversionAdmin` | List | todo | not run | – |
| `/admin/patch-advisories`<br>`pages/admin/patch-advisories.astro` | `PatchAdvisoriesAdmin` | List | todo | not run | – |
| `/admin/preview-features`<br>`pages/admin/preview-features.astro` | `PreviewFeaturesAdmin` | List | todo | not run | – |
| `/admin/quarantined`<br>`pages/admin/quarantined.astro` | `QuarantinedDevices` | List | todo | not run | – |
| `/admin/sending-domains`<br>`pages/admin/sending-domains.astro` | `SendingDomainsAdmin` | List | todo | not run | – |
| `/admin/system`<br>`pages/admin/system.astro` | `SystemPage` | Overview | todo | not run | – |
| `/admin/third-party-catalog`<br>`pages/admin/third-party-catalog.astro` | `ThirdPartyCatalog` | List | todo | not run | – |
| `/admin/trust-queue`<br>`pages/admin/trust-queue.astro` | `TrustQueue` | List | todo | not run | – |
| `/admin/trust/act`<br>`pages/admin/trust/act.astro` | `TrustActionPage` | Editor | todo | not run | – |
| `/admin/users/[id]/devices`<br>`pages/admin/users/[id]/devices.astro` | `UserDevicesPage` | List | todo | not run | – |
| `/admin/wisp`<br>`pages/admin/wisp.astro` | `WispAdminPage` | List | todo | not run | – |
| `/setup`<br>`pages/setup.astro` | `SetupWizard` | Editor | todo | not run | – |

## Notes for the reviewer

- **These pages get rules 4, 9, 14 and 15 only.** Give the other eleven n/a, with the reason "administration page".
- Most of them need a platform administrator, so they are marked in code only.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/account/inactive`: None of the four, not Overview. Reason: a status message shown in place of the console.
- `/account/test-approval`: None of the four, not Editor. Reason: one button that sends a test approval.
- `/admin/wisp`: List, not Overview. Reason: one row per partner that opens to its grants.

## Findings by order of work

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|

## Scenarios

No scenario of `docs/agents/ui-coherence.md` §4 touches this area.
