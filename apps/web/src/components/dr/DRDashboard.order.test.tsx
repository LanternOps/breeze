import '@/lib/i18n';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DRDashboard from './DRDashboard';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope, orgScopeKey: () => 'org-1' };
});
vi.mock('../../stores/auth', () => {
  const store = { user: { id: 'user-me', permissions: [{ resource: '*', action: '*' }] }, updateUser: () => {} };
  return {
    registerOrgIdProvider: vi.fn(),
    fetchWithAuth: vi.fn(),
    useAuthStore: Object.assign((select: (s: unknown) => unknown) => select(store), { getState: () => store }),
  };
});
// The phone cards repeat the rows of the table; DRDashboard.lists.test.tsx covers them.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('./DRPlanEditor', () => ({ default: () => null }));
vi.mock('./DRExecutionView', () => ({
  default: ({ executionId, onClose }: { executionId: string | null; onClose: () => void }) =>
    (executionId ? <div>Viewing {executionId}<button type="button" onClick={onClose}>Close view</button></div> : null),
}));
vi.mock('../shared/Dialog', () => ({
  armGestureTailGuard: vi.fn(),
  armTouchTailGuard: vi.fn(),
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const plan = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: `Plan ${id}`, description: null, status: 'active', rpoTargetMinutes: 15, rtoTargetMinutes: 60,
  createdAt: '2026-03-29T00:00:00.000Z', updatedAt: '2026-03-29T00:00:00.000Z', ...extra,
});
const execution = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `e-${n}`, planId: 'p-a', executionType: 'rehearsal', status: ['completed', 'failed', 'aborted'][n % 3], initiatedBy: null,
  startedAt: new Date(Date.UTC(2026, 2, 29) + n * 60_000).toISOString(),
  // Another duration for each, in an order of their own.
  completedAt: new Date(Date.UTC(2026, 2, 29) + (n + 1 + ((n * 50) % 131)) * 60_000).toISOString(),
  createdAt: new Date(Date.UTC(2026, 2, 29) + n * 60_000).toISOString(), ...extra,
});
const groups = (count: number) => () => json({ data: { groups: Array.from({ length: count }, (_, i) => ({ id: `g-${i}`, name: `G${i}`, devices: [] })) } });

let answers: Record<string, () => Response | Promise<Response>>;
const calls = (url: string) => fetchMock.mock.calls.filter(([input]) => String(input) === url).length;
const rowTexts = (list: 'Plans' | 'Executions') =>
  within(screen.getByRole('table', { name: list })).getAllByTestId(/-table-row-/).map((row) => row.getAttribute('data-testid')!.replace(/^.*-table-row-/, ''));
const open = async (hash: string) => {
  window.history.replaceState(null, '', `/dr${hash}`);
  render(<DRDashboard />);
  await screen.findByRole('table');
};

/** An address as a link that is pasted into the open page. */
const go = (hash: string) => act(async () => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/dr');
  answers = {
    '/dr/plans': () => json({ data: [plan('p-b', { name: 'Beta' }), plan('p-c', { name: 'Gamma' }), plan('p-a', { name: 'Alpha' })] }),
    '/dr/plans/p-a': groups(3),
    '/dr/plans/p-b': groups(1),
    '/dr/plans/p-c': () => json({}, 500),
    '/dr/executions?limit=100': () => json({ data: [execution(3), execution(2), execution(1)], page: { hasMore: false, nextCursor: null } }),
  };
  fetchMock.mockImplementation(async (input) => answers[String(input)]?.() ?? json({}, 404));
});

describe('the order of the plans', () => {
  it('sorts by the header that is pressed, and a reload keeps the order', async () => {
    await open('');
    expect(rowTexts('Plans')).toEqual(['p-b', 'p-c', 'p-a']);
    fireEvent.click(screen.getByTestId('dr-plans-table-sort-name'));
    expect(rowTexts('Plans')).toEqual(['p-a', 'p-b', 'p-c']);
    expect(window.location.hash).toContain('plans.sort=name.asc');
    const link = window.location.hash;
    cleanup();
    window.localStorage.clear();
    await open(link);
    expect(rowTexts('Plans')).toEqual(['p-a', 'p-b', 'p-c']);
    // Kept for the person too, where the address says nothing.
    fireEvent.click(screen.getByTestId('dr-plans-table-sort-name'));
    cleanup();
    await open('');
    expect(rowTexts('Plans')).toEqual(['p-c', 'p-b', 'p-a']);
  });

  it('never counts the groups that could not be read as none', async () => {
    await open('');
    await screen.findByTestId('dr-plan-groups-failed');
    const sort = screen.getByTestId('dr-plans-table-sort-groups');
    fireEvent.click(sort);
    expect(rowTexts('Plans')).toEqual(['p-b', 'p-a', 'p-c']);
    fireEvent.click(sort);
    expect(rowTexts('Plans')).toEqual(['p-a', 'p-b', 'p-c']);
  });

  it('says that the groups of a plan are still being read', async () => {
    answers['/dr/plans/p-a'] = () => new Promise<Response>(() => {});
    await open('');
    expect(within(screen.getByTestId('dr-plans-table-row-p-a')).getByTestId('dr-plan-group-count')).toHaveTextContent('Loading…');
  });

  it('writes the targets in the language of the page, and a missing one as missing', async () => {
    answers['/dr/plans'] = () => json({ data: [plan('p-a', { rpoTargetMinutes: 90, rtoTargetMinutes: null })] });
    await open('');
    const row = within(screen.getByTestId('dr-plans-table-row-p-a'));
    expect(row.getByTestId('dr-plan-rpo')).toHaveTextContent('1 hr 30 min');
    expect(row.getByTestId('dr-plan-rto')).toHaveTextContent('Not reported');
  });
});

describe('pages and columns of the plans', () => {
  beforeEach(() => {
    answers['/dr/plans'] = () => json({ data: Array.from({ length: 60 }, (_, i) => plan(`p-${String(i).padStart(2, '0')}`)) });
  });

  it('shows a page at a time, and a link opens the page it names', async () => {
    await open('');
    expect(rowTexts('Plans')).toHaveLength(50);
    fireEvent.click(screen.getByTestId('dr-plans-pager-next'));
    expect(rowTexts('Plans')).toHaveLength(10);
    expect(window.location.hash).toContain('plans.page=2');
    const link = window.location.hash;
    // A refresh keeps the place.
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(rowTexts('Plans')).toHaveLength(10);
    cleanup();
    await open(link);
    expect(rowTexts('Plans')).toHaveLength(10);
  });

  it('goes to the first page when the search changes', async () => {
    await open('#plans.page=2');
    const search = screen.getByRole('textbox', { name: 'Search plans' });
    fireEvent.change(search, { target: { value: 'Plan p-0' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(rowTexts('Plans')).toHaveLength(10);
    expect(window.location.hash).not.toContain('plans.page');
  });

  it('hides a column that is unticked, but never the name', async () => {
    await open('');
    fireEvent.click(screen.getByTestId('dr-plans-columns-trigger'));
    fireEvent.click(within(await screen.findByTestId('dr-plans-columns-option-updated')).getByRole('checkbox'));
    expect(screen.queryByRole('columnheader', { name: /Updated/ })).toBeNull();
    expect(screen.getByRole('columnheader', { name: /Name/ })).toBeInTheDocument();
  });

  it('shows the list for an order, a page size and a status it does not know', async () => {
    await open('#plans.sort=nonsense.asc&plans.size=7&status=nonsense');
    expect(rowTexts('Plans')).toHaveLength(50);
  });
});

/** Executions `newest` down to 1, answered in parts of `size` rows with a cursor. */
const inParts = (newest: number, size: number) => {
  const all = Array.from({ length: newest }, (_, i) => execution(newest - i));
  const part = (from: number) => () => json({
    data: all.slice(from, from + size),
    page: { hasMore: from + size < newest, nextCursor: from + size < newest ? `c-${from + size}` : null },
  });
  answers['/dr/executions?limit=100'] = part(0);
  for (let from = size; from < newest; from += size) answers[`/dr/executions?limit=100&cursor=c-${from}`] = part(from);
};

describe('the order of the executions', () => {
  it('sorts what was read completely, and keeps the order in the address behind an open execution', async () => {
    answers['/dr/executions?limit=100'] = () => json({
      data: [execution(3, { status: 'failed' }), execution(2, { status: 'aborted' }), execution(1, { status: 'completed' })], page: { hasMore: false, nextCursor: null },
    });
    await open('#executions');
    expect(rowTexts('Executions')).toEqual(['e-3', 'e-2', 'e-1']);
    fireEvent.click(screen.getByTestId('dr-executions-table-sort-status'));
    expect(rowTexts('Executions')).toEqual(['e-2', 'e-1', 'e-3']);
    fireEvent.click(screen.getByTestId('dr-executions-inline-view-e-1'));
    expect(await screen.findByText('Viewing e-1')).toBeInTheDocument();
    expect(window.location.hash).toMatch(/^#executions\/e-1&.*runs\.sort=status\.asc/);
    fireEvent.click(screen.getByRole('button', { name: 'Close view' }));
    expect(rowTexts('Executions')).toEqual(['e-2', 'e-1', 'e-3']);
  });

  it('offers no order over a part, says why, and never counts the part as all', async () => {
    inParts(4, 2);
    await open('#executions&runs.sort=status.asc');
    expect(rowTexts('Executions')).toEqual(['e-4', 'e-3']);
    expect(screen.queryByTestId('dr-executions-table-sort-status')).toBeNull();
    expect(screen.getByTestId('dr-executions-table-sort-disabled-status')).toHaveTextContent('Load all rows to sort them.');
    expect(screen.getByText('Showing the newest 2 executions.')).toBeInTheDocument();
    expect(screen.getByTestId('dr-executions-sort-hint')).toHaveTextContent('Load all rows to sort them.');
    expect(screen.getByTestId('dr-executions-pager-range')).not.toHaveTextContent('of');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })));
    // By status: aborted, completed, failed.
    expect(rowTexts('Executions')).toEqual(['e-2', 'e-3', 'e-4', 'e-1']);
    expect(screen.getByTestId('dr-executions-table-sort-status')).toBeInTheDocument();
    expect(screen.queryByTestId('dr-executions-sort-hint')).toBeNull();
  });
});

describe('an order that has to wait for the older executions', () => {
  /** The execution that took longest: 50 n modulo 131 is largest for it. */
  const longest = (count: number) => Array.from({ length: count }, (_, i) => i + 1).sort((a, b) => ((b * 50) % 131) - ((a * 50) % 131))[0];
  const loadMore = () => act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })));

  it('is not in the address meanwhile, is announced, and comes back once everything is read', async () => {
    inParts(130, 100);
    await open('#executions&runs.sort=duration.desc');
    expect(rowTexts('Executions')[0]).toBe('e-130');
    expect(window.location.hash).not.toContain('runs.sort');
    expect(screen.getByTestId('dr-executions-sort-hint')).toHaveTextContent('The chosen order comes back once all are loaded.');
    await loadMore();
    expect(rowTexts('Executions')[0]).toBe(`e-${longest(130)}`);
    expect(window.location.hash).toContain('runs.sort=duration.desc');
  });

  it('survives an execution that is opened meanwhile, and wins over the order the person has saved', async () => {
    await open('#executions');
    fireEvent.click(screen.getByTestId('dr-executions-table-sort-status'));
    cleanup();
    inParts(130, 100);
    await open('#executions&runs.sort=duration.desc');
    fireEvent.click(screen.getByTestId('dr-executions-inline-view-e-130'));
    await go(window.location.hash);
    fireEvent.click(await screen.findByRole('button', { name: 'Close view' }));
    await go(window.location.hash);
    await loadMore();
    expect(rowTexts('Executions')[0]).toBe(`e-${longest(130)}`);
  });

  it('comes back when a refresh finds more behind a list that was read to its end', async () => {
    inParts(100, 100);
    await open('#executions');
    fireEvent.click(screen.getByTestId('dr-executions-table-sort-duration'));
    inParts(101, 100);
    // An older one came into the list: the newest hundred stay as they were.
    const shown = Array.from({ length: 100 }, (_, i) => execution(100 - i));
    answers['/dr/executions?limit=100'] = () => json({ data: shown, page: { hasMore: true, nextCursor: 'c-100' } });
    answers['/dr/executions?limit=100&cursor=c-100'] = () => json({ data: [execution(0)], page: { hasMore: false, nextCursor: null } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(screen.getByText('Showing the newest 100 executions.')).toBeInTheDocument();
    expect(screen.queryByTestId('dr-executions-table-sort-duration')).toBeNull();
    await loadMore();
    expect(window.location.hash).toContain('runs.sort=duration.asc');
    expect(rowTexts('Executions')[0]).toBe('e-0');
  });

  it('is forgotten with a link that names another filter and no order', async () => {
    inParts(130, 100);
    answers['/dr/executions?limit=100&status=failed'] = () => json({ data: [execution(4), execution(7)], page: { hasMore: false, nextCursor: null } });
    await open('#executions&runs.sort=duration.desc');
    await go('#executions&status=failed');
    await waitFor(() => expect(rowTexts('Executions')).toEqual(['e-4', 'e-7']));
    expect(window.location.hash).not.toContain('runs.sort');
  });
});

it('starts at the first page when a filter is chosen after the first read failed', async () => {
  answers['/dr/executions?limit=100'] = () => json({}, 500);
  answers['/dr/executions?limit=100&status=failed'] = () => json({
    data: Array.from({ length: 60 }, (_, i) => execution(1000 - i, { status: 'failed' })), page: { hasMore: false, nextCursor: null },
  });
  window.history.replaceState(null, '', '/dr#executions&runs.page=2');
  render(<DRDashboard />);
  await screen.findByTestId('dr-executions-load-failed');
  fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
  await screen.findByRole('table');
  expect(rowTexts('Executions')[0]).toBe('e-1000');
});

describe('a link with a filter and a page, pasted while another filter is shown', () => {
  it('opens that page of the executions', async () => {
    const failed = Array.from({ length: 60 }, (_, i) => execution(1000 - i, { status: 'failed' }));
    answers['/dr/executions?limit=100&status=failed'] = () => json({ data: failed, page: { hasMore: false, nextCursor: null } });
    await open('#executions');
    await go('#executions&status=failed&runs.page=2');
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-950'));
    expect(window.location.hash).toContain('runs.page=2');
  });

  it('opens that page of the plans', async () => {
    answers['/dr/plans'] = () => json({ data: Array.from({ length: 60 }, (_, i) => plan(`p-${i}`, { status: 'draft' })) });
    await open('');
    await go('#status=draft&plans.page=2');
    expect(rowTexts('Plans')).toHaveLength(10);
    expect(window.location.hash).toContain('plans.page=2');
  });
});

describe('the pages of the executions', () => {
  it('goes on reading behind the last page that is loaded', async () => {
    inParts(250, 100);
    await open('#executions');
    const next = () => act(async () => fireEvent.click(screen.getByTestId('dr-executions-pager-next')));
    await next();
    expect(rowTexts('Executions')[0]).toBe('e-200');
    expect(calls('/dr/executions?limit=100&cursor=c-100')).toBe(0);
    await next();
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-150'));
    expect(calls('/dr/executions?limit=100&cursor=c-100')).toBe(1);
    expect(calls('/dr/executions?limit=100&cursor=c-200')).toBe(0);
  });

  it('opens the page a link names, also one behind the first part', async () => {
    inParts(250, 100);
    await open('#executions&runs.page=5');
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-50'));
    expect(window.location.hash).toContain('runs.page=5');
  });

  it('keeps the page when more is loaded, the list is refreshed and an execution is opened', async () => {
    inParts(150, 100);
    answers['/dr/executions?limit=150'] = () => json({
      data: Array.from({ length: 150 }, (_, i) => execution(150 - i)), page: { hasMore: false, nextCursor: null },
    });
    await open('#executions&runs.page=2');
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-100'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })));
    expect(rowTexts('Executions')[0]).toBe('e-100');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(rowTexts('Executions')[0]).toBe('e-100');
    expect(new Set(rowTexts('Executions')).size).toBe(50);
    fireEvent.click(screen.getByTestId('dr-executions-inline-view-e-90'));
    fireEvent.click(await screen.findByRole('button', { name: 'Close view' }));
    expect(rowTexts('Executions')[0]).toBe('e-100');
  });

  it('starts at the first page when another filter is chosen', async () => {
    inParts(150, 100);
    answers['/dr/executions?limit=100&status=failed'] = () => json({ data: [execution(9, { status: 'failed' })], page: { hasMore: false, nextCursor: null } });
    await open('#executions&runs.page=2');
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-100'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'failed' } });
    await waitFor(() => expect(rowTexts('Executions')).toEqual(['e-9']));
    expect(window.location.hash).not.toContain('runs.page');
  });

  it('stays on a page whose older part cannot be read, and says so', async () => {
    inParts(250, 100);
    answers['/dr/executions?limit=100&cursor=c-100'] = () => json({}, 500);
    await open('#executions&runs.page=2');
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-200'));
    await act(async () => fireEvent.click(screen.getByTestId('dr-executions-pager-next')));
    const failed = await screen.findByTestId('dr-executions-more-failed');
    expect(calls('/dr/executions?limit=100&cursor=c-100')).toBe(1);
    inParts(250, 100);
    await act(async () => fireEvent.click(within(failed).getByRole('button', { name: 'Retry' })));
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-150'));
  });

  it('reads on for a page asked for after an older part could not be read', async () => {
    inParts(250, 100);
    const works = answers['/dr/executions?limit=100&cursor=c-100']!;
    answers['/dr/executions?limit=100&cursor=c-100'] = () => json({}, 500);
    await open('#executions&runs.page=2');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })));
    await screen.findByTestId('dr-executions-more-failed');
    answers['/dr/executions?limit=100&cursor=c-100'] = works;
    await act(async () => fireEvent.click(screen.getByTestId('dr-executions-pager-next')));
    await waitFor(() => expect(rowTexts('Executions')[0]).toBe('e-150'));
    expect(screen.queryByTestId('dr-executions-more-failed')).toBeNull();
  });

  it('keeps the chosen order when a new execution comes into a list that was read completely', async () => {
    const all = (newest: number, count: number, more: boolean) => () => json({
      data: Array.from({ length: count }, (_, i) => execution(newest - i)), page: { hasMore: more, nextCursor: more ? 'c-x' : null },
    });
    inParts(130, 100);
    await open('#executions');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Load more' })));
    fireEvent.click(screen.getByTestId('dr-executions-table-sort-started'));
    expect(rowTexts('Executions')[0]).toBe('e-1');
    answers['/dr/executions?limit=130'] = all(131, 130, true);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' })));
    expect(calls('/dr/executions?limit=130')).toBe(1);
    expect(rowTexts('Executions')[0]).toBe('e-1');
    expect(window.location.hash).toContain('runs.sort=started.asc');
    expect(screen.getByTestId('dr-executions-pager-range')).toHaveTextContent('131');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});
