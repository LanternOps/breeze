import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The audit writer bounds every field to its column before the insert, drops a
 * write that fails for a reason a retry cannot change, and bounds the retry
 * queue by bytes as well as by entries. Same fresh-module pattern as
 * auditService.test.ts: each test gets its own queue.
 */

type InsertedRow = Record<string, unknown>;

function mockDb(persist: (row: InsertedRow) => Promise<unknown>) {
  const inserted: InsertedRow[] = [];
  vi.doMock('../db', () => ({
    db: {
      insert: vi.fn(() => ({
        values: vi.fn(async (row: InsertedRow) => {
          inserted.push(row);
          return persist(row);
        }),
      })),
    },
    withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
  }));
  vi.doMock('../db/schema', () => ({ auditLogs: {} }));
  vi.doMock('./sentry', () => ({ captureException: vi.fn() }));
  return inserted;
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const ACTOR = '00000000-0000-0000-0000-000000000001';

describe('audit writer field bounds', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('truncates every bounded column with a marker so a caller value cannot fail the insert', async () => {
    const inserted = mockDb(async () => undefined);
    const { createAuditLogAsync } = await import('./auditService');

    await createAuditLogAsync({
      actorType: 'system',
      actorId: ACTOR,
      actorEmail: `${'e'.repeat(400)}@example.test`,
      action: 'a'.repeat(300),
      resourceType: 'r'.repeat(80),
      resourceName: 'h'.repeat(1024 * 1024),
      ipAddress: '1'.repeat(100),
      userAgent: 'u'.repeat(64 * 1024),
      errorMessage: 'm'.repeat(64 * 1024),
      result: 'denied',
    });

    expect(inserted).toHaveLength(1);
    const row = inserted[0]!;
    const limits: Record<string, number> = {
      actorEmail: 255,
      action: 100,
      resourceType: 50,
      resourceName: 255,
      ipAddress: 45,
      userAgent: 1024,
      errorMessage: 4096,
    };
    for (const [field, max] of Object.entries(limits)) {
      const value = row[field] as string;
      expect(value.length, field).toBeLessThanOrEqual(max);
      expect(value.endsWith('[truncated]'), field).toBe(true);
    }
  });

  it('leaves values within their columns untouched', async () => {
    const inserted = mockDb(async () => undefined);
    const { createAuditLogAsync } = await import('./auditService');

    await createAuditLogAsync({
      actorType: 'system',
      actorId: ACTOR,
      action: 'agent.enroll',
      resourceType: 'device',
      resourceName: 'h'.repeat(255),
      result: 'denied',
      errorMessage: 'Enrollment key not recognized',
    });

    expect(inserted[0]).toMatchObject({
      action: 'agent.enroll',
      resourceType: 'device',
      resourceName: 'h'.repeat(255),
      errorMessage: 'Enrollment key not recognized',
    });
  });

  it('replaces NUL and unpaired surrogates, which Postgres refuses in text and jsonb', async () => {
    const inserted = mockDb(async () => undefined);
    const { createAuditLogAsync } = await import('./auditService');

    await createAuditLogAsync({
      actorType: 'system',
      actorId: ACTOR,
      action: 'agent.enroll',
      resourceType: 'device',
      resourceName: 'host\u0000name\ud800',
      details: { note: 'a\u0000b', nested: ['\udc00x'] },
      result: 'denied',
    });

    const row = inserted[0]!;
    expect(row.resourceName).toBe('host�name�');
    expect(row.details).toEqual({ note: 'a�b', nested: ['�x'] });
  });
});

describe('audit retry queue: permanent failures and byte bound', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it.each([
    ['22001', 'value too long for type character varying(255)'],
    ['22021', 'invalid byte sequence for encoding "UTF8": 0x00'],
    ['22P02', 'invalid input syntax for type uuid'],
    ['23502', 'null value in column "action" violates not-null constraint'],
    ['42501', 'new row violates row-level security policy'],
  ])('drops a write that failed with SQLSTATE %s at once and counts it', async (code, message) => {
    mockDb(async () => {
      throw pgError(code, message);
    });
    const { createAuditLogAsync, getAuditRetryQueueStats } = await import('./auditService');

    await createAuditLogAsync({ actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied' });

    const stats = getAuditRetryQueueStats();
    expect(stats.depth).toBe(0);
    expect(stats.droppedPermanent).toBe(1);
  });

  it('still queues a transient failure (connection loss) for retry', async () => {
    mockDb(async () => {
      throw pgError('08006', 'connection failure');
    });
    const { createAuditLogAsync, getAuditRetryQueueStats } = await import('./auditService');

    await createAuditLogAsync({ actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied' });

    expect(getAuditRetryQueueStats()).toMatchObject({ depth: 1, droppedPermanent: 0 });
  });

  it('bounds the queue by bytes: an entry that would pass the byte budget is dropped and counted', async () => {
    mockDb(async () => {
      throw pgError('08006', 'connection failure');
    });
    const { createAuditLogAsync, getAuditRetryQueueStats, AUDIT_RETRY_QUEUE_MAX_BYTES } = await import('./auditService');

    // Each entry carries ~512 KiB of details (strings under the 2 KiB cap,
    // many keys), so the byte budget binds long before the 10,000-entry cap.
    const bigDetails: Record<string, string> = {};
    for (let i = 0; i < 256; i++) bigDetails[`k${i}`] = 'd'.repeat(2000);

    const perEntry = 256 * 2000;
    const attempts = Math.ceil(AUDIT_RETRY_QUEUE_MAX_BYTES / perEntry) + 10;
    for (let i = 0; i < attempts; i++) {
      await createAuditLogAsync({
        actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied', details: bigDetails,
      });
    }

    const stats = getAuditRetryQueueStats();
    expect(stats.bytes).toBeLessThanOrEqual(AUDIT_RETRY_QUEUE_MAX_BYTES);
    expect(stats.depth).toBeLessThan(attempts);
    expect(stats.droppedFull).toBeGreaterThan(0);
  });

  it('releases the bytes of an entry once it drains', async () => {
    let fail = true;
    mockDb(async () => {
      if (fail) throw pgError('08006', 'connection failure');
      return undefined;
    });
    const { createAuditLogAsync, drainAuditRetryQueue, getAuditRetryQueueStats } = await import('./auditService');

    await createAuditLogAsync({ actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied' });
    expect(getAuditRetryQueueStats().bytes).toBeGreaterThan(0);

    fail = false;
    await drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });
    expect(getAuditRetryQueueStats()).toMatchObject({ depth: 0, bytes: 0 });
  });

  it('drops a retry that turns permanent without spending the remaining attempts', async () => {
    let calls = 0;
    mockDb(async () => {
      calls++;
      if (calls === 1) throw pgError('08006', 'connection failure');
      throw pgError('22001', 'value too long');
    });
    const { createAuditLogAsync, drainAuditRetryQueue, getAuditRetryQueueStats } = await import('./auditService');

    await createAuditLogAsync({ actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied' });
    const drained = await drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });

    expect(drained.dropped).toBe(1);
    expect(getAuditRetryQueueStats()).toMatchObject({ depth: 0, bytes: 0, droppedPermanent: 1 });
  });
});

describe('audit retry queue: a missing referenced row is retried, not dropped', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('queues a foreign-key failure (23503) for the bounded retries: the referenced row may not be committed yet', async () => {
    let calls = 0;
    mockDb(async () => {
      calls++;
      if (calls === 1) throw pgError('23503', 'insert or update on table "audit_logs" violates foreign key constraint');
      return undefined;
    });
    const { createAuditLogAsync, drainAuditRetryQueue, getAuditRetryQueueStats } = await import('./auditService');

    await createAuditLogAsync({ actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied' });
    expect(getAuditRetryQueueStats()).toMatchObject({ depth: 1, droppedPermanent: 0 });

    const drained = await drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });
    expect(drained.successful).toBe(1);
    expect(getAuditRetryQueueStats()).toMatchObject({ depth: 0, droppedPermanent: 0 });
  });
});

describe('audit drops are visible', () => {
  const ORG = '00000000-0000-0000-0000-0000000000aa';
  const RESOURCE = '00000000-0000-0000-0000-0000000000bb';
  const FREE_TEXT = ['secret-host-name', 'free text note', 'error body text', 'agent/1.0 (free)', 'person@example.test'];
  const entry = {
    orgId: ORG,
    actorType: 'user' as const,
    actorId: ACTOR,
    actorEmail: 'person@example.test',
    action: 'device.update',
    resourceType: 'device',
    resourceId: RESOURCE,
    resourceName: 'secret-host-name',
    details: { note: 'free text note' },
    errorMessage: 'error body text',
    userAgent: 'agent/1.0 (free)',
    result: 'failure' as const,
  };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function withProductionLogging<T>(fn: (errorSpy: ReturnType<typeof vi.spyOn>) => Promise<T>): Promise<T> {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      return await fn(errorSpy);
    } finally {
      process.env.NODE_ENV = previous;
      errorSpy.mockRestore();
    }
  }

  it('logs a dropped row with ids, action, resource and error class only, never its free-text fields', async () => {
    mockDb(async () => {
      throw pgError('23502', 'null value in column "x" violates not-null constraint');
    });
    const { createAuditLogAsync } = await import('./auditService');

    await withProductionLogging(async (errorSpy) => {
      await createAuditLogAsync(entry);
      const dropLines = errorSpy.mock.calls.filter((args: unknown[]) => String(args[0]).includes('dropping entry'));
      expect(dropLines).toHaveLength(1);
      expect(dropLines[0]![1]).toEqual({
        reason: 'permanent',
        orgId: ORG,
        actorId: ACTOR,
        action: 'device.update',
        resourceType: 'device',
        resourceId: RESOURCE,
        errorClass: '23',
        code: '23502',
      });
      const logged = JSON.stringify(errorSpy.mock.calls);
      for (const text of FREE_TEXT) expect(logged).not.toContain(text);
    });
  });

  it('logs a row dropped after its retries with the same fields and the error class of the last failure', async () => {
    mockDb(async () => {
      throw Object.assign(new Error('Connection terminated unexpectedly: secret-host-name'), { code: '08006' });
    });
    const { createAuditLogAsync, drainAuditRetryQueue } = await import('./auditService');

    await withProductionLogging(async (errorSpy) => {
      await createAuditLogAsync(entry);
      await drainAuditRetryQueue({ nowMs: Date.now() + 60_000 });
      await drainAuditRetryQueue({ nowMs: Date.now() + 10 * 60_000 });
      const dropLines = errorSpy.mock.calls.filter((args: unknown[]) => String(args[0]).includes('dropping entry'));
      expect(dropLines).toHaveLength(1);
      expect(dropLines[0]![1]).toEqual({
        reason: 'exhausted',
        orgId: ORG,
        actorId: ACTOR,
        action: 'device.update',
        resourceType: 'device',
        resourceId: RESOURCE,
        errorClass: '08',
        code: '08006',
      });
      const dropText = JSON.stringify(dropLines);
      for (const text of FREE_TEXT) expect(dropText).not.toContain(text);
    });
  });

  it('publishes the queue depth, bytes and drops on the service metrics registry', async () => {
    mockDb(async () => {
      throw pgError('22001', 'value too long');
    });
    const { createAuditLogAsync } = await import('./auditService');
    const { metricsRegistry } = await import('./metricsRegistry');

    await createAuditLogAsync({ actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'denied' });

    const text = await metricsRegistry.metrics();
    expect(text).toMatch(/^breeze_audit_writes_dropped_total\{reason="permanent"\} 1$/m);
    expect(text).toMatch(/^breeze_audit_writes_dropped_total\{reason="queue_full"\} 0$/m);
    expect(text).toMatch(/^breeze_audit_writes_dropped_total\{reason="exhausted"\} 0$/m);
    expect(text).toMatch(/^breeze_audit_retry_queue_depth 0$/m);
    expect(text).toMatch(/^breeze_audit_retry_queue_bytes 0$/m);
  });
});

describe('rows built for a service transaction are bounded before they leave the builder', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('buildAuditLogParams returns every bounded column within its width', async () => {
    mockDb(async () => undefined);
    const { buildAuditLogParams } = await import('./auditEvents');
    const c = { req: { header: (name: string) => (name.toLowerCase() === 'user-agent' ? 'u'.repeat(64 * 1024) : undefined) } };

    const row = buildAuditLogParams(c, {
      orgId: null,
      actorType: 'system',
      actorId: ACTOR,
      actorEmail: `${'e'.repeat(400)}@example.test`,
      action: 'a'.repeat(300),
      resourceType: 'r'.repeat(80),
      resourceName: 'h'.repeat(4096),
      ipAddress: '1'.repeat(100),
      errorMessage: 'm'.repeat(64 * 1024),
      details: { text: 'nul\u0000inside' },
    }) as unknown as Record<string, unknown>;

    const limits: Record<string, number> = {
      actorEmail: 255, action: 100, resourceType: 50, resourceName: 255, ipAddress: 45, userAgent: 1024, errorMessage: 4096,
    };
    for (const [field, max] of Object.entries(limits)) {
      const value = row[field] as string;
      expect(value.length, field).toBeLessThanOrEqual(max);
      expect(value.endsWith('[truncated]'), field).toBe(true);
    }
    expect(JSON.stringify(row.details)).not.toContain('\\u0000');
  });
});

describe('details are bounded in the form they are stored', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('applies a value\'s own serialisation (toJSON) before cleaning, so the stored JSON is unchanged', async () => {
    const inserted = mockDb(async () => undefined);
    const { createAuditLogAsync } = await import('./auditService');

    await createAuditLogAsync({
      actorType: 'system', actorId: ACTOR, action: 'x', resourceType: 'y', result: 'success',
      details: {
        url: new URL('https://example.test/path?q=1'),
        when: new Date('2026-01-02T03:04:05.000Z'),
        custom: { toJSON: () => ({ shown: 'nul\u0000here' }), hidden: 'not stored' },
      },
    });

    const details = inserted[0]!.details as Record<string, unknown>;
    expect(details).toEqual({
      url: 'https://example.test/path?q=1',
      when: '2026-01-02T03:04:05.000Z',
      custom: { shown: 'nul�here' },
    });
  });
});
