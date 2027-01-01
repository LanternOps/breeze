/**
 * Sorting, pages and links of the settings lists that hold all their rows. The
 * real words and headers, so a test names what a person sees.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ granted: ['*:*'] as string[], scope: 'partner' }));
vi.mock('../../stores/auth', () => {
  const state = () => ({
    // The order of a shared list is saved with the person.
    updateUser: () => {},
    user: {
      id: 'me',
      canManagePartnerWide: true,
      permissions: session.granted.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })),
    },
    tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: session.scope, partnerId: 'p-1' }))}.s` },
  });
  return {
    fetchWithAuth: vi.fn(),
    applyOrgId: (url: string) => url,
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state()), { getState: state }),
  };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
// The shared list draws each row twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-a', org: null, error: null }) }));
vi.mock('../../stores/orgStore', () => {
  const state = () => ({ organizations: [], currentOrgId: 'org-a' });
  return { useOrgStore: Object.assign((sel: (s: unknown) => unknown) => sel(state()), { getState: state }) };
});
vi.mock('@/lib/wispVisibility', () => ({ useWispServerState: () => 'on' }));

import ConnectedAppsList from './ConnectedAppsList';
import KnownGuestsSettings from './KnownGuestsSettings';
import OfficeAddinBindingsPage from './OfficeAddinBindingsPage';
import TenantVariablesPage from './TenantVariablesPage';
import { pressVariable, shownIds } from './settingsListTestKit';
import WispMemoryPage from './WispMemoryPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const serve = (body: unknown) => fetchMock.mockImplementation(async () => json(body));

const many = <T,>(count: number, make: (n: number) => T) => Array.from({ length: count }, (_, i) => make(i + 1));
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
const two = (n: number) => String(n).padStart(3, '0');

const variable = (n: number, over: object = {}) => ({
  id: `v-${n}`, key: `key_${two(n)}`, value: 'x', isSecret: false, description: `about ${two(n)}`, ownerScope: 'organization',
  orgId: 'org-a', orgName: 'Acme North', partnerId: null, version: 1, createdAt: day(n), updatedAt: day(n), ...over,
});
const binding = (n: number) => ({
  id: `b-${n}`, userId: `u-${n}`, userName: `Tech ${two(n)}`, userEmail: `t${n}@msp.example`, entraTenantId: `tenant-${two(n)}`, mfaVerifiedAt: day(n), createdAt: day(n),
});
const app = (n: number) => ({ client_id: `c-${n}`, client_name: `App ${two(n)}`, created_at: day(n), last_used_at: n === 1 ? null : day(n) });
const guest = (n: number) => ({ id: `g-${n}`, macAddress: `00:00:00:00:00:${n.toString(16).padStart(2, '0')}`, label: `Guest ${two(n)}`, notes: null, createdAt: day(n) });
const memory = (n: number, over: object = {}) => ({
  id: `m-${n}`, blockType: 'preference', blockKey: `k-${n}`, content: { subject: `Memory ${two(n)}` }, status: 'confirmed', confidence: 'high',
  ownerKind: 'user', ownerUserId: 'me', sourceSessionId: null, updatedAt: day(n), createdAt: day(n), expired: false, ...over,
});

const PAGES = [
  { name: 'variables', Page: TenantVariablesPage, answer: (n: number) => ({ data: many(n, variable) }), testId: 'tenant-variables', column: 'key', first: '{{var.key_001}}', last: '{{var.key_060}}', inAddress: true, shared: true },
  { name: 'office add-in bindings', Page: OfficeAddinBindingsPage, answer: (n: number) => ({ bindings: many(n, binding) }), testId: 'office-addin-bindings', column: 'user', first: 'Tech 001', last: 'Tech 060', inAddress: true, shared: false },
  { name: 'connected apps', Page: ConnectedAppsList, answer: (n: number) => ({ clients: many(n, app) }), testId: 'connected-apps', column: 'app', first: 'App 001', last: 'App 060', inAddress: true, shared: true },
  { name: 'known guests', Page: KnownGuestsSettings, answer: (n: number) => ({ data: many(n, guest) }), testId: 'known-guests', column: 'label', first: 'Guest 001', last: 'Guest 060', inAddress: false, shared: false },
];

const bodyRows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  session.granted = ['*:*'];
  session.scope = 'partner';
  window.history.replaceState(null, '', '/');
});

// A list with cards for a phone draws each text twice: these look at its table.
const inTable = (text: string) => within(screen.getByRole('table')).getByText(text);
const notInTable = (text: string) => within(screen.getByRole('table')).queryByText(text);

/** `shared`: the page uses `ObjectList`, which names its order `app.desc` and always its page size; the others use `useSortedPages`. */
describe.each(PAGES)('the list of $name', ({ Page, answer, testId, column, first, last, inAddress, shared }) => {
  const header = `${testId}${shared ? '-table' : ''}-sort-${column}`;
  it('stands on pages, and sorts every row, not only those of the page', async () => {
    serve(answer(60));
    render(<Page />);
    await screen.findAllByText(first);
    expect(bodyRows()).toHaveLength(50);
    expect(screen.getByTestId(`${testId}-pager-range`)).toHaveTextContent('1–50 of 60');
    expect(notInTable(last)).toBeNull();

    fireEvent.click(screen.getByTestId(`${testId}-pager-next`));
    expect(bodyRows()).toHaveLength(10);
    expect(inTable(last)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(header));
    fireEvent.click(screen.getByTestId(header));
    expect(bodyRows()[0]).toHaveTextContent(last);
    expect(screen.getAllByRole('columnheader').filter((th) => th.getAttribute('aria-sort') === 'descending')).toHaveLength(1);
    expect(window.location.hash).toBe(!inAddress ? '' : shared ? `#sort=${column}.desc&size=50` : `#sort=-${column}`);
  });

  it(shared ? 'says how many rows a short list has' : 'has no pager for a short list', async () => {
    serve(answer(3));
    render(<Page />);
    await screen.findAllByText(first);
    if (shared) expect(screen.getByTestId(`${testId}-pager-range`)).toHaveTextContent('1–3 of 3');
    else expect(screen.queryByTestId(`${testId}-pager-range`)).toBeNull();
  });

  if (inAddress) {
    it('opens the page and the order of a link', async () => {
      window.history.replaceState(null, '', `/#sort=-${column}&page=2`);
      serve(answer(60));
      render(<Page />);
      await screen.findAllByText(first);
      expect(bodyRows()).toHaveLength(10);
    });
  }
});

describe('links', () => {
  it('a variable names its organization as a link to its record', async () => {
    serve({ data: [variable(1)] });
    render(<TenantVariablesPage />);
    expect(await screen.findByRole('link', { name: 'Acme North' })).toHaveAttribute('href', '/organizations/org-a');
  });

  it.each([['partner', ['variables:read']], ['organization', ['*:*']]])('not for someone who may not open it (%s, %s)', async (scope, granted) => {
    session.scope = scope;
    session.granted = granted;
    serve({ data: [variable(1)] });
    render(<TenantVariablesPage />);
    expect(await screen.findByText('Acme North')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Acme North' })).toBeNull();
  });

  it('the question before a variable is deleted links the scripts that use it', async () => {
    fetchMock.mockImplementation(async (url) => json(String(url).endsWith('/usage')
      ? { data: { scripts: [{ id: 's-1', name: 'Install agent' }, { id: 's-2', name: 'Clean up' }], totalScripts: 24 } }
      : { data: [variable(1)] }));
    render(<TenantVariablesPage />);
    await pressVariable('delete', 'key_001');
    const usage = await screen.findByTestId('tenant-variable-usage');
    await waitFor(() => expect(within(usage).getByRole('link', { name: 'Install agent' })).toHaveAttribute('href', '/scripts/s-1'));
    expect(within(usage).getByRole('link', { name: 'Clean up' })).toHaveAttribute('href', '/scripts/s-2');
    expect(usage).toHaveTextContent('and 22 more');
  });

  it('a binding links its user, for someone who may read users', async () => {
    serve({ bindings: [binding(1)] });
    const { unmount } = render(<OfficeAddinBindingsPage />);
    expect(await screen.findByRole('link', { name: 'Tech 001' })).toHaveAttribute('href', '/settings/users#u-1');
    unmount();
    session.granted = ['organizations:read'];
    render(<OfficeAddinBindingsPage />);
    expect(await screen.findByText('Tech 001')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Tech 001' })).toBeNull();
  });
});

describe('reading again', () => {
  it('a search goes back to the first page of what it finds', async () => {
    window.history.replaceState(null, '', '/#page=2');
    serve({ data: many(60, variable) });
    render(<TenantVariablesPage />);
    await screen.findByText('{{var.key_060}}');
    fireEvent.change(screen.getByTestId('tenant-variables-filter-search'), { target: { value: 'key_0' } });
    expect(screen.getByText('{{var.key_001}}')).toBeInTheDocument();
    expect(window.location.hash).toBe('#size=50');
  });

  it('the bindings stay on screen after one was revoked, and say when they may be old', async () => {
    serve({ bindings: many(2, binding) });
    render(<OfficeAddinBindingsPage />);
    fireEvent.click(await screen.findByTestId('revoke-binding-b-1'));
    let finish: (r: Response) => void = () => {};
    fetchMock.mockImplementation((_url, init) => (init?.method ? Promise.resolve(json({})) : new Promise((resolve) => { finish = resolve; })));
    fireEvent.click(await screen.findByTestId('confirm-revoke-binding'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(screen.getByText('Tech 002')).toBeInTheDocument();
    expect(screen.queryByText('Tech 001')).toBeNull();
    finish(json({}, 500));
    expect(await screen.findByTestId('office-addin-bindings-stale')).toBeInTheDocument();
    expect(screen.queryByText('Tech 001')).toBeNull();
    expect(screen.getByText('Tech 002')).toBeInTheDocument();
  });

  it('the known guests stay on screen while they are read again, and a failure is over once they were read', async () => {
    serve({ data: many(2, guest) });
    render(<KnownGuestsSettings />);
    fireEvent.click(await screen.findByTestId('known-guests-remove-00:00:00:00:00:01'));
    let finish: (r: Response) => void = () => {};
    fetchMock.mockImplementation((_url, init) => (init?.method ? Promise.resolve(json({})) : new Promise((resolve) => { finish = resolve; })));
    fireEvent.click(await screen.findByTestId('known-guests-remove-confirm'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(inTable('Guest 002')).toBeInTheDocument();
    finish(json({}, 500));
    await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByText('Guest 001')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    finish(json({ data: [guest(2)] }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(screen.queryByText('Guest 001')).toBeNull();
  });
});

it('a revoked binding leaves the list before it is paged: the next one moves up', async () => {
  serve({ bindings: many(51, binding) });
  render(<OfficeAddinBindingsPage />);
  fireEvent.click(await screen.findByTestId('revoke-binding-b-1'));
  fetchMock.mockImplementation((_url, init) => (init?.method ? Promise.resolve(json({})) : new Promise(() => {})));
  fireEvent.click(await screen.findByTestId('confirm-revoke-binding'));
  await screen.findByText('Tech 051');
  expect(screen.getByTestId('office-addin-bindings-pager-range')).toHaveTextContent('1–50 of 50');
});

it('does not say that there is no binding after the only one was revoked and the list could not be read again', async () => {
  serve({ bindings: [binding(1)] });
  render(<OfficeAddinBindingsPage />);
  fireEvent.click(await screen.findByTestId('revoke-binding-b-1'));
  fetchMock.mockImplementation(async (_url, init) => (init?.method ? json({}) : json({}, 500)));
  fireEvent.click(await screen.findByTestId('confirm-revoke-binding'));
  await screen.findByTestId('office-addin-bindings-stale');
  expect(screen.queryByText('Tech 001')).toBeNull();
  expect(screen.queryByText('No technicians have bound the Outlook add-in yet.')).toBeNull();
});

it('a binding that is gone already leaves the list', async () => {
  serve({ bindings: many(2, binding) });
  render(<OfficeAddinBindingsPage />);
  fireEvent.click(await screen.findByTestId('revoke-binding-b-1'));
  fetchMock.mockImplementation((_url, init) => (init?.method ? Promise.resolve(json({ error: 'Not found' }, 404)) : new Promise(() => {})));
  fireEvent.click(await screen.findByTestId('confirm-revoke-binding'));
  await waitFor(() => expect(screen.queryByText('Tech 001')).toBeNull());
  expect(screen.queryByTestId('confirm-revoke-binding')).toBeNull();
});

it('does not say that there are no known guests after the first one was added and the list could not be read again', async () => {
  serve({ data: [] });
  render(<KnownGuestsSettings />);
  await screen.findByText('No known guests yet.');
  fetchMock.mockImplementation(async (_url, init) => (init?.method ? json({}, 201) : json({}, 500)));
  fireEvent.change(screen.getByTestId('known-guests-mac'), { target: { value: '00:00:00:00:00:01' } });
  fireEvent.change(screen.getByTestId('known-guests-label'), { target: { value: 'Printer' } });
  fireEvent.click(screen.getByTestId('known-guests-add'));
  await screen.findByRole('button', { name: 'Retry' });
  expect(screen.queryByText('No known guests yet.')).toBeNull();
});

describe('the address of the variables', () => {
  it('names the page on screen after the last row of a page was deleted, so a new row does not jump back', async () => {
    window.history.replaceState(null, '', '/#page=2');
    let rows = many(51, variable);
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === 'DELETE') rows = rows.slice(0, 50);
      return json(String(url).endsWith('/usage') ? { data: { scripts: [], totalScripts: 0 } } : { data: rows });
    });
    render(<TenantVariablesPage />);
    await pressVariable('delete', 'key_051');
    await waitFor(() => expect(screen.getByTestId('tenant-variable-delete-confirm')).toBeEnabled());
    fireEvent.click(screen.getByTestId('tenant-variable-delete-confirm'));
    expect(await screen.findByText('{{var.key_001}}')).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#size=50'));
  });

  it('keeps the page of a link while the list is still read', async () => {
    window.history.replaceState(null, '', '/#page=2');
    let finish: (r: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<TenantVariablesPage />);
    expect(window.location.hash).toMatch(/^#page=2(&size=50)?$/);
    finish(json({ data: many(60, variable) }));
    expect(await screen.findByText('{{var.key_060}}')).toBeInTheDocument();
    expect(window.location.hash).toMatch(/^#page=2(&size=50)?$/);
  });

  it('holds the chosen scope, and a link opens with it', async () => {
    serve({ data: [variable(1), variable(2, { ownerScope: 'partner', orgId: null, orgName: null })] });
    const { unmount } = render(<TenantVariablesPage />);
    fireEvent.click(await screen.findByTestId('tenant-variables-filter-quick-partner'));
    expect(window.location.hash).toContain('filters=');
    unmount();
    render(<TenantVariablesPage />);
    expect(await screen.findByText('{{var.key_002}}')).toBeInTheDocument();
    expect(screen.queryByText('{{var.key_001}}')).toBeNull();
    fireEvent.click(screen.getByTestId('tenant-variables-filter-quick-partner'));
    expect(window.location.hash).toBe('#size=50');
    expect(screen.getByText('{{var.key_001}}')).toBeInTheDocument();
  });

  it.each([['partner', 'v-2'], ['organization', 'v-1']])('opens a link of before with the scope %s', async (scope, shown) => {
    window.history.replaceState(null, '', `/#scope=${scope}&sort=-key`);
    serve({ data: [variable(1), variable(2, { ownerScope: 'partner', orgId: null, orgName: null })] });
    render(<TenantVariablesPage />);
    await waitFor(() => expect(shownIds('tenant-variables')).toEqual([shown]));
    expect(screen.getByTestId(`tenant-variables-filter-quick-${scope}`)).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows every scope for one it does not know', async () => {
    window.history.replaceState(null, '', '/#scope=nonsense');
    serve({ data: [variable(1), variable(2, { ownerScope: 'partner', orgId: null, orgName: null })] });
    render(<TenantVariablesPage />);
    await waitFor(() => expect(shownIds('tenant-variables')).toEqual(['v-1', 'v-2']));
  });

  it('never holds the search text or the value of a secret, which is in no sort and no message either', async () => {
    const SECRET = 'hunter2-secret';
    window.history.replaceState(null, '', '/#sort=value.asc');
    let refuse = true;
    fetchMock.mockImplementation(async (_url, init) => (init?.method
      ? json(refuse ? { error: 'Try later' } : { data: {} }, refuse ? 500 : 200)
      : json({ data: [variable(2, { isSecret: true, value: SECRET }), variable(1, { isSecret: true, value: 'a' })] })));
    render(<TenantVariablesPage />);
    await screen.findByText('{{var.key_002}}');
    // An order by the value would tell something about it: the server's order stands.
    expect(bodyRows()[0]).toHaveTextContent('{{var.key_002}}');
    expect(screen.queryByTestId('tenant-variables-table-sort-value')).toBeNull();
    await waitFor(() => expect(window.location.hash).not.toContain('sort='));
    fireEvent.change(screen.getByTestId('tenant-variables-filter-search'), { target: { value: SECRET } });
    expect(screen.queryByRole('table')).toBeNull();
    expect(window.location.href).not.toContain('hunter2');
    fireEvent.change(screen.getByTestId('tenant-variables-filter-search'), { target: { value: '' } });

    await pressVariable('edit', 'key_001');
    fireEvent.change(await screen.findByTestId('tenant-variable-value-input'), { target: { value: SECRET } });
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    refuse = false;
    fireEvent.click(screen.getByTestId('tenant-variable-save'));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(2));
    expect(JSON.stringify(vi.mocked(showToast).mock.calls)).not.toContain(SECRET);
    expect(window.location.href).not.toContain('hunter2');
    expect(document.body.textContent).not.toContain(SECRET);
  });
});

it('an address with a page that does not exist opens the last one', async () => {
  window.history.replaceState(null, '', '/#page=99');
  serve({ data: many(60, variable) });
  render(<TenantVariablesPage />);
  expect(await screen.findByText('{{var.key_060}}')).toBeInTheDocument();
  expect(bodyRows()).toHaveLength(10);
});

describe('Wisp memory', () => {
  const subjects = () => screen.getAllByTestId(/^wisp-memory-row-/).map((row) => row.getAttribute('data-testid'));

  it('sorts and pages the memories, and starts at the first page on another tab', async () => {
    serve({ blocks: many(60, memory) });
    render(<WispMemoryPage />);
    await screen.findByTestId('wisp-memory-row-m-1');
    expect(subjects()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('wisp-memory-sort-updated'));
    fireEvent.click(screen.getByTestId('wisp-memory-sort-updated'));
    expect(subjects()[0]).toBe('wisp-memory-row-m-60');
    fireEvent.click(screen.getByTestId('wisp-memory-pager-next'));
    expect(subjects()).toHaveLength(10);
    if (!screen.queryByTestId('wisp-memory-tab-org')) fireEvent.click(screen.getByTestId('wisp-memory-tab-more'));
    fireEvent.click(await screen.findByTestId('wisp-memory-tab-org'));
    await waitFor(() => expect(window.location.hash).toBe('#sort=-updated&tab=org'));
  });

  it('orders the confidence by its weight, not by its letters', async () => {
    serve({ blocks: [memory(1, { confidence: 'medium' }), memory(2, { confidence: 'high' }), memory(3, { confidence: 'low' })] });
    render(<WispMemoryPage />);
    fireEvent.click(await screen.findByTestId('wisp-memory-sort-confidence'));
    expect(subjects()).toEqual(['wisp-memory-row-m-3', 'wisp-memory-row-m-1', 'wisp-memory-row-m-2']);
  });

  it('neither sorts nor pages a list that the server cut, also from a link', async () => {
    window.history.replaceState(null, '', '/#sort=-updated&page=2');
    serve({ blocks: many(500, memory) });
    render(<WispMemoryPage />);
    expect(await screen.findByTestId('wisp-memory-truncated')).toBeInTheDocument();
    expect(subjects()).toHaveLength(500);
    expect(subjects()[0]).toBe('wisp-memory-row-m-1');
    expect(screen.queryByTestId('wisp-memory-sort-updated')).toBeNull();
    expect(screen.queryByTestId('wisp-memory-pager-range')).toBeNull();
  }, 20_000);
});
