import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { decodeListFilter, encodeListFilter, parseListHash } from '../shared/list/useListHashState';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

import ScriptList, { type Script } from './ScriptList';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const ORGS = [{ id: ORG_A, name: 'Alpha' }, { id: ORG_B, name: 'Beta' }];
const row = (id: string, over: Partial<Script> = {}): Script => ({
  id, name: `Script ${id}`, language: 'bash', category: 'maintenance', osTypes: ['linux'],
  createdAt: '2026-02-09T10:00:00.000Z', updatedAt: '2026-02-09T10:00:00.000Z', orgId: ORG_A, partnerId: null, ...over,
});
const LINUX = row('linux');
const BOTH = row('both', { osTypes: ['windows', 'linux'], origin: 'ai_proposal', category: 'security' });
const WINDOWS = row('windows', { osTypes: ['windows'], language: 'powershell' });
const ROWS = [LINUX, BOTH, WINDOWS];

const is = (field: string, value: unknown, operator = 'equals') => ({ field, operator, value }) as FilterCondition;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const open = (hash: string) => window.history.replaceState(null, '', `/scripts${hash}`);
const filterLink = (filter: FilterConditionGroup) => `#filters=${encodeListFilter(filter)}`;
const follow = (hash: string) => act(() => {
  open(hash);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const filterInUrl = () => parseListHash(window.location.hash).filter;
const shown = () => screen.queryAllByTestId(/^script-table-row-/).map((r) => r.getAttribute('data-testid')!.replace('script-table-row-', ''));
const press = (id: string) => fireEvent.click(screen.getByTestId(id));
const offered = () => {
  press('script-filter-add');
  return within(screen.getByTestId('script-filter-fields')).getAllByRole('button').map((b) => b.textContent);
};

beforeEach(() => {
  fetchMock.mockReset();
  open('');
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
});

describe('fields', () => {
  it('offers what the rows carry; the status is not among it', () => {
    render(<ScriptList scripts={ROWS} />);
    expect(offered()).toEqual(['Category', 'Language', 'OS', 'Origin', 'Last Run']);
  });

  it('offers Organization when rows of several, or partner-wide ones, are in the list, by name', () => {
    render(<ScriptList scripts={[LINUX, row('beta', { orgId: ORG_B }), row('all', { orgId: null, partnerId: 'p1' })]} organizations={ORGS} />);
    expect(offered()).toContain('Organization');
    press('script-filter-field-orgId');
    const editor = within(screen.getByTestId('script-filter-chip-orgId-editor'));
    const choices = editor.getAllByRole('checkbox').map((box) => box.closest('label')!.textContent);
    expect(choices.slice(1)).toEqual(['Alpha', 'Beta']);
    fireEvent.click(editor.getByLabelText('Beta'));
    press('script-filter-chip-orgId-apply');
    expect(shown()).toEqual(['beta']);
    expect(screen.getByTestId('script-filter-chip-orgId')).toHaveTextContent('Beta');
  });

  it.each([
    ['one organization and partner-wide scripts', [LINUX, row('all', { orgId: null, partnerId: 'p1' })], ['Partner-wide', 'Alpha']],
    ['partner-wide scripts alone', [row('all', { orgId: null, partnerId: 'p1' })], ['Partner-wide']],
  ])('offers Organization for %s', (_name, rows, labels) => {
    render(<ScriptList scripts={rows} organizations={ORGS} />);
    expect(offered()).toContain('Organization');
    press('script-filter-field-orgId');
    const boxes = within(screen.getByTestId('script-filter-chip-orgId-editor')).getAllByRole('checkbox');
    expect(boxes.map((box) => box.closest('label')!.textContent)).toEqual(labels);
  });

  it('says that an organization is not known by name instead of showing its id, until the names arrive', () => {
    open(filterLink(and(is('orgId', ORG_B))));
    const rows = [LINUX, row('beta', { orgId: ORG_B })];
    const { rerender } = render(<ScriptList scripts={rows} />);
    expect(screen.getByTestId('script-filter-chip-orgId')).toHaveTextContent('Unknown organization');
    expect(shown()).toEqual(['beta']);
    rerender(<ScriptList scripts={rows} organizations={ORGS} />);
    expect(screen.getByTestId('script-filter-chip-orgId')).toHaveTextContent('Beta');
  });

  it('shows a category as the column does, also one that no script has any more', () => {
    open(filterLink(and(is('category', ['maintenance', 'old_stuff'], 'in'))));
    render(<ScriptList scripts={ROWS} />);
    const chip = screen.getByTestId('script-filter-chip-category');
    expect(chip).toHaveTextContent('maintenance, old_stuff');
    fireEvent.click(chip);
    expect(within(screen.getByTestId('script-filter-chip-category-editor')).getByLabelText('old_stuff')).toBeChecked();
  });

  it('says that "not within the last" includes scripts that never ran', () => {
    open(filterLink(and(is('lastRunAt', { amount: 30, unit: 'days' }, 'notWithinLast'))));
    render(<ScriptList scripts={[LINUX, row('ran', { lastRunAt: new Date().toISOString() })]} />);
    expect(shown()).toEqual(['linux']);
    press('script-filter-chip-lastRunAt');
    expect(screen.getByTestId('script-filter-chip-lastRunAt-editor')).toHaveTextContent('Includes scripts that never ran');
  });

  it.each([
    ['notWithinLast', 'Last Run not within last 30 Days, or never'],
    ['withinLast', 'Last Run within last 30 Days'],
  ])('the chip of %s says whether scripts that never ran are included', (operator, text) => {
    open(filterLink(and(is('lastRunAt', { amount: 30, unit: 'days' }, operator))));
    render(<ScriptList scripts={ROWS} />);
    expect(screen.getByTestId('script-filter-chip-lastRunAt').textContent!.toLowerCase()).toBe(text.toLowerCase());
  });

  it('takes whole months only, and the editor says so', () => {
    open(filterLink(and(is('lastRunAt', { amount: 1, unit: 'months' }, 'withinLast'))));
    render(<ScriptList scripts={ROWS} />);
    press('script-filter-chip-lastRunAt');
    const editor = screen.getByTestId('script-filter-chip-lastRunAt-editor');
    expect(editor).toHaveTextContent('Months take whole numbers only');
    fireEvent.change(within(editor).getByRole('spinbutton'), { target: { value: '2.5' } });
    expect(editor.textContent!.split('Months take whole numbers only')).toHaveLength(2);
    expect(screen.getByTestId('script-filter-chip-lastRunAt-apply')).toBeDisabled();
    fireEvent.change(within(editor).getByRole('spinbutton'), { target: { value: '2' } });
    press('script-filter-chip-lastRunAt-apply');
    expect(filterInUrl()).toEqual(and(is('lastRunAt', { amount: 2, unit: 'months' }, 'withinLast')));
  });

  it.each([
    ['a click outside', () => fireEvent.mouseDown(document.body)],
    ['a press on the chip', () => press('script-filter-chip-lastRunAt')],
  ])('%s does not apply a part of a month either, for a field just added', (_name, leave) => {
    render(<ScriptList scripts={ROWS} />);
    press('script-filter-add');
    press('script-filter-field-lastRunAt');
    if (!screen.queryByTestId('script-filter-chip-lastRunAt-editor')) press('script-filter-chip-lastRunAt');
    const before = filterInUrl();
    const editor = within(screen.getByTestId('script-filter-chip-lastRunAt-editor'));
    fireEvent.change(editor.getByDisplayValue(/^days$/i), { target: { value: 'months' } });
    fireEvent.change(editor.getByRole('spinbutton'), { target: { value: '2.5' } });
    expect(screen.getByTestId('script-filter-chip-lastRunAt-apply')).toBeDisabled();
    leave();
    expect(filterInUrl()).toEqual(before);
    expect(screen.queryByTestId('script-state-unreadable')).toBeNull();
  });

  it('a link with a part of a month holds the list and gives the reason', () => {
    open(filterLink(and(is('lastRunAt', { amount: 1.5, unit: 'months' }, 'withinLast'))));
    render(<ScriptList scripts={ROWS} />);
    expect(screen.getByTestId('script-filter-reasons')).toHaveTextContent('Months take whole numbers only');
    expect(shown()).toEqual([]);
    press('script-filter-chip-lastRunAt');
    expect(screen.getByTestId('script-filter-chip-lastRunAt-apply')).toBeDisabled();
  });

  it.each(['category', 'osTypes', 'orgId', 'language', 'origin', 'lastRunAt'])('drawing the editor of %s changes nothing', (field) => {
    const value = field === 'lastRunAt' ? { amount: 7, unit: 'days' } : field === 'orgId' ? [ORG_A] : { category: ['maintenance'], osTypes: ['linux'], language: ['bash'], origin: ['human'] }[field];
    open(filterLink(and(is(field, value, field === 'lastRunAt' ? 'withinLast' : 'in'))));
    render(<ScriptList scripts={ROWS} organizations={ORGS} />);
    const before = filterInUrl();
    press(`script-filter-chip-${field}`);
    expect(screen.getByTestId(`script-filter-chip-${field}-editor`)).toBeInTheDocument();
    expect(filterInUrl()).toEqual(before);
  });
});

describe('a script runs on several systems', () => {
  it('two quick filters are two conditions, and each says whether it is on', () => {
    render(<ScriptList scripts={ROWS} />);
    press('script-filter-quick-windows');
    expect(shown()).toEqual(['both', 'windows']);
    press('script-filter-quick-linux');
    expect(shown()).toEqual(['both']);
    expect(screen.getByTestId('script-filter-quick-windows')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('script-filter-quick-linux')).toHaveAttribute('aria-pressed', 'true');
    press('script-filter-quick-windows');
    expect(shown()).toEqual(['linux', 'both']);
    expect(filterInUrl()).toEqual(and(is('osTypes', 'linux')));
  });
});

describe('a quick filter beside a chip with its one value', () => {
  it('is on, and a press takes the chip out instead of adding a second', () => {
    render(<ScriptList scripts={ROWS} />);
    press('script-filter-add');
    press('script-filter-field-osTypes');
    fireEvent.click(within(screen.getByTestId('script-filter-chip-osTypes-editor')).getByLabelText('Windows'));
    press('script-filter-chip-osTypes-apply');
    expect(filterInUrl()).toEqual(and(is('osTypes', ['windows'], 'in')));
    expect(shown()).toEqual(['both', 'windows']);
    expect(screen.getByTestId('script-filter-quick-windows')).toHaveAttribute('aria-pressed', 'true');
    press('script-filter-quick-windows');
    expect(filterInUrl()).toBeNull();
    expect(shown()).toEqual(['linux', 'both', 'windows']);
  });
});

describe('links', () => {
  it.each([
    ['#sq=windows', ['windows']],
    ['#category=security', ['both']],
    ['#lang=powershell', ['windows']],
    ['#os=windows', ['both', 'windows']],
    ['#origin=human', ['linux', 'windows']],
    ['#sq=script&category=maintenance&lang=bash&os=linux&origin=human', ['linux']],
  ])('%s opens its rows and is rewritten to the one form', (hash, expected) => {
    open(hash);
    render(<ScriptList scripts={ROWS} />);
    expect(shown()).toEqual(expected);
    expect(window.location.hash).not.toMatch(/[#&](sq|category|lang|os|origin)=/);
    expect(window.location.hash).toMatch(/[#&](filters|q)=/);
  });

  it('a condition the list cannot apply is named in the bar with the reason', () => {
    open(filterLink(and(is('status', 'draft'))));
    render(<ScriptList scripts={ROWS} />);
    expect(screen.getByTestId('script-filter')).toHaveTextContent('The scripts list cannot be filtered by this');
  });

  it('an old link followed on the open page replaces the filter; A, B, A', () => {
    render(<ScriptList scripts={ROWS} />);
    for (const [hash, rows] of [['#os=windows', ['both', 'windows']], ['#lang=bash', ['linux', 'both']], ['#os=windows', ['both', 'windows']]] as const) {
      follow(hash);
      expect(shown()).toEqual(rows);
      expect(window.location.hash).not.toContain(hash);
    }
  });

  it('a chosen filter survives a reload, with the sort', () => {
    const { unmount } = render(<ScriptList scripts={ROWS} />);
    press('script-table-sort-name');
    press('script-filter-quick-windows');
    unmount();
    render(<ScriptList scripts={ROWS} />);
    expect(shown()).toEqual(['both', 'windows']);
    expect(window.location.hash).toContain('sort=name.asc');
  });

  it.each(['#os=beos', '#filters=broken', filterLink(and(is('status', 'draft')))])('%s holds the list, says so, and stays in the link until Clear', async (hash) => {
    open(hash);
    render(<ScriptList scripts={ROWS} />);
    expect(shown()).toEqual([]);
    expect(await screen.findByTestId('script-state-unreadable')).toBeInTheDocument();
    expect(screen.queryByTestId('script-pager-range')).toBeNull();
    expect(screen.getByTestId('script-filter')).toBeInTheDocument();
    expect(decodeListFilter('broken')).toBeNull();
    fireEvent.click(screen.getByTestId('script-state-clear-filters'));
    expect(shown()).toEqual(['linux', 'both', 'windows']);
    expect(window.location.hash).not.toContain('filters=');
  });
});

describe('ticks and questions belong to the rows on screen', () => {
  it.each([
    ['the filter', () => press('script-filter-quick-windows')],
    ['the search', () => fireEvent.change(screen.getByTestId('script-search'), { target: { value: 'both' } })],
  ])('a change of %s unticks', (_name, change) => {
    render(<ScriptList scripts={ROWS} />);
    press('script-table-select-both');
    expect(screen.getByTestId('script-bulk')).toBeInTheDocument();
    change();
    expect(screen.getByTestId('script-table-select-both')).not.toBeChecked();
    expect(screen.queryByTestId('script-bulk')).toBeNull();
  });

  it('a sort keeps the ticks', () => {
    render(<ScriptList scripts={ROWS} />);
    press('script-table-select-both');
    press('script-table-sort-name');
    expect(screen.getByTestId('script-table-select-both')).toBeChecked();
  });

  it('another page keeps the ticks, and a filter goes back to page one', async () => {
    render(<ScriptList scripts={Array.from({ length: 60 }, (_, i) => row(`n${i}`, { osTypes: i < 55 ? ['linux'] : ['windows'] }))} />);
    const [first] = shown();
    press(`script-table-select-${first}`);
    press('script-pager-next');
    expect(shown()).not.toContain(first);
    press('script-pager-prev');
    expect(screen.getByTestId(`script-table-select-${first}`)).toBeChecked();
    press('script-pager-next');
    press('script-filter-quick-windows');
    expect(shown()).toHaveLength(5);
    expect(window.location.hash).not.toContain('page=');
  });

  it.each([
    ['bulkDelete', () => screen.queryByTestId('script-bulk-delete-dialog')],
    ['changeCategory', () => screen.queryByTestId('script-bulk-category-dialog')],
  ])('an open %s question goes when the list changes under it', async (action, dialog) => {
    render(<ScriptList scripts={ROWS} />);
    press('script-table-select-linux');
    press(`script-bulk-action-${action}`);
    await waitFor(() => expect(dialog()).toBeInTheDocument());
    follow('#os=windows');
    await waitFor(() => expect(dialog()).toBeNull());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a late answer to a bulk request', () => {
  it('leaves a question asked meanwhile about other rows open', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<ScriptList scripts={ROWS} />);
    press('script-table-select-linux');
    press('script-bulk-action-bulkDelete');
    const dialog = await screen.findByTestId('script-bulk-delete-dialog');
    expect(dialog).toBeInTheDocument();
    vi.useFakeTimers();
    press('script-bulk-delete-confirm');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    vi.useRealTimers();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    follow('#os=windows');
    await waitFor(() => expect(screen.queryByTestId('script-bulk-delete-dialog')).toBeNull());
    press('script-table-select-windows');
    press('script-bulk-action-changeCategory');
    await screen.findByTestId('script-bulk-category-dialog');
    await act(async () => answer(new Response(JSON.stringify({ batchId: 'b1', total: 1, succeeded: 1, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, items: [{ id: 'linux', status: 'succeeded' }] }))));
    expect(screen.getByTestId('script-bulk-category-dialog')).toBeInTheDocument();
  });
});

describe('nothing matches', () => {
  it('offers Clear for a search alone', async () => {
    render(<ScriptList scripts={ROWS} />);
    fireEvent.change(screen.getByTestId('script-search'), { target: { value: 'zzz' } });
    fireEvent.click(await screen.findByTestId('script-state-clear-filters'));
    expect(shown()).toEqual(['linux', 'both', 'windows']);
    expect(screen.getByTestId('script-search')).toHaveValue('');
  });
});

describe('the bar', () => {
  it('keeps typed text while permissions and the rows arrive', () => {
    useAuthStore.setState({ user: null } as never);
    const { rerender } = render(<ScriptList scripts={ROWS} />);
    const box = screen.getByTestId('script-search');
    fireEvent.change(box, { target: { value: 'script' } });
    act(() => useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never));
    rerender(<ScriptList scripts={[...ROWS, row('new')]} onRun={vi.fn()} />);
    expect(screen.getByTestId('script-search')).toBe(box);
    expect(box).toHaveValue('script');
    expect(shown()).toContain('new');
  });

  it('opens the library from a button beside the filters, and not from a filter', () => {
    const onOpenLibrary = vi.fn();
    render(<ScriptList scripts={ROWS} onOpenLibrary={onOpenLibrary} />);
    press('script-open-library');
    expect(onOpenLibrary).toHaveBeenCalledOnce();
    expect(shown()).toHaveLength(3);
    press('script-filter-add');
    press('script-filter-field-origin');
    press('script-filter-chip-origin');
    const choices = within(screen.getByTestId('value-enum-select')).getAllByRole('option').map((o) => o.textContent);
    expect(choices).toEqual(['Human', 'AI proposal', 'Imported']);
  });
});
