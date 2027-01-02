import { createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';
import { completeConditionsOnly } from './completeConditionsOnly';
import { FIELDS, Host, OPEN, PRINTER, and, newSeen } from './testHost';
import type { FilterBarProps, FilterBarState } from './types';

// Enter in a condition's number or text box does what Apply does (#13119), and never submits a form around the bar.

const MORE: FilterFieldDefinition[] = [
  { key: 'age', label: 'Age', category: 'ticket', type: 'number', operators: ['equals', 'greaterThan'] },
  { key: 'closedOn', label: 'Closed on', category: 'ticket', type: 'date', operators: ['equals'] },
  { key: 'labels', label: 'Labels', category: 'ticket', type: 'array', operators: ['hasAny'] },
  { key: 'software.version', label: 'Version', category: 'software', type: 'string', operators: ['below'] },
];
const submitted = vi.fn();

function show(initial: Partial<FilterBarState> = {}, props: Partial<FilterBarProps> = {}) {
  submitted.mockClear();
  const seen = newSeen();
  render(
    <form onSubmit={(e) => { e.preventDefault(); submitted(); }}>
      <Host seen={seen} initial={initial} fields={[...FIELDS, ...MORE]} {...props} />
      <button type="submit">Save</button>
    </form>,
  );
  return seen;
}
const get = (id: string) => screen.getByTestId(`bar-${id}`);
const query = (id: string) => screen.queryByTestId(`bar-${id}`);
const add = async (key: string) => {
  await userEvent.click(get('add'));
  await userEvent.click(get(`field-${key}`));
};

describe('Enter in the box of a condition', () => {
  it('applies a software version from the box of its version, not from the one of its name', async () => {
    const seen = show();
    await add('software.version');
    const editor = within(get('chip-software.version-editor'));
    await userEvent.type(editor.getByTestId('software-version-name-input'), 'Example Reader{Enter}');
    expect(seen.sets).toEqual([]);
    await userEvent.type(editor.getByTestId('software-version-value-input'), '1.2{Enter}');
    expect(seen.sets).toHaveLength(1);
    expect(query('chip-software.version-editor')).toBeNull();
  });

  it.each([
    ['age', '14', { field: 'age', operator: 'equals', value: 14 }],
    ['age', '0', { field: 'age', operator: 'equals', value: 0 }],
    ['subject', 'ink', { field: 'subject', operator: 'contains', value: 'ink' }],
  ])('a new %s with %s: applied once, the editor closes and the chip has the focus', async (key, typed, condition) => {
    const seen = show();
    await add(key);
    await userEvent.keyboard(`${typed}{Enter}`);
    expect(seen.sets.map(([filter]) => filter)).toEqual([and(condition as never)]);
    expect(query(`chip-${key}-editor`)).toBeNull();
    expect(get(`chip-${key}`)).toHaveFocus();
    expect(submitted).not.toHaveBeenCalled();
  });

  it.each(['age', 'subject'])('a new %s without a value: nothing happens', async (key) => {
    const seen = show();
    await add(key);
    await userEvent.keyboard('{Enter}');
    expect(get(`chip-${key}-editor`)).toBeInTheDocument();
    expect(seen.sets).toEqual([]);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('applies the edit of a condition that is there', async () => {
    const seen = show({ filter: and(PRINTER, OPEN) });
    await userEvent.click(get('chip-subject'));
    await userEvent.type(within(get('chip-subject-editor')).getByRole('textbox'), 's{Enter}');
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers' }, OPEN));
    expect(query('chip-subject-editor')).toBeNull();
  });

  it('does nothing where the page refuses the condition', async () => {
    const supports: FilterBarProps['supports'] = (group) =>
      group.conditions.some((c) => 'value' in c && c.value === 13) ? { ok: false, unsupported: [{ path: [0], reason: 'Not 13' }] } : { ok: true };
    const seen = show({}, { supports });
    await add('age');
    await userEvent.keyboard('13{Enter}');
    expect(get('chip-age-editor')).toHaveTextContent('Not 13');
    expect(seen.sets).toEqual([]);
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves a text being composed alone (%j)', async (how) => {
    const seen = show();
    await add('subject');
    const box = within(get('chip-subject-editor')).getByRole('textbox');
    await userEvent.type(box, 'ink');
    fireEvent.keyDown(box, { key: 'Enter', ...how });
    expect(get('chip-subject-editor')).toBeInTheDocument();
    expect(seen.sets).toEqual([]);
  });

  it('adds an item in a list and applies nothing', async () => {
    const seen = show();
    await add('labels');
    await userEvent.type(within(get('chip-labels-editor')).getByRole('textbox'), 'vip{Enter}');
    expect(get('chip-labels-editor')).toHaveTextContent('vip');
    expect(seen.sets).toEqual([]);
    expect(submitted).not.toHaveBeenCalled();
  });

  it.each([
    ['closedOn', '2026-01-01', 'value-date-input'],
    ['software.version', 'Chrome', 'software-version-name-input'],
  ])('neither applies nor submits from the box of %s', async (key, typed, box) => {
    const seen = show();
    await add(key);
    fireEvent.change(screen.getByTestId(box), { target: { value: typed } });
    await userEvent.type(screen.getByTestId(box), '{Enter}');
    expect(get(`chip-${key}-editor`)).toBeInTheDocument();
    expect(seen.sets).toEqual([]);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('leaves Enter on a pick to the pick', async () => {
    show({ filter: and(PRINTER) }, { supports: completeConditionsOnly('No value') });
    await userEvent.click(get('chip-subject'));
    const operator = within(get('chip-subject-editor')).getByRole('combobox');
    const event = createEvent.keyDown(operator, { key: 'Enter' });
    fireEvent(operator, event);
    expect(event.defaultPrevented).toBe(false);
    expect(get('chip-subject-editor')).toBeInTheDocument();
  });

  it('in Advanced, where a value applies as it is typed, does not submit', async () => {
    const seen = show({ filter: and(PRINTER) });
    await userEvent.click(get('advanced'));
    await userEvent.type(within(get('advanced-panel')).getByDisplayValue('printer'), 's{Enter}');
    expect(seen.filter).toEqual(and({ ...PRINTER, value: 'printers' }));
    expect(submitted).not.toHaveBeenCalled();
  });
});

describe('the focus of a condition just added', () => {
  it('a text has it in its box', async () => {
    show();
    await add('subject');
    expect(within(get('chip-subject-editor')).getByRole('textbox')).toHaveFocus();
  });

  it.each(['closedOn', 'labels', 'software.version'])('%s keeps it on the operator', async (key) => {
    show();
    await add(key);
    expect(within(get(`chip-${key}-editor`)).getAllByRole('combobox')[0]).toHaveFocus();
  });

  it('a chip pressed later keeps it on the operator', async () => {
    show({ filter: and(PRINTER) });
    await userEvent.click(get('chip-subject'));
    expect(within(get('chip-subject-editor')).getByRole('combobox')).toHaveFocus();
  });
});
