## State
Finished. Looked at `origin/fix/shared-parts-joined-63` (`a99969190d`). No product code was changed; the repairs below were tried in the checkout and taken out again.

`W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`. All answers were made up (`e2e-tests/narrow-windows`), 1280 px, built web app.

## In short
- 69 addresses, 242 different reads, **3,635 page loads in English**, 484 in German. No page threw itself away or showed the page-wide error for a side part. Most parts already say that they failed and recover.
- The worst: the device list stays empty grey for ever when a side read hangs (1), pages that claim something untrue (2, 3, 4), and technical English in place of a sentence (5, 6).
- "Try again" was pressed from the keyboard on 114 parts: the read was asked again every time and nothing typed was lost. One part keeps its old error (7). On 42 the focus falls to the top of the page (8).

## Faults, by cause, worst first

### 1. A read that never answers loads for ever
`fetchWithAuth` ends a read after 30 s only when the caller gives no signal of its own (`L/stores/auth.ts:1895-1912`). A text search finds 54 files that give one, 38 of them with no limit (not each of the 38 was proven).

Seen in the browser after 70 s:
- **`/devices` is a bare grey skeleton** when `/orgs`, `/orgs/sites`, `/device-groups?ownerScope=all` or even `/agent-versions/effective` hangs. The last one only colours the version column. `W/devices/DevicesPage.tsx:585-629`: loading ends only in the last `finally`.
- `W/devices/DeviceGroupsCard.tsx:78`, `W/security/RecoveryKeysPanel.tsx:112`, `W/devices/hardware/StorageHealthSection.tsx:23`, `W/devices/time/DeviceTimeSection.tsx:36`, `W/devices/DeviceActivityFeed.tsx:201`.

Smallest repair: `withRequestLimit` (`L/hooks/requestLimit.ts`) around each read; on `/devices` also end loading before the version read. **Tried: all six recover into their normal error with Retry.** The list still waits up to 30 s for its filter choices; drawing it without them would be better.

### 2. An unreadable answer (200, not JSON) is taken for "nothing there"
- **`/settings/custom-fields` says "No custom fields defined yet"** with a button to add the first one. `W/settings/CustomFieldsPage.tsx:158-164`: `json().catch(() => null)`, then `asList(null)`.
- Vendor updates of a device vanish without a word. `W/devices/vendorUpdatesApi.ts:98-99`.

Repair: null is an error. **Tried: both show their error and Retry.** A text search finds the same form in 19 more places, not opened here: `admin/OrgConnectedAppsPage:92`, `auditBaselines/BaselineApplyTab:210`, `agreements/SendAgreementDialog:187`, `agreements/RecordSignedAgreementDialog:151`, `settings/` (`TdSynnexSftpPanel:197`, `ConnectedAppsList:141`, `ApiKeyList:174`, `TdSynnexEcExpressPanel:240`, `TdSynnexCatalogPanel:301`), `billing/quotes/DistributorLookup:167`, `integrations/` (`LinkSubscriptionPicker:90`, `AccountingTenantPicker:39`, `Pax8Integration:196`), `organizations/Pax8OrgTab:102`, `backup/` (`BackupProfilesTab:131`, `EncryptionKeyList:97`), `contracts/ContractWorkspace:230`, `devices/UnassignedDevicesPage:183`, `devices/networkDevice/useAssetMetrics:84`.

### 3. The list of organizations fails, and pages state untrue things
- The top bar says "Select organization" on every page though one is chosen. Opened, the switcher would say "No organizations available" (`W/layout/OrgSwitcher.tsx:452-455`; the second half read in the code, not opened).
- **Invoices, quotes and contracts show `10000000` as the customer**, the start of an id: `W/billing/InvoicesPage.tsx:237`, `W/billing/quotes/QuotesPage.tsx:158`, `W/contracts/ContractsList.tsx:132`. A passing notice is all that tells it; when the read hangs there is none yet after 70 s. On the billing tab of an organization the same notice comes three times.
- Assign dialog of an unassigned device: "No organization can receive devices." (`W/devices/AssignParkedDeviceDialog.tsx:465-466`).
- Recommended monitors: "Not attached for: Unknown organization, Unknown organization" (`W/monitoring/RecommendedMonitors.tsx:61`).

Repair: `orgStore` already keeps `error`; the switcher and the dialog show it with Retry, the lists write "Name could not be loaded" in place of the id. Not tried.

### 4. A claim that is not true, in a single part
| Where | What it says when the read fails | Smallest repair |
|---|---|---|
| Every page, `W/devices/MigrationRequiredBanner.tsx:44-48` | `/config` fails: "3 devices are running the hosted agent edition on this self-hosted server" | also ask `configOk` of the store. **Tried, gone.** The mock in its test needs the field (4 tests) |
| Device, `W/devices/PossibleReplacementBanner.tsx:108-125` | "The old device record is no longer available." for any failure | only for 404. **Tried**; it then says nothing, so a line with Retry should follow |
| Alert, `W/remediation/RemediationSuggestionsPanel.tsx:535` | "No suggested fixes yet." under the failure | not while there is an error. **Tried.** A Retry is still missing |
| `/profile`, `W/settings/ProfilePage.tsx:435,2179` | "No passkeys are registered for this account." above the failure, no Retry | a failed state with `ReadFailed`. **Tried** |
| `/approvals`, `W/approvals/ApproverAssuranceNotice.tsx:112-118` | "Register an approver device", though the person may have one | show nothing. A comment says it is on purpose: decide |

### 5. Technical text is shown to the person
`err instanceof Error ? err.message : …` shows `Unexpected token '<', "<!doctype "... is not valid JSON` and `Request timed out after 30s`. The form stands in 296 places in 171 files; most in settings (61), remote (33), devices (31).

Seen on: device groups, unassigned devices (`W/devices/UnassignedDevicesPage.tsx:193`), reliability (`W/devices/DeviceReliabilityPanel.tsx:418`), hardware, software (`W/devices/DeviceSoftwareInventory.tsx:214`), patches (`W/devices/DevicePatchStatusTab.tsx:1032,1046`, where the English sentence itself is written in the code), organizations, monitors, webhooks (`W/webhooks/WebhooksPage.tsx:134`), roles (`W/settings/RolesPage.tsx:93`), users (`W/settings/UsersPage.tsx:135`), partner settings, suggested fixes, passkeys.

Repair: one helper that lets only the app's own sentences through (`friendlyFetchError`, `L/lib/utils.ts:63`, knows the JSON and network cases, not the time limit), then file by file. In the shared list, `W/shared/list/useListData.ts:67` should not pass `err.message`. **Tried: cleans the patch history, 74 test files of the area stay green; monitors and unassigned devices put the text in themselves and need their own change.**

### 6. English in German
- **The error sentence is stored already translated.** When the read fails before the German texts have arrived, it stays English until Retry, though the translation exists. 17 sentences on 17 pages, for example "Failed to fetch roles", "Tickets failed to load.", "Could not load payments.". The made-up answers come at once, so this is more frequent here than in life. Repair: keep the error, translate when drawing, as the comment at `friendlyFetchError` already asks.
- The server's own English sentence after a 403, passed on by `AccessDenied message=` (`W/shared/list/ListStates.tsx`, `W/shared/list/ObjectList.tsx:819`) and `ErrorState`: 16 loads. Repair: a sentence of the app first, the server's only for codes that are translated. Decide.
- "API unavailable" in the side bar is written in the code: `W/layout/Sidebar.tsx:1810`.

### 7. `Request failed (500)`, and an error that stays after Retry
- Key dates: `W/organizations/record/OrgKeyDatesCard.tsx:120-129,354`, also "Malformed response body (200)", no Retry.
- **Service tab of an organization: two parts read the same list. Retry repairs the table, and "Request failed (500)" stays above it.** `W/organizations/record/OrgServiceTab.tsx:42,90-104,220`.

Source of the text: `L/lib/api/serviceDeliverables.ts:155`; same fallback in `W/flows/api.ts:67`, `W/toolSources/api.ts:135` and `W/monitoring/conversion/conversionApi.ts:34`. Repair: both cards use `ReadFailed` with their own sentence; better, one read for both parts. **Tried with `ReadFailed`: both offer Retry.** Four tests expect the server's text on purpose, so keep that text where there is one, or change the tests.

### 8. Focus after Retry falls to the top of the page
42 of 114 parts: the button goes and nothing takes the focus. The parts inside `StateRegion` do it right. Affected: 5 dashboard parts, 3 on device groups, 9 on the device overview, hardware (2), software, patches, details (2), storage history, organizations (2), organization overview (2) and its tickets, trust (3), lifecycle defaults, delivery preview, ticket page, jobs, integrations (3), backup, roles, e-mail preferences. Repair: put the part in a `StateRegion`. Not tried.

### 9. Activity of a device
- A failed read leaves a narrow strip without readable text that also squeezes the AI card. `W/devices/DeviceActivityFeed.tsx:261-264` skips the report on error, while `W/devices/DeviceDetails.tsx:379` starts collapsed. Repair: report content on error too. **Tried: text and Retry are readable.**
- The whole activity fails when only the alert count is unreadable (`countsRes.json()`, same file). Repair: a `catch` on that read. Not tried.

### 10. Failure is said, but there is no way to try again
Organization summary (`W/organizations/record/OrgOverviewTab.tsx:577`; `onReadSummaryAgain` is already there, **tried**), missing apps (`W/devices/BrokenInstallBanner.tsx:84`), trust controls (`W/trustCenter/TrustControlsSection.tsx:202`), documents inside the trust tab, test device of a script, backup usage (`W/backup/BackupOverviewContent.tsx:521`), remote tools ("Reload the page", `W/settings/RemoteToolSettings.tsx:106`), SSO options (`W/settings/ConnectSsoCard.tsx:116`), Pushover (`W/settings/TicketPushoverSettings.tsx:31`).

### 11. Nothing is said at all
I hold these for faults, because work depends on them:
- **Policy: "Save · reaches 2246 devices" becomes a plain "Save"**, and "Outranked on 962 devices" goes. `W/configurationPolicies/ConfigPolicyDetailPage.tsx:495-501`, `W/configurationPolicies/page/precedenceApi.ts:79`.
- Contacts of an organization lose the Portal column with "Give portal access". `W/settings/contactPortalAccess.ts:153-156`.
- Organization head, on every tab but the overview: sites and primary contact vanish.
- Ticket: category and assignee become plain text that cannot be changed; suggested triage, AI draft and diagnosis vanish (`W/tickets/useTicketAiAssist.ts:83,109`).
- Tickets: the Review queue tab vanishes (`W/tickets/TicketsPage.tsx:551-557`; a comment says on purpose).

To decide, small: banners for legacy rules and for currencies, conversion badges on `/jobs`, recently resolved incidents, "Managed by policy", "Open problems" in the integrations menu, policy counts shown as "—".

### 12. Small
Many parts offer Retry after a 403, where it cannot help (about 40). Record pages do so on purpose (`W/shared/states/loadError.ts`).

## Looked at, no fault
- `/devices/groups` "Showing 0 of 2 devices": the follow-up read has no made-up answer.
- Ticket sections (time, parts, links, approvals, invoices): the closed head loses its figure, the open section says what failed and has Retry.
- Dashboard: parts hidden after 403 on purpose; a tile without Retry has the refresh of the page.
- User idle "—": has a labelled retry button. Alerts preview of a device: the count and the link stay.
- Privileged access: 9 of its reads belong to another tab. Settings and quote side reads that change nothing in view belong to dialogs or menus that were not opened.
- `/security`: says "Values shown may be incomplete".

## Packages (no file in two of them)
1. **Time limit and activity:** `DevicesPage`, `DeviceGroupsCard`, `RecoveryKeysPanel`, `StorageHealthSection`, `DeviceTimeSection`, `DeviceActivityFeed`; then the other files without a limit, except those named below (1, 9).
2. **Unreadable answers:** `CustomFieldsPage`, `vendorUpdatesApi` and the 19 places, without `UnassignedDevicesPage` (2).
3. **Organization names:** `OrgSwitcher`, `InvoicesPage`, `QuotesPage`, `ContractsList`, `AssignParkedDeviceDialog`, `RecommendedMonitors` (3).
4. **False claims:** `MigrationRequiredBanner`, `PossibleReplacementBanner`, `RemediationSuggestionsPanel`, `ProfilePage`, `ApproverAssuranceNotice` (4).
5. **Words of an error:** `L/lib/utils.ts`, `useListData`, `ListStates`, `ObjectList`, `Sidebar`, `UnassignedDevicesPage`, `DeviceReliabilityPanel`, `DeviceSoftwareInventory`, `DeviceHardwareInventory`, `DevicePatchStatusTab`, `DeviceGroupsPage`, `WebhooksPage`, `RolesPage`, `UsersPage`, with their focus (5, 6, 8).
6. **Organization record:** `OrgKeyDatesCard`, `OrgServiceTab`, `OrgOverviewTab`, `OrganizationRecordPage`, `serviceDeliverables`, `contactPortalAccess` (7, 10, 11).
7. **Policy and ticket, silent:** `ConfigPolicyDetailPage`, `precedenceApi`, `useTicketAiAssist`, `TicketsPage` (11).
8. **Retry missing:** `BrokenInstallBanner`, `TrustControlsSection`, `BackupOverviewContent`, `RemoteToolSettings`, `ConnectSsoCard`, `TicketPushoverSettings` (10).

Focus (8) in files of packages 1 to 4 and 6 goes with that package.

## Guard for CI
Same stage as the narrow-window guard, in the same job (the build and the browser are there). One read fails per page load.
- **Pages (14):** `/`, `/devices`, a device at overview, hardware and details, an organization at overview and service, `/alerts/monitors`, `/tickets`, a ticket, `/billing/invoices`, a policy, `/settings/custom-fields`, `/profile`. The reads of the frame only on `/`.
- **Every pull request:** 500 and "200 not JSON". Measured: 169 page loads with 500 took **95 s** with 4 workers on 4 CPUs; so about **3 to 4 minutes** for both (estimate, not measured on the CI machine).
- **At night:** also 403 and the 70 s hang, all pages, German once: 35 to 40 minutes (the English run here took about 40).
- **Red when:** a loading sign is left, the page is blank, `Unexpected token`, `timed out after`, `Request failed (`, `undefined` or `[object` can be read, or nothing changed and the read is not in a list of known silent reads that may only get shorter.
- **How:** an own small API server in front of the built app. Playwright's `route` switches the browser cache off. The fake clock does not move `AbortSignal.timeout`, so that has to be replaced in the page.
- It cannot judge "No … yet" beside an error; that needs a list of sentences or a person.

## Checked with the trial repairs
Build passed; type check of `apps/web` passed; 92 page loads again over the repaired reads; 77 neighbouring test files: 1,702 tests passed, **8 failed**: 4 in `MigrationRequiredBanner.test.tsx` (mock without `configOk`), 2 in `OrgKeyDatesCard.test.tsx`, 2 in `OrgServiceTab.test.tsx` (they expect the old text). The full suites were not run.

## Not reached
- The reads of the frame (16) failed with 500 on every page; the other three ways only on 13 pages.
- German only with 500 and 403, and each read once, on the first page that asks it.
- Sign-in reads were left out, as the brief says. Writes were not failed.
- Reads that start only after a click: dialogs, menus, closed tabs. Closed sections were opened only for the reads that looked silent, with 500.
- The judge was a tool. I looked at pictures of each kind of hit, not at all of the 4,119 loads; repeats on other pages were judged from the text alone.
- Retry was pressed after a 500, once per part. A second failure after Retry was not tried.
- 1280 px only.
