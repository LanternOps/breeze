import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();

// Partial mock: the Sweeps tab pulls in the sweep dialog -> orgStore, which
// needs the module's other real exports (registerOrgIdProvider).
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

import SecurityScansPage from './SecurityScansPage';
import { watchMoves } from './moveTestKit';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { threatsHrefFromOld } from './threats/oldThreatLinks';

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockResolvedValue(makeJsonResponse({ data: [] }));
});

describe('SecurityScansPage', () => {
  it('shows the Scans tab by default', async () => {
    window.location.hash = '';
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('security-scans-tab-scans')).toBeTruthy();
    expect(screen.getByTestId('security-scan-manager')).toBeTruthy();
  });

  it('writes the hash when the tab changes, and never a query param', async () => {
    window.location.hash = '';
    render(<SecurityScansPage />);
    fireEvent.click(screen.getByTestId('security-scans-tab-sweeps'));
    await waitFor(() => expect(window.location.hash).toBe('#sweeps'));
    expect(window.location.search).toBe('');
  });

  it('Back leads to the tab before, on an entry the router knows', async () => {
    window.history.replaceState({ index: 3, scrollX: 0, scrollY: 0 }, '', window.location.pathname);
    render(<SecurityScansPage />);
    fireEvent.click(screen.getByTestId('security-scans-tab-sweeps'));
    expect(await screen.findByTestId('sweeps-panel')).toBeTruthy();
    // Without a state the router ignores Back, and the address changes alone.
    await waitFor(() => expect(window.history.state).toMatchObject({ index: expect.any(Number) }));
    act(() => window.history.back());
    expect(await screen.findByTestId('security-scan-manager')).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('opens the Sweeps tab from the hash and the selected group survives a reload', async () => {
    const GROUP = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
    fetchWithAuth.mockImplementation(async (url: string) =>
      url.startsWith('/security/sweeps/groups/')
        ? makeJsonResponse({ data: { groupId: GROUP, sweeps: [], targeted: 0, progress: {} } })
        : makeJsonResponse({ data: [] }),
    );
    window.location.hash = `#sweeps&group=${GROUP}`;
    const first = render(<SecurityScansPage />);
    expect(await screen.findByTestId('sweep-group-detail')).toBeTruthy();
    expect(screen.queryByTestId('security-scan-manager')).toBeNull();
    expect(fetchWithAuth.mock.calls.some(([u]) => u === `/security/sweeps/groups/${GROUP}`)).toBe(true);

    // "Reload": a fresh mount reads the same hash and lands on the same group.
    first.unmount();
    fetchWithAuth.mockClear();
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('sweep-group-detail')).toBeTruthy();
    expect(fetchWithAuth.mock.calls.some(([u]) => u === `/security/sweeps/groups/${GROUP}`)).toBe(true);
    expect(window.location.hash).toBe(`#sweeps&group=${GROUP}`);
  });

  it('the Sweeps tab writes #sweeps, and Scans stays bare', async () => {
    window.location.hash = '';
    render(<SecurityScansPage />);
    fireEvent.click(screen.getByTestId('security-scans-tab-sweeps'));
    await waitFor(() => expect(window.location.hash).toBe('#sweeps'));
    expect(await screen.findByTestId('sweeps-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('security-scans-tab-scans'));
    await waitFor(() => expect(window.location.hash).toBe('#scans'));
    expect(screen.getByTestId('security-scan-manager')).toBeTruthy();
    expect(window.location.search).toBe('');
  });

  it('has two tabs, Scans and Sweeps', async () => {
    window.location.hash = '';
    render(<SecurityScansPage />);
    await screen.findByTestId('security-scan-manager');
    expect(screen.getAllByTestId(/^security-scans-tab-/).map((tab) => tab.textContent)).toEqual(['Scans', 'Sweeps']);
  });

  it('back/forward between tabs follows the hash', async () => {
    window.location.hash = '#sweeps';
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('sweeps-panel')).toBeTruthy();
    act(() => {
      window.location.hash = '#scans';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('security-scan-manager')).toBeTruthy();
  });

  it('uses no prohibited positioning language', () => {
    render(<SecurityScansPage />);
    const text = document.body.textContent ?? '';
    for (const banned of ['EDR', 'antivirus', 'Antivirus', 'real-time', 'Real-time', 'prevention']) {
      expect(text).not.toContain(banned);
    }
  });
});

describe('an old link to the Threats tab', () => {
  const PATH = '/security/scans';
  const THREAT = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
  const critical = `threats.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'severity', operator: 'equals', value: 'critical' }] })}`;
  const OLD = [
    ['the tab', '#threats'],
    ['a filter and a page', `#threats&page=2&${critical}`],
    ['an open threat', `#threats&threat=${THREAT}`],
    ['a threat opened from the old Threats page', `#threats&threat=${THREAT}&from=${encodeURIComponent('#status=active')}`],
  ] as const;
  let moves: ReturnType<typeof watchMoves>;
  beforeEach(() => {
    window.history.replaceState(null, '', PATH);
    moves = watchMoves();
  });
  afterEach(() => {
    moves.restore();
    window.history.replaceState(null, '', '/');
  });
  const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const nothingOfTheOldPage = () => {
    expect(screen.queryByTestId('security-scan-manager')).toBeNull();
    expect(screen.queryByTestId('security-threat-list')).toBeNull();
    expect(screen.queryByTestId('security-threat-detail')).toBeNull();
  };

  it.each(OLD)('%s: moves once to the threat list, before anything is drawn or read', async (_name, hash) => {
    window.history.replaceState(null, '', PATH + hash);
    render(<SecurityScansPage />);
    nothingOfTheOldPage();
    await settled();
    expect(moves.replace.mock.calls).toEqual([[threatsHrefFromOld(PATH, hash)]]);
    expect(window.location.pathname).toBe('/security/threats');
    nothingOfTheOldPage();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('names the threat it opens, the filter and the page', () => {
    expect(threatsHrefFromOld(PATH, OLD[1][1])).toContain('findings.page=2');
    expect(new URLSearchParams(threatsHrefFromOld(PATH, OLD[2][1])!.split('#')[1]).get('open')).toBe(`breeze:${THREAT}`);
  });

  it.each(OLD)('%s, followed on the open page: moves once, and Back is the page before', async (_name, hash) => {
    window.history.pushState({ index: 3, scrollX: 0, scrollY: 0 }, '', `${PATH}#scans`);
    const steps = window.history.length;
    render(<SecurityScansPage />);
    expect(screen.getByTestId('security-scan-manager')).toBeTruthy();
    act(() => { window.location.hash = hash; });
    await waitFor(() => expect(moves.replace).toHaveBeenCalled());
    await settled();
    expect(moves.replace.mock.calls).toEqual([[threatsHrefFromOld(PATH, hash)]]);
    nothingOfTheOldPage();
    expect(window.history.length).toBe(steps + 1);

    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname + window.location.hash).toBe(`${PATH}#scans`));
    expect(await screen.findByTestId('security-scan-manager')).toBeTruthy();
    await settled();
    expect(moves.replace).toHaveBeenCalledTimes(1);
  });

  it('shows the page again when the browser brings it back as it was left', async () => {
    window.history.replaceState(null, '', `${PATH}#threats`);
    render(<SecurityScansPage />);
    nothingOfTheOldPage();
    window.history.replaceState(null, '', PATH);
    act(() => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
    expect(await screen.findByTestId('security-scan-manager')).toBeTruthy();
    expect(moves.replace).toHaveBeenCalledTimes(1);
  });

  it('comes back on the tab of its address, not on that of the link that left it', async () => {
    // The browser leaves the old address in place until the next page is there.
    moves.replace.mockImplementation(() => {});
    window.history.replaceState(null, '', `${PATH}#threats`);
    render(<SecurityScansPage />);
    window.history.replaceState(null, '', `${PATH}#sweeps`);
    act(() => { window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })); });
    expect(await screen.findByTestId('sweeps-panel')).toBeTruthy();
  });

  it('leaves the address of another page alone, on Back while this one is still there', async () => {
    render(<SecurityScansPage />);
    window.history.replaceState(null, '', '/devices#threats');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await settled();
    expect(moves.replace).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/devices');
  });

  it.each(['', '#scans&state=ended', '#sweeps', `#sweeps&group=${THREAT}`])('%s stays on the page', async (hash) => {
    window.history.replaceState(null, '', PATH + hash);
    render(<SecurityScansPage />);
    await settled();
    expect(moves.replace).not.toHaveBeenCalled();
    expect(window.location.pathname + window.location.hash).toBe(PATH + hash);
  });
});
