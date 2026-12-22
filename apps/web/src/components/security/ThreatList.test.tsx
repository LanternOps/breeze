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

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success' }),
    ));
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
