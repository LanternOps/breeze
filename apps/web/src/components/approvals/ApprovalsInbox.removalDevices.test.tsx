import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';
import fixture from '../../lib/__fixtures__/wispTrust/approval-wisp-promotion.json';

// #14795: an assistant removal approval (manage_software_inventory remove) lists the devices it is pinned to,
// by name, from the server's `targetDeviceList` (named under the reader's access; the rest only counted).

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: true, loaded: true }),
}));
const h = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !h.denied.has(`${r}:${a}`) }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload), clone() { return this; } }) as unknown as Response;

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const deviceId = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
const devices = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: deviceId(i + 1),
  // Odd devices have a display name; even ones fall back to their hostname.
  displayName: i % 2 === 0 ? `Front desk ${String(i + 1).padStart(2, '0')}` : null,
  hostname: `host-${String(i + 1).padStart(2, '0')}`,
}));

const base = fixture.body.approvals[0]!;
const removal = (id: string, list: Record<string, unknown> | null) => ({
  ...base,
  id,
  actionLabel: 'Manage software inventory: remove',
  actionToolName: 'manage_software_inventory',
  action: 'remove',
  actionArguments: { action: 'remove', softwareName: 'Zoom', deviceIds: [deviceId(1)] },
  riskSummary: 'Uninstalls "Zoom" from the 12 listed devices, and from no other device. An uninstall cannot be undone.',
  orgName: 'Acme Dental',
  targetDeviceList: list,
});
let rows: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  h.denied.clear();
  rows = [];
  fetchMock.mockImplementation((async (url: string) => {
    if (String(url).startsWith('/ai/agents/graduation')) return response({ error: 'not_found' }, false, 404);
    if (String(url).startsWith('/approvals/pending/count')) return response({ count: rows.length });
    return response({ ...fixture.body, approvals: rows });
  }) as unknown as typeof fetchWithAuth);
});

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ApprovalsInbox: the devices of an assistant removal (#14795)', () => {
  it('names one device with its organization', async () => {
    rows = [removal('r1', { orgName: 'Acme Dental', devices: devices(1), total: 1, notViewable: 0, notFound: 0 })];
    render(<ApprovalsInbox />);
    const list = await screen.findByTestId('approval-device-list-r1');
    expect(list).toHaveTextContent('1 device in Acme Dental');
    expect(list).toHaveTextContent('Front desk 01');
    expect(within(list).queryByRole('button')).toBeNull();
  });

  it('shows 10 of 12 names with "and 2 more", and Show all reveals the rest', async () => {
    rows = [removal('r1', { orgName: 'Acme Dental', devices: devices(12), total: 12, notViewable: 0, notFound: 0 })];
    render(<ApprovalsInbox />);
    const list = await screen.findByTestId('approval-device-list-r1');
    expect(list).toHaveTextContent('12 devices in Acme Dental');
    expect(list).toHaveTextContent('Front desk 01');
    expect(list).toHaveTextContent('host-10');
    expect(list).not.toHaveTextContent('Front desk 11');
    expect(list).not.toHaveTextContent('host-12');
    expect(list).toHaveTextContent('and 2 more');
    expect(list.textContent).not.toMatch(UUID_IN_TEXT);

    fireEvent.click(within(list).getByRole('button', { name: 'Show all' }));
    expect(list).toHaveTextContent('Front desk 11');
    expect(list).toHaveTextContent('host-12');
    expect(list).not.toHaveTextContent('and 2 more');
    fireEvent.click(within(list).getByRole('button', { name: 'Show fewer' }));
    expect(list).not.toHaveTextContent('host-12');
  });

  it('counts, never names, devices the reader cannot view, and counts devices no longer in the organization', async () => {
    rows = [removal('r1', { orgName: 'Acme Dental', devices: devices(2), total: 5, notViewable: 2, notFound: 1 })];
    render(<ApprovalsInbox />);
    const list = await screen.findByTestId('approval-device-list-r1');
    expect(list).toHaveTextContent('5 devices in Acme Dental');
    expect(list).toHaveTextContent('Front desk 01');
    expect(list).toHaveTextContent('host-02');
    expect(list).toHaveTextContent('and 2 devices you cannot view');
    expect(list).toHaveTextContent('1 device is no longer in this organization');
  });

  it('each name opens its device, also those that Show all adds, and stays whole', async () => {
    rows = [removal('r1', { orgName: 'Acme Dental', devices: devices(12), total: 12, notViewable: 0, notFound: 0 })];
    render(<ApprovalsInbox />);
    const list = await screen.findByTestId('approval-device-list-r1');
    expect(within(list).getAllByRole('link')).toHaveLength(10);
    fireEvent.click(within(list).getByRole('button', { name: 'Show all' }));
    expect(within(list).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]))
      .toEqual(devices(12).map((d) => [d.displayName ?? d.hostname, `/devices/${d.id}`]));
    expect(within(list).getByRole('link', { name: 'host-12' })).toHaveClass('[&>span]:whitespace-normal');
    expect(list).toHaveTextContent('Front desk 01, host-02, Front desk 03');
  });

  it('names the devices as text for a person who may not open them', async () => {
    h.denied.add('devices:read');
    rows = [removal('r1', { orgName: 'Acme Dental', devices: devices(2), total: 2, notViewable: 0, notFound: 0 })];
    render(<ApprovalsInbox />);
    const list = await screen.findByTestId('approval-device-list-r1');
    expect(list).toHaveTextContent('Front desk 01, host-02');
    expect(within(list).queryByRole('link')).toBeNull();
  });

  it('shows no list for a row without one (another tool, or an older API)', async () => {
    rows = [removal('r1', null)];
    render(<ApprovalsInbox />);
    expect(await screen.findByTestId('approval-approve-r1')).toBeInTheDocument();
    expect(screen.queryByTestId('approval-device-list-r1')).toBeNull();
  });
});
