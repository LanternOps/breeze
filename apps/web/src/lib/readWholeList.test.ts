import { describe, expect, it, vi } from 'vitest';
import { readWholeList } from './readWholeList';

type Row = { id: string };
const rows = (from: number, to: number): Row[] => Array.from({ length: to - from }, (_, i) => ({ id: `r${from + i}` }));
/** Answers pages out of `all()`, which may differ from call to call. */
const server = (all: () => Row[], total = () => all().length) => vi.fn(async (page: number, limit: number) => ({
  data: all().slice((page - 1) * limit, page * limit), pagination: { page, limit, total: total() },
}));
const id = (row: Row) => row.id;

describe('readWholeList', () => {
  it('reads every page, 100 at a time, and hands over the rows after each page', async () => {
    const fetchPage = server(() => rows(0, 250));
    const onPage = vi.fn();
    const read = await readWholeList<Row>(fetchPage, { id, onPage });
    expect(read).toMatchObject({ end: 'complete', total: 250 });
    expect(read!.rows).toHaveLength(250);
    // The rows at positions 100 and 200 once more, to see that nothing slipped past.
    expect(fetchPage.mock.calls).toEqual([[1, 100], [2, 100], [3, 100], [100, 1], [200, 1]]);
    expect(onPage.mock.calls.map(([got, total]) => [got.length, total])).toEqual([[100, 250], [200, 250], [250, 250]]);
  });

  it('stops at its limit and says so, but not when the list ends exactly there', async () => {
    expect(await readWholeList<Row>(server(() => rows(0, 350)), { id, maxPages: 2 })).toMatchObject({ end: 'limit', total: 350 });
    expect(await readWholeList<Row>(server(() => rows(0, 200)), { id, maxPages: 2 })).toMatchObject({ end: 'complete', total: 200 });
  });

  it('reads again when a row moved to the front between two pages, and has every row once', async () => {
    let list = rows(0, 150);
    const fetchPage = server(() => list);
    const moving = vi.fn(async (page: number, limit: number): Promise<unknown> => {
      const answer = await fetchPage(page, limit);
      if (moving.mock.calls.length === 1) list = [list[149]!, ...list.slice(0, 149)];
      return answer;
    });
    const read = await readWholeList<Row>(moving, { id });
    expect(read!.end).toBe('complete');
    expect(new Set(read!.rows.map(id)).size).toBe(150);
    expect(moving.mock.calls.filter(([, limit]) => limit === 100)).toHaveLength(4);
  });

  it('reads again when the total changed on the way: a row that left moves another one past the reader', async () => {
    let list = rows(0, 150);
    const fetchPage = server(() => list);
    const read = await readWholeList<Row>(async (page, limit) => {
      const answer = await fetchPage(page, limit);
      if (fetchPage.mock.calls.length === 1) list = list.slice(1);
      return answer;
    }, { id });
    expect(read).toMatchObject({ end: 'complete', total: 149 });
    expect(read!.rows.map(id)).toEqual(rows(1, 150).map(id));
  });

  it('has every row when one moved in each of the two walks: what one missed the other had', async () => {
    let list = rows(0, 150);
    const fetchPage = server(() => list);
    const read = await readWholeList<Row>(async (page, limit) => {
      const answer = await fetchPage(page, limit);
      if (page === 1) list = [list[149]!, ...list.slice(0, 149)];
      return answer;
    }, { id });
    expect(fetchPage).toHaveBeenCalledTimes(4);
    expect(read).toMatchObject({ end: 'complete', total: 150 });
    expect(new Set(read!.rows.map(id)).size).toBe(150);
  });

  it('reads again when one row left and another came: the total is the same, but one slipped past the reader', async () => {
    let list = rows(0, 150);
    const fetchPage = server(() => list);
    const read = await readWholeList<Row>(async (page, limit) => {
      const answer = await fetchPage(page, limit);
      if (fetchPage.mock.calls.length === 1) list = [...list.slice(1), { id: 'new' }];
      return answer;
    }, { id });
    expect(read).toMatchObject({ end: 'complete', total: 150 });
    expect(read!.rows.map(id)).toEqual(list.map(id));
  });

  it('does not call it complete when that happens in both walks', async () => {
    let list = rows(0, 150);
    let come = 0;
    const fetchPage = server(() => list);
    const read = await readWholeList<Row>(async (page, limit) => {
      const answer = await fetchPage(page, limit);
      if (page === 1 && limit === 100) list = [...list.slice(1), { id: `new-${come++}` }];
      return answer;
    }, { id });
    expect(read!.end).toBe('changed');
  });

  it('says that the list kept changing instead of calling it complete', async () => {
    let total = 150;
    const read = await readWholeList<Row>(server(() => rows(0, 150), () => total++), { id });
    expect(read!.end).toBe('changed');
  });

  it('passes a failed page on, after it has handed over the pages before', async () => {
    const good = server(() => rows(0, 250));
    const onPage = vi.fn();
    await expect(readWholeList<Row>(async (page, limit) => {
      if (page === 2) throw new Error('boom');
      return good(page, limit);
    }, { id, onPage })).rejects.toThrow('boom');
    expect(onPage).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer that is no list, and takes one without a total by its short last page', async () => {
    await expect(readWholeList<Row>(async () => ({ error: 'x' }), { id })).rejects.toThrow();
    expect(await readWholeList<Row>(async () => ({ data: rows(0, 3) }), { id })).toMatchObject({ end: 'complete', total: 3 });
  });

  it('stops, and hands nothing over, once nobody waits for it', async () => {
    let wanted = true;
    const fetchPage = server(() => rows(0, 250));
    const onPage = vi.fn(() => { wanted = false; });
    expect(await readWholeList<Row>(fetchPage, { id, onPage, wanted: () => wanted })).toBeNull();
    expect(onPage).toHaveBeenCalledTimes(1);
    expect(fetchPage.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('stops the check of the page ends too, once nobody waits for it', async () => {
    let wanted = true;
    let checks = 0;
    const good = server(() => rows(0, 1050));
    const read = await readWholeList<Row>(async (page, limit) => {
      if (limit === 1) {
        checks += 1;
        wanted = false;
      }
      return good(page, limit);
    }, { id, wanted: () => wanted });
    expect(read).toBeNull();
    // Those that were asked for together with the first, and none after them.
    expect(checks).toBe(4);
  });

  it('keeps what it read when the check of it fails, but does not call it complete', async () => {
    const good = server(() => rows(0, 150));
    const read = await readWholeList<Row>(async (page, limit) => {
      if (limit === 1) throw new Error('boom');
      return good(page, limit);
    }, { id });
    expect(read).toMatchObject({ end: 'changed', total: 150 });
    expect(read!.rows).toHaveLength(150);
  });
});
