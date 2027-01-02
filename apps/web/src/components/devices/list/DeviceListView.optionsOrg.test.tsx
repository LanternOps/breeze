import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore, type FetchWithAuthOptions } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { useCustomFieldDefinitionsStore } from '../../../stores/customFieldDefinitions';
import type { DeviceListContext } from '../../../lib/deviceList/deviceListClient';
import { DeviceListView } from './DeviceListView';
import { json, serveDeviceList, summary } from './deviceListTestKit';

// The filter toolbar's option lists (custom fields, device groups, saved
// filters) are read for the list's organization (#14214): the one the list is
// pinned to when it has one, else the organization switcher's.

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const RECORD_ORG = '00000000-0000-4000-8000-0000000000aa';
const SWITCHER_ORG = '00000000-0000-4000-8000-0000000000bb';

/** One option of each kind per organization, named after it. */
function optionsFor(org: string | null) {
  const tag = org === RECORD_ORG ? 'record' : org === SWITCHER_ORG ? 'switcher' : 'all';
  return {
    customFields: [
      {
        id: `cf-${tag}`,
        orgId: org,
        partnerId: null,
        name: `Field of ${tag}`,
        fieldKey: `${tag}_field`,
        type: 'text',
        options: null,
        required: false,
        defaultValue: null,
        deviceTypes: null,
      },
    ],
    groups: [
      {
        id: `00000000-0000-4000-8000-0000000000${tag === 'record' ? 'a1' : tag === 'switcher' ? 'b1' : 'c1'}`,
        name: `Group of ${tag}`,
        type: 'dynamic',
        ownerScope: 'organization',
        orgId: org,
        partnerId: null,
        siteId: null,
        deviceCount: 0,
        filterConditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] },
      },
    ],
  };
}

const OPTION_PATHS = ['/custom-fields', '/device-groups?ownerScope=all', '/filters'] as const;

/**
 * The organization a request runs in, as `fetchWithAuth` decides it: the
 * caller's `orgIdOverride`, else the switcher's organization (null for All
 * organizations).
 */
function orgOf(init: unknown): string | null {
  const override = (init as FetchWithAuthOptions | undefined)?.orgIdOverride;
  if (override !== undefined) return override;
  return useOrgStore.getState().currentOrgId ?? null;
}

function serve() {
  const optionReads: Array<{ path: string; org: string | null }> = [];
  serveDeviceList(fetchMock, () => ({ rows: [summary(1)], total: 1 }));
  const listImpl = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if ((OPTION_PATHS as readonly string[]).includes(path)) {
      const org = orgOf(init);
      optionReads.push({ path, org });
      const options = optionsFor(org);
      if (path === '/custom-fields') return json({ data: options.customFields });
      if (path === '/filters') return json({ data: [] });
      return json({ data: options.groups });
    }
    return listImpl(url, init);
  });
  return optionReads;
}

function renderList(context: DeviceListContext) {
  return render(<DeviceListView context={context} handlers={{}} messagingEnabled={false} />);
}

async function expectEveryOptionReadIn(optionReads: Array<{ path: string; org: string | null }>, org: string | null) {
  await waitFor(() => {
    for (const path of OPTION_PATHS) expect(optionReads.map((r) => r.path), path).toContain(path);
  });
  for (const read of optionReads) expect(read.org, read.path).toBe(org);
}

function expectNoOverride() {
  for (const [url, init] of fetchMock.mock.calls) {
    if ((OPTION_PATHS as readonly string[]).includes(String(url))) {
      expect((init as FetchWithAuthOptions | undefined)?.orgIdOverride, String(url)).toBeUndefined();
    }
  }
}

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/devices');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

describe('DeviceListView: the organization the filter options are read for (#14214)', () => {
  it('a list pinned to an organization reads custom fields, device groups and saved filters for it, not the switcher\'s', async () => {
    useOrgStore.setState({ currentOrgId: SWITCHER_ORG, allOrgs: false } as never);
    const optionReads = serve();
    renderList({ scope: 'org', orgId: RECORD_ORG });
    await screen.findAllByText('host-1');
    await expectEveryOptionReadIn(optionReads, RECORD_ORG);

    // What the user is offered: the pinned organization's groups and custom fields.
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const menu = await screen.findByTestId('device-group-menu');
    expect(await within(menu).findByText('Group of record')).toBeInTheDocument();
    expect(within(menu).queryByText('Group of switcher')).toBeNull();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(await screen.findByTestId('filter-add-field-custom.record_field')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-add-field-custom.switcher_field')).toBeNull();
  });

  it('a list that follows the switcher (the Devices page) reads its options for the switcher\'s organization', async () => {
    useOrgStore.setState({ currentOrgId: SWITCHER_ORG, allOrgs: false } as never);
    const optionReads = serve();
    // DevicesPage passes the switcher's organization as the list context
    // (DevicesPage.listV2.test.tsx, "passes the organization scope ...").
    renderList({ scope: 'org', orgId: SWITCHER_ORG });
    await screen.findAllByText('host-1');
    await expectEveryOptionReadIn(optionReads, SWITCHER_ORG);
    // The reads are the ones the page made before: none names an organization
    // of its own, so each runs in the switcher's scope.
    expectNoOverride();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(await screen.findByTestId('filter-add-field-custom.switcher_field')).toBeInTheDocument();
  });

  it('a list over all organizations reads its options for all of them, whatever organization the switcher names', async () => {
    useOrgStore.setState({ currentOrgId: SWITCHER_ORG, allOrgs: false } as never);
    const optionReads = serve();
    renderList({ scope: 'all' });
    await screen.findAllByText('host-1');
    await expectEveryOptionReadIn(optionReads, null);
    fireEvent.click(screen.getByTestId('device-group-menu-button'));
    const menu = await screen.findByTestId('device-group-menu');
    expect(await within(menu).findByText('Group of all')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(await screen.findByTestId('filter-add-field-custom.all_field')).toBeInTheDocument();
    expect(screen.queryByTestId('filter-add-field-custom.switcher_field')).toBeNull();
  });

  it('a list over all organizations makes the reads it made before while the switcher names none', async () => {
    const optionReads = serve();
    renderList({ scope: 'all' });
    await screen.findAllByText('host-1');
    await expectEveryOptionReadIn(optionReads, null);
    expectNoOverride();
  });

  it('a pinned list keeps its options when the switcher moves to another organization', async () => {
    useOrgStore.setState({ currentOrgId: SWITCHER_ORG, allOrgs: false } as never);
    const optionReads = serve();
    renderList({ scope: 'org', orgId: RECORD_ORG });
    await screen.findAllByText('host-1');
    await expectEveryOptionReadIn(optionReads, RECORD_ORG);
    const readsBefore = optionReads.length;
    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never));
    await new Promise((r) => setTimeout(r, 20));
    // Nothing is read for the switcher's new scope; the pinned organization's
    // options are kept.
    for (const read of optionReads) expect(read.org, read.path).toBe(RECORD_ORG);
    expect(optionReads.length).toBe(readsBefore);
    fireEvent.click(screen.getByTestId('filter-more-button'));
    expect(await screen.findByTestId('filter-add-field-custom.record_field')).toBeInTheDocument();
  });
});
