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
});
