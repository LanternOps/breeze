/** What the page says about its numbers, dates and actions. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('../../hooks/useDeviceOptions', () => ({
  useDeviceOptions: () => ({
    options: [{ id: 'dev-1', hostname: 'alpha-pc', displayName: 'Alpha PC', status: 'online', osType: 'windows', siteId: null, siteName: null }],
    page: { hasMore: false }, state: 'ready', error: null, canSubmit: true, loadMore: async () => {}, retry: () => {},
  }),
}));

import { useAuthStore } from '../../stores/auth';
import { formatDate } from '@/lib/dateTimeFormat';
import { answer, serve } from '../security/readStatesTestKit';
import CreateScanModal from './CreateScanModal';
import DashboardTab from './DashboardTab';
import FindingsTab from './FindingsTab';
import PoliciesTab from './PoliciesTab';
import ScansTab from './ScansTab';

const at = '2026-03-01T12:00:00.000Z';
const success = (message: string) => expect(showToast).toHaveBeenCalledWith({ type: 'success', message });
beforeEach(() => showToast.mockReset());

describe('Sensitive data says what it shows', () => {
  it('names the charts for what they count: closed findings too', async () => {
    serve(fetchWithAuth, { '/sensitive-data/dashboard': () => answer({ data: { totals: { findings: 9, open: 1, criticalOpen: 1, remediated24h: 0, averageOpenAgeHours: 1 }, byDataType: { pci: 9 }, byRisk: { high: 9 } } }) });
    render(<DashboardTab />);
    expect(await screen.findByText('All findings by data type, open and closed')).toBeInTheDocument();
    expect(screen.getByText('All findings by risk, open and closed')).toBeInTheDocument();
  });

  it('calls the date of a finding what it is: when the file was last seen', async () => {
    serve(fetchWithAuth, { '/sensitive-data/report': () => answer({ data: [{ id: 'f1', deviceId: 'd1', deviceName: 'WS-1', filePath: '/a', dataType: 'pii', risk: 'high', confidence: 1, status: 'open', lastSeenAt: at }], pagination: { page: 1, limit: 25, total: 1, totalPages: 1 } }) });
    render(<FindingsTab />);
    expect(await screen.findByRole('columnheader', { name: 'Last seen' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Found' })).toBeNull();
    expect(screen.getAllByText(formatDate(at)).length).toBeGreaterThan(0);
  });

  it('says that it lists only the newest scans when there may be more', async () => {
    const scans = (count: number) => () => answer({ data: Array.from({ length: count }, (_, i) => ({ id: `scan-${i}`, orgId: 'o', deviceId: 'd', status: 'completed', startedAt: at, completedAt: at, createdAt: at })) });
    serve(fetchWithAuth, { '/sensitive-data/scans': scans(200) });
    const full = render(<ScansTab />);
    expect(await screen.findByText(/newest 200 scans/)).toBeInTheDocument();
    full.unmount();
    serve(fetchWithAuth, { '/sensitive-data/scans': scans(1) });
    render(<ScansTab />);
    await screen.findAllByText('scan-0');
    expect(screen.queryByText(/newest/)).toBeNull();
  });

  it.each([
    ['says how many scans were started', { scans: [{ id: 's1' }] }, 'Scans started: 1'],
    ['names the devices it could not scan', { scans: [{ id: 's1' }], skippedDeviceIds: ['x', 'y'] }, 'Scans started: 1. Devices skipped: 2'],
  ])('%s', async (_name, data, message) => {
    serve(fetchWithAuth, { '/sensitive-data/scan': (_url, init) => answer(init?.method === 'POST' ? { data } : { data: [] }) });
    render(<CreateScanModal onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /Alpha PC/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Scan' }));
    await waitFor(() => success(message));
  });

  it.each([[true, 'Policy "Nightly" switched off'], [false, 'Policy "Nightly" switched on']])('says that a policy was switched (active: %s)', async (isActive, message) => {
    serve(fetchWithAuth, { '/sensitive-data/policies': () => answer({ data: [{ id: 'p1', orgId: 'o', name: 'Nightly', detectionClasses: ['pci'], scope: {}, schedule: null, isActive }] }) });
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }] } } as never);
    render(<PoliciesTab />);
    fireEvent.click((await screen.findAllByRole('switch', { name: /Nightly/ }))[0]!);
    await waitFor(() => success(message));
  });
});
