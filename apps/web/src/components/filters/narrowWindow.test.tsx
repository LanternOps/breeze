import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
}));

import { DeviceTargetSelector } from './DeviceTargetSelector';
import { FilterBuilder } from './FilterBuilder';

const FIELDS = [{ key: 'hostname', label: 'Hostname', category: 'core', type: 'string', operators: ['contains'] }] as FilterFieldDefinition[];
const HOST = { field: 'hostname', operator: 'contains', value: 'srv' } as const;
const FILTER: FilterConditionGroup = { operator: 'AND', conditions: [HOST, HOST] };

// jsdom has no layout: what is wider than a phone goes on further lines instead of out of the window.
describe('choosing devices in a narrow window', () => {
  it('the ways to choose go on a second line', () => {
    render(<DeviceTargetSelector value={{ type: 'all' }} onChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Advanced Filter' }).parentElement).toHaveClass('flex-wrap');
  });

  it('the parts of a condition stand one below the other, without an indent', () => {
    render(<FilterBuilder value={FILTER} onChange={vi.fn()} filterFields={FIELDS} showPreview={false} />);
    expect(screen.getByRole('button', { name: 'Add Condition' }).parentElement!.parentElement).toHaveClass('flex-wrap');
    const parts = screen.getAllByTitle('Remove condition').map((button) => button.parentElement!);
    expect(parts).toHaveLength(2);
    for (const row of parts) expect(row).toHaveClass('max-sm:flex-col', 'max-sm:items-stretch');
    expect(parts[0]!.parentElement).toHaveClass('max-sm:ml-0', 'min-w-0');
    expect(parts[1]!.parentElement!.parentElement).toHaveClass('max-sm:flex-col');
  });
});
