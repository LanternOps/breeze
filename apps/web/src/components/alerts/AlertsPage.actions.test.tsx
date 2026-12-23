import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AlertsPage from './AlertsPage';
import { fetchWithAuth } from '../../stores/auth';

const showToast = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../filters/DeviceFilterBar', () => ({ DeviceFilterBar: () => null }));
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
const inRow = async (n: number, name: string | RegExp) => within(await rowEl(n)).getByRole('button', { name });

describe('AlertsPage: one set of actions', () => {
  it('names the action "Suppress" in the row', async () => {
    render(<AlertsPage />);
    expect(await inRow(1, 'Suppress: Alert 1')).toHaveTextContent('Suppress');
    expect(screen.queryByText('Mute')).toBeNull();
  });

  it('a suppressed row says until when, and can be made active again', async () => {
    rows = [make(1, { status: 'suppressed', suppressedUntil: null }), make(2, { status: 'suppressed', suppressedUntil: '2030-05-06T07:08:00Z' })];
    onPost = () => json({ ...make(1), status: 'active', suppressedUntil: null });
    render(<AlertsPage />);
    expect(within(await rowEl(1)).getByTestId('alert-suppressed-until')).toHaveTextContent('Suppressed with no end date');
    expect(within(await rowEl(2)).getByTestId('alert-suppressed-until')).toHaveTextContent(/2030/);
    rows = [make(1), rows[1]!];
    fireEvent.click(await inRow(1, 'End suppression: Alert 1'));
    await waitFor(async () => expect(await inRow(1, 'Suppress: Alert 1')).toBeInTheDocument());
    expect(posts().map(([u, i]) => [u, i?.body])).toEqual([[`/alerts/${make(1).id}/unsuppress`, '{}']]);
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

  it('Resolve in a row and in the drawer is one press, with a note as an extra choice', async () => {
    render(<AlertsPage />);
    fireEvent.click(await inRow(1, 'Resolve: Alert 1'));
    await waitFor(() => expect(posts().map(([u, i]) => [u, i?.body])).toEqual([[`/alerts/${make(1).id}/resolve`, '{"note":""}']]));
    fireEvent.click(await rowEl(2));
    const drawer = await screen.findByRole('dialog');
    fireEvent.click(within(drawer).getByTestId('alert-resolve-options'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Resolve with a note' }));
    fireEvent.change(await screen.findByTestId('alert-resolve-note'), { target: { value: 'done' } });
    fireEvent.click(screen.getByTestId('alert-resolve-note-confirm'));
    await waitFor(() => expect(posts()[1]?.[1]?.body).toBe('{"note":"done"}'));
  });

  it('a resolve that finishes after another alert was opened does not close that drawer', async () => {
    let answer!: (r: Response) => void;
    onPost = () => new Promise<Response>((r) => { answer = r; });
    render(<AlertsPage />);
    fireEvent.click(await inRow(1, 'Resolve: Alert 1'));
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
