import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

// No React Native renderer here: the element tree the screen returns is read,
// as in TimesheetScreen.test.ts.
const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  list: {} as Record<string, any>,
}));
vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator', FlatList: 'FlatList', Pressable: 'Pressable', RefreshControl: 'RefreshControl',
  Text: 'Text', TextInput: 'TextInput', View: 'View', StyleSheet: { create: (s: unknown) => s },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: h.navigate }), useRoute: () => ({ params: undefined }), useFocusEffect: () => {},
}));
vi.mock('./useDeviceList', () => ({ useDeviceList: () => h.list }));
vi.mock('../systems/components/RefreshNotice', () => ({ RefreshNotice: 'RefreshNotice' }));

import type { Device } from '../../services/api';
import { DevicesListScreen } from './DevicesListScreen';

type Element = ReactElement<Record<string, any>>;
function nodes(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== 'object' || !('props' in tree)) return [];
  const node = tree as Element;
  if (typeof node.type === 'function') return [node, ...nodes((node.type as (p: unknown) => unknown)(node.props))];
  const { children, data, renderItem, ListEmptyComponent, ListFooterComponent } = node.props;
  return [
    node,
    ...nodes(children),
    ...(renderItem ? data.flatMap((item: unknown) => nodes(renderItem({ item }))) : []),
    ...nodes(data?.length === 0 ? ListEmptyComponent : null),
    ...nodes(ListFooterComponent),
  ];
}
const draw = () => nodes(DevicesListScreen());
const words = (tree: Element[]) => tree
  .filter(n => n.type === ('Text' as unknown))
  .map(n => [n.props.children].flat().filter(c => typeof c === 'string').join(''));
const device = (over: Partial<Device> = {}): Device => ({
  id: 'd1', name: 'Front desk', status: 'online', organizationName: 'Example Org', createdAt: '', updatedAt: '', ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.list = {
    query: '', status: 'all', items: [], total: null, hasMore: false, phase: 'loading',
    refreshing: false, outdated: false, loadingMore: false, moreFailed: false,
    counts: { all: null, online: null, offline: null },
    setQuery: vi.fn(), setStatus: vi.fn(), refresh: vi.fn(), loadMore: vi.fn(),
  };
});

describe('first load, none and failed are three things', () => {
  it('loading shows that it loads, and claims nothing', () => {
    const tree = draw();
    expect(tree.some(n => n.type === ('ActivityIndicator' as unknown))).toBe(true);
    expect(words(tree).join()).not.toMatch(/No devices|Could not/);
  });

  it('none says what was asked for', () => {
    Object.assign(h.list, { phase: 'ready', total: 0, status: 'offline' });
    expect(words(draw())).toContain('No offline devices.');
  });

  it('failed says so and offers another try', () => {
    h.list.phase = 'failed';
    const tree = draw();
    const notice = tree.find(n => n.type === ('RefreshNotice' as unknown))!;
    expect(notice.props.text).toBe('Could not load devices.');
    notice.props.onRetry();
    expect(h.list.refresh).toHaveBeenCalledTimes(1);
    expect(words(tree).join()).not.toMatch(/No devices/);
  });
});

describe('the rows', () => {
  beforeEach(() => Object.assign(h.list, {
    phase: 'ready', items: [device({ status: 'maintenance' })], total: 240, hasMore: true, counts: { all: 240, online: 200, offline: 30 },
  }));

  it('say how many of how many, and the numbers of the server', () => {
    expect(words(draw())).toEqual(expect.arrayContaining(['Showing 1 of 240 devices', 'All 240', 'Online 200', 'Offline 30']));
  });

  it('say the status as a word, also for a screen reader', () => {
    const tree = draw();
    expect(words(tree)).toContain('Maintenance');
    expect(tree.some(n => /^Front desk, Example Org, Maintenance/.test(String(n.props.accessibilityLabel)))).toBe(true);
  });

  it('the next page comes from a button too', () => {
    const more = draw().find(n => n.type === ('Pressable' as unknown) && words(nodes(n.props.children)).includes('Show more'))!;
    more.props.onPress();
    expect(h.list.loadMore).toHaveBeenCalledTimes(1);
  });

  it('a re-read that failed keeps them and says so', () => {
    h.list.outdated = true;
    const tree = draw();
    expect(words(tree)).toContain('Front desk');
    expect(tree.find(n => n.type === ('RefreshNotice' as unknown))!.props.text).toContain('may be out of date');
  });
});
