# Colours that follow the theme: settings, policies, flows, money and the rest

Branch: `fix/colours-that-follow-the-theme-two`, from `origin/fix/shared-parts-joined-68`. No pull request opened.

| Point | Result |
|---|---|
| 1. Repair the listed files | **Fixed now**: all 157 files. None was fixed already, none left out. |
| 2. How (tokens, meaning, 4.5:1 / 3:1, classes only) | **Fixed now**. The deviations are below. |
| 3. The guard | **Fixed now**: the cleaned files are in `W/shared/chipContrast.test.ts`. No second guard made; the list for `L/styles/fixedColours.test.ts` is below. |
| 4. Show it | **Partly**: the table is at the end. Looked at 69 pages in both themes at 1280 and 360 px with made-up data; no text in a colour of this work was under 4.5:1. Not every notice could be made to appear in its page: those were measured outside it (see "Checks"). |

## Deviations

- **Switches that are on are now `bg-primary`, not green.** `DESIGN.md` gives "selected toggles" to the primary colour. The white knob is 6.5:1 on it in light and 3.9:1 in dark; on `bg-success` it would be 2.9:1 in dark, under the 3:1 for a graphic. `W/shared/Switch.tsx` and six files of others still draw green, so a page can show both until the lines below are applied. See decision 1.
- **One switch stays red**: `DeviceLifecycleTab` (it turns on a permanent removal), now by the token `bg-destructive`.
- **Grey words on a tint** (`text-muted-foreground` inside a notice) were 4.0 to 4.4:1 in light, also where the colour itself was no fixed colour. In the changed files they are `text-foreground/80`. Grey words on a grey fill (4.2:1) take the neutral chip text (`text-foreground/70 dark:text-muted-foreground`).
- **Red words** that were `text-destructive` in these files are `text-destructive-ink`, as the brief says. They were readable on a card, but not on their own tint.
- **Kinds that are not a state are neutral now**: channel type, PSA provider, script language, CIS level, device class of a peripheral, "built-in" of a monitor, "managed by an agent". Each still has its word or sign.
- **One pie chart**: the empty ring of `DashboardTab` was a fixed light grey in a `style`; it is `hsl(var(--muted))` now. This is the only change that is not a class.
- **`trustInheritance`, "template"**: keeps its sky tint by the `info` token, with normal text, because "page" beside it is already the primary tint.
- **Five commits**: the repair, the test, what the review found, and two for a script proposal of unknown risk. That one had become the same colour as "medium"; an existing test caught it, and it is a warning again. `scriptProposalViews.test.tsx` now looks for the token instead of the amber class.

## For the list in `L/styles/fixedColours.test.ts`

Folders (under `W/`) with no fixed colour left:

```
'agreements', 'catalog', 'cisHardening', 'endpointMessages', 'psa',
```

Files of this work in which a fixed colour stays, with the reason:

```
'alerts/AlertsSummary.tsx',            // severity: the ring of critical and high
'automations/AutomationList.tsx',      // white knob of a switch
'c2c/C2CConnectionWizard.tsx',         // brand colours of Microsoft and Google
'configurationPolicies/featureTabs/DeviceLifecycleTab.tsx',   // white knob of a switch
'configurationPolicies/featureTabs/HelperTab.tsx',            // white knob of a switch
'configurationPolicies/featureTabs/OneDriveHelperTab.tsx',    // white knob of a switch
'configurationPolicies/featureTabs/SystemProtectionTab.tsx',  // white knob of a switch
'configurationPolicies/featureTabs/backupTabPrimitives.tsx',  // white knob of a switch
'integrations/AccountingConnectionPanel.tsx',                 // white knob of a switch
'scripts/ScriptForm.tsx',              // the black code editor while it loads
'sensitiveData/DashboardTab.tsx',      // chart series: a kind without a colour of its own
'settings/LoginBrandingCard.tsx',      // brand colour, and the white sheet of the customer's login page
'settings/OrgBrandingEditor.tsx',      // brand colours a customer starts with
'settings/WispPartnerSettingsCard.tsx',          // white knob of a switch
'settings/aiAgents/CapabilityPicker.tsx',        // white knob of a switch
'settings/partnerSettings/AutosaveSwitch.tsx',   // white knob of a switch
'trustCenter/TrustStatusCard.tsx',     // white knob of a switch
```

Every other file of point 1 has none. Files in the same folders that were not in the brief and still have a fixed colour (some may be right):

```
admin/AiModels.tsx
admin/OrgConnectedAppsPage.tsx
alerts/AlertList.tsx
alerts/alertConfig.ts
auditBaselines/BaselineApplyTab.tsx
auditBaselines/ComplianceDashboard.tsx
automations/AutomationRunHistory.tsx
backup/BackupProfileEditor.tsx
backup/SLAConfigDialog.tsx
backup/backupHealthBuckets.ts
billing/InvoiceDetail.tsx
billing/InvoicesPage.tsx
billing/quotes/AcceptOnBehalfDialog.tsx
billing/quotes/DistributorLookup.tsx
billing/quotes/QuoteActions.tsx
billing/quotes/QuoteDetail.tsx
configurationPolicies/featureTabs/MonitorsTab.tsx
configurationPolicies/featureTabs/PatchTab.tsx
configurationPolicies/featureTabs/RemoteAccessTab.tsx
contracts/ContractsList.tsx
contracts/RelatedContractsNotice.tsx
flows/editor/FlowEditorPage.tsx
flows/flowRunFormat.ts
integrations/AccountingConnectButton.tsx
integrations/EdrTenantMapping.tsx
integrations/IntegrationsPage.tsx
integrations/Pax8Integration.tsx
integrations/UnifiIntegration.tsx
integrations/unifi/SiteMappingCard.tsx
integrations/unifi/unifiHelpers.ts
monitoring/MonitorConditionFields.tsx
monitoring/MonitorEditor.tsx
scripts/ScriptExecutionModal.tsx
scripts/ScriptTestRunner.tsx
scripts/TenantVariableMenu.tsx
sensitiveData/constants.ts
sensitiveData/policyColumns.tsx
settings/AiAgentSchedulesSection.tsx
settings/ContactsCard.tsx
settings/InboundEmailCard.tsx
settings/OrgDefaultsEditor.tsx
settings/OrgNotificationSettings.tsx
settings/OrgRemoteAccessSettings.tsx
settings/OrgSettingsPage.tsx
settings/PartnerBrandingTab.tsx
settings/PartnerDefaultsTab.tsx
settings/PartnerSecurityTab.tsx
settings/PartnerSendingDomainTab.tsx
settings/PartnerSettingsPage.tsx
settings/ProfilePage.tsx
settings/RemoteToolSettings.tsx
settings/TdSynnexCatalogPanel.tsx
settings/TdSynnexEcExpressPanel.tsx
settings/TdSynnexSftpPanel.tsx
settings/TicketCategoriesPage.tsx
settings/TicketPushoverSettings.tsx
settings/TicketStatusesTab.tsx
settings/orgDomains/labels.ts
software/AddPackageModal.tsx
software/ComplianceDashboard.tsx
software/DeploymentWizard.tsx
software/PolicyForm.tsx
software/RecentViolations.tsx
software/SoftwareCatalog.tsx
software/SoftwarePolicyCoverageBadge.tsx
software/SoftwareVersionManager.tsx
software/titles/columns.tsx
trustCenter/TrustControlsSection.tsx
vulnerabilities/VulnBulkActionModal.tsx
```

`W/shared/chipTones.ts` keeps its palette colours: that is the severity scale.

## Checks

| Check | Result |
|---|---|
| `npx astro check` in `apps/web`, on the last commit | 7503 files, 0 errors, 0 warnings, 545 hints |
| `chipContrast.test.ts` and `scriptProposalViews.test.tsx`, on the last commit | 2 files, 362 tests passed |
| Web tests of every changed folder, and every test that reads source files | 1676 files of 3920. 31254 tests passed, 6 failed, 5 skipped, 1 todo |
| `pnpm pre-pr`, on the last commit | 73 passed, 0 failed, 0 skipped |

**Of the 6 failed tests**, 2 came from this work (`scriptProposalViews.test.tsx`) and were repaired; they pass now. The large run was not repeated as a whole after that. The other **4 fail in the same way on the base branch** and were left: 3 in `W/scripts/ScriptForm.manyOrganizations.test.tsx`, 1 in `W/settings/UserList.test.tsx`. They can turn the web job red for this branch too.

The other 2244 web test files were not run.

No API file was changed, so no API, contract or integration suite was run. No words were changed, so no language file either.

**Seen red**: the extended `chipContrast.test.ts` against the old sources: 168 of 555 measured texts under 4.5:1 (for example `bg-amber-500/10 text-amber-700` in `quarantineActions`, `text-sky-700` in `AlertDetails`, `bg-blue-500/20 text-blue-700` in `NotificationChannelList`). Against the new sources: 335 of 335 pass. (The numbers differ because the old chip strings are now one shared `CHIP_TONE`.) Solid buttons, icons, switches and grey words on a tint are not seen by this test; they were measured in the browser.

**In a browser** (production build, made-up answers instead of a real API; the build was made before the last fix, the colour of an unknown risk in `ScriptProposalParts`, which a test covers):

- *Every changed class string by itself*: 281 strings, in light and dark, at 1280 and 360 px. Text is 4.5:1 or more, signs 3:1 or more. The lowest sign is the white check mark of a finished step in `C2CConnectionWizard`, 3.85:1 in light.
- *Pages*: 69 pages, each in light and dark at 1280 and 360 px: 276 visits. 53 pages showed tinted text, 1316 pieces in all. No page was wider than its window.
- *Not seen in their page*: `/admin/trust-queue` and `/settings/ai-usage` stayed empty with the made-up data at both widths; `/sensitive-data`, `/contracts/<id>` and `/flows/<id>` did not finish loading at 1280 px. Many other pages showed only part of their states (no failed backup, no refused connection). The list below names those.
- *Still under 4.5:1 on these pages, old and not from a fixed colour*: grey words on a grey fill (4.25:1), and the grey description of a chosen option on the primary tint. The second is also in a file of this work, `BackupDestinationSection` (4.03:1); it was left as it is.

## To look at in a browser

Each in light and in dark, at 1280 px; the ones with a * also at 360 px.

1. `/admin/ai-kill-switch`: needs a platform admin. "Restore" is the main colour when the switch is off, "Kill" stays red.
2. `/admin/system`: the four tabs, with one failed connection test and one deprecation that is in effect.*
3. `/alerts/<id>` and the alert drawer: an alert from an anomaly (box with the evidence and its link); a resolved one (green sign).
4. `/alerts/channels`: one channel of each type, one with a failed last test.
5. `/automations/<id>`: one managed by a monitor, one managed by an agent, one moved to a flow; one that can be converted.*
6. `/backup`: a snapshot with an expired attestation (notice with the step-up form).*
7. `/billing/autopay`, an organization's billing settings with a changed currency, a contract with an hour block over its limit.*
8. `/c2c`: a connection that was just approved and one that was refused; the wizard at step 3.*
9. `/cis-hardening`: a score under 60, one of 60 to 79, one over 80; findings of every severity.
10. `/configuration-policies/<id>`, tabs Backup (destination failed its test, storage keys being replaced), Compliance, Helper, OneDrive, Device lifecycle, Peripherals, Vendor updates (switches on and off, each with its error shown).*
11. `/endpoint-messages`: the send dialog with each severity in the preview.
12. `/flows/<id>`: a flow with errors and warnings, over its limit, with a webhook whose secret was just made.*
13. `/integrations`: Stripe in test mode, UniFi with a restricted key, accounting with both payment switches, connection health with an incident.*
14. `/scripts`: a proposal of each risk; the import of a bundle that is partly refused; the approval of a run in the script chat.
15. `/settings/profile`: security keys and authenticator; appearance with each option chosen.
16. `/settings/sso`, an organization's portal access and domains: an unverified domain, accounts left over, a stopped directory token.*
17. `/software`: a deployment to several organizations with one failed; `/vulnerabilities`: a known exploited one of each severity, and the empty list.

## Decisions for the owner

1. **Colour of a switch that is on.** Recommendation: the primary colour everywhere, as `DESIGN.md` says and as it is in the changed files. Then apply the lines below. If green is preferred, the 13 switches of this branch need `bg-success`, and the white knob is under 3:1 in dark.
2. **Kinds without colour** (channel type, PSA provider, script language, device class). Recommendation: keep them neutral; the word and the sign tell them apart.

## Lines for files of others

- `W/shared/Switch.tsx:40`: `checked ? 'bg-primary' : 'bg-muted',`. The assertion in `W/configurationPolicies/featureTabs/SecurityTab.test.tsx:103` (`not.toContain('bg-emerald-500/80')`) then can no longer fail: change it to `bg-primary`.
- The same change, `bg-emerald-500/80` to `bg-primary`: `W/trustCenter/TrustControlsSection.tsx:48`, `W/settings/AiAgentSchedulesSection.tsx:900` and `:965`, `W/configurationPolicies/featureTabs/RemoteAccessTab.tsx:114`, `W/configurationPolicies/featureTabs/PatchTab.tsx:761`, `:1028` and `:1278`, `W/configurationPolicies/featureTabs/MonitorsTab.tsx:601`, `W/backup/BackupProfileEditor.tsx:52`.
- Chips that write `text-success` or `text-destructive` on their own 15 % tint instead of the ink colour; change them to `text-success-ink` and `text-destructive-ink`, or to `CHIP_TONE`: `W/alerts/AlertNotificationHistory.tsx`, `W/configurationPolicies/ComplianceStatusTab.tsx`, `W/configurationPolicies/featureTabs/MonitorsTab.tsx`, `W/configurationPolicies/policyListColumns.tsx`, `W/devices/DevicePatchStatusTab.tsx`, `W/devices/DeviceVendorUpdatesSection.tsx`, `W/devices/DeviceWarrantyCard.tsx`, `W/devices/DeviceWorkloadsTab.tsx`, `W/devices/list/deviceColumnCells.tsx`, `W/fleetDesign/FleetDesignViewer.tsx`, `W/monitoring/MonitorDevicesList.tsx`, `W/remediation/suggestionRowModel.ts`, `W/remote/ScheduledTasks.tsx`, `W/remote/ServicesManager.tsx`, `W/remote/SessionHistory.tsx`, `W/scripts/ScriptTestRunner.tsx`, `W/shared/ProgressBar.tsx`, `W/sites/record/SitePoliciesTab.tsx`.
- Documentation: none. `D/` names none of these colours as far as this work looked; the pictures there may show the old ones.

## Release note

Notices, labels and buttons in settings, policies, flows, billing, integrations, scripts and the admin pages now follow the dark theme: no bright boxes and no text that is too pale to read. Warnings, errors and successes have the same colours on all of these pages. Switches that are on use the main colour.

## Pull request text

**fix(web): colours of settings, policies, flows, money and the rest follow the theme**

Refs #14905

Many notices, chips, buttons and words used fixed colours of the light theme (`bg-amber-50 text-amber-800`). In the dark theme these were bright patches or text with too little contrast. 157 files now use the theme tokens: a tint, a border and the ink colour of the same meaning (`apps/web/DESIGN.md`, "Ink Rule").

- Chips use `CHIP_TONE`; severities use `SEVERITY_CHIP`.
- Kinds that are not a state (channel type, PSA provider, script language, CIS level, device class) are neutral.
- Green and blue main buttons are the normal main button. Buttons that remove something stay red, by the token.
- Hand-drawn switches that are on use the primary colour, as `DESIGN.md` says for selected toggles.
- Grey words inside a notice are darker, because they were under 4.5:1 in the light theme.

Only classes change, and the grey of one empty pie chart. No words, layout, order, permissions or API.

**Tests**: `chipContrast.test.ts` now measures the coloured text of these files against the real tokens in both themes. Against the old sources 168 of its checks fail.

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01PmtbuqvdX5iZnSvSASrfpv

## Point 4: what was there, what is there now

One row for each file, with up to three examples. Contrast is the lowest of the changed class strings of the file, on the page and on a card, before → after (`L/testUtils/themeContrast`). "–" means that the string has no text colour of its own that could be measured. A value from 3.0 to 4.4 after the change is a sign (an icon or a check mark), which needs 3:1.

| File | Before | Now | Light | Dark |
|---|---|---|---|---|
| `admin/AiKillSwitch.tsx` | `bg-green-600 hover:bg-green-700`<br>`bg-red-600 hover:bg-red-700` | `bg-primary text-primary-foreground hover:bg-primary/90`<br>`bg-destructive text-destructive-foreground hover:bg-destructive/90` | – → 5.7 | – → 4.9 |
| `admin/LlmProviderCatalog.tsx` | `text-green-600`<br>`text-red-600`<br>`text-blue-600`<br>and 1 more of this kind | `text-success-ink`<br>`text-destructive-ink`<br>`text-primary` | 3.1 → 6.2 | 3.4 → 4.6 |
| `admin/PromptVariantsCard.tsx` | `text-red-600 dark:text-red-400`<br>`text-amber-700 dark:text-amber-400` | `text-destructive-ink`<br>`text-warning-ink` | 4.5 → 6.3 | 6.2 → 6.8 |
| `admin/TrustClassifierBanner.tsx` | `text-amber-700 dark:text-amber-400` | `text-warning-ink` | 4.8 → 6.3 | 10.5 → 9.9 |
| `admin/UserDevicesPage.tsx` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200`<br>`bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`<br>and 2 more of this kind | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink`<br>`bg-success/10 text-success-ink` | 4.2 → 5.6 | 4.7 → 4.7 |
| `admin/WispAdminPage.tsx` | `text-red-700 dark:text-red-300`<br>`bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/30 dark:border-amber-900 dark:text-amber-200` | `text-destructive-ink`<br>`bg-warning/10 border-warning/40 text-warning-ink` | 6.1 → 5.8 | 9.4 → 6.8 |
| `admin/quarantineActions.tsx` | `bg-amber-500/10 text-amber-700` | `bg-warning/10 text-warning-ink` | 4.5 → 5.8 | 3.0 → 8.4 |
| `admin/system/ConnectionHealthJobsCard.tsx` | `bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200`<br>`bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200`<br>`bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200`<br>and 2 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.warning`<br>`CHIP_TONE.danger` | 6.5 → 5.3 | 10.7 → 5.6 |
| `admin/system/ConnectionsTab.tsx` | `bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200`<br>`bg-muted text-muted-foreground`<br>`bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200`<br>and 4 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.warning` | 4.2 → 5.3 | 4.7 → 4.7 |
| `admin/system/DeprecationsTab.tsx` | `bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200`<br>`bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200`<br>`bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200`<br>and 3 more of this kind | `CHIP_TONE.danger`<br>`CHIP_TONE.warning`<br>`CHIP_TONE.info` | 6.9 → 5.0 | 10.6 → 5.4 |
| `admin/system/HealthTab.tsx` | `bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200`<br>`bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200`<br>`bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200`<br>and 2 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.danger`<br>`CHIP_TONE.warning` | 4.2 → 5.3 | 4.7 → 4.7 |
| `agreements/AgreementTemplateEditor.tsx` | `border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300`<br>`text-destructive` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-destructive-ink` | 4.5 → 5.8 | 5.6 → 6.8 |
| `alerts/AlertDetailPage.tsx` | `border-sky-500/30 bg-sky-500/10`<br>`text-muted-foreground`<br>`text-sky-700`<br>and 2 more of this kind | `border-primary/30 bg-primary/10`<br>`text-foreground/80`<br>`text-primary-ink` | 2.8 → 3.7 | 3.1 → 6.2 |
| `alerts/AlertDetails.tsx` | `border-sky-500/30 bg-sky-500/10`<br>`text-muted-foreground`<br>`text-sky-700`<br>and 1 more of this kind | `border-primary/30 bg-primary/10`<br>`text-foreground/80`<br>`text-primary-ink` | 2.0 → 5.8 | 3.1 → 6.4 |
| `alerts/AlertsSummary.tsx` | `bg-red-500/15 text-red-700 dark:text-red-400`<br>`bg-green-500/15 text-green-700 dark:text-green-400`<br>`text-red-600 dark:text-red-400`<br>and 1 more of this kind | `CHIP_TONE.danger`<br>`CHIP_TONE.success`<br>`text-destructive-ink` | 3.1 → 5.3 | 5.5 → 5.6 |
| `alerts/NotificationChannelList.tsx` | `bg-blue-500/20 text-blue-700 border-blue-500/40`<br>`bg-purple-500/20 text-purple-700 border-purple-500/40`<br>`bg-indigo-500/20 text-indigo-700 border-indigo-500/40`<br>and 9 more of this kind | `CHIP_TONE.neutral`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.neutral` | 3.1 → 3.7 | 1.8 → 4.7 |
| `auditBaselines/BaselineList.tsx` | `bg-success/15 text-success-ink border-success/30`<br>`bg-muted text-foreground/70 dark:text-muted-foreground border-border`<br>`bg-green-500`<br>and 1 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.neutral`<br>`bg-success` | 5.3 → 5.3 | 4.7 → 4.7 |
| `auditBaselines/BaselineOverviewTab.tsx` | `bg-success/15 text-success-ink border-success/30`<br>`bg-muted text-foreground/70 dark:text-muted-foreground border-border`<br>`bg-green-500`<br>and 1 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.neutral`<br>`bg-success` | 5.3 → 5.3 | 4.7 → 4.7 |
| `automations/AutomationEditPage.tsx` | `text-destructive`<br>`border-destructive/40 bg-destructive/10 text-destructive`<br>`text-muted-foreground`<br>and 5 more of this kind | `text-destructive-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-foreground/80` | 4.6 → 5.8 | 4.6 → 5.6 |
| `automations/AutomationList.tsx` | `bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-200` | `bg-muted text-foreground/70 dark:text-muted-foreground` | 6.0 → 5.7 | 11.5 → 4.7 |
| `automations/conversion/ConversionPanel.tsx` | `border-amber-500/40`<br>`border-amber-500/40 bg-amber-500/10` | `border-warning/40`<br>`border-warning/40 bg-warning/10` | – → – | – → – |
| `automations/conversion/FidelityBadge.tsx` | `border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300`<br>`border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200`<br>`border-destructive/40 bg-destructive/10 text-destructive` | `CHIP_TONE.success`<br>`CHIP_TONE.warning`<br>`CHIP_TONE.danger` | 4.6 → 5.3 | 5.0 → 5.6 |
| `automations/conversion/SwitchDialog.tsx` | `border-amber-500/40 bg-amber-500/10` | `border-warning/40 bg-warning/10` | – → – | – → – |
| `automations/runTriggers.tsx` | `border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300` | `border-warning/30 bg-warning/10 text-warning-ink` | 6.3 → 5.8 | 10.6 → 8.4 |
| `backup/SnapshotBrowser.tsx` | `text-destructive`<br>`border-violet-500/40 bg-violet-500/10 text-violet-800 dark:text-violet-300`<br>`text-amber-600`<br>and 1 more of this kind | `text-destructive-ink`<br>`border-border bg-muted text-foreground/70 dark:text-muted-foreground`<br>`text-warning-strong` | 3.0 → 4.3 | 4.6 → 4.7 |
| `backup/useUnattestedRestoreStepUp.tsx` | `text-destructive`<br>`border-amber-500/40 bg-amber-500/10`<br>`text-muted-foreground` | `text-destructive-ink`<br>`border-warning/40 bg-warning/10`<br>`text-foreground/80` | 4.7 → 6.8 | 5.6 → 6.8 |
| `billing/AiUsagePricingFields.tsx` | `text-destructive`<br>`border-amber-500/40 bg-amber-500/5` | `text-destructive-ink`<br>`border-warning/40 bg-warning/10` | 5.4 → 6.8 | 5.6 → 6.8 |
| `billing/AutopayListPage.tsx` | `text-amber-800 dark:text-amber-200`<br>`dark:text-amber-200':''}` | `text-warning-ink`<br>`text-warning-ink` | 6.8 → 6.3 | 14.4 → 9.9 |
| `billing/InvoiceLineDevices.tsx` | `text-amber-700 dark:text-amber-400` | `text-warning-ink` | 4.8 → 6.3 | 10.5 → 9.9 |
| `billing/OrgAutopayCard.tsx` | `text-amber-800 dark:text-amber-200` | `text-warning-ink` | 6.8 → 6.3 | 14.4 → 9.9 |
| `billing/OrgBillingProfile.tsx` | `text-destructive`<br>`border-amber-500/40 bg-amber-500/5` | `text-destructive-ink`<br>`border-warning/40 bg-warning/10` | 5.4 → 6.8 | 5.6 → 6.8 |
| `billing/OrgBillingSettings.tsx` | `border-amber-500/40 bg-amber-500/5`<br>`text-amber-700 dark:text-amber-400`<br>`text-muted-foreground`<br>and 1 more of this kind | `border-warning/40 bg-warning/10`<br>`text-warning-ink`<br>`text-foreground/80` | 4.7 → 6.3 | 5.6 → 6.8 |
| `billing/PaymentsSettingsTab.tsx` | `text-amber-800 dark:text-amber-200`<br>`text-destructive` | `text-warning-ink`<br>`text-destructive-ink` | 5.4 → 6.3 | 5.6 → 6.8 |
| `billing/quotes/QuoteStructuredBlockEditor.tsx` | `border-warning/40 bg-warning/10 text-warning-foreground dark:text-warning`<br>`border-amber-500/40 bg-amber-500/10` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`border-warning/40 bg-warning/10` | 12.1 → 5.8 | 7.6 → 8.4 |
| `billing/quotes/QuoteWorkspace.tsx` | `border-amber-500/40 bg-amber-500/10` | `border-warning/40 bg-warning/10` | – → – | – → – |
| `c2c/C2CConnectionWizard.tsx` | `bg-emerald-500 text-white`<br>`bg-muted text-muted-foreground`<br>`border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-950/30`<br>and 5 more of this kind | `bg-success text-success-foreground`<br>`CHIP_TONE.neutral`<br>`border-primary/40 bg-primary/10` | 4.2 → 3.8 | 4.7 → 4.7 |
| `c2c/C2CDashboard.tsx` | `border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300`<br>`text-emerald-600 hover:text-emerald-800 dark:text-emerald-400`<br>`border-red-200 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300`<br>and 1 more of this kind | `border-success/40 bg-success/10 text-success-ink`<br>`text-success-ink hover:text-foreground`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 3.5 → 5.6 | 6.2 → 6.0 |
| `c2c/c2cCells.tsx` | `bg-emerald-500/15 text-emerald-600 dark:text-emerald-400`<br>`bg-red-500/15 text-red-600 dark:text-red-400`<br>`bg-blue-500/15 text-blue-600 dark:text-blue-400`<br>and 3 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.danger`<br>`CHIP_TONE.info` | 2.7 → 5.0 | 4.7 → 4.7 |
| `catalog/PolishButton.tsx` | `bg-muted text-muted-foreground`<br>`border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200`<br>`bg-amber-500/20`<br>and 1 more of this kind | `bg-muted text-foreground/70 dark:text-muted-foreground`<br>`border-warning/40 bg-warning/10 text-warning-ink`<br>`bg-warning/15` | 4.2 → 5.7 | 4.7 → 4.7 |
| `cisHardening/CisBaselinesTab.tsx` | `bg-blue-500/20 text-blue-700 border-blue-500/30`<br>`bg-purple-500/20 text-purple-700 border-purple-500/30`<br>`bg-gray-500/20 text-gray-700 border-gray-500/30`<br>and 4 more of this kind | `CHIP_TONE.neutral`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.neutral` | 4.2 → 5.3 | 1.4 → 4.7 |
| `cisHardening/CisComplianceRow.tsx` | `bg-blue-500/20 text-blue-700 border-blue-500/30`<br>`bg-yellow-500/20 text-yellow-800 border-yellow-500/40`<br>`bg-orange-500/20 text-orange-700 border-orange-500/40`<br>and 8 more of this kind | `SEVERITY_CHIP.low`<br>`SEVERITY_CHIP.medium`<br>`SEVERITY_CHIP.high` | 4.0 → 4.8 | 1.7 → 4.7 |
| `cisHardening/CisSummaryCards.tsx` | `text-emerald-600`<br>`text-amber-600`<br>`text-red-600`<br>and 3 more of this kind | `text-success-ink`<br>`text-warning-ink`<br>`text-destructive-ink` | 3.0 → 6.3 | 3.8 → 6.8 |
| `configurationPolicies/featureTabs/AutomationTab.tsx` | `border-destructive/30 bg-destructive/10 text-destructive`<br>`bg-primary/10 text-primary`<br>`border-yellow-500/40 bg-yellow-500/10 text-yellow-700`<br>and 5 more of this kind | `border-destructive/30 bg-destructive/10 text-destructive-ink`<br>`bg-primary/10 text-primary-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink` | 4.4 → 5.4 | 3.1 → 5.7 |
| `configurationPolicies/featureTabs/AutomationTriggerList.tsx` | `border-amber-500/40 bg-amber-500/10`<br>`text-destructive hover:bg-destructive/10`<br>`text-destructive`<br>and 1 more of this kind | `border-warning/40 bg-warning/10`<br>`text-destructive-ink hover:bg-destructive/10`<br>`text-destructive-ink` | 4.7 → 6.3 | 3.6 → 6.8 |
| `configurationPolicies/featureTabs/BackupDestinationSection.tsx` | `text-emerald-600`<br>`bg-primary/10 text-primary`<br>`bg-muted text-muted-foreground`<br>and 5 more of this kind | `text-success`<br>`bg-primary/10 text-primary-ink`<br>`bg-muted text-foreground/70 dark:text-muted-foreground` | 3.5 → 3.7 | 2.6 → 4.7 |
| `configurationPolicies/featureTabs/BackupTab.tsx` | `border-primary bg-primary/10 text-primary`<br>`text-destructive`<br>`text-muted-foreground`<br>and 9 more of this kind | `border-primary bg-primary/10 text-primary-ink`<br>`text-destructive-ink`<br>`text-foreground/80` | 4.2 → 5.4 | 1.7 → 4.7 |
| `configurationPolicies/featureTabs/ComplianceTab.tsx` | `text-destructive`<br>`bg-blue-500`<br>`bg-yellow-500`<br>and 8 more of this kind | `text-destructive-ink`<br>`bg-primary`<br>`bg-warning-strong` | 2.2 → 5.4 | 4.1 → 5.7 |
| `configurationPolicies/featureTabs/DeviceLifecycleTab.tsx` | `bg-red-500/80`<br>`text-red-600`<br>`border-red-500/40 bg-red-500/10`<br>and 2 more of this kind | `bg-destructive`<br>`text-destructive-ink`<br>`border-destructive/40 bg-destructive/10` | 4.5 → 6.8 | 2.8 → 6.8 |
| `configurationPolicies/featureTabs/DuplicateConditionNotice.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100` | `border-warning/40 bg-warning/10 text-warning-ink` | 8.8 → 5.8 | 15.4 → 8.4 |
| `configurationPolicies/featureTabs/HelperTab.tsx` | `bg-emerald-500/80` | `bg-primary` | – → – | – → – |
| `configurationPolicies/featureTabs/HypervMethodFields.tsx` | `border-amber-500/40 bg-amber-500/10 text-amber-900` | `border-warning/40 bg-warning/10 text-warning-ink` | 8.0 → 5.8 | 1.7 → 8.4 |
| `configurationPolicies/featureTabs/OneDriveHelperTab.tsx` | `border-primary/40 text-primary hover:bg-primary/10`<br>`border-destructive/40 text-destructive hover:bg-destructive/10`<br>`text-destructive`<br>and 1 more of this kind | `border-primary/40 text-primary-ink hover:bg-primary/10`<br>`border-destructive/40 text-destructive-ink hover:bg-destructive/10`<br>`text-destructive-ink` | 5.4 → 6.2 | 4.6 → 6.4 |
| `configurationPolicies/featureTabs/OneDriveLibraryPicker.tsx` | `border-amber-500/40 bg-amber-500/10`<br>`text-amber-600`<br>`text-muted-foreground`<br>and 4 more of this kind | `border-warning/40 bg-warning/10`<br>`text-warning-strong / text-warning-ink`<br>`text-foreground/80` | 3.0 → 4.3 | 3.0 → 6.4 |
| `configurationPolicies/featureTabs/PeripheralControlTab.tsx` | `bg-blue-500/20 text-blue-700 border-blue-500/40`<br>`bg-purple-500/20 text-purple-700 border-purple-500/40`<br>`bg-indigo-500/20 text-indigo-700 border-indigo-500/40`<br>and 8 more of this kind | `CHIP_TONE.neutral`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.neutral` | 2.0 → 5.3 | 1.8 → 4.7 |
| `configurationPolicies/featureTabs/RemediationScriptPicker.tsx` | `bg-blue-500/20 text-blue-700`<br>`bg-green-500/20 text-green-700`<br>`bg-yellow-500/20 text-yellow-700`<br>and 2 more of this kind | `CHIP_TONE.neutral`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.neutral` | 4.0 → 5.7 | 1.4 → 4.7 |
| `configurationPolicies/featureTabs/RuleSetPicker.tsx` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`border-amber-500/40 bg-amber-500/10`<br>`text-muted-foreground`<br>and 1 more of this kind | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`border-warning/40 bg-warning/10`<br>`text-foreground/80` | 4.6 → 5.8 | 2.5 → 6.0 |
| `configurationPolicies/featureTabs/SecurityAgentsTab.tsx` | `border-primary/30 bg-primary/10 text-primary`<br>`border-destructive/30 bg-destructive/10 text-destructive`<br>`bg-muted text-muted-foreground`<br>and 1 more of this kind | `border-primary/30 bg-primary/10 text-primary-ink`<br>`border-destructive/30 bg-destructive/10 text-destructive-ink`<br>`bg-muted text-foreground/70 dark:text-muted-foreground` | 4.2 → 5.4 | 4.1 → 4.7 |
| `configurationPolicies/featureTabs/SecurityTab.tsx` | `border-amber-500/30 bg-amber-500/10 text-amber-700`<br>`text-emerald-700" text-muted-foreground"}`<br>`bg-emerald-500/15 text-emerald-700`<br>and 1 more of this kind | `border-warning/30 bg-warning/10 text-warning-ink`<br>`CHIP_TONE.success ; CHIP_TONE.neutral ; CHIP_TONE.success ; CHIP_TONE.neutral`<br>`CHIP_TONE.success ; CHIP_TONE.neutral ; CHIP_TONE.success ; CHIP_TONE.neutral` | 4.2 → 5.3 | 2.6 → 4.7 |
| `configurationPolicies/featureTabs/StorageKeyRevocationCard.tsx` | `border-amber-500/40 bg-amber-500/5`<br>`text-amber-600`<br>`text-muted-foreground`<br>and 2 more of this kind | `border-warning/40 bg-warning/10`<br>`text-warning-strong`<br>`text-foreground/80` | 3.0 → 4.3 | 3.6 → 6.4 |
| `configurationPolicies/featureTabs/SystemProtectionTab.tsx` | `bg-emerald-500/80`<br>`border-amber-500/40 bg-amber-500/10`<br>`text-amber-600` | `bg-primary`<br>`border-warning/40 bg-warning/10`<br>`text-warning-strong` | 3.0 → 4.3 | 5.6 → 9.0 |
| `configurationPolicies/featureTabs/VendorUpdatesTab.tsx` | `border-primary/30 bg-primary/10 text-primary`<br>`border-destructive/30 bg-destructive/10 text-destructive`<br>`border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300`<br>and 1 more of this kind | `border-primary/30 bg-primary/10 text-primary-ink`<br>`border-destructive/30 bg-destructive/10 text-destructive-ink`<br>`border-warning/30 bg-warning/10 text-warning-ink` | 4.2 → 5.4 | 4.1 → 4.7 |
| `configurationPolicies/featureTabs/WakeStatusPanel.tsx` | `text-amber-700` | `text-warning-ink` | 4.8 → 6.3 | 3.6 → 9.9 |
| `configurationPolicies/featureTabs/WarrantyTab.tsx` | `border-amber-500/40 bg-amber-500/10` | `border-warning/40 bg-warning/10` | – → – | – → – |
| `configurationPolicies/featureTabs/backupTabPrimitives.tsx` | `bg-emerald-500/80`<br>`text-destructive` | `bg-primary`<br>`text-destructive-ink` | 5.4 → 6.8 | 5.6 → 6.8 |
| `contracts/AllowanceCell.tsx` | `border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.9 → 5.8 | 11.8 → 8.4 |
| `contracts/DeviceCoverageNotice.tsx` | `border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-300` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.9 → 5.8 | 11.8 → 8.4 |
| `contracts/HourBlockPanel.tsx` | `bg-amber-500`<br>`text-destructive` | `bg-warning-strong`<br>`text-destructive-ink` | 5.4 → 6.8 | 5.6 → 6.8 |
| `endpointMessages/EndpointMessagesPage.tsx` | `bg-violet-500/10 text-violet-700 dark:text-violet-300` | `bg-muted text-foreground/70 dark:text-muted-foreground` | 6.1 → 5.7 | 8.8 → 4.7 |
| `endpointMessages/MessagePreviewCard.tsx` | `border-sky-500/50`<br>`border-amber-500/60`<br>`border-red-500/60` | `border-primary/40`<br>`border-warning/40`<br>`border-destructive/40` | – → – | – → – |
| `endpointMessages/SendMessageDialog.tsx` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`text-destructive`<br>`text-emerald-600` | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-destructive-ink`<br>`text-success-ink` | 3.5 → 5.8 | 4.9 → 6.0 |
| `endpointMessages/messageBadges.tsx` | `bg-blue-500/10 text-blue-700 dark:text-blue-300`<br>`bg-amber-500/10 text-amber-700 dark:text-amber-300`<br>`bg-red-500/10 text-red-700 dark:text-red-300` | `CHIP_TONE.info`<br>`CHIP_TONE.warning`<br>`CHIP_TONE.danger` | 4.5 → 5.0 | 8.7 → 5.4 |
| `flows/FlowDeliveriesList.tsx` | `bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300`<br>`bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300`<br>`bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300` | `CHIP_TONE.success`<br>`CHIP_TONE.warning`<br>`CHIP_TONE.danger` | 6.4 → 5.3 | 8.4 → 5.6 |
| `flows/FlowEnableDialog.tsx` | `border-amber-500/40 bg-amber-500/10` | `border-warning/40 bg-warning/10` | – → – | – → – |
| `flows/FlowIssuesPanel.tsx` | `border-amber-500/40 bg-amber-500/5`<br>`text-muted-foreground`<br>`text-primary` | `border-warning/40 bg-warning/10`<br>`text-foreground/80`<br>`text-primary-ink` | 4.7 → 6.2 | 4.6 → 6.4 |
| `flows/FlowStepList.tsx` | `bg-muted text-muted-foreground`<br>`bg-emerald-500/15 text-emerald-700 dark:text-emerald-400` | `bg-muted text-foreground/70 dark:text-muted-foreground`<br>`bg-success/15 text-success-ink` | 4.2 → 5.3 | 4.7 → 4.7 |
| `flows/FlowUsageMeter.tsx` | `bg-amber-500`<br>`border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200` | `bg-warning-strong`<br>`border-warning/40 bg-warning/10 text-warning-ink` | 8.8 → 5.8 | 12.0 → 8.4 |
| `flows/FlowWebhookPanel.tsx` | `text-destructive`<br>`text-amber-700 dark:text-amber-400` | `text-destructive-ink`<br>`text-warning-ink` | 4.8 → 6.3 | 5.6 → 6.8 |
| `flows/FlowWebhookSecretDialog.tsx` | `text-amber-700 dark:text-amber-400`<br>`text-destructive` | `text-warning-ink`<br>`text-destructive-ink` | 4.8 → 6.3 | 5.6 → 6.8 |
| `flows/FlowsPage.tsx` | `bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300` | `bg-warning/15 text-warning-ink` | 6.4 → 5.6 | 10.4 → 7.5 |
| `flows/editor/TargetSection.tsx` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`border-amber-500/40 bg-amber-500/10` | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`border-warning/40 bg-warning/10` | 4.6 → 5.8 | 5.0 → 6.0 |
| `flows/flowListActions.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 8.8 → 5.8 | 12.0 → 8.4 |
| `flows/flowRecordHeader.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200`<br>`text-amber-700 dark:text-amber-400` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-warning-ink` | 4.8 → 5.8 | 10.5 → 8.4 |
| `integrations/AccountingConnectionPanel.tsx` | `border-destructive/40 text-destructive hover:bg-destructive/10`<br>`bg-emerald-500/80`<br>`text-destructive` | `border-destructive/40 text-destructive-ink hover:bg-destructive/10`<br>`bg-primary`<br>`text-destructive-ink` | 5.4 → 6.8 | 5.6 → 6.8 |
| `integrations/BackupProviderCustomerMapping.tsx` | `border-sky-200 bg-sky-50 text-sky-700`<br>`text-emerald-600` | `border-primary/40 bg-primary/10 text-primary-ink`<br>`text-success` | 3.5 → 3.7 | 4.9 → 5.7 |
| `integrations/ConnectionHealthPanel.tsx` | `text-red-700 dark:text-red-400`<br>`text-green-600 dark:text-green-400`<br>`text-red-600 dark:text-red-400`<br>and 3 more of this kind | `text-destructive-ink`<br>`text-success`<br>`text-destructive-ink` | 3.0 → 3.7 | 6.2 → 5.6 |
| `integrations/StripePaymentsIntegration.tsx` | `border-destructive/40 text-destructive hover:bg-destructive/10`<br>`border-destructive/40 bg-destructive/10 text-destructive`<br>`text-destructive`<br>and 3 more of this kind | `border-destructive/40 text-destructive-ink hover:bg-destructive/10`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-destructive-ink` | 4.5 → 5.3 | 5.0 → 5.9 |
| `integrations/unifi/ApiKeysCard.tsx` | `border-emerald-200 bg-emerald-50 text-emerald-700`<br>`border-amber-200 bg-amber-50 text-amber-700`<br>`border-red-200 bg-red-50 text-red-700`<br>and 3 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.warning`<br>`CHIP_TONE.danger` | 4.8 → 5.3 | 2.8 → 4.7 |
| `integrations/unifi/ConnectedSummaryCard.tsx` | `border-amber-200 bg-amber-50 text-amber-800`<br>`text-amber-700`<br>`border-red-200 bg-red-50 text-red-800`<br>and 1 more of this kind | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-warning-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 4.8 → 5.8 | 2.8 → 6.0 |
| `integrations/unifi/ControllersCard.tsx` | `text-amber-600` | `text-warning-ink` | 3.0 → 6.3 | 5.6 → 9.9 |
| `integrations/unifi/RestrictedKeyNotice.tsx` | `border-amber-200 bg-amber-50 text-amber-800` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.9 → 5.8 | 6.9 → 8.4 |
| `integrations/unifi/SyncHistoryCard.tsx` | `text-amber-700`<br>`text-red-700` | `text-warning-ink`<br>`text-destructive-ink` | 4.8 → 6.3 | 2.8 → 6.8 |
| `integrations/unifi/TelemetryCollectorsCard.tsx` | `text-amber-600`<br>`text-red-600`<br>`border-destructive/40 text-destructive hover:bg-destructive/10` | `text-warning-ink`<br>`text-destructive-ink`<br>`border-destructive/40 text-destructive-ink hover:bg-destructive/10` | 3.0 → 6.3 | 3.8 → 6.8 |
| `monitoring/BuiltInBadge.tsx` | `border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-700 dark:bg-sky-950 dark:text-sky-200` | `border-border bg-muted text-foreground/70 dark:text-muted-foreground` | 7.0 → 5.7 | 10.5 → 4.7 |
| `monitoring/MonitorClearsWhenFields.tsx` | `text-destructive`<br>`text-amber-700 dark:text-amber-400` | `text-destructive-ink`<br>`text-warning-ink` | 4.8 → 6.3 | 5.6 → 6.8 |
| `monitoring/MonitorLifecycleFields.tsx` | `text-destructive`<br>`text-amber-700 dark:text-amber-400` | `text-destructive-ink`<br>`text-warning-ink` | 4.8 → 6.3 | 5.6 → 6.8 |
| `psa/PsaAlertTicketingCard.tsx` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300` | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink` | 4.6 → 5.8 | 5.0 → 6.0 |
| `psa/PsaCompanyImport.tsx` | `border-amber-500 bg-amber-50 dark:border-amber-600 dark:bg-amber-950`<br>`text-amber-600 dark:text-amber-400`<br>`text-amber-900 dark:text-amber-200`<br>and 3 more of this kind | `border-warning bg-warning/10`<br>`text-warning-strong`<br>`text-warning-ink` | 3.0 → 4.3 | 5.6 → 6.8 |
| `psa/PsaConnectionList.tsx` | `bg-blue-500/10 text-blue-600`<br>`bg-emerald-500/10 text-emerald-600`<br>`bg-indigo-500/10 text-indigo-600`<br>and 3 more of this kind | `CHIP_TONE.neutral`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.neutral` | 2.7 → 5.7 | 2.5 → 4.7 |
| `psa/PsaConnectionsPage.tsx` | `border-green-200 bg-green-50 dark:border-green-800 dark:bg-green-950`<br>`text-green-600 dark:text-green-400`<br>`text-green-800 dark:text-green-200`<br>and 7 more of this kind | `border-success/40 bg-success/10`<br>`text-success`<br>`text-success-ink` | 3.1 → 3.7 | 4.7 → 6.0 |
| `scripts/CustomFieldHelp.tsx` | `text-amber-700 dark:text-amber-500` | `text-warning-ink` | 4.8 → 6.3 | 8.4 → 9.9 |
| `scripts/GroupTargetPicker.tsx` | `bg-primary/10 text-primary`<br>`border-destructive/40 bg-destructive/10 text-destructive`<br>`border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-400` | `bg-primary/10 text-primary-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink` | 4.6 → 5.4 | 4.1 → 5.7 |
| `scripts/ScriptAiMessages.tsx` | `text-green-500`<br>`border-amber-500/50 bg-amber-50 dark:bg-amber-950/30`<br>`text-amber-800 dark:text-amber-200`<br>and 2 more of this kind | `text-success`<br>`border-warning/40 bg-warning/10`<br>`text-warning-ink` | 2.1 → 3.7 | 8.1 → 4.9 |
| `scripts/ScriptBundleImport.tsx` | `border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400`<br>`text-destructive`<br>`bg-green-500/15 text-green-700 dark:text-green-400`<br>and 3 more of this kind | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-destructive-ink`<br>`CHIP_TONE.success` | 4.1 → 5.3 | 4.6 → 5.6 |
| `scripts/ScriptForm.tsx` | `text-destructive`<br>`text-amber-600 dark:text-amber-500`<br>`bg-primary/10 text-primary`<br>and 2 more of this kind | `text-destructive-ink`<br>`text-warning-ink`<br>`bg-primary/10 text-primary-ink` | 3.0 → 5.4 | 4.1 → 4.7 |
| `scripts/ScriptProposalParts.tsx` | `bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200`<br>`bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200`<br>`bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-200`<br>and 3 more of this kind | `CHIP_TONE.success`<br>`SEVERITY_CHIP.medium`<br>`SEVERITY_CHIP.high` | 4.8 → 4.9 | 5.6 → 5.9 |
| `scripts/ScriptsPage.tsx` | `bg-blue-500/20 text-blue-700`<br>`bg-green-500/20 text-green-700`<br>`bg-yellow-500/20 text-yellow-700`<br>and 1 more of this kind | `CHIP_TONE.neutral`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.neutral` | 4.0 → 5.7 | 1.4 → 4.7 |
| `sensitiveData/DashboardTab.tsx` | `text-red-500`<br>`text-green-500`<br>`text-yellow-500` | `text-destructive-ink`<br>`text-success-ink`<br>`text-warning-ink` | 1.8 → 6.3 | 4.7 → 6.8 |
| `settings/AiBudgetThresholdsInput.tsx` | `text-red-600` | `text-destructive-ink` | 4.5 → 6.8 | 3.8 → 6.8 |
| `settings/AiUsagePage.tsx` | `bg-amber-500/15 text-amber-700 dark:text-amber-400`<br>`bg-primary/10 text-primary`<br>`bg-muted text-muted-foreground`<br>and 1 more of this kind | `CHIP_TONE.warning`<br>`CHIP_TONE.info`<br>`CHIP_TONE.neutral` | 4.2 → 5.0 | 4.1 → 4.7 |
| `settings/ApproverDevicesSection.tsx` | `bg-primary/10 text-primary`<br>`bg-muted text-muted-foreground`<br>`bg-amber-500/10 text-amber-600`<br>and 1 more of this kind | `bg-primary/10 text-primary-ink`<br>`bg-muted text-foreground/70 dark:text-muted-foreground`<br>`bg-warning/10 text-warning-ink` | 2.8 → 5.4 | 4.1 → 4.7 |
| `settings/FlowLimitsSettings.tsx` | `text-amber-700 dark:text-amber-400`<br>`text-destructive` | `text-warning-ink`<br>`text-destructive-ink` | 4.8 → 6.3 | 5.6 → 6.8 |
| `settings/LoginBrandingCard.tsx` | `border-destructive/40 bg-destructive/10 text-destructive` | `border-destructive/40 bg-destructive/10 text-destructive-ink` | 4.6 → 5.8 | 5.0 → 6.0 |
| `settings/MFASettings.tsx` | `border-emerald-500/40 bg-emerald-500/10 text-emerald-600`<br>`border-amber-500/40 bg-amber-500/10 text-amber-600`<br>`bg-emerald-500/10 text-emerald-600`<br>and 6 more of this kind | `border-success/40 bg-success/10 text-success-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink`<br>`bg-success/10 text-success-ink` | 2.8 → 5.6 | 4.2 → 4.7 |
| `settings/OrgAiBudgetSettings.tsx` | `text-amber-600 dark:text-amber-400`<br>`text-destructive`<br>`border-destructive/40 bg-destructive/10 text-destructive` | `text-warning-ink`<br>`text-destructive-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 3.0 → 5.8 | 5.0 → 6.0 |
| `settings/OrgAuditRetentionSettings.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200`<br>`text-destructive` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-destructive-ink` | 5.4 → 5.8 | 5.6 → 6.8 |
| `settings/OrgBrandingEditor.tsx` | `text-amber-700 dark:text-amber-400`<br>`text-amber-600 dark:text-amber-400`<br>`text-destructive` | `text-warning-ink`<br>`text-warning-ink`<br>`text-destructive-ink` | 3.0 → 6.3 | 5.6 → 6.8 |
| `settings/OrgEventLogSettings.tsx` | `border-destructive/40 bg-destructive/10 text-destructive`<br>`text-amber-600 dark:text-amber-400` | `border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-warning-ink` | 3.0 → 5.8 | 5.0 → 6.0 |
| `settings/OrgMlFeaturesCard.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 8.8 → 5.8 | 12.0 → 8.4 |
| `settings/OrgPortalPreviewPanel.tsx` | `border-amber-500/40 bg-amber-500/5`<br>`text-destructive` | `border-warning/40 bg-warning/10`<br>`text-destructive-ink` | 5.4 → 6.8 | 5.6 → 6.8 |
| `settings/OrgSecuritySettings.tsx` | `text-amber-600 dark:text-amber-400`<br>`border-destructive/40 bg-destructive/10 text-destructive`<br>`border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200` | `text-warning-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`border-success/40 bg-success/10 text-success-ink` | 3.0 → 5.6 | 5.0 → 6.0 |
| `settings/PlanAndFeaturesPage.tsx` | `border-amber-500/40 bg-amber-500/5`<br>`bg-primary/10 text-primary`<br>`bg-success/15 text-success`<br>and 3 more of this kind | `border-warning/40 bg-warning/10`<br>`bg-primary/10 text-primary-ink`<br>`bg-success/15 text-success-ink` | 3.0 → 5.3 | 4.1 → 4.7 |
| `settings/SsoCallbackAddressPanel.tsx` | `border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 6.9 → 5.8 | 12.0 → 8.4 |
| `settings/SsoProviderForm.tsx` | `text-destructive`<br>`border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-950`<br>`text-amber-600 dark:text-amber-400`<br>and 2 more of this kind | `text-destructive-ink`<br>`border-warning/40 bg-warning/10`<br>`text-warning-strong` | 3.0 → 4.3 | 5.6 → 6.8 |
| `settings/SsoProviderList.tsx` | `border-green-200 bg-green-50 text-green-700 dark:border-green-800 dark:bg-green-950 dark:text-green-400`<br>`border-gray-200 bg-gray-50 text-gray-700 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400`<br>`border-yellow-200 bg-yellow-50 text-yellow-700 dark:border-yellow-800 dark:bg-yellow-950 dark:text-yellow-400`<br>and 4 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.warning` | 3.0 → 5.3 | 4.1 → 4.7 |
| `settings/SsoProvidersPage.tsx` | `border-green-200 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-200`<br>`border-destructive/40 bg-destructive/10 text-destructive` | `border-success/40 bg-success/10 text-success-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 4.6 → 5.6 | 5.0 → 6.0 |
| `settings/ThemingSettings.tsx` | `border-primary bg-primary/10 text-primary`<br>`border-emerald-500/40 bg-emerald-500/10 text-emerald-600`<br>`border-destructive/40 bg-destructive/10 text-destructive` | `border-primary bg-primary/10 text-primary-ink`<br>`border-success/40 bg-success/10 text-success-ink`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink` | 3.2 → 5.4 | 4.1 → 5.7 |
| `settings/TicketRoutingTab.tsx` | `text-amber-700 dark:text-amber-400`<br>`text-amber-600` | `text-warning-ink`<br>`text-warning-ink` | 3.0 → 6.3 | 5.6 → 9.9 |
| `settings/WispMemoryPage.tsx` | `bg-amber-500/15 text-amber-700 dark:text-amber-300`<br>`bg-emerald-500/15 text-emerald-700 dark:text-emerald-300`<br>`bg-muted text-muted-foreground`<br>and 1 more of this kind | `CHIP_TONE.warning`<br>`CHIP_TONE.success`<br>`CHIP_TONE.neutral / bg-muted text-foreground/70 dark:text-muted-foreground` | 4.2 → 5.3 | 4.7 → 4.7 |
| `settings/WispPartnerSettingsCard.tsx` | `text-destructive`<br>`bg-emerald-500/80` | `text-destructive-ink`<br>`bg-primary` | 5.4 → 6.8 | 5.6 → 6.8 |
| `settings/aiAgents/CapabilityPicker.tsx` | `text-muted-foreground`<br>`bg-emerald-500/80` | `text-foreground/80`<br>`bg-primary` | 4.7 → 8.4 | 5.6 → 9.8 |
| `settings/aiAgents/OperationRow.tsx` | `bg-emerald-500` | `bg-success` | – → – | – → – |
| `settings/aiAgents/steps/PurposeStep.tsx` | `text-amber-700 dark:text-amber-300`<br>`border-amber-300 bg-amber-100 text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200`<br>`text-destructive` | `text-warning-ink`<br>`border-warning/40 bg-warning/15 text-warning-ink`<br>`text-destructive-ink` | 4.8 → 5.6 | 5.6 → 6.8 |
| `settings/aiModels/FallbackListEditor.tsx` | `bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-100` | `bg-warning/15 text-warning-ink` | 8.2 → 5.6 | 13.1 → 7.5 |
| `settings/aiModels/OfferingToolsSection.tsx` | `border-amber-500/40 bg-amber-500/10`<br>`border-destructive/40 bg-destructive/10 text-destructive`<br>`text-destructive`<br>and 1 more of this kind | `border-warning/40 bg-warning/10`<br>`border-destructive/40 bg-destructive/10 text-destructive-ink`<br>`text-destructive-ink` | 4.6 → 5.8 | 5.0 → 6.0 |
| `settings/orgDomains/DomainVerificationPanel.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200` | `border-warning/40 bg-warning/10 text-warning-ink` | 8.8 → 5.8 | 13.7 → 8.4 |
| `settings/orgDomains/OrgDomainsTab.tsx` | `border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200`<br>`text-destructive` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-destructive-ink` | 5.4 → 5.8 | 5.6 → 6.8 |
| `settings/partnerSettings/AutosaveSwitch.tsx` | `bg-emerald-500/80` | `bg-primary` | – → – | – → – |
| `settings/portalAccess/DirectoryDeprovisioningPanel.tsx` | `bg-amber-500/10 text-warning-ink`<br>`bg-muted text-muted-foreground`<br>`border-amber-500/40 bg-amber-500/5`<br>and 1 more of this kind | `bg-warning/10 text-warning-ink`<br>`bg-muted text-foreground/70 dark:text-muted-foreground`<br>`border-warning/40 bg-warning/10` | 4.2 → 5.7 | 4.7 → 4.7 |
| `settings/portalAccess/EntraTenantPanel.tsx` | `text-red-600 hover:bg-red-500/10` | `text-destructive-ink hover:bg-destructive/10` | 4.5 → 6.8 | 3.8 → 6.8 |
| `settings/portalAccess/PasswordFallbackNotice.tsx` | `border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200`<br>`text-amber-900/80 hover:text-amber-950 dark:text-amber-100/80 dark:hover:text-amber-50` | `border-warning/40 bg-warning/10 text-warning-ink`<br>`text-warning-ink hover:text-foreground` | 5.3 → 5.8 | 10.6 → 8.4 |
| `settings/portalAccess/PortalAccessPolicyForm.tsx` | `text-destructive`<br>`border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300` | `text-destructive-ink`<br>`border-warning/40 bg-warning/10 text-warning-ink` | 4.5 → 5.8 | 5.6 → 6.8 |
| `settings/portalAccess/PortalAccessRequestsList.tsx` | `text-amber-600`<br>`bg-amber-500/10 text-amber-700 dark:text-amber-300`<br>`bg-destructive/10 text-destructive`<br>and 2 more of this kind | `text-warning-ink`<br>`bg-warning/10 text-warning-ink`<br>`bg-destructive/10 text-destructive-ink` | 3.0 → 5.8 | 3.8 → 6.0 |
| `settings/portalAccess/PortalUserIdentityControls.tsx` | `bg-red-500/10 text-red-700`<br>`text-red-600 hover:bg-red-500/10`<br>`text-destructive`<br>and 1 more of this kind | `bg-destructive/10 text-destructive-ink`<br>`text-destructive-ink hover:bg-destructive/10`<br>`text-destructive-ink` | 4.5 → 5.8 | 2.6 → 6.0 |
| `settings/portalAccess/ScimProvisioningPanel.tsx` | `text-destructive`<br>`border-amber-500/40 bg-amber-500/5`<br>`text-destructive hover:bg-destructive/10` | `text-destructive-ink`<br>`border-warning/40 bg-warning/10`<br>`text-destructive-ink hover:bg-destructive/10` | 5.4 → 6.8 | 5.6 → 6.8 |
| `settings/portalAccess/SsoOnlyConfirmDialog.tsx` | `border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300` | `border-warning/40 bg-warning/10 text-warning-ink` | 4.5 → 5.8 | 10.6 → 8.4 |
| `settings/portalAccess/StrandedAccountsList.tsx` | `border-amber-500/40 bg-amber-500/5`<br>`text-muted-foreground` | `border-warning/40 bg-warning/10`<br>`text-foreground/80` | 4.7 → 8.4 | 5.6 → 9.8 |
| `settings/sendingDomains/DomainStatusPanel.tsx` | `border-emerald-500/40 text-success-ink`<br>`border-amber-500/40 text-warning-ink`<br>`border-destructive/40 text-destructive`<br>and 2 more of this kind | `border-success/40 text-success-ink`<br>`border-warning/40 text-warning-ink`<br>`border-destructive/40 text-destructive-ink` | 4.5 → 5.8 | 5.6 → 6.8 |
| `software/PackageManagerPicker.tsx` | `text-destructive`<br>`text-amber-600 dark:text-amber-400`<br>`bg-emerald-500/10 text-emerald-700 dark:text-emerald-400` | `text-destructive-ink`<br>`text-warning-ink`<br>`bg-success/10 text-success-ink` | 3.0 → 5.6 | 5.6 → 6.4 |
| `software/SoftwarePolicyList.tsx` | `border-primary/30 bg-primary/10 text-primary`<br>`border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300`<br>`text-emerald-700" text-muted-foreground"}`<br>and 2 more of this kind | `border-primary/30 bg-primary/10 text-primary-ink`<br>`border-warning/30 bg-warning/10 text-warning-ink`<br>`CHIP_TONE.success ; CHIP_TONE.neutral ; CHIP_TONE.success ; CHIP_TONE.neutral` | 4.2 → 5.3 | 4.1 → 4.7 |
| `software/fleetDeployment/FleetDeploymentOutcome.tsx` | `border-emerald-500/40 bg-emerald-500/10 text-emerald-700`<br>`border-slate-500/40 bg-slate-500/10 text-slate-700`<br>`border-red-500/40 bg-red-500/10 text-red-700`<br>and 2 more of this kind | `CHIP_TONE.success`<br>`CHIP_TONE.neutral`<br>`CHIP_TONE.danger` | 4.5 → 5.3 | 1.6 → 4.7 |
| `software/fleetDeployment/FleetDeploymentReview.tsx` | `text-amber-700 dark:text-amber-400` | `text-warning-ink` | 4.8 → 6.3 | 10.5 → 9.9 |
| `trustCenter/TrustStatusCard.tsx` | `text-primary`<br>`bg-emerald-500/80` | `text-primary-ink`<br>`bg-primary` | 6.2 → 6.2 | 4.6 → 6.4 |
| `trustCenter/trustInheritance.tsx` | `border-primary/40 bg-primary/10 text-primary`<br>`border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300`<br>`border-border bg-muted text-muted-foreground` | `CHIP_TONE.info`<br>`border-info/30 bg-info/15 text-foreground`<br>`CHIP_TONE.neutral` | 4.2 → 5.0 | 4.1 → 4.7 |
| `vulnerabilities/CreateVulnTicketModal.tsx` | `text-amber-600 dark:text-amber-400` | `text-warning-ink` | 3.0 → 6.3 | 10.5 → 9.9 |
| `vulnerabilities/KevBadge.tsx` | `border-red-200 bg-red-50 text-red-700 dark:border-red-900/40 dark:bg-red-900/20 dark:text-red-300` | `border-destructive/40 bg-destructive/10 text-destructive-ink` | 5.9 → 5.8 | 8.8 → 6.0 |
| `vulnerabilities/SeverityBadge.tsx` | `bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300`<br>`bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300`<br>`bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300`<br>and 2 more of this kind | `SEVERITY_CHIP.critical`<br>`SEVERITY_CHIP.high`<br>`SEVERITY_CHIP.medium` | 4.5 → 4.8 | 8.5 → 4.7 |
| `vulnerabilities/VulnEmptyState.tsx` | `text-emerald-600 dark:text-emerald-400` | `text-success` | 3.5 → 3.7 | 9.3 → 6.2 |
