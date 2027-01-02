/** The list read again after a change: it stays on the page, with its ticks, its menu and its place. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Mock } from 'vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListQuery } from '@breeze/shared';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  waitForPendingRefresh: async () => {},
}));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

vi.mock('../../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/Toast')>()),
  showToast: vi.fn(),
}));

import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import { showToast } from '../../shared/Toast';
import type { DeviceAction } from './deviceActions';
import { DeviceListView, type DeviceListViewProps } from './DeviceListView';
import { json, serveDeviceList, summary, uuid, type ServedPage } from './deviceListTestKit';

const LIST = 'devices-list-v2';
const run = vi.fn(async () => {});
const ACTIONS: DeviceAction[] = [{ id: 'note', label: 'Note', appliesTo: () => true, surfaces: ['bulk', 'row'], run }];
const PROPS: DeviceListViewProps = { context: { scope: 'all' }, handlers: {}, messagingEnabled: false, pageActions: ACTIONS };

let answer: (q: DeviceListQuery) => ServedPage | Response;
let server: ReturnType<typeof serveDeviceList>;
beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/devices');
  answer = () => ({ rows: [1, 2, 3].map((n) => summary(n)), total: 3 });
  server = serveDeviceList(vi.mocked(fetchWithAuth) as unknown as Mock, (q) => answer(q));
});

const table = () => screen.getByTestId(`${LIST}-table`);
const box = (n: number) => within(table()).getByTestId(`${LIST}-table-select-agent:${uuid(n)}`) as HTMLInputElement;
const open = async () => {
  const view = render(<DeviceListView {...PROPS} refreshKey={0} />);
  await waitFor(() => expect(box(1)).toBeInTheDocument());
  return (key: number) => view.rerender(<DeviceListView {...PROPS} refreshKey={key} />);
};
const readAgain = async (times: number) => {
  await waitFor(() => expect(server.queries.length).toBe(times));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const off = (button: HTMLElement) => (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true';
const ticked = () => [1, 2, 3].filter((n) => within(table()).queryByTestId(`${LIST}-table-select-agent:${uuid(n)}`) !== null && box(n).checked);

describe('DeviceListView: read again after a change', () => {
  it('the table stays on the page while it is read, and no row is drawn anew', async () => {
    const refresh = await open();
    const before = { table: table(), row: box(2) };
    refresh(1);
    expect(table()).toBe(before.table);
    await readAgain(2);
    expect(table()).toBe(before.table);
    expect(box(2)).toBe(before.row);
  });

  it('a tick on a device that is gone goes, the others stay', async () => {
    const refresh = await open();
    fireEvent.click(box(1));
    fireEvent.click(box(2));
    answer = () => ({ rows: [summary(1), summary(3)], total: 2 });
    refresh(1);
    await waitFor(() => expect(within(table()).queryByTestId(`${LIST}-table-select-agent:${uuid(2)}`)).toBeNull());
    await waitFor(() => expect(screen.getByTestId(`${LIST}-live`)).toHaveTextContent('1 selected'));
    expect(ticked()).toEqual([1]);
  });

  it('an action on the ticked devices unticks them once the list is read again', async () => {
    const refresh = await open();
    fireEvent.click(box(1));
    fireEvent.click(box(2));
    fireEvent.click(await screen.findByRole('button', { name: 'Note' }));
    await waitFor(() => expect(run).toHaveBeenCalled());
    expect(ticked()).toEqual([1, 2]);
    refresh(1);
    await readAgain(2);
    expect(ticked()).toEqual([]);
  });

  it('an action from the menu of one row keeps the ticks of the others', async () => {
    const refresh = await open();
    fireEvent.click(box(1));
    fireEvent.click(box(2));
    fireEvent.click(within(table()).getByRole('button', { name: /host-3/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Note' }));
    await waitFor(() => expect(run).toHaveBeenCalled());
    refresh(1);
    await readAgain(2);
    expect(ticked()).toEqual([1, 2]);
  });

  it('an open row menu, the focus and the page stay', async () => {
    window.history.replaceState(null, '', '/devices#page=2');
    answer = () => ({ rows: [1, 2, 3].map((n) => summary(n)), total: 80 });
    const refresh = await open();
    const menu = within(table()).getByRole('button', { name: /host-2/ });
    menu.focus();
    fireEvent.click(menu);
    const entry = await screen.findByRole('menuitem', { name: 'Note' });
    refresh(1);
    await readAgain(2);
    expect(entry).toBeInTheDocument();
    expect(menu).toBeInTheDocument();
    expect(server.queries.at(-1)!.page).toBe(2);
    expect(window.location.hash).toContain('page=2');
  });

  it('a read that fails leaves the rows, and says so once', async () => {
    const refresh = await open();
    answer = () => json({ error: 'no' }, 500);
    refresh(1);
    await screen.findByTestId(`${LIST}-stale`);
    expect(screen.getAllByTestId(`${LIST}-stale`)).toHaveLength(1);
    expect(box(1)).toBeInTheDocument();
  });

  it('a refresh after a read that failed reads the list', async () => {
    answer = () => json({ error: 'no' }, 500);
    const view = render(<DeviceListView {...PROPS} refreshKey={0} />);
    await screen.findByRole('button', { name: /retry|try again/i });
    const asked = server.queries.length;
    answer = () => ({ rows: [1, 2, 3].map((n) => summary(n)), total: 3 });
    view.rerender(<DeviceListView {...PROPS} refreshKey={1} />);
    await waitFor(() => expect(box(1)).toBeInTheDocument());
    expect(server.queries.length).toBe(asked + 1);
  });

  it('a ticked device is as it was read last: an action that no longer fits it is off', async () => {
    useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
    const note: DeviceAction = { ...ACTIONS[0]!, appliesTo: (facts) => (facts.status === 'online' ? true : { reason: 'Only online' }) };
    answer = () => ({ rows: [summary(1), summary(2)], total: 2 });
    const view = render(<DeviceListView {...PROPS} pageActions={[note]} refreshKey={0} />);
    await waitFor(() => expect(box(1)).toBeInTheDocument());
    fireEvent.click(box(1));
    expect(await screen.findByTestId(`${LIST}-bulk-action-note`)).toBeEnabled();
    answer = () => ({ rows: [summary(1, { status: 'offline' }), summary(2)], total: 2 });
    view.rerender(<DeviceListView {...PROPS} pageActions={[note]} refreshKey={1} />);
    await readAgain(2);
    expect(box(1)).toBeChecked();
    await waitFor(() => expect(off(screen.getByTestId(`${LIST}-bulk-action-note`))).toBe(true));
  });

  it('"all matching" counts what matches now, and asks each action again', async () => {
    useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
    answer = () => ({ rows: [1, 2, 3].map((n) => summary(n)), total: 80 });
    const refresh = await open();
    fireEvent.click(within(table()).getByTestId(`${LIST}-table-select-page`));
    fireEvent.click(await screen.findByTestId(`${LIST}-select-all-matching`));
    await waitFor(() => expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('80'));
    answer = () => ({ rows: [1, 2, 3].map((n) => summary(n)), total: 79 });
    refresh(1);
    await readAgain(2);
    await waitFor(() => expect(screen.getByTestId(`${LIST}-bulk-count`)).toHaveTextContent('79'));
  });

  it('ticks that an action left are not taken a second time by a list that is built again', async () => {
    const ref: { current: (() => unknown) | null } = { current: null };
    let next: unknown = null;
    const takeNext = vi.fn(() => { const now = next; next = null; return now; });
    const store = { ref, read: () => takeNext(), takeNext };
    const props = (refreshKey: number): DeviceListViewProps => ({ ...PROPS, selectionStore: store as never, refreshKey });
    const view = render(<DeviceListView {...props(0)} />);
    await waitFor(() => expect(box(1)).toBeInTheDocument());
    fireEvent.click(box(2));
    next = ref.current!();
    fireEvent.click(box(1));
    view.rerender(<DeviceListView {...props(1)} />);
    await readAgain(2);
    await waitFor(() => expect(ticked()).toEqual([2]));
    fireEvent.click(box(2));
    expect(ticked()).toEqual([]);
    // A filter that cannot be read, and a refresh after it.
    answer = () => json({ error: 'no' }, 500);
    act(() => { window.location.hash = 'page=2'; });
    await screen.findByRole('button', { name: /retry|try again/i });
    answer = () => ({ rows: [1, 2, 3].map((n) => summary(n)), total: 3 });
    view.rerender(<DeviceListView {...props(2)} />);
    await waitFor(() => expect(box(1)).toBeInTheDocument());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(ticked()).toEqual([]);
  });

  it('an action that no ticked device fits any more is off, with the reason', async () => {
    useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
    const wake = vi.fn(async () => {});
    const props: DeviceListViewProps = { ...PROPS, pageActions: undefined, handlers: { wake } };
    answer = () => ({ rows: [summary(1, { status: 'offline' }), summary(2, { status: 'offline' })], total: 2 });
    const view = render(<DeviceListView {...props} refreshKey={0} />);
    await waitFor(() => expect(box(1)).toBeInTheDocument());
    fireEvent.click(box(1));
    fireEvent.click(box(2));
    answer = () => ({ rows: [summary(1, { status: 'online' }), summary(2)], total: 2 });
    view.rerender(<DeviceListView {...props} refreshKey={1} />);
    await readAgain(2);
    const button = await screen.findByTestId(`${LIST}-bulk-action-wake`);
    await waitFor(() => expect(off(button)).toBe(true));
    expect(screen.getByText('Wake does not apply to any selected row.')).toBeInTheDocument();
    fireEvent.click(button);
    expect(wake).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });
});
