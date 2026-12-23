import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PsaConnectionsPage from './PsaConnectionsPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  resolveApiOrigin: vi.fn(() => 'https://example.test'),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: {} }),
}));
vi.mock('@/lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'organization', partnerId: null }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector({ organizations: [], currentOrgId: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

const CONNECTION = { id: 'c1', provider: 'jira', name: 'Primary', status: 'active' };
const DETAILS = {
  ...CONNECTION,
  settings: {},
  credentials: { baseUrl: 'https://acme.atlassian.net', username: 'admin@acme.com' },
  hasCredentials: true,
  credentialFields: { apiToken: true },
};

const jsonResponse = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

let requests: Array<{ url: string; method: string }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  requests = [];
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ url, method });
    if (url.startsWith('/psa/tickets')) return jsonResponse({ data: [] });
    if (method === 'GET' && url === '/psa/connections') return jsonResponse({ data: [CONNECTION] });
    if (method === 'GET' && url === '/psa/connections/c1') return jsonResponse({ data: DETAILS });
    if (method === 'POST' && url === '/psa/connections/c1/test') {
      return jsonResponse({ success: true, message: 'Credentials OK' });
    }
    if (method === 'DELETE' && url === '/psa/connections/c1') return jsonResponse({ success: true });
    throw new Error(`Unexpected fetchWithAuth call: ${method} ${url}`);
  });
});

describe('PsaConnectionsPage heading level', () => {
  it('standalone renders the page title as the h1', async () => {
    render(<PsaConnectionsPage />);
    expect(await screen.findByRole('heading', { level: 1, name: 'PSA Integrations' })).toBeInTheDocument();
  });

  it('embedded renders the title as an h2 and no h1 (the Integrations page owns the h1)', async () => {
    render(<PsaConnectionsPage embedded />);
    expect(await screen.findByRole('heading', { level: 2, name: 'PSA Integrations' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
    expect(screen.getByRole('button', { name: /add connection/i })).toBeInTheDocument();
  });
});

describe('PsaConnectionsPage modals are real dialogs (Escape closes)', () => {
  async function expectDialogClosesOnEscape(name: string) {
    const dialog = await screen.findByRole('dialog', { name });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  }

  it('add', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /add connection/i }));
    await expectDialogClosesOnEscape('Add PSA Connection');
  });

  it('edit', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await expectDialogClosesOnEscape('Edit PSA Connection');
  });

  it('delete', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByTestId('psa-connection-delete'));
    const dialog = await screen.findByRole('dialog', { name: 'Delete PSA Connection' });
    // Active connections keep their active warning in the confirm.
    expect(dialog).toHaveTextContent('Deleting it removes the connection immediately.');
    await expectDialogClosesOnEscape('Delete PSA Connection');
    expect(requests.some(r => r.method === 'DELETE')).toBe(false);
  });

  it('delete confirm still DELETEs and closes', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByTestId('psa-connection-delete'));
    await screen.findByRole('dialog', { name: 'Delete PSA Connection' });
    await user.click(screen.getByRole('button', { name: 'Delete connection' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests).toContainEqual({ url: '/psa/connections/c1', method: 'DELETE' });
  });

  it('test result', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await user.click(await screen.findByTestId('psa-test-connection'));
    const dialog = await screen.findByRole('dialog', { name: 'Connection Test Result' });
    expect(dialog).toHaveTextContent('Credentials OK');
    await expectDialogClosesOnEscape('Connection Test Result');
  });
});

// #12853: a connection failure ("the connection was refused") was followed by
// "Verify the credentials and API permissions…", which points away from the
// cause. The hint now names the server address first and fits either failure.
describe('PsaConnectionsPage failed test hint', () => {
  it('does not point only at the credentials when the connection was refused', async () => {
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.startsWith('/psa/tickets')) return jsonResponse({ data: [] });
      if (method === 'GET' && url === '/psa/connections') return jsonResponse({ data: [CONNECTION] });
      if (method === 'GET' && url === '/psa/connections/c1') return jsonResponse({ data: DETAILS });
      if (method === 'POST' && url === '/psa/connections/c1/test') {
        return jsonResponse({ success: false, error: 'the connection was refused' });
      }
      throw new Error(`Unexpected fetchWithAuth call: ${method} ${url}`);
    });
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await user.click(await screen.findByTestId('psa-test-connection'));
    const dialog = await screen.findByRole('dialog', { name: 'Connection Test Result' });
    expect(dialog).toHaveTextContent('the connection was refused');
    expect(dialog).toHaveTextContent("Check this connection's server address, credentials and API permissions.");
    expect(dialog).not.toHaveTextContent('Verify the credentials and API permissions');
  });
});

describe('Edit when the details cannot be read', () => {
  it('opens no form, says so with Retry, and Retry opens the stored values', async () => {
    const user = userEvent.setup();
    const base = fetchMock.getMockImplementation()!;
    let failing = true;
    fetchMock.mockImplementation(async (input, init) => {
      if (failing && String(input) === '/psa/connections/c1' && !init?.method) {
        return { ok: false, status: 500, statusText: 'x', json: vi.fn().mockResolvedValue({ error: 'Boom' }) } as unknown as Response;
      }
      return base(input, init);
    });
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    expect(await screen.findByTestId('psa-edit-load-error')).toHaveTextContent('Boom');
    expect(screen.queryByRole('button', { name: /save changes/i })).toBeNull();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);

    failing = false;
    await user.click(screen.getByTestId('psa-edit-load-error-retry'));
    expect(await screen.findByDisplayValue('https://acme.atlassian.net')).toBeInTheDocument();
    expect(requests.some((r) => r.method === 'PATCH')).toBe(false);
  });

  it('a late answer for another connection leaves the open form and its target alone', async () => {
    const user = userEvent.setup();
    const base = fetchMock.getMockImplementation()!;
    let answerFirst = (_: Response) => {};
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'PATCH') { requests.push({ url, method: 'PATCH' }); return jsonResponse({ success: true }); }
      if (url === '/psa/connections') return jsonResponse({ data: [CONNECTION, { ...CONNECTION, id: 'c2', name: 'Second' }] });
      if (url === '/psa/connections/c1') return new Promise<Response>((resolve) => { answerFirst = resolve; });
      if (url === '/psa/connections/c2') {
        return jsonResponse({ data: { ...DETAILS, id: 'c2', name: 'Second', credentials: { baseUrl: 'https://second.example.test', username: 'b' } } });
      }
      return base(input, init);
    });
    render(<PsaConnectionsPage />);
    const edit = await screen.findAllByRole('button', { name: /^edit$/i });
    await user.click(edit[0]!);
    await user.click(edit[1]!);
    await screen.findByDisplayValue('https://second.example.test');
    await act(async () => { answerFirst(jsonResponse({ data: DETAILS })); });
    expect(screen.getByDisplayValue('https://second.example.test')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(requests.filter((r) => r.method === 'PATCH').map((r) => r.url)).toEqual(['/psa/connections/c2']));
  });
});
