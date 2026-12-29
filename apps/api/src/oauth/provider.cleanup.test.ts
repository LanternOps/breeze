import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db } from '../db';
import {
  oauthAuthorizationCodes,
  oauthClients,
  oauthGrants,
  oauthInteractions,
  oauthRefreshTokens,
  oauthSessions,
} from '../db/schema';
import {
  cleanupExpiredOauthLifecycleRows,
  cleanupStaleOauthClients,
  DCR_STALE_CLIENT_TTL_MS,
  OAUTH_LIFECYCLE_ROW_RETENTION_MS,
} from './provider';
import * as providerModule from './provider';

vi.mock('../db', () => ({
  db: { delete: vi.fn() },
}));

const { pruneInCtidBatchesMock } = vi.hoisted(() => ({ pruneInCtidBatchesMock: vi.fn() }));
vi.mock('../jobs/retentionBatch', () => ({
  pruneInCtidBatches: (...args: unknown[]) => pruneInCtidBatchesMock(...args),
}));

const deleteMock = vi.mocked(db.delete);

function queueDeleteReturning(rows: unknown[] = []) {
  const returning = vi.fn(async (_projection?: unknown) => rows);
  const where = vi.fn((_predicate: unknown) => ({ returning }));
  deleteMock.mockReturnValueOnce({ where } as unknown as ReturnType<typeof db.delete>);
  return { where, returning };
}

function collectSqlStrings(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const chunks = (value as { queryChunks?: unknown[] }).queryChunks;
  const stringValue = (value as { value?: unknown }).value;
  let out = '';
  if (Array.isArray(stringValue)) {
    out += stringValue.join('');
  }
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) {
      out += collectSqlStrings(chunk);
    }
  }
  return out;
}

function collectColumnNames(value: unknown, acc: string[] = [], seen = new WeakSet<object>()): string[] {
  if (!value || typeof value !== 'object') return acc;
  if (seen.has(value)) return acc;
  seen.add(value);
  const name = (value as { name?: unknown }).name;
  const table = (value as { table?: unknown }).table;
  if (typeof name === 'string' && table) acc.push(name);
  for (const v of Object.values(value as Record<string, unknown>)) {
    collectColumnNames(v, acc, seen);
  }
  return acc;
}

function collectBoundDates(value: unknown, acc: string[] = [], seen = new WeakSet<object>()): string[] {
  if (value instanceof Date) {
    acc.push(value.toISOString());
    return acc;
  }
  if (!value || typeof value !== 'object') return acc;
  if (seen.has(value)) return acc;
  seen.add(value);
  for (const v of Object.values(value as Record<string, unknown>)) {
    collectBoundDates(v, acc, seen);
  }
  return acc;
}

describe('OAuth cleanup helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not treat clients with active OAuth state as stale orphans', async () => {
    const staleDelete = queueDeleteReturning([{ id: 'orphan-client' }]);
    const now = new Date('2026-05-02T12:00:00.000Z');

    await expect(cleanupStaleOauthClients(now)).resolves.toBe(1);

    expect(deleteMock).toHaveBeenCalledWith(oauthClients);
    const predicateSql = collectSqlStrings(staleDelete.where.mock.calls[0]![0]);
    expect((predicateSql.match(/NOT EXISTS/g) ?? [])).toHaveLength(6);
    expect((predicateSql.match(/SELECT 1/g) ?? [])).toHaveLength(6);
    expect((predicateSql.match(/>=/g) ?? [])).toHaveLength(3);
    expect(predicateSql).toContain('IS NULL');
  });

  // B-W03 (#6157, D-B20): a stable CIMD URL must not erase its own disable or
  // org blocks by ageing out and re-materialising, and an approval_requests
  // reference (FK without ON DELETE) would fail the whole delete.
  it('cleanup never deletes a disabled client, one with org blocks, or one referenced by an approval request', async () => {
    const staleDelete = queueDeleteReturning([]);
    await cleanupStaleOauthClients(new Date('2026-05-02T12:00:00.000Z'));
    const predicate = staleDelete.where.mock.calls[0]![0];
    // Render the real SQL so a flipped NOT EXISTS / AND→OR fails here.
    const rendered = new PgDialect().sqlToQuery(predicate as SQL).sql.replace(/\s+/g, ' ');
    expect(rendered).toMatch(/^\(.* and .*\)$/);
    expect(rendered).not.toMatch(/ or "oauth_clients"\."disabled_at"/);
    expect(rendered).toContain('"oauth_clients"."disabled_at" is null');
    expect(rendered).toContain(
      'NOT EXISTS ( SELECT 1 FROM "oauth_client_blocks" WHERE "oauth_client_blocks"."client_id" = "oauth_clients"."id" )',
    );
    expect(rendered).toContain(
      'NOT EXISTS ( SELECT 1 FROM "approval_requests" WHERE "approval_requests"."requesting_client_id" = "oauth_clients"."id" )',
    );
    expect(rendered).not.toMatch(/(?<!NOT )EXISTS \( SELECT 1 FROM "(oauth_client_blocks|approval_requests)"/);
  });

  // #5610: the age test must accept a client that WAS used once but not since
  // the cutoff, not just one that was never used at all.
  it('ages out stale clients on last_used_at as well as created_at', async () => {
    const staleDelete = queueDeleteReturning([{ id: 'once-used-client' }]);
    const now = new Date('2026-05-02T12:00:00.000Z');

    await expect(cleanupStaleOauthClients(now)).resolves.toBe(1);

    const predicate = staleDelete.where.mock.calls[0]![0];
    const lastUsedRefs = collectColumnNames(predicate).filter((n) => n === 'last_used_at');
    // one for `IS NULL`, one for the `< cutoff` comparison
    expect(lastUsedRefs.length).toBeGreaterThanOrEqual(2);
    const cutoffs = collectBoundDates(predicate);
    const expectedCutoff = new Date(now.getTime() - DCR_STALE_CLIENT_TTL_MS).toISOString();
    // created_at and last_used_at are both compared against the same cutoff
    expect(cutoffs.filter((d) => d === expectedCutoff).length).toBeGreaterThanOrEqual(2);
  });

  it('prunes only lifecycle rows past the retention cutoff', async () => {
    const deletes = [
      queueDeleteReturning([{ id: 'code-1' }]),
      queueDeleteReturning([{ id: 'interaction-1' }, { id: 'interaction-2' }]),
      queueDeleteReturning([]),
      queueDeleteReturning([{ id: 'grant-1' }]),
      queueDeleteReturning([{ id: 'refresh-1' }]),
    ];
    const now = new Date('2026-05-02T12:00:00.000Z');
    const expectedCutoff = new Date(now.getTime() - OAUTH_LIFECYCLE_ROW_RETENTION_MS);

    await expect(cleanupExpiredOauthLifecycleRows(now)).resolves.toEqual({
      authCodes: 1,
      interactions: 2,
      sessions: 0,
      grants: 1,
      refreshTokens: 1,
    });

    expect(deleteMock).toHaveBeenNthCalledWith(1, oauthAuthorizationCodes);
    expect(deleteMock).toHaveBeenNthCalledWith(2, oauthInteractions);
    expect(deleteMock).toHaveBeenNthCalledWith(3, oauthSessions);
    expect(deleteMock).toHaveBeenNthCalledWith(4, oauthGrants);
    expect(deleteMock).toHaveBeenNthCalledWith(5, oauthRefreshTokens);
    expect(collectSqlStrings(deletes[0]!.where.mock.calls[0]![0])).toContain('<');
    expect(collectSqlStrings(deletes[3]!.where.mock.calls[0]![0])).toContain('NOT EXISTS');
    expect(collectSqlStrings(deletes[4]!.where.mock.calls[0]![0])).toContain('IS NOT NULL');
    expect(deletes.every((d) => d.returning.mock.calls.length === 1)).toBe(true);
    expect(expectedCutoff.toISOString()).toBe('2026-04-25T12:00:00.000Z');
  });

  it('removes interaction rows already past their expiry in bounded batches, with no retention', async () => {
    const cleanupInteractions = (providerModule as unknown as {
      cleanupExpiredOauthInteractions: (now?: Date) => Promise<{ deleted: number; batches: number; hasMore: boolean }>;
    }).cleanupExpiredOauthInteractions;
    pruneInCtidBatchesMock.mockResolvedValueOnce({ deleted: 7, batches: 1, hasMore: false });
    const now = new Date('2026-05-02T12:00:00.000Z');

    await expect(cleanupInteractions(now)).resolves.toEqual({ deleted: 7, batches: 1, hasMore: false });

    // One bounded ctid batch at a time, each in its own transaction, with a
    // per-run cap; never one unbounded DELETE returning every id.
    expect(deleteMock).not.toHaveBeenCalled();
    expect(pruneInCtidBatchesMock).toHaveBeenCalledTimes(1);
    const options = pruneInCtidBatchesMock.mock.calls[0]![0] as {
      table: string; where: SQL; batchSize: number; maxBatches: number; label: string;
    };
    expect(options.table).toBe('oauth_interactions');
    expect(options.batchSize).toBe(5000);
    expect(options.maxBatches).toBe(20);
    const rendered = new PgDialect().sqlToQuery(options.where);
    expect(rendered.sql).toMatch(/expires_at\s*<\s*\$1::timestamptz/);
    expect(rendered.params).toEqual([now.toISOString()]);
  });
});
