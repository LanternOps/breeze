/**
 * Work deferred with `runAfterDbContextExit` must never run while the context's
 * transaction still holds its pooled connection. Queue/Redis round trips made
 * inside a held transaction keep the connection idle-in-transaction for as
 * long as Redis takes, and a stalled Redis stalls the request with it.
 *
 * `drizzle` is faked so the transaction's lifetime is observable: `depth` is 1
 * exactly while a transaction callback is running (and until it settles).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { drizzleFactory, depth, driver } = vi.hoisted(() => {
  const depth = { value: 0 };
  // What the driver rejects with AFTER a callback returned: at COMMIT, or for the
  // next savepoint (postgres.js does both when a caught statement had failed).
  const driver: { commitError?: unknown; savepointError?: unknown } = {};
  const tx = {
    execute: () => Promise.resolve([]),
    // Savepoints (withDbTransaction) run on the same connection.
    transaction: async (fn: (t: unknown) => Promise<unknown>) => {
      const result = await fn(tx);
      if (driver.savepointError !== undefined) {
        const error = driver.savepointError;
        driver.savepointError = undefined;
        throw error;
      }
      return result;
    },
  };
  const drizzleFactory = vi.fn(() => ({
    transaction: async (fn: (t: unknown) => Promise<unknown>) => {
      depth.value += 1;
      try {
        const result = await fn(tx);
        if (driver.commitError !== undefined) throw driver.commitError;
        return result;
      } finally {
        depth.value -= 1;
      }
    },
  }));
  return { drizzleFactory, depth, driver };
});

vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: drizzleFactory }));
vi.mock('postgres', () => ({
  default: vi.fn(() => Object.assign(vi.fn(), { options: { parsers: {}, serializers: {} } })),
}));

const originalEnv = { ...process.env };

async function loadDb() {
  return import('./index');
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('runAfterDbContextExit', () => {
  beforeEach(() => {
    vi.resetModules();
    depth.value = 0;
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('runs deferred work only after the outermost transaction has settled, outside any context', async () => {
    const db = await loadDb();
    const seen: Array<{ depth: number; context: boolean }> = [];
    const task = vi.fn(async () => {
      seen.push({ depth: depth.value, context: db.hasDbAccessContext() });
    });

    await db.withSystemDbAccessContext(async () => {
      // A joined inner context and a savepoint both defer to the outermost exit.
      await db.withDbAccessContext({ scope: 'organization', orgId: 'o1', accessibleOrgIds: ['o1'] }, async () => {
        await db.withDbTransaction(async () => {
          db.runAfterDbContextExit('test.deferred', task);
        });
      });
      await settle();
      expect(task).not.toHaveBeenCalled();
      expect(depth.value).toBe(1);
    }, 'afterContextExit.test');

    await settle();
    expect(task).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ depth: 0, context: false }]);
  });

  it('still runs after a context whose work failed, and the caller sees the original error', async () => {
    const db = await loadDb();
    const task = vi.fn(async () => undefined);
    const failure = new Error('statement failed');
    await expect(
      db.withSystemDbAccessContext(async () => {
        db.runAfterDbContextExit('test.deferred', task);
        throw failure;
      }),
    ).rejects.toBe(failure);
    await settle();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('never delays the caller and never surfaces a failure of the deferred work', async () => {
    const db = await loadDb();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hung = vi.fn(() => new Promise<void>(() => {}));
    const failing = vi.fn(async () => {
      throw new Error('queue unavailable');
    });
    await expect(
      db.withSystemDbAccessContext(async () => {
        db.runAfterDbContextExit('test.hung', hung);
        db.runAfterDbContextExit('test.failing', failing);
        return 'done';
      }),
    ).resolves.toBe('done');
    await settle();
    expect(hung).toHaveBeenCalledTimes(1);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('test.failing'),
      expect.objectContaining({ error: 'queue unavailable' }),
    );
  });

  it('runs promptly, outside any context, when no context is held', async () => {
    const db = await loadDb();
    const seen: boolean[] = [];
    db.runAfterDbContextExit('test.immediate', async () => {
      seen.push(db.hasDbAccessContext());
    });
    await settle();
    expect(seen).toEqual([false]);
  });
});

describe('runAfterDbContextCommit (#7277)', () => {
  beforeEach(() => {
    vi.resetModules();
    depth.value = 0;
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('runs after the outermost transaction COMMITS, outside any context', async () => {
    const db = await loadDb();
    const seen: Array<{ depth: number; context: boolean }> = [];
    const task = vi.fn(async () => {
      seen.push({ depth: depth.value, context: db.hasDbAccessContext() });
    });
    await db.withSystemDbAccessContext(async () => {
      await db.withDbTransaction(async () => {
        db.runAfterDbContextCommit('test.commit', task);
      });
      await settle();
      expect(task).not.toHaveBeenCalled();
    }, 'afterContextCommit.test');
    await settle();
    expect(task).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ depth: 0, context: false }]);
  });

  it('NEVER runs when the transaction rolls back, while runAfterDbContextExit still does', async () => {
    const db = await loadDb();
    const commitOnly = vi.fn(async () => undefined);
    const either = vi.fn(async () => undefined);
    await expect(
      db.withSystemDbAccessContext(async () => {
        db.runAfterDbContextCommit('test.commit', commitOnly);
        db.runAfterDbContextExit('test.exit', either);
        throw new Error('statement failed');
      }),
    ).rejects.toThrow('statement failed');
    await settle();
    expect(commitOnly).not.toHaveBeenCalled();
    expect(either).toHaveBeenCalledTimes(1);
  });

  it('has started by the time the caller resumes after its context returns (#14533 round 5)', async () => {
    // The helper-settings resolver defers its enabled:false cache write here.
    // A caller that clears that key right after its context returns relies on
    // the write having been issued first. Round 4 added a second `.finally`
    // hop for the readiness hook before deferred work starts. That put the
    // write a tick behind the caller, so it landed after the caller's purge.
    const db = await loadDb();
    const order: string[] = [];
    await db.withDbAccessContext({ scope: 'organization', orgId: 'o1', accessibleOrgIds: ['o1'] }, async () => {
      db.runAfterDbContextCommit('test.commit-order', () => { order.push('deferred'); });
    });
    order.push('caller');
    await db.withSystemDbAccessContext(async () => {
      db.runAfterDbContextCommit('test.commit-order-system', () => { order.push('deferred-system'); });
    }, 'afterContextCommit.order.test');
    order.push('caller-system');
    expect(order).toEqual(['deferred', 'caller', 'deferred-system', 'caller-system']);
  });

  it('runs promptly when no context is held (autocommit)', async () => {
    const db = await loadDb();
    const task = vi.fn(async () => undefined);
    db.runAfterDbContextCommit('test.none', task);
    await settle();
    expect(task).toHaveBeenCalledTimes(1);
  });
});

describe('transaction scope (#14783)', () => {
  beforeEach(() => {
    vi.resetModules();
    depth.value = 0;
    driver.commitError = undefined;
    driver.savepointError = undefined;
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
  });
  afterEach(() => {
    driver.commitError = undefined;
    driver.savepointError = undefined;
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  async function load() {
    const db = await loadDb();
    return { db, scope: await import('./transactionScope') };
  }
  const pg = (code: string) => Object.assign(new Error('server error'), { name: 'PostgresError', code });
  const plain = (code: string) => Object.assign(new Error('socket error'), { code });

  it('gives a joined context and a savepoint the outer scope, and runOutsideDbContext none', async () => {
    const { db, scope } = await load();
    expect(scope.currentFrame()).toBeUndefined();
    let kept: ReturnType<typeof scope.currentFrame>;
    await db.withSystemDbAccessContext(async () => {
      kept = scope.currentFrame();
      expect(kept).toBeDefined();
      await db.withDbAccessContext({ scope: 'organization', orgId: 'o1', accessibleOrgIds: ['o1'] }, async () => {
        expect(scope.currentFrame()).toBe(kept);
      });
      await db.withDbTransaction(async () => {
        expect(scope.currentFrame()).not.toBe(kept);
        expect(scope.currentFrame()).toMatchObject({ scope: kept!.scope, parent: kept });
      });
      await db.db.transaction(async () => {
        expect(scope.currentFrame()).toMatchObject({ scope: kept!.scope, parent: kept });
      });
      db.runOutsideDbContext(() => expect(scope.currentFrame()).toBeUndefined());
      await db.runOutsideDbContext(() => db.withSystemDbAccessContext(async () => {
        expect(scope.currentFrame()!.scope).not.toBe(kept!.scope);
      }));
    });
    await settle();
    expect(kept!.scope).toMatchObject({ state: 'settled', commitReached: true });
  });

  it.each([
    ['a commit', undefined, 'committed'],
    ['a deferred foreign key refused at COMMIT (23503)', pg('23503'), 'not_saved'],
    ['EPIPE at COMMIT', plain('EPIPE'), 'unknown'],
    ['ECONNRESET at COMMIT', plain('ECONNRESET'), 'unknown'],
    ['CONNECTION_CLOSED at COMMIT', plain('CONNECTION_CLOSED'), 'unknown'],
    ['a terminated backend at COMMIT (57P01)', pg('57P01'), 'unknown'],
  ])('reports the end of the transaction for %s', async (_name, commitError, expected) => {
    const { db, scope } = await load();
    driver.commitError = commitError;
    const ends: string[] = [];
    const seen: Array<{ depth: number; context: boolean; frame: unknown }> = [];
    await db.withSystemDbAccessContext(async () => {
      scope.currentFrame()!.scope.onEnd = (how) => {
        ends.push(how);
        return async () => {
          seen.push({ depth: depth.value, context: db.hasDbAccessContext(), frame: scope.currentFrame() });
        };
      };
    }).catch((err: unknown) => expect(err).toBe(commitError));
    await settle();
    expect(ends).toEqual([expected]);
    expect(seen).toEqual([{ depth: 0, context: false, frame: undefined }]);
  });

  it('reports an archived-organization read that lost its COMMIT answer as unknown', async () => {
    const { db, scope } = await load();
    driver.commitError = plain('ECONNRESET');
    const onEnd = vi.fn(() => undefined);
    await expect(db.withArchivedOrgReadContext(['22222222-2222-4222-8222-222222222222'], async () => {
      scope.currentFrame()!.scope.onEnd = onEnd;
    })).rejects.toThrow('socket error');
    await settle();
    expect(onEnd.mock.calls).toEqual([['unknown']]);
  });

  it('reports not_saved when the work threw, because COMMIT was never sent', async () => {
    const { db, scope } = await load();
    const onEnd = vi.fn(() => undefined);
    await expect(db.withSystemDbAccessContext(async () => {
      scope.currentFrame()!.scope.onEnd = onEnd;
      throw plain('CONNECTION_CLOSED');
    })).rejects.toThrow('socket error');
    await settle();
    expect(onEnd.mock.calls).toEqual([['not_saved']]);
  });

  it.each(['withDbTransaction', 'db.transaction'] as const)(
    'marks the savepoint of %s that the driver rolls back after its callback returned',
    async (opener) => {
      const { db, scope } = await load();
      let inner: ReturnType<typeof scope.currentFrame>;
      await db.withSystemDbAccessContext(async () => {
        const root = scope.currentFrame()!;
        driver.savepointError = pg('23505');
        const work = async () => { inner = scope.currentFrame(); };
        await expect(opener === 'withDbTransaction' ? db.withDbTransaction(work) : db.db.transaction(work))
          .rejects.toMatchObject({ code: '23505' });
        expect(inner!.rolledBack).toBe(true);
        expect(root.rolledBack).toBe(false);
      });
    },
  );

  it('starts after-commit work before the end is reported, and survives a failing onEnd', async () => {
    const { db, scope } = await load();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order: string[] = [];
    await db.withSystemDbAccessContext(async () => {
      db.runAfterDbContextCommit('test.commit', () => { order.push('deferred'); });
      scope.currentFrame()!.scope.onEnd = () => { order.push('end'); throw new Error('boom'); };
    });
    order.push('caller');
    await settle();
    expect(order).toEqual(['deferred', 'end', 'caller']);
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe('joinHeldTransaction', () => {
  beforeEach(() => {
    vi.resetModules();
    depth.value = 0;
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
    process.env.DATABASE_URL_APP = 'postgresql://breeze_app:pw@database.example.test:5432/breeze';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('is not called without a held transaction', async () => {
    const { joinHeldTransaction, runOutsideDbContext, withSystemDbAccessContext } = await loadDb();
    const work = vi.fn(async () => 1);
    expect(joinHeldTransaction(work)).toBeUndefined();
    await withSystemDbAccessContext(async () => {
      expect(runOutsideDbContext(() => joinHeldTransaction(work))).toBeUndefined();
    });
    expect(work).not.toHaveBeenCalled();
  });

  it('keeps the transaction open until work that nobody awaited has ended', async () => {
    const { joinHeldTransaction, withSystemDbAccessContext } = await loadDb();
    const depths: number[] = [];
    await withSystemDbAccessContext(async () => {
      void joinHeldTransaction(async () => {
        await settle();
        depths.push(depth.value);
        // Work that joins while the first one is still running counts too.
        void joinHeldTransaction(async () => { await settle(); depths.push(depth.value); });
      });
    });
    expect(depths).toEqual([1, 1]);
  });

  it('is not called any more once the transaction has ended', async () => {
    const { hasDbAccessContext, joinHeldTransaction, withSystemDbAccessContext } = await loadDb();
    const work = vi.fn(async () => 1);
    let late: Promise<unknown> | undefined;
    await withSystemDbAccessContext(async () => {
      late = (async () => {
        await settle();
        return [hasDbAccessContext(), joinHeldTransaction(work)];
      })();
    });
    expect(await late).toEqual([true, undefined]);
    expect(work).not.toHaveBeenCalled();
  });

  it('a failure stays with the work, and the caller decides', async () => {
    const { joinHeldTransaction, withSystemDbAccessContext } = await loadDb();
    await expect(withSystemDbAccessContext(async () => {
      await expect(joinHeldTransaction(async () => { throw new Error('no'); })).rejects.toThrow('no');
      return 'kept';
    })).resolves.toBe('kept');
  });
});
