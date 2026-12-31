import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import { conditionIsComplete } from '../../../lib/filterConditionCompleteness';
import { fieldForNew, fieldLookup, fieldsToAdd } from './fieldLookup';
import { FIELDS, Host, OPEN, and, newSeen } from './testHost';
import type { FilterBarProps, FilterBarState, FilterSupports } from './types';

// A number nobody typed is no condition (#13119): it waits, as a text without a value does. A typed 0 is a number.

const AGE: FilterFieldDefinition = {
  key: 'age', label: 'Age', category: 'ticket', type: 'number', operators: ['lessThanOrEquals', 'equals', 'greaterThan', 'isNull'],
};
const age = (operator: FilterOperator, value: number | string) => ({ field: 'age', operator, value });

function show(initial: Partial<FilterBarState> = {}, props: Partial<FilterBarProps> = {}) {
  const seen = newSeen();
  render(<Host seen={seen} initial={initial} fields={[...FIELDS, AGE]} {...props} />);
  return seen;
}
const get = (id: string) => screen.getByTestId(`bar-${id}`);
const query = (id: string) => screen.queryByTestId(`bar-${id}`);
const numberBox = () => screen.getByTestId('value-number-input') as HTMLInputElement;
const addAge = async () => {
  await userEvent.click(get('add'));
  await userEvent.click(get('field-age'));
};

describe('a number field chosen in the bar', () => {
  it('opens its editor with the focus in the empty number box and applies nothing', async () => {
    const seen = show({ filter: and(OPEN) });
    await addAge();
    expect(get('chip-age-editor')).toBeInTheDocument();
    expect(numberBox()).toHaveFocus();
    expect(numberBox().value).toBe('');
    expect(seen.sets).toEqual([]);
  });

  it.each([['14', 14], ['0', 0], ['0.5', 0.5], ['-5', -5]])('%s typed is applied once, on leaving the editor', async (typed, value) => {
    const seen = show();
    await addAge();
    await userEvent.keyboard(typed);
    expect(seen.sets).toEqual([]);
    await userEvent.click(get('chip-age-apply'));
    expect(seen.sets.map(([filter]) => filter)).toEqual([and(age('lessThanOrEquals', value))]);
    expect(get('chip-age')).toHaveTextContent(`Age <= ${typed}`);
  });

  it.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['a click outside', () => userEvent.click(document.body)],
    ['Apply', () => userEvent.click(get('chip-age-apply'))],
  ])('%s without a number takes it away again, as for a text', async (_how, leave) => {
    const seen = show();
    await addAge();
    await leave();
    expect(query('chip-age')).toBeNull();
    expect(seen.sets).toEqual([]);
  });

  it('a number typed and erased again is none', async () => {
    const seen = show();
    await addAge();
    await userEvent.keyboard('7{Backspace}');
    expect(numberBox().value).toBe('');
    await userEvent.click(get('chip-age-apply'));
    expect(seen.sets).toEqual([]);
    expect(query('chip-age')).toBeNull();
  });

  it('another operator keeps the typed number, and waits when there is none', async () => {
    const seen = show();
    await addAge();
    const operator = () => within(get('chip-age-editor')).getByRole('combobox');
    await userEvent.selectOptions(operator(), 'equals');
    expect(numberBox().value).toBe('');
    await userEvent.type(numberBox(), '0');
    await userEvent.selectOptions(operator(), 'greaterThan');
    expect(numberBox().value).toBe('0');
    await userEvent.click(get('chip-age-apply'));
    expect(seen.filter).toEqual(and(age('greaterThan', 0)));
  });

  it('from an operator without a value to one with a value it waits', async () => {
    const seen = show({ filter: and(age('isNull', '')) });
    await userEvent.click(get('chip-age'));
    await userEvent.selectOptions(within(get('chip-age-editor')).getByRole('combobox'), 'equals');
    expect(numberBox().value).toBe('');
    expect(get('chip-age-apply')).toBeDisabled();
    await userEvent.click(document.body);
    expect(seen.sets).toEqual([]);
  });

  it.each([[0, '0'], ['0', '0'], ['14', '14']])('a held %j is applied and shown in the box', async (value, shown) => {
    show({ filter: and(age('equals', value)) });
    expect(get('chip-age')).toHaveAttribute('data-applied', 'true');
    await userEvent.click(get('chip-age'));
    expect(numberBox().value).toBe(shown);
  });

  describe('below sm', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    it.each([[true, 40], [false, -40]])('an editor that would end below the window is held at its lower edge: %s', async (held, past) => {
      show();
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, bottom: window.innerHeight + past } as DOMRect);
      await addAge();
      expect(get('chip-age-editor').classList.contains('max-sm:bottom-4')).toBe(held);
    });
    it('does the same from the drawer', async () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), addEventListener: () => {}, removeEventListener: () => {} }));
      const seen = show();
      await userEvent.click(get('filters'));
      await addAge();
      expect(numberBox()).toHaveFocus();
      expect(seen.sets).toEqual([]);
    });
  });
});

describe('a number field in Advanced', () => {
  const panel = () => within(get('advanced-panel'));
  const chooseAge = async () => {
    await userEvent.click(get('advanced'));
    fireEvent.click(panel().getByTestId('condition-field-button'));
    fireEvent.click(panel().getByTestId('condition-field-age'));
  };

  it('waits for its number, and changes the list with the first one', async () => {
    const seen = show();
    await chooseAge();
    expect(numberBox().value).toBe('');
    expect(seen.sets).toEqual([]);
    await userEvent.type(numberBox(), '0');
    expect(seen.sets.map(([filter]) => filter)).toEqual([and(age('lessThanOrEquals', 0))]);
  });

  it('another operator keeps the number, and waits when there is none', async () => {
    const seen = show();
    await chooseAge();
    // The first box is AND/OR of the group.
    const operator = () => panel().getAllByRole('combobox')[1]!;
    await userEvent.selectOptions(operator(), 'equals');
    expect(seen.sets).toEqual([]);
    await userEvent.type(numberBox(), '9');
    await userEvent.selectOptions(operator(), 'greaterThan');
    expect(seen.filter).toEqual(and(age('greaterThan', 9)));
    await userEvent.selectOptions(operator(), 'isNull');
    expect(seen.filter).toEqual(and(age('isNull', '')));
    await userEvent.selectOptions(operator(), 'equals');
    expect(numberBox().value).toBe('');
    // As for a text: the row waits here, and the list goes on without it.
    expect(seen.filter).toBeNull();
  });
});

describe('a page whose `supports` reads the value', () => {
  const numbersOnly: FilterSupports = (group) => {
    const unsupported = group.conditions.flatMap((c, i) =>
      'field' in c && c.field === 'age' && !conditionIsComplete(c, AGE) ? [{ path: [i], reason: 'No number' }] : []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };

  it('still offers its number fields with every operator', () => {
    const lookup = fieldLookup([AGE]);
    expect(fieldsToAdd(lookup, null, numbersOnly).map((f) => [f.key, f.operators])).toEqual([['age', AGE.operators]]);
    expect(fieldForNew(lookup, AGE, age('equals', ''), null, numbersOnly).operators).toEqual(AGE.operators);
  });

  it('opens the editor and takes the typed number', async () => {
    const seen = show({}, { supports: numbersOnly });
    await addAge();
    await userEvent.keyboard('14');
    await userEvent.click(get('chip-age-apply'));
    expect(seen.filter).toEqual(and(age('lessThanOrEquals', 14)));
  });
});
