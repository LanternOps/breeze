import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import DeviceEdrPanel from './DeviceEdrPanel';
import { useAuthStore } from '../../stores/auth';

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

const emptyCoverage = { summary: [], data: [], pagination: { limit: 50, offset: 0, total: 0 } };

// Route by URL + method — never positional (effect-load vs click race).
function routeFetch(map: { s1Active?: boolean | 'error' }) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url.startsWith('/s1/device-status')) {
      if (map.s1Active === 'error') return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) } as Response);
      return Promise.resolve(ok({ data: { deviceId: 'dev-1', active: map.s1Active ?? false } }));
    }
    if (url.startsWith('/edr/security-agents/coverage')) return Promise.resolve(ok(emptyCoverage));
    return Promise.resolve(ok({ data: [] }));
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
});

/** Every read that was sent has answered, and the panel shows it. */
const answered = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('DeviceEdrPanel', () => {
  it('asks for no threats: they are in the list of the tab, and the panel says so', async () => {
    routeFetch({});
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await answered();
    expect(screen.getByTestId('device-edr-panel')).toHaveTextContent(/Its threats are in the threat list on this tab/);
    const asked = fetchWithAuth.mock.calls.map(([url]) => String(url).split('?')[0]);
    expect(asked.sort()).toEqual(['/edr/endpoints', '/edr/security-agents/coverage', '/s1/device-status']);
  });
});

describe('DeviceEdrPanel legacy SentinelOne isolate buttons (#12789)', () => {
  it('asks the API whether THIS device has an active SentinelOne integration', async () => {
    routeFetch({ s1Active: true });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('edr-isolate-btn')).toBeInTheDocument();
    expect(screen.getByTestId('edr-unisolate-btn')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith('/s1/device-status?orgId=org-1&deviceId=dev-1');
  });

  it('a device covered only by another vendor shows no SentinelOne isolate buttons', async () => {
    routeFetch({ s1Active: false });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await answered();
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/s1/device-status?orgId=org-1&deviceId=dev-1'));
    expect(screen.queryByTestId('edr-isolate-btn')).toBeNull();
    expect(screen.queryByTestId('edr-unisolate-btn')).toBeNull();
  });

  it('a failed status lookup fails closed (no buttons)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    routeFetch({ s1Active: 'error' });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/s1/device-status?orgId=org-1&deviceId=dev-1'));
    await answered();
    expect(screen.queryByTestId('edr-isolate-btn')).toBeNull();
    err.mockRestore();
  });

  it('a failed status lookup says it could not check, instead of showing nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    routeFetch({ s1Active: 'error' });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('edr-s1-status-unknown')).toHaveTextContent(/could not check/i);
    err.mockRestore();
  });

  it('a successful lookup shows no "could not check" note', async () => {
    routeFetch({ s1Active: false });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await answered();
    expect(screen.queryByTestId('edr-s1-status-unknown')).toBeNull();
  });
});

describe('DeviceEdrPanel isolate', () => {
  afterEach(() => useAuthStore.setState({ user: null } as never));

  it.each([
    { grants: ['devices:read'], offered: false },
    { grants: ['devices:read', 'devices:execute'], offered: true },
  ])('with $grants: isolate and release offered = $offered', async ({ grants, offered }) => {
    useAuthStore.setState({ user: { id: 'u1', permissions: grants.map((g) => ({ resource: g.split(':')[0], action: g.split(':')[1] })) } } as never);
    routeFetch({ s1Active: true });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await answered();
    expect(screen.queryByTestId('edr-isolate-btn') !== null).toBe(offered);
    expect(screen.queryByTestId('edr-unisolate-btn') !== null).toBe(offered);
  });

  it('confirms then POSTs /s1/isolate with the device id', async () => {
    let isolateBody: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/s1/device-status')) return Promise.resolve(ok({ data: { deviceId: 'dev-1', active: true } }));
      if (url.startsWith('/edr/security-agents/coverage')) return Promise.resolve(ok(emptyCoverage));
      if (url === '/s1/isolate') { isolateBody = JSON.parse(String(init?.body)); return Promise.resolve(ok({ data: {} })); }
      return Promise.resolve(ok({ data: [] }));
    });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('edr-isolate-btn'));
    // confirm modal
    fireEvent.click(await screen.findByTestId('edr-isolate-confirm'));
    await waitFor(() => expect(isolateBody).toEqual({ orgId: 'org-1', deviceIds: ['dev-1'], isolate: true }));
    // #12789: SentinelOne accepting the request is not the device being isolated.
    const { showToast } = await import('../shared/Toast');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Isolation requested' })));
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Device isolated' }));
  });
});

describe('DeviceEdrPanel security agent coverage', () => {
  const coverageRow = {
    id: 'c1',
    orgId: 'org-1',
    deviceId: 'dev-1',
    deviceName: 'Device-01',
    vendor: 'huntress',
    state: 'gap',
    reasonCode: 'install_failed',
    detail: 'Installer exited with code 1603',
    lastEvaluatedAt: '2026-06-22T00:00:00Z',
    stateChangedAt: '2026-06-21T00:00:00Z',
  };

  function routeWithCoverage(coverage: () => Promise<Response>) {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.startsWith('/edr/security-agents/coverage')) return coverage();
      return Promise.resolve(ok({ data: [] }));
    });
  }

  it('lists managed security agent rows with vendor, state, reason, detail and since', async () => {
    routeWithCoverage(() => Promise.resolve(ok({ summary: [], data: [coverageRow], pagination: { limit: 50, offset: 0, total: 1 } })));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    const block = await screen.findByTestId('device-security-agent-coverage');
    expect(block).toHaveTextContent('Huntress');
    expect(block).toHaveTextContent('Gap');
    expect(block).toHaveTextContent('Install failed');
    expect(block).toHaveTextContent('Installer exited with code 1603');
    expect(block).toHaveTextContent(/since/i);
    const url = fetchWithAuth.mock.calls.map((c) => String(c[0])).find((u) => u.startsWith('/edr/security-agents/coverage'));
    expect(url).toContain('orgId=org-1');
    expect(url).toContain('deviceId=dev-1');
  });

  it('installer_missing (#9247): shows the reason and links to the package Versions tab', async () => {
    const s1Row = {
      ...coverageRow, vendor: 'sentinelone', state: 'not_applicable', reasonCode: 'installer_missing', detail: null,
      setupPath: '/software#versions=cat-s1',
    };
    routeWithCoverage(() => Promise.resolve(ok({ summary: [], data: [s1Row], pagination: { limit: 50, offset: 0, total: 1 } })));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    const block = await screen.findByTestId('device-security-agent-coverage');
    expect(block).toHaveTextContent('SentinelOne');
    expect(block).toHaveTextContent('Installer not uploaded');
    expect(screen.getByTestId('security-agent-coverage-setup-link')).toHaveAttribute('href', '/software#versions=cat-s1');
  });

  it('renders no setup link for a row without a setup path', async () => {
    routeWithCoverage(() => Promise.resolve(ok({ summary: [], data: [coverageRow], pagination: { limit: 50, offset: 0, total: 1 } })));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await screen.findByTestId('device-security-agent-coverage');
    expect(screen.queryByTestId('security-agent-coverage-setup-link')).toBeNull();
  });

  it('falls back to the raw reason code when it is unknown', async () => {
    routeWithCoverage(() => Promise.resolve(ok({ summary: [], data: [{ ...coverageRow, reasonCode: 'brand_new_reason' }], pagination: { limit: 50, offset: 0, total: 1 } })));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('device-security-agent-coverage')).toHaveTextContent('brand_new_reason');
  });

  it('renders no block when there are no rows', async () => {
    routeWithCoverage(() => Promise.resolve(ok({ summary: [], data: [], pagination: { limit: 50, offset: 0, total: 0 } })));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await answered();
    expect(screen.queryByTestId('device-security-agent-coverage')).toBeNull();
  });

  it('logs a failed coverage fetch without showing the block or the panel error', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    routeWithCoverage(() => Promise.resolve({ ok: false, status: 500, statusText: 'err', json: async () => ({}) } as Response));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await answered();
    await waitFor(() => expect(errSpy).toHaveBeenCalled());
    expect(screen.queryByTestId('device-security-agent-coverage')).toBeNull();
    expect(screen.queryByTestId('edr-error')).toBeNull();
    errSpy.mockRestore();
  });

  it('ignores a slow coverage response for a previous device', async () => {
    let resolveOld: (r: Response) => void = () => {};
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.startsWith('/edr/security-agents/coverage')) {
        if (url.includes('deviceId=dev-old')) return new Promise<Response>((r) => { resolveOld = r; });
        return Promise.resolve(ok({ summary: [], data: [], pagination: { limit: 50, offset: 0, total: 0 } }));
      }
      return Promise.resolve(ok({ data: [] }));
    });
    const { rerender } = render(<DeviceEdrPanel deviceId="dev-old" orgId="org-1" />);
    rerender(<DeviceEdrPanel deviceId="dev-new" orgId="org-1" />);
    await answered();
    resolveOld(ok({ summary: [], data: [coverageRow], pagination: { limit: 50, offset: 0, total: 1 } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('device-security-agent-coverage')).toBeNull();
  });
});
