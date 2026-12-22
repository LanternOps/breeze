import '@/lib/i18n';
import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterValue } from '@breeze/shared';
import { ValueInput } from './ValueInput';
import { ConditionRow } from './ConditionRow';
import { OperatorSelector } from './OperatorSelector';
import { FILTER_FIELDS } from './filterFields';
import { FilterValueEditor, summarizeCondition } from '../devices/FilterValueEditor';
import { defaultConditionForField } from '../devices/FilterChipBar';
import { ConditionEditor } from '../shared/filter/ConditionEditor';
import { conditionIsReady } from '../shared/filter/conditionIsReady';
import { defaultConditionForField as defaultCondition, defaultFilterValue } from './defaultFilterValue';
import { filterValueLabel } from './filterValueLabels';

const versionField = () => FILTER_FIELDS.find(f => f.key === 'software.version')!;

describe('software version filters', () => {
  it('edits the software name and version as a compound value', () => {
    const changed = vi.fn();
    function Editor() {
      const [value, setValue] = useState<FilterValue>({ name: '', version: '' });
      return <ValueInput field={versionField()} operator="below" value={value} onChange={next => { setValue(next); changed(next); }} />;
    }
    render(<Editor />);
    fireEvent.change(screen.getByTestId('software-version-name-input'), { target: { value: 'Chrome' } });
    fireEvent.change(screen.getByTestId('software-version-value-input'), { target: { value: '130.0' } });
    expect(changed).toHaveBeenLastCalledWith({ name: 'Chrome', version: '130.0' });
    expect(screen.getByTestId('software-version-name-input')).toHaveAttribute('maxLength', '500');
    expect(screen.getByTestId('software-version-value-input')).toHaveAttribute('maxLength', '100');
  });

  it('offers exactly below, at least and equals for version rules', () => {
    const field = versionField();
    render(<OperatorSelector value="below" operators={field.operators} fieldType={field.type} onChange={vi.fn()} />);
    expect(screen.getAllByRole('option').map(o => [o.getAttribute('value'), o.textContent])).toEqual([
      ['below', 'below'], ['atLeast', 'at least'], ['equals', 'is']
    ]);
    expect(FILTER_FIELDS.find(f => f.key === 'software.vendor')?.operators).toEqual(['contains', 'equals']);
    expect(FILTER_FIELDS.filter(f => f.operators.some(op => op === 'below' || op === 'atLeast')).map(f => f.key)).toEqual(['software.version']);
  });

  it('resets to an empty compound value on field selection and retains it across compatible operators', () => {
    const changed = vi.fn();
    function Row() {
      const [value, setValue] = useState<FilterCondition>({ field: 'hostname', operator: 'contains', value: 'old' });
      return <ConditionRow value={value} filterFields={FILTER_FIELDS} onChange={next => { setValue(next); changed(next); }} onRemove={vi.fn()} />;
    }
    render(<Row />);
    fireEvent.click(screen.getByRole('button', { name: /Hostname/ }));
    fireEvent.click(screen.getByText('Software Version'));
    expect(changed).toHaveBeenLastCalledWith({ field: 'software.version', operator: 'below', value: { name: '', version: '' } });
    fireEvent.change(screen.getByTestId('software-version-name-input'), { target: { value: 'Chrome' } });
    fireEvent.change(screen.getByTestId('software-version-value-input'), { target: { value: '130' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'atLeast' } });
    expect(changed).toHaveBeenLastCalledWith({ field: 'software.version', operator: 'atLeast', value: { name: 'Chrome', version: '130' } });
    fireEvent.click(screen.getByRole('button', { name: /Software Version/ }));
    fireEvent.click(screen.getByText('Software Vendor'));
    expect(changed).toHaveBeenLastCalledWith({ field: 'software.vendor', operator: 'contains', value: '' });
    expect(screen.getByTestId('value-text-input')).toHaveValue('');
    expect(screen.queryByTestId('software-version-name-input')).not.toBeInTheDocument();
  });

  it('supports the chip editor and displays compound values without object stringification', () => {
    const field = versionField();
    expect(defaultConditionForField(field)).toEqual({ field: 'software.version', operator: 'below', value: { name: '', version: '' } });
    const condition: FilterCondition = { field: field.key, operator: 'below', value: { name: 'Chrome', version: '130' } };
    render(<FilterValueEditor field={field} condition={condition} onChange={vi.fn()} />);
    expect(screen.getByTestId('software-version-name-input')).toHaveValue('Chrome');
    expect(within(screen.getByTestId('filter-operator-select')).getAllByRole('option').map(o => o.textContent)).toEqual(['below', 'at least', 'is']);
    expect(summarizeCondition(field, condition)).toBe('Software Version below Chrome 130');
  });

  it('keeps the typed name and version when the chip editor operator changes', () => {
    const field = versionField();
    const onChange = vi.fn();
    const condition: FilterCondition = { field: field.key, operator: 'below', value: { name: 'Chrome', version: '130' } };
    render(<FilterValueEditor field={field} condition={condition} onChange={onChange} />);
    fireEvent.change(screen.getByTestId('filter-operator-select'), { target: { value: 'atLeast' } });
    expect(onChange).toHaveBeenLastCalledWith({ field: field.key, operator: 'atLeast', value: { name: 'Chrome', version: '130' } });
  });
});

describe('a list that names a device field its own way (baseKey)', () => {
  const field = (baseKey: string, key = `device.${baseKey}`) => ({ ...FILTER_FIELDS.find((f) => f.key === baseKey)!, key, baseKey });
  const version = field('software.version');

  it('gets the editor, the starting value and the completeness of the base field', () => {
    expect(defaultFilterValue(version, 'below')).toEqual({ name: '', version: '' });
    expect(defaultCondition(version).field).toBe('device.software.version');
    const half = { field: version.key, operator: 'below' as const, value: { name: 'Chrome', version: '1' } };
    expect(conditionIsReady(half, { ...version, type: 'number' })).toBe(true);
    const changed = vi.fn();
    render(<ConditionEditor field={version} condition={half} onChange={changed} onApply={vi.fn()} ready testId="e" />);
    expect(screen.getByTestId('software-version-name-input')).toHaveValue('Chrome');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'equals' } });
    expect(changed).toHaveBeenLastCalledWith({ ...half, operator: 'equals' });
  });

  it('starts a row of the builder with the base field’s value', () => {
    const changed = vi.fn();
    render(<ConditionRow value={{ field: 'hostname', operator: 'contains', value: 'x' }} filterFields={[FILTER_FIELDS.find((f) => f.key === 'hostname')!, version]} onChange={changed} onRemove={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Hostname/ }));
    fireEvent.click(screen.getByText('Software Version'));
    expect(changed).toHaveBeenLastCalledWith({ field: 'device.software.version', operator: 'below', value: { name: '', version: '' } });
  });

  it('reads fixed values with the base field’s labels', () => {
    expect(filterValueLabel(field('osType'), 'macos')).toBe('macOS');
    const site = { ...field('siteId'), type: 'enum' as const, enumValues: ['s1'], enumLabels: { s1: 'Head office' } };
    render(<ValueInput field={site} operator="equals" value="gone" onChange={vi.fn()} />);
    expect(screen.getByRole('option', { name: 'Unknown site' })).toBeInTheDocument();
  });
});
