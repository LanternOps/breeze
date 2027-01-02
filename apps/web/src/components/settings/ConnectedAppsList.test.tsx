import { act, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

import ConnectedAppsList from './ConnectedAppsList';
import { fetchWithAuth } from '../../stores/auth';

const session = vi.hoisted(() => ({ canManage: true }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: null }), { getState: () => ({ user: null }) }),
}));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => session.canManage && resource === 'connected_apps' && action === 'manage' }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import { showToast } from '../shared/Toast';
const fetchMock = vi.mocked(fetchWithAuth);

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const noContent = (status = 204): Response =>
  ({
    ok: true,
    status,
    statusText: 'No Content',
    json: vi.fn().mockResolvedValue({}),
  }) as unknown as Response;

const sampleApps = [
  {
    client_id: 'client_claude',
    client_name: 'Claude Desktop',
    created_at: '2026-04-20T15:00:00.000Z',
    last_used_at: '2026-04-23T16:30:00.000Z',
  },
  {
    client_id: 'client_chatgpt',
    client_name: 'ChatGPT',
    created_at: '2026-04-21T09:00:00.000Z',
    last_used_at: null,
  },
];

describe('ConnectedAppsList', () => {
  const originalLocation = window.location;
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'location', {
      configurable: true,
      writable: true,
      value: { ...originalLocation, href: 'http://localhost/settings/connected-apps' },
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it('offers Revoke only with connected_apps:manage', async () => {
    session.canManage = false;
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: sampleApps }));
    render(<ConnectedAppsList />);
    await screen.findByText('Claude Desktop');
    expect(screen.queryByRole('button', { name: /^Revoke/ })).toBeNull();
    session.canManage = true;
  });

  it('keeps the other apps when the list cannot be read again after a revoke, and can try again', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: sampleApps }));
    render(<ConnectedAppsList />);
    await screen.findByText('Claude Desktop');
    fetchMock.mockResolvedValueOnce(noContent());
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'Try later' }, 500));
    fireEvent.click(screen.getAllByRole('button', { name: /^Revoke:/ })[0]!);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Try later')).toBeTruthy();
    expect(screen.getByText('ChatGPT')).toBeTruthy();
    expect(screen.queryByText('Claude Desktop')).toBeNull();
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: [sampleApps[1]] }));
    fireEvent.click(screen.getByTestId('connected-apps-retry'));
    await waitFor(() => expect(screen.queryByText('Try later')).toBeNull());
  });

  it('says partner, not tenant, when there is no app', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: [] }));
    render(<ConnectedAppsList />);
    expect(await screen.findByText(/^When someone authorizes an MCP client .* to access your partner's data/)).toBeTruthy();
  });

  it('draws nothing on 404 (MCP OAuth disabled): the card with the address above it says so', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Not Found' }, 404));
    const { container } = render(<ConnectedAppsList />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); // the answer was read
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText(/Request failed/)).toBeNull();
  });

  it('renders the loading state, then the table of apps', async () => {
    let answer: (res: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    render(<ConnectedAppsList />);

    expect(await screen.findByTestId('connected-apps-loading')).toBeTruthy();
    answer(jsonResponse({ clients: sampleApps }));
    expect(await screen.findByText('Claude Desktop')).toBeTruthy();
    expect(screen.getByText('ChatGPT')).toBeTruthy();
    expect(screen.getByText('client_claude')).toBeTruthy();
    expect(screen.getByText('Never')).toBeTruthy();
  });

  it('renders the empty state when no apps are returned', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: [] }));
    render(<ConnectedAppsList />);

    expect(await screen.findByText(/No connected apps yet/)).toBeTruthy();
  });

  it('redirects to /login on 401 and renders the redirecting fallback', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 401));
    render(<ConnectedAppsList />);

    expect(await screen.findByText(/Redirecting to sign in/)).toBeTruthy();
    expect(window.location.href).toBe('/login?next=/settings/connected-apps');
  });

  it('shows the API error message on non-401 failure', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'partner scope required' }, 403));
    render(<ConnectedAppsList />);

    expect(await screen.findByText(/partner scope required/)).toBeTruthy();
  });

  it('confirms in a dialog (no native confirm), calls DELETE, toasts success, and reloads', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: sampleApps }))
      .mockResolvedValueOnce(noContent())
      .mockResolvedValueOnce(jsonResponse({ clients: [sampleApps[1]] }));

    render(<ConnectedAppsList />);
    const revokeBtn = (await screen.findAllByRole('button', { name: /Revoke/ }))[0];
    fireEvent.click(revokeBtn);

    expect(window.confirm).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Revoke/ }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/settings/connected-apps/client_claude',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });
    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringContaining('Claude Desktop') }),
      );
    });
    await waitFor(() => {
      expect(screen.queryByText('Claude Desktop')).toBeNull();
    });
    expect(screen.getByText('ChatGPT')).toBeTruthy();
  });

  it('skips the DELETE call when the user cancels the dialog', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: sampleApps }));

    render(<ConnectedAppsList />);
    const revokeBtn = (await screen.findAllByRole('button', { name: /Revoke/ }))[0];
    fireEvent.click(revokeBtn);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Cancel/ }));

    expect(window.confirm).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('toasts a revoke error from the API', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: sampleApps }))
      .mockResolvedValueOnce(jsonResponse({ message: 'something exploded' }, 500));

    render(<ConnectedAppsList />);
    fireEvent.click((await screen.findAllByRole('button', { name: /Revoke/ }))[0]);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Revoke/ }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('something exploded') }),
      );
    });
  });

  it('toasts a network error mid-revoke (rejected fetch) instead of bubbling', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ clients: sampleApps }))
      .mockRejectedValueOnce(new Error('connection reset'));

    render(<ConnectedAppsList />);
    fireEvent.click((await screen.findAllByRole('button', { name: /Revoke/ }))[0]);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Revoke/ }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
  });
});

describe('ConnectedAppsList — MCP tool list (#12429)', () => {
  it('keeps mcp_tool_list_mode per client and shows it read-only', async () => {
    vi.clearAllMocks();
    const app = (id: string, mcp_tool_list_mode?: string | null) => ({
      client_id: id, client_name: id, created_at: '2026-04-20T15:00:00.000Z', last_used_at: null,
      ...(mcp_tool_list_mode === undefined ? {} : { mcp_tool_list_mode }),
    });
    fetchMock.mockResolvedValueOnce(jsonResponse({ clients: [
      app('c-full', 'full'), app('c-progressive', 'progressive'), app('c-default', 'default'), app('c-mixed', 'mixed'),
      app('c-none', null), app('c-older-api'), app('c-unknown', 'bulk'),
    ] }));
    render(<ConnectedAppsList />);
    await screen.findAllByText('c-full');
    const badge = (id: string) => screen.queryByTestId(`connected-app-tool-list-${id}`)?.textContent ?? null;
    expect(badge('c-full')).toBe('Tool list: Full');
    expect(badge('c-progressive')).toBe('Tool list: Progressive');
    expect(badge('c-default')).toBe('Tool list: deployment default');
    expect(badge('c-mixed')).toBe('Tool list: varies by connection');
    for (const id of ['c-none', 'c-older-api', 'c-unknown']) expect(badge(id)).toBeNull();
    expect(screen.queryByTestId('mcp-tool-list-mode')).toBeNull();
  });
});
