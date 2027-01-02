import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import SLADashboard from './SLADashboard';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<object>()), showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);
const answer = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: String(status), json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const gold = { id: 'c-1', name: 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: true, targetDevices: ['d1', 'd2', 'd3', 'd4'], targetGroups: ['g1'] };
const empty = { id: 'c-2', name: 'Hollow', rpoTargetMinutes: 60, rtoTargetMinutes: 120, isActive: false, targetDevices: [], targetGroups: [] };

let configs: object[];
let canWrite: boolean;
let onDelete: () => Response | Promise<Response>;
const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
const reads = (part: string) => fetchMock.mock.calls.filter(([url, init]) => String(url).startsWith(`/backup/sla/${part}`) && !init?.method).length;

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { id: 'u', permissions: [{ resource: '*', action: '*' }] } as never });
  configs = [gold, empty];
  canWrite = true;
  onDelete = () => { configs = [empty]; return answer({ success: true }); };
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'DELETE') return onDelete();
    if (url === '/backup/sla/configs') {
      // As in life, the new list comes after the question is gone.
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return answer({ data: configs, canWrite });
    }
    if (url.startsWith('/backup/sla/events')) return answer({ data: [], pagination: { limit: 25, offset: 0, count: 0, total: 0 } });
    if (url.startsWith('/devices/options')) {
      return answer({
        data: ['d1', 'd2', 'd3'].map((id, i) => ({ id, hostname: `srv-${i + 1}`, displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null })),
        page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      });
    }
    if (url === '/device-groups') return answer({ data: [{ id: 'g1', name: 'File servers' }] });
    return answer({ data: {} });
  });
});

const table = async () => within(await screen.findByTestId('sla-configs-table'));
const openQuestion = async (name: string) => {
  const row = (await (await table()).findByText(name)).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: /More actions|Actions/i }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
  return screen.findByTestId('sla-remove-dialog');
};
const confirm = () => fireEvent.click(screen.getByTestId('sla-remove-confirm'));

describe('removing an SLA configuration (V4)', () => {
  it('asks first, naming the devices and groups that lose it and what stays, and reads the page again after it', async () => {
    render(<SLADashboard />);
    await (await table()).findByText('File servers', { exact: false });
    await (await table()).findByText('srv-1');
    const dialog = await openQuestion('Gold');
    expect(dialog).toHaveTextContent('Remove the SLA configuration "Gold"?');
    expect(dialog).toHaveTextContent('Devices: srv-1, srv-2, srv-3 and 1 more');
    expect(dialog).toHaveTextContent('Device groups: File servers');
    expect(dialog).toHaveTextContent(/breach events, active and resolved, are deleted/);
    expect(dialog).toHaveTextContent(/backups, the devices and the device groups stay/);
    expect(dialog).toHaveTextContent(/switch the configuration off instead/);
    expect(deletes()).toHaveLength(0);

    const before = ['configs', 'dashboard', 'events'].map(reads);
    confirm();
    confirm();
    await waitFor(() => expect(screen.queryByTestId('sla-remove-dialog')).toBeNull());
    expect(deletes().map(([url]) => url)).toEqual(['/backup/sla/configs/c-1']);
    await waitFor(async () => expect((await table()).queryByText('Gold')).toBeNull());
    expect(['configs', 'dashboard', 'events'].map(reads)).toEqual(before.map((n) => n + 1));
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'SLA configuration "Gold" was removed.' }));
    expect(screen.getByRole('heading', { name: 'SLA Configurations' })).toHaveFocus();
  });

  it('does not say that an inactive configuration stops measuring: it measures nothing', async () => {
    configs = [{ ...gold, isActive: false }];
    render(<SLADashboard />);
    const dialog = await openQuestion('Gold');
    expect(dialog).toHaveTextContent(/It covers:.*Devices:/);
    expect(dialog).not.toHaveTextContent(/no longer measures/);
  });

  it('says that a configuration targets nothing, and does not offer to switch off an inactive one', async () => {
    render(<SLADashboard />);
    const dialog = await openQuestion('Hollow');
    expect(dialog).toHaveTextContent('It targets no devices and no device groups.');
    expect(dialog).not.toHaveTextContent(/switch the configuration off/);
  });

  it.each([
    ['the role may not write organizations', [{ resource: 'organizations', action: 'read' }], true],
    ['the server refuses a user limited to sites', [{ resource: '*', action: '*' }], false],
  ])('offers no removal when %s', async (_name, permissions, writable) => {
    useAuthStore.setState({ user: { id: 'u', permissions } as never });
    canWrite = writable;
    render(<SLADashboard />);
    await (await table()).findByText('Gold');
    expect((await table()).queryByRole('button', { name: /actions/i })).toBeNull();
  });

  it.each([
    ['refused', () => answer({ error: 'No access' }, 403), 'No access', true],
    ['too late: somebody else removed it', () => { configs = [empty]; return answer({ error: 'SLA config not found' }, 404); }, 'The SLA configuration was already removed.', false],
    ['without an answer', () => { throw new TypeError('Failed to fetch'); }, 'It is not known whether the SLA configuration was removed. The list below was read again.', true],
  ])('says what came of a removal that was %s, and reads the list again', async (_name, reply, message, stays) => {
    onDelete = reply;
    render(<SLADashboard />);
    await openQuestion('Gold');
    const before = reads('configs');
    confirm();
    await waitFor(() => expect(screen.queryByTestId('sla-remove-dialog')).toBeNull());
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message }));
    await waitFor(() => expect(reads('configs')).toBe(before + 1));
    await waitFor(async () => expect((await table()).queryByText('Gold') !== null).toBe(stays));
  });

  it('keeps the question open until the answer is there', async () => {
    let settle!: () => void;
    onDelete = () => new Promise((resolve) => { settle = () => { configs = [empty]; resolve(answer({ success: true })); }; });
    render(<SLADashboard />);
    const dialog = await openQuestion('Gold');
    confirm();
    await act(async () => {});
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByTestId('sla-remove-dialog')).toBeTruthy();
    await act(async () => { settle(); });
    await waitFor(() => expect(screen.queryByTestId('sla-remove-dialog')).toBeNull());
  });
});
