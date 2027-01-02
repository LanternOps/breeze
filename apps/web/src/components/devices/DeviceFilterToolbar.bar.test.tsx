/**
 * The device lists' filter bar: the shared bar with the device catalog, the
 * custom fields, the device groups and the device pickers in it (#14887).
 */
import '@/lib/i18n';
import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { DeviceFilterToolbar, type DeviceFilterToolbarProps } from './DeviceFilterToolbar';
import { PageFilterFieldsContext } from './pageFilterFields';
import { V2_FILTER_FIELDS } from './filterFields';
import { completeConditionsOnly } from '../shared/filter/completeConditionsOnly';
import { unreadableValue } from '../shared/list/listFilterCodec';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '../../stores/customFieldDefinitions';
import { i18n } from '@/lib/i18n';
import { securityFilterField } from '../security/securityDeviceList';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const windows = { field: 'osType', operator: 'equals', value: 'windows' } as const;
const DEFAULT_KEY = 'breeze.devices.defaultView';

const damagedRule = and(windows, { field: 'hostname', operator: 'resembles', value: 'web' } as never);
const groupRow = (id: string, filterConditions: FilterConditionGroup) => ({
  id, orgId: 'org-1', ownerScope: 'organization', name: `Group ${id}`, type: 'dynamic', filterConditions, evaluation: null, createdByMe: true, updatedAt: '2026-12-01T00:00:00Z',
});

const seen = { filter: null as FilterConditionGroup | null, sets: [] as unknown[][] };

/** A list that keeps the bar's filter as `useListHashState` does. */
function Host({ initial = null, ...props }: Partial<DeviceFilterToolbarProps> & { initial?: FilterConditionGroup | null }) {
  const [filter, setFilter] = useState(initial);
  const [raw, setRaw] = useState<string | undefined>();
  const [search, setSearch] = useState('');
  seen.filter = filter;
  return (
    <DeviceFilterToolbar
      value={filter}
      onChange={(...args) => {
        seen.sets.push(args);
        const held = args[1]?.stored ? unreadableValue(args[0]) : null;
        setRaw(held ?? undefined);
        setFilter(held ? null : args[0]);
      }}
      unreadable={raw !== undefined}
      unreadableFilter={raw}
      listFilters={{ search }}
      onListFiltersChange={(next) => setSearch(next.search)}
      {...props}
    />
  );
}

function narrowWindow() {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('max-width'), addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  vi.clearAllMocks();
  seen.filter = null;
  seen.sets = [];
  window.localStorage.clear();
  window.history.replaceState(null, '', '/devices');
  useAuthStore.setState({ user: { permissions: [{ resource: 'devices', action: 'write' }] } as never });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [] } as never);
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} } as never);
  mockFetch.mockImplementation(async (url) => {
    const path = String(url);
    if (path === '/custom-fields') return response({ data: [{ id: 'cf', orgId: null, partnerId: 'p', name: 'Asset tag', fieldKey: 'asset_tag', type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null }], total: 1 });
    if (path.startsWith('/device-groups')) return response({ data: [groupRow('g-ok', and(windows)), groupRow('g-bad', damagedRule)] });
    if (path === '/filters/preview') return response({ data: { totalCount: 7 } });
    return response({ data: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('a group condition in Advanced', () => {
  it('draws the group picker', () => {
    render(<Host initial={and({ field: 'groupId', operator: 'in', value: [] })} groups={[{ id: '33333333-3333-3333-3333-333333333333', name: 'Domain Controllers', type: 'static', deviceCount: 2 }]} />);
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    const picker = within(screen.getByTestId('device-filter-advanced-panel')).getByTestId('filter-group-picker');
    expect(picker).toHaveTextContent('Domain Controllers');
  });
});

describe('a rule with two groups', () => {
  const A = { field: 'groupId', operator: 'equals', value: 'g-ok' } as const;
  const B: FilterCondition = { field: 'groupId', operator: 'in', value: ['g-bad'] };

  it('stays as it is, in value and in order, when a quick filter is pressed and pressed again', () => {
    render(<Host initial={and(A, windows, B)} />);
    const chip = within(screen.getByTestId('quick-add-chips')).getAllByRole('button')[0]!;
    fireEvent.click(chip);
    expect(seen.filter!.conditions.slice(0, 3)).toEqual([A, windows, B]);
    expect(seen.filter!.conditions).toHaveLength(4);
    fireEvent.click(chip);
    expect(seen.filter).toEqual(and(A, windows, B));
  });

  it('stays when another condition is added, edited or removed', () => {
    render(<Host initial={and(A, windows, B)} />);
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-isHeadless'));
    expect(seen.filter!.conditions.slice(0, 3)).toEqual([A, windows, B]);
    fireEvent.click(screen.getByTestId('filter-chip-osType'));
    fireEvent.change(within(screen.getByRole('dialog')).getAllByRole('combobox')[0]!, { target: { value: 'notEquals' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Apply' }));
    expect(seen.filter!.conditions.filter((c) => 'field' in c && c.field === 'groupId')).toEqual([A, B]);
    fireEvent.click(screen.getByTestId('filter-chip-remove-osType'));
    expect(seen.filter!.conditions.slice(0, 2)).toEqual([A, B]);
  });
});

describe('the fields offered', () => {
  it('offers the device catalog, the page’s own fields and custom fields', async () => {
    const firewall = securityFilterField('firewallEnabled', 'Firewall', 'boolean');
    render(
      <PageFilterFieldsContext.Provider value={[firewall]}>
        <Host supports={completeConditionsOnly('No value')} />
      </PageFilterFieldsContext.Provider>,
    );
    fireEvent.click(screen.getByTestId('filter-more-button'));
    await screen.findByTestId('filter-add-field-custom.asset_tag');
    const offered = [...document.querySelectorAll('[data-testid^="filter-add-field-"]')].map((el) => el.getAttribute('data-testid')!.slice('filter-add-field-'.length));
    expect(offered.sort()).toEqual([firewall.key, ...V2_FILTER_FIELDS.map((f) => f.key), 'custom.asset_tag'].sort());
  });

  it('names the catalog’s fields and categories in the reader’s language', async () => {
    const { applyLocale } = await import('@/lib/i18n');
    await applyLocale('de-DE');
    try {
      render(<Host initial={and(windows)} />);
      fireEvent.click(screen.getByTestId('filter-more-button'));
      const label = (key: string) => i18n.t(/* i18n-dynamic */ `devices:filterAddDropdown.${key}`, { lng: 'de-DE' });
      expect(screen.getByTestId('filter-add-field-siteId')).toHaveTextContent(label('fields.siteId'));
      expect(screen.getByRole('region', { name: label('categories.network') })).toBeInTheDocument();
    } finally {
      await applyLocale('en');
    }
  });

  it('every operator of the catalog stays on offer although a value-less condition is refused', () => {
    render(<Host initial={and({ field: 'lastSeenAt', operator: 'isNull', value: '' })} supports={completeConditionsOnly('No value')} />);
    fireEvent.click(screen.getByTestId('filter-chip-lastSeenAt'));
    const operators = within(screen.getByRole('dialog')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);
    expect(operators).toEqual(expect.arrayContaining(V2_FILTER_FIELDS.find((f) => f.key === 'lastSeenAt')!.operators));
  });
});

describe('the device pickers', () => {
  const sites = [{ id: 'site-1', orgId: 'org-1', name: 'Head office' }, { id: 'site-2', orgId: 'org-1', name: 'Depot' }] as never;

  it('a site is picked by name, in the chip and in Advanced', async () => {
    render(<Host sites={sites} />);
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-siteId'));
    fireEvent.click(screen.getByTestId('filter-site-picker-option-site-2'));
    fireEvent.click(screen.getByTestId('filter-chip-apply'));
    expect(seen.filter).toEqual(and({ field: 'siteId', operator: 'in', value: ['site-2'] }));
    expect(screen.getByTestId('filter-chip-siteId')).toHaveTextContent('Site is any of Depot');
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    fireEvent.click(screen.getByTestId('filter-site-picker-option-site-1'));
    expect(seen.filter).toEqual(and({ field: 'siteId', operator: 'in', value: ['site-2', 'site-1'] }));
  });

  it('software is found on the server as the user types', () => {
    const onSoftwareSearch = vi.fn();
    render(<Host softwareOptions={['7-Zip']} onSoftwareSearch={onSoftwareSearch} />);
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-software.installed'));
    fireEvent.change(screen.getByTestId('filter-software-search'), { target: { value: 'zip' } });
    expect(onSoftwareSearch).toHaveBeenCalledWith('zip');
    fireEvent.click(screen.getByTestId('filter-software-option-7-Zip'));
    fireEvent.click(screen.getByTestId('filter-chip-apply'));
    expect(screen.getByTestId('filter-chip-software.installed')).toHaveTextContent('Software installed: any of 7-Zip');
  });

  it('says when the software on the server could not be read', () => {
    render(<Host softwareOptions={[]} softwareFailed onSoftwareSearch={vi.fn()} />);
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-software.installed'));
    expect(screen.getByText(/The programs could not be loaded/)).toBeInTheDocument();
  });
});

describe('the count of matching devices', () => {
  it('draws the device preview footer', async () => {
    render(<Host initial={and(windows)} />);
    fireEvent.click(screen.getByTestId('filter-chip-osType'));
    expect(await screen.findByText('~7 devices match', undefined, { timeout: 3000 })).toBeInTheDocument();
    const body = mockFetch.mock.calls.find(([url]) => url === '/filters/preview')![1]!.body as string;
    expect(JSON.parse(body).conditions).toEqual(and(windows));
  });
});

describe('device groups', () => {
  it('a chosen group is a groupId condition, as today', async () => {
    render(<Host />);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId('device-group-menu-apply-g-ok'));
    expect(seen.filter).toEqual(and({ field: 'groupId', operator: 'equals', value: 'g-ok' }));
  });

  it('a filter is not saved as a group while the rows are of another one', async () => {
    render(<Host initial={and(windows)} rowsCurrent={false} />);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const save = await screen.findByTestId('device-group-menu-save-as-group');
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('title', i18n.t('devices:deviceGroupMenu.waitForList'));
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.getByTestId('filter-add-new-group')).toBeDisabled();
  });

  it('"Edit rule" on a rule that cannot be read loads and saves nothing until it is edited', async () => {
    render(<Host />);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId('device-group-menu-edit-rule-g-bad'));
    expect(seen.sets).toEqual([[damagedRule, { stored: true }]]);
    expect(seen.filter).toBeNull();
    expect(within(screen.getByTestId('device-filter-advanced-panel')).getByRole('alert')).toHaveTextContent('Hostname');
    // The menu offers no change of the group yet.
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(screen.queryByTestId('device-group-menu-editing')).toBeNull();
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    // An edit applies the rest, and the menu still knows which group it is.
    fireEvent.change(within(screen.getByTestId('device-filter-advanced-panel')).getByTestId('value-enum-select'), { target: { value: 'linux' } });
    expect(seen.filter).toEqual(and({ ...windows, value: 'linux' }));
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(screen.getByTestId('device-group-menu-editing')).toHaveTextContent('Group g-bad');
    expect(screen.getByTestId('device-group-menu-update-group')).toBeInTheDocument();
    expect(mockFetch.mock.calls.filter(([, init]) => init?.method === 'PATCH' || init?.method === 'PUT')).toEqual([]);
  });
});

describe('below sm', () => {
  it('Add filter, Groups and Advanced open from one Filters button', async () => {
    narrowWindow();
    render(<Host initial={and(windows)} />);
    expect(screen.getByTestId('device-filter-search')).toBeInTheDocument();
    for (const id of ['filter-more-button', 'device-group-menu-button', 'filter-advanced-toggle']) expect(screen.queryByTestId(id)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Filters (1 active)' }));
    const drawer = within(screen.getByRole('dialog', { name: 'Filters' }));
    for (const id of ['filter-more-button', 'device-group-menu-button', 'filter-advanced-toggle']) expect(drawer.getByTestId(id)).toBeInTheDocument();
  });

  it('the default group applies with the drawer closed, once', async () => {
    narrowWindow();
    window.localStorage.setItem(DEFAULT_KEY, 'g-ok');
    render(<Host />);
    await waitFor(() => expect(seen.filter).toEqual(and({ field: 'groupId', operator: 'equals', value: 'g-ok' })));
    await userEvent.click(screen.getByTestId('filter-clear-all'));
    expect(seen.filter).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
    expect(await screen.findByTestId('device-group-menu-button')).toBeInTheDocument();
    expect(seen.filter).toBeNull();
  });

  it('the group being edited is still known after the drawer closes', async () => {
    narrowWindow();
    render(<Host />);
    const open = () => userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    await open();
    await userEvent.click(screen.getByTestId('device-group-menu-button'));
    await userEvent.click(await screen.findByTestId('device-group-menu-edit-rule-g-ok'));
    await userEvent.click(screen.getByTestId('device-filter-drawer-close'));
    await open();
    await userEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(screen.getByTestId('device-group-menu-editing')).toHaveTextContent('Group g-ok');
  });

  it('Save as group closes the drawer under the dialog it opens', async () => {
    narrowWindow();
    render(<Host initial={and(windows)} />);
    await userEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    await userEvent.click(screen.getByTestId('device-group-menu-button'));
    await userEvent.click(await screen.findByTestId('device-group-menu-save-as-group'));
    expect(screen.queryByTestId('device-filter-drawer')).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });
});
