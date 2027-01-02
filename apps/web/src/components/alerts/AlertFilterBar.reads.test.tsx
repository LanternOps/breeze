// The custom fields name what the filter can take: read when a menu lists them or a chip shows one.
import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';
import { AlertFilterBar } from './AlertFilterBar';
import { supportsAnyFilter } from '../shared/filter/types';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useCustomFieldDefinitionsStore } from '../../stores/customFieldDefinitions';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);
const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/custom-fields')).length;

async function mount(conditions: FilterCondition[] = []) {
  render(
    <AlertFilterBar
      state={{ filter: conditions.length ? { operator: 'AND', conditions } : null, search: '', unreadable: false, setFilter: vi.fn(), setSearch: vi.fn(), clearFilters: vi.fn() }}
      supports={supportsAnyFilter}
      canReadDevices
      offersDevices
      rowsCurrent
      devices={[]}
    />,
  );
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' });
  fetchMock.mockImplementation(async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).startsWith('/custom-fields')
      ? { data: [{ id: 'cf-1', orgId: null, partnerId: 'p1', name: 'Rack number', fieldKey: 'rack_no', type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null }], total: 1 }
      : { data: [] }),
  }) as unknown as Response);
});

it('reads no custom field until a menu opens, then once, and lists it', async () => {
  await mount();
  expect(reads()).toBe(0);
  fireEvent.click(screen.getByTestId('alert-filter-add'));
  expect(await screen.findByTestId('alert-filter-field-device.custom.rack_no')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('alert-filter-add'));
  fireEvent.click(screen.getByTestId('alert-filter-add'));
  await act(async () => {});
  expect(reads()).toBe(1);
});

it('reads them when Advanced opens', async () => {
  await mount();
  fireEvent.click(screen.getByTestId('alert-filter-advanced'));
  await act(async () => {});
  expect(reads()).toBe(1);
});

it('reads them at once for a filter that names one', async () => {
  await mount([{ field: 'device.custom.rack_no', operator: 'contains', value: '12' }]);
  expect(reads()).toBe(1);
  expect(screen.getByTestId('alert-filter-chip-device.custom.rack_no')).toHaveTextContent('Rack number');
});
