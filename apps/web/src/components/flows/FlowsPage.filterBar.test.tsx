/**
 * The Flows list on the shared filter bar (#14894): what it can be filtered by,
 * what a link opens, how a failed read looks, and that an action leaves the
 * filter, the page and the focus where they were.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<Record<string, unknown>>()), fetchWithAuth }));
vi.mock('../../stores/featuresStore', () => ({
  useFlowsGate: () => ({ enabled: true, loaded: true }),
  useFeaturesStore: (sel: (s: unknown) => unknown) => sel({ loaded: true, configOk: true, reloading: false }),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { encodeListFilter } from '../shared/list/useListHashState';
import FlowsPage from './FlowsPage';

type Flow = { id: string; name: string; status: string; definitionVersion: number };
const NAMES = ['draft', 'enabled', 'paused', 'disabled'];
let flows: Flow[] = [];
/** Answers GET /flows in place of the list below, when set. */
let answer: ((query: URLSearchParams) => Response | Promise<Response> | null) | null = null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const make = (id: string, status: string): Flow => ({ id, name: `Flow ${id}`, status, definitionVersion: 1 });
const dto = (flow: Flow) => ({
  ...flow, slug: flow.id, ownerScope: 'organization', orgId: 'org-1', partnerId: null, effectiveTier: 1,
  triggerType: 'schedule', triggerTypes: ['schedule'], updatedAt: '2026-10-20T02:00:00.000Z',
});
const listed = (query: URLSearchParams) => {
  const all = flows.filter((f) => !query.get('status') || f.status === query.get('status'));
  const offset = Number(query.get('offset'));
  return json({ flows: all.slice(offset, offset + Number(query.get('limit'))).map(dto), total: all.length });
};

const is = (value: unknown, field = 'status', operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const link = (...conditions: FilterCondition[]) => `filters=${encodeListFilter({ operator: 'AND', conditions })}`;
const open = (hash = '') => {
  window.history.replaceState(null, '', `/flows${hash && `#${hash}`}`);
  return render(<FlowsPage />);
};
const go = (hash: string) => act(async () => {
  window.history.replaceState(null, '', `/flows#${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const reads = () => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/flows?'));
const lastRead = () => Object.fromEntries(new URLSearchParams(reads().at(-1)!.split('?')[1]));
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init.body));
const part = (name: string) => screen.getByTestId(`flows-filter-bar-${name}`);
const row = (id: string) => screen.findByTestId(`flow-table-row-${id}`);
const shownRows = () => screen.queryAllByTestId(/^flow-table-row-/).map((el) => el.dataset.testid!.replace('flow-table-row-', ''));
const tick = (id: string) => fireEvent.click(screen.getByTestId(`flow-table-select-${id}`));
const press = (testId: string) => act(async () => { fireEvent.click(screen.getByTestId(testId)); });

beforeEach(() => {
  vi.clearAllMocks();
  answer = null;
  flows = NAMES.map((status) => make(status, status));
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const { action, items } = JSON.parse(String(init.body)) as { action: string; items: Array<{ id: string }> };
      const ids = items.map((item) => item.id);
      if (action === 'delete_draft') flows = flows.filter((f) => !ids.includes(f.id));
      else flows = flows.map((f) => (ids.includes(f.id) ? { ...f, status: action === 'enable' ? 'enabled' : 'disabled', definitionVersion: 2 } : f));
      return json({
        batchId: 'b', total: ids.length, succeeded: ids.length, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {},
        results: ids.map((id) => ({ id, outcome: 'succeeded' })),
      });
    }
    const query = new URLSearchParams(url.split('?')[1]);
    return (await answer?.(query)) ?? listed(query);
  });
  useAuthStore.setState({ user: { permissions: [{ resource: 'automations', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('what a link opens', () => {
  it('the plain address reads every flow', async () => {
    open();
    await row('draft');
    expect(shownRows()).toEqual(NAMES);
    expect(lastRead()).toEqual({ limit: '50', offset: '0' });
  });

  it('a page and a page size are read as before', async () => {
    flows = Array.from({ length: 30 }, (_, i) => make(`f${i}`, 'draft'));
    open('page=2&size=25');
    await row('f25');
    expect(lastRead()).toEqual({ limit: '25', offset: '25' });
  });

  it('200 rows a page are two requests, because one answers 100 at most', async () => {
    flows = Array.from({ length: 130 }, (_, i) => make(`f${i}`, 'draft'));
    answer = (query) => (Number(query.get('limit')) > 100 ? json({}, 400) : null);
    open(`${link(is('draft'))}&size=200`);
    await row('f129');
    expect(shownRows()).toHaveLength(130);
    expect(reads().map((url) => url.split('?')[1])).toEqual(['status=draft&limit=100&offset=0', 'status=draft&limit=100&offset=100']);
    expect(screen.getByTestId('flow-pager-range')).toHaveTextContent('130');
  });

  it('200 rows a page are one request when there are no more than 100', async () => {
    open('size=200');
    await row('draft');
    expect(reads()).toHaveLength(1);
  });

  describe('a page of 200 while the flows change', () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `f${from + i}`);
    const page = (names: string[], total: number) => json({ flows: names.map((id) => dto(make(id, 'draft'))), total });
    /** Answers the reads one after another; the last answer stays. */
    const inTurn = (...pages: Array<() => Response>) => {
      let next = 0;
      answer = () => pages[Math.min(next++, pages.length - 1)]!();
    };

    it('reads it once more when a flow moved to the front between the two requests', async () => {
      const moved = ['f120', ...ids(0, 120), ...ids(121, 130)];
      inTurn(() => page(ids(0, 100), 130), () => page(moved.slice(100), 130), () => page(moved.slice(0, 100), 130), () => page(moved.slice(100), 130));
      open('size=200');
      await row('f120');
      expect(shownRows()).toEqual(moved);
      expect(reads()).toHaveLength(4);
    });

    it('reads it once more when one of the first hundred was deleted, also when the page is full', async () => {
      const left = ids(0, 300).filter((id) => id !== 'f5');
      inTurn(() => page(ids(0, 100), 300), () => page(left.slice(100, 200), 299), () => page(left.slice(0, 100), 299), () => page(left.slice(100, 200), 299));
      open('size=200');
      await row('f100');
      expect(shownRows()).toEqual(left.slice(0, 200));
      expect(reads()).toHaveLength(4);
    });

    it('once only: what the second time brings is shown', async () => {
      answer = (query) => (query.get('offset') === '0' ? page(ids(0, 100), 130) : page(ids(101, 130), 130));
      open('size=200');
      await row('f129');
      expect(shownRows()).toHaveLength(129);
      expect(reads()).toHaveLength(4);
    });

    it('a row that is in both answers is shown once', async () => {
      inTurn(() => page(ids(0, 100), 130), () => page(ids(99, 130), 131));
      open('size=200');
      await row('f129');
      expect(shownRows()).toEqual(ids(0, 130));
      expect(reads()).toHaveLength(2);
    });

    it('a second request that fails is an error for the whole page', async () => {
      answer = (query) => (query.get('offset') === '0' ? page(ids(0, 100), 130) : json({}, 500));
      open('size=200');
      await screen.findByTestId('flow-state-error');
      expect(shownRows()).toEqual([]);
    });

    it('a filter that was left sends no second request', async () => {
      let first!: () => void;
      answer = (query) => (query.get('status') === 'draft' ? new Promise((resolve) => { first = () => resolve(page(ids(0, 100), 130)); }) : null);
      open(`${link(is('draft'))}&size=200`);
      await waitFor(() => expect(reads()).toHaveLength(1));
      fireEvent.click(part('quick-paused'));
      await row('paused');
      await act(async () => first());
      expect(reads().filter((url) => url.includes('status=draft'))).toHaveLength(1);
    });
  });

  it.each(NAMES)('"status is %s" is the first request, with its chip', async (status) => {
    open(link(is(status)));
    await row(status);
    expect(reads()).toHaveLength(1);
    expect(lastRead()).toEqual({ limit: '50', offset: '0', status });
    expect(shownRows()).toEqual([status]);
    expect(part('chip-status')).toHaveTextContent(new RegExp(`Status is ${status}`, 'i'));
  });

  it.each([
    ['two statuses', is(['draft', 'paused'], 'status', 'in'), 'chip-status', /Draft, Paused/, 'The flow list takes one status at a time'],
    ['"is not"', is('draft', 'status', 'notEquals'), 'chip-status', /Draft/, 'The flow list cannot be filtered by this'],
    ['a status there is not', is('archived'), 'chip-status', /archived/, 'The flow list cannot be filtered by this'],
    ['another field', is('x', 'name', 'contains'), 'chip-name', /name/, 'The flow list cannot be filtered by this'],
  ])('%s holds the list and is shown, with the reason', async (_name, condition, chip, text, reason) => {
    open(link(condition));
    const before = window.location.hash;
    expect(await screen.findByTestId('flow-state-unreadable')).toBeInTheDocument();
    expect(part(chip)).toHaveTextContent(text);
    expect(part('reasons')).toHaveTextContent(reason);
    expect(reads()).toEqual([]);
    expect(before).toContain(link(condition));
    expect(window.location.hash).toContain(link(condition));
  });

  it('two statuses joined with AND hold the list too', async () => {
    open(link(is('draft'), is('paused')));
    expect(await screen.findByTestId('flow-state-unreadable')).toBeInTheDocument();
    expect(part('reasons')).toHaveTextContent('one status at a time');
    expect(reads()).toEqual([]);
  });

  it('a filter that cannot be read holds the list until it is cleared', async () => {
    open('filters=broken');
    await screen.findByTestId('flow-state-unreadable');
    expect(part('unreadable')).toBeInTheDocument();
    expect(reads()).toEqual([]);
    fireEvent.click(part('clear'));
    await row('draft');
    expect(window.location.hash).not.toContain('filters');
  });

  it('one link after another, and the same one twice', async () => {
    open(link(is('draft')));
    await row('draft');
    await go(link(is('paused')));
    await row('paused');
    expect(shownRows()).toEqual(['paused']);
    await go(link(is('paused')));
    expect(shownRows()).toEqual(['paused']);
    expect(lastRead().status).toBe('paused');
  });
});

describe('the bar', () => {
  it('offers the status with "is", and no search, no other field and no Advanced', async () => {
    open(link(is('paused')));
    await row('paused');
    expect(screen.queryByTestId('flows-filter-bar-search')).toBeNull();
    expect(screen.queryByTestId('flows-filter-bar-advanced')).toBeNull();
    fireEvent.click(part('add'));
    expect(within(part('fields')).getAllByTestId(/^flows-filter-bar-field-/).map((el) => el.dataset.testid)).toEqual(['flows-filter-bar-field-status']);
    fireEvent.click(part('chip-status'));
    const [operator, value] = within(part('chip-status-editor')).getAllByRole('combobox') as HTMLSelectElement[];
    expect([...operator!.options].map((o) => o.value)).toEqual(['equals']);
    expect([...value!.options].map((o) => o.value)).toEqual(NAMES);
  });

  it('drawing the editor changes nothing, also for a filter the list refuses', async () => {
    const hash = link(is(['draft', 'paused'], 'status', 'in'));
    open(hash);
    await screen.findByTestId('flow-state-unreadable');
    fireEvent.click(part('chip-status'));
    expect(part('chip-status-editor')).toBeInTheDocument();
    fireEvent.click(part('chip-status-apply'));
    expect(window.location.hash).toContain(hash);
    expect(reads()).toEqual([]);
  });

  it('one press chooses a status, another press replaces it, and page 1 is read', async () => {
    flows = Array.from({ length: 60 }, (_, i) => make(`f${i}`, i < 30 ? 'draft' : 'paused'));
    open('page=2&size=25');
    await row('f25');
    fireEvent.click(part('quick-draft'));
    await waitFor(() => expect(lastRead()).toEqual({ limit: '25', offset: '0', status: 'draft' }));
    fireEvent.click(part('quick-paused'));
    await waitFor(() => expect(lastRead()).toEqual({ limit: '25', offset: '0', status: 'paused' }));
    expect(window.location.hash).toContain(link(is('paused')));
  });

  it('Clear keeps the page size', async () => {
    open(`${link(is('paused'))}&size=25`);
    await row('paused');
    fireEvent.click(part('clear'));
    await row('draft');
    expect(lastRead()).toEqual({ limit: '25', offset: '0' });
    expect(window.location.hash).toContain('size=25');
  });

  it('nothing under a filter is not "no flows yet", and Clear is offered', async () => {
    flows = [make('a', 'draft')];
    open(link(is('paused')));
    await screen.findByTestId('flow-state-no-match');
    expect(screen.queryByTestId('flow-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('flow-state-clear-filters'));
    await row('a');
  });

  it('the link to the limits stays under a filter', async () => {
    open(link(is('paused')));
    await row('paused');
    expect(screen.getByTestId('flows-limits-link')).toHaveAttribute('href', '/settings/flow-limits');
  });
});

describe('a read that fails under a filter', () => {
  const timedOut = () => Promise.reject(new DOMException('Request timed out after 30s', 'TimeoutError'));
  it.each<[string, () => Response | Promise<Response>, string]>([
    ['a request that got no answer in time', timedOut, 'flow-state-timeout'],
    ['a gateway timeout', () => json({}, 504), 'flow-state-timeout'],
    ['a query over its time', () => json({ code: 'LIST_QUERY_TIMEOUT' }, 503), 'flow-state-timeout'],
    ['a server fault', () => json({ error: 'boom' }, 500), 'flow-state-error'],
    ['an outage', () => json({}, 503), 'flow-state-error'],
  ])('%s says so in the words of the list, and Retry reads the same filter', async (_name, fail, state) => {
    answer = fail;
    open(link(is('paused')));
    const failed = await screen.findByTestId(state);
    expect(failed).toHaveTextContent(state === 'flow-state-timeout' ? 'The list took too long to load' : 'The list could not be loaded');
    // Not the server's words, nor a sentence that was made in the language of the failure.
    expect(failed).not.toHaveTextContent(/boom|timed out|Could not load flows/);
    expect(part('chip-status')).toBeInTheDocument();
    answer = null;
    fireEvent.click(screen.getByTestId('flow-state-retry'));
    await row('paused');
    expect(lastRead().status).toBe('paused');
    expect(screen.queryByTestId(state)).toBeNull();
  });

  it('a refusal is access denied, without Retry', async () => {
    answer = () => json({ error: 'no' }, 403);
    open(link(is('paused')));
    expect(await screen.findByTestId('flow-state-forbidden')).toHaveTextContent('Access denied');
    expect(screen.queryByTestId('flow-state-retry')).toBeNull();
    expect(shownRows()).toEqual([]);
  });

  it('the error of one filter goes when another is read, and when it is read again', async () => {
    answer = (query) => (query.get('status') === 'paused' ? json({}, 500) : null);
    open(link(is('paused')));
    await screen.findByTestId('flow-state-error');
    fireEvent.click(part('quick-draft'));
    await row('draft');
    expect(screen.queryByTestId('flow-state-error')).toBeNull();
    answer = null;
    fireEvent.click(part('quick-paused'));
    await row('paused');
    expect(screen.queryByTestId('flow-state-error')).toBeNull();
  });
});

describe('ticked rows', () => {
  it('go when the filter changes, and stay on another page', async () => {
    flows = Array.from({ length: 30 }, (_, i) => make(`f${i}`, 'enabled'));
    open('size=25');
    await row('f0');
    tick('f0');
    fireEvent.click(screen.getByTestId('flow-pager-next'));
    await row('f25');
    expect(screen.getByTestId('flow-bulk-count')).toHaveTextContent('1 selected');
    fireEvent.click(part('quick-enabled'));
    await waitFor(() => expect(screen.queryByTestId('flow-bulk')).toBeNull());
    await row('f0');
    expect(screen.queryByTestId('flow-bulk')).toBeNull();
  });

  it('nothing can be ticked while the rows are those of the filter before', async () => {
    open();
    await row('draft');
    let release!: () => void;
    answer = (query) => new Promise((resolve) => { release = () => resolve(listed(query)); });
    fireEvent.click(part('quick-paused'));
    await waitFor(() => expect(lastRead().status).toBe('paused'));
    expect(shownRows()).toEqual(NAMES);
    tick('enabled');
    expect(screen.queryByTestId('flow-bulk')).toBeNull();
    await act(async () => release());
    await waitFor(() => expect(shownRows()).toEqual(['paused']));
  });
});

describe('after an action', () => {
  it('a row that no longer matches goes with the next read; the message counts, the bar and the filter stay', async () => {
    flows = [make('a', 'enabled'), make('b', 'enabled'), make('c', 'enabled')];
    open(link(is('enabled')));
    await row('a');
    const bar = screen.getByTestId('flows-filter-bar');
    tick('a');
    tick('b');
    await press('flow-bulk-action-disable');
    await press('flow-disable-confirm');
    await waitFor(() => expect(shownRows()).toEqual(['c']));
    expect(posts()).toEqual([{ action: 'disable', items: [{ id: 'a', expectedVersion: 1 }, { id: 'b', expectedVersion: 1 }] }]);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringContaining('2') }));
    expect(lastRead().status).toBe('enabled');
    expect(screen.getByTestId('flows-filter-bar')).toBe(bar);
    expect(screen.queryByTestId('flow-bulk')).toBeNull();
  });

  it('focus stays in the list when the bulk bar goes, and when no row is left', async () => {
    const user = userEvent.setup();
    const { container } = open(link(is('draft')));
    await row('draft');
    await user.click(screen.getByTestId('flow-table-select-draft'));
    await user.click(screen.getByTestId('flow-bulk-action-delete_draft'));
    await user.click(await screen.findByTestId('flow-delete-draft-confirm'));
    await screen.findByTestId('flow-state-no-match');
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(container).toContainElement(document.activeElement as HTMLElement);
  });

  it('focus goes from a row that leaves to the one that took its place', async () => {
    flows = [make('a', 'enabled'), make('b', 'enabled')];
    const user = userEvent.setup();
    open(link(is('enabled')));
    await row('a');
    await user.click(within(await row('a')).getByTestId('flow-menu-a'));
    await user.click(await screen.findByTestId('flow-action-disable-a'));
    await user.click(await screen.findByTestId('flow-disable-confirm'));
    await waitFor(() => expect(shownRows()).toEqual(['b']));
    await waitFor(async () => expect(await row('b')).toContainElement(document.activeElement as HTMLElement));
  });

  it('focus moves once when the question closes, not to the list and back to the row', async () => {
    const user = userEvent.setup();
    const { container } = open();
    await user.click(within(await row('enabled')).getByTestId('flow-menu-enabled'));
    await user.click(await screen.findByTestId('flow-action-disable-enabled'));
    const confirm = await screen.findByTestId('flow-disable-confirm');
    const list = container.querySelector('[data-testid="flow"]')!.parentElement!;
    const taken = vi.spyOn(list, 'focus');
    await user.click(confirm);
    await waitFor(async () => expect(within(await row('enabled')).getByTestId('flow-status-enabled')).toHaveTextContent('Disabled'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(taken).not.toHaveBeenCalled();
    expect(await row('enabled')).toContainElement(document.activeElement as HTMLElement);
  });

  it('a page that is empty after it goes to the last one with rows, still filtered', async () => {
    flows = Array.from({ length: 26 }, (_, i) => make(`f${i}`, 'draft'));
    open(`${link(is('draft'))}&page=2&size=25`);
    await row('f25');
    tick('f25');
    await press('flow-bulk-action-delete_draft');
    await press('flow-delete-draft-confirm');
    await row('f0');
    expect(lastRead()).toEqual({ limit: '25', offset: '0', status: 'draft' });
    expect(window.location.hash).not.toContain('page=');
  });

  it('a failed read after it is an error with Retry, not the old rows', async () => {
    open(link(is('enabled')));
    await row('enabled');
    tick('enabled');
    await press('flow-bulk-action-disable');
    answer = () => json({}, 500);
    await press('flow-disable-confirm');
    await screen.findByTestId('flow-state-error');
    expect(shownRows()).toEqual([]);
  });
});

describe('an open question', () => {
  const ask = async (hash = '') => {
    open(hash);
    await row('enabled');
    tick('enabled');
    await press('flow-bulk-action-disable');
    expect(screen.getByTestId('flow-disable-confirm')).toBeInTheDocument();
  };

  /** The requests that change flows wait from here on, until the function it answers is called. */
  const holdPosts = () => {
    let done!: () => void;
    const now = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Promise((resolve) => { done = () => resolve(now(url, init)); }) : now(url, init));
    return () => act(async () => done());
  };

  it('goes away when the filter changes', async () => {
    await ask();
    await go(link(is('draft')));
    expect(screen.queryByTestId('flow-disable-confirm')).toBeNull();
    expect(posts()).toEqual([]);
  });

  it.each([
    ['delete drafts', 'draft', 'delete_draft', 'flow-delete-draft-confirm'],
    ['enable several flows', 'paused', 'enable', 'flow-bulk-enable-confirm'],
  ])('to %s goes away when the filter changes', async (_name, status, action, confirm) => {
    flows = [make('a', status), make('b', status)];
    open();
    await row('a');
    tick('a');
    tick('b');
    await press(`flow-bulk-action-${action}`);
    expect(screen.getByTestId(confirm)).toBeInTheDocument();
    await go(link(is('disabled')));
    expect(screen.queryByTestId(confirm)).toBeNull();
    expect(posts()).toEqual([]);
  });

  describe('about a row of the filter before', () => {
    /** Presses Paused, and Disable on the enabled row that is still there; `arrive` brings the paused rows. */
    const askStale = async () => {
      open();
      await row('enabled');
      let arrive!: () => void;
      answer = (query) => (query.get('status') === 'paused' ? new Promise((resolve) => { arrive = () => resolve(listed(query)); }) : null);
      fireEvent.click(part('quick-paused'));
      await waitFor(() => expect(lastRead().status).toBe('paused'));
      fireEvent.click(within(await row('enabled')).getByTestId('flow-menu-enabled'));
      await press('flow-action-disable-enabled');
      expect(screen.getByTestId('flow-disable-confirm')).toBeInTheDocument();
      return () => act(async () => arrive());
    };

    it('names its flow', async () => {
      await askStale();
      expect(screen.getByRole('dialog')).toHaveAccessibleName('Disable "Flow enabled"');
    });

    it('goes away when the new rows are shown', async () => {
      const arrive = await askStale();
      await arrive();
      await row('paused');
      expect(shownRows()).toEqual(['paused']);
      expect(screen.queryByTestId('flow-disable-confirm')).toBeNull();
      expect(posts()).toEqual([]);
    });

    it('goes away when the new rows could not be read', async () => {
      await askStale();
      answer = () => json({}, 500);
      fireEvent.click(part('quick-draft'));
      fireEvent.click(within(await row('enabled')).getByTestId('flow-menu-enabled'));
      await press('flow-action-disable-enabled');
      await screen.findByTestId('flow-state-error');
      expect(screen.queryByTestId('flow-disable-confirm')).toBeNull();
    });

    it('stays while its request runs', async () => {
      const arrive = await askStale();
      const done = holdPosts();
      await press('flow-disable-confirm');
      await arrive();
      await row('paused');
      expect(screen.getByTestId('flow-disable-confirm')).toBeInTheDocument();
      await done();
      await waitFor(() => expect(screen.queryByTestId('flow-disable-confirm')).toBeNull());
    });
  });

  it('about ticked rows stays while its request runs, also when the filter changes', async () => {
    await ask();
    const done = holdPosts();
    await press('flow-disable-confirm');
    await go(link(is('draft')));
    await waitFor(() => expect(shownRows()).toEqual(['draft']));
    expect(screen.getByTestId('flow-disable-confirm')).toBeInTheDocument();
    await done();
    await waitFor(() => expect(screen.queryByTestId('flow-disable-confirm')).toBeNull());
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('goes away when the organization changes', async () => {
    await ask();
    await act(async () => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    expect(screen.queryByTestId('flow-disable-confirm')).toBeNull();
  });

  describe('to enable one flow', () => {
    const detail = () => json({
      flow: { ...dto(make('disabled', 'disabled')), definition: { version: 1, name: 'n', inputs: [], trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }, steps: [] }, preApprovalEligibility: {}, preApprovedStepIds: [] },
      validation: { valid: true, effectiveTier: 1, issues: [], steps: [] },
    });
    /** Presses Enable in the row's menu; `read` and `enable` answer the requests that follow. */
    const pressEnable = async (read: () => Promise<Response>, enable?: () => Promise<Response>) => {
      const list = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
        url === '/flows/disabled' ? read() : url === '/flows/disabled/enable' ? enable!() : list(url, init));
      open();
      fireEvent.click(within(await row('disabled')).getByTestId('flow-menu-disabled'));
      await press('flow-action-enable-disabled');
    };

    it('does not open over another list than the one it was pressed in', async () => {
      let release!: () => void;
      await pressEnable(() => new Promise((resolve) => { release = () => resolve(detail()); }));
      await go(link(is('draft')));
      await act(async () => release());
      expect(screen.queryByTestId('flow-enable-dialog')).toBeNull();
    });

    it('goes away when the filter changes', async () => {
      await pressEnable(async () => detail());
      expect(await screen.findByTestId('flow-enable-dialog')).toBeInTheDocument();
      await go(link(is('draft')));
      expect(screen.queryByTestId('flow-enable-dialog')).toBeNull();
    });

    it('a late answer about a flow that was cancelled leaves the question about the next one alone', async () => {
      let refuse!: () => void;
      await pressEnable(async () => detail(), () => new Promise((resolve) => { refuse = () => resolve(json({ error: 'version_conflict' }, 409)); }));
      await screen.findByTestId('flow-enable-dialog');
      await press('flow-enable-confirm');
      await press('flow-enable-cancel');
      fireEvent.click(within(await row('enabled')).getByTestId('flow-menu-enabled'));
      await press('flow-action-disable-enabled');
      await act(async () => refuse());
      expect(screen.getByTestId('flow-disable-confirm')).toBeInTheDocument();
      expect(screen.queryByTestId('flow-enable-dialog')).toBeNull();
      // The question that is open is not the one that was answered: it still goes with its list.
      await go(link(is('draft')));
      expect(screen.queryByTestId('flow-disable-confirm')).toBeNull();
    });

    it('keeps the focus when a 409 reads its flow and the list again', async () => {
      let refuse!: () => void;
      await pressEnable(async () => detail(), () => new Promise((resolve) => { refuse = () => resolve(json({ error: 'version_conflict' }, 409)); }));
      await screen.findByTestId('flow-enable-dialog');
      screen.getByTestId('flow-enable-confirm').focus();
      await press('flow-enable-confirm');
      // A browser takes the focus from a button that is disabled; jsdom does not.
      act(() => screen.getByTestId('flow-enable-confirm').blur());
      flows = flows.filter((f) => f.id !== 'draft'); // the list behind the question changes too
      await act(async () => refuse());
      await waitFor(() => expect(shownRows()).not.toContain('draft'));
      await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
      expect(screen.getByTestId('flow-enable-error-version_conflict')).toBeInTheDocument();
      expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    });

    it('stays while its request runs, so a refusal is still read', async () => {
      let refuse!: () => void;
      await pressEnable(async () => detail(), () => new Promise((resolve) => { refuse = () => resolve(json({ error: 'webhook_secret_missing' }, 422)); }));
      await screen.findByTestId('flow-enable-dialog');
      await press('flow-enable-confirm');
      await go(link(is('draft')));
      await act(async () => refuse());
      expect(await screen.findByTestId('flow-enable-error-webhook_secret_missing')).toBeInTheDocument();
      await waitFor(() => expect(shownRows()).toEqual(['draft']));
      expect(screen.getByTestId('flow-enable-error-webhook_secret_missing')).toBeInTheDocument();
      await go(link(is('paused')));
      expect(screen.queryByTestId('flow-enable-dialog')).toBeNull();
    });
  });

  it.each([
    ['disable', 'enabled', 'disable', 'flow-disable-confirm'],
    ['enable', 'paused', 'enable', 'flow-bulk-enable-confirm'],
    ['delete drafts', 'draft', 'delete_draft', 'flow-delete-draft-confirm'],
  ])('to %s cannot be closed while its request runs', async (_name, status, action, confirm) => {
    flows = [make('a', status), make('b', status)];
    open();
    await row('a');
    tick('a');
    tick('b');
    await press(`flow-bulk-action-${action}`);
    const done = holdPosts();
    await press(confirm);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(screen.getByTestId(confirm)).toBeInTheDocument();
    await done();
    await waitFor(() => expect(screen.queryByTestId(confirm)).toBeNull());
  });

  it('is about the row as it was, also when the list was read again meanwhile', async () => {
    flows = Array.from({ length: 30 }, (_, i) => make(`f${i}`, 'enabled'));
    open('size=25');
    await row('f0');
    tick('f0');
    await press('flow-bulk-action-disable');
    // Somebody else changed it; Back and Forward read the page again.
    flows = flows.map((f) => ({ ...f, definitionVersion: 9 }));
    await go('size=25&page=2');
    await row('f25');
    await go('size=25');
    await row('f0');
    await press('flow-disable-confirm');
    expect(posts()[0].items).toEqual([{ id: 'f0', expectedVersion: 1 }]);
  });
});

it('an older answer replaces neither the rows nor the versions of a newer one', async () => {
  const waiting: Array<() => void> = [];
  answer = (query) => (query.get('status') === 'enabled'
    ? new Promise((resolve) => { waiting.push(() => resolve(json({ flows: [dto({ ...make('x', 'enabled'), definitionVersion: 1 })], total: 1 }))); })
    : json({ flows: [dto({ ...make('x', 'enabled'), definitionVersion: 5 })], total: 1 }));
  open(link(is('enabled')));
  await waitFor(() => expect(waiting).toHaveLength(1));
  fireEvent.click(part('clear'));
  await row('x');
  await act(async () => waiting[0]!());
  tick('x');
  await press('flow-bulk-action-disable');
  await press('flow-disable-confirm');
  expect(posts()[0].items).toEqual([{ id: 'x', expectedVersion: 5 }]);
});

it('the header’s organization switch keeps the status and drops the page', async () => {
  const { unmount } = open(`${link(is('paused'))}&size=25&page=2`);
  await screen.findByTestId('flows-filter-bar');
  const kept = orgSwitchKeptHash();
  unmount();
  expect(kept).toContain(link(is('paused')));
  expect(kept).not.toContain('page=');
  // The page of the next organization opens on what was kept.
  open(kept!);
  await row('paused');
  expect(lastRead()).toEqual({ limit: '25', offset: '0', status: 'paused' });
});
