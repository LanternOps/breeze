import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuarantinedDevices, { QUARANTINED_DEVICES_LIST_ID } from './QuarantinedDevices';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { showToast } from '../shared/Toast';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useOrgStore } from '@/stores/orgStore';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
const perms = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({
    permissions: perms.write ? [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }] : [{ resource: 'devices', action: 'read' }],
    can: (resource: string, action: string) => resource === 'devices' && (action === 'read' || perms.write),
  }),
}));
const toolbarProps = vi.hoisted(() => ({ last: null as null | { quickFilters?: readonly unknown[] } }));
vi.mock('../devices/DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: (props: { quickFilters?: readonly unknown[] }) => {
    toolbarProps.last = props;
    return <div data-testid="toolbar-stub" />;
  },
}));
vi.mock('../devices/deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const LIST = 'quarantined-devices-list';
const HELD = summary(1, {
  hostname: 'ROGUE-LAPTOP',
  agentId: 'agent-abc',
  status: 'quarantined',
  projections: { quarantine: { at: '2026-09-01T10:30:00.000Z', reason: 'mtls_cert_expired', agentId: 'agent-abc' } },
});
const rowId = `agent:${uuid(1)}`;

/** The device query answers with `rows`; the approve and deny routes with `mutation`. */
function serve(rows = [HELD], mutation: { status: number; payload: unknown } = { status: 200, payload: { success: true } }) {
  return serveDeviceList(fetchMock, () => ({ rows, total: rows.length }), (url) =>
    url.startsWith('/agents/') ? json(mutation.payload, mutation.status) : undefined,
  );
}

async function openRowMenuItem(id: 'approve' | 'deny') {
  if (id === 'approve') {
    fireEvent.click((await screen.findAllByTestId(`${LIST}-inline-approve-${rowId}`))[0]!);
    return;
  }
  fireEvent.click((await screen.findAllByTestId(`${LIST}-menu-${rowId}`))[0]!);
  fireEvent.click((await screen.findAllByTestId(`${LIST}-action-deny-${rowId}`))[0]!);
}

/** The signed-in user's grants, which the list's row actions are gated on. */
function grant(write: boolean) {
  perms.write = write;
  const permissions = [{ resource: 'devices', action: 'read' }, ...(write ? [{ resource: 'devices', action: 'write' }] : [])];
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions } } as never);
}

describe('QuarantinedDevices on the shared device list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    window.localStorage.clear();
    perms.write = true;
    useOrgStore.setState({ organizations: [], currentOrgId: null, allOrgs: false });
    grant(true);
  });

  it('lists quarantined devices through the device query with when and why', async () => {
    const server = serve();
    render(<QuarantinedDevices />);

    await waitFor(() => expect(screen.getAllByText('ROGUE-LAPTOP').length).toBeGreaterThan(0));
    expect(server.queries[0]!.filter).toEqual({
      operator: 'AND',
      conditions: [{ field: 'status', operator: 'equals', value: 'quarantined' }],
    });
    expect(server.queries[0]!.include).toEqual([{ name: 'quarantine' }]);
    expect(screen.getAllByText('mTLS certificate expired').length).toBeGreaterThan(0);
    expect(screen.getAllByText('agent-abc').length).toBeGreaterThan(0);
    expect(screen.getAllByText(formatDateTime('2026-09-01T10:30:00.000Z')).length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.some(([url]) => url === '/agents/quarantined')).toBe(false);
  });

  it.each([[1, false], [2, true]])('with %i organization(s), the Organization column is shown by default: %s', async (count, shown) => {
    useOrgStore.setState({ organizations: Array.from({ length: count }, (_, i) => ({ id: `org-${i}`, name: `Org ${i}` })) as never });
    serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    const headers = screen.getAllByRole('columnheader').map((th) => th.textContent ?? '');
    expect(headers.some((text) => text.includes('Organization'))).toBe(shown);
  });

  it('shows the Organization column by default when the organizations are read after the list is drawn', async () => {
    serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
    act(() => useOrgStore.setState({ organizations: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] as never }));
    expect(await screen.findByRole('columnheader', { name: /Organization/ })).toBeInTheDocument();
  });

  it.each<[string, number, object, boolean]>([
    ['one organization is chosen in the header', 2, { currentOrgId: 'org-0', allOrgs: false }, true],
    ['all organizations are', 2, { currentOrgId: null, allOrgs: true }, false],
    ['the person has one organization', 1, { currentOrgId: 'org-0', allOrgs: false }, false],
  ])('says that the list is of all organizations when %s: %i organizations', async (_case, count, chosen, said) => {
    useOrgStore.setState({ organizations: Array.from({ length: count }, (_, i) => ({ id: `org-${i}`, name: `Org ${i}` })), ...chosen } as never);
    serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    const sentence = screen.queryByText('This list shows the quarantined devices of all organizations, not only of the one chosen in the header.');
    if (said) expect(sentence).toBeInTheDocument();
    else expect(sentence).toBeNull();
  });

  it('keeps the columns a person chose, with several organizations too', async () => {
    useOrgStore.setState({ organizations: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] as never });
    window.localStorage.setItem(
      `breeze.list.u1.${QUARANTINED_DEVICES_LIST_ID}`,
      JSON.stringify({ v: 1, columns: [{ id: 'hostname', visible: true }, { id: 'organization', visible: false }], pageSize: 50 }),
    );
    serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
  });

  it('opens newest quarantine first', async () => {
    const server = serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');

    expect(server.queries[0]!.sort).toEqual({ key: 'quarantine.at', dir: 'desc' });
    expect(server.queries.every((q) => q.sort?.key === 'quarantine.at' && q.sort.dir === 'desc')).toBe(true);
  });

  it('a sort in the URL wins over the default order', async () => {
    window.location.hash = '#sort=hostname.asc';
    const server = serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');

    expect(server.queries[0]!.sort).toEqual({ key: 'hostname', dir: 'asc' });
  });

  it("a user's saved sort wins over the default order", async () => {
    window.localStorage.setItem(
      `breeze.list.u1.${QUARANTINED_DEVICES_LIST_ID}`,
      JSON.stringify({ v: 1, columns: [], pageSize: 50, sort: { key: 'hostname', dir: 'desc' } }),
    );
    const server = serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');

    expect(server.queries[0]!.sort).toEqual({ key: 'hostname', dir: 'desc' });
  });

  it('the Quarantined At column sorts by the quarantine time on the server', async () => {
    const server = serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');

    fireEvent.click(screen.getByRole('button', { name: /Quarantined At/ }));
    await waitFor(() => expect(server.queries.at(-1)!.sort).toEqual({ key: 'quarantine.at', dir: 'asc' }));
  });

  it('Approve posts for that device and reads the list again', async () => {
    const server = serve();
    render(<QuarantinedDevices />);
    await openRowMenuItem('approve');

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/agents/${uuid(1)}/approve`, expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Approved ROGUE-LAPTOP.' })));
    await waitFor(() => expect(server.queries.length).toBe(2));
  });

  it('an Approve failure is toasted and the list is not read again', async () => {
    const server = serve([HELD], { status: 500, payload: { error: 'Approve blew up' } });
    render(<QuarantinedDevices />);
    await openRowMenuItem('approve');

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Approve blew up' })),
    );
    expect(server.queries.length).toBe(1);
  });

  it.each([['approve', 409, 'Device quarantine state changed'], ['deny', 400, 'Device is not quarantined']] as const)(
    '%s of a device that somebody else has decided on says so and reads the list again (%i)',
    async (action, status, error) => {
      const server = serve([HELD], { status, payload: { error } });
      render(<QuarantinedDevices />);
      await openRowMenuItem(action);
      if (action === 'deny') fireEvent.click(await screen.findByRole('button', { name: 'Deny & Decommission' }));
      await waitFor(() => expect(server.queries.length).toBe(2));
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringContaining('no longer in quarantine') }));
      expect(screen.queryByText('Deny Device')).toBeNull();
    },
  );

  it('Deny asks first; confirming posts, closes the dialog and reads the list again', async () => {
    const server = serve();
    render(<QuarantinedDevices />);
    await openRowMenuItem('deny');

    const confirm = await screen.findByRole('button', { name: 'Deny & Decommission' });
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/deny'))).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`/agents/${uuid(1)}/deny`, expect.objectContaining({ method: 'POST' })));
    await waitFor(() => expect(screen.queryByText('Deny Device')).toBeNull());
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Denied ROGUE-LAPTOP.' }));
    expect(toastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    await waitFor(() => expect(server.queries.length).toBe(2));
  });

  it('a Deny failure keeps the dialog open for a retry and does not read the list again', async () => {
    const server = serve([HELD], { status: 500, payload: { error: 'Deny blew up' } });
    render(<QuarantinedDevices />);
    await openRowMenuItem('deny');
    fireEvent.click(await screen.findByRole('button', { name: 'Deny & Decommission' }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Deny blew up' })),
    );
    expect(screen.getByText('Deny Device')).toBeInTheDocument();
    expect(server.queries.length).toBe(1);

    // And it can be sent again.
    fireEvent.click(await screen.findByRole('button', { name: 'Deny & Decommission' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/deny'))).toHaveLength(2));
  });

  it("a Deny the server does not allow is toasted with the server's reason", async () => {
    const server = serve([HELD], { status: 403, payload: { error: 'Insufficient permissions' } });
    render(<QuarantinedDevices />);
    await openRowMenuItem('deny');
    fireEvent.click(await screen.findByRole('button', { name: 'Deny & Decommission' }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Insufficient permissions' })),
    );
    expect(screen.getByText('Deny Device')).toBeInTheDocument();
    expect(server.queries.length).toBe(1);
  });

  it.each([['approve', 'Device approved.'], ['deny', 'Device denied.']] as const)(
    '%s of a device with no hostname is told without a gap where the name would be',
    async (action, message) => {
      serve([{ ...HELD, hostname: '', displayName: null }]);
      render(<QuarantinedDevices />);
      await openRowMenuItem(action);
      if (action === 'deny') fireEvent.click(await screen.findByRole('button', { name: 'Deny & Decommission' }));
      await waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));
    },
  );

  it('without devices:write, Approve and Deny are not offered', async () => {
    serve();
    const { unmount } = render(<QuarantinedDevices />);
    // With it, the opened menu is where Deny is.
    fireEvent.click((await screen.findAllByTestId(`${LIST}-menu-${rowId}`))[0]!);
    expect((await screen.findAllByTestId(`${LIST}-action-deny-${rowId}`)).length).toBeGreaterThan(0);
    unmount();

    grant(false);
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    // No action is left, so the row has no menu to open.
    expect(screen.queryAllByTestId(`${LIST}-menu-${rowId}`)).toHaveLength(0);
    expect(screen.queryAllByTestId(`${LIST}-inline-approve-${rowId}`)).toHaveLength(0);
    expect(screen.queryAllByTestId(`${LIST}-action-approve-${rowId}`)).toHaveLength(0);
    expect(screen.queryAllByTestId(`${LIST}-action-deny-${rowId}`)).toHaveLength(0);
  });

  it('Refresh reads the list again', async () => {
    const server = serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    expect(server.queries.length).toBe(1);

    fireEvent.click(screen.getByTestId('quarantined-devices-refresh'));
    await waitFor(() => expect(server.queries.length).toBe(2));
  });

  // No Devices-list bulk action is valid for a quarantined device, and Approve and
  // Deny stay per row (#13852): the list draws no row checkboxes and no bulk bar.
  it('offers no row selection, and still exports every matching device', async () => {
    serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    expect(screen.queryByTestId(`${LIST}-table-select-page`)).toBeNull();
    expect(screen.queryAllByTestId(`${LIST}-table-select-${rowId}`)).toEqual([]);
    expect(screen.queryByTestId(`${LIST}-bulk`)).toBeNull();
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    expect(await screen.findByTestId(`${LIST}-export-matching`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${LIST}-export-selection`)).toBeNull();
  });

  // Every row is quarantined: the Devices quick chips (Online, Servers, Needs
  // patches) select nothing useful here, so the page offers none (#14388).
  it('offers no quick filters, not the Devices list\'s', async () => {
    serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    expect(toolbarProps.last?.quickFilters).toEqual([]);
  });

  // The CSV writes the Agent ID column from the projection, under the header the page shows (#14388).
  it('the export writes the Agent ID, Quarantined at and Reason columns', async () => {
    const server = serve();
    render(<QuarantinedDevices />);
    await screen.findAllByText('ROGUE-LAPTOP');
    fireEvent.click(screen.getByTestId(`${LIST}-export`));
    fireEvent.click(await screen.findByTestId(`${LIST}-export-matching`));
    await waitFor(() => expect(server.calls.some((c) => c.url === '/devices/query/export')).toBe(true));
    const body = server.calls.find((c) => c.url === '/devices/query/export')!.body as { projectionColumns?: unknown[] };
    expect(body.projectionColumns).toEqual([
      { header: 'Agent ID', projection: 'quarantine', field: 'agentId' },
      { header: 'Quarantined At', projection: 'quarantine', field: 'at' },
      { header: 'Reason', projection: 'quarantine', field: 'reason' },
    ]);
  });

  it('with no quarantined device it says so', async () => {
    serve([]);
    render(<QuarantinedDevices />);
    expect(await screen.findByTestId('quarantined-devices-empty')).toHaveTextContent('No quarantined devices');
  });

  it('shows the load failure with a retry', async () => {
    fetchMock.mockResolvedValue(json({ error: 'boom' }, 503));
    render(<QuarantinedDevices />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /retry/i }).length).toBeGreaterThan(0));
  });
});
