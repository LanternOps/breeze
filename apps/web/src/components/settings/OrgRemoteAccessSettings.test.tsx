import '@/lib/i18n';

import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import OrgRemoteAccessSettings from './OrgRemoteAccessSettings';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const SITE = { id: 'site-1', name: 'HQ' };

const PROXY_TUNNEL = {
  id: 'tun-proxy-1',
  siteId: 'site-1',
  type: 'proxy' as const,
  targetHost: '10.0.0.5',
  targetPort: 443,
  deviceId: 'dev-a',
  deviceName: 'agent-a',
  startedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
};

const VNC_TUNNEL = {
  id: 'tun-vnc-1',
  siteId: 'site-1',
  type: 'vnc' as const,
  targetHost: '127.0.0.1',
  targetPort: 5900,
  deviceId: 'dev-b',
  startedAt: null,
  createdAt: new Date().toISOString(),
};

function mockRoutes(tunnels: unknown[]) {
  fetchMock.mockImplementation((url: string) => {
    if (url === '/tunnels?status=active') {
      return Promise.resolve(makeJsonResponse({ tunnels }));
    }
    if (url.startsWith('/tunnels/allowlist')) {
      return Promise.resolve(makeJsonResponse({ rules: [] }));
    }
    return Promise.resolve(makeJsonResponse({}));
  });
}

describe('OrgRemoteAccessSettings — proxy tunnel rows link to the proxy page', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('links a proxy tunnel row target to /remote/proxy/<id>?target=..., but leaves a vnc row as plain text', async () => {
    mockRoutes([PROXY_TUNNEL, VNC_TUNNEL]);

    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);

    // Expand the site accordion to reveal the Active Tunnels table.
    fireEvent.click(await screen.findByText('HQ'));

    const link = await screen.findByTestId('remote-access-tunnel-link-tun-proxy-1');
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(
      `/remote/proxy/tun-proxy-1?target=${encodeURIComponent('10.0.0.5:443')}`,
    );

    // The vnc row's target is NOT linked.
    expect(screen.queryByTestId('remote-access-tunnel-link-tun-vnc-1')).not.toBeInTheDocument();
    const vncTargetCell = screen.getByText('127.0.0.1:5900', { selector: 'code' });
    expect(vncTargetCell.closest('a')).toBeNull();
  });

  it('Kill still closes the tunnel via DELETE /tunnels/:id and works independently of the new link', async () => {
    mockRoutes([PROXY_TUNNEL]);

    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);

    fireEvent.click(await screen.findByText('HQ'));
    await screen.findByTestId('remote-access-tunnel-link-tun-proxy-1');

    fireEvent.click(screen.getByTitle('Close tunnel'));
    expect(fetchMock).not.toHaveBeenCalledWith('/tunnels/tun-proxy-1', expect.anything());
    fireEvent.click(await screen.findByTestId('remote-access-confirm'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/tunnels/tun-proxy-1', expect.objectContaining({ method: 'DELETE' })),
    );
  });

  it('shows the empty state when there are no active tunnels', async () => {
    mockRoutes([]);

    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);

    fireEvent.click(await screen.findByText('HQ'));

    expect(await screen.findByText('(No active tunnels)')).toBeInTheDocument();
  });
});

// Regression for #3432: this tab used to mark the whole Org Settings page
// "unsaved" and could never clear it, so a `beforeunload` prompt fired on the
// way out even though nothing was pending. The allowlist controls each persist
// through their own request, so there is no draft state to warn about — the
// tab must not accept an onDirty channel at all.
describe('OrgRemoteAccessSettings — never reports unsaved changes (#3432)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('persists an added allowlist rule immediately, with no dirty-state channel to the parent', async () => {
    mockRoutes([]);

    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);

    fireEvent.click(await screen.findByText('HQ'));

    fireEvent.click(await screen.findByText('Add Rule'));
    fireEvent.change(screen.getByPlaceholderText('192.168.1.0/24:5900-5910'), {
      target: { value: '192.168.1.0/24:5900-5910' },
    });
    fireEvent.click(screen.getByText('Save'));

    // The rule round-trips to the API on its own — nothing is left unsaved.
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/tunnels/allowlist',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('no longer renders the source-IP restriction control, which never persisted anywhere', async () => {
    mockRoutes([]);

    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);
    await screen.findByText('HQ');

    expect(screen.queryByText('Source IP Restrictions')).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('e.g. 10.0.0.0/8')).not.toBeInTheDocument();
  });
});

// Pre-release sweep (v0.118.2 → main) review: the tunnel allowlist routes take
// their org from `?orgId=` (routes/tunnels.ts resolveOrgId). These calls named
// none, so fetchWithAuth injected the HEADER SWITCHER's org: on
// /settings/organizations/<B>#remote-access with the switcher on A, the rule
// list came back empty and add/edit/delete 404'd.
describe('OrgRemoteAccessSettings — pinned to the org it is given', () => {
  const RULE = {
    id: 'rule-1',
    siteId: 'site-1',
    pattern: '10.0.0.0/24:443',
    description: 'web',
    source: 'manual' as const,
    enabled: true,
  };

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) => {
      if (url === '/tunnels?status=active') return Promise.resolve(makeJsonResponse({ tunnels: [] }));
      if (url.startsWith('/tunnels/allowlist?')) return Promise.resolve(makeJsonResponse({ rules: [RULE] }));
      return Promise.resolve(makeJsonResponse({}));
    });
  });

  it('sends every allowlist read and write with orgIdOverride set to the page org', async () => {
    render(<OrgRemoteAccessSettings orgId="org-page" sites={[SITE]} />);

    fireEvent.click(await screen.findByText('HQ'));
    await screen.findByText('10.0.0.0/24:443');

    // Add, toggle, delete.
    fireEvent.click(screen.getByText('Add Rule'));
    fireEvent.change(screen.getByPlaceholderText('192.168.1.0/24:5900-5910'), {
      target: { value: '192.168.1.0/24:5900-5910' },
    });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u, i]) => u === '/tunnels/allowlist' && i?.method === 'POST')).toBe(true),
    );
    fireEvent.click(await screen.findByTitle('Disable'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u, i]) => u === '/tunnels/allowlist/rule-1' && i?.method === 'PUT')).toBe(true),
    );
    fireEvent.click(await screen.findByTitle('Delete'));
    fireEvent.click(await screen.findByTestId('remote-access-confirm'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u, i]) => u === '/tunnels/allowlist/rule-1' && i?.method === 'DELETE')).toBe(true),
    );

    const allowlistCalls = fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/tunnels/allowlist'));
    // GET on expand + after each write, POST, PUT, DELETE.
    expect(allowlistCalls.length).toBeGreaterThanOrEqual(4);
    for (const [url, init] of allowlistCalls) {
      expect({ url, orgIdOverride: (init as { orgIdOverride?: unknown } | undefined)?.orgIdOverride })
        .toEqual({ url, orgIdOverride: 'org-page' });
    }
  });

  it('pins the site list, active tunnels and tunnel close to the page org as well', async () => {
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites')) return Promise.resolve(makeJsonResponse({ sites: [SITE] }));
      if (url === '/tunnels?status=active') return Promise.resolve(makeJsonResponse({ tunnels: [PROXY_TUNNEL] }));
      if (url.startsWith('/tunnels/allowlist?')) return Promise.resolve(makeJsonResponse({ rules: [] }));
      return Promise.resolve(makeJsonResponse({}));
    });

    render(<OrgRemoteAccessSettings orgId="org-page" />);

    fireEvent.click(await screen.findByText('HQ'));
    await screen.findByTestId('remote-access-tunnel-link-tun-proxy-1');
    fireEvent.click(screen.getByTitle('Close tunnel'));
    fireEvent.click(await screen.findByTestId('remote-access-confirm'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u, i]) => u === '/tunnels/tun-proxy-1' && i?.method === 'DELETE')).toBe(true),
    );

    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(4);
    for (const [url, init] of fetchMock.mock.calls) {
      expect({ url, orgIdOverride: (init as { orgIdOverride?: unknown } | undefined)?.orgIdOverride })
        .toEqual({ url, orgIdOverride: 'org-page' });
    }
  });
});

describe('OrgRemoteAccessSettings: shows what the server sends', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('names the device of a tunnel as a link, and no amount of data, which is never measured', async () => {
    mockRoutes([PROXY_TUNNEL, VNC_TUNNEL]);
    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);
    fireEvent.click(await screen.findByText('HQ'));
    expect(await screen.findByRole('link', { name: 'agent-a' })).toHaveAttribute('href', '/devices/dev-a');
    // An answer without the name still leads to the device.
    expect(screen.getByRole('link', { name: 'Open device' })).toHaveAttribute('href', '/devices/dev-b');
    expect(screen.queryByText('Bytes')).toBeNull();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('does not say that no policy is assigned: it links to the policies of the site', async () => {
    mockRoutes([]);
    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);
    fireEvent.click(await screen.findByText('HQ'));
    expect(await screen.findByTestId('remote-access-site-policies-site-1')).toHaveAttribute('href', '/sites/site-1#policies');
    expect(screen.queryByText(/No remote access policy/)).toBeNull();
  });

  it('reads every page of sites and searches them', async () => {
    const sites = Array.from({ length: 120 }, (_, i) => ({ id: `s-${i}`, name: `Site ${String(i).padStart(3, '0')}` }));
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites')) {
        const page = Number(new URLSearchParams(url.split('?')[1]).get('page') ?? 1);
        return Promise.resolve(makeJsonResponse({ data: sites.slice((page - 1) * 100, page * 100), pagination: { total: 120 } }));
      }
      return Promise.resolve(makeJsonResponse([]));
    });
    render(<OrgRemoteAccessSettings orgId="org-1" />);
    await screen.findByText('Site 001');
    fireEvent.click(screen.getByTestId('remote-access-sites-pager-page-3'));
    expect(screen.getByText('Site 119')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('remote-access-site-search'), { target: { value: '117' } });
    expect(screen.getByText('Site 117')).toBeInTheDocument();
    expect(screen.queryByText('Site 001')).toBeNull();
  });

  it('a failed read of the sites is an error with Retry, not "no sites"', async () => {
    let fail = true;
    fetchMock.mockImplementation((url: string) => {
      if (url.startsWith('/orgs/sites')) {
        return Promise.resolve(fail ? makeJsonResponse({}, false) : makeJsonResponse({ data: [SITE], pagination: { total: 1 } }));
      }
      return Promise.resolve(makeJsonResponse([]));
    });
    render(<OrgRemoteAccessSettings orgId="org-1" />);
    const retry = await screen.findByTestId('remote-access-sites-error-retry');
    expect(screen.queryByText(/No sites in this organization/)).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByText('HQ')).toBeInTheDocument();
  });

  it('failed rules and tunnels are errors, not empty lists', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(makeJsonResponse({}, false)));
    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);
    fireEvent.click(await screen.findByText('HQ'));
    expect(await screen.findByTestId('remote-access-rules-error-site-1')).toBeInTheDocument();
    expect(screen.getByTestId('remote-access-tunnels-error-site-1')).toBeInTheDocument();
    expect(screen.queryByText('(No active tunnels)')).toBeNull();
    expect(screen.queryByText('(No allowlist rules)')).toBeNull();
  });
});

describe('OrgRemoteAccessSettings: changes say how they ended', () => {
  const RULE = { id: 'rule-1', siteId: 'site-1', pattern: '10.0.0.0/24:443', description: 'web', source: 'manual', enabled: true };

  const open = async (write: Response) => {
    fetchMock.mockReset();
    showToast.mockReset();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return Promise.resolve(write);
      if (url === '/tunnels?status=active') return Promise.resolve(makeJsonResponse({ tunnels: [PROXY_TUNNEL] }));
      return Promise.resolve(makeJsonResponse({ rules: [RULE] }));
    });
    render(<OrgRemoteAccessSettings orgId="org-1" sites={[SITE]} />);
    fireEvent.click(await screen.findByText('HQ'));
    await screen.findByText('10.0.0.0/24:443');
  };
  const confirm = async () => fireEvent.click(await screen.findByTestId('remote-access-confirm'));
  const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method);

  const changes: Array<[string, () => Promise<void>, string]> = [
    ['adding a rule', async () => {
      fireEvent.click(screen.getByText('Add Rule'));
      fireEvent.change(screen.getByPlaceholderText('192.168.1.0/24:5900-5910'), { target: { value: '10.1.0.0/24:22' } });
      fireEvent.click(screen.getByText('Save'));
    }, 'Rule added'],
    ['changing a rule', async () => { fireEvent.click(screen.getByTitle('Disable')); }, 'Rule updated'],
    ['deleting a rule', async () => { fireEvent.click(screen.getByTitle('Delete')); await confirm(); }, 'Rule deleted'],
    ['closing a tunnel', async () => { fireEvent.click(screen.getByTitle('Close tunnel')); await confirm(); }, 'Tunnel closed'],
  ];

  it.each(changes)('%s: a success is a toast', async (_name, change, message) => {
    await open(makeJsonResponse({ success: true }));
    await change();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));
  });

  it.each(changes)('%s: a refusal is a toast with the reason, not a success', async (_name, change) => {
    await open(makeJsonResponse({ success: false, error: 'The reason' }));
    await change();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'The reason' })));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it.each([['Delete', '10.0.0.0/24:443'], ['Close tunnel', '10.0.0.5:443']])('%s asks first, names what it ends, and does nothing on Cancel', async (title, target) => {
    await open(makeJsonResponse({ success: true }));
    fireEvent.click(screen.getByTitle(title));
    expect(await screen.findByTestId('remote-access-confirm-dialog')).toHaveTextContent(target);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('remote-access-confirm-dialog')).toBeNull());
    expect(writes()).toEqual([]);
  });
});
