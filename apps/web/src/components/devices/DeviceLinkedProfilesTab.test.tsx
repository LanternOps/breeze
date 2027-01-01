import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceLinkedProfilesTab from './DeviceLinkedProfilesTab';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, handleActionError } from '../../lib/runAction';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
// The list's own reads are not under test here (DeviceLinkedProfilesTab.list.test.tsx).
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('./deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));

vi.mock('../../lib/runAction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/runAction')>()),
  runAction: vi.fn(async ({ request }: { request: () => Promise<Response> }) => {
    await request();
  }),
  handleActionError: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const runActionMock = vi.mocked(runAction);

const jsonResponse = (payload: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

/** One member's row in the list (jsdom draws the phone cards too). */
const memberRow = (deviceId: string) => screen.queryByTestId(`linked-profiles-list-table-row-agent:${deviceId}`);

describe('DeviceLinkedProfilesTab', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the empty state when the device is unlinked', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ group: null, members: [] }));
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByTestId('linked-profiles-empty')).toBeInTheDocument());
  });

  it('renders linked profiles with agent version and last seen', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        group: { id: 'g1', name: 'Todd ThinkPad' },
        members: [
          { deviceId: 'dev-1', hostname: 'tp-win', displayName: null, osType: 'windows', osVersion: '11', agentVersion: '1.2.3', status: 'online', lastSeenAt: '2026-06-01T00:00:00.000Z' },
          { deviceId: 'dev-2', hostname: 'tp-lin', displayName: null, osType: 'linux', osVersion: '22.04', agentVersion: '1.2.4', status: 'offline', lastSeenAt: null },
        ],
      }),
    );
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);

    await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());
    expect(memberRow('dev-1')).toBeInTheDocument();
    expect(memberRow('dev-2')).toBeInTheDocument();
    expect(memberRow('dev-1')).toHaveTextContent('1.2.3');
    expect(memberRow('dev-2')).toHaveTextContent('1.2.4');
  });

  it('shows an access-denied state (no Retry) on a 403', async () => {
    fetchWithAuthMock.mockResolvedValue(
      { ok: false, status: 403, json: vi.fn().mockResolvedValue({}) } as unknown as Response,
    );
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByTestId('linked-profiles-denied')).toBeInTheDocument());
    expect(screen.queryByText('Retry')).not.toBeInTheDocument();
  });

  it('renders every profile as a normal row when more than one is online (no conflict state — designed out)', async () => {
    fetchWithAuthMock.mockResolvedValue(
      jsonResponse({
        group: { id: 'g1', name: null },
        members: [
          { deviceId: 'dev-1', hostname: 'a', displayName: null, osType: 'windows', osVersion: '11', agentVersion: '1', status: 'online', lastSeenAt: null },
          { deviceId: 'dev-2', hostname: 'b', displayName: null, osType: 'linux', osVersion: '22', agentVersion: '1', status: 'online', lastSeenAt: null },
        ],
      }),
    );
    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());
    expect(memberRow('dev-1')).toBeInTheDocument();
    expect(memberRow('dev-2')).toBeInTheDocument();
    expect(screen.queryByTestId('linked-profiles-conflict')).not.toBeInTheDocument();
  });

  it('unlink-this-device PATCHes removeDeviceIds and reloads the panel', async () => {
    const groupPayload = {
      group: { id: 'g1', name: null },
      members: [
        { deviceId: 'dev-1', hostname: 'a', displayName: null, osType: 'windows', osVersion: '11', agentVersion: '1', status: 'online', lastSeenAt: null },
        { deviceId: 'dev-2', hostname: 'b', displayName: null, osType: 'linux', osVersion: '22', agentVersion: '1', status: 'offline', lastSeenAt: null },
      ],
    };
    fetchWithAuthMock
      .mockResolvedValueOnce(jsonResponse(groupPayload)) // initial load
      .mockResolvedValueOnce(jsonResponse({ id: 'g1', dissolved: true, members: [] })) // PATCH
      .mockResolvedValueOnce(jsonResponse({ group: null, members: [] })); // reload

    render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
    await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('linked-profiles-unlink-self'));
    // Two devices: without this one there is no group left.
    expect(await screen.findByRole('dialog')).toHaveTextContent('the whole group is removed');
    expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('linked-profiles-unlink-confirm'));

    await waitFor(() => expect(screen.getByTestId('linked-profiles-empty')).toBeInTheDocument());
    const patchCall = fetchWithAuthMock.mock.calls[1]!;
    expect(patchCall[0]).toBe('/devices/link-groups/g1');
    expect(patchCall[1]).toMatchObject({ method: 'PATCH' });
    expect(JSON.parse((patchCall[1] as RequestInit).body as string)).toEqual({ removeDeviceIds: ['dev-1'] });
  });

  describe('remove-link confirmation (#2429)', () => {
    const groupPayload = {
      group: { id: 'g1', name: null },
      members: [
        { deviceId: 'dev-1', hostname: 'a', displayName: null, osType: 'windows', osVersion: '11', agentVersion: '1', status: 'online', lastSeenAt: null },
        { deviceId: 'dev-2', hostname: 'b', displayName: null, osType: 'linux', osVersion: '22', agentVersion: '1', status: 'offline', lastSeenAt: null },
      ],
    };

    it('does NOT dissolve the group on the first click — it asks first', async () => {
      fetchWithAuthMock.mockResolvedValue(jsonResponse(groupPayload));

      render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
      await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1); // initial load only

      fireEvent.click(screen.getByTestId('linked-profiles-dissolve'));

      // The confirm step is up and nothing has been destroyed yet.
      await waitFor(() =>
        expect(screen.getByTestId('linked-profiles-dissolve-confirm')).toBeInTheDocument(),
      );
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      expect(fetchWithAuthMock).not.toHaveBeenCalledWith(
        '/devices/link-groups/g1',
        expect.objectContaining({ method: 'DELETE' }),
      );
    });

    it('closes the dialog on a FAILED dissolve so the error toast is not hidden behind it', async () => {
      // The Toast island and the Dialog portal are both z-50 and the portal is
      // appended later, so a modal left open paints over the only failure signal
      // runAction gives the user. Leaving it open turns a failed destructive
      // action into a silent no-op.
      fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(groupPayload)); // initial load
      runActionMock.mockRejectedValueOnce(new Error('boom')); // DELETE fails

      render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
      await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('linked-profiles-dissolve'));
      fireEvent.click(await screen.findByTestId('linked-profiles-dissolve-confirm'));

      // Dialog is gone (toast is visible), the failure was handled, and the
      // group was NOT optimistically removed from the UI.
      await waitFor(() =>
        expect(screen.queryByTestId('linked-profiles-dissolve-confirm')).not.toBeInTheDocument(),
      );
      expect(handleActionError).toHaveBeenCalled();
      expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument();
    });

    it('DELETEs the group and reloads the panel once confirmed', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(jsonResponse(groupPayload)) // initial load
        .mockResolvedValueOnce(jsonResponse({ success: true })) // DELETE
        .mockResolvedValueOnce(jsonResponse({ group: null, members: [] })); // reload

      render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
      await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('linked-profiles-dissolve'));
      fireEvent.click(await screen.findByTestId('linked-profiles-dissolve-confirm'));

      await waitFor(() => expect(screen.getByTestId('linked-profiles-empty')).toBeInTheDocument());
      const deleteCall = fetchWithAuthMock.mock.calls[1]!;
      expect(deleteCall[0]).toBe('/devices/link-groups/g1');
      expect(deleteCall[1]).toMatchObject({ method: 'DELETE' });
    });
  });

  describe('vm_host groups (#2308)', () => {
    const vmPayload = {
      group: { id: 'g-vm', kind: 'vm_host', name: null },
      members: [
        { deviceId: 'dev-vm1', hostname: 'vm-web', displayName: null, osType: 'linux', osVersion: '22', agentVersion: '1', status: 'online', lastSeenAt: null, role: 'guest' },
        { deviceId: 'dev-host', hostname: 'hv-01', displayName: null, osType: 'windows', osVersion: '2022', agentVersion: '1', status: 'online', lastSeenAt: null, role: 'host' },
      ],
    };

    it('shows the vm_host heading, guest count, and a Role column with the host sorted first', async () => {
      fetchWithAuthMock.mockResolvedValue(jsonResponse(vmPayload));
      render(<DeviceLinkedProfilesTab deviceId="dev-vm1" />);
      await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());

      expect(screen.getByText('VM host + guests')).toBeInTheDocument();
      expect(screen.getByText('1 guest')).toBeInTheDocument();
      expect(memberRow('dev-host')).toHaveTextContent('Host');
      expect(memberRow('dev-vm1')).toHaveTextContent('Guest');
      // Host row sorted above the guest despite arriving second from the API.
      const rows = screen.getAllByTestId(/^linked-profiles-list-table-row-/);
      expect(rows[0]).toBe(memberRow('dev-host'));
    });

    it('renders no Role column for multiboot groups', async () => {
      fetchWithAuthMock.mockResolvedValue(
        jsonResponse({
          group: { id: 'g1', kind: 'multiboot', name: null },
          members: [
            { deviceId: 'dev-1', hostname: 'a', displayName: null, osType: 'windows', osVersion: '11', agentVersion: '1', status: 'online', lastSeenAt: null, role: null },
            { deviceId: 'dev-2', hostname: 'b', displayName: null, osType: 'linux', osVersion: '22', agentVersion: '1', status: 'offline', lastSeenAt: null, role: null },
          ],
        }),
      );
      render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
      await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());

      expect(screen.queryByRole('columnheader', { name: /Role/ })).not.toBeInTheDocument();
      expect(memberRow('dev-1')).not.toHaveTextContent(/Host|Guest/);
      expect(screen.getByText('2 profiles')).toBeInTheDocument();
    });

    it('asks before unlinking the host, and says that the whole group goes', async () => {
      fetchWithAuthMock.mockResolvedValue(jsonResponse(vmPayload));
      render(<DeviceLinkedProfilesTab deviceId="dev-host" />);
      await waitFor(() => expect(screen.getByTestId('linked-profiles-tab')).toBeInTheDocument());

      fireEvent.click(screen.getByTestId('linked-profiles-unlink-self'));
      expect(await screen.findByRole('dialog')).toHaveTextContent('This device is the host');
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
    });
  });

  // #13493: the tab can extend an existing group — a guest VM for vm_host, a
  // boot profile for multiboot — through PATCH addDeviceIds.
  describe('add a member (#13493)', () => {
    const member = (deviceId: string, role: string | null) => ({
      deviceId, hostname: deviceId, displayName: null, osType: 'linux', osVersion: '22', agentVersion: '1', status: 'online', lastSeenAt: null, role,
    });
    const listRow = (id: string, linkGroupId: string | null = null) => ({
      id, hostname: `${id}-name`, displayName: null, osType: 'linux', status: 'online', orgId: 'org-1', linkGroupId,
    });

    function mockFetch(groupPayload: unknown, deviceRows: unknown[]) {
      fetchWithAuthMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/devices?')) return jsonResponse({ data: deviceRows });
        if (url.startsWith('/devices/link-groups/')) return jsonResponse({ id: 'ok' });
        return jsonResponse(groupPayload);
      });
    }

    it('vm_host: "Add guest VM" lists only unlinked devices of the org and PATCHes addDeviceIds', async () => {
      mockFetch(
        { group: { id: 'g-vm', orgId: 'org-1', kind: 'vm_host', name: null }, members: [member('dev-host', 'host'), member('dev-vm1', 'guest')] },
        [listRow('dev-host', 'g-vm'), listRow('dev-vm1', 'g-vm'), listRow('dev-other', 'g-else'), listRow('dev-new'), listRow('dev-new2')],
      );
      render(<DeviceLinkedProfilesTab deviceId="dev-host" />);
      const add = await screen.findByTestId('linked-profiles-add');
      expect(add).toHaveTextContent('Add guest VM');

      fireEvent.click(add);
      await screen.findByTestId('linked-profiles-add-option-dev-new');
      const listCall = fetchWithAuthMock.mock.calls.find(([u]) => String(u).startsWith('/devices?'))!;
      expect(String(listCall[0])).toContain('orgId=org-1');
      // Members and devices linked elsewhere are not offered.
      expect(screen.queryByTestId('linked-profiles-add-option-dev-vm1')).toBeNull();
      expect(screen.queryByTestId('linked-profiles-add-option-dev-other')).toBeNull();
      expect(screen.getByTestId('linked-profiles-add-option-dev-new2')).toBeInTheDocument();

      expect(screen.getByTestId('linked-profiles-add-confirm')).toBeDisabled();
      fireEvent.click(screen.getByTestId('linked-profiles-add-option-dev-new').querySelector('input')!);
      fireEvent.click(screen.getByTestId('linked-profiles-add-confirm'));

      await waitFor(() => expect(runActionMock).toHaveBeenCalled());
      const patch = fetchWithAuthMock.mock.calls.find(
        ([u, init]) => u === '/devices/link-groups/g-vm' && (init as RequestInit | undefined)?.method === 'PATCH',
      )!;
      expect(JSON.parse((patch[1] as RequestInit).body as string)).toEqual({ addDeviceIds: ['dev-new'] });
      await waitFor(() => expect(screen.queryByTestId('linked-profiles-add-dialog')).toBeNull());
      // The panel reloads so the new guest shows up.
      const groupLoads = () => fetchWithAuthMock.mock.calls.filter(([u]) => u === '/devices/dev-host/link-group').length;
      await waitFor(() => expect(groupLoads()).toBe(2));
    });

    it('keeps the picker open with the selection intact when the PATCH fails, and does not reload', async () => {
      mockFetch(
        { group: { id: 'g-vm', orgId: 'org-1', kind: 'vm_host', name: null }, members: [member('dev-host', 'host'), member('dev-vm1', 'guest')] },
        [listRow('dev-new')],
      );
      runActionMock.mockRejectedValueOnce(new Error('409'));
      render(<DeviceLinkedProfilesTab deviceId="dev-host" />);
      fireEvent.click(await screen.findByTestId('linked-profiles-add'));
      const box = (await screen.findByTestId('linked-profiles-add-option-dev-new')).querySelector('input')!;
      fireEvent.click(box);
      fireEvent.click(screen.getByTestId('linked-profiles-add-confirm'));

      await waitFor(() => expect(handleActionError).toHaveBeenCalled());
      expect(screen.getByTestId('linked-profiles-add-dialog')).toBeInTheDocument();
      expect(box).toBeChecked();
      expect(fetchWithAuthMock.mock.calls.filter(([u]) => u === '/devices/dev-host/link-group')).toHaveLength(1);
    });

    it('shows a load error instead of an org-wide list when the group carries no orgId', async () => {
      mockFetch(
        { group: { id: 'g-vm', kind: 'vm_host', name: null }, members: [member('dev-host', 'host'), member('dev-vm1', 'guest')] },
        [listRow('dev-new')],
      );
      render(<DeviceLinkedProfilesTab deviceId="dev-host" />);
      fireEvent.click(await screen.findByTestId('linked-profiles-add'));
      expect(await screen.findByTestId('linked-profiles-add-error')).toBeInTheDocument();
      expect(fetchWithAuthMock.mock.calls.some(([u]) => String(u).startsWith('/devices?'))).toBe(false);
    });

    it('disables the add action when the group is already at the 10-device ceiling', async () => {
      const members = [member('dev-host', 'host'), ...Array.from({ length: 9 }, (_, i) => member(`dev-g${i}`, 'guest'))];
      mockFetch({ group: { id: 'g-vm', orgId: 'org-1', kind: 'vm_host', name: null }, members }, []);
      render(<DeviceLinkedProfilesTab deviceId="dev-host" />);
      const add = await screen.findByTestId('linked-profiles-add');
      expect(add).toBeDisabled();
      expect(add.getAttribute('title')).toContain('10');
    });

    it('multiboot: offers "Add boot profile"', async () => {
      mockFetch(
        { group: { id: 'g-mb', orgId: 'org-1', kind: 'multiboot', name: null }, members: [member('dev-1', null), member('dev-2', null)] },
        [],
      );
      render(<DeviceLinkedProfilesTab deviceId="dev-1" />);
      expect(await screen.findByTestId('linked-profiles-add')).toHaveTextContent('Add boot profile');
    });

    it('caps the selection at the room left in the group', async () => {
      const members = [member('dev-host', 'host'), ...Array.from({ length: 8 }, (_, i) => member(`dev-g${i}`, 'guest'))];
      mockFetch(
        { group: { id: 'g-vm', orgId: 'org-1', kind: 'vm_host', name: null }, members },
        [listRow('dev-new'), listRow('dev-new2')],
      );
      render(<DeviceLinkedProfilesTab deviceId="dev-host" />);
      fireEvent.click(await screen.findByTestId('linked-profiles-add'));
      const first = (await screen.findByTestId('linked-profiles-add-option-dev-new')).querySelector('input')!;
      fireEvent.click(first);
      // 9 members + 1 = the 10-device ceiling: nothing else can be picked.
      expect(screen.getByTestId('linked-profiles-add-option-dev-new2').querySelector('input')).toBeDisabled();
    });
  });
});
