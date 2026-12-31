import '@/lib/i18n';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';

const showToast = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({
      orgScope: 'current', currentOrgId: 'org-1', allOrgs: false, error: null,
      organizationsLoaded: true, organizations: [], serviceManagementMode: 'off',
    }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const make = (n: number, over: Record<string, unknown> = {}) => ({
  id: `5d4c3b2a-1111-4222-8333-44445555666${n}`, title: `Alert ${n}`, message: 'm', severity: 'critical', status: 'active',
  deviceId: 'd1', deviceName: 'SRV-01', triggeredAt: '2026-08-24T16:00:00Z', ...over,
});
type Row = ReturnType<typeof make> & Record<string, unknown>;

let rows: Row[];
let onPost: (url: string, body: Record<string, unknown>) => Response | Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  rows = [make(1), make(2), make(3)];
  onPost = () => json({});
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') return onPost(url, JSON.parse(String(init.body ?? '{}')));
    if (url.startsWith('/alerts?')) return json({ data: rows, pagination: { total: rows.length } });
    if (url.startsWith('/devices/options?')) return json({ data: [], page: { total: 1 } });
    if (url.startsWith('/alerts/summary')) return json({ total: rows.length, openBySeverity: {} });
    const id = url.replace('/alerts/', '');
    const row = rows.find((r) => r.id === id);
    return row ? json({ ...row, notifications: [] }) : json({ data: [] });
  });
});

const rowEl = async (n: number) => screen.findByTestId(`alert-row-${make(n).id}`);
/** An entry of the row's menu, which it opens. */
const inMenu = async (n: number, name: string) => {
  fireEvent.click(within(await rowEl(n)).getByTestId(`alert-menu-${make(n).id}`));
  return screen.getByRole('menuitem', { name });
};
const inRow = async (n: number, name: string | RegExp) => within(await rowEl(n)).getByRole('button', { name });

describe('AlertsPage: one set of actions', () => {
  it('names the action "Suppress" in the row', async () => {
    render(<AlertsPage />);
    expect(await inMenu(1, 'Suppress')).toBeInTheDocument();
    expect(screen.queryByText('Mute')).toBeNull();
  });

  it('a suppressed row says until when, and can be made active again', async () => {
    rows = [make(1, { status: 'suppressed', suppressedUntil: null }), make(2, { status: 'suppressed', suppressedUntil: '2030-05-06T07:08:00Z' })];
    onPost = () => json({ ...make(1), status: 'active', suppressedUntil: null });
    render(<AlertsPage />);
    expect(within(await rowEl(1)).getByTestId('alert-suppressed-until')).toHaveTextContent('Suppressed with no end date');
    expect(within(await rowEl(2)).getByTestId('alert-suppressed-until')).toHaveTextContent(/2030/);
    rows = [make(1), rows[1]!];
    fireEvent.click(await inMenu(1, 'End suppression'));
    await waitFor(async () => expect(await inRow(1, 'Acknowledge: Alert 1')).toBeInTheDocument());
    expect(posts().map(([u, i]) => [u, i?.body])).toEqual([[`/alerts/${make(1).id}/unsuppress`, '{}']]);
  });

  it('a suppressed alert can be resolved, and suppressed for another time, in its row and in the drawer', async () => {
    rows = [make(1, { status: 'suppressed', suppressedUntil: null })];
    render(<AlertsPage />);
    fireEvent.click(await inMenu(1, 'Change suppression'));
    fireEvent.click(await screen.findByTestId('suppress-confirm'));
    await waitFor(() => expect(posts().map(([u]) => u)).toEqual([`/alerts/${make(1).id}/suppress`]));
    fireEvent.click(await inMenu(1, 'Resolve'));
    expect(await screen.findByRole('dialog', { name: 'Resolve this alert?' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(await rowEl(1));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByRole('button', { name: 'Resolve' })).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Change suppression' })).toBeInTheDocument();
  });

  it('the drawer ends a suppression too and shows the restored status', async () => {
    rows = [make(1, { status: 'suppressed', suppressedUntil: null })];
    onPost = () => { rows = [make(1)]; return json({ ...make(1), suppressedUntil: null }); };
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByTestId('alert-suppressed-until')).toBeInTheDocument();
    fireEvent.click(within(drawer).getByRole('button', { name: 'End suppression' }));
    await waitFor(() => expect(within(drawer).getByRole('button', { name: 'Suppress' })).toBeInTheDocument());
  });

  it('Resolve in a row and in the drawer asks first, in the same dialog', async () => {
    const user = userEvent.setup();
    render(<AlertsPage />);
    fireEvent.click(await inMenu(1, 'Resolve'));
    const dialog = await screen.findByRole('dialog', { name: 'Resolve this alert?' });
    expect(dialog).toHaveTextContent('Alert 1');
    expect(posts()).toHaveLength(0);
    expect(within(dialog).getByTestId('alert-resolve-note')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(posts().map(([u, i]) => [u, i?.body])).toEqual([[`/alerts/${make(1).id}/resolve`, '{"note":""}']]));

    fireEvent.click(await rowEl(2));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Resolve' }));
    expect(posts()).toHaveLength(1);
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'done' } });
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(posts()[1]?.[1]?.body).toBe('{"note":"done"}'));
    expect(posts()[1]?.[0]).toBe(`/alerts/${make(2).id}/resolve`);
    expect(screen.queryByRole('button', { name: /more options/i })).toBeNull();
  });

  it('Escape closes the question and leaves the drawer', async () => {
    const user = userEvent.setup();
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = await screen.findByRole('dialog', { name: /Alert 1/ });
    fireEvent.click(within(drawer).getByRole('button', { name: 'Resolve' }));
    await screen.findByTestId('alert-resolve-note');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('alert-resolve-note')).toBeNull());
    expect(drawer).toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  it('a held Enter key does not answer the question it opened', async () => {
    render(<AlertsPage />);
    fireEvent.click(await inMenu(1, 'Resolve'));
    const note = await screen.findByTestId('alert-resolve-note');
    // `false` = the default, which submits the form, was prevented.
    expect(fireEvent.keyDown(note, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(note, { key: 'Enter' })).toBe(true);
  });

  it('while a Resolve is running it cannot be cancelled as if nothing was sent', async () => {
    let answer!: (r: Response) => void;
    onPost = () => new Promise<Response>((r) => { answer = r; });
    render(<AlertsPage />);
    fireEvent.click(await inMenu(1, 'Resolve'));
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    const dialog = screen.getByRole('dialog', { name: 'Resolve this alert?' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled());
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(dialog).toBeInTheDocument();
    await act(async () => { answer(json({})); });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it('a refused Resolve keeps the dialog and the note for another try', async () => {
    onPost = () => json({ error: 'Not now' }, 403);
    render(<AlertsPage />);
    fireEvent.click(await inMenu(1, 'Resolve'));
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'long story' } });
    fireEvent.click(screen.getByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Not now' })));
    expect(screen.getByTestId('alert-resolve-note')).toHaveValue('long story');
    expect(screen.getByTestId('alert-resolve-confirm')).toBeEnabled();
  });

  it('a resolve that finishes after another alert was opened does not close that drawer', async () => {
    let answer!: (r: Response) => void;
    onPost = () => new Promise<Response>((r) => { answer = r; });
    render(<AlertsPage />);
    fireEvent.click(await inMenu(1, 'Resolve'));
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    fireEvent.click(await rowEl(2));
    const drawer = await screen.findByRole('dialog', { name: /Alert 2/ });
    await act(async () => { answer(json({})); });
    expect(drawer).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Resolve' })).toBeInTheDocument();
  });

  it.each([403, 409])('a Dismiss refused with %i keeps the drawer and the status', async (status) => {
    onPost = () => json({ error: 'Refused by the server' }, status);
    render(<AlertsPage />);
    fireEvent.click(await rowEl(1));
    const drawer = await screen.findByRole('dialog');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Dismiss' }));
    fireEvent.click(await screen.findByTestId('alert-dismiss-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Refused by the server' })));
    expect(drawer).toBeInTheDocument();
    expect(within(drawer).queryByText('Dismissed')).toBeNull();
  });
});
