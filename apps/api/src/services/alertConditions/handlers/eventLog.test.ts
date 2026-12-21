import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../db', () => ({ db: { select: vi.fn() } }));

import { db } from '../../../db';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { EvidenceCursor } from '@breeze/shared';
import { eventLogHandler } from './eventLog';

describe('eventLogHandler.validate', () => {
  const base = { category: 'application', countThreshold: 1, windowMinutes: 60 };

  // #8174 — the agent now ships Information-level Application events from an
  // allowlisted provider set (APPLICATION_INFO_EVENT_PROVIDERS), so a compiled info rule must validate.
  it.each(['info', 'warning', 'error', 'critical'])('accepts level %s', (level) => {
    expect(eventLogHandler.validate!({ ...base, level }, 'c')).toEqual([]);
  });

  it('rejects an unknown level', () => {
    expect(eventLogHandler.validate!({ ...base, level: 'information' }, 'c')).toEqual(['c.level: Invalid level']);
  });
});


const now = new Date('2026-10-30T12:00:00.000Z');
const cursor: EvidenceCursor = {
  ts: '2026-10-30T11:30:00.000Z', createdAt: '2026-10-30T11:31:00.000Z', id: 'event-2',
};
const condition = { type: 'event_log', category: 'application', level: 'warning', countThreshold: 5, windowMinutes: 60 };
const row = (overrides: Record<string, unknown> = {}) => ({
  id: cursor.id, timestamp: new Date(cursor.ts), createdAt: new Date(cursor.createdAt), ...overrides,
});
const dialect = new PgDialect();
function queueReads(...results: Array<Array<Record<string, unknown>>>) {
  const queries = results.map(rows => {
    const query = {
      from: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      then: Promise.resolve(rows).then.bind(Promise.resolve(rows)),
    };
    vi.mocked(db.select).mockReturnValueOnce(query as never);
    return query;
  });
  return queries;
}
function compiled(query: ReturnType<typeof queueReads>[number]) {
  return dialect.sqlToQuery(query.where.mock.calls[0]![0] as SQL);
}

describe('eventLogHandler.evaluate', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it('with a cursor, requires one matching row ordered after it', async () => {
    for (const candidates of [[], [row()], [row({ timestamp: new Date('2026-10-30T11:29:59Z') })]]) {
      queueReads([{ count: 5 }], candidates);
      const result = await eventLogHandler.evaluate(condition, 'device-1', { evidenceAfter: cursor });
      expect(result.passed).toBe(false);
      expect(result.description).toContain(' (no new evidence since last episode)');
      expect(result).not.toHaveProperty('dataAvailable');
    }
  });

  it('with a cursor, still counts old rows toward countThreshold', async () => {
    const newer = row({ timestamp: new Date('2026-10-30T11:32:00Z') });
    queueReads([{ count: 6 }], [newer]);
    const result = await eventLogHandler.evaluate(condition, 'device-1', { evidenceAfter: cursor });
    expect(result.passed).toBe(true);
    expect(result.actualValue).toBe(6);
  });

  it('orders same-log Windows events by recordId when timestamps tie', async () => {
    for (const recordId of [101, 99]) {
      const candidate = row({ id: 'event-1', logName: 'Application', recordId: String(recordId) });
      vi.mocked(db.select).mockClear();
      queueReads([{ count: 5 }], [candidate]);
      const result = await eventLogHandler.evaluate(condition, 'device-1', {
        evidenceAfter: { ...cursor, logName: 'Application', recordId: 100 }, side: 'trigger',
      });
      expect(result.passed).toBe(recordId > 100);
      expect(result.evidenceWatermark?.recordId).toBe(recordId);
      expect(db.select).toHaveBeenCalledTimes(2); // candidates double as the newest row
    }
  });

  it('window still applies under a cursor', async () => {
    const queries = queueReads([{ count: 5 }], []);
    await eventLogHandler.evaluate({ ...condition, sourcePattern: 'app_%', messagePattern: 'disk_%' }, 'device-1', { evidenceAfter: cursor });
    const count = compiled(queries[0]!);
    const candidates = compiled(queries[1]!);
    expect(candidates.params).toEqual([...count.params, '2026-10-30T11:29:59.000Z']);
    expect(candidates.params).toContain('2026-10-30T11:00:00.000Z');
    expect(candidates.params).toContain('device-1');
    expect(candidates.params).toContain('%app\\_\\%%');
    expect(candidates.params).toContain('%disk\\_\\%%');
    expect(candidates.sql).toContain('"timestamp" >=');
    expect(queries[1]!.limit).toHaveBeenCalledWith(50);
    expect(queries[1]!.orderBy.mock.calls[0]!.map((s: SQL) => dialect.sqlToQuery(s).sql))
      .toEqual(['"device_event_logs"."timestamp" desc', '"device_event_logs"."created_at" desc', '"device_event_logs"."id" desc']);
  });

  it('returns the newest matching row as evidenceWatermark', async () => {
    const queries = queueReads([{ count: 5 }], [row({ logName: 'Application', recordId: '42' })]);
    const result = await eventLogHandler.evaluate(condition, 'device-1');
    expect(result.evidenceWatermark).toEqual({ ...cursor, logName: 'Application', recordId: 42 });
    expect(queries[1]!.limit).toHaveBeenCalledWith(1);
  });

  it('no cursor → behaviour identical to today', async () => {
    for (const count of [0, 4, 5, 6]) {
      vi.mocked(db.select).mockReset();
      queueReads([{ count }], ...(count ? [[row()]] : []));
      const result = await eventLogHandler.evaluate(condition, 'device-1');
      expect(result.passed).toBe(count >= 5);
      expect(result.actualValue).toBe(count);
      expect(result.description).toBe(`application/warning events >= 5 in 60min (found ${count})`);
      expect(result).not.toHaveProperty('dataAvailable');
      if (!count) expect(result).not.toHaveProperty('evidenceWatermark');
    }
  });

  it('legacy closed alert without cursor treats events ingested at or before the close as consumed', async () => {
    for (const probe of [[], [{ exists: 1 }]]) {
      const queries = queueReads([{ count: 5 }], probe, ...(probe.length ? [[row()]] : []));
      const result = await eventLogHandler.evaluate(condition, 'device-1', { legacyIngestedBefore: now });
      expect(result.passed).toBe(probe.length > 0);
      const query = compiled(queries[1]!);
      expect(query.sql).toContain('"created_at" >');
      expect(query.params).toEqual([...compiled(queries[0]!).params, now.toISOString()]);
      expect(queries[1]!.limit).toHaveBeenCalledWith(1);
      expect(result.evidenceWatermark).toEqual(probe.length ? cursor : undefined);
    }
  });

  it('skips evidence probes and the watermark read below threshold', async () => {
    for (const count of [0, 4]) {
      vi.mocked(db.select).mockReset();
      queueReads([{ count }], ...(count ? [[row()]] : []));
      const result = await eventLogHandler.evaluate(condition, 'device-1', { evidenceAfter: cursor, legacyIngestedBefore: now });
      expect(result.passed).toBe(false);
      expect(result).not.toHaveProperty('evidenceWatermark');
      expect(db.select).toHaveBeenCalledTimes(1);
      expect(result.description).not.toContain('no new evidence');
    }
  });

  it('omits invalid optional watermark fields and absent rows', async () => {
    queueReads([{ count: 5 }], [row({ logName: '', recordId: 'not-a-number' })]);
    expect((await eventLogHandler.evaluate(condition, 'device-1')).evidenceWatermark).toEqual(cursor);
    queueReads([{ count: 5 }], []);
    expect(await eventLogHandler.evaluate(condition, 'device-1')).not.toHaveProperty('evidenceWatermark');
  });

  // Event text is endpoint-controlled and alert copy reaches email, Slack, PSA
  // tickets and AI context, so it must not be read for or placed in the template.
  it('uses the description as the template message and never reads event text', async () => {
    queueReads([{ count: 7 }], [row({ message: 'DEVICE-TEXT' })]);
    const result = await eventLogHandler.evaluate(condition, 'device-1');
    expect(result.templateValues).toEqual({
      count: 7, category: 'application', windowMinutes: 60, message: result.description,
    });
    expect(JSON.stringify(result)).not.toContain('DEVICE-TEXT');
    expect(vi.mocked(db.select).mock.calls[1]![0]).not.toHaveProperty('message');
  });

  it('uses the description as the template message under a cursor', async () => {
    queueReads([{ count: 7 }], [
      row({ timestamp: new Date('2026-10-30T11:50:00Z'), message: 'DEVICE-TEXT' }),
    ]);
    const result = await eventLogHandler.evaluate(condition, 'device-1', { evidenceAfter: cursor });
    expect(result.passed).toBe(true);
    expect(result.templateValues?.message).toBe(result.description);
    expect(JSON.stringify(result)).not.toContain('DEVICE-TEXT');
    expect(vi.mocked(db.select).mock.calls[1]![0]).not.toHaveProperty('message');
  });

  it('uses the description as the template message when no row was read', async () => {
    queueReads([{ count: 2 }]);
    const result = await eventLogHandler.evaluate(condition, 'device-1');
    expect(result.templateValues).toEqual({
      count: 2, category: 'application', windowMinutes: 60, message: result.description,
    });
  });

  it('honors resolve-side ties and prefers a cursor over the legacy flag', async () => {
    queueReads([{ count: 5 }], [row()]);
    expect((await eventLogHandler.evaluate(condition, 'device-1', {
      evidenceAfter: cursor, side: 'resolve', legacyIngestedBefore: now,
    })).passed).toBe(true);
    expect(db.select).toHaveBeenCalledTimes(2);
  });
});

describe('eventLogHandler.evaluate eventIds (#14799)', () => {
  beforeEach(() => {
    vi.mocked(db.select).mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it('adds no event ID filter when the list is absent or empty', async () => {
    for (const extra of [{}, { eventIds: [] }]) {
      const queries = queueReads([{ count: 0 }]);
      await eventLogHandler.evaluate({ ...condition, ...extra }, 'device-1');
      expect(compiled(queries[0]!).sql).not.toContain('eventId');
    }
  });

  it('filters on the numeric details.eventId, with the IDs bound as parameters', async () => {
    const queries = queueReads([{ count: 0 }]);
    await eventLogHandler.evaluate({ ...condition, eventIds: [4625, 4740] }, 'device-1');
    const q = compiled(queries[0]!);
    expect(q.sql).toContain(`jsonb_typeof("device_event_logs"."details"->'eventId') = 'number'`);
    expect(q.sql).toContain(`"device_event_logs"."details"->>'eventId' = ANY(`);
    expect(q.params).toContain('4625');
    expect(q.params).toContain('4740');
    // never inlined into the SQL text
    expect(q.sql).not.toContain('4625');
  });

  it('only matches rows whose details.eventId is a JSON number (macOS/Linux rows never are)', async () => {
    const queries = queueReads([{ count: 0 }]);
    await eventLogHandler.evaluate({ ...condition, eventIds: [1] }, 'device-1');
    // The `event_id` column ("source:pid", "crash:name") is not consulted.
    expect(compiled(queries[0]!).sql).not.toContain('"event_id"');
  });

  it('names the IDs in the description only when set', async () => {
    queueReads([{ count: 0 }]);
    const withIds = await eventLogHandler.evaluate({ ...condition, eventIds: [4625, 4740] }, 'device-1');
    expect(withIds.description).toContain('event IDs 4625, 4740');
    queueReads([{ count: 0 }]);
    const without = await eventLogHandler.evaluate(condition, 'device-1');
    expect(without.description).not.toContain('event ID');
  });

  it('validate rejects malformed eventIds', () => {
    const base = { category: 'application', level: 'error', countThreshold: 1, windowMinutes: 60 };
    expect(eventLogHandler.validate!({ ...base, eventIds: [4625] }, 'c')).toEqual([]);
    expect(eventLogHandler.validate!({ ...base, eventIds: [] }, 'c')).toEqual([]);
    expect(eventLogHandler.validate!({ ...base, eventIds: [70000] }, 'c')).toEqual([expect.stringContaining('c.eventIds')]);
    expect(eventLogHandler.validate!({ ...base, eventIds: '4625' }, 'c')).toEqual([expect.stringContaining('c.eventIds')]);
    expect(eventLogHandler.validate!({ ...base, eventIds: Array.from({ length: 51 }, (_, i) => i) }, 'c')).toEqual([expect.stringContaining('c.eventIds')]);
  });
});
