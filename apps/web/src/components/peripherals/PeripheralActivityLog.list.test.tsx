// The peripheral events as the shared list: pages of the server, filter and search in the address, no order to choose.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth }));
vi.mock('../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import PeripheralActivityLog from './PeripheralActivityLog';

const event = (id: string, over = {}) => ({
  id, orgId: 'org-1', eventType: 'blocked', peripheralType: 'usb', vendor: `Vendor ${id}`, product: 'Stick', serialNumber: 'SN-7',
  deviceId: '44444444-4444-4444-8444-444444444444', deviceName: 'WS-1', policyId: 'p1', policyName: 'Block sticks', occurredAt: '2026-03-01T12:00:00.000Z', ...over,
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let activity: (url: URL) => Response | Promise<Response>;
const asked = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/peripherals/activity')).map(([url]) => new URL(String(url), 'http://x').searchParams);
const last = () => Object.fromEntries(asked().at(-1)!);
const vendors = () => screen.queryAllByTestId(/^peripheral-activity-table-row-/).map((tr) => within(tr).getByText(/^Vendor /).textContent);
const scope = (orgId: string | null) => useOrgStore.setState({
  currentOrgId: orgId, allOrgs: orgId === null, organizationsLoaded: true, error: null, organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }],
} as never);
const openAt = (hash: string) => {
  window.history.replaceState(null, '', `/peripherals${hash}`);
  return render(<PeripheralActivityLog />);
};
const openForm = async () => {
  fireEvent.click(screen.getAllByRole('button', { name: 'Allow Stick' })[0]!);
  return screen.findByTestId('peripheral-policy-form');
};
const addFilter = async (name: string) => {
  fireEvent.click(screen.getByTestId('peripheral-activity-filter-add'));
  fireEvent.click(within(await screen.findByTestId('peripheral-activity-filter-fields')).getByRole('button', { name }));
};

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  scope('org-1');
  activity = ({ searchParams }) => reply({ data: [event(searchParams.get('offset') === '0' ? 'A' : 'B')], pagination: { total: 120 } });
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    const parsed = new URL(url, 'http://x');
    if (parsed.pathname === '/peripherals/activity') return activity(parsed);
    if (parsed.pathname.endsWith('/effective')) return reply({ data: [{ id: 'p1', name: 'Block sticks', source: 'organization', deviceClass: 'storage', action: 'block', targetType: 'site', priority: 100 }] });
    if (parsed.pathname === '/peripherals/policies/p1') {
      return reply({ data: { id: 'p1', orgId: 'org-1', name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true, exceptions: [], targetType: 'organization', targetIds: {} } });
    }
    return reply({ data: [] });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the list of peripheral events', () => {
  it('says how many of how many are shown, and reads the next page from the server', async () => {
    openAt('#activity');
    expect(await screen.findByTestId('peripheral-activity-pager-range')).toHaveTextContent('1–50 of 120');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(vendors()).toEqual(['Vendor B']));
    expect(last()).toEqual({ limit: '50', offset: '50' });
    expect(window.location.hash).toContain('page=2');
  });

  it('opens the page that the address names', async () => {
    openAt('#activity&page=2');
    await waitFor(() => expect(vendors()).toEqual(['Vendor B']));
    expect(asked()).toHaveLength(1);
  });

  it('offers no order, and says why', async () => {
    openAt('#activity');
    await waitFor(() => expect(vendors()).toEqual(['Vendor A']));
    expect(screen.queryByTestId(/^peripheral-activity-table-sort-(?!disabled)/)).toBeNull();
    expect(screen.getAllByText(/newest events come first/).length).toBeGreaterThan(0);
  });

  it('a filter asks the server, starts at page 1 and stays in the address', async () => {
    openAt('#activity&page=2');
    await waitFor(() => expect(vendors()).toEqual(['Vendor B']));
    await addFilter('Event type');
    await waitFor(() => expect(last()).toEqual({ eventType: 'connected', limit: '50', offset: '0' }));
    expect(window.location.hash).toContain('filters=');
    expect(window.location.hash).not.toContain('page=');
  });

  it('the search asks for the whole name of a vendor, and its box says so', async () => {
    openAt('#activity');
    await waitFor(() => expect(vendors()).toEqual(['Vendor A']));
    fireEvent.change(screen.getByPlaceholderText('Vendor (whole name)'), { target: { value: 'Acme' } });
    await waitFor(() => expect(last()).toEqual({ vendor: 'Acme', limit: '50', offset: '0' }));
    expect(window.location.hash).toContain('q=Acme');
  });

  it('holds on a filter that the server cannot answer, instead of leaving it out', async () => {
    const twice = { operator: 'AND', conditions: [{ field: 'eventType', operator: 'equals', value: 'blocked' }, { field: 'eventType', operator: 'equals', value: 'connected' }] } as const;
    const { encodeListFilter } = await import('../shared/list');
    openAt(`#activity&filters=${encodeListFilter(twice as never)}`);
    expect(await screen.findByTestId('peripheral-activity-state-unreadable')).toBeInTheDocument();
    expect(asked()).toEqual([]);
  });

  it('keeps the rows, the page and an open form when the list is refreshed', async () => {
    openAt('#activity&page=2');
    await waitFor(() => expect(vendors()).toEqual(['Vendor B']));
    await openForm();
    activity = () => reply({ data: [event('C')], pagination: { total: 121 } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(vendors()).toEqual(['Vendor C']));
    expect(screen.getByTestId('peripheral-policy-form')).toBeInTheDocument();
    expect(last().offset).toBe('50');
    expect(screen.getByTestId('peripheral-activity-pager-range')).toHaveTextContent('51–100 of 121');
  });

  it('drops the rows, the form and a late answer of the organization before', async () => {
    let late!: (response: Response) => void;
    openAt('#activity');
    await waitFor(() => expect(vendors()).toEqual(['Vendor A']));
    await openForm();
    activity = () => new Promise<Response>((resolve) => { late = resolve; });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(asked()).toHaveLength(2));
    activity = () => reply({ data: [event('Z', { orgId: 'org-2' })], pagination: { total: 1 } });
    act(() => scope('org-2'));
    expect(vendors()).toEqual([]);
    expect(screen.queryByTestId('peripheral-policy-form')).toBeNull();
    await waitFor(() => expect(vendors()).toEqual(['Vendor Z']));
    await act(async () => late(reply({ data: [event('A')], pagination: { total: 1 } })));
    expect(vendors()).toEqual(['Vendor Z']);
  });

  it('keeps the way back to page 1 when a linked page cannot be read', async () => {
    activity = ({ searchParams }) => (searchParams.get('offset') === '0' ? reply({ data: [event('A')], pagination: { total: 1 } }) : reply({ error: 'No' }, 500));
    openAt('#activity&page=3');
    await screen.findByTestId('peripheral-activity-error');
    fireEvent.click(screen.getByRole('button', { name: 'First page' }));
    await waitFor(() => expect(vendors()).toEqual(['Vendor A']));
  });

  it.each(['Retry', 'Refresh'])('%s after a failed page reads that page again', async (name) => {
    const works = activity;
    activity = () => reply({ error: 'No' }, 500);
    openAt('#activity&page=2');
    await screen.findByTestId('peripheral-activity-error');
    activity = works;
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(vendors()).toEqual(['Vendor B']));
    expect(asked().map((query) => query.get('offset'))).toEqual(['50', '50']);
    expect(window.location.hash).toContain('page=2');
  });

  it('says what failed when an empty list cannot be refreshed', async () => {
    activity = () => reply({ data: [], pagination: { total: 0 } });
    openAt('#activity');
    await screen.findByTestId('peripheral-activity-none');
    activity = () => reply({ error: 'No' }, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('peripheral-activity-error')).toHaveTextContent('Failed to fetch activity');
  });

  it('has one pager when a link to a later page fails, before anything was counted', async () => {
    activity = () => reply({ error: 'No' }, 500);
    openAt('#activity&page=2');
    await screen.findByTestId('peripheral-activity-error');
    expect(screen.getAllByRole('button', { name: 'Previous page' })).toHaveLength(1);
  });

  it('has one pager, and rows that can be used, on the way back from a failed page', async () => {
    const works = activity;
    openAt('#activity');
    await waitFor(() => expect(vendors()).toEqual(['Vendor A']));
    activity = () => reply({ error: 'No' }, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByTestId('peripheral-activity-error');
    expect(screen.getAllByRole('button', { name: 'Previous page' })).toHaveLength(1);
    let answer!: () => void;
    activity = (url) => new Promise<Response>((resolve) => { answer = () => resolve(works(url) as Response); });
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(asked()).toHaveLength(3));
    expect(screen.queryByTestId('peripheral-activity-failed-pager-prev')).toBeNull();
    if (vendors().length > 0) await openForm();
    await act(async () => answer());
    await waitFor(() => expect(vendors()).toEqual(['Vendor A']));
  });
});
