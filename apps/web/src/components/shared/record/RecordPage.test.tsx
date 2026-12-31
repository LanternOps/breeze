const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import type { JSX } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecordPage } from './RecordPage';
import { useRecordSource } from './useRecordSource';
import type { RecordContext, RecordPageBase, RecordSource, RecordTabsContent } from './types';

const perms = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> | undefined }));
vi.mock('@/lib/permissions', async (orig) => {
  const real = await orig<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({
      permissions: perms.current,
      can: (r: never, a: never) => real.hasPermission(perms.current as never, r, a),
    }),
  };
});

interface Thing {
  id: string;
  name: string;
}

const thing = (id: string, name = `Thing ${id}`): Thing => ({ id, name });
let ctx: RecordContext<Thing>;

type Page = RecordPageBase<Thing> & RecordTabsContent<Thing>;
const base = (id = 'a'): Page => ({
  kind: 'site',
  id,
  object: 'thing',
  home: { href: '/things', label: 'Back to things' },
  testId: 'thing',
  breadcrumbs: (r) => [{ label: 'Things', href: '/things' }, { label: r.name }],
  header: (r) => ({ title: r.name, scope: { orgId: null }, actions: [] }),
  tabs: (_r, c) => {
    ctx = c;
    return [
      { id: 'overview', label: 'Overview', icon: null, render: (r) => <p data-testid="overview-panel">{r.name}</p> },
      { id: 'runs', label: 'Runs', icon: null, render: () => <p data-testid="runs-panel" /> },
    ];
  },
});

type Load = (id: string, signal: AbortSignal) => Promise<Thing>;
const page = (load: Load, extra: Partial<Page> = {}, id = 'a') => (
  <RecordPage<Thing> {...base(id)} {...extra} load={load} />
);
const title = () => screen.queryByRole('heading', { level: 1 })?.textContent ?? null;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  perms.current = [];
  window.location.hash = '';
  setPageContext.mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe('RecordPage: states of its own read', () => {
  it('loading is a busy region headed by the kind of record, and the record replaces it', async () => {
    const read = deferred<Thing>();
    render(page(() => read.promise));
    expect(screen.getByTestId('thing-loading')).toHaveAttribute('aria-busy', 'true');
    expect(title()).toBe('Thing');
    await act(async () => read.resolve(thing('a')));
    expect(title()).toBe('Thing a');
    expect(screen.queryByTestId('thing-loading')).toBeNull();
  });

  it("404 shows not found with the page's detail", async () => {
    const notFoundDetail = vi.fn(async () => <span>It was archived.</span>);
    render(page(() => Promise.reject({ kind: 'notFound' }), { notFoundDetail }));
    const card = await screen.findByTestId('thing-not-found');
    expect(card).toHaveTextContent('This thing was not found');
    expect(card).toHaveTextContent('It was archived.');
    expect(notFoundDetail).toHaveBeenCalledWith('a');
    expect(screen.getByRole('link', { name: 'Back to things' })).toHaveAttribute('href', '/things');
    expect(screen.queryByTestId('thing-error-action')).toBeNull();
  });

  it('a 404 is not announced before its detail is known, and a detail that fails leaves the plain state', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const detail = deferred<null>();
    render(page(() => Promise.reject({ kind: 'notFound' }), { notFoundDetail: () => detail.promise }));
    await act(async () => undefined);
    expect(screen.queryByTestId('thing-not-found')).toBeNull();
    await act(async () => detail.reject(new Error('down')));
    expect(screen.getByTestId('thing-not-found')).toHaveTextContent('It may have been deleted');
  });

  it.each([
    ['refused', { kind: 'forbidden' }, 'thing-forbidden'],
    ['failed', { kind: 'error' }, 'thing-error'],
    ['timed out', { kind: 'timeout' }, 'thing-error'],
    ['not found', { kind: 'notFound' }, 'thing-not-found'],
  ])('a read that was %s keeps the one first-level heading it had while loading', async (_name, failure, testId) => {
    const read = deferred<Thing>();
    render(page(() => read.promise));
    const heading = screen.getByRole('heading', { level: 1 });
    await act(async () => read.reject(failure));
    expect(screen.getByTestId(testId)).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toEqual([heading]);
    expect(heading).toHaveTextContent('Thing');
  });

  it('a card has the heading beside it, unless it brings its own', async () => {
    const card = (answer: object) => page(() => Promise.reject({ kind: 'notFound' }), { notFoundDetail: async () => answer as never });
    const view = render(card({ card: <p data-testid="card" /> }));
    await screen.findByTestId('card');
    expect(title()).toBe('Thing');
    view.unmount();
    render(card({ card: <h1 data-testid="card">Own</h1>, hasHeading: true }));
    await screen.findByTestId('card');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(title()).toBe('Own');
  });

  it('after Retry, focus goes to what the state says and not to the heading that only names the kind', async () => {
    const load = vi.fn<Load>().mockRejectedValueOnce({ kind: 'error' }).mockImplementationOnce(async () => {
      await new Promise((done) => setTimeout(done, 5));
      throw { kind: 'notFound' };
    });
    render(page(load));
    const retry = await screen.findByTestId('thing-error-action');
    retry.focus();
    fireEvent.click(retry);
    await screen.findByTestId('thing-not-found');
    await waitFor(() => expect(screen.getByRole('heading', { level: 2 })).toHaveFocus());
  });

  it('a card in place of not found goes with a reload, and is not drawn again before the page is asked again', async () => {
    const drawn: string[] = [];
    const Card = ({ name }: { name: string }) => {
      drawn.push(name);
      return <p data-testid={`card-${name}`} />;
    };
    let reload!: () => void;
    const second = deferred<{ card: JSX.Element }>();
    const notFoundDetail = vi.fn().mockResolvedValueOnce({ card: <Card name="first" /> }).mockReturnValueOnce(second.promise);
    const Controlled = () => {
      const source = useRecordSource<Thing>('a', async () => {
        await new Promise((done) => setTimeout(done, 5));
        throw { kind: 'notFound' };
      });
      reload = () => void source.reload();
      return <RecordPage<Thing> {...base()} {...source} notFoundDetail={notFoundDetail} />;
    };
    render(<Controlled />);
    await screen.findByTestId('card-first');
    drawn.length = 0;
    await act(async () => reload());
    await waitFor(() => expect(notFoundDetail).toHaveBeenCalledTimes(2));
    expect(drawn).toEqual([]);
    await act(async () => second.resolve({ card: <Card name="second" /> }));
    expect(screen.getByTestId('card-second')).toBeInTheDocument();
  });

  it('403 shows access denied, and Retry beside the way to the list reads again', async () => {
    const notFoundDetail = vi.fn(async () => null);
    const load = vi.fn<Load>().mockRejectedValueOnce({ kind: 'forbidden' }).mockResolvedValueOnce(thing('a'));
    render(page(load, { notFoundDetail, copy: { forbidden: 'Not this thing' } }));
    expect(await screen.findByTestId('thing-forbidden')).toHaveTextContent('Not this thing');
    expect(screen.getByTestId('thing-forbidden-action')).toHaveAttribute('href', '/things');
    expect(screen.queryByTestId('thing-not-found')).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(title()).toBe('Thing a'));
    expect(load).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
    expect(notFoundDetail).not.toHaveBeenCalled();
  });

  it.each([
    ['5xx', { status: 500, body: { error: 'Database is down' } }, 'Database is down'],
    ['timeout', { kind: 'timeout' }, 'This took too long to load'],
  ])('%s shows Retry, which reads again', async (_name, failure, words) => {
    const load = vi.fn<Load>().mockRejectedValueOnce(failure).mockResolvedValueOnce(thing('a'));
    render(page(load));
    expect(await screen.findByTestId('thing-error')).toHaveTextContent(words);
    fireEvent.click(screen.getByTestId('thing-error-action'));
    await waitFor(() => expect(title()).toBe('Thing a'));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a 400 shows no Retry', async () => {
    render(page(() => Promise.reject({ status: 400, body: { error: 'Bad id' } })));
    expect(await screen.findByTestId('thing-error')).toHaveTextContent('Bad id');
    expect(screen.queryByTestId('thing-error-action')).toBeNull();
    // No Retry: the way back to the list is what is left.
    expect(screen.getByTestId('thing-error-home')).toHaveAttribute('href', '/things');
  });

  it('a loader that passes the signal on ends in the timeout state, with Retry', async () => {
    vi.useFakeTimers();
    try {
      const load: Load = (_id, signal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      render(page(load));
      await act(() => vi.advanceTimersByTimeAsync(29_000));
      expect(screen.queryByTestId('thing-error')).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(screen.getByTestId('thing-error')).toHaveTextContent('This took too long to load');
      expect(screen.getByTestId('thing-error-action')).toBeInTheDocument();
      expect(screen.queryByTestId('thing-error-home')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 401 is left to the auth redirect: no error is drawn', async () => {
    render(page(() => Promise.reject({ status: 401 })));
    await act(async () => undefined);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('thing-loading')).toBeInTheDocument();
  });

  it('an answer for the previous id is ignored', async () => {
    const reads = { a: deferred<Thing>(), b: deferred<Thing>() };
    const load: Load = (id) => reads[id as 'a' | 'b'].promise;
    const view = render(page(load));
    view.rerender(page(load, {}, 'b'));
    await act(async () => reads.b.resolve(thing('b')));
    expect(title()).toBe('Thing b');
    await act(async () => reads.a.resolve(thing('a')));
    expect(title()).toBe('Thing b');
  });

  it('a new id never shows the previous record, not for one render', async () => {
    const seen: Array<[string, string]> = [];
    const load: Load = async (id) => thing(id);
    const at = (id: string) =>
      page(load, { header: (r) => (seen.push([id, r.id]), { title: r.name, scope: { orgId: null }, actions: [] }) }, id);
    const view = render(at('a'));
    await waitFor(() => expect(title()).toBe('Thing a'));
    view.rerender(at('b'));
    expect(title()).toBe('Thing');
    await waitFor(() => expect(title()).toBe('Thing b'));
    expect(seen.filter(([asked, drawn]) => asked !== drawn)).toEqual([]);
  });
});

describe('RecordPage: reload and setRecord', () => {
  const open = async (load: Load) => {
    render(page(load));
    await waitFor(() => expect(title()).toBe('Thing a'));
  };

  it('a failed silent reload keeps the record and says so; its Retry clears the notice', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const load = vi.fn<Load>().mockResolvedValueOnce(thing('a')).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(thing('a', 'Newer'));
    await open(load);
    await act(() => ctx.reload({ silent: true }));
    expect(title()).toBe('Thing a');
    expect(screen.getByTestId('thing-refresh-failed')).toHaveTextContent('could not be refreshed');
    expect(screen.queryByTestId('thing-error')).toBeNull();
    fireEvent.click(screen.getByTestId('thing-refresh-retry'));
    await waitFor(() => expect(title()).toBe('Newer'));
    expect(screen.queryByTestId('thing-refresh-failed')).toBeNull();
  });

  it('keyboard focus goes from the Retry of a failed refresh to the title', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const load = vi.fn<Load>().mockResolvedValueOnce(thing('a')).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(thing('a', 'Newer'));
    await open(load);
    await act(() => ctx.reload({ silent: true }));
    screen.getByTestId('thing-refresh-retry').focus();
    fireEvent.click(screen.getByTestId('thing-refresh-retry'));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  it.each([['forbidden'], ['notFound']] as const)('a silent reload answered %s shows that answer, not the record', async (kind) => {
    const load = vi.fn<Load>().mockResolvedValueOnce(thing('a')).mockRejectedValueOnce({ kind });
    await open(load);
    await act(() => ctx.reload({ silent: true }));
    expect(title()).toBe('Thing');
    expect(screen.getByTestId(kind === 'forbidden' ? 'thing-forbidden' : 'thing-not-found')).toBeInTheDocument();
  });

  it('a silent reload shows no skeleton; a plain one does', async () => {
    const second = deferred<Thing>();
    const third = deferred<Thing>();
    const load = vi.fn<Load>().mockResolvedValueOnce(thing('a')).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    await open(load);
    act(() => void ctx.reload({ silent: true }));
    expect(title()).toBe('Thing a');
    await act(async () => second.resolve(thing('a', 'Second')));
    expect(title()).toBe('Second');
    act(() => void ctx.reload());
    expect(screen.getByTestId('thing-loading')).toBeInTheDocument();
    await act(async () => third.resolve(thing('a', 'Third')));
    expect(title()).toBe('Third');
  });

  it('a saved record is not replaced by a read that started before the save', async () => {
    const slow = deferred<Thing>();
    const load = vi.fn<Load>().mockResolvedValueOnce(thing('a')).mockReturnValueOnce(slow.promise);
    await open(load);
    act(() => void ctx.reload({ silent: true }));
    act(() => ctx.setRecord(thing('a', 'Saved')));
    await act(async () => slow.resolve(thing('a', 'Before the save')));
    expect(title()).toBe('Saved');
  });

  it('a save that answers after the page moved to another record is dropped', async () => {
    const load: Load = async (id) => thing(id);
    const view = render(page(load));
    await waitFor(() => expect(title()).toBe('Thing a'));
    const old = ctx;
    view.rerender(page(load, {}, 'b'));
    await waitFor(() => expect(title()).toBe('Thing b'));
    act(() => old.setRecord(thing('a', 'Late save')));
    expect(title()).toBe('Thing b');
  });

  it('anchors the assistant and names the browser tab', async () => {
    document.title = 'Things | Breeze RMM';
    render(page(async () => thing('a'), { context: (r) => ({ orgId: 'org-1', label: r.name }) }));
    await waitFor(() => expect(document.title).toBe('Thing a · Things | Breeze RMM'));
    expect(setPageContext).toHaveBeenCalledWith({ type: 'record', kind: 'site', id: 'a', orgId: 'org-1', label: 'Thing a' });
  });
});

describe('RecordPage: controlled', () => {
  const controlled = (props: Partial<Page & RecordSource<Thing> & { activeTab: string; onTabChange(id: string): void }>) => (
    <RecordPage<Thing> {...base()} record={null} status="loading" {...props} />
  );

  it('renders record and status from the page and starts no load', async () => {
    const reload = vi.fn(async () => undefined);
    const view = render(controlled({ reload }));
    expect(screen.getByTestId('thing-loading')).toBeInTheDocument();
    view.rerender(controlled({ record: thing('a'), status: 'ready', reload }));
    expect(title()).toBe('Thing a');
    view.rerender(controlled({ record: thing('a'), status: 'ready', refreshFailed: true, reload }));
    expect(title()).toBe('Thing a');
    expect(screen.getByTestId('thing-refresh-failed')).toBeInTheDocument();
    view.rerender(controlled({ status: { kind: 'forbidden' }, reload }));
    expect(screen.getByTestId('thing-forbidden')).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    view.rerender(controlled({ status: { kind: 'error' }, reload }));
    fireEvent.click(screen.getByTestId('thing-error-action'));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry when the page has no reload', () => {
    render(controlled({ status: { kind: 'error' } }));
    expect(screen.getByTestId('thing-error')).toBeInTheDocument();
    expect(screen.queryByTestId('thing-error-action')).toBeNull();
  });

  it('an open confirmation does not pass to the next record', () => {
    const run = vi.fn(async () => undefined);
    const at = (id: string) => (
      <RecordPage<Thing>
        {...base(id)}
        header={(r) => ({
          title: r.name,
          scope: { orgId: null },
          actions: [{ id: 'delete', label: 'Delete', confirm: 'destructive', confirmation: {}, appliesTo: () => true, surfaces: ['record'], run }],
        })}
        record={thing(id)}
        status="ready"
      />
    );
    const view = render(at('a'));
    fireEvent.click(screen.getByTestId('thing-more'));
    fireEvent.click(screen.getByTestId('thing-action-delete'));
    expect(screen.getByTestId('thing-confirm')).toBeInTheDocument();
    view.rerender(at('b'));
    expect(title()).toBe('Thing b');
    expect(screen.queryByTestId('thing-confirm')).toBeNull();
  });

  it('activeTab and onTabChange leave the hash alone', () => {
    window.location.hash = '#nope&x=1';
    const onTabChange = vi.fn();
    const before = window.history.length;
    const view = render(controlled({ record: thing('a'), status: 'ready', activeTab: 'runs', onTabChange }));
    expect(screen.getByTestId('runs-panel')).toBeInTheDocument();
    act(() => ctx.openTab('overview'));
    expect(onTabChange).toHaveBeenCalledWith('overview');
    expect(screen.getByTestId('runs-panel')).toBeInTheDocument();
    view.rerender(controlled({ record: thing('a'), status: 'ready', activeTab: 'gone', onTabChange }));
    expect(screen.getByTestId('overview-panel')).toBeInTheDocument();
    expect(window.location.hash).toBe('#nope&x=1');
    expect(window.history.length).toBe(before);
  });
});
