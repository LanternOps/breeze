import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { decodeListFilter, encodeListFilter } from '../../shared/list/listFilterCodec';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { json, serveDeviceList, summary } from './deviceListTestKit';

// A device list and its real filter bar (#14887).

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'devices-list-v2';
const and = (...conditions: FilterConditionGroup['conditions']): FilterConditionGroup => ({ operator: 'AND', conditions });
const ONLINE = { field: 'status', operator: 'equals', value: 'online' } as const;
const BLANK = { field: 'hostname', operator: 'contains', value: '' } as const;
const GROUP = 'aaaaaaaa-0000-4000-8000-000000000001';

const hashFilter = () => {
  const raw = new URLSearchParams(window.location.hash.slice(1)).get('filters');
  return raw ? decodeListFilter(raw) : null;
};
const open = (hash: string, props: Partial<DeviceListViewProps> = {}) => {
  window.history.replaceState(null, '', `/devices${hash}`);
  return render(<DeviceListView context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} {...props} />);
};
let queries: ReturnType<typeof serveDeviceList>['queries'];

beforeEach(() => {
  fetchMock.mockReset();
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  queries = serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 })).queries;
  const list = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).startsWith('/device-groups')) {
      return json({ data: [{ id: GROUP, name: 'Odd rule', type: 'dynamic', ownerScope: 'organization', orgId: 'org-1', filterConditions: and(ONLINE, { field: 'hostname', operator: 'resembles', value: 'x' } as never), evaluation: null, createdByMe: true }] });
    }
    return list(url, init);
  });
});

describe('a filter from a link', () => {
  it.each([
    ['#filters=', and(ONLINE, BLANK)],
    ['#filtersV2=', and(ONLINE, BLANK)],
    ['#filters=', and(ONLINE, { operator: 'OR', conditions: [BLANK] })],
  ])('with an empty value holds the list (%s)', async (key, filter) => {
    open(`${key}${encodeListFilter(filter)}`);
    expect(await screen.findByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(queries).toHaveLength(0);
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
    // The bar says which condition, and why.
    expect(screen.getByTestId('device-filter-reasons')).toBeInTheDocument();
    expect(hashFilter()).toEqual(filter);
  });

  it('giving the condition its value, or removing it, loads the list', async () => {
    open(`#filters=${encodeListFilter(and(ONLINE, BLANK))}`);
    await screen.findByTestId(`${LIST}-state-unreadable`);
    fireEvent.click(screen.getByTestId('filter-chip-remove-hostname'));
    await screen.findAllByText('host-1');
    expect(queries[0]!.filter).toEqual(and(ONLINE));
  });

  it('a row still being built in the bar does not hold it', async () => {
    open(`#filters=${encodeListFilter(and(ONLINE))}`);
    await screen.findAllByText('host-1');
    const asked = queries.length;
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    fireEvent.click(within(screen.getByTestId('device-filter-advanced-panel')).getByRole('button', { name: 'Condition' }));
    expect(screen.queryByTestId(`${LIST}-state-unreadable`)).toBeNull();
    expect(hashFilter()).toEqual(and(ONLINE));
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-hostname'));
    expect(screen.queryByTestId(`${LIST}-state-unreadable`)).toBeNull();
    expect(queries).toHaveLength(asked);
  });
});

describe('the bar in the list', () => {
  it('an organization list offers no organization filter', async () => {
    open('', { context: { scope: 'org', orgId: '00000000-0000-4000-8000-0000000000aa' } });
    await screen.findAllByText('host-1');
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.queryByTestId('filter-add-field-orgId')).toBeNull();
    expect(screen.getByTestId('filter-add-field-siteId')).toBeInTheDocument();
  });

  it('a field the preset pins is not offered, and the preset is named once', async () => {
    open('', { preset: { filter: and(ONLINE), label: 'Online now' } });
    await screen.findAllByText('host-1');
    expect(screen.getAllByText('Online now')).toHaveLength(1);
    expect(screen.getByTestId('active-filter-chips')).toContainElement(screen.getByTestId(`${LIST}-preset`));
    expect(screen.queryByTestId('quick-add-offline')).toBeNull();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(screen.queryByTestId('filter-add-field-status')).toBeNull();
  });

  it('a search waits once', async () => {
    open('');
    await screen.findAllByText('host-1');
    fireEvent.change(screen.getByTestId('device-filter-search'), { target: { value: 'web' } });
    // At once in the list's own state and link; the list itself waits before it asks.
    expect(window.location.hash).toContain('q=web');
    await waitFor(() => expect(queries.at(-1)!.search).toBe('web'));
  });

  it('a filter cannot be saved as a group until its rows are shown', async () => {
    open(`#filters=${encodeListFilter(and(ONLINE))}`);
    fireEvent.click(await screen.findByTestId('device-group-menu-button'));
    const save = () => screen.findByTestId('device-group-menu-save-as-group');
    await waitFor(async () => expect(await save()).toBeEnabled());
    fireEvent.click(screen.getByTestId('quick-add-servers'));
    expect(await save()).toBeDisabled();
    await waitFor(async () => expect(await save()).toBeEnabled());
  });

  it('a group’s rule that cannot be read holds the list, and Advanced says what could not be read', async () => {
    open('');
    await screen.findAllByText('host-1');
    const asked = queries.length;
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId(`device-group-menu-edit-rule-${GROUP}`));
    expect(screen.getByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    const panel = within(screen.getByTestId('device-filter-advanced-panel'));
    expect(panel.getByRole('alert')).toHaveTextContent('Hostname');
    expect(queries).toHaveLength(asked);
    act(() => { fireEvent.change(panel.getByTestId('value-enum-select'), { target: { value: 'offline' } }); });
    await waitFor(() => expect(queries.length).toBeGreaterThan(asked));
    expect(queries.at(-1)!.filter).toEqual(and({ ...ONLINE, value: 'offline' }));
  });
});
