/** Tool Catalog W4 (#5219) B3 — runs tab on the flow detail page. */
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ listFlowRuns: vi.fn() }));
vi.mock('./api', () => api);
const org = vi.hoisted(() => ({
  state: { organizations: [{ id: 'org-1', name: 'Acme Corp' }], currentOrgId: null as string | null } as {
    organizations: Array<{ id: string; name: string }>; currentOrgId: string | null; organizationsLoaded?: boolean; error?: string | null;
  },
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (sel?: (s: unknown) => unknown) => (sel ? sel(org.state) : org.state),
}));
const viewer = vi.hoisted(() => ({ scope: 'partner' }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: viewer.scope, orgId: null, partnerId: 'p-1' } }),
}));

import { ActionError } from '@/lib/runAction';
import { FlowRunsTab } from './FlowRunsTab';

const base = {
  flowId: 'f1', flowName: 'Nightly', orgId: 'org-1', definitionVersion: 2,
  triggerKind: 'manual', triggeredVia: 'ui', errorCode: null, currentStepId: null,
  createdAt: '2026-10-20T02:00:00.000Z', startedAt: '2026-10-20T02:00:00.000Z', finishedAt: '2026-10-20T02:01:05.000Z',
};
const runs = [
  { ...base, id: 'run-a', status: 'completed' },
  { ...base, id: 'run-b', status: 'failed', errorCode: 'step_failed', triggerKind: 'schedule', triggeredVia: 'scheduler' },
];

describe('FlowRunsTab', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/flows/f1#runs');
    org.state = { organizations: [{ id: 'org-1', name: 'Acme Corp' }], currentOrgId: null };
    viewer.scope = 'partner';
    api.listFlowRuns.mockReset();
    api.listFlowRuns.mockResolvedValue({ runs, total: 2 });
  });
  afterEach(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    vi.useRealTimers();
  });

  it('renders a row per run linking to the run page, with org for partner-wide flows', async () => {
    render(<FlowRunsTab flowId="f1" ownerScope="partner" />);
    const link = await screen.findByTestId('flow-run-link-run-a');
    expect(link.getAttribute('href')).toBe('/flows/runs/run-a');
    expect(screen.getByTestId('flow-run-link-run-b').getAttribute('href')).toBe('/flows/runs/run-b');
    expect(screen.getByTestId('flow-run-status-run-a').textContent).toBe('Completed');
    expect(screen.getAllByText('Acme Corp').length).toBeGreaterThan(0);
  });

  it('hides the org column for org-owned flows', async () => {
    render(<FlowRunsTab flowId="f1" ownerScope="organization" />);
    await screen.findByTestId('flow-run-link-run-a');
    expect(screen.queryByText('Acme Corp')).toBeNull();
  });

  it('status filter reloads with the chosen status', async () => {
    render(<FlowRunsTab flowId="f1" ownerScope="organization" />);
    await screen.findByTestId('flow-run-link-run-a');
    await userEvent.setup().selectOptions(screen.getByTestId('flow-runs-status-filter'), 'failed');
    expect(api.listFlowRuns).toHaveBeenLastCalledWith('f1', expect.objectContaining({ status: 'failed' }));
  });

  it('says no runs match the filter, not "No runs yet", when a status filter empties the list', async () => {
    render(<FlowRunsTab flowId="f1" ownerScope="organization" />);
    await screen.findByTestId('flow-run-link-run-a');
    api.listFlowRuns.mockResolvedValue({ runs: [], total: 0 });
    await userEvent.setup().selectOptions(screen.getByTestId('flow-runs-status-filter'), 'cancelled');
    const empty = await screen.findByTestId('flow-runs-empty');
    expect(empty.textContent).toBe('No runs match this filter.');
  });

  it('says "No runs yet." when the flow has never run', async () => {
    api.listFlowRuns.mockResolvedValue({ runs: [], total: 0 });
    render(<FlowRunsTab flowId="f1" ownerScope="organization" />);
    expect((await screen.findByTestId('flow-runs-empty')).textContent).toBe('No runs yet.');
  });

  it('polls every 10 s while a visible run is active, then stops', async () => {
    vi.useFakeTimers();
    api.listFlowRuns
      .mockResolvedValueOnce({ runs: [{ ...base, id: 'run-a', status: 'running', finishedAt: null }], total: 1 })
      .mockResolvedValueOnce({ runs: [{ ...base, id: 'run-a', status: 'completed' }], total: 1 });
    render(<FlowRunsTab flowId="f1" ownerScope="organization" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(api.listFlowRuns).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(api.listFlowRuns).toHaveBeenCalledTimes(2);
  });

  it('reloads when the tab becomes visible after a fetch finished while it was hidden', async () => {
    vi.useFakeTimers();
    const setHidden = (hidden: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    let resolveFirst: (v: unknown) => void = () => {};
    api.listFlowRuns.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
    api.listFlowRuns.mockResolvedValue({ runs: [{ ...base, id: 'run-a', status: 'running', finishedAt: null }], total: 1 });
    render(<FlowRunsTab flowId="f1" ownerScope="organization" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    await act(async () => {
      resolveFirst({ runs: [{ ...base, id: 'run-a', status: 'running', finishedAt: null }], total: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1); // no timer was scheduled while hidden
    await act(async () => { setHidden(false); await vi.advanceTimersByTimeAsync(0); });
    expect(api.listFlowRuns).toHaveBeenCalledTimes(2);
  });
});

type Run = typeof base & { id: string; status: string };
type Params = { status?: string; limit: number; cursor?: string; allOrgs?: boolean; skipCount?: boolean };

/** Newest first, `n` runs named r<n>…r1; the number is the key. */
const ledger = (n: number, status = 'completed'): Run[] =>
  Array.from({ length: n }, (_, i) => ({ ...base, id: `r${n - i}`, status }));
const key = (id: string) => Number(id.slice(1));

/** The route: pages by key, a cursor `from:r5` includes the run and `after:r5` does not. */
function serve(store: { runs: Run[] }) {
  const answer = (_flow: string, { status, limit, cursor, skipCount }: Params) => {
    const all = store.runs.filter((r) => !status || r.status === status).sort((a, b) => key(b.id) - key(a.id));
    const [kind, id] = cursor ? cursor.split(':') : [];
    const rest = all.filter((r) => !id || (kind === 'from' ? key(r.id) <= key(id) : key(r.id) < key(id)));
    const page = rest.slice(0, limit).map((r) => ({ ...r }));
    return {
      runs: page, total: skipCount ? null : all.length, newer: skipCount ? null : all.length - rest.length,
      startCursor: page.length ? `from:${page[0]!.id}` : null,
      nextCursor: rest.length > page.length ? `after:${page[page.length - 1]!.id}` : null,
    };
  };
  api.listFlowRuns.mockImplementation(async (flow: string, params: Params) => answer(flow, params));
  return answer;
}

const shown = () => screen.queryAllByTestId(/^flow-run-row-/).map((el) => el.getAttribute('data-testid')!.slice('flow-run-row-'.length));
const names = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `r${from - i}`);
const count = () => screen.getByTestId('flow-runs-shown').textContent;
/** How many of the requests asked the server to count. */
const counted = () => api.listFlowRuns.mock.calls.filter(([, params]) => !(params as Params).skipCount).length;
const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (testId: string) => { act(() => screen.getByTestId(testId).click()); await settle(); };
const choose = (value: string) => act(() => {
  const select = screen.getByTestId('flow-runs-status-filter') as HTMLSelectElement;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
});
const show = async (ownerScope = 'organization') => {
  const view = render(<FlowRunsTab flowId="f1" ownerScope={ownerScope} />);
  await settle();
  return view;
};
const deferred = () => {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};

describe('FlowRunsTab pages', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/flows/f1#runs');
    org.state = { organizations: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Bolt Ltd' }], currentOrgId: null };
    viewer.scope = 'partner';
    api.listFlowRuns.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('reaches every run by Load more, says how many there are, and keeps the page in the address', async () => {
    serve({ runs: ledger(120) });
    await show();
    expect(shown()).toEqual(names(120, 71));
    expect(count()).toBe('Showing 50 of 120');
    expect(window.location.hash).toBe('#runs');
    await press('flow-runs-load-more');
    expect(window.location.hash).toBe('#runs&page=2');
    await press('flow-runs-load-more');
    expect(shown()).toEqual(names(120, 1));
    expect(count()).toBe('Showing 120 of 120');
    expect(window.location.hash).toBe('#runs&page=3');
    expect(screen.queryByTestId('flow-runs-load-more')).toBeNull();
    expect(api.listFlowRuns).toHaveBeenCalledTimes(3);
  });

  it('a run that starts while paging is neither repeated nor hidden: the tab says so and leads to it', async () => {
    const store = { runs: ledger(120) };
    serve(store);
    await show();
    store.runs = [...ledger(122).slice(0, 2), ...store.runs];
    await press('flow-runs-load-more');
    expect(shown()).toEqual(names(120, 21));
    expect(count()).toBe('Showing 100 of 122');
    expect(screen.getByTestId('flow-runs-newer').textContent).toContain('2 newer runs are not shown');
    await press('flow-runs-show-newest');
    expect(shown()).toEqual(names(122, 73));
    expect(screen.queryByTestId('flow-runs-newer')).toBeNull();
    expect(window.location.hash).toBe('#runs');
  });

  it('reads the page of the address after a reload, and corrects one past the end', async () => {
    serve({ runs: ledger(120) });
    window.history.replaceState(null, '', '/flows/f1#runs&page=2');
    const view = await show();
    expect(shown()).toEqual(names(120, 21));
    view.unmount();
    window.history.replaceState(null, '', '/flows/f1#runs&page=9');
    await show();
    expect(shown()).toEqual(names(120, 1));
    expect(window.location.hash).toBe('#runs&page=3');
  });

  it('an address never reads more than 20 pages at once', async () => {
    serve({ runs: ledger(1500) });
    window.history.replaceState(null, '', '/flows/f1#runs&page=99999');
    await show();
    expect(api.listFlowRuns).toHaveBeenCalledTimes(20);
    expect(count()).toBe('Showing 1,000 of 1,500');
  });

  it('reading again keeps what was loaded, reads no more than the pages up to the last active run, and does not grow', async () => {
    const store = { runs: ledger(200) };
    store.runs[60]!.status = 'running'; // on the second page
    serve(store);
    await show();
    await press('flow-runs-load-more');
    await press('flow-runs-load-more');
    expect(shown()).toEqual(names(200, 51));
    api.listFlowRuns.mockClear();
    store.runs = [...ledger(203).slice(0, 3), ...store.runs];
    for (let i = 0; i < 3; i += 1) await settle(10_000);
    expect(api.listFlowRuns).toHaveBeenCalledTimes(6);
    expect(shown()).toEqual(names(200, 51));
    expect(screen.getByTestId('flow-runs-newer').textContent).toContain('3 newer runs');
    expect(window.location.hash).toBe('#runs&page=3');
    store.runs.find((r) => r.id === 'r140')!.status = 'failed';
    await settle(10_000);
    expect(screen.getByTestId('flow-run-status-r140').textContent).toBe('Failed');
    api.listFlowRuns.mockClear();
    await settle(60_000);
    expect(api.listFlowRuns).not.toHaveBeenCalled();
  });

  it('under a filter, runs that leave it close up without a gap', async () => {
    const store = { runs: ledger(150, 'running') };
    serve(store);
    window.history.replaceState(null, '', '/flows/f1#runs&status=running');
    await show();
    await press('flow-runs-load-more');
    for (const id of names(140, 121)) store.runs.find((r) => r.id === id)!.status = 'completed';
    await settle(10_000);
    expect(shown()).toEqual([...names(150, 141), ...names(120, 31)]);
    expect(count()).toBe('Showing 100 of 130');
  });

  it('on the first page a new run appears by itself', async () => {
    const store = { runs: ledger(60) };
    store.runs[0]!.status = 'running';
    serve(store);
    await show();
    store.runs = [ledger(61)[0]!, ...store.runs];
    await settle(10_000);
    expect(shown()).toEqual(names(61, 12));
    expect(screen.queryByTestId('flow-runs-newer')).toBeNull();
  });

  it('a page that fails keeps the rows, and Retry goes on from there', async () => {
    const answer = serve({ runs: ledger(120) });
    window.history.replaceState(null, '', '/flows/f1#runs&page=3');
    api.listFlowRuns
      .mockImplementationOnce(async (f: string, p: Params) => answer(f, p))
      .mockRejectedValueOnce(new ActionError('boom', 500));
    await show();
    expect(shown()).toEqual(names(120, 71));
    expect(screen.getByTestId('flow-runs-more-error')).toBeTruthy();
    expect(screen.queryByTestId('flow-runs-error')).toBeNull();
    await press('flow-runs-load-more');
    expect(shown()).toEqual(names(120, 1));
    expect(screen.queryByTestId('flow-runs-more-error')).toBeNull();
  });

  it('a failed re-read keeps the rows and says that they may be old', async () => {
    const store = { runs: ledger(60) };
    store.runs[0]!.status = 'running';
    serve(store);
    await show();
    api.listFlowRuns.mockRejectedValueOnce(new ActionError('boom', 500));
    await settle(10_000);
    expect(shown()).toHaveLength(50);
    expect(screen.getByTestId('flow-runs-refresh-error')).toBeTruthy();
    await press('flow-runs-refresh-error-retry');
    expect(screen.queryByTestId('flow-runs-refresh-error')).toBeNull();
  });

  it('Retry after a failed re-read shows that it runs, and takes no second press', async () => {
    const store = { runs: ledger(3) };
    store.runs[0]!.status = 'running';
    serve(store);
    await show();
    api.listFlowRuns.mockRejectedValueOnce(new ActionError('boom', 500));
    await settle(10_000);
    const wait = deferred();
    api.listFlowRuns.mockClear();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    const retry = () => screen.getByTestId('flow-runs-refresh-error-retry');
    expect(retry()).not.toHaveAttribute('aria-disabled');
    await press('flow-runs-refresh-error-retry');
    expect(retry()).toHaveAttribute('aria-disabled', 'true');
    await press('flow-runs-refresh-error-retry');
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    await act(async () => { wait.reject(new ActionError('boom', 500)); });
    expect(retry()).not.toHaveAttribute('aria-disabled');
  });

  it('Retry pressed while a further page is read still reads the list again', async () => {
    const store = { runs: ledger(120) };
    store.runs[0]!.status = 'running';
    const answer = serve(store);
    await show();
    api.listFlowRuns.mockRejectedValueOnce(new ActionError('boom', 500));
    await settle(10_000);
    const wait = deferred();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    await press('flow-runs-load-more');
    const params = api.listFlowRuns.mock.lastCall![1] as Params;
    await press('flow-runs-refresh-error-retry');
    store.runs.find((r) => r.id === 'r120')!.status = 'failed';
    await act(async () => { wait.resolve(answer('f1', params)); });
    await settle();
    expect(shown()).toEqual(names(120, 21));
    expect(screen.queryByTestId('flow-runs-refresh-error')).toBeNull();
    expect(screen.getByTestId('flow-run-status-r120').textContent).toBe('Failed');
  });

  it('a re-read of five pages asks for one total, and the number stays right when runs start', async () => {
    const store = { runs: ledger(300) };
    store.runs[240]!.status = 'running'; // on the fifth page
    serve(store);
    window.history.replaceState(null, '', '/flows/f1#runs&page=5');
    await show();
    expect(count()).toBe('Showing 250 of 300');
    api.listFlowRuns.mockClear();
    store.runs = [...ledger(303).slice(0, 3), ...store.runs];
    await settle(10_000);
    expect(api.listFlowRuns).toHaveBeenCalledTimes(5);
    expect(counted()).toBe(1);
    expect(api.listFlowRuns.mock.calls[0]![1].skipCount).toBeFalsy();
    expect(count()).toBe('Showing 250 of 303');
    expect(screen.getByTestId('flow-runs-newer').textContent).toContain('3 newer runs');
  });

  it('a restore of five pages asks for one total; Load more asks again', async () => {
    const store = { runs: ledger(300) };
    const answer = serve(store);
    window.history.replaceState(null, '', '/flows/f1#runs&page=5');
    api.listFlowRuns.mockImplementationOnce(async (f: string, p: Params) => {
      const first = answer(f, p);
      store.runs = [...ledger(302).slice(0, 2), ...store.runs]; // while the pages are read
      return first;
    });
    await show();
    expect(api.listFlowRuns).toHaveBeenCalledTimes(5);
    expect(counted()).toBe(1);
    expect(shown()).toEqual(names(300, 51));
    expect(count()).toBe('Showing 250 of 300');
    await press('flow-runs-load-more');
    expect(counted()).toBe(2);
    expect(count()).toBe('Showing 300 of 302');
    expect(screen.getByTestId('flow-runs-newer').textContent).toContain('2 newer runs');
  });

  it('the total is never less than the runs on screen', async () => {
    const store = { runs: ledger(80, 'running') };
    const answer = serve(store);
    window.history.replaceState(null, '', '/flows/f1#runs&status=running&page=2');
    await show();
    for (const r of store.runs) r.status = 'completed';
    store.runs = [...ledger(83, 'running').slice(0, 3), ...store.runs];
    api.listFlowRuns.mockClear();
    api.listFlowRuns.mockImplementationOnce(async (f: string, p: Params) => {
      const first = answer(f, p);
      store.runs = [ledger(84, 'running')[0]!, ...store.runs];
      return first;
    });
    await settle(10_000);
    expect(counted()).toBe(1);
    expect(shown()).toEqual(names(84, 81));
    expect(count()).toBe('Showing 4 of 4');
  });

  it('a late answer of a re-read is dropped after a change of the filter', async () => {
    const store = { runs: ledger(3) };
    store.runs[0]!.status = 'running';
    store.runs[1]!.status = 'failed';
    const answer = serve(store);
    await show();
    const late = deferred();
    api.listFlowRuns.mockImplementationOnce(() => late.promise);
    await settle(10_000);
    choose('failed');
    await settle();
    expect(shown()).toEqual(['r2']);
    await act(async () => { late.resolve(answer('f1', { limit: 50 })); });
    await settle();
    expect(shown()).toEqual(['r2']);
    expect(window.location.hash).toBe('#runs&status=failed');
  });

  it('a change of the filter takes the old rows away at once, then shows an error with Retry', async () => {
    const store = { runs: [...ledger(3)] };
    store.runs[1]!.status = 'failed';
    serve(store);
    await show();
    const wait = deferred();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    choose('failed');
    expect(shown()).toEqual([]);
    expect(screen.queryByTestId('flow-runs-empty')).toBeNull();
    await settle(400);
    expect(screen.getByTestId('flow-runs-loading')).toBeTruthy();
    await act(async () => { wait.reject(new ActionError('boom', 500)); });
    expect(shown()).toEqual([]);
    expect(screen.getByTestId('flow-runs-error')).toBeTruthy();
    await press('flow-runs-error-retry');
    expect(shown()).toEqual(['r2']);
  });

  it('an answer to an older filter never replaces a newer one', async () => {
    const store = { runs: [...ledger(3)] };
    store.runs[0]!.status = 'cancelled';
    store.runs[1]!.status = 'failed';
    const answer = serve(store);
    await show();
    const slow = deferred();
    api.listFlowRuns.mockImplementationOnce(() => slow.promise);
    choose('failed');
    choose('cancelled');
    await settle();
    expect(shown()).toEqual(['r3']);
    await act(async () => { slow.resolve(answer('f1', { status: 'failed', limit: 50 })); });
    expect(shown()).toEqual(['r3']);
  });

  it('a filter chosen and left again before it answered loads anew, without the rows of before', async () => {
    serve({ runs: ledger(120) });
    await show();
    await press('flow-runs-load-more');
    api.listFlowRuns.mockImplementationOnce(() => new Promise(() => {}));
    choose('failed');
    const wait = deferred();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    choose('');
    expect(shown()).toEqual([]);
    await settle(400);
    expect(screen.getByTestId('flow-runs-loading')).toBeTruthy();
  });

  it('Load more while the list is read again adds the page after that', async () => {
    const store = { runs: ledger(120) };
    store.runs[0]!.status = 'running';
    const answer = serve(store);
    await show();
    const wait = deferred();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    await settle(10_000);
    await press('flow-runs-load-more');
    expect(shown()).toHaveLength(50);
    await act(async () => { wait.resolve(answer('f1', { limit: 50 })); });
    await settle();
    expect(shown()).toEqual(names(120, 21));
  });

  it('Retry while the list is read again still brings every page that was asked for', async () => {
    const store = { runs: ledger(150) };
    store.runs[0]!.status = 'running';
    const answer = serve(store);
    window.history.replaceState(null, '', '/flows/f1#runs&page=3');
    api.listFlowRuns
      .mockImplementationOnce(async (f: string, p: Params) => answer(f, p))
      .mockRejectedValueOnce(new ActionError('boom', 500));
    await show();
    const wait = deferred();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    await settle(10_000);
    await press('flow-runs-load-more');
    await act(async () => { wait.resolve(answer('f1', { limit: 50 })); });
    await settle();
    expect(shown()).toEqual(names(150, 1));
    expect(window.location.hash).toBe('#runs&page=3');
  });

  it('shows the new runs when every loaded one has left the filter', async () => {
    const store = { runs: ledger(80, 'running') };
    serve(store);
    window.history.replaceState(null, '', '/flows/f1#runs&status=running&page=2');
    await show();
    expect(shown()).toHaveLength(80);
    for (const r of store.runs) r.status = 'completed';
    store.runs = [...ledger(83, 'running').slice(0, 3), ...store.runs];
    await settle(10_000);
    expect(shown()).toEqual(names(83, 81));
    expect(screen.queryByTestId('flow-runs-empty')).toBeNull();
    expect(screen.queryByTestId('flow-runs-newer')).toBeNull();
    expect(window.location.hash).toBe('#runs&status=running');
  });

  it('a first page that failed for a moment comes by itself', async () => {
    serve({ runs: ledger(3) });
    api.listFlowRuns.mockRejectedValueOnce(new ActionError('boom', 500));
    await show();
    expect(screen.getByTestId('flow-runs-error')).toBeTruthy();
    await settle(10_000);
    expect(shown()).toEqual(['r3', 'r2', 'r1']);
  });

  it('stops reading again when the server refuses it for good, and offers no Retry', async () => {
    const store = { runs: ledger(3) };
    store.runs[0]!.status = 'running';
    serve(store);
    await show();
    api.listFlowRuns.mockReset();
    api.listFlowRuns.mockRejectedValue(new ActionError('gone', 404));
    await settle(60_000);
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('flow-runs-refresh-error')).toBeTruthy();
    expect(screen.queryByTestId('flow-runs-refresh-error-retry')).toBeNull();
  });

  it('an answer after the tab is left changes nothing', async () => {
    const answer = serve({ runs: ledger(120) });
    const wait = deferred();
    api.listFlowRuns.mockImplementationOnce(() => wait.promise);
    window.history.replaceState(null, '', '/flows/f1#runs&page=9');
    const view = await show();
    view.unmount();
    window.history.replaceState(null, '', '/flows/f1');
    await act(async () => { wait.resolve(answer('f1', { limit: 50 })); });
    await settle(60_000);
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('');
  });

  it('the filter is in the address, starts at the first page and survives a reload', async () => {
    const store = { runs: [...ledger(120), ...ledger(60, 'failed').map((r) => ({ ...r, id: `r${key(r.id) + 200}` }))] };
    serve(store);
    const view = await show();
    await press('flow-runs-load-more');
    choose('failed');
    await settle();
    expect(window.location.hash).toBe('#runs&status=failed');
    expect(count()).toBe('Showing 50 of 60');
    view.unmount();
    api.listFlowRuns.mockClear();
    await show();
    expect((screen.getByTestId('flow-runs-status-filter') as HTMLSelectElement).value).toBe('failed');
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    expect(api.listFlowRuns.mock.calls[0]![1]).toMatchObject({ status: 'failed' });
  });

  it('follows the address when it changes by itself (Back, a pasted link)', async () => {
    const store = { runs: [...ledger(120)] };
    store.runs[0]!.status = 'failed';
    serve(store);
    await show();
    await act(async () => {
      window.history.replaceState(null, '', '/flows/f1#runs&status=failed');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await settle();
    expect(shown()).toEqual(['r120']);
    await act(async () => {
      window.history.replaceState(null, '', '/flows/f1#runs&page=2');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await settle();
    expect(shown()).toEqual(names(120, 21));
  });

  it('Back and Forward change the filter and the page', async () => {
    const store = { runs: ledger(120) };
    store.runs[0]!.status = 'failed';
    serve(store);
    await show();
    // jsdom walks the history on its own timers.
    vi.useRealTimers();
    const go = async (move: () => void) => {
      const moved = new Promise((r) => { window.addEventListener('hashchange', r, { once: true }); });
      await act(async () => { move(); await moved; });
    };
    await go(() => { window.location.hash = '#runs&page=2'; });
    await waitFor(() => expect(shown()).toEqual(names(120, 21)));
    await go(() => { window.location.hash = '#runs&status=failed'; });
    await waitFor(() => expect(shown()).toEqual(['r120']));
    await go(() => window.history.back());
    await waitFor(() => expect(shown()).toEqual(names(120, 21)));
    expect((screen.getByTestId('flow-runs-status-filter') as HTMLSelectElement).value).toBe('');
    await go(() => window.history.forward());
    await waitFor(() => expect(shown()).toEqual(['r120']));
    expect((screen.getByTestId('flow-runs-status-filter') as HTMLSelectElement).value).toBe('failed');
  });

  it('an address with an unknown status reads nothing and offers to clear it', async () => {
    serve({ runs: ledger(3) });
    window.history.replaceState(null, '', '/flows/f1#runs&status=bogus');
    await show();
    expect(api.listFlowRuns).not.toHaveBeenCalled();
    expect(shown()).toEqual([]);
    expect((screen.getByTestId('flow-runs-status-filter') as HTMLSelectElement).selectedOptions[0]!.textContent).not.toBe('All statuses');
    await press('flow-runs-unreadable-clear');
    expect(shown()).toEqual(['r3', 'r2', 'r1']);
    expect(window.location.hash).toBe('#runs');
  });

  it('says that only the runs of the selected organization are shown, and shows all on request', async () => {
    serve({ runs: ledger(3) });
    org.state.currentOrgId = 'org-1';
    const view = await show('partner');
    expect(screen.getByTestId('flow-runs-scope').textContent).toContain('Only the runs of Acme Corp are shown.');
    expect(api.listFlowRuns.mock.calls[0]![1].allOrgs).toBeFalsy();
    await press('flow-runs-scope-toggle');
    expect(api.listFlowRuns.mock.lastCall![1]).toMatchObject({ allOrgs: true });
    expect(window.location.hash).toBe('#runs&orgs=all');
    expect(screen.getByTestId('flow-runs-scope').textContent).toContain('The runs of all your organizations are shown.');
    await press('flow-runs-scope-toggle');
    expect(api.listFlowRuns.mock.lastCall![1].allOrgs).toBeFalsy();
    // Another organization in the header: its runs, not those on screen.
    api.listFlowRuns.mockClear();
    org.state = { ...org.state, currentOrgId: 'org-2' };
    view.rerender(<FlowRunsTab flowId="f1" ownerScope="partner" />);
    await settle();
    expect(api.listFlowRuns).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('flow-runs-scope').textContent).toContain('Bolt Ltd');
  });

  it('says that all runs are shown while the list of organizations is not there, with the way back', async () => {
    serve({ runs: ledger(3) });
    org.state = { organizations: [], currentOrgId: 'org-1' };
    window.history.replaceState(null, '', '/flows/f1#runs&orgs=all');
    await show('partner');
    expect(api.listFlowRuns.mock.lastCall![1]).toMatchObject({ allOrgs: true });
    expect(screen.getByTestId('flow-runs-scope').textContent).toContain('The runs of all your organizations are shown.');
    expect(screen.getByTestId('flow-runs-scope').textContent).not.toContain('org-1');
    await press('flow-runs-scope-toggle');
    expect(screen.getByTestId('flow-runs-scope').textContent).toContain('Only the runs of the selected organization are shown.');
    expect(window.location.hash).toBe('#runs');
  });

  it('a person of one organization gets neither the line about all organizations nor the switch', async () => {
    serve({ runs: ledger(3) });
    viewer.scope = 'organization';
    org.state = { ...org.state, currentOrgId: 'org-1' };
    window.history.replaceState(null, '', '/flows/f1#runs&orgs=all');
    await show('partner');
    expect(screen.getByTestId('flow-runs-scope').textContent).toBe('Only the runs of Acme Corp are shown.');
    expect(screen.queryByTestId('flow-runs-scope-toggle')).toBeNull();
  });

  it('shows no raw id while the list of organizations is loading', async () => {
    serve({ runs: ledger(1) });
    org.state = { organizations: [], currentOrgId: 'org-1', organizationsLoaded: false, error: null };
    const view = await show('partner');
    expect(screen.getByTestId('flow-runs-scope').textContent).toBe('Only the runs of the selected organization are shown.');
    expect(view.container.textContent).not.toContain('org-1');
    // Not blank: the list may never come.
    expect(screen.getByTestId('flow-run-row-r1').lastElementChild!.textContent).toBe('Unknown');
  });

  it('offers no way to all organizations to a viewer who has only one', async () => {
    serve({ runs: ledger(3) });
    viewer.scope = 'organization';
    org.state = { organizations: [{ id: 'org-1', name: 'Acme Corp' }], currentOrgId: 'org-1' };
    await show('partner');
    expect(screen.getByTestId('flow-runs-scope').textContent).toContain('Only the runs of Acme Corp are shown.');
    expect(screen.queryByTestId('flow-runs-scope-toggle')).toBeNull();
  });

  it("says nothing without a selected organization, and reads an organization's own flow whatever the header shows", async () => {
    serve({ runs: ledger(3) });
    const view = await show('partner');
    expect(screen.queryByTestId('flow-runs-scope')).toBeNull();
    view.unmount();
    org.state.currentOrgId = 'org-2';
    await show('organization');
    expect(screen.queryByTestId('flow-runs-scope')).toBeNull();
    expect(api.listFlowRuns.mock.lastCall![1]).toMatchObject({ allOrgs: true });
  });
});
