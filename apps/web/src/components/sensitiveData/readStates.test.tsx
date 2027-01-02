import '@/lib/i18n';
import type { ComponentType } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import CreateScanModal from './CreateScanModal';
import { useAuthStore } from '../../stores/auth';
import DashboardTab from './DashboardTab';
import FindingsTab from './FindingsTab';
import PoliciesTab from './PoliciesTab';
import ScansTab from './ScansTab';
import { answer, deferred, FAULTS, reads, refuse, serve, settle, type Handler } from '../security/readStatesTestKit';

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });

const finding = { id: 'f1', deviceId: 'd1', deviceName: 'host-1', filePath: '/home/a.txt', dataType: 'credential', patternId: 'p', risk: 'high', confidence: 0.9, status: 'open', lastSeenAt: null, createdAt: null };
const page = (rows: unknown[]) => () => answer({ data: rows, pagination: { page: 1, limit: 25, total: rows.length, totalPages: 1 } });
const scan = (status: string) => ({ id: 'scan-0001', orgId: 'o', deviceId: 'd1', deviceName: 'host-1', policyId: null, status, startedAt: null, completedAt: null, createdAt: null, summary: { agentSummary: { filesScanned: 10, filesSkipped: 0 } } as object });
const scans = (...rows: unknown[]) => () => answer({ data: rows });
const policy = { id: 'p1', name: 'Cards', orgId: 'o', detectionClasses: ['pci'], isActive: true, schedule: null, scope: {} };

interface Tab { name: string; Tab: ComponentType; url: string; /** Of the failure and its Retry. */ error: string; retry: string; full: Handler; shown: string; empty: RegExp }
const TABS: Tab[] = [
  { name: 'Findings', Tab: FindingsTab, url: '/sensitive-data/report', error: 'sensitive-findings-state-error', retry: 'sensitive-findings-state-retry', full: page([finding]), shown: '/home/a.txt', empty: /No findings|No matching|not been scanned/ },
  { name: 'Scans', Tab: ScansTab, url: '/sensitive-data/scans', error: 'sensitive-scans-error', retry: 'sensitive-scans-error-retry', full: scans(scan('completed')), shown: 'scan-000', empty: /No scans yet/ },
  { name: 'Policies', Tab: PoliciesTab, url: '/sensitive-data/policies', error: 'sensitive-policies-error', retry: 'sensitive-policies-error-retry', full: scans(policy), shown: 'Cards', empty: /No policies yet/ },
  { name: 'Dashboard', Tab: DashboardTab, url: '/sensitive-data/dashboard', error: 'sensitive-dashboard-error', retry: 'sensitive-dashboard-error-retry', full: () => answer({ data: { totals: { findings: 41, open: 7, criticalOpen: 2, remediated24h: 1 }, byDataType: {}, byRisk: {} } }), shown: '41', empty: /No data yet/ },
];

describe.each(TABS)('$name tab', ({ Tab, url, error, retry: retryId, full, shown, empty }) => {
  it.each(FAULTS)('shows only the failure after %s; Retry reads again and keeps the focus', async (_name, fault) => {
    const routes: Record<string, Handler> = { [url]: fault };
    serve(fetchWithAuth, routes);
    render(<Tab />);
    const retry = await screen.findByTestId(retryId);
    expect(screen.queryByText(empty)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    routes[url] = full;
    retry.focus();
    fireEvent.click(retry);
    expect((await screen.findAllByText(shown)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId(error)).toBeNull();
    expect(reads(fetchWithAuth, url)).toBe(2);
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('says that access is missing, without a Retry', async () => {
    serve(fetchWithAuth, { [url]: refuse });
    render(<Tab />);
    expect(await screen.findByTestId('sensitive-data-access-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.queryByText(empty)).toBeNull();
  });
});

describe('Findings: why there are none', () => {
  it('never scanned', async () => {
    serve(fetchWithAuth, { '/sensitive-data/report': page([]), '/sensitive-data/scans': scans() });
    render(<FindingsTab />);
    expect(await screen.findByTestId('sensitive-findings-never-scanned')).toHaveTextContent('Nothing has been scanned yet');
    expect(screen.queryByTestId('sensitive-findings-clean')).toBeNull();
    expect(screen.queryByTestId('sensitive-findings-no-match')).toBeNull();
  });

  it('is not clean while no scan has finished', async () => {
    serve(fetchWithAuth, { '/sensitive-data/report': page([]), '/sensitive-data/scans': scans(scan('failed'), scan('running')) });
    render(<FindingsTab />);
    expect(await screen.findByTestId('sensitive-findings-unfinished')).toBeInTheDocument();
    expect(screen.queryByTestId('sensitive-findings-clean')).toBeNull();
  });

  it('clean', async () => {
    serve(fetchWithAuth, { '/sensitive-data/report': page([]), '/sensitive-data/scans': scans(scan('completed')) });
    render(<FindingsTab />);
    expect(await screen.findByTestId('sensitive-findings-clean')).toHaveTextContent('No sensitive data found');
  });

  it.each([
    ['read nothing', { agentSummary: { filesScanned: 0, filesSkipped: 3 } }],
    ['skipped files', { agentSummary: { filesScanned: 10, filesSkipped: 3 } }],
    ['stopped early', { agentSummary: { filesScanned: 10, filesSkipped: 0, timedOut: true } }],
    ['did not say how much it read', {}],
  ])('is not clean when a finished scan %s', async (_name, summary) => {
    serve(fetchWithAuth, { '/sensitive-data/report': page([]), '/sensitive-data/scans': scans(scan('completed'), { ...scan('completed'), id: 'scan-0002', summary }) });
    render(<FindingsTab />);
    expect(await screen.findByTestId('sensitive-findings-partly')).toHaveTextContent('Nothing found in the files that were read');
    expect(screen.queryByTestId('sensitive-findings-clean')).toBeNull();
  });

  it('no match, with Clear', async () => {
    serve(fetchWithAuth, { '/sensitive-data/report': (url) => (url.includes('risk=low') ? page([])() : page([finding])()), '/sensitive-data/scans': scans(scan('completed')) });
    render(<FindingsTab />);
    await screen.findAllByText('/home/a.txt');
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'low' } });
    fireEvent.click(await screen.findByTestId('sensitive-findings-no-match-clear-filters'));
    expect((await screen.findAllByText('/home/a.txt')).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('combobox')[1]).toHaveValue('');
  });

  it.each(FAULTS)('claims neither when the scans could not be read (%s), and Retry reads only the scans', async (_name, fault) => {
    const routes: Record<string, Handler> = { '/sensitive-data/report': page([]), '/sensitive-data/scans': fault };
    serve(fetchWithAuth, routes);
    render(<FindingsTab />);
    const retry = await screen.findByTestId('sensitive-findings-scans-error-retry');
    expect(screen.queryByTestId('sensitive-findings-clean')).toBeNull();
    expect(screen.queryByTestId('sensitive-findings-never-scanned')).toBeNull();
    routes['/sensitive-data/scans'] = scans(scan('completed'));
    fireEvent.click(retry);
    expect(await screen.findByTestId('sensitive-findings-clean')).toBeInTheDocument();
    expect(reads(fetchWithAuth, '/sensitive-data/report')).toBe(1);
  });

  it('drops the answer of an older filter', async () => {
    const slow = deferred<Response>();
    serve(fetchWithAuth, { '/sensitive-data/report': (url) => (url.includes('risk=low') ? page([{ ...finding, id: 'f2', filePath: '/new.txt' }])() : slow.promise) });
    render(<FindingsTab />);
    fireEvent.change(screen.getAllByRole('combobox')[1]!, { target: { value: 'low' } });
    await screen.findAllByText('/new.txt');
    slow.resolve(page([finding])());
    await settle();
    expect(screen.getAllByText('/new.txt').length).toBeGreaterThan(0);
    expect(screen.queryByText('/home/a.txt')).toBeNull();
  });
});

describe.each([
  ['Scans', ScansTab, '/sensitive-data/scans', 'No scans yet.', 'devices:execute'],
  ['Policies', PoliciesTab, '/sensitive-data/policies', 'No policies yet.', 'devices:write'],
] as const)('%s: an empty list', (_name, Tab, url, none, permission) => {
  const signIn = (...permissions: string[]) => useAuthStore.setState({ user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })) } } as never);

  it('says only that there are none to a person who may not create one', async () => {
    signIn('devices:read');
    serve(fetchWithAuth, { [url]: scans() });
    render(<Tab />);
    expect(await screen.findByText(none)).toBeInTheDocument();
    expect(screen.queryByText(/to get started/)).toBeNull();
  });

  it('tells a person who may to create one', async () => {
    signIn(permission);
    serve(fetchWithAuth, { [url]: scans() });
    render(<Tab />);
    expect(await screen.findByText(/to get started/)).toBeInTheDocument();
  });
});

describe('Create scan: the choice of policies', () => {
  const options = () => answer({ data: [{ id: 'd1', hostname: 'host-1', displayName: null }], page: { hasMore: false, total: 1, nextCursor: null } });

  it.each(FAULTS)('says that the policies could not be read (%s), with Retry', async (_name, fault) => {
    const onCreated = vi.fn();
    const routes: Record<string, Handler> = {
      '/sensitive-data/policies': fault,
      '/devices/options': options,
      '/sensitive-data/scan': () => answer({ data: { scans: [] } }),
    };
    serve(fetchWithAuth, routes);
    render(<CreateScanModal onClose={() => {}} onCreated={onCreated} />);
    const retry = await screen.findByTestId('sensitive-scan-policies-retry');
    routes['/sensitive-data/policies'] = scans(policy);
    fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: 'Cards' })).toBeInTheDocument();
    expect(screen.queryByTestId('sensitive-scan-policies-failed')).toBeNull();
    expect(reads(fetchWithAuth, '/sensitive-data/policies')).toBe(2);
  });

  it('starts a scan without a policy although the policies could not be read', async () => {
    const onCreated = vi.fn();
    serve(fetchWithAuth, {
      '/sensitive-data/policies': FAULTS[0]![1],
      '/devices/options': options,
      '/sensitive-data/scan': () => answer({ data: { scans: [{ id: 's1' }] } }),
    });
    render(<CreateScanModal onClose={() => {}} onCreated={onCreated} />);
    await screen.findByTestId('sensitive-scan-policies-failed');
    fireEvent.click(await screen.findByLabelText(/host-1/));
    fireEvent.click(screen.getByRole('button', { name: 'Create Scan' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith([{ id: 's1' }]));
  });

  it('says that access to the policies is missing, without a Retry', async () => {
    serve(fetchWithAuth, { '/sensitive-data/policies': refuse, '/devices/options': options });
    render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByTestId('sensitive-scan-policies-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('sensitive-scan-policies-retry')).toBeNull();
  });
});
