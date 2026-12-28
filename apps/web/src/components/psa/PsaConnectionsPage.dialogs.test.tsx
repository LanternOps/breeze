import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PsaConnectionsPage from './PsaConnectionsPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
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
    if (url.startsWith('/psa/tickets')) return jsonResponse({ data: [], pagination: { total: 0 } });
    if (method === 'GET' && url === '/psa/connections') return jsonResponse({ data: [CONNECTION] });
    if (method === 'GET' && url === '/psa/connections/c1') return jsonResponse({ data: DETAILS });
    if (method === 'POST' && url === '/psa/connections/c1/test') {
      return jsonResponse({ success: true, message: 'Credentials OK' });
    }
    if (method === 'POST' && (url === '/psa/connections' || url === '/psa/connections/c1/status')) return jsonResponse({ id: 'c9' });
    if (method === 'PATCH' && url === '/psa/connections/c1') return jsonResponse({ id: 'c1' });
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

});

describe('PsaConnectionsPage test from the edit window', () => {
  it('shows the result in the window and keeps unsaved changes', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    fireEvent.change(await screen.findByLabelText(/connection name/i), { target: { value: 'Renamed' } });
    fireEvent.change(screen.getByLabelText(/default project or queue/i), { target: { value: 'OPS' } });
    await user.click(screen.getByTestId('psa-test-connection'));
    expect(await screen.findByTestId('psa-test-result')).toHaveTextContent('Credentials OK');
    expect(screen.getByRole('dialog', { name: 'Edit PSA Connection' })).toBeInTheDocument();
    expect(screen.getByLabelText(/connection name/i)).toHaveValue('Renamed');
    expect(screen.getByLabelText(/default project or queue/i)).toHaveValue('OPS');
  });

  it('takes the result away once the credentials are edited: it was about the stored ones', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await user.click(await screen.findByTestId('psa-test-connection'));
    await screen.findByTestId('psa-test-result');
    fireEvent.change(screen.getByTestId('psa-credential-username'), { target: { value: 'other@acme.com' } });
    await waitFor(() => expect(screen.queryByTestId('psa-test-result')).toBeNull());
  });
});

describe('PsaConnectionsPage test that is still running when the form is closed', () => {
  it('neither marks nor fills the form opened next', async () => {
    const base = fetchMock.getMockImplementation()!;
    let answer!: () => void;
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/test')) await new Promise<void>((resolve) => { answer = resolve; });
      return base(input, init);
    });
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await user.click(await screen.findByTestId('psa-test-connection'));
    expect(screen.getByTestId('psa-test-connection')).toBeDisabled();
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    expect(await screen.findByTestId('psa-test-connection')).toBeEnabled();
    await act(async () => { answer(); });
    expect(screen.queryByTestId('psa-test-result')).toBeNull();
  });
});

describe('PsaConnectionsPage default queue', () => {
  const save = async (stored: string | undefined, typed: string) => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/psa/connections/c1' && !init?.method
        ? jsonResponse({ data: { ...DETAILS, settings: stored ? { defaultQueue: stored } : {} } })
        : base(input, init));
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    fireEvent.change(await screen.findByLabelText(/default project or queue/i), { target: { value: typed } });
    await user.click(screen.getByRole('button', { name: /save|update/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    return JSON.parse(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!.body as string).settings;
  };

  it('sends a cleared queue, because the server keeps what is not sent', async () => {
    expect(await save('OPS', '')).toEqual({ defaultQueue: '' });
  });

  it('sends none when there was none', async () => {
    expect(await save(undefined, '')).toEqual({});
  });

  it('does not claim that tickets are created in it', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /add connection/i }));
    const queue = await screen.findByLabelText(/default project or queue/i);
    expect(queue).toHaveAccessibleDescription(/does not use it when it creates tickets/i);
    expect(screen.queryByText(/used when creating tickets/i)).toBeNull();
  });
});

describe('PsaConnectionsPage clears a stored value', () => {
  const saveWith = async (change: () => void) => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/psa/connections/c1' && !init?.method
        ? jsonResponse({ data: { ...DETAILS, credentials: { ...DETAILS.credentials, email: 'old@acme.com' } } })
        : base(input, init));
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await screen.findByDisplayValue('old@acme.com');
    change();
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    return JSON.parse(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH')![1]!.body as string).credentials;
  };
  const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });

  // The route deletes a key on null, and keeps what it is not sent.
  it.each(['', '   '])('tells the server to delete a user name that was cleared to "%s"', async (blank) => {
    const sent = await saveWith(() => type('psa-credential-username', blank));
    expect(sent).toEqual({ username: null });
  });

  it('tells the server about a cleared address, so that it can refuse it with the reason', async () => {
    const sent = await saveWith(() => fireEvent.change(screen.getByLabelText(/instance url/i), { target: { value: '' } }));
    expect(sent.baseUrl).toBeNull();
  });

  it('keeps a stored secret whose field is empty, also one that was typed and cleared again', async () => {
    const sent = await saveWith(() => {
      type('psa-credential-apiToken', 'typed');
      type('psa-credential-apiToken', '');
    });
    // Nothing changed, so nothing about credentials is sent.
    expect(sent).toBeUndefined();
  });

  // The route takes a sent email as a switch to email plus token, and then
  // deletes a stored personal access token or password.
  it('does not send the unchanged email along with another value', async () => {
    expect(await saveWith(() => type('psa-credential-personalAccessToken', 'pat'))).toEqual({ personalAccessToken: 'pat' });
  });

  it('sends every value for another address, where the server keeps none', async () => {
    const sent = await saveWith(() => fireEvent.change(screen.getByLabelText(/instance url/i), { target: { value: 'https://new.example.test' } }));
    expect(sent).toEqual({ baseUrl: 'https://new.example.test', username: 'admin@acme.com', email: 'old@acme.com' });
  });
});

describe('PsaConnectionsPage clears an optional value', () => {
  it('tells the server to delete the ConnectWise client ID, and nothing else', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/psa/connections/c1' && !init?.method
        ? jsonResponse({
            data: {
              ...DETAILS,
              provider: 'connectwise',
              credentials: { baseUrl: 'https://cw.example.test', companyId: 'acme', clientId: 'client-1' },
              credentialFields: { publicKey: true, privateKey: true },
            },
          })
        : base(input, init));
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await screen.findByDisplayValue('client-1');
    fireEvent.change(screen.getByTestId('psa-credential-clientId'), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const [, init] = fetchMock.mock.calls.find(([, options]) => options?.method === 'PATCH')!;
    expect(JSON.parse(init!.body as string).credentials).toEqual({ clientId: null });
  });
});

describe('PsaConnectionsPage form opened while the former action still runs', () => {
  /** Two connections; the list is held once `holdList` is set. */
  const start = async () => {
    const base = fetchMock.getMockImplementation()!;
    const waiting: Array<() => void> = [];
    const state = { holdList: false, holdDetails: false };
    const details: Array<() => void> = [];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/psa/connections') {
        if (state.holdList) await new Promise<void>((resolve) => { waiting.push(resolve); });
        return jsonResponse({ data: [CONNECTION, { ...CONNECTION, id: 'c2', name: 'Second' }] });
      }
      if (url === '/psa/connections/c2') {
        if (state.holdDetails) await new Promise<void>((resolve) => { details.push(resolve); });
        return jsonResponse({ data: { ...DETAILS, id: 'c2', name: 'Second' } });
      }
      return base(input, init);
    });
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    const edit = async (n: number) => user.click((await screen.findAllByRole('button', { name: /^edit$/i }))[n]!);
    await screen.findAllByRole('button', { name: /^edit$/i });
    return { user, waiting, details, state, edit };
  };
  const saveFirstAndCancel = async ({ user, waiting, state, edit }: Awaited<ReturnType<typeof start>>) => {
    await edit(0);
    await screen.findByRole('dialog', { name: 'Edit PSA Connection' });
    state.holdList = true;
    await user.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(waiting).toHaveLength(1));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  };

  it('stays open with its text when the save of the former one finishes', async () => {
    const page = await start();
    await saveFirstAndCancel(page);
    await page.edit(1);
    fireEvent.change(await screen.findByDisplayValue('Second'), { target: { value: 'Typed' } });
    expect(screen.getByRole('button', { name: /save changes/i })).toBeEnabled();
    await act(async () => { page.waiting.forEach((answer) => answer()); });
    expect(screen.getByDisplayValue('Typed')).toBeInTheDocument();
  });

  it('still opens when its values arrive after the save of the former one finished', async () => {
    const page = await start();
    await saveFirstAndCancel(page);
    page.state.holdDetails = true;
    await page.edit(1);
    await act(async () => { page.waiting.forEach((answer) => answer()); });
    await act(async () => { page.details.forEach((answer) => answer()); });
    expect(await screen.findByDisplayValue('Second')).toBeInTheDocument();
  });

  it('stays open when the deletion of the former one finishes', async () => {
    const page = await start();
    await page.user.click((await screen.findAllByTestId('psa-connection-delete'))[0]!);
    page.state.holdList = true;
    await page.user.click(await screen.findByRole('button', { name: 'Delete connection' }));
    await waitFor(() => expect(page.waiting).toHaveLength(1));
    await page.user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await page.edit(1);
    await screen.findByDisplayValue('Second');
    await act(async () => { page.waiting.forEach((answer) => answer()); });
    expect(screen.getByDisplayValue('Second')).toBeInTheDocument();
  });

  it('reads the values of the same connection only after its save', async () => {
    const page = await start();
    const base = fetchMock.getMockImplementation()!;
    let saved!: () => void;
    const order: string[] = [];
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'PATCH') {
        await new Promise<void>((resolve) => { saved = resolve; });
        order.push('saved');
      } else if (String(input) === '/psa/connections/c1') order.push('read');
      return base(input, init);
    });
    await page.edit(0);
    await page.user.click(await screen.findByRole('button', { name: /save changes/i }));
    await page.user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await page.edit(0);
    await act(async () => { saved(); });
    await screen.findByRole('dialog', { name: 'Edit PSA Connection' });
    expect(order).toEqual(['read', 'saved', 'read']);
  });

  it('closes the form that was saved', async () => {
    const page = await start();
    await page.edit(0);
    await page.user.click(await screen.findByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('PsaConnectionsPage form says what it can do', () => {
  it('offers no Test while adding, and says when it can be tested', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /add connection/i }));
    await screen.findByRole('dialog', { name: 'Add PSA Connection' });
    expect(screen.queryByTestId('psa-test-connection')).toBeNull();
    expect(screen.getByTestId('psa-test-after-save')).toHaveTextContent(/once it is saved/i);
    expect(screen.getByRole('combobox', { name: 'Provider' })).toBeEnabled();
  });

  it('shows the provider as fixed while editing', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    const provider = await screen.findByRole('textbox', { name: 'Provider' });
    expect(provider).toHaveValue('Jira');
    expect(provider).toHaveAttribute('readonly');
    expect(provider).toHaveAccessibleDescription(/cannot be changed/i);
    expect(screen.queryByRole('combobox', { name: 'Provider' })).toBeNull();
  });
});

describe('PsaConnectionsPage says what worked', () => {
  const toasted = (message: string) =>
    waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));

  it('add', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /add connection/i }));
    fireEvent.change(screen.getByLabelText(/connection name/i), { target: { value: 'Jira Prod' } });
    await user.click(screen.getByRole('button', { name: /create connection/i }));
    await toasted('Connection "Jira Prod" added');
  });

  it('edit', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^edit$/i }));
    await user.click(await screen.findByRole('button', { name: /save changes/i }));
    await toasted('Connection "Primary" saved');
  });

  it('pause', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByRole('button', { name: /^pause$/i }));
    await toasted('Connection "Primary" paused');
  });

  it('delete', async () => {
    const user = userEvent.setup();
    render(<PsaConnectionsPage />);
    await user.click(await screen.findByTestId('psa-connection-delete'));
    await user.click(await screen.findByRole('button', { name: 'Delete connection' }));
    await toasted('Connection "Primary" deleted');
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
      if (url.startsWith('/psa/tickets')) return jsonResponse({ data: [], pagination: { total: 0 } });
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
    const dialog = await screen.findByTestId('psa-test-result');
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
