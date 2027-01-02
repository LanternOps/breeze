import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { DeviceListView } from './DeviceListView';
import { summary, uuid } from './deviceListTestKit';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../../lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
vi.mock('../../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('../DeviceFilterToolbar', () => ({
  DeviceFilterToolbar: () => <div data-testid="toolbar-stub" />,
}));

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'static-list';
const ROWS = [summary(1, { hostname: 'alpha', status: 'online' }), summary(2, { hostname: 'bravo', status: 'online' })];

function renderStatic(props: Partial<Parameters<typeof DeviceListView>[0]> = {}) {
  return render(
    <DeviceListView
      listId="static-test"
      context={{ scope: 'all' }}
      staticRows={ROWS}
      defaultColumns={['hostname', 'status']}
      handlers={{}}
      messagingEnabled={false}
      testId={LIST}
      {...props}
    />,
  );
}

describe('DeviceListView with static rows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/devices/x');
    window.localStorage.clear();
    useAuthStore.setState({
      user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
    } as never);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  });

  it('draws the rows it is given without reading the server, and leaves out server-only controls', async () => {
    renderStatic();
    const table = await screen.findByTestId(`${LIST}-table`);
    expect(within(table).getByText('alpha')).toBeInTheDocument();
    expect(within(table).getByText('bravo')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/query'))).toBe(false);
    expect(screen.queryByTestId('toolbar-stub')).toBeNull();
    expect(screen.queryByTestId(`${LIST}-export`)).toBeNull();
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
  });

  it('offers only the page\'s columns in the chooser', async () => {
    renderStatic();
    fireEvent.click(await screen.findByTestId(`${LIST}-columns-trigger`));
    const chooser = await screen.findByTestId(`${LIST}-columns`);
    const ids = within(chooser).getAllByTestId(new RegExp(`^${LIST}-columns-option-`))
      .map((el) => el.getAttribute('data-testid')!.replace(`${LIST}-columns-option-`, ''));
    expect([...new Set(ids)].sort()).toEqual(['hostname', 'status']);
  });

  it('hands a standard action\'s handler the static row it was run on', async () => {
    const connect = vi.fn();
    const onRowsLoaded = vi.fn();
    renderStatic({ handlers: { connect }, onRowsLoaded });
    await waitFor(() => expect(onRowsLoaded).toHaveBeenCalledWith(ROWS));

    const rowId = `agent:${uuid(2)}`;
        // The table and the phone cards both render in jsdom: use the first.
    fireEvent.click((await screen.findAllByTestId(`${LIST}-inline-connect-${rowId}`))[0]!);
    await waitFor(() => expect(connect).toHaveBeenCalledWith([ROWS[1]]));
  });
});
