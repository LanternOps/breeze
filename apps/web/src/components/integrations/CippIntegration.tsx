import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

type CippConnection = {
  connected?: boolean;
  id?: string;
  base_url?: string;
  client_id?: string;
  tenant_id?: string;
  api_scope?: string;
  sync_interval_minutes?: number;
  is_active?: boolean;
  hasClientSecret?: boolean;
  user_import_filter?: unknown;
  last_sync_at?: string | null;
  last_sync_status?: string | null;
  last_sync_error?: string | null;
};

type CippTenantMapping = {
  id: string;
  cippTenantId: string;
  cippTenantDomain: string | null;
  cippTenantName: string | null;
  orgId: string | null;
  ignored: boolean;
};

type CippTenantSuggestion = {
  cippTenantId: string;
  cippTenantDomain: string | null;
  cippTenantName: string | null;
  orgId: string;
  orgName: string;
  score: number;
  reason: string;
};

const USER_FILTER_PRESETS = [
  { value: 'all-users-guests', label: 'All Users & Guests' },
  { value: 'all-users-no-guests', label: 'All Users, No Guests' },
  { value: 'active-enabled-licensed', label: 'Active Users (Enabled and Licensed)' },
  { value: 'enabled', label: 'Enabled Users' },
  { value: 'licensed', label: 'Licensed Users' },
] as const;


type CippOrgData = {
  groups?: Array<Record<string, unknown>>;
  licenses?: Array<Record<string, unknown>>;
  devices?: Array<Record<string, unknown>>;
  mfa?: Array<Record<string, unknown>>;
  users?: Array<Record<string, unknown>>;
};

type CippDomain = Record<string, unknown>;

type CippMenuPage = { id: string; label: string; path: string; global?: boolean };
type CippMenuEntry =
  | { kind: 'group'; title: string; pages: CippMenuPage[] }
  | { kind: 'page'; page: CippMenuPage };
type CippMenuSection = { title: string; entries: CippMenuEntry[] };

const page = (id: string, label: string, path: string, global = false): CippMenuPage => ({ id, label, path, global });
const group = (title: string, pages: CippMenuPage[]): CippMenuEntry => ({ kind: 'group', title, pages });

// Mirrored from CyberDrain/CIPP frontend/src/layouts/config.jsx (nativeMenuItems).
// scope: 'global' in CIPP = partner-wide; everything else is tenant-scoped.
const CIPP_MENU: CippMenuSection[] = [
  {
    title: 'Dashboard',
    entries: [{ kind: 'page', page: page('dashboard', 'Dashboard', '/') }],
  },
  {
    title: 'Identity Management',
    entries: [
      group('Administration', [
        page('users', 'Users', '/identity/administration/users'),
        page('guest-users', 'Guest Users', '/identity/administration/guest-users'),
        page('risky-users', 'Risky Users', '/identity/administration/risky-users'),
        page('groups', 'Groups', '/identity/administration/groups'),
        page('group-templates', 'Group Templates', '/identity/administration/group-templates', true),
        page('administrative-units', 'Administrative Units', '/identity/administration/administrative-units'),
        page('devices', 'Devices', '/identity/administration/devices'),
        page('deleted-items', 'Deleted Items', '/identity/administration/deleted-items'),
        page('roles-pim', 'Roles & PIM', '/identity/administration/roles'),
        page('jit-admin', 'JIT Admin', '/identity/administration/jit-admin'),
        page('vacation-mode', 'Vacation Mode', '/identity/administration/vacation-mode'),
        page('onboarding-wizard', 'Onboarding Wizard', '/identity/administration/onboarding-wizard'),
        page('offboarding-wizard', 'Offboarding Wizard', '/identity/administration/offboarding-wizard'),
        page('bec', 'Business Email Compromise', '/identity/administration/bec'),
      ]),
      group('Reports', [
        page('mfa', 'MFA Report', '/identity/reports/mfa-report'),
        page('inactive-users', 'Inactive Users', '/identity/reports/inactive-users-report'),
        page('signin-report', 'Sign-in Report', '/identity/reports/signin-report'),
        page('entra-connect-report', 'Microsoft Entra Connect Report', '/identity/reports/azure-ad-connect-report'),
        page('risk-detections', 'Risk Detections', '/identity/reports/risk-detections'),
        page('group-usage', 'Group Usage Report', '/identity/reports/group-usage'),
        page('privileged-access', 'Privileged Access Report', '/identity/reports/privileged-access'),
        page('privilege-escalation-paths', 'Privilege Escalation Paths', '/identity/reports/privilege-escalation-paths'),
      ]),
    ],
  },
  {
    title: 'Tenant Administration',
    entries: [
      group('Administration', [
        page('tenants', 'Tenants', '/tenant/administration/tenants', true),
        page('alert-configuration', 'Alert Configuration', '/tenant/administration/alert-configuration', true),
        page('audit-logs', 'Audit Logs', '/tenant/administration/audit-logs'),
        page('applications', 'Applications', '/tenant/administration/applications/enterprise-apps'),
        page('secure-score', 'Secure Score', '/tenant/administration/securescore'),
        page('app-consent-requests', 'App Consent Requests', '/tenant/administration/app-consent-requests'),
        page('nhi', 'NHI Compromise', '/tenant/administration/nhi'),
        page('authentication-methods', 'Authentication Methods', '/tenant/administration/authentication-methods'),
        page('cross-tenant-access', 'Cross-Tenant Access', '/tenant/administration/cross-tenant-access'),
        page('partner-relationships', 'Partner Relationships', '/tenant/administration/partner-relationships'),
        page('domains', 'Domains', '/tenant/administration/domains'),
        page('csp-license-management', 'CSP License Management', '/tenant/administration/csp-license-management'),
        page('service-health', 'Service Health', '/tenant/administration/service-health'),
      ]),
      { kind: 'page', page: page('integrated-apps', 'Integrated Apps', '/tenant/administration/integrated-apps') },
      { kind: 'page', page: page('gdap-management', 'GDAP Management', '/tenant/gdap-management', true) },
      { kind: 'page', page: page('baselines', 'Baselines', '/tenant/baselines', true) },
      { kind: 'page', page: page('security-simulations', 'Security Simulations', '/tenant/security-simulator') },
      { kind: 'page', page: page('domains-analyser', 'Domains Analyser', '/tenant/standards/domains-analyser', true) },
      { kind: 'page', page: page('standards-drift', 'Standards & Drift', '/tenant/standards/alignment', true) },
      group('Conditional Access', [
        page('ca-policies', 'CA Policies', '/tenant/conditional/list-policies'),
        page('ca-templates', 'CA Templates', '/tenant/conditional/list-template', true),
        page('named-locations', 'Named Locations', '/tenant/conditional/list-named-locations'),
      ]),
      group('Global Secure Access', [
        page('gsa-filtering-policies', 'Filtering Policies', '/tenant/gsa/filtering-policies'),
        page('gsa-security-profiles', 'Security Profiles', '/tenant/gsa/security-profiles'),
        page('gsa-traffic-forwarding', 'Traffic Forwarding', '/tenant/gsa/traffic-forwarding'),
      ]),
      group('Reports', [
        page('licenses', 'Licence Report', '/tenant/reports/list-licenses'),
        page('consented-applications', 'Consented Applications', '/tenant/reports/application-consent'),
        page('graph-office-reports', 'Graph / Office Reports', '/tenant/reports/graph-office-reports'),
        page('custom-test-report', 'Custom Test Report', '/tenant/reports/custom-test-report'),
        page('cyber-insurance', 'Cyber Insurance Report', '/tenant/reports/cyber-insurance'),
      ]),
      { kind: 'page', page: page('manage-tenant', 'Manage Tenant', '/tenant/manage/edit') },
    ],
  },
  {
    title: 'Security & Compliance',
    entries: [
      group('Incidents & Alerts', [
        page('incidents', 'Incidents', '/security/incidents/list-incidents'),
        page('alerts', 'Alerts', '/security/incidents/list-alerts'),
        page('defender-alerts', 'Defender Alerts', '/security/incidents/list-mdo-alerts'),
        page('check-alerts', 'Check Alerts', '/security/incidents/list-check-alerts'),
      ]),
      group('Defender', [
        page('defender-status', 'Defender Status', '/security/defender/list-defender'),
        page('defender-devices', 'Defender Devices', '/security/defender/devices'),
        page('defender-indicators', 'Defender Indicators', '/security/defender/indicators'),
        page('defender-deployment', 'Defender Deployment', '/security/defender/deployment'),
        page('vulnerabilities', 'Vulnerabilities', '/security/defender/list-defender-tvm'),
        page('cve-management', 'CVE Management', '/security/defender/defender-cve-exceptions'),
      ]),
      group('Reports', [
        page('device-compliance', 'Device Compliance', '/security/reports/list-device-compliance'),
        page('mde-onboarding', 'MDE Onboarding', '/security/reports/mde-onboarding'),
        page('vulnerability-report', 'Vulnerability Report', '/security/reports/cve-report'),
      ]),
      group('Safe Links', [
        page('safelinks-policies', 'Safe Links Policies', '/security/safelinks/safelinks'),
        page('safelinks-templates', 'Safe Links Templates', '/security/safelinks/safelinks-template', true),
      ]),
      group('Purview Compliance', [
        page('dlp-policies', 'DLP Policies', '/security/compliance/dlp'),
        page('dlp-templates', 'DLP Policy Templates', '/security/compliance/dlp-templates', true),
        page('retention-policies', 'Retention Policies', '/security/compliance/retention'),
        page('retention-templates', 'Retention Policy Templates', '/security/compliance/retention-templates', true),
        page('sensitivity-labels', 'Sensitivity Labels', '/security/compliance/labels'),
        page('sensitivity-label-policies', 'Sensitivity Label Policies', '/security/compliance/label-policies'),
        page('sensitivity-label-templates', 'Sensitivity Label Policy Templates', '/security/compliance/label-policy-templates', true),
        page('sensitivity-label-templates-2', 'Sensitivity Label Templates', '/security/compliance/labels-templates', true),
        page('sensitive-information-types', 'Sensitive Information Types', '/security/compliance/sit'),
        page('sit-templates', 'Sensitive Info Type Templates', '/security/compliance/sit-templates', true),
      ]),
    ],
  },
  {
    title: 'Copilot & AI',
    entries: [
      { kind: 'page', page: page('shadow-ai', 'Shadow AI Discovery', '/copilot/shadow-ai') },
      { kind: 'page', page: page('copilot-settings', 'Copilot Settings', '/copilot/settings') },
      { kind: 'page', page: page('cost-management', 'Cost Management', '/copilot/cost-management') },
      { kind: 'page', page: page('agent365', 'Agent365', '/copilot/agent365/packages') },
      group('Reports', [
        page('copilot-adoption', 'Copilot Adoption', '/copilot/reports/copilot-adoption'),
        page('copilot-usage-trend', 'Copilot Usage Trend', '/copilot/reports/copilot-trend'),
        page('copilot-user-activity', 'Copilot User Activity', '/copilot/reports/copilot-usage'),
      ]),
    ],
  },
  {
    title: 'Intune',
    entries: [
      group('Applications', [
        page('intune-applications', 'Applications', '/endpoint/applications/list'),
        page('app-install-failures', 'App Install Failures', '/endpoint/applications/install-failures'),
        page('application-queue', 'Application Queue', '/endpoint/applications/queue', true),
        page('application-templates', 'Application Templates', '/endpoint/applications/templates', true),
      ]),
      group('Autopilot & Enrollment', [
        page('autopilot-devices', 'Autopilot Devices', '/endpoint/autopilot/list-devices'),
        page('add-autopilot-device', 'Add Autopilot Device', '/endpoint/autopilot/add-device'),
        page('enrollment-profiles', 'Enrollment Profiles', '/endpoint/autopilot/enrollment-profiles'),
        page('enrollment-restrictions', 'Enrollment Restrictions', '/endpoint/autopilot/enrollment-restrictions'),
        page('enrollment-restriction-templates', 'Enrollment Restriction Templates', '/endpoint/autopilot/enrollment-restriction-templates', true),
        page('status-pages', 'Status Pages', '/endpoint/autopilot/list-status-pages'),
      ]),
      group('Device Management', [
        page('mem-devices', 'Devices', '/endpoint/MEM/devices'),
        page('non-compliant-devices', 'Non-Compliant Devices', '/endpoint/MEM/non-compliant-devices'),
        page('bitlocker-search', 'BitLocker Key Search', '/endpoint/MEM/bitlocker-search'),
        page('configuration-policies', 'Configuration Policies', '/endpoint/MEM/list-policies'),
        page('compliance-policies', 'Compliance Policies', '/endpoint/MEM/list-compliance-policies'),
        page('policy-failures', 'Policy Failures', '/endpoint/MEM/policy-failures'),
        page('app-policies', 'App Policies', '/endpoint/MEM/list-appprotection-policies'),
        page('policy-templates', 'Policy Templates', '/endpoint/MEM/list-templates', true),
        page('reusable-settings', 'Reusable Settings', '/endpoint/MEM/reusable-settings'),
        page('reusable-settings-templates', 'Reusable Settings Templates', '/endpoint/MEM/reusable-settings-templates', true),
        page('assignment-filters', 'Assignment Filters', '/endpoint/MEM/assignment-filters'),
        page('assignment-filter-templates', 'Assignment Filter Templates', '/endpoint/MEM/assignment-filter-templates', true),
        page('scripts', 'Scripts', '/endpoint/MEM/list-scripts'),
        page('maa-requests', 'MAA Requests', '/endpoint/MEM/approval-requests'),
      ]),
      group('Reports', [
        page('analytics-device-score', 'Analytics Device Score', '/endpoint/reports/analyticsdevicescore'),
        page('work-from-anywhere', 'Work from Anywhere', '/endpoint/reports/workfromanywhere'),
        page('autopilot-deployments', 'Autopilot Deployments', '/endpoint/reports/autopilot-deployment'),
        page('discovered-apps', 'Discovered Apps', '/endpoint/reports/detected-apps'),
      ]),
    ],
  },
  {
    title: 'Teams & SharePoint',
    entries: [
      { kind: 'page', page: page('onedrive', 'OneDrive', '/teams-share/onedrive') },
      { kind: 'page', page: page('onedrive-copies', 'OneDrive Copies', '/teams-share/onedrive-copies') },
      { kind: 'page', page: page('sharepoint', 'SharePoint', '/teams-share/sharepoint') },
      { kind: 'page', page: page('sharepoint-templates', 'SharePoint Templates', '/teams-share/sharepoint-templates', true) },
      { kind: 'page', page: page('deleted-sites', 'Deleted Sites', '/teams-share/deleted-sites') },
      { kind: 'page', page: page('external-users', 'External Users', '/teams-share/external-users') },
      group('Teams', [
        page('teams', 'Teams', '/teams-share/teams/list-team'),
        page('business-voice', 'Business Voice', '/teams-share/teams/business-voice'),
      ]),
      group('Reports', [
        page('sharing-report', 'Sharing Report', '/teams-share/reports/sharing-report'),
        page('storage-report', 'Storage Report', '/teams-share/reports/storage-report'),
        page('permissions-report', 'Permissions Report', '/teams-share/reports/permissions-report'),
        page('access-reports', 'Access Reports', '/teams-share/reports/access-reports'),
        page('teams-activity', 'Teams Activity', '/teams-share/reports/teams-activity'),
      ]),
    ],
  },
  {
    title: 'Email & Exchange',
    entries: [
      group('Administration', [
        page('mailboxes', 'Mailboxes', '/email/administration/mailboxes'),
        page('hve-accounts', 'HVE Accounts', '/email/administration/hve-accounts'),
        page('deleted-mailboxes', 'Deleted Mailboxes', '/email/administration/deleted-mailboxes'),
        page('mailbox-rules', 'Mailbox Rules', '/email/administration/mailbox-rules'),
        page('contacts', 'Contacts', '/email/administration/contacts'),
        page('quarantine', 'Quarantine', '/email/administration/quarantine'),
        page('restricted-users', 'Restricted Users', '/email/administration/restricted-users'),
        page('tenant-allow-block-lists', 'Tenant Allow/Block Lists', '/email/administration/tenant-allow-block-lists'),
        page('allow-block-list-templates', 'Allow/Block List Templates', '/email/administration/tenant-allow-block-list-templates', true),
        page('exchange-retention', 'Retention Policies & Tags', '/email/administration/exchange-retention/policies'),
        page('app-mailbox-access', 'App Mailbox Access', '/email/administration/app-mailbox-access/roles'),
      ]),
      group('Transport', [
        page('transport-rules', 'Transport Rules', '/email/transport/list-rules'),
        page('connectors', 'Connectors', '/email/transport/list-connectors'),
        page('remote-domains', 'Remote Domains', '/email/transport/list-remote-domains'),
      ]),
      group('Spamfilter', [
        page('spamfilter', 'Spamfilter', '/email/spamfilter/list-spamfilter'),
        page('spamfilter-templates', 'Spamfilter Templates', '/email/spamfilter/list-templates', true),
        page('connection-filter', 'Connection Filter', '/email/spamfilter/list-connectionfilter'),
        page('connection-filter-templates', 'Connection Filter Templates', '/email/spamfilter/list-connectionfilter-templates', true),
        page('quarantine-policies', 'Quarantine Policies', '/email/spamfilter/list-quarantine-policies'),
      ]),
      group('Resource Management', [
        page('equipment', 'Equipment', '/email/resources/management/equipment'),
        page('rooms', 'Rooms', '/email/resources/management/list-rooms'),
        page('room-lists', 'Room Lists', '/email/resources/management/room-lists'),
      ]),
      group('Reports', [
        page('mail-flow-statistics', 'Mail Flow Statistics', '/email/reports/mail-flow-statistics'),
        page('mailbox-statistics', 'Mailbox Statistics', '/email/reports/mailbox-statistics'),
        page('mailbox-activity', 'Mailbox Activity', '/email/reports/mailbox-activity'),
        page('mailbox-cas-settings', 'Mailbox Client Access Settings', '/email/reports/mailbox-cas-settings'),
        page('mailbox-permissions', 'Mailbox Permissions', '/email/reports/mailbox-permissions'),
        page('calendar-permissions', 'Calendar Permissions', '/email/reports/calendar-permissions'),
        page('mailbox-forwarding', 'Mailbox Forwarding', '/email/reports/mailbox-forwarding'),
        page('antiphishing-filters', 'Anti-Phishing Filters', '/email/reports/antiphishing-filters'),
        page('malware-filters', 'Malware Filters', '/email/reports/malware-filters'),
        page('safeattachments-filters', 'Safe Attachments Filters', '/email/reports/safeattachments-filters'),
        page('shared-mailbox-enabled-account', 'Shared Mailbox with Enabled Account', '/email/reports/SharedMailboxEnabledAccount'),
        page('activesync-devices', 'ActiveSync Devices', '/email/reports/activesync-devices'),
        page('global-address-list', 'Global Address List', '/email/reports/global-address-list'),
      ]),
    ],
  },
  {
    title: 'Tools',
    entries: [
      group('Tenant Tools', [
        page('graph-explorer', 'Graph Explorer', '/tenant/tools/graph-explorer'),
        page('tenant-lookup', 'Tenant Lookup', '/tenant/tools/tenantlookup', true),
        page('app-approval', 'Application Approval', '/tenant/tools/appapproval'),
        page('individual-domains', 'Individual Domain Check', '/tenant/tools/individual-domains', true),
        page('ip-database', 'IP Database', '/tenant/tools/geoiplookup', true),
        page('compare-ca-policies', 'Compare CA Policies', '/tenant/tools/compare-ca-policies', true),
        page('domain-migration', 'Domain Migration', '/tenant/tools/domain-migration'),
      ]),
      group('Email Tools', [
        page('message-trace', 'Message Trace', '/email/tools/message-trace'),
        page('message-viewer', 'Message Viewer', '/email/tools/message-viewer'),
        page('test-message', 'Test Mail Flow Rules', '/email/tools/test-message'),
        page('mailbox-restores', 'Mailbox Restores', '/email/tools/mailbox-restores'),
        page('message-encryption', 'Message Encryption', '/email/tools/message-encryption'),
      ]),
      group('Intune Tools', [
        page('compare-policies', 'Compare Policies', '/endpoint/MEM/compare-policies', true),
        page('policy-conflict-check', 'Policy Conflict Check', '/endpoint/MEM/conflict-check'),
        page('setting-search', 'Setting Search', '/endpoint/MEM/setting-search'),
      ]),
      group('Dark Web Tools', [
        page('tenant-breach-lookup', 'Tenant Breach Lookup', '/tools/tenantbreachlookup'),
        page('breach-lookup', 'Breach Lookup', '/tools/breachlookup', true),
      ]),
      { kind: 'page', page: page('report-builder', 'Report Builder', '/tools/report-builder/generated', true) },
      { kind: 'page', page: page('custom-tests', 'Custom Tests', '/tools/custom-tests', true) },
      { kind: 'page', page: page('template-library', 'Template Library', '/tools/templatelib', true) },
      { kind: 'page', page: page('catalog', 'Catalog', '/tools/community-repos', true) },
      { kind: 'page', page: page('template-package-manager', 'Template Package Manager', '/tools/template-packages', true) },
      { kind: 'page', page: page('scheduler', 'Scheduler', '/cipp/scheduler') },
    ],
  },
  {
    title: 'CIPP',
    entries: [
      { kind: 'page', page: page('application-settings', 'Application Settings', '/cipp/settings', true) },
      { kind: 'page', page: page('logbook', 'Logbook', '/cipp/logs', true) },
      { kind: 'page', page: page('setup-wizard', 'Setup Wizard', '/onboardingv2', true) },
      { kind: 'page', page: page('integrations', 'Integrations', '/cipp/integrations', true) },
      { kind: 'page', page: page('custom-data', 'Custom Data', '/cipp/custom-data/directory-extensions', true) },
      group('Advanced', [
        page('super-admin', 'Super Admin', '/cipp/advanced/super-admin/tenant-mode', true),
        page('container-management', 'Container Management', '/cipp/advanced/container-management/status', true),
        page('authentication', 'Authentication', '/cipp/advanced/authentication/cipp-roles', true),
        page('exchange-cmdlets', 'Exchange Cmdlets', '/cipp/advanced/exchange-cmdlets', true),
        page('timers', 'Timers', '/cipp/advanced/timers', true),
        page('table-maintenance', 'Table Maintenance', '/cipp/advanced/table-maintenance', true),
        page('cippdb-cache', 'CIPPDB Cache', '/cipp/advanced/cippdb-cache', true),
        page('diagnostics', 'Diagnostics', '/cipp/advanced/diagnostics', true),
      ]),
    ],
  },
];

const DATA_VIEWS = ['users', 'groups', 'licenses', 'devices', 'mfa', 'domains', 'tenants'];

function findMenuPage(id: string): CippMenuPage | null {
  for (const section of CIPP_MENU) {
    for (const entry of section.entries) {
      if (entry.kind === 'page' && entry.page.id === id) return entry.page;
      if (entry.kind === 'group') {
        const hit = entry.pages.find((p) => p.id === id);
        if (hit) return hit;
      }
    }
  }
  return null;
}

export function CippIntegration() {
  const { t } = useTranslation();
  const [connection, setConnection] = useState<CippConnection | null>(null);
  const [mappings, setMappings] = useState<CippTenantMapping[]>([]);
  const [suggestions, setSuggestions] = useState<CippTenantSuggestion[]>([]);
  const [baseUrl, setBaseUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [tenantId, setTenantId] = useState('');
  const [apiScope, setApiScope] = useState('');
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState(60);
  const [isActive, setIsActive] = useState(true);
  const [userImportFilter, setUserImportFilter] = useState('active-enabled-licensed');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedTenantKey, setSelectedTenantState] = useState('AllTenants');
  const [selectedPage, setSelectedPage] = useState('users');
  const [openSections, setOpenSections] = useState<string[]>(CIPP_MENU.map((section) => section.title));
  const [orgData, setOrgData] = useState<CippOrgData | null>(null);
  const [domains, setDomains] = useState<CippDomain[]>([]);
  const [controlCommand, setControlCommand] = useState('AddUser');
  const [controlParams, setControlParams] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/cipp/connection');
      if (res.ok) {
        const data = (await res.json()) as CippConnection;
        setConnection(data);
        if (data.connected) {
          setBaseUrl(data.base_url ?? '');
          setClientId(data.client_id ?? '');
          setTenantId(data.tenant_id ?? '');
          setApiScope(data.api_scope ?? '');
          setSyncIntervalMinutes(data.sync_interval_minutes ?? 60);
          setIsActive(data.is_active ?? true);
          const filter = data.user_import_filter as { preset?: string } | undefined;
          if (filter?.preset) setUserImportFilter(filter.preset);
        }
        const mappingsRes = await fetch('/api/v1/cipp/tenants');
        if (mappingsRes.ok) {
          const payload = await mappingsRes.json();
          setMappings(payload.mappings ?? []);
        }
        const suggestionsRes = await fetch('/api/v1/cipp/tenants/mappings/suggestions', { method: 'POST' });
        if (suggestionsRes.ok) {
          const payload = await suggestionsRes.json();
          setSuggestions(payload.suggestions ?? []);
        }
      }
    } catch {
      // surfaced on save/test below
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    setBusy(true);
    setStatus('');
    try {
      const res = await fetch('/api/v1/cipp/connection', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl,
          clientId,
          clientSecret,
          tenantId,
          apiScope,
          syncIntervalMinutes,
          isActive,
          userImportFilter: { preset: userImportFilter },
        }),
      });
      setStatus(res.ok ? 'Connection saved.' : 'Save failed.');
      if (res.ok) {
        setClientSecret('');
        await load();
      }
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setStatus('');
    try {
      const res = await fetch('/api/v1/cipp/connection/test', { method: 'POST' });
      const data = await res.json();
      setStatus(res.ok ? `Connected: ${data.tenants ?? '?'} tenants.` : `Test failed: ${data.error ?? 'unknown'}`);
    } finally {
      setBusy(false);
    }
  };

  const sync = async () => {
    setBusy(true);
    setStatus('');
    try {
      const res = await fetch('/api/v1/cipp/sync', { method: 'POST' });
      const data = await res.json();
      setStatus(
        res.ok
          ? `Synced: ${data.users_imported ?? '?'} users, ${data.groups ?? '?'} groups, ${data.devices ?? '?'} devices.`
          : `Sync failed: ${data.error ?? 'unknown'}`,
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  const mapTenant = async (mapping: CippTenantMapping, orgId: string | null, ignored = false) => {
    await fetch('/api/v1/cipp/tenants/mappings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cippTenantId: mapping.cippTenantId, orgId, ignored }),
    });
    await load();
  };


  const mappedOptions = mappings.filter((m) => m.orgId);
  const selectedMapping = selectedTenantKey === 'AllTenants' ? null : (mappings.find((m) => m.orgId === selectedTenantKey) ?? null);
  const selectedPageInfo = findMenuPage(selectedPage);

  const toggleSection = (title: string) => {
    setOpenSections((prev) => (prev.includes(title) ? prev.filter((item) => item !== title) : [...prev, title]));
  };

  useEffect(() => {
    if (!connection?.connected || !DATA_VIEWS.includes(selectedPage)) return;
    let cancelled = false;
    const load = async () => {
      if (selectedPage === 'domains' && selectedTenantKey !== 'AllTenants') {
        const res = await fetch(`/api/v1/cipp/orgs/${selectedTenantKey}/domains`);
        if (res.ok && !cancelled) setDomains(((await res.json()) as { domains?: CippDomain[] }).domains ?? []);
        return;
      }
      if (selectedTenantKey === 'AllTenants') {
        const results = await Promise.all(
          mappedOptions.map(async (m) => {
            const res = await fetch(`/api/v1/cipp/orgs/${m.orgId}/data`);
            return res.ok ? ((await res.json()) as CippOrgData) : null;
          }),
        );
        if (cancelled) return;
        const combined: CippOrgData = { groups: [], licenses: [], devices: [], mfa: [], users: [] };
        for (const result of results) {
          if (!result) continue;
          for (const key of ['groups', 'licenses', 'devices', 'mfa', 'users'] as const) {
            combined[key] = [...(combined[key] ?? []), ...((result[key] as unknown[]) ?? [])];
          }
        }
        setOrgData(combined);
        return;
      }
      const res = await fetch(`/api/v1/cipp/orgs/${selectedTenantKey}/data`);
      if (res.ok && !cancelled) setOrgData(await res.json());
    };
    void load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection?.connected, selectedPage, selectedTenantKey, mappings]);

  const executeControl = async () => {
    if (!selectedMapping) {
      setStatus('Select a mapped client first. CIPP write actions need one tenant.');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      let params: Record<string, unknown> = {};
      if (controlParams.trim()) {
        try {
          params = JSON.parse(controlParams) as Record<string, unknown>;
        } catch {
          setStatus('Params must be JSON.');
          return;
        }
      }
      const res = await fetch('/api/v1/cipp/controls/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: controlCommand, orgId: selectedTenantKey, params }),
      });
      const data = await res.json();
      setStatus(
        res.ok
          ? `CIPP ${controlCommand} ran for ${selectedMapping.cippTenantName ?? selectedMapping.cippTenantDomain ?? selectedMapping.cippTenantId}.`
          : `CIPP ${controlCommand} failed: ${data.error ?? 'unknown'}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const renderValue = (row: Record<string, unknown>, key: string) => {
    const value = row[key];
    if (value === undefined || value === null || value === '') return '—';
    if (typeof value === 'object') return Array.isArray(value) ? `${value.length} item(s)` : JSON.stringify(value).slice(0, 80);
    return String(value);
  };

  const renderTable = (rows: Array<Record<string, unknown>> | undefined, columns: { key: string; label: string }[]) => {
    if (!rows || rows.length === 0) return <p className="text-sm text-white/60">No synced rows yet. Run a sync for the selected client.</p>;
    return (
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-white/10 text-white/60">
              {columns.map((col) => (
                <th key={col.key} className="px-3 py-2 font-medium">{col.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 50).map((row, index) => (
              <tr key={String(row.id ?? row.group_id ?? row.sku_id ?? row.device_id ?? row.upn ?? index)} className="border-b border-white/5">
                {columns.map((col) => (
                  <td key={col.key} className="px-3 py-2">{renderValue(row, col.key)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > 50 && <p className="mt-2 text-xs text-white/50">Showing first 50 of {rows.length} rows.</p>}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <h3 className="mb-2 text-sm font-semibold">CIPP</h3>
        <p className="mb-4 text-sm text-white/70">
          One CIPP-API connection for this partner. Map each Breeze client to a CIPP tenant below, then sync to
          import that tenant&apos;s users into the mapped client.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            CIPP-API base URL
            <input
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://m365manager.dove.services"
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            CIPP-API app client ID
            <input
              type="text"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            CIPP-API app client secret
            <input
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={connection?.connected ? '•••••••• (leave blank to keep saved secret)' : ''}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Entra tenant ID
            <input
              type="text"
              value={tenantId}
              onChange={(e) => setTenantId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            API scope
            <input
              type="text"
              value={apiScope}
              onChange={(e) => setApiScope(e.target.value)}
              placeholder="https://cipp-api/..."
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Sync interval (minutes)
            <input
              type="number"
              min={10}
              max={1440}
              value={syncIntervalMinutes}
              onChange={(e) => setSyncIntervalMinutes(Number(e.target.value))}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            />
          </label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4"
            />
            Enabled (only enabled connections run the hourly sync)
          </label>
          <label className="text-sm sm:col-span-2">
            User import filter
            <select
              value={userImportFilter}
              onChange={(e) => setUserImportFilter(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            >
              {USER_FILTER_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {preset.label}
                </option>
              ))}
              <option value="custom">Custom (licensed or privileged)</option>
            </select>
          </label>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void save()} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium disabled:opacity-50">
            Save connection
          </button>
          <button type="button" disabled={busy} onClick={() => void test()} className="rounded-lg border border-white/20 px-4 py-2 text-sm">
            Test connection
          </button>
          <button type="button" disabled={busy || !connection?.connected} onClick={() => void sync()} className="rounded-lg border border-white/20 px-4 py-2 text-sm disabled:opacity-50">
            Sync now
          </button>
        </div>
        {status && <p className="mt-3 text-sm" data-cipp-status>{status}</p>}
        {connection?.connected && (
          <p className="mt-3 text-xs text-white/60">
            Last sync: {connection.lastSyncAt ? new Date(connection.lastSyncAt).toLocaleString() : 'never'} ({connection.lastSyncStatus ?? 'unknown'})
          </p>
        )}
      </div>

      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <h3 className="mb-2 text-sm font-semibold">Client mapper — Breeze clients to CIPP tenants</h3>
        <p className="mb-4 text-sm text-white/70">
          Unmapped tenants are listed. Use a suggestion, or pin a client directly. Unmapped tenants are skipped
          during user sync.
        </p>
        {suggestions.length > 0 && (
          <div className="mb-4 space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-white/60">Suggested mappings</p>
            {suggestions.map((s) => (
              <div key={`${s.cippTenantId}-${s.orgId}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 px-3 py-2 text-sm">
                <span>
                  {s.cippTenantName ?? s.cippTenantDomain ?? s.cippTenantId} → {s.orgName}
                  <span className="text-white/50"> ({s.reason})</span>
                </span>
                <button
                  type="button"
                  onClick={() => void mapTenant({ id: '', cippTenantId: s.cippTenantId, cippTenantDomain: s.cippTenantDomain, cippTenantName: s.cippTenantName, orgId: null, ignored: false }, s.orgId)}
                  className="rounded-md bg-blue-600 px-3 py-1 text-xs font-medium"
                >
                  Apply
                </button>
              </div>
            ))}
          </div>
        )}
        {mappings.length === 0 ? (
          <p className="text-sm text-white/60">No tenants yet. Save a connection, then run a sync to discover tenants.</p>
        ) : (
          <ul className="space-y-2">
            {mappings.map((mapping) => (
              <li key={mapping.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 px-3 py-2 text-sm">
                <span>
                  {mapping.cippTenantName ?? mapping.cippTenantDomain ?? mapping.cippTenantId}
                  {mapping.orgId ? ' (mapped)' : ' (unmapped)'}
                </span>
                <span className="flex gap-2">
                  {mapping.orgId && (
                    <button type="button" onClick={() => void mapTenant(mapping, null)} className="rounded-md border border-white/20 px-3 py-1 text-xs">
                      Unmap
                    </button>
                  )}
                  <button type="button" onClick={() => void mapTenant(mapping, null, true)} className="rounded-md border border-white/20 px-3 py-1 text-xs">
                    {mapping.ignored ? 'Un-ignore' : 'Ignore'}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="rounded-xl border border-white/10 bg-white/5 p-4">
        <h3 className="mb-2 text-sm font-semibold">CIPP workspace — menu mirrored from CIPP</h3>
        <p className="mb-4 text-sm text-white/70">
          Select <strong>All Tenants</strong> for the partner-wide view, or pick a mapped client to work in one tenant.
          Pages marked global in CIPP stay partner-wide; write actions such as Add User need a single client selected.
        </p>
        <div className="mb-4 max-w-md">
          <label className="text-sm">
            Client / tenant
            <select
              value={selectedTenantKey}
              onChange={(e) => setSelectedState(e.target.value)}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2"
            >
              <option value="AllTenants">All Tenants</option>
              {mappedOptions.map((m) => (
                <option key={m.id} value={m.orgId}>
                  {m.cippTenantName ?? m.cippTenantDomain ?? m.cippTenantId}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
          <div className="space-y-3">
            {CIPP_MENU.map((section) => (
              <div key={section.title} className="rounded-lg border border-white/10 bg-black/20">
                <button
                  type="button"
                  onClick={() => toggleSection(section.title)}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-sm font-semibold"
                >
                  <span>{section.title}</span>
                  <span className="text-white/50">{openSections.includes(section.title) ? '−' : '+'}</span>
                </button>
                {openSections.includes(section.title) && (
                  <div className="space-y-3 px-3 pb-3">
                    {section.entries.map((entry) =>
                      entry.kind === 'page' ? (
                        <button
                          key={entry.page.id}
                          type="button"
                          onClick={() => setSelectedPage(entry.page.id)}
                          className={`block w-full rounded-md px-3 py-1.5 text-left text-sm ${selectedPage === entry.page.id ? 'bg-blue-600 text-white' : 'text-white/80 hover:bg-white/10'}`}
                        >
                          {entry.page.label}
                          {entry.page.global && <span className="ml-2 text-xs text-white/50">global</span>}
                        </button>
                      ) : (
                        <div key={entry.title}>
                          <p className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-white/50">{entry.title}</p>
                          <div className="space-y-1 pl-3">
                            {entry.pages.map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => setSelectedPage(p.id)}
                                className={`block w-full rounded-md px-3 py-1.5 text-left text-sm ${selectedPage === p.id ? 'bg-blue-600 text-white' : 'text-white/80 hover:bg-white/10'}`}
                              >
                                {p.label}
                                {p.global && <span className="ml-2 text-xs text-white/50">global</span>}
                              </button>
                            ))}
                          </div>
                        </div>
                      ),
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="rounded-lg border border-white/10 bg-black/20 p-4">
            <h4 className="mb-3 text-sm font-semibold">
              {selectedPageInfo?.label ?? 'CIPP'} {selectedMapping ? `— ${selectedMapping.cippTenantName ?? selectedMapping.cippTenantDomain ?? selectedMapping.cippTenantId}` : '— All Tenants'}
            </h4>
            {selectedPage === 'dashboard' && (
              <p className="text-sm text-white/70">
                Synced snapshot counts for {selectedTenantKey === 'AllTenants' ? 'all mapped clients' : 'the selected client'}:
                {' '}{orgData?.users?.length ?? 0} users, {orgData?.groups?.length ?? 0} groups, {orgData?.licenses?.length ?? 0} license rows, {orgData?.devices?.length ?? 0} devices, {orgData?.mfa?.length ?? 0} MFA rows.
              </p>
            )}
            {selectedPage === 'users' && renderTable(orgData?.users, [
              { key: 'name', label: 'Name' },
              { key: 'email', label: 'Email' },
              { key: 'department', label: 'Department' },
              { key: 'title', label: 'Title' },
              { key: 'office_location', label: 'Office' },
              { key: 'active', label: 'Enabled' },
              { key: 'licensed', label: 'Licensed' },
              { key: 'privileged', label: 'Privileged' },
            ])}
            {selectedPage === 'groups' && renderTable(orgData?.groups, [
              { key: 'display_name', label: 'Group' },
              { key: 'group_types', label: 'Types' },
              { key: 'visibility', label: 'Visibility' },
              { key: 'membership_rule', label: 'Membership rule' },
            ])}
            {selectedPage === 'licenses' && renderTable(orgData?.licenses, [
              { key: 'sku_id', label: 'SKU ID' },
              { key: 'sku_part_number', label: 'SKU part number' },
              { key: 'consumed', label: 'Consumed' },
              { key: 'available', label: 'Available' },
            ])}
            {selectedPage === 'devices' && renderTable(orgData?.devices, [
              { key: 'display_name', label: 'Device' },
              { key: 'compliance_state', label: 'Compliance' },
              { key: 'operating_system', label: 'OS' },
              { key: 'model', label: 'Model' },
              { key: 'manufacturer', label: 'Manufacturer' },
            ])}
            {selectedPage === 'mfa' && renderTable(orgData?.mfa, [
              { key: 'display_name', label: 'User' },
              { key: 'upn', label: 'UPN' },
              { key: 'mfa_enabled', label: 'MFA enabled' },
              { key: 'is_admin', label: 'Admin' },
            ])}
            {selectedPage === 'domains' && (
              selectedTenantKey === 'AllTenants' ? (
                <p className="text-sm text-white/70">Select one mapped client to list its domains.</p>
              ) : renderTable(domains, [
                { key: 'Domain', label: 'Domain' },
                { key: 'IsVerified', label: 'Verified' },
                { key: 'IsDefault', label: 'Default' },
                { key: 'IsInitial', label: 'Initial' },
                { key: 'IsSupported', label: 'Supported' },
              ])
            )}
            {selectedPage === 'tenants' && (
              <ul className="space-y-2 text-sm">
                {mappedOptions.map((m) => (
                  <li key={m.id} className="rounded-lg border border-white/10 px-3 py-2">
                    {m.cippTenantName ?? m.cippTenantDomain ?? m.cippTenantId} — {m.orgId ? 'mapped' : 'unmapped'}
                  </li>
                ))}
                {mappedOptions.length === 0 && <li className="text-white/60">No mapped clients yet.</li>}
              </ul>
            )}
            {!['dashboard', 'users', 'groups', 'licenses', 'devices', 'mfa', 'domains', 'tenants'].includes(selectedPage) && (
              <p className="text-sm text-white/70">
                This page is mirrored from the CIPP menu. It is wired to the CIPP-API command runner below; deeper page-specific panels are added as we move through the common areas.
              </p>
            )}
            <div className="mt-6 border-t border-white/10 pt-4">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-white/60">CIPP command runner</p>
              <div className="grid gap-3 sm:grid-cols-[220px_1fr_auto]">
                <label className="text-sm">
                  Command
                  <select value={controlCommand} onChange={(e) => setControlCommand(e.target.value)} className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2">
                    <option>AddUser</option>
                    <option>EditUser</option>
                    <option>ListUsers</option>
                    <option>ListGroups</option>
                    <option>AddGroup</option>
                    <option>ListLicenses</option>
                    <option>ListDevices</option>
                    <option>ListDomains</option>
                    <option>ListMFAUsers</option>
                  </select>
                </label>
                <label className="text-sm">
                  Params (JSON)
                  <textarea
                    value={controlParams}
                    onChange={(e) => setControlParams(e.target.value)}
                    placeholder='{"tenantFilter": "contoso.onmicrosoft.com"}'
                    className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm"
                    rows={3}
                  />
                </label>
                <button type="button" disabled={busy || !selectedMapping} onClick={() => void executeControl()} className="self-end rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium disabled:opacity-50">
                  Run command
                </button>
              </div>
              {selectedPageInfo?.path && <p className="mt-2 text-xs text-white/50">CIPP path: {selectedPageInfo.path}</p>}
            </div>
          </div>
        </div>
      </div>
      <p className="sr-only">{t('integrationsPage.cipp')}</p>
    </div>
  );
}
