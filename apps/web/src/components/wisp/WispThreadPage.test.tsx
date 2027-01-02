import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const h = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  fetchActivity: vi.fn(),
  updateWisp: vi.fn(),
  exitWispMode: vi.fn(),
  storeWisp: null as null | { threadId: string },
  railProps: [] as Array<Record<string, unknown>>,
  threadProps: [] as Array<Record<string, unknown>>,
  wide: true,
  loadWispConcerns: vi.fn(),
}));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: h.fetchWithAuth }));
vi.mock('@/stores/aiStore', () => ({
  useAiStore: (sel: (s: unknown) => unknown) =>
    sel({ wisp: h.storeWisp, isOpen: false, updateWisp: h.updateWisp, exitWispMode: h.exitWispMode }),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: (sel: (s: unknown) => unknown) => sel({ organizations: [{ id: 'org-a', name: 'Greenwood' }] }),
}));
// Wide viewport by default: the rail sits in the aside beside the column.
vi.mock('@/hooks/useMediaQuery', () => ({ useMediaQuery: () => h.wide }));
vi.mock('@/lib/wispConcernsApi', () => ({ loadWispConcerns: (...a: unknown[]) => h.loadWispConcerns(...a) }));
vi.mock('./wispActivity', () => ({ fetchWispActivity: (...a: unknown[]) => h.fetchActivity(...a) }));
vi.mock('./WispRail', () => ({
  default: (props: Record<string, unknown>) => {
    h.railProps.push(props);
    const wisp = props.wisp as { status: string };
    return <div data-testid="wisp-rail" data-status={wisp.status} />;
  },
}));
vi.mock('./WispHomeThread', () => ({
  default: (props: Record<string, unknown>) => {
    h.threadProps.push(props);
    return <div data-testid="wisp-home-thread">{props.leading as ReactNode}</div>;
  },
}));

import WispThreadPage from './WispThreadPage';

const payload = (o: { grant?: Record<string, unknown>; thread?: Record<string, unknown> } = {}) => ({
  data: {
    thread: { id: 't1', grantId: 'g1', summary: 'All quiet.', focusOrgId: null, lastSessionId: 's-last', ...o.thread },
    focusOrgName: null,
    grant: {
      id: 'g1', status: 'active', orgId: 'org-a', expiresAt: '2027-01-17T00:00:00.000Z', currentRevisionId: 'r1',
      budgetCentsPerDay: 200, floorTickMinutes: 30, spentTodayCents: 42, budgetResetsAt: '2026-10-25T00:00:00.000Z',
      ...o.grant,
    },
  },
});
const count = (total: number) => ({ total, bySeverity: { high: 0, medium: total, low: 0, info: 0 } });
const res = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const lastRail = () => h.railProps[h.railProps.length - 1]!;
const lastThread = () => h.threadProps[h.threadProps.length - 1]!;

beforeEach(() => {
  vi.clearAllMocks();
  h.railProps = [];
  h.threadProps = [];
  h.storeWisp = null;
  h.wide = true;
  h.loadWispConcerns.mockResolvedValue({ concerns: [], needsYouCount: count(0) });
  h.fetchActivity.mockResolvedValue({ items: [], nextCursor: null, current: null });
  h.fetchWithAuth.mockResolvedValue(res(200, payload()));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('WispThreadPage (W06 T7, W01 T13 companion layout)', () => {
  it('ready state renders the thread column and the rail without links', async () => {
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    expect(h.fetchWithAuth).toHaveBeenCalledWith('/wisp/thread/t1', { skipOrgIdInjection: true }); // id-addressed: the switcher's org must not narrow it

    const page = screen.getByTestId('wisp-thread-page');
    expect(within(page).getByTestId('wisp-home-thread')).toBeTruthy();
    expect(within(screen.getByTestId('wisp-rail-aside')).getByTestId('wisp-rail')).toBeTruthy();
    expect(page.querySelector('h1')).toBeNull(); // the identity card carries the name
    expect(screen.queryByTestId('wisp-thread-open-chat')).toBeNull(); // the conversation is inline now

    expect(lastThread()).toMatchObject({
      lastSessionId: 's-last',
      links: null, // the page lists no links, so the composer offers no "Link an item"
      scopeLabel: 'Greenwood',
      wisp: expect.objectContaining({ grantId: 'g1', threadId: 't1' }),
    });
    expect(lastRail()).toMatchObject({
      orgName: 'Greenwood',
      current: null,
      links: null, // no home payload links on the thread page
      needsYou: [], // WispNeedsYou's concerns panel loads the grant's rows (and the #concern= deep link) itself
      activityKey: 0,
      wisp: expect.objectContaining({ grantId: 'g1', threadId: 't1', scopeOrgId: 'org-a', status: 'active', summary: 'All quiet.', spentTodayCents: 42 }),
    });
    expect(lastThread().refreshKey).toBe(0);
  });

  it('a grant over every organization labels its scope "All organizations"', async () => {
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ grant: { orgId: null } })));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    expect(lastThread().scopeLabel).toBe('All organizations');
    expect(lastRail().orgName).toBeNull();
  });

  it('a non-string lastSessionId reaches the thread as null', async () => {
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ thread: { lastSessionId: 42 } })));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    expect(lastThread().lastSessionId).toBeNull();
  });

  it('summary renders as a post', async () => {
    render(<WispThreadPage threadId="t1" />);
    const column = await screen.findByTestId('wisp-home-thread');
    const post = within(column).getByRole('article');
    expect(within(post).getByText('Summary')).toBeTruthy(); // the eyebrow
    expect(within(post).getByTestId('wisp-thread-summary').textContent).toBe('All quiet.');
  });

  it('no summary passes no leading post', async () => {
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ thread: { summary: '' } })));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-home-thread');
    expect(lastThread().leading).toBeNull();
    expect(screen.queryByTestId('wisp-thread-summary')).toBeNull();
  });

  it('404 renders the existence-neutral not-found state and no panels', async () => {
    h.fetchWithAuth.mockResolvedValue(res(404, { code: 'thread_not_found' }));
    render(<WispThreadPage threadId="t1" />);
    expect(await screen.findByTestId('wisp-thread-not-found')).toBeTruthy();
    expect(screen.queryByTestId('wisp-rail')).toBeNull();
    expect(screen.queryByTestId('wisp-home-thread')).toBeNull();
  });

  it('a failed load offers a retry that reloads', async () => {
    h.fetchWithAuth.mockResolvedValueOnce(res(500, {}));
    render(<WispThreadPage threadId="t1" />);
    fireEvent.click(await screen.findByTestId('wisp-thread-retry'));
    await screen.findByTestId('wisp-rail');
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('rail patches update the page; the chat store only when it holds this thread', async () => {
    const { rerender } = render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    act(() => (lastRail().onWispChange as (p: unknown) => void)({ status: 'paused', pausedReason: 'user_paused' }));
    expect(screen.getByTestId('wisp-rail').getAttribute('data-status')).toBe('paused');
    expect(lastThread().wisp).toMatchObject({ status: 'paused' });
    expect(lastThread().lastSessionId).toBe('s-last'); // a patch keeps what the patch does not carry
    expect(h.updateWisp).not.toHaveBeenCalled();

    h.storeWisp = { threadId: 't1' }; // the chat panel entered Wisp mode on this thread
    rerender(<WispThreadPage threadId="t1" />);
    act(() => (lastRail().onWispChange as (p: unknown) => void)({ status: 'active', pausedReason: null }));
    expect(h.updateWisp).toHaveBeenCalledWith({ status: 'active', pausedReason: null });
  });

  it('a revoke reloads the thread and leaves chat Wisp mode when the chat is on this thread', async () => {
    h.storeWisp = { threadId: 't1' };
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    await act(async () => { await (lastRail().onRevoked as () => Promise<void>)(); });
    expect(h.exitWispMode).toHaveBeenCalledTimes(1);
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('T14: polls every 30 s while visible, passes the live line, and refreshes activity when it changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    const before = lastRail().activityKey;

    const live = { orgId: 'org-a', orgName: 'Greenwood', startedAt: '2026-10-24T17:59:00.000Z' };
    h.fetchActivity.mockResolvedValue({ items: [], nextCursor: null, current: live });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(lastRail().current).toEqual(live));
    expect(h.fetchActivity).toHaveBeenLastCalledWith('t1', null, 1);
    expect(lastRail().activityKey).not.toBe(before);
    expect(lastThread().refreshKey).toBe(lastRail().activityKey);
    expect(lastThread().refreshKey).not.toBe(before);

    // A failed live-line read drops the line (never a stale "Checking …") and keeps the page.
    h.fetchActivity.mockRejectedValue(new Error('activity down'));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(lastRail().current).toBeNull();
    expect(screen.getByTestId('wisp-rail')).toBeTruthy();

    const calls = h.fetchWithAuth.mock.calls.length;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(h.fetchWithAuth.mock.calls.length).toBe(calls);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(h.fetchWithAuth.mock.calls.length).toBe(calls + 1));
  });

  describe('the live activity cannot be read', () => {
    const strip = () => screen.getByTestId('wisp-rail-strip-state');

    it('says so instead of showing an idle Wisp, and clears it with the next good read', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      h.wide = false;
      h.fetchActivity.mockRejectedValue(new Error('activity down'));
      render(<WispThreadPage threadId="t1" />);
      await screen.findByTestId('wisp-rail-strip');
      expect(strip()).toHaveTextContent("Couldn't read what Wisp is checking now");
      h.fetchActivity.mockResolvedValue({ items: [], nextCursor: null, current: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await waitFor(() => expect(strip()).toHaveTextContent('Active'));
      expect(strip()).not.toHaveTextContent("Couldn't read");
      error.mockRestore();
    });

    it('passes it to the rail and does not reload the panes as if a check had ended', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      const live = { orgId: 'org-a', orgName: 'Greenwood', startedAt: '2026-10-24T17:59:00.000Z' };
      h.fetchActivity.mockResolvedValue({ items: [], nextCursor: null, current: live });
      render(<WispThreadPage threadId="t1" />);
      await screen.findByTestId('wisp-rail');
      expect(lastRail()).toMatchObject({ current: live, currentUnread: false });
      const key = lastRail().activityKey;
      h.fetchActivity.mockRejectedValue(new Error('activity down'));
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(lastRail()).toMatchObject({ current: null, currentUnread: true, activityKey: key });
      // The next good read finds the check over: now the panes reload.
      h.fetchActivity.mockResolvedValue({ items: [], nextCursor: null, current: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await waitFor(() => expect(lastRail().activityKey).not.toBe(key));
      expect(lastRail()).toMatchObject({ currentUnread: false });
      error.mockRestore();
    });

    it.each(['paused', 'revoked', 'expired'])('a %s grant checks nothing, so its status is all it says', async (status) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      h.fetchWithAuth.mockResolvedValue(res(200, payload({ grant: { status } })));
      h.fetchActivity.mockRejectedValue(new Error('409'));
      render(<WispThreadPage threadId="t1" />);
      await screen.findByTestId('wisp-rail');
      expect(lastRail()).toMatchObject({ currentUnread: false });
      error.mockRestore();
    });
  });

  // #10104: the concerns and activity panes load once per refresh key. A
  // grant status change (Resume from the rail, or a poll that finds the grant
  // paused / resumed) must re-run them, or a pane that failed while paused
  // stays on "Couldn't load" until a manual reload.
  it('#10104: a grant status change refreshes the rail panes and the column — from a rail patch and from a poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ grant: { status: 'paused' } })));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    const k0 = lastRail().activityKey as number;

    // An unchanged status on a poll does not churn the panes.
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(lastRail().activityKey).toBe(k0);

    // Resume from the rail.
    act(() => (lastRail().onWispChange as (p: unknown) => void)({ status: 'active', pausedReason: null }));
    await waitFor(() => expect(lastRail().activityKey).not.toBe(k0));
    const k1 = lastRail().activityKey as number;
    expect(lastThread().refreshKey).toBe(k1);

    // A poll that finds the grant paused elsewhere (system pause) refreshes again.
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ grant: { status: 'paused' } })));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(lastRail().activityKey).not.toBe(k1));
  });

  it('a poll carries the thread’s newest lastSessionId to the column', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    expect(lastThread().lastSessionId).toBe('s-last');
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ thread: { lastSessionId: 's-newer' } })));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expect(lastThread().lastSessionId).toBe('s-newer'));
  });

  it('a poll keeps a known pause reason the thread payload does not carry, and a failed poll keeps the page', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ grant: { status: 'paused' } })));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    act(() => (lastRail().onWispChange as (p: unknown) => void)({ pausedReason: 'user_paused' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect((lastRail().wisp as { pausedReason?: string }).pausedReason).toBe('user_paused');

    h.fetchWithAuth.mockResolvedValue(res(500, {}));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.getByTestId('wisp-rail')).toBeTruthy();
    expect(screen.queryByTestId('wisp-thread-load-error')).toBeNull();
    // One failed poll is noise; a second in a row says the page is stale, with a retry.
    expect(screen.queryByTestId('wisp-thread-stale')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(within(screen.getByTestId('wisp-thread-page')).getByTestId('wisp-thread-stale')).toBeTruthy();
    expect(lastThread().lastSessionId).toBe('s-last'); // stale keeps the last good view whole
    h.fetchWithAuth.mockResolvedValue(res(200, payload({ grant: { status: 'paused' } })));
    fireEvent.click(screen.getByTestId('wisp-thread-stale-retry'));
    await waitFor(() => expect(screen.queryByTestId('wisp-thread-stale')).toBeNull());
    expect(screen.getByTestId('wisp-rail')).toBeTruthy();
  });

  it('passes the payload’s wideningAvailable through to the rail', async () => {
    h.fetchWithAuth.mockResolvedValue(res(200, { ...payload(), data: { ...payload().data, wideningAvailable: true } }));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    expect((lastRail().wisp as { wideningAvailable?: boolean }).wideningAvailable).toBe(true);
  });

  it('a rail patch outranks a poll that was already in flight', async () => {
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail');
    let release!: (r: Response) => void;
    h.fetchWithAuth.mockImplementationOnce(() => new Promise<Response>((r) => { release = r; }));
    act(() => { document.dispatchEvent(new Event('visibilitychange')); }); // starts a silent poll
    act(() => (lastRail().onWispChange as (p: unknown) => void)({ status: 'paused', pausedReason: 'user_paused' }));
    await act(async () => { release(res(200, payload())); });
    expect(screen.getByTestId('wisp-rail').getAttribute('data-status')).toBe('paused');
  });
});

describe('WispThreadPage: the narrow strip shows what needs you (#12979)', () => {
  it("shows the server's count of waiting concerns, read grant-wide like the rail's list", async () => {
    h.wide = false;
    h.loadWispConcerns.mockResolvedValue({ concerns: [], needsYouCount: count(3) });
    render(<WispThreadPage threadId="t1" />);
    expect(await screen.findByTestId('wisp-rail-strip-needs-you')).toHaveTextContent('3 items');
    expect(h.loadWispConcerns).toHaveBeenCalledWith('g1', ['open', 'snoozed'], { crossOrg: true });
  });

  it('shows nothing when nothing waits, or when the count cannot be read', async () => {
    h.wide = false;
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail-strip');
    await waitFor(() => expect(h.loadWispConcerns).toHaveBeenCalled());
    expect(screen.queryByTestId('wisp-rail-strip-needs-you')).toBeNull();
    cleanup();

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.loadWispConcerns.mockRejectedValue(new Error('db down'));
    render(<WispThreadPage threadId="t1" />);
    await screen.findByTestId('wisp-rail-strip');
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining('needs-you count'), expect.any(Error)));
    expect(screen.queryByTestId('wisp-rail-strip-needs-you')).toBeNull();
    error.mockRestore();
  });

  it("a reload of the rail's list (in the drawer) brings its count to the strip", async () => {
    h.wide = false;
    h.loadWispConcerns.mockResolvedValue({ concerns: [], needsYouCount: count(4) });
    render(<WispThreadPage threadId="t1" />);
    expect(await screen.findByTestId('wisp-rail-strip-needs-you')).toHaveTextContent('4 items');
    fireEvent.click(screen.getByTestId('wisp-rail-details'));
    await screen.findByTestId('wisp-rail');
    expect(lastRail()).toMatchObject({ needsYouCount: 4 });
    act(() => (lastRail().onNeedsYouCountChange as (n: number) => void)(1));
    expect(screen.getByTestId('wisp-rail-strip-needs-you')).toHaveTextContent('1 item');
  });
});
