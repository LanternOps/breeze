import '@/lib/i18n';

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';

import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { DeviceFilterToolbar } from './DeviceFilterToolbar';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: { totalCount: 0 } }) })),
}));

const SITE = '11111111-1111-1111-1111-111111111111';
const chip = (condition: FilterCondition) => {
  render(
    <DeviceFilterToolbar
      value={{ operator: 'AND', conditions: [condition] }}
      onChange={vi.fn()}
      listFilters={{ search: '' }}
      onListFiltersChange={vi.fn()}
      sites={[{ id: SITE, name: 'HQ' }]}
      supports={completeConditionsOnly('This condition has no value')}
    />,
  );
  return screen.getByTestId(`filter-chip-${condition.field}`);
};

// #14387: the list leaves a condition with no value out of its query
// (withoutIncompleteConditions), so its chip must not read as if it applied
// ("Site is"): it says it is not applied yet, as a value-less draft is never
// added to the filter (shared/filter/conditionIsReady).
describe('DeviceFilterToolbar: a condition the list does not apply', () => {
  it.each<[string, FilterCondition]>([
    ['a site with none picked', { field: 'siteId', operator: 'equals', value: '' }],
    ['an empty site list', { field: 'siteId', operator: 'in', value: [] }],
    ['blank text', { field: 'hostname', operator: 'equals', value: '  ' }],
    ['a number not typed', { field: 'metrics.cpuPercent', operator: 'greaterThan', value: Number.NaN }],
    ['a duration with no amount', { field: 'lastSeenAt', operator: 'withinLast', value: { amount: Number.NaN, unit: 'days' } }],
  ])('%s reads as not applied', (_, condition) => {
    const button = chip(condition);
    expect(button.getAttribute('data-applied')).toBe('false');
    expect(button).toHaveTextContent(/no value yet/i);
    // The list is held meanwhile, and the bar says why.
    expect(screen.getByTestId('device-filter-reasons')).toHaveTextContent('This condition has no value');
  });

  it.each<[string, FilterCondition, string]>([
    ['a picked site', { field: 'siteId', operator: 'equals', value: SITE }, 'Site is HQ'],
    ['a value-less operator', { field: 'siteId', operator: 'isNull', value: '' }, 'Site is null'],
    ['a false yes/no', { field: 'isHeadless', operator: 'equals', value: false }, 'Headless is No'],
    ['a zero', { field: 'metrics.cpuPercent', operator: 'greaterThan', value: 0 }, 'CPU % > 0'],
  ])('%s reads as applied', (_, condition, text) => {
    const button = chip(condition);
    expect(button.getAttribute('data-applied')).toBe('true');
    expect(button).toHaveTextContent(text);
  });
});
