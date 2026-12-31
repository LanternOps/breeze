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
  id: `e-${n}`, planId: 'p-a', executionType: 'rehearsal', status: 'completed', initiatedBy: null,
  startedAt: new Date(Date.UTC(2026, 2, 29) + n * 60_000).toISOString(), completedAt: null,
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
