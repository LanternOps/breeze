import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';

// "Attention Needed" on the overview, and the dialog with all of its entries.

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null };
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => scope, getOrgScope: () => scope }));
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
const held = vi.hoisted(() => ({ id: 'u1', permissions: [] as Array<{ resource: string; action: string }> }));
vi.mock('../../stores/auth', () => {
  const state = { user: held };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: vi.fn(),
    useAuthStore: Object.assign((select: (s: typeof state) => unknown) => select(state), { getState: () => state, subscribe: () => () => {} }),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const failing = (n: number, org = 'PC') => ({
  id: `backup-failing-${org}-${n}`, kind: 'backup_failing', problem: 'failed', failures: 1, reason: 'disk full', at: '2026-02-01T00:00:00.000Z',
  title: `${org}-${n}: latest backup failed`, description: 'x', severity: 'warning', deviceId: `${org}-id-${n}`, deviceName: `${org}-${n}`,
});
const DESTINATION = { id: 'dest', title: 'x', description: 'x', severity: 'critical', kind: 'destination_failing', destinationName: 'Vault', failingDevices: 2, totalDevices: 3, configId: 'c' };
const PARTS = { id: 'parts', title: 'x', description: 'x', severity: 'warning', kind: 'large_backup_in_parts', stalled: true, deviceId: 'nas', deviceName: 'NAS' };
const WORKLOAD = { id: 'provider:1', title: 'Acme — Exchange backup needs attention', description: 'Acme — Exchange backup — failed', severity: 'critical' };

type Item = { id: string };
let entries: Item[];
let facts: { attentionTotalIsMinimum: boolean; attentionError: boolean };
let page: (offset: number, limit: number) => Response | Promise<Response>;
const servePage = (offset: number, limit: number) =>
  json({ data: entries.slice(offset, offset + limit), pagination: { limit, offset, total: entries.length }, ...facts });
const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/backup/attention-items'));

const seeAll = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'See all alerts' }));
  return screen.findByTestId('backup-attention-dialog');
};
const titles = (list: HTMLElement) => [...list.querySelectorAll('[data-attention-title]')].map((el) => el.textContent);
const next = () => fireEvent.click(screen.getByTestId('backup-attention-pages-next'));

beforeEach(() => {
  vi.clearAllMocks();
  held.permissions = [{ resource: '*', action: '*' }];
  window.history.replaceState(null, '', '/backup');
  scope.orgId = 'org-1';
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
  entries = [DESTINATION, PARTS, ...Array.from({ length: 57 }, (_, n) => failing(n + 1)), WORKLOAD];
  facts = { attentionTotalIsMinimum: false, attentionError: false };
  page = servePage;
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://x');
    if (url.pathname === '/backup/dashboard') {
      return json({ data: { attentionItems: entries.slice(0, 20), attentionTotal: entries.length, ...facts } });
    }
    if (url.pathname === '/backup/attention-items') return page(Number(url.searchParams.get('offset')), Number(url.searchParams.get('limit')));
    return json({ data: url.pathname === '/backup/usage-history' ? { points: [] } : [] });
  });
});

describe('all alerts', () => {
  it('open from the line that says how many there are, page by page, beginning with those of the box', async () => {
    render(<BackupDashboard />);
    expect(await screen.findByTestId('backup-attention-shown')).toHaveTextContent('Showing 20 of 60 alerts. See all alerts');
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    expect(titles(list).slice(0, 20)).toEqual(titles(screen.getByTestId('backup-attention-list')));
    expect(screen.getByTestId('backup-attention-pages-range')).toHaveTextContent('60');
    expect(reads().at(-1)).toEqual(['/backup/attention-items?limit=25&offset=0', { orgIdOverride: 'org-1' }]);
    next();
    await waitFor(() => expect(titles(list)[0]).toBe('PC-24: Last backup failed'));
    next();
    await waitFor(() => expect(titles(list).at(-1)).toBe(WORKLOAD.title));
    expect(list).toHaveTextContent('Acme — Exchange backup — failed');
  });

  it('look as in the box: the same words, and the same links', async () => {
    render(<BackupDashboard />);
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    const box = screen.getByTestId('backup-attention-list');
    const links = (of: HTMLElement) => within(of).getAllByRole('link', { hidden: true }).map((a) => a.getAttribute('href'));
    expect(links(list).slice(0, links(box).length)).toEqual(links(box));
    expect(within(list).getByRole('link', { name: 'PC-1' })).toHaveAttribute('href', '/devices/PC-id-1');
    expect(list.querySelector('.grid')!.children[0]!.outerHTML).toBe(box.children[0]!.outerHTML);
    expect(list.querySelector('.grid')!.children[1]!.outerHTML).toBe(box.children[1]!.outerHTML);
  });

  it('lead from a destination to the profiles, and the dialog closes', async () => {
    render(<BackupDashboard />);
    const list = await seeAll();
    fireEvent.click(await within(list).findByTestId('backup-destination-attention-link'));
    await waitFor(() => expect(screen.queryByTestId('backup-attention-dialog')).toBeNull());
    expect(window.location.hash).toBe('#profiles');
  });

  it('never show an earlier page that answers late', async () => {
    let late!: (response: Response) => void;
    page = (offset, limit) => (offset === 25 ? new Promise<Response>((resolve) => { late = resolve; }) : servePage(offset, limit));
    render(<BackupDashboard />);
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    next();
    next();
    await waitFor(() => expect(titles(list).at(-1)).toBe(WORKLOAD.title));
    await act(async () => { late(servePage(25, 25)); });
    expect(titles(list)).toHaveLength(10);
  });

  it('step back from a page that is gone, and never say that all is well on the way', async () => {
    render(<BackupDashboard />);
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    entries = entries.slice(0, 22);
    let back!: () => void;
    const held = new Promise<void>((resolve) => { back = resolve; });
    page = async (offset, limit) => { if (offset === 0) await held; return servePage(offset, limit); };
    next();
    await waitFor(() => expect(String(reads().at(-1)![0])).toContain('offset=0'));
    expect(list).not.toHaveTextContent('looks good');
    expect(titles(list)).toEqual([]);
    await act(async () => { back(); });
    await waitFor(() => expect(titles(list)).toHaveLength(22));
  });

  it.each([404, 500])('say that the list could not be read after a %i, and are read again', async (status) => {
    page = () => json({}, status);
    render(<BackupDashboard />);
    const list = await seeAll();
    expect(await within(list).findByRole('alert')).toHaveTextContent('Breeze could not read the list of all alerts.');
    expect(list).not.toHaveTextContent('looks good');
    page = servePage;
    fireEvent.click(screen.getByTestId('backup-attention-failed-retry'));
    await waitFor(() => expect(titles(list)).toHaveLength(25));
  });

  it('say above the entries when some checks failed, with a number that is no exact one', async () => {
    facts = { attentionTotalIsMinimum: true, attentionError: true };
    render(<BackupDashboard />);
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    expect(within(list).getByRole('alert')).toHaveTextContent('There may be more problems than this list shows.');
    expect(list).toHaveTextContent('Showing 25 of at least 60 alerts.');
    // The pager does not call it exact either.
    expect(screen.getByTestId('backup-attention-pages-range')).toHaveTextContent(/^Page 1$/);
    facts = { attentionTotalIsMinimum: false, attentionError: false };
    fireEvent.click(within(list).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    expect(within(list).queryByRole('alert')).toBeNull();
    expect(list).not.toHaveTextContent('at least');
    expect(screen.getByTestId('backup-attention-pages-range')).toHaveTextContent('60');
  });

  it('say the same, without a Retry that changes nothing, when the server stopped counting', async () => {
    facts = { attentionTotalIsMinimum: true, attentionError: false };
    render(<BackupDashboard />);
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    expect(list).toHaveTextContent('There may be more problems than this list shows.');
    expect(within(list).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each([[true, 'could not check for backup problems'], [false, 'looks good']])(
    'without an entry any more, and checks that failed: %s, say so', async (failed, text) => {
      render(<BackupDashboard />);
      await screen.findByTestId('backup-attention-shown');
      entries = [];
      facts = { attentionTotalIsMinimum: failed, attentionError: failed };
      const list = await seeAll();
      await waitFor(() => expect(list).toHaveTextContent(text));
      expect(within(list).queryAllByText(/looks good/)).toHaveLength(failed ? 0 : 1);
    });

  it('leave nothing of an organization behind when another one is chosen', async () => {
    const { rerender } = render(<BackupDashboard />);
    const list = await seeAll();
    await waitFor(() => expect(titles(list)).toHaveLength(25));
    next();
    await waitFor(() => expect(titles(list)[0]).toBe('PC-24: Last backup failed'));
    page = () => new Promise<Response>(() => {});
    scope.orgId = 'org-2';
    rerender(<BackupDashboard />);
    // From the first page on, and without the number of the former one.
    await waitFor(() => expect(reads().at(-1)).toEqual(['/backup/attention-items?limit=25&offset=0', { orgIdOverride: 'org-2' }]));
    expect(screen.queryByTestId('backup-attention-pages-range')?.textContent ?? '').not.toContain('60');
    expect(screen.queryByTestId('backup-attention-dialog')?.textContent ?? '').not.toContain('PC-');
  });

  it('are not offered when the box shows them all', async () => {
    entries = [failing(1)];
    render(<BackupDashboard />);
    await screen.findByText('PC-1');
    expect(screen.queryByRole('button', { name: 'See all alerts' })).toBeNull();
  });
});

describe('an entry about a storage', () => {
  // The Profiles tab, which the link opens, asks for backup:read.
  it.each([
    ['with backup:read', [{ resource: 'organizations', action: 'read' }, { resource: 'backup', action: 'read' }], 1],
    ['without backup:read', [{ resource: 'organizations', action: 'read' }], 0],
  ])('%s', async (_, permissions, links) => {
    held.permissions = permissions;
    render(<BackupDashboard />);
    const box = await screen.findByTestId('backup-attention-list');
    expect(titles(box)[0]).toContain('Vault');
    expect(within(box).queryAllByTestId('backup-destination-attention-link')).toHaveLength(links);
  });
});

describe('the sign of an entry', () => {
  it('keeps its size beside a title that wraps', async () => {
    render(<BackupDashboard />);
    const box = await screen.findByTestId('backup-attention-list');
    const signs = [...box.querySelectorAll('[data-attention-title]')].map((title) => title.previousElementSibling);
    expect(signs.length).toBeGreaterThan(1);
    for (const sign of signs) expect(sign).toHaveClass('h-4', 'w-4', 'shrink-0');
  });
});

it('the overview does not say that all is well when the server stopped before it found an alert', async () => {
  entries = [];
  facts = { attentionTotalIsMinimum: true, attentionError: false };
  render(<BackupDashboard />);
  expect(await screen.findByTestId('backup-attention-unknown')).toHaveTextContent('could not check for backup problems');
  expect(screen.queryByText(/looks good/)).toBeNull();
});
