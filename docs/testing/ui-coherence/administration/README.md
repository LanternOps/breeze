# Administration and account

Marked in code at: `12327764e1c0b3c3c779e61c9a8ff5bd3ea36647`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/account/connected-apps`](account-connected-apps.md)<br>`pages/account/connected-apps.astro` | `MyConnectedAppsPage` | List | done | not run | 8 |
| [`/account/delete`](account-delete.md)<br>`pages/account/delete.astro` | `AccountDeletionPage` | Editor | done | not run | 8 |
| [`/account/devices`](account-devices.md)<br>`pages/account/devices.astro` | `MobileDevicesPage` | List | done | not run | 8 |
| [`/account/inactive`](account-inactive.md)<br>`pages/account/inactive.astro` | `AccountInactiveScreen` | None of the four | done | not run | 1 |
| [`/account/test-approval`](account-test-approval.md)<br>`pages/account/test-approval.astro` | `TestApprovalPage` | None of the four | done | not run | 3 |
| [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md)<br>`pages/admin/account-deletion-requests/[id].astro` | `AccountDeletionRequestDetail` | Record | done | not run | 12 |
| [`/admin/account-deletion-requests`](admin-account-deletion-requests.md)<br>`pages/admin/account-deletion-requests/index.astro` | `AccountDeletionRequestsList` | List | done | not run | 11 |
| [`/admin/ai-kill-switch`](admin-ai-kill-switch.md)<br>`pages/admin/ai-kill-switch.astro` | `AiKillSwitch` | Editor | done | not run | 6 |
| [`/admin/ai-models`](admin-ai-models.md)<br>`pages/admin/ai-models.astro` | `AiModels` | List | done | not run | 8 |
| [`/admin/connected-apps`](admin-connected-apps.md)<br>`pages/admin/connected-apps.astro` | `OrgConnectedAppsPage` | List | done | not run | 10 |
| [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md)<br>`pages/admin/llm-provider-catalog.astro` | `LlmProviderCatalog` | List | done | not run | 7 |
| [`/admin/monitor-conversion`](admin-monitor-conversion.md)<br>`pages/admin/monitor-conversion.astro` | `MonitorConversionAdmin` | List | done | not run | 8 |
| [`/admin/patch-advisories`](admin-patch-advisories.md)<br>`pages/admin/patch-advisories.astro` | `PatchAdvisoriesAdmin` | List | done | not run | 2 |
| [`/admin/preview-features`](admin-preview-features.md)<br>`pages/admin/preview-features.astro` | `PreviewFeaturesAdmin` | List | done | not run | 1 |
| [`/admin/quarantined`](admin-quarantined.md)<br>`pages/admin/quarantined.astro` | `QuarantinedDevices` | List | done | not run | 2 |
| [`/admin/sending-domains`](admin-sending-domains.md)<br>`pages/admin/sending-domains.astro` | `SendingDomainsAdmin` | List | done | not run | 10 |
| [`/admin/system`](admin-system.md)<br>`pages/admin/system.astro` | `SystemPage` | Overview | done | not run | 6 |
| [`/admin/third-party-catalog`](admin-third-party-catalog.md)<br>`pages/admin/third-party-catalog.astro` | `ThirdPartyCatalog` | List | done | not run | 10 |
| [`/admin/trust-queue`](admin-trust-queue.md)<br>`pages/admin/trust-queue.astro` | `TrustQueue` | List | done | not run | 7 |
| [`/admin/trust/act`](admin-trust-act.md)<br>`pages/admin/trust/act.astro` | `TrustActionPage` | Editor | done | not run | 5 |
| [`/admin/users/[id]/devices`](admin-users-id-devices.md)<br>`pages/admin/users/[id]/devices.astro` | `UserDevicesPage` | List | done | not run | 10 |
| [`/admin/wisp`](admin-wisp.md)<br>`pages/admin/wisp.astro` | `WispAdminPage` | List | done | not run | 4 |
| [`/setup`](setup.md)<br>`pages/setup.astro` | `SetupWizard` | Editor | done | not run | 10 |

## Notes for the reviewer

- **The platform administration pages get rules 4, 9, 14 and 15 only.** The other eleven are "not reviewed (OD-R2)".
- **Ten pages get all fifteen marks:** the five `/account/**` pages, `/setup`, and four under `/admin` that work on the users or apps of a partner or an organization: `/admin/account-deletion-requests`, `/admin/account-deletion-requests/[id]`, `/admin/connected-apps` and `/admin/users/[id]/devices`.
- Most pages under `/admin` need a platform administrator, so they are marked in code only.
- The state parts of S1 are on main (`components/shared/states/`), so a finding that belongs to S1 can be fixed by using them. No page of this area uses them yet.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/account/inactive`: None of the four, not Overview. Reason: a status message shown in place of the console.
- `/account/test-approval`: None of the four, not Editor. Reason: one button that sends a test approval.
- `/admin/wisp`: List, not Overview. Reason: one row per partner that opens to its grants.

## Shared faults

Described once here; the page files refer to them by number. The lists name pages where a finding says so. Fault 1 belongs to rule 13, so only pages with fifteen marks are listed.

1. **The page header is written by hand.** Title, text and buttons are drawn in the page, not with `PageHeader`. `/account/connected-apps`, `/account/delete`, `/account/devices`, `/admin/account-deletion-requests/[id]`, `/admin/account-deletion-requests`, `/admin/connected-apps`, `/admin/users/[id]/devices`.
2. **English text in every language.** Labels, error texts, codes and relative times are written in the component or come from the API. The relative times all come from `components/account/relativeTime.ts`. `/account/connected-apps`, `/account/devices`, `/admin/account-deletion-requests/[id]`, `/admin/account-deletion-requests`, `/admin/connected-apps`, `/admin/monitor-conversion`, `/admin/sending-domains`, `/admin/system`, `/admin/third-party-catalog`, `/admin/trust-queue`, `/admin/trust/act`, `/admin/users/[id]/devices`, `/setup`.
3. **An error without Retry, often with the "nothing here" text below it, or no error at all.** Some of these pages have a Refresh button that reads again. `/account/delete`, `/account/inactive`, `/admin/ai-kill-switch`, `/admin/ai-models`, `/admin/llm-provider-catalog`, `/admin/patch-advisories`, `/admin/system`, `/admin/third-party-catalog`, `/admin/trust/act`, `/admin/users/[id]/devices`.
4. **Dialogs are written by hand, or are browser dialogs.** They are in the baseline lists of `apps/web/src/lib/__tests__/baselines/`, except the browser prompts, which no list covers. `/account/connected-apps`, `/account/devices`, `/admin/account-deletion-requests/[id]`, `/admin/ai-kill-switch`, `/admin/connected-apps`, `/admin/llm-provider-catalog`, `/admin/sending-domains`, `/admin/third-party-catalog`, `/admin/trust-queue`, `/admin/users/[id]/devices`.
5. **Panels for no permission, no organization and nothing found are written by hand.** `AccessDenied`, `OrgRequiredState` and `EmptyState` exist. `/admin/account-deletion-requests/[id]`, `/admin/account-deletion-requests`, `/admin/ai-kill-switch`, `/admin/ai-models`, `/admin/connected-apps`, `/admin/llm-provider-catalog`, `/admin/monitor-conversion`, `/admin/sending-domains`, `/admin/system`, `/admin/third-party-catalog`, `/admin/trust-queue`, `/admin/trust/act`, `/admin/users/[id]/devices`, `/admin/wisp`.
6. **Dates and numbers in a format of their own.** `/account/delete`, `/admin/ai-kill-switch`, `/admin/ai-models`, `/admin/sending-domains`, `/admin/system`, `/admin/trust-queue`.
7. **An action does not go through `runAction`.** The outcome is shown, but by code of the page. `/account/connected-apps`, `/account/devices`, `/admin/account-deletion-requests/[id]`, `/admin/connected-apps`, `/admin/third-party-catalog`, `/admin/users/[id]/devices`.
8. **The account pages stand outside the console.** They have no sidebar, no header and no search, and search does not find them. `/account/connected-apps`, `/account/delete`, `/account/devices`.
9. **A refused action replaces the page.** The message gives the reason, but the list is gone until the page is loaded again. `/admin/sending-domains`, `/admin/trust-queue`.

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/admin/ai-models`](admin-ai-models.md) F1 | 15 | When the models cannot be read, the page shows an error and, below it, that there are no models yet (shared fault 3). The only button starts a new discovery; it does not read the list again. | A | S | |
| 2 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F1 | 15 | When the catalog cannot be read, the page shows an error and, below it, "No catalog entries yet." and a total of 0 (shared fault 3). | A | S | |
| 3 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F1 | 15 | When the catalog cannot be read, the page shows an error and, below it, that no entry matches the filters and a total of 0 (shared fault 3). | A | S | |
| 4 | [`/admin/trust-queue`](admin-trust-queue.md) F2 | 15 | After the last loaded partner is approved, the page says that the queue is empty, with "Load more" below it. | A | S | |
| 5 | [`/setup`](setup.md) F1 | 15 | When the organizations or sites cannot be read, the step still offers Save, and Save then creates a second organization or site. | A | S | |
| 6 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F1 | 15 | A page can come back short or empty while more requests exist: the list then says "You're all caught up." or offers no Next. | A | M | |
| 7 | [`/account/connected-apps`](account-connected-apps.md) F1 | 15 | An app whose authorization has ended is still shown as Active. | B | S | |
| 8 | [`/account/delete`](account-delete.md) F3 | 15 | Once a request is approved, the page shows the empty form again, as if nothing had been requested. | B | S | |
| 9 | [`/account/delete`](account-delete.md) F4 | 15 | When the status cannot be read, the page shows the empty form and no error (shared fault 3). | B | S | |
| 10 | [`/account/inactive`](account-inactive.md) F1 | 15 | When the status cannot be read, the page still says "Account Inactive" as its title, and offers no Retry (shared fault 3). | B | S | |
| 11 | [`/account/test-approval`](account-test-approval.md) F1 | 9 | The green heading "Sent. Check your phone within a few seconds." is shown even when the line below it says that the push went to 0 phones. | B | S | |
| 12 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F2 | 15 | A request that the user cancelled reads "Rejected. User has been notified." | B | S | |
| 13 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F3 | 12 | The status filter and the page are not in the address: Back from a request starts again at page one of Pending. | B | S | |
| 14 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F5 | 11 | The mail about a new request goes to the administrators of the partner, but the page is in the sidebar and in search only for platform administrators. | B | S | |
| 15 | [`/admin/ai-kill-switch`](admin-ai-kill-switch.md) F1 | 15 | When the state cannot be read, the page shows only an error line, without the state or the switch; the only way to try again is Refresh at the top (shared fault 3). | B | S | |
| 16 | [`/admin/ai-kill-switch`](admin-ai-kill-switch.md) F2 | 9 | The dialog says that agent activity stops immediately; the page says within about 5 seconds, and that running actions are not interrupted. | B | S | |
| 17 | [`/admin/ai-models`](admin-ai-models.md) F2 | 9 | The hint on "Platform default" says that the choice is only recorded for later; it is already in use. | B | S | |
| 18 | [`/admin/ai-models`](admin-ai-models.md) F3 | 9 | "Model refresh queued." is the last the user hears: the list does not update, and no button reads it again; new models appear after a reload of the browser or after saving a model. | B | S | |
| 19 | [`/admin/connected-apps`](admin-connected-apps.md) F1 | 15 | "Active users" also counts users whose authorization has ended. | B | S | |
| 20 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F2 | 9 | A price that is left empty is saved as 0, and 0 is also what every price starts with, so a model can become free without a word. | B | S | |
| 21 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F3 | 15 | When the server refuses the list of models, nothing says so, and the form for a revision has no model to map. | B | S | |
| 22 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F4 | 4 | Prices are typed in cents per million tokens here and in dollars on `/admin/ai-models`, and the price fields have no visible label. | B | S | |
| 23 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F5 | 9 | The prices of a saved revision are not shown anywhere on the page, so they cannot be checked before Activate. | B | S | |
| 24 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F1 | 15 | While the list loads, and when it is empty, the page shows only the headings of a table; after a failure they stay below the error. | B | S | |
| 25 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F2 | 9 | The panel to confirm a conversion does not name the partner it converts. | B | S | |
| 26 | [`/admin/quarantined`](admin-quarantined.md) F1 | 15 | The table that is shown while the new device list is not switched on stops at 100 devices and gives "100 quarantined devices" as the total. | B | S | |
| 27 | [`/admin/sending-domains`](admin-sending-domains.md) F1 | 9 | Suspend at once holds the mail that a partner sends from the domain, without asking. | B | S | |
| 28 | [`/admin/sending-domains`](admin-sending-domains.md) F2 | 9 | When an action is refused, for example because two-factor sign-in is missing, the list is replaced by "Sign in as a platform admin" (shared fault 9). | B | S | |
| 29 | [`/admin/system`](admin-system.md) F1 | 4 | The same two background jobs have other names and other states on Connections and on Health, for example a late job is "Stale" on one and "Unknown" on the other. | B | S | |
| 30 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F3 | 15 | While a test runs, the whole table is replaced by "Loading catalog…" every 5 seconds. | B | S | |
| 31 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F4 | 9 | A test that never ends is never reported, and the page goes on asking. | B | S | |
| 32 | [`/admin/trust-queue`](admin-trust-queue.md) F1 | 9 | When an action is refused, for example because two-factor sign-in is missing, the queue is replaced by "Sign in as a platform admin", and only a reload brings it back (shared fault 9). | B | S | |
| 33 | [`/admin/trust-queue`](admin-trust-queue.md) F3 | 15 | When "Load more" fails, the rows already loaded disappear, and Retry starts again at the first page. | B | S | |
| 34 | [`/admin/trust-queue`](admin-trust-queue.md) F4 | 14 | Reason, account email and both confirmations are asked in browser dialogs; a reason that is too short is refused only afterwards, and the text is lost (shared fault 4). | B | S | |
| 35 | [`/admin/trust/act`](admin-trust-act.md) F1 | 15 | When the action cannot be loaded, the page shows an error without Retry (shared fault 3). | B | S | |
| 36 | [`/admin/trust/act`](admin-trust-act.md) F2 | 15 | A link that has expired or was used is a dead end: one sentence, and no way to the partner or to the trust queue. | B | S | |
| 37 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F1 | 2 | "See related audit events" opens the whole audit log, not the events of this user. | B | S | |
| 38 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F2 | 15 | When the user cannot be read, the page shows the id in place of the name and no error (shared fault 3). | B | S | |
| 39 | [`/admin/wisp`](admin-wisp.md) F1 | 15 | After Refresh, a partner that was opened before keeps its old grants under the new numbers. | B | S | |
| 40 | [`/admin/wisp`](admin-wisp.md) F2 | 4 | The scope of a grant for one organization is the id of the organization, not its name. | B | S | |
| 41 | [`/setup`](setup.md) F2 | 15 | When the regional settings cannot be read, Save writes the guessed currency, invoice prefix and payment term over the stored ones. | B | S | |
| 42 | [`/setup`](setup.md) F3 | 15 | The last step says that installers and tokens expire in 24 hours; the default is 30 days, and a bootstrap token has 7. | B | S | |
| 43 | [`/setup`](setup.md) F4 | 9 | The toast messages of the wizard are never seen: a failed copy of the token, the link or the command looks like nothing happened. | B | S | |
| 44 | [`/setup`](setup.md) F5 | 9 | When the server cannot record that setup is finished, "Skip" and "Continue to dashboard" say nothing and leave the page. | B | S | |
| 45 | [`/account/delete`](account-delete.md) F1 | 9 | The page promises that the account is removed within 30 days, but nothing in the API carries out a request, approved or not. | A | L | |
| 46 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F1 | 9 | "Approved and queued for processing" is not true: nothing picks an approved request up (F1 of `/account/delete`). | A | L | |
| 47 | [`/account/delete`](account-delete.md) F2 | 9 | "We've notified an administrator" is shown even when no mail was sent. | B | M | |
| 48 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F3 | 9 | After a rejection the page says that the user has been notified, also when no mail was sent. | B | M | |
| 49 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F3 | 9 | The page asks to record the results in the release checklist, but a reload loses them. | B | M | |
| 50 | [`/admin/sending-domains`](admin-sending-domains.md) F3 | 15 | The list ends at 200 domains without saying so. | B | M | |
| 51 | [`/admin/sending-domains`](admin-sending-domains.md) F4 | 15 | The messages, bounce rate and complaints on the row of a domain are those of the whole partner; with two domains, both rows show the same numbers. | B | M | |
| 52 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F2 | 15 | The table shows at most 500 entries; the total above it can be larger, and nothing says that the rest is missing. | B | M | |
| 53 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F2 | 15 | "Processing" says that approved requests are being carried out, and "Completed" can never have a row (F1 of `/account/delete`). | B | L | |
| 54 | [`/account/connected-apps`](account-connected-apps.md) F2 | 4 | The page says that access stops within 10 minutes; `/admin/connected-apps` says 15 for the same thing. | C | S | |
| 55 | [`/account/connected-apps`](account-connected-apps.md) F3 | 4 | The warning before revoking the only app speaks of "your tenant"; the glossary word is organization. | C | S | |
| 56 | [`/account/connected-apps`](account-connected-apps.md) F4 | 4 | Error texts and relative times are English in every language (shared fault 2). | C | S | |
| 57 | [`/account/connected-apps`](account-connected-apps.md) F5 | 9 | Revoke does not go through `runAction` (shared fault 7). | C | S | |
| 58 | [`/account/connected-apps`](account-connected-apps.md) F7 | 13 | The page header is written by hand (shared fault 1). | C | S | |
| 59 | [`/account/connected-apps`](account-connected-apps.md) F8 | 14 | The revoke dialog is written by hand (shared fault 4). | C | S | |
| 60 | [`/account/delete`](account-delete.md) F5 | 9 | Cancelling the request gives no message; the form is simply back. | C | S | |
| 61 | [`/account/delete`](account-delete.md) F6 | 4 | Dates have a format of their own (shared fault 6). | C | S | |
| 62 | [`/account/delete`](account-delete.md) F8 | 13 | It is the only one of the three account tabs without the tab strip, and its header is written by hand (shared fault 1). | C | S | |
| 63 | [`/account/devices`](account-devices.md) F2 | 4 | The button says Revoke, the state after it says Blocked, and the administrator's page calls the same action Block. | C | S | |
| 64 | [`/account/devices`](account-devices.md) F3 | 4 | "Unknown device", error texts and relative times are English in every language (shared fault 2). | C | S | |
| 65 | [`/account/devices`](account-devices.md) F4 | 8 | Revoking a phone has a dialog of its own here and another one on `/admin/users/[id]/devices`. | C | S | |
| 66 | [`/account/devices`](account-devices.md) F5 | 9 | Revoke does not go through `runAction` (shared fault 7). | C | S | |
| 67 | [`/account/devices`](account-devices.md) F7 | 13 | The page header is written by hand (shared fault 1). | C | S | |
| 68 | [`/account/devices`](account-devices.md) F8 | 14 | The revoke dialog is written by hand (shared fault 4). | C | S | |
| 69 | [`/account/test-approval`](account-test-approval.md) F2 | 9 | The green message stays after the test has expired at 60 seconds. | C | S | |
| 70 | [`/account/test-approval`](account-test-approval.md) F3 | 11 | No page links here, and search does not find it. | C | S | |
| 71 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F4 | 10 | The record does not say which organization the user belongs to. | C | S | |
| 72 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F5 | 2 | The user is plain text (F6 of the list). | C | S | |
| 73 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F6 | 4 | Relative times are English in every language (shared fault 2). | C | S | |
| 74 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F7 | 4 | The "not found" text says "in your tenant"; the glossary word is organization. | C | S | |
| 75 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F8 | 9 | Approve and Reject do not go through `runAction` (shared fault 7). | C | S | |
| 76 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F9 | 11 | The page leads back to a list that only platform administrators see in the sidebar (F5 of the list). | C | S | |
| 77 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F10 | 13 | The record header is written by hand and has neither the status nor the actions (shared fault 1). | C | S | |
| 78 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F11 | 14 | The approve and reject dialog is written by hand, under the name of the shared one (shared fault 4). | C | S | |
| 79 | [`/admin/account-deletion-requests/[id]`](admin-account-deletion-requests-id.md) F12 | 15 | The "not allowed" and "not found" panels are written by hand (shared fault 5). | C | S | |
| 80 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F4 | 10 | A row does not say which organization the user belongs to. | C | S | |
| 81 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F6 | 2 | The user is plain text. | C | S | |
| 82 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F7 | 4 | Relative times are English in every language (shared fault 2), and the text speaks of "your tenant". | C | S | |
| 83 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F9 | 13 | The page header is written by hand (shared fault 1). | C | S | |
| 84 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F10 | 15 | "You're all caught up." is also the text for no completed or no cancelled requests. | C | S | |
| 85 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F11 | 15 | The "not allowed" and empty panels are written by hand, and the first shows the raw name `users:write` (shared fault 5). | C | S | |
| 86 | [`/admin/ai-kill-switch`](admin-ai-kill-switch.md) F3 | 9 | The dialog says that a reason is required, but not that it needs 3 characters before the button works. | C | S | |
| 87 | [`/admin/ai-kill-switch`](admin-ai-kill-switch.md) F4 | 4 | The date of the last change has a format of its own (shared fault 6). | C | S | |
| 88 | [`/admin/ai-kill-switch`](admin-ai-kill-switch.md) F5 | 14 | The confirmation is written by hand (shared fault 4). | C | S | |
| 89 | [`/admin/ai-kill-switch`](admin-ai-kill-switch.md) F6 | 15 | The "platform administrator" panel is written by hand (shared fault 5). | C | S | |
| 90 | [`/admin/ai-models`](admin-ai-models.md) F4 | 15 | A failed read of the prompt variants has no Retry (shared fault 3). | C | S | |
| 91 | [`/admin/ai-models`](admin-ai-models.md) F5 | 4 | Prices have a format of their own, and the effort levels are raw codes (shared fault 6). | C | S | |
| 92 | [`/admin/ai-models`](admin-ai-models.md) F6 | 9 | "Offered" is switched off for the default model without saying why; the "default" box beside it does say. | C | S | |
| 93 | [`/admin/ai-models`](admin-ai-models.md) F7 | 14 | A large price change is confirmed in a panel inside the drawer, not in `ConfirmDialog`. | C | S | |
| 94 | [`/admin/ai-models`](admin-ai-models.md) F8 | 15 | The "platform administrator" text is written by hand and has no title (shared fault 5). | C | S | |
| 95 | [`/admin/connected-apps`](admin-connected-apps.md) F3 | 4 | A block with an end reads "until in 3 hr", in English in every language (shared fault 2). | C | S | |
| 96 | [`/admin/connected-apps`](admin-connected-apps.md) F4 | 4 | Access stops within 15 minutes here, within 10 on `/account/connected-apps` (F2 there). | C | S | |
| 97 | [`/admin/connected-apps`](admin-connected-apps.md) F5 | 9 | Block and Unblock do not go through `runAction` (shared fault 7). | C | S | |
| 98 | [`/admin/connected-apps`](admin-connected-apps.md) F6 | 9 | The Block button is off until there is a reason, and only a star on the label says so. | C | S | |
| 99 | [`/admin/connected-apps`](admin-connected-apps.md) F7 | 11 | The page works on the organization chosen in the switcher, but only platform administrators have it in the sidebar and in search. | C | S | |
| 100 | [`/admin/connected-apps`](admin-connected-apps.md) F8 | 13 | The page header is written by hand (shared fault 1). | C | S | |
| 101 | [`/admin/connected-apps`](admin-connected-apps.md) F9 | 14 | Both dialogs are written by hand (shared fault 4). | C | S | |
| 102 | [`/admin/connected-apps`](admin-connected-apps.md) F10 | 15 | "Pick an organization", "not allowed" and the empty state are written by hand, and one shows the raw name `users:write` (shared fault 5). | C | S | |
| 103 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F6 | 14 | Delist asks in a browser dialog, and two dialogs are written by hand (shared fault 4). | C | S | |
| 104 | [`/admin/llm-provider-catalog`](admin-llm-provider-catalog.md) F7 | 15 | The "platform administrator" panel is written by hand (shared fault 5). | C | S | |
| 105 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F4 | 9 | The message is "Conversion complete" also when some sources could not be converted; the number is only in the table. | C | S | |
| 106 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F5 | 9 | "Convert reviewed scope" is off when nothing can be converted, without a reason. | C | S | |
| 107 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F6 | 4 | The whole page is English in every language (shared fault 2). | C | S | |
| 108 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F7 | 14 | The confirmation is a plain block below the table, out of sight when the list is long. | C | S | |
| 109 | [`/admin/monitor-conversion`](admin-monitor-conversion.md) F8 | 15 | A missing permission is an error line with a Retry that cannot help (shared fault 5). | C | S | |
| 110 | [`/admin/patch-advisories`](admin-patch-advisories.md) F1 | 15 | The list ends at 500 advisories without saying so. | C | S | |
| 111 | [`/admin/patch-advisories`](admin-patch-advisories.md) F2 | 15 | The notice that a refresh failed has no Retry (shared fault 3). | C | S | |
| 112 | [`/admin/preview-features`](admin-preview-features.md) F1 | 15 | The partner search shows the first 25 matches and does not say that there are more. | C | S | |
| 113 | [`/admin/quarantined`](admin-quarantined.md) F2 | 4 | The reason is the stored code, such as `mtls_cert_expired`. | C | S | |
| 114 | [`/admin/sending-domains`](admin-sending-domains.md) F5 | 15 | After Unsuspend the row says "pending", which the page guesses; the server may have set "provisioning". | C | S | |
| 115 | [`/admin/sending-domains`](admin-sending-domains.md) F6 | 9 | The messages read "Suspendd" and "Unsuspendd". | C | S | |
| 116 | [`/admin/sending-domains`](admin-sending-domains.md) F7 | 15 | A partner that sent nothing has a bounce rate of 0.00%, like a healthy one. | C | S | |
| 117 | [`/admin/sending-domains`](admin-sending-domains.md) F8 | 4 | The whole page is English in every language, with raw status codes and numbers in US format (shared faults 2 and 6). | C | S | |
| 118 | [`/admin/sending-domains`](admin-sending-domains.md) F9 | 14 | Force release asks in a browser dialog (shared fault 4). | C | S | |
| 119 | [`/admin/sending-domains`](admin-sending-domains.md) F10 | 15 | The "platform administrator" and empty panels are written by hand (shared fault 5). | C | S | |
| 120 | [`/admin/system`](admin-system.md) F2 | 15 | The errors of the three tabs have no Retry of their own; only Refresh at the top reads again (shared fault 3). | C | S | |
| 121 | [`/admin/system`](admin-system.md) F3 | 15 | Health shows a missing permission as "Could not load background-work status."; the other two tabs say what is missing. | C | S | |
| 122 | [`/admin/system`](admin-system.md) F4 | 9 | Refresh on Connections does not refresh the jobs card at the bottom of the same tab. | C | S | |
| 123 | [`/admin/system`](admin-system.md) F5 | 4 | The tab says that Breeze does not contact the services, above two cards whose "Check now" does. | C | S | |
| 124 | [`/admin/system`](admin-system.md) F6 | 4 | Names and reasons of the connections are English in every language, and dates have formats of their own (shared faults 2 and 6). | C | S | |
| 125 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F5 | 9 | Deleting and saving an entry give no message when they work, and neither goes through `runAction` (shared fault 7). | C | S | |
| 126 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F6 | 4 | The result of a test is the stored code in every language (shared fault 2). | C | S | |
| 127 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F7 | 9 | Save in the editor is off until three fields are filled, without a reason. | C | S | |
| 128 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F8 | 14 | The version is asked in a browser prompt, deleting in a browser dialog, and the editor is written by hand (shared fault 4). | C | S | |
| 129 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F9 | 15 | An empty catalog and a filter without a match have the same text, and there is no Clear. | C | S | |
| 130 | [`/admin/third-party-catalog`](admin-third-party-catalog.md) F10 | 15 | The "platform administrator" panel is written by hand (shared fault 5). | C | S | |
| 131 | [`/admin/trust-queue`](admin-trust-queue.md) F5 | 4 | A change without a date reads "Not requested" in the Changed column. | C | S | |
| 132 | [`/admin/trust-queue`](admin-trust-queue.md) F6 | 4 | The whole page is English in every language, with raw codes and dates in US format (shared faults 2 and 6). | C | S | |
| 133 | [`/admin/trust-queue`](admin-trust-queue.md) F7 | 15 | The "platform administrator" and empty panels are written by hand (shared fault 5). | C | S | |
| 134 | [`/admin/trust/act`](admin-trust-act.md) F3 | 9 | After a suspension the page says "Resulting trust state: suspended", but suspended is the status of the partner, not its trust state. | C | S | |
| 135 | [`/admin/trust/act`](admin-trust-act.md) F4 | 4 | The whole page is English in every language (shared fault 2). | C | S | |
| 136 | [`/admin/trust/act`](admin-trust-act.md) F5 | 15 | The "platform administrator" text is written by hand (shared fault 5). | C | S | |
| 137 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F4 | 4 | Block here is Revoke on `/account/devices` (F2 there). | C | S | |
| 138 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F5 | 4 | Relative times are English in every language (shared fault 2), and a text says "in your tenant". | C | S | |
| 139 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F6 | 8 | Blocking a phone has a dialog of its own (F4 of `/account/devices`). | C | S | |
| 140 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F7 | 9 | Block does not go through `runAction` (shared fault 7). | C | S | |
| 141 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F8 | 13 | The page header is written by hand (shared fault 1). | C | S | |
| 142 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F9 | 14 | The block dialog is written by hand (shared fault 4). | C | S | |
| 143 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F10 | 15 | The "not allowed" and empty panels are written by hand (shared fault 5). | C | S | |
| 144 | [`/admin/wisp`](admin-wisp.md) F3 | 4 | The budget is a bare number of cents, and a person without a name is the first 8 characters of an id. | C | S | |
| 145 | [`/admin/wisp`](admin-wisp.md) F4 | 15 | The "platform administrator" panel is written by hand (shared fault 5). | C | S | |
| 146 | [`/setup`](setup.md) F6 | 9 | The account step can say "updated" when nothing was: with the present email typed again, a new password without the present one is not saved. | C | S | |
| 147 | [`/setup`](setup.md) F8 | 4 | The notice about a new account is English in every language (shared fault 2). | C | S | |
| 148 | [`/setup`](setup.md) F9 | 4 | The organization step says that organizations represent "your clients"; the glossary word is customer in a sentence. | C | S | |
| 149 | [`/setup`](setup.md) F10 | 13 | The tabs of the last step are written by hand, without tab roles. | C | S | |
| 150 | [`/account/connected-apps`](account-connected-apps.md) F6 | 11 | The page opens outside the console and search does not find it (shared fault 8). | C | M | |
| 151 | [`/account/delete`](account-delete.md) F7 | 11 | The page opens outside the console, search does not find it, and the user menu does not have it (shared fault 8). | C | M | |
| 152 | [`/account/devices`](account-devices.md) F1 | 1 | The same phones are drawn by a second component on `/admin/users/[id]/devices`, with other fields. | C | M | |
| 153 | [`/account/devices`](account-devices.md) F6 | 11 | The page opens outside the console and search does not find it (shared fault 8). | C | M | |
| 154 | [`/admin/account-deletion-requests`](admin-account-deletion-requests.md) F8 | 6 | The status filter is a select of its own, and there is no search by user. | C | M | |
| 155 | [`/admin/connected-apps`](admin-connected-apps.md) F2 | 5 | The numbers of users do not open the users they count. | C | M | |
| 156 | [`/admin/users/[id]/devices`](admin-users-id-devices.md) F3 | 1 | The same phones are drawn by a second component on `/account/devices` (F1 there). | C | M | |
| 157 | [`/setup`](setup.md) F7 | 8 | Adding a device here is a second form beside the Add Device dialog. | C | M | |

## Scenarios

No scenario of `docs/agents/ui-coherence.md` §4 touches this area.
