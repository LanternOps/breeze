import '@/lib/i18n';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { FilterFieldDefinition } from '@breeze/shared';

import { ValueInput } from './ValueInput';

const statusField: FilterFieldDefinition = {
  key: 'status',
  label: 'Status',
  category: 'core',
  type: 'enum',
  operators: ['equals', 'notEquals', 'in', 'notIn'],
  enumValues: ['online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending']
};

describe('ValueInput', () => {
  it('labels the decommissioned status enum as Removed in the filter builder', () => {
    render(<ValueInput field={statusField} operator="equals" value="" onChange={vi.fn()} />);

    expect(screen.getByRole('option', { name: 'Removed' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Decommissioned' })).not.toBeInTheDocument();
  });

  it('shows enum labels and adds any of more than ten values from a list (#13448)', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `id-${i}`);
    const groupField: FilterFieldDefinition = {
      key: 'groupId', label: 'Device Group', category: 'hierarchy', type: 'enum', operators: ['equals', 'in'],
      enumValues: ids, enumLabels: Object.fromEntries(ids.map((id, i) => [id, `Group ${i}`])),
    };
    const onChange = vi.fn();
    const { rerender } = render(<ValueInput field={groupField} operator="equals" value="id-0" onChange={onChange} />);
    expect(screen.getByRole('option', { name: 'Group 11' })).toBeInTheDocument();

    rerender(<ValueInput field={groupField} operator="in" value={['id-1']} onChange={onChange} />);
    expect(screen.getByText('Group 1')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByTestId('value-multi-add'), 'Group 5');
    expect(onChange).toHaveBeenCalledWith(['id-1', 'id-5']);
  });

  it('an unnamed site value reads Unknown site, not Unknown group', () => {
    const siteField: FilterFieldDefinition = {
      key: 'siteId', label: 'Site', category: 'hierarchy', type: 'enum', operators: ['equals', 'notEquals', 'in', 'notIn'],
      enumValues: ['s-1'], enumLabels: { 's-1': 'Head office' },
    };
    render(<ValueInput field={siteField} operator="equals" value="gone" onChange={vi.fn()} />);

    expect(screen.getByRole('option', { name: 'Unknown site' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Unknown group' })).not.toBeInTheDocument();
  });

  describe('a stored value that is not among the options (#13448)', () => {
    const groupField: FilterFieldDefinition = {
      key: 'groupId', label: 'Device Group', category: 'hierarchy', type: 'enum', operators: ['equals', 'in'],
      enumValues: ['id-1', 'id-2'], enumLabels: { 'id-1': 'Servers', 'id-2': 'Laptops' },
    };

    it.each(['', 'gone'])('the single select does not show the first group for %j', (value) => {
      render(<ValueInput field={groupField} operator="equals" value={value} onChange={vi.fn()} />);

      expect(screen.getByTestId('value-enum-select')).toHaveValue(value);
      expect(screen.getByRole('option', { name: value ? 'Unknown group' : 'Select a value' })).toBeInTheDocument();
    });

    it('a listed value gets no extra option', () => {
      render(<ValueInput field={groupField} operator="equals" value="id-1" onChange={vi.fn()} />);

      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Servers', 'Laptops']);
    });

    it('the checkboxes show a stale id, and unticking it removes it', async () => {
      const onChange = vi.fn();
      render(<ValueInput field={groupField} operator="in" value={['id-1', 'gone']} onChange={onChange} />);

      await userEvent.click(screen.getByRole('checkbox', { name: 'Unknown group' }));
      expect(onChange).toHaveBeenCalledWith(['id-1']);
    });

    it('a stale id among more than ten groups is an Unknown group chip', () => {
      const many = Array.from({ length: 12 }, (_, i) => `id-${i}`);
      render(<ValueInput field={{ ...groupField, enumValues: many, enumLabels: Object.fromEntries(many.map((id) => [id, `Group ${id}`])) }}
        operator="in" value={['gone']} onChange={vi.fn()} />);

      expect(screen.getByText('Unknown group')).toBeInTheDocument();
    });

    it.each(['constructor', '__proto__', 'toString'])('an inherited key %j is an Unknown group, not a crash', (value) => {
      render(<ValueInput field={groupField} operator="in" value={[value]} onChange={vi.fn()} />);

      expect(screen.getByRole('checkbox', { name: 'Unknown group' })).toBeInTheDocument();
    });
  });

  it.each([['constructor', 'Constructor'], ['__proto__', 'Proto'], ['toString', 'To String']])(
    'an unlabelled enum value %j is title-cased, not looked up as an override', (value, label) => {
      render(<ValueInput field={statusField} operator="equals" value={value} onChange={vi.fn()} />);

      expect(screen.getByRole('option', { name: label })).toBeInTheDocument();
    });
});

describe('ValueInput accessible names (#12858)', () => {
  const named = (type: string) => ({ key: 'x', label: 'Last seen', category: 'core', type, operators: [] }) as never;
  it.each([
    ['string', 'equals', 'a', ['Last seen: value']],
    ['number', 'equals', 1, ['Last seen: value']],
    ['boolean', 'equals', true, ['Last seen: value']],
    ['datetime', 'before', '2026-01-01T00:00:00.000Z', ['Last seen: value']],
    ['datetime', 'withinLast', { amount: 7, unit: 'days' }, ['Last seen: value', 'Last seen: value, unit']],
    ['datetime', 'between', { from: new Date(), to: new Date() }, ['Last seen: value, from', 'Last seen: value, to']],
    ['string', 'in', ['a'], ['Last seen: value']],
  ] as const)('%s, %s', (type, operator, value, names) => {
    const { container } = render(<ValueInput field={named(type)} operator={operator} value={value as never} onChange={vi.fn()} />);
    expect([...container.querySelectorAll('input, select')].map((control) => control.getAttribute('aria-label'))).toEqual(names);
  });
});
