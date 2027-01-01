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
import { answer, deferred, reads, serve, settle, type Handler } from './readStatesTestKit';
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

  it('offers Restore for a quarantined threat, as its own page does, asks, sends it and marks the row', async () => {
    await show();
    const names = within(openMenu('2')).getAllByRole('menuitem').map((item) => item.textContent);
    expect(names).toEqual(['Open threat', 'Restore']);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }));
    expect(screen.getByTestId('threat-action-dialog')).toHaveTextContent('Restore the file on HOST-2?');
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await settle();
    expect(posts()).toEqual(['/security/threats/2/restore']);
    expect(screen.getAllByTestId('security-threat-sent-2')[0]).toHaveTextContent('Restore sent, not confirmed by the device yet');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Restore queued. The device will report back.' }));
    // Once the device has done it, the mark goes.
    rows = [threat('1'), threat('2', 'restored')];
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await settle();
    expect(screen.queryByTestId('security-threat-sent-2')).toBeNull();
  });

  // #3695: the server refuses it, because Defender does not say where it keeps the file.
  it('offers no restore for a file that Defender holds', async () => {
    rows = [{ ...threat('2', 'quarantined'), providerId: 'windows_defender' } as ReturnType<typeof threat>];
    await show();
    expect(within(openMenu('2')).getAllByRole('menuitem')).toHaveLength(1);
  });

  it.each(['removed', 'restored'])('offers no action for a %s threat', async (status) => {
    rows = [threat('3', status)];
    await show();
    expect(within(openMenu('3')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Open threat']);
  });

  it('holds only Open for a person who may not run commands on devices', async () => {
    signIn('read');
    await show();
    expect(within(openMenu('1')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Open threat']);
  });

  it('takes no action on the threats of the former page while the next one is read', async () => {
    const gate = deferred<void>();
    const page: Handler = async (url) => {
      const number = Number(new URL(url, 'http://x').searchParams.get('page'));
      if (number === 2) await gate.promise;
      return answer({ data: [threat(number === 2 ? '9' : '1')], pagination: { page: number, limit: 50, total: 60, totalPages: 2 } });
    };
    serve(fetchWithAuth, { '/security/threats': page });
    await show();
    fireEvent.click(within(table()).getByRole('checkbox', { name: 'Select threat Threat-1' }));
    fireEvent.click(screen.getByTestId('security-vulnerabilities-pager-next'));
    await settle();
    expect(within(openMenu('1')).getByRole('menuitem', { name: /^Remove/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('threats-bulk-remove')).toHaveAttribute('aria-disabled', 'true');
    expect(within(table()).getByRole('checkbox', { name: 'Select threat Threat-1' })).toBeDisabled();
    await act(async () => { gate.resolve(); });
    await settle();
    expect(within(openMenu('9')).getByRole('menuitem', { name: 'Remove' })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('is on the card of a narrow screen too', async () => {
    await show();
    expect(within(screen.getByTestId('responsive-table-cards')).getByTestId('threat-menu-1')).toBeInTheDocument();
  });
});

describe('Ticking threats', () => {
  it('is not offered to a person who may not run commands on devices', async () => {
    signIn('read');
    await show();
    expect(screen.getAllByTestId('security-threat-link-1').length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('checkbox')).toEqual([]);
  });

  it('offers for the ticked threats what the menu of an active one offers', async () => {
    await show();
    fireEvent.click(within(table()).getByRole('checkbox', { name: 'Select threat Threat-1' }));
    expect(screen.getByTestId('threats-bulk-quarantine')).toHaveTextContent('Quarantine');
    expect(screen.getByTestId('threats-bulk-remove')).toHaveTextContent('Remove');
    expect(screen.queryByTestId('threats-bulk-restore')).toBeNull();
    expect(within(table()).getByRole('checkbox', { name: 'Select threat Threat-2' })).toBeDisabled();
  });
});

describe('Two files that match one rule on one device', () => {
  const LONG = 'C:\\Users\\Public\\Documents\\Quarterly\\Archive\\2026\\Invoices\\first.exe';
  beforeEach(() => {
    rows = [
      { ...threat('1'), name: 'EICAR', filePath: LONG },
      { ...threat('2'), name: 'EICAR', deviceId: 'd-1', deviceName: 'HOST-1', filePath: 'D:\\drop\\second.exe' },
    ];
  });

  it('are told apart in the row, with the whole path on focus and on hover', async () => {
    await show();
    const [first, second] = ['1', '2'].map((id) => within(table()).getByTestId(`threat-path-${id}`));
    expect(second).toHaveTextContent('D:\\drop\\second.exe');
    expect(first!.querySelector('[aria-hidden]')!.textContent!.length).toBeLessThan(LONG.length);
    expect(first!.querySelector('[aria-hidden]')).toHaveTextContent(/first\.exe$/);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.focus(first!);
    expect(screen.getByRole('tooltip')).toHaveTextContent(LONG);
    fireEvent.keyDown(first!, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(first!);
    expect(screen.getByRole('tooltip')).toHaveTextContent(LONG);
    fireEvent.mouseLeave(first!);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(within(screen.getByTestId('responsive-table-cards')).getByTestId('threat-path-2')).toHaveTextContent('second.exe');
  });

  it('are told apart in the question, by the whole path', async () => {
    await show();
    fireEvent.click(within(openMenu('1')).getByRole('menuitem', { name: 'Remove' }));
    const question = screen.getByTestId('threat-action-dialog');
    expect(question).toHaveTextContent(LONG);
    expect(question).not.toHaveTextContent('second.exe');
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
