import { act, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceFactsAnswer, DeviceListQuery } from '@breeze/shared';

import '../../../lib/i18n';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { forgetDeviceFacts } from '../facts/useDeviceFacts';
import { DeviceListView } from './DeviceListView';
import { json, serveDeviceList, summary } from './deviceListTestKit';

// "Folder backup" with its real column (#15690): it sorts by `onedrive.kfmShare`,
// a sort key of the OneDrive family that is no fact of its own.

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
const SORT = { key: 'onedrive.kfmShare', dir: 'desc' } as const;
let queries: DeviceListQuery[];
let answer: DeviceFactsAnswer;

const open = (hash: string) => {
  window.history.replaceState(null, '', `/devices${hash}`);
  render(<DeviceListView listId="factSorts.test" context={{ scope: 'all' }} handlers={{}} messagingEnabled={false} defaultColumns={['hostname', 'status']} />);
};
const settled = async () => {
  await screen.findAllByText('host-1');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
};
const header = () => screen.queryByRole('columnheader', { name: /^Folder backup/ });

beforeEach(() => {
  window.localStorage.clear();
  forgetDeviceFacts();
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
  answer = {
    families: { onedrive: { list: true, group: false } },
    searchAlso: [],
    limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false },
  };
  fetchMock.mockReset();
  queries = serveDeviceList(
    fetchMock,
    (query) => ({ rows: [summary(1, query.include ? { projections: { onedrive: null } } : {})], total: 1, classCounts: { agent: 1, network: 1, manual: 1 } }),
    (url) => (url === '/devices/query/fields' ? json(answer) : url.startsWith('/device-groups') ? json({ data: [] }) : undefined),
  ).queries;
});

describe('sorted by Folder backup', () => {
  it('a link with the column hidden reads the projection the sort needs', async () => {
    open('#sort=onedrive.kfmShare.desc');
    await settled();
    expect(header()).toBeNull();
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ sort: SORT, include: [{ name: 'onedrive', args: {} }] });
    expect(window.location.hash).toContain('sort=onedrive.kfmShare.desc');
  });

  it.each([true, false])('class All can be sorted by it exactly when limits.classAllSort is true: %s', async (classAllSort) => {
    answer.limits.classAllSort = classAllSort;
    open('#class=all&show=onedrive&sort=onedrive.kfmShare.desc');
    await settled();
    await waitFor(() => expect(header()).not.toBeNull());
    expect(queries).toHaveLength(1);
    expect(queries[0]!.include).toEqual([{ name: 'onedrive', args: {} }]);
    expect(queries[0]!.sort).toEqual(classAllSort ? SORT : undefined);
    expect(within(header()!).queryAllByRole('button')).toHaveLength(classAllSort ? 1 : 0);
    expect(window.location.hash.includes('sort=onedrive.kfmShare')).toBe(classAllSort);
  });
});
