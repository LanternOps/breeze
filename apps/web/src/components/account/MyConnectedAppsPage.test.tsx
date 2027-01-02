import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./AccountSubNav', () => ({ default: () => null }));

import MyConnectedAppsPage from './MyConnectedAppsPage';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { applyLocale } from '@/lib/i18n';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

// The exact JSON GET /me/oauth-clients answers with (routes/lifecycle.ts).
const row = (clientId: string, toolListMode: unknown, over: Record<string, unknown> = {}) => ({
  clientId, displayName: clientId, createdAt: '2026-11-01T00:00:00.000Z', lastUsedAt: null,
  lastApprovalDecidedAt: null, revokedAt: null, ...(toolListMode === undefined ? {} : { toolListMode }), ...over,
});
const uniform = (stored: 'full' | 'progressive' | null, mode: 'full' | 'progressive', grantCount = 1) => ({
  kind: 'uniform', stored, effective: { mode, source: stored ? 'credential' : 'deployment_default' }, grantCount,
});

function routeFetch(clients: unknown[], opts: { mcpToolListDefault?: string; patch?: { status: number; payload: unknown } } = {}) {
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ clients, mcpToolListDefault: opts.mcpToolListDefault ?? 'full' });
    return jsonResponse(opts.patch?.payload ?? { updated: 1 }, opts.patch?.status ?? 200);
  });
}
const section = (clientId: string) => within(screen.getByTestId(`connection-tool-list-${clientId}`));
const field = (clientId: string) => section(clientId).getByTestId('mcp-tool-list-mode') as HTMLSelectElement;
const save = (clientId: string) => section(clientId).getByTestId('connection-tool-list-save');
const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');

beforeEach(() => vi.clearAllMocks());

describe('MyConnectedAppsPage — MCP tool list (#12429)', () => {
  it('keeps each client\'s own mode and source from the GET, and shows the deployment default', async () => {
    routeFetch([row('app-a', uniform('progressive', 'progressive', 2)), row('app-b', uniform(null, 'progressive'))], { mcpToolListDefault: 'progressive' });
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    expect(field('app-a').value).toBe('progressive');
    expect(section('app-a').getByTestId('mcp-tool-list-effective').textContent).toContain('Progressive — set on this connection');
    expect(field('app-b').value).toBe('inherit');
    expect(section('app-b').getByTestId('mcp-tool-list-effective').textContent).toContain('Progressive — deployment default');
    expect(section('app-b').getByText('Inherit (deployment default: Progressive)')).toBeTruthy();
    expect(section('app-a').getByText(/all of your active connections to this app, across all partners/)).toBeTruthy();
  });

  it('Save is off until something changed, then PATCHes that client and reloads', async () => {
    const id = 'https://app.example/client.json';
    routeFetch([row(id, uniform('full', 'full'))]);
    render(<MyConnectedAppsPage />);
    await screen.findByTestId(`connection-tool-list-${id}`);
    expect(save(id)).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(field(id), { target: { value: 'progressive' } });
    expect(save(id)).not.toHaveAttribute('aria-disabled');
    fireEvent.click(save(id));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]![0]).toBe(`/me/oauth-clients/${encodeURIComponent(id)}/mcp-tool-list-mode`);
    expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ mcp_tool_list_mode: 'progressive' });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('inherit is sent as null, and clearing shows what is inherited', async () => {
    routeFetch([row('app-a', uniform('full', 'full'))], { mcpToolListDefault: 'progressive' });
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    fireEvent.change(field('app-a'), { target: { value: 'inherit' } });
    expect(section('app-a').getByTestId('mcp-tool-list-effective').textContent).toContain('Progressive — deployment default');
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ mcp_tool_list_mode: null });
  });

  it('mixed shows Multiple values with Save disabled until an explicit choice (inherit included)', async () => {
    routeFetch([row('app-a', { kind: 'mixed', grantCount: 2 })]);
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    expect(field('app-a').value).toBe('mixed');
    expect(section('app-a').getByText(/have different values/)).toBeTruthy();
    expect(save('app-a')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(field('app-a'), { target: { value: 'inherit' } });
    expect(save('app-a')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ mcp_tool_list_mode: null }));
  });

  it('a failed save toasts, keeps the choice and does not reload; a 401 goes to the session handler', async () => {
    routeFetch([row('app-a', uniform('full', 'full'))], { patch: { status: 404, payload: { error: 'No active connection to this OAuth client' } } });
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    fireEvent.change(field('app-a'), { target: { value: 'progressive' } });
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'No active connection to this OAuth client' })));
    expect(field('app-a').value).toBe('progressive');
    expect(fetchMock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(1);

    routeFetch([], { patch: { status: 401, payload: {} } });
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(handleSessionExpired).toHaveBeenCalled());
  });

  it('saving one app keeps another app\'s unsaved choice, and a failed refresh keeps the page', async () => {
    let gets = 0;
    fetchMock.mockImplementation(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') !== 'GET') return jsonResponse({ updated: 1 });
      gets += 1;
      if (gets === 3) return jsonResponse({ error: 'Refresh failed' }, 500);
      const a = gets === 1 ? uniform('full', 'full') : uniform('progressive', 'progressive');
      return jsonResponse({ clients: [row('app-a', a), row('app-b', uniform('full', 'full'))], mcpToolListDefault: 'full' });
    });
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    fireEvent.change(field('app-a'), { target: { value: 'progressive' } });
    fireEvent.change(field('app-b'), { target: { value: 'inherit' } });
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(section('app-a').getByTestId('mcp-tool-list-effective').textContent).toBe('Shown now: Progressive — set on this connection'));
    expect(field('app-b').value).toBe('inherit');
    expect(save('app-b')).not.toHaveAttribute('aria-disabled');

    fireEvent.click(save('app-b'));
    expect(await screen.findByTestId('account-connected-apps-stale')).toBeInTheDocument();
    expect(screen.getByTestId('connection-tool-list-app-a')).toBeTruthy();
  });

  it('a stored value that changed elsewhere replaces the draft on refresh', async () => {
    let gets = 0;
    fetchMock.mockImplementation(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') !== 'GET') return jsonResponse({ updated: 1 });
      gets += 1;
      return jsonResponse({ clients: [row('app-a', gets === 1 ? uniform('full', 'full') : { kind: 'mixed', grantCount: 2 })], mcpToolListDefault: 'full' });
    });
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    fireEvent.change(field('app-a'), { target: { value: 'progressive' } });
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(field('app-a').value).toBe('mixed'));
  });

  it('keeps a choice made while the saved one is read again', async () => {
    routeFetch([row('app-a', uniform('full', 'full'))]);
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    let finish: (r: Response) => void = () => {};
    fetchMock.mockImplementation((_input, init) =>
      (init?.method ? Promise.resolve(jsonResponse({ updated: 1 })) : new Promise((resolve) => { finish = resolve; })));
    fireEvent.change(field('app-a'), { target: { value: 'progressive' } });
    fireEvent.click(save('app-a'));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
    await waitFor(() => expect(field('app-a')).not.toHaveAttribute('aria-disabled'));
    fireEvent.change(field('app-a'), { target: { value: 'full' } });
    await act(async () => finish(jsonResponse({ clients: [row('app-a', uniform('progressive', 'progressive'))], mcpToolListDefault: 'full' })));
    expect(field('app-a').value).toBe('full');
    expect(save('app-a')).not.toHaveAttribute('aria-disabled');
  });

  it('a saved choice can be changed back although the list could not be read again', async () => {
    routeFetch([row('app-a', uniform('full', 'full'))]);
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-a');
    fetchMock.mockImplementation(async (_input, init) => (init?.method ? jsonResponse({ updated: 1 }) : jsonResponse({}, 500)));
    fireEvent.change(field('app-a'), { target: { value: 'progressive' } });
    fireEvent.click(save('app-a'));
    await screen.findByTestId('account-connected-apps-stale');
    expect(field('app-a').value).toBe('progressive');
    expect(save('app-a')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.change(field('app-a'), { target: { value: 'full' } });
    expect(save('app-a')).not.toHaveAttribute('aria-disabled');
    // The server has "progressive" now: "full" is chosen, not in effect.
    expect(section('app-a').queryByText('Shown now: Full — set on this connection')).toBeNull();
  });

  it('no control for a client with no active connection, a revoked one, or an API that does not send the mode', async () => {
    routeFetch([
      row('ended', { kind: 'none', grantCount: 0 }),
      row('revoked', { kind: 'none', grantCount: 0 }, { revokedAt: '2026-11-02T00:00:00.000Z' }),
      row('older-api', undefined),
    ]);
    render(<MyConnectedAppsPage />);
    await screen.findByText('ended');
    for (const id of ['ended', 'revoked', 'older-api']) expect(screen.queryByTestId(`connection-tool-list-${id}`)).toBeNull();
  });
});

describe('MyConnectedAppsPage: revoking an app', () => {
  afterEach(() => applyLocale('en'));
  const dialog = () => screen.findByRole('dialog');
  const confirm = async () => fireEvent.click(within(await dialog()).getByRole('button', { name: 'Revoke access' }));
  const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

  it('names the app, sends the typed reason and says that it is done', async () => {
    routeFetch([row('App A', undefined)]);
    render(<MyConnectedAppsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke: App A' }));
    expect(await dialog()).toHaveTextContent('Revoke App A?');
    expect(await dialog()).toHaveTextContent('This is your only authorized app.');
    fireEvent.change(screen.getByLabelText('Reason (optional)'), { target: { value: ' not mine ' } });
    await confirm();
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('App A access revoked.') })));
    expect(posts()).toEqual([['/me/oauth-clients/App%20A/revoke', { method: 'POST', body: JSON.stringify({ reason: 'not mine' }) }]]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks before a typed reason is thrown away', async () => {
    routeFetch([row('App A', undefined)]);
    render(<MyConnectedAppsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke: App A' }));
    fireEvent.change(screen.getByLabelText('Reason (optional)'), { target: { value: 'not mine' } });
    fireEvent.keyDown(await dialog(), { key: 'Escape' });
    expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('account-revoke-reason')).toHaveValue('not mine');
  });

  it('keeps the list, and an unsaved choice of another app, while it is read again', async () => {
    routeFetch([row('app-a', undefined), row('app-b', uniform('full', 'full'))]);
    render(<MyConnectedAppsPage />);
    await screen.findByTestId('connection-tool-list-app-b');
    fireEvent.change(field('app-b'), { target: { value: 'progressive' } });
    fireEvent.click(screen.getByRole('button', { name: 'Revoke: app-a' }));
    let finish: (r: Response) => void = () => {};
    fetchMock.mockImplementation(async (_input, init) =>
      (init?.method === 'POST' ? jsonResponse(null, 204) : new Promise<Response>((resolve) => { finish = resolve; })));
    await confirm();
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2));
    expect(screen.getByText('app-b')).toBeInTheDocument();
    await act(async () => finish(jsonResponse({ clients: [row('app-b', uniform('full', 'full'))], mcpToolListDefault: 'full' })));
    expect(field('app-b').value).toBe('progressive');
  });

  it.each(['late', 'not at all'])('takes a revoked app out at once when the list is read %s, and says that the next one is the last', async (when) => {
    routeFetch([row('App A', undefined), row('App B', undefined)]);
    render(<MyConnectedAppsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke: App A' }));
    fetchMock.mockImplementation((_input, init) => (init?.method === 'POST'
      ? Promise.resolve(jsonResponse(null, 204))
      : when === 'late' ? new Promise(() => {}) : Promise.resolve(jsonResponse({}, 500))));
    await confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    if (when !== 'late') await screen.findByTestId('account-connected-apps-stale');
    expect(screen.queryByText('App A')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke: App B' }));
    expect(await dialog()).toHaveTextContent('This is your only authorized app.');
  });

  it('does not say that there is no app after the only one was revoked and the list could not be read again', async () => {
    routeFetch([row('App A', undefined)]);
    render(<MyConnectedAppsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke: App A' }));
    fetchMock.mockImplementation(async (_input, init) => (init?.method === 'POST' ? jsonResponse(null, 204) : jsonResponse({}, 500)));
    await confirm();
    await screen.findByTestId('account-connected-apps-stale');
    expect(screen.queryByText('App A')).toBeNull();
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  });

  it('shows a refusal and keeps the question', async () => {
    fetchMock.mockImplementation(async (_input, init) =>
      (init?.method === 'POST' ? jsonResponse({ error: 'Try later' }, 429) : jsonResponse({ clients: [row('App A', undefined)] })));
    render(<MyConnectedAppsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke: App A' }));
    await confirm();
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Try later' })));
    expect(await dialog()).toBeInTheDocument();
  });

  it('shows its times and a failed load in German', async () => {
    await applyLocale('de-DE');
    routeFetch([row('App A', undefined)]);
    const { unmount } = render(<MyConnectedAppsPage />);
    expect(await screen.findByText('Nie')).toBeInTheDocument();
    unmount();
    fetchMock.mockResolvedValue(jsonResponse({}, 500));
    render(<MyConnectedAppsPage />);
    expect(await screen.findByText('Ihre verbundenen Apps konnten nicht geladen werden')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Request failed');
  });
});

describe('MyConnectedAppsPage by keyboard', () => {
  it('names the app on its buttons, and goes on at the next app after one was revoked', async () => {
    const user = userEvent.setup();
    let apps = ['App A', 'App B', 'App C'].map((id) => row(id, uniform('full', 'full')));
    fetchMock.mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return jsonResponse({ clients: apps, mcpToolListDefault: 'full' });
      apps = apps.filter((app) => app.clientId !== 'App B');
      return jsonResponse(null, 204);
    });
    render(<MyConnectedAppsPage />);
    (await screen.findByRole('button', { name: 'Revoke: App B' })).focus();
    expect(screen.getByRole('button', { name: 'Save tool list: App C' })).toBeInTheDocument();
    await user.keyboard('{Enter}');
    (await screen.findByTestId('account-revoke-confirm')).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByText('App B')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke: App C' })).toHaveFocus());
  });

  it('goes to the heading when the last app was revoked', async () => {
    const user = userEvent.setup();
    let apps = [row('App A', undefined)];
    fetchMock.mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return jsonResponse({ clients: apps, mcpToolListDefault: 'full' });
      apps = [];
      return jsonResponse(null, 204);
    });
    render(<MyConnectedAppsPage />);
    (await screen.findByRole('button', { name: 'Revoke: App A' })).focus();
    await user.keyboard('{Enter}');
    (await screen.findByTestId('account-revoke-confirm')).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus());
  });
});
