/** What a person can open, reach and read on the Sensitive Data page. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { answer, reads, serve, type Handler } from '../security/readStatesTestKit';
import SensitiveDataPage from './SensitiveDataPage';

const SCAN = '3f0c2b7e-1111-4222-8333-444455556666';
const DEVICE = '7a1c2b7e-1111-4222-8333-444455556666';
const at = '2026-03-01T12:00:00.000Z';
const scan = {
  id: SCAN, orgId: 'org-1', deviceId: DEVICE, deviceName: 'WS-1', policyId: null, status: 'completed',
  startedAt: at, completedAt: '2026-03-01T12:05:00.000Z', createdAt: at, summary: { findings: { total: 3 } } as Record<string, unknown>,
};
const finding = {
  id: 'f1', orgId: 'org-1', deviceId: DEVICE, deviceName: 'WS-1', filePath: '/home/cards.csv', dataType: 'pci', patternId: 'visa',
  risk: 'critical', confidence: 0.9, status: 'open', lastSeenAt: at, createdAt: at,
};
const report = (rows: unknown[], total = rows.length) => () =>
  answer({ data: rows, pagination: { page: 1, limit: 25, total, totalPages: Math.ceil(total / 25) || 1 } });
let routes: Record<string, Handler>;
/** The table of the list; the phone cards hold every row a second time. */
const table = async () => within(await screen.findByRole('table'));
/** The address without the page size, which every list writes into it. */
const withoutSize = () => window.location.hash.replace('&size=50', '');
const reportReads = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/sensitive-data/report'))
  .map((url) => new URL(url, 'http://x').searchParams);

const openAt = (hash: string) => {
  window.location.hash = hash;
  return render(<SensitiveDataPage />);
};
/** Follows a link as the browser does, and tells the page. */
const follow = (link: HTMLElement) => {
  fireEvent.click(link);
  fireEvent(window, new HashChangeEvent('hashchange'));
};

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] }, preferencesUnread: false } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Northwind' }] } as never);
  routes = {
    [`/sensitive-data/scans/${SCAN}`]: () => answer({ data: scan }),
    '/sensitive-data/scans': () => answer({ data: [scan] }),
    '/sensitive-data/report': report([finding]),
    '/sensitive-data/dashboard': () => answer({ data: { totals: { findings: 41, open: 7, criticalOpen: 2, remediated24h: 1, averageOpenAgeHours: 1 }, byDataType: { pci: 12 }, byRisk: { high: 9 } } }),
    '/devices/options': () => answer({ data: [{ id: DEVICE, hostname: 'WS-1', status: 'online' }] }),
  };
  serve(fetchWithAuth, routes);
});
afterEach(() => { window.location.hash = ''; });

describe('Sensitive data findings', () => {
  it('offers Connect and the menu of the device beside its name, and names the organization', async () => {
    openAt('#findings');
    const rows = await table();
    expect(await rows.findByRole('link', { name: 'WS-1' })).toHaveAttribute('href', `/devices/${DEVICE}`);
    expect(await rows.findByRole('button', { name: 'Connect' })).toBeInTheDocument();
    expect(rows.getByTestId(`row-device-menu-${DEVICE}`)).toBeInTheDocument();
    expect(rows.getByRole('link', { name: 'Northwind' })).toBeInTheDocument();
  });

  it('says that the search looks through the paths and devices of all findings', async () => {
    openAt('#findings');
    await screen.findAllByText('/home/cards.csv');
    expect(screen.getByRole('textbox', { name: 'Search file paths and devices of all findings' })).toBeInTheDocument();
  });

  it('starts at page 1 again when a filter is taken away, not on the page that was left', async () => {
    routes['/sensitive-data/report'] = report([finding], 80);
    openAt('#findings');
    await screen.findAllByText('/home/cards.csv');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(reportReads().at(-1)!.get('page')).toBe('2'));
    const risk = screen.getByRole('combobox', { name: 'Risk' });
    fireEvent.change(risk, { target: { value: 'critical' } });
    await waitFor(() => expect(reportReads().at(-1)!.get('risk')).toBe('critical'));
    const before = reportReads().length;
    fireEvent.change(risk, { target: { value: '' } });
    await waitFor(() => expect(reportReads().length).toBeGreaterThan(before));
    expect(reportReads().at(-1)!.get('risk')).toBeNull();
    expect(reportReads().at(-1)!.get('page')).toBe('1');
  });

  it('keeps the filters in the address, and drops values that the server would refuse', async () => {
    openAt('#findings&risk=critical&status=exploded&scan=nonsense');
    await screen.findAllByText('/home/cards.csv');
    expect(screen.getByRole('combobox', { name: 'Risk' })).toHaveValue('critical');
    expect(reportReads().map(String)).toEqual(['page=1&limit=50&risk=critical']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'pci' } });
    expect(window.location.hash).toContain('&risk=critical');
    expect(window.location.hash).toContain('&type=pci');
    await waitFor(() => expect(reportReads().at(-1)!.get('dataType')).toBe('pci'));
  });
});

describe('Sensitive data scans', () => {
  it('opens a scan with its findings, and leads to all of them', async () => {
    routes['/sensitive-data/report'] = report([finding], 2);
    openAt('#scans');
    follow((await table()).getByRole('link', { name: 'Open scan 3f0c2b7e' }));
    expect(window.location.hash).toBe(`#scans&size=50&scan=${SCAN}`);
    const drawer = await screen.findByTestId('sensitive-scan');
    expect(await within(drawer).findByText('/home/cards.csv')).toBeInTheDocument();
    expect(reportReads().at(-1)!.get('scanId')).toBe(SCAN);
    // Three matches, two of them new: the third belongs to the scan that found it first.
    expect(within(drawer).getByText(/earlier scan/)).toBeInTheDocument();
    follow(within(drawer).getByRole('link', { name: 'Show all 2 findings' }));
    expect(withoutSize()).toBe(`#findings&scan=${SCAN}`);
    expect(await screen.findByText(/that scan 3f0c2b7e found first/)).toBeInTheDocument();
    await waitFor(() => expect(reportReads().at(-1)!.get('limit')).toBe('50'));
    expect(reportReads().at(-1)!.get('scanId')).toBe(SCAN);
    fireEvent.click(screen.getByRole('button', { name: 'Show the findings of all scans' }));
    await waitFor(() => expect(reportReads().at(-1)!.has('scanId')).toBe(false));
  });

  it.each([
    [{ dispatch: { error: 'queue_expired' } }, /waited too long/],
    [{ dispatch: { error: 'device_org_changed' } }, /moved to another organization/],
    [{ dispatch: { error: 'Device is offline' } }, /Device is offline/],
    [{ commandStatus: 'failed' }, /device reported that the scan failed/],
    [{}, /no reason was recorded/i],
  ])('says why a scan failed: %j', async (summary, text) => {
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: { ...scan, status: 'failed', summary } });
    openAt(`#scans&scan=${SCAN}`);
    const drawer = await screen.findByTestId('sensitive-scan');
    expect(await within(drawer).findByText(text)).toBeInTheDocument();
  });

  it('names the places that the device could not scan when that is why it failed', async () => {
    const agentSummary = { errors: [{ path: 'C:/Payroll', error: 'the system cannot find the path' }] };
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: { ...scan, status: 'failed', summary: { commandStatus: 'failed', agentSummary } } });
    openAt(`#scans&scan=${SCAN}`);
    expect(await screen.findByText('C:/Payroll')).toBeInTheDocument();
    expect(screen.getByText(/cannot find the path/)).toBeInTheDocument();
    expect(screen.queryByText(/no reason/i)).toBeNull();
  });

  it.each([
    ['stopped early', { timedOut: true, partial: true }],
    ['could not read a folder', { errors: [{ path: 'C:/Users/x', error: 'Access is denied' }] }],
  ])('does not call a scan that %s an all-clear', async (_name, agentSummary) => {
    const summary = { commandStatus: 'completed', findings: { total: 0 }, agentSummary };
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: { ...scan, status: 'completed', summary } });
    routes['/sensitive-data/report'] = () => answer({ data: [], pagination: { total: 0 } });
    openAt(`#scans&scan=${SCAN}`);
    expect(await screen.findByText(/did not look at everything/)).toBeInTheDocument();
    expect(await screen.findByText(/found nothing in what it looked at/)).toBeInTheDocument();
    expect(screen.queryByText(/found no sensitive data/)).toBeNull();
  });

  it('shows the findings of a running scan after a refresh', async () => {
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: { ...scan, status: 'running', completedAt: null, summary: {} } });
    openAt(`#scans&scan=${SCAN}`);
    const drawer = await screen.findByTestId('sensitive-scan');
    await within(drawer).findByText(/has not finished/);
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: scan });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(within(drawer).queryByText(/has not finished/)).toBeNull());
  });

  it('asks for no findings of a scan that has not finished', async () => {
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: { ...scan, status: 'running', completedAt: null, summary: {} } });
    openAt(`#scans&scan=${SCAN}`);
    expect(await screen.findByText(/has not finished/)).toBeInTheDocument();
    expect(reads(fetchWithAuth, '/sensitive-data/report')).toBe(0);
  });

  it('says that a scan could not be opened, and closes to the list', async () => {
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ error: 'No' }, 500);
    openAt(`#scans&scan=${SCAN}`);
    const drawer = await screen.findByTestId('sensitive-scan');
    expect(await within(drawer).findByText('The scan could not be opened')).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('sensitive-scan')).toBeNull());
    expect(withoutSize()).toBe('#scans');
  });

  it('closing a scan that was opened from the list steps back to the list: the next Back leaves it', async () => {
    window.history.pushState(null, '', '#policies');
    window.history.pushState(null, '', '#scans');
    render(<SensitiveDataPage />);
    fireEvent.click((await table()).getByRole('link', { name: 'Open scan 3f0c2b7e' }));
    fireEvent.click(within(await screen.findByTestId('sensitive-scan')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('sensitive-scan')).toBeNull());
    await new Promise((done) => setTimeout(done, 50));
    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#policies'));
  });
});

describe('Sensitive data page', () => {
  it('opens from a number the findings that it counts', async () => {
    openAt('#dashboard');
    expect(await screen.findByRole('link', { name: 'Total Findings: 41' })).toHaveAttribute('href', '#findings');
    expect(screen.getByRole('link', { name: 'Open Findings: 7' })).toHaveAttribute('href', '#findings&status=open');
    expect(screen.getByRole('link', { name: 'Critical Open: 2' })).toHaveAttribute('href', '#findings&risk=critical&status=open');
    expect(screen.getByRole('link', { name: 'PCI: 12' })).toHaveAttribute('href', '#findings&type=pci');
    expect(screen.getByRole('link', { name: 'High: 9' })).toHaveAttribute('href', '#findings&risk=high');
    // The list cannot be filtered by the day of a remediation.
    expect(screen.queryByRole('link', { name: /Remediated/ })).toBeNull();
  });

  it('keeps only the tab when the organization is switched', () => {
    openAt(`#findings&scan=${SCAN}`);
    expect(orgSwitchKeptHash()).toBe('findings');
  });

  it('says where scheduled scans come from, and points nowhere else', async () => {
    openAt('#policies');
    expect(await screen.findByText(/Scheduled scans run only from the policies on this page/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Configuration Policies' })).toBeNull();
  });
});

describe('A scan of another organization', () => {
  it('shows nothing of it, asks for no findings, and says which organization to choose', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false, organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Birch' }] } as never);
    openAt(`#scans&scan=${SCAN}`);
    const drawer = await screen.findByTestId('sensitive-scan');
    expect(await within(drawer).findByText(/belongs to Northwind\. Choose that organization/)).toBeInTheDocument();
    expect(within(drawer).queryByText('WS-1')).toBeNull();
    expect(within(drawer).queryByText(/nothing new/)).toBeNull();
    expect(reportReads()).toEqual([]);
  });

  it('does not make up a name for an organization it cannot name', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false, organizations: [{ id: 'org-2', name: 'Birch' }] } as never);
    openAt(`#scans&scan=${SCAN}`);
    expect(await screen.findByText(/belongs to another organization/)).toBeInTheDocument();
  });
});

describe('How much a scan read', () => {
  const open = (agentSummary: object | undefined) => {
    routes['/sensitive-data/report'] = report([], 0);
    routes[`/sensitive-data/scans/${SCAN}`] = () => answer({ data: { ...scan, summary: { commandStatus: 'completed', findings: { total: 0 }, agentSummary } } });
    openAt(`#scans&scan=${SCAN}`);
  };
  const fact = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling;

  it('is no all-clear when it read nothing, and gives both numbers', async () => {
    open({ filesScanned: 0, filesSkipped: 1234 });
    expect(await screen.findByText('This scan read no files, so it says nothing about the data on the device.')).toBeInTheDocument();
    expect(fact('Files read')).toHaveTextContent('0');
    expect(fact('Files skipped')).toHaveTextContent('1,234');
    expect(screen.queryByText('This scan found no sensitive data.')).toBeNull();
  });

  it('is no all-clear when it skipped something', async () => {
    open({ filesScanned: 10, filesSkipped: 2 });
    expect(await screen.findByText(/found nothing in what it looked at/)).toBeInTheDocument();
    expect(screen.queryByText('This scan found no sensitive data.')).toBeNull();
  });

  it('is no all-clear when the device did not say how much it read', async () => {
    open(undefined);
    expect(await screen.findByText(/found nothing in what it looked at/)).toBeInTheDocument();
    expect(fact('Files read')).not.toHaveTextContent('0');
  });

  it('is an all-clear when it read files and skipped none', async () => {
    open({ filesScanned: 10, filesSkipped: 0 });
    expect(await screen.findByText('This scan found no sensitive data.')).toBeInTheDocument();
  });
});

describe('Someone who may only read', () => {
  const signIn = (permissions: object[] | undefined) => useAuthStore.setState({ user: { id: 'u1', permissions }, preferencesUnread: false } as never);

  it('gets the findings without the actions that the server refuses, and the reason', async () => {
    signIn([{ resource: 'devices', action: 'read' }]);
    openAt('#findings');
    await screen.findAllByText('/home/cards.csv');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept Risk' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    expect(screen.getByText(/do not have permission to run actions on devices/)).toBeInTheDocument();
  });

  it('gets the scans without New Scan, and the reason', async () => {
    signIn([{ resource: 'devices', action: 'read' }]);
    openAt('#scans');
    (await table()).getByRole('link', { name: 'Open scan 3f0c2b7e' });
    expect(screen.queryByRole('button', { name: 'New Scan' })).toBeNull();
    expect(screen.getByText(/do not have permission to run actions on devices/)).toBeInTheDocument();
  });

  it('is not told so before the permissions are known', async () => {
    signIn(undefined);
    openAt('#scans');
    (await table()).getByRole('link', { name: 'Open scan 3f0c2b7e' });
    expect(screen.queryByText(/do not have permission/)).toBeNull();
  });
});
