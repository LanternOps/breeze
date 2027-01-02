import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: { user: null }) => unknown) => selector({ user: null }), { getState: () => ({ user: null }) }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: object) => unknown) =>
    selector({ currentOrgId: orgState.currentOrgId, allOrgs: orgState.currentOrgId === null, organizationsLoaded: true, error: null, organizations: [] }),
}));
const orgState = vi.hoisted(() => ({ currentOrgId: 'org-1' as string | null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));

import ApiKeysPage from './ApiKeysPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { openMenu } from './settingsListTestKit';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

/** Presses an action of a row: View is a button, the others are in the menu. */
const pressAction = async (name: string, id = 'key-1') => {
  if (name === 'View') fireEvent.click(screen.getByTestId(`api-keys-inline-view-${id}`));
  else {
    openMenu(`api-keys-menu-${id}`);
    fireEvent.click(screen.getByRole('menuitem', { name }));
  }
  await act(async () => {});
};

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const KEY = {
  id: 'key-1',
  name: 'CI deploy key',
  keyPrefix: 'brz_abc',
  scopes: ['devices:read'],
  status: 'active',
  createdAt: '2026-09-01T00:00:00.000Z',
};

type Mutation = { status: number; payload: unknown };

function routeFetch(mutation: Mutation) {
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'GET' && url.startsWith('/api-keys')) {
      return jsonResponse({ data: [KEY], pagination: { page: 1, limit: 20, total: 1 } });
    }
    return jsonResponse(mutation.payload, mutation.status);
  });
}

const listFetches = () =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith('/api-keys?') && !init?.method).length;

async function renderPage() {
  render(<ApiKeysPage />);
  await screen.findByText('CI deploy key');
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings/api-keys');
  orgState.currentOrgId = 'org-1';
  fetchMock.mockReset();
  toastMock.mockReset();
});

describe('ApiKeysPage destructive confirmations (#3531)', () => {
  it('revoke failure: toasts, keeps the modal open, does not refetch the list', async () => {
    routeFetch({ status: 500, payload: { error: 'Revoke blew up' } });
    await renderPage();
    expect(listFetches()).toBe(1);

    await pressAction('Revoke');
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Revoke blew up' })),
    );
    expect(fetchMock).toHaveBeenCalledWith('/api-keys/key-1', expect.objectContaining({ method: 'DELETE' }));
    expect(screen.getByText('Revoke API Key')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke Key' })).not.toBeDisabled();
    expect(listFetches()).toBe(1);
  });

  it('revoke success: refetches and closes the modal', async () => {
    routeFetch({ status: 200, payload: { success: true } });
    await renderPage();

    await pressAction('Revoke');
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));

    await waitFor(() => expect(screen.queryByText('Revoke API Key')).toBeNull());
    expect(listFetches()).toBe(2);
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    // #9950: the status flip in the row used to be the only confirmation.
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: 'API key "CI deploy key" revoked' }),
    );
  });

  it('revoke 404 (already gone): toasts, closes the modal, and refetches the list (sweep A2)', async () => {
    routeFetch({ status: 404, payload: { error: 'API key not found' } });
    await renderPage();
    expect(listFetches()).toBe(1);

    await pressAction('Revoke');
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'API key not found' })),
    );
    await waitFor(() => expect(screen.queryByText('Revoke API Key')).toBeNull());
    expect(listFetches()).toBe(2);
  });

  it('rotate failure (403): toasts, keeps the modal open, does not refetch', async () => {
    routeFetch({ status: 403, payload: { error: 'Not allowed to rotate' } });
    await renderPage();

    await pressAction('Rotate');
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate Key' }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Not allowed to rotate' })),
    );
    expect(screen.getByText('Rotate API Key')).toBeInTheDocument();
    expect(screen.queryByText('Your API Key')).toBeNull();
    expect(listFetches()).toBe(1);
  });

  it('rotate success: closes the modal and still shows the new key', async () => {
    routeFetch({ status: 200, payload: { key: 'brz_new_secret_value' } });
    await renderPage();

    await pressAction('Rotate');
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate Key' }));

    await screen.findByDisplayValue('brz_new_secret_value');
    expect(screen.queryByText('Rotate API Key')).toBeNull();
    expect(listFetches()).toBe(2);
  });

  it('create failure: toasts, keeps the form open, does not refetch', async () => {
    routeFetch({ status: 422, payload: { error: 'Create blew up' } });
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
    const form = (await screen.findByPlaceholderText('My API Key')).closest('form')!;
    fireEvent.change(within(form).getByPlaceholderText('My API Key'), { target: { value: 'New key' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Select all' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Create Key' }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Create blew up' })),
    );
    expect(screen.getByPlaceholderText('My API Key')).toHaveValue('New key');
    expect(listFetches()).toBe(1);
  });

  it('create success: closes the form and shows the created key', async () => {
    routeFetch({ status: 201, payload: { key: 'brz_created_secret' } });
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
    const form = (await screen.findByPlaceholderText('My API Key')).closest('form')!;
    fireEvent.change(within(form).getByPlaceholderText('My API Key'), { target: { value: 'New key' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Select all' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Create Key' }));

    await screen.findByDisplayValue('brz_created_secret');
    expect(screen.queryByPlaceholderText('My API Key')).toBeNull();
    const createCall = fetchMock.mock.calls.find(([url, init]) => url === '/api-keys' && init?.method === 'POST');
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({ name: 'New key', orgId: 'org-1' });
    expect(listFetches()).toBe(2);
  });

  it('create POST body carries mcpDomains', async () => {
    routeFetch({ status: 201, payload: { key: 'brz_created_secret' } });
    await renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
    const form = (await screen.findByPlaceholderText('My API Key')).closest('form')!;
    fireEvent.change(within(form).getByPlaceholderText('My API Key'), { target: { value: 'Narrow key' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Select all' }));
    fireEvent.click(within(form).getByTestId('mcp-domains-selected'));
    fireEvent.click(within(form).getByTestId('mcp-domain-tickets'));
    fireEvent.click(within(form).getByRole('button', { name: 'Create Key' }));

    await screen.findByDisplayValue('brz_created_secret');
    const createCall = fetchMock.mock.calls.find(([url, init]) => url === '/api-keys' && init?.method === 'POST');
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      name: 'Narrow key',
      mcpDomains: ['tickets'],
    });
  });
});

describe('ApiKeysPage background refresh (#9656)', () => {
  it('keeps the rows and open modal visible while a refetch is in flight', async () => {
    let releaseSecond!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let gets = 0;
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.startsWith('/api-keys')) {
        gets += 1;
        if (gets > 1) await gate;
        return jsonResponse({ data: [KEY], pagination: { page: 1, limit: 20, total: 1 } });
      }
      return jsonResponse({ key: 'brz_new_secret_value' });
    });
    await renderPage();

    await pressAction('Rotate');
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate Key' }));
    await screen.findByDisplayValue('brz_new_secret_value');

    // Refetch is pending: rows + the new-key modal must not blink out.
    expect(gets).toBe(2);
    expect(screen.getAllByText('CI deploy key').length).toBeGreaterThan(0);
    expect(screen.getByDisplayValue('brz_new_secret_value')).toBeInTheDocument();

    releaseSecond();
    await act(async () => {});
    expect(screen.getAllByText('CI deploy key').length).toBeGreaterThan(0);
  });

  it('the first load shows the shared loading state, and the page already has its title', async () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    render(<ApiKeysPage />);
    expect(await screen.findByTestId('api-keys-state-loading')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'API Keys' })).toBeInTheDocument();
  });
});

describe('ApiKeysPage — MCP tool list mode (#12429)', () => {
  // The exact row GET /api-keys answers with (routes/apiKeys.ts).
  const AI_KEY = {
    ...KEY, scopes: ['ai:read'], lastUsedAt: null, expiresAt: null, rateLimit: 1000, mcpDomains: null,
    mcpToolListMode: 'full', mcpToolListModeEffective: { mode: 'full', source: 'credential' },
  };
  const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH');
  const select = () => screen.getByTestId('mcp-tool-list-mode') as HTMLSelectElement;
  const effectiveLine = () => screen.getByTestId('mcp-tool-list-effective').textContent;

  function route(key: Record<string, unknown>, opts: { mcpToolListDefault?: string; patch?: Mutation } = {}) {
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return jsonResponse({ data: [key], pagination: { page: 1, limit: 20, total: 1 }, mcpToolListDefault: opts.mcpToolListDefault ?? 'full' });
      }
      return jsonResponse(opts.patch?.payload ?? {}, opts.patch?.status ?? 200);
    });
  }
  async function openView() {
    await renderPage();
    await pressAction('View');
    await screen.findByText('API Key Details');
  }

  it('the row keeps mcpToolListMode and mcpToolListModeEffective from the GET body', async () => {
    route({ ...AI_KEY, mcpToolListMode: null, mcpToolListModeEffective: { mode: 'progressive', source: 'deployment_default' } }, { mcpToolListDefault: 'progressive' });
    await openView();
    expect(select().value).toBe('inherit');
    expect(effectiveLine()).toContain('Progressive — deployment default');
    expect(screen.getByText('Inherit (deployment default: Progressive)')).toBeInTheDocument();
  });

  it('Save PATCHes only the mode, shows the new effective line and keeps the list row in step', async () => {
    route(AI_KEY, { patch: { status: 200, payload: { ...AI_KEY, mcpToolListMode: 'progressive', mcpToolListModeEffective: { mode: 'progressive', source: 'credential' } } } });
    await openView();
    const save = screen.getByTestId('api-key-tool-list-save');
    expect(save).toBeDisabled();
    fireEvent.change(select(), { target: { value: 'progressive' } });
    fireEvent.click(save);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]![0]).toBe('/api-keys/key-1');
    expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ mcpToolListMode: 'progressive' });
    await waitFor(() => expect(effectiveLine()).toContain('Progressive — set on this key'));
    expect(screen.getByTestId('api-key-tool-list-save')).toBeDisabled();
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    // Reopening shows the saved value without a refetch.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await pressAction('View');
    expect(select().value).toBe('progressive');
  });

  it('a list that was asked for before the save does not bring the old mode back', async () => {
    const other = { ...AI_KEY, id: 'key-2', name: 'Second key' };
    let late!: (r: Response) => void;
    let reads = 0;
    const list = () => jsonResponse({ data: [AI_KEY, other], pagination: { page: 1, limit: 25, total: 2 }, mcpToolListDefault: 'full' });
    fetchMock.mockImplementation(async (_input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'PATCH') return jsonResponse({ ...AI_KEY, mcpToolListMode: 'progressive', mcpToolListModeEffective: { mode: 'progressive', source: 'credential' } });
      if (method !== 'GET') return jsonResponse({});
      reads += 1;
      return reads === 1 ? list() : new Promise<Response>((resolve) => { late = resolve; });
    });
    await renderPage();
    await pressAction('Revoke', 'key-2');
    fireEvent.click(screen.getByRole('button', { name: /^Revoke key$/i }));
    await waitFor(() => expect(reads).toBe(2));
    await pressAction('View');
    fireEvent.change(select(), { target: { value: 'progressive' } });
    fireEvent.click(screen.getByTestId('api-key-tool-list-save'));
    await waitFor(() => expect(effectiveLine()).toContain('Progressive — set on this key'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => late(list()));
    await pressAction('View');
    expect(select().value).toBe('progressive');
  });

  it('a link with an order the server does not know opens the list in its usual order', async () => {
    window.history.replaceState(null, '', '/settings/api-keys#sort=scopes.asc');
    route(AI_KEY);
    await renderPage();
    const asked = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api-keys?'));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((url) => url.includes('sort='))).toEqual([]);
    window.history.replaceState(null, '', '/');
  });

  it('inherit is sent as null; a failure toasts and keeps the choice', async () => {
    route(AI_KEY, { patch: { status: 403, payload: { error: 'MFA required' } } });
    await openView();
    fireEvent.change(select(), { target: { value: 'inherit' } });
    fireEvent.click(screen.getByTestId('api-key-tool-list-save'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(JSON.parse(String(patches()[0]![1]!.body))).toEqual({ mcpToolListMode: null });
    expect(select().value).toBe('inherit');
    expect(screen.getByTestId('api-key-tool-list-save')).not.toBeDisabled();
  });

  it('a save that answers after another key was opened does not touch that key\'s draft', async () => {
    const other = { ...AI_KEY, id: 'key-2', name: 'Second key' };
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse({ data: [AI_KEY, other], pagination: { page: 1, limit: 20, total: 2 }, mcpToolListDefault: 'full' });
      }
      return new Promise<Response>((resolve) => { answer = resolve; });
    });
    await renderPage();
    await pressAction('View');
    fireEvent.change(select(), { target: { value: 'progressive' } });
    fireEvent.click(screen.getByTestId('api-key-tool-list-save'));
    await waitFor(() => expect(patches()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await pressAction('View', 'key-2');
    expect(select().value).toBe('full');
    answer(jsonResponse({ ...AI_KEY, mcpToolListMode: 'progressive', mcpToolListModeEffective: { mode: 'progressive', source: 'credential' } }));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(select().value).toBe('full');
    expect(screen.getByTestId('api-key-tool-list-save')).toBeDisabled();
  });

  it('a discarded choice does not survive closing the modal', async () => {
    route(AI_KEY);
    await openView();
    fireEvent.change(select(), { target: { value: 'progressive' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await pressAction('View');
    expect(select().value).toBe('full');
  });

  it('no field on a key that cannot reach the MCP server', async () => {
    route({ ...AI_KEY, scopes: ['devices:read'] });
    await openView();
    expect(screen.queryByTestId('mcp-tool-list-mode')).toBeNull();
  });

  it('read-only (no Save) on a revoked key', async () => {
    route({ ...AI_KEY, status: 'revoked' });
    await openView();
    expect(select()).toBeDisabled();
    expect(screen.queryByTestId('api-key-tool-list-save')).toBeNull();
  });

  it('create: the form shows the deployment default and the POST carries the mode', async () => {
    route(AI_KEY, { mcpToolListDefault: 'progressive', patch: { status: 200, payload: { key: 'brz_new' } } });
    await renderPage();
    fireEvent.click(screen.getAllByRole('button', { name: 'Create Key' })[0]!);
    const form = screen.getByText('Select all').closest('form')!;
    fireEvent.change(within(form).getByPlaceholderText('My API Key'), { target: { value: 'New key' } });
    fireEvent.click(within(form).getByText('Select all'));
    expect(within(form).getByText('Inherit (deployment default: Progressive)')).toBeInTheDocument();
    fireEvent.change(within(form).getByTestId('mcp-tool-list-mode'), { target: { value: 'full' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Create Key' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({ mcpToolListMode: 'full' });
  });
});

describe('ApiKeysPage search over every page', () => {
  const page2Key = { ...KEY, id: 'key-73', name: 'Far away key', status: 'revoked', orgId: 'org-9', orgName: 'Acme Corp' };
  const listUrls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api-keys?'));

  beforeEach(() => {
    fetchMock.mockImplementation(async (input) => {
      const params = new URLSearchParams(String(input).split('?')[1]);
      const search = params.get('search') ?? '';
      if (search === 'nothing') return jsonResponse({ data: [], pagination: { page: 1, limit: 50, total: 0 } });
      if (search) return jsonResponse({ data: [page2Key], pagination: { page: 1, limit: 50, total: 1 } });
      return jsonResponse({ data: [{ ...KEY, orgId: 'org-8', orgName: 'Beta Ltd' }], pagination: { page: Number(params.get('page')), limit: 50, total: 73 } });
    });
  });

  it('shows how many keys there are, not how many are on the page', async () => {
    await renderPage();
    expect(screen.getByText(/of 73/)).toBeInTheDocument();
  });

  it('finds a key of another page, starting again at page 1', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('api-keys-pager-next'));
    await waitFor(() => expect(listUrls().at(-1)).toContain('page=2'));
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'far' } });
    expect(await screen.findByText('Far away key')).toBeInTheDocument();
    expect(listUrls().at(-1)).toBe('/api-keys?page=1&limit=50&search=far');
  });

  it('offers every status and asks the server for it', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('api-keys-filter-quick-revoked'));
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=1&limit=50&status=revoked'));
  });

  it('sorts every key on the server by a press on a header, starting again at page 1, and keeps it over a page and a search', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('api-keys-pager-next'));
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=2&limit=50'));
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name' }));
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=1&limit=50&sort=name&order=asc'));
    expect(screen.getByRole('columnheader', { name: /Name/ })).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(screen.getByTestId('api-keys-pager-next'));
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=2&limit=50&sort=name&order=asc'));
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'far' } });
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=1&limit=50&search=far&sort=name&order=asc'));
    fireEvent.click(screen.getByTestId('api-keys-table-sort-name'));
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=1&limit=50&search=far&sort=name&order=desc'));
  });

  it('offers a sort for every column that the server sorts, and none for the scopes', async () => {
    orgState.currentOrgId = null;
    await renderPage();
    for (const key of ['name', 'organization', 'keyPrefix', 'createdAt', 'lastUsedAt', 'expiresAt', 'status']) {
      fireEvent.click(screen.getByTestId(`api-keys-table-sort-${key}`));
      await waitFor(() => expect(listUrls().at(-1)).toBe(`/api-keys?page=1&limit=50&sort=${key}&order=asc`));
    }
    expect(screen.queryByRole('button', { name: 'Sort by Scopes' })).toBeNull();
  });

  it('an answer in the former order does not replace the one in the new order', async () => {
    await renderPage();
    const answers: Array<(name: string) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      answers.push((name) => resolve(jsonResponse({ data: [{ ...KEY, name }], pagination: { page: 1, limit: 50, total: 73 } })));
    }));
    fireEvent.click(screen.getByTestId('api-keys-table-sort-name'));
    fireEvent.click(screen.getByTestId('api-keys-table-sort-status'));
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[1]!('newer');
    expect(await screen.findByText('newer')).toBeInTheDocument();
    answers[0]!('older');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('older')).toBeNull();
  });

  it('no match says so and clears the filters; it does not say that there are no keys', async () => {
    await renderPage();
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'nothing' } });
    fireEvent.click(await screen.findByTestId('api-keys-state-clear-filters'));
    expect(await screen.findByText('CI deploy key')).toBeInTheDocument();
    expect(screen.queryByText('No API keys found')).toBeNull();
  });

  it('with all organizations in view the customer is named in the list and before a revoke', async () => {
    orgState.currentOrgId = null;
    await renderPage();
    expect(screen.getByTestId('api-key-org-key-1')).toHaveTextContent('Beta Ltd');
    await pressAction('Revoke');
    expect(await screen.findByTestId('api-key-revoke-org')).toHaveTextContent('Beta Ltd');
  });

  it('revoking the last key of the last page shows the page before, not "no match"', async () => {
    let revoked = false;
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE') { revoked = true; return jsonResponse({ success: true }); }
      const params = new URLSearchParams(String(input).split('?')[1]);
      const page = Number(params.get('page'));
      const rows = page === 1 ? [KEY] : revoked ? [] : [{ ...KEY, id: 'key-21', name: 'Key on page two' }];
      return jsonResponse({ data: rows, pagination: { page, limit: 50, total: revoked ? 50 : 51 } });
    });
    await renderPage();
    fireEvent.click(screen.getByTestId('api-keys-filter-quick-active'));
    await waitFor(() => expect(listUrls().at(-1)).toContain('status=active'));
    fireEvent.click(screen.getByTestId('api-keys-pager-next'));
    await screen.findByText('Key on page two');
    await pressAction('Revoke', 'key-21');
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke Key' }));
    expect(await screen.findByText('CI deploy key')).toBeInTheDocument();
    expect(screen.queryByTestId('api-keys-state-no-match')).toBeNull();
  });

  it('does not say that there are no keys while cleared filters are read again, or when that read fails', async () => {
    await renderPage();
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'nothing' } });
    const clear = await screen.findByTestId('api-keys-state-clear-filters');
    fetchMock.mockImplementation(async () => jsonResponse({}, 500));
    fireEvent.click(clear);
    expect(screen.queryByText('No API keys found')).toBeNull();
    const retry = await screen.findByTestId('api-keys-state-retry');
    expect(screen.queryByText('No API keys found')).toBeNull();
    fetchMock.mockImplementation(async () => jsonResponse({ data: [KEY], pagination: { page: 1, limit: 50, total: 1 } }));
    fireEvent.click(retry);
    expect(await screen.findByText('CI deploy key')).toBeInTheDocument();
  });

  it('Retry after a failed search asks for the page of that search, not for the page on screen', async () => {
    await renderPage();
    fireEvent.click(screen.getByTestId('api-keys-pager-next'));
    await waitFor(() => expect(listUrls().at(-1)).toContain('page=2'));
    fetchMock.mockImplementation(async () => jsonResponse({}, 500));
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'far' } });
    fireEvent.click(await screen.findByTestId('api-keys-state-retry'));
    await waitFor(() => expect(listUrls().filter((url) => url.includes('search=far'))).toHaveLength(2));
    expect(listUrls().at(-1)).toContain('page=1&');
  });

  it('drops the answer to an earlier search', async () => {
    await renderPage();
    let answerSlow: (res: Response) => void = () => {};
    fetchMock.mockImplementation((input) => (String(input).includes('search=slow')
      ? new Promise<Response>((resolve) => { answerSlow = resolve; })
      : Promise.resolve(jsonResponse({ data: [page2Key], pagination: { page: 1, limit: 50, total: 1 } }))));
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'slow' } });
    await waitFor(() => expect(listUrls().at(-1)).toContain('search=slow'));
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'far' } });
    await screen.findByText('Far away key');
    await act(async () => { answerSlow(jsonResponse({ data: [{ ...KEY, name: 'Late key' }], pagination: { page: 1, limit: 50, total: 1 } })); });
    expect(screen.queryByText('Late key')).toBeNull();
    expect(screen.getByText('Far away key')).toBeInTheDocument();
  });
});

describe('ApiKeysPage: the shared list', () => {
  const keys = (count: number) => Array.from({ length: count }, (_, i) => ({ ...KEY, id: `k-${i}`, name: `Key ${i}` }));
  const listUrls = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/api-keys?'));
  beforeEach(() => {
    fetchMock.mockImplementation(async () => jsonResponse({ data: keys(2), pagination: { page: 1, limit: 50, total: 120 } }));
  });

  it('a link opens the same state, order and page', async () => {
    const first = render(<ApiKeysPage />);
    fireEvent.click(await screen.findByTestId('api-keys-filter-quick-active'));
    await waitFor(() => expect(listUrls().at(-1)).toContain('status=active'));
    fireEvent.click(screen.getByTestId('api-keys-table-sort-expiresAt'));
    await waitFor(() => expect(listUrls().at(-1)).toContain('sort=expiresAt&order=asc'));
    fireEvent.click(screen.getByTestId('api-keys-pager-next'));
    const url = '/api-keys?page=2&limit=50&status=active&sort=expiresAt&order=asc';
    await waitFor(() => expect(listUrls().at(-1)).toBe(url));
    first.unmount();
    fetchMock.mockClear();
    render(<ApiKeysPage />);
    await waitFor(() => expect(listUrls()).toEqual([url]));
  });

  it('what is typed in the search is in the request and never in the address', async () => {
    window.history.replaceState(null, '', '/settings/api-keys#page=2');
    render(<ApiKeysPage />);
    await waitFor(() => expect(listUrls()).toEqual(['/api-keys?page=2&limit=50']));
    await screen.findByText('Key 0');
    fireEvent.change(screen.getByTestId('api-keys-filter-search'), { target: { value: 'typed-text' } });
    await waitFor(() => expect(listUrls().at(-1)).toBe('/api-keys?page=1&limit=50&search=typed-text'));
    expect(window.location.href).not.toContain('typed');
    expect(window.location.hash).not.toContain('page=');
  });

  it('asks for no more keys at once than the server gives', async () => {
    window.history.replaceState(null, '', '/settings/api-keys#size=200');
    render(<ApiKeysPage />);
    await waitFor(() => expect(listUrls()).toEqual(['/api-keys?page=1&limit=50']));
  });

  it('a revoked key says so in its row while the list is read again', async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    render(<ApiKeysPage />);
    await screen.findByText('Key 0');
    fetchMock.mockImplementation((_url, init) => (init?.method === 'DELETE' ? Promise.resolve(jsonResponse({ success: true })) : promise));
    await pressAction('Revoke', 'k-0');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Key' }));
    const row = within(screen.getByTestId('api-keys-table-row-k-0'));
    expect(await row.findByText('Revoked')).toBeInTheDocument();
    expect(screen.queryByTestId('api-keys-menu-k-0')).toBeNull();
    await act(async () => resolve(jsonResponse({ data: [{ ...keys(1)[0], status: 'revoked', name: 'Read again' }], pagination: { page: 1, limit: 50, total: 120 } })));
    expect(await screen.findByText('Read again')).toBeInTheDocument();
  });

  it('a person without access sees that, and no Retry', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'No access' }, 403));
    render(<ApiKeysPage />);
    expect(await screen.findByTestId('api-keys-state-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('api-keys-state-retry')).toBeNull();
  });
});

describe('ApiKeysPage windows are dialogs', () => {
  const escape = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape' });
  const hasFocus = (el: HTMLElement) => waitFor(() => expect(el.contains(document.activeElement)).toBe(true));

  beforeEach(() => routeFetch({ status: 200, payload: { key: 'brz_new_secret_value' } }));

  it.each([
    ['View', 'API Key Details'],
    ['Rotate', 'Rotate API Key'],
    ['Revoke', 'Revoke API Key'],
  ])('%s: takes the focus and closes on Escape', async (action, title) => {
    await renderPage();
    await pressAction(action);
    const dialog = screen.getByRole('dialog', { name: title });
    await hasFocus(dialog);
    escape(dialog);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the create form closes on Escape when empty, and asks when something was typed', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
    escape(screen.getByRole('dialog', { name: 'Create API Key' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Create Key' }));
    fireEvent.change(screen.getByPlaceholderText('My API Key'), { target: { value: 'New key' } });
    escape(screen.getByRole('dialog', { name: 'Create API Key' }));
    expect(screen.getByPlaceholderText('My API Key')).toHaveValue('New key');
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(screen.queryByPlaceholderText('My API Key')).toBeNull();
  });

  it('a new key that was not copied is not lost to Escape', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      await renderPage();
      await pressAction('Rotate');
      fireEvent.click(screen.getByRole('button', { name: 'Rotate Key' }));
      await screen.findByDisplayValue('brz_new_secret_value');
      const dialog = screen.getByRole('dialog', { name: 'API Key Rotated' });
      await hasFocus(dialog);

      escape(dialog);
      const question = (await screen.findByTestId('settings-discard-dialog')).closest<HTMLElement>('[role="dialog"]')!;
      expect(question).toHaveTextContent('Close without copying the key?');
      fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
      expect(screen.getByDisplayValue('brz_new_secret_value')).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
      await within(dialog).findByText('Copied');
      escape(dialog);
      expect(screen.queryByDisplayValue('brz_new_secret_value')).toBeNull();
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});
