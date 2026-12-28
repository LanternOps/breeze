/** The Threats page: what its numbers count, and the menus of a row. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('../shared/Toast', () => ({ showToast }));

import { useAuthStore } from '@/stores/auth';
import { answer, reads, serve, settle, type Handler } from './readStatesTestKit';
import { parseScansHash } from './scansHash';
import { pressFilter, threatFilterKeys } from './threatFilterTestKit';
import VulnerabilitiesPage from './VulnerabilitiesPage';

const DEVICE = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'devices', action })) } } as never);
const threat = (id: string, status = 'active') => ({
  id, deviceId: `d-${id}`, deviceName: `HOST-${id}`, name: `Threat-${id}`, category: 'trojan',
  severity: 'high', status, detectedAt: '2026-09-01T00:00:00Z', filePath: 'C:\\evil.exe',
});

let rows: ReturnType<typeof threat>[];
let act_: Handler;
const threats: Handler = (url) => {
  const query = new URL(url, 'http://x').searchParams;
  const shown = rows.filter((row) => !query.get('status') || row.status === query.get('status'));
  const count = (status: string) => shown.filter((row) => row.status === status).length;
  const all = { data: shown, pagination: { page: 1, limit: 50, total: shown.length, totalPages: 1 } };
  return answer(url.startsWith('/security/threats?')
    ? { ...all, summary: { total: shown.length, active: count('active'), quarantined: count('quarantined'), critical: 0 } }
    : all);
};
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url]) => url);
const tile = (label: string) => screen.getAllByText(label).map((el) => el.parentElement!).find((el) => /\d|—/.test(el.textContent ?? ''))!;
const table = () => screen.getByTestId('responsive-table-desktop');
const openMenu = (id: string) => {
  fireEvent.click(within(table()).getByTestId(`threat-menu-${id}`));
  return screen.getByRole('menu');
};

beforeEach(() => {
  window.history.replaceState(null, '', window.location.pathname);
  showToast.mockReset();
  signIn('read', 'execute');
  rows = [threat('1'), threat('2', 'quarantined')];
  act_ = () => answer({ data: {} });
  serve(fetchWithAuth, {
    '/security/threats/1/': (url, init) => act_(url, init),
    '/security/threats': threats,
    '/devices/d-1': () => answer({ id: 'd-1', hostname: 'HOST-1', displayName: null, status: 'online', osType: 'windows', orgId: 'o1', siteId: 's1' }),
  });
});
afterEach(() => vi.restoreAllMocks());

const show = async () => { render(<VulnerabilitiesPage />); await settle(); };

describe('The numbers of the Threats page', () => {
  it('say that they count the filtered threats once a filter is on, and only then', async () => {
    await show();
    expect(tile('Quarantined')).toHaveTextContent('1');
    expect(screen.queryByText('Matching the filters')).toBeNull();

    pressFilter('active');
    await settle();
    for (const label of ['Total', 'Critical', 'Active', 'Quarantined']) expect(tile(label)).toHaveTextContent('Matching the filters');
    expect(tile('Quarantined')).toHaveTextContent('0');
  });

  it('say why there is no number for one device', async () => {
    window.location.hash = `#${threatFilterKeys({ deviceId: DEVICE })}`;
    await show();
    expect(tile('Total')).toHaveTextContent('Matching the filters');
    expect(tile('Quarantined')).toHaveTextContent('—');
    expect(tile('Quarantined')).toHaveTextContent('Not counted for one device');
  });
});

describe('The menu of a threat', () => {
  it('opens the threat, with the way back to this list', async () => {
    window.location.hash = '#status=active';
    await show();
    const open = within(openMenu('1')).getByRole('menuitem', { name: 'Open threat' });
    const [path, hash] = open.getAttribute('href')!.split(/#(.*)/);
    expect(path).toBe('/security/scans');
    const state = parseScansHash(hash!);
    expect([state.tab, state.threat]).toEqual(['threats', '1']);
    expect(state.from).toContain('filters=');
  });

  it('asks before it quarantines this one threat, then sends it and marks the row', async () => {
    await show();
    fireEvent.click(within(openMenu('1')).getByRole('menuitem', { name: 'Quarantine' }));
    expect(screen.getByTestId('threat-action-dialog')).toHaveTextContent('Quarantine the threat on HOST-1?');
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await settle();
    expect(posts()).toEqual(['/security/threats/1/quarantine']);
    expect(screen.getAllByTestId('security-threat-sent-1')[0]).toHaveTextContent('Quarantine sent');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('a failure names the threat, and does not claim that it stays selected', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    act_ = () => answer({ error: 'No agent' }, 500);
    await show();
    fireEvent.click(within(openMenu('1')).getByRole('menuitem', { name: 'Remove' }));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await settle();
    const error = screen.getByTestId('vulnerabilities-action-error');
    expect(error).toHaveTextContent('Threat-1');
    expect(error).toHaveTextContent('No agent');
    expect(error).not.toHaveTextContent('selected');
  });

  it('says why a threat that is not active cannot be quarantined or removed', async () => {
    await show();
    const item = within(openMenu('2')).getByRole('menuitem', { name: /^Quarantine/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('Only an active threat can be quarantined or removed');
    fireEvent.click(item);
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
  });

  it('holds only Open for a person who may not run commands on devices', async () => {
    signIn('read');
    await show();
    expect(within(openMenu('1')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Open threat']);
  });

  it('is on the card of a narrow screen too', async () => {
    await show();
    expect(within(screen.getByTestId('responsive-table-cards')).getByTestId('threat-menu-1')).toBeInTheDocument();
  });
});

describe('The menu of the device', () => {
  it('stands beside its name and reads the device when it is opened', async () => {
    await show();
    expect(reads(fetchWithAuth, '/devices/d-1')).toBe(0);
    await act(async () => { fireEvent.click(within(table()).getByTestId('threat-device-menu-1')); });
    await settle();
    expect(reads(fetchWithAuth, '/devices/d-1')).toBeGreaterThan(0);
    expect(screen.getByRole('menu', { name: /HOST-1/ })).toBeInTheDocument();
  });
});
