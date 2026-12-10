import { describe, expect, it } from 'vitest';
import { createLatestFrameRunner } from './latestFrameRunner';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('createLatestFrameRunner', () => {
  it('keeps running later items after one throws, and rethrows the error to the call that started the run', async () => {
    const ran: string[] = [];
    const gate = deferred();
    const runner = createLatestFrameRunner<string>(async (item) => {
      ran.push(item);
      if (item === 'first') {
        await gate.promise;
        throw new Error('write failed');
      }
    });

    const starter = runner.submit('first');
    const waiter = runner.submit('second');
    await expect(waiter).resolves.toBeUndefined();
    gate.resolve();

    await expect(starter).rejects.toThrow('write failed');
    expect(ran).toEqual(['first', 'second']);

    // Not left busy: the next item runs at once.
    await runner.submit('third');
    expect(ran).toEqual(['first', 'second', 'third']);
  });

  it('runs the newest waiting item once after the current one, superseding older ones', async () => {
    const ran: number[] = [];
    const gate = deferred();
    const runner = createLatestFrameRunner<number>(async (item) => {
      ran.push(item);
      if (item === 1) await gate.promise;
    });

    const starter = runner.submit(1);
    await Promise.all([runner.submit(2), runner.submit(3), runner.submit(4)]);
    gate.resolve();
    await starter;

    expect(ran).toEqual([1, 4]);
    expect(runner.superseded).toBe(2);
  });

  it('drops the waiting item when closed, and runs nothing submitted after close', async () => {
    const ran: string[] = [];
    const gate = deferred();
    const runner = createLatestFrameRunner<string>(async (item) => {
      ran.push(item);
      if (item === 'running') await gate.promise;
    });

    const starter = runner.submit('running');
    await runner.submit('waiting');
    runner.close();
    gate.resolve();
    await starter;
    await runner.submit('after-close');

    expect(ran).toEqual(['running']);
  });
});
