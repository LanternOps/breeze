// The pages whose settings hold for a whole organization. The server refuses changing them to a
// person who is limited to some sites, so each page says so and does not offer what is refused.
// A page that gets such a setting belongs in this table.
import '@/lib/i18n';
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rowAction, rowOffers, tableRow } from '@/__tests__/listRowKit';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('@/lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/alerts/AlertsTabStrip', () => ({ default: () => null }));

import AiAgentsPage from '@/components/settings/AiAgentsPage';
import AiForOfficePage from '@/components/clientAi/AiForOfficePage';
import ConfigurationPoliciesPage from '@/components/configurationPolicies/ConfigurationPoliciesPage';
import CustomFieldsPage from '@/components/settings/CustomFieldsPage';
import DeliveryPage from '@/components/alerts/DeliveryPage';
import DetectionRulesPage from '@/components/security/detectionRules/DetectionRulesPage';
import DnsSecurityPage from '@/components/dnsSecurity/DnsSecurityPage';
import GoogleWorkspaceIntegration from '@/components/integrations/GoogleWorkspaceIntegration';
import M365TenantSection from '@/components/integrations/M365TenantSection';
import OrgAiDataPolicyCard from '@/components/settings/OrgAiDataPolicyCard';
import PamRulesTab from '@/components/pam/PamRulesTab';
import PamSignerGroupsTab from '@/components/pam/PamSignerGroupsTab';
import PeripheralPage from '@/components/peripherals/PeripheralPage';
import PermissionFieldset, { useMayChange } from '@/components/settings/PermissionFieldset';
import ScriptAuthoringPage from '@/components/settings/ScriptAuthoringPage';
import { useAuthStore } from '@/stores/auth';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { useOrgStore } from '@/stores/orgStore';

const ORG = 'org-1';
const POLICY = '55555555-5555-4555-8555-555555555555';
const AT = '2026-03-01T12:00:00.000Z';
const peripheralPolicy = { id: POLICY, orgId: ORG, name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true, exceptions: [], targetType: 'organization', targetIds: {} };
const ruleSet = {
  id: 'set-1', orgId: ORG, partnerId: null, name: 'Own rules', description: null, source: 'custom', isBuiltin: false, enabled: true, autoQuarantine: false,
  currentVersion: 1, publishedVersion: 1, publishedSha256: null, publishedAt: AT, publishedEngine: null, stale: false, ruleCount: 1, createdAt: AT, updatedAt: AT,
};
const yaraRule = { id: 'rule-1', name: 'Dropper', source: 'rule Dropper {}', severity: 'high', tags: [], enabled: true, compileError: null, createdAt: AT, updatedAt: AT };

const agent = {
  id: 'a1', kind: 'patch', name: 'Night patcher', enabled: true, mode: 'shadow', orgId: ORG, partnerId: null, ownerScope: 'organization', allOrgs: false,
  supportedModes: ['off', 'shadow'], disabledAt: null, triggers: { respectMaintenanceWindows: true }, recipients: { userIds: [], roleIds: [] },
  openCircuits: [{ orgId: ORG, orgName: 'Northwind', openedAt: AT, openedReason: 'Three failures' }],
};
const graduation = (opKey: string, state: string) => ({
  opKey, namespace: 'policy_key', state, blockedReason: null, promotedAt: state === 'promoted' ? AT : null, demotedAt: null, demoteReason: null,
  window: { executed: 41, verified: 22, sweepVerified: 11, sweepExecuted: 14, failed: 3, recurred: 7, firstVerifiedAt: AT },
});
const scriptPolicy = {
  proposingEnabled: true, unattendedEnabled: true, maxUnattendedRiskTier: 'low', unattendedAllowedClasses: ['temp_files'], maxUnattendedPerHour: 5,
  protectedResources: { services: ['spooler'], paths: [], registryKeys: [], deviceTags: [] }, unattendedEnabledAt: AT,
};
const aiData = {
  deviceFileReadLevel: 'no_user_profiles', toolOutputRetentionDays: 90, transcriptRetentionDays: 365,
  source: { deviceFileReadLevel: 'partner', toolOutputRetentionDays: 'default', transcriptRetentionDays: 'partner' },
};
const grants = (list: [string, string][]) => list.map(([appRoleId, value]) => ({ resourceApplicationId: '00000003-0000-0000-c000-000000000000', appRoleId, value }));
const READ_GRANTS = grants([
  ['9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30', 'Application.Read.All'], ['b0afded3-3588-46d8-8b3d-9842eff778da', 'AuditLog.Read.All'],
  ['5e1e9171-754d-478c-812c-f1755a9a4c2d', 'AuditLogsQuery.Read.All'], ['7438b122-aefc-4978-80ed-43db9fcc7715', 'Device.Read.All'],
  ['dc377aa6-52d8-4e23-b271-2a7ae04cedf3', 'DeviceManagementConfiguration.Read.All'], ['2f51be20-0bb4-4fed-bf7b-db946066c75e', 'DeviceManagementManagedDevices.Read.All'],
  ['5b567255-7703-4780-807c-7be8301ae99b', 'Group.Read.All'], ['498476ce-e0fe-48b0-b801-37ba7e2685c6', 'Organization.Read.All'],
  ['246dd0d5-5bd0-4def-940b-0421030a5b68', 'Policy.Read.All'], ['483bed4a-2ad3-4361-a73b-c83ccdbdc53c', 'RoleManagement.Read.Directory'],
  ['bf394140-e372-4bf9-a898-299cfc7564e5', 'SecurityEvents.Read.All'], ['332a536c-c7ef-4017-ab91-336970924f0d', 'Sites.Read.All'],
  ['df021288-bdef-4463-88db-98f22de89214', 'User.Read.All'],
]);
const ACTIONS_GRANTS = grants([
  ['741f803b-c850-494e-b5df-cde7c675a1ca', 'User.ReadWrite.All'], ['cc117bb9-00cf-4eb8-b580-ea2a878fe8f7', 'User-PasswordProfile.ReadWrite.All'],
  ['77f3a031-c388-4f99-b373-dc68676a979e', 'User.RevokeSessions.All'], ['dbaae8cf-10b5-4b86-a4a1-f871c94c6695', 'GroupMember.ReadWrite.All'],
  ['5b07b0dd-2377-4e44-a38d-703f09a0dc3c', 'DeviceManagementManagedDevices.PrivilegedOperations.All'], ['6931bccd-447a-43d1-b442-00a195474933', 'MailboxSettings.ReadWrite'],
  ['498476ce-e0fe-48b0-b801-37ba7e2685c6', 'Organization.Read.All'],
]);
/** A Microsoft 365 profile as the server sends it, connected to a tenant or not yet. */
const consent = (id: string, displayName: string, requiredGrants: object[], connected: boolean, onboardingEnabled = true) => ({
  profile: { id, displayName, manifestVersion: 3, requiredGrants }, onboardingEnabled,
  connection: connected ? {
    id: '33333333-3333-4333-8333-333333333333', tenantId: '44444444-4444-4444-8444-444444444444', clientId: '55555555-5555-4555-8555-555555555555',
    displayName: 'Northwind Traders', status: 'active', grantHealth: 'active', manifestVersion: 3, currentManifestVersion: 3, observedGrants: requiredGrants,
    missingGrants: [], unexpectedGrants: [], grantsVerifiedAt: AT, lastVerifiedAt: AT, lastErrorCode: null,
  } : null,
});
const readProfile = (connected: boolean, onboarding = true) => ({
  ...consent('customer-graph-read', 'Customer Graph Read', READ_GRANTS, connected, onboarding), syncEnabled: connected,
  sync: connected ? { lastSuccessAt: AT, users: 128, devices: 96, domains: [] } : null,
});
const actionsProfile = (connected: boolean, onboarding = true) => consent('customer-graph-actions', 'Customer Graph Actions', ACTIONS_GRANTS, connected, onboarding);

/** The same connection after Breeze asks for more permissions than the tenant has granted. */
const stale = <T extends ReturnType<typeof consent>>(profile: T): T => ({
  ...profile, connection: { ...profile.connection, grantHealth: 'manifest-stale', manifestVersion: 2, lastErrorCode: 'manifest_stale' },
});

/** The card as the settings of an organization show it: locked there without the permission. */
function AiDataPolicy() {
  return <PermissionFieldset allowed={useMayChange('ai_agents', 'write')}><OrgAiDataPolicyCard orgId={ORG} /></PermissionFieldset>;
}

/** What the server answers to a read, by the start of its address; the longest one counts. */
const ANSWERS: Record<string, unknown> = {
  '/peripherals/policies': { data: [peripheralPolicy], pagination: { total: 1 } },
  [`/peripherals/policies/${POLICY}`]: { data: peripheralPolicy },
  '/peripherals/devices/': { data: [{ id: POLICY, name: 'Block sticks', source: 'organization', deviceClass: 'storage', action: 'block' }] },
  '/peripherals/activity': {
    data: [{
      id: 'e1', orgId: ORG, eventType: 'blocked', peripheralType: 'usb', vendor: 'Kingston', product: 'Stick', serialNumber: 'SN-7',
      deviceId: '44444444-4444-4444-8444-444444444444', deviceName: 'WS-1', policyId: POLICY, policyName: 'Block sticks', occurredAt: AT,
    }],
    pagination: { total: 1 },
  },
  '/security/yara/rule-sets': { data: [ruleSet] },
  '/security/yara/rule-sets/set-1': { data: { ...ruleSet, rules: [yaraRule] } },
  '/dns-security/integrations': { data: [{ id: 'int-1', orgId: ORG, name: 'Main Umbrella', provider: 'umbrella', isActive: true, lastSync: null, lastSyncStatus: null, lastSyncError: null, totalEventsProcessed: 1 }] },
  '/dns-security/policies': { data: [{
    id: 'pol-1', orgId: ORG, integrationId: 'int-1', integrationName: 'Main Umbrella', provider: 'umbrella', name: 'Block list', description: null, type: 'blocklist',
    domains: [{ domain: 'bad.example' }], categories: null, isActive: true, syncStatus: 'synced', lastSynced: null,
  }] },
  '/dns-security/events': {
    data: [{
      id: 'evt-1', orgId: ORG, timestamp: AT, domain: 'bad.example', action: 'blocked', category: null, threatType: null,
      deviceId: null, deviceHostname: null, sourceHostname: 'desk', sourceIp: null, integrationId: 'int-1',
    }],
    pagination: { total: 1, nextCursor: null },
  },
  '/alerts/delivery/rails?rail=channels': { data: [{ id: 'ch-1', orgId: ORG, name: 'Ops mail', type: 'email', enabled: true, config: { recipients: ['a@example.com'] }, createdAt: '', updatedAt: '' }], inherited: [] },
  '/alerts/delivery/rails?rail=routing': { data: [
    { id: 'r-1', orgId: ORG, partnerId: null, name: 'Night shift', priority: 5, enabled: true, isDefault: false, conditions: { siteIds: ['s-1'] }, channelIds: ['ch-1'], escalationPolicyId: 'ep-1' },
    { id: 'r-0', orgId: ORG, partnerId: null, name: 'Default', priority: 100, enabled: true, isDefault: true, conditions: {}, channelIds: ['ch-1'], escalationPolicyId: null },
  ] },
  '/alerts/delivery/rails?rail=escalation': { data: [{ id: 'ep-1', orgId: ORG, partnerId: null, name: 'On-call', steps: [{ delayMinutes: 5, channelIds: ['ch-1'], userIds: [] }] }] },
  '/alerts/channels/ch-1/routing-impact': { data: { emptied: [], reduced: [] } },
  '/orgs/sites': { data: [{ id: 's-1', name: 'Head office' }] },
  '/custom-fields': { data: [{ id: 'f1', orgId: ORG, name: 'Rack', fieldKey: 'rack', type: 'text', required: false, scriptWrite: false, defaultValue: null, deviceTypes: null, options: null, createdAt: AT, updatedAt: AT }] },
  '/client-ai/admin/orgs': { data: [{ orgId: ORG, orgName: 'Northwind', mapped: true, entraTenantId: 'tenant', suggestedEntraTenantId: null, consentStatus: 'granted', policyEnabled: true, currentMonthCostCents: 0, currentMonthMessages: 0 }] },
  '/client-ai/admin/orgs/org-1/policy': { orgName: 'Northwind', policy: {
    orgId: ORG, enabled: true, userAccess: 'all', selectedUserIds: [], allowedProviders: [], writeMode: 'readwrite',
    dlpConfig: { customRules: [{ id: 'c1', name: 'Badge', pattern: 'B-\\d+', action: 'redact' }] }, dailyBudgetCents: null, monthlyBudgetCents: null,
    perUserMessagesPerMinute: 10, orgMessagesPerHour: 500, retentionDays: null, branding: {},
  } },
  '/client-ai/admin/templates': { data: [{ id: 't1', orgId: ORG, partnerId: null, orgName: 'Northwind', name: 'Month end', description: null, promptBody: 'x', category: null, hosts: null, createdAt: AT, updatedAt: AT }] },
  '/pam/signer-groups': { signerGroups: [{ id: 'g1', orgId: ORG, name: 'Vendors', description: null, signers: ['Acme'], createdAt: AT, updatedAt: AT }] },
  '/pam/rules': { rules: [] },
  '/pam/config': { config: { defaultUnmatchedVerdict: 'require_approval' } },
  '/ai/agents': { data: [agent, { ...agent, id: 'a2', kind: 'helpdesk', name: 'Old helper', enabled: false, disabledAt: AT, openCircuits: [] }], partnerBaselineKinds: [] },
  '/ai/agents/policy-decidable-keys': { data: [] },
  '/ai/agents/schedules': { data: [] },
  '/ai/agents/graduation': {
    version: 1, agentId: 'a1', ownerScope: 'organization', rows: [graduation('devices:restart', 'eligible'), graduation('services:restart', 'promoted')],
    actOpReliability: [], promoteThreshold: 20, policyDecideEnabled: true,
  },
  '/ai/script-policy': {
    policy: scriptPolicy, effective: { ...scriptPolicy, unattendedAllowedClasses: ['temp_files', 'printing'], maxUnattendedPerHour: 10 }, partnerCeilingPresent: true,
    laneState: { state: 'open', consecutiveFailedVerifications: 3, openedAt: AT, openedReason: 'Three failures', resetAt: null },
  },
  '/partner/ai/script-policy': { policy: null, canManage: false },
  '/ai/data-policy': { policy: { deviceFileReadLevel: null, toolOutputRetentionDays: 30, transcriptRetentionDays: null }, effective: aiData, ceiling: aiData },
  '/google/connection': { connected: true, customerDomain: 'northwind.example', adminEmail: 'admin@northwind.example', serviceAccountEmail: 'sa@northwind.example', status: 'active', lastVerifiedAt: AT },
  '/m365/connection': { connected: true, tenantId: '44444444-4444-4444-8444-444444444444', clientId: 'app-1', displayName: 'Northwind Direct', status: 'active', lastVerifiedAt: AT },
  '/m365/connections': readProfile(true),
  '/m365/customer-graph-actions/connections': actionsProfile(true),
  '/configuration-policies': { data: [{ id: 'cp-1', name: 'Standard desktops', status: 'active', orgId: ORG, orgName: 'Northwind', featureLinks: [] }], pagination: { page: 1, limit: 25, total: 1 } },
};

/** Whether the page offers it: a control that is there and not disabled, or an entry of a row's menu. */
type Offer = [what: string, offered: () => boolean | Promise<boolean>];
const usable = (found: HTMLElement[]) => found.some((el) => !el.matches(':disabled'));
const control = (testId: string): Offer => [testId, () => usable(screen.queryAllByTestId(testId))];
const button = (name: string): Offer => [name, () => usable(screen.queryAllByRole('button', { name }))];
const row = (text: string, action: string): Offer => [`${action} on ${text}`, async () => rowOffers(await tableRow(text)).includes(action)];
const shown = (what: string, testId: string): Offer => [what, () => screen.queryByTestId(testId) !== null];

interface PageCase {
  page: string;
  draw: ReactElement;
  hash: string;
  /** In sight once the page has its data. */
  ready: string;
  notice: string;
  /** What the server refuses for the limit. */
  refused: Offer[];
  /** What the server allows all the same. */
  kept: Offer[];
  /** What takes the place of a refused form: the same one, to read. */
  limitedOnly?: Offer[];
  /** What the server answers on this page in place of the usual. */
  answers?: Record<string, unknown>;
}

const PAGES: PageCase[] = [
  {
    page: 'peripherals: policies', draw: <PeripheralPage />, hash: '#policies', ready: 'Block sticks', notice: 'Peripheral policies hold',
    refused: [control('peripheral-policies-create'), row('Block sticks', 'Switch off')], kept: [button('Refresh')],
  },
  {
    page: 'peripherals: a policy opened by a link', draw: <PeripheralPage />, hash: `#policies&policy=${POLICY}`, ready: 'Exceptions', notice: 'Peripheral policies hold',
    refused: [shown('the form', 'peripheral-policy-form')], kept: [],
  },
  {
    page: 'peripherals: activity', draw: <PeripheralPage />, hash: '#activity', ready: 'Kingston', notice: 'Peripheral policies hold',
    refused: [button('Allow Stick')], kept: [button('Refresh')],
  },
  {
    page: 'detection rules', draw: <DetectionRulesPage />, hash: '', ready: 'Own rules', notice: 'Rule sets hold',
    refused: [control('rule-set-new')], kept: [],
  },
  {
    page: 'detection rules: a rule set', draw: <DetectionRulesPage />, hash: '#set-1', ready: 'Dropper', notice: 'Rule sets hold',
    refused: ['rule-set-edit-details', 'rule-set-toggle-enabled', 'rule-set-toggle-auto-quarantine', 'rule-set-delete', 'rule-add', 'rule-edit-rule-1', 'rule-delete-rule-1', 'rule-set-tab-import'].map(control),
    kept: ['rule-view-rule-1', 'rule-set-sweep-now', 'rule-set-tab-test'].map(control),
  },
  {
    page: 'DNS security: integrations', draw: <DnsSecurityPage />, hash: '#integrations', ready: 'Main Umbrella', notice: 'DNS integrations, policies and domain rules hold',
    refused: [button('Add integration'), button('Stored data: Main Umbrella'), button('Delete integration: Main Umbrella')], kept: [button('Sync now: Main Umbrella')],
  },
  {
    page: 'DNS security: policies', draw: <DnsSecurityPage />, hash: '#policies&policy=pol-1', ready: 'bad.example', notice: 'DNS integrations, policies and domain rules hold',
    refused: [button('New policy'), button('Remove bad.example'), ['domains to add', () => screen.queryAllByLabelText(/^Add domains/).length > 0]], kept: [],
  },
  {
    page: 'DNS security: events', draw: <DnsSecurityPage />, hash: '#events', ready: 'bad.example', notice: 'DNS integrations, policies and domain rules hold',
    refused: [control('dns-event-rule-evt-1')], kept: [button('Refresh')],
  },
  {
    page: 'alert delivery', draw: <DeliveryPage />, hash: '', ready: 'Night shift', notice: 'Channels and escalation policies hold',
    refused: [
      control('delivery-new-channel'), button('Test: Ops mail'), button('Edit: Ops mail'), button('Delete: Ops mail'), control('routing-default-edit'), control('routing-default-use-partner'),
      control('escalation-new'), control('escalation-row-edit'), control('escalation-row-delete'),
      ['a link to the form of the channel', () => screen.queryAllByRole('link', { name: 'Ops mail' }).length > 0],
      ['a test without a site', () => within(screen.getByTestId('delivery-preview-site')).queryByRole('option', { name: 'No site' }) !== null],
    ],
    kept: [
      ...['routing-add-rule', 'routing-row-edit', 'routing-row-delete'].map(control),
      ['a link to the form of the escalation policy', () => screen.queryAllByRole('link', { name: 'On-call' }).length > 0],
    ],
    limitedOnly: [control('escalation-row-view')],
  },
  {
    page: 'alert delivery: a channel opened by a link', draw: <DeliveryPage />, hash: '#channel=ch-1', ready: 'Night shift', notice: 'Channels and escalation policies hold',
    refused: [shown('the form', 'channel-drawer')], kept: [],
  },
  {
    page: 'alert delivery: an escalation policy opened by a link', draw: <DeliveryPage />, hash: '#escalation=ep-1', ready: 'Night shift', notice: 'Channels and escalation policies hold',
    refused: ['escalation-step-0-repeat', 'escalation-step-0-channel-ch-1', 'escalation-add-step', 'escalation-policy-drawer-save'].map(control),
    kept: [shown('the form', 'escalation-policy-drawer')],
  },
  {
    page: 'custom fields', draw: <CustomFieldsPage />, hash: '', ready: 'Rack', notice: 'Custom fields hold',
    refused: [control('custom-field-add'), row('Rack', 'Edit'), row('Rack', 'Delete')], kept: [control('custom-field-import-rmm')],
  },
  {
    page: 'AI for Office: organizations', draw: <AiForOfficePage />, hash: '#orgs', ready: 'Northwind', notice: 'The AI for Office settings hold',
    refused: [row('Northwind', 'Unmap'), row('Northwind', 'Edit policy')], kept: [row('Northwind', 'Manage')], limitedOnly: [row('Northwind', 'View policy')],
  },
  {
    page: 'AI for Office: the policy', draw: <AiForOfficePage />, hash: '#policy/org-1', ready: 'Policy for Northwind', notice: 'The AI for Office settings hold',
    refused: [
      'save', 'enabled', 'writemode', 'writeapproval', 'useraccess', 'daily-budget', 'monthly-budget', 'per-user-rate', 'org-rate', 'retention', 'brand-name', 'brand-logo',
      'dlp-ssn', 'dlp-add-rule', 'dlp-rule-name-0', 'dlp-rule-pattern-0', 'dlp-rule-action-0', 'dlp-rule-remove-0',
    ].map((id) => control(`ai-office-policy-${id}`)),
    kept: ['back', 'dlp-sample'].map((id) => control(`ai-office-policy-${id}`)),
  },
  {
    page: 'AI for Office: templates', draw: <AiForOfficePage />, hash: '#templates', ready: 'Month end', notice: 'Prompt templates hold',
    refused: [control('ai-office-template-create'), row('Month end', 'Edit'), row('Month end', 'Delete')], kept: [control('ai-office-template-name-t1')],
    limitedOnly: [row('Month end', 'View')],
  },
  {
    page: 'AI for Office: a template opened by a link', draw: <AiForOfficePage />, hash: '#templates&template=t1', ready: 'Month end', notice: 'Prompt templates hold',
    refused: ['host-excel', 'save'].map((id) => control(`ai-office-template-${id}`)), kept: [shown('the text', 'ai-office-template-body')],
  },
  {
    page: 'PAM: signer groups', draw: <PamSignerGroupsTab />, hash: '', ready: 'Vendors', notice: 'Signer groups hold',
    refused: ['pam-add-signer-group-btn', 'pam-signer-group-edit-g1', 'pam-signer-group-delete-g1'].map(control), kept: [],
  },
  {
    page: 'PAM: the default verdict', draw: <PamRulesTab />, hash: '', ready: 'Default verdict', notice: 'The default verdict holds',
    refused: [control('pam-default-unmatched-verdict')], kept: [control('pam-add-rule-btn')],
  },
  {
    page: 'AI agents', draw: <AiAgentsPage />, hash: '', ready: 'Night patcher', notice: 'AI agents hold',
    refused: [control('ai-agent-create-button'), button('Edit'), control('ai-agent-reenable-a2'), control(`ai-agent-circuit-reset-a1-${ORG}`)],
    kept: [control('ai-agent-edit-a1'), control('ai-agent-runs-link-a1'), control('ai-agent-run-now-a1')],
    limitedOnly: [button('View')],
  },
  {
    page: 'AI agents: an agent opened by a link', draw: <AiAgentsPage />, hash: '#agent=a1', ready: 'devices:restart', notice: 'AI agents hold',
    refused: ['ai-agent-name', 'ai-agent-enabled', 'ai-agent-instructions', 'ai-agent-save', 'ai-agent-disable', 'ai-agent-graduation-promote-devices:restart'].map(control),
    kept: [
      shown('the agent', 'ai-agent-editor'), control('ai-agent-editor-drawer-close'), control('ai-agent-graduation-revoke-services:restart'),
      ['the reason, where the agent is read', () => notices().every((notice) => screen.queryByTestId('ai-agent-editor-drawer')?.contains(notice))],
    ],
  },
  {
    page: 'AI agents: none yet', draw: <AiAgentsPage />, hash: '', ready: 'No agents yet', notice: 'AI agents hold', answers: { '/ai/agents': { data: [], partnerBaselineKinds: [] } },
    refused: [control('ai-agents-empty-create')], kept: [],
  },
  {
    page: 'AI agents: all disabled', draw: <AiAgentsPage />, hash: '', ready: 'All agents are disabled', notice: 'AI agents hold',
    answers: { '/ai/agents': { data: [{ ...agent, disabledAt: AT, openCircuits: [] }], partnerBaselineKinds: [] } },
    refused: ['ai-agents-all-disabled-reenable', 'ai-agents-all-disabled-create', 'ai-agent-reenable-a1'].map(control), kept: [],
  },
  {
    page: 'script authoring', draw: <ScriptAuthoringPage />, hash: '', ready: 'This organization', notice: 'The script authoring settings hold',
    refused: ['script-authoring-save', 'script-unattended-enabled', 'script-max-risk-tier', 'script-class-temp_files', 'script-max-per-hour', 'script-protected-services'].map(control),
    kept: [control('script-lane-reset')],
  },
  {
    page: 'AI data and privacy', draw: <AiDataPolicy />, hash: '', ready: 'AI data & privacy', notice: 'The settings for AI data and privacy hold',
    refused: ['level-off', 'level-no_user_profiles', 'retention', 'transcript-retention'].map((id) => control(`org-ai-data-policy-${id}`)),
    kept: [control('org-ai-data-policy-transcript-client-link')],
  },
  {
    page: 'Google Workspace', draw: <GoogleWorkspaceIntegration />, hash: '', ready: 'sa@northwind.example', notice: 'The Google Workspace connection holds',
    refused: [button('Update connection'), button('Disconnect')], kept: [['the domain', () => screen.queryAllByText('northwind.example').length > 0]],
  },
  {
    page: 'Google Workspace: not connected', draw: <GoogleWorkspaceIntegration />, hash: '', ready: 'Not connected', notice: 'The Google Workspace connection holds',
    answers: { '/google/connection': { connected: false } },
    refused: [['the form', () => usable(screen.queryAllByRole('textbox'))]], kept: [],
  },
  {
    page: 'Microsoft 365', draw: <M365TenantSection />, hash: '', ready: '128', notice: 'The Microsoft 365 connection holds',
    refused: [button('Re-consent'), button('Retest'), button('Sync now'), button('Disconnect from Breeze'), button('Update connection'), button('Disconnect')],
    kept: [control('m365-copy-tenant-id'), shown('the state of the sync', 'm365-sync-summary'), ['the older connection', () => screen.queryAllByText('Northwind Direct').length > 0]],
  },
  {
    page: 'Microsoft 365: not connected', draw: <M365TenantSection />, hash: '', ready: 'Read-only access granted by a customer administrator', notice: 'The Microsoft 365 connection holds',
    answers: { '/m365/connection': { connected: false }, '/m365/connections': readProfile(false), '/m365/customer-graph-actions/connections': actionsProfile(false) },
    refused: [button('Connect tenant'), button('Grant admin actions…')], kept: [control('m365-legacy-disclosure')],
  },
  {
    page: 'Microsoft 365: new permissions wait for approval', draw: <M365TenantSection />, hash: '', ready: '128', notice: 'The Microsoft 365 connection holds',
    answers: { '/m365/connections': stale(readProfile(true)), '/m365/customer-graph-actions/connections': stale(actionsProfile(true)) },
    refused: [control('m365-read-approve-new-permissions'), button('Review and approve new permissions')],
    kept: [shown('that they are missing', 'm365-read-manifest-stale-banner'), shown('what is new', 'm365-actions-upgrade-notice')],
  },
  {
    page: 'Microsoft 365: a tenant to confirm', draw: <M365TenantSection readCallbackResult="confirm-tenant" actionsCallbackResult="confirm-tenant" />, hash: '',
    ready: 'Read-only access granted by a customer administrator', notice: 'The Microsoft 365 connection holds',
    answers: Object.fromEntries(['/m365/connections/customer-graph-read/consent/pending', '/m365/customer-graph-actions/connections/consent/pending']
      .map((url) => [url, { tenantId: '44444444-4444-4444-8444-444444444444', administratorUsername: 'tech@msp.example', expiresAt: AT }])),
    refused: ['read', 'actions'].flatMap((step) => ['Continue to Microsoft consent', 'Cancel, wrong tenant'].map((name): Offer => [`${step}: ${name}`, () => {
      const panel = screen.queryByTestId(`m365-${step}-confirm-tenant`);
      return panel !== null && usable(within(panel).queryAllByRole('button', { name }));
    }])),
    kept: [],
  },
  {
    page: 'Microsoft 365: only the older connection', draw: <M365TenantSection />, hash: '', ready: 'Northwind Direct', notice: 'The Microsoft 365 connection holds',
    answers: { '/m365/connections': readProfile(false, false), '/m365/customer-graph-actions/connections': actionsProfile(false, false) },
    refused: [button('Update connection'), button('Disconnect')], kept: [shown('that there is no consent here', 'm365-consent-unavailable')],
  },
  {
    page: 'configuration policies', draw: <ConfigurationPoliciesPage />, hash: '', ready: 'Standard desktops', notice: 'Configuration policies reach beyond them',
    refused: [
      control('config-policy-edit-button'), control('config-policy-copy-button'), control('config-policy-delete-button'), control('config-policy-row-more'),
      ['a new policy', () => screen.queryAllByRole('link', { name: 'New Policy' }).length > 0],
    ],
    kept: [control('config-policy-search')],
  },
];

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let me: () => Promise<Response>;
let ofThisPage: Record<string, unknown> = {};
const EVERYTHING = [{ resource: '*', action: '*' }];
const signIn = (permissions: unknown[] = EVERYTHING) => useAuthStore.setState({
  user: { id: 'u1', permissions, canManagePartnerWide: false } as never,
  tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization', orgId: ORG }))}.x` } as never,
  preferencesUnread: false,
});

async function open({ draw, hash, ready, answers = {} }: PageCase) {
  ofThisPage = answers;
  window.history.replaceState(null, '', `/page${hash}`);
  render(draw);
  await waitFor(() => expect(document.body).toHaveTextContent(ready), { timeout: 5000 });
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/users/me'));
  // Rows that came with a later answer than the first text.
  await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
}
async function offeredOf(offers: Offer[]) {
  const names: string[] = [];
  for (const [what, offered] of offers) if (await offered()) names.push(what);
  return names;
}
const names = (offers: Offer[]) => offers.map(([what]) => what);
/** The notices in sight: a part of the page that is folded away says nothing. */
const notices = () => screen.queryAllByTestId(/^(site-limit-notice|config-policies-site-limited)$/).filter((el) => el.closest('[hidden]') === null);

let limited = false;
const limitedPerson = async () => { limited = true; return reply({ siteRestricted: true }); };

beforeEach(() => {
  limited = false;
  window.localStorage.clear();
  runLogoutHooks();
  signIn();
  useOrgStore.setState({ currentOrgId: ORG, allOrgs: false, organizationsLoaded: true, error: null, organizations: [{ id: ORG, name: 'Northwind' }] } as never);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    if (url === '/users/me') return me();
    // The server keeps the rule for everything else from a person limited to some sites.
    if (url.startsWith('/alerts/delivery/rails?rail=routing') && limited) return reply({ ...ANSWERS['/alerts/delivery/rails?rail=routing'] as object, data: (ANSWERS['/alerts/delivery/rails?rail=routing'] as { data: { isDefault: boolean }[] }).data.filter((rule) => !rule.isDefault) });
    const answers = { ...ANSWERS, ...ofThisPage };
    const key = Object.keys(answers).filter((start) => url.startsWith(start)).sort((a, b) => b.length - a.length)[0];
    return reply(key ? answers[key] : { data: [] });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // A row of tabs that has room for all of them.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe.each(PAGES)('$page', (page) => {
  it('a person limited to some sites is told so once, and is offered what the server allows and nothing that it refuses', async () => {
    me = limitedPerson; limited = true;
    await open(page);
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(notices()[0]).toHaveTextContent(page.notice);
    const kept = [...page.kept, ...page.limitedOnly ?? []];
    await waitFor(async () => expect(await offeredOf(kept)).toEqual(names(kept)));
    expect(await offeredOf(page.refused)).toEqual([]);
  });

  it.each([
    ['a person without the limit', async () => reply({ siteRestricted: false })],
    ['while nobody knows, everybody', () => new Promise<Response>(() => {})],
  ])('%s is offered everything and told nothing', async (_who, answer) => {
    me = answer;
    await open(page);
    const all = [...page.refused, ...page.kept];
    await waitFor(async () => expect(await offeredOf(all)).toEqual(names(all)));
    expect(await offeredOf(page.limitedOnly ?? [])).toEqual([]);
    expect(notices()).toHaveLength(0);
  });
});

describe('a person limited to some sites who has no permission to change anything', () => {
  // For them the limit is not the reason: somebody without the limit could not change it with these permissions either.
  it.each(PAGES.filter(({ page }) => !/the policy$/.test(page)))('$page does not name the limit as the reason', async (page) => {
    me = limitedPerson; limited = true;
    signIn([{ resource: 'client_ai_templates', action: 'read' }]);
    await open(page);
    expect(await offeredOf(page.refused)).toEqual([]);
    expect(notices()).toHaveLength(0);
  });
});

describe('the limit becomes known after something was opened', () => {
  const late = () => {
    let tell = () => {};
    me = () => new Promise<Response>((resolve) => { tell = () => resolve(reply({ siteRestricted: true })); });
    return async () => { await act(async () => { tell(); }); await waitFor(() => expect(notices()).toHaveLength(1)); };
  };
  const page = (name: RegExp) => PAGES.find((one) => name.test(one.page))!;

  const click = (name: string) => () => { fireEvent.click(screen.getAllByRole('button', { name })[0]!); };
  const press = (testId: string) => () => { fireEvent.click(screen.getAllByTestId(testId)[0]!); };
  const choose = (text: string, action: string) => async () => { fireEvent.click(rowAction(await tableRow(text), action)); };
  const isOpen = (testId?: string) => (testId ? screen.queryByTestId(testId) : screen.queryByRole('dialog')) !== null;

  // Everything on these pages that was opened to be sent, and that the server refuses for the limit.
  it.each<[what: string, on: RegExp, openIt: () => void | Promise<void>, testId?: string]>([
    ['a new peripheral policy', /^peripherals: policies/, press('peripheral-policies-create')],
    ['the question before a peripheral policy is switched', /^peripherals: policies/, choose('Block sticks', 'Switch off')],
    ['the form that allows a peripheral', /^peripherals: activity/, click('Allow Stick')],
    ['a new rule set', /^detection rules$/, press('rule-set-new'), 'rule-set-create-name'],
    ['the name of a rule set', /a rule set$/, press('rule-set-edit-details'), 'rule-set-name-input'],
    ['a new rule', /a rule set$/, press('rule-add')],
    ['the form of a rule', /a rule set$/, press('rule-edit-rule-1')],
    ['the question before a rule is deleted', /a rule set$/, press('rule-delete-rule-1')],
    ['the question before a rule set is deleted', /a rule set$/, press('rule-set-delete')],
    ['a new DNS integration', /^DNS security: integrations/, click('Add integration')],
    ['the stored data of a DNS integration', /^DNS security: integrations/, click('Stored data: Main Umbrella')],
    ['the question before a DNS integration is deleted', /^DNS security: integrations/, click('Delete integration: Main Umbrella')],
    ['a new DNS policy', /^DNS security: policies/, click('New policy')],
    ['the question before a domain is removed', /^DNS security: policies/, click('Remove bad.example')],
    ['a rule for a domain', /^DNS security: events/, press('dns-event-rule-evt-1')],
    ['a new channel', /^alert delivery$/, press('delivery-new-channel')],
    ['the form of a channel', /^alert delivery$/, click('Edit: Ops mail')],
    ['the question before a channel is deleted', /^alert delivery$/, click('Delete: Ops mail')],
    ['the form of the rule for everything else', /^alert delivery$/, press('routing-default-edit')],
    ['the question before the partner default is used', /^alert delivery$/, press('routing-default-use-partner')],
    ['a new escalation policy', /^alert delivery$/, press('escalation-new')],
    ['the question before an escalation policy is deleted', /^alert delivery$/, press('escalation-row-delete')],
    ['a new custom field', /^custom fields/, press('custom-field-add')],
    ['the form of a custom field', /^custom fields/, choose('Rack', 'Edit')],
    ['the question before a custom field is deleted', /^custom fields/, choose('Rack', 'Delete')],
    ['the question before a mapping is removed', /organizations$/, choose('Northwind', 'Unmap')],
    ['a new template', /templates$/, press('ai-office-template-create')],
    ['the question before a template is deleted', /templates$/, choose('Month end', 'Delete')],
    ['a new AI agent', /^AI agents$/, press('ai-agent-create-button'), 'agent-create-flow'],
    ['the question before a stopped agent is reset', /^AI agents$/, press(`ai-agent-circuit-reset-a1-${ORG}`), 'ai-agent-circuit-reset-dialog'],
    ['the question before an operation of an agent is promoted', /^AI agents: an agent/, press('ai-agent-graduation-promote-devices:restart'), 'ai-agent-graduation-promote-confirm'],
    ['the question before Google Workspace is disconnected', /^Google Workspace$/, click('Disconnect')],
    ['the question before the tenant is disconnected', /^Microsoft 365$/, () => { fireEvent.click(screen.getAllByRole('button', { name: 'Disconnect from Breeze' })[0]!); }],
    ['the question before the admin actions are disconnected', /^Microsoft 365$/, () => { fireEvent.click(screen.getAllByRole('button', { name: 'Disconnect from Breeze' })[1]!); }],
    ['the question before the older connection is disconnected', /^Microsoft 365$/, click('Disconnect')],
    ['the text before admin actions are granted', /^Microsoft 365: not connected/, click('Grant admin actions…'), 'm365-actions-preflight'],
    ['the question before a configuration policy is deleted', /^configuration policies/, press('config-policy-delete-button'), 'config-policy-delete-modal'],
    ['the copy of a configuration policy', /^configuration policies/, press('config-policy-copy-button')],
    ['a new signer group', /signer groups$/, press('pam-add-signer-group-btn')],
    ['the form of a signer group', /signer groups$/, press('pam-signer-group-edit-g1')],
    ['the question before a signer group is deleted', /signer groups$/, press('pam-signer-group-delete-g1')],
  ])('%s closes, and does not open again by itself', async (_what, on, openIt, testId) => {
    const tell = late();
    await open(page(on));
    await openIt();
    await waitFor(() => expect(isOpen(testId)).toBe(true));
    await tell();
    expect(isOpen(testId)).toBe(false);
    // Another answer, as after a new sign-in: what was open before stays closed.
    act(() => runLogoutHooks());
    await waitFor(() => expect(notices()).toHaveLength(0));
    // A form that reads something first comes up later.
    await act(() => new Promise((resolve) => { setTimeout(resolve, 20); }));
    expect(isOpen(testId)).toBe(false);
  });

  const unsavedGuardAsks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

  it('a rule of their own sites opens after the form of "everything else" was closed', async () => {
    const tell = late();
    await open(page(/^alert delivery$/));
    press('routing-default-edit')();
    fireEvent.click(within(await screen.findByTestId('routing-rule-drawer')).getAllByRole('checkbox')[0]!);
    expect(unsavedGuardAsks()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByTestId('routing-discard-dialog')).toBeInTheDocument();
    await tell();
    expect(screen.queryByTestId('routing-discard-dialog')).toBeNull();
    expect(unsavedGuardAsks()).toBe(false);
    press('routing-row-edit')();
    expect(await screen.findByTestId('routing-rule-drawer')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Night shift')).toBeInTheDocument();
  });

  it('a typed custom field is gone with its question, and leaving the page asks nothing', async () => {
    const tell = late();
    await open(page(/^custom fields/));
    press('custom-field-add')();
    fireEvent.change(await screen.findByTestId('custom-field-name'), { target: { value: 'Shelf' } });
    expect(unsavedGuardAsks()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    await tell();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(unsavedGuardAsks()).toBe(false);
  });

  it('a question about leaving the AI for Office policy goes with the edits it was about', async () => {
    const tell = late();
    await open(page(/the policy$/));
    fireEvent.change(screen.getByTestId('ai-office-policy-daily-budget'), { target: { value: '77.00' } });
    press('ai-office-tab-usage')();
    expect(await screen.findByTestId('ai-office-policy-discard-confirm')).toBeInTheDocument();
    await tell();
    expect(screen.queryByTestId('ai-office-policy-discard-confirm')).toBeNull();
  });

  it('a typed escalation policy turns into the saved one, to read', async () => {
    const tell = late();
    await open(page(/^alert delivery$/));
    press('escalation-row-edit')();
    fireEvent.change(await screen.findByTestId('escalation-name'), { target: { value: 'Typed' } });
    await tell();
    expect(screen.getByTestId('escalation-name')).toHaveValue('On-call');
    expect(screen.queryByTestId('escalation-policy-drawer-save')).toBeNull();
    expect(unsavedGuardAsks()).toBe(false);
  });

  it('a typed template turns into the saved one, to read', async () => {
    const tell = late();
    await open(page(/templates$/));
    press('ai-office-template-name-t1')();
    fireEvent.change(await screen.findByTestId('ai-office-template-body'), { target: { value: 'Typed' } });
    await tell();
    expect(screen.getByTestId('ai-office-template-body')).toHaveValue('x');
    expect(screen.queryByTestId('ai-office-template-save')).toBeNull();
  });

  it('a typed value of the AI for Office policy goes back to the one that is saved', async () => {
    const tell = late();
    await open(page(/the policy$/));
    const budget = screen.getByTestId('ai-office-policy-daily-budget') as HTMLInputElement;
    const saved = budget.value;
    fireEvent.change(budget, { target: { value: '77.00' } });
    expect(budget.value).toBe('77.00');
    await tell();
    expect(budget.value).toBe(saved);
    expect(budget).toBeDisabled();
  });

  it('a typed agent turns into the saved one, to read', async () => {
    const tell = late();
    await open(page(/^AI agents: an agent/));
    fireEvent.change(screen.getByTestId('ai-agent-name'), { target: { value: 'Typed' } });
    expect(unsavedGuardAsks()).toBe(true);
    await tell();
    expect(screen.getByTestId('ai-agent-name')).toHaveValue('Night patcher');
    expect(unsavedGuardAsks()).toBe(false);
    press('ai-agent-editor-drawer-close')();
    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor')).toBeNull());
  });

  it('typed script authoring settings go back to the saved ones', async () => {
    const tell = late();
    await open(page(/^script authoring/));
    fireEvent.change(screen.getByTestId('script-max-per-hour'), { target: { value: '3' } });
    expect(unsavedGuardAsks()).toBe(true);
    await tell();
    expect(screen.getByTestId('script-max-per-hour')).toHaveValue(5);
    expect(unsavedGuardAsks()).toBe(false);
  });

  it('typed days of the AI data policy go back to the saved ones', async () => {
    const tell = late();
    await open(page(/^AI data and privacy/));
    fireEvent.change(screen.getByTestId('org-ai-data-policy-retention'), { target: { value: '7' } });
    await tell();
    expect(screen.getByTestId('org-ai-data-policy-retention')).toHaveValue(30);
  });

  it('a typed key of Google Workspace is gone when the form comes back', async () => {
    const tell = late();
    await open(page(/^Google Workspace$/));
    fireEvent.change(screen.getAllByRole('textbox')[2]!, { target: { value: 'typed-key' } });
    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'typed.example' } });
    await tell();
    expect(screen.queryAllByRole('textbox')).toEqual([]);
    act(() => runLogoutHooks());
    await waitFor(() => expect(screen.getAllByRole('textbox')[2]).toHaveValue(''));
    expect(screen.getAllByRole('textbox')[0]).toHaveValue('northwind.example');
  });

  it.each([
    ['Google Workspace', /^Google Workspace$/, 'Update connection', '/google/connection'],
    ['the older Microsoft 365 connection', /only the older connection$/, 'Update connection', '/m365/connection'],
  ])('%s: what was sent before still says that it was refused', async (_what, which, save, url) => {
    const tell = late();
    await open(page(which));
    let refuse: () => void = () => {};
    const before = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((asked: string, init?: RequestInit) => (asked.startsWith(url) && init?.method === 'POST'
      ? new Promise((resolve) => { refuse = () => resolve(reply({ error: 'Refused for your sites' }, 403)); })
      : before(asked, init)));
    fireEvent.click(screen.getByRole('button', { name: save }));
    await tell();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => refuse());
    expect(await screen.findByRole('alert')).toHaveTextContent('Refused for your sites');
  });

  it('a typed secret of the older Microsoft 365 connection is gone when the form comes back', async () => {
    const tell = late();
    await open(page(/only the older connection$/));
    fireEvent.change(screen.getByLabelText(/^Client secret/i), { target: { value: 'typed-secret' } });
    await tell();
    expect(screen.queryByLabelText(/^Client secret/i)).toBeNull();
    act(() => runLogoutHooks());
    await waitFor(() => expect(screen.getByLabelText(/^Client secret/i)).toHaveValue(''));
  });

  it('the form for a DNS integration closes: the server would refuse it', async () => {
    const tell = late();
    await open(page(/^DNS security: integrations/));
    fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await tell();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('domains typed for a DNS policy ask no question about text that is gone', async () => {
    const tell = late();
    await open(page(/^DNS security: policies/));
    fireEvent.change(screen.getAllByLabelText(/^Add domains/)[0]!, { target: { value: 'worse.example' } });
    await tell();
    fireEvent.click(screen.getByRole('tab', { name: 'Integrations' }));
    expect(screen.queryByTestId('settings-discard-confirm')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Integrations' })).toHaveAttribute('aria-selected', 'true');
  });
});

it('alert delivery does not call the rule for everything else "inbox only" when it was not sent', async () => {
  me = limitedPerson; limited = true;
  await open(PAGES.find((one) => /^alert delivery/.test(one.page))!);
  expect(await screen.findByTestId('routing-default-not-shown')).toHaveTextContent('Where these alerts go is shown only to people whose access is not limited to some sites.');
  expect(screen.getByTestId('routing-row-default')).not.toHaveTextContent('Inbox only');
});

it('alert delivery says "Unknown" for everything else while nobody knows whether the rule was kept back', async () => {
  me = () => new Promise<Response>(() => {}); limited = true;
  await open(PAGES.find((one) => /^alert delivery/.test(one.page))!);
  expect(screen.getByTestId('routing-row-default')).toHaveTextContent('Send to: Unknown');
  expect(screen.getByTestId('routing-row-default')).not.toHaveTextContent('Inbox only');
});

it('alert delivery says "Inbox only" to a person without the limit when there is no rule for everything else', async () => {
  me = async () => reply({ siteRestricted: false }); limited = true;
  await open(PAGES.find((one) => /^alert delivery/.test(one.page))!);
  await waitFor(() => expect(screen.getByTestId('routing-row-default')).toHaveTextContent('Inbox only'));
});

describe('a person limited to some sites reads what they may not change', () => {
  it('an AI agent, from its row and with a way to close it', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => one.page === 'AI agents')!);
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    const form = await screen.findByRole('dialog', { name: 'View agent' });
    expect(within(form).getByTestId('ai-agent-name')).toHaveValue('Night patcher');
    // What the server refuses is not drawn at all.
    expect(within(form).queryByTestId('ai-agent-save')).toBeNull();
    expect(within(form).queryByTestId('ai-agent-disable')).toBeNull();
    fireEvent.click(within(form).getByTestId('ai-agent-cancel'));
    await waitFor(() => expect(screen.queryByTestId('ai-agent-editor')).toBeNull());
  });

  it('the saved script authoring settings and AI data policy', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => one.page === 'script authoring')!);
    expect(screen.getByTestId('script-protected-services')).toHaveValue('spooler');
    expect(screen.queryByTestId('script-authoring-save')).toBeNull();
    cleanup();
    await open(PAGES.find((one) => one.page === 'AI data and privacy')!);
    expect(screen.getByTestId('org-ai-data-policy-retention')).toHaveValue(30);
  });

  it('the steps and recipients of an escalation policy, from its row and with a way to close it', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => /^alert delivery$/.test(one.page))!);
    fireEvent.click(await screen.findByTestId('escalation-row-view'));
    const form = await screen.findByRole('dialog', { name: 'View escalation policy' });
    expect(within(form).getByTestId('escalation-name')).toHaveAttribute('readonly');
    expect(within(form).getByTestId('escalation-step-0-delay')).toHaveValue(5);
    expect(within(form).getByTestId('escalation-step-0-channel-ch-1')).toBeChecked();
    fireEvent.click(within(form).getByTestId('escalation-policy-drawer-cancel'));
    expect(screen.queryByTestId('escalation-policy-drawer')).toBeNull();
  });

  it('the text of a template, from its row and with a way to close it', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => /templates$/.test(one.page))!);
    fireEvent.click(rowAction(await tableRow('Month end'), 'View'));
    const form = await screen.findByRole('dialog', { name: 'View template' });
    for (const field of ['name', 'category', 'description', 'body']) expect(within(form).getByTestId(`ai-office-template-${field}`)).toHaveAttribute('readonly');
    expect(within(form).getByTestId('ai-office-template-body')).toHaveValue('x');
    expect(window.location.hash).toContain('template=t1');
    fireEvent.click(within(form).getByTestId('ai-office-template-close'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).not.toContain('template=t1');
  });

  it('a link to a template that is not there says so', async () => {
    me = limitedPerson; limited = true;
    await open({ ...PAGES.find((one) => /templates$/.test(one.page))!, hash: '#templates&template=gone' });
    expect(await screen.findByTestId('ai-office-template-link-failed')).toBeInTheDocument();
  });

  it('imports the values of custom fields: the step that creates fields is locked and says why', async () => {
    me = limitedPerson; limited = true;
    await open(PAGES.find((one) => one.page === 'custom fields')!);
    fireEvent.click(screen.getByTestId('custom-field-import-rmm'));
    expect(await screen.findByTestId('rmm-import-definitions-locked')).toHaveTextContent('Only people whose access is not limited to some sites can create fields here.');
    fireEvent.click(screen.getByTestId('rmm-import-to-values'));
    expect(await screen.findByTestId('cf-val-import-step')).toBeInTheDocument();
  });
});
