import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectReadable, PANE_BASES, QUEUE_BASES } from '../../testUtils/themeContrast';
import { CHIP_TONE, SEVERITY_CHIP } from './chipTones';

/*
 * Every coloured text of these pages, measured against the real theme tokens in
 * light and dark mode: chips, notices and buttons on a tint of their own hue,
 * and words in a palette colour or a bare status token on a card.
 */
const COMPONENTS = join(import.meta.dirname, '..');
const FOLDERS = ['security', 'auditBaselines', 'backup', 'webhooks'];
const FILES = [
  'automations/AutomationList.tsx',
  'scripts/ScriptList.tsx',
  'configurationPolicies/featureTabs/FeatureTabShell.tsx',
  'devices/DeviceComplianceTab.tsx',
  'devices/DeviceOverviewState.tsx',
  'devices/filesystem/CleanupRunHistory.tsx',
  'billing/shared/statusPillRoles.ts',
  'billing/AccountingSyncCard.tsx',
  'admin/AiKillSwitch.tsx',
  'admin/LlmProviderCatalog.tsx',
  'admin/PromptVariantsCard.tsx',
  'admin/TrustClassifierBanner.tsx',
  'admin/UserDevicesPage.tsx',
  'admin/WispAdminPage.tsx',
  'admin/quarantineActions.tsx',
  'admin/system/ConnectionHealthJobsCard.tsx',
  'admin/system/ConnectionsTab.tsx',
  'admin/system/DeprecationsTab.tsx',
  'admin/system/HealthTab.tsx',
  'agreements/AgreementTemplateEditor.tsx',
  'alerts/AlertDetailPage.tsx',
  'alerts/AlertDetails.tsx',
  'alerts/AlertsSummary.tsx',
  'alerts/NotificationChannelList.tsx',
  'automations/AutomationEditPage.tsx',
  'automations/conversion/ConversionPanel.tsx',
  'automations/conversion/FidelityBadge.tsx',
  'automations/conversion/SwitchDialog.tsx',
  'automations/runTriggers.tsx',
  'billing/AiUsagePricingFields.tsx',
  'billing/AutopayListPage.tsx',
  'billing/InvoiceLineDevices.tsx',
  'billing/OrgAutopayCard.tsx',
  'billing/OrgBillingProfile.tsx',
  'billing/OrgBillingSettings.tsx',
  'billing/PaymentsSettingsTab.tsx',
  'billing/quotes/QuoteStructuredBlockEditor.tsx',
  'billing/quotes/QuoteWorkspace.tsx',
  'c2c/C2CConnectionWizard.tsx',
  'c2c/C2CDashboard.tsx',
  'c2c/c2cCells.tsx',
  'catalog/PolishButton.tsx',
  'cisHardening/CisBaselinesTab.tsx',
  'cisHardening/CisComplianceRow.tsx',
  'cisHardening/CisSummaryCards.tsx',
  'configurationPolicies/featureTabs/AutomationTab.tsx',
  'configurationPolicies/featureTabs/AutomationTriggerList.tsx',
  'configurationPolicies/featureTabs/BackupDestinationSection.tsx',
  'configurationPolicies/featureTabs/BackupTab.tsx',
  'configurationPolicies/featureTabs/ComplianceTab.tsx',
  'configurationPolicies/featureTabs/DeviceLifecycleTab.tsx',
  'configurationPolicies/featureTabs/DuplicateConditionNotice.tsx',
  'configurationPolicies/featureTabs/HelperTab.tsx',
  'configurationPolicies/featureTabs/HypervMethodFields.tsx',
  'configurationPolicies/featureTabs/OneDriveHelperTab.tsx',
  'configurationPolicies/featureTabs/OneDriveLibraryPicker.tsx',
  'configurationPolicies/featureTabs/PeripheralControlTab.tsx',
  'configurationPolicies/featureTabs/RemediationScriptPicker.tsx',
  'configurationPolicies/featureTabs/RuleSetPicker.tsx',
  'configurationPolicies/featureTabs/SecurityAgentsTab.tsx',
  'configurationPolicies/featureTabs/SecurityTab.tsx',
  'configurationPolicies/featureTabs/StorageKeyRevocationCard.tsx',
  'configurationPolicies/featureTabs/SystemProtectionTab.tsx',
  'configurationPolicies/featureTabs/VendorUpdatesTab.tsx',
  'configurationPolicies/featureTabs/WakeStatusPanel.tsx',
  'configurationPolicies/featureTabs/WarrantyTab.tsx',
  'configurationPolicies/featureTabs/backupTabPrimitives.tsx',
  'contracts/AllowanceCell.tsx',
  'contracts/DeviceCoverageNotice.tsx',
  'contracts/HourBlockPanel.tsx',
  'endpointMessages/EndpointMessagesPage.tsx',
  'endpointMessages/MessagePreviewCard.tsx',
  'endpointMessages/SendMessageDialog.tsx',
  'endpointMessages/messageBadges.tsx',
  'flows/FlowDeliveriesList.tsx',
  'flows/FlowEnableDialog.tsx',
  'flows/FlowIssuesPanel.tsx',
  'flows/FlowStepList.tsx',
  'flows/FlowUsageMeter.tsx',
  'flows/FlowWebhookPanel.tsx',
  'flows/FlowWebhookSecretDialog.tsx',
  'flows/FlowsPage.tsx',
  'flows/editor/TargetSection.tsx',
  'flows/flowListActions.tsx',
  'flows/flowRecordHeader.tsx',
  'integrations/AccountingConnectionPanel.tsx',
  'integrations/BackupProviderCustomerMapping.tsx',
  'integrations/ConnectionHealthPanel.tsx',
  'integrations/StripePaymentsIntegration.tsx',
  'integrations/unifi/ApiKeysCard.tsx',
  'integrations/unifi/ConnectedSummaryCard.tsx',
  'integrations/unifi/ControllersCard.tsx',
  'integrations/unifi/RestrictedKeyNotice.tsx',
  'integrations/unifi/SyncHistoryCard.tsx',
  'integrations/unifi/TelemetryCollectorsCard.tsx',
  'monitoring/BuiltInBadge.tsx',
  'monitoring/MonitorClearsWhenFields.tsx',
  'monitoring/MonitorLifecycleFields.tsx',
  'psa/PsaAlertTicketingCard.tsx',
  'psa/PsaCompanyImport.tsx',
  'psa/PsaConnectionList.tsx',
  'psa/PsaConnectionsPage.tsx',
  'scripts/CustomFieldHelp.tsx',
  'scripts/GroupTargetPicker.tsx',
  'scripts/ScriptAiMessages.tsx',
  'scripts/ScriptBundleImport.tsx',
  'scripts/ScriptForm.tsx',
  'scripts/ScriptProposalParts.tsx',
  'scripts/ScriptsPage.tsx',
  'sensitiveData/DashboardTab.tsx',
  'settings/AiBudgetThresholdsInput.tsx',
  'settings/AiUsagePage.tsx',
  'settings/ApproverDevicesSection.tsx',
  'settings/FlowLimitsSettings.tsx',
  'settings/LoginBrandingCard.tsx',
  'settings/MFASettings.tsx',
  'settings/OrgAiBudgetSettings.tsx',
  'settings/OrgAuditRetentionSettings.tsx',
  'settings/OrgBrandingEditor.tsx',
  'settings/OrgEventLogSettings.tsx',
  'settings/OrgMlFeaturesCard.tsx',
  'settings/OrgPortalPreviewPanel.tsx',
  'settings/OrgSecuritySettings.tsx',
  'settings/PlanAndFeaturesPage.tsx',
  'settings/SsoCallbackAddressPanel.tsx',
  'settings/SsoProviderForm.tsx',
  'settings/SsoProviderList.tsx',
  'settings/SsoProvidersPage.tsx',
  'settings/ThemingSettings.tsx',
  'settings/TicketRoutingTab.tsx',
  'settings/WispMemoryPage.tsx',
  'settings/WispPartnerSettingsCard.tsx',
  'settings/aiAgents/CapabilityPicker.tsx',
  'settings/aiAgents/OperationRow.tsx',
  'settings/aiAgents/steps/PurposeStep.tsx',
  'settings/aiModels/FallbackListEditor.tsx',
  'settings/aiModels/OfferingToolsSection.tsx',
  'settings/orgDomains/DomainVerificationPanel.tsx',
  'settings/orgDomains/OrgDomainsTab.tsx',
  'settings/partnerSettings/AutosaveSwitch.tsx',
  'settings/portalAccess/DirectoryDeprovisioningPanel.tsx',
  'settings/portalAccess/EntraTenantPanel.tsx',
  'settings/portalAccess/PasswordFallbackNotice.tsx',
  'settings/portalAccess/PortalAccessPolicyForm.tsx',
  'settings/portalAccess/PortalAccessRequestsList.tsx',
  'settings/portalAccess/PortalUserIdentityControls.tsx',
  'settings/portalAccess/ScimProvisioningPanel.tsx',
  'settings/portalAccess/SsoOnlyConfirmDialog.tsx',
  'settings/portalAccess/StrandedAccountsList.tsx',
  'settings/sendingDomains/DomainStatusPanel.tsx',
  'software/PackageManagerPicker.tsx',
  'software/SoftwarePolicyList.tsx',
  'software/fleetDeployment/FleetDeploymentOutcome.tsx',
  'software/fleetDeployment/FleetDeploymentReview.tsx',
  'trustCenter/TrustStatusCard.tsx',
  'trustCenter/trustInheritance.tsx',
  'vulnerabilities/CreateVulnTicketModal.tsx',
  'vulnerabilities/KevBadge.tsx',
  'vulnerabilities/SeverityBadge.tsx',
  'vulnerabilities/VulnEmptyState.tsx',
];

/** Text on a surface that is the same in both themes, not on the page or a card. */
const OWN_SURFACE = new Set([
  'scripts/ScriptForm.tsx: text-sm text-red-400', // the black code editor while it loads
  'settings/LoginBrandingCard.tsx: text-base font-semibold text-gray-900', // the white sheet of the customer's login page
]);

const files = [
  ...FOLDERS.flatMap((folder) =>
    readdirSync(join(COMPONENTS, folder), { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('.test.'))
      .map((file) => join(folder, file))),
  ...FILES,
];

const HUE = '(?:success|warning|destructive|primary|info|[a-z]+-\\d00)';
const TINT = new RegExp(`(?:^|\\s)bg-(?:${HUE}/\\d+|[a-z]+-(?:50|100))(?:\\s|$)`);
const INK = new RegExp(`(?:^|\\s)text-${HUE}(?:-ink)?(?:\\s|$)`);
const PALETTE_TEXT = /(?:^|\s)text-(?:[a-z]+-\d00|success|warning)(?:\s|$)/;
/** An icon is measured by the 3:1 rule for graphics, not here. */
const ICON = /(?:^|\s)h-\d(?:\.5)? w-\d/;

/** Every string of a source text, and the strings inside a template's `${…}`. */
const strings = (text: string): string[] =>
  [...text.matchAll(/(["'`])((?:(?!\1)[^\n])*)\1/g)]
    .flatMap((match) => [match[2]!, ...(match[1] === '`' ? strings(match[2]!) : [])]);

const coloured = files.flatMap((file) =>
  strings(readFileSync(join(COMPONENTS, file), 'utf8'))
    .filter((classes) => INK.test(classes) && (TINT.test(classes) || (PALETTE_TEXT.test(classes) && !ICON.test(classes))))
    .filter((classes) => !OWN_SURFACE.has(`${file}: ${classes}`))
    .map((classes): [string, string] => [file, classes]));

describe('chip tones clear 4.5:1 in both themes, also in a hovered or selected row', () => {
  it.each(Object.entries(CHIP_TONE))('%s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
  it.each(Object.entries(SEVERITY_CHIP))('severity %s', (name, classes) => expectReadable(name, classes, [], QUEUE_BASES));
});

describe('coloured text of the listed pages clears 4.5:1 in both themes', () => {
  it('finds the pages', () => expect(files.length).toBeGreaterThan(80));
  it.each([...new Map(coloured.map((entry) => [entry.join(), entry])).values()])('%s: %s', (file, classes) =>
    expectReadable(file, classes, [], PANE_BASES));
});
