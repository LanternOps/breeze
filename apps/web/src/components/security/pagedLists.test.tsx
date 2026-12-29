import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import IncidentsPage from '../incidents/IncidentsPage';
import PamAuditTab from '../pam/PamAuditTab';
import PamRequestsTab from '../pam/PamRequestsTab';
import PeripheralActivityLog from '../peripherals/PeripheralActivityLog';
import FindingsTab from '../sensitiveData/FindingsTab';
import AdminAuditPage from './AdminAuditPage';
import RecommendationsPage from './RecommendationsPage';
import VulnerabilitiesPage from './VulnerabilitiesPage';
import { answer, FAULTS, serve, settle, type Handler } from './readStatesTestKit';

beforeEach(() => {
  cleanup();
  window.location.hash = '';
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const at = '2026-05-01T10:00:00.000Z';
const recommendation = {
  id: 'rec-1', orgId: 'o1', title: 'row-on-page', description: 'd', category: 'firewall', priority: 'high', status: 'open',
  impact: 'high', effort: 'low', affectedDevices: 1, steps: [],
};
const elevation = {
  id: 'el-1', orgId: 'o1', siteId: null, deviceId: 'd1', deviceHostname: 'WS-1', deviceDisplayName: null,
  subjectUsername: 'row-on-page', flowType: 'uac_intercept', status: 'pending', requestedAt: at,
};

/** `list(rows, pages)`: an answer with these rows of a list that has so many pages. */
const LISTS: Array<{ name: string; url: string; id: string; tab: ReactElement; row: Record<string, unknown>; list: (rows: unknown[], pages: number) => unknown }> = [
  {
    name: 'Threats', url: '/security/threats', id: 'security-vulnerabilities', tab: <VulnerabilitiesPage />,
    row: { id: 't1', deviceId: 'd1', deviceName: 'WS-1', name: 'row-on-page', category: 'malware', severity: 'high', status: 'active', provider: 'x', filePath: '/a', detectedAt: at },
    list: (data, totalPages) => ({ data, pagination: { page: 1, limit: 50, total: totalPages * 50, totalPages }, summary: null }),
  },
  {
    name: 'Admin audit', url: '/security/admin-audit', id: 'security-admin-audit', tab: <AdminAuditPage />,
    row: { deviceId: 'd1', deviceName: 'row-on-page', os: 'windows', totalAdmins: 0, admins: [], adminAccounts: [], issues: [], issueTypes: [], issueCounts: {} },
    list: (data, totalPages) => ({ data, pagination: { page: 1, limit: 50, total: totalPages * 50, totalPages }, summary: null }),
  },
  {
    name: 'Recommendations', url: '/security/recommendations', id: 'recommendations', tab: <RecommendationsPage />, row: recommendation,
    list: (data, totalPages) => ({ data, pagination: { page: 1, limit: 50, total: totalPages * 50, totalPages }, summary: null }),
  },
  {
    name: 'Incidents', url: '/incidents/feed', id: 'incidents', tab: <IncidentsPage />,
    row: { id: 'i1', kind: 'finding', title: 'row-on-page', severity: 'high', status: 'active', source: 'sentinelone', deviceId: null, trackedIncidentId: null, detectedAt: at },
    list: (data, pages) => ({ data, pagination: { page: 1, limit: 25, total: pages * 25 } }),
  },
  {
    name: 'Findings', url: '/sensitive-data/report', id: 'sensitive-findings', tab: <FindingsTab />,
    row: { id: 'f1', deviceId: 'd1', deviceName: 'WS-1', filePath: 'row-on-page', dataType: 'pii', risk: 'high', status: 'open', matchCount: 1, lastSeenAt: at },
    list: (data, totalPages) => ({ data, pagination: { page: 1, limit: 50, total: totalPages * 50, totalPages } }),
  },
  {
    name: 'Peripheral activity', url: '/peripherals/activity', id: 'peripheral-activity', tab: <PeripheralActivityLog />,
    row: { id: 'p1', deviceId: 'd1', eventType: 'connected', peripheralType: 'storage', vendor: 'row-on-page', occurredAt: at },
    list: (data, pages) => ({ data, pagination: { total: pages * 50 } }),
  },
  ...([['PAM requests', 'pam-requests', <PamRequestsTab liveTick={0} />], ['PAM audit', 'pam-audit', <PamAuditTab liveTick={0} />]] as const).map(([name, id, tab]) => ({
    name, id, tab, url: '/pam/elevation-requests', row: elevation,
    list: (requests: unknown[], pages: number) => ({ requests, pagination: { page: 1, limit: 50, total: pages * 50 } }),
  })),
];

const isFirst = (url: string) => {
  const query = new URL(url, 'http://x').searchParams;
  return (query.get('page') ?? '1') === '1' && (query.get('offset') ?? '0') === '0';
};
const button = (name: RegExp) => screen.getByRole('button', { name });

describe.each(LISTS)('$name: pages', ({ url, id, tab, row, list }) => {
  it.each(FAULTS)('keeps the way back when a page fails with %s', async (_name, fault) => {
    serve(fetchWithAuth, { [url]: (asked) => (isFirst(asked) ? answer(list([row], 2)) : fault(asked)) });
    render(tab);
    await screen.findAllByText(/row-on-page/);
    fireEvent.click(button(/next/i));
    await screen.findByTestId(`${id}-error`);
    expect(screen.queryAllByText(/row-on-page/)).toHaveLength(0);
    expect(button(/next/i)).toBeDisabled();
    expect(document.body.textContent).toMatch(/Page 2 of 2|51.*100/);
    expect(document.body.textContent).not.toMatch(/pageOf|\{\{/);
    fireEvent.click(button(/prev/i));
    expect((await screen.findAllByText(/row-on-page/)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId(`${id}-error`)).toBeNull();
  });

  it('goes back to the last page when the one asked for is gone, and never says there is nothing', async () => {
    let gone = false;
    const second: Handler = () => { gone = true; return answer(list([], 1)); };
    serve(fetchWithAuth, { [url]: (asked) => (isFirst(asked) ? answer(list([row], gone ? 1 : 2)) : second(asked)) });
    const { container } = render(tab);
    await screen.findAllByText(/row-on-page/);
    const seen: string[] = [];
    const watch = new MutationObserver(() => seen.push(container.textContent ?? ''));
    watch.observe(container, { childList: true, subtree: true, characterData: true });
    fireEvent.click(button(/next/i));
    await waitFor(() => expect(gone).toBe(true));
    await settle();
    expect((await screen.findAllByText(/row-on-page/)).length).toBeGreaterThan(0);
    watch.disconnect();
    expect(seen.filter((text) => /No threats found|No devices found|No recommendations|Nothing to fix|No incidents|No findings|No peripheral|No elevation|Nothing matches|never been scanned/i.test(text))).toEqual([]);
  });
});
