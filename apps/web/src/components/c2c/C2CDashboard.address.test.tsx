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
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { confirmLeave } from '@/lib/unsavedWork';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { answer, CONFIG, CONNECTION, deferred, findCell, item, itemParams, JOB, openTab } from './c2cTestApi';

const fetchMock = vi.mocked(fetchWithAuth);
let lists: Record<string, unknown[]>;
const itemReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/c2c/items'));
const at = (hash: string) => window.history.replaceState(null, '', `/c2c${hash}`);
const pager = () => screen.getByTestId('c2c-items-pager-range').textContent;
/** The browser went to another entry of its history. */
const goTo = (hash: string) => act(async () => {
  const oldURL = window.location.href;
  at(hash);
  window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
});
const names = (testId: string) =>
  within(within(screen.getByTestId(testId)).getByRole('table')).getAllByRole('row').slice(1).map((row) => row.textContent!);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  scope.orgId = 'org-1';
  at('');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'organizations', action: 'write' }] } as never });
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['c2c_backup'] });
  lists = { '/c2c/connections': [CONNECTION], '/c2c/configs': [CONFIG], '/c2c/jobs': [JOB], '/backup/configs': [] };
  fetchMock.mockImplementation(async (input) => {
    const path = String(input).split('?')[0]!;
    if (path === '/c2c/items') return answer({ data: [item('a')], total: 120 });
    return lists[path] ? answer({ data: lists[path] }) : answer({}, 200);
  });
});

describe('Cloud Backup: the address says where the person is', () => {
  it('opens the tab, the filters and the page that the address names, with one read', async () => {
    at('#items&items.q=invoice&items.type=calendar_event&items.user=ann%40example.com&items.page=2&items.size=25');
    render(<C2CDashboard />);
    await findCell('Item a');
    expect((screen.getByTestId('c2c-items-filter-search') as HTMLInputElement).value).toBe('invoice');
    expect((screen.getByTestId('c2c-items-filter-type') as HTMLSelectElement).selectedOptions[0]!.textContent).toBe('Calendar');
    expect((screen.getByTestId('c2c-items-filter-user') as HTMLInputElement).value).toBe('ann@example.com');
    expect(pager()).toBe('26–50 of 120');
    expect(itemReads()).toHaveLength(1);
    expect(Object.fromEntries(itemParams(itemReads()[0]!))).toEqual({
      search: 'invoice', itemType: 'calendar_event', userEmail: 'ann@example.com', limit: '25', offset: '25',
    });
  });

  it('writes the tab, the filters and the page into the address, and keeps the filters when the tab changes', async () => {
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item a');
    fireEvent.change(screen.getByTestId('c2c-items-filter-type'), { target: { value: 'file' } });
    await waitFor(() => expect(itemParams(itemReads().at(-1)!).get('itemType')).toBe('file'));
    await waitFor(() => expect(screen.getByTestId('c2c-items-list').getAttribute('aria-busy')).toBe('false'));
    fireEvent.click(screen.getByTestId('c2c-items-pager-next'));
    expect(window.location.hash).toMatch(/^#items&.*items\.type=file&items\.page=2/);
    openTab('jobs');
    expect(window.location.hash).toMatch(/^#jobs&.*items\.type=file/);
  });

  it('shows the tab of an address that Back went to', async () => {
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('configs');
    await findCell('Nightly mail');
    await goTo('');
    expect(await findCell('Head office mail')).toBeTruthy();
    expect(screen.queryByText('Nightly mail')).toBeNull();
  });

  it('takes nothing but the tab to another organization', async () => {
    at('#items&items.user=ann%40example.com&items.page=2');
    const view = render(<C2CDashboard />);
    await findCell('Item a');
    expect(orgSwitchKeptHash()).toBe('items');
    fetchMock.mockClear();
    scope.orgId = 'org-2';
    view.rerender(<C2CDashboard />);
    await findCell('Item a');
    expect(itemReads()).toHaveLength(1);
    expect(Object.fromEntries(itemParams(itemReads()[0]!))).toEqual({ limit: '50' });
    expect(window.location.hash).toBe('#items');
  });

  it('opens the configuration that the address names, and takes it out when the form is closed', async () => {
    at('#configs&config=cfg-1');
    render(<C2CDashboard />);
    const form = within(await screen.findByRole('dialog', { name: 'Edit the configuration "Nightly mail"' }));
    fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).not.toContain('config=cfg-1');
  });

  it('says that a configuration of a link is not there', async () => {
    at('#configs&config=cfg-gone');
    render(<C2CDashboard />);
    expect((await screen.findByTestId('c2c-config-link-problem')).textContent).toBe('The configuration that this link names is not in this list.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens a later page although the list before it was shorter', async () => {
    const later = deferred<Response>();
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]!;
      if (path !== '/c2c/items') return answer({ data: lists[path] });
      const params = itemParams(String(input));
      if (params.get('itemType')) return answer({ data: [item('few')], total: 1 });
      return params.get('offset') === '50' ? later.promise : answer({ data: [item('first')], total: 120 });
    });
    at('#items&items.type=file');
    render(<C2CDashboard />);
    await findCell('Item few');
    await goTo('#items&items.page=2');
    await act(async () => later.resolve(answer({ data: [item('second page')], total: 120 })));
    expect(await findCell('Item second page')).toBeTruthy();
    expect(window.location.hash).toContain('items.page=2');
    expect(pager()).toContain('of 120');
  });

  it('says why the configuration of a link does not open for a person who may not edit', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'organizations', action: 'read' }] } as never });
    at('#configs&config=cfg-1');
    render(<C2CDashboard />);
    expect((await screen.findByTestId('c2c-config-link-problem')).textContent)
      .toBe('You do not have the permission to edit the configuration "Nightly mail".');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not say that the connections were not read while they are read', async () => {
    const wait = deferred<Response>();
    fetchMock.mockImplementation(async (input) =>
      (String(input) === '/c2c/connections' ? wait.promise : answer({ data: lists[String(input).split('?')[0]!] ?? [] })));
    at('#configs&config=cfg-1');
    render(<C2CDashboard />);
    const form = await screen.findByRole('dialog');
    expect(form.textContent).not.toContain('were not read');
    await act(async () => wait.resolve(answer({ data: [CONNECTION] })));
    expect(form.textContent).toContain('Head office mail');
  });

  it('keeps the tab when it comes back from Microsoft, and shows an error with a percent sign as it is', async () => {
    window.history.replaceState(null, '', '/c2c?c2c_error=Only%2050%25%20of%20it#jobs');
    render(<C2CDashboard />);
    expect((await screen.findByRole('alert')).textContent).toContain('Only 50% of it');
    expect(window.location.search).toBe('');
    expect(window.location.hash).toMatch(/^#jobs/);
  });
});

describe('Cloud Backup: names instead of the codes of the server', () => {
  it('asks for the same type on the page and in the dialog, by its stored name', async () => {
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item a');
    fireEvent.click(screen.getByRole('button', { name: 'Browse items' }));
    const selects = screen.getAllByLabelText('Type', { selector: 'select' }) as HTMLSelectElement[];
    const options = selects.map((select) => Array.from(select.options, (option) => [option.value, option.textContent]));
    expect(options).toHaveLength(2);
    expect(options[0]).toEqual([
      ['', 'All types'], ['email', 'Email'], ['file', 'File'], ['calendar_event', 'Calendar'], ['contact', 'Contact'], ['chat_message', 'Chat'],
    ]);
    expect(options[1]).toEqual(options[0]);
  });

  it('names the type of an item, what a configuration backs up, and a cancelled job', async () => {
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]!;
      if (path === '/c2c/items') return answer({ data: [{ ...item('a'), itemType: 'chat_message' }, { ...item('b'), itemType: 'note' }], total: 2 });
      return answer({ data: lists[path] });
    });
    lists['/c2c/configs'] = [CONFIG, { ...CONFIG, id: 'c2', name: 'Files', backupScope: 'gcontacts' }, { ...CONFIG, id: 'c3', name: 'Other', backupScope: 'planner' }];
    lists['/c2c/jobs'] = [{ ...JOB, status: 'cancelled' }];
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item a');
    expect(names('c2c-items-list')[0]).toContain('Chat');
    expect(names('c2c-items-list')[0]).not.toContain('chat_message');
    // A type that the page does not know is not hidden.
    expect(names('c2c-items-list')[1]).toContain('note');
    openTab('configs');
    await findCell('Files');
    const [mail, contacts, other] = names('c2c-configs-list');
    expect(mail).toContain('Mail');
    expect(contacts).toContain('Google Contacts');
    expect(other).toContain('planner');
    openTab('jobs');
    await findCell('cancelled');
    expect(names('c2c-jobs-list')[0]).toContain('cancelled');
  });
});

describe('Cloud Backup: the lists', () => {
  it('sorts the connections by a column, and lets a column be hidden', async () => {
    lists['/c2c/connections'] = [CONNECTION, { ...CONNECTION, id: 'conn-2', displayName: 'Branch mail' }];
    render(<C2CDashboard />);
    await findCell('Head office mail');
    expect(names('c2c-connections-list')[0]).toContain('Head office mail');
    fireEvent.click(within(screen.getByRole('table')).getByRole('button', { name: /Display Name/ }));
    expect(names('c2c-connections-list')[0]).toContain('Branch mail');
    fireEvent.click(screen.getByTestId('c2c-connections-table-columns-trigger'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Provider/ }));
    expect(within(screen.getByRole('table')).queryByRole('columnheader', { name: /Provider/ })).toBeNull();
  });

  it('does not say that nothing was backed up when only the filter finds nothing', async () => {
    fetchMock.mockImplementation(async (input) => {
      const path = String(input).split('?')[0]!;
      if (path !== '/c2c/items') return answer({ data: lists[path] });
      return itemParams(String(input)).get('itemType') ? answer({ data: [], total: 0 }) : answer({ data: [item('a')], total: 1 });
    });
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('items');
    await findCell('Item a');
    fireEvent.change(screen.getByLabelText('Type', { selector: 'select' }), { target: { value: 'file' } });
    const none = await screen.findByTestId('c2c-items-no-match');
    expect(none.textContent).toContain('items');
    expect(screen.queryByText(/No items found/)).toBeNull();
    fireEvent.click(within(none).getByRole('button'));
    expect(await findCell('Item a')).toBeTruthy();
  });
});

describe('Cloud Backup: typed text is not lost without a question', () => {
  const question = () => screen.queryByTestId('settings-discard-dialog');
  const openForm = async () => {
    render(<C2CDashboard />);
    await findCell('Head office mail');
    openTab('configs');
    await findCell('Nightly mail');
    fireEvent.click(screen.getByRole('button', { name: 'New configuration' }));
    return within(screen.getByRole('dialog'));
  };

  it('closes an untouched form at once, and asks before it drops a typed name', async () => {
    let form = await openForm();
    fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'New configuration' }));
    form = within(screen.getByRole('dialog'));
    fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Files' } });
    fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Files');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('asks before Back shows another tab and drops the form', async () => {
    const form = await openForm();
    fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Files' } });
    await goTo('#jobs');
    expect(question()).toBeTruthy();
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Files');
    expect(window.location.hash).toMatch(/^#configs/);

    // Staying keeps the form; leaving goes where Back wanted to go.
    fireEvent.click(within(screen.getByTestId('settings-discard-confirm').parentElement!).getByRole('button', { name: 'Cancel' }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Files');
    await goTo('#jobs');
    await act(async () => void fireEvent.click(screen.getByTestId('settings-discard-confirm')));
    await waitFor(() => expect(window.location.hash).toMatch(/^#jobs/));
    expect(await screen.findByTestId('c2c-jobs-list')).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(question()).toBeNull();
  });

  it('does not close another form, or its place in the address, when a save ends after Back', async () => {
    lists['/c2c/configs'] = [CONFIG, { ...CONFIG, id: 'cfg-2', name: 'Files' }];
    const save = deferred<Response>();
    const read = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, options) => (options?.method === 'PATCH' ? save.promise : read(input, options)));
    at('#configs&config=cfg-1');
    render(<C2CDashboard />);
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Mail' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await goTo('#jobs');
    await act(async () => void fireEvent.click(screen.getByTestId('settings-discard-confirm')));
    await screen.findByTestId('c2c-jobs-list');
    await goTo('#configs&config=cfg-2');
    await screen.findByRole('dialog', { name: 'Edit the configuration "Files"' });
    await act(async () => save.resolve(answer(CONFIG)));
    expect(screen.getByRole('dialog', { name: 'Edit the configuration "Files"' })).toBeTruthy();
    expect(window.location.hash).toContain('config=cfg-2');
  });

  it('closes an untouched wizard when Back shows another tab', async () => {
    render(<C2CDashboard />);
    await findCell('Head office mail');
    fireEvent.click(screen.getByRole('button', { name: 'Add Connection' }));
    await goTo('#jobs');
    expect(await screen.findByTestId('c2c-jobs-list')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks before the wizard drops what was entered, and not before', async () => {
    render(<C2CDashboard />);
    await findCell('Head office mail');
    const wizard = () => screen.queryByRole('dialog', { name: 'Add Cloud Connection' });
    const openWizard = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add Connection' }));
      fireEvent.click(screen.getByRole('button', { name: /Google/ }));
    };
    openWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(wizard()).toBeNull();

    openWizard();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'pw' } });
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(question()).toBeTruthy();
    expect((screen.getByLabelText('Client Secret') as HTMLInputElement).value).toBe('pw');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(wizard()).toBeNull();
  });

  it('keeps a new wizard open when the save of one that was left with Back ends', async () => {
    const save = deferred<Response>();
    const read = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, options) => (options?.method === 'POST' ? save.promise : read(input, options)));
    render(<C2CDashboard />);
    await findCell('Head office mail');
    fireEvent.click(screen.getByRole('button', { name: 'Add Connection' }));
    fireEvent.click(screen.getByRole('button', { name: /Google/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.change(screen.getByLabelText('Display Name'), { target: { value: 'Files' } });
    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'id' } });
    fireEvent.change(screen.getByLabelText('Client Secret'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(true));
    await goTo('#jobs');
    await act(async () => void fireEvent.click(screen.getByTestId('settings-discard-confirm')));
    await screen.findByTestId('c2c-jobs-list');
    fireEvent.click(screen.getByRole('button', { name: 'Add Connection' }));
    await act(async () => save.resolve(answer({ id: 'conn-9' }, 201)));
    expect(screen.getByRole('dialog', { name: 'Add Cloud Connection' })).toBeTruthy();
  });

  it('asks before a switch of the organization drops the form, only when something was entered', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const form = await openForm();
    expect(confirmLeave()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    fireEvent.change(form.getByLabelText('Name'), { target: { value: 'Files' } });
    expect(confirmLeave()).toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Files');
    ask.mockRestore();
  });
});
