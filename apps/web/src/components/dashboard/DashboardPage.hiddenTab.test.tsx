import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DashboardPage from './DashboardPage';

const state = vi.hoisted(() => ({ ticks: {} as Record<string, number[]> }));

vi.mock('../../stores/auth', () => ({ useAuthStore: Object.assign((select = (s: any) => s) => select({ user: { name: 'Test', permissions: [] } }), { getState: () => ({}), subscribe: () => () => {} }), fetchAndApplyPreferences: async () => {} }));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (fn: any) => fn({ currentOrgId: 'org' }) }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: { getState: () => ({ setPageContext: vi.fn() }) } }));
vi.mock('../../hooks/useDashboardQuery', () => ({
  useDashboardQuery: (path: string, tick: number) => {
    const seen = (state.ticks[path] ??= []);
    if (seen[seen.length - 1] !== tick) seen.push(tick); // a new tick is a new request
    return { data: null, unavailable: true, isLoading: false, isFetching: false, error: null };
  },
}));
vi.mock('./KpiStrip', () => ({ default: () => null }));
vi.mock('./AlertsFeed', () => ({ default: () => null }));
vi.mock('./FleetStatusCard', () => ({ default: () => null }));
vi.mock('./SecurityPostureCard', () => ({ default: () => null }));
vi.mock('./PatchComplianceCard', () => ({ default: () => null }));
vi.mock('./VulnerabilitiesCard', () => ({ default: () => null }));
vi.mock('./RecentActivity', () => ({ default: () => null }));

let hidden = false;
const show = (visible: boolean) => act(async () => {
  hidden = !visible;
  document.dispatchEvent(new Event('visibilitychange'));
});
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const reads = (path: string) => state.ticks[path]!.length;

beforeEach(() => {
  vi.useFakeTimers();
  state.ticks = {};
  hidden = false;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('a hidden dashboard reads nothing; shown again, every card is read once', async () => {
  render(<DashboardPage />);
  await show(false);
  await wait(60 * 60_000);
  expect([reads('/devices/stats'), reads('/patches/compliance')]).toEqual([1, 1]);
  await show(true);
  expect([reads('/devices/stats'), reads('/patches/compliance')]).toEqual([2, 2]);
});

it('a short absence does not read the cards that refresh every five minutes', async () => {
  render(<DashboardPage />);
  await show(false);
  await wait(2 * 60_000);
  await show(true);
  expect([reads('/devices/stats'), reads('/patches/compliance')]).toEqual([2, 1]);
});
