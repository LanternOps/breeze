import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { metricsRegistry } from '../services/metricsRegistry';
import { dbStatementTimeoutResponse } from './dbStatementTimeoutResponse';

const METRIC = 'breeze_db_statement_timeout_responses_total';
const SQL_TEXT = 'select * from devices where id = $1';

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, severity: 'ERROR' });
}

/** What Drizzle raises around a cancelled statement: the driver error on `cause`. */
function drizzleWrapped(inner: Error): Error {
  return new Error(`Failed query: ${SQL_TEXT}\nparams: 3f0e…`, { cause: inner });
}

async function metricValue(): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(METRIC);
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.reduce((sum, v) => sum + v.value, 0);
}

function app(err: () => unknown) {
  const a = new Hono();
  const seen: { rejectReason?: string } = {};
  a.use('*', async (c, next) => {
    await next();
    seen.rejectReason = c.get('rejectReason');
  });
  a.get('/api/v1/devices/:id', () => {
    throw err();
  });
  a.onError((error, c) => dbStatementTimeoutResponse(error, c) ?? c.json({ error: 'Internal Server Error' }, 500));
  return { a, seen };
}

describe('dbStatementTimeoutResponse', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers a statement cancelled by statement_timeout with 503, its code and no-store, and no Retry-After', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = await metricValue();
    const { a, seen } = app(() =>
      drizzleWrapped(pgError('57014', 'canceling statement due to statement timeout')),
    );

    const res = await a.request('/api/v1/devices/0b9c2f7e-1111-4222-8333-444455556666');

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'The request took too long to complete',
      code: 'DB_STATEMENT_TIMEOUT',
    });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('retry-after')).toBeNull();
    expect(seen.rejectReason).toBe('db_statement_timeout');
    expect(await metricValue()).toBe(before + 1);

    // One line, naming the method and the matched route PATTERN — never the
    // concrete path with ids, never the SQL.
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line.startsWith('[db-statement-timeout]')).toBe(true);
    expect(line).toContain('GET');
    expect(line).toContain('/api/v1/devices/:id');
    expect(line).not.toContain('0b9c2f7e');
    expect(line).not.toContain(SQL_TEXT);
    expect(warn.mock.calls[0]).toHaveLength(1);
    // A cancellation can come from the request limit or from a shorter limit a
    // route set itself; the line names both instead of blaming only the knob.
    expect(line).toContain('DB_REQUEST_STATEMENT_TIMEOUT_MS');
    expect(line).toContain('shorter limit');
  });

  it('the metric help text covers the request limit and a shorter route-set limit', () => {
    const metric = metricsRegistry.getSingleMetric(METRIC) as unknown as { help: string } | undefined;
    expect(metric).toBeDefined();
    expect(metric!.help).toContain('DB_REQUEST_STATEMENT_TIMEOUT_MS');
    expect(metric!.help).toContain('shorter limit');
  });

  it('returns null for a statement cancelled by request, an unrelated Postgres error, or a plain error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const before = await metricValue();
    for (const err of [
      drizzleWrapped(pgError('57014', 'canceling statement due to user request')),
      drizzleWrapped(pgError('55P03', 'canceling statement due to lock timeout')),
      new Error('boom'),
    ]) {
      const { a, seen } = app(() => err);
      const res = await a.request('/api/v1/devices/x');
      expect(res.status).toBe(500);
      expect(seen.rejectReason).toBeUndefined();
    }
    expect(warn).not.toHaveBeenCalled();
    expect(await metricValue()).toBe(before);
  });
});
