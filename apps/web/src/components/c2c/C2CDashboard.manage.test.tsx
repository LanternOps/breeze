import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const scope = vi.hoisted(() => ({ orgId: 'org-1' }));
vi.mock('@/hooks/useOrgScope', () => {
  const read = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: scope.orgId, org: null, error: null });
  return { useOrgScope: read, getOrgScope: read };
});
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import C2CDashboard from './C2CDashboard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { showToast } from '../shared/Toast';
import { answer, CONFIG, CONNECTION, deferred, JOB, openTab, findCell, getCell } from './c2cTestApi';

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
type Handler = () => Response | Promise<Response>;
let routes: Record<string, Handler>;

const sent = () =>
  fetchMock.mock.calls
    .filter(([, options]) => options?.method && options.method !== 'GET')
    .map(([url, options]) => ({
      method: options!.method,
      url: String(url),
      org: (options as { orgIdOverride?: string }).orgIdOverride,
      ...(options!.body ? { body: JSON.parse(String(options!.body)) } : {}),
    }));
const reads = (path: string) => fetchMock.mock.calls.filter(([url, o]) => String(url) === path && !o?.method).length;
const toasts = () => toastMock.mock.calls.map(([toast]) => toast);

function signIn(permissions = [{ resource: 'organizations', action: 'write' }]) {
  useAuthStore.setState({ user: { id: 'u1', permissions } as never });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/c2c');
  scope.orgId = 'org-1';
  signIn();
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
  routes = {
    'GET /c2c/connections': () => answer({ data: [CONNECTION] }),
    'GET /c2c/configs': () => answer({ data: [CONFIG] }),
    'GET /c2c/jobs': () => answer({ data: [JOB] }),
    'GET /c2c/items': () => answer({ data: [], total: 0 }),
    'GET /backup/configs': () => answer({ data: [{ id: 'st-1', name: 'Vault one', provider: 's3', enabled: true }] }),
  };
  fetchMock.mockImplementation(async (input, options) => {
    const handler = routes[`${options?.method ?? 'GET'} ${String(input).split('?')[0]}`];
    return handler ? handler() : answer({ error: 'no such route' }, 404);
  });
});

async function open(tab: Parameters<typeof openTab>[0] = 'connections') {
  const view = render(<C2CDashboard />);
  await findCell('Head office mail');
  if (tab !== 'connections') {
    openTab(tab);
    await screen.findByTestId(`c2c-${tab}-list`);
    await waitFor(() => expect(screen.getByTestId(`c2c-${tab}-list`).getAttribute('aria-busy')).toBe('false'));
  }
  return view;
}
const button = (name: string, within_: ReturnType<typeof within> | typeof screen = screen) => within_.getByRole('button', { name });
/** The row of the table with this name; its phone card is another element. */
const rowOf = (name: string) => screen.getAllByText(name).map((cell) => cell.closest('tr')).find(Boolean)!;
/** Presses an action of a row: the button in the row, or its entry in the menu of the row. */
async function press(action: string, name: string) {
  const row = within(rowOf(name));
  const inline = row.queryAllByRole('button').find((entry) => entry.textContent === action);
  if (!inline) fireEvent.click(row.getByRole('button', { name: `Actions for ${name}` }));
  // The list runs an action after the click, not in it.
  await act(async () => void fireEvent.click(inline ?? screen.getByRole('menuitem', { name: new RegExp(`^${action}`) })));
}
/** The result of a test, in the row of its connection. */
const findResult = async () => (await screen.findAllByTestId('c2c-connection-test-conn-1'))[0]!;
const dialog = () => within(screen.getByRole('dialog'));

/** What the server says of a token, and of a stored status (`routes/c2c/connections.ts`). */
const TOKEN_VALID = 'Platform app token is valid and Graph API is accessible';
const STATUS_ACTIVE = 'Connection is active and credentials are configured';

/** Has a list read again while a question or a form is open: a test without an answer does that for the connections. */
async function rereadConnections(rows: unknown[]) {
  routes['GET /c2c/connections'] = () => answer({ data: rows });
  const before = reads('/c2c/connections');
  await act(async () => pendingTest.resolve(answer(null, 504)));
  await waitFor(() => expect(reads('/c2c/connections')).toBe(before + 1));
}
let pendingTest: ReturnType<typeof deferred<Response>>;

describe('a connection: Test', () => {
  const TEST = 'POST /c2c/connections/conn-1/test';

  it('sends one request on two quick presses and shows the answer of the server with what was tried', async () => {
    const wait = deferred<Response>();
    routes[TEST] = () => wait.promise;
    await open();
    await press('Test', 'Head office mail');
    await press('Test', 'Head office mail');
    expect(sent()).toEqual([{ method: 'POST', url: '/c2c/connections/conn-1/test', org: 'org-1' }]);

    await act(async () => wait.resolve(answer({ status: 'success', message: TOKEN_VALID, checkedAt: '2026-03-29T10:00:00.000Z' })));
    const result = (await findResult());
    // Only the page's own sentence: the server's one claims more than was tested.
    expect(result.textContent).not.toContain('Graph API');
    expect(result.querySelector('.font-medium')?.textContent).toContain('It read no mailbox and no file.');
    expect(result.getAttribute('data-tone')).toBe('success');
  });

  it('does not draw a look at the stored status as a passed test', async () => {
    routes['GET /c2c/connections'] = () => answer({ data: [{ ...CONNECTION, authMethod: 'manual' }] });
    routes[TEST] = () => answer({ status: 'success', message: STATUS_ACTIVE, checkedAt: '2026-03-29T10:00:00.000Z' });
    await open();
    await press('Test', 'Head office mail');
    const result = await findResult();
    expect(result.textContent).not.toContain(STATUS_ACTIVE);
    expect(result.querySelector('.font-medium')?.textContent).toContain('Breeze looked only at the stored status.');
    expect(result.getAttribute('data-tone')).toBe('neutral');
  });

  it('shows a failed test as failed, although the request itself went through', async () => {
    routes[TEST] = () => answer({ status: 'failed', message: 'Consent was withdrawn', checkedAt: '2026-03-29T10:00:00.000Z' });
    await open();
    await press('Test', 'Head office mail');
    const result = await findResult();
    expect(result.textContent).toContain('Consent was withdrawn');
    expect(result.getAttribute('data-tone')).toBe('failed');
  });

  it('shows no result when the request was refused, and the words of the other pages for a second factor', async () => {
    routes[TEST] = () => answer({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    await open();
    await press('Test', 'Head office mail');
    await waitFor(() => expect(toasts()).toEqual([{ type: 'error', message: 'Multi-factor authentication is required. Sign out and sign in again with your second factor.' }]));
    expect(screen.queryByTestId('c2c-connection-test-conn-1')).toBeNull();
  });

  it('says that the result is not known when no answer came', async () => {
    routes[TEST] = () => Promise.reject(new TypeError('Failed to fetch'));
    await open();
    await press('Test', 'Head office mail');
    await waitFor(() => expect(toasts()[0]).toMatchObject({ type: 'warning', message: expect.stringContaining('Head office mail') }));
    expect(sent()).toHaveLength(1);
    await waitFor(() => expect(reads('/c2c/connections')).toBe(2));
  });
});

describe('a connection: a test that outlives its tab', () => {
  it('shows the result after a look at another tab, and is not sent twice', async () => {
    const wait = deferred<Response>();
    routes['POST /c2c/connections/conn-1/test'] = () => wait.promise;
    await open();
    await press('Test', 'Head office mail');
    openTab('jobs');
    openTab('connections');
    await press('Test', 'Head office mail');
    expect(sent()).toHaveLength(1);
    await act(async () => wait.resolve(answer({ status: 'success', message: TOKEN_VALID, checkedAt: null })));
    expect((await findResult()).textContent).toContain('It read no mailbox');
  });
});

describe('a question whose request runs', () => {
  it('cannot be closed with Escape, so its end closes no other question', async () => {
    const wait = deferred<Response>();
    routes['DELETE /c2c/connections/conn-1'] = () => wait.promise;
    await open();
    await press('Remove', 'Head office mail');
    fireEvent.click(button('Remove', dialog()));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog').textContent).toContain('Head office mail');
    await act(async () => wait.resolve(answer({ deleted: true })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('is the same for a configuration', async () => {
    const wait = deferred<Response>();
    routes['DELETE /c2c/configs/cfg-1'] = () => wait.promise;
    await open('configs');
    await press('Delete', 'Nightly mail');
    fireEvent.click(button('Delete', dialog()));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog').textContent).toContain('Nightly mail');
    await act(async () => wait.resolve(answer({ deleted: true })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('a connection: Remove', () => {
  const REMOVE = 'DELETE /c2c/connections/conn-1';

  it('asks first, names the connection, says what happens and which configurations use it', async () => {
    routes[REMOVE] = () => answer({ deleted: true });
    await open();
    await press('Remove', 'Head office mail');
    expect(sent()).toEqual([]);
    const text = screen.getByRole('dialog').textContent!;
    expect(text).toContain('Remove the connection "Head office mail"?');
    expect(text).toContain('marks the connection as revoked');
    expect(text).toContain('Nightly mail');

    routes['GET /c2c/connections'] = () => answer({ data: [{ ...CONNECTION, status: 'revoked' }] });
    const confirm = button('Remove', dialog());
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(sent()).toEqual([{ method: 'DELETE', url: '/c2c/connections/conn-1', org: 'org-1' }]);
    await findCell('revoked');
    expect(screen.queryByRole('dialog')).toBeNull();
    // Nothing is left to do on a connection that is revoked.
    expect(within(rowOf('Head office mail')).queryAllByRole('button')).toEqual([]);
  });

  it('says that the configurations stay active, what to do with them, and that there is no way back', async () => {
    await open();
    await press('Remove', 'Head office mail');
    const text = screen.getByRole('dialog').textContent!;
    expect(text).toContain('an active one stays active');
    expect(text).toContain('Switch them off or delete them under "Configs"');
    expect(text).toContain('cannot be undone');
    expect(text).toContain('add the connection again');
  });

  it.each([
    ['the list was read again', true],
    ['the list could not be read again', false],
  ])('leaves no green result of a test that was running, when %s', async (_name, readable) => {
    const wait = deferred<Response>();
    routes['POST /c2c/connections/conn-1/test'] = () => wait.promise;
    routes[REMOVE] = () => answer({ deleted: true });
    await open();
    await press('Test', 'Head office mail');
    await press('Remove', 'Head office mail');
    routes['GET /c2c/connections'] = () => (readable ? answer({ data: [{ ...CONNECTION, status: 'revoked' }] }) : answer({ error: 'away' }, 500));
    fireEvent.click(button('Remove', dialog()));
    await waitFor(() => expect(reads('/c2c/connections')).toBe(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => wait.resolve(answer({ status: 'success', message: TOKEN_VALID, checkedAt: null })));
    expect(screen.queryByTestId('c2c-connection-test-conn-1')).toBeNull();
  });

  it('shows no result under a connection that somebody else removed meanwhile', async () => {
    routes['POST /c2c/connections/conn-1/test'] = () => answer({ status: 'success', message: TOKEN_VALID, checkedAt: null });
    pendingTest = deferred<Response>();
    routes['POST /c2c/connections/conn-2/test'] = () => pendingTest.promise;
    routes['GET /c2c/connections'] = () => answer({ data: [CONNECTION, { ...CONNECTION, id: 'conn-2', displayName: 'Branch' }] });
    await open();
    await press('Test', 'Branch');
    await press('Test', 'Head office mail');
    await findResult();
    await rereadConnections([{ ...CONNECTION, status: 'revoked' }]);
    await findCell('revoked');
    expect(screen.queryByTestId('c2c-connection-test-conn-1')).toBeNull();
  });

  it('removes the connection that the question named, also when the list was read again in another order', async () => {
    const other = { ...CONNECTION, id: 'conn-2', displayName: 'Branch mail' };
    routes['GET /c2c/connections'] = () => answer({ data: [other, CONNECTION] });
    pendingTest = deferred<Response>();
    routes['POST /c2c/connections/conn-2/test'] = () => pendingTest.promise;
    routes[REMOVE] = () => answer({ deleted: true });
    await open();
    await press('Test', 'Branch mail');
    await press('Remove', 'Head office mail');
    await rereadConnections([{ ...CONNECTION, id: 'conn-3', displayName: 'New first' }, other]);
    await findCell('New first');
    expect(screen.getByRole('dialog').textContent).toContain('Head office mail');
    fireEvent.click(button('Remove', dialog()));
    await waitFor(() => expect(sent().at(-1)).toEqual({ method: 'DELETE', url: '/c2c/connections/conn-1', org: 'org-1' }));
  });

  it('says that the uses are not known when the configurations could not be read', async () => {
    routes['GET /c2c/configs'] = () => answer({ error: 'away' }, 500);
    await open();
    await waitFor(() => expect(reads('/c2c/configs')).toBe(1));
    await press('Remove', 'Head office mail');
    expect(screen.getByRole('dialog').textContent).toContain('Which configurations use it is not known');
  });

  it('leaves the row as it was after a refusal, with the message of the server', async () => {
    routes[REMOVE] = () => answer({ error: 'Connection not found' }, 404);
    await open();
    await press('Remove', 'Head office mail');
    fireEvent.click(button('Remove', dialog()));
    await waitFor(() => expect(toasts()).toEqual([{ type: 'error', message: 'Connection not found' }]));
    expect(getCell('active')).toBeTruthy();
    await waitFor(() => expect(reads('/c2c/connections')).toBe(2));
  });

  it('says that the result is not known when no answer came, and reads again without a second request', async () => {
    routes[REMOVE] = () => answer(null, 504);
    await open();
    await press('Remove', 'Head office mail');
    fireEvent.click(button('Remove', dialog()));
    await waitFor(() => expect(toasts()[0]).toMatchObject({ type: 'warning', message: expect.stringContaining('Head office mail') }));
    await waitFor(() => expect(reads('/c2c/connections')).toBe(2));
    expect(sent()).toHaveLength(1);
  });

  it('closes the open question when the organization changes', async () => {
    const view = await open();
    await press('Remove', 'Head office mail');
    scope.orgId = 'org-2';
    view.rerender(<C2CDashboard />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent()).toEqual([]);
  });
});

describe('who sees the actions', () => {
  it('offers no write to a person without the permission of the routes', async () => {
    signIn([{ resource: 'organizations', action: 'read' }]);
    await open();
    expect(within(rowOf('Head office mail')).queryAllByRole('button')).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Add Connection' })).toBeNull();
    openTab('configs');
    await findCell('Nightly mail');
    expect(within(rowOf('Nightly mail')).queryAllByRole('button')).toEqual([]);
    expect(screen.queryByRole('button', { name: 'New configuration' })).toBeNull();
  });

  it('says in the menu and in the page why Sync cannot be used', async () => {
    await open();
    fireEvent.click(within(rowOf('Head office mail')).getByRole('button', { name: 'Actions for Head office mail' }));
    const sync = screen.getByRole('menuitem', { name: /^Sync/ });
    expect(sync.getAttribute('aria-disabled')).toBe('true');
    expect(sync.textContent).toContain('Sync jobs are not yet implemented');
    fireEvent.click(sync);
    expect(sent()).toEqual([]);
    expect(screen.getAllByText('Sync jobs are not yet implemented').some((text) => !text.closest('[role=menu]'))).toBe(true);
  });
});

describe('a configuration: create', () => {
  const CREATE = 'POST /c2c/configs';

  it('sends the filled-in fields once, and reads the list again', async () => {
    routes[CREATE] = () => answer({ ...CONFIG, id: 'cfg-2' }, 201);
    await open('configs');
    fireEvent.click(button('New configuration'));
    const form = dialog();
    expect((button('Create', form) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button('Create', form));
    expect(sent()).toEqual([]);
    expect(form.getByText('Enter a name of at most 200 characters.')).toBeTruthy();

    fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Files' } });
    fireEvent.change(form.getByLabelText('Connection'), { target: { value: 'conn-1' } });
    fireEvent.change(form.getByLabelText('What to back up'), { target: { value: 'onedrive' } });
    expect(form.getByText('A new configuration is active as soon as it is created.')).toBeTruthy();
    // Only what the provider of the connection has.
    expect(form.queryByRole('option', { name: 'Gmail' })).toBeNull();
    fireEvent.change(form.getByLabelText('Schedule'), { target: { value: 'weekly' } });
    fireEvent.change(form.getByLabelText('Time (UTC)'), { target: { value: '04:00' } });
    fireEvent.change(form.getByLabelText('Day'), { target: { value: '1' } });
    await form.findByRole('option', { name: 'Vault one' });
    fireEvent.change(form.getByLabelText('Storage'), { target: { value: 'st-1' } });
    fireEvent.click(button('Create', form));
    fireEvent.click(button('Create', form));

    expect(sent()).toEqual([{
      method: 'POST', url: '/c2c/configs', org: 'org-1',
      body: {
        connectionId: 'conn-1', name: 'Files', backupScope: 'onedrive', storageConfigId: 'st-1',
        schedule: { frequency: 'weekly', time: '04:00', dayOfWeek: 1 },
      },
    }]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(reads('/c2c/configs')).toBe(2));
  });

  it('keeps the form with its text after a refusal', async () => {
    routes[CREATE] = () => answer({ error: 'Connection not found' }, 404);
    await open('configs');
    fireEvent.click(button('New configuration'));
    fireEvent.change(dialog().getByLabelText('Name'), { target: { value: 'Files' } });
    fireEvent.change(dialog().getByLabelText('Connection'), { target: { value: 'conn-1' } });
    fireEvent.change(dialog().getByLabelText('What to back up'), { target: { value: 'onedrive' } });
    fireEvent.click(button('Create', dialog()));
    await waitFor(() => expect(toasts()).toEqual([{ type: 'error', message: 'Connection not found' }]));
    expect((dialog().getByLabelText('Name') as HTMLInputElement).value).toBe('Files');
  });

  it('says that it is not known whether it was saved when no answer came', async () => {
    routes[CREATE] = () => Promise.reject(new TypeError('Failed to fetch'));
    await open('configs');
    fireEvent.click(button('New configuration'));
    fireEvent.change(dialog().getByLabelText('Name'), { target: { value: 'Files' } });
    fireEvent.change(dialog().getByLabelText('Connection'), { target: { value: 'conn-1' } });
    fireEvent.change(dialog().getByLabelText('What to back up'), { target: { value: 'onedrive' } });
    fireEvent.click(button('Create', dialog()));
    expect(await dialog().findByTestId('c2c-config-unknown')).toBeTruthy();
    await waitFor(() => expect(reads('/c2c/configs')).toBe(2));
    expect(sent()).toHaveLength(1);
  });

  it('offers no connection that was removed, and reads the storage of the organization of the page', async () => {
    routes['GET /c2c/connections'] = () => answer({ data: [CONNECTION, { ...CONNECTION, id: 'conn-2', displayName: 'Old mail', status: 'revoked' }] });
    await open('configs');
    fireEvent.click(button('New configuration'));
    const names = Array.from((dialog().getByLabelText('Connection') as HTMLSelectElement).options, (option) => option.textContent);
    expect(names).toEqual(['Choose…', 'Head office mail · Microsoft 365']);
    const storage = fetchMock.mock.calls.filter(([url]) => String(url) === '/backup/configs');
    expect(storage).toHaveLength(1);
    expect(storage[0]![1]).toMatchObject({ orgIdOverride: 'org-1' });
  });

  it('says why no configuration can be created without a connection', async () => {
    routes['GET /c2c/connections'] = () => answer({ data: [{ ...CONNECTION, status: 'revoked' }] });
    await open('configs');
    const create = button('New configuration') as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(document.getElementById(create.getAttribute('aria-describedby')!)?.textContent).toContain('Add a connection first');
  });
});

describe('a configuration: edit', () => {
  const PATCH = 'PATCH /c2c/configs/cfg-1';

  it('sends only what was changed, and nothing while nothing is', async () => {
    routes[PATCH] = () => answer({ ...CONFIG, name: 'Mail at night' });
    await open('configs');
    await press('Edit', 'Nightly mail');
    const save = button('Save', dialog()) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(dialog().getByLabelText('Name'), { target: { value: 'Mail at night' } });
    fireEvent.click(save);
    expect(sent()).toEqual([{ method: 'PATCH', url: '/c2c/configs/cfg-1', org: 'org-1', body: { name: 'Mail at night' } }]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps and names stored values that it cannot show', async () => {
    routes['GET /c2c/configs'] = () =>
      answer({ data: [{ ...CONFIG, backupScope: 'planner', storageConfigId: 'st-gone', schedule: { cron: '0 2 * * *' } }] });
    routes[PATCH] = () => answer(CONFIG);
    await open('configs');
    await press('Edit', 'Nightly mail');
    const form = dialog();
    expect((form.getByLabelText('What to back up') as HTMLSelectElement).selectedOptions[0]!.textContent).toContain('planner');
    await waitFor(() => expect((form.getByLabelText('Storage') as HTMLSelectElement).selectedOptions[0]!.textContent).toContain('st-gone'));
    expect(form.getByTestId('c2c-config-kept-schedule').textContent).toContain('0 2 * * *');

    fireEvent.click(form.getByRole('switch'));
    fireEvent.click(button('Save', form));
    expect(sent()[0]!.body).toEqual({ isActive: false });
  });

  describe('when the list was read again in another order', () => {
    const second = { ...CONFIG, id: 'cfg-2', name: 'Files', backupScope: 'onedrive' };
    /** Something is open for the second row; a request without an answer then has the list read again with another first row. */
    const reread = async (openIt: () => Promise<void>, run: () => void) => {
      routes['GET /c2c/configs'] = () => answer({ data: [CONFIG, second] });
      await open('configs');
      await openIt();
      routes['GET /c2c/configs'] = () => answer({ data: [{ ...CONFIG, id: 'cfg-9', name: 'New first' }, CONFIG, second] });
      run();
      await findCell('New first');
    };
    it('Edit writes to the configuration that was opened', async () => {
      let tries = 0;
      routes['PATCH /c2c/configs/cfg-2'] = () => ((tries += 1) === 1 ? answer(null, 504) : answer(second));
      await reread(
        async () => {
          await press('Edit', 'Files');
          fireEvent.change(dialog().getByLabelText('Name'), { target: { value: 'Drive' } });
        },
        () => fireEvent.click(button('Save', dialog())),
      );
      expect(reads('/c2c/configs')).toBe(2);
      fireEvent.click(button('Save', dialog()));
      await waitFor(() => expect(sent()).toHaveLength(2));
      expect(sent().map(({ url, body }) => [url, body])).toEqual(Array(2).fill(['/c2c/configs/cfg-2', { name: 'Drive' }]));
    });

    it('Delete goes to the configuration that the question named', async () => {
      routes['DELETE /c2c/configs/cfg-2'] = () => answer({ deleted: true });
      // The list is read once more while the question is open.
      const wait = deferred<Response>();
      let lists = 0;
      routes['GET /c2c/configs'] = () => {
        lists += 1;
        if (lists === 1) return answer({ data: [CONFIG, second] });
        return wait.promise;
      };
      routes['DELETE /c2c/configs/cfg-1'] = () => answer(null, 504);
      await open('configs');
      await press('Delete', 'Nightly mail');
      fireEvent.click(button('Delete', dialog()));
      await waitFor(() => expect(lists).toBe(2));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await press('Delete', 'Files');
      await act(async () => wait.resolve(answer({ data: [{ ...CONFIG, id: 'cfg-9', name: 'New first' }, second, CONFIG] })));
      expect(getCell('New first')).toBeTruthy();
      expect(screen.getByRole('dialog').textContent).toContain('Delete the configuration "Files"?');
      fireEvent.click(button('Delete', dialog()));
      await waitFor(() => expect(sent().at(-1)!.url).toBe('/c2c/configs/cfg-2'));
    });
  });

  it.each([
    ['schedule', { frequency: 'daily', time: '02:00', timezone: 'Europe/Berlin' }],
    ['retention', { keepDays: 90, keepMonths: 12 }],
    ['targetUsers', { group: 'all' }],
  ])('names a stored %s that it cannot show, and does not send it', async (part, value) => {
    routes['GET /c2c/configs'] = () => answer({ data: [{ ...CONFIG, [part]: value }] });
    routes[PATCH] = () => answer(CONFIG);
    await open('configs');
    await press('Edit', 'Nightly mail');
    expect(dialog().getByTestId(`c2c-config-kept-${part}`).textContent).toContain(JSON.stringify(value));
    fireEvent.change(dialog().getByLabelText('Name'), { target: { value: 'Mail' } });
    fireEvent.click(button('Save', dialog()));
    expect(sent()[0]!.body).toEqual({ name: 'Mail' });
  });

  it.each([
    ['schedule', { cron: '0 2 * * *' }, 'Choose how often it runs.'],
    ['retention', { keepMonths: 12 }, 'Enter the days or the versions to keep.'],
    ['targetUsers', { group: 'all' }, 'Enter at least one address.'],
  ])('"Set a new value" left empty for %s sends nothing, names what is missing, and can be taken back', async (part, value, message) => {
    routes['GET /c2c/configs'] = () => answer({ data: [{ ...CONFIG, [part]: value }] });
    routes[PATCH] = () => answer(CONFIG);
    await open('configs');
    await press('Edit', 'Nightly mail');
    fireEvent.click(button('Set a new value', dialog()));
    fireEvent.change(dialog().getByLabelText('Name'), { target: { value: 'Mail' } });
    fireEvent.click(button('Save', dialog()));
    expect(sent()).toEqual([]);
    expect(dialog().getByText(message)).toBeTruthy();

    fireEvent.click(button('Keep the stored value', dialog()));
    expect(dialog().getByTestId(`c2c-config-kept-${part}`)).toBeTruthy();
    fireEvent.click(button('Save', dialog()));
    expect(sent()[0]!.body).toEqual({ name: 'Mail' });
  });

  it('says in the row and in the form that the connection was removed', async () => {
    routes['GET /c2c/connections'] = () => answer({ data: [{ ...CONNECTION, status: 'revoked' }] });
    await open('configs');
    const said = 'Its connection "Head office mail" was removed.';
    const todo = 'Switch the configuration off or delete it.';
    const row = rowOf('Nightly mail');
    expect(row.textContent).toContain(said);
    expect(row.textContent).toContain(todo);
    await press('Edit', 'Nightly mail');
    expect(screen.getByRole('dialog').textContent).toContain(said);
    expect(screen.getByRole('dialog').textContent).toContain(todo);
    fireEvent.click(dialog().getByRole('switch'));
    expect(screen.getByRole('dialog').textContent).toContain(said);
    expect(screen.getByRole('dialog').textContent).not.toContain(todo);
  });

  it('does not ask to switch off a configuration that is off already', async () => {
    routes['GET /c2c/connections'] = () => answer({ data: [{ ...CONNECTION, status: 'revoked' }] });
    routes['GET /c2c/configs'] = () => answer({ data: [{ ...CONFIG, isActive: false }] });
    await open('configs');
    const row = rowOf('Nightly mail');
    expect(row.textContent).toContain('was removed.');
    expect(row.textContent).not.toContain('Switch the configuration off');
  });
});

describe('a configuration: lists that were not read', () => {
  it('does not say "not in the list" of a connection whose list failed, and offers only the stored scope', async () => {
    routes['GET /c2c/connections'] = () => answer({ error: 'away' }, 500);
    render(<C2CDashboard />);
    await screen.findByTestId('c2c-connections-error');
    openTab('configs');
    await findCell('Nightly mail');
    await press('Edit', 'Nightly mail');
    const form = dialog();
    expect(screen.getByRole('dialog').textContent).toContain('its name is not known');
    expect(screen.getByRole('dialog').textContent).not.toContain('Not in the list');
    expect(Array.from((form.getByLabelText('What to back up') as HTMLSelectElement).options, (o) => o.textContent)).toEqual(['Mail']);
  });

  it('names a stored storage without a claim about a list that is still read, or failed', async () => {
    const wait = deferred<Response>();
    routes['GET /c2c/configs'] = () => answer({ data: [{ ...CONFIG, storageConfigId: 'st-1' }] });
    routes['GET /backup/configs'] = () => wait.promise;
    await open('configs');
    await press('Edit', 'Nightly mail');
    const chosen = () => (dialog().getByLabelText('Storage') as HTMLSelectElement).selectedOptions[0]!.textContent;
    expect(chosen()).toBe('st-1 (stored value)');
    await act(async () => wait.resolve(answer({ error: 'away' }, 500)));
    expect((await screen.findByTestId('c2c-config-storage-error')).textContent).toContain('The stored choice is kept.');
    expect(chosen()).toBe('st-1 (stored value)');
  });

  it('claims no stored choice for a new configuration', async () => {
    routes['GET /backup/configs'] = () => answer({ error: 'away' }, 500);
    await open('configs');
    fireEvent.click(button('New configuration'));
    const error = await screen.findByTestId('c2c-config-storage-error');
    expect(error.textContent).toContain('could not be read');
    expect(error.textContent).not.toContain('stored choice');
  });

  it('does not count users that it cannot read as none', async () => {
    routes['GET /c2c/configs'] = () => answer({ data: [{ ...CONFIG, targetUsers: { group: 'all' } }] });
    await open('configs');
    const row = rowOf('Nightly mail');
    expect(row.textContent).toContain('Cannot be shown');
    expect(row.textContent).not.toContain('0 user');
  });
});

describe('a configuration: delete', () => {
  it('asks and names it; a refusal keeps the row and shows the message of the server', async () => {
    routes['DELETE /c2c/configs/cfg-1'] = () => answer({ error: 'This config has backup history', code: 'CONFIG_HAS_HISTORY' }, 409);
    await open('configs');
    await press('Delete', 'Nightly mail');
    expect(screen.getByRole('dialog').textContent).toContain('Delete the configuration "Nightly mail"?');
    expect(sent()).toEqual([]);
    fireEvent.click(button('Delete', dialog()));
    await waitFor(() => expect(toasts()).toEqual([{ type: 'error', message: 'This config has backup history' }]));
    expect(sent()).toEqual([{ method: 'DELETE', url: '/c2c/configs/cfg-1', org: 'org-1' }]);
    expect(getCell('Nightly mail')).toBeTruthy();
  });
});

describe('a job', () => {
  it('names its configuration and its connection, and says why it failed', async () => {
    routes['GET /c2c/jobs'] = () => answer({
      data: [
        { ...JOB, id: 'job-a', status: 'failed', errorLog: 'Mailbox is locked' },
        { ...JOB, id: 'job-b', status: 'failed', errorLog: 'c2c_sync_not_implemented' },
        { ...JOB, id: 'job-c', status: 'failed', errorLog: null },
        { ...JOB, id: 'job-d', configId: 'cfg-gone-1234' },
      ],
    });
    await open('jobs');
    const rows = screen.getAllByRole('row').slice(1).map((row) => row.textContent!);
    expect(rows[0]).toContain('Nightly mail');
    expect(rows[0]).toContain('Head office mail');
    expect(rows[0]).toContain('Mailbox is locked');
    expect(rows[1]).toContain('Sync is not available yet, so nothing was backed up.');
    expect(rows[2]).toContain('No reason was reported');
    expect(rows[3]).toContain('cfg-gone');
    expect(rows[3]).not.toContain('Nightly mail');
  });

  it('says that the names could not be read, instead of leaving them out', async () => {
    routes['GET /c2c/configs'] = () => answer({ error: 'away' }, 500);
    await open('jobs');
    expect(await findCell(/name could not be read/)).toBeTruthy();
  });
});

describe('the wizard on the page', () => {
  const fill = () => {
    const next = () => fireEvent.click(button('Next'));
    fireEvent.click(button('Add Connection'));
    fireEvent.click(screen.getByRole('button', { name: /Google/ }));
    next();
    for (const box of Array.from(screen.getByRole('dialog').querySelectorAll('input'))) fireEvent.change(box, { target: { value: 'abc' } });
    next();
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    next();
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
  };

  it('stays while the connection is saved, then closes, says so and reads the list again', async () => {
    const wait = deferred<Response>();
    routes['GET /c2c/m365/config'] = () => answer({ platformAppAvailable: false });
    routes['POST /c2c/connections'] = () => wait.promise;
    await open();
    fill();
    expect(sent()).toHaveLength(1);
    fireEvent.click(button('Close'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Add Cloud Connection' })).toBeTruthy();
    await act(async () => wait.resolve(answer({ id: 'conn-2' }, 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toasts()).toEqual([{ type: 'success', message: 'The connection "abc" was saved' }]);
    await waitFor(() => expect(reads('/c2c/connections')).toBe(2));
  });
});

describe('the configuration of a job', () => {
  it('opens from the job', async () => {
    render(<C2CDashboard />);
    await openTab('jobs');
    const link = within(await screen.findByTestId('c2c-jobs-table-table')).getByRole('link', { name: CONFIG.name });
    fireEvent.click(link);
    expect(await screen.findByDisplayValue(CONFIG.name)).toBeInTheDocument();
  });

  it('is plain text for a person who may not change it', async () => {
    signIn([]);
    render(<C2CDashboard />);
    await openTab('jobs');
    const table = within(await screen.findByTestId('c2c-jobs-table-table'));
    expect(await table.findByText(CONFIG.name)).toBeInTheDocument();
    expect(table.queryByRole('link', { name: CONFIG.name })).toBeNull();
  });
});
