import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';
import { FilterBar } from './FilterBar';
import { CLOSED, FIELDS, Host, IMPORTED, OPEN, PRINTER, and, newSeen, or } from './testHost';
import type { FilterBarProps, FilterBarState, FilterSupports, QuickFilter } from './types';

const CHIPS: QuickFilter[] = [
  { id: 'open', label: 'Open', count: 0, condition: OPEN },
  { id: 'closed', label: 'Closed', count: 1200, condition: CLOSED },
  { id: 'imported', label: 'Imported', condition: IMPORTED },
];

function show(props: Partial<FilterBarProps> = {}, initial: Partial<FilterBarState> = {}) {
  const seen = newSeen();
  render(<Host seen={seen} initial={initial} quickFilters={CHIPS} {...props} />);
  return seen;
}
const get = (id: string) => screen.getByTestId(`bar-${id}`);
const query = (id: string) => screen.queryByTestId(`bar-${id}`);
const follows = (a: HTMLElement, b: HTMLElement) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

function narrowWindow() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width'),
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('FilterBar: the row', () => {
  it('draws search, quick chips, Add filter, Groups, Advanced in that order', () => {
    show({ groups: { menu: () => <button data-testid="groups">Groups</button> }, end: <span data-testid="end" /> });
    expect(get('search').closest('.print\\:hidden')).not.toBeNull();
    const order = [get('search'), get('quick'), get('add'), screen.getByTestId('groups'), get('advanced'), screen.getByTestId('end')];
    for (let i = 1; i < order.length; i++) expect(follows(order[i - 1]!, order[i]!)).toBe(true);
    expect(screen.getByRole('group', { name: 'Quick filters' })).toBe(get('quick'));
  });

  it('leaves out what the page does not offer', () => {
    show({ search: false, advanced: false, quickFilters: undefined });
    for (const id of ['search', 'quick', 'advanced', 'active', 'filters']) expect(query(id)).toBeNull();
  });

  it('the preset chip is first in the active row', () => {
    show({ presetChip: { label: 'My queue' } }, { filter: and(PRINTER) });
    const row = get('active');
    expect(row.firstElementChild).toBe(get('preset'));
    expect(within(get('preset')).queryByRole('button')).toBeNull();
    expect(follows(get('preset'), get('chip-subject'))).toBe(true);
  });

  it('a preset the page lets go of has a named remove button in place of the lock', () => {
    const onRemove = vi.fn();
    show({ presetChip: { label: 'Missing: Edge 131', onRemove } }, { filter: and(PRINTER) });
    expect(get('active').firstElementChild).toBe(get('preset'));
    fireEvent.click(within(get('preset')).getByRole('button', { name: /Missing: Edge 131/ }));
    // The chip goes with its button: the focus must not go with them.
    expect(get('add')).toHaveFocus();
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('offers Clear for a preset alone only when the page clears it too', () => {
    show({ presetChip: { label: 'Missing: Edge 131', onRemove: vi.fn() } });
    expect(screen.queryByTestId('bar-clear')).toBeNull();
    cleanup();
    show({ presetChip: { label: 'Held', onRemove: vi.fn(), clearedWithFilters: true } });
    fireEvent.click(get('clear'));
    expect(get('add')).toHaveFocus();
  });

  it('leaves the focus where the page puts it when its preset goes', () => {
    const onRemove = () => get('search').focus();
    show({ presetChip: { label: 'Missing: Edge 131', onRemove } }, { filter: and(PRINTER) });
    fireEvent.click(within(get('preset')).getByRole('button'));
    expect(get('search')).toHaveFocus();
  });

  it('hands the group menu the filter as it is and tells it of an unreadable link', () => {
    const menu = vi.fn((_props: unknown) => null);
    show({ groups: { menu, ruleBlockedReason: 'Not here' } }, { unreadable: true });
    expect(menu.mock.lastCall![0]).toMatchObject({ value: null, unreadable: true, ruleBlockedReason: 'Not here' });
  });

  it('says that the link cannot be read, and Clear lets it go', async () => {
    show({}, { unreadable: true });
    expect(get('unreadable')).toHaveTextContent('Filter cannot be read');
    await userEvent.click(get('clear'));
    expect(query('unreadable')).toBeNull();
  });
});

describe('FilterBar: a field that a row can have several times', () => {
  it('a second choice is a condition of its own', async () => {
    const groupId: FilterFieldDefinition = {
      key: 'groupId', label: 'Group', category: 'device', categoryLabel: 'Device', type: 'enum', operators: ['equals', 'in'],
      enumValues: ['a', 'b'], enumLabels: { a: 'Alpha', b: 'Beta' },
    };
    const [alpha, beta] = (['a', 'b'] as const).map((value) => ({ field: 'groupId', operator: 'equals' as const, value }));
    const seen = show({ fields: [groupId], quickFilters: [] }, { filter: and(beta!) });
    await userEvent.click(get('add'));
    await userEvent.click(get('field-groupId'));
    expect(seen.filter).toEqual(and(beta!, alpha!));
  });
});

describe('FilterBar: quick chips', () => {
  it('a quick chip is a toggle with aria-pressed', async () => {
    const seen = show();
    expect(get('quick-open')).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(get('quick-open'));
    expect(get('quick-open')).toHaveAttribute('aria-pressed', 'true');
    expect(seen.filter).toEqual(and(OPEN));
    // One choice per field: the other value takes its place.
    await userEvent.click(get('quick-closed'));
    expect(seen.filter).toEqual(and(CLOSED));
    await userEvent.click(get('quick-imported'));
    expect(seen.filter).toEqual(and(CLOSED, IMPORTED));
    await userEvent.click(get('quick-closed'));
    await userEvent.click(get('quick-imported'));
    expect(seen.filter).toBeNull();
  });

  it('draws a chip whose count is 0', () => {
    show();
    expect(get('quick-open')).toHaveTextContent('Open (0)');
    expect(get('quick-closed')).toHaveTextContent('Closed (1,200)');
    expect(get('quick-imported')).toHaveTextContent(/^Imported$/);
  });

  it('sets and clears what a chip requires with it, and turns off the chips it excludes', async () => {
    const chips: QuickFilter[] = [
      { id: 'stale', label: 'Stale', condition: OPEN, requires: [IMPORTED] },
      { id: 'closed', label: 'Closed', condition: CLOSED },
      { id: 'printer', label: 'Printer', condition: PRINTER, excludes: ['stale'] },
    ];
    const seen = show({ quickFilters: chips });
    await userEvent.click(get('quick-stale'));
    expect(seen.filter).toEqual(and(OPEN, IMPORTED));
    // Replacing the chip's own condition takes what it required too.
    await userEvent.click(get('quick-closed'));
    expect(seen.filter).toEqual(and(CLOSED));
    await userEvent.click(get('quick-stale'));
    await userEvent.click(get('quick-printer'));
    expect(seen.filter).toEqual(and(PRINTER));
  });

  it('narrows an OR filter instead of rewriting it', async () => {
    const either = or(PRINTER, IMPORTED);
    const seen = show({}, { filter: either });
    // Imported is one way to match, not something every row meets.
    expect(get('quick-imported')).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(get('quick-open'));
    expect(seen.filter).toEqual(and(either, OPEN));
  });

  it('a chip that asks for one of a list of values keeps its operator and turns off again', async () => {
    const only: QuickFilter = { id: 'one', label: 'One', condition: { field: 'stage', operator: 'in', value: ['open'] } };
    const seen = show({ quickFilters: [only] });
    await userEvent.click(get('quick-one'));
    expect(seen.filter).toEqual(and(only.condition));
    expect(get('quick-one')).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(get('quick-one'));
    expect(seen.filter).toBeNull();
  });

  it('offers no chip on a hidden field', () => {
    show({ hiddenFields: ['stage'] });
    expect(query('quick-open')).toBeNull();
    expect(get('quick-imported')).toBeInTheDocument();
  });
});

describe('FilterBar: search', () => {
  it('search waits 300 ms and names its scope', () => {
    vi.useFakeTimers();
    const seen = show();
    const box = screen.getByRole('textbox', { name: 'Search tickets by subject' });
    expect(box).toHaveAttribute('placeholder', 'Search tickets by subject');
    fireEvent.change(box, { target: { value: 'pri' } });
    act(() => vi.advanceTimersByTime(200));
    fireEvent.change(box, { target: { value: 'print' } });
    act(() => vi.advanceTimersByTime(299));
    expect(seen.searches).toEqual([]);
    act(() => vi.advanceTimersByTime(1));
    expect(seen.searches).toEqual(['print']);
  });

  it('Escape clears a non-empty search', () => {
    vi.useFakeTimers();
    const outer = vi.fn();
    const seen = newSeen();
    render(
      <div onKeyDown={outer}>
        <Host seen={seen} initial={{ search: 'print' }} />
      </div>,
    );
    fireEvent.change(get('search'), { target: { value: 'printer' } });
    fireEvent.keyDown(get('search'), { key: 'Escape' });
    expect(seen.searches).toEqual(['']);
    expect(get('search')).toHaveValue('');
    expect(outer).not.toHaveBeenCalled();
    // The text that was waiting never arrives.
    act(() => vi.advanceTimersByTime(1000));
    expect(seen.searches).toEqual(['']);
    // Empty: Escape is left to whatever is around the bar.
    fireEvent.keyDown(get('search'), { key: 'Escape' });
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it.each(['a', ''])('Clear drops a search still waiting (applied: "%s")', (applied) => {
    vi.useFakeTimers();
    const seen = show({}, { filter: and(PRINTER), search: applied });
    fireEvent.change(get('search'), { target: { value: 'ab' } });
    fireEvent.click(get('clear'));
    expect(get('search')).toHaveValue('');
    act(() => vi.advanceTimersByTime(1000));
    expect(seen).toMatchObject({ filter: null, search: '', searches: [] });
  });
});

describe('FilterBar: Add filter', () => {
  it('lists the fields it was given by category, finds them, and offers no hidden one', async () => {
    show({ hiddenFields: ['imported'], deviceFields: [{ ...FIELDS[0]!, key: 'device.name', label: 'Device name', category: 'device', categoryLabel: 'Device' }] });
    await userEvent.click(get('add'));
    const list = get('fields');
    expect(within(list).getAllByRole('region').map((el) => el.getAttribute('aria-label'))).toEqual(['Ticket', 'People', 'Device']);
    expect(query('field-imported')).toBeNull();
    // No device catalog of its own.
    expect(query('field-hostname')).toBeNull();
    await userEvent.type(get('fields-search'), 'requ');
    expect(within(list).getAllByRole('listitem').map((el) => el.textContent)).toEqual(['Requester']);
  });

  it('a text field waits for its value; one that starts with a value applies at once', async () => {
    const seen = show();
    await userEvent.click(get('add'));
    await userEvent.click(get('field-subject'));
    expect(seen.filter).toBeNull();
    await userEvent.type(within(get('chip-subject-editor')).getByRole('textbox'), 'ink');
    await userEvent.click(get('chip-subject-apply'));
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'ink' }));
    expect(get('chip-subject')).toHaveFocus();
    await userEvent.click(get('add'));
    await userEvent.click(get('field-imported'));
    expect(seen.filter?.conditions).toHaveLength(2);
  });

  it('a new field left without a value is dropped', async () => {
    const seen = show();
    await userEvent.click(get('add'));
    await userEvent.click(get('field-subject'));
    await userEvent.click(document.body);
    expect(seen.filter).toBeNull();
    expect(query('active')).toBeNull();
  });

  it('adds a field that only takes a list with that operator', async () => {
    const stage = { ...FIELDS[1]!, operators: ['in' as const] };
    const supports: FilterSupports = (g) =>
      g.conditions.every((c) => c.operator === 'in') ? { ok: true } : { ok: false, unsupported: [{ path: [0], reason: 'List only' }] };
    const seen = show({ fields: [stage], supports, quickFilters: undefined });
    await userEvent.click(get('add'));
    await userEvent.click(get('field-stage'));
    if (query('chip-stage-editor')) {
      await userEvent.click(within(get('chip-stage-editor')).getAllByRole('checkbox')[0]!);
      await userEvent.click(get('chip-stage-apply'));
    }
    expect(seen.filter).toEqual(and({ field: 'stage', operator: 'in', value: ['open'] }));
  });

  it('draws the page footer under the value, for that field', async () => {
    show({ valueFooter: (field) => `about ${field.key}` }, { filter: and(PRINTER) });
    await userEvent.click(get('chip-subject'));
    expect(get('chip-subject-editor')).toHaveTextContent('about subject');
  });
});

describe('FilterBar: what the page can send', () => {
  /** One stage, no other operator on it, and never a requester. */
  const supports: FilterSupports = (group) => {
    const unsupported = group.conditions.flatMap((c, i) => {
      if ('conditions' in c) return [{ path: [i], reason: 'No groups here' }];
      if (c.field === 'requester') return [{ path: [i], reason: 'No requester here' }];
      if (c.field !== 'stage') return [];
      const many = Array.isArray(c.value) && c.value.length > 1;
      return c.operator === 'notEquals' || many ? [{ path: [i], reason: 'One stage only' }] : [];
    });
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };

  it('does not offer a field, operator or second value supports refuses', async () => {
    const seen = show({ supports }, { filter: and({ field: 'stage', operator: 'in', value: ['open'] }) });
    await userEvent.click(get('add'));
    expect(query('field-requester')).toBeNull();
    expect(get('field-subject')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');

    await userEvent.click(get('chip-stage'));
    const editor = within(get('chip-stage-editor'));
    expect(editor.getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual(['equals', 'in']);
    expect(editor.getAllByRole('checkbox')).toHaveLength(1);
    // With the first value taken away, either may be chosen.
    await userEvent.click(editor.getByRole('checkbox'));
    expect(editor.getAllByRole('checkbox')).toHaveLength(2);
    expect(seen.filter).toEqual(and({ field: 'stage', operator: 'in', value: ['open'] }));
  });

  it('judges the whole group, not one condition', async () => {
    // Imported and a subject are each fine alone, not together.
    const either: FilterSupports = (group) => {
      const keys = group.conditions.map((c) => ('field' in c ? c.field : ''));
      return keys.includes('imported') && keys.includes('subject')
        ? { ok: false, unsupported: [{ path: [], reason: 'Not together' }] }
        : { ok: true };
    };
    const seen = show({ supports: either });
    await userEvent.click(get('add'));
    expect(get('field-subject')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(get('quick-imported'));
    expect(seen.filter).toEqual(and(IMPORTED));
    await userEvent.click(get('add'));
    expect(query('field-subject')).toBeNull();
    expect(get('field-stage')).toBeInTheDocument();
  });

  it('a filter refused already still offers what adds no refusal', async () => {
    show({ supports }, { filter: and({ field: 'requester', operator: 'contains', value: 'x' }) });
    await userEvent.click(get('add'));
    expect(get('field-subject')).toBeInTheDocument();
    expect(query('field-requester')).toBeNull();
  });
});

describe('FilterBar: Advanced', () => {
  it('shows the whole filter, keeps a half-built row to itself, and starts from a field of the list', async () => {
    const seen = show({ quickFilters: undefined }, { filter: or(PRINTER, IMPORTED) });
    await userEvent.click(get('advanced'));
    const panel = within(get('advanced-panel'));
    await userEvent.click(panel.getByRole('button', { name: 'Condition' }));
    expect(panel.getAllByRole('button', { name: 'Subject' })).toHaveLength(2);
    expect(seen.filter).toEqual(or(PRINTER, IMPORTED));
    await userEvent.type(panel.getAllByRole('textbox')[1]!, 'x');
    expect(seen.filter).toEqual(or(PRINTER, IMPORTED, { ...PRINTER, value: 'x' }));
  });

  it('an applied edit keeps the row being typed in and another one still without a value', async () => {
    const seen = show({ quickFilters: undefined }, { filter: and(PRINTER) });
    await userEvent.click(get('advanced'));
    const panel = within(get('advanced-panel'));
    await userEvent.click(panel.getByRole('button', { name: 'Condition' }));
    const first = panel.getAllByRole('textbox')[0]!;
    await userEvent.type(first, 's 2');
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers 2' }));
    expect(first).toHaveFocus();
    expect(panel.getAllByRole('textbox')).toHaveLength(2);
  });

  it('two choices on a field are still either of them beside a row on it without a value', async () => {
    const OWNER = { key: 'owner', label: 'Owner', category: 'people', categoryLabel: 'People', type: 'string', operators: ['equals', 'in'] } as FilterFieldDefinition;
    const ann = { field: 'owner', operator: 'equals', value: 'ann' } as const;
    const seen = show({ fields: [OWNER], quickFilters: undefined }, { filter: and(ann) });
    await userEvent.click(get('advanced'));
    const panel = within(get('advanced-panel'));
    await userEvent.click(panel.getByRole('button', { name: 'Condition' }));
    await userEvent.click(panel.getByRole('button', { name: 'Condition' }));
    await userEvent.type(panel.getAllByRole('textbox')[1]!, 'bob');
    expect(seen.filter).toEqual(and({ field: 'owner', operator: 'in', value: ['ann', 'bob'] }));
    expect(panel.getAllByRole('textbox')).toHaveLength(3);
    // Without it the rows say what the list shows: one row, either of the two.
    await userEvent.click(panel.getAllByTitle('Remove condition')[2]!);
    expect(seen.filter).toEqual(and({ field: 'owner', operator: 'in', value: ['ann', 'bob'] }));
    expect(panel.getAllByTitle('Remove condition')).toHaveLength(1);
  });

  it('follows a change made elsewhere', async () => {
    show({}, { filter: and(PRINTER) });
    await userEvent.click(get('advanced'));
    await userEvent.click(get('chip-subject-remove'));
    expect(within(get('advanced-panel')).getByRole('textbox')).toHaveValue('');
  });

  it('two stages under AND become one choice of either', async () => {
    const seen = show({}, { filter: and(CLOSED) });
    await userEvent.click(get('advanced'));
    const panel = within(get('advanced-panel'));
    await userEvent.click(panel.getByRole('button', { name: 'Condition' }));
    await userEvent.click(panel.getByRole('button', { name: 'Subject' }));
    await userEvent.click(within(screen.getAllByText('Ticket')[0]!.parentElement!).getByText('Stage'));
    // The new row starts at the first stage; closed AND open would match nothing.
    expect(seen.filter).toEqual(and({ field: 'stage', operator: 'in', value: ['closed', 'open'] }));
    expect(panel.getAllByRole('button', { name: 'Stage' })).toHaveLength(1);
  });
});

describe('FilterBar: a row in Advanced the page refuses', () => {
  const short: FilterSupports = (group) => {
    const unsupported = group.conditions.flatMap((c, i) => ('field' in c && String(c.value).length > 8 ? [{ path: [i], reason: 'Eight letters at most' }] : []));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };

  it('stays with the person, who reads why, until its value is valid', async () => {
    const seen = show({ supports: short, quickFilters: undefined }, { filter: and(PRINTER) });
    await userEvent.click(get('advanced'));
    const panel = within(get('advanced-panel'));
    const input = panel.getByRole('textbox');
    expect(query('advanced-panel-held')).toBeNull();
    await userEvent.type(input, 's 2');
    // The list keeps the last filter that could be sent.
    expect(input).toHaveValue('printers 2');
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers' }));
    expect(get('advanced-panel-held')).toHaveTextContent('Not applied yet: Eight letters at most');
    await userEvent.type(input, '{Backspace}{Backspace}');
    expect(query('advanced-panel-held')).toBeNull();
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers' }));
  });

  it('waits also when another refused row is put right', async () => {
    const seen = show({ supports: short, quickFilters: undefined }, { filter: and({ ...PRINTER, value: 'from a link' }, { ...PRINTER, value: 'scanner' }) });
    await userEvent.click(get('advanced'));
    const [first, second] = within(get('advanced-panel')).getAllByRole('textbox');
    await userEvent.type(second!, 's at all');
    expect(get('advanced-panel-held')).toBeInTheDocument();
    await userEvent.type(first!, '{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(first).toHaveValue('from a ');
    expect(get('advanced-panel-held')).toBeInTheDocument();
    expect(JSON.stringify(seen.filter)).not.toContain('scanners at');
  });

  it('that came with a link can still be edited beside it', async () => {
    const seen = show({ supports: short, quickFilters: undefined }, { filter: and({ ...PRINTER, value: 'a value from a link' }, IMPORTED) });
    await userEvent.click(get('advanced'));
    expect(query('advanced-panel-held')).toBeNull();
    await userEvent.click(within(get('advanced-panel')).getAllByTitle('Remove condition')[1]!);
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'a value from a link' }));
  });
});

describe('FilterBar: the search box', () => {
  it.each([undefined, []])('grows with the bar up to a limit, before the quick filters give way', (quickFilters) => {
    show({ quickFilters });
    // jsdom has no layout: the base width is kept, and the free space goes to the box first.
    expect(get('search').parentElement).toHaveClass('sm:w-44', 'xl:w-56', 'sm:grow', 'sm:max-w-96', 'shrink-0');
  });
});

describe('FilterBar: keyboard and announcements', () => {
  it('Escape closes the popover and returns focus', async () => {
    const outer = vi.fn();
    const seen = newSeen();
    render(
      <div onKeyDown={(e) => e.key === 'Escape' && outer()}>
        <Host seen={seen} initial={{ filter: and(PRINTER) }} />
      </div>,
    );
    await userEvent.click(get('add'));
    expect(get('fields-search')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(query('fields')).toBeNull();
    expect(get('add')).toHaveFocus();

    await userEvent.click(get('chip-subject'));
    await userEvent.type(within(get('chip-subject-editor')).getByRole('textbox'), 's');
    await userEvent.keyboard('{Escape}');
    expect(query('chip-subject-editor')).toBeNull();
    expect(get('chip-subject')).toHaveFocus();
    // Escape leaves the condition as it was.
    expect(seen.filter).toEqual(and(PRINTER));

    // A field just added: Escape drops it.
    await userEvent.click(get('add'));
    await userEvent.click(get('field-requester'));
    await userEvent.keyboard('{Escape}');
    expect(query('chip-requester')).toBeNull();
    expect(get('add')).toHaveFocus();
    expect(outer).not.toHaveBeenCalled();
  });

  it('announces added, removed and cleared in a polite region', async () => {
    show();
    const live = get('live');
    expect(live).toHaveAttribute('aria-live', 'polite');
    await userEvent.click(get('quick-open'));
    expect(live).toHaveTextContent('Filter added: Stage is Open');
    await userEvent.click(get('chip-stage-remove'));
    expect(live).toHaveTextContent('Filter removed');
    await userEvent.click(get('quick-open'));
    const first = live.firstElementChild;
    await userEvent.click(get('quick-closed'));
    // Each message is a new node, so the same words are read again.
    expect(live.firstElementChild).not.toBe(first);
    await userEvent.click(get('clear'));
    expect(live).toHaveTextContent('Filters cleared');
    expect(get('add')).toHaveFocus();
  });

  it('adds no global shortcut', async () => {
    const seen = show({}, { filter: and(PRINTER) });
    const before = document.activeElement;
    for (const init of [{ key: '/' }, { key: '?' }, { key: 's', ctrlKey: true }, { key: 'k', metaKey: true }, { key: 'Escape' }]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(document.activeElement).toBe(before);
    expect(seen.filter).toEqual(and(PRINTER));
  });

  it('below sm one Filters button opens the same controls in a Drawer', async () => {
    narrowWindow();
    const seen = show(
      { groups: { menu: ({ onApply }) => <button data-testid="groups" onClick={() => onApply(and(IMPORTED))}>Groups</button> } },
      { filter: and(PRINTER) },
    );
    expect(get('search')).toBeInTheDocument();
    expect(get('quick')).toBeInTheDocument();
    expect(get('chip-subject')).toBeInTheDocument();
    for (const id of ['add', 'advanced']) expect(query(id)).toBeNull();
    expect(screen.queryByTestId('groups')).toBeNull();
    expect(get('filters')).toHaveTextContent('Filters (1 active)');

    await userEvent.click(get('filters'));
    const drawer = screen.getByRole('dialog', { name: 'Filters' });
    for (const el of [get('add'), get('advanced'), screen.getByTestId('groups')]) expect(drawer).toContainElement(el);
    await userEvent.click(get('advanced'));
    expect(drawer).toContainElement(get('advanced-panel'));
    // A field chosen here closes the drawer, and its editor opens in the bar.
    await userEvent.click(get('add'));
    await userEvent.click(get('field-requester'));
    expect(query('drawer')).toBeNull();
    const value = within(get('chip-requester-editor')).getByRole('textbox');
    await userEvent.type(value, 'ann');
    await userEvent.keyboard('{Escape}');
    expect(get('filters')).toHaveFocus();
    expect(seen.filter).toEqual(and(PRINTER));
  });

  it("below sm it folds the page's own controls into the drawer, when the page says so", async () => {
    narrowWindow();
    show({ end: <button>Sort</button>, foldEnd: { on: 1 } }, { filter: and(PRINTER) });
    // What is on in there is counted with the filters: nothing else says so while the drawer is closed.
    expect(get('filters')).toHaveTextContent('Filters (2 active)');
    expect(screen.queryByRole('button', { name: 'Sort' })).toBeNull();
    await userEvent.click(get('filters'));
    expect(screen.getByRole('dialog', { name: 'Filters' })).toContainElement(screen.getByRole('button', { name: 'Sort' }));
  });

  it("keeps the page's own controls in the bar in a wide window, without a drawer to open, and without `foldEnd`", () => {
    const { unmount } = render(<Host seen={newSeen()} end={<button>Sort</button>} foldEnd={{ on: 0 }} />);
    expect(screen.getByRole('button', { name: 'Sort' })).toBeInTheDocument();
    unmount();
    narrowWindow();
    const none = render(<Host seen={newSeen()} fields={[]} end={<button>Sort</button>} foldEnd={{ on: 0 }} />);
    expect(screen.getByRole('button', { name: 'Sort' })).toBeInTheDocument();
    none.unmount();
    show({ end: <button>Sort</button> });
    expect(screen.getByRole('button', { name: 'Sort' })).toBeInTheDocument();
  });
});

describe('FilterBar: the keyboard after Add filter', () => {
  const add = async (user: ReturnType<typeof userEvent.setup>, field: string) => {
    get('add').focus();
    await user.keyboard('{Enter}');
    await user.keyboard(field);
    get(`field-${field.toLowerCase()}`).focus();
    await user.keyboard('{Enter}');
  };

  it('a filter that applies at once hands the focus to its chip', async () => {
    const user = userEvent.setup();
    const seen = show();
    await add(user, 'Imported');
    expect(seen.filter).toEqual(and(IMPORTED));
    expect(get('chip-imported')).toHaveFocus();
    await add(user, 'Stage');
    expect(get('chip-stage')).toHaveFocus();
  });

  it('goes to the new filter, not to an older one on the same field', async () => {
    const user = userEvent.setup();
    const seen = show({}, { filter: and({ field: 'stage', operator: 'notEquals', value: 'closed' }) });
    await add(user, 'Stage');
    expect(seen.filter?.conditions).toHaveLength(2);
    expect(screen.getAllByTestId('bar-chip-stage')[1]).toHaveFocus();
  });

  it('and so it does from the drawer of a narrow window', async () => {
    narrowWindow();
    const user = userEvent.setup();
    show();
    await user.click(get('filters'));
    await add(user, 'Imported');
    expect(get('chip-imported')).toHaveFocus();
  });

  it('goes back to Add filter when the page keeps the filter as it was', async () => {
    const user = userEvent.setup();
    const state: FilterBarState = {
      filter: null, setFilter: () => {}, search: '', setSearch: () => {}, clearFilters: () => {}, unreadable: false,
    };
    render(<FilterBar fields={FIELDS} testId="bar" state={state} />);
    await add(user, 'Imported');
    expect(get('add')).toHaveFocus();
  });
});

describe('FilterBar: quick chips that do not all fit', () => {
  // Chips of 150 px with 6 px between them, in a strip that shows 320 px.
  function strip(chipWidth: number, shown = 320) {
    const state = { scrollLeft: 0, pressed: false };
    const chipAt = (el: Element) => (el.parentElement?.getAttribute('role') === 'group' ? [...el.parentElement.children].indexOf(el) : -1);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (!this.isConnected) return { left: 0, right: 0 } as DOMRect;
      const at = chipAt(this);
      const left = at < 0 ? 0 : at * (chipWidth + 6) - state.scrollLeft;
      return { left, right: left + (at < 0 ? shown : chipWidth) } as DOMRect;
    });
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(shown);
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(CHIPS.length * (chipWidth + 6) - 6);
    vi.spyOn(Element.prototype, 'scrollLeft', 'get').mockImplementation(() => state.scrollLeft);
    vi.spyOn(Element.prototype, 'scrollLeft', 'set').mockImplementation((to) => { state.scrollLeft = Math.max(0, to); });
    // jsdom does not tell a focus by the keyboard from one by a press.
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':focus-visible' ? this === document.activeElement && !state.pressed : matches.call(this, selector);
    });
    const scrollBy = vi.fn(({ left }: { left: number }) => { state.scrollLeft += left; });
    Object.defineProperty(Element.prototype, 'scrollBy', { configurable: true, value: scrollBy });
    return state;
  }
  afterEach(() => {
    vi.restoreAllMocks();
    delete (Element.prototype as { scrollBy?: unknown }).scrollBy;
  });
  const box = (index: number) => get('quick').children[index]!.getBoundingClientRect();

  it('a press on a scroll button brings the next chip beside the buttons, not under one', async () => {
    const state = strip(150);
    show();
    await userEvent.click(get('quick-right'));
    // The second chip reached under the right button, so it comes to stand beside the left one.
    expect(box(1).left).toBe(40);
    expect(box(1).right).toBeLessThanOrEqual(320 - 40);
    fireEvent.scroll(get('quick'));
    await userEvent.click(get('quick-left'));
    expect(box(0).right).toBe(320 - 40);
    expect(state.scrollLeft).toBeLessThan(150);
  });

  // A browser does not scroll for a focus on a chip that is half in view.
  it('the keyboard and a press bring a chip that is half in view clear of the buttons', async () => {
    const state = strip(150);
    show();
    get('quick-open').focus();
    await userEvent.tab();
    expect(get('quick-closed')).toHaveFocus();
    expect(box(1).right).toBe(320 - 40);
    await userEvent.tab({ shift: true });
    expect(state.scrollLeft).toBe(0);
    state.pressed = true;
    // While the finger is down the chip stays under it.
    fireEvent.mouseDown(get('quick-closed'));
    get('quick-closed').focus();
    expect(state.scrollLeft).toBe(0);
    await userEvent.click(get('quick-closed'));
    expect(get('quick-closed')).toHaveAttribute('aria-pressed', 'true');
    // A second click still meets the same chip. Then the strip moves.
    expect(state.scrollLeft).toBe(0);
    await waitFor(() => expect(box(1).right).toBe(320 - 40));
  });

  it('a second press on a scroll button, while the strip still moves, goes one further', () => {
    const state = strip(150);
    show();
    const moves: number[] = [];
    // The strip has not moved yet when the second press comes.
    Object.defineProperty(Element.prototype, 'scrollBy', { configurable: true, value: ({ left }: { left: number }) => moves.push(left) });
    fireEvent.click(get('quick-right'));
    fireEvent.click(get('quick-right'));
    expect(state.scrollLeft).toBe(0);
    expect(moves[0]).toBe(116);
    expect(moves[1]).toBeGreaterThan(116);
  });

  it('a chip with no room between the fades stands in the middle', async () => {
    strip(270);
    show();
    get('quick-open').focus();
    await userEvent.tab();
    expect(box(1).left).toBe(25);
    expect(box(1).right).toBe(320 - 25);
  });

  it('goes on past a chip that is wider than the strip', async () => {
    const state = strip(400);
    show();
    await userEvent.click(get('quick-right'));
    expect(state.scrollLeft).toBe(256);
    fireEvent.scroll(get('quick'));
    await userEvent.click(get('quick-right'));
    const before = state.scrollLeft;
    expect(box(1).left).toBe(40);
    await userEvent.click(get('quick-right'));
    expect(state.scrollLeft).toBeGreaterThan(before);
  });

  it('asks for the width of all chips, and for 320 px at most, before what follows takes its own line', () => {
    strip(40);
    show();
    const asked = () => get('quick').closest<HTMLElement>('[style*="--chips"]')!.style.getPropertyValue('--chips');
    expect(asked()).toBe(`${CHIPS.length * 46 - 6 + 9}px`);
    cleanup();
    strip(150);
    show();
    expect(asked()).toBe('329px');
  });

  // Discovery jobs: the chips are the statuses that the typed text still finds.
  // 222 px, and 9 px for the line before them.
  it('keeps the room it asked for while chips go and come back, also with none left', () => {
    strip(70);
    const bar = (chips: QuickFilter[]) => <Host seen={newSeen()} initial={{}} quickFilters={chips} />;
    const room = (id: string) => {
      const { style } = get(id).closest<HTMLElement>('[style*="--chips"]')!;
      return [style.getPropertyValue('--chips'), style.getPropertyValue('--all-chips')];
    };
    const { rerender } = render(bar(CHIPS));
    expect(room('quick')).toEqual(['231px', '231px']);
    rerender(bar(CHIPS.slice(0, 1)));
    expect(room('quick')).toEqual(['231px', '231px']);
    rerender(bar([]));
    expect(room('quick-room')).toEqual(['231px', '231px']);
    rerender(bar(CHIPS.slice(0, 2)));
    expect(room('quick')).toEqual(['231px', '231px']);
  });

  it('holds no room for chips that were never there', () => {
    show({ quickFilters: [] });
    expect(query('quick-room')).toBeNull();
  });

  // A ticket opened by its address has the queue behind it, hidden.
  it('measures its chips when it is shown and when the window changes, and its own width changes nothing', () => {
    const observers: { run: () => void; seen: Element[] }[] = [];
    vi.stubGlobal('ResizeObserver', class {
      seen: Element[] = [];
      constructor(run: () => void) { observers.push({ run, seen: this.seen }); }
      observe(el: Element) { this.seen.push(el); }
      disconnect() {}
    });
    const resized = () => act(() => observers.filter(({ seen }) => seen.includes(get('quick'))).forEach(({ run }) => run()));
    const all = () => get('quick').closest<HTMLElement>('[style*="--chips"]')!.style.getPropertyValue('--all-chips');
    strip(0, 0);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 0 } as DOMRect);
    show();
    expect(all()).toBe('none');
    strip(150);
    resized();
    expect(all()).toBe('471px');
    // The strip gets the width it was given, and says so: the answer is the same, so nothing goes round.
    strip(150, 462);
    resized();
    expect(all()).toBe('471px');
    // A zoom of the browser.
    strip(160, 462);
    fireEvent(window, new Event('resize'));
    expect(all()).toBe('501px');
    // Hidden again, it keeps what it knows.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 0 } as DOMRect);
    resized();
    expect(all()).toBe('501px');
  });

  it.each<[string, () => void]>([
    ['the scroll button', () => fireEvent.click(get('quick-right'))],
    ['the focus of another chip', () => get('quick-open').focus()],
    ['a pointer', () => fireEvent.pointerDown(get('quick'))],
    ['a finger', () => fireEvent.touchStart(get('quick'))],
    ['a wheel', () => fireEvent.wheel(get('quick'))],
  ])('a press does not take the strip back after %s', (_, next) => {
    vi.useFakeTimers();
    const state = strip(150);
    show();
    state.pressed = true;
    fireEvent.click(get('quick-closed'));
    act(() => vi.advanceTimersByTime(300));
    next();
    // Where the person went in the meantime: the pressed chip is cut off there.
    state.scrollLeft = 10;
    act(() => vi.advanceTimersByTime(1000));
    expect(state.scrollLeft).toBe(10);
  });

  it('the line before the chips goes when they stand under the search, and its room stays', () => {
    strip(70);
    // Everything starts at 0, so the search, which is 320 px wide, ends after the chips start.
    show({ search: { scope: 'Search' } });
    const room = () => get('quick').closest<HTMLElement>('[style*="--chips"]')!.style.getPropertyValue('--chips');
    expect(query('quick-divider')).toBeNull();
    expect(room()).toBe('231px');
    // Clear draws another search box.
    fireEvent.change(get('search'), { target: { value: 'x' } });
    fireEvent.keyDown(get('search'), { key: 'Enter' });
    fireEvent.click(get('clear'));
    fireEvent(window, new Event('resize'));
    expect(query('quick-divider')).toBeNull();
    get('search').parentElement!.getBoundingClientRect = () => ({ left: -200, right: -8 }) as DOMRect;
    fireEvent(window, new Event('resize'));
    expect(get('quick-divider')).toBeInTheDocument();
    expect(room()).toBe('231px');
    cleanup();
    show({ search: false });
    expect(query('quick-divider')).toBeNull();
    expect(room()).toBe('222px');
  });
});
