import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsInbox from './ApprovalsInbox';
import { fetchWithAuth } from '../../stores/auth';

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
/** 30 waiting requests, newest first: the oldest (29) expires first. */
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
  orgId: 'org-1',
  orgName: 'Example Org',
}));
let ROWS = makeRows(30);

let linkStatus = 200;
let statusCode = 404;

/** The server: pages by offset, orders the whole set, reads one linked request. */
function serve(url: string): Response {
  const parsed = new URL(url, 'http://local');
  if (parsed.pathname.includes('/action-intents/')) return response({ error: 'x' }, statusCode);
  if (parsed.pathname.endsWith('/count')) return response({ count: ROWS.length });
  if (!parsed.pathname.endsWith('/approvals/pending')) return response({});
  const q = parsed.searchParams;
  const linked = q.get('intentId') ?? q.get('approvalId');
  if (linked) {
    if (linkStatus !== 200) return response({ error: 'down' }, linkStatus);
    return response({ approvals: ROWS.filter((r) => r.id === linked || r.intentId === linked), nextCursor: null });
  }
  const all = q.get('sort') === 'expiringSoonest' ? [...ROWS].reverse() : ROWS;
  const start = Number(q.get('cursor') ?? 0);
  const limit = Number(q.get('limit'));
  return response({ approvals: all.slice(start, start + limit), nextCursor: start + limit < all.length ? String(start + limit) : null });
}

const rowIds = () => screen.getAllByTestId(/^approval-row-/).map((el) => el.getAttribute('data-testid')!.replace('approval-row-', ''));

// The filter, the order and the open part of the page stand in the address.
beforeEach(() => window.history.replaceState(null, '', '/'));

describe('ApprovalsInbox: what the list and its links say was really read', () => {
  beforeEach(() => {
    linkStatus = 200;
    statusCode = 404;
    ROWS = makeRows(30);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url) => serve(String(url)));
  });
  afterEach(() => {
    vi.useRealTimers();
    window.location.hash = '';
  });

  it('"Expiring soonest" shows what expires first of everything waiting, not of the newest rows', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId(`approval-row-${uuid(29)}`);
    expect(rowIds()[0]).toBe(uuid(29));

    fireEvent.click(screen.getByTestId('approvals-load-more'));
    await screen.findByTestId(`approval-row-${uuid(0)}`);
    expect(rowIds()).toHaveLength(30);
  });

  it('a change of order starts at the first page of the new order and keeps the order buttons', async () => {
    render(<ApprovalsInbox />);
    await screen.findByTestId(`approval-row-${uuid(29)}`);
    fireEvent.click(screen.getByTestId('approvals-sort-newest'));
    expect(screen.getByTestId('approvals-sort-newest')).toBeInTheDocument();
    await screen.findByTestId(`approval-row-${uuid(0)}`);
    expect(rowIds()[0]).toBe(uuid(0));
    expect(screen.queryByTestId(`approval-row-${uuid(29)}`)).not.toBeInTheDocument();
  });

  it('an answer of the old order that comes late does not mix into the new one', async () => {
    let release: (r: Response) => void = () => {};
    render(<ApprovalsInbox />);
    await screen.findByTestId(`approval-row-${uuid(29)}`);
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
    fireEvent.click(screen.getByTestId('approvals-load-more'));
    fireEvent.click(screen.getByTestId('approvals-sort-newest'));
    await screen.findByTestId(`approval-row-${uuid(0)}`);
    await act(async () => release(response({ approvals: [ROWS[29]], nextCursor: null })));
    expect(rowIds()).toEqual(ROWS.slice(0, 25).map((r) => r.id));
    expect(screen.getByTestId('approvals-load-more')).toBeInTheDocument();
  });

  it.each([
    ['#intent-', uuid(1000)],
    ['#approval-', uuid(0)],
  ])('a %s link to a waiting request outside the loaded rows shows and highlights it', async (prefix, id) => {
    window.location.hash = `${prefix}${id}`;
    render(<ApprovalsInbox />);
    const row = await screen.findByTestId(`approval-row-${uuid(0)}`);
    await waitFor(() => expect(row.className).toMatch(/ring-2/));
    expect(screen.queryByTestId('approval-intent-gone-notice')).not.toBeInTheDocument();
    expect(rowIds()).toHaveLength(26);
  });

  it('a refresh keeps the linked request while it waits', async () => {
    vi.useFakeTimers();
    window.location.hash = `#intent-${uuid(1000)}`;
    render(<ApprovalsInbox />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(screen.getByTestId(`approval-row-${uuid(0)}`)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    expect(screen.getByTestId(`approval-row-${uuid(0)}`)).toBeInTheDocument();
  });

  it.each([
    ['the request', '#approval-', uuid(0), 500, 404],
    ['its status', '#intent-', uuid(7777), 200, 500],
  ])('a failed read of %s offers Retry and does not call it gone', async (_what, prefix, id, link, status) => {
    linkStatus = link;
    statusCode = status;
    window.location.hash = `${prefix}${id}`;
    render(<ApprovalsInbox />);
    await screen.findByTestId('approval-link-error');
    expect(screen.queryByTestId('approval-intent-gone-notice')).not.toBeInTheDocument();

    linkStatus = 200;
    statusCode = 404;
    fireEvent.click(screen.getByTestId('approval-link-error-retry'));
    if (prefix === '#approval-') await screen.findByTestId(`approval-row-${uuid(0)}`);
    else await screen.findByTestId('approval-intent-gone-notice');
    expect(screen.queryByTestId('approval-link-error')).not.toBeInTheDocument();
  });

  describe('over many refreshes', () => {
    const refresh = (times = 1) => act(async () => { await vi.advanceTimersByTimeAsync(30_500 * times); });
    const listReads = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes('/pending?limit='));
    const open = async (hash = '') => {
      vi.useFakeTimers();
      window.location.hash = hash;
      render(<ApprovalsInbox />);
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    };

    it('a linked request does not make each refresh ask for more, and leaves once it is decided', async () => {
      ROWS = makeRows(60);
      await open(`#intent-${uuid(1000)}`);
      await refresh(4);
      expect(listReads().at(-1)).toContain('limit=25&');
      expect(rowIds()).toHaveLength(26);
      ROWS = ROWS.filter((r) => r.id !== uuid(0));
      await refresh();
      expect(rowIds()).toEqual(ROWS.slice(-25).reverse().map((r) => r.id));
    });

    it('a linked request that was on the first page stays after a change of order', async () => {
      await open(`#approval-${uuid(29)}`);
      fireEvent.click(screen.getByTestId('approvals-sort-newest'));
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      expect(rowIds()).toContain(uuid(29));
      expect(rowIds()).toHaveLength(26);
    });

    it('a refresh that brings the linked request takes the link error away', async () => {
      const waiting = ROWS;
      ROWS = ROWS.slice(0, 5);
      linkStatus = 500;
      await open(`#approval-${uuid(29)}`);
      expect(screen.getByTestId('approval-link-error')).toBeInTheDocument();
      ROWS = waiting;
      await refresh();
      expect(rowIds()).toContain(uuid(29));
      expect(screen.queryByTestId('approval-link-error')).toBeNull();
    });
  });

  it('a Load more of the old order that fails late says nothing about the new one', async () => {
    let fail: (e: Error) => void = () => {};
    render(<ApprovalsInbox />);
    await screen.findByTestId(`approval-row-${uuid(29)}`);
    fetchMock.mockImplementationOnce(() => new Promise<Response>((_, reject) => { fail = reject; }));
    fireEvent.click(screen.getByTestId('approvals-load-more'));
    fireEvent.click(screen.getByTestId('approvals-sort-newest'));
    await screen.findByTestId(`approval-row-${uuid(0)}`);
    await act(async () => fail(new Error('offline')));
    // The region for the answers to decisions is always there.
    expect(screen.getAllByRole('alert')).toEqual([screen.getByTestId('approvals-announcement')]);
    expect(screen.getByTestId('approvals-announcement')).toBeEmptyDOMElement();
  });
});
