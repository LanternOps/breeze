import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * These tests use `vi.resetModules()` + `vi.doMock(...)` so each test gets a
 * fresh module instance with its own retry queue. Mocks must be set up BEFORE
 * the dynamic `import('./auditService')` call inside each test.
 *
 * We mock:
 *   - `../db` to stub the Drizzle insert chain (`db.insert(...).values(...)`).
 *   - `../db/schema` because the real schema barrel pulls in every table
 *     definition and is slow / unnecessary for these tests.
 *   - `./sentry` (the in-house wrapper) to assert Sentry capture happens on
 *     retry exhaustion and queue-full drops.
 */

function buildDbMock(persistBehavior: () => Promise<unknown>) {
  return {
    db: {
      insert: vi.fn(() => ({
        values: vi.fn(async () => persistBehavior()),
      })),
    },
    withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
  };
}

function mockSchema() {
  vi.doMock('../db/schema', () => ({ auditLogs: {} }));
}

describe('audit write retry queue', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('queues a failed write and drains it successfully on retry', async () => {
    let calls = 0;
    vi.doMock('../db', () =>
      buildDbMock(async () => {
        calls++;
        if (calls === 1) throw new Error('boom');
        return undefined;
      })
    );
    mockSchema();
    vi.doMock('./sentry', () => ({ captureException: vi.fn() }));

    const { createAuditLogAsync, drainAuditRetryQueue, _resetRetryQueueForTest } =
      await import('./auditService');

    _resetRetryQueueForTest();

    await createAuditLogAsync({
      actorType: 'system',
      actorId: '00000000-0000-0000-0000-000000000001',
      action: 'test.retry',
      resourceType: 'test',
      result: 'success',
    });

    // First attempt failed → entry queued. Force-drain with a `nowMs` past
    // the initial 5s backoff window so the retry actually runs.
    const stats = await drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });
    expect(stats.attempted).toBe(1);
    expect(stats.successful).toBe(1);
    expect(stats.dropped).toBe(0);
    expect(calls).toBe(2);
  });

  it('drops entries after MAX_ATTEMPTS and captures via Sentry', async () => {
    vi.doMock('../db', () =>
      buildDbMock(async () => {
        throw new Error('persistent failure');
      })
    );
    mockSchema();
    const sentryCapture = vi.fn();
    vi.doMock('./sentry', () => ({ captureException: sentryCapture }));

    const { createAuditLogAsync, drainAuditRetryQueue, _resetRetryQueueForTest } =
      await import('./auditService');

    _resetRetryQueueForTest();

    await createAuditLogAsync({
      actorType: 'system',
      actorId: '00000000-0000-0000-0000-000000000002',
      action: 'test.persistent',
      resourceType: 'test',
      result: 'success',
    });

    // The initial write failed → queued (attempts=1). MAX_ATTEMPTS=3, so two
    // more failed drains exhaust and drop. Advance `nowMs` past each
    // exponential-backoff window so every drain actually retries instead of
    // skipping on `nextAt > now`. Extra drains past exhaustion are no-ops.
    let t = Date.now() + 60_000; // start well past any initial backoff
    for (let i = 0; i < 5; i++) {
      await drainAuditRetryQueue({ nowMs: t });
      t += 10 * 60 * 1000; // jump 10 minutes per drain — well past 5s*2^n
    }
    expect(sentryCapture).toHaveBeenCalledTimes(1);
  });

  it('does not block the caller when the queue is full', async () => {
    vi.doMock('../db', () =>
      buildDbMock(async () => {
        throw new Error('boom');
      })
    );
    mockSchema();
    vi.doMock('./sentry', () => ({ captureException: vi.fn() }));

    const { createAuditLogAsync, _resetRetryQueueForTest } = await import(
      './auditService'
    );
    _resetRetryQueueForTest();

    const start = Date.now();
    for (let i = 0; i < 10_005; i++) {
      await createAuditLogAsync({
        actorType: 'system',
        actorId: `00000000-0000-0000-0000-${i.toString().padStart(12, '0')}`,
        action: 'test.fill',
        resourceType: 'test',
        result: 'success',
      });
    }
    // Must finish well under 10s even with persistent failures — the queue
    // caps at MAX_QUEUE and we don't await retries inline.
    expect(Date.now() - start).toBeLessThan(10_000);
  });
});

describe('entry ids made by the writer (#14783)', () => {
  const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const params = {
    actorType: 'system' as const,
    actorId: '00000000-0000-0000-0000-000000000001',
    action: 'test.ids',
    resourceType: 'test',
    result: 'success' as const,
  };
  const unique = (constraint: string) =>
    Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: constraint }),
    });

  /** `outcomes` are consumed one per insert; an Error rejects it. */
  async function load(outcomes: Array<Error | undefined>) {
    const rows: Array<Record<string, unknown>> = [];
    vi.doMock('../db', () => ({
      db: {
        insert: () => ({
          values: async (row: Record<string, unknown>) => {
            rows.push(row);
            const outcome = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
            if (outcome) throw outcome;
          },
        }),
      },
      withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
      runOutsideDbContext: (fn: () => unknown) => fn(),
    }));
    mockSchema();
    const captureException = vi.fn();
    vi.doMock('./sentry', () => ({ captureException }));
    return { rows, captureException, audit: await import('./auditService') };
  }

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('gives every entry a v4 id, and a retry uses the same one', async () => {
    const { rows, audit } = await load([new Error('connection lost'), undefined]);
    await audit.createAuditLogAsync(params);
    await audit.drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });
    await audit.createAuditLog(params);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.id).toMatch(V4);
    expect(rows[1]!.id).toBe(rows[0]!.id);
    expect(rows[2]!.id).toMatch(V4);
    expect(rows[2]!.id).not.toBe(rows[0]!.id);
  });

  it('takes a unique violation on the primary key as stored: an earlier attempt landed', async () => {
    const { audit, captureException } = await load([new Error('answer lost'), unique('audit_logs_pkey')]);
    await audit.createAuditLogAsync(params);
    const stats = await audit.drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });
    expect(stats).toEqual({ attempted: 1, successful: 1, dropped: 0 });
    expect(audit.getAuditRetryQueueStats()).toMatchObject({ depth: 0, bytes: 0, droppedPermanent: 0 });
    expect(captureException).not.toHaveBeenCalled();
  });

  it('keeps any other unique violation permanent', async () => {
    const { audit, captureException } = await load([unique('some_other_key')]);
    await audit.createAuditLogAsync(params);
    expect(audit.getAuditRetryQueueStats()).toMatchObject({ depth: 0, droppedPermanent: 1 });
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('reports what the first attempt came to, and never rejects', async () => {
    const entry = { ...params, id: '3f0c1b52-7a7e-4c5e-9a53-0d7f7a1f2b11' };
    const { audit } = await load([
      undefined, unique('audit_logs_pkey'), new Error('timeout'), Object.assign(new Error('bad'), { code: '22001' }),
    ]);
    expect(await audit.storeOrQueue(entry)).toBe('stored');
    expect(await audit.storeOrQueue(entry)).toBe('stored');
    expect(await audit.storeOrQueue(entry)).toBe('queued');
    expect(await audit.storeOrQueue(entry)).toBe('dropped');
  });

  it('queues a correction only while the queue is under half of its limits', async () => {
    const { audit } = await load([new Error('database down')]);
    const entry = () => ({ ...params, id: crypto.randomUUID() });
    expect(await audit.storeOrQueue(entry(), 'half')).toBe('queued');
    for (let i = 1; i < 5_000; i += 1) await audit.storeOrQueue(entry());
    expect(audit.getAuditRetryQueueDepth()).toBe(5_000);
    expect(await audit.storeOrQueue(entry(), 'half')).toBe('dropped');
    expect(await audit.storeOrQueue(entry())).toBe('queued');
    expect(audit.getAuditRetryQueueStats().droppedFull).toBe(1);
  });

  it('applies the half rule to the byte limit too', async () => {
    const { audit } = await load([new Error('database down')]);
    const big = () => ({
      ...params, id: crypto.randomUUID(), details: { note: 'x'.repeat(Math.ceil(audit.AUDIT_RETRY_QUEUE_MAX_BYTES * 0.45)) },
    });
    expect(await audit.storeOrQueue(big(), 'half')).toBe('queued');
    expect(await audit.storeOrQueue(big(), 'half')).toBe('dropped');
    expect(await audit.storeOrQueue(big())).toBe('queued');
  });
});

describe('remembering an entry for a correction never fails the caller (#14783)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it.each(['createAuditLogAsync', 'createAuditLog'] as const)('%s stores the entry and resolves', async (writer) => {
    const values = vi.fn(async (_row: { id: string }) => undefined);
    vi.doMock('../db', () => ({
      db: { insert: () => ({ values }) },
      withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
      runOutsideDbContext: (fn: () => unknown) => fn(),
    }));
    mockSchema();
    vi.doMock('./sentry', () => ({ captureException: vi.fn() }));
    vi.doMock('./auditCorrections', () => ({ rememberForCorrection: () => { throw new Error('secret-hostname'); } }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const service = await import('./auditService');
      let written!: Promise<void>;
      const marked = await service.runWithAuditRequestTracking(async () => {
        written = service[writer]({
          actorType: 'user', actorId: '00000000-0000-0000-0000-000000000001', actorEmail: 'tech@example.test',
          action: 'device.update', resourceType: 'device', resourceName: 'secret-hostname', result: 'success',
        });
        if (writer === 'createAuditLog') await written;
        else written.catch(() => undefined); // not awaited, so the mark below was set synchronously
      });
      await expect(written).resolves.toBeUndefined();
      expect(marked).toBe(true);
      expect(values).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(error.mock.calls[0]);
      expect(logged).toContain(values.mock.calls[0]![0].id);
      expect(logged).not.toContain('secret-hostname');
      expect(logged).not.toContain('tech@example.test');
    } finally {
      error.mockRestore();
      vi.doUnmock('./auditCorrections');
    }
  });
});
