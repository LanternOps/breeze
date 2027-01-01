import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
const navigateTo = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '../shared/Toast';
import DeviceEdrPanel from './DeviceEdrPanel';

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as Response;
}

const emptyCoverage = { summary: [], data: [], pagination: { limit: 50, offset: 0, total: 0 } };

// Route by URL + method — never positional (effect-load vs click race).
function routeFetch(map: { s1?: unknown; huntress?: unknown; s1Active?: boolean | 'error' }) {
  fetchWithAuth.mockImplementation((url: string) => {
    if (url.startsWith('/s1/device-status')) {
      if (map.s1Active === 'error') return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) } as Response);
      return Promise.resolve(ok({ data: { deviceId: 'dev-1', active: map.s1Active ?? false } }));
    }
    if (url.startsWith('/edr/security-agents/coverage')) return Promise.resolve(ok(emptyCoverage));
    if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: map.s1 ?? [], pagination: { total: 0, limit: 50, offset: 0 } }));
    if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: map.huntress ?? [], total: 0, limit: 50, offset: 0 }));
    return Promise.resolve(ok({ data: [] }));
  });
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  navigateTo.mockReset();
});

describe('DeviceEdrPanel', () => {
  it('renders S1 threats and Huntress incidents for the device', async () => {
    routeFetch({
      s1: [{ id: 't1', threatName: 'Emotet', severity: 'high', status: 'active', filePath: 'C:/x.exe', detectedAt: '2026-06-20T00:00:00Z' }],
      huntress: [{ id: 'i1', title: 'Suspicious persistence', severity: 'critical', status: 'open', category: 'malware', reportedAt: '2026-06-21T00:00:00Z' }],
    });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByText('Emotet')).toBeInTheDocument();
    expect(await screen.findByText('Suspicious persistence')).toBeInTheDocument();
  });

  it('shows empty states when there is no EDR data', async () => {
    routeFetch({ s1: [], huntress: [] });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
    expect(screen.getByTestId('edr-huntress-empty')).toBeInTheDocument();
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
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/s1/device-status?orgId=org-1&deviceId=dev-1'));
    expect(screen.queryByTestId('edr-isolate-btn')).toBeNull();
    expect(screen.queryByTestId('edr-unisolate-btn')).toBeNull();
  });

  it('a failed status lookup fails closed (no buttons)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    routeFetch({ s1Active: 'error' });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/s1/device-status?orgId=org-1&deviceId=dev-1'));
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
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
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('edr-s1-status-unknown')).toBeNull();
  });
});

describe('DeviceEdrPanel isolate', () => {
  it('confirms then POSTs /s1/isolate with the device id', async () => {
    let isolateBody: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/s1/device-status')) return Promise.resolve(ok({ data: { deviceId: 'dev-1', active: true } }));
      if (url.startsWith('/edr/security-agents/coverage')) return Promise.resolve(ok(emptyCoverage));
      if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: [], pagination: { total: 0, limit: 50, offset: 0 } }));
      if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: [], total: 0, limit: 50, offset: 0 }));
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

describe('DeviceEdrPanel threat actions', () => {
  it('POSTs /s1/threat-action with the threat row id', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/edr/security-agents/coverage')) return Promise.resolve(ok(emptyCoverage));
      if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: [{ id: 't1', deviceId: 'dev-1', deviceName: 'WS-1', threatName: 'Emotet', severity: 'high', status: 'active', detectedAt: '2026-06-20T00:00:00Z' }], pagination: { total: 1, limit: 50, offset: 0 } }));
      if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: [], total: 0, limit: 50, offset: 0 }));
      if (url === '/s1/threat-action') { body = JSON.parse(String(init?.body)); return Promise.resolve(ok({ data: {} })); }
      return Promise.resolve(ok({ data: [] }));
    });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    const button = await screen.findByTestId('edr-threat-quarantine-t1');
    expect(button).toHaveTextContent('Quarantine');
    fireEvent.click(button);
    const dialog = screen.getByTestId('threat-action-dialog');
    expect(dialog).toHaveTextContent('“Emotet” on WS-1');
    expect(dialog).toHaveTextContent('SentinelOne moves the file into quarantine');
    expect(body).toBeUndefined();
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(body).toEqual({ orgId: 'org-1', action: 'quarantine', threatIds: ['t1'] }));
  });
});

describe('DeviceEdrPanel: one request at a time for the device', () => {
  it('asks no second question while a request is being sent, and frees the buttons when it failed', async () => {
    const sent: Array<(r: Response) => void> = [];
    const threat = (id: string) => ({ id, deviceId: 'dev-1', deviceName: 'WS-1', threatName: id, severity: 'high', status: 'active', detectedAt: null });
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.startsWith('/edr/security-agents/coverage')) return Promise.resolve(ok(emptyCoverage));
      if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: [threat('t1'), threat('t2')], pagination: { total: 2, limit: 50, offset: 0 } }));
      if (url === '/s1/threat-action') return new Promise<Response>((resolve) => sent.push(resolve));
      return Promise.resolve(ok({ data: [], total: 0 }));
    });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('edr-threat-kill-t1'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await waitFor(() => expect(sent).toHaveLength(1));
    for (const id of ['edr-threat-rollback-t1', 'edr-threat-kill-t2']) {
      expect(screen.getByTestId(id)).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByTestId(id));
      expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    }
    sent[0]({ ok: false, status: 500, statusText: 'x', json: async () => ({}) } as Response);
    await waitFor(() => expect(screen.getByTestId('edr-threat-kill-t2')).toHaveAttribute('aria-disabled', 'false'));
    const { showToast } = await import('../shared/Toast');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Kill: the request failed' }));
  });
});

describe('DeviceEdrPanel promote to incident', () => {
  it('promotes an S1 threat then navigates to the new incident', async () => {
    let body: unknown;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: [{ id: 't1', orgId: 'org-1', deviceId: 'dev-1', threatName: 'Emotet', severity: 'critical', status: 'active', detectedAt: '2026-06-20T00:00:00Z' }], pagination: { total: 1, limit: 50, offset: 0 } }));
      if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: [], total: 0, limit: 50, offset: 0 }));
      if (url === '/incidents') { body = JSON.parse(String(init?.body)); return Promise.resolve({ ok: true, status: 201, json: async () => ({ id: 'inc-9' }) } as Response); }
      return Promise.resolve(ok({ data: [] }));
    });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('edr-s1-promote-t1'));
    await waitFor(() => expect((body as any).classification).toBe('sentinelone-threat'));
    expect(navigateTo).toHaveBeenCalledWith('/incidents/inc-9');
  });
});

describe('DeviceEdrPanel error + status gating', () => {
  it('shows the error banner when a read fails', async () => {
    fetchWithAuth.mockImplementation((url: string) => {
      if (url.startsWith('/s1/threats')) return Promise.resolve({ ok: false, status: 500, statusText: 'Server Error', json: async () => ({}) } as Response);
      if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: [], total: 0, limit: 50, offset: 0 }));
      return Promise.resolve(ok({ data: [] }));
    });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    expect(await screen.findByTestId('edr-error')).toBeInTheDocument();
  });

  it('renders no action buttons for non-active threats', async () => {
    routeFetch({ s1: [{ id: 't9', threatName: 'Quarantined item', severity: 'low', status: 'quarantined', detectedAt: '2026-06-20T00:00:00Z' }], huntress: [] });
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await screen.findByText('Quarantined item');
    expect(screen.queryByTestId('edr-threat-kill-t9')).toBeNull();
    expect(screen.queryByTestId('edr-threat-quarantine-t9')).toBeNull();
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
      if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: [], pagination: { total: 0, limit: 50, offset: 0 } }));
      if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: [], total: 0, limit: 50, offset: 0 }));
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
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('device-security-agent-coverage')).toBeNull();
  });

  it('logs a failed coverage fetch without showing the block or the panel error', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    routeWithCoverage(() => Promise.resolve({ ok: false, status: 500, statusText: 'err', json: async () => ({}) } as Response));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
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
      if (url.startsWith('/s1/threats')) return Promise.resolve(ok({ data: [], pagination: { total: 0, limit: 50, offset: 0 } }));
      if (url.startsWith('/huntress/incidents')) return Promise.resolve(ok({ data: [], total: 0, limit: 50, offset: 0 }));
      return Promise.resolve(ok({ data: [] }));
    });
    const { rerender } = render(<DeviceEdrPanel deviceId="dev-old" orgId="org-1" />);
    rerender(<DeviceEdrPanel deviceId="dev-new" orgId="org-1" />);
    await waitFor(() => expect(screen.getByTestId('edr-s1-empty')).toBeInTheDocument());
    resolveOld(ok({ summary: [], data: [coverageRow], pagination: { limit: 50, offset: 0, total: 1 } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('device-security-agent-coverage')).toBeNull();
  });
});

describe('DeviceEdrPanel: an incident that could not be created, in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says so in that language when the server gives no reason', async () => {
    routeFetch({ s1: [{ id: 't1', threatName: 'Emotet', severity: 'high', status: 'active', filePath: 'C:/x.exe', detectedAt: '2026-06-20T00:00:00Z' }] });
    const reads = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (init?.method === 'POST'
      ? Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as Response)
      : reads(url, init)));
    render(<DeviceEdrPanel deviceId="dev-1" orgId="org-1" />);
    fireEvent.click(await screen.findByTestId('edr-s1-promote-t1'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Der Vorfall konnte nicht erstellt werden' })));
  });
});
