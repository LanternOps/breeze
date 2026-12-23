// What the Alerts page brings to the shared filter bar (#14888): its editors and the device fields.
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceOption, FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { AlertDevicePicker } from './AlertDevicePicker';
import { AlertFilterBar } from './AlertFilterBar';
import { alertFilterSupports } from './alertFilterQuery';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useCustomFieldDefinitionsStore } from '../../stores/customFieldDefinitions';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const DEVICE = '9a8b7c6d-1111-4222-8333-444455556666';
const OTHER = '9a8b7c6d-1111-4222-8333-444455557777';
const option = (id: string, hostname: string) => ({ id, hostname, displayName: null }) as unknown as DeviceOption;
const OPTIONS = [option(DEVICE, 'web-01'), option(OTHER, 'web-02')];
const fetchMock = vi.mocked(fetchWithAuth);
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const setFilter = vi.fn();
function Host({ conditions, siteId }: { conditions: FilterCondition[]; siteId?: string }) {
  const { t } = useTranslation('alerts');
  const filter: FilterConditionGroup | null = conditions.length ? { operator: 'AND', conditions } : null;
  return (
    <AlertFilterBar
      state={{ filter, search: '', unreadable: false, setFilter, setSearch: vi.fn(), clearFilters: vi.fn() }}
      supports={alertFilterSupports(t, { canReadDevices: true })}
      canReadDevices
      offersDevices
      rowsCurrent
      devices={OPTIONS}
      orgId="org-1"
      site={siteId ? { id: siteId, name: 'North Office' } : undefined}
    />
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle' });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme' }], error: null } as never);
  fetchMock.mockImplementation(async (url) => {
    const path = String(url);
    if (path.startsWith('/devices/options')) {
      return ok({ data: OPTIONS, page: { nextCursor: null, returned: 2, total: 2, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } });
    }
    if (path.startsWith('/custom-fields')) {
      return ok({ data: [{ id: 'cf-1', orgId: null, partnerId: 'p1', name: 'Rack number', fieldKey: 'rack_no', type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null }], total: 1 });
    }
    return ok({ data: [] });
  });
});

describe('AlertFilterBar', () => {
  it('names the device of a device filter, and its editor offers devices by name', async () => {
    render(<Host conditions={[{ field: 'deviceId', operator: 'equals', value: DEVICE }]} />);
    const chip = screen.getByTestId('alert-filter-chip-deviceId');
    expect(chip).toHaveTextContent('web-01');
    expect(chip).not.toHaveTextContent(DEVICE);
    fireEvent.click(chip);
    expect(await screen.findByTestId(`alert-device-picker-option-${DEVICE}`)).toBeChecked();
    expect(setFilter).not.toHaveBeenCalled();
  });

  it.each([
    ['status', { field: 'status', operator: 'in', value: ['active', 'acknowledged'] }],
    ['triggeredAt', { field: 'triggeredAt', operator: 'withinLast', value: { amount: 7, unit: 'days' } }],
    ['a device field', { field: 'device.hostname', operator: 'contains', value: 'web' }],
    ['a site', { field: 'device.siteId', operator: 'equals', value: OTHER }],
    ['a group', { field: 'device.groupId', operator: 'equals', value: OTHER }],
    ['software', { field: 'device.software.installed', operator: 'contains', value: 'Chrome' }],
  ] as [string, FilterCondition][])('drawing the editor never changes the filter: %s', async (_name, condition) => {
    render(<Host conditions={[condition]} />);
    fireEvent.click(screen.getByTestId(`alert-filter-chip-${condition.field}`));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/custom-fields'))).toBe(true));
    expect(setFilter).not.toHaveBeenCalled();
  });

  it('counts the devices of a condition by the catalog’s own key', async () => {
    render(<Host conditions={[{ field: 'device.hostname', operator: 'contains', value: 'web' }]} />);
    fireEvent.click(screen.getByTestId('alert-filter-chip-device.hostname'));
    const preview = () => fetchMock.mock.calls.find(([u]) => String(u) === '/filters/preview');
    await waitFor(() => expect(preview()).toBeDefined());
    expect(JSON.parse(String(preview()![1]!.body)).conditions).toEqual({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] });
  });

  it('chooses an organization by name, and edits the condition under its own key', async () => {
    render(<Host conditions={[{ field: 'device.orgId', operator: 'in', value: ['org-9'] }]} />);
    fireEvent.click(screen.getByTestId('alert-filter-chip-device.orgId'));
    const editor = within(await screen.findByRole('dialog'));
    const acme = editor.getByTestId('filter-org-picker-option-org-1');
    expect(acme).toHaveTextContent('Acme');
    fireEvent.click(acme);
    fireEvent.click(editor.getByRole('button', { name: 'Apply' }));
    expect(setFilter.mock.calls.at(-1)![0]).toEqual({ operator: 'AND', conditions: [{ field: 'device.orgId', operator: 'in', value: ['org-9', 'org-1'] }] });
  });

  it('offers only the devices of the organization and the site in view', async () => {
    render(<Host conditions={[{ field: 'deviceId', operator: 'equals', value: DEVICE }]} siteId="site-7" />);
    fireEvent.click(screen.getByTestId('alert-filter-chip-deviceId'));
    await screen.findByTestId(`alert-device-picker-option-${DEVICE}`);
    const asked = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/devices/options')).map((u) => new URLSearchParams(u.split('?')[1]));
    expect(asked.length).toBeGreaterThan(0);
    for (const params of asked) {
      expect(params.get('orgId')).toBe('org-1');
      expect(params.get('siteId')).toBe('site-7');
    }
  });

  it('offers a custom field once its definition is there', async () => {
    render(<Host conditions={[]} />);
    fireEvent.click(screen.getByTestId('alert-filter-add'));
    expect(await screen.findByTestId('alert-filter-field-device.custom.rack_no')).toHaveTextContent('Rack number');
  });
});

describe('AlertDevicePicker', () => {
  it('changes nothing until a device is chosen, and then hands on its id', async () => {
    const onChange = vi.fn();
    render(<AlertDevicePicker value="" onChange={onChange} />);
    const second = await screen.findByTestId(`alert-device-picker-option-${OTHER}`);
    fireEvent.change(screen.getByTestId('alert-device-picker-search'), { target: { value: 'web' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(second);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it('says that the devices could not be read, and tries again', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) } as unknown as Response);
    render(<AlertDevicePicker value="" onChange={vi.fn()} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const before = fetchMock.mock.calls.length;
    fireEvent.click(retry);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });
});
