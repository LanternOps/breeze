// A value input shows a value the condition holds (#13852): a yes/no field
// added from "Add filter" showed "Yes" while holding nothing, so its chip read
// "Firewall is " and Apply dropped it.
import '@/lib/i18n';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';

import { defaultConditionForField } from './defaultFilterValue';
import { FilterValueEditor, summarizeCondition } from './FilterValueEditor';
import { DeviceFilterToolbar } from './DeviceFilterToolbar';
import { getAllFilterFields } from './filterFields';
import { PageFilterFieldsContext } from './pageFilterFields';
import { securityFilterField } from '../security/securityDeviceList';
import { postureFilterFields } from './fleetPostureList';
import { ValueInput } from '../filters/ValueInput';
import { ConditionRow } from '../filters/ConditionRow';

const firewall = securityFilterField('firewallEnabled', 'Firewall', 'boolean');
const t = ((key: string) => key) as never;
const pageBooleans = [firewall, ...postureFilterFields(t).filter((f) => f.type === 'boolean')];
const allBooleans = [...getAllFilterFields(), ...pageBooleans].filter((f) => f.type === 'boolean');

describe('a yes/no field starts at Yes', () => {
  it.each(allBooleans.map((f) => [f.key, f] as const))('%s', (_key, field) => {
    expect(defaultConditionForField(field).value).toBe(true);
  });

  it('switching "is" to "is not" starts the new operator at Yes, which the select shows', () => {
    const onChange = vi.fn();
    render(
      <FilterValueEditor
        field={firewall}
        condition={{ field: firewall.key, operator: 'equals', value: false }}
        onChange={onChange}
      />,
    );
    fireEvent.change(screen.getByTestId('filter-operator-select'), { target: { value: 'notEquals' } });
    expect(onChange).toHaveBeenCalledWith({ field: firewall.key, operator: 'notEquals', value: true });
  });

  it('Advanced sets a yes/no field at Yes', () => {
    const onChange = vi.fn();
    render(
      <PageFilterFieldsContext.Provider value={[firewall]}>
        <DeviceFilterToolbar value={null} onChange={onChange} listFilters={{ search: '' }} onListFiltersChange={vi.fn()} />
      </PageFilterFieldsContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    fireEvent.click(screen.getByTestId('condition-field-button'));
    fireEvent.click(screen.getByTestId(`condition-field-${firewall.key}`));
    const added = onChange.mock.calls.at(-1)![0].conditions[0] as FilterCondition;
    expect(added).toEqual({ field: firewall.key, operator: 'equals', value: true });
  });
});

describe('a number starts without a value (#13119)', () => {
  const cores = getAllFilterFields().find((f) => f.key === 'hardware.cpuCores')!;
  const switchOperator = (condition: Partial<FilterCondition>, operator: string) => {
    const onChange = vi.fn();
    render(<FilterValueEditor field={cores} condition={{ field: cores.key, operator: 'equals', value: '', ...condition } as FilterCondition} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('filter-operator-select'), { target: { value: operator } });
    return onChange.mock.calls[0]![0] as FilterCondition;
  };

  it.each(getAllFilterFields().filter((f) => f.type === 'number').map((f) => [f.key, f] as const))('%s', (_key, field) => {
    expect(defaultConditionForField(field).value).toBe('');
  });

  it.each([[{ value: 14 }, 14], [{ value: 0 }, 0], [{ value: '' }, ''], [{ value: 'abc' }, ''], [{ operator: 'isNull', value: '' }, ''], [{ operator: 'in', value: [4] }, '']])(
    'FilterValueEditor: %j switched to > holds %j',
    (condition, value) => {
      expect(switchOperator(condition as never, 'greaterThan')).toEqual({ field: cores.key, operator: 'greaterThan', value });
    },
  );
});

describe('ValueInput shows only a value it holds', () => {
  it.each(['', undefined])('a yes/no select holding %j shows no Yes', (value) => {
    render(<ValueInput field={firewall} operator="equals" value={value as never} onChange={vi.fn()} />);
    const select = screen.getByTestId('value-boolean-select') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(select.selectedOptions[0]!.textContent).toBe('Select a value');
  });

  it.each([[true, 'true'], [false, 'false'], ['false', 'false']])('a yes/no select holding %j shows it', (value, shown) => {
    render(<ValueInput field={firewall} operator="equals" value={value as never} onChange={vi.fn()} />);
    expect((screen.getByTestId('value-boolean-select') as HTMLSelectElement).value).toBe(shown);
  });
});

describe('ConditionRow resets a value the new operator cannot hold', () => {
  const seen: FilterFieldDefinition = {
    key: 'lastSeenAt', label: 'Last seen', category: 'core', type: 'datetime',
    operators: ['before', 'withinLast', 'between'],
  };

  it('a date switched to "within last" becomes 7 days', () => {
    const onChange = vi.fn();
    render(
      <ConditionRow
        value={{ field: 'lastSeenAt', operator: 'before', value: '2026-01-01' }}
        onChange={onChange}
        onRemove={vi.fn()}
        filterFields={[seen]}
      />,
    );
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'withinLast' } });
    expect(onChange).toHaveBeenCalledWith({ field: 'lastSeenAt', operator: 'withinLast', value: { amount: 7, unit: 'days' } });
  });

  it('a value of the same shape is kept', () => {
    const onChange = vi.fn();
    const field: FilterFieldDefinition = { key: 'hostname', label: 'Hostname', category: 'core', type: 'string', operators: ['contains', 'equals'] };
    render(
      <ConditionRow
        value={{ field: 'hostname', operator: 'contains', value: 'srv' }}
        onChange={onChange}
        onRemove={vi.fn()}
        filterFields={[field]}
      />,
    );
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'equals' } });
    expect(onChange).toHaveBeenCalledWith({ field: 'hostname', operator: 'equals', value: 'srv' });
  });
});

describe('a date range shows only dates it holds', () => {
  const seen: FilterFieldDefinition = {
    key: 'lastSeenAt', label: 'Last seen', category: 'core', type: 'datetime', operators: ['between'],
  };

  it('an empty range shows empty dates, and the first date picked fills both ends', () => {
    const onChange = vi.fn();
    render(<ValueInput field={seen} operator="between" value={'' as never} onChange={onChange} />);
    expect(screen.getByTestId('value-range-from')).toHaveValue('');
    expect(screen.getByTestId('value-range-to')).toHaveValue('');
    fireEvent.change(screen.getByTestId('value-range-from'), { target: { value: '2026-03-01' } });
    expect(onChange).toHaveBeenCalledWith({ from: new Date('2026-03-01'), to: new Date('2026-03-01') });
  });

  it('a held range is shown and edited one end at a time', () => {
    const onChange = vi.fn();
    const value = { from: new Date('2026-03-01'), to: new Date('2026-03-05') };
    render(<ValueInput field={seen} operator="between" value={value} onChange={onChange} />);
    expect(screen.getByTestId('value-range-to')).toHaveValue('2026-03-05');
    fireEvent.change(screen.getByTestId('value-range-to'), { target: { value: '2026-03-09' } });
    expect(onChange).toHaveBeenCalledWith({ from: value.from, to: new Date('2026-03-09') });
  });

  it('its chip reads the two dates, and an unreadable date as nothing', () => {
    const value = { from: new Date('2026-03-01'), to: new Date('2026-03-05') };
    expect(summarizeCondition(seen, { field: seen.key, operator: 'between', value })).toBe('Last seen between 2026-03-01 – 2026-03-05');
    const broken = { from: new Date('nope'), to: new Date('2026-03-05') };
    expect(summarizeCondition(seen, { field: seen.key, operator: 'between', value: broken })).toBe('Last seen between  – 2026-03-05');
  });

  it('a yes/no chip holding the text "false" reads No', () => {
    expect(summarizeCondition(firewall, { field: firewall.key, operator: 'equals', value: 'false' })).toBe('Firewall is No');
  });
});

describe('a Device Group condition starts empty (#14316)', () => {
  const groupField: FilterFieldDefinition = {
    key: 'groupId', label: 'Device Group', category: 'hierarchy', type: 'enum',
    operators: ['equals', 'notEquals', 'in', 'notIn'], enumValues: ['g-1', 'g-2'],
  } as FilterFieldDefinition;
  const otherEnum: FilterFieldDefinition = {
    key: 'osType', label: 'OS', category: 'hardware', type: 'enum',
    operators: ['equals', 'notEquals'], enumValues: ['windows', 'macos'],
  } as FilterFieldDefinition;

  it('picking the field holds no group, so the input shows "Select a value"', () => {
    const onChange = vi.fn();
    render(
      <ConditionRow
        value={{ field: 'osType', operator: 'equals', value: 'windows' }}
        filterFields={[groupField, otherEnum]}
        onChange={onChange}
        onRemove={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'OS' }));
    fireEvent.click(screen.getByRole('button', { name: /Device Group/ }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ field: 'groupId', value: '' }));
  });

  it('a list operator on the group field still starts as an empty list', () => {
    const onChange = vi.fn();
    render(
      <ConditionRow
        value={{ field: 'groupId', operator: 'equals', value: 'g-1' }}
        filterFields={[groupField, otherEnum]}
        onChange={onChange}
        onRemove={vi.fn()}
      />,
    );
    fireEvent.change(screen.getAllByRole('combobox')[0]!, { target: { value: 'in' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ operator: 'in', value: [] }));
  });

  it('other enums still start at their first value', () => {
    const onChange = vi.fn();
    render(
      <ConditionRow
        value={{ field: 'groupId', operator: 'equals', value: '' }}
        filterFields={[groupField, otherEnum]}
        onChange={onChange}
        onRemove={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Device Group' }));
    fireEvent.click(screen.getByRole('button', { name: /^OS/ }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ field: 'osType', value: 'windows' }));
  });
});
