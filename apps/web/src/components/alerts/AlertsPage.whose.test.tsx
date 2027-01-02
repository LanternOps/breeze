import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';

const h = vi.hoisted(() => ({ org: { currentOrgId: null as string | null, allOrgs: true } }));
const showToast = vi.fn();
const navigateTo = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ ...h.org, error: null, organizationsLoaded: true, organizations: [], serviceManagementMode: 'off' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const make = (n: number) => ({
  id: `5d4c3b2a-1111-4222-8333-44445555666${n}`, title: `Alert ${n}`, message: `Message ${n}`, severity: 'critical', status: 'active',
  deviceId: 'd1', deviceName: 'SRV-01', orgId: 'org-a', orgName: 'Acme', triggeredAt: '2026-08-24T16:00:00Z',
});
const HISTORY = [{ id: 'n1', channelName: 'Ops mail', channelType: 'email', status: 'sent', sentAt: '2026-08-24T16:01:00Z' }];

let rows: (ReturnType<typeof make> & Record<string, unknown>)[];
let detail: (id: string) => Response | Promise<Response>;
let bulk: () => Response | Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  h.org = { currentOrgId: null, allOrgs: true };
  window.location.hash = '';
  rows = [make(1), make(2), make(3)];
  detail = (id) => json({ ...rows.find((r) => r.id === id), notifications: HISTORY });
  bulk = () => json({ updated: 3, skipped: 0, failed: 0 });
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') return bulk();
    if (url.startsWith('/alerts?')) return json({ data: rows, pagination: { total: rows.length } });
    if (url.startsWith('/devices/options?')) return json({ data: [], page: { total: 1 } });
    if (url.startsWith('/alerts/summary')) return json({ total: rows.length, openBySeverity: {} });
    const id = url.replace('/alerts/', '');
    return rows.some((r) => r.id === id) ? detail(id) : json({ data: [] });
  });
});
const rowEl = (n: number) => screen.findByTestId(`alert-row-${make(n).id}`);
/** Opens the menu of a row and chooses an entry. */
const pressInMenu = async (n: number, name: string) => {
  fireEvent.click(within(await rowEl(n)).getByTestId(/^alert-menu-/));
  fireEvent.click(screen.getByRole('menuitem', { name }));
};

describe('the way to an alert', () => {
  it('the title links to the alert page and does not open the drawer; the rest of the row does', async () => {
    render(<AlertsPage />);
    const link = within(await rowEl(1)).getByRole('link', { name: 'Alert 1' });
    expect(link).toHaveAttribute('href', `/alerts/${make(1).id}`);
    fireEvent.click(link);
    expect(navigateTo).toHaveBeenCalledWith(`/alerts/${make(1).id}`);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByText('Message 1'));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('link', { name: 'Open alert page' })).toHaveAttribute('href', `/alerts/${make(1).id}`);
  });

  it('the drawer names the organization when all are selected, and only then', async () => {
    const { unmount } = render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    expect(within(await screen.findByRole('dialog')).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-a');
    unmount();
    h.org = { currentOrgId: 'org-a', allOrgs: false };
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    expect(within(await screen.findByRole('dialog')).queryByRole('link', { name: 'Acme' })).toBeNull();
  });
});

describe('the drawer while its details load', () => {
  it('is there at once, says that the history is loading, then shows it', async () => {
    let answer!: (r: Response) => void;
    detail = () => new Promise<Response>((r) => { answer = r; });
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = screen.getByRole('dialog');
    expect(await within(drawer).findByTestId('alert-history-loading')).toBeInTheDocument();
    await act(async () => answer(json({ ...make(1), notifications: HISTORY })));
    expect(within(drawer).getByText('Ops mail')).toBeInTheDocument();
    expect(within(drawer).queryByTestId('alert-history-loading')).toBeNull();
  });

  it('a history that could not be read says so, and Retry reads it', async () => {
    detail = () => json({}, 500);
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = screen.getByRole('dialog');
    const failed = await within(drawer).findByTestId('alert-history-failed');
    detail = () => json({ ...make(1), notifications: HISTORY });
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    expect(await within(drawer).findByText('Ops mail')).toBeInTheDocument();
    expect(within(drawer).queryByTestId('alert-history-failed')).toBeNull();
  });

  it('a late answer for the alert opened before changes nothing in the drawer of the next one', async () => {
    const answers: Record<string, (r: Response) => void> = {};
    detail = (id) => new Promise<Response>((r) => { answers[id] = r; });
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    fireEvent.click(await rowEl(2));
    await act(async () => answers[make(1).id]!(json({ ...make(1), status: 'resolved', notifications: HISTORY })));
    const drawer = screen.getByRole('dialog', { name: /Alert 2/ });
    expect(within(drawer).queryByText('Ops mail')).toBeNull();
    expect(await within(drawer).findByTestId('alert-history-loading')).toBeInTheDocument();
  });
});

describe('the selection of a bulk action', () => {
  const pick = async (action: string) => {
    render(<AlertsPage />);
    await rowEl(1);
    for (const n of [1, 2, 3]) fireEvent.click(screen.getByRole('checkbox', { name: `Select Alert ${n}` }));
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: action }));
  };
  const selected = () => [1, 2, 3].filter((n) => (screen.getByRole('checkbox', { name: `Select Alert ${n}` }) as HTMLInputElement).checked);

  it.each([['Resolve'], ['Suppress'], ['Dismiss permanently']])('Cancel in the question of %s keeps it', async (action) => {
    await pick(action);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(selected()).toEqual([1, 2, 3]);
    expect(posts()).toHaveLength(0);
  });

  it('a refused bulk action keeps it, an accepted one ends it', async () => {
    bulk = () => json({ error: 'Not allowed' }, 403);
    await pick('Resolve');
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Not allowed' })));
    expect(selected()).toEqual([1, 2, 3]);

    bulk = () => json({ updated: 3, skipped: 0, failed: 0 });
    await waitFor(() => expect(screen.getByRole('button', { name: /bulk actions/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(selected()).toEqual([]));
  });

  it('says that a bulk action is running, and offers no second one meanwhile', async () => {
    let answer!: (r: Response) => void;
    bulk = () => new Promise<Response>((r) => { answer = r; });
    await pick('Resolve');
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    expect(await screen.findByRole('button', { name: 'Processing…' })).toBeDisabled();
    await act(async () => { answer(json({ error: 'No' }, 403)); });
    await waitFor(() => expect(screen.getByRole('button', { name: /bulk actions/i })).toBeEnabled());
  });

  it('the alerts that failed stay selected', async () => {
    bulk = () => json({ updated: 2, skipped: 0, failed: 1, failedIds: [make(2).id] });
    await pick('Resolve');
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(selected()).toEqual([2]));
  });

  it('two quick presses on Confirm send one request', async () => {
    let answer!: (r: Response) => void;
    bulk = () => new Promise<Response>((r) => { answer = r; });
    await pick('Resolve');
    const confirm = screen.getByTestId('bulk-confirm');
    act(() => { confirm.click(); confirm.click(); });
    await waitFor(() => expect(posts()).toHaveLength(1));
    await act(async () => answer(json({ updated: 3 })));
    expect(posts()).toHaveLength(1);
  });
});

describe('a request that is still running when the filter changes', () => {
  const listReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/alerts?'));
  const changeStatusFilter = async () => {
    const before = listReads().length;
    act(() => { window.location.hash = '#status=resolved'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(listReads().length).toBeGreaterThan(before));
    expect(listReads().at(-1)).toContain('status=resolved');
  };

  it('a bulk action re-reads the list with the filter of now', async () => {
    let answer!: (r: Response) => void;
    bulk = () => new Promise((r) => { answer = r; });
    render(<AlertsPage />);
    await rowEl(1);
    for (const n of [1, 2, 3]) fireEvent.click(screen.getByRole('checkbox', { name: `Select Alert ${n}` }));
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
    fireEvent.click(await screen.findByTestId('bulk-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    await changeStatusFilter();
    const before = listReads().length;
    await act(async () => { answer(json({ updated: 3 })); });
    await waitFor(() => expect(listReads().length).toBeGreaterThan(before));
    expect(listReads().at(-1)).toContain('status=resolved');
  });

  it('a re-read after an action does not leave the rows of the old filter when it fails', async () => {
    let answer!: (r: Response) => void;
    bulk = () => new Promise((r) => { answer = r; });
    render(<AlertsPage />);
    await pressInMenu(1, 'Resolve');
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const base = fetchMock.getMockImplementation()!;
    const reads: Array<(r: Response) => void> = [];
    fetchMock.mockImplementation((input, init) =>
      String(input).startsWith('/alerts?') ? new Promise<Response>((r) => { reads.push(r); }) : base(input, init));
    await changeStatusFilter();
    await act(async () => { answer(json({ status: 'resolved' })); });
    await waitFor(() => expect(reads.length).toBeGreaterThan(1));
    await act(async () => { reads.at(-1)!(json({ error: 'down' }, 500)); });
    expect(screen.queryByTestId(`alert-row-${make(1).id}`)).toBeNull();
  });

  it('another organization closes an open question about an alert of the first one', async () => {
    const view = render(<AlertsPage />);
    await pressInMenu(1, 'Suppress');
    expect(await screen.findByTestId('suppress-confirm')).toBeInTheDocument();
    h.org = { currentOrgId: 'org-a', allOrgs: false };
    view.rerender(<AlertsPage />);
    await rowEl(1);
    expect(screen.queryByTestId('suppress-confirm')).toBeNull();
  });
});

describe('the question of a bulk action', () => {
  const ids = (...n: number[]) => n.map((i) => make(i).id);
  const ask = async (action: string) => {
    render(<AlertsPage />);
    await rowEl(1);
    for (const n of [1, 2, 3]) fireEvent.click(screen.getByRole('checkbox', { name: `Select Alert ${n}` }));
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: action }));
    return screen.findByRole('dialog');
  };
  /** Something else reads the list again behind the question. */
  const readAgain = async (next: typeof rows) => {
    rows = next;
    await act(async () => { release(json({ status: 'acknowledged' })); });
  };
  let release!: (r: Response) => void;
  const bulkBodies = () => posts().filter(([u]) => u === '/alerts/bulk').map(([, i]) => JSON.parse(String(i!.body)));
  /** An action on Alert 1 that is still running when the question is asked. */
  const askWhileRunning = async (action: string) => {
    render(<AlertsPage />);
    const first = await rowEl(1);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) =>
      String(input).endsWith('/acknowledge') ? new Promise<Response>((r) => { release = r; }) : base(input, init));
    fireEvent.click(within(first).getByRole('button', { name: /^Acknowledge: Alert 1$/ }));
    for (const n of [1, 2, 3]) fireEvent.click(screen.getByRole('checkbox', { name: `Select Alert ${n}` }));
    fireEvent.click(screen.getByRole('button', { name: /bulk actions/i }));
    fireEvent.click(screen.getByRole('menuitem', { name: action }));
    return screen.findByRole('dialog');
  };

  it.each([['Resolve'], ['Dismiss permanently'], ['Acknowledge']])('%s asks in a dialog with the page behind it out of reach', async (action) => {
    const dialog = await ask(action);
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveTextContent('3 alerts');
    fireEvent.click(screen.getByTestId('bulk-confirm'));
    await waitFor(() => expect(bulkBodies()).toHaveLength(1));
    expect(bulkBodies()[0].alertIds).toEqual(ids(1, 2, 3));
  });

  it.each([['Dismiss permanently', 'bulk-confirm'], ['Resolve', 'bulk-confirm'], ['Suppress', 'suppress-confirm']])(
    '%s leaves out an alert that has another status or is gone since the question, and says so', async (action, confirm) => {
      const dialog = await askWhileRunning(action);
      await readAgain([{ ...make(1), status: 'acknowledged' }, make(2)]);
      await waitFor(() => expect(dialog).toHaveTextContent('2 alerts are left out'));
      // One alert is left; the Suppress question then names it.
      expect(dialog).toHaveTextContent(action === 'Suppress' ? '“Alert 2”' : '1 alert?');
      fireEvent.click(screen.getByTestId(confirm));
      await waitFor(() => expect(bulkBodies()).toHaveLength(1));
      expect(bulkBodies()[0].alertIds).toEqual(ids(2));
    });

  it.each([['Dismiss permanently', 'bulk-confirm'], ['Suppress', 'suppress-confirm']])('%s: when none is left there is nothing to confirm', async (action, confirm) => {
    const dialog = await askWhileRunning(action);
    await readAgain([1, 2, 3].map((n) => ({ ...make(n), status: 'resolved' })));
    await waitFor(() => expect(dialog).toHaveTextContent('None of these alerts is as it was'));
    fireEvent.click(screen.getByTestId(confirm));
    const button = screen.getByTestId(confirm);
    expect(button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(bulkBodies()).toHaveLength(0);
  });
});
