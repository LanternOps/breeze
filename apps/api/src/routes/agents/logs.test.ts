import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const AGENT_ID = 'agent-001';
const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Depth of the (mocked) savepoint the route is currently inside, so tests can
// assert that each insert ran inside `withDbTransaction`.
const savepointDepth = vi.hoisted(() => ({ value: 0 }));

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => {
    savepointDepth.value += 1;
    try {
      return await fn();
    } finally {
      savepointDepth.value -= 1;
    }
  }),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: {
    id: 'id',
    agentId: 'agent_id',
    orgId: 'org_id',
    lastLogAt: 'last_log_at',
  },
  agentLogs: {
    deviceId: 'device_id',
    orgId: 'org_id',
    timestamp: 'timestamp',
    level: 'level',
    component: 'component',
    message: 'message',
    fields: 'fields',
    agentVersion: 'agent_version',
  },
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
}));

vi.mock('../../services/sentry', () => ({
  captureException: vi.fn(),
}));

// Default: no Redis client, so the ingest quota check fails open (allowed)
// and existing tests are unaffected. Quota-specific tests below override
// `checkAndConsumeIngestQuota` directly.
vi.mock('../../services/redis', () => ({
  getRedis: vi.fn(() => ({})),
}));

vi.mock('../../services/ingestQuota', () => ({
  checkAndConsumeIngestQuota: vi.fn().mockResolvedValue({ allowed: true, rowsUsed: 0, bytesUsed: 0 }),
}));

const recordAgentIngestSubmission = vi.hoisted(() => vi.fn());
vi.mock('../metrics', () => ({ recordAgentIngestSubmission }));

import { db, withDbTransaction } from '../../db';
import { writeAuditEvent } from '../../services/auditEvents';
import { captureException } from '../../services/sentry';
import { checkAndConsumeIngestQuota } from '../../services/ingestQuota';
import { logsRoutes } from './logs';
import { redactAgentLogFields } from '../../services/logRedaction';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockDeviceLookup(found: boolean) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi
          .fn()
          .mockResolvedValue(
            found ? [{ id: DEVICE_ID, agentId: AGENT_ID, orgId: ORG_ID }] : []
          ),
      }),
    }),
  } as any);
}

function mockInsertSuccess() {
  const values = vi.fn().mockResolvedValue(undefined);
  vi.mocked(db.insert).mockReturnValue({
    values,
  } as any);
  return values;
}

// The route inserts in batches of 100. This lets the FIRST batch land and the
// SECOND batch throw, so we exercise the partial-insert path (some rows in,
// some lost) while the swallowed error still leaves an ingest-audit trail.
function mockInsertPartial() {
  const values = vi
    .fn()
    .mockResolvedValueOnce(undefined) // first 100-row batch succeeds
    .mockRejectedValueOnce(new Error('insert failed for batch 2'));
  vi.mocked(db.insert).mockReturnValue({ values } as any);
  return values;
}

// Every batch insert throws → inserted stays 0.
function mockInsertFailure() {
  const values = vi.fn().mockRejectedValue(new Error('insert failed'));
  vi.mocked(db.insert).mockReturnValue({ values } as any);
  return values;
}

function mockUpdateSuccess() {
  const where = vi.fn().mockResolvedValue(undefined);
  const set = vi.fn().mockReturnValue({ where });
  vi.mocked(db.update).mockReturnValue({ set } as any);
  return { set, where };
}

/**
 * Flattens a drizzle condition to its static text. drizzle-orm's `and`/`or`/
 * `isNull`/`lt`/`eq` are NOT mocked in this file, so the `where` mock above
 * captures the REAL SQL fragment the route built — this lets the throttle
 * tests assert on the actual predicate (column + threshold), not just that
 * `where` was called some number of times. Mirrors the identical helper in
 * enrollmentKeys_get_rotate_delete.test.ts / jobs/enrollmentKeyCleanup.test.ts.
 */
function sqlText(q: unknown): string {
  if (q == null) return '';
  if (typeof q === 'string') return q;
  if (q instanceof Date) return q.toISOString();
  const obj = q as { queryChunks?: unknown[]; value?: unknown; getSQL?: () => unknown };
  if (Array.isArray(obj.queryChunks)) return obj.queryChunks.map(sqlText).join(' ');
  if (Array.isArray(obj.value)) return (obj.value as unknown[]).map(sqlText).join('');
  if (obj.value instanceof Date) return obj.value.toISOString();
  if (typeof obj.value === 'string' || typeof obj.value === 'number') return String(obj.value);
  if (typeof obj.getSQL === 'function') return sqlText(obj.getSQL());
  return '';
}

function makeLogEntry(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    timestamp: '2026-05-01T00:00:00.000Z',
    level: 'info',
    component: 'test',
    message: 'hello',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('agent logs routes', () => {
  let app: Hono;
  // The credential agentAuthMiddleware authenticated (routes/agents/index.ts).
  let credentialRole: 'agent' | 'watchdog';

  beforeEach(() => {
    vi.clearAllMocks();
    credentialRole = 'agent';
    app = new Hono();
    app.use('/agents/*', async (c, next) => {
      c.set('agent', {
        deviceId: DEVICE_ID,
        agentId: AGENT_ID,
        orgId: ORG_ID,
        role: credentialRole,
      } as never);
      await next();
    });
    app.route('/agents', logsRoutes);
    // Default: the #7067 last_log_at update succeeds silently. Tests that
    // care about its call shape override this directly.
    mockUpdateSuccess();
  });

  it('clamps excessive future event time and records server-authored provenance', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-01T12:00:00.000Z'));
    try {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [makeLogEntry({
            timestamp: '2099-01-01T00:00:00.000Z',
            fields: { sequence: 7, timestampClamped: false },
          })],
        }),
      });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalledWith([
        expect.objectContaining({
          timestamp: new Date('2026-05-01T12:00:00.000Z'),
          fields: {
            sequence: 7,
            originalTimestamp: '2099-01-01T00:00:00.000Z',
            timestampClamped: true,
          },
        }),
      ]);
      // #4340 — a clamp is an anomaly, so this otherwise-clean batch IS audited.
      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
      expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'agent.logs.submit',
        result: 'success',
        details: expect.objectContaining({ timestampClampedCount: 1 }),
      }));
      expect(recordAgentIngestSubmission).toHaveBeenCalledWith('logs', 'success');
    } finally {
      vi.useRealTimers();
    }
  });

  it('strips agent-forged clamp provenance from a row the server did not clamp', async () => {
    // redactAgentLogFields redacts values but preserves unknown keys, so an
    // agent shipping its own timestampClamped/originalTimestamp on an ordinary
    // in-window row would otherwise fabricate server-authored provenance.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-01T12:00:00.000Z'));
    try {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [makeLogEntry({
            timestamp: '2026-05-01T11:59:00.000Z',
            fields: {
              sequence: 7,
              timestampClamped: true,
              originalTimestamp: '2099-01-01T00:00:00.000Z',
            },
          })],
        }),
      });

      expect(res.status).toBe(201);
      const row = values.mock.calls[0]![0][0];
      expect(row.timestamp).toEqual(new Date('2026-05-01T11:59:00.000Z'));
      expect(row.fields).toEqual({ sequence: 7 });
      expect(row.fields).not.toHaveProperty('timestampClamped');
      expect(row.fields).not.toHaveProperty('originalTimestamp');
      // The forged flag must not count as a server clamp — so the batch is a
      // clean ingest and, per #4340, is not audited at all.
      expect(writeAuditEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores an agent-supplied createdAt — receipt time is server-assigned', async () => {
    mockDeviceLookup(true);
    const values = mockInsertSuccess();

    const res = await app.request(`/agents/${AGENT_ID}/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        logs: [makeLogEntry({ createdAt: '2099-01-01T00:00:00.000Z' })],
      }),
    });

    expect(res.status).toBe(201);
    const row = values.mock.calls[0]![0][0];
    // Nothing named createdAt reaches the insert; the column defaults to now()
    // in the database, so an agent cannot pre-date or post-date its receipt.
    expect(row).not.toHaveProperty('createdAt');
  });

  describe('POST /agents/:id/logs — batch size limit', () => {
    it('accepts a batch with exactly 200 entries (at the cap)', async () => {
      mockDeviceLookup(true);
      mockInsertSuccess();

      const logs = Array.from({ length: 200 }, () => makeLogEntry());
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.received).toBe(200);
    });

    it('rejects a batch with 250 entries (over the 200 cap)', async () => {
      // No device lookup — request should be rejected by Zod before DB.
      const logs = Array.from({ length: 250 }, () => makeLogEntry());
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/invalid request body/i);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('POST /agents/:id/logs — body size limit', () => {
    it('rejects payloads larger than 256 KB with 413', async () => {
      // Build a payload that's >256KB on the wire. Three entries × ~100KB
      // message each = ~300KB JSON total.
      const bigMessage = 'x'.repeat(100 * 1024);
      const logs = Array.from({ length: 3 }, () =>
        makeLogEntry({ message: bigMessage })
      );

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      expect(res.status).toBe(413);
      const body = await res.json();
      expect(body.error).toMatch(/too large/i);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('accepts payloads under 256 KB', async () => {
      mockDeviceLookup(true);
      mockInsertSuccess();

      // ~45KB total — well under the 256KB cap. Each message stays under
      // the per-entry 10000-char Zod limit.
      const logs = Array.from({ length: 5 }, () =>
        makeLogEntry({ message: 'a'.repeat(9 * 1024) })
      );

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      expect(res.status).toBe(201);
    });

    it('redacts secrets before storing log rows', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [
            makeLogEntry({
              message: 'install failed token=raw-token password=hunter2',
              fields: {
                apiKey: 'raw-api-key',
                nested: { authPassword: 'raw-auth-password' },
                output: 'Authorization: Bearer raw-bearer-token',
              },
            }),
          ],
        }),
      });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalledWith([
        expect.objectContaining({
          message: 'install failed token=[REDACTED] password=[REDACTED]',
          fields: {
            apiKey: '[REDACTED]',
            nested: { authPassword: '[REDACTED]' },
            output: 'Authorization: Bearer [REDACTED]',
          },
        }),
      ]);
    });
  });

  // #4340 — the per-submit receipt Finding #9 added was ~57% of audit_logs.
  // Only anomalous batches (insert shortfall, clamped timestamps) are audited
  // now; routine success volume goes to breeze_agent_ingest_submissions_total.
  describe('POST /agents/:id/logs — ingest audit (Finding #9, #4340)', () => {
    it('does NOT audit a clean ingest — counts it in the ingest metric instead', async () => {
      mockDeviceLookup(true);
      mockInsertSuccess();

      const logs = Array.from({ length: 3 }, () => makeLogEntry());
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      expect(res.status).toBe(201);
      expect(writeAuditEvent).not.toHaveBeenCalled();
      expect(recordAgentIngestSubmission).toHaveBeenCalledTimes(1);
      expect(recordAgentIngestSubmission).toHaveBeenCalledWith('logs', 'success');
    });

    it('audits a clamped batch content-free', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-01T12:00:00.000Z'));
      try {
        mockDeviceLookup(true);
        mockInsertSuccess();

        const logs = [
          makeLogEntry({ message: 'secret token=abc123', timestamp: '2099-01-01T00:00:00.000Z' }),
          makeLogEntry({ message: 'secret token=abc123', timestamp: '2026-05-01T11:00:00.000Z' }),
          makeLogEntry({ message: 'secret token=abc123', timestamp: '2026-05-01T11:00:00.000Z' }),
        ];
        const res = await app.request(`/agents/${AGENT_ID}/logs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ logs }),
        });

        expect(res.status).toBe(201);
        expect(writeAuditEvent).toHaveBeenCalledTimes(1);
        const [, event] = vi.mocked(writeAuditEvent).mock.calls[0]!;
        expect(event).toMatchObject({
          orgId: ORG_ID,
          actorType: 'agent',
          actorId: AGENT_ID,
          action: 'agent.logs.submit',
          resourceType: 'device',
          resourceId: DEVICE_ID,
          result: 'success',
          details: { submittedCount: 3, insertedCount: 3, timestampClampedCount: 1 },
        });
        // Content-free: no log message contents leak into the audit details.
        expect(JSON.stringify(event.details)).not.toContain('token=');
        // partialFailure omitted on a fully-successful insert.
        expect(event.details).not.toHaveProperty('partialFailure');
      } finally {
        vi.useRealTimers();
      }
    });

    it('still writes the ingest audit with partialFailure when some rows fail to insert', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockDeviceLookup(true);
      mockInsertPartial();

      // 150 entries → two batches (100 + 50). The 100-row batch lands, the
      // 50-row batch throws, so 100 are inserted and 50 are lost.
      const logs = Array.from({ length: 150 }, () =>
        makeLogEntry({ message: 'secret token=abc123' })
      );
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      // Partial success → 207 with the inserted/total split.
      expect(res.status).toBe(207);
      expect(await res.json()).toEqual({ received: 100, total: 150, partial: true });

      // The ingest audit STILL fires on partial failure, carrying the reduced
      // insertedCount and the partialFailure shortfall.
      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
      const [, event] = vi.mocked(writeAuditEvent).mock.calls[0]!;
      expect(event).toMatchObject({
        orgId: ORG_ID,
        actorType: 'agent',
        actorId: AGENT_ID,
        action: 'agent.logs.submit',
        resourceType: 'device',
        resourceId: DEVICE_ID,
        result: 'failure',
        details: { submittedCount: 150, insertedCount: 100, partialFailure: 50 },
      });
      expect(recordAgentIngestSubmission).toHaveBeenCalledWith('logs', 'partial');
      // Content-free even on the failure path.
      expect(JSON.stringify(event.details)).not.toContain('token=');

      consoleError.mockRestore();
    });

    it('writes the ingest audit and returns 500 when every insert fails (inserted === 0)', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockDeviceLookup(true);
      mockInsertFailure();

      const logs = Array.from({ length: 3 }, () =>
        makeLogEntry({ message: 'secret token=abc123' })
      );
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      // Total failure → 500, no rows accepted.
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Failed to insert logs', received: 0 });

      // The audit fires BEFORE the 500 return, so the arrival of the batch is
      // still recorded even though nothing persisted.
      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
      const [, event] = vi.mocked(writeAuditEvent).mock.calls[0]!;
      expect(event).toMatchObject({
        action: 'agent.logs.submit',
        resourceId: DEVICE_ID,
        result: 'failure',
        details: { submittedCount: 3, insertedCount: 0, partialFailure: 3 },
      });
      expect(recordAgentIngestSubmission).toHaveBeenCalledWith('logs', 'failed');
      expect(JSON.stringify(event.details)).not.toContain('token=');

      consoleError.mockRestore();
    });
  });

  // Postgres rejects U+0000 in text (22021) and jsonb (22P05). A Windows
  // agent's `time sync cycle failed` warn carried UTF-16 command output with
  // embedded NULs, and that one row made the whole batch insert fail.
  describe('NUL characters (22P05)', () => {
    it('strips U+0000 from message, component, agentVersion and nested fields (values and keys) before insert', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [
            makeLogEntry({
              level: 'warn',
              component: 'time\u0000sync',
              message: 'time sync cycle failed: S\u0000e\u0000r\u0000',
              agentVersion: '1.2\u0000.3',
              fields: {
                error: 'exit status 0xffff0000: S\u0000e\u0000r\u0000v\u0000i\u0000c\u0000e\u0000',
                'bad\u0000Key': 'v',
                nested: {
                  list: ['a\u0000b', { 'k\u0000ey': 'x\u0000y' }],
                  count: 3,
                },
              },
            }),
          ],
        }),
      });

      expect(res.status).toBe(201);
      const row = values.mock.calls[0]![0][0];
      expect(row.message).toBe('time sync cycle failed: Ser');
      expect(row.component).toBe('timesync');
      expect(row.agentVersion).toBe('1.2.3');
      expect(row.fields).toEqual({
        error: 'exit status 0xffff0000: Service',
        badKey: 'v',
        nested: { list: ['ab', { key: 'xy' }], count: 3 },
      });
      expect(JSON.stringify(row)).not.toContain('\\u0000');
    });

    it('still redacts a secret that a NUL was splitting', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [makeLogEntry({ message: 'pass\u0000word=hunter2' })],
        }),
      });

      expect(res.status).toBe(201);
      expect(values.mock.calls[0]![0][0].message).toBe('password=[REDACTED]');
    });
  });

  describe('insert isolation', () => {
    function pgDataException(code = '22P05') {
      // Drizzle wraps the driver error; the SQLSTATE lives on `.cause`.
      return Object.assign(new Error('Failed query: insert into "agent_logs"'), {
        cause: Object.assign(new Error('unsupported Unicode escape sequence'), { code }),
      });
    }

    it('runs every chunk insert inside its own savepoint', async () => {
      mockDeviceLookup(true);
      const depths: number[] = [];
      const values = vi.fn(async () => { depths.push(savepointDepth.value); });
      vi.mocked(db.insert).mockReturnValue({ values } as any);

      const logs = Array.from({ length: 150 }, () => makeLogEntry());
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs }),
      });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalledTimes(2);
      expect(depths).toEqual([1, 1]);
      expect(withDbTransaction).toHaveBeenCalledTimes(2);
    });

    it('keeps the other rows when one row raises a data exception', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockDeviceLookup(true);
      const values = vi.fn(async (batch: Array<{ message: string }>) => {
        if (batch.some((row) => row.message === 'bad')) throw pgDataException();
      });
      vi.mocked(db.insert).mockReturnValue({ values } as any);

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: [
            makeLogEntry({ message: 'one' }),
            makeLogEntry({ message: 'bad' }),
            makeLogEntry({ message: 'three' }),
          ],
        }),
      });

      expect(res.status).toBe(207);
      expect(await res.json()).toEqual({ received: 2, total: 3, partial: true });
      // One chunk attempt, then one attempt per row.
      expect(values).toHaveBeenCalledTimes(4);
      const inserted = values.mock.calls.slice(1).map((call) => call[0]);
      expect(inserted).toEqual([
        [expect.objectContaining({ message: 'one' })],
        [expect.objectContaining({ message: 'bad' })],
        [expect.objectContaining({ message: 'three' })],
      ]);
      expect(recordAgentIngestSubmission).toHaveBeenCalledWith('logs', 'partial');
      consoleError.mockRestore();
    });

    it('does not retry row-by-row on an error that is not a data exception', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockDeviceLookup(true);
      const values = mockInsertFailure();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry(), makeLogEntry(), makeLogEntry()] }),
      });

      expect(res.status).toBe(500);
      expect(values).toHaveBeenCalledTimes(1);
      consoleError.mockRestore();
    });
  });

  it('refuses the watchdog credential before reading the body or the device', async () => {
    credentialRole = 'watchdog';
    const values = mockInsertSuccess();

    const res = await app.request(`/agents/${AGENT_ID}/logs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ logs: [makeLogEntry()] }),
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  describe('daily ingest budget', () => {
    it('drops the batch with 429 once the per-device quota is exceeded', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      vi.mocked(checkAndConsumeIngestQuota).mockResolvedValueOnce({
        allowed: false,
        rowsUsed: 2_000_100,
        bytesUsed: 1000,
      });

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(429);
      expect(await res.json()).toEqual(expect.objectContaining({ received: 0, dropped: 1 }));
      expect(values).not.toHaveBeenCalled();
    });

    it('a device past its own budget charges nothing to the org budget', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      vi.mocked(checkAndConsumeIngestQuota).mockResolvedValueOnce({
        allowed: false,
        rowsUsed: 2_000_100,
        bytesUsed: 1000,
      });

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(429);
      expect(values).not.toHaveBeenCalled();
      const scopes = vi.mocked(checkAndConsumeIngestQuota).mock.calls.map(([p]) => p.scope);
      expect(scopes).toEqual(['device']);
    });

    it('a device within its own budget is charged to the org budget as well', async () => {
      mockDeviceLookup(true);
      mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(201);
      const calls = vi.mocked(checkAndConsumeIngestQuota).mock.calls.map(([p]) => [p.scope, p.id]);
      expect(calls).toEqual([['device', DEVICE_ID], ['org', ORG_ID]]);
    });

    it('drops the batch with 429 once the per-org quota is exceeded', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      vi.mocked(checkAndConsumeIngestQuota)
        .mockResolvedValueOnce({ allowed: true, rowsUsed: 10, bytesUsed: 100 }) // device check
        .mockResolvedValueOnce({ allowed: false, rowsUsed: 20_000_100, bytesUsed: 1000 }); // org check

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(429);
      expect(values).not.toHaveBeenCalled();
    });

    it('inserts normally when both quotas are within budget', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalled();
    });
  });

  describe('gzip decoding', () => {
    it('decodes a gzip-encoded body (async gunzip)', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      const payload = JSON.stringify({ logs: [makeLogEntry()] });
      const compressed = gzipSync(Buffer.from(payload));

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
        body: compressed,
      });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalled();
    });

    it('rejects a gzip body that decompresses past the output cap', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      // A highly compressible payload whose decompressed size blows the 10MB cap.
      const oversizedPayload = JSON.stringify({
        logs: [makeLogEntry({ message: 'a'.repeat(15 * 1024 * 1024) })],
      });
      const compressed = gzipSync(Buffer.from(oversizedPayload));

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
        body: compressed,
      });

      expect(res.status).toBe(400);
      expect(values).not.toHaveBeenCalled();
    });
  });

  // #7067 — devices.last_log_at throttled conditional update.
  describe('last_log_at update', () => {
    it('stamps last_log_at on a successful insert', async () => {
      mockDeviceLookup(true);
      mockInsertSuccess();
      const { set, where } = mockUpdateSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(201);
      expect(db.update).toHaveBeenCalledWith(expect.anything());
      expect(set).toHaveBeenCalledWith({ lastLogAt: expect.any(Date) });
      expect(where).toHaveBeenCalledTimes(1);

      // Race-safety claim: this must be a single conditional UPDATE (scoped
      // to this device, gated on the throttle), never a read-then-write. If
      // the `isNull`/`lt`/`eq(id, ...)` branches were dropped, this would
      // still pass a "where was called once" assertion, so assert the actual
      // predicate text.
      const condition = sqlText(where.mock.calls[0]?.[0]);
      expect(condition).toContain('id');
      expect(condition).toContain('last_log_at');
    });

    it('embeds the throttle threshold as exactly receivedAt minus 5 minutes', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-05-01T12:00:00.000Z'));
      try {
        mockDeviceLookup(true);
        mockInsertSuccess();
        const { set, where } = mockUpdateSuccess();

        await app.request(`/agents/${AGENT_ID}/logs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ logs: [makeLogEntry()] }),
        });

        expect(set).toHaveBeenCalledWith({ lastLogAt: new Date('2026-05-01T12:00:00.000Z') });
        const condition = sqlText(where.mock.calls[0]?.[0]);
        // The throttle window is 5 minutes: a device whose last_log_at is
        // exactly 5 minutes old (or older) is due for a fresh write.
        expect(condition).toContain(new Date('2026-05-01T11:55:00.000Z').toISOString());
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not stamp last_log_at when nothing was inserted', async () => {
      mockDeviceLookup(true);
      mockInsertFailure();
      const { set } = mockUpdateSuccess();

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(500);
      expect(set).not.toHaveBeenCalled();
    });

    it('swallows a last_log_at update failure without failing the request, but reports it', async () => {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockRejectedValue(new Error('update failed')),
        }),
      } as any);

      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry()] }),
      });

      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalled();
      // A silently-stuck last_log_at would defeat the whole point of this
      // column (a trustworthy "logs are flowing" signal), so the failure
      // must be visible somewhere even though the request itself succeeds.
      expect(captureException).toHaveBeenCalledWith(
        expect.any(Error),
        expect.anything(),
        expect.objectContaining({ route: 'agents.logs.lastLogAtUpdate', deviceId: DEVICE_ID }),
      );
    });
  });

  describe('HP warranty observe records (#5511 observe-first §2)', () => {
    // The agent's goldens; the Go test encodes the same files.
    const WIRE_DIR = path.resolve(__dirname, '../../../../../agent/internal/hpwarrantyobserve/testdata/wire');
    const golden = (name: string) => JSON.parse(readFileSync(path.join(WIRE_DIR, name), 'utf8'));

    async function ingest(entry: Record<string, unknown>) {
      mockDeviceLookup(true);
      const values = mockInsertSuccess();
      const res = await app.request(`/agents/${AGENT_ID}/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ logs: [makeLogEntry(entry)] }),
      });
      expect(res.status).toBe(201);
      return values.mock.calls[0]![0][0];
    }

    it.each(['consumer_absent.json', 'business_present.json'])(
      'stores %s through redaction with every key and value intact',
      async (name) => {
        const observation = golden(name);
        const row = await ingest({
          component: 'hp_warranty_observe',
          message: 'vendor_observation',
          fields: { component: 'hp_warranty_observe', observation },
        });
        // Versions like v9.30.37.0 and the dates survive the IPv4/IPv6 value passes.
        expect(row.fields).toEqual({ component: 'hp_warranty_observe', observation });
        // Control: without the v prefix the redactor does take a four-part version.
        expect(redactAgentLogFields({ version: '9.30.37.0' })).not.toEqual({ version: '9.30.37.0' });
      },
    );

    it('keeps only a rejection marker for a record that carries a filtered value', async () => {
      const observation = golden('business_present.json');
      observation.hpWarranty.rows[0].SerialNumber = '5CD1234XYZ';
      const row = await ingest({
        component: 'hp_warranty_observe',
        message: 'vendor_observation',
        fields: { component: 'hp_warranty_observe', observation },
      });
      expect(row.fields).toEqual({ component: 'hp_warranty_observe', observationRejected: 'contract' });
      expect(JSON.stringify(row)).not.toContain('5CD1234XYZ');
    });

    it('drops any other key an observe record carries', async () => {
      const observation = golden('consumer_absent.json');
      const row = await ingest({
        component: 'hp_warranty_observe',
        message: 'vendor_observation',
        fields: { component: 'hp_warranty_observe', observation, hostname: 'DESK-01' },
      });
      expect(row.fields).not.toHaveProperty('hostname');
    });

    it('leaves records from other components alone', async () => {
      const row = await ingest({ component: 'heartbeat', fields: { sequence: 7, observation: { any: 'thing' } } });
      expect(row.fields).toEqual({ sequence: 7, observation: { any: 'thing' } });
    });
  });
});
