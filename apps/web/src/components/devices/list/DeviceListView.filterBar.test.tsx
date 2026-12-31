import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const SOFTWARE_GROUP = 'aaaaaaaa-0000-4000-8000-000000000002';
const UNREAD = { field: 'hostname', operator: 'resembles', value: 'x' } as never;
const NO_CHROME = { field: 'software.notInstalled', operator: 'hasAll', value: ['Chrome'] } as FilterConditionGroup['conditions'][number];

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
      return json({ data: [{ id: SOFTWARE_GROUP, name: 'No Chrome', type: 'dynamic', ownerScope: 'organization', orgId: 'org-1', filterConditions: and(NO_CHROME, UNREAD), evaluation: null, createdByMe: true }, { id: GROUP, name: 'Odd rule', type: 'dynamic', ownerScope: 'organization', orgId: 'org-1', filterConditions: and(ONLINE, { field: 'hostname', operator: 'resembles', value: 'x' } as never), evaluation: null, createdByMe: true }] });
    }
    return list(url, init);
  });
});

describe('a filter from a link', () => {
  it.each([
    ['#filters=', and(ONLINE, BLANK)],
    ['#filtersV2=', and(ONLINE, BLANK)],
    ['#filters=', and(ONLINE, { operator: 'OR', conditions: [BLANK] })],
    ['#filters=', and(ONLINE, { ...BLANK, value: [''] } as never)],
    ['#filters=', and(ONLINE, { ...BLANK, operator: 'notIn', value: ['  '] } as never)],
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

describe('a number field chosen in the bar (#13119)', () => {
  const choose = async () => {
    open('');
    await screen.findAllByText('host-1');
    const asked = queries.length;
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-metrics.diskPercent'));
    return asked;
  };
  const box = () => screen.getByTestId('value-number-input');
  const apply = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Apply' }));

  it.each([14, 0])('asks nothing until the number is typed, then once with %d', async (value) => {
    const asked = await choose();
    expect(box()).toHaveFocus();
    expect(screen.getAllByText('host-1').length).toBeGreaterThan(0);
    expect(hashFilter()).toBeNull();
    fireEvent.change(box(), { target: { value: String(value) } });
    await act(async () => {});
    expect(queries).toHaveLength(asked);
    apply();
    const filter = and({ field: 'metrics.diskPercent', operator: 'equals', value });
    await waitFor(() => expect(queries).toHaveLength(asked + 1));
    expect(queries.at(-1)!.filter).toEqual(filter);
    expect(hashFilter()).toEqual(filter);
  });

  it('Escape leaves the list as it was', async () => {
    const asked = await choose();
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByTestId('filter-chip-metrics.diskPercent')).toBeNull();
    await act(async () => {});
    expect(queries).toHaveLength(asked);
    expect(hashFilter()).toBeNull();
  });

  it('a link with 0 loads the list with 0', async () => {
    const filter = and({ field: 'metrics.diskPercent', operator: 'lessThanOrEquals', value: 0 });
    open(`#filters=${encodeListFilter(filter)}`);
    await screen.findAllByText('host-1');
    expect(queries[0]!.filter).toEqual(filter);
  });
});

describe('a link with two conditions without a value', () => {
  const OS = { field: 'osVersion', operator: 'contains', value: '' } as const;
  const WEB = { ...BLANK, value: 'web' };
  const heldAs = async (filter: FilterConditionGroup) => {
    expect(await screen.findByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(queries).toHaveLength(0);
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-table`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-select-all-matching`)).toBeNull();
    if (!screen.queryByTestId('device-group-menu')) fireEvent.click(screen.getByTestId('device-group-menu-button'));
    expect(await screen.findByTestId('device-group-menu-save-as-group')).toBeDisabled();
    expect(hashFilter()).toEqual(filter);
  };
  const panel = () => within(screen.getByTestId('device-filter-advanced-panel'));
  const openAdvanced = async (filter: FilterConditionGroup) => {
    open(`#filters=${encodeListFilter(filter)}`);
    await heldAs(filter);
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
  };
  const emptyInputs = () => panel().getAllByRole('textbox').filter((input) => (input as HTMLInputElement).value === '');

  const flat = and(ONLINE, BLANK, OS);
  const nested = and(ONLINE, BLANK, { operator: 'OR', conditions: [OS] });

  it.each([
    ['side by side', flat, and(ONLINE, WEB, { ...OS, value: '11' })],
    ['one in a nested group', nested, and(ONLINE, WEB, { operator: 'OR', conditions: [{ ...OS, value: '11' }] })],
  ])('filling in one in Advanced applies nothing; filling in both does (%s)', async (_name, filter, whole) => {
    await openAdvanced(filter);
    fireEvent.change(emptyInputs()[0]!, { target: { value: 'web' } });
    await heldAs(filter);
    fireEvent.change(emptyInputs()[0]!, { target: { value: '11' } });
    await waitFor(() => expect(queries).not.toHaveLength(0));
    expect(queries[0]!.filter).toEqual(whole);
  });

  it.each([
    ['side by side', and(BLANK, OS), and(ONLINE, BLANK, OS)],
    ['one in a nested group', and(BLANK, { operator: 'OR', conditions: [OS] }), nested],
  ])('removing one in Advanced applies nothing (%s)', async (_name, alone, withStatus) => {
    for (const filter of [alone, withStatus]) {
      cleanup();
      await openAdvanced(filter);
      const index = filter.conditions.findIndex((c) => c === BLANK);
      fireEvent.click(panel().getAllByTitle('Remove condition')[index]!);
      await heldAs(filter);
    }
  });

  it('a quick filter on another field keeps both of two choices and the one without a value', async () => {
    const filter = and(ONLINE, { ...ONLINE, value: 'offline' }, { ...ONLINE, value: '' });
    open(`#filters=${encodeListFilter(filter)}`);
    await heldAs(filter);
    fireEvent.click(screen.getByTestId('quick-add-servers'));
    await heldAs(and(...filter.conditions, { field: 'deviceRole', operator: 'equals', value: 'server' }));
  });

  it('counts no devices in Advanced while the list is held', async () => {
    await openAdvanced(flat);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.queryByTestId('filter-preview-count')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/filters/preview'))).toEqual([]);
  });
});

describe('opening Advanced changes nothing', () => {
  const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 100); }));
  const rawFilter = () => new URLSearchParams(window.location.hash.slice(1)).get('filters');
  const openAdvanced = async (rows: number) => {
    const before = window.location.hash;
    if (!screen.queryByTestId('device-filter-advanced-panel')) fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    await settle();
    expect(within(screen.getByTestId('device-filter-advanced-panel')).getAllByTitle('Remove condition')).toHaveLength(rows);
    expect(window.location.hash).toBe(before);
  };

  it('for a group’s rule with an operator the field does not take and a part that cannot be read', async () => {
    open('');
    await screen.findAllByText('host-1');
    const asked = queries.length;
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    fireEvent.click(await screen.findByTestId(`device-group-menu-edit-rule-${SOFTWARE_GROUP}`));
    await openAdvanced(1);
    expect(screen.getByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(queries).toHaveLength(asked);
    expect(rawFilter()).toBe(encodeListFilter(and(NO_CHROME, UNREAD)));
  });

  it('for a link with such an operator and a part that cannot be read', async () => {
    const raw = encodeListFilter(and(ONLINE, { field: 'siteId', operator: 'contains', value: 'x' }, UNREAD));
    open(`#filters=${raw}`);
    await screen.findByTestId(`${LIST}-state-unreadable`);
    await openAdvanced(2);
    expect(screen.getByTestId(`${LIST}-state-unreadable`)).toBeInTheDocument();
    expect(queries).toHaveLength(0);
    expect(rawFilter()).toBe(raw);
  });

  it('for a filter with such an operator alone', async () => {
    const raw = encodeListFilter(and(NO_CHROME));
    open(`#filters=${raw}`);
    await screen.findAllByText('host-1');
    const asked = queries.length;
    await openAdvanced(1);
    expect(queries).toHaveLength(asked);
    expect(rawFilter()).toBe(raw);
  });
});

describe('a draft in the bar', () => {
  const follow = (hash: string) => act(() => {
    window.history.replaceState(null, '', `/devices${hash}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  const draft = () => {
    fireEvent.click(screen.getByTestId('filter-more-button'));
    fireEvent.click(screen.getByTestId('filter-add-field-hostname'));
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'web' } });
  };

  it.each([
    ['one that cannot be read', '#filters=!!!'],
    ['another readable one', `#filters=${encodeListFilter(and({ ...ONLINE, value: 'offline' }))}`],
    ['one held for a condition without a value', `#filters=${encodeListFilter(and(ONLINE, { ...BLANK, field: 'osVersion' }))}`],
    ['none', ''],
  ])('goes when the link changes to %s', async (_name, hash) => {
    open(`#filters=${encodeListFilter(and(ONLINE))}`);
    await screen.findAllByText('host-1');
    draft();
    follow(hash);
    expect(screen.queryByRole('dialog')).toBeNull();
    // Its chip goes with it.
    expect(screen.queryByTestId('filter-chip-hostname')).toBeNull();
    fireEvent.mouseDown(document.body);
    expect(window.location.hash).toBe(hash);
  });

  it('does not come back with the filter it was started on', async () => {
    const start = `#filters=${encodeListFilter(and(ONLINE))}`;
    open(start);
    await screen.findAllByText('host-1');
    draft();
    follow('#filters=!!!');
    follow(start);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('goes when the organization changes, also under the same filter', async () => {
    const org = (n: number) => ({ scope: 'org' as const, orgId: `00000000-0000-4000-8000-0000000000a${n}` });
    const view = open('', { context: org(1) });
    await screen.findAllByText('host-1');
    draft();
    view.rerender(<DeviceListView context={org(2)} handlers={{}} messagingEnabled={false} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.mouseDown(document.body);
    expect(hashFilter()).toBeNull();
  });

  it('rows not applied yet and an open edit of a chip go with the organization too', async () => {
    const org = (n: number) => ({ scope: 'org' as const, orgId: `00000000-0000-4000-8000-0000000000a${n}` });
    const filter = and({ ...BLANK, value: 'web' });
    const view = open(`#filters=${encodeListFilter(filter)}`, { context: org(1) });
    await screen.findAllByText('host-1');
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    const panel = within(screen.getByTestId('device-filter-advanced-panel'));
    fireEvent.click(panel.getByRole('button', { name: 'Condition' }));
    fireEvent.click(screen.getByTestId('filter-chip-hostname'));
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'db' } });
    view.rerender(<DeviceListView context={org(2)} handlers={{}} messagingEnabled={false} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(panel.getAllByTitle('Remove condition')).toHaveLength(1);
    fireEvent.mouseDown(document.body);
    expect(hashFilter()).toEqual(filter);
  });

  it('an edit of a chip goes too when the rest of the filter changes under it', async () => {
    open(`#filters=${encodeListFilter(and({ ...BLANK, value: 'web' }))}`);
    await screen.findAllByText('host-1');
    fireEvent.click(screen.getByTestId('filter-chip-hostname'));
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: 'db' } });
    const next = and({ ...BLANK, value: 'web' }, ONLINE);
    follow(`#filters=${encodeListFilter(next)}`);
    fireEvent.mouseDown(document.body);
    expect(hashFilter()).toEqual(next);
  });

  it('a row started in Advanced goes when a link that cannot be read is followed', async () => {
    open('');
    await screen.findAllByText('host-1');
    fireEvent.click(screen.getByTestId('filter-advanced-toggle'));
    const panel = within(screen.getByTestId('device-filter-advanced-panel'));
    fireEvent.click(panel.getByRole('button', { name: 'Condition' }));
    expect(panel.getAllByTitle('Remove condition')).toHaveLength(2);
    follow('#filters=!!!');
    expect(panel.getAllByTitle('Remove condition')).toHaveLength(1);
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
