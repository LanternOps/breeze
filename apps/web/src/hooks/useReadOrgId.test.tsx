import { act } from '@testing-library/react';
import { useEffect, type ReactElement } from 'react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A page as it is opened: the server drew it without the stored organization, and the browser brings it alive
// with one. Every read of the organization goes out once. The stores are the real ones: a stand-in knows the
// organization on the first render and would see nothing here.
vi.mock('../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../components/alerts/AlertsTabStrip', () => ({ default: () => null }));
vi.mock('../components/monitoring/LifecycleDefaultsCard', () => ({ default: () => null }));
vi.mock('@/components/devices/list/DeviceListView', () => ({ DeviceListView: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import '@/lib/i18n';
import DeliveryPage from '../components/alerts/DeliveryPage';
import { useBillingTotals } from '../components/billing/shared/useBillingTotals';
import { useListScope } from '../components/billing/shared/useListScope';
import MonitorsListPage from '../components/monitoring/MonitorsListPage';
import { PatchComplianceDeviceList } from '../components/patches/PatchComplianceDeviceList';
import SecurityDashboard from '../components/security/SecurityDashboard';
import { fetchWithAuth } from '../stores/auth';
import { useOrgStore } from '../stores/orgStore';
import { useDashboardQuery } from './useDashboardQuery';
import { useReadOrgId } from './useReadOrgId';

const fetchMock = vi.mocked(fetchWithAuth);
const NOTHING = { currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false };

let root: Root | undefined;
let host: HTMLDivElement;
/** Each request with the organization it is for: that of its body, or the one `fetchWithAuth` would have added. */
let asked: string[];
const settle = () => act(() => new Promise<void>((done) => { setTimeout(done, 20); }));
const timesAsked = (path: string) => asked.filter((entry) => entry.split(/[ ?]/)[0] === path);

beforeEach(() => {
  asked = [];
  useOrgStore.setState(NOTHING);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url, init) => {
    const scope = (init as { skipOrgIdInjection?: boolean } | undefined)?.skipOrgIdInjection
      ? (JSON.parse(String(init?.body)) as { query: { scope: { orgIds?: string[] } } }).query.scope.orgIds?.join()
      : useOrgStore.getState().currentOrgId;
    asked.push(`${url} ${scope ?? 'all'}`);
    const body = String(url).includes('/conversion/pending') ? { data: { rows: 0, policies: 0, unconvertible: [] } } : { data: [], items: [], pagination: { total: 0 } };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.remove();
  window.location.hash = '';
  useOrgStore.setState(NOTHING);
});

/** Drawn by the server, then opened by a person whose browser holds `stored`. */
async function open(page: ReactElement, stored: { currentOrgId: string | null; allOrgs?: boolean }): Promise<unknown[]> {
  host = document.createElement('div');
  document.body.append(host);
  host.innerHTML = renderToString(page);
  expect(fetchMock).not.toHaveBeenCalled();
  useOrgStore.setState(stored);
  const errors: unknown[] = [];
  await act(async () => { root = hydrateRoot(host, page, { onRecoverableError: (error) => errors.push(error) }); });
  await settle();
  return errors;
}
const ONE = { currentOrgId: 'org-1' };
const ALL = { currentOrgId: null, allOrgs: true };

describe('useReadOrgId', () => {
  const seen: Array<string | null> = [];
  function Probe() {
    const orgId = useReadOrgId();
    useEffect(() => { seen.push(orgId); }, [orgId]);
    return null;
  }
  beforeEach(() => { seen.length = 0; });

  it('gives the stored organization to the first effect', async () => {
    await open(<Probe />, ONE);
    expect(seen).toEqual(['org-1']);
  });

  it('gives null for all organizations, and follows every later choice', async () => {
    await open(<Probe />, ALL);
    act(() => useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false }));
    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true }));
    expect(seen).toEqual([null, 'org-2', null]);
  });

  it('follows the store when a stored organization turns out to be gone', async () => {
    await open(<Probe />, ONE);
    act(() => useOrgStore.getState().resetSelection());
    expect(seen).toEqual(['org-1', null]);
  });
});

function DashboardPart() {
  const { data } = useDashboardQuery('/devices/stats', 0, () => 'read');
  return <p>{data ?? 'loading'}</p>;
}
function Totals({ lockedOrgId }: { lockedOrgId?: string }) {
  const { loading } = useBillingTotals('quotes', lockedOrgId, useListScope(lockedOrgId));
  return <p>{loading ? 'loading' : 'read'}</p>;
}

const PAGES: Array<{ name: string; page: ReactElement; reads: string[]; times?: number }> = [
  // Two, as SecurityDashboard.test.tsx says.
  { name: 'the counts of the security overview', page: <SecurityDashboard />, reads: ['/devices/query/counts'], times: 2 },
  { name: 'a part of the dashboard', page: <DashboardPart />, reads: ['/devices/stats'] },
  { name: 'the monitors', page: <MonitorsListPage />, reads: ['/monitor-definitions', '/alerts/rules'] },
  { name: 'alert delivery', page: <DeliveryPage />, reads: ['/alerts/delivery/rails'], times: 3 },
  { name: 'the security overview', page: <SecurityDashboard />, reads: ['/security/dashboard', '/security/admin-audit', '/vulnerabilities/stats'] },
  { name: 'the billing totals', page: <Totals />, reads: ['/quotes/totals'] },
  { name: 'patch compliance', page: <PatchComplianceDeviceList ringId={null} />, reads: ['/patches/compliance'] },
];

describe.each(PAGES)('$name', ({ page, reads, times = 1 }) => {
  it('reads once for the stored organization, and the page comes alive as the server drew it', async () => {
    expect(await open(page, ONE)).toEqual([]);
    for (const path of reads) expect(timesAsked(path), path).toHaveLength(times);
    expect(asked.filter((entry) => !entry.includes('org-1'))).toEqual([]);
  });

  it('reads once for all organizations, and again for each organization chosen after that', async () => {
    await open(page, ALL);
    for (const path of reads) expect(timesAsked(path), path).toHaveLength(times);
    expect(asked.filter((entry) => entry.includes('org-'))).toEqual([]);
    asked = [];
    act(() => useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false }));
    await settle();
    for (const path of reads) expect(timesAsked(path), path).toHaveLength(times);
    asked = [];
    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true }));
    await settle();
    for (const path of reads) expect(timesAsked(path), path).toHaveLength(times);
    expect(asked.filter((entry) => entry.includes('org-'))).toEqual([]);
  });

  it('reads again when the stored organization may no longer be seen', async () => {
    await open(page, ONE);
    asked = [];
    // What the store does when the list of organizations comes without it.
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await settle();
    for (const path of reads) expect(timesAsked(path), path).toHaveLength(times);
    expect(asked.filter((entry) => entry.includes('org-1'))).toEqual([]);
  });
});

it('the totals of an organization\'s own page are of that organization, whatever is chosen', async () => {
  await open(<Totals lockedOrgId="org-9" />, ONE);
  act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
  await settle();
  expect(timesAsked('/quotes/totals').map((entry) => entry.split(' ')[0])).toEqual(['/quotes/totals?orgId=org-9']);
  expect(host).toHaveTextContent('read');
});
