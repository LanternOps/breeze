import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

const DEVICES = [
  { id: 'd1', hostname: 'DESKTOP-4F2K9', displayName: 'Front desk PC', osType: 'windows', status: 'online', siteId: 's1', siteName: 'HQ' },
  { id: 'd2', hostname: 'srv-files', displayName: 'srv-files', osType: 'linux', status: 'online', siteId: 's1', siteName: 'HQ' },
  { id: 'd3', hostname: 'lab-mac', displayName: null, osType: 'macos', status: 'offline', siteId: 's1', siteName: 'HQ' },
];
type Row = (typeof DEVICES)[number];

const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
/** One page of `GET /devices/options`. */
const options = (rows: Row[], page: object = {}) =>
  json({ data: rows, page: { nextCursor: null, returned: rows.length, total: rows.length, hasMore: false, observedAt: '', ...page } });
/** One page of `POST /devices/query`. */
const matches = (rows: Row[]) => json({
  data: rows.map(({ osType, ...row }) => ({ ...row, rowId: row.id, os: osType, class: 'agent' })),
  pagination: { page: 1, pageSize: 200, total: rows.length },
});

let answer: (url: string, init?: RequestInit) => Response | undefined;
const urls = (path: string) => mockFetch.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(path));

beforeEach(() => {
  vi.clearAllMocks();
  answer = () => undefined;
  mockFetch.mockImplementation(async (url, init) => {
    const own = answer(String(url), init as RequestInit);
    if (own) return own;
    if (String(url).startsWith('/devices/options')) return options(DEVICES);
    return json({ data: [], total: 0 });
  });
  useAuthStore.setState({
    user: { canManagePartnerWide: true } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.x` } as never,
  });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

async function openStaticPicker() {
  render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1" onClose={vi.fn()} onSaved={vi.fn()} />);
  await settle();
  await userEvent.click(screen.getByRole('button', { name: /^Static$/i }));
}

const editGroup = (deviceIds: string[]) => {
  answer = (url) => url === '/device-groups/g1/devices' ? json({ data: deviceIds.map((deviceId) => ({ deviceId })) }) : undefined;
  render(<DeviceGroupFormDialog open mode="edit" group={{ id: 'g1', orgId: 'org-1', name: 'Servers', type: 'static', deviceIds }} onClose={vi.fn()} onSaved={vi.fn()} />);
};

describe('DeviceGroupFormDialog static device picker (#14316)', () => {
  it('lists the display name first with the hostname beside it only where they differ', async () => {
    await openStaticPicker();
    const front = (await screen.findByText('Front desk PC')).closest('label') as HTMLElement;
    expect(within(front).getByText(/^DESKTOP-4F2K9 · /)).toBeInTheDocument();
    const files = screen.getByText('srv-files').closest('label') as HTMLElement;
    expect(within(files).getAllByText(/srv-files/)).toHaveLength(1);
    expect(screen.getByText('lab-mac')).toBeInTheDocument();
  });

  it('offers the devices of the organization that owns the group', async () => {
    await openStaticPicker();
    await screen.findByText('lab-mac');
    expect(new URL(urls('/devices/options')[0]!, 'http://x').searchParams.get('orgId')).toBe('org-1');
  });

  it('offers devices only once the owner organization is chosen, and drops the ticks of another one', async () => {
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true,
      organizations: ['org-1', 'org-2'].map((id) => ({ id, partnerId: 'partner-1', name: `Customer ${id}` }) as never),
    });
    answer = (url) => url.startsWith('/devices/options') && url.includes('orgId=org-2') ? options([DEVICES[2]!]) : undefined;
    render(<DeviceGroupFormDialog open mode="create" organizationOnly onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: /^Static$/i }));
    await settle();
    expect(screen.getByTestId('group-members-choose-org')).toBeInTheDocument();
    expect(urls('/devices/options')).toHaveLength(0);

    await userEvent.selectOptions(screen.getByTestId('group-form-owner-org'), 'org-1');
    await userEvent.click(await screen.findByText('srv-files'));
    expect(screen.getByText(/^1 selected$/i)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('group-form-owner-org'), 'org-2');
    await waitFor(() => expect(screen.queryByText('srv-files')).not.toBeInTheDocument());
    expect(screen.getByText(/^0 selected$/i)).toBeInTheDocument();
  });

  it('finds the owner among many by its name; the same one again keeps the ticks, another one drops them', async () => {
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true,
      organizations: Array.from({ length: 12 }, (_, i) => ({ id: `org-${i}`, partnerId: 'partner-1', name: `Customer ${i}` }) as never),
    });
    render(<DeviceGroupFormDialog open mode="create" organizationOnly onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: /^Static$/i }));
    const field = screen.getByLabelText('Organization');
    const choose = async (name: string) => {
      await userEvent.click(field);
      await userEvent.type(screen.getByTestId('group-form-owner-org-search'), `${name}{Enter}`);
    };
    await choose('customer 7');
    expect(field).toHaveTextContent('Customer 7');
    await userEvent.click(await screen.findByText('srv-files'));
    await choose('customer 7');
    expect(screen.getByText(/^1 selected$/i)).toBeInTheDocument();
    await choose('customer 8');
    expect(screen.getByText(/^0 selected$/i)).toBeInTheDocument();
  });

  it('searches names, hostnames and tags on the server', async () => {
    answer = (url) => url === '/devices/query' ? matches([DEVICES[0]!]) : undefined;
    await openStaticPicker();
    await screen.findByText('lab-mac');
    await userEvent.type(screen.getByRole('searchbox'), 'front');
    await waitFor(() => expect(screen.queryByText('lab-mac')).not.toBeInTheDocument());
    expect(await screen.findByText('Front desk PC')).toBeInTheDocument();
    const body = JSON.stringify(JSON.parse(String((mockFetch.mock.calls.find(([url]) => url === '/devices/query')![1] as RequestInit).body)));
    for (const field of ['hostname', 'displayName', 'tags']) {
      expect(body).toContain(JSON.stringify({ field, operator: 'contains', value: 'front' }));
    }
  });

  it('says that there are more devices than it lists, and reads the next page', async () => {
    answer = (url) => !url.startsWith('/devices/options') ? undefined
      : url.includes('cursor=c2') ? options([DEVICES[2]!], { total: 3 })
        : options(DEVICES.slice(0, 2), { total: 3, hasMore: true, nextCursor: 'c2' });
    await openStaticPicker();
    expect(await screen.findByText('2 of 3 devices listed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('lab-mac')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('shows a failed read with Retry instead of an empty list', async () => {
    let fail = true;
    answer = (url) => url.startsWith('/devices/options') && fail ? json({ error: 'Database is busy' }, 500) : undefined;
    await openStaticPicker();
    expect(await screen.findByRole('alert')).toHaveTextContent('Database is busy');
    expect(screen.queryByText(/No devices match/)).not.toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByTestId('group-member-chooser-error-retry'));
    expect(await screen.findByText('Front desk PC')).toBeInTheDocument();
  });

  it('asks for the members by id, so one beyond the first page is listed and ticked', async () => {
    editGroup(['d3']);
    await waitFor(() => expect(screen.getByText('lab-mac').closest('label')!.querySelector('input')).toBeChecked());
    expect(urls('/devices/options').at(-1)).toContain('includeIds=d3');
  });

  it('says so when a member cannot be listed', async () => {
    editGroup(['d1', 'gone']);
    expect(await screen.findByTestId('group-member-chooser-unlisted')).toHaveTextContent(/1 selected device/);
  });

  it('offers Retry when the members of the group cannot be read', async () => {
    let fail = true;
    answer = (url) => url !== '/device-groups/g1/devices' ? undefined
      : fail ? json({ error: 'Database is busy' }, 500) : json({ data: [{ deviceId: 'd1' }] });
    render(<DeviceGroupFormDialog open mode="edit" group={{ id: 'g1', orgId: 'org-1', name: 'Servers', type: 'static', deviceIds: ['d1'] }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByTestId('group-form-submit')).toBeDisabled();
    fail = false;
    fireEvent.click(screen.getByTestId('group-membership-error-retry'));
    await waitFor(() => expect(screen.getByTestId('group-form-submit')).toBeEnabled());
  });

  it('takes the device list of the owner before away at once, before the new one arrives', async () => {
    useOrgStore.setState({
      currentOrgId: null, allOrgs: true,
      organizations: ['org-1', 'org-2'].map((id) => ({ id, partnerId: 'partner-1', name: `Customer ${id}` }) as never),
    });
    const serve = mockFetch.getMockImplementation()!;
    mockFetch.mockImplementation(async (url, init) =>
      String(url).startsWith('/devices/options') && String(url).includes('orgId=org-2') ? new Promise<Response>(() => {}) : serve(url, init));
    render(<DeviceGroupFormDialog open mode="create" organizationOnly onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await userEvent.click(screen.getByRole('button', { name: /^Static$/i }));
    await userEvent.selectOptions(screen.getByTestId('group-form-owner-org'), 'org-1');
    await screen.findByText('srv-files');
    fireEvent.change(screen.getByTestId('group-form-owner-org'), { target: { value: 'org-2' } });
    expect(screen.queryByText('srv-files')).not.toBeInTheDocument();
  });

  describe('saving the members of an existing group', () => {
    const memberWrites = () => mockFetch.mock.calls
      .filter(([url, init]) => String(url).startsWith('/device-groups/g1/devices') && init?.method && init.method !== 'GET')
      .map(([url, init]) => [init!.method, String(url).split('/').at(-1), init!.body ? JSON.parse(String(init!.body)).deviceIds : null]);

    const editWith = (serveMembers: () => string[], write: (method: string, url: string) => Response) => {
      answer = (url, init) => {
        const method = init?.method ?? 'GET';
        if (url === '/device-groups/g1' && method === 'PATCH') return json({ data: { id: 'g1', orgId: 'org-1', name: 'Servers', type: 'static' } });
        if (!url.startsWith('/device-groups/g1/devices')) return undefined;
        if (method === 'GET') return json({ data: serveMembers().map((deviceId) => ({ deviceId })) });
        return write(method, url);
      };
      const onSaved = vi.fn();
      render(<DeviceGroupFormDialog open mode="edit" group={{ id: 'g1', orgId: 'org-1', name: 'Servers', type: 'static', deviceIds: serveMembers() }} onClose={vi.fn()} onSaved={onSaved} />);
      return onSaved;
    };
    const box = async (name: string) => (await screen.findByText(name)).closest('label')!.querySelector('input')!;

    it('a second Save keeps a member that somebody else added after the first one failed', async () => {
      let present = ['d1', 'd4'];
      let fail = true;
      const onSaved = editWith(() => present, () => fail ? json({ error: 'Group is locked' }, 409) : json({ data: {} }, 201));
      await userEvent.click(await box('srv-files'));
      // d2 is ticked; the save fails, and d3 was added by somebody else meanwhile.
      present = ['d1', 'd4', 'd3'];
      await userEvent.click(screen.getByTestId('group-form-submit'));
      await waitFor(async () => expect(await box('lab-mac')).toBeChecked());
      expect(await box('srv-files')).toBeChecked();
      fail = false;
      mockFetch.mockClear();
      await userEvent.click(screen.getByTestId('group-form-submit'));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(memberWrites()).toEqual([['POST', 'devices', ['d2']]]);
    });

    it('a second Save still removes what the person unticked, and nothing else', async () => {
      let present = ['d1', 'd2', 'd4'];
      let fail = true;
      const onSaved = editWith(() => present, () => fail ? json({ error: 'Group is locked' }, 409) : json({ data: {} }));
      await userEvent.click(await box('srv-files'));
      present = ['d1', 'd2', 'd4', 'd3'];
      await userEvent.click(screen.getByTestId('group-form-submit'));
      await waitFor(async () => expect(await box('lab-mac')).toBeChecked());
      expect(await box('srv-files')).not.toBeChecked();
      fail = false;
      mockFetch.mockClear();
      await userEvent.click(screen.getByTestId('group-form-submit'));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(memberWrites()).toEqual([['DELETE', 'd2', null]]);
    });

    it('an ordinary save of a group with several members removes none of them', async () => {
      const onSaved = editWith(() => ['d1', 'd2', 'd3', 'd4', 'd5'], () => json({ data: {} }, 201));
      await waitFor(async () => expect(await box('lab-mac')).toBeChecked());
      await userEvent.click(screen.getByTestId('group-form-submit'));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(memberWrites()).toEqual([]);
    });
  });
});
