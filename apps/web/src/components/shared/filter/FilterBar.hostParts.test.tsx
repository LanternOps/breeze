import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { fieldsToAdd, fieldLookup } from './fieldLookup';
import { completeConditionsOnly } from './completeConditionsOnly';
import { FIELDS, Host, OPEN, PRINTER, and, newSeen } from './testHost';
import type { FilterBarProps, FilterBarState } from './types';

// What a page gives the bar of its own: editors, names, footers, test ids, and a stored rule that cannot be read.

function show(props: Partial<FilterBarProps> = {}, initial: Partial<FilterBarState> = {}) {
  const seen = newSeen();
  render(<Host seen={seen} initial={initial} {...props} />);
  return seen;
}
const get = (id: string) => screen.getByTestId(`bar-${id}`);
const query = (id: string) => screen.queryByTestId(`bar-${id}`);

function narrowWindow() {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), addEventListener: () => {}, removeEventListener: () => {} }));
}
afterEach(() => vi.unstubAllGlobals());

describe('FilterBar: what the page gives it', () => {
  it('the bar wraps to its own line before it clips', () => {
    show();
    expect(screen.getByTestId('bar')).toHaveClass('min-w-0', 'grow', 'basis-3xl');
  });

  it('draws the page’s own editor for a condition, in its chip and in Advanced', async () => {
    const seen = show(
      {
        conditionEditor: (field, condition, onChange) =>
          field.key === 'requester' ? <button onClick={() => onChange({ ...condition, value: 'ann' })}>Pick Ann</button> : undefined,
      },
      { filter: and({ field: 'requester', operator: 'contains', value: 'bob' }, PRINTER) },
    );
    await userEvent.click(get('chip-requester'));
    const editor = within(get('chip-requester-editor'));
    expect(editor.queryByRole('combobox')).toBeNull();
    await userEvent.click(editor.getByRole('button', { name: 'Pick Ann' }));
    await userEvent.click(get('chip-requester-apply'));
    expect(seen.filter?.conditions[0]).toMatchObject({ value: 'ann' });

    await userEvent.click(get('advanced'));
    const panel = within(get('advanced-panel'));
    expect(panel.getAllByRole('button', { name: 'Pick Ann' })).toHaveLength(1);
    // The other row keeps the bar's own inputs.
    expect(panel.getByDisplayValue('printer')).toBeInTheDocument();
  });

  it('a condition reads as the page describes it, on the chip and when it is announced', async () => {
    show({ describe: (_field, condition) => (condition.field === 'stage' ? 'Stage is wide open' : undefined), quickFilters: [{ id: 'open', label: 'Open', condition: OPEN }] });
    await userEvent.click(get('quick-open'));
    expect(get('chip-stage')).toHaveTextContent('Stage is wide open');
    expect(get('live')).toHaveTextContent('Filter added: Stage is wide open');
  });

  it('the footers get the condition being edited, and the whole filter in Advanced', async () => {
    show(
      { valueFooter: (field, condition) => `${field.key}=${String(condition.value)}`, filterFooter: (filter) => `whole: ${filter?.conditions.length ?? 0}` },
      { filter: and(PRINTER, OPEN) },
    );
    await userEvent.click(get('chip-subject'));
    expect(get('chip-subject-editor')).toHaveTextContent('subject=printer');
    await userEvent.type(within(get('chip-subject-editor')).getByRole('textbox'), 's');
    expect(get('chip-subject-editor')).toHaveTextContent('subject=printers');
    await userEvent.click(get('advanced'));
    expect(get('advanced-panel')).toHaveTextContent('whole: 2');
  });

  it('a page’s own entry ends the list of fields', async () => {
    const onSelect = vi.fn();
    show({ groups: { menu: () => null, create: { label: 'New group…', onSelect } } });
    await userEvent.click(get('add'));
    await userEvent.click(get('create-group'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(query('fields')).toBeNull();
  });

  it('an entry that is not available says why', async () => {
    const onSelect = vi.fn();
    show({ groups: { menu: () => null, create: { label: 'New group…', onSelect, unavailable: 'The list is loading' } } });
    await userEvent.click(get('add'));
    expect(get('create-group')).toBeDisabled();
    expect(get('create-group')).toHaveAttribute('title', 'The list is loading');
  });

  it('a list that waits for the search itself gets each key at once', async () => {
    const seen = show({ search: { scope: 'Search tickets', wait: false } });
    await userEvent.type(get('search'), 'ink');
    expect(seen.searches).toEqual(['i', 'in', 'ink']);
  });

  it('a page may name the parts for its tests', async () => {
    show({ testIds: (part) => (part === 'add' ? 'more-button' : undefined) });
    expect(screen.getByTestId('more-button')).toBeInTheDocument();
    expect(get('search')).toBeInTheDocument();
  });

  it('Apply on a new field with no value drops it', async () => {
    const seen = show();
    await userEvent.click(get('add'));
    await userEvent.click(get('field-subject'));
    await userEvent.click(get('chip-subject-apply'));
    expect(query('chip-subject')).toBeNull();
    expect(seen.sets).toEqual([]);
  });
});

describe('completeConditionsOnly', () => {
  const supports = completeConditionsOnly('No value');

  it('names each condition without a value by its place, at any depth', () => {
    const blank = { field: 'subject', operator: 'contains', value: '' } as const;
    expect(supports(and(PRINTER, { field: 'subject', operator: 'isEmpty', value: '' }))).toEqual({ ok: true });
    expect(supports(and(PRINTER, blank, and(OPEN, blank)))).toEqual({
      ok: false,
      unsupported: [{ path: [1], reason: 'No value' }, { path: [2, 1], reason: 'No value' }],
    });
  });

  it('takes no field or operator out of the offer', () => {
    const fields: FilterFieldDefinition[] = [
      ...FIELDS,
      { key: 'closedAt', label: 'Closed', category: 'ticket', type: 'datetime', operators: ['before', 'between', 'withinLast', 'isNull'] },
      { key: 'closedOn', label: 'Closed on', category: 'ticket', type: 'date', operators: ['equals', 'between'] },
      { key: 'software.version', label: 'Version', category: 'software', type: 'string', operators: ['below', 'atLeast'] },
      { key: 'tags', label: 'Tags', category: 'ticket', type: 'array', operators: ['hasAny', 'hasAll', 'isEmpty', 'contains'] },
      { key: 'site', label: 'Site', category: 'ticket', type: 'enum', operators: ['equals', 'in'] },
      { key: 'age', label: 'Age', category: 'ticket', type: 'number', operators: ['greaterThan', 'between'] },
    ];
    expect(fieldsToAdd(fieldLookup(fields), null, supports).map((f) => [f.key, f.operators])).toEqual(fields.map((f) => [f.key, f.operators]));
  });
});

describe('FilterBar: Advanced on a filter that came with a condition without a value', () => {
  const BLANK = { field: 'subject', operator: 'contains', value: '' } as const;
  const supports = completeConditionsOnly('No value');
  const panel = () => within(get('advanced-panel'));
  const open = async (filter: FilterConditionGroup) => {
    const seen = show({ supports }, { filter });
    await userEvent.click(get('advanced'));
    return seen;
  };

  it('changing its operator, typing a space or adding a row sends nothing: it still has no value', async () => {
    const seen = await open(and(OPEN, BLANK));
    await userEvent.selectOptions(panel().getByDisplayValue('contains'), 'startsWith');
    await userEvent.type(panel().getByRole('textbox'), ' ');
    await userEvent.click(panel().getByRole('button', { name: 'Condition' }));
    expect(seen.sets).toEqual([]);
  });

  it('a change of another row waits until it has a value', async () => {
    const seen = await open(and(PRINTER, { ...BLANK, field: 'requester' }));
    await userEvent.type(panel().getByDisplayValue('printer'), 's');
    expect(seen.sets).toEqual([]);
    await userEvent.type(panel().getAllByRole('textbox')[1]!, 'a');
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers' }, { ...BLANK, field: 'requester', value: 'a' }));
  });

  it('removing it sends the rest', async () => {
    const seen = await open(and(OPEN, BLANK));
    await userEvent.click(panel().getAllByTitle('Remove condition')[1]!);
    expect(seen.filter).toEqual(and(OPEN));
  });

  it('adding a row does not rewrite two choices on one field', async () => {
    const seen = await open(and(OPEN, { field: 'stage', operator: 'equals', value: 'closed' }));
    await userEvent.click(panel().getByRole('button', { name: 'Condition' }));
    expect(seen.sets).toEqual([]);
  });
});

describe('FilterBar: a stored rule that cannot be read', () => {
  const damaged = {
    operator: 'AND',
    conditions: [PRINTER, { field: 'stage', operator: 'resembles', value: 'open' }, { field: 'imported', operator: 'equals', value: null }],
  } as unknown as FilterConditionGroup;
  const groups = {
    menu: ({ onApply }: { onApply: (g: FilterConditionGroup, o?: { stored?: boolean }) => void }) => (
      <button onClick={() => onApply(damaged, { stored: true })}>Edit rule</button>
    ),
  };

  it('is handed on whole, and opens Advanced with what could be read and what could not', async () => {
    const seen = show({ groups });
    await userEvent.click(screen.getByRole('button', { name: 'Edit rule' }));
    expect(seen.sets).toEqual([[damaged, { stored: true }]]);
    const notice = within(get('advanced-panel')).getByRole('alert');
    expect(notice).toHaveTextContent('Stage');
    expect(notice).toHaveTextContent('Imported');
    expect(notice).not.toHaveTextContent('Subject');
    expect(within(get('advanced-panel')).getByDisplayValue('printer')).toBeInTheDocument();
    // Opening it loads and saves nothing.
    expect(seen.filter).toBeNull();
    expect(seen.sets).toHaveLength(1);
    expect(get('unreadable')).toBeInTheDocument();
  });

  it('a half-built row changes nothing; the first real edit does', async () => {
    const seen = show({ groups });
    await userEvent.click(screen.getByRole('button', { name: 'Edit rule' }));
    await userEvent.click(within(get('advanced-panel')).getByRole('button', { name: 'Condition' }));
    expect(seen.sets).toHaveLength(1);
    const value = within(get('advanced-panel')).getByDisplayValue('printer');
    await userEvent.type(value, 's');
    expect(value).toHaveFocus();
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers' }));
    expect(within(get('advanced-panel')).queryByRole('alert')).toBeNull();
    expect(query('unreadable')).toBeNull();
  });

  it('removing the whole group clears it, also when nothing of it could be read', async () => {
    const none = { operator: 'AND', conditions: [damaged.conditions[1]] } as FilterConditionGroup;
    const seen = show({ groups: { menu: ({ onApply }) => <button onClick={() => onApply(none, { stored: true })}>Edit rule</button> } });
    await userEvent.click(screen.getByRole('button', { name: 'Edit rule' }));
    expect(get('unreadable')).toBeInTheDocument();
    await userEvent.click(within(get('advanced-panel')).getByTitle('Remove group'));
    expect(query('unreadable')).toBeNull();
    expect(seen.filter).toBeNull();
    expect(seen.sets.at(-1)).toEqual([null, undefined]);
  });

  it('opens in the drawer below sm', async () => {
    narrowWindow();
    show({ groups });
    await userEvent.click(get('filters'));
    await userEvent.click(screen.getByRole('button', { name: 'Edit rule' }));
    expect(get('drawer')).toContainElement(get('advanced-panel'));
    expect(within(get('advanced-panel')).getByRole('alert')).toHaveTextContent('Stage');
  });

  it('a rule that can be read opens nothing', async () => {
    show({ groups: { menu: ({ onApply }) => <button onClick={() => onApply(and(PRINTER), { stored: true })}>Edit rule</button> } });
    await userEvent.click(screen.getByRole('button', { name: 'Edit rule' }));
    expect(query('advanced-panel')).toBeNull();
    expect(get('chip-subject')).toBeInTheDocument();
  });
});

describe('FilterBar: a list without any field to filter on', () => {
  const none = { fields: [], search: { scope: 'Search orchards', wait: false } };

  it('draws the search and no button that opens an empty list', async () => {
    const seen = show(none);
    expect(within(screen.getByTestId('bar')).queryAllByRole('button')).toEqual([]);
    await userEvent.type(screen.getByRole('textbox', { name: 'Search orchards' }), 'plum');
    expect(seen.search).toBe('plum');
    // The box is emptied where the text is, as a search box outside a bar is.
    expect(within(screen.getByTestId('bar')).queryAllByRole('button')).toEqual([]);
    expect(screen.getByTestId('bar')).toHaveClass('basis-64', 'sm:max-w-md');
  });

  it('draws no Filters button on a phone', () => {
    narrowWindow();
    show(none);
    expect(query('filters')).toBeNull();
    expect(get('search')).toBeInTheDocument();
  });

  it('a link with a filter that cannot be read still says so, and Clear leads back to the search', async () => {
    show(none, { unreadable: true });
    await userEvent.click(get('clear'));
    expect(query('clear')).toBeNull();
    expect(get('search')).toHaveFocus();
  });

  it('keeps its one-click filters, and Clear for them', async () => {
    const seen = show({ ...none, quickFilters: [{ id: 'open', label: 'Open', condition: OPEN }] });
    expect(query('add')).toBeNull();
    await userEvent.click(get('quick-open'));
    expect(seen.filter).toEqual(and(OPEN));
    await userEvent.click(get('clear'));
    expect(seen.filter).toBeNull();
  });

  it.each<[string, Partial<FilterBarProps>]>([
    ['device fields', { deviceFields: FIELDS }],
    ['groups', { groups: { menu: () => <button type="button">Groups</button> } }],
  ])('with %s it keeps its buttons', (_name, more) => {
    show({ ...none, ...more });
    expect(get('advanced')).toBeInTheDocument();
  });
});
