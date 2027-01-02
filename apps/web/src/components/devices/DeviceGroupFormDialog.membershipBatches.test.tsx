import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { showToast } from '../shared/Toast';

// A per-request cap of 2 stands in for the real 500, so five devices make three requests.
vi.mock('@breeze/shared', async (importOriginal) => ({
  ...await importOriginal<typeof import('@breeze/shared')>(),
  BULK_GROUP_MEMBERSHIP_CAP: 2,
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const devices = ['d1', 'd2', 'd3', 'd4', 'd5'].map((id) => ({ id, hostname: `host-${id}`, osType: 'windows' }));
const deviceOptions = () => response({ data: devices, page: { nextCursor: null, returned: devices.length, total: devices.length, hasMore: false, observedAt: '' } });
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

function serve() {
  mockFetch.mockImplementation(async (url, options) => {
    if (String(url).startsWith('/devices/options')) return deviceOptions();
    if (options?.method === 'POST' && url === '/device-groups') return response({ data: { id: 'group-new', name: 'Many' } }, 201);
    if (options?.method === 'POST') return response({ data: { added: 1, skipped: 0, total: 1 } }, 201);
    if (options?.method === 'PATCH') return response({ data: { id: 'group-1', name: 'Many' } });
    if (String(url).endsWith('/devices')) return response({ data: [] });
    return response({ data: [], total: 0 });
  });
}

const posts = () => mockFetch.mock.calls
  .filter(([, options]) => options?.method === 'POST')
  .map(([url, options]) => [url, JSON.parse(String(options?.body))] as const);

async function selectAll() {
  for (const device of devices) {
    await userEvent.click(await screen.findByText(`host-${device.id}`));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { canManagePartnerWide: false } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization', orgId: 'org-1' }))}.x` } as never,
  });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

describe('DeviceGroupFormDialog sends static membership in batches of the per-request cap', () => {
  it('creates the group with the first batch and adds the rest after it', async () => {
    serve();
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Many');
    await selectAll();
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'group-new', name: 'Many' }));
    const sent = posts();
    expect(sent[0][0]).toBe('/device-groups');
    expect(sent[0][1].deviceIds).toEqual(['d1', 'd2']);
    expect(sent.slice(1)).toEqual([
      ['/device-groups/group-new/devices', { deviceIds: ['d3', 'd4'] }],
      ['/device-groups/group-new/devices', { deviceIds: ['d5'] }],
    ]);
    // One success message, after every batch (#14316).
    expect(vi.mocked(showToast)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showToast)).toHaveBeenCalledWith({ type: 'success', message: 'Group "Many" created' });
  });

  it('closes as saved when a later batch fails, so a retry edits the created group instead of creating another', async () => {
    serve();
    mockFetch.mockImplementation(async (url, options) => {
      if (String(url).startsWith('/devices/options')) return deviceOptions();
      if (options?.method === 'POST' && url === '/device-groups') return response({ data: { id: 'group-new', name: 'Many' } }, 201);
      if (options?.method === 'POST') return response({ error: 'Something went wrong' }, 500);
      return response({ data: [], total: 0 });
    });
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="create" onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await userEvent.type(screen.getByTestId('group-name-input'), 'Many');
    await selectAll();
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ id: 'group-new', name: 'Many' }));
    // The first later batch failed; nothing after it was sent, and the group was created once.
    expect(posts().map(([url]) => url)).toEqual(['/device-groups', '/device-groups/group-new/devices']);
    // One message says what was saved: the group, with 2 of the 5 devices.
    expect(vi.mocked(showToast)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showToast)).toHaveBeenCalledWith({
      type: 'error',
      message: 'Many was created with 2 of 5 devices. Edit the group to add the rest.',
    });
  });

  it('adds the devices chosen in edit mode in batches', async () => {
    serve();
    const onSaved = vi.fn();
    render(<DeviceGroupFormDialog open mode="edit"
      group={{ id: 'group-1', orgId: 'org-1', ownerScope: 'organization', name: 'Many', type: 'static', deviceIds: [] }}
      onClose={vi.fn()} onSaved={onSaved} />);
    await settle();
    await waitFor(() => expect(screen.queryByText('host-d1')).toBeInTheDocument());
    await selectAll();
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(posts()).toEqual([
      ['/device-groups/group-1/devices', { deviceIds: ['d1', 'd2'] }],
      ['/device-groups/group-1/devices', { deviceIds: ['d3', 'd4'] }],
      ['/device-groups/group-1/devices', { deviceIds: ['d5'] }],
    ]);
  });
});

it('does not compare the members pair by pair at each letter', async () => {
  const many = Array.from({ length: 2000 }, (_, i) => `m${i}`);
  mockFetch.mockImplementation(async (url) => {
    if (String(url).startsWith('/devices/options')) return deviceOptions();
    if (String(url).includes('/device-groups/group-1/devices')) return response({ data: many.map((deviceId) => ({ deviceId })), total: many.length });
    return response({ data: [], total: 0 });
  });
  render(<DeviceGroupFormDialog open mode="edit"
    group={{ id: 'group-1', orgId: 'org-1', ownerScope: 'organization', name: 'Many', type: 'static', deviceIds: [] }}
    onClose={vi.fn()} onSaved={vi.fn()} />);
  await settle();
  await waitFor(() => expect(screen.getByTestId('group-form-submit')).toBeEnabled());
  const { includes } = Array.prototype;
  let searched = 0;
  const spy = vi.spyOn(Array.prototype, 'includes').mockImplementation(function (this: unknown[], ...args) {
    if (this.length === many.length) searched += 1;
    return includes.apply(this, args);
  });
  await userEvent.type(screen.getByTestId('group-name-input'), '!');
  spy.mockRestore();
  expect(searched).toBeLessThan(100);
});
