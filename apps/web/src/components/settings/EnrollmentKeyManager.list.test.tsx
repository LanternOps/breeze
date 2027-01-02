import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import EnrollmentKeyManager from './EnrollmentKeyManager';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DAY = 86_400_000;
const key = (n: number, over: Record<string, unknown> = {}) => ({
  id: `k${n}`, orgId: A, siteId: 's-1', siteName: 'HQ', name: `Key ${n}`, shortCode: `CODE${n}`, hasShortLink: true, usageCount: 0, maxUsage: 5,
  expiresAt: new Date(Date.now() + DAY).toISOString(), createdBy: null, createdAt: '2026-05-01T10:00:00Z', ...over,
});
const fetchMock = vi.mocked(fetchWithAuth);
let rows: ReturnType<typeof key>[];
let down: boolean;
const lists = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/enrollment-keys?'));
const lastRead = () => Object.fromEntries(new URL(lists().at(-1)!, 'http://x').searchParams);
const hash = () => new URLSearchParams(window.location.hash.slice(1));
const table = () => within(screen.getByTestId('responsive-table-desktop'));
const names = () => screen.getAllByTestId(/^enrollment-keys-table-row-/).map((row) => row.getAttribute('data-focus-row'));
const inOrg = (orgId: string | null) => useOrgStore.setState({
  currentOrgId: orgId, allOrgs: orgId === null, organizationsLoaded: true, error: null,
  organizations: [{ id: A, partnerId: 'p-1', name: 'Acme Corp' }, { id: B, partnerId: 'p-1', name: 'Brightside' }] as never,
});

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  window.localStorage.clear();
  document.title = 'Enrollment Keys';
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  inOrg(A);
  rows = Array.from({ length: 30 }, (_, i) => key(i + 1));
  down = false;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/rotate')) return Response.json({ id: 'k1', key: 'SECRET-KEY' });
    if (init?.method === 'DELETE') return Response.json({ success: true });
    if (url.startsWith('/enrollment-keys?')) {
      if (down) return Response.json({ error: 'out of reach' }, { status: 503 });
      const query = new URL(url, 'http://x').searchParams;
      const [page, limit] = [Number(query.get('page')), Number(query.get('limit'))];
      const all = query.get('expired') === 'false' ? rows.filter((r) => new Date(r.expiresAt) > new Date()) : rows;
      return Response.json({ data: all.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: all.length } });
    }
    return Response.json({ data: [] });
  });
});

const open = async () => { render(<EnrollmentKeyManager />); await screen.findByTestId('enrollment-keys-table'); };
const rowAction = async (id: string, action: string) => {
  fireEvent.click(screen.getAllByTestId(`enrollment-keys-menu-${id}`)[0]!);
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
};

describe('the address of the enrollment keys', () => {
  it('holds the page, its size and "Hide expired", and opens the same keys again', async () => {
    rows[0] = key(1, { expiresAt: '2020-01-01T00:00:00Z' });
    await open();
    expect(lastRead()).toEqual({ page: '1', limit: '50' });
    fireEvent.change(screen.getByTestId('enrollment-keys-pager-size'), { target: { value: '25' } });
    await waitFor(() => expect(names()).toHaveLength(25));
    fireEvent.click(screen.getByTestId('hide-expired-toggle'));
    await waitFor(() => expect(lastRead()).toEqual({ page: '1', limit: '25', expired: 'false' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(names()).toEqual(['k27', 'k28', 'k29', 'k30']));
    expect(hash().get('page')).toBe('2');
    expect(hash().get('size')).toBe('25');
    const link = window.location.hash;

    cleanup();
    fetchMock.mockClear();
    window.location.hash = link;
    await open();
    expect(lastRead()).toEqual({ page: '2', limit: '25', expired: 'false' });
    expect(screen.getByTestId('hide-expired-toggle')).toBeChecked();
    expect(names()).toEqual(['k27', 'k28', 'k29', 'k30']);
  });

  it('"Hide expired" off shows every key again', async () => {
    await open();
    fireEvent.click(screen.getByTestId('hide-expired-toggle'));
    await waitFor(() => expect(lastRead()).toHaveProperty('expired', 'false'));
    fireEvent.click(screen.getByTestId('hide-expired-toggle'));
    await waitFor(() => expect(lastRead()).not.toHaveProperty('expired'));
    expect(hash().get('filters')).toBeNull();
  });

  it('asks for no more than the server sends at once, and takes no order from a link', async () => {
    window.location.hash = '#size=200&sort=name.desc';
    await open();
    expect(lastRead()).toEqual({ page: '1', limit: '50' });
    expect(within(screen.getByTestId('enrollment-keys-pager-size')).getAllByRole('option').map((o) => o.textContent)).toEqual(['25', '50', '100']);
    await waitFor(() => expect(hash().get('sort')).toBeNull());
  });
});

describe('the list of enrollment keys', () => {
  it('offers no order and no search, and says why', async () => {
    await open();
    for (const head of table().getAllByRole('columnheader')) expect(within(head).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox', { name: /sort/i })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(table().getByRole('columnheader', { name: /^Name/ })).toHaveAttribute('title', 'Always the newest key first: this list cannot be sorted.');
  });

  it('shows the columns of before, and the organization only with several in view', async () => {
    await open();
    const heads = () => table().getAllByRole('columnheader').map((th) => th.childNodes[0]!.textContent);
    expect(heads()).toEqual(['Name', 'Site', 'Short code', 'Status', 'Usage', 'Expires', 'Created', 'Row actions']);
    act(() => inOrg(null));
    await waitFor(() => expect(heads()).toEqual(['Name', 'Organization', 'Site', 'Short code', 'Status', 'Usage', 'Expires', 'Created', 'Row actions']));
  });

  it('is a card for each key on a phone, with the same menu', async () => {
    await open();
    const card = within(screen.getByTestId('enrollment-keys-cards-card-k2'));
    expect(card.getByText('Key 2')).toBeInTheDocument();
    expect(card.getByText('CODE2')).toBeInTheDocument();
    expect(card.getByText('Active')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Actions for Key 2' })).toBeInTheDocument();
  });

  it('keeps the page when a key is rotated, and shows its new state', async () => {
    window.location.hash = '#size=25&page=2';
    rows[27] = key(28, { usageCount: 5 });
    await open();
    const row = () => within(screen.getByTestId('enrollment-keys-table-row-k28'));
    expect(row().getByText('Exhausted')).toBeInTheDocument();
    rows[27] = key(28);
    await rowAction('k28', 'Rotate');
    fireEvent.click(await screen.findByTestId('confirm-rotate-key'));
    await waitFor(() => expect(row().getByText('Active')).toBeInTheDocument());
    expect(hash().get('page')).toBe('2');
  });

  it('a deleted key does not come back with an answer that still holds it', async () => {
    await open();
    await rowAction('k3', 'Delete');
    const reads = lists().length;
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Key' }));
    await waitFor(() => expect(lists()).toHaveLength(reads + 1));
    await act(async () => {});
    expect(screen.queryByText('Key 3')).toBeNull();
    expect(names()).toHaveLength(29);
  });

  it('keeps the keys when they cannot be read again, under a line with Retry', async () => {
    await open();
    await rowAction('k3', 'Delete');
    down = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Key' }));
    expect(await screen.findByTestId('enrollment-keys-stale')).toHaveTextContent('This could not be refreshed.');
    expect(names()).toHaveLength(29);
    down = false;
    fireEvent.click(screen.getByTestId('enrollment-keys-stale-retry'));
    await waitFor(() => expect(screen.queryByTestId('enrollment-keys-stale')).toBeNull());
  });

  it('says that the page has no keys left when the last one on it went and the list cannot be read again', async () => {
    rows = [key(1)];
    await open();
    await rowAction('k1', 'Delete');
    down = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Key' }));
    expect(await screen.findByTestId('enrollment-keys-page-emptied')).toHaveTextContent('No keys are left on this page.');
  });
});

describe('a rotation that failed', () => {
  const rotate = async () => {
    await rowAction('k1', 'Rotate');
    fireEvent.click(await screen.findByTestId('confirm-rotate-key'));
  };

  it('is told above the list until the next one works', async () => {
    await open();
    fetchMock.mockImplementationOnce(async () => Response.json({ error: 'No rotation now' }, { status: 500 }));
    await rotate();
    expect(await screen.findByText('No rotation now')).toBeInTheDocument();
    await rotate();
    expect(await screen.findByTestId('new-enrollment-key')).toHaveTextContent('SECRET-KEY');
    await waitFor(() => expect(screen.queryByText('No rotation now')).toBeNull());
  });

  it('is not told in another organization', async () => {
    await open();
    let late!: () => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { late = () => resolve(Response.json({ error: 'No rotation now' }, { status: 500 })); }));
    await rotate();
    const reads = lists().length;
    act(() => inOrg(B));
    await waitFor(() => expect(lists().length).toBeGreaterThan(reads));
    await act(async () => { late(); });
    expect(screen.queryByText('No rotation now')).toBeNull();
  });
});

it('the new key stands on the page alone: not in the address, the title or the console', async () => {
  const said = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level));
  await open();
  await rowAction('k1', 'Rotate');
  fireEvent.click(await screen.findByTestId('confirm-rotate-key'));
  expect(await screen.findByTestId('new-enrollment-key')).toHaveTextContent('SECRET-KEY');
  await act(async () => {});
  expect(window.location.href).not.toContain('SECRET-KEY');
  expect(document.title).not.toContain('SECRET-KEY');
  expect(JSON.stringify(said.map((spy) => spy.mock.calls))).not.toContain('SECRET-KEY');
  expect(JSON.stringify({ ...window.localStorage })).not.toContain('SECRET-KEY');
});

describe('after a switch of the organization', () => {
  it('no key of the former one is shown, and its late answer is dropped', async () => {
    let late!: () => void;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => {
      late = () => resolve(Response.json({ data: [key(99, { name: 'Former key' })], pagination: { page: 1, limit: 50, total: 1 } }));
    }));
    render(<EnrollmentKeyManager />);
    await waitFor(() => expect(lists()).toHaveLength(1));
    rows = [key(5, { orgId: B })];
    fetchMock.mockImplementation(answer);
    act(() => inOrg(B));
    await screen.findAllByText('Key 5');
    await act(async () => { late(); });
    expect(screen.queryByText('Former key')).toBeNull();
    expect(names()).toEqual(['k5']);
  });

  it('a question about a key of the former one is closed; a new key shown once stays', async () => {
    await open();
    await rowAction('k1', 'Rotate');
    fireEvent.click(await screen.findByTestId('confirm-rotate-key'));
    await screen.findByTestId('new-enrollment-key');
    await rowAction('k2', 'Delete');
    await screen.findByRole('dialog');
    act(() => inOrg(B));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('new-enrollment-key')).toHaveTextContent('SECRET-KEY');
  });
});
