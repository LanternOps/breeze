import { describe, expect, it } from 'vitest';

import { createReplyReadGate, createTicketReader } from './ticketReader';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

function setup() {
  const calls: ReturnType<typeof deferred<string>>[] = [];
  const shown: [string, number][] = [];
  const reader = createTicketReader<string>({
    get: () => { const d = deferred<string>(); calls.push(d); return d.promise; },
    publish: (value, n) => shown.push([value, n]),
  });
  return { calls, shown, reader };
}

describe('createTicketReader', () => {
  it('shows a read and says so', async () => {
    const { calls, shown, reader } = setup();
    const load = reader.load();
    calls[0].resolve('a');
    expect(await load).toEqual({ kind: 'shown' });
    expect(shown).toEqual([['a', 1]]);
  });

  it('starts a new read on return even while an old one is waiting, and drops the old answer', async () => {
    const { calls, shown, reader } = setup();
    reader.tick();
    const back = reader.reread();
    expect(calls).toHaveLength(2);
    calls[1].resolve('new');
    await back;
    calls[0].resolve('old');
    await Promise.resolve();
    await Promise.resolve();
    expect(shown).toEqual([['new', 2]]);
  });

  it('drops a read that began before a load, even when the load fails', async () => {
    const { calls, shown, reader } = setup();
    const early = reader.reread();
    const load = reader.load();
    calls[1].reject(new Error('down'));
    expect(await load).toMatchObject({ kind: 'failed' });
    calls[0].resolve('before the write');
    expect(await early).toEqual({ kind: 'superseded', shown: false });
    expect(shown).toEqual([]);
  });

  it('reports a slow load as shown when a newer read is already on the screen', async () => {
    const { calls, reader } = setup();
    const load = reader.load();
    const back = reader.reread();
    calls[1].resolve('newer');
    await back;
    calls[0].resolve('older');
    expect(await load).toEqual({ kind: 'superseded', shown: true });
  });

  it('skips a live refresh while a read is waiting, and resumes after it', async () => {
    const { calls, reader } = setup();
    const load = reader.load();
    reader.tick();
    expect(calls).toHaveLength(1);
    calls[0].resolve('a');
    await load;
    reader.tick();
    expect(calls).toHaveLength(2);
  });

  it('shows nothing after the screen is gone', async () => {
    const { calls, shown, reader } = setup();
    const load = reader.load();
    reader.dispose();
    calls[0].resolve('late');
    expect(await load).toMatchObject({ kind: 'superseded' });
    expect(shown).toEqual([]);
  });
});

describe('createReplyReadGate', () => {
  it('marks the first load of a screen that is in view, once', () => {
    const gate = createReplyReadGate();
    expect(gate.show(1)).toBe(true);
    expect(gate.shouldMark(0, undefined)).toBe(false);
    expect(gate.shouldMark(1, 'c1')).toBe(true);
    expect(gate.shouldMark(2, 'c1')).toBe(false);
  });

  it('marks again when a live refresh brings a new reply', () => {
    const gate = createReplyReadGate();
    gate.show(1);
    gate.shouldMark(1, 'c1');
    expect(gate.shouldMark(2, 'c2')).toBe(true);
  });

  it('does not mark on unlock until a read that began after it is drawn', () => {
    const gate = createReplyReadGate();
    gate.show(1);
    gate.shouldMark(1, 'c1');
    gate.hide();
    // Phone locked; a live refresh (read 2) was under way and lands later.
    expect(gate.show(2)).toBe(false);
    expect(gate.shouldMark(1, 'c1')).toBe(false);
    expect(gate.shouldMark(2, 'c1')).toBe(false);
    expect(gate.owesRead(2)).toBe(true);
    expect(gate.shouldMark(3, 'c2')).toBe(true);
    expect(gate.owesRead(3)).toBe(false);
  });

  it('marks nothing while the ticket is not in view', () => {
    const gate = createReplyReadGate();
    gate.show(1);
    gate.hide();
    expect(gate.shouldMark(5, 'c9')).toBe(false);
  });

  it('needs a new read when the screen was built behind the lock', () => {
    const gate = createReplyReadGate();
    gate.hide();
    expect(gate.show(1)).toBe(false);
    expect(gate.shouldMark(1, 'c1')).toBe(false);
    expect(gate.shouldMark(2, 'c1')).toBe(true);
  });
});
