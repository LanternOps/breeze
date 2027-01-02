import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const localesDir = join(dirname(fileURLToPath(import.meta.url)), '../../locales');
const translatedLocales = ['pt-BR', 'es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR'] as const;
type TranslatedLocale = (typeof translatedLocales)[number];

// Per-namespace count caps for exact-English duplicates that survived review
// (mostly intentionally preserved literals). These limit net duplicate growth;
// translating an existing duplicate creates headroom because keys are not pinned.
// Language labels are self-names, so `language.frCALabel` is intentionally the
// same `Français (Canada)` value in every catalog.
const namespaceDuplicateBaselines = {
  'pt-BR': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.portal — "Portal" is the product name, identical in pt-BR.
    'contactResponsibilities.json': 1,
    // +6: llmProviderCatalog admin UI (#3922 W1) — "Slug", "Status" are
    // identical cognates in pt-BR; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    'admin.json': 48, // +3 audit.actionWords.parts: "Alias", "Logout" and "Manual" are the same Portuguese words; +2 trust queue classifier: "{{source}}: {{entries}} ({{state}})" and "{{origin}}, {{date}}" are placeholders with the same punctuation (French writes the colon differently), +1 "{{entries}} ASNs" is the same plural in Portuguese; +5 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +2 Wisp admin page: product name "Wisp" + cognate
    'ai.json': 6, // +3 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title); // +1 W04b #9916: wisp.title "Wisp" is a protected proper noun; +1 W08 #9921: wisp.home.needsYouCount_one "{{count}} item" is the pt-BR singular too ("itens" in _other)
    // +2 W07 (#5212, AI Operator task detail): originKind "manual"/"chat" are
    // identical cognates in pt-BR.
    'aiOperator.json': 2,
    'alerts.json': 43,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 14,
    // +1 W04a bareMetalRecovery.snapshotLabel — "Snapshot" is the standard
    // retained loanword in pt-BR IT contexts, matching how other backup.json
    // strings already use it unchanged.
    // +2 (W03 #6011): backupHealth keys that are protected proper nouns or
    // pt-BR cognates of the English wording — localeParity requires
    // backupHealth.sourceBreeze to stay byte-identical ("Breeze").
    // +8 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "Bare metal", "SharePoint",
    // "Exchange", "OneDrive", "Teams" — are vendor proper nouns, identical in
    // every locale.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    // +1 #14986: "Host" (the machine a Hyper-V VM is on) is the word this locale uses, too.
    'backup.json': 68,
    // +4: contract-template format strings + Portuguese cognate ("v{{number}} ·
    // {{status}}", "v{{number}}", "{{name}} — v{{number}}", "Status")
    // legitimately identical to English.
    // +3: quote send composer — "Cc" (label + toggle) and the example email
    // placeholder are locale-invariant.
    // +2: liveTotals "Subtotal"/"Total" — both spell identically to English in
    // pt-BR (same cognate already accepted for document.totals.subtotal).
    // +3: order breakdown — "SKU" is a locale-invariant acronym, and "Item" /
    // "{{count}} item" spell identically to English in pt-BR.
    // +1: partnerBillingSettings.defaults.documentPageSizeA4 — "A4" is the
    // ISO 216 paper size code, identical in every catalog.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    // +1: contracts.currencyMismatches.columns.status — "Status" is spelled
    // identically in pt-BR.
    // +1 W05: quotes.document.deviceSet.badge "Est." is intentionally identical.
    'billing.json': 61, // +1 W03: site sub-label "Site: {{name}}" is intentionally identical in pt-BR; +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +1 (#6648): quotes.editor.footer.counter "{{count}} / {{max}}" is pure interpolation; +2 (#7713): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure
    // interpolation; card.title "Checklist" and source.manual "Manual" are
    // identical cognates in pt-BR.
    'checklists.json': 3,
    // +1: richTextEditor.link — "Link" is the standard loanword in pt-BR.
    // +3: dashboard.vuln.kevCves — "{{count}} CVE(s)" is a locale-invariant
    // acronym (base/_one/_other).
    // +8: PsaConnectionForm credential placeholders — literal token formats
    // (api-key, company-id, personal-access-token, …) and the example address
    // are input-shape hints, not wording, so they are intentionally identical
    // in every catalog.
    // +1 #5288: nav.jobs — "Jobs" is the same loanword in pt-BR.
    'common.json': 93, // +1 #14898: recordPage.siteObject "site" is the word the Portuguese site record uses; // +2 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names); // +3 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +1 W06: lists.separator ", " is punctuation // +1 LogSearch.categories.hardware: "Hardware" is the pt-BR word too
    // +6 W09 (#4777, RMM custom-field import): rmmCustomFieldImport.sources
    // (Datto RMM / NinjaOne / ConnectWise Automate / N-central — proper
    // product names, never translated) and dateFormat.iso's "ISO
    // (2026-12-31)" + mapping.fieldKeyPlaceholder "field_key" — both a
    // literal format token/example key, not wording.
    // Merged #4622 W04 + #5213 W02/W03 deltas (base 165 +4 +5).
    // #5573 W01 (service deliverables): "Status" and "Portal" are identical cognates in pt-BR.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 3,
    // +1: deviceInfoTab.functionSource.manual (Fleet Designer W02, #5652) — "Manual" is the identical cognate in pt-BR.
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +4 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +2 (#9610): vulnerabilities table.cve/cvss/kev are identical locale-invariant acronyms (CVE, CVSS, KEV).
    // +1 (#10190 W01): deviceInfoTab.assistStatus.label is the product name "Breeze Assist".
    // +1 (#8134 W1-D1): physicalPlacementCard.rack — "Rack" is the standard loanword in this locale.
    // +3 vendorUpdates.category (#11069): "BIOS" acronym; "Firmware" and "Drivers" are the terms this catalog uses everywhere, including this section's own sentences.
    'devices.json': 195, // +1 #14905: hardwareHealth.hardware "Hardware" is the word this locale uses everywhere else; +1 deviceEffectiveConfigTab.viaLevel (#12306): "via {{level}}" is the same word in this locale; +2 assetCircuitCard (#8134 W1-D2): "WAN" acronym and "Interfaces" cognate
    'discovery.json': 17,
    // errors namespace (Task 3 of #3859): pt-BR fully translated, no cognates.
    // Wave E2b (DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND, PATH_CONFLICT,
    // AGENT_COMMAND_REJECTED) translated too — still 0 cognates.
    // Wave E2c (SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE, RACE_LOST,
    // RE_ENROLLMENT_REQUIRED, SOFTWARE_INVENTORY_LOCK_TIMEOUT) translated too — still
    // 0 cognates.
    'errors.json': 0,
    'factsOnedrive.json': 1, // #15690: the product name OneDrive
    'factsSecurity.json': 21, // #15690: 15 antivirus product names, 4 encryption products, "Firewall" (column, filter)
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    // +1 W04 (#5654): legacy.columns.script — "Script" is the identical loanword in pt-BR.
    'fleetDesign.json': 2,
    // Flows (#5218): 'Status', 'Webhook' (loanword) and 'Manual' are spelled identically in pt-BR.
    // +1 W04 (#5219): runs.trigger.manual — the same 'Manual' as trigger.manual.
    'flows.json': 11, // W05 #5220: + Webhook (tab, title), 'Status' column, and three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +3 (W03 #6011): integrationsPage.backup ("Backup" is spelled identically
    // in pt-BR), backupProviders.cove and backupProviders.namePlaceholder are
    // protected proper nouns pinned byte-identical by localeParity.
    // +3 (#7728): vendor names that were wrongly translated in pt-BR
    // (Huntress, SentinelOne, Slack, Discord) are now pinned literal, so they
    // match English exactly, as vendor names should.
    // +2 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    // +1 W02 #11271: backupProviders.axcient is a product name.
    'integrations.json': 37, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): +7 on top of the pre-existing +1 —
    // "Name", "Monitor" (list/policy-tab column + label), "Hardware",
    // "System" (event-log categories), "CPU" (resource select) are identical
    // cognates/loanwords in pt-BR.
    'monitoring.json': 5,
    'networkAssets.json': 6, // "SNMP" and texts that are only variables
    // +1: updateRingList.badges.manual — "Manual" is spelled identically in
    // pt-BR.
    'organizations.json': 9, // W01 #5075: cognates — "Sites", "{{count}} site(s)"; +2 W02: device status "Online"/"Offline" are identical cognates in pt-BR
    // +3 W03 account board: "PSA" is a locale-invariant acronym; orgBoard.integrations.badgeLabel /
    // badgeLabelWithReason are pure-interpolation literals ("{{orgName}}: {{system}}, {{state}}").
    // +1 #5288: titles.jobs — "Jobs" is the same loanword in pt-BR.
    'pages.json': 14, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: Webhooks (x2), OneDrive, Scripts, Logs, EDR, one settings-card title (Sites), and titles.settingsSites "Sites" (#9794). +1 maturity.beta "Beta" (the maturity label) is the same loanword as English.
    'patches.json': 42, // +4 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace and patchFilters.category is the loanword "Patch" // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +4 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale; missingApps.appCount_one/appCount_other use the same word "app" as English // +2 not-found and no-match states: patchList.object and patchDetails.object are the English words "patches" and "patch"
    'peripherals.json': 6, // +2 "USB" and "Bluetooth" as types of a peripheral
    'policies.json': 357,
    // +1: the input placeholder "XXX-XXX-XXX" is a code-shape mask, not
    // wording — it is intentionally identical in every catalog.
    'quick.json': 1,
    'remote.json': 12,
    // +1: reports.series.recipients.ccPlaceholder (name@example.com, locale-invariant)
    // +1 (#13096): analytics.storageRunway.columns.volume ("Volume" is the Portuguese word).
    'reports.json': 40, // +1 (#11018): reportPreview.slaPerformance.priorities.normal ("Normal" is the Portuguese word).
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    // +2: automationRunHistory.scriptOutput — "stderr" is a stream name, not
    // wording, and "Script" is the standard loanword in this locale (#3162).
    // +3 #5288: automationsPage.title and automationEditPage.breadcrumb.
    // automations are both "Jobs" (same loanword in pt-BR); tabs.webhooks is
    // "Webhooks" in both languages.
    'scripts.json': 58, // +3 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    // +3 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'security.json': 155, // +1 #14905: securityRecommendationsPage.actionNamed is placeholders and punctuation only; +7 DNS categories of events are words of the trade (Malware, Phishing, Botnet, Ransomware, Spam, Adware, Streaming); threat categories are words of the trade (PUA, Adware); +1 W01 #10132: sweeps.panel.origin.ai_chat "Breeze AI" brand name; +1 #10080: sweeps.dialog.preview.org "{{org}}: {{devices}}" is placeholders only; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: the it-IT locale's self-name is intentionally identical in every catalog.
    // +1: bulkOrgImport.preview.status — "Status" is the same cognate in pt-BR
    // (already accepted for billing.json).
    // +1: partnerAiProvider.endpointCardTitle (#3922 W4) — "Endpoint" is the
    // standard loanword in pt-BR technical UI.
    // +1: this baseline was already 1 duplicate stale relative to the file
    // before wave 6.1 Task 4 touched it (an earlier, unrelated wave's change
    // landed without bumping it) — carried forward here rather than
    // root-caused, since Task 4's own scope is the runs UI, not an audit of
    // prior waves.
    // +6: aiAgentsPage.runs (#3828 Task 4) — "Status" and "Manual" are the
    // same cognate in pt-BR (already accepted elsewhere in this namespace),
    // and "OK" is locale-invariant.
    // +1: aiAgentsPage.chipLabels.running (#4187 UI critique 3) — "Status" is
    // the same cognate in pt-BR (already accepted above in this namespace).
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +1: aiAgentsPage.errors.scriptRejected (#5065) — "Script {{id}}: {{reason}}"
    // spells identically to English here ("script" is the loanword).
    // +1 W05 (#5612): scriptAuthoringPage.class.firewall — "Firewall" is the
    // standard loanword in pt-BR.
    // +2 execution plane W05 (#5716): aiAgentsPage.runs.detail.workspace.status
    // ("Sandbox") and .script ("Script") — both are the standard loanwords in
    // pt-BR, and translating them would read as invented jargon.
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // +1: emailTemplates.variables.total — "Total" is spelled identically in pt-BR.
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // +6 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, and noLimits is the em-dash placeholder — identical in every catalog.
    // +1 Sites page (#9794): "Sites" (sites.page.title / siteDetailPage.breadcrumbs.sites) is the pt-BR loanword.
    // +1 Wisp memory: wispMemory.columns.status "Status" is spelled identically in pt-BR (main landed it without bumping this cap).
    // +4 ticketRouting loanwords (Portal/API/Normal/Status) from #9785.
    'settings.json': 160, // +1 orgRecordControls.named "{{action}}: {{name}}" (pure interpolation); +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +1 contactsCard.portal.column "Portal" (product name, identical in pt-BR); +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); columns.status x2 "Status"; +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // +1 (#9561): ticketTimeBilling.laborBreakdown "{{hours}} h × {{rate}} = {{amount}}" is
    // three interpolations, the SI hour symbol and math signs — no wording to translate.
    // #8313 W6 ticket import wizard: Help desk (connect.module, source.module) is the loanword pt-BR uses; Token, Normal and Total are identical.
    'ticketImport.json': 5,
    'tickets.json': 17, // W07: Breeze Assist and Portal (pinned below)
    // Tool catalog W01 PR C (#5216): one reviewed cognate per locale — see the
    // per-locale note where it is not obvious.
    'toolSources.json': 1,
    // Topology (#5997): 'Site' is the identical pt-BR cognate.
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +2 (grouped overview): grouped.mac 'MAC' and grouped.gateway 'Gateway' are identical pt-BR cognates/acronyms.
    'topology.json': 4,
    // +1 (#2262 softwareGroupTable devices-affected rework): cves_one/cves_other
    // ('{{count}} CVE'/'{{count}} CVEs') keep the acronym untranslated, same as
    // the existing CVEs-namespace duplicates above.
    'vulnerabilities.json': 14,
  },
  'es-419': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.portal — "Portal" is the product name, identical in es-419.
    'contactResponsibilities.json': 1,
    // +5: llmProviderCatalog admin UI (#3922 W1) — "Slug" is kept as the
    // standard CMS loanword in es-419; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    'admin.json': 40, // +2 audit.actionWords.parts: "Alias" and "Manual" are the same Spanish words; +2 trust queue classifier: "{{source}}: {{entries}} ({{state}})" and "{{origin}}, {{date}}" are placeholders with the same punctuation (French writes the colon differently); +2 the shared lists of the sending domains and of Wisp: "Partner" and "partners" are the same Spanish words; +4 trust queue: "Partner", "Plan", "No" and "Virtual" are the same Spanish words; +4 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +2 Wisp admin page: product name "Wisp" + cognate
    'ai.json': 8, // +3 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title); // +1 W04b #9916: wisp.title "Wisp" is a protected proper noun
    // +3 W07 (#5212, AI Operator task detail): originKind "manual"/"ticket"/
    // "chat" are identical cognates in es-419.
    'aiOperator.json': 3,
    'alerts.json': 39,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 14,
    // +1 (W03 #6011): backupHealth.sourceBreeze is a protected proper noun
    // pinned byte-identical by localeParity.
    // +8 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "Bare metal", "SharePoint",
    // "Exchange", "OneDrive", "Teams" — are vendor proper nouns, identical in
    // every locale.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +3 (backup page details): "SQL Server", "Hyper-V" (job kinds) are product names, "Incremental" is the Spanish word, and "SLA" is the tab name.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    // +1 #14986: "Host" (the machine a Hyper-V VM is on) is the word this locale uses, too.
    'backup.json': 47,
    // +3: contract-template format strings ("v{{number}} · {{status}}",
    // "v{{number}}", "{{name}} — v{{number}}") that are legitimately identical
    // to English in es-419.
    // +3: quote send composer — "Cc" (label + toggle) and the example email
    // placeholder are locale-invariant.
    // +1: liveTotals "Total" — spells identically to English in es-419 (same
    // cognate already accepted for document.totals.firstPeriodTotal's root word).
    // +1: order breakdown — "SKU" is a locale-invariant acronym.
    // +1: partnerBillingSettings.defaults.documentPageSizeA4 — "A4" is the
    // ISO 216 paper size code, identical in every catalog.
    // 41 -> 40: `contracts.contractPax8Drawer.priceEach` is no longer a
    // duplicate; its "/ea" was genuinely untranslated, not a literal.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    // +1 W05: quotes.document.deviceSet.badge "Est." is intentionally identical.
    // +1 (#15335): invoices timeChanges.hours "{{hours}} h ({{amount}})"; "h" is
    // the symbol for hours in Spanish too.
    'billing.json': 48, // +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +1 (#6648): quotes.editor.footer.counter "{{count}} / {{max}}" is pure interpolation; +2 (#7713, net +1 after 1 pre-existing slack): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure
    // interpolation; source.manual "Manual" is an identical cognate in es-419.
    'checklists.json': 2,
    // +1: dashboard.vuln.kevCves_one — "{{count}} CVE" is a locale-invariant
    // acronym.
    // +8: PsaConnectionForm credential placeholders — literal token formats
    // (api-key, company-id, personal-access-token, …) and the example address
    // are input-shape hints, not wording, so they are intentionally identical
    // in every catalog.
    // +1: longTail.fleet.FindingsFeed.severities.error — "Error" is the correct
    // es-419 severity label and spells identically to English.
    // +1: nav.variables — "Variables" is the same word in Spanish.
    // +1: nav.software (left-nav reorg, #4202) — "Software" is the same word
    // in Spanish.
    'common.json': 83, // +2 filters.categories.hardware/software: "Hardware" and "Software" are the es-419 words too; +1: stateParts.objects.tickets "tickets" is the word the Spanish pages use; // +2 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names); // +2 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +1 W06: lists.separator ", " is punctuation // +1 LogSearch.categories.hardware: "Hardware" is the es-419 word too
    // +5 W09 (#4777, RMM custom-field import): rmmCustomFieldImport.sources
    // product names (Datto RMM / NinjaOne / ConnectWise Automate / N-central)
    // plus one of dateFormat.iso / mapping.fieldKeyPlaceholder — both literal
    // format tokens, not wording.
    // Merged #4622 W04 + #5213 W02/W03 deltas (base 120 +2 +3).
    // #5573 W01 (service deliverables): "Portal" is the identical cognate in es-419.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 2,
    // +1: deviceInfoTab.functionSource.manual (Fleet Designer W02, #5652) — "Manual" is the identical cognate in es-419.
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +1 (#10190 W01): deviceInfoTab.assistStatus.label is the product name "Breeze Assist".
    // +1 (#8134 W1-D1): physicalPlacementCard.rack — "Rack" is the standard loanword in this locale.
    // +2 vendorUpdates.category (#11069): "BIOS" acronym; "Firmware" is the term this catalog uses everywhere, including this section's own sentences.
    'devices.json': 141, // +1 #14905: hardwareHealth.hardware "Hardware" is the word this locale uses everywhere else; +1 fleetPosture.categories: "MDM", "RMM", "SIEM", "Zero Trust / VPN" are the same terms in this locale; +2 assetCircuitCard (#8134 W1-D2): "WAN" acronym and "Interfaces" cognate
    'discovery.json': 17,
    // errors namespace (Task 3 of #3859): seeded as English copies pending
    // native review, so all 9 codes are exact-English cognates for now.
    // +2 (Part of #3859, Wave E2a): AGENT_EXECUTION_FAILED and DEVICE_UNREACHABLE
    // added as English placeholders, same as the rest of this namespace.
    // +5 (Part of #3859, Wave E2b): DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND,
    // PATH_CONFLICT and AGENT_COMMAND_REJECTED added as English placeholders too.
    // +5 (Part of #3859, Wave E2c): SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE,
    // RACE_LOST, RE_ENROLLMENT_REQUIRED and SOFTWARE_INVENTORY_LOCK_TIMEOUT added as
    // English placeholders too.
    // +5 (Part of #3859, Wave E3a): TICKET_TRIAGE_DISABLED, TICKET_TRIAGE_UNAVAILABLE,
    // TICKET_TRIAGE_PRIORITY_MISMATCH, TICKET_TRIAGE_CATEGORY_MISMATCH and
    // MAILBOX_RECONSENT_REQUIRED added as English placeholders too.
    // +2 (Part of #3859, Wave E3a review): ASSIGNEE_NOT_FOUND and
    // ASSIGNEE_PARTNER_MISMATCH added as English placeholders too.
    // +1 (Part of #3859, Wave E4a): NO_UPDATES_PROVIDED added as an English placeholder too.
    // #8977: every ERROR_CODES value is translated; no exact-English duplicates allowed.
    'errors.json': 0,
    'factsOnedrive.json': 2, // #15690: the product name OneDrive and "No"
    'factsSecurity.json': 22, // #15690: 15 antivirus product names, 4 encryption products, "Antivirus" (column, filter) and "No"
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    // +1 W04 (#5654): legacy.columns.script — "Script" is the identical loanword in es-419.
    'fleetDesign.json': 2,
    // Flows (#5218): 'Webhook' (loanword), 'Manual' and 'Error' are spelled identically in es-419.
    // +1 W04 (#5219): runs.trigger.manual — the same 'Manual' as trigger.manual.
    'flows.json': 10, // W05 #5220: + Webhook (tab, title) and three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +2 (W03 #6011): backupProviders.cove and backupProviders.namePlaceholder
    // are protected proper nouns pinned byte-identical by localeParity.
    // +2 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +1 (integrations critique 10-20): integrationsPage.tdSYNNEXPricing / tdSYNNEXPriceFile
    // are now the connector product names ("TD SYNNEX EC Express", "TD SYNNEX SFTP").
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    // +1 W02 #11271: backupProviders.axcient is a product name.
    'integrations.json': 41, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): +5 on top of the pre-existing +1 —
    // "Monitor" (label), "Hardware" (event-log category), "Error" (event-log
    // level), "CPU" (resource select), "Total" (direction select) are
    // identical cognates/loanwords in es-419.
    'monitoring.json': 6,
    'networkAssets.json': 6, // "SNMP" and texts that are only variables
    // +1: updateRingList.badges.manual — "Manual" is spelled identically in
    // es-419.
    'organizations.json': 4, // W01 #5075: cognate — "Tickets"
    // +3 W03 account board: "PSA" is a locale-invariant acronym; orgBoard.integrations.badgeLabel /
    // badgeLabelWithReason are pure-interpolation literals ("{{orgName}}: {{system}}, {{state}}").
    'pages.json': 15, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: CIS Benchmarks, Webhooks (x2), OneDrive, Scripts, EDR, Roles, Variables, Tickets, and Ticket (singular). +1 maturity.beta "Beta" (the maturity label) is the same loanword as English.
    'patches.json': 28, // +3 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +4 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale; missingApps.appCount_one/appCount_other use the same word "app" as English
    'peripherals.json': 6, // +2 "USB" and "Bluetooth" as types of a peripheral
    'policies.json': 241,
    // +1: the input placeholder "XXX-XXX-XXX" is a code-shape mask, not
    // wording — it is intentionally identical in every catalog.
    'quick.json': 1,
    // +2: scheduledTasks.result.error 'Error ({{code}})' and servicesManager.startupTypes.manual 'Manual'
    // are identical es-419 cognates.
    'remote.json': 14,
    // +1: reports.series.recipients.ccPlaceholder (name@example.com, locale-invariant)
    'reports.json': 33, // +1 (#11018): reportPreview.slaPerformance.priorities.normal ("Normal" is the Spanish word).
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    // +2: automationRunHistory.scriptOutput — "stderr" is a stream name, not
    // wording, and "Script" is the standard loanword in this locale (#3162).
    // +1: scriptForm.variables.button — "Variables" is the same word in Spanish
    // (same cognate already accepted for nav.variables).
    // +1 #5288: automationsPage.tabs.webhooks — "Webhooks" is the same word
    // in es-419.
    'scripts.json': 59, // +3 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    // +2 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'security.json': 124, // +5 DNS categories of events are words of the trade (Malware, Phishing, Botnet, Ransomware, Spam, Adware, Streaming); +1 #10080: sweeps.dialog.preview.org "{{org}}: {{devices}}" is placeholders only; +1 (#9606): page title "CIS Benchmarks" is the product term, identical to nav; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: tenantVariablesPage.title — "Variables" is identical in Spanish.
    // +1: partnerAiProvider.endpointCardTitle (#3922 W4) — "Endpoint" is the
    // standard loanword in es-419 technical UI.
    // +1: pre-existing 1-duplicate baseline drift from before wave 6.1 Task 4
    // (see the pt-BR block's note above — same root cause, carried forward
    // rather than root-caused here).
    // +4: aiAgentsPage.runs (#3828 Task 4) — "Manual" and "Ticket" are the
    // same cognate in es-419, and "OK"/"Error" are locale-invariant.
    // +3: contactsCard / bulkContactImport (#3258 W04) — "Roles" is the same
    // word in Spanish (plural of "rol"), and the contacts UI labels it in
    // three places (the list column, the form fieldset and the CSV mapping row).
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +1: aiAgentsPage.errors.scriptRejected (#5065) — "Script {{id}}: {{reason}}"
    // spells identically to English here ("script" is the loanword).
    // +1 W05 (#5612): scriptAuthoringPage.class.firewall — "Firewall" is the
    // standard loanword in es-419.
    // +1 execution plane W05 (#5716): aiAgentsPage.runs.detail.workspace.script
    // — "Script" is the standard loanword in es-419. (`status` is translated
    // here as "Entorno aislado" and is NOT a duplicate.)
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // +1: emailTemplates.variables.total — "Total" is spelled identically in es-419.
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // +6 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, and noLimits is the em-dash placeholder — identical in every catalog.
    'settings.json': 159, // +1 orgRecordControls.named "{{action}}: {{name}}" (pure interpolation); +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +1 contactsCard.portal.column "Portal"; +ticketRouting loanwords (Portal/API/Normal/Status); +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation); +2 permissionLabels.resources "Scripts", "Tickets", "Variables", "Webhooks" (identical words); +1 tenantVariablesPage.object "variables" (identical word)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // +1 (#9561): ticketTimeBilling.laborBreakdown "{{hours}} h × {{rate}} = {{amount}}" is
    // three interpolations, the SI hour symbol and math signs — no wording to translate.
    // #8313 W6 ticket import wizard: Token, Normal and Total are identical; windows.tickets "Tickets" is this catalog's term.
    'ticketImport.json': 4,
    // +1 (#13496): assistConversation.relatedTicket is "Ticket {{number}}", the same
    // word as English in this locale.
    'tickets.json': 21, // W07: Breeze Assist and Portal (pinned below); +2 #14903 ticketRecord object and heading: "ticket" is this catalog's own word
    'toolSources.json': 1,
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +1 (grouped overview): grouped.mac 'MAC' is an identical es-419 acronym.
    'topology.json': 2,
    // +1 (#2262): softwareGroupTable.cves_one/_other keep 'CVE'/'CVEs' untranslated.
    'vulnerabilities.json': 17,
  },
  'fr-FR': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.admin — "Administration" is the same French word.
    'contactResponsibilities.json': 1,
    // +7: llmProviderCatalog admin UI (#3922 W1) — "Slug", "Actions", "Notes"
    // are identical cognates in fr-FR; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    // W01 #7599 admin.aiModels.*: +3 identical cognates (Actions, Budget, Standard).
    // #7609 admin.aiModels.variants.*: +3 identical cognates (Conversations, Candidate, Active).
    'admin.json': 71, // +11 audit.actionWords.parts: "Admission", "Alias", "Attestation", "Configuration", "Exceptions", "Focus", "Placement", "Publication", "Signature", "Test" and "Vote" are the same French words, +2 "Exclusion" and "Tunnel" are the same French words; +2 patchAdvisories (#14136): "Version" and "Actions" are the same French word; // +9 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +2 Wisp admin page: product name "Wisp" + cognate
    'ai.json': 13, // +1 sessionsTab.object: "sessions" is the same French word; // +2 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title); // +1 W04b #9916: wisp.title "Wisp" is a protected proper noun
    // +3 W07 (#5212, AI Operator task detail): originKind "ticket"/"chat" and
    // waitReason "information" are identical cognates in fr-FR.
    // +1: phase.label — "Phase" is the same French word.
    'aiOperator.json': 4,
    'alerts.json': 57,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 13,
    // +3 (W03 #6011): backupHealth.sourceBreeze (protected proper noun) and
    // backupHealth status/health labels that are identical French cognates.
    // +8 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "Bare metal", "SharePoint",
    // "Exchange", "OneDrive", "Teams" — are vendor proper nouns, identical in
    // every locale.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +3 (backup page details): "SQL Server" and "Hyper-V" (job kinds) are product names, and "SLA" is the tab name.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    // +1 fr-FR: dRDashboard.plansTab, "Plans" is spelled as in English.
    'backup.json': 78,
    // +7: contract-template format strings + French cognates ("v{{number}} ·
    // {{status}}", "v{{number}}", "{{name}} — v{{number}}", "Description",
    // "Versions", "Documents" ×2) that are legitimately identical to English
    // in fr-FR.
    // +3: quote send composer — "Cc" (label + toggle) and the example email
    // placeholder are locale-invariant.
    // +1: the unassigned-lines row format ("{{qty}} × {{price}}") is two
    // interpolations and a multiplication sign — there is no French wording to
    // translate, and every other locale carries the identical value.
    // +1: liveTotals "Total" — spells identically to English in fr-FR (same
    // cognate already accepted for document.totals.firstPeriodTotal's root word).
    // +1: order breakdown — "SKU" is a locale-invariant acronym.
    // +1: partnerBillingSettings.defaults.documentPageSizeA4 — "A4" is the
    // ISO 216 paper size code, identical in every catalog.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    // +1 W05: quotes.document.deviceSet.badge "Est." is intentionally identical.
    'billing.json': 58, // +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +2 (#7713, net +1 after 1 pre-existing slack): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure interpolation.
    // +1 W02: templates.description — "Description" is also the French word.
    'checklists.json': 2,
    // +1: dashboard.vuln.kevCves_one — "{{count}} CVE" is a locale-invariant
    // acronym.
    // +8: PsaConnectionForm credential placeholders — literal token formats
    // (api-key, company-id, personal-access-token, …) and the example address
    // are input-shape hints, not wording, so they are intentionally identical
    // in every catalog.
    // +1: PsaConnectionForm.fields.secret — "Secret" is the identical French
    // term for this credential field (fr already uses "Secret client").
    // +1: nav.variables — "Variables" is identical in French.
    // +1: nav.sectionAdministration (left-nav reorg, #4202) —
    // "Administration" is identical in French.
    // +1: stateParts.objects.documents, the French word for the English one.
    'common.json': 108, // +5: stateParts.objects "sites", "sessions", "tickets", "incidents" and "scripts" are the same words in French; // +1 #14898: recordPage.siteObject "site" is the word the French site record uses; // +1 #13856: list.pager "Pagination" / "Page {{page}}" are the same words in French; // +4 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names), nav.agents "Agents" + nav.impact "Impact" (same words in French); // +3 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +1 #9663: incidents.actors.brain "Breeze AI" is a protected proper noun; // +1 W06: lists.separator ", " is punctuation
    // +6 W09 (#4777, RMM custom-field import): rmmCustomFieldImport.sources
    // product names (Datto RMM / NinjaOne / ConnectWise Automate / N-central)
    // plus dateFormat.iso "ISO (2026-12-31)" and mapping.fieldKeyPlaceholder
    // "field_key" — literal format tokens/example keys, not wording.
    // +1 (2026-09-06): deviceList.tableColumns.type "Type" — the same word in
    // French, added when the Class/Type headers were moved off hardcoded English.
    // Re-measured after merging main on 2026-09-06 (main's W06/W09 additions
    // plus the unified-device-list branch).
    // Merged #4622 W04 + #5213 W02/W03 deltas (base 146 +2 +4).
    // #5573 W01 (service deliverables): "Description", "Occurrences", "Document", "Type", "Audit" and "Date" are identical cognates in fr-FR.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 7,
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1 (network asset site move, #6766): networkSettings.details.site "Site" is the identical cognate in fr-FR.
    // +2 (#6496, backup UI raw values): cleanupHistory.historyActions_one/_other
    // — "action"/"actions" are identical cognates in fr-FR.
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +1 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'devices.json': 170, // +3 fleetPosture.categories: "MDM", "RMM", "SIEM", "Zero Trust / VPN" are the same terms in this locale; +1 deviceEffectiveConfigTab.viaLevel (#12306): "via {{level}}" is the same word in this locale; +2 assetCircuitCard (#8134 W1-D2): "WAN" acronym and "Interfaces" cognate
    'discovery.json': 15,
    // errors namespace (Task 3 of #3859): seeded as English copies pending
    // native review, so all 9 codes are exact-English cognates for now.
    // +2 (Part of #3859, Wave E2a): AGENT_EXECUTION_FAILED and DEVICE_UNREACHABLE
    // added as English placeholders, same as the rest of this namespace.
    // +5 (Part of #3859, Wave E2b): DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND,
    // PATH_CONFLICT and AGENT_COMMAND_REJECTED added as English placeholders too.
    // +5 (Part of #3859, Wave E2c): SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE,
    // RACE_LOST, RE_ENROLLMENT_REQUIRED and SOFTWARE_INVENTORY_LOCK_TIMEOUT added as
    // English placeholders too.
    // +5 (Part of #3859, Wave E3a): TICKET_TRIAGE_DISABLED, TICKET_TRIAGE_UNAVAILABLE,
    // TICKET_TRIAGE_PRIORITY_MISMATCH, TICKET_TRIAGE_CATEGORY_MISMATCH and
    // MAILBOX_RECONSENT_REQUIRED added as English placeholders too.
    // +2 (Part of #3859, Wave E3a review): ASSIGNEE_NOT_FOUND and
    // ASSIGNEE_PARTNER_MISMATCH added as English placeholders too.
    // +1 (Part of #3859, Wave E4a): NO_UPDATES_PROVIDED added as an English placeholder too.
    // #8977: every ERROR_CODES value is translated; no exact-English duplicates allowed.
    'errors.json': 0,
    'factsOnedrive.json': 1, // #15690: the product name OneDrive
    'factsSecurity.json': 21, // #15690: 15 antivirus product names, 4 encryption products, "Antivirus" (column, filter)
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    // +2 W04 (#5654): legacy.columns.script — "Script" — and legacy.columns.notes —
    // "Notes" — both spell identically in fr-FR.
    'fleetDesign.json': 3,
    // Flows (#5218): 'Webhook' (loanword), 'Validation' and 'Version {{version}}' are spelled identically in French.
    'flows.json': 10, // W05 #5220: + Webhook (tab, title), 'Secret', three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +1 (W03 #6011): backupProviders.cove is a protected proper noun pinned
    // byte-identical by localeParity.
    // +1 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +1 (integrations critique 10-20): integrationsPage.tdSYNNEXPricing / tdSYNNEXPriceFile
    // are now the connector product names ("TD SYNNEX EC Express", "TD SYNNEX SFTP").
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    // +1 W02 #11271: backupProviders.axcient is a product name.
    'integrations.json': 44, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): "Description" (field label), "Occurrences"
    // (event-log count field), "Direction" (bandwidth/disk-I/O field),
    // "Application" (event-log category), "CPU" (resource select), "Total"
    // (direction select), "Source" (policy-tab column) are identical
    // cognates in fr-FR.
    // +2: printers.usage.orgTotal.pages_one/_other "{{formatted}} page(s)" spell identically in fr-FR.
    // +1: deploy.inactiveOption "{{name}} ({{owner}}, inactive)" agrees with the feminine "stratégie".
    'monitoring.json': 10,
    'networkAssets.json': 7, // "SNMP", "Site", "Type" and texts that are only variables
    'organizations.json': 12, // +1 Trust Center: sections.documentsHeading "Documents" is a fr-FR cognate; W01 #5075: cognates — "Contacts", "Sites", "Tickets", "{{count}} site(s)"; +1 W02: device status "Maintenance" spells identically in fr-FR; +2 W02 account board: orgBoard.meta.sites_one/_other "{{count}} site(s)" spell identically in fr-FR
    // +1 W03 account board: "PSA" is a locale-invariant acronym.
    // +1: PR review fix aligning fr-FR terminology with devices.json/settings.json/
    // scripts.json made titles.scripts an intentional cognate ("Script" is the
    // standard fr-FR loanword) on top of the pre-existing ones.
    'pages.json': 16, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: CIS Benchmarks, Extension, Incidents, Webhooks (x2), OneDrive, EDR, Variables, Ticket(s) (x2), Scripts, and one settings-card title (Sites).
    'patches.json': 33, // +2 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +3 held versions (#14134): heldVersions.columns.version, heldVersions.dialog.versionLabel, heldVersions.columns.actions are the same word as English // +2 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale
    'peripherals.json': 11, // +2 "USB" and "Bluetooth" as types of a peripheral
    'policies.json': 204,
    // +1: the input placeholder "XXX-XXX-XXX" is a code-shape mask, not
    // wording — it is intentionally identical in every catalog.
    'quick.json': 1,
    'remote.json': 18,
    // +1 (#13096): analytics.storageRunway.columns.volume ("Volume" is the French word).
    'reports.json': 48, // +5: reports.series ccPlaceholder + drilldown.columns.actions, drilldown.states.active, child.summary.type, child.summary.format (identical French cognates)
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    // +2: automationRunHistory.scriptOutput — "stderr" is a stream name, not
    // wording, and "Script" is the standard loanword in this locale (#3162).
    // +1: scriptForm.variables.button — "Variables" is identical in French
    // (same cognate already accepted for nav.variables).
    // +1 #5288: automationsPage.tabs.webhooks — "Webhooks" is the same word
    // in fr-FR.
    'scripts.json': 62, // +2 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    // +2 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'security.json': 146, // +1 W01 #10132: sweeps.panel.origin.ai_chat "Breeze AI" brand name; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: orgDefaultsEditor.enrollment.capMinutes — "{{minutes}} minutes" is
    // spelled identically in French.
    // +2: bulkOrgImport.mapping.site + preview.site — "Site" is the same word
    // in French.
    // +3: tenant variables page — "Variables", "Description" and "Secret"
    // are spelled identically in French.
    // +1: officeAddinBindings.actions — "Actions" is the same word in French
    // and is already the reviewed value for the eight other table
    // action-column headers in this namespace.
    // +2: aiAgentsPage — "Mode" and "Notifications" are the same words
    // in French.
    // +1: pre-existing 1-duplicate baseline drift from before wave 6.1 Task 4
    // (see the pt-BR block's note above — same root cause, carried forward
    // rather than root-caused here).
    // +5: aiAgentsPage.runs (#3828 Task 4) — "Agent" and "Ticket" are the
    // same word in French, and "OK" is locale-invariant.
    // +1: aiAgentsPage.runs.triage.notesTitle (P2-4, #4191) — "Notes" is the
    // same word in French.
    // +5: contactsCard / bulkContactImport / contactImportPreview (#3258 W04)
    // — "Contacts" and "Site" are the same words in French, and
    // TERMINOLOGY.md pins site → site for both French locales, so the three
    // site labels plus the tab title and its nav entry stay identical.
    // +1: aiAgentsPage.chipLabels.mode (#4187 UI critique 3) — "Mode" is the
    // same word in French (already accepted above in this namespace).
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +2: aiAgentsPage.summary.minuteCount_one/_other (#5048 QA) — "{{count}} minute" /
    // "{{count}} minutes" spell identically in French.
    // +2: orgPortalSettingsEditor.visibility.toggles.enableService/enableDocuments
    // (W04 #5573) — "Service" and "Documents" spell identically in French.
    // +2 W05 (#5612): scriptAuthoringPage.fields.protectedServices and
    // scriptAuthoringPage.class.services — "Services" spells identically in
    // French.
    // +1: aiAgentsPage.runs.detail.workspace.script (#5716 execution plane W05) —
    // "Script" is the loanword in French (same acceptance as scriptRejected).
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // +1 W01 settings consolidation (#6224): partnerSettingsPage.tabs.modules.label
    // — "Modules" spells identically in French.
    // +1: emailTemplates.variables.total — "Total" is spelled identically in French.
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // W04 Task 12 (#7602) fr-FR: aiModels.offering.speed.standard "Standard" is spelled identically (+1).
    // #7609 aiModels.quality.columns.conversations: "Conversations" is the identical word in French.
    // +7 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, noLimits is the em-dash placeholder, and source.license "Licence" is the French spelling — identical to English.
    // +3 Wisp memory: wispMemory.tabs.org "Client", columns.type "Type", columns.actions "Actions" are identical in French.
    // +2 ticketRouting loanwords (Portal/API/Normal/Status) from #9785.
    // +2 Sites page (#9794): sites.page.title and siteDetailPage.breadcrumbs.sites "Sites" are the identical French word.
    // +2 organizationsPage.merge.groups.sites "Sites" and contactsCard.objectPlural "contacts" are the identical French words.
    'settings.json': 213, // +1 #12619 themingSettings.pM "3:45 PM" (the 12-hour example must show a 12-hour time); +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #11398 tools.profile.standard "Standard" (cognate profile name); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation); +4 permissionLabels.resources (Sites, Scripts, Tickets, Variables, Webhooks: identical words)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // +2 (#7900 W3): ticketType.incident and createTicketPage.type — "Incident"/"Type" are identical in French.
    // +1 (#9561): ticketTimeBilling.laborBreakdown "{{hours}} h × {{rate}} = {{amount}}" is
    // three interpolations, the SI hour symbol and math signs — no wording to translate.
    // #8313 W6 ticket import wizard: Sources and inactive are identical French words.
    'ticketImport.json': 2,
    // +1 (#13496): assistConversation.relatedTicket is "Ticket {{number}}", the same
    // word as English in this locale.
    'tickets.json': 29, // W07: Breeze Assist (pinned below); +2 #14903 ticketRecord object and heading: "ticket" is this catalog's own word
    'toolSources.json': 1,
    // Topology (#5997): 'Configuration', 'Diagnostics', 'Site' and
    // targetFields.port 'Port' are identical fr-FR cognates.
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +2 (grouped overview): grouped.mac 'MAC' and grouped.type 'Type' are identical fr-FR cognates/acronyms.
    'topology.json': 7,
    // +2 (#2262): softwareGroupTable.cves_one/_other keep 'CVE'/'CVEs' untranslated
    // (fr-FR's old table.cves was "CVE", not a duplicate of English "CVEs", so
    // both new plural forms are net-new duplicates here).
    'vulnerabilities.json': 17,
  },
  'fr-CA': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.admin — "Administration" is the same French word.
    'contactResponsibilities.json': 1,
    // +7: llmProviderCatalog admin UI (#3922 W1) — "Slug", "Actions", "Notes"
    // are identical cognates in fr-CA; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    // W01 #7599 admin.aiModels.*: +3 identical cognates (Actions, Budget, Standard).
    // #7609 admin.aiModels.variants.*: +3 identical cognates (Conversations, Candidate, Active).
    'admin.json': 70, // +11 audit.actionWords.parts: "Admission", "Alias", "Attestation", "Configuration", "Exceptions", "Focus", "Placement", "Publication", "Signature", "Test" and "Vote" are the same French words, +2 "Exclusion" and "Tunnel" are the same French words; +2 patchAdvisories (#14136): "Version" and "Actions" are the same French word; // +8 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +2 Wisp admin page: product name "Wisp" + cognate
    'ai.json': 13, // +1 sessionsTab.object: "sessions" is the same French word; // +2 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title); // +1 W04b #9916: wisp.title "Wisp" is a protected proper noun
    // +3 W07 (#5212, AI Operator task detail): originKind "ticket"/"chat" and
    // waitReason "information" are identical cognates in fr-CA.
    // +1: phase.label — "Phase" is the same French word.
    'aiOperator.json': 4,
    'alerts.json': 58,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 13,
    // +3 (W03 #6011): backupHealth.sourceBreeze (protected proper noun) and
    // backupHealth status/health labels that are identical French cognates.
    // +8 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "Bare metal", "SharePoint",
    // "Exchange", "OneDrive", "Teams" — are vendor proper nouns, identical in
    // every locale.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +3 (backup page details): "SQL Server" and "Hyper-V" (job kinds) are product names, and "SLA" is the tab name.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    // +1 fr-CA: dRDashboard.plansTab, "Plans" is spelled as in English.
    'backup.json': 79,
    // Contract-template format strings, French cognates, and locale-invariant
    // quote composer fields are intentionally identical to English.
    // +2: liveTotals "Total" is the identical French cognate (already accepted
    // in fr-FR), and unassigned.qtyPrice "{{qty}} × {{price}}" is two
    // interpolations plus a multiplication sign with no wording to translate.
    // +1: order breakdown — "SKU" is a locale-invariant acronym.
    // +1: partnerBillingSettings.defaults.documentPageSizeA4 — "A4" is the
    // ISO 216 paper size code, identical in every catalog.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    // +1 W05: quotes.document.deviceSet.badge "Est." is intentionally identical.
    'billing.json': 58, // +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +2 (#7713, net +1 after 1 pre-existing slack): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure interpolation.
    // +1 W02: templates.description — "Description" is also the French word.
    'checklists.json': 2,
    // +1: dashboard.vuln.kevCves_one "{{count}} CVE" is a locale-invariant
    // acronym.
    // +8: PsaConnectionForm credential placeholders — literal token formats
    // (api-key, company-id, personal-access-token, …) and the example address
    // are input-shape hints, not wording, so they are intentionally identical
    // in every catalog.
    // +1: PsaConnectionForm.fields.secret — "Secret" is the identical French
    // term for this credential field (fr already uses "Secret client").
    // +1: nav.variables — "Variables" is identical in French.
    // +1: nav.sectionAdministration (left-nav reorg, #4202) —
    // "Administration" is identical in French.
    // +1: stateParts.objects.documents, the French word for the English one.
    'common.json': 109, // +4: stateParts.objects "sites", "sessions", "incidents" and "scripts" are the same words in French; // +1 #14898: recordPage.siteObject "site" is the word the French site record uses; // +1 #13856: list.pager "Pagination" / "Page {{page}}" are the same words in French; // +4 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names), nav.agents "Agents" + nav.impact "Impact" (same words in French); // +3 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +1 #9663: incidents.actors.brain "Breeze AI" is a protected proper noun; // +1 W06: lists.separator ", " is punctuation
    // +6 W09 (#4777, RMM custom-field import): rmmCustomFieldImport.sources
    // product names (Datto RMM / NinjaOne / ConnectWise Automate / N-central)
    // plus dateFormat.iso "ISO (2026-12-31)" and mapping.fieldKeyPlaceholder
    // "field_key" — literal format tokens/example keys, not wording.
    // +1 (2026-09-06): deviceList.tableColumns.type "Type" — the same word in
    // French, added when the Class/Type headers were moved off hardcoded English.
    // Re-measured after merging main on 2026-09-06 (main's W06/W09 additions
    // plus the unified-device-list branch).
    // Merged #4622 W04 + #5213 W02/W03 deltas (base 146 +2 +4).
    // #5573 W01 (service deliverables): "Description", "Occurrences", "Document", "Type", "Date" and "Notes" are identical cognates in fr-CA.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 7,
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1 (network asset site move, #6766): networkSettings.details.site "Site" is the identical cognate in fr-CA.
    // +2 (#6496, backup UI raw values): cleanupHistory.historyActions_one/_other
    // — "action"/"actions" are identical cognates in fr-CA.
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +1 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'devices.json': 170, // +3 fleetPosture.categories: "MDM", "RMM", "SIEM", "Zero Trust / VPN" are the same terms in this locale; +1 deviceEffectiveConfigTab.viaLevel (#12306): "via {{level}}" is the same word in this locale; +2 assetCircuitCard (#8134 W1-D2): "WAN" acronym and "Interfaces" cognate
    'discovery.json': 15,
    // errors namespace (Task 3 of #3859): seeded as English copies pending
    // native review, so all 9 codes are exact-English cognates for now.
    // +2 (Part of #3859, Wave E2a): AGENT_EXECUTION_FAILED and DEVICE_UNREACHABLE
    // added as English placeholders, same as the rest of this namespace.
    // +5 (Part of #3859, Wave E2b): DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND,
    // PATH_CONFLICT and AGENT_COMMAND_REJECTED added as English placeholders too.
    // +5 (Part of #3859, Wave E2c): SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE,
    // RACE_LOST, RE_ENROLLMENT_REQUIRED and SOFTWARE_INVENTORY_LOCK_TIMEOUT added as
    // English placeholders too.
    // +5 (Part of #3859, Wave E3a): TICKET_TRIAGE_DISABLED, TICKET_TRIAGE_UNAVAILABLE,
    // TICKET_TRIAGE_PRIORITY_MISMATCH, TICKET_TRIAGE_CATEGORY_MISMATCH and
    // MAILBOX_RECONSENT_REQUIRED added as English placeholders too.
    // +2 (Part of #3859, Wave E3a review): ASSIGNEE_NOT_FOUND and
    // ASSIGNEE_PARTNER_MISMATCH added as English placeholders too.
    // +1 (Part of #3859, Wave E4a): NO_UPDATES_PROVIDED added as an English placeholder too.
    // #8977: every ERROR_CODES value is translated; no exact-English duplicates allowed.
    'errors.json': 0,
    'factsOnedrive.json': 1, // #15690: the product name OneDrive
    'factsSecurity.json': 21, // #15690: 15 antivirus product names, 4 encryption products, "Antivirus" (column, filter)
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    // +2 W04 (#5654): legacy.columns.script — "Script" — and legacy.columns.notes —
    // "Notes" — both spell identically in fr-CA.
    'fleetDesign.json': 3,
    // Flows (#5218): 'Webhook' (loanword), 'Validation' and 'Version {{version}}' are spelled identically in French.
    'flows.json': 10, // W05 #5220: + Webhook (tab, title), 'Secret', three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +1 (W03 #6011): backupProviders.cove is a protected proper noun pinned
    // byte-identical by localeParity.
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    // +1 W02 #11271: backupProviders.axcient is a product name.
    'integrations.json': 44, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): "Description" (field label), "Occurrences"
    // (event-log count field), "Direction" (bandwidth/disk-I/O field),
    // "Application" (event-log category), "CPU" (resource select), "Total"
    // (direction select), "Source" (policy-tab column) are identical
    // cognates in fr-CA.
    // +2: printers.usage.orgTotal.pages_one/_other "{{formatted}} page(s)" spell identically in fr-CA.
    // +1: deploy.inactiveOption "{{name}} ({{owner}}, inactive)" agrees with the feminine "stratégie".
    'monitoring.json': 10,
    'networkAssets.json': 7, // "SNMP", "Site", "Type" and texts that are only variables
    'organizations.json': 11, // +1 Trust Center: sections.documentsHeading "Documents" is a fr-CA cognate; W01 #5075: cognates — "Contacts", "Sites", "{{count}} site(s)"; +1 W02: device status "Maintenance" spells identically in fr-CA; +2 W02 account board: orgBoard.meta.sites_one/_other "{{count}} site(s)" spell identically in fr-CA
    // +1 W03 account board: "PSA" is a locale-invariant acronym.
    // +1: PR review fix aligning fr-CA terminology with fr-FR (fr-CA mirrors it
    // here) made titles.scripts an intentional cognate ("Script" is the
    // standard loanword) on top of the pre-existing ones.
    'pages.json': 16, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: CIS Benchmarks, Extension, Incidents, Webhooks (x2), OneDrive, EDR, Variables, Ticket(s) (x2), Scripts, and one settings-card title (Sites).
    'patches.json': 33, // +2 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +3 held versions (#14134): heldVersions.columns.version, heldVersions.dialog.versionLabel, heldVersions.columns.actions are the same word as English // +2 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale
    'peripherals.json': 11, // +2 "USB" and "Bluetooth" as types of a peripheral
    'policies.json': 204,
    // +1: the input placeholder "XXX-XXX-XXX" is a code-shape mask, not
    // wording — it is intentionally identical in every catalog.
    'quick.json': 1,
    'remote.json': 18, // +1: servicesManager.title "Services" is the French word too
    // +1 (#13096): analytics.storageRunway.columns.volume ("Volume" is the French word).
    'reports.json': 48, // +5: reports.series ccPlaceholder + drilldown.columns.actions, drilldown.states.active, child.summary.type, child.summary.format (identical French cognates)
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    // +2: automationRunHistory.scriptOutput — "stderr" is a stream name, not
    // wording, and "Script" is the standard loanword in this locale (#3162).
    // +1: scriptForm.variables.button — "Variables" is identical in French
    // (same cognate already accepted for nav.variables).
    // +1 #5288: automationsPage.tabs.webhooks — "Webhooks" is the same word
    // in fr-CA.
    'scripts.json': 62, // +2 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    // +2 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'security.json': 146, // +1 W01 #10132: sweeps.panel.origin.ai_chat "Breeze AI" brand name; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: orgDefaultsEditor.enrollment.capMinutes — "{{minutes}} minutes" is
    // spelled identically in French.
    // +2: bulkOrgImport.mapping.site + preview.site — "Site" is the same word
    // in French.
    // +3: tenant variables page — "Variables", "Description" and "Secret"
    // are spelled identically in French.
    // +1: officeAddinBindings.actions — "Actions" is the same word in French
    // and is already the reviewed value for the other table action-column
    // headers in this namespace.
    // +2: aiAgentsPage — "Mode" and "Notifications" are the same words
    // in French.
    // +1: pre-existing 1-duplicate baseline drift from before wave 6.1 Task 4
    // (see the pt-BR block's note above — same root cause, carried forward
    // rather than root-caused here).
    // +5: aiAgentsPage.runs (#3828 Task 4) — "Agent" and "Ticket" are the
    // same word in French, and "OK" is locale-invariant.
    // +1: aiAgentsPage.runs.triage.notesTitle (P2-4, #4191) — "Notes" is the
    // same word in French.
    // +5: contactsCard / bulkContactImport / contactImportPreview (#3258 W04)
    // — "Contacts" and "Site" are the same words in Canadian French, and
    // TERMINOLOGY.md pins site → site for both French locales, so the three
    // site labels plus the tab title and its nav entry stay identical.
    // +1: aiAgentsPage.chipLabels.mode (#4187 UI critique 3) — "Mode" is the
    // same word in Canadian French (already accepted above in this namespace).
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +2: aiAgentsPage.summary.minuteCount_one/_other (#5048 QA) — "{{count}} minute" /
    // "{{count}} minutes" spell identically in French.
    // +1: aiAgentsPage.errors.scriptRejected (#5065) — "Script {{id}}: {{reason}}"
    // spells identically to English here ("script" is the loanword).
    // +2: orgPortalSettingsEditor.visibility.toggles.enableService/enableDocuments
    // (W04 #5573) — "Service" and "Documents" spell identically in Canadian French.
    // +2 W05 (#5612): scriptAuthoringPage.fields.protectedServices and
    // scriptAuthoringPage.class.services — "Services" spells identically in
    // Canadian French.
    // +1: aiAgentsPage.runs.detail.workspace.script (#5716 execution plane W05) —
    // "Script" is the loanword in Canadian French too.
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // +1 W01 settings consolidation (#6224): partnerSettingsPage.tabs.modules.label
    // — "Modules" spells identically in Canadian French too.
    // +1: emailTemplates.variables.total — "Total" is spelled identically in Canadian French.
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // W04 Task 12 (#7602) fr-CA: aiModels.offering.speed.standard "Standard" is spelled identically (+1).
    // #7609 aiModels.quality.columns.conversations: "Conversations" is the identical word in French.
    // +7 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, noLimits is the em-dash placeholder, and source.license "Licence" is the French spelling — identical to English.
    // +3 Wisp memory: wispMemory.tabs.org "Client", columns.type "Type", columns.actions "Actions" are identical in French.
    // +2 ticketRouting loanwords (Portal/API/Normal/Status) from #9785.
    // +2 Sites page (#9794): sites.page.title and siteDetailPage.breadcrumbs.sites "Sites" are the identical French word.
    // +2 organizationsPage.merge.groups.sites "Sites" and contactsCard.objectPlural "contacts" are the identical French words.
    'settings.json': 216, // +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #11398 tools.profile.standard "Standard" (cognate profile name); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation); +3 permissionLabels.resources (Sites, Scripts, Variables, Webhooks: identical words)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // +2 (#7900 W3): ticketType.incident and createTicketPage.type — "Incident"/"Type" are identical in French.
    // +1 (#9561): ticketTimeBilling.laborBreakdown "{{hours}} h × {{rate}} = {{amount}}" is
    // three interpolations, the SI hour symbol and math signs — no wording to translate.
    // #8313 W6 ticket import wizard: Sources and inactive are identical French words.
    'ticketImport.json': 2,
    'tickets.json': 25, // W07: Breeze Assist (pinned below)
    'toolSources.json': 1,
    // Topology (#5997): 'Configuration', 'Diagnostics', 'Site' and
    // targetFields.port 'Port' are identical fr-CA cognates.
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +2 (grouped overview): grouped.mac 'MAC' and grouped.type 'Type' are identical fr-CA cognates/acronyms.
    'topology.json': 7,
    // +2 (#2262): softwareGroupTable.cves_one/_other keep 'CVE'/'CVEs' untranslated
    // (fr-CA's old table.cves was "CVE", not a duplicate of English "CVEs", so
    // both new plural forms are net-new duplicates here).
    'vulnerabilities.json': 17,
  },
  'de-DE': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.portal — "Portal" is the product name, identical in de-DE.
    'contactResponsibilities.json': 1,
    // +8: llmProviderCatalog admin UI (#3922 W1) — "Slug", "Name", "Status"
    // are identical cognates in de-DE; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    // W01 #7599 admin.aiModels.*: +4 identical cognates (Status, Budget, Frontier, Standard).
    'admin.json': 74, // +4 audit.actionWords.parts: "Alias", "Desktop", "Support" and "Test" are the same German words, +1 "Tunnel" is the same German word; +2 trust queue classifier: "{{source}}: {{entries}} ({{state}})" and "{{origin}}, {{date}}" are placeholders with the same punctuation (French writes the colon differently), +1 "{{entries}} ASNs" is the same plural in German; +1 the shared lists: "Status" is the same German word; +3 trust queue and sending domains: "Partner", "Domain" and "Hostname" are the same German words; +1 patchAdvisories (#14136): "Version" is the same German word; // +7 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +3 Wisp admin page: product name "Wisp" + cognates (Partner, Status)
    'ai.json': 9, // +3 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title); // +1 W04b #9916: wisp.title "Wisp" is a protected proper noun
    // +4 W07 (#5212, AI Operator task detail): originKind "ticket"/"sweep"/
    // "chat" and waitReason "information" are identical cognates in de-DE.
    // +1: phase.label — "Phase" is the same German word.
    'aiOperator.json': 5,
    'alerts.json': 46,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 15,
    // +1 W04a bareMetalRecovery.snapshotLabel — "Snapshot" is the standard
    // retained loanword in German IT contexts, matching how other backup.json
    // strings already use it unchanged.
    // +3 (W03 #6011): backupHealth.sourceBreeze (protected proper noun) and
    // backupHealth status/table labels that are identical German cognates.
    // +7 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "SharePoint", "Exchange", "OneDrive",
    // "Teams" — are vendor proper nouns, identical in every locale
    // ("Bare Metal" is capitalized per German noun rules, so it is NOT an
    // exact duplicate here).
    // +1 (sweep F3): backupHealth.osType.server — "Server" is the identical German term.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +2 (backup page details): "SQL Server" and "Hyper-V" (job kinds) are product names, and "SLA" is the tab name.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    // +1 de-DE: dRDashboard.initiatedBySystem, "System" is spelled as in English.
    // +1 #14986: "Host" (the machine a Hyper-V VM is on) is the word this locale uses, too.
    'backup.json': 83,
    // +6: contract-template format strings + German cognates ("v{{number}} ·
    // {{status}}", "v{{number}}", "{{name}} — v{{number}}", "Name", "Status")
    // that are legitimately identical to English in de-DE.
    // +3: quote send composer — "Cc" (label + toggle) and the example email
    // placeholder are locale-invariant.
    // +2: order breakdown — "SKU" is a locale-invariant acronym and "Markup" is
    // the loanword the quote editor already uses in de-DE.
    // +1: partnerBillingSettings.defaults.documentPageSizeA4 — "A4" is the
    // ISO 216 paper size code, identical in every catalog.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    // +1: contracts.currencyMismatches.columns.status — "Status" is spelled
    // identically in de-DE.
    // +1 W07: invoiceDetail.devices.hostname — "Hostname" is also the German word.
    'billing.json': 47, // +1 quotes.workspace.tabs.detail "Details" (the German word, the same one as on the invoice); +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +1 (#6648): quotes.editor.footer.counter "{{count}} / {{max}}" is pure interpolation; +2 (#7713, net +1 after 1 pre-existing slack): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure interpolation.
    // +1 W02: templates.name — "Name" is also the German word.
    'checklists.json': 2,
    // +1: richTextEditor.link — "Link" is the standard loanword in de-DE.
    // +3: dashboard.vuln.kevCves — "{{count}} CVE(s)" is a locale-invariant
    // acronym (base/_one/_other).
    // +8: PsaConnectionForm credential placeholders — literal token formats
    // (api-key, company-id, personal-access-token, …) and the example address
    // are input-shape hints, not wording, so they are intentionally identical
    // in every catalog.
    // +2: nav.software + nav.sectionAdministration (left-nav reorg, #4202) —
    // "Software" and "Administration" are the German words too.
    // +1: longTail.time.sourceBadge.timer (#3900 W06) — "Timer" is the
    // standard loanword in this locale, already used by the running-timer
    // widget's own copy.
    // +1: runContext.system (#4888) — "System" is the German word too, and it
    // labels a privilege level, so the one place it must NOT be creatively
    // rendered is a control that says which account a script runs under.
    // +1 W01 settings consolidation (#6224): nav.ticketing — "Ticketing" is
    // the standard de-DE loanword (matching partnerSettingsPage.tabs.ticketing).
    // +1: nav.disasterRecovery, "Disaster Recovery" is the term German IT uses; its own word does not fit the menu.
    'common.json': 98, // +2 filters.categories.hardware/software/patches: "Hardware", "Software" and "Patches" are the German words too (one fits the earlier count); +2 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names); // +3 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +2 #9663: incidents.actors.brain "Breeze AI" (proper noun) + actors.system "System"; // +1 W06: lists.separator ", " is punctuation; +1 system page W02: nav.system "System"
    // +8 W09 (#4777, RMM custom-field import): rmmCustomFieldImport.sources
    // product names (Datto RMM / NinjaOne / ConnectWise Automate / N-central)
    // plus dateFormat.iso "ISO (2026-12-31)" and mapping.fieldKeyPlaceholder
    // "field_key" (literal format tokens/example keys, not wording); plus
    // customFieldImportPreview.columns.status "Status" and grid.name "Name"
    // — both spelled identically in German.
    // +1 (2026-09-06): deviceList.tableColumns.type "Type" arrived with the
    // unified-device-list branch; re-measured after merging main.
    // +1 (#5128 W2): queuedActions.system — "System" is the identical loanword
    // in German.
    // Merged #4622 W04 + #5213 W02/W03 deltas (base 156 +2 +6).
    // #5573 W01 (service deliverables): "Status", "Portal", "Name" and "Audit" are identical cognates in de-DE.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 5,
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +4 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +1 (#10190 W01): deviceInfoTab.assistStatus.label is the product name "Breeze Assist".
    // +1 (#8134 W1-D1): physicalPlacementCard.rack — "Rack" is the standard loanword in this locale.
    // +1 vendorUpdates.category (#11069): "BIOS" acronym and "Firmware", the German term; one fit the existing headroom.
    'devices.json': 188, // +4 #14905: the column "Update" of the patch lists is the same word in German, "s" and others made room; +1 #14905: hardwareHealth.hardware "Hardware" is the word this locale uses everywhere else; +1 #14905: deviceAnomaliesPanel.kind.trend "Trend" is the German word, too; +4 fleetPosture.categories: "MDM", "RMM", "SIEM", "Zero Trust / VPN" are the same terms in this locale; +1 assetCircuitCard (#8134 W1-D2): "WAN" acronym
    // +1 (#5213 W03): assetTypes.website — "Website" is the German word.
    // +1 (#5433): tabs.baselines — "Baselines" is the identical loanword in
    // German, matching networkBaselinesPanel.title's existing "Netzwerk-Baselines".
    'discovery.json': 26,
    // errors namespace (Task 3 of #3859): seeded as English copies pending
    // native review, so all 9 codes are exact-English cognates for now.
    // +2 (Part of #3859, Wave E2a): AGENT_EXECUTION_FAILED and DEVICE_UNREACHABLE
    // added as English placeholders, same as the rest of this namespace.
    // +5 (Part of #3859, Wave E2b): DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND,
    // PATH_CONFLICT and AGENT_COMMAND_REJECTED added as English placeholders too.
    // +5 (Part of #3859, Wave E2c): SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE,
    // RACE_LOST, RE_ENROLLMENT_REQUIRED and SOFTWARE_INVENTORY_LOCK_TIMEOUT added as
    // English placeholders too.
    // +5 (Part of #3859, Wave E3a): TICKET_TRIAGE_DISABLED, TICKET_TRIAGE_UNAVAILABLE,
    // TICKET_TRIAGE_PRIORITY_MISMATCH, TICKET_TRIAGE_CATEGORY_MISMATCH and
    // MAILBOX_RECONSENT_REQUIRED added as English placeholders too.
    // +2 (Part of #3859, Wave E3a review): ASSIGNEE_NOT_FOUND and
    // ASSIGNEE_PARTNER_MISMATCH added as English placeholders too.
    // +1 (Part of #3859, Wave E4a): NO_UPDATES_PROVIDED added as an English placeholder too.
    // #8977: every ERROR_CODES value is translated; no exact-English duplicates allowed.
    'errors.json': 0,
    'factsOnedrive.json': 1, // #15690: the product name OneDrive
    'factsSecurity.json': 23, // #15690: 15 antivirus product names, 4 encryption products, "Antivirus" and "Firewall" (column, filter)
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    'fleetDesign.json': 1,
    // Flows (#5218): 'Name', 'Status', 'Webhook' and 'Version {{version}}' are spelled identically in German.
    // +1 W04 (#5219): runs.columns.status — the same 'Status' as list.status.
    'flows.json': 12, // W05 #5220: + Webhook (tab, title), 'Status' column, three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +1 (W03 #6011): backupProviders.cove is a protected proper noun pinned
    // byte-identical by localeParity.
    // +1 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    // +1 W02 #11271: backupProviders.axcient is a product name.
    'integrations.json': 51, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): +7 on top of the pre-existing +1 —
    // "Name" (list/legacy column + field label), "Monitor" (policy-tab
    // column), "Hardware"/"System" (event-log categories), "CPU" (resource
    // select) are identical cognates/loanwords in de-DE.
    'monitoring.json': 8,
    'networkAssets.json': 7, // "SNMP", "Name" and texts that are only variables
    // +1: updateRingList.badges.os — "OS: {{severities}}" is an acronym plus an
    // interpolation; German uses the same "OS" acronym.
    'organizations.json': 6, // W01 #5075: cognate — "Tickets"; +2 W02: device status "Online"/"Offline" are identical cognates in de-DE
    // +3 W03 account board: "PSA" is a locale-invariant acronym; orgBoard.integrations.badgeLabel /
    // badgeLabelWithReason are pure-interpolation literals ("{{orgName}}: {{system}}, {{state}}").
    'pages.json': 17, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: CIS Benchmarks, Dashboard, Webhooks (x2), OneDrive, Patches, EDR, Tickets, Ticket (singular), and two settings-card titles (Ticketing, Single Sign-On); +1 system page W02: titles.adminSystem "System". +1 maturity.beta "Beta" (the maturity label) is the same loanword as English.
    'patches.json': 43, // +4 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace and patchFilters.category is the loanword "Patch" // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +2 held versions (#14134): heldVersions.columns.version, heldVersions.dialog.versionLabel are the same word as English // +2 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale
    'peripherals.json': 6, // +2 "USB" and "Bluetooth" as types of a peripheral
    'policies.json': 205,
    // +1: the input placeholder "XXX-XXX-XXX" is a code-shape mask, not
    // wording — it is intentionally identical in every catalog.
    'quick.json': 1,
    'remote.json': 14,
    // +1 (#13096): analytics.storageRunway.columns.volume ("Volume" is the German word).
    'reports.json': 54, // +2 (#11018): reportPreview.slaPerformance.median and .priorities.normal ("Median", "Normal" are the German words).
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    // +1: automationRunHistory.scriptOutput.stderr — a stream name, not
    // wording; intentionally identical in every catalog (#3162).
    // +1 #5288: automationsPage.tabs.webhooks — "Webhooks" is the same word
    // in de-DE.
    'scripts.json': 53, // +3 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    // +1 #6263 W01: securityScansPage.scansTab — "Scans" is the standard
    // German loanword in this locale, same root cause as "Status" above.
    // +4 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'security.json': 183, // +7 DNS categories of events are words of the trade (Malware, Phishing, Botnet, Ransomware, Spam, Adware, Streaming); threat categories are words of the trade (PUA, Adware); +1 W01 #10132: sweeps.panel.origin.ai_chat "Breeze AI" brand name; +2 #10080: sweeps.dialog.preview.org "{{org}}: {{devices}}" and .targeted "{{devices}} in {{orgs}}" are placeholders only; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: bulkOrgImport.preview.status — "Status" is the German word too.
    // +1: aiAgentsPage.fields.name — "Name" is the German word too.
    // +1: pre-existing 1-duplicate baseline drift from before wave 6.1 Task 4
    // (see the pt-BR block's note above — same root cause, carried forward
    // rather than root-caused here).
    // +10: aiAgentsPage.runs (#3828 Task 4) — "Agent", "Status", "Ticket" and
    // "Tool" are the same words in German, and "OK" is locale-invariant.
    // +4: contactsCard / bulkContactImport / contactImportPreview (#3258 W04)
    // — "Name" is the same word in German, and the contacts UI labels it in
    // four places (the list column, the form field, the CSV mapping row and
    // the import preview column).
    // +1: aiAgentsPage.chipLabels.running (#4187 UI critique 3) — "Status" is
    // the same word in German (already accepted above in this namespace).
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +1: orgPortalSettingsEditor.visibility.toggles.enableService.label (W04 #5573)
    // — "Service" is the same word in German.
    // +1 W05 (#5612): scriptAuthoringPage.class.firewall — "Firewall" is the
    // standard loanword in de-DE.
    // +2 execution plane W05 (#5716): aiAgentsPage.runs.detail.workspace.region
    // ("Region" is the same word in German) and .status ("Sandbox", the
    // standard loanword). `exitCode` is deliberately "Exit" rather than the
    // English "exit", so it is not among these.
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // W04 Task 12 (#7602) de-DE: aiModels.models.details "Details" and offering.speed.standard "Standard" are spelled identically (+2).
    // +1 customer work approval (#8196): timeTrackingSettingsCard.approval.source.partner — "Partner" is the identical German term.
    // +6 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, and noLimits is the em-dash placeholder — identical in every catalog.
    'settings.json': 229, // +2 "Ticketing" in the tabs of the partner and the organization settings (the German loanword); +1 orgRecordControls.named "{{action}}: {{name}}" (pure interpolation); +1 #12619 themingSettings.pM "3:45 PM" (the 12-hour example must show a 12-hour time); +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +ticketRouting loanwords (Portal/API/Normal/Status), +1 wispMemory.columns.status; +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); columns.status x2 "Status"; +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #11398 tools.profile.standard "Standard" (cognate profile name); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // +1 (#7900 W3): ticketType.problem — "Problem" is the identical German word.
    // #8313 W6 ticket import wizard: Detail and Name are identical German words.
    'ticketImport.json': 2,
    // +1 (#13496): assistConversation.relatedTicket is "Ticket {{number}}", the same
    // word as English in this locale.
    'tickets.json': 20, // W07: Breeze Assist and Portal (pinned below); +1 #14903 ticketRecord.heading: "Ticket" is this catalog's own word
    'toolSources.json': 1,
    // Topology (#5997): 'Name', 'Revision' and targetFields.hostname/port
    // ('Hostname'/'Port') are identical de-DE cognates.
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +2 (grouped overview): grouped.mac 'MAC' and grouped.gateway 'Gateway' are identical de-DE cognates/acronyms.
    'topology.json': 7,
    // +1 (#2262): softwareGroupTable.cves_one/_other keep 'CVE'/'CVEs' untranslated.
    'vulnerabilities.json': 21,
  },
  'it-IT': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.escalation — "Escalation" is the standard Italian term.
    'contactResponsibilities.json': 1,
    // +7: llmProviderCatalog admin UI (#3922 W1) — "Slug", "Input", "Output"
    // are identical cognates in it-IT; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    // W01 #7599 admin.aiModels.*: +5 identical cognates (Budget, Standard, Input, Output,
    // "Input / output per MTok"; "No" duplicates an existing counted string).
    'admin.json': 82, // +9 audit.actionWords.parts: "Alias", "Callback", "Desktop", "Directory", "Escalation", "Focus", "Query", "Test" and "Trigger" are the same Italian words, +1 "Tunnel" is the same Italian word; +2 trust queue classifier: "{{source}}: {{entries}} ({{state}})" and "{{origin}}, {{date}}" are placeholders with the same punctuation (French writes the colon differently); +1 the shared lists: "Partner" is the same Italian word; +1 trust queue: "Partner", "No" and "hosting" are the same Italian words; +8 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +2 Wisp admin page: product name "Wisp" + cognate
    'ai.json': 14, // +2 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title);
    // +2 W07 (#5212, AI Operator task detail): originKind "ticket"/"chat" are
    // identical cognates in it-IT.
    'aiOperator.json': 2,
    'alerts.json': 57,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 21,
    // +1 (W03 #6011): backupHealth.sourceBreeze is a protected proper noun
    // pinned byte-identical by localeParity.
    // +8 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "Bare metal", "SharePoint",
    // "Exchange", "OneDrive", "Teams" — are vendor proper nouns, identical in
    // every locale.
    // +2 (sweep F3): backupHealth.osType.workstation/server — "Workstation"/"Server" are the standard Italian IT terms.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +2 (backup page details): "SQL Server" and "Hyper-V" (job kinds) are product names, and "SLA" is the tab name.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    // +1 #14986: "Host" (the machine a Hyper-V VM is on) is the word this locale uses, too.
    'backup.json': 63,
    // +1: unassigned.qtyPrice "{{qty}} × {{price}}" is two interpolations plus a
    // multiplication sign with no wording to translate.
    // +1: order breakdown — "SKU" is a locale-invariant acronym.
    // +1: partnerBillingSettings.defaults.documentPageSizeA4 — "A4" is the
    // ISO 216 paper size code, identical in every catalog.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    'billing.json': 38, // +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +1 (#6648): quotes.editor.footer.counter "{{count}} / {{max}}" is pure interpolation; +2 (#7713, net +1 after 1 pre-existing slack): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure
    // interpolation; card.title "Checklist" and source.deliverable "Deliverable"
    // are the same loanwords deliverables.json already keeps untranslated in it-IT.
    'checklists.json': 3,
    // +1: dashboard.vuln.kevCves_one "{{count}} CVE" is a locale-invariant
    // acronym.
    // +8: PsaConnectionForm credential placeholders — literal token formats
    // (api-key, company-id, personal-access-token, …) and the example address
    // are input-shape hints, not wording, so they are intentionally identical
    // in every catalog.
    // +1: longTail.time.sourceBadge.timer (#3900 W06) — "Timer" is the
    // standard loanword in this locale, already used by the running-timer
    // widget's own copy.
    'common.json': 94, // +2 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names); // +3 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +1 W06: lists.separator ", " is punctuation
    // #5573 W01 (service deliverables): "Deliverable" is the established loanword in it-IT and "Audit" is the identical cognate.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 3,
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +3 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    // +2 (#9610): vulnerabilities table.cve/cvss/kev are identical locale-invariant acronyms (CVE, CVSS, KEV).
    // +1 (#10190 W01): deviceInfoTab.assistStatus.label is the product name "Breeze Assist".
    // +1 (#8134 W1-D1): physicalPlacementCard.rack — "Rack" is the standard loanword in this locale.
    // +2 vendorUpdates.category (#11069): "BIOS" acronym; "Firmware" is the term this catalog uses everywhere, including this section's own sentences.
    'devices.json': 161, // +1 #14905: hardwareHealth.hardware "Hardware" is the word this locale uses everywhere else; +2 assetCircuitCard (#8134 W1-D2): "WAN" acronym and "Provider" cognate
    'discovery.json': 21,
    // errors namespace (Task 3 of #3859): seeded as English copies pending
    // native review, so all 9 codes are exact-English cognates for now.
    // +2 (Part of #3859, Wave E2a): AGENT_EXECUTION_FAILED and DEVICE_UNREACHABLE
    // added as English placeholders, same as the rest of this namespace.
    // +5 (Part of #3859, Wave E2b): DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND,
    // PATH_CONFLICT and AGENT_COMMAND_REJECTED added as English placeholders too.
    // +5 (Part of #3859, Wave E2c): SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE,
    // RACE_LOST, RE_ENROLLMENT_REQUIRED and SOFTWARE_INVENTORY_LOCK_TIMEOUT added as
    // English placeholders too.
    // +5 (Part of #3859, Wave E3a): TICKET_TRIAGE_DISABLED, TICKET_TRIAGE_UNAVAILABLE,
    // TICKET_TRIAGE_PRIORITY_MISMATCH, TICKET_TRIAGE_CATEGORY_MISMATCH and
    // MAILBOX_RECONSENT_REQUIRED added as English placeholders too.
    // +2 (Part of #3859, Wave E3a review): ASSIGNEE_NOT_FOUND and
    // ASSIGNEE_PARTNER_MISMATCH added as English placeholders too.
    // +1 (Part of #3859, Wave E4a): NO_UPDATES_PROVIDED added as an English placeholder too.
    // #8977: every ERROR_CODES value is translated; no exact-English duplicates allowed.
    'errors.json': 0,
    'factsOnedrive.json': 2, // #15690: the product name OneDrive and "No"
    'factsSecurity.json': 24, // #15690: 15 antivirus product names, 4 encryption products, "Antivirus" and "Firewall" (column, filter) and "No"
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    // +1 W04 (#5654): legacy.columns.script — "Script" is the identical loanword in it-IT.
    'fleetDesign.json': 2,
    // Flows (#5218): 'Trigger' (twice), 'Webhook', 'Timeout' and 'Input' are the standard Italian IT loanwords.
    // +1 W04 (#5219): runs.columns.trigger — the same 'Trigger' loanword.
    'flows.json': 12, // W05 #5220: + Webhook (tab, title) and three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +4 (W03 #6011): integrationsPage.backup ("Backup" is spelled identically
    // in it-IT), backupProviders.cove and backupProviders.namePlaceholder are
    // protected proper nouns, and one more backupProviders label spells
    // identically to English in it-IT.
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    'integrations.json': 89, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): +4 on top of the pre-existing +1 —
    // "Monitor" (policy-tab column), "Info" (severity), "Hardware"
    // (event-log category), "CPU" (resource select) are identical
    // cognates/loanwords in it-IT.
    // +1 (sweep F5): conversion.banner.policiesCount_one — "{{count}} policy" matches English; "policy" is the loanword this locale already uses.
    'monitoring.json': 6,
    'networkAssets.json': 6, // "SNMP" and texts that are only variables
    'organizations.json': 6, // W01 #5075: "Workspace: {{orgName}}" — Workspace is the Italian UI term; +2 W02: device status "Online"/"Offline" are identical cognates in it-IT
    // +3 W03 account board: "PSA" is a locale-invariant acronym; orgBoard.integrations.badgeLabel /
    // badgeLabelWithReason are pure-interpolation literals ("{{orgName}}: {{system}}, {{state}}").
    'pages.json': 12, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: CIS Benchmarks, Dashboard, OneDrive, EDR, Ticket, and two settings-card titles (Ticketing, SSO) — proper nouns/acronyms/loanwords. +1 maturity.beta "Beta" (the maturity label) is the same loanword as English.
    'patches.json': 33, // +4 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace and patchFilters.category is the loanword "Patch" // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +3 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale; missingApps.appCount_one "{{count}} app" is the same word as English // +1 not-found state: patchDetails.object is the English word "patch"
    'peripherals.json': 6, // +2 "USB" and "Bluetooth" as types of a peripheral
    'policies.json': 363,
    // +1: the input placeholder "XXX-XXX-XXX" is a code-shape mask, not
    // wording — it is intentionally identical in every catalog.
    'quick.json': 1,
    'remote.json': 14,
    // +1 (#13096): analytics.storageRunway.columns.volume ("Volume" is the Italian word).
    'reports.json': 50,
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    // +2: automationRunHistory.scriptOutput — "stderr" is a stream name, not
    // wording, and "Script" is the standard loanword in this locale (#3162).
    'scripts.json': 57, // +3 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    // +3 (#8166 W02 PR-B): EDR provider UI labels that are identical cognates/loanwords in this locale (e.g. Status, Info, Online, Endpoints, Provider).
    'security.json': 178, // +1 #14905: securityRecommendationsPage.actionNamed is placeholders and punctuation only; +7 DNS categories of events are words of the trade (Malware, Phishing, Botnet, Ransomware, Spam, Adware, Streaming); +2 #10080: sweeps.dialog.preview.org "{{org}}: {{devices}}" and .targeted "{{devices}} in {{orgs}}" are placeholders only; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: partnerAiProvider.endpointCardTitle (#3922 W4) — "Endpoint" is the
    // standard loanword in it-IT technical UI.
    // +1: pre-existing 1-duplicate baseline drift from before wave 6.1 Task 4
    // (see the pt-BR block's note above — same root cause, carried forward
    // rather than root-caused here).
    // +4: aiAgentsPage.runs (#3828 Task 4) — "Trigger" and "Ticket" are
    // standard loanwords in it-IT technical UI, and "OK" is locale-invariant.
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +1: aiAgentsPage.errors.scriptRejected (#5065) — "Script {{id}}: {{reason}}"
    // spells identically to English here ("script" is the loanword).
    // +1 W05 (#5612): scriptAuthoringPage.class.firewall — "Firewall" is the
    // standard loanword in it-IT.
    // +3 execution plane W05 (#5716): aiAgentsPage.runs.detail.workspace.status
    // ("Sandbox"), .script ("Script") and .stdout ("Output") — all three are
    // the standard loanwords in it-IT.
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // +1 W01 settings consolidation (#6224): ticketingSettingsTabs.email —
    // "Email" is the standard loanword in it-IT technical UI (same word is
    // already used for inboundEmail elsewhere in this file).
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // W04 Task 12 (#7602) it-IT: aiModels.offering.prices.input/output ("Input"/"Output") and speed.standard "Standard" are spelled identically (+3).
    // +1 customer work approval (#8196): timeTrackingSettingsCard.approval.source.partner — "Partner" is the identical Italian term.
    // +6 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, and noLimits is the em-dash placeholder — identical in every catalog.
    'settings.json': 196, // +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +ticketRouting loanwords (Portal/API/Normal/Status); +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #11398 tools.profile.standard "Standard" (cognate profile name); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation); +1 rowAction "{{action}}: {{name}}" (pure interpolation)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // +1 (#9561): ticketTimeBilling.laborBreakdown "{{hours}} h × {{rate}} = {{amount}}" is
    // three interpolations, the SI hour symbol and math signs — no wording to translate.
    // #8313 W6 ticket import wizard: Help desk (connect.module, source.module) and Email are the loanwords it-IT uses.
    'ticketImport.json': 3,
    // +1 (#13496): assistConversation.relatedTicket is "Ticket {{number}}", the same
    // word as English in this locale.
    // +1 (#14905): ticketsPage.bulk.fieldOutcome "{{field}}: {{outcome}}" only joins two translated parts.
    'tickets.json': 15, // W07: Breeze Assist and Email (pinned below); +2 #14903 ticketRecord object and heading: "ticket" is this catalog's own word
    'toolSources.json': 1,
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +2 (grouped overview): grouped.mac 'MAC' and grouped.gateway 'Gateway' are identical it-IT cognates/acronyms.
    'topology.json': 3,
    // +1 (#2262): softwareGroupTable.cves_one keeps 'CVE' untranslated (cves_other
    // is 'CVE' too, since Italian does not inflect the acronym).
    'vulnerabilities.json': 18,
  },
  'tr-TR': {
    'trustCenter.json': 0,
    // +1 contactResponsibilities roles.portal — "Portal" is the product name, identical in tr-TR.
    'contactResponsibilities.json': 1,
    // +5: llmProviderCatalog admin UI (#3922 W1) — "Slug" is kept as the
    // standard CMS loanword in tr-TR; the "openrouter"/"OpenRouter" example
    // values and the example base URL are literal placeholders, not wording.
    'admin.json': 26, // +2 trust queue classifier: "{{source}}: {{entries}} ({{state}})" and "{{origin}}, {{date}}" are placeholders with the same punctuation (French writes the colon differently); +3 audit.resourceTypes (#9856): cognates/brand names identical to English (Webhook, Script, Ticket, Site, ...); +2 Wisp admin page: product name "Wisp" + cognate
    'ai.json': 6, // +3 W01 #10132: "Breeze AI" brand name is identical in every locale (chat door title, empty-state title); // +1 W04b #9916: wisp.title "Wisp" is a protected proper noun
    'aiOperator.json': 0,
    'alerts.json': 25,
    // +1: approvals charCount "{{count}}/{{max}}" is two interpolations and a
    // slash — no wording to translate. +3: operatorPlan groupM365/groupGoogle are
    // vendor proper nouns ("Microsoft 365", "Google Workspace") and targetLine is a
    // pure-interpolation literal.
    'approvals.json': 5, // +1 W01 #10132: diagnosticAccess.principalUser "Breeze AI" is the brand name
    'auth.json': 14,
    // +1 (W03 #6011): backupHealth.sourceBreeze is a protected proper noun
    // pinned byte-identical by localeParity.
    // +8 (sweep D10): backupHealth.dataSource product/protocol names —
    // "SQL Server", "Hyper-V", "VMware", "Bare metal", "SharePoint",
    // "Exchange", "OneDrive", "Teams" — are vendor proper nouns, identical in
    // every locale.
    // +3 W02 #10600: SaaS, Google Drive, and Microsoft 365 / Google Workspace are locale-invariant names.
    // +3 (backup page details): "SQL Server" and "Hyper-V" (job kinds) are product names, and "SLA" is the tab name.
    // +1 #14905: "USB" (kind of a vault) is the same in every language.
    'backup.json': 41,
    // +1: the quote/invoice bulk-result strings ("{{succeeded}} {{verb}}") are
    // pure interpolation with no prose to translate, so they are necessarily
    // identical to English. They arrived from #3501 after tr-TR (#3497) forked,
    // which is why the PR was green on its base and this baseline was short on
    // main. 18 -> 17 because `contracts.contractPax8Drawer.priceEach` is no
    // longer a duplicate: it was genuinely untranslated, not a literal.
    // +2: invoice send composer — "Cc" (label + toggle) is locale-invariant,
    // the same exemption the quote composer's Cc pair already carries.
    // +1: contracts.currencyMismatches.currencyPair — the value is pure
    // interpolation ("{{contractCurrency}} → {{orgCurrency}}"), so it is
    // necessarily identical in every catalog.
    'billing.json': 24, // +1 W06: roleBucket "{{count}} {{role}}" is a pure-interpolation literal; +1 (#6648): quotes.editor.footer.counter "{{count}} / {{max}}" is pure interpolation; +2 (#7713): partnerBillingSettings.defaults.documentThemeClassic/Condensed are font family names ("Helvetica", "Barlow Condensed + DM Sans") — proper nouns, identical in every locale
    'callerVerification.json': 0,
    'callerVerificationTech.json': 0,
    // #5808 W01 (ticket checklists): card.progress "{{done}} / {{total}}" is pure interpolation.
    'checklists.json': 1,
    // +1 shared.scope.platform: "Platform" is the Turkish word too, as in admin.json "platform yöneticisi".
    'common.json': 43, // +1 labels.site "Site", the word of the Turkish site pages; // +1 #14898: recordPage.siteObject "site" is the word the Turkish site record uses; // +2 W04 #10135: nav.breezeAi "Breeze AI" + nav.aiForOffice "Breeze AI for Office" (protected product names); // +2 W01 #10132: "Breeze AI" brand name (header, aiInitiator, onboarding step title); // +1 W06: lists.separator ", " is punctuation
    // +6 W09 (#4777, RMM custom-field import): rmmCustomFieldImport.sources
    // product names (Datto RMM / NinjaOne / ConnectWise Automate / N-central)
    // plus dateFormat.iso "ISO (2026-12-31)" and mapping.fieldKeyPlaceholder
    // "field_key" — literal format tokens/example keys, not wording.
    // Merged #4622 W04 + #5213 W02 deltas (base 83 +2 +3).
    // #5573 W01 (service deliverables): "Portal" is the identical cognate in tr-TR.
    // +1 #5808 W03: drawer.checklistProgress "{{done}} / {{total}}" is pure interpolation, same as checklists.json card.progress.
    'deliverables.json': 2,
    // +2 W05 (#5993): reachability.source preserves the names "UniFi" and "SNMP".
    // +1: timeSync.fields.pdc — PDC is the locale-invariant Windows Active Directory role acronym.
    // +1 vendorUpdates.category (#11069): "BIOS" acronym.
    'devices.json': 99, // +1 #14905: device list headers RAM, VPN and "Disk" (the Turkish word, too), less two endings that were glued to a sentence; +1 deviceList.source.unifi: "UniFi" is a product name; +1 assetCircuitCard (#8134 W1-D2): "WAN" acronym; +1 device list hardwareModel header (#11332): "Model" is the standard identical cognate in tr-TR
    'discovery.json': 9,
    // errors namespace (Task 3 of #3859): seeded as English copies pending
    // native review, so all 9 codes are exact-English cognates for now.
    // +2 (Part of #3859, Wave E2a): AGENT_EXECUTION_FAILED and DEVICE_UNREACHABLE
    // added as English placeholders, same as the rest of this namespace.
    // +5 (Part of #3859, Wave E2b): DEVICE_OFFLINE, AGENT_TIMEOUT, PATH_NOT_FOUND,
    // PATH_CONFLICT and AGENT_COMMAND_REJECTED added as English placeholders too.
    // +5 (Part of #3859, Wave E2c): SCHEME_NOT_ALLOWED, INVALID_CUSTOM_FIELD_VALUE,
    // RACE_LOST, RE_ENROLLMENT_REQUIRED and SOFTWARE_INVENTORY_LOCK_TIMEOUT added as
    // English placeholders too.
    // +5 (Part of #3859, Wave E3a): TICKET_TRIAGE_DISABLED, TICKET_TRIAGE_UNAVAILABLE,
    // TICKET_TRIAGE_PRIORITY_MISMATCH, TICKET_TRIAGE_CATEGORY_MISMATCH and
    // MAILBOX_RECONSENT_REQUIRED added as English placeholders too.
    // +2 (Part of #3859, Wave E3a review): ASSIGNEE_NOT_FOUND and
    // ASSIGNEE_PARTNER_MISMATCH added as English placeholders too.
    // +1 (Part of #3859, Wave E4a): NO_UPDATES_PROVIDED added as an English placeholder too.
    // #8977: every ERROR_CODES value is translated; no exact-English duplicates allowed.
    'errors.json': 0,
    'factsOnedrive.json': 1, // #15690: the product name OneDrive
    'factsSecurity.json': 19, // #15690: 15 antivirus product names, 4 encryption products
    // +1: roleCorrectionLabel is pure interpolation ("{{from}} → {{to}}"), no wording to translate.
    'fleetDesign.json': 1,
    // Flows (#5218): 'Webhook' is the untranslated industry loanword.
    'flows.json': 7, // W05 #5220: + Webhook (tab, title) and three pure-interpolation strings; +1 #13841: flowEditor.form.triggers.webhook, the trigger kind "Webhook"
    // +2 (W03 #6011): backupProviders.cove and backupProviders.namePlaceholder
    // are protected proper nouns pinned byte-identical by localeParity.
    // +1 W02 #10600: backupProviders.dropsuite is a product name.
    // +1 W02 #11271: backupProviders.axcient is a product name.
    'integrations.json': 29, // +W3 (#7690) Deep telemetry labels identical in this locale (CPU, Uplink RX and TX, Online, Offline, Uptime are loanwords or acronyms)
    // #5289 (monitors W02 web): "CPU" (resource select) is the identical
    // acronym in tr-TR.
    'monitoring.json': 1,
    'networkAssets.json': 6, // "SNMP" and texts that are only variables
    'organizations.json': 5, // W01 #5075: cognate — "{{count}} site"; +1 W02 account board: orgBoard.meta.sites_one "{{count}} site" is the same cognate in tr-TR
    // +3 W03 account board: "PSA" is a locale-invariant acronym; orgBoard.integrations.badgeLabel /
    // badgeLabelWithReason are pure-interpolation literals ("{{orgName}}: {{system}}, {{state}}").
    'pages.json': 8, // +2 W01 #10132: titles.wispChat and titles.aiForOffice "Breeze AI" brand names; // +1 W08 #9921 titles.wisp "Wisp" (product name); +1 titles.adminWisp "Wisp" (product name); Cognates: CIS Benchmarks, OneDrive, EDR — proper nouns/acronyms. +1 maturity.beta "Beta" (the maturity label) is the same loanword as English.
    'patches.json': 21, // +3 patches list on the shared filter bar (#14895): patchFilters.os.* and patchFilters.sources.* are product names (Windows, macOS, Linux, Microsoft, Apple), less the same names of the source chips they replace // +3 ring feature-update control: updateRingForm.featureUpdates.productWindows11/productWindows10 are product names and releasePlaceholder "25H2" is a Windows release token — identical in every locale // +2 missing app column (#14618): missingApps.app and missingApps.appNoPrevious are only placeholders and an arrow, identical in every locale
    'peripherals.json': 6, // +2 "USB" and "Bluetooth" as types of a peripheral
    // +8: package-manager software library — OS names ("Windows", "macOS",
    // "Linux" in both addPackageModal and deploymentWizard) and package-manager
    // identifiers ("winget", "Homebrew cask", "Homebrew formula") are proper
    // nouns and command-line tokens, so they are intentionally identical in
    // every catalog.
    'policies.json': 126, // +3 (#12306): featureNames helper/onedrive_helper and levelNames.default are the product names "Breeze Assist", "OneDrive Helper", "Breeze Defaults"
    'quick.json': 1,
    'remote.json': 4,
    // +1: reports.series.recipients.ccPlaceholder (name@example.com, locale-invariant)
    'reports.json': 31, // +1 (#11018): reportPreview.slaPerformance.priorities.normal ("Normal" is the Turkish word).
    'restorePoints.json': 0,
    'scriptSchedule.json': 0,
    'scripts.json': 37, // +3 W01 #10132: script-editor panel title, empty-state title, button "Breeze AI" brand name
    'security.json': 95, // +1 #14905: securityRecommendationsPage.actionNamed is placeholders and punctuation only; +1 DNS categories of events are words of the trade (Malware, Phishing, Botnet, Ransomware, Spam, Adware, Streaming); threat categories are words of the trade (PUA, PUP); +1 #12699: dnsSecurityAddDnsIntegrationModal.providers.dnsfilter.label "DNSFilter" product name (was a corrupted string); +1 W01 #10132: sweeps.panel.origin.ai_chat "Breeze AI" brand name; +1 #10080: sweeps.dialog.preview.org "{{org}}: {{devices}}" is placeholders only; +2 #12421 W04: aiRiskToolDiscovery.searchesPerTurnValue "p50 {{p50}} · p90 {{p90}}" and .schemaInvalidValue "{{invalid}} ({{rate}})" are placeholders and percentile labels only
    // First ceiling; W23 of #15677 lowers it to the real count.
    'deviceThreats.json': 6,
    'edrOverview.json': 6,
    'incidentsPage.json': 6,
    'threatActions.json': 6,
    'threatDrawer.json': 6,
    'threatFilters.json': 6,
    'threatIncident.json': 6,
    'threatSources.json': 6,
    'threats.json': 6,
    // +1: pre-existing 1-duplicate baseline drift from before wave 6.1 Task 4
    // (see the pt-BR block's note above — same root cause, carried forward
    // rather than root-caused here). aiAgentsPage.runs (#3828 Task 4) itself
    // introduced zero new tr-TR duplicates.
    // +3: contactsCard / bulkContactImport / contactImportPreview (#3258 W04)
    // — "Site" is the established loanword in tr-TR (bulkOrgImport already
    // uses it), so the three site labels stay identical.
    // +1: aiAgentsRuns.detail.evidence.labels.cveId (#4822 review) — "CVE" is
    // locale-invariant (the acronym is never translated).
    // +1 W05 (#5612): scriptAuthoringPage.class.disk — "Disk" is spelled
    // identically in tr-TR.
    // +2 (partner sending domains W05): `addPlaceholder` and
    // `identityDisplayNamePlaceholder` are sample values — a domain example and
    // a sample display name. Localising them would change the protected-literal
    // occurrence count that localeParity.test.ts:513 pins against English.
    // AI model registry W04 (#7602) aiModels.*: cognates/loanwords (Chat, Helper, Endpoint, Status, Anthropic names, interpolation-only labels) — reviewed.
    // #7609 aiModels.quality.groupBy.model: "Model" is the identical word in Turkish.
    // +6 Plan & features (#9907): planAndFeatures.plans.{starter,community,pro,enterprise} are plan-tier product names, features.wisp.label is the Wisp product name, and noLimits is the em-dash placeholder — identical in every catalog.
    'settings.json': 94, // +2 W08b #11385 portalDirectory.sources.entra/google "Microsoft"/"Google" (product names); +1 contactsCard.portal.column "Portal"; +ticketRouting loanwords (Portal/API/Normal/Status); +W5 #11382 orgDomains: methodsShort DNS/Microsoft/Google (product names) + add.placeholder contoso.com (example domain); +1 #11398 aiModels.offering.tools.underpoweredSurface "{{surface}}: {{tools}}" (pure interpolation); +1 #12469 settingsSectionNav.withStatus "{{name}}, {{status}}" (pure interpolation); +1 rowAction "{{action}}: {{name}}" (pure interpolation)
    // +1: ticketTimeBilling.noAmount — the em-dash placeholder for a row with
    // no amount is locale-invariant punctuation, identical in every catalog.
    // #8313 W6 ticket import wizard: fully translated.
    'ticketImport.json': 0,
    'tickets.json': 14, // W07: Breeze Assist and Portal (pinned below)
    'toolSources.json': 1,
    // Topology (#5997): 'Site' is the identical tr-TR cognate.
    // +1: topology `counts` "{{nodes}} · {{edges}}" only joins two translated plurals; locale-invariant.
    // +1 (grouped overview): grouped.mac 'MAC' is an identical tr-TR acronym.
    'topology.json': 3,
    // +1 (#2262): softwareGroupTable.cves_one keeps 'CVE' untranslated.
    'vulnerabilities.json': 12,
  },
} satisfies Record<TranslatedLocale, Record<string, number>>;

function flatten(
  obj: Record<string, unknown>,
  prefix = '',
  out = new Map<string, string>(),
): Map<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') {
      flatten(value as Record<string, unknown>, path, out);
    } else {
      out.set(path, String(value));
    }
  }
  return out;
}

function readLocale(locale: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const file of readdirSync(join(localesDir, locale)).filter((name) =>
    name.endsWith('.json'),
  )) {
    const values = flatten(
      JSON.parse(readFileSync(join(localesDir, locale, file), 'utf8')),
    );
    for (const [key, value] of values) {
      result.set(`${file}:${key}`, value);
    }
  }
  return result;
}

const AUTOPAY_W02_ENGLISH_FALLBACKS = new Set([
  'billing.json:autopay.stripeNotReady', 'billing.json:autopay.stripeDisconnected',
  'common.json:nav.autopay', 'common.json:nav.payments', 'pages.json:titles.billingAutopay',
  'billing.json:partnerBillingSettingsTabs.payments',
  ...['title','loading','error','saved','save','offset-days','offset-rule','cap-enabled','cap-amount','cap-currency','ach-mode',
    'inherit','source.org','source.partner','source.default','option.earlier','option.later','option.false','option.true',
    'option.ach_preferred','option.ach_only','achRisk','done','status.not_requested','status.requested','status.active','status.paused',
    'status.cancelled','status.needs_attention','pending','effective','recipient','request','resend','pause','resume','turnOff','cancel',
    'processingWarning','unasked_one','unasked_other','sendNow','dismiss','select','client','statusLabel','method','selectClient','empty',
    'requestedCount_one','requestedCount_other','card','bank'].map(key => `billing.json:autopay.${key}`),
]);

const AUTOPAY_ENROLLMENT_TEMPLATE_FALLBACKS = new Set([
  'settings.json:emailTemplates.billingPayments', 'settings.json:emailTemplates.supportPortal',
  ...['autopay_request','autopay_enrolled','autopay_stopped','card_expiring']
    .map(id => `settings.json:emailTemplates.labels.${id}`),
  ...['client_name','setup_link','ach_mode_text','payment_method','schedule_text','fee_text','stopped_by',
    'open_invoices_text','expires_on','update_link'].map(key => `settings.json:emailTemplates.variables.${key}`),
]);

function namespaceDuplicateRegressions(
  english: Map<string, string>,
  translated: Map<string, string>,
  baselines: Record<string, number>,
): string[] {
  const duplicateCounts = new Map<string, number>();
  for (const [key, value] of english) {
    if (AUTOPAY_W02_ENGLISH_FALLBACKS.has(key)) continue;
    if (AUTOPAY_ENROLLMENT_TEMPLATE_FALLBACKS.has(key)) continue;
    if (translated.get(key) !== value) continue;
    const namespace = key.slice(0, key.indexOf(':'));
    duplicateCounts.set(namespace, (duplicateCounts.get(namespace) ?? 0) + 1);
  }

  return Object.entries(baselines).flatMap(([namespace, baseline]) => {
    const count = duplicateCounts.get(namespace) ?? 0;
    return count > baseline
      ? [`${namespace}: ${count} exact-English duplicates exceeds baseline ${baseline}`]
      : [];
  });
}

describe('translation coverage', () => {
  const english = readLocale('en');

  for (const locale of translatedLocales) {
    it(`${locale} preserves shared ticket channel labels`, () => {
      const translated = readLocale(locale);
      expect(translated.get('tickets.json:ticketFeed.channel.assist')).toBe('Breeze Assist');
      if (locale === 'it-IT') {
        expect(translated.get('tickets.json:ticketFeed.channel.email')).toBe('Email');
      } else if (locale !== 'fr-FR' && locale !== 'fr-CA') {
        expect(translated.get('tickets.json:ticketFeed.channel.portal')).toBe('Portal');
      }
    });

    it(`${locale} is not an English catalog copy`, () => {
      const translated = readLocale(locale);
      const duplicates = [...english].filter(
        ([key, value]) => translated.get(key) === value,
      );

      expect(
        duplicates.length / english.size,
        duplicates
          .slice(0, 25)
          .map(([key]) => key)
          .join('\n'),
      ).toBeLessThan(0.2);
    });

    it(`${locale} does not exceed reviewed namespace duplicate baselines`, () => {
      const translated = readLocale(locale);
      const baselines = namespaceDuplicateBaselines[locale];
      const namespaces = [
        ...new Set([...english.keys()].map((key) => key.slice(0, key.indexOf(':')))),
      ].sort();

      expect(Object.keys(baselines).sort()).toEqual(namespaces);
      const regressions = namespaceDuplicateRegressions(
        english,
        translated,
        baselines,
      );
      expect(regressions, regressions.join('\n')).toEqual([]);
    });
  }
});

describe('translation coverage guard helpers', () => {
  it('rejects a namespace whose exact-English duplicates exceed its baseline', () => {
    const english = new Map([
      ['settings.json:title', 'Settings'],
      ['settings.json:save', 'Save'],
    ]);
    const translated = new Map([
      ['settings.json:title', 'Settings'],
      ['settings.json:save', 'Save'],
    ]);

    expect(
      namespaceDuplicateRegressions(english, translated, {
        'settings.json': 1,
      }),
    ).toEqual(['settings.json: 2 exact-English duplicates exceeds baseline 1']);
  });
});

it('enrollment template fallbacks are finite existing keys', () => {
  const english = readLocale('en');
  for (const key of AUTOPAY_ENROLLMENT_TEMPLATE_FALLBACKS) expect(english.has(key), key).toBe(true);
  const unrelated = new Map([['settings.json:unrelated.newCopy', 'English']]);
  expect(namespaceDuplicateRegressions(unrelated, unrelated, { 'settings.json': 0 })).toHaveLength(1);
});

it('W02 fallbacks name existing exact keys and never allow an unrelated English leaf', () => {
  const english = readLocale('en');
  for (const key of AUTOPAY_W02_ENGLISH_FALLBACKS) expect(english.has(key), key).toBe(true);
  const arbitrary = new Map([['billing.json:unrelated.newCopy', 'English']]);
  expect(namespaceDuplicateRegressions(arbitrary, arbitrary, { 'billing.json': 0 })).toHaveLength(1);
});


describe('SaaS backup locale labels', () => {
  it.each(['en', ...translatedLocales])('%s includes Dropsuite setup and workload labels', (locale) => {
    const strings = readLocale(locale);
    expect(strings.get('integrations.json:backupProviders.dropsuite')).toBe('NinjaOne SaaS Backup (Dropsuite)');
    for (const key of ['resellerTokenLabel', 'authTokenLabel', 'baseUrlLabel', 'baseUrlHelp', 'dropsuiteCredentialsHelp', 'dropsuiteReentryHelp', 'workloads', 'unmappedWorkloads', 'unmappedWorkloadsSummary', 'workloadMappingHelp', 'deleteWorkloadsConfirm']) {
      expect(strings.get(`integrations.json:backupProviders.${key}`), key).toBeTruthy();
    }
    for (const key of ['saasAccounts', 'saasAccountsSubtitle', 'saas', 'workloadBackup', 'sourceProvider', 'dataSource.m365_mail', 'dataSource.gws_mail', 'dataSource.gws_drive', 'dataSource.gws_shared_drive', 'status.paused']) {
      expect(strings.get(`backup.json:backupHealth.${key}`), key).toBeTruthy();
    }
  });

  it.each(['en', ...translatedLocales])('%s includes verified-bootable labels', (locale) => {
    const strings = readLocale(locale);
    for (const key of ['dataSource.image', 'external.bootCheck', 'table.verifiedBootable', 'verifiedBootable.passed', 'verifiedBootable.failed', 'verifiedBootable.never_run', 'verifiedBootable.not_applicable']) {
      expect(strings.get(`backup.json:backupHealth.${key}`), key).toBeTruthy();
    }
  });

  it.each(['en', ...translatedLocales])('%s includes Axcient setup labels', (locale) => {
    const strings = readLocale(locale);
    expect(strings.get('integrations.json:backupProviders.axcient')).toBe('Axcient x360Recover');
    for (const key of ['namePlaceholderAxcient', 'apiKeyLabel', 'axcientCredentialsHelp', 'axcientReentryHelp']) {
      expect(strings.get(`integrations.json:backupProviders.${key}`), key).toBeTruthy();
    }
  });
});
