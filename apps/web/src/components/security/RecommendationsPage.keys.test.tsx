import '@/lib/i18n';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));

import { expectReady, expectWaiting, held } from '@/testUtils/waitingButton';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import RecommendationsPage from './RecommendationsPage';

const TOTAL = 120;
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, statusText: String(status), json: async () => body }) as unknown as Response;
const pageOf = (page: number) => {
  const first = (page - 1) * 50 + 1;
  const count = Math.min(50, TOTAL - first + 1);
  return answer({
    data: Array.from({ length: count }, (_, i) => ({
      id: `rec-${first + i}`, title: `Recommendation ${first + i}`, description: 'd', priority: 'low', category: 'firewall',
      status: 'open', impact: 'low', effort: 'low', affectedDevices: 1, steps: [],
    })),
    pagination: { page, limit: 50, total: TOTAL, totalPages: 3 },
    summary: null,
  });
};
const pageAsked = (url: string) => Number(new URL(url, 'http://example.com').searchParams.get('page') ?? 1);
const isList = (url: string) => !url.includes('status=open');
/** How often that page of the list was asked for. */
const reads = (page: number) =>
  fetchWithAuth.mock.calls.filter(([url]) => isList(String(url)) && pageAsked(String(url)) === page).length;

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  act(() => useOrgStore.setState({ currentOrgId: null, organizations: [{ id: 'org-a', name: 'Alpha' }, { id: 'org-b', name: 'Beta' }] } as never));
  window.history.replaceState(null, '', '/');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => (isList(url) ? pageOf(pageAsked(url)) : answer({ data: [] })));
});

/** The region of the pager that reads the range out. */
const range = () => within(screen.getByRole('navigation', { name: 'Pagination' })).getByRole('status');
const button = (name: string) => screen.getByRole('button', { name });

describe('RecommendationsPage by keyboard', () => {
  it('Next keeps the focus up to the last page, and the rows shown are read out', async () => {
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    const status = range();
    expect(status).toHaveTextContent('1–50 of 120');
    expect(button('Previous page')).toHaveAttribute('aria-disabled', 'true');

    button('Previous page').focus();
    // The numbers of the three pages are between them.
    for (let i = 0; i < 4; i += 1) await user.tab();
    expect(button('Next page')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByText('Recommendation 51');
    expect(range()).toBe(status);
    expect(status).toHaveTextContent('51–100 of 120');
    expect(button('Next page')).toHaveFocus();

    await user.keyboard('{Enter}');
    await screen.findByText('Recommendation 120');
    expect(status).toHaveTextContent('101–120 of 120');
    expect(button('Next page')).toHaveFocus();
    expect(button('Next page')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(reads(3)).toBe(1);
    expect(reads(4)).toBe(0);
  });

  it('a second press while a page is read does nothing, and the range is read out once', async () => {
    let arrive!: (response: Response) => void;
    fetchWithAuth.mockImplementation((url: string) => {
      if (!isList(url)) return Promise.resolve(answer({ data: [] }));
      return pageAsked(url) === 2 ? new Promise((resolve) => { arrive = resolve; }) : Promise.resolve(pageOf(pageAsked(url)));
    });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    button('Next page').focus();
    const said: string[] = [];
    const watch = new MutationObserver(() => said.push(range().textContent ?? ''));
    watch.observe(range(), { childList: true, subtree: true, characterData: true });
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads(2)).toBe(1));
    await user.keyboard('{Enter}');
    expect(reads(3)).toBe(0);
    await act(async () => arrive(pageOf(2)));
    await screen.findByText('Recommendation 51');
    expect(said).toEqual(['51–100 of 120']);
    watch.disconnect();
    expect(button('Next page')).toHaveFocus();
  });

  it('the rows stay, marked busy, while another page is read, and not while another organization is', async () => {
    const slow = held<Response>();
    fetchWithAuth.mockImplementation((url: string) => {
      if (!isList(url)) return Promise.resolve(answer({ data: [] }));
      return pageAsked(url) === 2 ? slow.promise : Promise.resolve(pageOf(pageAsked(url)));
    });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    const list = () => screen.queryByTestId('recommendations-list');
    await screen.findByText('Recommendation 1');
    button('Next page').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads(2)).toBe(1));
    expect(screen.getByText('Recommendation 1')).toBeInTheDocument();
    expect(screen.queryByTestId('recommendations-loading')).toBeNull();
    expect(list()).toHaveAttribute('aria-busy', 'true');
    expectWaiting(button('Next page'));
    await act(async () => slow.answer(pageOf(2)));
    await screen.findByText('Recommendation 51');
    expect(screen.queryByText('Recommendation 1')).toBeNull();
    expect(list()).not.toHaveAttribute('aria-busy');
    expectReady(button('Next page'));

    // Those are the rows of another question.
    fetchWithAuth.mockImplementation((url: string) => (isList(url) ? new Promise(() => {}) : Promise.resolve(answer({ data: [] }))));
    act(() => useOrgStore.setState({ currentOrgId: 'org-a' } as never));
    await screen.findByTestId('recommendations-loading');
    expect(list()).toBeNull();
  });

  it('reading the present page once more leaves the pager free and an empty list in its place', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    await user.click(button('Refresh'));
    await waitFor(() => expect(reads(1)).toBe(2));
    expect(screen.getByTestId('recommendations-list')).not.toHaveAttribute('aria-busy');
    expectReady(button('Next page'));
    unmount();

    fetchWithAuth.mockImplementation(async () => answer({ data: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 }, summary: null }));
    render(<RecommendationsPage />);
    const nothing = await screen.findByTestId('recommendations-none');
    fetchWithAuth.mockImplementation(() => new Promise(() => {}));
    await user.click(button('Refresh'));
    await waitFor(() => expect(reads(1)).toBe(4));
    expect(nothing).toBeInTheDocument();
    expect(screen.queryByTestId('recommendations-loading')).toBeNull();
  });

  it('a page that cannot be read leaves the focus and the way back, and claims no range', async () => {
    fetchWithAuth.mockImplementation(async (url: string) =>
      (!isList(url) ? answer({ data: [] }) : pageAsked(url) === 2 ? answer({}, 500) : pageOf(pageAsked(url))));
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    button('Next page').focus();
    await user.keyboard('{Enter}');
    await screen.findByTestId('recommendations-error');
    expect(button('Next page')).toHaveFocus();
    expect(range().textContent).toBe('Page 2');
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    await user.tab({ shift: true });
    expect(button('Previous page')).toHaveFocus();
    await user.keyboard('{Enter}');
    await screen.findByText('Recommendation 1');
    expect(range()).toHaveTextContent('1–50 of 120');
  });

  it('Refresh keeps the focus, and does not read the same range out again', async () => {
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    const changes = vi.fn();
    const watch = new MutationObserver(changes);
    watch.observe(range(), { childList: true, subtree: true, characterData: true });
    button('Refresh').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(reads(1)).toBe(2));
    await waitFor(() => expect(button('Refresh')).not.toHaveAttribute('aria-busy'));
    expect(button('Refresh')).toHaveFocus();
    watch.disconnect();
    expect(changes).not.toHaveBeenCalled();
  });

  it('a pager that goes while Next has the focus leaves it on the heading of the list', async () => {
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (!isList(url)) return answer({ data: [] });
      // Between the two reads the list shrank to one page.
      if (pageAsked(url) === 1 && reads(2) === 0) return pageOf(1);
      const all = [{ id: 'rec-1', title: 'Recommendation 1', description: 'd', priority: 'low', category: 'firewall', status: 'open', impact: 'low', effort: 'low', affectedDevices: 1, steps: [] }];
      return answer({ data: pageAsked(url) === 1 ? all : [], pagination: { page: pageAsked(url), limit: 50, total: 1, totalPages: 1 }, summary: null });
    });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 50');
    button('Next page').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Security Recommendations' })).toHaveFocus());
    await screen.findByText('Recommendation 1');
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  it('the same after a second press of the mouse on the button that has the focus', async () => {
    let shrunk = false;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (!isList(url)) return answer({ data: [] });
      if (!shrunk) return pageOf(pageAsked(url));
      return answer({ data: [], pagination: { page: pageAsked(url), limit: 50, total: 1, totalPages: 1 }, summary: null });
    });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 1');
    await user.click(button('Next page'));
    await screen.findByText('Recommendation 51');
    shrunk = true;
    await user.click(button('Next page'));
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull());
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  it('the same when another read shrinks the list, and not for who has gone on', async () => {
    let shrunk = false;
    fetchWithAuth.mockImplementation(async (url: string) => {
      if (!isList(url)) return answer({ data: [] });
      if (!shrunk) return pageOf(1);
      return answer({ data: [{ id: 'rec-1', title: 'Only one', description: 'd', priority: 'low', category: 'firewall', status: 'open', impact: 'low', effort: 'low', affectedDevices: 1, steps: [] }], pagination: { page: 1, limit: 50, total: 1, totalPages: 1 }, summary: null });
    });
    const user = userEvent.setup();
    const { unmount } = render(<RecommendationsPage />);
    await screen.findByText('Recommendation 50');
    shrunk = true;
    act(() => button('Refresh').click());
    button('Next page').focus();
    await screen.findByText('Only one');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
    unmount();

    shrunk = false;
    render(<RecommendationsPage />);
    await screen.findByText('Recommendation 50');
    button('Next page').focus();
    await user.tab({ shift: true });
    shrunk = true;
    button('Refresh').focus();
    await user.keyboard('{Enter}');
    await screen.findByText('Only one');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(button('Refresh')).toHaveFocus();
  });
});

describe('The actions of a recommendation by keyboard', () => {
  type Status = 'open' | 'completed' | 'dismissed';
  const rec = (id: string, title: string, orgs: Array<[string, Status]>) => ({
    id, title, description: 'd', priority: 'low', category: 'firewall', status: 'open', impact: 'low', effort: 'low', affectedDevices: 1, steps: [],
    orgs: orgs.map(([orgId, status]) => ({ orgId, status, affectedDevices: 1 })),
  });
  const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST').map(([url]) => String(url));
  /** Serves `list()`, and `post` for each action. */
  const serve = (list: () => unknown[] | Promise<unknown[]>, post: () => Response | Promise<Response>) =>
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return post();
      return answer({ data: isList(url) || url.includes('limit=50') ? await list() : [], summary: null });
    });
  const wait = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });

  it('each names its recommendation, and the organization when several are in view', async () => {
    serve(() => [rec('r1', 'Enable firewall', [['org-a', 'open'], ['org-b', 'completed']]), rec('r2', 'Encrypt disks', [['org-a', 'open']])], () => answer({}));
    render(<RecommendationsPage />);
    await screen.findByText('Enable firewall');
    const names = () => screen.getAllByRole('button', { name: /^(Mark Complete|Dismiss|Reopen)(:|$)/ }).map((el) => el.getAttribute('aria-label'));
    expect(names()).toEqual([
      'Mark Complete: “Enable firewall” for Alpha', 'Dismiss: “Enable firewall” for Alpha', 'Reopen: “Enable firewall” for Beta',
      'Mark Complete: “Encrypt disks” for Alpha', 'Dismiss: “Encrypt disks” for Alpha',
    ]);
    act(() => useOrgStore.setState({ currentOrgId: 'org-a' } as never));
    await screen.findByText('Encrypt disks');
    expect(names().slice(3)).toEqual(['Mark Complete: “Encrypt disks”', 'Dismiss: “Encrypt disks”']);
  });

  it('a second press sends nothing until the list shows what the first one did; another card is free', async () => {
    const post = held<Response>();
    const again = held<unknown[]>();
    let status: Status = 'open';
    const list = () => [rec('r1', 'One', [['org-a', status]]), rec('r2', 'Two', [['org-a', 'open']])];
    serve(() => (status === 'open' ? list() : again.promise), () => post.promise);
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    const complete = await screen.findByRole('button', { name: /^Mark Complete: “One”/ });
    complete.focus();
    await user.keyboard('{Enter}');
    expectWaiting(complete);
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: /^Dismiss: “One”/ }));
    expect(posts()).toEqual(['/security/recommendations/r1/complete']);
    expectReady(screen.getByRole('button', { name: /^Mark Complete: “Two”/ }));

    // Done, and the list is still being read.
    complete.focus();
    status = 'completed';
    await act(async () => post.answer(answer({ data: {} })));
    await user.keyboard('{Enter}');
    expect(posts()).toHaveLength(1);
    await act(async () => again.answer(list()));
    expectReady(await screen.findByRole('button', { name: /^Reopen: “One”/ }));
  });

  it('a list that is not read again in time frees the button and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    let acted = false;
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { acted = true; return answer({ data: {} }); }
      if (!url.includes('limit=50')) return answer({ data: [] });
      if (!acted) return answer({ data: [rec('r1', 'One', [['org-a', 'open']])], summary: null });
      return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<RecommendationsPage />);
    const complete = await screen.findByRole('button', { name: /^Mark Complete:/ });
    complete.focus();
    await user.keyboard('{Enter}');
    await wait();
    expectWaiting(complete);
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await waitFor(() => expectReady(complete));
    expect(screen.getByTestId('recommendations-stale')).toBeInTheDocument();
  });

  it('after a failure the button has its focus and can be pressed again', async () => {
    serve(() => [rec('r1', 'One', [['org-a', 'open']])], () => answer({ error: 'x' }, 500));
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    const dismiss = await screen.findByRole('button', { name: /^Dismiss:/ });
    dismiss.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expectReady(dismiss));
    expect(dismiss).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(posts()).toHaveLength(2));
  });

  it('the focus goes from a card that left the list to the next card, and from the last one to the heading', async () => {
    let list = [rec('r1', 'One', [['org-a', 'open']]), rec('r2', 'Two', [['org-a', 'open']]), rec('r3', 'Three', [['org-a', 'open']])];
    serve(() => list, () => { list = list.slice(1); return answer({ data: {} }); });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    (await screen.findByRole('button', { name: /^Mark Complete: “One”/ })).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByText('One')).toBeNull());
    await waitFor(() => expect(screen.getByText('Two')).toHaveFocus());
    // Not on a button: one more Enter would act on the next recommendation.
    await user.keyboard('{Enter}');
    expect(posts()).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: /^Dismiss: “Two”/ }));
    await waitFor(() => expect(screen.getByText('Three')).toHaveFocus());
    await user.click(screen.getByRole('button', { name: /^Dismiss: “Three”/ }));
    const none = within(await screen.findByTestId('recommendations-none')).getByRole('heading');
    await waitFor(() => expect(none).toHaveFocus());
  });

  it('a card that stays keeps the focus in it, and never on the button of another organization', async () => {
    let first: Status = 'open';
    serve(() => [rec('r1', 'One', [['org-a', 'open'], ['org-b', first]])], () => { first = 'completed'; return answer({ data: {} }); });
    const user = userEvent.setup();
    render(<RecommendationsPage />);
    (await screen.findByRole('button', { name: 'Mark Complete: “One” for Beta' })).focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('button', { name: 'Reopen: “One” for Beta' });
    await wait();
    expect(screen.getByText('One')).toHaveFocus();
  });
});
