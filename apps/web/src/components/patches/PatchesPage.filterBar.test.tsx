import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import './wideTabsTestKit';
import type { FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';

// #14895: the patches list on the shared filter bar. Its filter, search, sort
// and page live in the address (`patches.*`) and survive a reload, the details
// drawer, another tab and another ring.
const drawn = vi.hoisted(() => ({ dates: 0 }));
vi.mock('../../lib/dateOnly', async (original) => {
  const real = await original<typeof import('../../lib/dateOnly')>();
  // Called once for each row that is drawn, in the table and in the cards.
  return { ...real, formatDateOnly: (value: string) => { drawn.dates += 1; return real.formatDateOnly(value); } };
});
vi.mock('../../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./PatchComplianceDeviceList', () => ({ PatchComplianceDeviceList: () => null }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }), hasPermission: () => true }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});
vi.mock('../../lib/authScope', () => {
  const claims = () => ({ scope: 'partner', partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved' as const, claims: claims() }) };
});

import PatchesPage from './PatchesPage';
import { listsRead, withCatalog } from './patchCatalogTestKit';
import { fetchWithAuth } from '../../stores/auth';
import { orgSwitchKeptHash } from '../../lib/orgSwitch';
import { encodeListFilter } from '../shared/list/useListHashState';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const ring = (id: string, name: string) => ({ id, name, enabled: true, ringOrder: 0, deferralDays: 0, gracePeriodHours: 0, autoApprove: { enabled: false } });
const patch = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, title: `Update ${id}`, severity: 'critical', source: 'microsoft', os: 'windows', approvalStatus: 'pending', releaseDate: '2026-01-02', ...over });
const CATALOG = [
  patch('win', { packageId: 'KB5034441', cveIds: ['CVE-2026-1111'] }),
  patch('win-low', { severity: 'low' }),
  patch('mac', { source: 'apple', os: 'macos' }),
  patch('deb', { severity: 'low', source: 'linux', os: 'linux', approvalStatus: 'approved' }),
];

type Answer = () => Promise<Response>;
const ok = (body: unknown): Answer => async () => new Response(JSON.stringify(body), { status: 200 });
let answers: Record<string, Answer>;
const listOf = (ringId: string, held = false) => `/update-rings/${ringId}/patches?view=catalog${held ? '&held=indefinitely' : ''}`;
const posted = (url: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([asked]) => String(asked) === url).map(([, init]) => JSON.parse(String(init?.body)));

const filtersOf = (...conditions: Array<[string, unknown, string?]>) =>
  `patches.filters=${encodeListFilter({ operator: 'AND', conditions: conditions.map(([field, value, operator = 'equals']) => ({ field, operator, value })) } as FilterConditionGroup)}`;
const LOW = filtersOf(['severity', 'low']);

const open = async (hash: string) => {
  window.history.replaceState({}, '', `/patches#${hash}`);
  const view = render(<PatchesPage />);
  await screen.findByRole('option', { name: /Pilot/ });
  return view;
};
const table = () => screen.queryByTestId('responsive-table-desktop');
const rows = () => (table() ? [...table()!.querySelectorAll('tbody td .font-medium.text-foreground')].map((title) => title.textContent!.replace('Update ', '')) : []);
const shows = (...ids: string[]) => waitFor(() => expect(rows()).toEqual(ids));
const tick = (id: string) => fireEvent.click(within(table()!).getByRole('button', { name: `Select Update ${id}` }));
const search = () => screen.getByTestId('patches-filter-bar-search');
const searchFor = (text: string) => { fireEvent.change(search(), { target: { value: text } }); fireEvent.keyDown(search(), { key: 'Enter' }); };
const chip = (field: string) => screen.queryByTestId(`patches-filter-bar-chip-${field}`);
const source = (name: string) => screen.getByTestId(`patches-filter-${name}`);
const chooseRing = (id: string) => fireEvent.change(document.getElementById('patch-ring-selector')!, { target: { value: id } });
/** A link followed, or Back: the address changes under the page. */
const follow = (hash: string) => act(async () => {
  window.location.hash = hash;
  await new Promise((done) => setTimeout(done, 20));
});

beforeEach(() => {
  vi.clearAllMocks();
  answers = {
    '/update-rings': ok({ data: [ring(A, 'Broad'), ring(B, 'Pilot')] }),
    '/patches?view=catalog': ok({ data: CATALOG }),
    [listOf(A)]: ok({ data: CATALOG }),
    [listOf(B)]: ok({ data: CATALOG.slice(0, 2) }),
    [listOf(A, true)]: ok({ data: CATALOG.slice(0, 2) }),
  };
  withCatalog(vi.mocked(fetchWithAuth)).mockImplementation((input) => (answers[String(input)] ?? ok({}))());
});
afterEach(() => vi.unstubAllGlobals());

describe('the filter in the address', () => {
  it('a field added in the bar narrows the rows, is in the link and is there after a reload', async () => {
    const first = await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    fireEvent.click(screen.getByTestId('patches-filter-bar-add'));
    fireEvent.click(await screen.findByTestId('patches-filter-bar-field-severity'));
    await shows('win', 'mac');
    expect(chip('severity')).toHaveTextContent('Severity is Critical');
    const hash = window.location.hash;
    expect(hash).toBe(`#patches&${filtersOf(['severity', 'critical'])}`);

    first.unmount();
    render(<PatchesPage />);
    await shows('win', 'mac');
    expect(window.location.hash).toBe(hash);
  });

  it.each<[string, string, string[]]>([
    ['severity', filtersOf(['severity', 'low']), ['win-low', 'deb']],
    ['status', filtersOf(['status', 'approved']), ['deb']],
    ['os', filtersOf(['os', 'macos']), ['mac']],
    ['source', filtersOf(['source', ['apple', 'linux'], 'in']), ['mac', 'deb']],
    ['two fields', filtersOf(['severity', 'low'], ['source', 'linux']), ['deb']],
  ])('a link with %s opens those rows', async (_name, filters, ids) => {
    await open(`patches&${filters}`);
    await shows(...ids);
    expect(screen.getByText(`${ids.length} of 4 patches`)).toBeInTheDocument();
  });

  it('the sort, the page and the rows per page are in the link and are read from it', async () => {
    answers['/patches?view=catalog'] = ok({ data: Array.from({ length: 120 }, (_, i) => patch(String(i).padStart(3, '0'))) });
    const first = await open('patches');
    await waitFor(() => expect(rows()).toHaveLength(25));
    fireEvent.click(screen.getByTestId('patch-sort-title'));
    fireEvent.click(screen.getByTestId('patch-sort-title'));
    await waitFor(() => expect(rows()[0]).toBe('119'));
    fireEvent.change(screen.getByTestId('patch-list-pager-size'), { target: { value: '50' } });
    await waitFor(() => expect(rows()).toHaveLength(50));
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    await waitFor(() => expect(rows()[0]).toBe('069'));
    expect(window.location.hash).toBe('#patches&patches.sort=title.desc&patches.page=2&patches.size=50');

    first.unmount();
    render(<PatchesPage />);
    await waitFor(() => expect(rows()[0]).toBe('069'));
    expect(rows()).toHaveLength(50);
    expect(window.location.hash).toContain('patches.page=2');
  });

  it('a page after the last one shows the last one', async () => {
    await open('patches&patches.page=9');
    await shows('win', 'win-low', 'mac', 'deb');
  });

  it('opening a field in the bar, or Advanced, changes nothing', async () => {
    const hash = `patches&${filtersOf(['severity', 'low'], ['status', 'approved'], ['os', 'linux'], ['source', 'linux'])}`;
    await open(hash);
    await shows('deb');
    fireEvent.click(screen.getByTestId('patches-filter-bar-advanced'));
    for (const field of ['severity', 'status', 'os', 'source']) {
      fireEvent.click(chip(field)!);
      expect(await screen.findByTestId(`patches-filter-bar-chip-${field}-editor`)).toBeInTheDocument();
      expect(window.location.hash).toBe(`#${hash}`);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    }
    expect(window.location.hash).toBe(`#${hash}`);
  });

  it('on a phone, the fields are behind one Filters button and the search stays', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), addEventListener: () => {}, removeEventListener: () => {} }));
    await open(`patches&${LOW}`);
    expect(await screen.findByTestId('patches-filter-bar-filters')).toHaveTextContent('Filters (1 active)');
    expect(screen.queryByTestId('patches-filter-bar-add')).toBeNull();
    expect(search()).toBeInTheDocument();
  });
});

describe('the search', () => {
  it.each([['KB5034441', 'win'], ['cve-2026-1111', 'win'], ['update mac', 'mac']])('finds a patch by %s', async (text, id) => {
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    searchFor(text);
    await shows(id);
    expect(window.location.hash).toBe(`#patches&patches.q=${encodeURIComponent(text)}`);
  });

  it('an old link with q opens the same rows', async () => {
    await open('patches&q=update%20mac');
    await shows('mac');
    expect(search()).toHaveValue('update mac');
    expect(window.location.hash).toBe('#patches&patches.q=update%20mac');
  });

  it('with 5,000 patches a key draws no row, and the result draws one page', async () => {
    const all = Array.from({ length: 5000 }, (_, i) => patch(String(i).padStart(4, '0')));
    answers['/patches?view=catalog'] = ok({ data: all });
    await open('patches');
    await waitFor(() => expect(rows()).toHaveLength(25), { timeout: 8000 });
    drawn.dates = 0;
    const reads = () => listsRead(vi.mocked(fetchWithAuth)).length;
    expect(reads()).toBe(1);
    for (const text of ['4', '49', '499']) fireEvent.change(search(), { target: { value: text } });
    expect(drawn.dates).toBe(0);
    expect(reads()).toBe(1);
    fireEvent.keyDown(search(), { key: 'Enter' });
    await waitFor(() => expect(rows()[0]).toBe('0499'));
    // Pages of 25 rows, in the table and in the cards; not thousands.
    // Beside the page found, the page before it is drawn three times, dimmed: with
    // the new search, once more as that ends the ticks and an open question (React
    // starts such a render over), and when the read begins. Before the server
    // searched, the rows found were there at once.
    expect(drawn.dates).toBeLessThanOrEqual(2 * 25 * 4);
  }, 20_000);
});

describe('the source chips and the source condition are one', () => {
  it('a chip sets the condition, and the condition turns the chip on', async () => {
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    fireEvent.click(source('apple'));
    await shows('mac');
    expect(window.location.hash).toBe(`#patches&${filtersOf(['source', 'apple'])}`);
    expect(source('apple')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(source('linux'));
    await shows('deb');
    expect(screen.getAllByTestId(/^patches-filter-bar-chip-source$/)).toHaveLength(1);
    fireEvent.click(source('linux'));
    await shows('win', 'win-low', 'mac', 'deb');
    expect(window.location.hash).toBe('#patches');
  });

  it('the number on a chip is the rows that a press leaves', async () => {
    await open(`patches&${LOW}`);
    await shows('win-low', 'deb');
    expect(source('microsoft')).toHaveTextContent('Microsoft (1)');
    expect(source('apple')).toHaveTextContent('(0)');
    fireEvent.click(source('microsoft'));
    await shows('win-low');
  });

  it('has no numbers while the rows are not known, and marks what is in Beta', async () => {
    answers['/patches?view=catalog'] = () => new Promise(() => {});
    await open('patches');
    expect(source('microsoft').textContent).toBe('Microsoft');
    expect(source('apple').textContent).toBe('Apple · Beta');
    expect(source('linux').textContent).toBe('Linux · Beta');
    expect(source('third_party').textContent).toBe('Third-party');
  });
});

describe('the details drawer', () => {
  const VIEW = `${LOW}&patches.q=update&patches.sort=title.desc`;
  const details = (id: string) => fireEvent.click(within(table()!).getByTestId(`patch-row-${id}-details`));

  it('opening, changing and closing a patch keep the filter, the search and the sort', async () => {
    await open(`patches&ring=${A}&${VIEW}`);
    await shows('win-low', 'deb');
    details('deb');
    expect(await within(await screen.findByTestId('patch-details-drawer')).findByText('Update deb')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#patches/deb&ring=${A}&${VIEW}`);
    await follow('#patches/win-low');
    expect(within(screen.getByTestId('patch-details-drawer')).getByText('Update win-low')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#patches/win-low&ring=${A}&${VIEW}`);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('patch-details-drawer')).toBeNull());
    expect(window.location.hash).toBe(`#patches&ring=${A}&${VIEW}`);
    expect(rows()).toEqual(['win-low', 'deb']);
  });

  it('a filtered link with a patch opens that patch, also one the filter leaves out', async () => {
    answers['/patches/mac'] = ok(CATALOG[2]);
    await open(`patches/mac&${LOW}`);
    expect(await within(await screen.findByTestId('patch-details-drawer')).findByText('Update mac')).toBeInTheDocument();
    await shows('win-low', 'deb');
  });

  it('a link over an open patch keeps the list: A then B, A then A', async () => {
    answers['/patches/mac'] = ok(CATALOG[2]);
    await open(`patches/deb&${VIEW}`);
    await shows('win-low', 'deb');
    for (const id of ['mac', 'deb', 'deb']) {
      await follow('#patches/' + id);
      expect(await within(screen.getByTestId('patch-details-drawer')).findByText(`Update ${id}`)).toBeInTheDocument();
      expect(window.location.hash).toBe(`#patches/${id}&${VIEW}`);
      expect(rows()).toEqual(['win-low', 'deb']);
      expect(search()).toHaveValue('update');
    }
  });
});

describe('another tab and another ring', () => {
  const VIEW = `${LOW}&patches.q=update&patches.sort=title.desc`;

  it('the tab keeps the filter, the search and the sort for the way back', async () => {
    await open(`patches&${VIEW}`);
    await shows('win-low', 'deb');
    for (const tab of ['jobs', 'compliance', 'rings']) {
      fireEvent.click(screen.getByTestId(`patch-tab-${tab}`));
      fireEvent.click(screen.getByTestId('patch-tab-patches'));
      expect(window.location.hash).toBe(`#patches&${VIEW}`);
      await shows('win-low', 'deb');
      expect(search()).toHaveValue('update');
    }
  });

  it('a link to another tab keeps them too', async () => {
    await open(`patches&${VIEW}`);
    await shows('win-low', 'deb');
    await follow(`#compliance&patch=${A}`);
    fireEvent.click(screen.getByTestId('patch-tab-patches'));
    await shows('win-low', 'deb');
    expect(window.location.hash).toBe(`#patches&${VIEW}`);
  });

  it('the ring keeps them, and starts at the first page', async () => {
    const many = Array.from({ length: 60 }, (_, i) => patch(String(i).padStart(2, '0'), { severity: 'low' }));
    answers['/patches?view=catalog'] = answers[listOf(A)] = ok({ data: many });
    await open(`patches&${LOW}&patches.sort=title.asc&patches.page=2`);
    await waitFor(() => expect(rows()[0]).toBe('25'));
    chooseRing(A);
    expect(window.location.hash).toBe(`#patches&ring=${A}&${LOW}&patches.sort=title.asc`);
    await waitFor(() => expect(rows()[0]).toBe('00'));
    expect(chip('severity')).toBeInTheDocument();
  });

  it('a link with a ring and a page opens that page', async () => {
    answers[listOf(A)] = ok({ data: Array.from({ length: 60 }, (_, i) => patch(String(i).padStart(2, '0'))) });
    await open(`patches&ring=${A}&patches.page=2`);
    await waitFor(() => expect(rows()[0]).toBe('25'));
    expect(window.location.hash).toBe(`#patches&ring=${A}&patches.page=2`);
  });

  it('while the other ring is read, no number describes the rows of the one before', async () => {
    await open(`patches&${LOW}`);
    await shows('win-low', 'deb');
    answers[listOf(A)] = () => new Promise(() => {});
    chooseRing(A);
    expect(screen.queryByText('2 of 4 patches')).toBeNull();
    expect(source('microsoft').textContent).toBe('Microsoft');
    expect(rows()).toEqual([]);
  });

  it('an open review goes away with the ring it was opened for', async () => {
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    fireEvent.click(within(table()!).getByTestId('patch-row-win-review'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await follow(`#patches&ring=${A}`);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('the patches a ring holds indefinitely', () => {
  const heldChip = () => screen.queryByTestId('patches-held-chip');

  it('are a chip, and the filter works among them', async () => {
    await open(`patches&held=${A}`);
    await shows('win', 'win-low');
    expect(heldChip()).toHaveTextContent('Held indefinitely');
    expect(source('microsoft')).toHaveTextContent('(2)');
    searchFor('low');
    await shows('win-low');
    expect(window.location.hash).toBe(`#patches&held=${A}&patches.q=low`);
    fireEvent.click(within(heldChip()!).getByRole('button'));
    await shows('win-low');
    expect(heldChip()).toBeNull();
    // The ring and the filter of the list itself stay.
    expect(window.location.hash).toBe(`#patches&ring=${A}&patches.q=low`);
  });

  it.each(['patches-filter-bar-clear', 'patch-list-no-match-clear-filters'])('Clear (%s) ends them with the filter and the search', async (clear) => {
    await open(`patches&held=${A}&${LOW}&patches.q=zzz`);
    fireEvent.click(await screen.findByTestId(clear));
    await shows('win', 'win-low', 'mac', 'deb');
    expect(window.location.hash).toBe(`#patches&ring=${A}`);
  });

  it('Clear is in the bar when they are the only thing that narrows the list, and ends them', async () => {
    await open(`patches&held=${A}`);
    await shows('win', 'win-low');
    fireEvent.click(screen.getByTestId('patches-filter-bar-clear'));
    await shows('win', 'win-low', 'mac', 'deb');
    expect(window.location.hash).toBe(`#patches&ring=${A}`);
    expect(heldChip()).toBeNull();
    expect(screen.queryByTestId('patches-filter-bar-clear')).toBeNull();
    // As for every other condition, also once the other list is read.
    expect(screen.getByTestId('patches-filter-bar-add')).toHaveFocus();
  });

  it('a link to them shows all of them, whatever was filtered before', async () => {
    await open(`patches&${filtersOf(['source', 'apple'])}`);
    await shows('mac');
    await follow(`#patches&held=${A}`);
    await shows('win', 'win-low');
    expect(chip('source')).toBeNull();
  });
});

describe('a filter that cannot be applied', () => {
  it.each<[string, string]>([
    ['cannot be read', 'patches.filters=broken'],
    ['names a field the list does not have', filtersOf(['hostname', 'pc-1'])],
    ['names a value the field does not have', filtersOf(['severity', 'urgent'])],
    ['has no value', filtersOf(['severity', ''])],
  ])('one that %s holds the list, and Clear shows it', async (_name, filters) => {
    await open(`patches&${filters}`);
    expect(await screen.findByTestId('patch-list-filter-unreadable')).toBeInTheDocument();
    await act(async () => { await new Promise((done) => setTimeout(done, 10)); });
    // Nothing is asked for that the server could only refuse, or would answer with every patch.
    expect(listsRead(vi.mocked(fetchWithAuth))).toEqual([]);
    expect(rows()).toEqual([]);
    expect(screen.queryByText(/of 4 patches/)).toBeNull();
    expect(screen.queryByTestId('patch-list-pager-range')).toBeNull();
    expect(screen.queryByTestId('patch-list-no-match')).toBeNull();
    expect(source('microsoft').textContent).toBe('Microsoft');
    expect(window.location.hash).toContain('patches.filters=');
    fireEvent.click(screen.getByTestId('patch-list-filter-unreadable-clear'));
    await shows('win', 'win-low', 'mac', 'deb');
    expect(window.location.hash).toBe('#patches');
  });

  it('says in the bar what it does not take', async () => {
    await open(`patches&${filtersOf(['severity', 'urgent'])}`);
    expect(await screen.findByTestId('patches-filter-bar-reasons')).toHaveTextContent('This filter does not know this value');
  });
});

describe('ticked rows', () => {
  const toolbar = () => screen.queryByText(/\d+ selected/);

  it.each<[string, () => void | Promise<void>]>([
    ['a chip', () => { fireEvent.click(source('microsoft')); }],
    ['the search', () => { searchFor('update'); }],
    ['a link', () => follow(`#patches&${LOW}`)],
    ['another ring', () => chooseRing(B)],
  ])('do not survive %s', async (_name, change) => {
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    tick('win-low');
    expect(toolbar()).toHaveTextContent('1 selected');
    await change();
    await waitFor(() => expect(toolbar()).toBeNull());
    await waitFor(() => expect(rows()).toContain('win-low'));
    expect(toolbar()).toBeNull();
  });

  it('are kept over the sort and another page, and only they are sent', async () => {
    const many = Array.from({ length: 30 }, (_, i) => patch(String(i).padStart(2, '0'), { severity: 'low' }));
    answers['/patches?view=catalog'] = ok({ data: [patch('other'), ...many] });
    answers['/patches/bulk-approve'] = ok({ approved: ['00', '29'], failed: [] });
    await open(`patches&${LOW}`);
    await waitFor(() => expect(rows()[0]).toBe('00'));
    tick('00');
    fireEvent.click(screen.getByTestId('patch-list-pager-next'));
    await waitFor(() => expect(rows()).toContain('29'));
    tick('29');
    fireEvent.click(screen.getByTestId('patch-sort-title'));
    expect(toolbar()).toHaveTextContent('2 selected');
    await waitFor(() => expect(screen.getByTestId('patch-bulk-approve')).toBeEnabled());
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve')).toEqual([{ patchIds: ['00', '29'] }]));
  });

  it('"all matching" takes the rows of the filter, not the catalog', async () => {
    const many = Array.from({ length: 30 }, (_, i) => patch(String(i).padStart(2, '0'), { severity: 'low' }));
    answers['/patches?view=catalog'] = ok({ data: [patch('other'), ...many] });
    await open(`patches&${LOW}`);
    await waitFor(() => expect(rows()[0]).toBe('00'));
    tick('00');
    fireEvent.click(screen.getByTestId('patch-select-all-matching'));
    await waitFor(() => expect(toolbar()).toHaveTextContent('30 selected'));
  });

  it('a row that its new status takes out of the filter is ticked no more, also when it comes back', async () => {
    // Two are asked for, one is approved, one is refused.
    answers['/patches/bulk-approve'] = () => {
      answers['/patches?view=catalog'] = ok({ data: CATALOG.map((row) => (row.id === 'win' ? { ...row, approvalStatus: 'approved' } : row)) });
      return ok({ approved: ['win'], failed: ['win-low'] })();
    };
    await open(`patches&${filtersOf(['status', 'pending'])}`);
    await shows('win', 'win-low', 'mac');
    tick('win');
    tick('win-low');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await shows('win-low', 'mac');
    await waitFor(() => expect(toolbar()).toHaveTextContent('1 selected'));
    expect(screen.queryByTestId('patch-bulk-deploy')).toBeNull();
  });

  it('a question that is open goes away with its list', async () => {
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    tick('win');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    await screen.findByTestId('confirm-bulk-approve');
    await follow(`#patches&${LOW}`);
    await waitFor(() => expect(screen.queryByTestId('confirm-bulk-approve')).toBeNull());
    await follow('#patches');
    await shows('win', 'win-low', 'mac', 'deb');
    tick('win');
    expect(screen.queryByTestId('confirm-bulk-approve')).toBeNull();
  });

  it('a run that has started stays on screen until it ends, also over another ring', async () => {
    let answer!: (response: Response) => void;
    answers['/patches/bulk-approve'] = () => new Promise((done) => { answer = done; });
    await open('patches');
    await shows('win', 'win-low', 'mac', 'deb');
    tick('win');
    fireEvent.click(screen.getByTestId('patch-bulk-approve'));
    fireEvent.click(await screen.findByTestId('confirm-bulk-approve'));
    await waitFor(() => expect(posted('/patches/bulk-approve')).toHaveLength(1));
    await follow(`#patches&ring=${A}`);
    await shows('win', 'win-low', 'mac', 'deb');
    expect(screen.getByTestId('confirm-bulk-approve')).toBeInTheDocument();
    const reads = () => listsRead(vi.mocked(fetchWithAuth)).filter((list) => list === listOf(A)).length;
    expect(reads()).toBe(1);
    await act(async () => { answer(await ok({ approved: ['win'], failed: [] })()); });
    await waitFor(() => expect(screen.queryByTestId('confirm-bulk-approve')).toBeNull());
    // It was not approved in this ring: what is so here is read, not assumed.
    await waitFor(() => expect(reads()).toBe(2));
    await shows('win', 'win-low', 'mac', 'deb');
    expect(within(table()!).getByTestId('patch-row-win-approval')).toHaveTextContent('Not approved');
  });
});

it('a scan that ends after another ring was chosen reads the list of that ring', async () => {
  let answer!: (response: Response) => void;
  answers['/patches/scan'] = () => new Promise((done) => { answer = done; });
  withCatalog(vi.mocked(fetchWithAuth)).mockImplementation((input) =>
    (String(input).startsWith('/devices') ? ok({ data: [{ id: 'd1', orgId: 'o1' }], pagination: { total: 1 } }) : answers[String(input)] ?? ok({}))());
  await open('patches');
  await shows('win', 'win-low', 'mac', 'deb');
  fireEvent.click(screen.getByTestId('patch-run-scan'));
  await screen.findByText(/Scan for patches on 1 device/i);
  fireEvent.click(screen.getByTestId('confirm-fleet-action'));
  await waitFor(() => expect(answer).toBeTypeOf('function'));
  chooseRing(B);
  await shows('win', 'win-low');
  await act(async () => { answer(await ok({ success: true, queuedCommandIds: ['c1'], dispatchedCommandIds: ['c1'], deviceCount: 1, failedDeviceIds: [] })()); });
  await waitFor(() => expect(listsRead(vi.mocked(fetchWithAuth)).filter((list) => list === listOf(B))).toHaveLength(2));
  await shows('win', 'win-low');
});

it('Back over an opened and closed patch keeps the list, in StrictMode too', async () => {
  window.history.replaceState({}, '', `/patches#patches&${LOW}`);
  render(<StrictMode><PatchesPage /></StrictMode>);
  await shows('win-low', 'deb');
  fireEvent.click(within(table()!).getByTestId('patch-row-deb-details'));
  await screen.findByTestId('patch-details-drawer');
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  await waitFor(() => expect(screen.queryByTestId('patch-details-drawer')).toBeNull());
  await act(async () => { window.history.back(); await new Promise((done) => setTimeout(done, 50)); });
  expect(await screen.findByTestId('patch-details-drawer')).toBeInTheDocument();
  expect(window.location.hash).toBe(`#patches/deb&${LOW}`);
  await act(async () => { window.history.back(); await new Promise((done) => setTimeout(done, 50)); });
  expect(screen.queryByTestId('patch-details-drawer')).toBeNull();
  expect(rows()).toEqual(['win-low', 'deb']);
});

it('an organization switch keeps the filter and drops the patch and the page', async () => {
  const view = await open(`patches/deb&${LOW}&patches.page=2`);
  await shows('win-low', 'deb');
  const kept = orgSwitchKeptHash();
  expect(kept).toBe(`patches&${LOW}`);
  view.unmount();
  await open(kept!);
  await shows('win-low', 'deb');
  expect(chip('severity')).toBeInTheDocument();
});
