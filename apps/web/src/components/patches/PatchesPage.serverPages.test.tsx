import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';
import type { FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';

// The patches list reads one page at a time; the server searches, filters and
// sorts the whole catalog, in every ring.
const org = vi.hoisted(() => ({ id: 'org-1' as string | null }));
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }), hasPermission: () => true }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: org.id, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { encodeListFilter } from '../shared/list/useListHashState';
import { answerCatalog, isCatalogUrl, isSelectionUrl, selectionOf } from './patchCatalogTestKit';

const A = '11111111-1111-4111-8111-111111111111';
const ring = { id: A, name: 'Pilot', enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 0, autoApprove: { enabled: false } };
const patch = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, title: `Update ${id}`, severity: 'critical', source: 'microsoft', os: 'windows', approvalStatus: 'pending', releaseDate: '2026-01-02', ...over });
const many = (count: number, over: Record<string, unknown> = {}) => Array.from({ length: count }, (_, i) => patch(String(i + 1).padStart(4, '0'), over));

type Answer = (init?: RequestInit) => Promise<Response>;
const body = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const ok = (value: unknown): Answer => async () => body(value);
const CATALOG = '/patches?view=catalog';
const RING = `/update-rings/${A}/patches?view=catalog`;
let answers: Record<string, Answer>;
/** Holds one request of the list until it is let go. */
let hold: ((url: string) => Promise<void> | null) | null;
/** Answers the reads for the ticks in place of the list's own rows. */
let onSelection: ((url: string) => Response) | null;

const reads = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter(isCatalogUrl);
/** The reads of a whole list for the ticks, as opposed to those of a page. */
const selections = () => vi.mocked(fetchWithAuth).mock.calls.map(([url]) => String(url)).filter(isSelectionUrl);
const asked = (url: string) => new URLSearchParams(url.slice(url.indexOf('?')));
const posted = (url: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([sent]) => String(sent) === url).map(([, init]) => JSON.parse(String(init?.body)));

const table = () => screen.queryByTestId('responsive-table-desktop');
const rows = () => (table() ? [...table()!.querySelectorAll('tbody td .font-medium.text-foreground')].map((title) => title.textContent!.replace('Update ', '')) : []);
const firstIs = (id: string) => waitFor(() => expect(rows()[0]).toBe(id));
const tick = (id: string) => fireEvent.click(within(table()!).getByRole('button', { name: `Select Update ${id}` }));
const searchFor = (text: string) => {
  const box = screen.getByTestId('patches-filter-bar-search');
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
};
const filters = (...conditions: Array<[string, unknown, string?]>) =>
  `patches.filters=${encodeListFilter({ operator: 'AND', conditions: conditions.map(([field, value, operator = 'equals']) => ({ field, operator, value })) } as FilterConditionGroup)}`;
const open = (hash = 'patches') => {
  window.history.replaceState({}, '', `/patches#${hash}`);
  return render(<PatchesPage />);
};
/** A gate for the requests of the list that `matches`. */
const gate = (matches: (url: string) => boolean) => {
  let release!: () => void;
  const opened = new Promise<void>((done) => { release = done; });
  hold = (url) => (matches(url) ? opened : null);
  return async () => { hold = null; await act(async () => { release(); await new Promise((done) => setTimeout(done, 10)); }); };
};

beforeEach(() => {
  vi.clearAllMocks();
  org.id = 'org-1';
  hold = null;
  onSelection = null;
  answers = {
    '/update-rings': ok({ data: [ring] }),
    [CATALOG]: ok({ data: many(6000) }),
    [RING]: ok({ data: many(60) }),
  };
  vi.mocked(fetchWithAuth).mockImplementation(async (input, init) => {
    const url = String(input);
    await hold?.(url);
    if (onSelection && isSelectionUrl(url)) return onSelection(url);
    return answerCatalog(url, (key) => (answers[key] ?? ok({}))(init));
  });
});

describe('one page at a time', () => {
  it('reads one page, says how many there are, and reaches the last of 6,000', async () => {
    open();
    await firstIs('0001');
    expect(rows()).toHaveLength(25);
    expect(reads()).toHaveLength(1);
    expect(screen.getByText('6,000 of 6,000 patches')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('patch-list-pager-last'));
    await firstIs('5976');
    expect(rows().at(-1)).toBe('6000');
    expect(reads()).toHaveLength(2);
    expect(window.location.hash).toContain('patches.page=240');
  });

  it('a search in the address that is longer than the API takes is cut to that length', async () => {
    open(`patches&patches.q=${'x'.repeat(300)}`);
    await waitFor(() => expect(reads()).toHaveLength(1));
    expect(asked(reads()[0]!).get('search')).toBe('x'.repeat(200));
  });

  it('is asked of the server with the search, the filter, the sort and the page of the address', async () => {
    open(`patches&${filters(['status', 'declined'], ['severity', ['unrated', 'low'], 'in'])}&patches.q=edge&patches.sort=os.desc&patches.page=2&patches.size=50`);
    await waitFor(() => expect(reads()).toHaveLength(1));
    const query = asked(reads()[0]!);
    expect(Object.fromEntries([...query].filter(([key]) => key !== 'filter'))).toEqual({ view: 'catalog', limit: '50', page: '2', search: 'edge', sortBy: 'os', sortDir: 'desc', needed: 'true' });
    expect(JSON.parse(query.get('filter')!)).toEqual({
      operator: 'AND',
      conditions: [{ field: 'approvalStatus', operator: 'equals', value: 'rejected' }, { field: 'severity', operator: 'in', value: ['unknown', 'low'] }],
    });
  });

  it('works the same in a ring', async () => {
    answers[RING] = ok({ data: [...many(30, { severity: 'low' }), patch('edge', { vendor: 'Contoso' })] });
    open(`patches&ring=${A}&patches.sort=title.desc`);
    await firstIs('edge');
    expect(reads()).toHaveLength(1);
    searchFor('contoso');
    await waitFor(() => expect(rows()).toEqual(['edge']));
    expect(screen.getByText('1 of 31 patches')).toBeInTheDocument();
  });

  it('leaves out the patches no device needs until they are asked for (#15179)', async () => {
    answers[CATALOG] = ok({ data: [patch('edge', { outstandingDeviceCount: 2 }), patch('old', { outstandingDeviceCount: 0 })] });
    open('patches');
    await waitFor(() => expect(rows()).toEqual(['edge']));
    expect(screen.getByText('1 of 2 patches')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('patches-needed-only'));
    await waitFor(() => expect(rows()).toEqual(['edge', 'old']));
    expect(window.location.hash).toContain('patches.class=all');
    expect(asked(reads().at(-1)!).has('needed')).toBe(false);
  });

  it.each([['', 'patch-list-none-needed'], ['&patches.q=old', 'patch-list-no-match']])(
    'a list "%s" that is empty only for that reason offers the rest (#15179)', async (search, state) => {
      answers[CATALOG] = ok({ data: [patch('old', { outstandingDeviceCount: 0 })] });
      open(`patches${search}`);
      expect(await screen.findByTestId(state)).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('patches-show-all'));
      await waitFor(() => expect(rows()).toEqual(['old']));
    });

  it('a page after the last one goes to the last one, and never says that nothing matches', async () => {
    answers[CATALOG] = ok({ data: many(30) });
    open('patches&patches.page=9');
    await waitFor(() => expect(reads()).toHaveLength(1));
    await firstIs('0026');
    expect(window.location.hash).toContain('patches.page=2');
    expect(screen.queryByTestId('patch-list-no-match')).toBeNull();
  });

  it('keeps the rows and the pager while the next page is read, and the focus on the button', async () => {
    open();
    await firstIs('0001');
    const release = gate((url) => url.includes('page=2'));
    const next = screen.getByTestId('patch-list-pager-next');
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(reads()).toHaveLength(2));
    expect(rows()[0]).toBe('0001');
    expect(screen.getByTestId('patch-list-rows')).toHaveAttribute('aria-busy', 'true');
    expect(document.activeElement).toBe(screen.getByTestId('patch-list-pager-next'));
    await release();
    await firstIs('0026');
    expect(screen.getByTestId('patch-list-rows')).not.toHaveAttribute('aria-busy');
  });

  it('a late answer of an earlier search does not replace the newer one', async () => {
    answers[CATALOG] = ok({ data: [patch('edge'), patch('word')] });
    open();
    await firstIs('edge');
    const release = gate((url) => url.includes('search=edge'));
    searchFor('edge');
    await waitFor(() => expect(reads().at(-1)).toContain('search=edge'));
    searchFor('word');
    await waitFor(() => expect(rows()).toEqual(['word']));
    await release();
    expect(rows()).toEqual(['word']);
  });

  it('while other rows are read, no number and no tick is for the rows before', async () => {
    open();
    await firstIs('0001');
    const release = gate((url) => url.includes('search='));
    searchFor('0002');
    await waitFor(() => expect(reads()).toHaveLength(2));
    expect(screen.queryByText(/of 6,000 patches/)).toBeNull();
    expect(screen.getByTestId('patches-filter-microsoft')).toHaveTextContent(/^Microsoft$/);
    expect(within(table()!).getByRole('button', { name: 'Select Update 0001' })).toBeDisabled();
    await release();
    await waitFor(() => expect(rows()).toEqual(['0002']));
    expect(within(table()!).getByRole('button', { name: 'Select Update 0002' })).toBeEnabled();
  });

  it('a page that cannot be read says so and leaves the way back', async () => {
    open();
    await firstIs('0001');
    answers[CATALOG] = async () => body({}, 500);
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    expect(await screen.findByTestId('patch-list-failed')).toBeInTheDocument();
    expect(rows()).toEqual([]);
    answers[CATALOG] = ok({ data: many(6000) });
    fireEvent.click(screen.getByTestId('patch-list-pager-prev'));
    await firstIs('0001');
  });

  it('nothing is read on another tab', async () => {
    open('jobs');
    await waitFor(() => expect(vi.mocked(fetchWithAuth)).toHaveBeenCalledWith('/update-rings'));
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(reads()).toEqual([]);
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await firstIs('0001');
  });

  it('another organization starts again: nothing of the former one stays, also not a late answer', async () => {
    const view = open();
    await firstIs('0001');
    const release = gate((url) => url.includes('page=2'));
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    await waitFor(() => expect(reads()).toHaveLength(2));
    answers[CATALOG] = ok({ data: [patch('other')] });
    org.id = 'org-2';
    window.history.replaceState({}, '', '/patches#patches');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    view.rerender(<PatchesPage />);
    expect(rows()).toEqual([]);
    await release();
    await waitFor(() => expect(rows()).toEqual(['other']));
  });
});

describe('ticks over several pages', () => {
  it('the question names a ticked patch that is on another page, and its id is sent', async () => {
    answers['/patches/bulk-approve'] = ok({ approved: ['0001', '0026'], failed: [] });
    open();
    await firstIs('0001');
    tick('0001');
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    await firstIs('0026');
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    tick('0026');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Update 0001');
    expect(question).toHaveTextContent('Update 0026');
    fireEvent.click(screen.getByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve')).toEqual([{ patchIds: ['0001', '0026'] }]));
  });

  it('a question about many names the first of them and says how many more', async () => {
    answers[CATALOG] = ok({ data: many(9) });
    open();
    await firstIs('0001');
    fireEvent.click(within(table()!).getByRole('button', { name: 'Select all patches' }));
    fireEvent.click(screen.getByTestId('patch-bulk-decline'));
    const question = await screen.findByRole('dialog');
    expect(within(question).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Update 0001', 'Update 0002', 'Update 0003', 'Update 0004', 'Update 0005', 'and 4 more',
    ]);
  });

  it('names two patches of one title apart by version and id, also when they are on different pages', async () => {
    const list = many(26);
    list[0] = patch('0001', { title: 'Cumulative Update', version: '1.0', externalId: 'KB1' });
    list[25] = patch('0026', { title: 'Cumulative Update', version: '2.0', externalId: 'KB2' });
    answers[CATALOG] = ok({ data: list });
    open();
    await waitFor(() => expect(rows()).toHaveLength(25));
    fireEvent.click(within(table()!).getByRole('button', { name: 'Select Cumulative Update' }));
    tick('0002');
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    await waitFor(() => expect(rows()).toEqual(['Cumulative Update']));
    fireEvent.click(within(table()!).getByRole('button', { name: 'Select Cumulative Update' }));
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    const question = await screen.findByRole('dialog');
    expect(within(question).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Cumulative Update · Package version 1.0 · Catalog ID KB1', 'Update 0002', 'Cumulative Update · Package version 2.0 · Catalog ID KB2',
    ]);
  });

  it('"all matching" is one read on the click alone, with the search and the filter, and takes every page', async () => {
    answers[CATALOG] = ok({ data: [patch('other'), ...many(450, { severity: 'low' })] });
    open(`patches&${filters(['severity', 'low'])}&patches.q=update`);
    await firstIs('0001');
    tick('0001');
    expect(selections()).toEqual([]);
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    expect(await screen.findByText('450 selected')).toBeInTheDocument();
    expect(reads()).toHaveLength(1);
    expect(selections()).toHaveLength(1);
    const query = asked(selections()[0]!);
    expect([query.get('rows'), query.get('search'), query.get('limit'), query.get('page')]).toEqual(['selection', 'update', null, null]);
    expect(JSON.parse(query.get('filter')!).conditions).toEqual([{ field: 'severity', operator: 'equals', value: 'low' }]);
    expect(screen.queryByTestId('patch-select-all-matching')).toBeNull();
  });

  it('the answer of "all matching" is the selection: a tick that it does not hold goes', async () => {
    open();
    await firstIs('0001');
    tick('0001');
    // 0001 left the list since the page was read, and another one came.
    answers[CATALOG] = ok({ data: [...many(450).slice(1), patch('0451')] });
    answers['/patches/bulk-approve'] = async (init) => body({ approved: JSON.parse(String(init?.body)).patchIds, failed: [] });
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    expect(await screen.findByText('450 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve').flatMap(({ patchIds }) => patchIds)).toHaveLength(450));
    const sent = posted('/patches/bulk-approve').flatMap(({ patchIds }) => patchIds);
    expect(sent).not.toContain('0001');
    expect(sent).toContain('0451');
  });

  it('"all matching" of too many patches says so and selects nothing more', async () => {
    onSelection = () => body(selectionOf(many(100), true));
    open();
    await firstIs('0001');
    tick('0001');
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    expect(await screen.findByText(/There are too many matching patches to select at once/)).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it.each<[string, () => Response]>([
    ['fails', () => body({}, 500)],
    ['is no selection', () => body({ data: many(3) })],
  ])('"all matching" that %s says so and keeps the ticks', async (_name, answer) => {
    onSelection = answer;
    open();
    await firstIs('0001');
    tick('0001');
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    expect(await screen.findByText('The matching patches could not be selected. Your selection was not changed.')).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('"all matching" does not bring back a patch that was decided while it was read', async () => {
    let declined = false;
    answers[CATALOG] = async () => body({ data: many(450).map((row) => (declined && row.id === '0002' ? { ...row, approvalStatus: 'rejected' } : row)) });
    answers['/patches/0002/decline'] = async () => { declined = true; return body({ id: '0002', status: 'declined' }); };
    open();
    await firstIs('0001');
    tick('0001');
    // Its answer is of the time before the decision.
    onSelection = () => body(selectionOf(many(450)));
    const release = gate(isSelectionUrl);
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    await waitFor(() => expect(selections()).toHaveLength(1));
    fireEvent.click(within(table()!).getByTestId('patch-row-0002-review'));
    fireEvent.click(await screen.findByTestId('patch-approval-action-decline'));
    fireEvent.click(screen.getByTestId('patch-approval-submit'));
    const confirm = screen.queryByTestId('confirm-fleet-action');
    if (confirm) fireEvent.click(confirm);
    await waitFor(() => expect(within(table()!).getByTestId('patch-row-0002-approval')).toHaveTextContent('Declined'));
    await release();
    // Enabled again only when the answer has been worked in, however slow the machine is.
    await waitFor(() => expect(screen.getByTestId('patch-select-all-matching')).toBeEnabled());
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('"all matching" of a list that was left ticks nothing in the next one', async () => {
    open();
    await firstIs('0001');
    tick('0001');
    const release = gate(isSelectionUrl);
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    await waitFor(() => expect(selections()).toHaveLength(1));
    searchFor('0002');
    await waitFor(() => expect(rows()).toEqual(['0002']));
    await release();
    expect(screen.queryByText(/\d+ selected/)).toBeNull();
  });
});

describe('the ticks are checked before a bulk action', () => {
  /** The list as the server has it now; what the page read before stays on screen. */
  const now = (list: Array<Record<string, unknown>>) => { answers[CATALOG] = ok({ data: list }); };
  const press = (action: 'approve' | 'decline') => fireEvent.click(screen.getByTestId(`patch-bulk-${action}`));
  const nothingSent = () => {
    expect(posted('/patches/bulk-approve')).toEqual([]);
    expect(posted('/patches/bulk-decline')).toEqual([]);
  };

  it('a patch that somebody else declined is not approved: it loses its tick, and the question says so', async () => {
    answers['/patches/bulk-approve'] = ok({ approved: ['b'], failed: [] });
    now([patch('a'), patch('b'), patch('c')]);
    open(`patches&${filters(['status', 'pending'])}`);
    await firstIs('a');
    tick('a');
    tick('b');
    now([patch('a', { approvalStatus: 'rejected' }), patch('b'), patch('c')]);
    // Anything that reads the list again: a declined patch is not in it any more.
    fireEvent.click(within(table()!).getByRole('button', { name: /Severity/ }));
    await waitFor(() => expect(rows()).toEqual(['b', 'c']));
    press('approve');
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('1 patch was decided or removed meanwhile and is no longer selected.');
    expect(within(question).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Update b']);
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve')).toEqual([{ patchIds: ['b'] }]));
  });

  it('also when its row still shows the old status, and one that is gone altogether; then the rows are read again', async () => {
    now([patch('a'), patch('b'), patch('c')]);
    open();
    await firstIs('a');
    ['a', 'b', 'c'].forEach(tick);
    now([patch('a', { approvalStatus: 'approved' }), patch('c')]);
    press('decline');
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('2 patches were decided or removed meanwhile and are no longer selected.');
    expect(within(question).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Update c']);
    await waitFor(() => expect(rows()).toEqual(['a', 'c']));
    expect(within(table()!).getByTestId('patch-row-a-approval')).toHaveTextContent('Approved');
  });

  it('is read without the search and the filter, and says nothing when nothing changed', async () => {
    open(`patches&${filters(['status', 'pending'])}&patches.q=update`);
    await firstIs('0001');
    tick('0001');
    press('approve');
    const question = await screen.findByRole('dialog');
    expect(within(question).queryByTestId('patch-bulk-lost')).toBeNull();
    expect(selections()).toHaveLength(1);
    expect([...asked(selections()[0]!).keys()]).toEqual(['view', 'rows']);
  });

  it('says that nothing is left instead of asking', async () => {
    now([patch('a'), patch('b')]);
    open();
    await firstIs('a');
    tick('a');
    now([patch('a', { approvalStatus: 'rejected' }), patch('b')]);
    press('approve');
    expect(await screen.findByText('All patches this was meant for were decided or removed meanwhile. Nothing was changed.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    nothingSent();
  });

  it('shows on the button that it works, and opens the question only then', async () => {
    open();
    await firstIs('0001');
    tick('0001');
    const release = gate(isSelectionUrl);
    press('approve');
    await waitFor(() => expect(screen.getByTestId('patch-bulk-approve')).toHaveAttribute('aria-busy', 'true'));
    expect(screen.getByTestId('patch-bulk-decline')).toBeDisabled();
    expect(screen.queryByRole('dialog')).toBeNull();
    await release();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByTestId('patch-bulk-approve')).not.toHaveAttribute('aria-busy');
  });

  it('a check that fails sends nothing, keeps the ticks and says so', async () => {
    open();
    await firstIs('0001');
    tick('0001');
    onSelection = () => body({}, 500);
    press('approve');
    expect(await screen.findByText('The selected patches could not be checked, so nothing was changed. Try again.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    nothingSent();
  });

  it('asks nothing when another tick is set while it checks', async () => {
    open();
    await firstIs('0001');
    tick('0001');
    const release = gate(isSelectionUrl);
    press('approve');
    await waitFor(() => expect(selections()).toHaveLength(1));
    tick('0002');
    await release();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('2 selected')).toBeInTheDocument();
  });

  it('a list that is too long to give at once is read with the search and the filter of the ticks', async () => {
    onSelection = (url) => body(asked(url).has('filter') ? selectionOf([patch('0001')]) : selectionOf(many(20).slice(5), true));
    open(`patches&${filters(['severity', 'critical'])}`);
    await firstIs('0001');
    tick('0001');
    press('approve');
    const question = await screen.findByRole('dialog');
    expect(within(question).queryByTestId('patch-bulk-lost')).toBeNull();
    expect(selections()).toHaveLength(2);
  });

  it('and when that does not tell either, it says so and sends nothing', async () => {
    onSelection = () => body(selectionOf(many(20).slice(5), true));
    open();
    await firstIs('0001');
    tick('0001');
    press('approve');
    expect(await screen.findByText(/The list is too long to check the selected patches/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    nothingSent();
  });

  it('Deploy takes along only what is still approved, and says how many are not', async () => {
    const approved = { approvalStatus: 'approved' };
    now([patch('a', approved), patch('b', approved)]);
    open();
    await firstIs('a');
    tick('a');
    tick('b');
    now([patch('a', { approvalStatus: 'rejected' }), patch('b', approved)]);
    fireEvent.click(screen.getByTestId('patch-bulk-deploy'));
    const panel = await screen.findByTestId('patch-install-choice');
    expect(vi.mocked(showToast)).toHaveBeenCalledWith({ type: 'warning', message: '1 patch was decided or removed meanwhile and is no longer selected.' });
    expect(panel).toHaveTextContent('Update b');
    expect(panel).not.toHaveTextContent('Update a');
  });
});

it('a filter that is longer than the API takes counts as one that cannot be read', async () => {
  const long = Array.from({ length: 200 }, (): [string, unknown] => ['severity', 'critical']);
  open(`patches&${filters(...long)}`);
  expect(await screen.findByTestId('patch-list-filter-unreadable')).toBeInTheDocument();
  expect(reads()).toEqual([]);
  expect(screen.queryByTestId('patch-list-failed')).toBeNull();
});

it('the open details of a patch that is not on the page of another ring are read anew', async () => {
  answers[RING] = ok({ data: [patch('x', { title: 'Name in the ring', severity: 'low' })] });
  answers['/patches/x'] = ok(patch('x', { title: 'Name everywhere' }));
  open(`patches/x&ring=${A}`);
  expect(await screen.findByRole('dialog', { name: 'Name in the ring' })).toBeInTheDocument();
  await waitFor(() => expect(rows()).toEqual(['Name in the ring']));
  fireEvent.change(screen.getByRole('combobox', { name: /ring/i, hidden: true }), { target: { value: '' } });
  await firstIs('0001');
  expect(await screen.findByRole('dialog', { name: 'Name everywhere' })).toBeInTheDocument();
});

describe('after a decision', () => {
  /** A server that remembers what was approved. */
  const remembering = (list: Array<ReturnType<typeof patch>>) => {
    const approved = new Set<string>();
    answers[CATALOG] = async () => body({ data: list.map((row) => (approved.has(row.id) ? { ...row, approvalStatus: 'approved' } : row)) });
    answers['/patches/bulk-approve'] = async (init) => {
      const { patchIds } = JSON.parse(String(init?.body)) as { patchIds: string[] };
      patchIds.forEach((id) => approved.add(id));
      return body({ approved: patchIds, failed: [] });
    };
  };

  it('the list is read again, so that its rows and its number are those of the filter', async () => {
    remembering(many(30));
    open(`patches&${filters(['status', 'pending'])}`);
    await firstIs('0001');
    tick('0001');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await firstIs('0002');
    expect(rows()).toHaveLength(25);
    expect(screen.getByText('29 of 30 patches')).toBeInTheDocument();
  });

  it('the open details stay when their patch leaves the page', async () => {
    remembering([patch('a'), patch('b')]);
    open(`patches&${filters(['status', 'pending'])}`);
    await firstIs('a');
    tick('a');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    const confirm = await screen.findByTestId('confirm-bulk-approve');
    fireEvent.click(within(table()!).getByTestId('patch-row-a-details'));
    expect(await screen.findByTestId('patch-details-source')).toBeInTheDocument();
    fireEvent.click(confirm);
    await waitFor(() => expect(rows()).toEqual(['b']));
    expect(screen.getByTestId('patch-details-source')).toBeInTheDocument();
    expect(vi.mocked(fetchWithAuth)).not.toHaveBeenCalledWith('/patches/a', expect.anything());
  });

  it('a refresh that fails keeps the rows and what was decided, and says that they may be old', async () => {
    remembering(many(3));
    open();
    await firstIs('0001');
    tick('0001');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    const confirm = await screen.findByTestId('confirm-bulk-approve');
    answers[CATALOG] = async () => body({}, 500);
    fireEvent.click(confirm);
    expect(await screen.findByTestId('patch-list-stale-error')).toBeInTheDocument();
    expect(within(table()!).getByTestId('patch-row-0001-approval')).toHaveTextContent('Approved');
    expect(rows()).toHaveLength(3);
  });
});

it('the details of a patch on another page open by the address', async () => {
  answers['/patches/5000'] = ok(patch('5000'));
  open('patches/5000');
  expect(await screen.findByRole('dialog', { name: 'Update 5000' })).toBeInTheDocument();
});
