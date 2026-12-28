/** What a form around the list is told about the ticks. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Mock } from 'vitest';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: async () => {},
}));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

import { fetchWithAuth } from '../../../stores/auth';
import type { DeviceAction } from './deviceActions';
import { DeviceListView } from './DeviceListView';
import { serveDeviceList, summary, uuid } from './deviceListTestKit';

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/software');
  serveDeviceList(vi.mocked(fetchWithAuth) as unknown as Mock, () => ({ rows: [summary(1), summary(2)], total: 80 }));
});

// Rows can be ticked only where there is something to do with them.
const PAGE_ACTIONS: DeviceAction[] = [{ id: 'pick-add', label: 'Add', appliesTo: () => true, surfaces: ['bulk'], run: async () => {} }];

it('tells each change of the ticks once, also "all matching", and null when the list is gone', async () => {
  const told = vi.fn();
  const { unmount } = render(
    <DeviceListView context={{ scope: 'all' }} handlers={{}} hashPrefix="pick" listId="t.pick" agentOnly messagingEnabled={false} pageActions={PAGE_ACTIONS} onSelectionChange={told} testId="pick" />,
  );
  const table = await screen.findByTestId('pick-table');
  const tick = await within(table).findByRole('checkbox', { name: 'Select host-1' });
  await waitFor(() => expect(told).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'ids', rowIds: [] })));
  told.mockClear();
  fireEvent.click(tick);
  await waitFor(() => expect(told).toHaveBeenCalledTimes(1));
  expect(told.mock.calls[0]![0].rowIds).toEqual([`agent:${uuid(1)}`]);
  fireEvent.click(within(table).getAllByRole('checkbox')[0]!);
  fireEvent.click(await screen.findByTestId('pick-select-all-matching'));
  await waitFor(() => expect(told).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'matching', total: 80, excluded: [] })));
  unmount();
  expect(told).toHaveBeenLastCalledWith(null);
});
