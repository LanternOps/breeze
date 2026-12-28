import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The holding area on the shared list core (`device_list_v2` on). The rows come
// from GET /pre-assignment/devices only; the assign dialog is the same one.
const { fetchMock, partnerState, preview } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  partnerState: { current: { status: 'ready', partnerId: null } as { status: string; partnerId?: string | null } },
  preview: { available: true, settled: true },
}));

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../lib/preAssignmentPartner', () => ({ usePreAssignmentPartner: () => partnerState.current }));
vi.mock('../shared/OrgRequiredState', () => ({
  OrgRequiredState: ({ description }: { description?: string }) => <div data-testid="org-required-stub">{description}</div>,
}));
vi.mock('../../stores/featuresStore', () => ({ usePreAssignmentGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => 'client') }));
vi.mock('./list/useDeviceListPreview', () => ({ useDeviceListPreview: () => preview }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toastMock }));
vi.mock('./AssignParkedDeviceDialog', () => ({
  default: (props: {
    devices: Array<{ id: string }>;
    partnerId?: string | null;
    offerReattach?: boolean;
    onCompleted: () => void;
    onClose: () => void;
  }) => (
    <div data-testid="dialog-stub">
      <span data-testid="dialog-devices">{props.devices.map((d) => d.id).join(',')}</span>
      <span data-testid="dialog-partner">{props.partnerId ?? ''}</span>
      <span data-testid="dialog-reattach">{String(props.offerReattach ?? false)}</span>
      <button type="button" data-testid="dialog-complete" onClick={props.onCompleted}>complete</button>
      <button type="button" data-testid="dialog-close" onClick={props.onClose}>close</button>
    </div>
  ),
}));
vi.mock('./deployKeys/DeployKeysPanel', () => ({
  default: (props: { partnerId?: string | null }) => <div data-testid="deploy-keys-panel-stub">{props.partnerId ?? ''}</div>,
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '../../lib/dateTimeFormat';
import UnassignedDevicesPage from './UnassignedDevicesPage';

const row = (id: string, hostname: string, overrides: Record<string, unknown> = {}) => ({
  id,
  hostname,
  osType: 'windows',
  osVersion: '11',
  agentVersion: '1.0.0',
  status: 'online',
  serialNumber: `SER-${id}`,
  manufacturer: 'Dell',
  model: 'XPS',
  primaryMacAddress: '00:00:5e:00:53:01',
  parkedAt: '2026-09-27T10:00:00.000Z',
  lastSeenAt: null,
  deployKeyName: 'Spring rollout',
  ...overrides,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const list = (devices: unknown[]) => json({ devices });

const tableRow = (id: string) => screen.queryByTestId(`parked-devices-table-row-${id}`);
const tick = (id: string) => screen.getByTestId(`parked-devices-table-select-${id}`) as HTMLInputElement;
const bulkAssign = () => screen.getByTestId('parked-devices-bulk-action-assign-selected');
// jsdom draws the table and the phone cards: take the table's control.
const assign = (id: string) => within(tableRow(id)!).getByTestId(`parked-devices-inline-assign-${id}`);
const rowOrder = () =>
  Array.from(document.querySelectorAll('tbody [data-testid^="parked-devices-table-row-"]')).map((tr) =>
    tr.getAttribute('data-testid')!.replace('parked-devices-table-row-', ''));

beforeEach(() => {
  fetchMock.mockReset();
  partnerState.current = { status: 'ready', partnerId: null };
  preview.available = true;
  preview.settled = true;
  window.localStorage.clear();
  window.history.replaceState(null, '', '/devices/unassigned');
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('UnassignedDevicesPage on the shared list: which list is shown', () => {
  it('draws the shared list with the preview on, and the page table with it off', async () => {
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    const { unmount } = render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(screen.queryByTestId('parked-device-row-d1')).toBeNull();
    unmount();

    preview.available = false;
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeInTheDocument());
    expect(tableRow('d1')).toBeNull();
  });

  it('shows the page table, not the shared list, until the preview answer is known', async () => {
    preview.available = false;
    preview.settled = false;
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-device-row-d1')).toBeInTheDocument());
    expect(tableRow('d1')).toBeNull();
  });
});

describe('UnassignedDevicesPage on the shared list: rows and columns', () => {
  it('reads the holding area once and shows every column by default', async () => {
    fetchMock.mockImplementation(async () =>
      list([row('d1', 'LAPTOP-1', { lastSeenAt: '2026-09-28T09:30:00.000Z' }), row('d2', 'LAPTOP-2', { deployKeyName: null, primaryMacAddress: null })]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(fetchMock.mock.calls).toEqual([['/pre-assignment/devices']]);

    const table = screen.getByRole('table', { name: 'Unassigned devices' });
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent?.trim()).filter(Boolean)).toEqual([
      'Hostname', 'Operating system', 'Serial number', 'MAC address', 'Deploy key', 'Waiting since', 'Last seen', 'Row actions',
    ]);
    const first = tableRow('d1')!;
    for (const text of ['LAPTOP-1', 'Windows 11', 'SER-d1', '00:00:5e:00:53:01', 'Spring rollout', formatDateTime('2026-09-27T10:00:00.000Z'), formatDateTime('2026-09-28T09:30:00.000Z')]) {
      expect(first).toHaveTextContent(text);
    }
    expect(tableRow('d2')).toHaveTextContent('Never');
    expect(tableRow('d2')).toHaveTextContent('—');
  });

  it('keeps the note that the identity fields are reported by the device', async () => {
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(screen.getByTestId('parked-devices-reported-caption')).toHaveTextContent(/not verified/i);
  });

  it('keeps the order of the API until a header is clicked, then sorts by it; a date sorts by time', async () => {
    fetchMock.mockImplementation(async () => list([
      row('d1', 'HOST-10', { parkedAt: '2026-09-27T10:00:00.000Z' }),
      row('d2', 'HOST-9', { parkedAt: '2026-10-02T10:00:00.000Z' }),
      row('d3', 'HOST-1', { parkedAt: '2026-09-30T10:00:00.000Z' }),
    ]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(rowOrder()).toEqual(['d1', 'd2', 'd3']));
    const sortBy = (id: string) => fireEvent.click(within(screen.getByTestId('parked-devices-table')).getByTestId(`parked-devices-table-sort-${id}`));
    sortBy('hostname');
    expect(rowOrder()).toEqual(['d3', 'd2', 'd1']);
    sortBy('parkedAt');
    expect(rowOrder()).toEqual(['d1', 'd3', 'd2']);
    sortBy('parkedAt');
    expect(rowOrder()).toEqual(['d2', 'd3', 'd1']);
  });
});

describe('UnassignedDevicesPage on the shared list: states', () => {
  it('shows the empty state when nothing is waiting', async () => {
    fetchMock.mockImplementation(async () => list([]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-devices-empty')).toBeInTheDocument());
    expect(screen.getByTestId('parked-devices-empty')).toHaveTextContent('No devices are waiting for assignment.');
  });

  it('an empty holding area says what to do next, and leads to the keys only a person who manages them', async () => {
    fetchMock.mockImplementation(async () => json({ devices: [], access: { fullAdmin: true, technicianAccess: false } }));
    const { unmount } = render(<UnassignedDevicesPage />);
    const empty = await screen.findByTestId('parked-devices-empty');
    expect(empty).toHaveTextContent('when it enrolls with a deploy key');
    expect(within(empty).getByRole('link', { name: 'Open deploy keys' })).toHaveAttribute('href', '#deploy-keys');
    unmount();
    fetchMock.mockImplementation(async () => json({ devices: [], access: { fullAdmin: false, technicianAccess: true } }));
    render(<UnassignedDevicesPage />);
    const forTechnician = await screen.findByTestId('parked-devices-empty');
    expect(forTechnician).toHaveTextContent('A full partner administrator manages the keys.');
    expect(within(forTechnician).queryByRole('link')).toBeNull();
  });

  it('the deploy key of a device opens the keys of that name; it stays text for a technician', async () => {
    fetchMock.mockImplementation(async () => json({ devices: [row('d1', 'LAPTOP-1')], access: { fullAdmin: true, technicianAccess: false } }));
    const { unmount } = render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(within(tableRow('d1')!).getByRole('link', { name: 'Spring rollout' })).toHaveAttribute('href', '#deploy-keys&key=Spring%20rollout');
    // Claimed by the link: the router would change the address without telling the page.
    expect(fireEvent.click(within(tableRow('d1')!).getByRole('link', { name: 'Spring rollout' }))).toBe(false);
    expect(await screen.findByTestId('deploy-keys-panel-stub')).toBeInTheDocument();
    unmount();
    window.history.replaceState(null, '', '/devices/unassigned');
    fetchMock.mockImplementation(async () => json({ devices: [row('d1', 'LAPTOP-1')], access: { fullAdmin: false, technicianAccess: true } }));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(within(tableRow('d1')!).queryByRole('link', { name: 'Spring rollout' })).toBeNull();
  });

  it('keeps the dialog that assigns several devices in the address, as the one for a single device', async () => {
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    const { unmount } = render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    fireEvent.click(tick('d1'));
    fireEvent.click(tick('d2'));
    fireEvent.click(bulkAssign());
    await screen.findByTestId('dialog-stub');
    expect(window.location.hash).toContain('assign=d1,d2');
    unmount();
    render(<UnassignedDevicesPage />);
    expect(await screen.findByTestId('dialog-devices')).toHaveTextContent('d1,d2');
    fireEvent.click(screen.getByTestId('dialog-close'));
    expect(window.location.hash).not.toContain('assign=');
  });

  it.each([
    ['none of them waits', ['d9'], null, '2 of the chosen devices are no longer waiting for assignment.'],
    ['one still waits: its own dialog opens', ['d1'], 'd1', '1 of the chosen devices is no longer waiting for assignment.'],
  ])('a batch in the address whose devices were assigned meanwhile, %s', async (_name, there, opens, says) => {
    toastMock.mockClear();
    window.history.replaceState(null, '', '/devices/unassigned#assign=d1,d2');
    fetchMock.mockImplementation(async () => list(there.map((id) => row(id, id))));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ type: 'warning', message: says }));
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(window.location.hash).not.toContain('assign=');
    if (opens) expect(await screen.findByTestId('dialog-devices')).toHaveTextContent(opens);
    else expect(screen.queryByTestId('dialog-stub')).toBeNull();
  });

  it('a batch of which some still wait goes on with those, and says how many are gone', async () => {
    toastMock.mockClear();
    window.history.replaceState(null, '', '/devices/unassigned#assign=d1,d2,d3');
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1));
    expect(window.location.hash).toMatch(/assign=d1,d2$/);
    expect(screen.getByTestId('dialog-devices')).toHaveTextContent('d1,d2');
  });

  it('shows the loading state until the devices arrive', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    render(<UnassignedDevicesPage />);
    expect(await screen.findByTestId('parked-devices-state-loading')).toBeInTheDocument();
    await act(async () => answer(list([row('d1', 'LAPTOP-1')])));
    expect(tableRow('d1')).not.toBeNull();
  });

  it('shows the API error with Retry, and Retry loads the list', async () => {
    fetchMock.mockImplementationOnce(async () => json({ error: 'The holding area is busy' }, 500));
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('parked-devices-state-error')).toHaveTextContent('The holding area is busy'));
    fireEvent.click(screen.getByTestId('parked-devices-state-retry'));
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
  });

  it('draws only the permission state on a 403, and only the MFA state when MFA is what is missing', async () => {
    fetchMock.mockImplementationOnce(async () => json({ error: 'Permission denied' }, 403));
    const { unmount } = render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied')).toBeInTheDocument());
    expect(screen.queryByTestId('unassigned-devices-page')).toBeNull();
    expect(screen.queryByTestId('parked-devices')).toBeNull();
    unmount();

    fetchMock.mockImplementationOnce(async () => json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied-mfa')).toBeInTheDocument());
    expect(screen.queryByTestId('parked-devices')).toBeNull();
  });

  it('a refresh that answers 403 replaces the list with the permission state', async () => {
    fetchMock.mockImplementationOnce(async () => list([row('d1', 'LAPTOP-1')]));
    fetchMock.mockImplementationOnce(async () => json({ error: 'Permission denied' }, 403));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    fireEvent.click(screen.getByTestId('parked-devices-refresh'));
    await waitFor(() => expect(screen.getByTestId('unassigned-devices-denied')).toBeInTheDocument());
    expect(tableRow('d1')).toBeNull();
  });
});

describe('UnassignedDevicesPage on the shared list: assigning', () => {
  it('the row action names the device in the URL and opens the dialog for it; closing clears it', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/devices/unassigned#sort=hostname.desc');
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    await user.click(assign('d1'));
    expect(screen.getByTestId('dialog-devices')).toHaveTextContent(/^d1$/);
    expect(screen.getByTestId('dialog-reattach')).toHaveTextContent('true');
    // The device leads; the list's own keys stay.
    expect(window.location.hash.split('&')[0]).toBe('#d1');
    expect(window.location.hash).toContain('sort=hostname.desc');
    expect(rowOrder()).toEqual(['d2', 'd1']);
    await user.click(screen.getByTestId('dialog-close'));
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
    expect(window.location.hash).not.toContain('d1');
    expect(window.location.hash).toContain('sort=hostname.desc');
  });

  it('opens the dialog for a device named in the URL, with or without the list keys after it', async () => {
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    window.history.replaceState(null, '', '/devices/unassigned#d2');
    const { unmount } = render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('dialog-devices')).toHaveTextContent(/^d2$/));
    unmount();
    window.history.replaceState(null, '', '/devices/unassigned#d1&size=25');
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(screen.getByTestId('dialog-devices')).toHaveTextContent(/^d1$/));
  });

  it('follows the URL when it changes: back to a device opens it, list keys alone open nothing, the key tab swaps', async () => {
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    const go = (hash: string) => act(() => {
      window.history.replaceState(null, '', `/devices/unassigned${hash}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    go('#d1&sort=hostname.desc');
    await waitFor(() => expect(screen.getByTestId('dialog-devices')).toHaveTextContent(/^d1$/));
    expect(rowOrder()).toEqual(['d2', 'd1']);
    go('#sort=hostname.desc');
    await waitFor(() => expect(screen.queryByTestId('dialog-stub')).toBeNull());
    go('#deploy-keys&sort=hostname.desc');
    await waitFor(() => expect(screen.getByTestId('deploy-keys-panel-stub')).toBeInTheDocument());
  });

  it('bulk assign needs two ticked devices and passes exactly those', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () => list([row('d1', 'A'), row('d2', 'B'), row('d3', 'C')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    await user.click(tick('d1'));
    expect(bulkAssign()).toHaveAttribute('aria-disabled', 'true');
    await user.click(bulkAssign());
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
    await user.click(tick('d3'));
    expect(bulkAssign()).not.toHaveAttribute('aria-disabled');
    await user.click(bulkAssign());
    expect(screen.getByTestId('dialog-devices')).toHaveTextContent(/^d1,d3$/);
    expect(screen.getByTestId('dialog-reattach')).toHaveTextContent('false');
    // Closing without assigning keeps the ticks.
    await user.click(screen.getByTestId('dialog-close'));
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
    expect(tick('d1').checked && tick('d3').checked).toBe(true);
  });

  it('never offers a batch over 50 devices, the most the server accepts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    window.history.replaceState(null, '', '/devices/unassigned#size=100');
    fetchMock.mockImplementation(async () => list(Array.from({ length: 51 }, (_, i) => row(`d${i}`, `HOST-${i}`))));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d50')).not.toBeNull());
    expect(screen.queryByTestId('parked-devices-selection-cap')).toBeNull();
    fireEvent.click(screen.getByTestId('parked-devices-table-select-page'));
    expect(bulkAssign()).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('parked-devices-selection-cap')).toHaveTextContent('At most 50 devices');
    fireEvent.click(tick('d50'));
    expect(bulkAssign()).not.toHaveAttribute('aria-disabled');
    warn.mockRestore();
  });

  it('after a batch completes, closes the dialog, clears the ticks and loads the list again', async () => {
    const user = userEvent.setup();
    // d2 could not be assigned, so it is still waiting.
    fetchMock.mockImplementationOnce(async () => list([row('d1', 'A'), row('d2', 'B')]));
    fetchMock.mockImplementation(async () => list([row('d2', 'B')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    await user.click(screen.getByTestId('parked-devices-table-select-page'));
    await user.click(bulkAssign());
    await user.click(screen.getByTestId('dialog-complete'));
    await waitFor(() => expect(tableRow('d1')).toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('dialog-stub')).toBeNull();
    expect(tick('d2').checked).toBe(false);
    expect(screen.queryByTestId('parked-devices-bulk')).toBeNull();
  });

  it('Refresh keeps the ticks of the devices still waiting and drops the others', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementationOnce(async () => list([row('d1', 'A'), row('d2', 'B'), row('d3', 'C')]));
    fetchMock.mockImplementation(async () => list([row('d2', 'B'), row('d3', 'C')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    await user.click(screen.getByTestId('parked-devices-table-select-page'));
    await user.click(screen.getByTestId('parked-devices-refresh'));
    await waitFor(() => expect(tableRow('d1')).toBeNull());
    expect(screen.getByTestId('parked-devices-bulk-count')).toHaveTextContent('2 selected');
    await user.click(bulkAssign());
    expect(screen.getByTestId('dialog-devices')).toHaveTextContent(/^d2,d3$/);
  });
});

describe('UnassignedDevicesPage on the shared list: partner and tabs', () => {
  const PARTNER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const PARTNER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('lists and assigns for the partner of the current context', async () => {
    const user = userEvent.setup();
    partnerState.current = { status: 'ready', partnerId: PARTNER_A };
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledWith(`/pre-assignment/devices?partnerId=${PARTNER_A}`);
    await user.click(assign('d1'));
    expect(screen.getByTestId('dialog-partner')).toHaveTextContent(PARTNER_A);
  });

  it('shows no device of the previous partner after the partner changes, whichever answer comes last', async () => {
    const answers = new Map<string, (r: Response) => void>();
    fetchMock.mockImplementation((path: string) => new Promise<Response>((resolve) => { answers.set(path, resolve); }));
    const pathFor = (id: string) => `/pre-assignment/devices?partnerId=${id}`;
    partnerState.current = { status: 'ready', partnerId: PARTNER_A };
    const { rerender } = render(<UnassignedDevicesPage />);
    await act(async () => answers.get(pathFor(PARTNER_A))!(list([row('a1', 'A-HOST')])));
    fireEvent.click(tick('a1'));
    fireEvent.click(screen.getByTestId('parked-devices-refresh'));
    const lateA = answers.get(pathFor(PARTNER_A))!;

    partnerState.current = { status: 'ready', partnerId: PARTNER_B };
    rerender(<UnassignedDevicesPage />);
    expect(tableRow('a1')).toBeNull();
    expect(await screen.findByTestId('parked-devices-state-loading')).toBeInTheDocument();
    await act(async () => answers.get(pathFor(PARTNER_B))!(list([row('b1', 'B-HOST')])));
    await act(async () => lateA(list([row('a1', 'A-HOST')])));
    expect(rowOrder()).toEqual(['b1']);
    expect(screen.queryByTestId('parked-devices-bulk')).toBeNull();
  });

  it('a read still in flight when the partner goes away changes nothing', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    partnerState.current = { status: 'ready', partnerId: PARTNER_A };
    const { rerender } = render(<UnassignedDevicesPage />);
    partnerState.current = { status: 'pending' };
    rerender(<UnassignedDevicesPage />);
    await act(async () => answer(json({ error: 'Permission denied' }, 403)));
    expect(screen.queryByTestId('unassigned-devices-denied')).toBeNull();
    expect(screen.getByTestId('unassigned-devices-pending')).toBeInTheDocument();
  });

  it('asks for an organization, and sends nothing, when no partner is in context', () => {
    partnerState.current = { status: 'needsOrg' };
    render(<UnassignedDevicesPage />);
    expect(screen.getByTestId('org-required-stub')).toHaveTextContent(/belongs to one partner/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the deploy-key tab leads the URL and the list keeps its own keys there and back', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', '/devices/unassigned#sort=hostname.desc');
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1'), row('d2', 'LAPTOP-2')]));
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    await user.click(await screen.findByTestId('unassigned-tab-more'));
    await user.click(await screen.findByTestId('unassigned-tab-deploy-keys'));
    expect(window.location.hash.split('&')[0]).toBe('#deploy-keys');
    expect(screen.getByTestId('deploy-keys-panel-stub')).toBeInTheDocument();
    expect(tableRow('d1')).toBeNull();
    await user.click(await screen.findByTestId('unassigned-tab-devices'));
    expect(window.location.hash).not.toContain('deploy-keys');
    expect(rowOrder()).toEqual(['d2', 'd1']);
  });

  it('pressing the Deploy keys tab again keeps the key in the address, as the list keeps its filter', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys&key=Front%20desk');
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    render(<UnassignedDevicesPage />);
    await screen.findByTestId('deploy-keys-panel-stub');
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('unassigned-tab-more'));
    await user.click(await screen.findByTestId('unassigned-tab-deploy-keys'));
    expect(window.location.hash).toContain('#deploy-keys&key=Front%20desk');
  });

  it('a #deploy-keys link opens the key tab, also with list keys after it', async () => {
    fetchMock.mockImplementation(async () => list([row('d1', 'LAPTOP-1')]));
    for (const hash of ['#deploy-keys', '#deploy-keys&size=25']) {
      window.history.replaceState(null, '', `/devices/unassigned${hash}`);
      const { unmount } = render(<UnassignedDevicesPage />);
      await waitFor(() => expect(screen.getByTestId('deploy-keys-panel-stub')).toBeInTheDocument());
      expect(screen.queryByTestId('dialog-stub')).toBeNull();
      unmount();
    }
  });
});

describe('UnassignedDevicesPage: the devices of one deploy key', () => {
  const two = () => list([row('d1', 'LAPTOP-1', { deployKeyName: 'Front desk, new' }), row('d2', 'LAPTOP-2')]);

  it('shows only the devices of the key in the address, says so, and shows all on request', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#parkedKey=Front%20desk%2C%20new');
    fetchMock.mockImplementation(async () => two());
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d1')).not.toBeNull());
    expect(tableRow('d2')).toBeNull();
    expect(screen.getByTestId('parked-devices-of-key')).toHaveTextContent('Shows only the devices enrolled with the key “Front desk, new”.');
    fireEvent.click(tick('d1'));
    fireEvent.click(screen.getByRole('button', { name: 'Show all devices' }));
    await waitFor(() => expect(tableRow('d2')).not.toBeNull());
    expect(tick('d1').checked).toBe(false);
    expect(window.location.hash).not.toContain('parkedKey');
  });

  it('says that no device of the key waits any more, not that none waits at all', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#parkedKey=Gone');
    fetchMock.mockImplementation(async () => two());
    render(<UnassignedDevicesPage />);
    expect(await screen.findByText('No device enrolled with the key “Gone” is waiting for assignment.')).toBeInTheDocument();
    expect(screen.queryByText('No devices are waiting for assignment.')).toBeNull();
  });

  it('reads the list again for the link of the key tab, and shows a device that enrolled meanwhile', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
    fetchMock.mockImplementation(async () => list([]));
    render(<UnassignedDevicesPage />);
    await screen.findByTestId('deploy-keys-panel-stub');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    act(() => { window.location.hash = 'parkedKey=Spring%20rollout'; });
    await screen.findByTestId('parked-devices-of-key');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // Being read, not "none".
    expect(screen.queryByText(/is waiting for assignment/)).toBeNull();
    await waitFor(() => expect(document.querySelector('[data-state-loading]')).not.toBeNull());
    await act(async () => answer(list([row('d9', 'LAPTOP-9')])));
    await waitFor(() => expect(tableRow('d9')).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows no earlier, shorter list while it reads for the link', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
    fetchMock.mockImplementation(async () => two());
    render(<UnassignedDevicesPage />);
    await screen.findByTestId('deploy-keys-panel-stub');
    await act(async () => {});
    let answer!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    act(() => { window.location.hash = 'parkedKey=Spring%20rollout'; });
    await screen.findByTestId('parked-devices-of-key');
    expect(tableRow('d2')).toBeNull();
    await act(async () => answer(list([row('d2', 'LAPTOP-2'), row('d9', 'LAPTOP-9')])));
    await waitFor(() => expect(tableRow('d9')).not.toBeNull());
    expect(tableRow('d2')).not.toBeNull();
  });

  it('reads once when the page opens with a key in the address', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#parkedKey=Spring%20rollout');
    fetchMock.mockImplementation(async () => two());
    render(<UnassignedDevicesPage />);
    await waitFor(() => expect(tableRow('d2')).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('opens from the key tab, and leaves the address with a change of the tab', async () => {
    window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
    fetchMock.mockImplementation(async () => two());
    render(<UnassignedDevicesPage />);
    await screen.findByTestId('deploy-keys-panel-stub');
    act(() => { window.location.hash = 'parkedKey=Spring%20rollout'; });
    await waitFor(() => expect(tableRow('d2')).not.toBeNull());
    expect(tableRow('d1')).toBeNull();
    fireEvent.click(screen.getByTestId('unassigned-tab-more'));
    fireEvent.click(await screen.findByTestId('unassigned-tab-deploy-keys'));
    await screen.findByTestId('deploy-keys-panel-stub');
    expect(window.location.hash).not.toContain('parkedKey');
  });
});
