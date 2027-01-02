import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// Software Inventory selection and bulk (#7947 W3): the page wires the status
// filter, row selection, "all matching" and the bulk bar onto the shared list.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));
vi.mock('./DeviceDrawer', () => ({ default: () => null }));

import { encodeListFilter } from '../shared/list/useListHashState';
import SoftwareInventory from './SoftwareInventory';
import { titleRowId } from './titles/types';

const ORG_A = '11111111-2222-4333-8444-555566667777';
const ORG_B = '99999999-2222-4333-8444-555566667777';

const title = (name: string, policyStatus: string) => ({
  name,
  vendor: 'Vendor',
  deviceCount: 2,
  versions: [],
  firstSeen: null,
  lastSeen: null,
  policyStatus,
  allowedRequired: false,
});
const ROWS = [title('Zoom', 'allowed'), title('Slack', 'no_policy'), title('Teams', 'blocked')];

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function route(total = 3) {
  fetchMock.mockImplementation((url: string, init?: { body?: string }) => {
    if (url === '/software-inventory/bulk') {
      const titles = JSON.parse(init?.body ?? '{}').titles ?? [];
      return Promise.resolve(
        json({ batchId: 'b', total: titles.length, succeeded: titles.length, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [] }),
      );
    }
    if (url.startsWith('/software-inventory/query/targets')) {
      return Promise.resolve(
        json({ eligibleIds: [], eligibleCount: 3, maxTargets: 1000, overCap: false, blockReason: null, skipped: {}, deviceReportedFields: [] }),
      );
    }
    if (url.startsWith('/software-inventory')) return Promise.resolve(json({ data: ROWS, pagination: { total } }));
    return Promise.resolve(json({}));
  });
}

const idOf = (name: string) => titleRowId({ name, vendor: 'Vendor' });

async function tick(name: string) {
  const table = await screen.findByTestId('software-titles-table');
  fireEvent.click(await within(table).findByTestId(`software-titles-table-select-${idOf(name)}`));
}

describe('SoftwareInventory selection and bulk (#7947 W3)', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
    fetchMock.mockReset();
    showToastMock.mockReset();
    window.localStorage.clear();
    useOrgStore.setState({
      currentOrgId: ORG_A,
      allOrgs: false,
      organizations: [
        { id: ORG_A, name: 'Org One' },
        { id: ORG_B, name: 'Org Two' },
      ] as never,
      organizationsLoaded: true,
      error: null,
    });
    window.history.replaceState(null, '', '/software-inventory#inventory');
    route();
  });

  it('the status filter is on the toolbar', async () => {
    render(<SoftwareInventory />);
    expect(await screen.findByTestId('software-titles-status-filter')).toBeInTheDocument();
  });

  it('a user who can change nothing gets no ticks and no bulk bar', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'read' }] } as never });
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    await within(table).findByText('Zoom');
    expect(within(table).queryAllByRole('checkbox')).toEqual([]);
  });

  it('the request carries only eligible titles', async () => {
    render(<SoftwareInventory />);
    await tick('Zoom');
    await tick('Slack');
    await tick('Teams');
    const bar = await screen.findByTestId('software-titles-bulk');
    // Slack has no status to clear: the bar counts it as skipped and the request leaves it out.
    fireEvent.click(within(bar).getByTestId('software-titles-bulk-action-clear'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/software-inventory/bulk')).toBe(true));
    const call = fetchMock.mock.calls.find(([url]) => url === '/software-inventory/bulk')!;
    expect(JSON.parse(call[1].body)).toEqual({
      action: 'clear',
      titles: [
        { name: 'Zoom', vendor: 'Vendor' },
        { name: 'Teams', vendor: 'Vendor' },
      ],
    });
    expect(call[1]).toMatchObject({ orgIdOverride: ORG_A });
  });

  it('"all matching" asks the server for each action\'s count', async () => {
    // More titles match than the page shows, so the list offers "select all matching".
    route(120);
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    await within(table).findByTestId(`software-titles-table-select-${idOf('Zoom')}`);
    fireEvent.click(within(table).getByTestId('software-titles-table-select-page'));
    fireEvent.click(await screen.findByTestId('software-titles-select-all-matching'));
    await waitFor(() => {
      const actions = fetchMock.mock.calls
        .filter(([url]) => url === '/software-inventory/query/targets')
        .map(([, init]) => JSON.parse(init.body).action);
      expect(actions.sort()).toEqual(['approve', 'clear', 'deny']);
    });
  });

  it('a filter the request cannot say holds the list instead of listing every title', async () => {
    const filters = encodeListFilter({ operator: 'AND', conditions: [{ field: 'policyStatus', operator: 'equals', value: 'blocked' }] });
    window.history.replaceState(null, '', `/software#inventory&filters=${filters}`);
    render(<SoftwareInventory />);
    expect(await screen.findByTestId('software-titles-state-unreadable')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/software-inventory?'))).toBe(false);
  });

  it('a status chosen while "all matching" waits for its confirmation drops it', async () => {
    route(120);
    render(<SoftwareInventory />);
    const table = await screen.findByTestId('software-titles-table');
    await within(table).findByTestId(`software-titles-table-select-${idOf('Zoom')}`);
    fireEvent.click(within(table).getByTestId('software-titles-table-select-page'));
    fireEvent.click(await screen.findByTestId('software-titles-select-all-matching'));
    const approve = await screen.findByTestId('software-titles-bulk-action-approve');
    await waitFor(() => expect(approve).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(approve);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('software-titles-status-filter-blocked'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a switch clears the selection', async () => {
    render(<SoftwareInventory />);
    await tick('Zoom');
    expect(await screen.findByTestId('software-titles-bulk')).toBeInTheDocument();
    act(() => useOrgStore.setState({ currentOrgId: ORG_B }));
    await waitFor(() => expect(screen.queryByTestId('software-titles-bulk')).toBeNull());
  });

  it('in all organizations the bar is drawn with every action disabled', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<SoftwareInventory />);
    await tick('Zoom');
    const bar = await screen.findByTestId('software-titles-bulk');
    for (const id of ['approve', 'deny', 'clear']) {
      const button = within(bar).getByTestId(`software-titles-bulk-action-${id}`);
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toHaveAttribute('title', 'Choose an organization to change its software lists');
    }
  });

  describe('the policy editor for several titles (#15264)', () => {
    const POLICIES = [
      { id: 'p-mine', name: 'Banned apps', mode: 'blocklist', orgId: ORG_A },
      { id: 'p-wide', name: 'Everywhere', mode: 'allowlist', orgId: null },
      { id: 'p-other', name: 'Of another organization', mode: 'audit', orgId: ORG_B },
      { id: 'p-managed', name: 'Written by a configuration policy', mode: 'audit', orgId: ORG_A, managedByLinkId: 'l-1' },
    ];
    const run = async (id: string) => {
      await act(async () => { fireEvent.click(await screen.findByTestId('software-titles-bulk-more')); });
      await act(async () => { fireEvent.click(await screen.findByTestId(`software-titles-bulk-action-${id}`)); });
    };
    const titles = [{ name: 'Zoom', vendor: 'Vendor' }, { name: 'Teams', vendor: 'Vendor' }];
    const servePolicies = (answer: () => Response) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, init?: { body?: string }) =>
        url.startsWith('/software-policies') ? Promise.resolve(answer()) : base(url, init));
    };

    it('Create policy hands over every ticked title', async () => {
      const open = vi.fn();
      render(<SoftwareInventory onSwitchToPolicies={open} />);
      await tick('Zoom');
      await tick('Teams');
      await run('createPolicy');
      expect(open.mock.calls).toEqual([[{ titles, mode: 'blocklist' }]]);
    });

    it('Add to existing policy offers the policies that can take them, and hands over the chosen one', async () => {
      servePolicies(() => json({ data: POLICIES, pagination: { total: 4 } }));
      const open = vi.fn();
      render(<SoftwareInventory onSwitchToPolicies={open} />);
      await tick('Zoom');
      await tick('Teams');
      await run('addToPolicy');
      const choice = await screen.findByTestId('add-to-policy-choice-p-mine');
      expect(screen.queryByText('Of another organization')).toBeNull();
      expect(screen.queryByText('Written by a configuration policy')).toBeNull();
      // Partner-wide, and this person belongs to one organization.
      expect(screen.queryByText('Everywhere')).toBeNull();
      expect(screen.getByTestId('add-to-policy-submit')).toBeDisabled();
      fireEvent.click(choice);
      // A chosen policy that the search hides is not sent.
      fireEvent.change(screen.getByTestId('add-to-policy-search'), { target: { value: 'zzz' } });
      expect(screen.getByTestId('add-to-policy-none')).toHaveTextContent('No policy matches the search.');
      expect(screen.getByTestId('add-to-policy-submit')).toBeDisabled();
      fireEvent.change(screen.getByTestId('add-to-policy-search'), { target: { value: 'BANNED' } });
      fireEvent.click(screen.getByTestId('add-to-policy-submit'));
      expect(open.mock.calls).toEqual([[{ titles, policyId: 'p-mine' }]]);
      expect(screen.queryByTestId('add-to-policy')).toBeNull();
    });

    it('a failed read is an error with Retry, not an empty list', async () => {
      servePolicies(() => json({ error: 'x' }, 500));
      render(<SoftwareInventory onSwitchToPolicies={vi.fn()} />);
      await tick('Zoom');
      await run('addToPolicy');
      expect(await screen.findByTestId('add-to-policy-error')).toBeInTheDocument();
      expect(screen.queryByTestId('add-to-policy-none')).toBeNull();
    });
  });
});
