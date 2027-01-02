/** The lists of the Scans and Policies tabs: pages, order, the open scan, and what a person may do. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import { answer, FAULTS, serve, type Handler } from '../security/readStatesTestKit';
import { arriveAt, historySettled, onPhone } from '../shared/historyTestKit';
import PoliciesTab from './PoliciesTab';
import SensitiveDataPage from './SensitiveDataPage';

const at = '2026-03-01T12:00:00.000Z';
const scanId = (n: number) => `${String(n).padStart(8, '0')}-1111-4222-8333-444455556666`;
const scan = (n: number) => ({ id: scanId(n), orgId: 'o', deviceId: 'd1', deviceName: 'WS-1', policyId: null, status: 'completed', startedAt: at, completedAt: at, createdAt: at, summary: {} });
const policy = (name: string, over: object = {}) => ({ id: name, orgId: 'o', name, detectionClasses: ['pci'], scope: {}, schedule: { type: 'manual' }, isActive: true, createdAt: at, updatedAt: at, ...over });

let routes: Record<string, Handler>;
const signIn = (permissions: string[], over: object = {}) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0], action: p.split(':')[1] })), ...over }, preferencesUnread: false,
} as never);
const table = async () => within(await screen.findByRole('table'));
const openAt = (hash: string) => {
  window.location.hash = hash;
  return render(<SensitiveDataPage />);
};

beforeEach(() => {
  signIn(['devices:execute', 'devices:write']);
  localStorage.clear();
  routes = {
    ...Object.fromEntries([1, 60].map((n) => [`/sensitive-data/scans/${scanId(n)}`, () => answer({ data: scan(n) })])),
    '/sensitive-data/scans': () => answer({ data: Array.from({ length: 200 }, (_, i) => scan(i)) }),
    '/sensitive-data/report': () => answer({ data: [], pagination: { total: 0 } }),
  };
  serve(fetchWithAuth, routes);
});
afterEach(() => { window.location.hash = ''; });

describe('Scans', () => {
  it('shows a page of them, says that only the newest are listed, and offers no order', async () => {
    openAt('#scans');
    const rows = await table();
    expect(rows.getAllByRole('link', { name: /^Open scan/ })).toHaveLength(50);
    expect(screen.getByText(/newest 200 scans/)).toBeInTheDocument();
    for (const header of rows.getAllByRole('columnheader')) expect(within(header).queryByRole('button')).toBeNull();
  });

  it('opens a scan over its page, and Back and a reload keep that page', async () => {
    openAt('#scans');
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    const link = (await table()).getByRole('link', { name: 'Open scan 00000060' });
    expect(link).toHaveAttribute('href', `#scans&page=2&size=50&scan=${scanId(60)}`);
    fireEvent.click(link);
    await screen.findByTestId('sensitive-scan');
    expect((await table()).getByRole('link', { name: 'Open scan 00000060' })).toBeInTheDocument();
    await act(async () => { window.history.back(); await new Promise((done) => setTimeout(done, 50)); });
    await waitFor(() => expect(screen.queryByTestId('sensitive-scan')).toBeNull());
    expect((await table()).getByRole('link', { name: 'Open scan 00000060' })).toBeInTheDocument();
  });

  it('shows the page and the open scan that the address names', async () => {
    openAt(`#scans&page=2&size=50&scan=${scanId(60)}`);
    expect(await screen.findAllByTestId('sensitive-scan')).toHaveLength(1);
    expect((await table()).getByRole('link', { name: 'Open scan 00000060' })).toBeInTheDocument();
  });

  it('gives the name of the device a line of its own on a phone', async () => {
    openAt('#scans');
    const box = (await table()).getAllByRole('link', { name: 'WS-1' })[0]!.closest('[data-scan-device]');
    expect(box).toHaveClass('max-sm:[&>div]:flex-wrap', 'max-sm:[&>div>:first-child]:basis-full');
  });

  it('goes from row to row with the arrow keys', async () => {
    openAt('#scans');
    const rows = await table();
    const first = rows.getByRole('link', { name: 'Open scan 00000000' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(rows.getByRole('link', { name: 'Open scan 00000001' })).toHaveFocus();
  });

  it('never draws a scan over the dialog of a new one', async () => {
    openAt('#scans');
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'New Scan' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    await act(async () => { window.location.hash = `#scans&scan=${scanId(1)}`; await new Promise((done) => setTimeout(done, 50)); });
    expect(screen.queryByTestId('sensitive-scan')).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });
});

describe('Policies', () => {
  const names = async () => (await table()).getAllByRole('row').slice(1).map((row) => /Alpha|Beta|Gamma/.exec(row.textContent!)![0]);
  const list = (...policies: object[]) => { routes['/sensitive-data/policies'] = () => answer({ data: policies }); };

  it('orders all of them by name, and keeps the order in the address', async () => {
    list(policy('Beta'), policy('Gamma'), policy('Alpha'));
    openAt('#policies');
    expect(await names()).toEqual(['Beta', 'Gamma', 'Alpha']);
    fireEvent.click((await table()).getByTestId('sensitive-policies-list-table-sort-name'));
    expect(await names()).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(window.location.hash).toMatch(/^#policies&.*sort=name/);
  });

  it('asks about the policy whose menu was opened, by name', async () => {
    list(policy('Beta'), policy('Alpha'));
    render(<PoliciesTab />);
    fireEvent.click((await table()).getByRole('button', { name: 'Actions for Alpha' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Policy' }));
    expect(await screen.findByText(/Are you sure you want to delete "Alpha"/)).toBeInTheDocument();
  });

  it('shows a person who may not change devices the policies without a control, and why', async () => {
    signIn(['devices:read', 'devices:execute']);
    list(policy('Alpha'));
    render(<PoliciesTab />);
    const rows = await table();
    expect(rows.getByRole('switch')).toBeDisabled();
    expect(rows.queryByRole('button', { name: /Edit|Actions/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New Policy' })).toBeNull();
    expect(screen.getByText(/do not have permission to change devices/)).toBeInTheDocument();
  });

  it('says nothing about a permission before the permissions are known', async () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    list(policy('Alpha'));
    render(<PoliciesTab />);
    await table();
    expect(screen.queryByText(/do not have permission/)).toBeNull();
  });

  it('leaves a policy of every organization to someone with full partner access', async () => {
    signIn(['devices:write', 'devices:execute'], { canManagePartnerWide: false });
    list(policy('Alpha', { orgId: null }), policy('Beta'));
    render(<PoliciesTab />);
    const rows = await table();
    expect(rows.getByRole('switch', { name: 'Active: Alpha' })).toBeDisabled();
    expect(rows.getByRole('switch', { name: 'Active: Alpha' })).toHaveAttribute('title', expect.stringContaining('applies to every organization'));
    expect(rows.getByRole('button', { name: 'Edit policy Alpha' })).toHaveAttribute('aria-disabled', 'true');
    expect(rows.getByRole('switch', { name: 'Active: Beta' })).toBeEnabled();
  });

  it('does not let a person without device actions switch on a policy that starts scans, but lets them switch it off', async () => {
    signIn(['devices:write']);
    const schedule = { type: 'interval', intervalMinutes: 60 };
    list(policy('Alpha', { schedule, isActive: false }), policy('Beta', { schedule }), policy('Gamma', { isActive: false }));
    render(<PoliciesTab />);
    const rows = await table();
    expect(rows.getByRole('switch', { name: 'Active: Alpha' })).toBeDisabled();
    expect(rows.getByRole('switch', { name: 'Active: Beta' })).toBeEnabled();
    expect(rows.getByRole('switch', { name: 'Active: Gamma' })).toBeEnabled();
  });

  it('tells a person without device actions in the form why a policy that starts scans cannot be saved', async () => {
    signIn(['devices:write']);
    list(policy('Beta', { schedule: { type: 'interval', intervalMinutes: 60 } }));
    render(<PoliciesTab />);
    fireEvent.click((await table()).getByRole('button', { name: 'Edit policy Beta' }));
    expect(await screen.findByRole('button', { name: 'Update' })).toBeDisabled();
    expect(screen.getByText(/needs permission to run actions on devices/)).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('Interval'), { target: { value: 'manual' } });
    expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
  });
});

describe('a later page when the list cannot be read again', () => {
  const toPage2 = async () => {
    await table();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  };

  it.each(FAULTS)('Scans keeps its page and rows under a notice after %s', async (_name, fault) => {
    openAt('#scans');
    await toPage2();
    routes['/sensitive-data/scans'] = fault;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByTestId('sensitive-scans-stale');
    expect((await table()).getByRole('link', { name: 'Open scan 00000060' })).toBeInTheDocument();
    expect(window.location.hash).toContain('page=2');
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect((await table()).getByRole('link', { name: 'Open scan 00000000' })).toBeInTheDocument();
  });

  it.each(FAULTS)('Policies keeps its page and rows under a notice after %s', async (_name, fault) => {
    const many = Array.from({ length: 60 }, (_, i) => policy(`Policy ${i}`));
    routes['/sensitive-data/policies'] = (url, init) => (init?.method ? answer({ data: {} }) : answer({ data: many }));
    openAt('#policies');
    await toPage2();
    routes['/sensitive-data/policies'] = (url, init) => (init?.method ? answer({ data: {} }) : fault(url));
    fireEvent.click((await table()).getByRole('switch', { name: 'Active: Policy 55' }));
    await screen.findByTestId('sensitive-policies-stale');
    await waitFor(async () => expect((await table()).getByRole('switch', { name: 'Active: Policy 55' })).toBeEnabled());
    expect(window.location.hash).toContain('page=2');
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect((await table()).getByRole('switch', { name: 'Active: Policy 0' })).toBeInTheDocument();
  });
});

// The drawer covers the page, and its entry is that of the list: one step, not two.
describe('on a phone', () => {
  let wide: () => void;
  beforeEach(() => {
    wide = onPhone();
    arriveAt('/sensitive-data#scans');
  });
  afterEach(() => wide());

  it.each([
    ['the close button', () => { fireEvent.click(within(screen.getByTestId('sensitive-scan')).getByRole('button', { name: /close/i })); }],
    ['Escape', () => { fireEvent.keyDown(screen.getByTestId('sensitive-scan'), { key: 'Escape' }); }],
    ['Back', () => { window.history.back(); }],
  ])('%s closes it and ends on the list; the next Back leaves the page', async (_name, leave) => {
    render(<SensitiveDataPage />);
    fireEvent.click((await table()).getByRole('link', { name: 'Open scan 00000001' }));
    await screen.findByTestId('sensitive-scan');
    await historySettled();
    leave();
    await historySettled();
    expect(screen.queryByTestId('sensitive-scan')).toBeNull();
    expect(window.location.href).toContain('/sensitive-data#scans');
    window.history.back();
    await historySettled();
    expect(window.location.pathname).toBe('/before');
  });
});
