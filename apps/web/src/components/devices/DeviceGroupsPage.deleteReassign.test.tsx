import '@/lib/i18n';

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import { POLICY_HANDOVER_REFUSAL_CODES } from '@breeze/shared';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const mockToast = vi.mocked(showToast);
const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const group = (id: string, name: string, over: object = {}) =>
  ({ id, orgId: 'org-1', name, type: 'static', deviceCount: 0, deviceIds: [], ...over });

let members: string[];
let answer: (url: string, method: string) => Response | Promise<Response> | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  members = ['d1', 'd2', 'd3'];
  answer = () => undefined;
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true, error: null,
    organizations: ['org-1', 'org-2'].map((id) => ({ id, partnerId: 'p-1', name: `Customer ${id}` }) as never),
  });
  mockFetch.mockImplementation(async (url, init) => {
    const path = String(url).split('?')[0]!;
    const method = init?.method ?? 'GET';
    const own = await answer(path, method);
    if (own) return own;
    if (path === '/device-groups') {
      return json({
        data: [
          // The list names one member; the group has three.
          group('g1', 'Kiosks', { deviceCount: 3, deviceIds: ['d1'] }),
          group('g2', 'Spares'),
          group('g3', 'By rule', { type: 'dynamic', deviceCount: 1, filterConditions: { operator: 'AND', conditions: [] } }),
          group('g4', 'Other customer', { orgId: 'org-2' }),
        ],
      });
    }
    if (path === '/device-groups/g1/devices' && method === 'GET') return json({ data: members.map((deviceId) => ({ deviceId })), total: members.length });
    if (method === 'POST') return json({ data: { added: members.length, skipped: 0, total: members.length } }, 201);
    return json({ data: [], total: 0 });
  });
});

const writes = () => mockFetch.mock.calls
  .filter(([, init]) => init?.method && init.method !== 'GET')
  .map(([url, init]) => ({ request: `${init!.method} ${String(url)}`, body: init!.body ? JSON.parse(String(init!.body)) : undefined }));

async function askDelete(id: string) {
  render(<DeviceGroupsPage />);
  const card = within(await screen.findByTestId(`device-group-${id}`));
  await userEvent.click(card.getByRole('button', { name: 'Delete' }));
  return screen.findByTestId('delete-group-dialog');
}
const choose = (name = 'Spares') => userEvent.selectOptions(screen.getByLabelText(/reassign/i), name);
const press = () => userEvent.dblClick(screen.getByTestId('delete-group-confirm'));

describe('DeviceGroupsPage: Reassign devices when a group is deleted', () => {
  it('offers only other static groups of the same owner', async () => {
    await askDelete('g1');
    expect(within(screen.getByLabelText(/reassign/i)).getAllByRole('option').map((o) => o.textContent)).toEqual(['Leave unassigned', 'Spares']);
  });

  it('does not offer it for a dynamic group, whose devices are found by its rule', async () => {
    await askDelete('g3');
    expect(screen.queryByLabelText(/reassign/i)).not.toBeInTheDocument();
  });

  it('adds every device to the chosen group first and deletes the group after, once each', async () => {
    await askDelete('g1');
    await choose();
    await press();
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()).toEqual([
      { request: 'POST /device-groups/g2/devices', body: { deviceIds: ['d1', 'd2', 'd3'] } },
      { request: 'DELETE /device-groups/g1', body: undefined },
    ]);
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith({ type: 'success', message: 'Group "Kiosks" deleted. Its 3 devices are now in Spares.' }));
    expect(mockToast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId('delete-group-dialog')).not.toBeInTheDocument());
  });

  it('sends only the delete when nothing is chosen, or the group has no devices', async () => {
    await askDelete('g1');
    await press();
    await waitFor(() => expect(writes()).toEqual([{ request: 'DELETE /device-groups/g1', body: undefined }]));
  });

  it('an empty group is deleted without an empty request to the chosen one', async () => {
    members = [];
    answer = (path, method) => path === '/device-groups/g1' && method === 'GET' ? json({ data: group('g1', 'Kiosks') }) : undefined;
    await askDelete('g1');
    await choose();
    await press();
    await waitFor(() => expect(writes()).toEqual([{ request: 'DELETE /device-groups/g1', body: undefined }]));
  });

  it("deletes nothing when the devices are refused, and gives the server's reason", async () => {
    answer = (path, method) => path === '/device-groups/g2/devices' && method === 'POST' ? json({ error: 'Device is in another site' }, 400) : undefined;
    await askDelete('g1');
    await choose();
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    const alert = await within(screen.getByTestId('delete-group-dialog')).findByRole('alert');
    expect(alert).toHaveTextContent('Device is in another site');
    expect(alert).toHaveTextContent('Kiosks was not deleted');
    expect(writes().map((w) => w.request)).toEqual(['POST /device-groups/g2/devices']);
  });

  it.each([
    ['no answer comes', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the server breaks off', () => json({ error: 'Internal Server Error' }, 500)],
  ])('deletes nothing and says that the result is not known when %s to the add', async (_what, reply) => {
    answer = (path, method) => path === '/device-groups/g2/devices' && method === 'POST' ? reply() : undefined;
    await askDelete('g1');
    await choose();
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    const alert = await within(screen.getByTestId('delete-group-dialog')).findByRole('alert');
    expect(alert).toHaveTextContent(/not known whether .* added to Spares/);
    expect(alert).toHaveTextContent('Kiosks was not deleted');
    expect(writes().map((w) => w.request)).toEqual(['POST /device-groups/g2/devices']);
  });

  it('deletes nothing when the devices of the group cannot be read', async () => {
    answer = (path, method) => path === '/device-groups/g1/devices' && method === 'GET' ? json({ error: 'Database is busy' }, 500) : undefined;
    await askDelete('g1');
    await choose();
    // The cards read the same path; only the answer to the press matters here.
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    expect(await within(screen.getByTestId('delete-group-dialog')).findByRole('alert')).toHaveTextContent(/Kiosks was not deleted.*Database is busy/);
    expect(writes()).toEqual([]);
  });

  it('deletes nothing when the group has more devices than were read', async () => {
    members = ['d1', 'd2'];
    answer = (path, method) => path === '/device-groups/g1' && method === 'GET' ? json({ data: group('g1', 'Kiosks', { deviceCount: 3 }) }) : undefined;
    await askDelete('g1');
    await choose();
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    expect(await within(screen.getByTestId('delete-group-dialog')).findByRole('alert')).toHaveTextContent(/2 of 3/);
    expect(writes()).toEqual([]);
  });

  it('says why the right to delete is not enough when the devices would follow another policy', async () => {
    answer = (path, method) => path === '/device-groups/g1' && method === 'DELETE'
      ? json({ error: 'server text', code: 'ARM_REMOVE_EXECUTE_DENIED' }, 403) : undefined;
    await askDelete('g1');
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    const alert = await within(screen.getByTestId('delete-group-dialog')).findByRole('alert');
    expect(alert).toHaveTextContent('Without this group, its devices follow another configuration policy.');
    expect(alert).toHaveTextContent(/uninstall.*devices\.execute/);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('Without this group') }));
  });

  it.each([...POLICY_HANDOVER_REFUSAL_CODES])('introduces the reason of %s', async (code) => {
    answer = (path, method) => path === '/device-groups/g1' && method === 'DELETE' ? json({ error: 'server text', code }, 403) : undefined;
    await askDelete('g1');
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    const alert = await within(screen.getByTestId('delete-group-dialog')).findByRole('alert');
    expect(alert).toHaveTextContent('Without this group, its devices follow another configuration policy.');
  });

  it('says that an assignment which the person cannot remove keeps the group', async () => {
    answer = (path, method) => path === '/device-groups/g1' && method === 'DELETE'
      ? json({ error: 'server text', code: 'GROUP_HAS_OTHER_ASSIGNMENTS' }, 409) : undefined;
    await askDelete('g1');
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    const alert = await within(screen.getByTestId('delete-group-dialog')).findByRole('alert');
    expect(alert).toHaveTextContent(/A configuration policy that you cannot change is assigned to this group/);
  });

  it('says where the devices are when the delete is refused after they were added', async () => {
    answer = (path, method) => path === '/device-groups/g1' && method === 'DELETE' ? json({ error: 'Cannot delete group with child groups' }, 400) : undefined;
    await askDelete('g1');
    await choose();
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    const alert = await within(screen.getByTestId('delete-group-dialog')).findByRole('alert');
    expect(alert).toHaveTextContent('Cannot delete group with child groups');
    expect(alert).toHaveTextContent('Its devices are now also in Spares');
  });

  it('says that the result is not known when no answer to the delete came, and reads the groups again', async () => {
    answer = (path, method) => path === '/device-groups/g1' && method === 'DELETE' ? Promise.reject(new TypeError('Failed to fetch')) : undefined;
    await askDelete('g1');
    const reads = () => mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/device-groups?')).length;
    const before = reads();
    await userEvent.click(screen.getByTestId('delete-group-confirm'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known whether Kiosks was deleted/) })));
    expect(mockToast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(screen.queryByTestId('delete-group-dialog')).not.toBeInTheDocument();
    expect(writes()).toHaveLength(1);
  });
});
