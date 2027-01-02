import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ getTickets: vi.fn(), store: null as any }));
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  ...(await import('./miniReact.testkit')).reactHooks,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', FlatList: 'FlatList', Pressable: 'Pressable', RefreshControl: 'RefreshControl',
  Text: 'Text', View: 'View', StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0 }) }));
vi.mock('@react-navigation/native', async () => {
  const { reactHooks } = await import('./miniReact.testkit');
  return {
    useNavigation: () => ({ navigate: vi.fn() }),
    useFocusEffect: (run: () => void) => reactHooks.useEffect(run, [run]),
  };
});
vi.mock('../systems/components/RefreshNotice', () => ({ RefreshNotice: 'RefreshNotice' }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('../../theme', () => {
  const any: unknown = new Proxy({}, { get: () => any });
  return { palette: any, radii: any, spacing: new Proxy({}, { get: () => 0 }), type: new Proxy({}, { get: () => ({}) }) };
});
vi.mock('../../store', () => ({
  useAppDispatch: () => h.store.dispatch,
  useAppSelector: (select: (state: unknown) => unknown) => select(h.store.getState()),
}));
vi.mock('../../services/api', () => ({ coreRequest: vi.fn() }));
vi.mock('../../services/tickets', async (original) => ({ ...(await original<object>()), getTickets: h.getTickets }));

import { configureStore } from '@reduxjs/toolkit';
import ticketsReducer, { showNewestTickets } from '../../store/ticketsSlice';
import { all, button, mount, settle, tap, unmount } from './miniReact.testkit';
import { TicketsScreen } from './TicketsScreen';

beforeEach(() => {
  vi.clearAllMocks();
  h.getTickets.mockResolvedValue({ tickets: [], total: 0, page: 1, limit: 50 });
  h.store = configureStore({ reducer: { tickets: ticketsReducer } });
});
afterEach(() => unmount());

describe('TicketsScreen', () => {
  it('says that the newest come first, and goes back to its own order with one tap', async () => {
    h.store.dispatch(showNewestTickets());
    mount(TicketsScreen);
    await settle();
    expect(h.getTickets).toHaveBeenLastCalledWith({ statusGroup: 'open', assignee: 'all', sort: 'newest' });
    await tap('Newest first');
    expect(h.getTickets).toHaveBeenLastCalledWith({ statusGroup: 'open', assignee: 'all' });
    expect(button('Newest first')).toBeUndefined();
  });

  it('does not offer that in the ordinary list', async () => {
    mount(TicketsScreen);
    await settle();
    expect(button('Newest first')).toBeUndefined();
  });

  it('says that the rows are older with the part that devices and alerts use', async () => {
    h.getTickets.mockResolvedValue({ tickets: [{ id: 't1', subject: 'Printer' }], total: 1, page: 1, limit: 50 });
    mount(TicketsScreen);
    await settle();
    h.getTickets.mockRejectedValue(new Error('Request timed out'));
    const list = all().find((n) => n.type === 'FlatList')!;
    list.props.refreshControl.props.onRefresh();
    await settle();
    const notice = all().find((n) => n.type === 'RefreshNotice')!;
    expect(notice.props.text).toBe('Could not refresh the tickets. What you see may be out of date. No answer from the server. Check the connection.');
    const asked = h.getTickets.mock.calls.length;
    notice.props.onRetry();
    await settle();
    expect(h.getTickets.mock.calls.length).toBe(asked + 1);
  });
});
