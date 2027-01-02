/** A tab in the hash is a history entry that Back from another page can open again. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../stores/auth';
import { BackupTabStrip, useBackupTab } from '../components/backup/BackupTabStrip';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


vi.mock('./featureMaturity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./featureMaturity')>()),
  useFeatureAvailable: () => ({ available: false, settled: true }),
}));

function Strip() {
  return <BackupTabStrip {...useBackupTab()} />;
}

describe('usePageHistory on a page with a tab strip', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', email: 'user@example.com', name: 'User', permissions: [{ resource: '*', action: '*' }] } } as never);
    window.history.replaceState({ index: 3, scrollX: 0, scrollY: 0 }, '', '/backup');
  });

  it('gives the entry of the chosen tab the state without which the router ignores Back', async () => {
    render(<Strip />);
    act(() => void fireEvent.click(screen.getByRole('tab', { name: 'Profiles' })));
    expect(window.location.hash).toBe('#profiles');
    await waitFor(() => expect(window.history.state).toMatchObject({ index: expect.any(Number), scrollX: expect.any(Number) }));
  });

  it('gives it one before the router leaves the page, even when no event came yet', () => {
    render(<Strip />);
    window.history.pushState(null, '', '/backup#profiles');
    document.dispatchEvent(new Event('astro:before-preparation'));
    expect(window.history.state).not.toBeNull();
    document.dispatchEvent(new Event('astro:after-swap'));
  });
});

// Each writes the tab with a plain `location.hash = …`, so each needs the hook.
const TAB_PAGES = [
  'ai-risk/AiRiskDashboard',
  'analytics/AnalyticsPage',
  'auditBaselines/AuditBaselinesPage',
  'automations/AutomationsPage',
  'backup/BackupTabStrip',
  'cisHardening/CisHardeningPage',
  'clientAi/AiForOfficePage',
  'contracts/ContractsTabs',
  'devices/FleetPostureReport',
  'devices/NetworkDeviceDetailPage',
  'devices/time/FleetTimeSyncReport',
  'discovery/DiscoveryPage',
  'dnsSecurity/DnsSecurityPage',
  'dr/DRDashboard',
  'endpointMessages/EndpointMessagesPage',
  'flows/editor/FlowEditorPage',
  'integrations/IntegrationsPage',
  'monitoring/MonitoringPage',
  'monitoring/MonitorsListPage',
  'organizations/board/OrganizationsBoardPage',
  'onedrive/OneDriveFleetPage',
  'pam/PamPage',
  'remote/RemoteToolsPage',
  'reports/ReportTemplates',
  'security/EdrPage',
  'security/SecurityScansPage',
  'sensitiveData/SensitiveDataPage',
  'settings/FlowLimitsSettings',
  'settings/OrgSettingsPage',
  'settings/PartnerSettingsPage',
  'billing/PartnerBillingSettingsPage',
  'settings/TicketingSettingsTabs',
  'settings/WispMemoryPage',
  'software/SoftwareCatalog',
  'software/SoftwarePage',
  'vulnerabilities/VulnerabilityFleetPage',
  'webhooks/WebhooksPage',
];

it.each(TAB_PAGES)('%s calls usePageHistory', (page) => {
  const source = readFileSync(join(process.cwd(), 'src/components', `${page}.tsx`), 'utf8');
  expect(source).toMatch(/^ {2}usePageHistory\(\);$/m);
});
