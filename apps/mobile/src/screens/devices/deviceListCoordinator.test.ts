import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Device, DeviceListPage, DeviceListQuery } from '../../services/api';
import { createDeviceList } from './deviceListCoordinator';

const device = (id: string, over: Partial<Device> = {}): Device => ({
  id, name: id, status: 'online', organizationId: 'o1', organizationName: 'Example Org', createdAt: '', updatedAt: '', ...over,
});
const page = (ids: string[], total: number | null, nextCursor: string | null = null): DeviceListPage => ({
  items: ids.map((id) => device(id)), total, nextCursor,
});

/** Every list request waits until the test answers it; counts answer at once. */
function setup(over: Partial<Parameters<typeof createDeviceList>[0]> = {}) {
  const asked: Array<{ query: DeviceListQuery; answer: (p: DeviceListPage) => Promise<void>; fail: () => Promise<void> }> = [];
  const counted: DeviceListQuery[] = [];
  const report = vi.fn();
  const organizations = vi.fn(async () => [{ id: 'o1', name: 'Example Org' }]);
  const read = (query: DeviceListQuery) => {
    if (query.limit === 1) {
      counted.push(query);
      return Promise.resolve(page([], query.status === 'offline' ? 2 : query.status === 'online' ? 7 : 12));
    }
    return new Promise<DeviceListPage>((resolve, reject) => {
      const settle = () => vi.advanceTimersByTimeAsync(0).then(() => undefined);
      asked.push({
        query,
        answer: (p) => { resolve(p); return settle(); },
        fail: () => { reject(new Error('down')); return settle(); },
      });
    });
  };
  const list = createDeviceList({ orgId: null, orgName: null, read, organizations, report, ...over });
  return { list, asked, counted, report, organizations, ids: () => list.getSnapshot().items.map((d) => d.id) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the first read', () => {
  it('tells loading, none and failed apart', async () => {
    const { list, asked } = setup();
    expect(list.getSnapshot().phase).toBe('loading');
    void list.refresh();
    await asked[0].fail();
    expect(list.getSnapshot()).toMatchObject({ phase: 'failed', items: [] });
    void list.refresh();
    expect(list.getSnapshot().phase).toBe('loading');
    await asked[1].answer(page([], 0));
    expect(list.getSnapshot()).toMatchObject({ phase: 'ready', items: [], total: 0 });
  });

  it("takes every number from the server's totals, not from the rows", async () => {
    const { list, asked } = setup();
    void list.refresh();
    await asked[0].answer(page(['a', 'b'], 12, 'c1'));
    expect(list.getSnapshot()).toMatchObject({ total: 12, hasMore: true, counts: { all: 12, online: 7, offline: 2 } });
  });

  it('puts what is offline first only when it has the whole list', async () => {
    const { list, asked, ids } = setup();
    const rows = [device('a'), device('b', { status: 'offline' })];
    void list.refresh();
    await asked[0].answer({ items: rows, total: 2, nextCursor: null });
    expect(ids()).toEqual(['b', 'a']);
    void list.refresh();
    await asked[1].answer({ items: rows, total: 3, nextCursor: 'c1' });
    expect(ids()).toEqual(['a', 'b']);
  });
});

describe('status and search', () => {
  it('ask the server, for one organization where the page is about one', async () => {
    const { list, asked, counted } = setup({ orgId: 'o1', orgName: 'Example Org' });
    list.setStatus('offline');
    expect(asked[0].query).toMatchObject({ orgId: 'o1', status: 'offline' });
    list.setQuery(' desk ');
    await vi.advanceTimersByTimeAsync(300);
    expect(asked[1].query).toMatchObject({ orgId: 'o1', status: 'offline', search: 'desk' });
    expect(counted.at(-1)).toMatchObject({ orgId: 'o1', search: 'desk', limit: 1 });
  });

  it('send one search for a word that is being typed', async () => {
    const { list, asked } = setup();
    for (const typed of ['d', 'de', 'desk', 'desk ']) {
      list.setQuery(typed);
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(asked.map((a) => a.query.search)).toEqual(['desk']);
    expect(list.getSnapshot().query).toBe('desk ');
  });

  it('a late answer to the filter before never replaces the newer one', async () => {
    const { list, asked, ids } = setup();
    void list.refresh();
    list.setStatus('offline');
    await asked[1].answer(page(['off'], 1));
    await asked[0].answer(page(['on', 'off'], 2));
    expect(ids()).toEqual(['off']);
    expect(list.getSnapshot()).toMatchObject({ status: 'offline', total: 1 });
  });

  it('a late failure of the filter before does not spoil the newer one', async () => {
    const { list, asked } = setup();
    void list.refresh();
    list.setStatus('offline');
    await asked[1].answer(page(['off'], 1));
    await asked[0].fail();
    expect(list.getSnapshot().phase).toBe('ready');
  });
});

describe('more pages', () => {
  it('add to the rows, once per tap, without doubles, and keep the total', async () => {
    const { list, asked, ids } = setup();
    void list.refresh();
    await asked[0].answer(page(['a', 'b'], 3, 'c1'));
    void list.loadMore();
    void list.loadMore();
    expect(asked).toHaveLength(2);
    expect(asked[1].query.cursor).toBe('c1');
    await asked[1].answer(page(['b', 'c'], null));
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(list.getSnapshot()).toMatchObject({ total: 3, hasMore: false, loadingMore: false });
  });

  it('a page that fails leaves the rows and can be asked for again', async () => {
    const { list, asked, ids } = setup();
    void list.refresh();
    await asked[0].answer(page(['a'], 2, 'c1'));
    void list.loadMore();
    await asked[1].fail();
    expect(list.getSnapshot()).toMatchObject({ moreFailed: true, hasMore: true, phase: 'ready' });
    void list.loadMore();
    await asked[2].answer(page(['b'], null));
    expect(ids()).toEqual(['a', 'b']);
  });

  it('a page of the filter before is not added to the new one', async () => {
    const { list, asked, ids } = setup();
    void list.refresh();
    await asked[0].answer(page(['a'], 2, 'c1'));
    void list.loadMore();
    list.setStatus('offline');
    await asked[2].answer(page(['off'], 1));
    await asked[1].answer(page(['b'], null));
    expect(ids()).toEqual(['off']);
  });
});

describe('a re-read', () => {
  it('reads all pages that are shown, and shows them together', async () => {
    const { list, asked, ids } = setup();
    void list.refresh();
    await asked[0].answer(page(['a'], 2, 'c1'));
    void list.loadMore();
    await asked[1].answer(page(['b'], null));
    void list.refresh();
    await asked[2].answer(page(['a'], 2, 'c2'));
    expect(ids()).toEqual(['a', 'b']);
    expect(list.getSnapshot().refreshing).toBe(true);
    await asked[3].answer(page(['x'], null));
    expect(ids()).toEqual(['a', 'x']);
    expect(list.getSnapshot().refreshing).toBe(false);
  });

  it('that fails keeps the rows and says that they are old', async () => {
    const { list, asked, ids } = setup();
    void list.refresh();
    await asked[0].answer(page(['a'], 1));
    void list.refresh();
    await asked[1].fail();
    expect(ids()).toEqual(['a']);
    expect(list.getSnapshot()).toMatchObject({ phase: 'ready', outdated: true, refreshing: false });
    void list.refresh();
    await asked[2].answer(page(['a'], 1));
    expect(list.getSnapshot().outdated).toBe(false);
  });
});

describe('the organization of a row', () => {
  it('is looked up once where the answer has only its id', async () => {
    const { list, asked, organizations } = setup();
    list.setQuery('a');
    await vi.advanceTimersByTimeAsync(300);
    await asked[0].answer({ items: [device('a', { organizationName: undefined })], total: 1, nextCursor: null });
    expect(list.getSnapshot().items[0].organizationName).toBe('Example Org');
    expect(organizations).toHaveBeenCalledTimes(1);
  });
});
