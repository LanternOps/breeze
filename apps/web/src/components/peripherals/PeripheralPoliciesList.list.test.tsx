// The peripheral policies as the shared list: sort, search, pages, a cut answer, the switch and the address.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth }));
vi.mock('../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { arriveAt, historySettled, onPhone } from '../shared/historyTestKit';
import PeripheralPoliciesList from './PeripheralPoliciesList';

const idOf = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const policy = (n: number, name: string, over = {}) => ({
  id: idOf(n), orgId: 'org-1', name, deviceClass: 'storage', action: 'block', isActive: true, exceptions: [], targetType: 'organization', targetIds: {},
  createdAt: `2026-03-0${n}T12:00:00.000Z`, ...over,
});
const reply = (body: unknown) => new Response(JSON.stringify(body));
let rows: Array<ReturnType<typeof policy>>;
let total: number | undefined;
const asked = () => fetchWithAuth.mock.calls.filter(([url, init]) => String(url).startsWith('/peripherals/policies?') && !init?.method).map(([url]) => String(url));
const names = () => screen.queryAllByTestId(/^peripheral-policies-table-row-/).map((tr) => within(tr).getAllByRole('link')[0]!.textContent);
const scope = (orgId: string | null) => useOrgStore.setState({
  currentOrgId: orgId, allOrgs: orgId === null, organizationsLoaded: true, error: null, organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }],
} as never);

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/peripherals#policies');
  useAuthStore.setState({ user: { id: 'u1', canManagePartnerWide: true, permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  scope('org-1');
  rows = [policy(3, 'Sticks'), policy(1, 'Headsets', { deviceClass: 'bluetooth', action: 'alert' }), policy(2, 'Docks', { deviceClass: 'thunderbolt', isActive: false })];
  total = undefined;
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method) return reply({ data: {} });
    const { pathname } = new URL(url, 'http://x');
    if (pathname === '/peripherals/policies') return reply({ data: rows, pagination: { total: total ?? rows.length } });
    return reply({ data: [] });
  });
});

describe('the list of peripheral policies', () => {
  it('starts in the order of the server and sorts all policies by a header', async () => {
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toEqual(['Sticks', 'Headsets', 'Docks']));
    fireEvent.click(screen.getByTestId('peripheral-policies-table-sort-created'));
    expect(names()).toEqual(['Headsets', 'Docks', 'Sticks']);
    expect(window.location.hash).toContain('policies.sort=created.asc');
  });

  it('the search finds a policy by its name without another read', async () => {
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.change(screen.getByPlaceholderText('Search policies by name'), { target: { value: 'dOc' } });
    await waitFor(() => expect(names()).toEqual(['Docks']));
    expect(asked()).toHaveLength(1);
    expect(screen.queryByTestId('peripheral-policies-cut')).toBeNull();
  });

  it('a filter asks the server and stays in the address', async () => {
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getByTestId('peripheral-policies-filter-add'));
    fireEvent.click(within(await screen.findByTestId('peripheral-policies-filter-fields')).getByRole('button', { name: 'Device class' }));
    await waitFor(() => expect(asked().at(-1)).toBe('/peripherals/policies?deviceClass=storage&limit=500'));
    expect(window.location.hash).toContain('policies.filters=');
  });

  it('shows 50 policies on a page', async () => {
    rows = Array.from({ length: 60 }, (_, n) => policy(1, `Policy ${n}`, { id: idOf(n) }));
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(50));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(names()).toHaveLength(10);
  });

  it('marks the policy that is open', async () => {
    window.history.replaceState(null, '', `/peripherals#policies&policy=${idOf(1)}`);
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(screen.getAllByRole('link', { name: 'Headsets' })[0]).toHaveAttribute('aria-current', 'true');
    expect(screen.getAllByRole('link', { name: 'Docks' })[0]).not.toHaveAttribute('aria-current');
  });
});

describe('an answer that does not hold all policies', () => {
  beforeEach(() => { total = 640; });

  it('says so above the list, and that the search looks only at these', async () => {
    render(<PeripheralPoliciesList />);
    const notice = await screen.findByTestId('peripheral-policies-cut');
    expect(notice).toHaveTextContent('Showing the first 3 of 640 policies. The filters look at all of them, the search only at these.');
    expect(notice.compareDocumentPosition(screen.getByTestId('peripheral-policies-table')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByPlaceholderText('Search the policies shown here')).toBeInTheDocument();
  });

  it('offers no order of a part, also not one from a link', async () => {
    window.history.replaceState(null, '', '/peripherals#policies&policies.sort=name.asc');
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toEqual(['Sticks', 'Headsets', 'Docks']));
    expect(screen.queryByTestId('peripheral-policies-table-sort-name')).toBeNull();
    expect(screen.getAllByText('The list does not hold all policies, so it cannot be sorted.').length).toBeGreaterThan(0);
  });
});

describe('switching a policy off', () => {
  it('keeps the order and the search, and the row shows the new state', async () => {
    window.history.replaceState(null, '', '/peripherals#policies&policies.sort=name.desc&policies.q=s');
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toEqual(['Sticks', 'Headsets', 'Docks']));
    fireEvent.click(screen.getAllByTestId(`peripheral-policies-inline-switch-${idOf(3)}`)[0]!);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Switch off “Sticks”?');
    rows = rows.map((row) => (row.name === 'Sticks' ? { ...row, isActive: false } : row));
    fireEvent.click(screen.getByTestId('peripheral-policy-switch-confirm'));
    await waitFor(() => expect(screen.getAllByTestId(`peripheral-policies-inline-switch-${idOf(3)}`)[0]!).toHaveAccessibleName('Switch on Sticks'));
    expect(names()).toEqual(['Sticks', 'Headsets', 'Docks']);
    expect(window.location.hash).toContain('policies.sort=name.desc');
  });
});

describe('a policy that is opened from the list', () => {
  it('leaves the search and the order chosen beside it as they are when it is closed', async () => {
    const detail = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (
      url === `/peripherals/policies/${idOf(1)}` ? reply({ data: rows[1] }) : detail(url, init)));
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getAllByRole('link', { name: 'Headsets' })[0]!);
    const form = await screen.findByTestId('peripheral-policy-form');
    fireEvent.change(screen.getByPlaceholderText('Search policies by name'), { target: { value: 's' } });
    fireEvent.click(screen.getByTestId('peripheral-policies-table-sort-created'));
    fireEvent.click(within(form).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('peripheral-policy-form')).toBeNull());
    await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    expect(screen.getByPlaceholderText('Search policies by name')).toHaveValue('s');
    expect(window.location.hash).toContain('policies.q=s');
    expect(window.location.hash).toContain('policies.sort=created.asc');
    expect(window.location.hash).not.toContain('policy=');
    expect(names()).toEqual(['Headsets', 'Docks', 'Sticks']);
  });
});

describe('another organization', () => {
  it('asks nothing about a policy of the former one whose stored copy comes late', async () => {
    let late!: (response: Response) => void;
    const others = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (
      url === `/peripherals/policies/${idOf(2)}` ? new Promise<Response>((resolve) => { late = resolve; }) : others(url, init)));
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getAllByTestId(`peripheral-policies-inline-switch-${idOf(2)}`)[0]!);
    await waitFor(() => expect(late).toBeDefined());
    act(() => scope('org-2'));
    await act(async () => late(reply({ data: rows[2] })));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves nothing of the former one: no row, no question, no late answer', async () => {
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getAllByTestId(`peripheral-policies-inline-switch-${idOf(3)}`)[0]!);
    await screen.findByRole('dialog');
    let late = (_: Response) => {};
    fetchWithAuth.mockImplementationOnce(() => new Promise<Response>((resolve) => { late = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', hidden: true }));
    rows = [policy(4, 'Theirs', { orgId: 'org-2' })];
    act(() => scope('org-2'));
    expect(names()).not.toContain('Sticks');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(names()).toEqual(['Theirs']));
    await act(async () => late(reply({ data: [policy(3, 'Sticks')] })));
    expect(names()).toEqual(['Theirs']);
  });
});

describe('the question before a policy is switched', () => {
  const ask = async (name: string) => {
    render(<PeripheralPoliciesList />);
    fireEvent.click((await screen.findAllByRole('button', { name }))[0]!);
    return screen.findByRole('dialog');
  };
  beforeEach(() => { rows = [policy(1, 'Sticks', { orgId: 'org-2' }), policy(2, 'Docks', { orgId: null })]; });

  it('names the customer with all organizations in view', async () => {
    scope(null);
    expect(await ask('Switch off Sticks')).toHaveAccessibleDescription(/Organization: Contoso$/);
  });

  it('says once that a policy is for every organization', async () => {
    scope(null);
    expect(await ask('Switch off Docks')).not.toHaveAccessibleDescription(/Organization:/);
  });

  it('stays as it is with one organization', async () => {
    scope('org-2');
    expect(await ask('Switch off Sticks')).not.toHaveAccessibleDescription(/Organization:/);
  });
});

// The drawer covers the page, and its entry is that of the list: one step, not two.
describe('on a phone', () => {
  let wide: () => void;
  beforeEach(() => {
    wide = onPhone();
    arriveAt('/peripherals#policies');
  });
  afterEach(() => wide());

  it.each([
    ['the close button', () => { fireEvent.click(within(screen.getByTestId('peripheral-policy-form')).getByRole('button', { name: /close/i })); }],
    ['Escape', () => { fireEvent.keyDown(screen.getByTestId('peripheral-policy-form'), { key: 'Escape' }); }],
    ['Back', () => { window.history.back(); }],
  ])('%s closes it and ends on the list; the next Back leaves the page', async (_name, leave) => {
    render(<PeripheralPoliciesList />);
    await waitFor(() => expect(names()).toHaveLength(3));
    fireEvent.click(screen.getAllByRole('link', { name: 'Headsets' })[0]!);
    await screen.findByTestId('peripheral-policy-form');
    await historySettled();
    leave();
    await historySettled();
    expect(screen.queryByTestId('peripheral-policy-form')).toBeNull();
    expect(window.location.href).toContain('/peripherals#policies');
    window.history.back();
    await historySettled();
    expect(window.location.pathname).toBe('/before');
  });
});
