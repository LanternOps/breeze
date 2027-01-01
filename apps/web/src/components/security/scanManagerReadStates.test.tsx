import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '@/stores/auth';
import SecurityScanManager from './SecurityScanManager';
import { answer, FAULTS, reads, refuse, serve, type Handler } from './readStatesTestKit';

const option = (id: string) => ({ id, hostname: id, displayName: null, osType: 'windows', status: 'online', siteId: 's', orgId: 'o' });
/** 150 devices: the endpoint sends the first ones, with the ids asked for. */
const options: Handler = (url) => {
  const query = new URL(url, 'http://x').searchParams;
  const search = query.get('search') ?? '';
  const include = (query.get('includeIds') ?? '').split(',').filter(Boolean);
  const all = Array.from({ length: 150 }, (_, i) => `pc-${String(i + 1).padStart(3, '0')}`).filter((id) => id.includes(search));
  const page = all.slice(0, 50);
  return answer({
    data: [...page, ...include.filter((id) => !page.includes(id))].map(option),
    page: { hasMore: all.length > 50, nextCursor: all.length > 50 ? 'c' : null, total: all.length, limit: 50 },
  });
};
const scan = (id: string, deviceId: string) => ({
  id, deviceId, deviceName: deviceId, scanType: 'quick', status: 'completed', startedAt: '2026-06-20T00:00:00Z',
  finishedAt: '2026-06-20T00:05:00Z', threatsFound: 0, durationSeconds: 300,
});
const EMPTY = /No scan history yet|No active scans/;

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('Scans: which devices to scan', () => {
  it('says that there are more devices than it shows, and finds one of them by search', async () => {
    serve(fetchWithAuth, { '/devices/options': options });
    render(<SecurityScanManager />);
    await screen.findByText('pc-001');
    expect(screen.queryByText('pc-140')).toBeNull();
    expect(screen.getByTestId('scan-devices-more')).toHaveTextContent('50 of 150');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'pc-140' } });
    expect(await screen.findByText('pc-140')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('scan-devices-more')).toBeNull());
  });

  it('keeps a chosen device while the search changes, and scans exactly the chosen ones', async () => {
    serve(fetchWithAuth, { '/devices/options': options });
    render(<SecurityScanManager />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /pc-002/ }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'pc-140' } });
    fireEvent.click(await screen.findByRole('checkbox', { name: /pc-140/ }));
    expect(await screen.findByRole('checkbox', { name: /pc-002/ })).toBeChecked();
    expect(screen.getByText('2 devices selected')).toBeInTheDocument();
    const start = screen.getByRole('button', { name: 'Start scan' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(
      fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url).sort(),
    ).toEqual(['/security/scan/pc-002', '/security/scan/pc-140']));
  });

  it('scans nothing that is only shown, and starts once for two presses', async () => {
    serve(fetchWithAuth, { '/devices/options': options });
    render(<SecurityScanManager />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /pc-002/ }));
    const start = screen.getByRole('button', { name: 'Start scan' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(start).toBeEnabled());
    expect(fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)).toEqual(['/security/scan/pc-002']);
  });

  it('single select leaves one device', async () => {
    serve(fetchWithAuth, { '/devices/options': options });
    render(<SecurityScanManager />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /pc-002/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /pc-003/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Single select' }));
    expect(screen.getByText('1 device selected')).toBeInTheDocument();
  });
});

describe('Scans: a chosen device that has left the list', () => {
  /** pc-002 is gone once `gone` is set: neither listed nor given for its id. */
  const listWithout = (state: { gone: boolean; fail?: Handler }): Handler => (url) => {
    if (state.fail) return state.fail(url);
    const include = (new URL(url, 'http://x').searchParams.get('includeIds') ?? '').split(',').filter(Boolean);
    const ids = [...new Set(['pc-001', 'pc-002', 'pc-003', ...include])].filter((id) => !(state.gone && id === 'pc-002'));
    return answer({ data: ids.map(option), page: { hasMore: false, nextCursor: null, total: ids.length, limit: 50 } });
  };
  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url);

  /** A new search reads the list again. */
  const readAgain = (text: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } });
  const choose = async (...names: string[]) => {
    await screen.findByRole('checkbox', { name: /pc-002/ });
    for (const name of names) fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(name) }));
  };

  it('a custom scan without a file or folder says so at the field and starts nothing; with one it starts', async () => {
    serve(fetchWithAuth, { '/devices/options': listWithout({ gone: false }) });
    render(<SecurityScanManager />);
    await choose('pc-003');
    fireEvent.change(screen.getByLabelText('Scan type'), { target: { value: 'custom' } });
    const field = screen.getByLabelText('Custom path');
    expect(field).not.toHaveAttribute('aria-invalid');
    fireEvent.change(field, { target: { value: '  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start scan' }));
    // The sentence of the server.
    expect(await screen.findByText('A custom scan needs a file or folder. Enter the file or folder to scan.')).toBeInTheDocument();
    expect(field).toBeInvalid();
    expect(field).toHaveAccessibleDescription('A custom scan needs a file or folder. Enter the file or folder to scan.');
    expect(field).toHaveFocus();
    expect(posts()).toEqual([]);

    fireEvent.change(field, { target: { value: '/srv' } });
    expect(screen.queryByText('A custom scan needs a file or folder. Enter the file or folder to scan.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => expect(posts()).toEqual(['/security/scan/pc-003']));
    const sent = fetchWithAuth.mock.calls.find(([url]) => url === '/security/scan/pc-003')![1] as RequestInit;
    expect(JSON.parse(String(sent.body))).toEqual({ scanType: 'custom', paths: ['/srv'] });
  });

  it('is neither counted nor scanned', async () => {
    const state = { gone: false };
    serve(fetchWithAuth, { '/devices/options': listWithout(state) });
    render(<SecurityScanManager />);
    await choose('pc-002', 'pc-003');
    expect(screen.getByText('2 devices selected')).toBeInTheDocument();
    state.gone = true;
    readAgain('pc');
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: /pc-002/ })).toBeNull());
    expect(screen.getByText('1 device selected')).toBeInTheDocument();
    const start = screen.getByRole('button', { name: 'Start scan' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(posts()).toEqual(['/security/scan/pc-003']));
  });

  it('leaves nothing to start when it was the only one', async () => {
    const state = { gone: false };
    serve(fetchWithAuth, { '/devices/options': listWithout(state) });
    render(<SecurityScanManager />);
    await choose('pc-002');
    state.gone = true;
    readAgain('pc');
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: /pc-002/ })).toBeNull());
    expect(screen.getByText('0 devices selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start scan' })).toBeDisabled();
  });

  it('keeps the whole choice while the list cannot be read, and starts nothing until it is', async () => {
    const state: { gone: boolean; fail?: Handler } = { gone: false };
    serve(fetchWithAuth, { '/devices/options': listWithout(state) });
    render(<SecurityScanManager />);
    await choose('pc-002', 'pc-003');
    state.fail = FAULTS[0]![1];
    readAgain('pc');
    const start = screen.getByRole('button', { name: 'Start scan' });
    expect(start).toBeDisabled();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByText('2 devices selected')).toBeInTheDocument();
    expect(start).toBeDisabled();
    state.fail = undefined;
    fireEvent.click(retry);
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(posts().sort()).toEqual(['/security/scan/pc-002', '/security/scan/pc-003']));
  });
});

describe('Scans: the history', () => {
  const ENDED = '/security/scans?state=ended';

  it.each(FAULTS)('shows the failure in its place after %s, with Retry, and a scan can still be started', async (_name, fault) => {
    const routes: Record<string, Handler> = { '/devices/options': options, '/security/scans?': fault };
    serve(fetchWithAuth, routes);
    render(<SecurityScanManager />);
    const retry = await screen.findByTestId('security-scan-history-error-retry');
    expect(screen.queryByText(EMPTY)).toBeNull();
    fireEvent.click(await screen.findByRole('checkbox', { name: /pc-002/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start scan' })).toBeEnabled());
    routes['/security/scans?'] = () => answer({ data: [scan('s1', 'dev-1')] });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByTestId('scan-history-table')).toBeInTheDocument();
    expect(screen.queryByTestId('security-scan-history-error')).toBeNull();
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('claims no empty history while it is read', async () => {
    serve(fetchWithAuth, { '/devices/options': options, '/security/scans?': () => new Promise(() => {}) });
    render(<SecurityScanManager />);
    await screen.findByText('pc-001');
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('reads both lists again once a scan was started', async () => {
    serve(fetchWithAuth, { '/devices/options': options });
    render(<SecurityScanManager />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /pc-002/ }));
    const start = screen.getByRole('button', { name: 'Start scan' });
    await waitFor(() => expect(start).toBeEnabled());
    const before = reads(fetchWithAuth, ENDED);
    fireEvent.click(start);
    await waitFor(() => expect(reads(fetchWithAuth, ENDED)).toBe(before + 1));
    expect(reads(fetchWithAuth, '/security/scans?state=active')).toBe(before + 1);
  });

  it('a refusal says that access is missing', async () => {
    serve(fetchWithAuth, { '/devices/options': options, '/security/scans?': refuse });
    render(<SecurityScanManager />);
    expect(await screen.findByTestId('security-scan-manager-denied')).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });
});
