import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToastMock } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToastMock: vi.fn(),
}));

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

import ThreatDetail from './ThreatDetail';
import ThreatList from './ThreatList';

const fetchWithAuthMock = fetchWithAuth;

function ok(body: unknown) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => body } as Response;
}

function makeJsonResponse(payload: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: async () => payload,
  } as Response;
}

const threatFixture = {
  id: 't1',
  deviceId: 'dev-1',
  deviceName: 'Workstation 1',
  name: 'Emotet',
  category: 'trojan',
  severity: 'critical',
  status: 'active',
  detectedAt: '2026-06-20T00:00:00Z',
  filePath: 'C:\\temp\\evil.exe',
};

type ThreatFixture = {
  id: string;
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  name: string;
  category: string;
  severity: string;
  status: string;
  detectedAt: string;
  filePath: string;
};

function routeFetch(rows: ThreatFixture[] = []) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url.startsWith('/security/threats')) {
      return Promise.resolve(ok({ data: rows }));
    }
    return Promise.resolve(ok({ data: [] }));
  });
}

function getThreatUrls() {
  return fetchWithAuth.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/security/threats'));
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToastMock.mockClear();
});

describe('ThreatList', () => {
  it('renders threats returned by the API with the default (all) filters', async () => {
    routeFetch([
      {
        id: 't1',
        deviceId: 'dev-1',
        deviceName: 'Workstation 1',
        name: 'Emotet',
        category: 'trojan',
        severity: 'critical',
        status: 'active',
        detectedAt: '2026-06-20T00:00:00Z',
        filePath: 'C:\\temp\\evil.exe',
      },
      {
        id: 't2',
        deviceId: 'dev-2',
        deviceName: 'Workstation 2',
        name: 'Blocked script',
        category: 'script',
        severity: 'medium',
        status: 'quarantined',
        detectedAt: '2026-06-21T00:00:00Z',
        filePath: 'C:\\temp\\script.ps1',
      },
    ]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    expect(await desktop.findByText('Emotet')).toBeInTheDocument();
    expect(desktop.getByText('Blocked script')).toBeInTheDocument();
    expect(desktop.queryByText('No threats found.')).toBeNull();
  });

  it('omits severity/status params on the initial (all) fetch and adds them once selected', async () => {
    routeFetch([
      {
        id: 't1',
        deviceId: 'dev-1',
        deviceName: 'Workstation 1',
        name: 'Emotet',
        category: 'trojan',
        severity: 'critical',
        status: 'active',
        detectedAt: '2026-06-20T00:00:00Z',
        filePath: 'C:\\temp\\evil.exe',
      },
    ]);

    render(<ThreatList />);

    await waitFor(() => expect(getThreatUrls().length).toBeGreaterThan(0));
    const initialUrl = getThreatUrls()[0];
    const initialParams = new URL(initialUrl, 'http://localhost').searchParams;
    expect(initialParams.get('severity')).toBeNull();
    expect(initialParams.get('status')).toBeNull();

    fetchWithAuth.mockClear();
    const selects = screen.getAllByRole('combobox');
    const [severitySelect, statusSelect] = selects;

    fireEvent.change(severitySelect, { target: { value: 'high' } });
    fireEvent.change(statusSelect, { target: { value: 'quarantined' } });

    await waitFor(() => {
      const latestUrl = getThreatUrls().at(-1) ?? '';
      const params = new URL(latestUrl, 'http://localhost').searchParams;
      expect(params.get('severity')).toBe('high');
      expect(params.get('status')).toBe('quarantined');
    });

    fetchWithAuth.mockClear();
    fireEvent.change(severitySelect, { target: { value: 'all' } });
    fireEvent.change(statusSelect, { target: { value: 'all' } });

    await waitFor(() => {
      const latestUrl = getThreatUrls().at(-1) ?? '';
      const params = new URL(latestUrl, 'http://localhost').searchParams;
      expect(params.get('severity')).toBeNull();
      expect(params.get('status')).toBeNull();
    });
  });

  it('shows all fetched threats when the device filter is left at "all"', async () => {
    routeFetch([
      {
        id: 't1',
        deviceId: 'dev-1',
        deviceName: 'Workstation 1',
        name: 'Emotet',
        category: 'trojan',
        severity: 'critical',
        status: 'active',
        detectedAt: '2026-06-20T00:00:00Z',
        filePath: 'C:\\temp\\evil.exe',
      },
      {
        id: 't2',
        deviceId: 'dev-2',
        deviceName: 'Workstation 2',
        name: 'Blocked script',
        category: 'script',
        severity: 'medium',
        status: 'quarantined',
        detectedAt: '2026-06-21T00:00:00Z',
        filePath: 'C:\\temp\\script.ps1',
      },
    ]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByText('Emotet');
    await desktop.findByText('Blocked script');

    const selects = screen.getAllByRole('combobox');
    const deviceSelect = selects[2];
    expect(deviceSelect).toHaveValue('all');
  });

  it('toasts when a quarantine action fails', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [threatFixture] }));
    fetchWithAuthMock.mockResolvedValueOnce(
      makeJsonResponse({ error: 'device offline' }, false, 409),
    );
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [threatFixture] }));

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('threat-row-select-t1'));
    fireEvent.click(screen.getByTestId('threat-bulk-quarantine'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error' }),
    ));
  });

  // #6685 -- "{{count}} threats match your filters" had no singular form, so
  // one matching threat read "1 threats match your filters".
  it('pluralises the match count correctly for exactly one threat', async () => {
    routeFetch([threatFixture]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByText('Emotet');

    expect(screen.getByText('1 threat matches your filters')).toBeInTheDocument();
    expect(screen.queryByText('1 threats match your filters')).toBeNull();
  });

  it('pluralises the match count correctly for multiple threats', async () => {
    routeFetch([
      threatFixture,
      { ...threatFixture, id: 't2', name: 'Blocked script' },
    ]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByText('Emotet');

    expect(screen.getByText('2 threats match your filters')).toBeInTheDocument();
  });

  // #6685 -- status/severity rendered the raw lowercase enum value instead of
  // a human label (translated, not just CSS text-transform).
  it('renders human-readable status and severity labels, not raw enum values', async () => {
    routeFetch([threatFixture]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByText('Emotet');

    expect(desktop.getByText('Active')).toBeInTheDocument();
    expect(desktop.getByText('Critical')).toBeInTheDocument();
    expect(desktop.queryByText('active')).toBeNull();
    expect(desktop.queryByText('critical')).toBeNull();
  });

  it('toasts on success', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [threatFixture] }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: { id: threatFixture.id } }));
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [threatFixture] }));

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('threat-row-select-t1'));
    fireEvent.click(screen.getByTestId('threat-bulk-quarantine'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' }),
    ));
  });
});

describe('ThreatList asks before it acts', () => {
  const two = [threatFixture, { ...threatFixture, id: 't2', name: 'Blocked script' }];
  const posts = () => fetchWithAuthMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url);

  it.each([
    ['quarantine', /moves the file into quarantine/i, 'Quarantine 2 threats?'],
    ['remove', /deletes the file from its disk/i, 'Remove 2 threats?'],
  ])('%s: number, names and what happens, and nothing sent before the answer', async (action, effect, title) => {
    routeFetch(two);
    render(<ThreatList />);
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('threat-row-select-t1'));
    fireEvent.click(desktop.getByTestId('threat-row-select-t2'));
    fireEvent.click(screen.getByTestId(`threat-bulk-${action}`));
    const dialog = screen.getByTestId('threat-action-dialog');
    expect(dialog).toHaveTextContent(title);
    expect(dialog).toHaveTextContent(effect);
    expect(dialog).toHaveTextContent('“Emotet” on');
    expect(dialog).toHaveTextContent('“Blocked script” on');
    expect(posts()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(posts()).toEqual([]);

    fireEvent.click(screen.getByTestId(`threat-bulk-${action}`));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(posts()).toEqual([`/security/threats/t1/${action}`, `/security/threats/t2/${action}`]));
  });

  it('a batch holds every threat it named, also the ones it has not reached yet', async () => {
    const sent: Array<{ url: string; settle: (r: Response) => void }> = [];
    fetchWithAuthMock.mockImplementation((async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>((settle) => sent.push({ url, settle }));
      if (url.includes('/details')) return makeJsonResponse({ data: { threat: two[1], rule: null } });
      return makeJsonResponse({ data: two });
    }) as never);
    render(<><ThreatList /><ThreatDetail threatId="t2" /></>);
    const desktop = within((await screen.findAllByTestId('responsive-table-desktop'))[0]);
    fireEvent.click(await desktop.findByTestId('threat-row-select-t1'));
    fireEvent.click(desktop.getByTestId('threat-row-select-t2'));
    const remove = await screen.findByRole('button', { name: 'Remove' });
    fireEvent.click(screen.getByTestId('threat-bulk-quarantine'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(remove).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(remove);
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();

    sent[0].settle(makeJsonResponse({ data: {} }));
    await waitFor(() => expect(sent).toHaveLength(2));
    sent[1].settle(makeJsonResponse({ data: {} }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove' })).toHaveAttribute('aria-disabled', 'false'));
    expect(sent.map(({ url }) => url)).toEqual(['/security/threats/t1/quarantine', '/security/threats/t2/quarantine']);
  });

  it('only an active threat can be ticked: the others have no such file any more', async () => {
    routeFetch([threatFixture, { ...threatFixture, id: 't2', status: 'quarantined' }]);
    render(<ThreatList />);
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    expect(await desktop.findByTestId('threat-row-select-t2')).toBeDisabled();
    fireEvent.click(desktop.getAllByRole('checkbox')[0]);
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('takes no second question while a request is being sent, and reads with the filters of that moment', async () => {
    let settle!: (r: Response) => void;
    fetchWithAuthMock.mockImplementation((async (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Promise<Response>((resolve) => { settle = resolve; }) : makeJsonResponse({ data: two })) as never);
    render(<ThreatList />);
    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await desktop.findByTestId('threat-row-select-t1'));
    fireEvent.click(screen.getByTestId('threat-bulk-quarantine'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(settle).toBeDefined());
    expect(screen.getByTestId('threat-bulk-remove')).toHaveAttribute('aria-disabled', 'true');

    fireEvent.change(screen.getByDisplayValue('All severities'), { target: { value: 'high' } });
    await waitFor(() => expect(String(fetchWithAuthMock.mock.calls.at(-1)![0])).toContain('severity=high'));
    const before = fetchWithAuthMock.mock.calls.length;
    settle(makeJsonResponse({ data: {} }));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBe(before + 1));
    expect(String(fetchWithAuthMock.mock.calls.at(-1)![0])).toContain('severity=high');
  });
});

describe('ThreatList device cell', () => {
  it('links the device without opening the threat detail', async () => {
    routeFetch([threatFixture]);
    const onSelectThreat = vi.fn();

    render(<ThreatList onSelectThreat={onSelectThreat} />);

    for (const layout of ['responsive-table-desktop', 'responsive-table-cards']) {
      const view = within(await screen.findByTestId(layout));
      const link = await view.findByRole('link', { name: 'Workstation 1' });
      expect(link).toHaveAttribute('href', '/devices/dev-1');
      fireEvent.click(link);
    }
    expect(onSelectThreat).not.toHaveBeenCalled();
  });
});

describe('ThreatList device display name (#14589)', () => {
  const other = { ...threatFixture, id: 't2', deviceId: 'dev-2', name: 'Blocked script' };

  it('shows the display name, and the hostname when none is set', async () => {
    routeFetch([
      { ...threatFixture, deviceDisplayName: 'Front desk' },
      { ...other, deviceName: 'pc-02', deviceDisplayName: null },
    ]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    expect(await desktop.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(desktop.getByRole('link', { name: 'pc-02' })).toHaveAttribute('href', '/devices/dev-2');
    expect(desktop.getByText('Workstation 1')).toHaveAttribute('title', 'Workstation 1');
  });

  it('keys the device filter on the device id, so two devices with one display name stay separate', async () => {
    routeFetch([
      { ...threatFixture, deviceDisplayName: 'Kiosk' },
      { ...other, deviceName: 'pc-02', deviceDisplayName: 'Kiosk' },
    ]);

    render(<ThreatList />);

    await within(await screen.findByTestId('responsive-table-desktop')).findByText('Emotet');
    const deviceSelect = screen.getAllByRole('combobox')[2];
    const options = within(deviceSelect).getAllByRole('option').filter((o) => (o as HTMLOptionElement).value !== 'all');
    expect(options.map((o) => (o as HTMLOptionElement).value)).toEqual(['dev-1', 'dev-2']);
    expect(options.map((o) => o.textContent)).toEqual(['Kiosk', 'Kiosk']);
  });

  it('filters by the chosen device id', async () => {
    routeFetch([
      { ...threatFixture, deviceDisplayName: 'Kiosk' },
      { ...other, deviceName: 'pc-02', deviceDisplayName: 'Kiosk' },
    ]);

    render(<ThreatList />);

    const desktop = within(await screen.findByTestId('responsive-table-desktop'));
    await desktop.findByText('Emotet');
    fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: 'dev-2' } });

    await waitFor(() => expect(desktop.queryByText('Emotet')).toBeNull());
    expect(desktop.getByText('Blocked script')).toBeInTheDocument();
  });
});
