import '@/lib/i18n';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useOrgStore } from '@/stores/orgStore';
import AddDnsPolicyModal from '../dnsSecurity/AddDnsPolicyModal';
import DnsSecurityEventsTab from '../dnsSecurity/DnsSecurityEventsTab';
import DnsSecurityPoliciesTab from '../dnsSecurity/DnsSecurityPoliciesTab';
import IncidentsPage from '../incidents/IncidentsPage';
import PamAuditTab from '../pam/PamAuditTab';
import PamRequestsTab from '../pam/PamRequestsTab';
import PamRulesTab from '../pam/PamRulesTab';
import PamSignerGroupsTab from '../pam/PamSignerGroupsTab';
import PeripheralActivityLog from '../peripherals/PeripheralActivityLog';
import PeripheralPoliciesList from '../peripherals/PeripheralPoliciesList';
import FindingsTab from '../sensitiveData/FindingsTab';
import PoliciesTab from '../sensitiveData/PoliciesTab';
import ScansTab from '../sensitiveData/ScansTab';
import SecurityScanManager from './SecurityScanManager';
import ThreatsPage from './threats/ThreatsPage';
import { answer, serve } from './readStatesTestKit';

beforeEach(() => {
  cleanup();
  // The threat list asks once the switcher has resolved.
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  window.location.hash = '';
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const LISTS: Array<[string, ReactElement, string, string]> = [
  ['PAM requests', <PamRequestsTab liveTick={0} />, '/pam/elevation-requests', 'pam-requests-error'],
  ['PAM audit', <PamAuditTab liveTick={0} />, '/pam/elevation-requests', 'pam-audit-error'],
  ['PAM rules', <PamRulesTab />, '/pam/rules', 'pam-rules-error'],
  ['PAM signer groups', <PamSignerGroupsTab />, '/pam/signer-groups', 'pam-signer-groups-error'],
  ['DNS events', <DnsSecurityEventsTab />, '/dns-security/events', 'dns-events-error'],
  ['DNS policies', <DnsSecurityPoliciesTab />, '/dns-security/policies', 'dns-policies-error'],
  ['DNS integrations of a new policy', <AddDnsPolicyModal onClose={() => {}} onCreated={() => {}} />, '/dns-security/integrations', 'dns-policy-integrations-failed'],
  ['Findings', <FindingsTab />, '/sensitive-data/report', 'sensitive-findings-error'],
  ['Scans behind the findings', <FindingsTab />, '/sensitive-data/scans', 'sensitive-findings-scans-error'],
  ['Sensitive data scans', <ScansTab />, '/sensitive-data/scans', 'sensitive-scans-error'],
  ['Sensitive data policies', <PoliciesTab />, '/sensitive-data/policies', 'sensitive-policies-error'],
  ['Incidents', <IncidentsPage />, '/incidents/feed', 'incidents-error'],
  ['Peripheral activity', <PeripheralActivityLog />, '/peripherals/activity', 'peripheral-activity-error'],
  ['Peripheral policies', <PeripheralPoliciesList />, '/peripherals/policies', 'peripheral-policies-error'],
  ['Threats', <ThreatsPage />, '/security/findings', 'findings-state-error'],
  ['Scan history', <SecurityScanManager />, '/security/scans?state=ended', 'security-scan-history-error'],
  ['Active scans', <SecurityScanManager />, '/security/scans?state=active', 'security-scan-active-error'],
];

describe('An answer without a list is a failed read, not "there is none"', () => {
  it.each(LISTS)('%s', async (_name, el, url, error) => {
    serve(fetchWithAuth, { [url]: () => answer({}) });
    render(el);
    expect(await screen.findByTestId(error)).toBeInTheDocument();
  });
});
