/**
 * The frame an async call belongs to: its transaction, or a savepoint in it.
 * No database here; `afterContextExit.test.ts` proves how `db/index.ts` drives it.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyNotCommitted,
  createTransactionScope,
  currentFrame,
  exitScope,
  isFrameRolledBack,
  runInSavepointFrame,
  runInScope,
  type Frame,
} from './transactionScope';

describe('transaction scope frames', () => {
  it('has no frame outside a transaction, and none once the transaction has settled', async () => {
    expect(currentFrame()).toBeUndefined();
    const scope = createTransactionScope();
    await runInScope(scope, async () => {
      expect(currentFrame()).toMatchObject({ scope, rolledBack: false });
      scope.state = 'settled';
      expect(currentFrame()).toBeUndefined();
    });
    expect(currentFrame()).toBeUndefined();
  });

  it('marks a savepoint that rejects AFTER its callback returned, and not its parent or its siblings', async () => {
    const frames: Record<string, Frame | undefined> = {};
    await runInScope(createTransactionScope(), async () => {
      frames.root = currentFrame();
      await runInSavepointFrame(async () => { frames.before = currentFrame(); });
      const failure = new Error('driver rolled the savepoint back');
      await expect(runInSavepointFrame(async () => {
        await (async () => { frames.failed = currentFrame(); })();
        // The callback has returned; postgres.js rejects the savepoint afterwards.
        throw failure;
      })).rejects.toBe(failure);
      await runInSavepointFrame(async () => { frames.after = currentFrame(); });
    });
    expect(frames.failed).toMatchObject({ parent: frames.root, rolledBack: true });
    for (const name of ['root', 'before', 'after']) expect(frames[name]!.rolledBack, name).toBe(false);
  });

  it('leaves no line in the stack trace of the work, and does not hide who asked for the savepoint', async () => {
    let stack = '';
    async function callerOfTheSavepoint() {
      await runInSavepointFrame(async () => {
        await Promise.resolve();
        stack = new Error('here').stack!;
      });
    }
    await runInScope(createTransactionScope(), async () => { await callerOfTheSavepoint(); });
    expect(stack).toContain('callerOfTheSavepoint');
    expect(stack).not.toContain('runInSavepointFrame');
  });

  it('marks the savepoint before the code that waits for it goes on', async () => {
    await runInScope(createTransactionScope(), async () => {
      let frame: Frame | undefined;
      await runInSavepointFrame(async () => { frame = currentFrame(); throw new Error('x'); })
        .catch(() => expect(frame!.rolledBack).toBe(true));
      expect.assertions(1);
    });
  });

  it('treats a savepoint inside a rolled-back savepoint as rolled back', async () => {
    let inner: Frame | undefined;
    await runInScope(createTransactionScope(), async () => {
      await runInSavepointFrame(async () => {
        await runInSavepointFrame(async () => { inner = currentFrame(); });
        throw new Error('outer savepoint failed');
      }).catch(() => undefined);
    });
    expect(inner!.rolledBack).toBe(false);
    expect(isFrameRolledBack(inner!)).toBe(true);
  });

  it('only runs the work when there is no frame around it', async () => {
    await runInSavepointFrame(async () => { expect(currentFrame()).toBeUndefined(); });
    await runInScope(createTransactionScope(), async () => {
      exitScope(() => expect(currentFrame()).toBeUndefined());
      expect(currentFrame()).toBeDefined();
    });
  });
});

describe('classifyNotCommitted', () => {
  const pg = (code: string) => Object.assign(new Error('server error'), { name: 'PostgresError', code });
  const plain = (code: string) => Object.assign(new Error('socket error'), { code });

  it('is not_saved for any error when COMMIT was never sent', () => {
    for (const err of [new Error('x'), pg('57P01'), plain('CONNECTION_CLOSED'), undefined]) {
      expect(classifyNotCommitted(false, err)).toBe('not_saved');
    }
  });

  it.each(['23503', '23505', '40001', 'P0001'])('is not_saved for a server refusal %s after COMMIT was sent', (code) => {
    expect(classifyNotCommitted(true, pg(code))).toBe('not_saved');
  });

  it('is not_saved when the driver reports that COMMIT was answered with a rollback', () => {
    expect(classifyNotCommitted(true, plain('TRANSACTION_ROLLED_BACK'))).toBe('not_saved');
  });

  it('is unknown, and never throws, for an error that cannot be read', () => {
    const unreadable = Object.defineProperty(new Error('x'), 'name', { get() { throw new Error('no name'); } });
    expect(classifyNotCommitted(true, unreadable)).toBe('unknown');
  });

  it.each([
    ['a lost connection reported by the server (08006)', pg('08006')],
    ['a terminated backend (57P01)', pg('57P01')],
    ['statement_completion_unknown (40003)', pg('40003')],
    ['CONNECTION_CLOSED', plain('CONNECTION_CLOSED')],
    ['ECONNRESET', plain('ECONNRESET')],
    ['EPIPE, which has the shape of a SQLSTATE', plain('EPIPE')],
    ['a plain error', new Error('?')],
    ['no error value', undefined],
  ])('is unknown after COMMIT was sent for %s', (_name, err) => {
    expect(classifyNotCommitted(true, err)).toBe('unknown');
  });
});
