import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
const scrolled = vi.hoisted(() => vi.fn((_el: HTMLElement) => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: scrolled }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/hooks/useEventStream', () => ({
  useEventStream: () => ({ connected: true, subscribe: vi.fn(), unsubscribe: vi.fn() }),
}));
vi.mock('../../stores/featuresStore', () => ({
  useAiAgentsPolicyDecideGate: () => ({ enabled: false, loaded: true }),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../ai/ScriptProposalApprovalCard', () => ({
  default: ({ proposalId, onDismissError }: { proposalId: string; onDismissError?: () => void }) => (
    <button type="button" data-testid="proposal-card" onClick={onDismissError}>{proposalId}</button>
  ),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, status = 200): Response =>
  ({ ok: status < 300, status, json: async () => payload }) as unknown as Response;

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const intent = (n: number) => uuid(1000 + n);
const NOW = Date.now();
type Row = Record<string, unknown> & { id: string; intentId: string | null };
/** Newest first; the newest expires last. Two organizations in turn. */
const makeRows = (length: number): Row[] => Array.from({ length }, (_, i) => ({
  id: uuid(i),
  intentId: intent(i),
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
  expiresAt: new Date(NOW + (200 - i) * 60_000).toISOString(),
  decidedAt: null,
  decisionReason: null,
  executionId: null,
  approvalScope: 'supervised',
  isRecursive: false,
  orgId: i % 2 ? 'org-1' : 'org-2',
  orgName: i % 2 ? 'Example Org' : 'Other Org',
}));
let ROWS: Row[] = [];

function serve(url: string): Response {
  const parsed = new URL(url, 'http://local');
  if (parsed.pathname.endsWith('/status')) return response({ error: 'not found' }, 404);
  if (parsed.pathname.endsWith('/count')) return response({ count: ROWS.length });
  if (!parsed.pathname.endsWith('/approvals/pending')) return response({});
  const q = parsed.searchParams;
  if (q.has('intentId')) return response({ approvals: ROWS.filter((r) => r.intentId === q.get('intentId')), nextCursor: null });
  if (q.has('approvalId')) return response({ approvals: ROWS.filter((r) => r.id === q.get('approvalId')), nextCursor: null });
  const all = q.get('sort') === 'expiringSoonest' ? [...ROWS].reverse() : ROWS;
  const start = Number(q.get('cursor') ?? 0);
  const limit = Number(q.get('limit'));
  return response({ approvals: all.slice(start, start + limit), nextCursor: start + limit < all.length ? String(start + limit) : null });
}

const open = async (hash: string) => {
  window.history.replaceState(window.history.state, '', `/approvals${hash}`);
  render(<ApprovalsInbox />);
  await screen.findByTestId('approvals-filters');
};
const follow = (hash: string) => act(async () => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const rows = () => screen.queryAllByTestId(/^approval-row-/).map((el) => el.dataset.testid!.replace('approval-row-', ''));
const listReads = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => /pending\?limit/.test(url));
const org = () => screen.getByTestId('approvals-filter-org');
const search = () => screen.getByTestId('approvals-filter-search');

beforeEach(() => {
  ROWS = makeRows(6);
  window.history.replaceState(null, '', '/approvals');
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true,
    organizations: [{ id: 'org-1', name: 'Example Org' }, { id: 'org-3', name: 'Quiet Org' }],
  } as never);
  scrolled.mockClear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url) => serve(String(url)));
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('Action approvals keeps what was chosen in the address', () => {
  it('shows the same list again after the person opened a ticket and went back', async () => {
    await open('');
    fireEvent.change(org(), { target: { value: 'org-1' } });
    fireEvent.change(search(), { target: { value: 'action, 3 ' } });
    fireEvent.change(search(), { target: { value: 'Action' } });
    fireEvent.click(screen.getByTestId('approvals-sort-newest'));
    await waitFor(() => expect(rows()).toEqual([uuid(1), uuid(3), uuid(5)]));
    expect(window.location.hash).toBe('#org=org-1&q=Action&sort=newest');

    cleanup();
    fetchMock.mockClear();
    await open(window.location.hash);
    expect(org()).toHaveValue('org-1');
    expect(search()).toHaveValue('Action');
    expect(screen.getByTestId('approvals-sort-newest')).toHaveAttribute('aria-pressed', 'true');
    expect(rows()).toEqual([uuid(1), uuid(3), uuid(5)]);
    expect(listReads()).toEqual(['/approvals/pending?limit=25&sort=newest']);
  });

  it('keeps a search with a comma and spaces as it was typed', async () => {
    await open('');
    fireEvent.change(search(), { target: { value: 'a, b ' } });
    expect(search()).toHaveValue('a, b ');
  });

  it('leaves no trace of a filter that was taken off, and adds no step for Back', async () => {
    const steps = window.history.length;
    await open('#org=org-1&q=Action');
    fireEvent.click(screen.getByTestId('approvals-clear-filters'));
    expect(window.location.hash).toBe('');
    expect(rows()).toHaveLength(6);
    expect(window.history.length).toBe(steps);
  });

  it('only the filters go: a request that the address names and that was just decided is not read again', async () => {
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') ROWS = ROWS.filter((row) => row.id !== uuid(2));
      return serve(String(url));
    });
    await open(`#approval-${uuid(2)}`);
    fireEvent.change(search(), { target: { value: 'Action 2' } });
    expect(rows()).toEqual([uuid(2)]);
    fireEvent.click(screen.getByTestId(`approval-deny-${uuid(2)}`));
    fireEvent.click(screen.getByTestId(`approval-deny-confirm-${uuid(2)}`));
    await waitFor(() => expect(rows()).toEqual([]));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    fetchMock.mockClear();
    fireEvent.click(screen.getByTestId('approvals-clear-filters'));
    await waitFor(() => expect(rows()).toHaveLength(5));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('approvalId='))).toEqual([]);
    expect(screen.queryByTestId('approval-intent-gone-notice')).toBeNull();
  });

  it('takes an order that it does not know as the usual one', async () => {
    await open('#sort=name');
    expect(screen.getByTestId('approvals-sort-expiring')).toHaveAttribute('aria-pressed', 'true');
    expect(listReads()).toEqual(['/approvals/pending?limit=25&sort=expiringSoonest']);
  });

  it('follows an address with another order, and reads the list in it', async () => {
    await open('');
    await follow('#sort=newest');
    await waitFor(() => expect(rows()[0]).toBe(uuid(0)));
    expect(listReads().at(-1)).toBe('/approvals/pending?limit=25&sort=newest');
  });

  it('reads the list once, in the order of the address, on a page that the server rendered', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    window.history.replaceState(null, '', '/approvals#org=org-1&sort=newest');
    container.innerHTML = renderToString(<ApprovalsInbox />);
    const complained = vi.spyOn(console, 'error');
    render(<ApprovalsInbox />, { container, hydrate: true });
    await screen.findByTestId('approvals-filters');
    expect(org()).toHaveValue('org-1');
    expect(listReads()).toEqual(['/approvals/pending?limit=25&sort=newest']);
    expect(complained).not.toHaveBeenCalled();
    complained.mockRestore();
  });

  it('names an organization that has no loaded request, and never calls it "All organizations"', async () => {
    await open('#org=org-3');
    expect(within(org()).getByRole('option', { selected: true })).toHaveTextContent('Quiet Org (0 pending)');
    expect(screen.getByTestId('approvals-filtered-empty')).toBeInTheDocument();
  });

  it('lists only the requests without an organization when that is chosen', async () => {
    ROWS = [...makeRows(2), { ...makeRows(3)[2]!, orgId: null, orgName: null }];
    await open('');
    const option = within(org()).getByRole('option', { name: 'Unknown organization (1 pending)' });
    fireEvent.change(org(), { target: { value: (option as HTMLOptionElement).value } });
    expect(rows()).toEqual([uuid(2)]);
    expect(window.location.hash).toBe('#org=none');
  });

  it('loads as many requests again as were on screen', async () => {
    ROWS = makeRows(90);
    await open('');
    for (const shown of [50, 75]) {
      fireEvent.click(screen.getByTestId('approvals-load-more'));
      await waitFor(() => expect(rows()).toHaveLength(shown));
    }
    fireEvent.change(search(), { target: { value: 'Action 20' } });
    expect(rows()).toEqual([uuid(20)]);

    cleanup();
    await open(window.location.hash);
    expect(rows()).toEqual([uuid(20)]);
    fireEvent.click(screen.getByTestId('approvals-clear-filters'));
    expect(rows().length).toBe(75);
    // The next page goes on where the loaded ones end.
    fireEvent.click(screen.getByTestId('approvals-load-more'));
    await waitFor(() => expect(rows()).toHaveLength(90));
  });

  const loadFifty = async () => {
    ROWS = makeRows(90);
    await open('');
    fireEvent.click(screen.getByTestId('approvals-load-more'));
    await waitFor(() => expect(rows()).toHaveLength(50));
  };

  it('loads as many again when the first read after Back failed and the next one works', async () => {
    await loadFifty();
    cleanup();
    vi.useFakeTimers();
    try {
      let refused = false;
      fetchMock.mockImplementation(async (url) => {
        if (refused || !String(url).includes('pending?limit')) return serve(String(url));
        refused = true;
        return response({}, 500);
      });
      render(<ApprovalsInbox />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(rows()).toHaveLength(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
      expect(rows()).toHaveLength(50);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads as many again when Back returns to the entry from another order', async () => {
    await loadFifty();
    const before = window.history.state;
    await act(async () => window.history.pushState(null, '', '/approvals#sort=newest'));
    await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(rows()).toHaveLength(25));
    await act(async () => {
      window.history.replaceState(before, '', '/approvals');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(rows()).toHaveLength(50));
  });

  it('loads as many again after a link was followed from the longer list', async () => {
    await loadFifty();
    await act(async () => {
      window.history.pushState(null, '', `/approvals#intent-${intent(80)}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    cleanup();
    await open(window.location.hash);
    expect(rows()).toHaveLength(50);
  });
});

// Every writer: lib/chatToolApproval (#approval-), the notifications, runs, flows,
// operator tasks, Wisp and the MCP server (#intent-), the chat, the script record,
// the author's notification and the assistant's tool (#proposal-).
describe('An address that names one request', () => {
  const highlighted = (id: string) => screen.getByTestId(`approval-row-${id}`).className.includes('ring-2');

  it.each([
    ['the intent alone', `#intent-${intent(2)}`],
    ['the intent in capitals of the prefix', `#INTENT-${intent(2)}`],
    ['the intent before a filter', `#intent-${intent(2)}&org=org-2&sort=newest`],
    ['the intent after a filter', `#org=org-2&q=Action&intent-${intent(2)}`],
    ['the request alone', `#approval-${uuid(2)}`],
    ['the request beside a search', `#approval-${uuid(2)}&q=Action`],
  ])('shows it: %s', async (_name, hash) => {
    await open(hash);
    await waitFor(() => expect(highlighted(uuid(2))).toBe(true));
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.calls[0]![0]).toBe(screen.getByTestId(`approval-row-${uuid(2)}`));
    expect(window.location.hash).toBe(hash);
  });

  it.each([`#proposal-${uuid(7)}`, `#proposal-${uuid(7)}&org=org-1`, `#org=org-1&proposal-${uuid(7)}`])(
    'opens the script proposal: %s', async (hash) => {
      await open(hash);
      expect(screen.getByTestId('proposal-card')).toHaveTextContent(uuid(7));
    });

  it('does not take text in a search for a request', async () => {
    await open(`#q=intent-${intent(2)}`);
    expect(search()).toHaveValue(`intent-${intent(2)}`);
    expect(screen.queryByTestId('approval-intent-gone-notice')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('intentId='))).toBe(false);
  });

  it('wins over a filter in the same address that would hide it', async () => {
    await open(`#intent-${intent(2)}&org=org-1&sort=newest`);
    await waitFor(() => expect(highlighted(uuid(2))).toBe(true));
    expect(org()).toHaveValue('');
    expect(window.location.hash).toBe(`#intent-${intent(2)}&sort=newest`);
  });

  it('shows one that is not on the loaded page, also beside a filter', async () => {
    ROWS = makeRows(60);
    await open(`#intent-${intent(1)}&org=org-1`);
    await waitFor(() => expect(highlighted(uuid(1))).toBe(true));
    expect(org()).toHaveValue('org-1');
  });

  it('leaves the address once the person filters it away, so that Back keeps the filter', async () => {
    await open(`#intent-${intent(2)}`);
    await waitFor(() => expect(highlighted(uuid(2))).toBe(true));
    fireEvent.change(org(), { target: { value: 'org-2' } });
    expect(window.location.hash).toBe(`#intent-${intent(2)}&org=org-2`);
    fireEvent.change(org(), { target: { value: 'org-1' } });
    expect(window.location.hash).toBe('#org=org-1');
    expect(rows()).toHaveLength(3);
  });

  it('keeps the filter when the notice about a request that is gone is dismissed', async () => {
    await open(`#intent-${uuid(99)}&org=org-1`);
    fireEvent.click(await screen.findByTestId('approval-intent-gone-dismiss'));
    expect(window.location.hash).toBe('#org=org-1');
    expect(org()).toHaveValue('org-1');
  });

  it('keeps the filter when a proposal that cannot be shown is dismissed', async () => {
    await open(`#proposal-${uuid(7)}&q=Action`);
    fireEvent.click(screen.getByTestId('proposal-card'));
    expect(screen.queryByTestId('proposal-card')).toBeNull();
    expect(window.location.hash).toBe('#q=Action');
  });

  it('a link that is followed while the page is open shows its request', async () => {
    await open('#org=org-1');
    await follow(`#intent-${intent(2)}`);
    await waitFor(() => expect(highlighted(uuid(2))).toBe(true));
    expect(org()).toHaveValue('');
  });

  it('a link that is followed from another order scrolls to its request once the list is there again', async () => {
    await open('#sort=newest');
    await follow(`#intent-${intent(2)}`);
    await waitFor(() => expect(highlighted(uuid(2))).toBe(true));
    expect(rows()[0]).toBe(uuid(5));
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.calls[0]![0]).toBe(screen.getByTestId(`approval-row-${uuid(2)}`));
  });

  it('the same link followed again shows its request again', async () => {
    await open(`#intent-${intent(2)}`);
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(1));
    fireEvent.change(org(), { target: { value: 'org-2' } });
    await follow(`#intent-${intent(2)}`);
    await waitFor(() => expect(scrolled).toHaveBeenCalledTimes(2));
    expect(org()).toHaveValue('');
  });

  it('keeps what the person typed while the request was still being read', async () => {
    ROWS = makeRows(60);
    let answer = () => {};
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('intentId=')) await new Promise<void>((resolve) => { answer = resolve; });
      return serve(String(url));
    });
    await open(`#intent-${intent(1)}`);
    fireEvent.change(search(), { target: { value: 'Action 40' } });
    await act(async () => answer());
    expect(search()).toHaveValue('Action 40');
    expect(rows()).toEqual([uuid(40)]);
    expect(window.location.hash).toBe('#q=Action%2040');
  });

  it('the mark around it goes after a moment, also when the person types meanwhile', async () => {
    vi.useFakeTimers();
    try {
      window.history.replaceState(null, '', `/approvals#intent-${intent(2)}`);
      render(<ApprovalsInbox />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(highlighted(uuid(2))).toBe(true);
      fireEvent.change(search(), { target: { value: 'Action' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
      expect(highlighted(uuid(2))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
