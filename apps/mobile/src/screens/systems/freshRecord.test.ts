import { describe, expect, it, vi } from 'vitest';

import { createFreshRecord } from './freshRecord';

interface Row { id: string; status: string }

/** A read whose answers the test gives by hand, in any order. */
function manual() {
  const asked: { id: string; answer: (row: Row) => void; fail: (err: unknown) => void }[] = [];
  const read = (id: string) =>
    new Promise<Row>((answer, fail) => {
      asked.push({ id, answer, fail });
    });
  return { asked, fresh: createFreshRecord<Row>(read) };
}
const row = (status: string, id = 'a') => ({ id, status });

describe('the fresh record of a detail page', () => {
  it('has nothing until the read lands, then shows it', async () => {
    const { asked, fresh } = manual();
    fresh.open('a');
    expect(fresh.getSnapshot()).toEqual({ id: 'a', record: null, reading: true, failure: null });
    const done = fresh.refresh();
    asked[0].answer(row('active'));
    await expect(done).resolves.toEqual(row('active'));
    expect(fresh.getSnapshot()).toEqual({ id: 'a', record: row('active'), reading: false, failure: null });
  });

  it('never lets an older answer replace a newer one', async () => {
    const { asked, fresh } = manual();
    fresh.open('a');
    const first = fresh.refresh();
    const second = fresh.refresh();
    asked[1].answer(row('resolved'));
    await second;
    asked[0].answer(row('active'));
    await first;
    expect(fresh.getSnapshot().record).toEqual(row('resolved'));
  });

  it('a change made here outlives a read that was already under way', async () => {
    const { asked, fresh } = manual();
    fresh.open('a');
    const slow = fresh.refresh();
    fresh.amend('a', () => row('acknowledged'));
    asked[0].answer(row('active'));
    await slow;
    expect(fresh.getSnapshot()).toMatchObject({ record: row('acknowledged'), reading: false });
  });

  it('a read from before a change does not report its failure after it', async () => {
    const { asked, fresh } = manual();
    fresh.open('a');
    const slow = fresh.refresh();
    fresh.amend('a', () => row('acknowledged'));
    asked[0].fail(new Error('timeout'));
    await slow;
    expect(fresh.getSnapshot().failure).toBeNull();
  });

  it('keeps the last record when a later read fails, and says that it failed', async () => {
    const { asked, fresh } = manual();
    fresh.open('a');
    let done = fresh.refresh();
    asked[0].answer(row('active'));
    await done;
    done = fresh.refresh();
    expect(fresh.getSnapshot().reading).toBe(true);
    const offline = new Error('offline');
    asked[1].fail(offline);
    await expect(done).resolves.toBeNull();
    expect(fresh.getSnapshot()).toEqual({ id: 'a', record: row('active'), reading: false, failure: offline });
  });

  it('drops the answer and the change of a record that is no longer open', async () => {
    const { asked, fresh } = manual();
    fresh.open('a');
    const late = fresh.refresh();
    fresh.open('b');
    asked[0].answer(row('active', 'a'));
    await expect(late).resolves.toBeNull();
    fresh.amend('a', () => row('resolved', 'a'));
    expect(fresh.getSnapshot()).toMatchObject({ id: 'b', record: null, reading: true });
  });

  it('reads nothing without an id, and opening the same id again keeps the record', async () => {
    const { asked, fresh } = manual();
    await expect(fresh.refresh()).resolves.toBeNull();
    expect(asked).toHaveLength(0);
    fresh.open('a');
    fresh.amend('a', () => row('active'));
    fresh.open('a');
    expect(fresh.getSnapshot().record).toEqual(row('active'));
  });

  it('tells its listeners until they leave', () => {
    const { fresh } = manual();
    const listener = vi.fn();
    const leave = fresh.subscribe(listener);
    fresh.open('a');
    expect(listener).toHaveBeenCalledTimes(1);
    leave();
    fresh.open('b');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
