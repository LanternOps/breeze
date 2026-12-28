import { render, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import TicketFilterBar from './TicketFilterBar';
import TicketDeviceFilter from './TicketDeviceFilter';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

const DEVICE = '55555555-2222-4333-8444-555566667777';
const noop = () => {};
const bar = (orgId?: string) => (
  <TicketFilterBar
    state={{
      filter: { operator: 'AND', conditions: [{ field: 'device', operator: 'equals', value: DEVICE }] },
      setFilter: noop, search: '', setSearch: noop, clearFilters: noop, unreadable: false, unreadableFilter: null,
    } as never}
    supports={() => ({ ok: true })}
    tab="open" categories={[]} assignees={null} tickets={[]} config={null}
    sort="triage" onSort={noop} showMerged={false} onShowMerged={noop} orgId={orgId}
  />
);
const picker = (orgId?: string) => <TicketDeviceFilter value={DEVICE} onChange={noop} orgId={orgId} />;
const reads = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/devices/options?'));

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ data: [], page: { hasMore: false, nextCursor: null, total: 0, limit: 1 } })));
});

it.each([['the bar', bar], ['the device list', picker]])('%s reads the devices of the organization it is given', async (_what, draw) => {
  render(draw('org-7'));
  await waitFor(() => expect(reads()).toHaveLength(1));
  expect(new URLSearchParams(String(reads()[0]![0]).split('?')[1]).get('orgId')).toBe('org-7');
});

it.each([['the bar', bar], ['the device list', picker]])('%s without one leaves the organization to the header, as on the Tickets page', async (_what, draw) => {
  render(draw());
  await waitFor(() => expect(reads()).toHaveLength(1));
  expect(String(reads()[0]![0])).not.toContain('orgId');
});
