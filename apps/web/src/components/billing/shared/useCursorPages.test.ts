import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useCursorPages } from './useCursorPages';

type Row = { id: string };
const signal = () => new AbortController().signal;
const rowsOf = (from: number, to: number): Row[] => Array.from({ length: to - from }, (_, i) => ({ id: `r${from + i}` }));

describe('useCursorPages', () => {
  let book: Row[];
  /** As GET /invoices: after the cursor row; from the top when that row is gone. */
  const read = vi.fn(async (q: { cursor?: string; limit: number }, _signal: AbortSignal) => {
    const from = q.cursor ? book.findIndex((r) => r.id === q.cursor) + 1 : 0;
    return new Response(JSON.stringify({ data: book.slice(from, from + q.limit), total: book.length }));
  });
  const asked = () => read.mock.calls.map(([q]) => `${q.cursor ?? 'top'}+${q.limit}`);
  const open = () => renderHook(({ scope }) => useCursorPages<Row, { search?: string }>(read, scope), { initialProps: { scope: 'all' } });
  const at = (page: number, pageSize = 50, params = {}) => ({ params, page, pageSize });
  const ids = (page: { rows: Row[] }) => page.rows.map((r) => r.id);

  beforeEach(() => { read.mockClear(); book = rowsOf(0, 230); });

  it('reads one page with one request, and the next one after its last row', async () => {
    const { load } = open().result.current;
    expect(await load(at(1), signal())).toEqual({ rows: rowsOf(0, 50), total: 230 });
    expect(ids(await load(at(2), signal()))).toEqual(rowsOf(50, 100).map((r) => r.id));
    expect(asked()).toEqual(['top+50', 'r49+50']);
  });

  it('a jump reads forward to the page, never more than the server gives at once', async () => {
    const { load } = open().result.current;
    await load(at(1), signal());
    const last = await load(at(5), signal());
    expect(last).toEqual({ rows: rowsOf(200, 230), total: 230 });
    expect(asked()).toEqual(['top+50', 'r49+100', 'r149+50', 'r199+50']);
  });

  it('a page of 200 rows takes two requests', async () => {
    const { load } = open().result.current;
    expect(ids(await load(at(1, 200), signal()))).toHaveLength(200);
    expect(asked()).toEqual(['top+100', 'r99+100']);
  });

  it('the list became shorter than the page asked for: its last page', async () => {
    const { load } = open().result.current;
    expect(await load(at(9), signal())).toEqual({ rows: rowsOf(200, 230), total: 230 });
  });

  it('an empty list has no rows and counts none', async () => {
    book = [];
    const { load } = open().result.current;
    expect(await load(at(1), signal())).toEqual({ rows: [], total: 0 });
    expect(await load(at(3), signal())).toEqual({ rows: [], total: 0 });
  });

  it.each([
    ['a shown record was deleted', () => { book = book.filter((r) => r.id !== 'r7'); }],
    ['the last record of the page before was deleted', () => { book = book.filter((r) => r.id !== 'r49'); }],
    ['a record was added at the top', () => { book = [{ id: 'new' }, ...book]; }],
    // The count alone does not tell.
    ['one came and the last of the page before went', () => { book = [{ id: 'new' }, ...book.filter((r) => r.id !== 'r49')]; }],
  ])('page two is the second fifty of the list as it is now, when %s', async (_what, change) => {
    const { load } = open().result.current;
    await load(at(1), signal());
    change();
    const page = await load(at(2), signal());
    expect(ids(page)).toEqual(book.slice(50, 100).map((r) => r.id));
    expect(page.total).toBe(book.length);
  });

  it('the last record of the page before went far down the order: no record is left out, and the count stays', async () => {
    const { load } = open().result.current;
    await load(at(1), signal());
    const [moved] = book.splice(49, 1);
    book.push(moved!);
    const page = await load(at(2), signal());
    expect(ids(page)).toEqual(book.slice(50, 100).map((r) => r.id));
    expect(page.total).toBe(230);
  });

  it('a record moves down the order between two requests of one jump: no record is left out, and the count stays', async () => {
    book = rowsOf(0, 200);
    const answer = read.getMockImplementation()!;
    read.mockImplementationOnce(async (q, s) => {
      const first = await answer(q, s);
      const [moved] = book.splice(99, 1);
      book.splice(109, 0, moved!);
      return first;
    });
    const { load } = open().result.current;
    const page = await load(at(1, 200), signal());
    expect(ids(page)).toEqual(book.map((r) => r.id));
    expect(page.total).toBe(200);
  });

  it('a request fails in the middle of a jump: the next try gives the page', async () => {
    const { load } = open().result.current;
    await load(at(1), signal());
    const answer = read.getMockImplementation()!;
    read.mockImplementationOnce(answer).mockImplementationOnce(async () => new Response('{}', { status: 500 }));
    await expect(load(at(5), signal())).rejects.toThrow();
    expect(await load(at(5), signal())).toEqual({ rows: rowsOf(200, 230), total: 230 });
  });

  it('a change made here while a page is read: the page is read again after it', async () => {
    const hook = open();
    let answer!: (r: Response) => void;
    read.mockImplementationOnce(() => new Promise<Response>((r) => { answer = r; }));
    const page = hook.result.current.load(at(1), signal());
    book = book.slice(1);
    hook.result.current.forget();
    answer(new Response(JSON.stringify({ data: rowsOf(0, 50), total: 230 })));
    expect(ids(await page)[0]).toBe('r1');
  });

  it('another filter, another organization and a change made here all start from the top', async () => {
    const hook = open();
    await hook.result.current.load(at(1), signal());
    await hook.result.current.load(at(2, 50, { search: 'x' }), signal());
    expect(asked().slice(1)).toEqual(['top+50', 'r49+50']);
    read.mockClear();
    hook.rerender({ scope: 'org:1' });
    await hook.result.current.load(at(2, 50, { search: 'x' }), signal());
    expect(asked()).toEqual(['top+50', 'r49+50']);
    read.mockClear();
    hook.result.current.forget();
    await hook.result.current.load(at(2, 50, { search: 'x' }), signal());
    expect(asked()).toEqual(['top+50', 'r49+50']);
  });

  it('a page that is no longer wanted reads no further', async () => {
    const { load } = open().result.current;
    const left = new AbortController();
    const walk = load(at(5), left.signal);
    left.abort();
    await expect(walk).rejects.toMatchObject({ name: 'AbortError' });
    expect(asked()).toHaveLength(1);
  });

  it('a page whose time was up has failed, and was not replaced', async () => {
    const { load } = open().result.current;
    const limit = new AbortController();
    const walk = load(at(5), limit.signal);
    limit.abort(new DOMException('Request timed out after 60s', 'TimeoutError'));
    await expect(walk).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('knows the rows of every page it read, and forgets those of another organization', async () => {
    const hook = open();
    await hook.result.current.load(at(1), signal());
    await hook.result.current.load(at(2), signal());
    expect(hook.result.current.rowsOf(['r1', 'r60', 'r200'])).toEqual([{ id: 'r1' }, { id: 'r60' }]);
    hook.rerender({ scope: 'org:1' });
    expect(hook.result.current.rowsOf(['r1'])).toEqual([]);
  });

  it('gives the refusal of the server to the list, and no rows for an answer without any', async () => {
    const { load } = open().result.current;
    read.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await expect(load(at(1), signal())).rejects.toMatchObject({ kind: 'forbidden' });
    read.mockResolvedValueOnce(new Response('{}'));
    await expect(load(at(1), signal())).rejects.toThrow(/no list/);
  });
});
