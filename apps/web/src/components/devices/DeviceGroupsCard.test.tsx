import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceGroupStanding, GroupAdmissionState } from '@breeze/shared';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));

import DeviceGroupsCard from './DeviceGroupsCard';
import { readAdmissionStateFromHash } from './admissions/admissionHash';
import { referencedGroupId } from './deviceGroupMenuData';
import { parseListHash } from '../shared/list/useListHashState';

const DEVICE = { id: 'device-1', orgId: 'org-1', status: 'online' as const };
const GROUP_ID = '11111111-2222-4333-8444-555555555555';

const row = (over: Partial<DeviceGroupStanding> = {}): DeviceGroupStanding => ({
  id: GROUP_ID, name: 'Kiosks', type: 'dynamic', ownerScope: 'organization', jobs: 'run', admissionState: null, ...over,
});
const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const ok = (data: DeviceGroupStanding[], siteLimited = false) => answer(200, { data, siteLimited });

type Props = Partial<Parameters<typeof DeviceGroupsCard>[0]>;
const show = (props: Props = {}) => render(<DeviceGroupsCard device={DEVICE} workingOrgId={null} {...props} />);
const rowOf = (id = GROUP_ID) => screen.findByTestId(`device-group-row-${id}`);

/** The link's hash, read as the Devices list reads it. */
async function linkOf(id = GROUP_ID) {
  const href = (await screen.findByTestId(`device-group-link-${id}`)).getAttribute('href')!;
  const [path, hash = ''] = href.split('#');
  return {
    path,
    groupId: referencedGroupId(parseListHash(`#${hash}`).filter),
    state: readAdmissionStateFromHash(`#${hash}`),
    orgId: new URLSearchParams(hash).get('orgId'),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchWithAuth.mockResolvedValue(ok([row()]));
});

describe('DeviceGroupsCard rows', () => {
  it.each<[string, Partial<DeviceGroupStanding>, string | null, string]>([
    ['runs', { jobs: 'run' }, null, 'Jobs on this group run on this device.'],
    ['admitted', { jobs: 'run', admissionState: 'admitted' }, 'Admitted', 'Jobs on this group run on this device.'],
    ['proposal', { jobs: 'not_admitted', admissionState: 'proposed' }, 'Proposal', 'Waiting for a person to review. Jobs on this group do not run on this device.'],
    ['proposed for removal', { jobs: 'run', admissionState: 'removal_proposed' }, 'Proposed for removal', 'The rule no longer matches. Jobs on this group still run on this device until a person removes it.'],
    ['dismissed', { jobs: 'not_admitted', admissionState: 'dismissed' }, 'Dismissed', 'A person dismissed it. Jobs on this group do not run on this device.'],
    ['pinned, not matched', { jobs: 'not_admitted', admissionState: 'pinned_unmatched' }, 'Pinned, not matched', 'Pinned to the group, but the rule does not match. Jobs on this group do not run on this device until a person admits it.'],
    ['refused', { jobs: 'refused' }, null, 'Jobs do not run on this group because of how it is set up.'],
    ['not told to this viewer', { ownerScope: 'partner', jobs: null }, null, 'Managed by your service provider, who decides whether its jobs run on this device.'],
    ['not admitted with no state', { jobs: 'not_admitted' }, null, 'Jobs on this group do not run on this device.'],
    // The line follows what the platform does, whatever the state says.
    ['admitted but not running', { jobs: 'not_admitted', admissionState: 'admitted' }, 'Admitted', 'Jobs on this group do not run on this device.'],
  ])('%s', async (_name, over, state, line) => {
    fetchWithAuth.mockResolvedValue(ok([row(over)]));
    show();
    const el = await rowOf();
    expect(within(el).getByTestId(`device-group-line-${GROUP_ID}`)).toHaveTextContent(new RegExp(`^${line.replaceAll('.', '\\.')}$`));
    const badge = within(el).queryByTestId(`device-group-state-${GROUP_ID}`);
    if (state) expect(badge).toHaveTextContent(new RegExp(`^${state}$`));
    else expect(badge).toBeNull();
  });

  it('names the type, and marks a partner-wide group', async () => {
    fetchWithAuth.mockResolvedValue(ok([row({ type: 'static' }), row({ id: 'g-2', name: 'Wide', ownerScope: 'partner' })]));
    show();
    expect(await rowOf()).toHaveTextContent('Static');
    expect(within(await rowOf()).queryByText('All orgs')).toBeNull();
    expect(await rowOf('g-2')).toHaveTextContent('Dynamic');
    expect(within(await rowOf('g-2')).getByText('All orgs')).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith('/devices/device-1/groups', expect.anything());
  });

  it('puts what needs a decision first, then refused groups, then the rest by name', async () => {
    const make = (id: string, over: Partial<DeviceGroupStanding>) => row({ id, name: id, ...over });
    fetchWithAuth.mockResolvedValue(ok([
      make('a-runs', {}), make('b-named', { ownerScope: 'partner', jobs: null }), make('c-dismissed', { jobs: 'not_admitted', admissionState: 'dismissed' }),
      make('d-refused', { jobs: 'refused' }), make('e-pinned', { jobs: 'not_admitted', admissionState: 'pinned_unmatched' }),
      make('g-proposal', { jobs: 'not_admitted', admissionState: 'proposed' }), make('f-proposal', { jobs: 'not_admitted', admissionState: 'proposed' }),
      make('h-removal', { admissionState: 'removal_proposed' }),
    ]));
    show();
    await rowOf('a-runs');
    expect(screen.getAllByTestId(/^device-group-link-/).map((el) => el.textContent)).toEqual([
      'h-removal', 'f-proposal', 'g-proposal', 'e-pinned', 'd-refused', 'a-runs', 'b-named', 'c-dismissed',
    ]);
  });

  it('shows ten rows, then all of them', async () => {
    fetchWithAuth.mockResolvedValue(ok(Array.from({ length: 12 }, (_, i) => row({ id: `g-${i}`, name: `Group ${String(i).padStart(2, '0')}` }))));
    show();
    await rowOf('g-0');
    expect(screen.getAllByTestId(/^device-group-row-/)).toHaveLength(10);
    const more = screen.getByTestId('device-groups-show-all');
    expect(more).toHaveTextContent('Show all 12');
    fireEvent.click(more);
    expect(screen.getAllByTestId(/^device-group-row-/)).toHaveLength(12);
    // The button is gone; the keyboard goes on from the first row it added.
    expect(screen.queryByTestId('device-groups-show-all')).toBeNull();
    expect(screen.getByTestId('device-group-link-g-10')).toHaveFocus();
  });

  it('offers no "Show all" for ten rows', async () => {
    fetchWithAuth.mockResolvedValue(ok(Array.from({ length: 10 }, (_, i) => row({ id: `g-${i}` }))));
    show();
    await rowOf('g-0');
    expect(screen.queryByTestId('device-groups-show-all')).toBeNull();
  });
});

describe('DeviceGroupsCard links', () => {
  it('opens the group on the Devices list, and leaves the organization switcher alone', async () => {
    show();
    expect(await linkOf()).toEqual({ path: '/devices', groupId: GROUP_ID, state: null, orgId: null });
  });

  it.each<GroupAdmissionState>(['admitted', 'proposed', 'removal_proposed', 'dismissed', 'pinned_unmatched'])('opens the review list at %s', async (state) => {
    fetchWithAuth.mockResolvedValue(ok([row({ jobs: 'not_admitted', admissionState: state })]));
    show({ workingOrgId: 'org-1' });
    expect(await linkOf()).toEqual({ path: '/devices', groupId: GROUP_ID, state, orgId: null });
  });

  it('switches to the device\'s organization for its group when the viewer works in another one', async () => {
    fetchWithAuth.mockResolvedValue(ok([row({ admissionState: 'admitted' }), row({ id: 'g-wide', name: 'Wide', ownerScope: 'partner' })]));
    show({ workingOrgId: 'org-9' });
    expect(await linkOf()).toEqual({ path: '/devices', groupId: GROUP_ID, state: 'admitted', orgId: 'org-1' });
    expect((await linkOf('g-wide')).orgId).toBeNull();
  });

  it('says how to review a partner-wide group, only while one organization is selected', async () => {
    const wide = row({ ownerScope: 'partner', admissionState: 'removal_proposed' });
    fetchWithAuth.mockResolvedValue(ok([wide, row({ id: 'g-own', admissionState: 'admitted' }), row({ id: 'g-named', ownerScope: 'partner', jobs: null })]));
    const note = `device-group-all-orgs-${GROUP_ID}`;
    const { unmount } = show({ workingOrgId: 'org-1' });
    expect(await screen.findByTestId(note)).toHaveTextContent(/^Open the group, then select All organizations to review it$/);
    expect(screen.getAllByTestId(/^device-group-all-orgs-/)).toHaveLength(1);
    unmount();
    show({ workingOrgId: null });
    await rowOf();
    expect(screen.queryByTestId(note)).toBeNull();
  });
});

describe('DeviceGroupsCard states', () => {
  it('shows a skeleton while loading', async () => {
    let settle!: (res: Response) => void;
    fetchWithAuth.mockReturnValue(new Promise<Response>((resolve) => { settle = resolve; }));
    show();
    expect(await screen.findByTestId('device-groups-loading')).toHaveAttribute('role', 'status');
    expect(screen.queryByTestId('device-groups-empty')).toBeNull();
    await act(async () => settle(ok([])));
    expect(screen.queryByTestId('device-groups-loading')).toBeNull();
  });

  it('empty: claims nothing about the device, and links to Device groups', async () => {
    fetchWithAuth.mockResolvedValue(ok([]));
    show();
    const empty = await screen.findByTestId('device-groups-empty');
    expect(empty).toHaveTextContent('No device groups to show');
    expect(within(empty).getByTestId('device-groups-open-page')).toHaveAttribute('href', '/devices/groups');
    expect(screen.queryByTestId('device-groups-site-limited')).toBeNull();
  });

  it('a viewer limited to sites is told so, with and without groups', async () => {
    for (const rows of [[], [row()]]) {
      fetchWithAuth.mockResolvedValue(ok(rows, true));
      const { unmount } = show();
      expect(await screen.findByTestId('device-groups-site-limited')).toHaveTextContent('Only groups for your sites are shown.');
      unmount();
    }
  });

  it.each<[string, () => void]>([
    ['a server error', () => fetchWithAuth.mockResolvedValueOnce(answer(500, { error: 'boom' }))],
    ['a route the server does not have', () => fetchWithAuth.mockResolvedValueOnce(answer(404, {}))],
    ['a network failure', () => fetchWithAuth.mockRejectedValueOnce(new Error('offline'))],
    ['an answer of another shape', () => fetchWithAuth.mockResolvedValueOnce(answer(200, { groups: [] }))],
  ])('%s: an error with Retry, never the empty text', async (_name, fail) => {
    fail();
    show();
    expect(await screen.findByTestId('device-groups-error')).toHaveTextContent('The device groups could not be loaded');
    expect(screen.queryByTestId('device-groups-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('device-groups-retry'));
    expect(await rowOf()).toBeInTheDocument();
    expect(screen.queryByTestId('device-groups-error')).toBeNull();
  });

  it('no permission: says so, with no Retry', async () => {
    fetchWithAuth.mockResolvedValue(answer(403, { error: 'Permission denied' }));
    show();
    expect(await screen.findByTestId('device-groups-forbidden')).toBeInTheDocument();
    expect(screen.queryByTestId('device-groups-retry')).toBeNull();
    expect(screen.queryByTestId('device-groups-empty')).toBeNull();
  });

  it('a removed device: draws nothing and asks nothing', () => {
    const { container } = show({ device: { ...DEVICE, status: 'decommissioned' } });
    expect(container).toBeEmptyDOMElement();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('a late answer for the previous device is dropped', async () => {
    let late!: (res: Response) => void;
    fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => { late = resolve; }))
      .mockResolvedValueOnce(ok([row({ id: 'g-second', name: 'Second' })]));
    const { rerender } = show();
    rerender(<DeviceGroupsCard device={{ ...DEVICE, id: 'device-2' }} workingOrgId={null} />);
    await rowOf('g-second');
    await act(async () => late(ok([row({ id: 'g-first', name: 'First' })])));
    await waitFor(() => expect(screen.queryByTestId('device-group-row-g-first')).toBeNull());
    expect(screen.getByTestId('device-group-row-g-second')).toBeInTheDocument();
  });
});

it('ends as a failure when the read never answers, and reads again on Retry', async () => {
  vi.useFakeTimers();
  try {
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    show();
    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(screen.queryByRole('button', { name: /retry|try again/i })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
