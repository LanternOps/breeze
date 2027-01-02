import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListPreferences } from '@breeze/shared';
import { hydrateFromServer } from '@/__tests__/hydrateFromServer';

// A full page load: the server draws the list and knows no user, and React
// hydrates it before the stored user is known. The saved settings were read in
// that first render, so the list stayed at the defaults, wrote them into the
// address, and the next change replaced what the person had saved.

const { saveListPreferences } = vi.hoisted(() => ({ saveListPreferences: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences }));
const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../Toast', () => ({ showToast }));

import { useAuthStore, type User } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ObjectList, type ObjectListProps } from './ObjectList';
import type { ListColumn, ListQueryState, Page } from './types';

interface Fruit { id: string; name: string; kind: string; weight: number }
const ROWS: Fruit[] = Array.from({ length: 120 }, (_, i) => ({ id: `f${i}`, name: `Fruit ${i}`, kind: i % 2 ? 'apple' : 'pear', weight: 120 - i }));
const COLUMNS: ListColumn<Fruit>[] = [
  { id: 'name', label: 'Name', cell: (r) => r.name, sortKey: 'name', exportValue: (r) => r.name, locked: true, card: 'title' },
  { id: 'kind', label: 'Kind', cell: (r) => r.kind, sortKey: 'kind', exportValue: (r) => r.kind },
  { id: 'weight', label: 'Weight', cell: (r) => r.weight, sortKey: 'weight', exportValue: (r) => r.weight },
];

const SAVED: ListPreferences = {
  v: 1,
  columns: [{ id: 'weight', visible: true }, { id: 'name', visible: true }, { id: 'kind', visible: false }],
  pageSize: 100,
  sort: { key: 'weight', dir: 'asc' },
} as ListPreferences;
const OTHERS: ListPreferences = {
  v: 1,
  columns: [{ id: 'kind', visible: true }, { id: 'name', visible: true }, { id: 'weight', visible: false }],
  pageSize: 25,
  sort: { key: 'kind', dir: 'desc' },
} as ListPreferences;

const key = (user: string) => `breeze.list.${user}.fruit`;
const inBrowser = (user: string, prefs: ListPreferences) => window.localStorage.setItem(key(user), JSON.stringify(prefs));
const stored = (user: string) => JSON.parse(window.localStorage.getItem(key(user)) ?? 'null') as ListPreferences | null;
const person = (id: string, preferences?: unknown) => ({ id, email: 'u@example.test', name: 'U', permissions: [], preferences }) as unknown as User;
/** The user this browser holds, whose account was read. */
const signIn = (id: string, preferences: unknown) => useAuthStore.setState({ user: person(id, preferences), preferencesUnread: false });

const load = vi.fn((_query: ListQueryState, _signal: AbortSignal): Promise<Page<Fruit>> => Promise.resolve({ rows: ROWS.slice(0, 3), total: 300 }));
const server = { kind: 'server' as const, supports: () => ({ ok: true as const }), toServerQuery: (s: ListQueryState) => s, load };
const props: ObjectListProps<Fruit, ListQueryState> = {
  listId: 'fruit', label: 'Fruit', object: 'fruits', columns: COLUMNS, defaultColumns: ['name', 'kind'],
  source: server, getRowId: (r) => r.id, getRowLabel: (r) => r.name, rowSelection: false, testId: 'fruit-list',
};
const inStore = { ...props, source: { kind: 'static' as const, rows: ROWS } };

const headers = () => within(screen.getByRole('table', { name: 'Fruit' })).getAllByRole('columnheader').map((h) => h.textContent?.trim());
const address = () => new URLSearchParams(window.location.hash.slice(1));
/** One change: hides or shows a column through the list's own chooser. */
const toggle = (id: string) => {
  if (!screen.queryByTestId(`fruit-list-columns-option-${id}`)) fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
  fireEvent.click(within(screen.getByTestId(`fruit-list-columns-option-${id}`)).getByRole('checkbox'));
};
const sent = () => saveListPreferences.mock.calls.map(([, prefs]) => prefs as ListPreferences);
const visible = (prefs: ListPreferences | null | undefined) => prefs?.columns.filter((c) => c.visible).map((c) => c.id);
/** The account's answer to GET /users/me, given when the test says so. */
const account = (id = 'u1') => {
  let answer!: (response: Response) => void;
  const fetched = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
  vi.stubGlobal('fetch', fetched);
  // As the sign-in page does; its answer carries no preferences.
  useAuthStore.getState().login(person(id), { accessToken: 'x', expiresInSeconds: 3600 });
  return { fetched, answer: (body: unknown, status = 200) => act(async () => { answer(new Response(JSON.stringify(body), { status })); }) };
};

let page: Awaited<ReturnType<typeof hydrateFromServer>> | undefined;
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  // A change still waiting from the test before belongs to u1's next list: this one takes it.
  signIn('u1', {});
  render(<ObjectList {...props} />).unmount();
  window.history.replaceState(null, '', '/fruit');
  window.localStorage.clear();
  useAuthStore.setState({ user: null, tokens: null, isAuthenticated: false, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  load.mockReset();
  load.mockImplementation(() => Promise.resolve({ rows: ROWS.slice(0, 3), total: 300 }));
  showToast.mockReset();
  saveListPreferences.mockReset();
  saveListPreferences.mockImplementation(async (_id: string, prefs: unknown) => prefs);
});
afterEach(() => {
  page?.unmount();
  page = undefined;
  cleanup();
  window.matchMedia = originalMatchMedia;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a full page load of a list the server draws', () => {
  const SOURCES = [['the browser', () => { inBrowser('u1', SAVED); signIn('u1', {}); }], ['the account', () => signIn('u1', { lists: { fruit: SAVED } })]] as const;

  it.each(SOURCES)('shows the settings saved in %s, with one request', async (_name, setUp) => {
    page = await hydrateFromServer(<ObjectList {...props} />, 1440, setUp);
    expect(headers()).toEqual(['Weight', 'Name']);
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.sort, q.columns])).toEqual([[100, SAVED.sort, ['weight', 'name']]]);
    expect(address().get('size')).toBe('100');
    expect(address().get('sort')).toBe('weight.asc');
    expect(page.mismatches).toEqual([]);
    expect(page.onRecoverableError).not.toHaveBeenCalled();
  });

  it('the same for a list whose rows the page holds', async () => {
    page = await hydrateFromServer(<ObjectList {...inStore} />, 390, () => { inBrowser('u1', SAVED); signIn('u1', {}); });
    expect(headers()).toEqual(['Weight', 'Name']);
    expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(101);
    expect(page.mismatches).toEqual([]);
  });

  it('one change keeps everything else that was saved, in the browser and on the server', async () => {
    page = await hydrateFromServer(<ObjectList {...props} />, 1440, () => { inBrowser('u1', SAVED); signIn('u1', {}); });
    toggle('kind');
    page.unmount(); // sends what waits
    page = undefined;
    const expected = { pageSize: 100, sort: SAVED.sort };
    expect(stored('u1')).toMatchObject(expected);
    expect(visible(stored('u1'))).toEqual(['weight', 'name', 'kind']);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject(expected);
    expect(visible(sent()[0])).toEqual(['weight', 'name', 'kind']);
  });

  it('an address that names a sort, a page and a size wins, and what it leaves out is the saved one', async () => {
    window.history.replaceState(null, '', '/fruit#size=25&page=2');
    page = await hydrateFromServer(<ObjectList {...props} />, 1440, () => { inBrowser('u1', SAVED); signIn('u1', {}); });
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.page, q.sort])).toEqual([[25, 2, SAVED.sort]]);
    page.unmount();
    load.mockClear();
    window.history.replaceState(null, '', '/fruit#sort=name.desc');
    page = await hydrateFromServer(<ObjectList {...props} />, 1440);
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.sort])).toEqual([[100, { key: 'name', dir: 'desc' }]]);
    expect(stored('u1')).toEqual(SAVED);
    expect(sent()).toEqual([]);
  });

  it('a person without saved settings gets the defaults, and stores a change', async () => {
    page = await hydrateFromServer(<StrictMode><ObjectList {...props} /></StrictMode>, 1440, () => signIn('u1', {}));
    expect(headers()).toEqual(['Name', 'Kind']);
    expect(address().get('size')).toBe('50');
    toggle('weight');
    expect(visible(stored('u1'))).toEqual(['name', 'kind', 'weight']);
  });
});

describe('settings that are not known yet', () => {
  it('waits for the account, then asks for its rows once', async () => {
    const { fetched, answer } = account();
    render(<ObjectList {...props} />);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
    await answer({ id: 'u1', preferences: { lists: { fruit: SAVED } } });
    await waitFor(() => expect(headers()).toEqual(['Weight', 'Name']));
    expect(load.mock.calls.map(([q]) => q.pageSize)).toEqual([100]);
    expect(address().get('size')).toBe('100');
  });

  it('a change made meanwhile is applied on top of what was saved, and nothing is stored before', async () => {
    const { answer } = account();
    render(<ObjectList {...props} />);
    toggle('kind'); // shown by default: the person hides it. It is hidden in the saved ones too, and stays so.
    toggle('weight'); // hidden by default: shown, as in the saved ones
    expect(stored('u1')).toBeNull();
    await answer({ id: 'u1', preferences: { lists: { fruit: { ...SAVED, columns: SAVED.columns.map((c) => ({ ...c, visible: true })) } } } });
    await waitFor(() => expect(visible(stored('u1'))).toEqual(['weight', 'name']));
    expect(stored('u1')).toMatchObject({ pageSize: 100, sort: SAVED.sort });
    cleanup();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toEqual(stored('u1'));
  });

  it('an account without any preferences is an answer too', async () => {
    const { answer } = account();
    render(<ObjectList {...props} />);
    await answer({ id: 'u1', preferences: null });
    await waitFor(() => expect(headers()).toEqual(['Name', 'Kind']));
    toggle('weight');
    expect(visible(stored('u1'))).toEqual(['name', 'kind', 'weight']);
  });

  it('when the account cannot be read: the defaults, and a change is stored only once it can', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetched, answer } = account();
    render(<ObjectList {...props} />);
    await answer({ error: 'x' }, 404);
    await waitFor(() => expect(headers()).toEqual(['Name', 'Kind']));
    // The defaults are no one's choice: a link does not carry them, and they do not win later.
    expect(window.location.hash).toBe('');
    toggle('kind');
    expect(headers()).toEqual(['Name']);
    expect(stored('u1')).toBeNull();
    expect(sent()).toEqual([]);
    expect(fetched).toHaveBeenCalledTimes(2); // asked again for the change
    await answer({ id: 'u1', preferences: { lists: { fruit: SAVED } } });
    await waitFor(() => expect(headers()).toEqual(['Weight', 'Name']));
    expect(stored('u1')).toMatchObject({ pageSize: 100, sort: SAVED.sort });
  });
});

describe('an account that is read late', () => {
  const late = { id: 'u1', preferences: { lists: { fruit: SAVED } } };
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it('a change is not lost when the person leaves the list meanwhile', async () => {
    const { answer } = account();
    const { unmount } = render(<ObjectList {...props} />);
    toggle('kind');
    toggle('kind');
    toggle('weight');
    unmount();
    expect(stored('u1')).toBeNull();
    await answer(late);
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(stored('u1')).toMatchObject({ pageSize: 100, sort: SAVED.sort });
    expect(visible(stored('u1'))).toEqual(['weight', 'name', 'kind']);
    expect(sent()[0]).toEqual(stored('u1'));
  });

  it('says so when a change cannot be saved because the account cannot be read, once', async () => {
    const { answer } = account();
    render(<ObjectList {...props} />);
    await answer({}, 404);
    expect(showToast).not.toHaveBeenCalled();
    toggle('kind');
    await answer({}, 404);
    toggle('weight');
    await answer({}, 404);
    expect(showToast.mock.calls.map(([toast]) => toast)).toEqual([{ type: 'error', message: expect.stringMatching(/until you leave/) }]);
    // Once the account was read, a save that fails is told in its own words.
    await answer(late);
  });

  it('waits a limited time for a read that never ends, then shows the defaults and stores nothing', async () => {
    vi.useFakeTimers();
    account();
    render(<ObjectList {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    toggle('weight'); // does not make the wait longer
    expect(load).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(headers()).toEqual(['Name', 'Kind', 'Weight']);
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.sort])).toEqual([[50, null]]);
    expect(window.location.hash).toBe('');
    expect(showToast).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(stored('u1')).toBeNull();
    expect(sent()).toEqual([]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('takes the saved settings over when the answer comes after the limit', async () => {
    vi.useFakeTimers();
    const { answer } = account();
    render(<ObjectList {...props} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
    expect(headers()).toEqual(['Name', 'Kind']);
    load.mockClear();
    await answer(late);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(headers()).toEqual(['Weight', 'Name']);
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.sort])).toEqual([[100, SAVED.sort]]);
    expect(address().get('size')).toBe('100');
    expect(stored('u1')).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('asks again when a session is there again, and on Retry', async () => {
    load.mockImplementation(() => Promise.reject({ kind: 'network', message: 'down' }));
    const { fetched, answer } = account();
    render(<ObjectList {...props} />);
    await answer({}, 404);
    expect(fetched).toHaveBeenCalledTimes(1);
    await act(async () => useAuthStore.getState().setTokens(null));
    await act(async () => useAuthStore.getState().setTokens({ accessToken: 'y', expiresInSeconds: 3600 }));
    expect(fetched).toHaveBeenCalledTimes(2);
    await answer({}, 404);
    load.mockImplementation(() => Promise.resolve({ rows: ROWS.slice(0, 3), total: 300 }));
    fireEvent.click(await screen.findByRole('button', { name: /retry|try again/i }));
    expect(fetched).toHaveBeenCalledTimes(3);
    await answer(late);
    await waitFor(() => expect(headers()).toEqual(['Weight', 'Name']));
  });

  it('another page size starts at page 1, in one request', async () => {
    const { answer } = account();
    render(<ObjectList {...props} />);
    await answer({}, 404);
    await waitFor(() => screen.getByRole('table'));
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    toggle('kind');
    load.mockClear();
    await answer(late);
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.page])).toEqual([[100, 1]]);
  });

  it('a column moved past another is past it in the saved order too, and no further', async () => {
    const { answer } = account();
    render(<ObjectList {...props} defaultColumns={['name', 'kind', 'weight']} />);
    fireEvent.click(screen.getByTestId('fruit-list-columns-trigger'));
    fireEvent.click(screen.getByTestId('fruit-list-columns-move-down-name')); // after Kind
    await answer({ id: 'u1', preferences: { lists: { fruit: { ...SAVED, columns: ['kind', 'name', 'weight'].map((id) => ({ id, visible: true })) } } } });
    // It is after Kind already there: it does not move on past Weight.
    await waitFor(() => expect(visible(stored('u1'))).toEqual(['kind', 'name', 'weight']));
  });
});

describe('overlapping reads and changes from elsewhere', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.useFakeTimers(); });
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('a person who signs out and in again waits the whole limit, and not longer', async () => {
    account();
    render(<ObjectList {...props} />);
    await pass(3000);
    await act(async () => useAuthStore.getState().logout());
    await pass(10_000);
    load.mockClear();
    await act(async () => { account(); });
    await pass(4500);
    expect(load).not.toHaveBeenCalled();
    await pass(600);
    expect(headers()).toEqual(['Name', 'Kind']);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('an older read that fails says nothing while a newer one runs', async () => {
    const reads: Array<(r: Response) => void> = [];
    account();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { reads.push(resolve); })));
    await act(async () => useAuthStore.getState().logout());
    useAuthStore.getState().login(person('u1'), { accessToken: 'x', expiresInSeconds: 3600 });
    render(<ObjectList {...props} />);
    await pass(6000);
    toggle('weight'); // the first read is too old to wait for
    expect(reads).toHaveLength(2);
    await act(async () => reads[0]!(new Response('{}', { status: 404 })));
    expect(showToast).not.toHaveBeenCalled();
    await act(async () => reads[1]!(new Response(JSON.stringify({ id: 'u1', preferences: { lists: { fruit: SAVED } } }))));
    expect(visible(stored('u1'))).toEqual(['weight', 'name']);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('an order another tab saved starts at page 1', async () => {
    const { sort: _none, ...unsorted } = SAVED;
    inBrowser('u1', { ...unsorted, pageSize: 50 } as ListPreferences);
    signIn('u1', {});
    render(<ObjectList {...props} />);
    await pass(100);
    fireEvent.click(screen.getByTestId('fruit-list-pager-page-2'));
    await pass(100);
    expect(address().get('page')).toBe('2');
    inBrowser('u1', { ...SAVED, pageSize: 50 } as ListPreferences);
    load.mockClear();
    toggle('kind');
    await pass(100);
    expect(load.mock.calls.map(([q]) => [q.page, q.sort])).toEqual([[1, SAVED.sort]]);
    expect(address().get('page')).toBeNull();
  });
});

describe('another person in the same tab', () => {
  it('whose account is not read yet sees nothing of the first, and gets no order the first one chose', async () => {
    inBrowser('u1', SAVED);
    signIn('u1', {});
    render(<ObjectList {...props} />);
    await waitFor(() => expect(headers()).toEqual(['Weight', 'Name']));
    load.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(screen.getByTestId('fruit-list-table-sort-name')); // still loading when u1 leaves
    await act(async () => useAuthStore.getState().logout());
    await act(async () => {});
    const { answer } = account('u2');
    await act(async () => {});
    expect(address().get('size')).toBeNull();
    expect(address().get('sort')).toBeNull();
    load.mockClear();
    await answer({ id: 'u2', preferences: { lists: { fruit: OTHERS } } });
    await waitFor(() => expect(headers()).toEqual(['Kind', 'Name']));
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.sort])).toEqual([[25, OTHERS.sort]]);
    expect(stored('u2')).toBeNull();
    expect(sent()).toEqual([]);
  });

  it('sees and stores their own settings only', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    inBrowser('u1', SAVED);
    inBrowser('u2', OTHERS);
    signIn('u1', {});
    render(<ObjectList {...props} />);
    await waitFor(() => expect(headers()).toEqual(['Weight', 'Name']));
    toggle('kind'); // waits to be sent
    load.mockClear();
    await act(async () => signIn('u2', {}));
    expect(headers()).toEqual(['Kind', 'Name']);
    expect(address().get('size')).toBe('25');
    expect(address().get('sort')).toBe('kind.desc');
    expect(load.mock.calls.map(([q]) => [q.pageSize, q.sort])).toEqual([[25, OTHERS.sort]]);
    // The request would go out with the other person's session.
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(sent()).toEqual([]);
    expect(visible(stored('u1'))).toEqual(['weight', 'name', 'kind']);
    toggle('weight');
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ pageSize: 25, sort: OTHERS.sort });
    expect(visible(stored('u1'))).toEqual(['weight', 'name', 'kind']);
  });

  it('does not get the first one\'s answer into their account', async () => {
    let done!: (prefs: unknown) => void;
    saveListPreferences.mockImplementation(() => new Promise((resolve) => { done = resolve; }));
    signIn('u1', {});
    const { unmount } = render(<ObjectList {...props} />);
    toggle('weight');
    unmount();
    signIn('u2', {});
    await act(async () => done(SAVED));
    expect(useAuthStore.getState().user?.preferences).toEqual({});
  });

  it('a renewed session of the same person changes nothing', async () => {
    inBrowser('u1', SAVED);
    signIn('u1', {});
    render(<ObjectList {...props} />);
    await waitFor(() => expect(headers()).toEqual(['Weight', 'Name']));
    toggle('kind');
    load.mockClear();
    await act(async () => {
      useAuthStore.getState().setTokens({ accessToken: 'y', expiresInSeconds: 3600 });
      signIn('u1', { lists: { fruit: OTHERS } });
    });
    expect(headers()).toEqual(['Weight', 'Name', 'Kind']);
    expect(load).not.toHaveBeenCalled();
    expect(stored('u1')).toMatchObject({ pageSize: 100 });
  });
});
