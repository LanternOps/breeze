import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn(() => true) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: false, loaded: true }),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, status = 200): Response =>
  ({ ok: status < 300, status, json: async () => payload }) as unknown as Response;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.now();
/** Waiting requests of two organizations in turn, newest first. */
const makeRows = (length: number) => Array.from({ length }, (_, i) => ({
  id: uuid(i),
  intentId: uuid(1000 + i),
  requestingClientLabel: 'MCP',
  requestingMachineLabel: null,
  actionLabel: `Action ${i}`,
  actionToolName: `tool_${i}`,
  actionArguments: {},
  riskTier: 'medium',
  riskSummary: 'summary',
  customerTenant: null,
  status: 'pending',
  createdAt: new Date(NOW - i * 60_000).toISOString(),
  expiresAt: new Date(NOW + (100 - i) * 60_000).toISOString(),
  decidedAt: null,
  decisionReason: null,
  executionId: null,
  approvalScope: 'supervised',
  isRecursive: false,
  orgId: i % 2 ? 'org-1' : 'org-2',
  orgName: i % 2 ? 'Example Org' : 'Other Org',
}));
let ROWS = makeRows(30);

let listStatus = 200;

/** The server: pages by offset; search and organization are no parameters of it. */
function serve(url: string): Response {
  const parsed = new URL(url, 'http://local');
  if (parsed.pathname.endsWith('/count')) return response({ count: ROWS.length });
  if (!parsed.pathname.endsWith('/approvals/pending')) return response({});
  const q = parsed.searchParams;
  if (listStatus !== 200) return response({ error: 'down' }, listStatus);
  const all = q.get('sort') === 'expiringSoonest' ? [...ROWS].reverse() : ROWS;
  const start = Number(q.get('cursor') ?? 0);
  const limit = Number(q.get('limit'));
  return response({ approvals: all.slice(start, start + limit), nextCursor: start + limit < all.length ? String(start + limit) : null });
}

const pickOrg = (orgId: string | null) => useOrgStore.setState({
  currentOrgId: orgId, allOrgs: orgId === null, organizationsLoaded: true,
  organizations: [{ id: 'org-1', name: 'Example Org' }, { id: 'org-3', name: 'Quiet Org' }],
} as never);
const show = async () => {
  render(<ApprovalsInbox />);
  await screen.findByTestId('approvals-filters');
};

beforeEach(() => {
  listStatus = 200;
  ROWS = makeRows(30);
  pickOrg(null);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => serve(String(url)));
});
afterEach(() => vi.useRealTimers());

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ApprovalsInbox: search and the organization filter look at the loaded requests', () => {
  it('says so while more are waiting, in the counts, under the filter and when nothing matches', async () => {
    await show();
    expect(within(screen.getByTestId('approvals-filter-org')).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'All organizations (25 loaded)', 'Example Org (13 loaded)', 'Other Org (12 loaded)',
    ]);
    expect(screen.queryByTestId('approvals-loaded-only')).toBeNull();
    fireEvent.change(screen.getByTestId('approvals-filter-search'), { target: { value: 'Action 0' } });
    expect(screen.getByTestId('approvals-loaded-only')).toHaveTextContent('Only the 25 loaded requests are searched. More are waiting.');
    expect(screen.getByTestId('approvals-filtered-empty')).toHaveTextContent('None of the 25 loaded requests matches. More are waiting: load more to look at them too.');

    fireEvent.click(screen.getByTestId('approvals-load-more'));
    expect(await screen.findByTestId(`approval-row-${uuid(0)}`)).toBeInTheDocument();
    // Everything is loaded: nothing is left out any more.
    expect(screen.queryByTestId('approvals-loaded-only')).toBeNull();
    expect(screen.getByTestId('approvals-filter-org')).toHaveTextContent('All organizations (30)');
  });
});

describe('ApprovalsInbox: whose requests are listed', () => {
  it('says that the list is of every organization, and narrows it to the one in the header when asked', async () => {
    pickOrg('org-1');
    await show();
    const note = screen.getByTestId('approvals-all-organizations');
    expect(note).toHaveTextContent('Requests of all organizations are listed, not only those of Example Org.');
    fireEvent.click(within(note).getByRole('button', { name: 'Show only Example Org' }));
    expect(screen.getByTestId('approvals-filter-org')).toHaveValue('org-1');
    expect(screen.queryAllByTestId(/^approval-row-/)).toHaveLength(13);
    expect(screen.queryByTestId('approvals-all-organizations')).toBeNull();
    expect(screen.getByTestId('approvals-filter-org')).toHaveFocus();
  });

  it('does not say so while only a third organization is listed', async () => {
    pickOrg('org-1');
    await show();
    fireEvent.change(screen.getByTestId('approvals-filter-org'), { target: { value: 'org-2' } });
    expect(screen.queryByTestId('approvals-all-organizations')).toBeNull();
  });

  it('an organization without a loaded request is not offered as a filter', async () => {
    pickOrg('org-3');
    await show();
    const note = screen.getByTestId('approvals-all-organizations');
    expect(note).toHaveTextContent('not only those of Quiet Org');
    expect(within(note).queryByRole('button')).toBeNull();
  });

  it('says nothing on "All organizations"', async () => {
    await show();
    expect(screen.queryByTestId('approvals-all-organizations')).toBeNull();
  });
});

describe('ApprovalsInbox: a refresh that failed', () => {
  it('says how old the requests on screen are, and goes when a later one works', async () => {
    vi.useFakeTimers();
    render(<ApprovalsInbox />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.queryByTestId('approvals-stale')).toBeNull();

    listStatus = 503;
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(screen.queryAllByTestId(/^approval-row-/).length).toBeGreaterThan(0);
    expect(screen.getByTestId('approvals-stale')).toHaveTextContent(/The list could not be refreshed\. It was last read 5 min(utes)? ago/);

    listStatus = 200;
    fireEvent.click(screen.getByTestId('approvals-stale-retry'));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.queryByTestId('approvals-stale')).toBeNull();
  });
});
