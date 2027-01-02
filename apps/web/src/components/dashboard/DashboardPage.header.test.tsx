import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DashboardPage from './DashboardPage';

const state = vi.hoisted(() => ({ ticks: [] as number[] }));

vi.mock('../../stores/auth', () => ({
  useAuthStore: Object.assign((select = (s: any) => s) => select({ user: { name: 'Test User' } }), { getState: () => ({}), subscribe: () => () => {} }),
  registerOrgIdProvider: vi.fn(),
  fetchAndApplyPreferences: async () => {},
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (fn: any) => fn({ currentOrgId: 'org' }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
vi.mock('../../hooks/useDashboardQuery', () => ({
  useDashboardQuery: (path: string, tick: number) => {
    if (path === '/devices/stats') state.ticks.push(tick);
    return { data: null, unavailable: true, isLoading: false, isFetching: false, error: null };
  },
}));
vi.mock('./KpiStrip', () => ({ default: () => null }));
vi.mock('./AlertsFeed', () => ({ default: () => null }));
vi.mock('./FleetStatusCard', () => ({ default: () => null }));
vi.mock('./RecentActivity', () => ({ default: () => null }));
vi.mock('./DashboardGroupsCard', () => ({ default: () => null }));

beforeEach(() => {
  state.ticks = [];
});

describe('the header of the dashboard', () => {
  it('is the page header: the greeting as the one title, with Refresh beside it', () => {
    render(<DashboardPage />);
    const header = within(screen.getByTestId('dashboard-header'));
    const title = header.getByRole('heading', { level: 1 });
    expect(title).toBe(screen.getByTestId('dashboard-heading'));
    expect(title).toHaveTextContent(/, Test$/);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    fireEvent.click(header.getByRole('button', { name: 'Refresh dashboard' }));
    expect(state.ticks.at(-1)).toBe(5);
  });
});
